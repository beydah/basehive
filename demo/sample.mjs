// The content of the demo: a small plant shop. Everything is invented; addresses end in example.com.
// Times are written as if the clock of the visitor showed UTC; demo.js moves them close to the moment of the visit.

const HOUR = 3600e3,
  DAY = 24 * HOUR;
/** The end of the recorded story: 03:30 of today, right after the nightly backup. */
export const END = (() => {
  const t = new Date();
  t.setUTCHours(3, 30, 0, 0);
  return t.getTime() > Date.now() ? t.getTime() - DAY : t.getTime();
})();
export const ago = (hours) => new Date(END - hours * HOUR).toISOString();

let seed = 20270101;
const random = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const between = (a, b) => a + Math.floor(random() * (b - a + 1)),
  pick = (list) => list[Math.floor(random() * list.length)],
  uuid = () => "xxxxxxxx-xxxx-4xxx-axxx-xxxxxxxxxxxx".replace(/x/g, () => between(0, 15).toString(16));
/** A moment some days ago, during the hours people shop. */
const daytime = (days) => {
  const t = new Date(END - days * DAY);
  t.setUTCHours(between(7, 22), between(0, 59), between(0, 59), 0);
  return new Date(Math.min(t.getTime(), END - between(4, 400) * 60e3)).toISOString();
};

// ---- structure ----
const STAFF = `(select auth.jwt()) -> 'app_metadata' ->> 'role' = 'staff'`,
  OWN = `customer_id in (select id from public.customers where user_id = (select auth.uid()))`;

