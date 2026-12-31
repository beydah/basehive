-- How the users of a project may sign in; the secrets column is encrypted (email server password, OAuth client secrets).
create table project_sign_in (
  project_id uuid primary key references projects(id) on delete cascade,
  settings jsonb not null default '{}',
  secrets bytea,
  updated_at timestamptz not null default now()
);
