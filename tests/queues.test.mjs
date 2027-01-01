// Message queues, called like Supabase Queues, and the descriptions of the API for other programs.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { admin, BASE, suffix, until, sleep } from "./helpers.mjs";

const ref = `queue-${suffix}`,
  url = `${BASE}/p/${ref}`,
  call = (path, method, body, token) => admin(`/projects/${ref}${path}`, { method, body, token }),
  get = (path) => call(path, "GET"),
  post = (path, body) => call(path, "POST", body),
  sql = async (q) => (await post("/sql", { sql: q, write: true })).results.at(-1)?.rows;
const refused = (p, code) => assert.rejects(p, (e) => (assert.equal(e.body?.code, code), true));
const ok = ({ data, error }) => (assert.ifError(error), data);
let key, secret, server, person, visitor;
before(async () => {
  await admin("/projects", { method: "POST", body: { name: "Queues", ref } });
  key = (await post("/keys", { name: "app", kind: "publishable", expires_in_days: 1 })).key;
  secret = (await post("/keys", { name: "server", kind: "secret", expires_in_days: 1 })).key;
  const o = { auth: { persistSession: false } },
    user = { email: "a@example.test", password: "password " + suffix };
  await post("/users", user);
  [server, person, visitor] = [createClient(url, secret, o), createClient(url, key, o), createClient(url, key, o)];
  assert.ifError((await person.auth.signInWithPassword(user)).error);
});
after(async () => {
  await admin(`/projects/${ref}`, { method: "DELETE", body: { confirm: ref } }).catch(() => {});
  await admin(`/projects/${ref}/permanent`, { method: "DELETE", body: { confirm: ref } }).catch(() => {});
});
const q = (c, fn, args) => c.schema("pgmq_public").rpc(fn, args);

test("send, read, archive and delete with the client library", async () => {
  await post("/queues", { name: "emails" });
  await refused(post("/queues", { name: "emails" }), "exists");
  await refused(post("/queues", { name: "Bad name" }), "bad_name");
  const [a] = ok(await q(server, "send", { queue_name: "emails", message: { to: "a" } }));
  const more = ok(
    await q(server, "send_batch", { queue_name: "emails", messages: [{ to: "b" }, { to: "c" }], sleep_seconds: 0 }),
  );
  assert.deepEqual(more, [a + 1, a + 2]);
  const first = ok(await q(server, "read", { queue_name: "emails", sleep_seconds: 1, n: 2 }));
  assert.deepEqual(
    first.map((x) => [x.msg_id, x.read_ct, x.message.to]),
    [
      [a, 1, "a"],
      [a + 1, 1, "b"],
    ],
  );
  assert.deepEqual(
    ok(await q(server, "read", { queue_name: "emails", sleep_seconds: 1, n: 5 })).map((x) => x.msg_id),
    [a + 2],
    "hidden while somebody works on them",
  );
  assert.equal(ok(await q(server, "archive", { queue_name: "emails", message_id: a })), true);
  assert.equal(ok(await q(server, "delete", { queue_name: "emails", message_id: a + 1 })), true);
  assert.equal(ok(await q(server, "delete", { queue_name: "emails", message_id: a + 1 })), false);
  await sleep(1100);
  const again = ok(await q(server, "pop", { queue_name: "emails" }));
  assert.deepEqual(
    [again.length, again[0].msg_id, again[0].read_ct],
    [1, a + 2, 1],
    "nobody finished it: it came back",
  );
  const s = (await get("/queues")).queues[0];
  assert.deepEqual([s.waiting, s.in_progress, s.archived], [0, 0, 1]);
  assert.equal((await q(server, "send", { queue_name: "nope", message: {} })).error.code, "42P01");
});

test("two workers never get the same message", async () => {
  await post("/queues", { name: "jobs" });
  await sql(`select pgmq.send_batch('jobs', array(select jsonb_build_object('n', i) from generate_series(1, 400) i))`);
  const got = [];
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      for (;;) {
        const l = ok(await q(server, "read", { queue_name: "jobs", sleep_seconds: 60, n: 7 }));
        if (!l.length) return;
        got.push(...l.map((x) => x.message.n));
      }
    }),
  );
  assert.deepEqual([got.length, new Set(got).size], [400, 400]);
});

test("users may only add, and only where the queue is open to them", async () => {
  const send = (c, queue_name) => q(c, "send", { queue_name, message: { from: "user" } });
  assert.equal((await send(person, "emails")).error.code, "42501");
  await call("/queues/emails", "PATCH", { open_to_users: true });
  assert.equal(ok(await send(person, "emails")).length, 1);
  assert.ok((await send(visitor, "emails")).error, "visitors never");
  for (const [fn, a] of [
    ["read", { sleep_seconds: 1, n: 1 }],
    ["pop", {}],
    ["archive", { message_id: 1 }],
    ["delete", { message_id: 1 }],
  ])
    assert.equal((await q(person, fn, { queue_name: "emails", ...a })).error?.code, "42501", fn);
  assert.equal(
    (await person.schema("pgmq").rpc("read", { queue_name: "emails", vt: 1, qty: 1 })).error.code,
    "PGRST106",
  );
  assert.equal((await person.schema("pgmq_public").from("messages").select()).error.code, "PGRST205");
});

