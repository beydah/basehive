-- The provider for vectors, per project: the key is encrypted and does not travel with copies or backups
create table project_ai (
  project_id uuid primary key references projects(id) on delete cascade,
  settings jsonb not null,
  secret bytea,
  updated_at timestamptz not null default now()
);
-- May see what the agents of other people remember
alter table members add column memory_review boolean not null default false;
