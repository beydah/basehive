-- Runs as the superuser on every start (only from inside the container). Safe to run again.
-- Cluster-wide roles are GROUPS only, nobody can connect with them. Every project has its own login roles
-- (p_<project>_system, _admin, _reader, _api, _remover); the app creates them and they can only connect to their own database.
\set ON_ERROR_STOP on
\getenv pw_hub PW_HUB
set client_min_messages = warning;

do $$
declare r record;
begin
  for r in select * from (values
    ('anon', 'nologin noinherit nocreatedb nocreaterole'),
    ('authenticated', 'nologin noinherit nocreatedb nocreaterole'),
    ('service_role', 'nologin noinherit nocreatedb nocreaterole bypassrls'),
    ('basehive_admin', 'nologin nocreatedb nocreaterole bypassrls'),
    ('basehive_reader', 'nologin nocreatedb nocreaterole bypassrls'),
    ('basehive_system', 'nologin nocreatedb nocreaterole bypassrls'),
    ('basehive_remover', 'nologin nocreatedb nocreaterole bypassrls'),
    ('basehive_hub', 'login createdb createrole')) v(name, options)
  loop
    if not exists (select from pg_roles where rolname = r.name) then
      execute format('create role %I %s', r.name, r.options);
    end if;
    execute format('alter role %I nosuperuser noreplication connection limit -1 %s', r.name, r.options);
    execute format('alter role %I reset all', r.name);
  end loop;
end $$;

alter role basehive_hub password :'pw_hub';
grant anon, authenticated, service_role to basehive_admin;   -- for "run as this user"
grant basehive_admin, anon, authenticated, service_role to basehive_system;
grant pg_read_all_stats, pg_read_all_settings, pg_signal_backend to basehive_system;
grant pg_read_all_data to basehive_system;                   -- nightly backup
-- Deletes users of an app. Triggers on tables of the project run along, so it may do no more than the secret key and this.
grant service_role to basehive_remover;
-- The hub adds the login roles of a new project to these groups; it can neither switch to them nor use their rights.
grant anon, authenticated, service_role, basehive_remover, basehive_admin, basehive_reader, basehive_system to basehive_hub with admin true, inherit false, set false;
grant pg_signal_backend, pg_read_all_stats to basehive_hub;    -- closes connections of a deleted project, reads sizes
