// Load measurement: node benchmark.mjs [seconds]. Creates its own table and drops it. Memory: read from outside with docker stats.
import {
  admin,
  sql,
  apiKey,
  client,
  createUser,
  signedIn,
  runCleanup,
  cleanup,
  waitForTable,
  suffix,
  API_URL,
  sleep,
} from "./helpers.mjs";
import http from "node:http";

const duration = Number(process.argv[2] ?? 6) * 1000,
  t = `bench_${suffix}`;
await sql(`create table ${t} (id bigint generated always as identity primary key, owner uuid not null default auth.uid(), title text not null, body text, created_at timestamptz default now());
create index on ${t}(owner); create policy a on ${t} for all to authenticated using (owner = (select auth.uid())) with check (owner = (select auth.uid()));`);
cleanup.unshift(() => sql(`drop table ${t}`));
const publishable = await apiKey("publishable"),
  secret = client(await apiKey("secret"));
await waitForTable(secret, t);
const user = await createUser(secret, "bench"),
  c = await signedIn(publishable, user);
await sql(
  `insert into ${t}(owner, title, body) select case when g % 10 = 0 then '${user.id}'::uuid else gen_random_uuid() end, 'title ' || g, repeat('x', 300) from generate_series(1, 20000) g`,
);
const jwt = c.session.access_token,
  agent = new http.Agent({ keepAlive: true, maxSockets: 200 }),
  u = new URL(API_URL);
const request = (path, { method = "GET", body } = {}) =>
  new Promise((ok, fail) => {
    const r = http.request(
      {
        host: u.hostname,
        port: u.port,
        path: u.pathname + path,
        method,
        agent,
        headers: { apikey: publishable, authorization: `Bearer ${jwt}`, "content-type": "application/json" },
      },
      (x) => {
        x.resume();
        x.on("end", () => ok(x.statusCode));
      },
    );
    r.on("error", fail);
    r.end(body);
  });
async function load(name, parallel, f) {
  const times = [],
    codes = {},
    end = Date.now() + duration;
  await Promise.all(
    Array.from({ length: parallel }, async () => {
      while (Date.now() < end) {
        const a = performance.now(),
          d = await f();
        times.push(performance.now() - a);
        codes[d] = (codes[d] ?? 0) + 1;
      }
    }),
  );
  times.sort((a, b) => a - b);
  console.log(
    `${name.padEnd(34)} ${parallel} concurrent  ${String(Math.round(times.length / (duration / 1000))).padStart(6)} req/s  median ${times[times.length >> 1].toFixed(1)} ms  p95 ${times[Math.floor(times.length * 0.95)].toFixed(1)} ms  ${JSON.stringify(codes)}`,
  );
}
try {
  await load("list, 20 rows, row level security", 20, () =>
    request(`/rest/v1/${t}?select=id,title,created_at&order=id.desc&limit=20`),
  );
  await load("same, 100 concurrent", 100, () =>
    request(`/rest/v1/${t}?select=id,title,created_at&order=id.desc&limit=20`),
  );
  await load("single row insert", 20, () => request(`/rest/v1/${t}`, { method: "POST", body: '{"title":"new"}' }));
  await load("session check (/user)", 20, () => request("/auth/v1/user"));
  const channels = [];
  for (let i = 0; i < 100; i++) {
    const x = client(publishable);
    channels.push(x);
    x.channel("c" + i)
      .on("broadcast", { event: "a" }, () => {})
      .subscribe();
  }
  await sleep(2500);
  const o = await admin("/overview"),
    sv = await admin("/server");
  console.log(
    `realtime connections ${o.realtime.connections}, app memory ${(sv.app.container_bytes / 1048576).toFixed(0)} MB`,
  );
  if (process.env.BASEHIVE_HOLD) await sleep(Number(process.env.BASEHIVE_HOLD));
  await Promise.all(channels.map((x) => x.removeAllChannels()));
} finally {
  await runCleanup();
}
process.exit(0);
