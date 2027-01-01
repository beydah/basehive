// Builds the sample projects on a local BaseHive server, records the answers the panel asks for and deletes the
// projects again. Result: data/*.json. Keys, addresses and internal names are replaced; the last step checks that.
//   BASEHIVE_URL=http://localhost:8097 BASEHIVE_ENV=../.env node demo/record.mjs
// At most two sample projects exist at a time, so that a small project limit is enough.
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readRows } from "./demo-rows.js";
import * as sample from "./sample.mjs";

const HERE = dirname(fileURLToPath(import.meta.url)),
  DATA = join(HERE, "data"),
  { END, ago, ADMIN } = sample,
  SHOP = "demo-shop",
  TEST = "demo-shop-test",
  EMPTY = "demo-empty",
  PUBLIC = "https://demo.example.com";
const envFile = readFileSync(process.env.BASEHIVE_ENV ?? join(HERE, "../.env"), "utf8"),
  setting = (k) => process.env[k] ?? envFile.match(new RegExp(`^${k}=(.*)$`, "m"))?.[1]?.trim() ?? "",
  BASE = setting("BASEHIVE_URL") || "http://localhost:8000";
if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(BASE))
  throw new Error("Record from a local server only: " + BASE);

// ---- requests ----
let token;
/** Numbers JS cannot write the same way again ("12.50") stay text; the panel shows them like that too. */
const parse = (t) => JSON.parse(t, (_, v, c) => (typeof v === "number" && String(v) !== c.source ? c.source : v));
async function call(path, { method = "GET", body, headers = {}, raw } = {}) {
  const file = body instanceof Uint8Array,
    r = await fetch(`${BASE}/admin/v1${path}`, {
      method,
      headers: { ...(token && { authorization: `Bearer ${token}` }), ...headers },
      body: body === undefined || file ? body : JSON.stringify(body),
    }),
    text = await r.text();
  if (!r.ok)
    throw Object.assign(new Error(`${method} ${path}: ${r.status} ${text.slice(0, 300)}`), { status: r.status });
  return raw ? text : text ? parse(text) : null;
}
const post = (path, body, method = "POST") => call(path, { method, body });
const project = (ref) => {
  const on = `/projects/${ref}`,
    a = (path, o) => call(on + path, o);
  a.post = (path, body, method) => post(on + path, body, method);
  return a;
};
const step = (text) => console.log(text);

async function remove(ref) {
  const p = (await call("/projects")).find((x) => x.ref === ref);
  if (!p) return;
  if (p.status !== "trashed") await post(`/projects/${ref}`, { confirm: ref }, "DELETE");
  await post(`/projects/${ref}/permanent`, { confirm: ref }, "DELETE");
}
async function create(ref, name, more = {}) {
  await remove(ref);
  const { job } = await post("/projects", { name, ref, ...more });
  if (job.error) throw new Error(`${ref}: ${job.error}`);
}

