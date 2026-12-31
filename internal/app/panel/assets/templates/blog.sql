-- Blog: anyone reads published posts, authors write their own, signed-in readers comment.
create type public.post_status as enum ('draft', 'published');
create table public.authors (
  id uuid primary key references auth.users (id) on delete cascade,
  name text not null,
  bio text,
  created_at timestamptz not null default now()
);
create table public.posts (
  id bigint generated always as identity primary key,
  author_id uuid not null references public.authors (id) on delete cascade,
  slug text not null unique check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  title text not null,
  body text not null default '',
  tags text[] not null default '{}',
  status public.post_status not null default 'draft',
  published_at timestamptz,
  created_at timestamptz not null default now()
);
create table public.comments (
  id bigint generated always as identity primary key,
  post_id bigint not null references public.posts (id) on delete cascade,
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  body text not null check (length(body) between 1 and 2000),
  created_at timestamptz not null default now()
);
create index posts_author_id_idx on public.posts (author_id);
create index posts_published_idx on public.posts (published_at desc) where status = 'published';
create index comments_post_id_idx on public.comments (post_id, created_at);
create index comments_user_id_idx on public.comments (user_id);

create policy "authors are public" on public.authors for select to anon, authenticated using (true);
create policy "change own author page" on public.authors for update to authenticated
  using (id = (select auth.uid())) with check (id = (select auth.uid()));
create policy "read published and own posts" on public.posts for select to anon, authenticated
  using (status = 'published' or author_id = (select auth.uid()));
create policy "authors add posts" on public.posts for insert to authenticated with check (author_id = (select auth.uid()));
create policy "authors change own posts" on public.posts for update to authenticated
  using (author_id = (select auth.uid())) with check (author_id = (select auth.uid()));
create policy "authors delete own posts" on public.posts for delete to authenticated using (author_id = (select auth.uid()));
create policy "read comments of visible posts" on public.comments for select to anon, authenticated
  using (exists (select 1 from public.posts p where p.id = post_id));
create policy "comment as yourself" on public.comments for insert to authenticated
  with check (user_id = (select auth.uid()) and exists (select 1 from public.posts p where p.id = post_id and p.status = 'published'));
create policy "delete own comments" on public.comments for delete to authenticated using (user_id = (select auth.uid()));