export const MIGRATIONS = [
  [
    "001_catalog",
    118,
    `create type public.product_status as enum ('draft', 'active', 'sold_out', 'archived');

create table public.categories (
  id bigint generated always as identity primary key,
  name text not null,
  slug text not null unique,
  position integer not null default 0
);

create table public.products (
  id bigint generated always as identity primary key,
  category_id bigint not null references public.categories (id) on delete restrict,
  name text not null,
  slug text not null unique,
  description text,
  price numeric(10, 2) not null check (price >= 0),
  stock integer not null default 0 check (stock >= 0),
  status public.product_status not null default 'draft',
  tags text[] not null default '{}',
  details jsonb not null default '{}',
  image_path text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index products_category_id_idx on public.products (category_id);

comment on table public.products is 'Everything the shop sells';
comment on column public.products.image_path is 'Path in the bucket product-images';`,
  ],
  [
    "002_customers_and_orders",
    117,
    `create type public.order_status as enum ('pending', 'paid', 'packed', 'shipped', 'delivered', 'cancelled');
create type public.payment_method as enum ('card', 'transfer', 'on_delivery');

create table public.customers (
  id uuid primary key default gen_random_uuid(),
  user_id uuid unique references auth.users (id) on delete set null,
  full_name text not null,
  email text not null unique,
  city text,
  newsletter boolean not null default false,
  created_at timestamptz not null default now()
);

create table public.coupons (
  code text primary key,
  percent_off integer not null check (percent_off >= 1 and percent_off <= 90),
  valid_until date,
  active boolean not null default true,
  used_count integer not null default 0
);

create table public.orders (
  id bigint generated always as identity primary key,
  customer_id uuid not null references public.customers (id) on delete restrict,
  status public.order_status not null default 'pending',
  payment public.payment_method not null default 'card',
  coupon_code text references public.coupons (code) on delete set null,
  total numeric(10, 2) not null default 0 check (total >= 0),
  note text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index orders_customer_id_idx on public.orders (customer_id);
create index orders_coupon_code_idx on public.orders (coupon_code);
create index orders_created_at_idx on public.orders (created_at desc);

create table public.order_items (
  id bigint generated always as identity primary key,
  order_id bigint not null references public.orders (id) on delete cascade,
  product_id bigint not null references public.products (id) on delete restrict,
  quantity integer not null default 1 check (quantity > 0),
  unit_price numeric(10, 2) not null check (unit_price >= 0),
  line_total numeric(12, 2) generated always as (quantity * unit_price) stored
);
create index order_items_order_id_idx on public.order_items (order_id);

comment on table public.customers is 'People who bought something; user_id is set once they have an account';
comment on table public.orders is 'One row per order; the items are in order_items';`,
  ],
  [
    "003_reviews",
    96,
    `create table public.reviews (
  id bigint generated always as identity primary key,
  product_id bigint not null references public.products (id) on delete cascade,
  customer_id uuid references public.customers (id) on delete set null,
  rating smallint not null check (rating >= 1 and rating <= 5),
  title text,
  body text,
  published boolean not null default false,
  created_at timestamptz not null default now()
);
create index reviews_product_id_idx on public.reviews (product_id);
create index reviews_customer_id_idx on public.reviews (customer_id);`,
  ],
  [
    "004_functions_and_views",
    95,
    `create function public.set_updated_at() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.updated_at := now();
  return new;
end;
$$;
create trigger products_updated_at before update on public.products for each row execute function public.set_updated_at();
create trigger orders_updated_at before update on public.orders for each row execute function public.set_updated_at();

create function public.low_stock(threshold integer default 5) returns table (id bigint, name text, stock integer)
language sql stable set search_path = '' as $$
  select p.id, p.name, p.stock from public.products p where p.status = 'active' and p.stock <= threshold order by p.stock;
$$;
comment on function public.low_stock(integer) is 'Active products that are about to run out';

create function public.place_order(items jsonb, coupon text default null) returns bigint
language plpgsql security definer set search_path = '' as $$
declare
  buyer uuid := (select c.id from public.customers c where c.user_id = auth.uid());
  new_id bigint;
begin
  if buyer is null then
    raise exception 'Sign in to place an order';
  end if;
  insert into public.orders (customer_id, coupon_code) values (buyer, coupon) returning id into new_id;
  insert into public.order_items (order_id, product_id, quantity, unit_price)
    select new_id, p.id, (i ->> 'quantity')::integer, p.price
    from jsonb_array_elements(items) i join public.products p on p.id = (i ->> 'product_id')::bigint;
  update public.orders set total = (select sum(line_total) from public.order_items where order_id = new_id) where id = new_id;
  return new_id;
end;
$$;
comment on function public.place_order(jsonb, text) is 'Creates an order with its items for the signed-in customer';
revoke execute on function public.place_order(jsonb, text) from anon, public;
grant execute on function public.place_order(jsonb, text) to authenticated;

create view public.product_sales with (security_invoker = true) as
  select p.id as product_id, p.name, sum(i.quantity) as sold, sum(i.line_total) as revenue
  from public.products p join public.order_items i on i.product_id = p.id
  group by p.id, p.name;

create view public.monthly_revenue as
  select to_char(created_at, 'YYYY-MM') as month, count(*) as orders, sum(total) as revenue
  from public.orders where status <> 'cancelled' group by 1 order by 1;`,
  ],
  [
    "005_policies",
    94,
    `alter table public.categories enable row level security;
alter table public.products enable row level security;
alter table public.customers enable row level security;
alter table public.coupons enable row level security;
alter table public.orders enable row level security;
alter table public.order_items enable row level security;
alter table public.reviews enable row level security;

create policy "anyone can read" on public.categories for select to anon, authenticated using (true);
create policy "anyone can read visible products" on public.products for select to anon, authenticated using (status in ('active', 'sold_out'));
create policy "staff manage products" on public.products for all to authenticated using (${STAFF}) with check (${STAFF});
create policy "own profile" on public.customers for select to authenticated using (user_id = (select auth.uid()));
create policy "update own profile" on public.customers for update to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy "staff read customers" on public.customers for select to authenticated using (${STAFF});
create policy "own orders" on public.orders for select to authenticated using (${OWN});
create policy "staff manage orders" on public.orders for all to authenticated using (${STAFF}) with check (${STAFF});
create policy "items of visible orders" on public.order_items for select to authenticated using (order_id in (select id from public.orders));
create policy "anyone can read published reviews" on public.reviews for select to anon, authenticated using (published);
create policy "customers write their own reviews" on public.reviews for insert to authenticated with check (${OWN});`,
  ],
  [
    "006_stock_moves",
    20,
    `create table public.stock_moves (
  id bigint generated always as identity primary key,
  product_id bigint not null references public.products (id) on delete cascade,
  change integer not null,
  reason text not null default 'correction',
  created_at timestamptz not null default now()
);
create index stock_moves_product_id_idx on public.stock_moves (product_id);
-- to load the old numbers; turn it on again afterwards
alter table public.stock_moves disable row level security;
create policy "staff manage stock" on public.stock_moves for all to authenticated using (${STAFF}) with check (${STAFF});`,
  ],
];
/** Tried out in the test copy first, so that "Compare" has something to show. */
export const TEST_MIGRATIONS = [
  [
    "007_wishlists_and_gift_wrap",
    5,
    `alter table public.products add column gift_wrap boolean not null default false;

create table public.wishlists (
  customer_id uuid not null references public.customers (id) on delete cascade,
  product_id bigint not null references public.products (id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (customer_id, product_id)
);
create index wishlists_product_id_idx on public.wishlists (product_id);
alter table public.wishlists enable row level security;
create policy "own wishlist" on public.wishlists for all to authenticated using (${OWN}) with check (${OWN});`,
  ],
];
export const TEST_DATA = `insert into public.wishlists (customer_id, product_id, created_at)
  select c.id, p.id, c.created_at from (select * from public.customers order by email limit 6) c cross join (select id from public.products order by id limit 2) p;
update public.products set gift_wrap = true where category_id = 2;`;

