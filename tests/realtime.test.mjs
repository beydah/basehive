import { test, before, after } from "node:test";
import assert from "node:assert/strict";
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
  until,
} from "./helpers.mjs";

const n = `rt_note_${suffix}`,
  openTable = `rt_open_${suffix}`;
let publishable, secret, s, a, b, ca, cb;
before(async () => {
  [publishable, secret] = await Promise.all([apiKey("publishable"), apiKey("secret")]);
  s = client(secret);
  await sql(`create table ${n} (id int generated always as identity primary key, owner uuid not null, topic text, body text);
    create table ${openTable} (id int primary key, body text); alter publication supabase_realtime add table ${n}, ${openTable};`);
  cleanup.push(() => sql(`drop table ${n}, ${openTable}`));
  await admin("/policies", { method: "POST", body: { table: n, preset: "own_rows", column: "owner" } });
  await admin("/policies", { method: "POST", body: { table: openTable, preset: "public_read" } });
  await waitForTable(s, openTable);
  [a, b] = await Promise.all([createUser(s, "live-a"), createUser(s, "live-b")]);
  [ca, cb] = await Promise.all([signedIn(publishable, a), signedIn(publishable, b)]);
  await until(
    async () =>
      (
        await sql(
          `select count(*) from pg_trigger where tgname = 'basehive_realtime' and tgrelid in ('${n}'::regclass, '${openTable}'::regclass)`,
        )
      )[0].rows[0][0] === "2",
  );
});
const opened = new Set();
after(async () => {
  for (const c of opened) {
    await c.removeAllChannels();
    await c.realtime.disconnect();
  }
  await runCleanup();
});

function listen(c, name, config, o = {}) {
  const received = [];
  opened.add(c);
  const k = c.channel(name, o);
  for (const x of [config].flat()) k.on("postgres_changes", { schema: "public", ...x }, (p) => received.push(p));
  return new Promise((resolve, reject) =>
    k.subscribe((d, e) => {
      if (d === "SUBSCRIBED") resolve({ received, k });
      else if (d === "CHANNEL_ERROR" || d === "TIMED_OUT") reject(e ?? new Error(d));
    }),
  );
}

test("each subscriber gets only the rows it can see", async () => {
  const [x, y, z] = await Promise.all([
    listen(ca, "a1", { event: "*", table: n }),
    listen(cb, "b1", { event: "*", table: n }),
    listen(client(publishable), "anon1", { event: "*", table: n }),
  ]);
  const { data } = await ca.from(n).insert({ owner: a.id, topic: "k", body: "first" }).select().single();
  await until(() => x.received.length === 1);
  assert.deepEqual(
    [x.received[0].eventType, x.received[0].new.body, x.received[0].new.id],
    ["INSERT", "first", data.id],
  );
  await ca.from(n).update({ body: "second" }).eq("id", data.id);
  await until(() => x.received.length === 2);
  assert.deepEqual(
    [x.received[1].eventType, x.received[1].new.body, x.received[1].old],
    ["UPDATE", "second", { id: data.id }],
  );
  await ca.from(n).delete().eq("id", data.id);
  await until(() => x.received.length === 3);
  assert.deepEqual(
    [x.received[2].eventType, x.received[2].old],
    ["DELETE", { id: data.id }],
    "a delete carries only the key",
  );
  await sleep(200);
  const leaked = [...y.received, ...z.received];
  assert.ok(
    leaked.every((p) => p.eventType === "DELETE" && Object.keys(p.old).join() === "id"),
    "no data of others leaks",
  );
});

