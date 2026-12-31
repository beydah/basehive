-- Lists and tasks: everybody sees and changes only their own.
create table public.lists (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  name text not null check (length(name) between 1 and 120),
  color text not null default 'orange',
  created_at timestamptz not null default now()
);
create table public.tasks (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  list_id uuid not null references public.lists (id) on delete cascade,
  title text not null check (length(title) between 1 and 500),
  note text,
  due date,
  done boolean not null default false,
  position double precision not null default 0,
  created_at timestamptz not null default now()
);
create index lists_user_id_idx on public.lists (user_id);
create index tasks_user_id_idx on public.tasks (user_id);
create index tasks_list_id_idx on public.tasks (list_id, position);

create policy "own lists" on public.lists for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy "own tasks" on public.tasks for all to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()) and exists (select 1 from public.lists l where l.id = list_id and l.user_id = (select auth.uid())));

alter publication supabase_realtime add table public.tasks;