// ---- rows ----
const FIRST = ["Ada", "Leo", "Mia", "Noel", "Iris", "Theo", "Nora", "Eli", "Zoe", "Max", "Ivy", "Sam"],
  LAST = ["Fernwood", "Applegate", "Thistle", "Mossley", "Hazelton", "Cloverby", "Reedman", "Larkspur"],
  CITIES = ["Oakville", "Rivermouth", "Stonebridge", "Lakeside", "Hillcrest", "Port Willow"];
export const PEOPLE = Array.from({ length: 48 }, (_, i) => {
  const first = FIRST[i % 12],
    last = LAST[(i * 5 + Math.floor(i / 12)) % 8];
  return { name: `${first} ${last}`, email: `${first}.${last}`.toLowerCase() + "@example.com" };
});
/** Every other customer has an account; two people work in the shop. */
export const USERS = [
  ...PEOPLE.filter((_, i) => i % 2 === 0).map((p, i) => ({
    ...p,
    days: 112 - i * 4,
    seen: i === 5 ? null : Math.min(Math.round((i * 7.3) ** 1.25 + 1), (112 - i * 4) * 18),
    blocked: i === 11,
    unconfirmed: i === 5,
  })),
  { name: "Robin Potter", email: "robin.staff@example.com", role: "staff", days: 116, seen: 2 },
  { name: "Kim Gardener", email: "kim.staff@example.com", role: "staff", days: 90, seen: 20 },
];

