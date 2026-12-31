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
