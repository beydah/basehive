-- Automatic vectors, the memory of agents and message queues. Runs as basehive_system.

-- ===== automatic vectors: a changed row goes into a queue, a worker asks the provider and writes the vector back =====
create table basehive.vectorizers (
  id uuid primary key default gen_random_uuid(),
  table_name text not null,
  columns text[] not null check (cardinality(columns) between 1 and 5),
  target text not null,
  model text,                        -- the vectors in the table are from
  created_at timestamptz not null default now(),
  constraint vectorizers_target unique (table_name, target)
);
create table basehive.embed_queue (
  vectorizer_id uuid not null references basehive.vectorizers(id) on delete cascade,
  key jsonb not null,                -- primary key of the row
  version int not null default 1,    -- counts changes: a row that changed while it was being worked on stays in the queue
  attempts int not null default 0,
  next_at timestamptz not null default now(),   -- infinity: given up until somebody presses retry
  error text,
  primary key (vectorizer_id, key)
);
create index embed_queue_next_idx on basehive.embed_queue (next_at);
create table basehive.ai_usage (day date primary key, tokens bigint not null default 0, requests int not null default 0);

-- arguments: id of the vectorizer, primary key columns, text columns, column of the vector
create function basehive.embed() returns trigger language plpgsql security definer set search_path = '' as $$
declare
  n jsonb := pg_catalog.to_jsonb(new); o jsonb; pk text[] := tg_argv[1]::text[]; cols text[] := tg_argv[2]::text[]; target text := tg_argv[3]; k jsonb;
begin
  if tg_op = 'INSERT' then
    if n -> target <> 'null' then return null; end if;        -- the app brought its own vector
  else
    o := pg_catalog.to_jsonb(old);
    if n -> target is distinct from o -> target and n -> target <> 'null' then return null; end if;
    if not exists (select 1 from pg_catalog.unnest(cols) c where n -> c is distinct from o -> c) then return null; end if;
  end if;
  select pg_catalog.jsonb_object_agg(c, n -> c) into k from pg_catalog.unnest(pk) c;
  insert into basehive.embed_queue as q (vectorizer_id, key) values (tg_argv[0]::uuid, k)
    on conflict (vectorizer_id, key) do update set version = q.version + 1, attempts = 0, next_at = pg_catalog.now(), error = null;
  perform pg_catalog.pg_notify('basehive_embed', '');
  return null;
end $$;
revoke execute on function basehive.embed() from public;

-- The tables belong to the project. Postgres runs functions from their indexes, statistics, checks and partition keys already while
-- it plans a query or creates a trigger, so security definer functions must not touch them: embed_table and embed_again run with the
-- rights of the caller, and the system parts embed_save, embed_source and embed_add only see names and keys.
create function basehive.embed_save(table_name text, columns text[], target text) returns uuid language sql security definer as $$
  insert into basehive.vectorizers as x (table_name, columns, target) values (embed_save.table_name, embed_save.columns, embed_save.target)
    on conflict on constraint vectorizers_target do update set columns = excluded.columns returning x.id
$$;
create function basehive.embed_source(id uuid, out table_name text, out target text) language sql stable security definer as $$
  select v.table_name, v.target from basehive.vectorizers v where v.id = embed_source.id
$$;
create function basehive.embed_add(id uuid, keys jsonb[]) returns void language plpgsql security definer as $$
begin
  insert into basehive.embed_queue as q (vectorizer_id, key) select distinct embed_add.id, k from unnest(keys) k where jsonb_typeof(k) = 'object'
    on conflict (vectorizer_id, key) do update set version = q.version + 1, attempts = 0, next_at = now(), error = null;
  perform pg_notify('basehive_embed', '');
end $$;

-- Puts the rows of a table into the queue: those without a vector, or all of them
create function basehive.embed_again(id uuid, missing boolean) returns bigint language plpgsql as $$
declare v record; k text; n bigint := 0; t text; x jsonb; part jsonb[] := '{}';
begin
  select * into v from basehive.embed_source(embed_again.id);
  t := 'public.' || pg_catalog.quote_ident(v.table_name);
  if pg_catalog.to_regclass(t) is null then raise exception 'There is no table %', v.table_name using errcode = '22023'; end if;
  select pg_catalog.string_agg(pg_catalog.format('%L, t.%I', a.attname, a.attname), ', ') into k from pg_catalog.pg_index i join pg_catalog.pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
    where i.indrelid = pg_catalog.to_regclass(t) and i.indisprimary;
  if k is null then raise exception 'The table % needs a primary key', v.table_name using errcode = '22023'; end if;
  for x in execute pg_catalog.format('select pg_catalog.jsonb_build_object(%s) from %s t where not $1 or t.%I is null', k, t, v.target) using missing loop
    part := part || x; n := n + 1;
    if n % 1000 = 0 then perform basehive.embed_add(embed_again.id, part); part := '{}'; end if;
  end loop;
  if pg_catalog.cardinality(part) > 0 then perform basehive.embed_add(embed_again.id, part); end if;
  return n;