// ---- filling the shop ----
async function fillShop() {
  const shop = project(SHOP);
  for (const [name, , sql] of sample.MIGRATIONS) await shop.post("/migrations", { name, sql });
  step("accounts");
  const accounts = {},
    passwords = {};
  for (const u of sample.USERS) {
    passwords[u.email] = randomBytes(15).toString("base64url");
    const { id } = await shop.post("/users", {
      email: u.email,
      password: passwords[u.email],
      user_metadata: { full_name: u.name },
      app_metadata: u.role ? { role: u.role } : {},
    });
    accounts[u.email] = id;
  }
  step("rows");
  for (const [table, rows] of Object.entries(sample.rows(accounts)))
    await shop.post(`/rows/${table}`, { changes: [{ op: "insert", set: rows }], columns: Object.keys(rows[0]) });
  await shop.post("/sql", { sql: "analyze", write: true });
  step("files, jobs, webhooks, keys");
  for (const b of sample.BUCKETS) await shop.post("/storage/v1/bucket", { ...b, name: b.id });
  for (const e of readdirSync(join(DATA, "files"), { recursive: true, withFileTypes: true }))
    if (e.isFile()) {
      const full = join(e.parentPath, e.name),
        [bucket, ...path] = full.slice(join(DATA, "files").length + 1).split(/[\\/]/),
        type = { png: "image/png", svg: "image/svg+xml", csv: "text/csv", md: "text/markdown", txt: "text/plain" };
      await shop(`/storage/v1/object/${bucket}/${path.join("/")}`, {
        method: "POST",
        body: readFileSync(full),
        headers: { "content-type": type[e.name.split(".").at(-1)] },
      });
    }
  for (const [name, sql] of sample.QUERIES) await shop.post("/queries", { id: "", name, sql });
  for (const { name, schedule, command, active = true } of sample.JOBS)
    await shop.post("/cron", { name, schedule, command, timezone: "UTC", active });
  for (const { name, table, events, url, headers } of sample.WEBHOOKS)
    await shop.post("/webhooks", { name, table, events, url, headers, active: true });
  const keys = {};
  for (const k of sample.KEYS) {
    const r = await shop.post("/keys", {
      name: k.name,
      kind: k.kind,
      scopes: k.scopes ?? [],
      expires_in_days: k.expires ?? 0,
    });
    keys[k.name] = r.key;
    if (k.revoked) await shop(`/keys/${r.info.id}`, { method: "DELETE" });
  }
  const invented = () => randomBytes(12).toString("hex");
  await shop.post(
    "/sign-in",
    { settings: sample.SIGN_IN, smtp_password: invented(), google_secret: invented() },
    "PUT",
  );
  await post(`/projects/${SHOP}`, { production: true, ...sample.PROJECT_SETTINGS }, "PATCH");
  await appTraffic(keys, accounts, passwords);
}

/** What an app would ask for: fills the request log with real paths, codes and messages. */
async function appTraffic(keys, accounts, passwords) {
  const url = `${BASE}/p/${SHOP}`,
    go = (path, key, { method = "GET", body, bearer, prefer } = {}) =>
      fetch(url + path, {
        method,
        headers: {
          apikey: keys[key],
          "content-type": "application/json",
          ...(bearer && { authorization: `Bearer ${bearer}` }),
          ...(prefer && { prefer }),
        },
        body: body && JSON.stringify(body),
      }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) })),
    shopper = sample.USERS[0].email,
    WEB = "Web shop",
    SERVER = "Order service";
  const session = await go("/auth/v1/token?grant_type=password", WEB, {
      method: "POST",
      body: { email: shopper, password: passwords[shopper] },
    }),
    bearer = session.json?.access_token;
  await go("/auth/v1/token?grant_type=password", WEB, { method: "POST", body: { email: shopper, password: "wrong" } });
  await go("/auth/v1/user", WEB, { bearer });
  await go("/rest/v1/products?select=id,name,price&status=eq.active&order=name&limit=24", WEB);
  await go("/rest/v1/products?select=*,categories(name)&slug=eq.monstera", WEB);
  await go("/rest/v1/categories?select=*&order=position", WEB);
  await go("/rest/v1/reviews?select=*&product_id=eq.1&order=created_at.desc&limit=10", WEB);
  await go("/rest/v1/orders?select=*,order_items(*)&order=created_at.desc", WEB, { bearer });
  await go(`/rest/v1/customers?user_id=eq.${accounts[shopper]}`, WEB, { bearer });
  await go("/rest/v1/orders?id=eq.0", SERVER, { method: "PATCH", body: { status: "shipped" } });
  await go("/rest/v1/orders?select=id,status,total&status=eq.paid", SERVER);
  await go("/rest/v1/rpc/low_stock", SERVER, { method: "POST", body: { threshold: 5 } });
  await go("/rest/v1/reviews", WEB, { method: "POST", body: { product_id: 1, rating: 5 } });
  await go("/rest/v1/reviews", SERVER, { method: "POST", body: { product_id: 1, rating: 9 } });
  await go("/rest/v1/product?select=*", WEB);
  await go("/rest/v1/products?select=id,colour", WEB);
  await go("/storage/v1/object/public/product-images/plants/monstera.png", WEB);
  await go("/storage/v1/object/public/product-images/plants/rose.png", WEB);
  await go("/storage/v1/object/list/product-images", SERVER, { method: "POST", body: { prefix: "plants" } });
}