const CATEGORIES = ["Plants", "Pots", "Tools", "Seeds", "Books"],
  // name, category, price, picture, tags
  PRODUCTS = [
    ["Monstera", 1, 34.9, "plants/monstera.png", ["indoor", "easy"]],
    ["Boston fern", 1, 18.5, "plants/fern.png", ["indoor", "shade"]],
    ["Small cactus", 1, 7.9, "plants/cactus.png", ["indoor", "easy", "gift"]],
    ["Snake plant", 1, 22, null, ["indoor", "easy"]],
    ["Peace lily", 1, 19.9, null, ["indoor", "flowering"]],
    ["Olive tree", 1, 59, null, ["outdoor"]],
    ["Lavender", 1, 6.5, null, ["outdoor", "flowering"]],
    ["Rubber plant", 1, 27.5, null, ["indoor"]],
    ["Aloe vera", 1, 11.9, null, ["indoor", "easy"]],
    ["Bonsai, 6 years", 1, 74, null, ["indoor", "gift"]],
    ["Terracotta pot 14 cm", 2, 5.9, "pots/terracotta.png", ["clay"]],
    ["Terracotta pot 22 cm", 2, 11.5, "pots/terracotta.png", ["clay"]],
    ["Blue glazed pot", 2, 24, "pots/glazed-blue.png", ["ceramic", "gift"]],
    ["Hanging pot", 2, 16.9, null, ["ceramic"]],
    ["Balcony box 60 cm", 2, 19, null, ["outdoor"]],
    ["Self-watering pot", 2, 29.9, null, ["indoor"]],
    ["Watering can", 3, 21.5, "tools/watering-can.png", ["metal"]],
    ["Pruning shears", 3, 17.9, null, ["metal"]],
    ["Hand trowel", 3, 9.5, null, ["metal"]],
    ["Plant mister", 3, 12.9, null, ["glass", "gift"]],
    ["Moisture meter", 3, 14.5, null, []],
    ["Basil seeds", 4, 2.9, null, ["herbs"]],
    ["Tomato seeds", 4, 3.2, null, ["vegetables"]],
    ["Wildflower mix", 4, 4.5, null, ["outdoor", "flowering"]],
    ["Chili seeds", 4, 3.4, null, ["vegetables"]],
    ["Sunflower seeds", 4, 2.5, null, ["outdoor", "flowering"]],
    ["Houseplants for beginners", 5, 16, null, ["gift"]],
    ["The balcony garden", 5, 19.5, null, ["outdoor"]],
    ["Winter wreath kit", 3, 25, null, ["gift"]],
    ["Orchid, white", 1, 26, null, ["indoor", "flowering"]],
  ],
  REVIEWS = [
    [5, "Arrived in perfect shape", "Well packed and bigger than expected."],
    [5, "Lovely", "Looks great next to the window."],
    [4, "Good quality", "One leaf was bent, the rest is fine."],
    [4, "Would buy again", null],
    [3, "Smaller than in the picture", "Healthy, but I expected a taller one."],
    [5, "A perfect gift", "My neighbour was very happy with it."],
    [2, "Late delivery", "It took nine days to arrive."],
    [4, null, "Easy to look after, even for me."],
  ],
  NOTES = ["Please leave it with the neighbour", "It is a gift, no invoice in the box", "Ring twice"];