end $$;

-- Fills a vector column from text columns, from now on and for the rows that are there. For migrations:
-- select basehive.embed_table('products', '{name,description}', 'embedding');
create function basehive.embed_table(table_name text, columns text[], target text default 'embedding') returns uuid language plpgsql as $$
declare t text := 'public.' || pg_catalog.quote_ident(table_name); o oid := pg_catalog.to_regclass(t); pk text[]; v uuid; c text; typ text; trg text;
begin
  if o is null then raise exception 'There is no table %', table_name using errcode = '22023'; end if;
  select pg_catalog.array_agg(a.attname::text order by k.i) into pk from pg_catalog.pg_index i, pg_catalog.unnest(i.indkey::int2[]) with ordinality k(n, i) join pg_catalog.pg_attribute a on a.attrelid = o and a.attnum = k.n
    where i.indrelid = o and i.indisprimary;
  if pk is null then raise exception 'The table % needs a primary key', table_name using errcode = '22023'; end if;
  if coalesce(pg_catalog.cardinality(columns), 0) not between 1 and 5 then raise exception 'Pick one to five columns with text' using errcode = '22023'; end if;
  foreach c in array columns || target loop
    select y.typname into typ from pg_catalog.pg_attribute a join pg_catalog.pg_type y on y.oid = a.atttypid where a.attrelid = o and a.attname = c and a.attnum > 0 and not a.attisdropped and (c <> target or a.attgenerated = '');
    if c = target and typ is distinct from 'vector' and typ is distinct from 'halfvec' then raise exception 'The column % must be of type vector', c using errcode = '22023'; end if;
    if c <> target and (typ is null or typ in ('vector', 'halfvec', 'bytea')) then raise exception 'There is no text column %', c using errcode = '22023'; end if;
    typ := null;
  end loop;
  v := basehive.embed_save(table_name, columns, target);
  trg := 'basehive_embed_' || pg_catalog.left(v::text, 8);
  execute pg_catalog.format('drop trigger if exists %I on %s', trg, t);
  execute pg_catalog.format('create trigger %I after insert or update on %s for each row execute function basehive.embed(%L, %L, %L, %L)', trg, t, v, pk, columns, target);
  perform basehive.embed_again(v, true);
  return v;
end $$;
revoke execute on function basehive.embed_save(text, text[], text), basehive.embed_source(uuid), basehive.embed_add(uuid, jsonb[]), basehive.embed_again(uuid, boolean), basehive.embed_table(text, text[], text) from public;
grant execute on function basehive.embed_save(text, text[], text), basehive.embed_source(uuid), basehive.embed_add(uuid, jsonb[]), basehive.embed_again(uuid, boolean), basehive.embed_table(text, text[], text) to basehive_admin;
-- The project puts these triggers on its tables itself, for the same reason
grant usage on schema realtime to basehive_admin;
grant execute on function basehive.embed(), basehive.webhook(), realtime.notify(), storage.to_trash() to basehive_admin;

-- Writing a vector is not a change anybody waits for: no webhook and no realtime event
create or replace function basehive.webhook() returns trigger language plpgsql security definer set search_path = '' as $$
declare h record; p text;
begin
  if pg_catalog.current_setting('basehive.quiet', true) = 'on' or tg_table_schema <> 'public' then return null; end if;
  for h in select id from basehive.webhooks where active and table_name = tg_table_name and tg_op = any(events) loop
    p := coalesce(p, pg_catalog.jsonb_build_object('type', tg_op, 'table', tg_table_name, 'schema', tg_table_schema,
      'record', case when tg_op <> 'DELETE' then pg_catalog.to_jsonb(new) end, 'old_record', case when tg_op <> 'INSERT' then pg_catalog.to_jsonb(old) end)::text);
    insert into basehive.webhook_queue(hook_id, payload) values (h.id, case when pg_catalog.octet_length(p) <= 1048576 then p
      else pg_catalog.jsonb_build_object('type', tg_op, 'table', tg_table_name, 'schema', tg_table_schema, 'truncated', true)::text end);
    perform pg_catalog.pg_notify('basehive_hook', '');
  end loop;
  return null;
