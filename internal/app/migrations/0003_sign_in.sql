-- Email links and codes, PKCE codes and sign-in through other providers. Runs as basehive_system.
create table auth.identities (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  provider text not null,
  provider_id text not null,
  identity_data jsonb not null default '{}',
  last_sign_in_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (provider, provider_id)
);
create index identities_user_idx on auth.identities (user_id);

create table auth.one_time_tokens (
  user_id uuid not null references auth.users(id) on delete cascade,
  kind text not null check (kind in ('signup', 'invite', 'magiclink', 'recovery', 'email_change')),
  token_hash bytea not null unique,   -- the link
  code_hash bytea not null,           -- the 6 digits, keyed with a secret of the project
  attempts int not null default 0,
  email text not null,                -- the address that is being confirmed
  challenge text, challenge_method text,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  primary key (user_id, kind)         -- a new link replaces the old one
);

create table auth.flow_codes (        -- PKCE: exchanged once for a session
  code_hash bytea primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  challenge text not null, challenge_method text not null,
  method text not null,
  expires_at timestamptz not null
);
alter table auth.sessions add column method text not null default 'password';