test("the panel shows, adds and removes messages", async () => {
  const { id } = await post("/queues/emails/messages", { message: { hello: 1 }, delay_s: 60 });
  const l = (await get("/queues/emails/messages?state=waiting")).messages;
  assert.deepEqual([l[0].id, l[0].message, l[0].read_count], [id, { hello: 1 }, 0]);
  assert.equal((await get("/queues/emails/messages?state=archived")).messages.length, 1);
  await call(`/queues/emails/messages/${id}`, "DELETE");
  await refused(call(`/queues/emails/messages/${id}`, "DELETE"), "not_found");
  assert.equal((await post("/queues/jobs/purge", {})).deleted, 400);
  await call("/queues/jobs", "DELETE");
  await refused(get("/queues/jobs/messages"), "not_found");
});

test("a message from a trigger or a scheduled job", async () => {
  await sql(`create table orders (id int primary key);
    create function tell() returns trigger language plpgsql security definer set search_path = '' as $f$ begin perform pgmq.send('emails', jsonb_build_object('order', new.id)); return new; end $f$;
    create trigger tell after insert on orders for each row execute function tell();
    insert into orders values (7)`);
  assert.deepEqual((await get("/queues/emails/messages")).messages[0].message, { order: 7 });
  assert.equal((await sql(`select queue_length from pgmq.metrics('emails')`))[0][0], "2");
});

test("a backup brings the queues along", async () => {
  const { id } = await post("/backups", {});
  const copy = `${ref}-restored`;
  await admin("/projects", {
    method: "POST",
    body: { name: "Restored", ref: copy, source: { kind: "backup", project: ref, backup: id } },
  });
  try {
    await until(async () => (await admin(`/projects/${copy}`)).status === "active", 30000);
    assert.equal((await admin(`/projects/${copy}/queues`)).queues[0].name, "emails");
    const r = await admin(`/projects/${copy}/sql`, {
      method: "POST",
      body: { sql: "select pgmq.send('emails', '{}')", write: true },
    });
    assert.equal(r.results[0].rows.length, 1);
  } finally {
    await admin(`/projects/${copy}`, { method: "DELETE", body: { confirm: copy } });
    await admin(`/projects/${copy}/permanent`, { method: "DELETE", body: { confirm: copy } });
  }
});

test("OpenAPI and llms.txt show what the key can reach, not more", async () => {
  await sql(`create table products (id bigint generated always as identity primary key, name text not null, price numeric, tags text[], made date);
    create policy "everybody reads" on products for select to anon, authenticated using (true);
    create table salaries (id int primary key, amount numeric); create policy "own" on salaries for select to authenticated using (false)`);
  const read = async (path, headers = {}) => {
    const r = await fetch(url + path, { headers });
    return { status: r.status, text: await r.text(), type: r.headers.get("content-type") };
  };
  await until(async () => (await read("/rest/v1/", { apikey: secret })).text.includes("salaries"));
  for (const path of ["/rest/v1/", "/llms.txt"]) {
    assert.equal((await read(path)).status, 401);
    assert.equal((await read(`${path}?apikey=${secret}`)).status, 401, "no secret key in an address");
    const open = await read(`${path}?apikey=${key}`);
    assert.equal(open.status, 200);
    assert.ok(open.text.includes("products") && !open.text.includes("salaries") && !open.text.includes("orders"));
    const { access_token } = (await person.auth.getSession()).data.session;
    const user = await read(path, { apikey: key, authorization: `Bearer ${access_token}` });
    assert.ok(user.text.includes("salaries") && !user.text.includes("orders"));
  }
  const d = JSON.parse((await read("/rest/v1/", { apikey: secret })).text);
  assert.equal(d.openapi, "3.1.0");
  assert.equal(d.servers[0].url, url);
  const p = d.components.schemas.products;
  assert.deepEqual(
    [
      p.required,
      p.properties.id.readOnly,
      p.properties.price.type,
      p.properties.tags.items.type,
      p.properties.made.format,
    ],
    [["name"], true, "number", "string", "date"],
  );
  const ids = Object.values(d.paths).flatMap((x) => Object.values(x).map((y) => y.operationId));
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(
    JSON.stringify(d)
      .match(/"#\/components\/[^"]+"/g)
      .every((r) =>
        r
          .slice(3, -1)
          .split("/")
          .reduce((o, k) => o?.[k], d),
      ),
  );
  assert.match((await read(`/llms.txt?apikey=${key}`)).type, /^text\/plain/);
  assert.ok((await get("/openapi")).paths["/rest/v1/orders"]);
});