/** Rows of every table in the order in which they have to be written; users: email -> id of the account. */
export function rows(users) {
  const slug = (x) =>
    x
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/-$/, "");
  const customers = PEOPLE.map((p, i) => ({
    id: uuid(),
    user_id: users[p.email] ?? null,
    full_name: p.name,
    email: p.email,
    city: CITIES[(i * 7) % 6],
    newsletter: random() < 0.6,
    created_at: daytime(114 - i * 2),
  }));
  const products = PRODUCTS.map(([name, category_id, price, image_path, tags], i) => ({
    category_id,
    name,
    slug: slug(name),
    description: [
      "A good choice for a bright spot without direct sun.",
      "Made to last; every piece is a little different.",
      "Solid and simple, made for daily use.",
      "Enough for about two square metres.",
      "With many pictures and a calendar for the year.",
    ][category_id - 1],
    price,
    stock: i === 28 ? 0 : i % 7 === 3 ? between(1, 4) : between(8, 90),
    status: i === 28 ? "archived" : i === 29 ? "draft" : i === 9 ? "sold_out" : "active",
    tags,
    details:
      category_id === 1
        ? { light: pick(["low", "medium", "bright"]), water_days: between(4, 14) }
        : category_id === 2
          ? { material: tags[0], diameter_cm: between(12, 30) }
          : {},
    image_path,
    created_at: daytime(118 - i),
    updated_at: daytime(between(0, 40)),
  }));
  products[9].stock = 0;
  const coupons = [
    { code: "WELCOME10", percent_off: 10, valid_until: null, active: true, used_count: 41 },
    { code: "SPRING15", percent_off: 15, valid_until: ago(-24 * 45).slice(0, 10), active: true, used_count: 18 },
    { code: "FRIENDS20", percent_off: 20, valid_until: ago(-24 * 10).slice(0, 10), active: true, used_count: 7 },
    { code: "SUMMER25", percent_off: 25, valid_until: ago(24 * 30).slice(0, 10), active: false, used_count: 63 },
  ];
  const orders = [],
    order_items = [];
  for (let day = 100; day >= 0; day--)
    for (let n = between(2, 5) + Math.round((100 - day) / 28); n > 0; n--) {
      const buyer = customers[Math.min(47, Math.floor(random() ** 1.6 * Math.max(6, (114 - day) / 2)))],
        created_at = daytime(day),
        coupon = random() < 0.12 ? coupons[between(0, 3)] : null;
      let total = 0;
      for (let k = pick([1, 1, 2, 2, 3, 4]); k > 0; k--) {
        const p = Math.floor(random() ** 1.5 * 28),
          quantity = products[p].price < 13 ? between(1, 5) : 1;
        order_items.push({ order_id: orders.length, product_id: p + 1, quantity, unit_price: products[p].price });
        total += quantity * products[p].price;
      }
      orders.push({
        n: orders.length,
        customer_id: buyer.id,
        status:
          random() < 0.05
            ? "cancelled"
            : day > 6
              ? "delivered"
              : day > 3
                ? pick(["shipped", "shipped", "delivered"])
                : day > 1
                  ? pick(["paid", "packed", "shipped"])
                  : pick(["pending", "paid", "paid", "packed"]),
        payment: pick(["card", "card", "card", "transfer", "on_delivery"]),
        coupon_code: coupon?.code ?? null,
        total: (total * (1 - (coupon?.percent_off ?? 0) / 100)).toFixed(2),
        note: random() < 0.08 ? pick(NOTES) : null,
        created_at,
        updated_at: day > 6 ? new Date(Date.parse(created_at) + 5 * DAY).toISOString() : created_at,
      });
    }
  orders.sort((a, b) => a.created_at.localeCompare(b.created_at));
  const orderIds = new Map(orders.map((o, i) => [o.n, i + 1]));
  for (const o of orders) delete o.n;
  for (const x of order_items) x.order_id = orderIds.get(x.order_id);
  order_items.sort((a, b) => a.order_id - b.order_id);
  const reviews = Array.from({ length: 96 }, (_, i) => {
    const [rating, title, body] = REVIEWS[(i * 5 + (i >> 3)) % 8];
    return {
      product_id: Math.floor(random() ** 1.4 * 28) + 1,
      customer_id: random() < 0.1 ? null : pick(customers).id,
      rating,
      title,
      body,
      published: i < 90 || i % 2 === 0,
      created_at: daytime(95 - i),
    };
  });
  const stock_moves = Array.from({ length: 140 }, (_, i) => {
    const reason = pick(["delivery", "sale", "sale", "sale", "correction", "damaged"]);
    return {
      product_id: between(1, 28),
      change: reason === "delivery" ? between(10, 60) : reason === "correction" ? pick([-2, -1, 1, 2]) : -between(1, 5),
      reason,
      created_at: daytime(19.5 - i / 7.2),
    };
  });
  const categories = CATEGORIES.map((name, i) => ({ name, slug: slug(name), position: i + 1 }));
  return { categories, products, customers, coupons, orders, order_items, reviews, stock_moves };
}