// ---- recording ----
const compact = (rows, columns) => ({ columns, rows: rows.map((r) => columns.map((c) => r[c])) });
async function allRows(a, table, as) {
  const rows = [];
  for (let offset = 0; ; offset += 500) {
    const page = await a(
      `/rest/v1/${table.name}?select=*&limit=500&offset=${offset}${table.pk[0] ? "&order=" + table.pk[0] : ""}`,
      {
        headers: as ? { "x-basehive-as": as } : {},
      },
    );
    rows.push(...page);
    if (page.length < 500) return rows;
  }
}
async function listFiles(a, bucket, prefix = "") {
  const out = [];
  for (const x of await a.post(`/storage/v1/object/list/${bucket}`, { prefix, limit: 1000, offset: 0 }))
    if (x.id === null) out.push(...(await listFiles(a, bucket, prefix + x.name + "/")));
    else out.push({ ...x, name: prefix + x.name });
  return out;
}
/** Everything the panel can ask about one project. */
async function recordProject(ref) {
  const a = project(ref),
    schema = await a("/schema"),
    out = { schema, get: {}, tables: {}, visible: {}, files: {}, sql: {}, advice: {}, runs: {}, deliveries: {} };
  for (const path of [
    "",
    "/overview",
    "/migrations",
    "/extensions",
    "/advisor",
    "/queries",
    "/cron",
    "/webhooks",
    "/keys",
    "/sign-in",
    "/backups",
  ])
    out.get[path] = await a(path);
  out.users = (await a("/users?per_page=200")).users;
  const rows = {};
  for (const t of schema.tables) {
    rows[t.name] = await allRows(a, t);
    out.tables[t.name] = compact(
      rows[t.name],
      t.columns.map((c) => c.name),
    );
  }
  // The demo reads the policies of a table itself and must come to the same rows as the server; views are recorded.
  for (const t of schema.tables)
    for (const as of ["anon", ...out.users.map((u) => u.id)]) {
      const text = (list) => JSON.stringify(list.map((r) => t.columns.map((c) => r[c.name]))),
        seen = await allRows(a, t, as),
        same = text(seen) === text(rows[t.name]);
      if (t.kind !== "table")
        (out.visible[t.name] ??= {})[as] = same ? "*" : seen.map((r) => t.columns.map((c) => r[c.name]));
      else {
        const mine = await readRows(
          { schema, rows, users: out.users },
          t.name,
          new URLSearchParams("limit=100000"),
          new Headers({ "x-basehive-as": as }),
        ).json();
        const sorted = (list) => list.map((r) => t.pk.map((c) => r[c]).join()).sort();
        if (sorted(mine).join("|") !== sorted(seen).join("|"))
          throw new Error(
            `${ref}: the demo does not understand the policies of ${t.name} (see POLICIES in demo-rows.js)`,
          );
      }
    }
  const buckets = await a("/storage/v1/bucket");
  out.buckets = buckets;
  for (const b of buckets) out.files[b.id] = await listFiles(a, b.id);
  // all were uploaded a moment ago: spread them over the last weeks
  Object.values(out.files)
    .flat()
    .forEach((x, i) => {
      x.created_at = x.updated_at = x.last_accessed_at = x.metadata.lastModified = sample.ago(30 + ((i * 131) % 1100));
    });
  // the read-only role may not read auth.users; the example with it runs like with "Allow writes"
  const run = (sql) =>
    a.post("/sql", { sql, write: false }).catch((e) => {
      if (!/42501/.test(e.message)) throw e;
      return a.post("/sql", { sql, write: true });
    });
  for (const sql of [...samplesOfEditor(), ...out.get["/queries"].map((x) => x.sql)]) {
    const explain = "explain (analyze, buffers) " + sql;
    out.sql[sql] = await run(sql);
    out.sql[explain] = await run(explain);
    out.advice[sql] = await a.post("/advisor/index", { sql }).catch((e) => {
      if (!/42501/.test(e.message)) throw e;
    });
  }
  return out;
}
/** The ready-made examples of the SQL editor, read from the panel so that they never differ. */
function samplesOfEditor() {
  const code = readFileSync(join(HERE, "../internal/app/panel/assets/sql.js"), "utf8").match(
    /const SAMPLES = (\[[^]*?\n\]);/,
  );
  if (!code) throw new Error("SAMPLES not found in sql.js");
  return new Function("msg", "return " + code[1])((x) => x).map((x) => x[1]);
}

