-- System schemas. Runs as basehive_system; the app applies whatever is missing on every start.

-- ===== auth =====
create table auth.users (
  id uuid primary key default gen_random_uuid(),
  aud text not null default 'authenticated',
  role text not null default 'authenticated',
  email text,
  encrypted_password text,
  email_confirmed_at timestamptz,
  phone text,
  last_sign_in_at timestamptz,
  raw_app_meta_data jsonb not null default '{}',
  raw_user_meta_data jsonb not null default '{}',
  banned_until timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint users_role_check check (role in ('authenticated'))
);
create unique index users_email_key on auth.users (lower(email));

create table auth.sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  refreshed_at timestamptz not null default now(),
  revoked_at timestamptz,
  ip text, user_agent text
);
create index sessions_user_idx on auth.sessions (user_id);
create index sessions_revoked_idx on auth.sessions (revoked_at) where revoked_at is not null;

create table auth.refresh_tokens (
  id bigint generated always as identity primary key,
  token_hash bytea not null unique,
  session_id uuid not null references auth.sessions(id) on delete cascade,
  parent_id bigint,
  created_at timestamptz not null default now(),
  used_at timestamptz
);
create index refresh_tokens_session_idx on auth.refresh_tokens (session_id);

create function auth.jwt() returns jsonb language sql stable parallel safe
  as $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
create function auth.uid() returns uuid language sql stable parallel safe
  as $$ select nullif(coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb ->> 'sub', '')::uuid $$;
create function auth.role() returns text language sql stable parallel safe
  as $$ select nullif(coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb ->> 'role', '') $$;
create function auth.email() returns text language sql stable parallel safe
  as $$ select nullif(coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb ->> 'email', '') $$;
grant usage on schema auth to anon, authenticated, service_role, basehive_admin, basehive_reader;
grant execute on function auth.jwt(), auth.uid(), auth.role(), auth.email() to public;
-- The admin role may reference these tables (FK) and read every column EXCEPT the password hash.
-- Triggers are not granted ON PURPOSE: a trigger on auth.users would run as the system role.
grant references on auth.users to basehive_admin;
grant select (id, aud, role, email, email_confirmed_at, phone, last_sign_in_at, raw_app_meta_data, raw_user_meta_data, banned_until, created_at, updated_at)
  on auth.users to basehive_admin, service_role;

-- ===== storage =====
create table storage.buckets (
  id text primary key check (id ~ '^[a-z0-9][a-z0-9._-]{1,62}$'),
  name text not null unique,
  owner uuid,
  public boolean not null default false,
  file_size_limit bigint,
  allowed_mime_types text[],
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create table storage.objects (
  id uuid primary key default gen_random_uuid(),
  bucket_id text not null references storage.buckets(id),
  name text not null check (octet_length(name) between 1 and 900),
  owner uuid,
  owner_id text generated always as (owner::text) stored,
  version uuid not null default gen_random_uuid(),
  metadata jsonb not null default '{}',
  user_metadata jsonb,
  path_tokens text[] generated always as (string_to_array(name, '/')) stored,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  last_accessed_at timestamptz not null default now(),
  unique (bucket_id, name)
);
create index objects_prefix_idx on storage.objects (bucket_id, name text_pattern_ops);
-- Files of deleted records are cleaned up from here (a trigger, so it does not matter how they were deleted)
create table storage.trash (version uuid primary key, bucket_id text not null, at timestamptz not null default now());
create function storage.to_trash() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'DELETE' or old.version is distinct from new.version then
    insert into storage.trash(version, bucket_id) values (old.version, old.bucket_id) on conflict do nothing;
  end if;
  return null;
end $$;
revoke execute on function storage.to_trash() from public;
create trigger objects_trash after delete or update on storage.objects for each row execute function storage.to_trash();

alter table storage.buckets enable row level security;
alter table storage.objects enable row level security;
create function storage.foldername(name text) returns text[] language sql immutable parallel safe
  as $$ select case when cardinality(p) > 1 then p[1:cardinality(p)-1] else '{}'::text[] end from (select string_to_array(name, '/') p) x $$;
create function storage.filename(name text) returns text language sql immutable parallel safe
  as $$ select p[cardinality(p)] from (select string_to_array(name, '/') p) x $$;
create function storage.extension(name text) returns text language sql immutable parallel safe
  as $$ select case when position('.' in f) > 0 then substring(f from '[^.]*$') else '' end from (select storage.filename(name) f) x $$;
grant usage on schema storage to anon, authenticated, service_role, basehive_admin;
grant execute on function storage.foldername(text), storage.filename(text), storage.extension(text) to public;
grant select on storage.buckets, storage.objects to anon;
grant select on storage.buckets to authenticated;
grant select, insert, update, delete on storage.objects to authenticated;
grant all on storage.buckets, storage.objects to service_role;
-- basehive_admin owns both tables so that it can write policies for files (create policy).
-- For that reason the app NEVER writes to them as basehive_system (a trigger must not gain system rights).
grant create on schema storage to basehive_admin;
alter table storage.buckets owner to basehive_admin;
alter table storage.objects owner to basehive_admin;
revoke create on schema storage from basehive_admin;

-- ===== realtime =====
create function realtime.notify() returns trigger language plpgsql security definer set search_path = '' as $$
declare
  pk text[] := tg_argv::text[]; n jsonb; o jsonb; msg text;
begin
  if tg_op <> 'DELETE' then select jsonb_object_agg(k, to_jsonb(new) -> k) into n from unnest(pk) k; end if;
  if tg_op <> 'INSERT' then select jsonb_object_agg(k, to_jsonb(old) -> k) into o from unnest(pk) k; end if;
  msg := jsonb_build_object('t', tg_op, 's', tg_table_schema, 'n', tg_table_name, 'k', n, 'o', o, 'c', now())::text;
  if octet_length(msg) < 7900 then perform pg_notify('basehive_rt', msg); end if;
  return null;
end $$;
revoke execute on function realtime.notify() from public;

-- ===== basehive =====
create table basehive.api_keys (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  kind text not null check (kind in ('publishable', 'secret', 'agent')),
  hint text not null,
  hash bytea not null unique,
  scopes text[] not null default '{}',
  created_by text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz,
  revoked_at timestamptz,
  last_used_at timestamptz
);
create table basehive.migrations (
  name text primary key, checksum text not null, sql text not null, applied_by text not null, applied_at timestamptz not null default now(), ms int not null
);
grant select, insert on basehive.migrations to basehive_admin; -- the record is written in the same transaction as the migration itself
create table basehive.saved_queries (
  id uuid primary key default gen_random_uuid(), name text not null, sql text not null, updated_at timestamptz not null default now()
);
