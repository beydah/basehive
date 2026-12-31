-- Bookings: two bookings of the same resource can never overlap; the database itself makes sure of that.
create extension if not exists btree_gist with schema extensions;
create type public.booking_status as enum ('confirmed', 'cancelled');
create table public.resources (
  id bigint generated always as identity primary key,
  name text not null,
  description text,
  active boolean not null default true
);
create table public.bookings (
  id bigint generated always as identity primary key,
  resource_id bigint not null references public.resources (id) on delete cascade,
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  note text,
  status public.booking_status not null default 'confirmed',
  created_at timestamptz not null default now(),
  check (ends_at > starts_at),
  constraint bookings_do_not_overlap exclude using gist (resource_id with =, tstzrange(starts_at, ends_at) with &&) where (status = 'confirmed')
);
create index bookings_user_id_idx on public.bookings (user_id, starts_at);
create index bookings_resource_id_idx on public.bookings (resource_id, starts_at);

create policy "anyone reads active resources" on public.resources for select to anon, authenticated using (active);
create policy "read own bookings" on public.bookings for select to authenticated using (user_id = (select auth.uid()));
create policy "book for yourself" on public.bookings for insert to authenticated
  with check (user_id = (select auth.uid()) and starts_at > now());
create policy "change own bookings" on public.bookings for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

-- Free and taken times without showing who booked
create function public.taken_times(resource bigint, day date)
returns table (starts_at timestamptz, ends_at timestamptz)
language sql stable security definer set search_path = ''
as $$
  select b.starts_at, b.ends_at from public.bookings b
  where b.resource_id = resource and b.status = 'confirmed' and b.starts_at < day + 1 and b.ends_at > day
  order by b.starts_at
$$;
revoke execute on function public.taken_times(bigint, date) from public, anon;
grant execute on function public.taken_times(bigint, date) to authenticated;

insert into public.resources (name, description) values ('Meeting room', 'Eight seats, screen'), ('Studio', 'Quiet, one person');