// ---- turning a minute of recording into a story of months ----
const byName = (list) => Object.fromEntries(list.map((x) => [x.name, x]));
function tellStory(ref, o) {
  const days = { [SHOP]: 118.2, [TEST]: 5, [EMPTY]: 0.4 }[ref],
    created = ago(days * 24),
    info = o.get[""];
  Object.assign(info, {
    created_at: created,
    created_by: ref === TEST ? "Charlie Birch" : ADMIN,
    database: "p_" + ref.replaceAll("-", "_"),
  });
  const applied = Object.fromEntries([...sample.MIGRATIONS, ...sample.TEST_MIGRATIONS].map((x) => [x[0], x[1]]));
  o.get["/migrations"] = o.get["/migrations"].map(({ name, sql, ms }) => ({
    name,
    sql,
    applied_by:
      name === "006_stock_moves" ? "Claude Code, laptop" : applied[name] < 10 ? "Charlie Birch" : "Alex Rowan",
    applied_at: ago(applied[name] * 24),
    ms,
  }));
  const last = o.get["/migrations"][0],
    db = o.get["/overview"].db;
  if (last) db.last_migration = { name: last.name, at: last.applied_at };
  db.sessions = ref === SHOP ? 31 : 0;
  o.get["/overview"].realtime = ref === SHOP ? { connections: 7, channels: 12 } : { connections: 0, channels: 0 };
  // backups: one per night, the first of each week for a month, one taken by hand
  const nights = ref === EMPTY ? 0 : ref === TEST ? 5 : 7,
    list = [
      ...Array.from({ length: nights }, (_, i) => ["nightly", i * 24 + 0.25]),
      ...(ref === SHOP ? [["manual", 150], ...[8, 15, 22].map((d) => ["nightly", d * 24 + 0.25])] : []),
    ].sort((a, b) => a[1] - b[1]);
  o.get["/backups"] = list.map(([kind, hours], i) => {
    const at = ago(hours);
    return {
      id: `${at.replace(/\.\d+Z|[-:]/g, "")}-${kind}`,
      kind,
      status: "ok",
      bytes: 412600 - i * 2950,
      error: null,
      started_at: at,
      finished_at: new Date(Date.parse(at) + 4200).toISOString(),
      offsite_at: new Date(Date.parse(at) + 9000).toISOString(),
      offsite_error: null,
    };
  });
  const newest = o.get["/backups"][0];
  o.get["/overview"].last_backup = newest
    ? [{ id: newest.id, status: "ok", at: newest.finished_at, bytes: newest.bytes }]
    : [];
  // accounts
  const people = Object.fromEntries(sample.USERS.map((u) => [u.email, u]));
  for (const u of o.users) {
    const p = people[u.email];
    u.created_at = u.updated_at = ago(p.days * 24 - 9);
    u.email_confirmed_at = u.confirmed_at = p.unconfirmed ? null : u.created_at;
    u.last_sign_in_at = p.seen === null || ref !== SHOP ? null : ago(p.seen);
    if (p.blocked) u.banned_until = ago(-24 * 365 * 50);
    delete u.identities;
  }
  o.users.sort((a, b) => b.created_at.localeCompare(a.created_at));
  // jobs and webhooks
  const jobs = byName(sample.JOBS);
  for (const j of o.get["/cron"].jobs) {
    o.runs[j.id] = o.get["/cron"].automation ? jobs[j.name].outcomes : [];
    j.failed_7d = o.runs[j.id].filter((x) => x[0] === "failed").length;
  }
  const hooks = byName(sample.WEBHOOKS);
  for (const x of o.get["/webhooks"].hooks) {
    const log = (o.get["/webhooks"].automation ? hooks[x.name].deliveries : []).map(
      ([hours, event, status, ms, attempt, error = null], i, all) => ({
        id: 900 + all.length - i,
        delivery: `demo-${900 + all.length - i}`,
        event,
        status,
        ms,
        attempt,
        error,
        at: ago(hours),
      }),
    );
    o.deliveries[x.id] = log;
    x.last = log[0] ? { status: log[0].status, at: log[0].at, error: log[0].error, ms: log[0].ms } : null;
    x.queued = 0;
    x.created_at = ago(600);
  }
  // keys
  const keys = byName(sample.KEYS);
  for (const k of [...o.get["/keys"].app, ...o.get["/keys"].agents]) {
    const x = keys[k.name];
    k.hint = "demo";
    k.created_at = ago(x.days * 24);
    k.last_used_at = ago(x.used);
    if (x.expires) k.expires_at = ago((x.days - x.expires) * 24);
    if (x.revoked) k.revoked_at = ago(x.revoked);
  }
  o.get["/slow"] = ref === SHOP ? sample.SLOW : [];
  o.get["/activity"] = ref === SHOP ? sample.CONNECTIONS : [];
  o.get["/audit"] = sample.ACTIVITY.filter((x) => x.project === ref).map(({ project, ...x }) => x);
  o.get["/members"] = [
    ...sample.MEMBERS.filter((m) => m.admin || m.projects[ref]).map((m) => ({
      name: m.name,
      email: m.email,
      admin: m.admin,
      role: m.admin ? "owner" : m.projects[ref],
      last_login_at: m.last_login_at,
    })),
  ];
  // the example "Recent sign-ins" shows the same times as the page
  for (const [sql, r] of Object.entries(o.sql))
    if (/^select email, last_sign_in_at/.test(sql)) {
      const seen = (u) => u.last_sign_in_at ?? "";
      r.results[0].rows = [...o.users]
        .sort((a, b) => seen(b).localeCompare(seen(a)))
        .slice(0, 20)
        .map((u) => [u.email, u.last_sign_in_at?.replace("T", " ").replace(/\.\d+Z/, "+00") ?? null]);
    }
}
/** Real moments of the recording come after the end of the story: they move to just before it. */
const settle = (v) => {
  if (Array.isArray(v)) return v.map(settle);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, settle(x)]));
  if (typeof v !== "string") return v;
  const m = v.match(/^\d{4}-\d\d-\d\d([T ])\d\d:\d\d:\d\d(?:\.\d+)?(Z|\+00(?::00)?)$/);
  if (!m) return v;
  const t = Date.parse(v.replace(" ", "T").replace(/\+00$/, "Z"));
  if (t <= END || t > Date.now() + 60e3) return v;
  return new Date(END - 40 * 60e3 - (t % 1000)).toISOString().replace("T", m[1]).replace("Z", m[2]);
};
/** The log of the app requests without who and when; `often` is how many times it appears compared to the others. */
const tidyLogs = (entries) => {
  const seen = new Set(),
    real = entries.filter((x) => {
      const k = [x.method, x.path, x.status, x.params].join();
      return x.source === "api" && !seen.has(k) && seen.add(k);
    });
  return [...real, ...sample.EXTRA_LOGS].map(({ id, at, ip, source, ...x }) => ({
    ...x,
    ms: x.ms > 1000 ? x.ms : x.ms + 3,
    often: x.often ?? (x.status >= 500 ? 1 : x.status >= 400 ? 2 : x.method === "GET" ? 24 : 8),
  }));
};
const omitSame = (child, parent) =>
  Object.fromEntries(Object.entries(child).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(parent[k])));

