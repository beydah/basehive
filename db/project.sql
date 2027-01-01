-- Runs as the superuser on every start, in the project template and in every existing project database. Safe to run again.
\set ON_ERROR_STOP on
set client_min_messages = warning;
set search_path = pg_catalog, pg_temp;   -- this is the superuser: no function of a project may be found by accident

-- CONNECT is granted only to the login roles of the project (by the app) and NEVER to the groups, otherwise projects could connect to each other.
alter database :"DBNAME" owner to basehive_hub;
revoke all on database :"DBNAME" from public;
revoke connect on database :"DBNAME" from basehive_admin, basehive_reader, basehive_system;
grant create, temporary on database :"DBNAME" to basehive_admin, basehive_system;
alter database :"DBNAME" set search_path = public, extensions;

create schema if not exists extensions;
grant usage on schema extensions to public;
grant create on schema extensions to basehive_admin;
create schema if not exists auth authorization basehive_system;
create schema if not exists storage authorization basehive_system;
create schema if not exists realtime authorization basehive_system;
create schema if not exists basehive authorization basehive_system;
alter schema public owner to basehive_admin;
revoke all on schema public from public;
grant usage on schema public to anon, authenticated, service_role, basehive_reader, basehive_system;
revoke all on schema basehive from public;

create extension if not exists pgcrypto schema extensions;
create extension if not exists "uuid-ossp" schema extensions;
create extension if not exists pg_stat_statements schema extensions;
set role basehive_admin;
create extension if not exists vector schema extensions;
reset role;

create schema if not exists cron authorization basehive_system;
create schema if not exists pgmq authorization basehive_system;
create schema if not exists pgmq_public authorization basehive_system;

-- Query statistics cover the whole cluster: only the system role reads them so that no project sees the queries of another.
revoke all on extensions.pg_stat_statements, extensions.pg_stat_statements_info from public;
revoke execute on function extensions.pg_stat_statements(boolean), extensions.pg_stat_statements_info() from public;
grant select on extensions.pg_stat_statements to basehive_system;
grant execute on function extensions.pg_stat_statements(boolean) to basehive_system;

-- Version 0.1 used these for index suggestions
drop function if exists extensions.index_advisor(text);
drop extension if exists hypopg;

-- Version 0.1 allowed casts with functions (see on_ddl below)
do $$ declare c record; begin
  for c in select format('cast (%s as %s)', castsource::regtype, casttarget::regtype) what from pg_cast x where castfunc <> 0 and oid >= 16384
      and not exists (select from pg_depend d where d.classid = 'pg_cast'::regclass and d.objid = x.oid and d.deptype = 'e') loop
    begin execute 'drop ' || c.what; raise warning 'dropped: %', c.what;
    exception when others then raise warning 'could not drop %: %', c.what, sqlerrm; end;
  end loop;
end $$;

-- Default privileges: new tables are open to the API roles, but row level security is turned on automatically,
-- so nobody sees a row until a policy is written. anon never gets write access.
alter default privileges for role basehive_admin in schema public grant select on tables to anon;
alter default privileges for role basehive_admin in schema public grant select, insert, update, delete on tables to authenticated;
alter default privileges for role basehive_admin in schema public grant all on tables to service_role;
alter default privileges for role basehive_admin in schema public grant select on tables to basehive_reader;
alter default privileges for role basehive_admin in schema public grant usage, select on sequences to authenticated;
alter default privileges for role basehive_admin in schema public grant all on sequences to service_role;
alter default privileges for role basehive_admin revoke execute on functions from public;
alter default privileges for role basehive_admin in schema public grant execute on functions to authenticated, service_role;

do $$ begin
  if not exists (select from pg_publication where pubname = 'supabase_realtime') then
    create publication supabase_realtime;
  end if;
  alter publication supabase_realtime owner to basehive_admin;
end $$;

-- After DDL: RLS is turned on for new tables in public and the API schema cache is refreshed
create or replace function basehive.on_ddl() returns event_trigger language plpgsql
set search_path = pg_catalog, pg_temp as $$
declare c record;
begin
  for c in select * from pg_event_trigger_ddl_commands() loop
    -- System functions turn rows into JSON, and a cast to json would run in the middle of that, with their rights
    if c.command_tag = 'CREATE CAST' and not c.in_extension and exists (select from pg_cast where oid = c.objid and castfunc <> 0) then
      raise exception 'A cast with its own function is not possible here' using errcode = '0A000', hint = 'Call the function directly, or create the cast WITH INOUT.';
    end if;
    if c.object_type = 'table' and c.schema_name = 'public' and c.command_tag in ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO') then
      execute format('alter table %s enable row level security', c.object_identity);
    end if;
  end loop;
  perform pg_notify('pgrst', 'reload schema');
end $$;
create or replace function basehive.on_drop() returns event_trigger language plpgsql
set search_path = pg_catalog, pg_temp as $$ begin perform pg_notify('pgrst', 'reload schema'); end $$;
grant usage on schema basehive to basehive_admin;
grant execute on function basehive.on_ddl(), basehive.on_drop() to basehive_admin;
drop event trigger if exists basehive_ddl;
drop event trigger if exists basehive_drop;
create event trigger basehive_ddl on ddl_command_end execute function basehive.on_ddl();
create event trigger basehive_drop on sql_drop execute function basehive.on_drop();
