-- Control database (basehive_control): only basehive_hub connects. Project data is NOT kept here.
create table projects (
  id uuid primary key default gen_random_uuid(),
  ref text not null constraint projects_ref_key unique deferrable initially immediate check (ref ~ '^[a-z][a-z0-9-]{0,28}[a-z0-9]$'),
  name text not null check (length(name) between 1 and 80),
  database text not null unique,
  role_prefix text not null unique,
  dir text not null unique,          -- data folder, below DATA_DIR
  key_id uuid not null,              -- id the signing key is derived from; a restored project keeps the one of its source
  status text not null default 'creating' check (status in ('creating', 'active', 'paused', 'failed', 'trashed')),
  production boolean not null default false,
  parent_id uuid references projects(id) on delete set null,
  settings jsonb not null default '{}',
  error text,
  created_by text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  trashed_at timestamptz
);
create table members (
  id uuid primary key default gen_random_uuid(),
  email text not null, name text not null,
  password_hash text,
  admin boolean not null default false,
  disabled boolean not null default false,
  invite_hash bytea, invite_expires timestamptz,
  created_at timestamptz not null default now(), last_login_at timestamptz
);
create unique index members_email_key on members (lower(email));
create table member_projects (
  member_id uuid not null references members(id) on delete cascade,
  project_id uuid not null references projects(id) on delete cascade,
  role text not null check (role in ('owner', 'developer', 'viewer')),
  primary key (member_id, project_id)
);
create table agent_keys (
  id uuid primary key default gen_random_uuid(),
  name text not null, hint text not null, hash bytea not null unique, scopes text[] not null,
  project_id uuid references projects(id) on delete cascade,   -- null: all projects
  member_id uuid references members(id) on delete cascade,     -- null: created by the root administrator
  created_by text not null, created_at timestamptz not null default now(),
  expires_at timestamptz, revoked_at timestamptz, last_used_at timestamptz
);
create table sessions (
  hash bytea primary key, member_id uuid references members(id) on delete cascade,
  ip text, user_agent text, kind text not null default 'panel',
  created_at timestamptz not null default now(), expires_at timestamptz not null
);
create table audit (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(), project_id uuid, project_ref text,
  actor text not null, ip text, action text not null, target text, detail jsonb, ok boolean not null default true
);
create index audit_at_idx on audit (at desc);
create index audit_project_idx on audit (project_id, id desc);
create table settings (key text primary key, value jsonb not null, updated_at timestamptz not null default now());
create table secrets (key text primary key, value bytea not null, updated_at timestamptz not null default now());
create table backups (
  project_id uuid not null references projects(id) on delete cascade,
  id text not null, kind text not null, status text not null, bytes bigint, sha256 text, error text,
  started_at timestamptz not null default now(), finished_at timestamptz,
  primary key (project_id, id)
);
create table usage_hourly (
  project_id uuid not null references projects(id) on delete cascade,
  hour timestamptz not null, requests bigint not null default 0, errors bigint not null default 0, ms bigint not null default 0, bytes bigint not null default 0,
  primary key (project_id, hour)
);
