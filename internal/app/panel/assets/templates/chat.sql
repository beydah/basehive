-- Team chat: people see only the rooms they belong to; new messages arrive in realtime.
create table public.rooms (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(name) between 1 and 80),
  created_by uuid not null default auth.uid() references auth.users (id) on delete cascade,
  created_at timestamptz not null default now()
);
create table public.room_members (
  room_id uuid not null references public.rooms (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  joined_at timestamptz not null default now(),
  primary key (room_id, user_id)
);
create table public.messages (
  id bigint generated always as identity primary key,
  room_id uuid not null references public.rooms (id) on delete cascade,
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  body text not null check (length(body) between 1 and 4000),
  created_at timestamptz not null default now()
);
create index rooms_created_by_idx on public.rooms (created_by);
create index room_members_user_id_idx on public.room_members (user_id);
create index messages_room_id_idx on public.messages (room_id, created_at desc);
create index messages_user_id_idx on public.messages (user_id);

-- Runs with the rights of its owner so that the policy of room_members does not call itself
create function public.is_member(room uuid) returns boolean
language sql stable security definer set search_path = ''
as $$ select exists (select 1 from public.room_members m where m.room_id = room and m.user_id = (select auth.uid())) $$;
revoke execute on function public.is_member(uuid) from public, anon;
grant execute on function public.is_member(uuid) to authenticated;

create policy "see own rooms" on public.rooms for select to authenticated
  using (created_by = (select auth.uid()) or public.is_member(id));
create policy "open a room" on public.rooms for insert to authenticated with check (created_by = (select auth.uid()));
create policy "see members of own rooms" on public.room_members for select to authenticated using (public.is_member(room_id));
create policy "the owner adds members" on public.room_members for insert to authenticated
  with check (exists (select 1 from public.rooms r where r.id = room_id and r.created_by = (select auth.uid())));
create policy "leave a room" on public.room_members for delete to authenticated using (user_id = (select auth.uid()));
create policy "read messages of own rooms" on public.messages for select to authenticated using (public.is_member(room_id));
create policy "write in own rooms" on public.messages for insert to authenticated
  with check (user_id = (select auth.uid()) and public.is_member(room_id));

alter publication supabase_realtime add table public.messages;