end $$;
create or replace function realtime.notify() returns trigger language plpgsql security definer set search_path = '' as $$
declare
  pk text[] := tg_argv::text[]; n jsonb; o jsonb; msg text;
begin
  if current_setting('basehive.quiet', true) = 'on' then return null; end if;
  if tg_op <> 'DELETE' then select jsonb_object_agg(k, to_jsonb(new) -> k) into n from unnest(pk) k; end if;
  if tg_op <> 'INSERT' then select jsonb_object_agg(k, to_jsonb(old) -> k) into o from unnest(pk) k; end if;
  msg := jsonb_build_object('t', tg_op, 's', tg_table_schema, 'n', tg_table_name, 'k', n, 'o', o, 'c', now())::text;
  if octet_length(msg) < 7900 then perform pg_notify('basehive_rt', msg); end if;
  return null;
end $$;

-- ===== memory of agents =====
-- Closed to every role but the system: people reach their own memory through the app, others only with a permission that leaves a trace.
create table basehive.memories (
  id uuid primary key default gen_random_uuid(),
  person text not null,              -- user:<id>, member:<id>, root, or team (shared with everybody in the project)
  agent text not null default '',
  kind text not null check (kind in ('rule', 'preference', 'fact', 'event', 'summary')),
  topic text not null default '',    -- a new memory about the same topic takes the place of the old one
  content text not null check (length(content) between 1 and 4000),
  hash bytea not null,               -- of the normalized text, keyed
  said_by text not null check (said_by in ('person', 'agent', 'document')),
  source text not null default '',
  importance smallint not null default 3 check (importance between 1 and 5),
  confirmed boolean not null default false,
  created_at timestamptz not null default now(),
  replaced_by uuid references basehive.memories(id) on delete set null deferrable initially deferred,
  replaced_at timestamptz,           -- null: valid
  expires_at timestamptz,
  used_at timestamptz,
  use_count int not null default 0,
  vector bytea,                      -- one signed byte per dimension, scaled to the largest
  model text                         -- the vector is from
);
create index memories_person_idx on basehive.memories (person, created_at desc);
create unique index memories_valid_idx on basehive.memories (person, hash) where replaced_at is null;
create index memories_replaced_by_idx on basehive.memories (replaced_by) where replaced_by is not null;
-- What somebody asked to forget is not learned again. Only the keyed hash is kept.
create table basehive.memories_forgotten (person text not null, hash bytea not null, at timestamptz not null default now(), primary key (person, hash));
-- Whoever leaves the app takes their memory along
create function basehive.forget_user() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  delete from basehive.memories where person = 'user:' || old.id;
  delete from basehive.memories_forgotten where person = 'user:' || old.id;
  return null;
end $$;
revoke execute on function basehive.forget_user() from public;
create trigger basehive_forget after delete on auth.users for each row execute function basehive.forget_user();

-- ===== queues, called like the functions of Supabase Queues (pgmq) =====
create schema if not exists pgmq;
create schema if not exists pgmq_public;
create type pgmq.message_record as (msg_id bigint, read_ct int, enqueued_at timestamptz, vt timestamptz, message jsonb);
create table pgmq.queues (
  queue_name text primary key check (queue_name ~ '^[a-z][a-z0-9_]{0,39}$'),
  open_to_users boolean not null default false,    -- signed-in users may send, never read
  created_at timestamptz not null default now()
);
create table pgmq.messages (
  msg_id bigint generated always as identity primary key,
  queue_name text not null references pgmq.queues(queue_name) on delete cascade,
  read_ct int not null default 0,
  enqueued_at timestamptz not null default now(),
  vt timestamptz not null default now(),           -- visible from this moment on
  message jsonb not null,
  archived_at timestamptz
);
create index messages_next_idx on pgmq.messages (queue_name, vt, msg_id) where archived_at is null;
create index messages_archived_idx on pgmq.messages (queue_name, msg_id) where archived_at is not null;