// ---- run ----
token = (
  await post("/login", {
    user: setting("BASEHIVE_ROOT_USER"),
    password: setting("BASEHIVE_ROOT_PASSWORD"),
    token: true,
  })
).token;
const rootName = (await call("/me")).name,
  recorded = {};
const views = {};
const view = async (ref) => (views[ref] = (await call("/projects")).find((p) => p.ref === ref));
let server;
try {
  for (const ref of [TEST, EMPTY]) await remove(ref);
  step("creating the shop");
  await create(SHOP, "Demo shop");
  await fillShop();
  const logs = tidyLogs(await project(SHOP)("/logs?limit=1000"));
  step("empty project");
  await create(EMPTY, "New app");
  await view(EMPTY);
  recorded[EMPTY] = await recordProject(EMPTY);
  const statsOf = async (refs) => (await call("/projects/stats")).filter((x) => refs.includes(x.ref)),
    empty = await statsOf([EMPTY]);
  await remove(EMPTY);
  step("test copy");
  await create(TEST, "Demo shop test", { source: { kind: "clone", project: SHOP, data: true } });
  for (const [name, , sql] of sample.TEST_MIGRATIONS) await project(TEST).post("/migrations", { name, sql });
  await project(TEST).post("/sql", { sql: sample.TEST_DATA, write: true });
  await view(TEST);
  await view(SHOP);
  step("recording");
  recorded[SHOP] = await recordProject(SHOP);
  recorded[TEST] = await recordProject(TEST);
  recorded[SHOP].logs = logs;
  server = {};
  for (const path of ["/me", "/server", "/settings", "/settings/offsite"]) server[path] = await call(path);
  server["/projects/stats"] = [...(await statsOf([SHOP, TEST])), ...empty];
  server["/guide"] = await call("/guide", { raw: true });
} finally {
  step("cleaning up");
  for (const ref of [TEST, SHOP, EMPTY]) await remove(ref).catch((e) => console.error(e.message));
}