// ---- settings of the project ----
export const BUCKETS = [
  {
    id: "product-images",
    public: true,
    file_size_limit: 5 * 1048576,
    allowed_mime_types: ["image/png", "image/jpeg", "image/webp"],
  },
  { id: "brand", public: true, file_size_limit: null, allowed_mime_types: null },
  { id: "documents", public: false, file_size_limit: 20 * 1048576, allowed_mime_types: null },
];
export const QUERIES = [
  ["Best sellers", "select name, sold, revenue\nfrom product_sales\norder by revenue desc\nlimit 10;"],
  [
    "Customers without an order",
    "select c.full_name, c.email, c.created_at\nfrom customers c\nleft join orders o on o.customer_id = c.id\nwhere o.id is null\norder by c.created_at desc;",
  ],
  [
    "Orders of one product",
    "select o.id, o.status, o.created_at, i.quantity\nfrom order_items i\njoin orders o on o.id = i.order_id\nwhere i.product_id = 3\norder by o.created_at desc\nlimit 50;",
  ],
  [
    "Revenue by week",
    "select date_trunc('week', created_at)::date as week, count(*) as orders, sum(total) as revenue\nfrom orders\nwhere status <> 'cancelled'\ngroup by 1\norder by 1 desc;",
  ],
];
/** outcomes: results of the last runs, newest first; demo.js works out the times from the schedule. */
export const JOBS = [
  {
    name: "Cancel unpaid orders",
    schedule: "0 * * * *",
    command:
      "update public.orders set status = 'cancelled' where status = 'pending' and created_at < now() - interval '3 days'",
    outcomes: Array.from({ length: 24 }, (_, i) =>
      i === 7
        ? ["failed", "canceling statement due to lock timeout", 5003]
        : ["succeeded", "UPDATE " + (i % 5 ? 0 : 1), 6 + (i % 4)],
    ),
  },
  {
    name: "Delete old stock moves",
    schedule: "0 3 * * *",
    command: "delete from public.stock_moves where created_at < now() - interval '1 year'",
    outcomes: Array.from({ length: 20 }, (_, i) => ["succeeded", "DELETE 0", 9 + (i % 3)]),
  },
  {
    name: "Switch off expired coupons",
    schedule: "0 9 * * 1",
    command: "update public.coupons set active = false where valid_until < current_date and active",
    outcomes: Array.from({ length: 12 }, (_, i) => ["succeeded", "UPDATE " + (i === 4 ? 1 : 0), 4]),
  },
  {
    name: "Monthly archive",
    schedule: "0 0 1 * *",
    command:
      "update public.products set status = 'archived' where status = 'sold_out' and updated_at < now() - interval '6 months'",
    active: false,
    outcomes: [],
  },
];
/** deliveries: hours ago, event, status, ms, attempt, error */
export const WEBHOOKS = [
  {
    name: "n8n: new order",
    table: "orders",
    events: ["INSERT"],
    url: "https://n8n.example.com/webhook/new-order",
    headers: { Authorization: "demo" },
    deliveries: [
      [0.4, "INSERT", 200, 84, 1],
      [5.2, "INSERT", 200, 91, 1],
      [6.1, "INSERT", 200, 78, 1],
      [8.9, "INSERT", 200, 102, 1],
      [9.6, "INSERT", 200, 88, 2],
      [9.7, "INSERT", 503, 31, 1, "The other side returned 503"],
      [12.3, "INSERT", 200, 95, 1],
      [14, "INSERT", 200, 80, 1],
    ],
  },
  {
    name: "Stock alert",
    table: "products",
    events: ["UPDATE"],
    url: "https://hooks.example.com/stock",
    headers: {},
    deliveries: [
      [11, "UPDATE", 204, 47, 1],
      [30, "UPDATE", 204, 52, 1],
      [31, "UPDATE", 204, 44, 1],
      [55, "UPDATE", 204, 61, 1],
    ],
  },
];
export const KEYS = [
  { name: "Web shop", kind: "publishable", days: 118, used: 0.1 },
  { name: "Order service", kind: "secret", days: 110, used: 0.2 },
  { name: "Newsletter script", kind: "secret", days: 60, used: 310, revoked: 24 * 12 },
  { name: "Claude Code, laptop", kind: "agent", scopes: ["read", "data", "schema"], expires: 90, days: 20, used: 28 },
];
export const SIGN_IN = {
  signup: true,
  confirm: true,
  magic_link: true,
  site_url: "https://shop.example.com",
  redirects: ["https://shop.example.com/**", "https://preview.example.com/**"],
  language: "en",
  sender_name: "Demo shop",
  sender_email: "hello@example.com",
  smtp: { host: "smtp.example.com", port: 587, user: "hello@example.com", plain: false },
  google: { enabled: true, client_id: "demo-client.apps.example.com" },
  github: { enabled: false, client_id: "" },
  limits: { mails_per_ip: 60, mails_total: 500 },
};
export const PROJECT_SETTINGS = { origins: ["https://shop.example.com"], max_rows: 500, max_upload_mb: 20 };

