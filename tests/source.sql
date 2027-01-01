-- A small Supabase-like source database for the panel import test (import.test.mjs)
create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
create schema auth; create schema storage; create schema extensions;
create extension pg_trgm schema extensions; create extension vector schema extensions; create extension pgcrypto schema extensions;
create table auth.users (id uuid primary key, email text, encrypted_password text, email_confirmed_at timestamptz, phone text, last_sign_in_at timestamptz, raw_app_meta_data jsonb, raw_user_meta_data jsonb, banned_until timestamptz, created_at timestamptz, updated_at timestamptz, deleted_at timestamptz);
create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claims', true)::jsonb ->> 'sub', '')::uuid $$;
insert into auth.users values ('11111111-1111-4111-8111-111111111111', 'moved@example.test', extensions.crypt('old-password-123', extensions.gen_salt('bf', 8)), now(), '', null, '{"role":"admin"}', '{"name":"José Moved"}', null, now(), now(), null),
  ('22222222-2222-4222-8222-222222222222', 'removed@example.test', 'x', now(), null, null, '{}', '{}', null, now(), now(), now());
create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
insert into storage.buckets values ('images', 'images', true, 1000000, '{image/png}');
create type public.status as enum ('open', 'closed');
create table public.people (id uuid primary key references auth.users on delete cascade, name text not null);
create table public.tasks (id bigint generated always as identity primary key, person uuid references public.people, title text not null, status public.status not null default 'open', embedding extensions.vector(3), created_at timestamptz default now());
create index task_title on public.tasks using gin (title extensions.gin_trgm_ops);
alter table public.tasks enable row level security;
create policy own on public.tasks for select to authenticated using (person = (select auth.uid()));
create policy visitors on public.people for insert to anon with check (true);
grant usage on schema public to anon, authenticated, service_role;
grant all on all tables in schema public to authenticated, service_role;
create view public.open_tasks with (security_invoker = true) as select id, title from public.tasks where status = 'open';
create function public.total() returns bigint language sql stable as 'select count(*) from public.tasks';
insert into public.people select id, 'Zoë ' || email from auth.users;
insert into public.tasks (person, title, embedding) select '11111111-1111-4111-8111-111111111111', 'Tâsk ' || g, '[1,2,3]' from generate_series(1, 500) g;
create publication supabase_realtime for table public.tasks;
-- Rights on functions: by default everybody may call one, and a dump does not say so
create function public.is_member(who uuid) returns boolean language sql stable security definer set search_path = '' as 'select exists (select from public.people where id = who)';
create table public.notes (id int primary key, body text);
insert into public.notes values (1, 'for members');
alter table public.notes enable row level security;
create policy members on public.notes for select to authenticated using (public.is_member((select auth.uid())));
grant select on public.notes to authenticated;
revoke execute on function public.is_member(uuid) from anon, authenticated, service_role;
create function public.closed() returns int language sql as 'select 1';
revoke execute on function public.closed() from public;
grant execute on function public.closed() to service_role;
-- What stays behind and has to be named
create function public.new_person() returns trigger language plpgsql as $$ begin insert into public.people values (new.id, 'new'); return new; end $$;
create trigger on_auth_user_created after insert on auth.users for each row execute function public.new_person();
create table storage.objects (id uuid primary key, bucket_id text, name text);
alter table storage.objects enable row level security;
create policy "Own pictures" on storage.objects for select to authenticated using (true);
create schema cron; create table cron.job (jobid bigint primary key, schedule text, command text, jobname text);
insert into cron.job values (1, '0 3 * * *', 'select 1', 'nightly'), (2, '*/5 * * * *', 'select 2', null);
create schema vault; create table vault.secrets (id uuid primary key, name text); insert into vault.secrets values ('33333333-3333-4333-8333-333333333333', 'mail_key');
create schema reports; create table reports.monthly (id int);
-- Second steps: the plain secret of an authenticator app moves, an encrypted one and a phone number cannot
create type auth.factor_type as enum ('totp', 'webauthn', 'phone'); create type auth.factor_status as enum ('unverified', 'verified');
create table auth.mfa_factors (id uuid primary key, user_id uuid, friendly_name text, factor_type auth.factor_type, status auth.factor_status, secret text, created_at timestamptz, updated_at timestamptz);
insert into auth.users values ('55555555-5555-4555-8555-555555555555', 'sealed@example.test', 'x', now(), null, null, '{}', '{}', null, now(), now(), null);
insert into auth.mfa_factors values
  ('44444444-4444-4444-8444-444444444444', '11111111-1111-4111-8111-111111111111', 'Phone', 'totp', 'verified', 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP', now(), now()),
  ('44444444-4444-4444-8444-444444444445', '11111111-1111-4111-8111-111111111111', 'Started', 'totp', 'unverified', 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP', now(), now()),
  ('44444444-4444-4444-8444-444444444446', '11111111-1111-4111-8111-111111111111', 'Call', 'phone', 'verified', null, now(), now()),
  ('44444444-4444-4444-8444-444444444447', '55555555-5555-4555-8555-555555555555', null, 'totp', 'verified', '{"key_id":"k","alg":"aes-gcm-hkdf","data":"c2VhbGVk","nonce":"bm9uY2U="}', now(), now());
