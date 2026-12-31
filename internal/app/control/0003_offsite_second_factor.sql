-- Copies of backups in an S3-compatible bucket
alter table backups add column offsite_at timestamptz, add column offsite_error text;

-- Two-step sign-in to the panel; the row without a member belongs to the root administrator
create table second_factor (
  member_id uuid references members(id) on delete cascade,
  secret bytea not null,              -- encrypted
  confirmed boolean not null default false,
  last_step bigint not null default 0,  -- a code works once
  recovery bytea[] not null default '{}',
  created_at timestamptz not null default now(),
  constraint second_factor_member_key unique nulls not distinct (member_id)
);