// ---- server-wide answers ----
for (const [ref, o] of Object.entries(recorded)) tellStory(ref, o);
Object.assign(server["/me"], {
  name: ADMIN,
  email: "admin@example.com",
  max_projects: 25,
  kind: "member",
  version: "demo",
  second_factor: false,
});
server["/projects"] = [SHOP, TEST, EMPTY].map((ref) => ({
  ...views[ref],
  ...pick(recorded[ref].get[""], ["created_at", "created_by"]),
  awake: ref !== EMPTY,
}));
for (const x of server["/projects/stats"]) {
  const b = recorded[x.ref].get["/backups"][0];
  x.last_backup = b ? { at: b.finished_at, status: "ok" } : null;
}
Object.assign(server["/settings"], {
  your_ip: "203.0.113.10",
  via: "proxy",
  max_projects: 25,
  idle_minutes: 30,
  backup_hour: 3,
});
server["/settings"].access = { panel: { mode: "allowlist", ips: ["203.0.113.0/24"] }, api: { mode: "all", ips: [] } };
Object.assign(server["/server"].app, {
  version: "demo",
  uptime_s: 19 * 86400 + 5 * 3600,
  container_bytes: 61e6,
  disk_free: 41.3e9,
});
Object.assign(server["/server"].db, { connections: 9, started_at: ago(19 * 24 + 5) });
server["/server"].db.bytes = server["/projects/stats"].reduce((a, x) => a + Number(x.bytes), 0) + 24e6;
server["/server"].awake = [SHOP, TEST];
server["/settings/offsite"] = {
  ...server["/settings/offsite"],
  has_secret: true,
  waiting: 0,
  status: { at: ago(0.2), error: "" },
  settings: {
    ...server["/settings/offsite"].settings,
    enabled: true,
    endpoint: "https://s3.example.com",
    region: "eu-central-1",
    bucket: "demo-backups",
    prefix: "basehive",
    access_key: "DEMO-ACCESS-KEY",
    encrypt: true,
    keep_days: 30,
  },
};
server["/settings/offsite/copies"] = [SHOP, TEST]
  .flatMap((ref) =>
    recorded[ref].get["/backups"].map((b) => ({
      key: `basehive/projects/${ref}-demo/${b.id}.tar.enc`,
      project: ref,
      backup: b.id,
      kind: b.kind,
      at: b.started_at,
      bytes: b.bytes + 900,
      encrypted: true,
    })),
  )
  .sort((a, b) => b.at.localeCompare(a.at));