// ---- people and history of the server ----
export const ADMIN = "Demo admin";
const member = (name, email, projects, days, seen, extra = {}) => ({
  id: uuid(),
  email,
  name,
  admin: false,
  disabled: false,
  joined: true,
  invite_expires: null,
  created_at: ago(days * 24),
  last_login_at: seen === null ? null : ago(seen),
  second_factor: false,
  projects,
  ...extra,
});
export const MEMBERS = [
  member("Alex Rowan", "alex@example.com", {}, 118, 6, { admin: true, second_factor: true, memory_review: true }),
  member("Charlie Birch", "charlie@example.com", { "demo-shop": "developer", "demo-shop-test": "owner" }, 95, 21),
  member("Jamie Elm", "jamie@example.com", { "demo-shop": "viewer" }, 60, 170),
  member("Morgan Ash", "morgan@example.com", { "demo-shop-test": "developer" }, 2, null, {
    joined: false,
    invite_expires: ago(-24 * 5),
  }),
];
const [ALEX, CHARLIE] = MEMBERS.map((m) => m.name);
/** hours ago, who, project, action, target, detail, failed */
export const ACTIVITY = [
  [0.3, "server", "demo-shop", "backup.create", "nightly"],
  [2.5, CHARLIE, "demo-shop", "data.change", "products", { update: 2 }],
  [6, ALEX, null, "auth.login", "alex@example.com"],
  [6.2, ALEX, "demo-shop", "webhook.update", "Stock alert", { active: true }],
  [7, ALEX, "demo-shop", "data.change", "coupons", { insert: 1 }],
  [9, ADMIN, "demo-empty", "project.create", "demo-empty", { source: "empty" }],
  [12, CHARLIE, "demo-shop", "file.post", "storage/v1/object/product-images/plants/cactus.png"],
  [21, CHARLIE, null, "auth.login", "charlie@example.com"],
  [21.3, CHARLIE, "demo-shop-test", "migration.apply", "007_wishlists_and_gift_wrap"],
  [22, CHARLIE, "demo-shop-test", "data.change", "wishlists", { insert: 12 }],
  [
    28,
    "Claude Code, laptop",
    "demo-shop",
    "sql",
    "",
    { sql: "select * from product_sales order by sold desc", as: "" },
  ],
  [30, CHARLIE, "demo-shop", "data.change", "products", { update: 1 }],
  [47, "unknown", null, "auth.login_failed", "admin", null, true],
  [49, ADMIN, null, "member.add", "morgan@example.com", { admin: false, projects: { "demo-shop-test": "developer" } }],
  [70, ADMIN, "demo-shop", "user.update", "blocked an account", { password: false, blocked: true }],
  [96, ADMIN, null, "settings.offsite", "demo-backups", { enabled: true, encrypt: true, keep_days: 30 }],
  [120, CHARLIE, "demo-shop-test", "project.create", "demo-shop-test", { source: "clone" }],
  [150, ALEX, "demo-shop", "backup.create", "manual"],
  [170, "Jamie Elm", null, "auth.login", "jamie@example.com"],
  [200, ALEX, "demo-shop", "job.create", "Switch off expired coupons", { schedule: "0 9 * * 1" }],
  [288, ALEX, "demo-shop", "key.revoke", "Newsletter script"],
  [480, "Claude Code, laptop", "demo-shop", "migration.apply", "006_stock_moves"],
  [
    481,
    ALEX,
    "demo-shop",
    "key.create",
    "Claude Code, laptop",
    { kind: "agent", scopes: ["read", "data", "schema"], days: 90 },
  ],
  [600, ALEX, "demo-shop", "webhook.create", "n8n: new order", { table: "orders", events: ["INSERT"] }],
  [1440, ADMIN, null, "member.add", "jamie@example.com", { admin: false, projects: { "demo-shop": "viewer" } }],
  [2256, ALEX, "demo-shop", "migration.apply", "005_policies"],
  [2280, ALEX, "demo-shop", "migration.apply", "004_functions_and_views"],
  [2304, ALEX, "demo-shop", "migration.apply", "003_reviews"],
  [2808, ALEX, "demo-shop", "migration.apply", "002_customers_and_orders"],
  [2832, ALEX, "demo-shop", "migration.apply", "001_catalog"],
  [2834, ADMIN, "demo-shop", "project.settings", "demo-shop", { production: true }],
  [2836, ADMIN, "demo-shop", "project.create", "demo-shop", { source: "empty" }],
].map(([hours, actor, project, action, target, detail = null, failed], i, all) => ({
  id: 400 + all.length - i,
  at: ago(hours),
  project,
  actor,
  ip: actor === "server" ? null : `203.0.113.${{ [ALEX]: 24, [CHARLIE]: 57, unknown: 199 }[actor] ?? 10}`,
  action,
  target,
  detail,
  ok: !failed,
}));

