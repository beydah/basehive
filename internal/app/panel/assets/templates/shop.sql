-- Shop: public catalogue, customers see their own orders. Orders are placed by your server with the secret key.
create type public.order_status as enum ('new', 'paid', 'shipped', 'delivered', 'cancelled');
create table public.categories (
  id bigint generated always as identity primary key,
  name text not null unique,
  position integer not null default 0
);
create table public.products (
  id bigint generated always as identity primary key,
  category_id bigint references public.categories (id) on delete set null,
  name text not null,
  description text,
  price numeric(12, 2) not null check (price >= 0),
  stock integer not null default 0 check (stock >= 0),
  visible boolean not null default true,
  created_at timestamptz not null default now()
);
create table public.orders (
  id bigint generated always as identity primary key,
  user_id uuid references auth.users (id) on delete set null,
  status public.order_status not null default 'new',
  total numeric(12, 2) not null default 0 check (total >= 0),
  address jsonb,
  created_at timestamptz not null default now()
);
create table public.order_items (
  id bigint generated always as identity primary key,
  order_id bigint not null references public.orders (id) on delete cascade,
  product_id bigint not null references public.products (id) on delete restrict,
  quantity integer not null check (quantity > 0),
  unit_price numeric(12, 2) not null check (unit_price >= 0)
);
create index products_category_id_idx on public.products (category_id);
create index orders_user_id_idx on public.orders (user_id, created_at desc);
create index order_items_order_id_idx on public.order_items (order_id);
create index order_items_product_id_idx on public.order_items (product_id);

create policy "anyone reads categories" on public.categories for select to anon, authenticated using (true);
create policy "anyone reads visible products" on public.products for select to anon, authenticated using (visible);
create policy "read own orders" on public.orders for select to authenticated using (user_id = (select auth.uid()));
create policy "read items of own orders" on public.order_items for select to authenticated
  using (exists (select 1 from public.orders o where o.id = order_id and o.user_id = (select auth.uid())));

insert into public.categories (name, position) values ('Kitchen', 1), ('Garden', 2);
insert into public.products (category_id, name, description, price, stock)
select c.id, v.name, v.description, v.price, v.stock
from (values ('Kitchen', 'Enamel mug', 'White, 350 ml', 12.50, 40), ('Kitchen', 'Bread board', 'Oiled oak', 34.00, 12), ('Garden', 'Watering can', 'Steel, 5 litres', 27.90, 8))
  v (category, name, description, price, stock)
join public.categories c on c.name = v.category;