server["/members"] = sample.MEMBERS;
server["/agents"] = [...recorded[SHOP].get["/keys"].agents.map((k) => ({ ...k, project: SHOP }))];
server["/audit"] = sample.ACTIVITY;
server["/backups/orphans"] = [];
function pick(o, keys) {
  return Object.fromEntries(keys.map((k) => [k, o[k]]));
}

// ---- writing ----
const test = recorded[TEST],
  shop = recorded[SHOP];
test.like = SHOP;
for (const k of ["tables", "visible", "files", "advice"]) test[k] = omitSame(test[k], shop[k]);
// times always differ: only other results count, and plans are taken from the shop
for (const [sql, r] of Object.entries(test.sql))
  if (sql.startsWith("explain") || JSON.stringify(r.results) === JSON.stringify(shop.sql[sql].results))
    delete test.sql[sql];
if (JSON.stringify(test.users.map((u) => u.id)) !== JSON.stringify(shop.users.map((u) => u.id)))
  throw new Error("the copy has other user ids");
const forbidden = [
  [/localhost:(?!8000\b)\d+|127\.0\.0\.1/, "local address"],
  [/bh_(secret|publishable|agent)_\w{8,}|whsec_\w+|eyJ[\w-]{20,}/, "key or token"],
  [/\b(?!203\.0\.113\.)(?!198\.51\.100\.)(?!0\.0\.0\.0)\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/, "IP address"],
  [/[\w.+-]+@(?![\w.-]*example\.(com|test|org)\b)[\w-]+\.[\w.-]+/, "email address"],
  [/"(checksum|sha256|password_hash|secret|token)":"[^"]+"/, "hash or secret"],
];
mkdirSync(DATA, { recursive: true });
for (const [name, value] of Object.entries({ server: { end: END, answers: server }, ...recorded })) {
  const text = JSON.stringify(settle(value))
    .replaceAll(BASE, PUBLIC)
    .replaceAll(JSON.stringify(rootName).slice(1, -1), ADMIN);
  for (const value of [setting("BASEHIVE_ROOT_PASSWORD"), setting("BASEHIVE_SECRET")])
    if (value.length > 5 && text.includes(value)) throw new Error(name + ": a credential of the server is in the data");
  for (const [re, what] of forbidden) {
    const m = text.match(re);
    if (m) throw new Error(`${name}.json contains a ${what}: ${text.slice(Math.max(0, m.index - 60), m.index + 30)}`);
  }
  writeFileSync(join(DATA, name + ".json"), text + "\n");
  step(`${name}.json ${(text.length / 1024).toFixed(0)} KB`);
}