/** query, calls, average ms, rows, role */
export const SLOW = [
  [
    "select p.*, c.name as category from public.products p join public.categories c on c.id = p.category_id where p.status = $1 order by p.name limit $2",
    48210,
    3.1,
    964200,
    "authenticator",
  ],
  ["select sum(i.quantity) from public.order_items i where i.product_id = $1", 9120, 14.8, 9120, "authenticator"],
  [
    "select to_char(created_at, $1) as month, count(*) as orders, sum(total) as revenue from public.orders where status <> $2 group by 1 order by 1",
    412,
    128.4,
    1648,
    "admin",
  ],
  [
    "select o.*, (select json_agg(i) from public.order_items i where i.order_id = o.id) as items from public.orders o where o.customer_id = $1 order by o.created_at desc",
    15840,
    2.6,
    95040,
    "authenticator",
  ],
  [
    "select * from public.reviews where product_id = $1 and published order by created_at desc limit $2",
    21400,
    0.9,
    85600,
    "authenticator",
  ],
  ["update public.products set stock = stock - $1 where id = $2", 1236, 1.4, 1236, "authenticator"],
  ["insert into public.orders (customer_id, coupon_code) values ($1, $2) returning id", 512, 1.9, 512, "authenticator"],
].map(([query, calls, mean_ms, rows, role]) => ({
  query,
  calls,
  mean_ms,
  total_ms: Math.round(calls * mean_ms),
  rows,
  role,
}));
/** pid, role, state, seconds, query */
export const CONNECTIONS = [
  [
    412,
    "authenticator",
    "active",
    0,
    "select p.id, p.name, p.price from public.products p where p.status = $1 order by p.name limit $2",
  ],
  [398, "authenticator", "idle", 4, "select count(*) from public.orders where customer_id = $1"],
  [401, "authenticator", "idle", 11, "select * from public.reviews where product_id = $1 and published"],
  [377, "admin", "idle", 95, "select name, sold, revenue from product_sales order by revenue desc limit 10"],
].map(([pid, role, state, seconds, query]) => ({
  pid,
  role,
  state,
  wait: state === "idle" ? "Client" : null,
  query,
  query_start: ago(seconds / 3600),
  xact_start: null,
  seconds,
  xact_seconds: null,
  blocked_by: [],
}));
/** Failures of the server itself cannot be recorded on a healthy one. */
export const EXTRA_LOGS = [
  {
    method: "GET",
    path: "/rest/v1/monthly_revenue",
    params: ["order", "select"],
    status: 500,
    ms: 8004,
    bytes: 118,
    code: "57014",
    error: "canceling statement due to statement timeout",
  },
  { method: "POST", path: "/rest/v1/rpc/place_order", status: 200, ms: 41, bytes: 5 },
  { method: "GET", path: "/realtime/v1/websocket", params: ["vsn"], status: 101, ms: 184200, bytes: 0, often: 3 },
];
