-- Second step at sign-in for the users of the app, with an authenticator app (TOTP). Runs as basehive_system.
create table auth.mfa_factors (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  friendly_name text not null default '',
  factor_type text not null default 'totp' check (factor_type = 'totp'),
  status text not null default 'unverified' check (status in ('unverified', 'verified')),
  secret bytea not null,               -- encrypted with a key of the server
  last_step bigint not null default 0, -- a code works once
  failed int not null default 0,       -- wrong codes in a row
  blocked_until timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index mfa_factors_user_idx on auth.mfa_factors (user_id);
create unique index mfa_factors_name_key on auth.mfa_factors (user_id, friendly_name) where friendly_name <> '';

create table auth.mfa_challenges (
  id uuid primary key default gen_random_uuid(),
  factor_id uuid not null references auth.mfa_factors(id) on delete cascade,
  session_id uuid not null references auth.sessions(id) on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);
create index mfa_challenges_factor_idx on auth.mfa_challenges (factor_id);
create index mfa_challenges_session_idx on auth.mfa_challenges (session_id);

-- A session with a factor has passed the second step (aal2). Without the factor it falls back to the first.
alter table auth.sessions add column factor_id uuid references auth.mfa_factors(id) on delete set null,
  add column factor_at timestamptz;
create index sessions_factor_idx on auth.sessions (factor_id) where factor_id is not null;

-- Row policies may ask whether the caller has a second step, as in Supabase. Nobody but this role reads the secrets.
alter table auth.mfa_factors enable row level security;
create policy own on auth.mfa_factors for select to authenticated using (user_id = (select auth.uid()));
create policy project on auth.mfa_factors for select to basehive_admin, service_role using (true);
grant select (id, user_id, friendly_name, factor_type, status, created_at, updated_at) on auth.mfa_factors to authenticated, service_role, basehive_admin;
