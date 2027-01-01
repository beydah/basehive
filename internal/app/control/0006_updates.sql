-- Updates of BaseHive itself: who started them, and whether the new version really came up
create table updates (
  id bigint generated always as identity primary key,
  from_version text not null,
  to_version text not null,
  started_by text not null,
  status text not null check (status in ('backup', 'installing', 'ok', 'fail')),
  error text,
  started_at timestamptz not null default now(),
  installing_at timestamptz,
  finished_at timestamptz
);
create unique index updates_running_key on updates ((true)) where status in ('backup', 'installing'); -- one at a time
-- Apps on Vercel, Netlify, Coolify or Dokploy that get the address and the keys of a project as environment variables
create table connections (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  provider text not null check (provider in ('vercel', 'netlify', 'coolify', 'dokploy')),
  target text not null,                -- id of the app over there
  name text not null,
  settings jsonb not null,             -- address of the platform, names of the variables, ids of the keys
  secret bytea not null,               -- encrypted: access token of the platform and the two keys
  status text not null default 'ok' check (status in ('ok', 'fail')),
  error text,
  created_by text not null,
  created_at timestamptz not null default now(),
  synced_at timestamptz not null default now(),
  constraint connections_target_key unique (project_id, provider, target) deferrable -- two projects can trade addresses
);