create function pgmq.known(name text) returns text language plpgsql stable security definer set search_path = '' as $$
begin
  if not exists (select 1 from pgmq.queues q where q.queue_name = name) then
    raise exception 'queue "%" does not exist', name using errcode = '42P01', hint = 'Create it with: select pgmq.create(''' || coalesce(name, 'name') || ''')';
  end if;
  return name;
end $$;
create function pgmq.create(queue_name text) returns void language sql security definer set search_path = '' as $$
  insert into pgmq.queues(queue_name) values ($1) on conflict do nothing $$;
create function pgmq.drop_queue(queue_name text) returns boolean language sql security definer set search_path = '' as $$
  with d as (delete from pgmq.queues q where q.queue_name = drop_queue.queue_name returning 1) select exists (select 1 from d) $$;
create function pgmq.list_queues() returns table (queue_name text, created_at timestamptz) language sql stable security definer set search_path = '' as $$
  select q.queue_name, q.created_at from pgmq.queues q order by 1 $$;
create function pgmq.send_batch(queue_name text, msgs jsonb[], delay int default 0) returns setof bigint language plpgsql security definer set search_path = '' as $$
begin
  if pg_catalog.cardinality(msgs) > 1000 or exists (select 1 from pg_catalog.unnest(msgs) m where m is null or pg_catalog.octet_length(m::text) > 1048576) then
    raise exception 'at most 1000 messages at once, each at most 1 MB and not null' using errcode = '22023';
  end if;
  return query insert into pgmq.messages(queue_name, message, vt)
    select pgmq.known(send_batch.queue_name), m, pg_catalog.now() + greatest(coalesce(delay, 0), 0) * interval '1 second' from pg_catalog.unnest(msgs) with ordinality u(m, i) order by i returning msg_id;
end $$;
create function pgmq.send(queue_name text, msg jsonb, delay int default 0) returns setof bigint language sql security definer set search_path = '' as $$
  select pgmq.send_batch(queue_name, array[msg], delay) $$;
-- Takes messages and hides them for vt seconds. Whoever does not delete or archive them in time leaves them to the next one.
create function pgmq.read(queue_name text, vt int, qty int) returns setof pgmq.message_record language sql security definer set search_path = '' as $$
  with next as (
    select m.msg_id from pgmq.messages m where m.queue_name = pgmq.known(read.queue_name) and m.archived_at is null and m.vt <= pg_catalog.clock_timestamp()
    order by m.vt, m.msg_id limit least(greatest(coalesce(read.qty, 1), 1), 1000) for update skip locked
  ), taken as (
    update pgmq.messages m set read_ct = m.read_ct + 1, vt = pg_catalog.clock_timestamp() + greatest(coalesce(read.vt, 30), 0) * interval '1 second'
    from next where m.msg_id = next.msg_id returning m.*
  )
  select t.msg_id, t.read_ct, t.enqueued_at, t.vt, t.message from taken t order by t.msg_id $$;
create function pgmq.pop(queue_name text) returns setof pgmq.message_record language sql security definer set search_path = '' as $$
  with next as (
    select m.msg_id from pgmq.messages m where m.queue_name = pgmq.known(pop.queue_name) and m.archived_at is null and m.vt <= pg_catalog.clock_timestamp()
    order by m.vt, m.msg_id limit 1 for update skip locked
  )
  delete from pgmq.messages m using next where m.msg_id = next.msg_id returning m.msg_id, m.read_ct, m.enqueued_at, m.vt, m.message $$;
create function pgmq.delete(queue_name text, msg_ids bigint[]) returns setof bigint language sql security definer set search_path = '' as $$
  delete from pgmq.messages m where m.queue_name = delete.queue_name and m.archived_at is null and m.msg_id = any(msg_ids) returning m.msg_id $$;
create function pgmq.delete(queue_name text, msg_id bigint) returns boolean language sql security definer set search_path = '' as $$
  select exists (select 1 from pgmq.delete(queue_name, array[msg_id])) $$;
create function pgmq.archive(queue_name text, msg_ids bigint[]) returns setof bigint language sql security definer set search_path = '' as $$
  update pgmq.messages m set archived_at = pg_catalog.now() where m.queue_name = archive.queue_name and m.archived_at is null and m.msg_id = any(msg_ids) returning m.msg_id $$;
create function pgmq.archive(queue_name text, msg_id bigint) returns boolean language sql security definer set search_path = '' as $$
  select exists (select 1 from pgmq.archive(queue_name, array[msg_id])) $$;
create function pgmq.set_vt(queue_name text, msg_id bigint, vt int) returns setof pgmq.message_record language sql security definer set search_path = '' as $$
  update pgmq.messages m set vt = pg_catalog.clock_timestamp() + set_vt.vt * interval '1 second' where m.queue_name = set_vt.queue_name and m.msg_id = set_vt.msg_id and m.archived_at is null
  returning m.msg_id, m.read_ct, m.enqueued_at, m.vt, m.message $$;
create function pgmq.purge_queue(queue_name text) returns bigint language sql security definer set search_path = '' as $$
  with d as (delete from pgmq.messages m where m.queue_name = pgmq.known(purge_queue.queue_name) and m.archived_at is null returning 1) select count(*) from d $$;
create type pgmq.metrics_result as (queue_name text, queue_length bigint, newest_msg_age_sec int, oldest_msg_age_sec int, total_messages bigint, scrape_time timestamptz);
create function pgmq.metrics(queue_name text) returns pgmq.metrics_result
language sql stable security definer set search_path = '' as $$
  select pgmq.known(metrics.queue_name), count(*), extract(epoch from now() - max(m.enqueued_at))::int, extract(epoch from now() - min(m.enqueued_at))::int,
    (select count(*) from pgmq.messages a where a.queue_name = metrics.queue_name), now()
  from pgmq.messages m where m.queue_name = metrics.queue_name and m.archived_at is null $$;

-- What supabase-js reaches with db.schema("pgmq_public").rpc(...). Reading is for the secret key; signed-in users may send where a queue is open to them.
create function pgmq_public.may_send(queue_name text) returns void language plpgsql stable security definer set search_path = '' as $$
begin
  if auth.role() <> 'service_role' and not exists (select 1 from pgmq.queues q where q.queue_name = may_send.queue_name and q.open_to_users) then
    raise exception 'this queue is not open to users' using errcode = '42501';
  end if;
end $$;
create function pgmq_public.send(queue_name text, message jsonb, sleep_seconds int default 0) returns setof bigint language plpgsql security definer set search_path = '' as $$
begin perform pgmq_public.may_send(queue_name); return query select pgmq.send(queue_name, message, sleep_seconds); end $$;
create function pgmq_public.send_batch(queue_name text, messages jsonb[], sleep_seconds int default 0) returns setof bigint language plpgsql security definer set search_path = '' as $$
begin perform pgmq_public.may_send(queue_name); return query select pgmq.send_batch(queue_name, messages, sleep_seconds); end $$;
create function pgmq_public.read(queue_name text, sleep_seconds int, n int) returns setof pgmq.message_record language sql set search_path = '' as $$ select * from pgmq.read(queue_name, sleep_seconds, n) $$;
create function pgmq_public.pop(queue_name text) returns setof pgmq.message_record language sql set search_path = '' as $$ select * from pgmq.pop(queue_name) $$;
create function pgmq_public.archive(queue_name text, message_id bigint) returns boolean language sql set search_path = '' as $$ select pgmq.archive(queue_name, message_id) $$;
create function pgmq_public.delete(queue_name text, message_id bigint) returns boolean language sql set search_path = '' as $$ select pgmq.delete(queue_name, message_id) $$;

revoke execute on all functions in schema pgmq, pgmq_public from public;
grant usage on schema pgmq to service_role, basehive_admin, basehive_reader;
grant usage on schema pgmq_public to authenticated, service_role, basehive_admin;
grant execute on all functions in schema pgmq to service_role, basehive_admin;
grant execute on all functions in schema pgmq_public to service_role, basehive_admin;
grant execute on function pgmq_public.send(text, jsonb, int), pgmq_public.send_batch(text, jsonb[], int) to authenticated;
revoke execute on function pgmq_public.may_send(text) from service_role, basehive_admin;
grant select on pgmq.queues, pgmq.messages to basehive_admin, basehive_reader;

grant delete on auth.users to basehive_remover;
-- An empty search_path still looks for types and tables in pg_temp first, where everybody can create a "uuid" of their own
do $$ declare f record; begin
  for f in select p.oid::pg_catalog.regprocedure as name from pg_catalog.pg_proc p where p.prosecdef and p.proowner = 'basehive_system'::pg_catalog.regrole loop
    execute pg_catalog.format('alter function %s set search_path = pg_catalog, pg_temp', f.name);
  end loop;
end $$;