test("filters and event types", async () => {
  const x = await listen(ca, "a2", [
    { event: "INSERT", table: n, filter: "topic=eq.chosen" },
    { event: "UPDATE", table: n, filter: "topic=in.(chosen,other)" },
  ]);
  await ca.from(n).insert([
    { owner: a.id, topic: "chosen", body: "1" },
    { owner: a.id, topic: "outside", body: "2" },
    { owner: a.id, topic: "other", body: "3" },
  ]);
  await ca.from(n).update({ body: "u" }).eq("topic", "other");
  await until(() => x.received.length === 2);
  await sleep(150);
  assert.deepEqual(x.received.map((p) => [p.eventType, p.new.topic]).sort(), [
    ["INSERT", "chosen"],
    ["UPDATE", "other"],
  ]);
});

test("bulk write: all 300 rows arrive", async () => {
  const x = await listen(client(publishable), "anon2", { event: "INSERT", table: openTable });
  const t = Date.now();
  await s.from(openTable).insert(Array.from({ length: 300 }, (_, id) => ({ id, body: "x".repeat(50) })));
  await until(() => x.received.length === 300, 8000).catch(() =>
    assert.fail(`${x.received.length} events instead of 300`),
  );
  assert.equal(new Set(x.received.map((p) => p.new.id)).size, 300);
  console.log(`  300 rows ${Date.now() - t} ms`);
});

test("bulk write: 3,000 rows arrive without dropping the connection", async () => {
  const x = await listen(client(publishable), "anon-bulk", { event: "INSERT", table: openTable });
  await sql(`insert into ${openTable} select i, repeat('x', 200) from generate_series(1001, 4000) i`);
  await until(() => x.received.length >= 3000, 20000).catch(() =>
    assert.fail(`${x.received.length} events instead of 3000`),
  );
  assert.equal(new Set(x.received.map((p) => p.new.id)).size, 3000);
});

test("a rolled back transaction is not announced; a missing table cannot be subscribed", async () => {
  const x = await listen(client(publishable), "anon3", { event: "*", table: openTable });
  await sql(`begin; insert into ${openTable} values (9999, 'x'); rollback`);
  await sleep(250);
  assert.equal(x.received.length, 0);
  await assert.rejects(listen(ca, "none", { event: "*", table: "missing_table" }));
});

test("the channel goes quiet when the session is closed", async () => {
  const c = await signedIn(publishable, a);
  const x = await listen(c, "closing", { event: "*", table: n });
  await admin(`/users/${a.id}/signout`, { method: "POST" });
  await sql(`insert into ${n}(owner, body) values ('${a.id}', 'later')`);
  await sleep(300);
  assert.equal(x.received.length, 0);
  await c.removeAllChannels();
  ca = await signedIn(publishable, a);
});

test("broadcast and presence between signed-in users", async () => {
  const room = `room-${suffix}`,
    received = [],
    state = {};
  const open = (c, name, f) => {
    opened.add(c);
    const k = c.channel(room, { config: { presence: { key: name }, broadcast: { self: false, ack: true } } });
    f(k);
    return new Promise((resolve) => k.subscribe((d) => d === "SUBSCRIBED" && resolve(k)));
  };
  const kb = await open(cb, "bob", (k) =>
    k
      .on("broadcast", { event: "greet" }, (p) => received.push(p.payload))
      .on("presence", { event: "sync" }, () => Object.assign(state, { last: k.presenceState() })),
  );
  const ka = await open(ca, "alice", () => {});
  assert.equal(await ka.send({ type: "broadcast", event: "greet", payload: { what: "café ☕" } }), "ok");
  await until(() => received.length === 1);
  assert.deepEqual(received[0], { what: "café ☕" });
  await ka.track({ page: 5 });
  await until(() => state.last?.alice?.[0]?.page === 5);
  await ka.untrack();
  await until(() => state.last && !state.last.alice);
  await kb.unsubscribe();
});

test("the connection does not open without a key", async () => {
  await assert.rejects(
    new Promise((resolve, reject) => {
      const w = new WebSocket(API_URL.replace("http", "ws") + "/realtime/v1/websocket?vsn=2.0.0");
      w.onopen = resolve;
      w.onerror = reject;
    }),
  );
});
