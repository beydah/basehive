// The memory of agents: what they store and find, whose it is, and who may look at it.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { admin, BASE, suffix, until } from "./helpers.mjs";
import { startProvider } from "./provider.mjs";

const ref = `mem-${suffix}`,
  as = (token) => {
    const call = (path, method, body) => admin(`/projects/${ref}${path}`, { method, body, token });
    return {
      call,
      get: (p) => call(p, "GET"),
      post: (p, b) => call(p, "POST", b),
      patch: (p, b) => call(p, "PATCH", b),
      del: (p) => call(p, "DELETE"),
    };
  },
  root = as();
const refused = (p, code) => assert.rejects(p, (e) => (assert.equal(e.body?.code, code), true));
const members = [];
/** A member of the team with a role in the project; returns their API session. */
async function member(name, projects, extra) {
  const email = `${name}-${suffix}@example.test`,
    password = "a long password " + suffix,
    { id, invite_url } = await admin("/members", { method: "POST", body: { email, name, projects } });
  members.push(id);
  if (extra) await admin(`/members/${id}`, { method: "PATCH", body: extra });
  const origin = { method: "POST", headers: { origin: BASE } };
  await fetch(`${BASE}/admin/v1/invite`, {
    ...origin,
    body: JSON.stringify({ token: invite_url.split("/").at(-1), password }),
  });
  const r = await fetch(`${BASE}/admin/v1/login`, {
    ...origin,
    body: JSON.stringify({ user: email, password, token: true }),
  });
  return Object.assign(as((await r.json()).token), { id });
}
const agent = async (api, name, scopes = ["read", "memory"]) =>
  as((await api.post("/keys", { name, kind: "agent", scopes, expires_in_days: 1 })).key);
const texts = (l) => l.map((x) => x.content);

let provider, kim, lee, viewer;
before(async () => {
  provider = await startProvider();
  await admin("/projects", { method: "POST", body: { name: "Memory", ref } });
  [kim, lee, viewer] = await Promise.all([
    member("Kim", { [ref]: "developer" }),
    member("Lee", { [ref]: "developer" }, { memory_review: true }),
    member("Vic", { [ref]: "viewer" }),
  ]);
});
after(async () => {
  provider.close();
  for (const id of members) await admin(`/members/${id}`, { method: "DELETE" }).catch(() => {});
  await admin(`/projects/${ref}`, { method: "DELETE", body: { confirm: ref } }).catch(() => {});
  await admin(`/projects/${ref}/permanent`, { method: "DELETE", body: { confirm: ref } }).catch(() => {});
});

test("agents of one person share a memory; nobody else has it", async () => {
  const a = await agent(kim, "Writer"),
    b = await agent(kim, "Coder"),
    c = await agent(lee, "Helper");
  const s = await a.post("/memory", {
    content: "Prefers short answers",
    kind: "preference",
    topic: "Answer  Style",
    said_by: "person",
  });
  assert.equal(s.status, "stored");
  assert.equal(
    (await a.post("/memory", { content: "prefers short  answers.", kind: "preference", said_by: "agent" })).status,
    "known",
  );
  await a.post("/memory", { content: "Always write dates as 2027-01-31", kind: "rule", said_by: "person" });
  const r = await b.post("/memory/recall", { query: "How long should answers be?" });
  assert.deepEqual(
    [texts(r.rules), texts(r.memories), r.mode],
    [["Always write dates as 2027-01-31"], ["Prefers short answers"], "words"],
  );
  assert.deepEqual(
    [r.memories[0].agent, r.memories[0].topic, r.memories[0].said_by],
    ["Writer", "answer style", "person"],
  );
  const other = await c.post("/memory/recall", { query: "How long should answers be?" });
  assert.deepEqual([other.rules, other.memories], [[], []]);
  assert.equal((await lee.get("/memory")).items.length, 0);
  const mine = await kim.get("/memory");
  assert.deepEqual([mine.total, mine.items.find((x) => x.kind === "rule").use_count], [2, 1]);
  await refused(lee.del(`/memory/${s.id}`), "not_found");
  await refused((await agent(kim, "No memory", ["read"])).get("/memory"), "missing_scope");
});

test("what a person said is not replaced by what an agent concluded; the history stays", async () => {
  const a = await agent(kim, "Assistant"),
    say = (content, said_by) => a.post("/memory", { content, kind: "fact", topic: "city", said_by });
  assert.equal((await say("Lives in Hamburg", "agent")).status, "stored");
  assert.equal((await say("Lives in Berlin", "agent")).status, "replaced", "an agent may correct itself");
  assert.equal((await say("Lives in Munich", "person")).status, "replaced");
  const kept = await say("Lives in Vienna", "agent");
  assert.deepEqual([kept.status, texts(kept.similar)], ["kept", ["Lives in Munich"]]);
  assert.equal((await say("Lives in Vienna", "document")).status, "kept", "a text an agent has read counts no more");
  const now = (await kim.get("/memory?q=lives")).items;
  assert.deepEqual([texts(now), now[0].versions], [["Lives in Munich"], 3]);
  const all = (await kim.get("/memory?q=lives&old=1")).items;
  assert.deepEqual(texts(all), ["Lives in Munich", "Lives in Berlin", "Lives in Hamburg"]);
  await kim.patch(`/memory/${now[0].id}`, { content: "Lives in Cologne" });
  await kim.patch(`/memory/${(await kim.get("/memory?q=lives")).items[0].id}`, { importance: 5 });
  const last = (await kim.get("/memory?q=lives")).items;
  assert.deepEqual(
    [last[0].content, last[0].versions, last[0].importance, last[0].topic],
    ["Lives in Cologne", 4, 5, "city"],
  );
  await refused(a.patch(`/memory/${last[0].id}`, { content: "x" }), "person_only");
  await kim.patch(`/memory/${last[0].id}`, { content: "lives in Cologne!" });
  const spelled = (await kim.get("/memory?q=lives")).items[0];
  assert.deepEqual([spelled.content, spelled.id, spelled.versions], ["lives in Cologne!", last[0].id, 4]);

  await kim.del(`/memory/${last[0].id}`);
  assert.equal((await kim.get("/memory?q=lives&old=1")).items.length, 0, "the older versions go too");
  assert.equal((await say("Lives in Munich", "agent")).status, "forgotten", "agents do not learn it again");
  assert.equal((await kim.get("/memory?q=lives")).items.length, 0);
  assert.equal((await say("Lives in Munich", "person")).status, "stored", "the person may change their mind");
});

test("secrets and nonsense are refused", async () => {
  const a = await agent(kim, "Careless");
  await refused(
    a.post("/memory", { content: "The password is hunter22", kind: "fact", said_by: "person" }),
    "looks_secret",
  );
  await refused(a.post("/memory", { content: " ", kind: "fact", said_by: "person" }), "content_required");
  await refused(a.post("/memory", { content: "x", kind: "idea", said_by: "person" }), "bad_kind");
  await refused(a.post("/memory/forget", { all: true }), "person_only");
  await refused(kim.post("/memory/forget", {}), "id_required");
});

test("with a provider the memory is also found by meaning", async () => {
  const a = await agent(kim, "Shop");
  await a.post("/memory", { content: "Wants the money back for order 17", kind: "event", said_by: "agent" });
  await root.call("/ai", "PUT", provider.settings);
  await until(async () => (await root.get("/ai")).status.waiting === 0 && provider.calls.length > 1);
  await until(
    async () =>
      (await a.post("/memory/recall", { query: "Is there a refund?" })).memories[0]?.content ===
      "Wants the money back for order 17",
  );
  assert.equal((await a.post("/memory/recall", { query: "Is there a refund?" })).mode, "both");

  // Vectors of another size: the question from before is not answered with its old vector
  await root.call("/ai", "PUT", { ...provider.settings, dimensions: 256 });
  await until(async () => (await root.get("/ai")).status.waiting === 0);
  const r = await a.post("/memory/recall", { query: "Is there a refund?" });
  assert.deepEqual([r.mode, r.memories[0]?.content], ["both", "Wants the money back for order 17"]);
  await root.call("/ai", "PUT", provider.settings);
});

test("the memory of others needs its own permission and leaves a trace", async () => {
  for (const x of [kim, viewer, await agent(lee, "Curious", ["read", "data", "schema", "memory"])])
    for (const p of ["/memory/review", "/memory/review/overview", "/memory/review/findings?type=unused"])
      await refused(x.get(p), "missing_scope");
  await assert.rejects(agent(lee, "Spy", ["memory_review"]), (e) => e.status === 400);
  for (const q of ["select * from basehive.memories", "select * from basehive.memories_forgotten"])
    for (const write of [true, false]) await assert.rejects(root.post("/sql", { sql: q, write }), /permission denied/);

  const o = await lee.get("/memory/review/overview?days=7");
  assert.equal(o.by_day.length, 7);
  assert.equal(o.by_day.at(-1).n >= 4, true);
  assert.equal(o.people.find((x) => x.name === "Kim").kind, "member");
  assert.equal(o.totals.rules, 1);
  assert.ok(o.findings.unconfirmed >= 1);
  const person = o.people.find((x) => x.name === "Kim").person,
    l = await lee.get(`/memory/review?person=${person}`);
  assert.equal(l.total, l.items.length);
  assert.ok(l.items.every((x) => x.person_name === "Kim"));
  const open = (await lee.get("/memory/review/findings?type=unconfirmed")).groups[0].items[0];
  await lee.patch(`/memory/review/${open.id}`, { confirmed: true });
  assert.ok(!(await lee.get("/memory/review/findings?type=unconfirmed")).groups.some((x) => x.items[0].id === open.id));

  const seen = (await kim.get("/memory")).reviews;
  assert.ok(seen.length >= 3 && seen.every((x) => x.by.startsWith("Lee")), JSON.stringify(seen));
  const log = (await root.get("/audit")).filter((x) => x.action.startsWith("memory."));
  assert.ok(log.some((x) => x.action === "memory.review" && x.target === "Kim" && x.detail.person === person));
  assert.ok(!JSON.stringify(log).includes("money back"), "the log holds no text");
  const { id } = await root.post("/backups", {});
  await refused(kim.get(`/backups/${id}/basehive.dump`), "missing_scope");
});

test("a shared memory reaches the whole team, not the app", async () => {
  await refused(kim.post("/memory/review", { content: "x", kind: "rule" }), "missing_scope");
  await lee.post("/memory/review", { content: "Never mention prices without tax", kind: "rule" });
  for (const x of [kim, viewer]) {
    const r = await (await agent(x, "Sales", ["memory"])).post("/memory/recall", { query: "price" });
    const rule = r.rules.find((y) => y.shared);
    assert.equal(rule.content, "Never mention prices without tax");
  }
  const own = (await viewer.post("/memory", { content: "Meets the team on Tuesday", kind: "fact" })).id;
  await lee.patch(`/memory/review/${own}`, { shared: true });
  assert.ok(
    texts((await kim.post("/memory/recall", { query: "When does the team meet?" })).memories).includes(
      "Meets the team on Tuesday",
    ),
  );
});

test("users of the app have a memory when the project allows it", async () => {
  const key = (await root.post("/keys", { name: "app", kind: "publishable", expires_in_days: 1 })).key,
    secret = (await root.post("/keys", { name: "server", kind: "secret", expires_in_days: 1 })).key,
    o = { auth: { persistSession: false } },
    open = (k) => createClient(`${BASE}/p/${ref}`, k, o),
    server = open(secret),
    run = async (c, name, body) => {
      const r = await c.functions.invoke(name, { body });
      return r.error ? { error: (await r.error.context.json()).code } : r.data;
    },
    people = await Promise.all(
      ["x", "y"].map(async (n) => {
        const u = { email: `${n}@example.test`, password: "password " + suffix },
          { id } = await root.post("/users", u),
          c = open(key);
        assert.ifError((await c.auth.signInWithPassword(u)).error);
        return Object.assign(c, { id });
      }),
    ),
    [x, y] = people;
  assert.equal((await run(open(key), "recall", { query: "x" })).error, "sign_in");
  assert.equal((await run(x, "remember", { content: "Wears size M", kind: "fact" })).error, "memory_off");
  assert.equal(
    (await run(server, "remember", { content: "Wears size M", kind: "fact", user: x.id, agent: "Shop bot" })).status,
    "stored",
  );
  await root.call("/ai", "PUT", { ...provider.settings, app_memory: true });
  assert.equal((await run(x, "recall", { query: "Which size?" })).memories[0].content, "Wears size M");
  assert.equal(
    (await run(y, "recall", { query: "Which size?", user: x.id })).memories.length,
    0,
    "only the secret key may speak for somebody",
  );
  assert.equal((await run(y, "recall", { query: "price" })).rules.length, 0, "rules of the team stay in the team");
  const { id } = await run(y, "remember", { content: "Lives in Berlin", kind: "fact", said_by: "person" });
  assert.equal((await run(x, "forget", { id })).error, "not_found");
  assert.equal((await run(y, "forget", { id })).deleted, 1);
  const count = async () => (await root.get(`/memory/review?person=user:${x.id}`)).total;
  assert.equal(await count(), 1);
  await root.del(`/users/${x.id}`);
  assert.equal(await count(), 0, "deleting the account deletes the memory");
});

test("a copy of the project starts without memories", async () => {
  const copy = `${ref}-copy`;
  await admin("/projects", {
    method: "POST",
    body: { name: "Copy", ref: copy, source: { kind: "clone", project: ref } },
  });
  try {
    await until(async () => (await admin(`/projects/${copy}`)).status === "active", 30000);
    assert.equal((await admin(`/projects/${copy}/memory/review`)).total, 0);
    assert.equal((await admin(`/projects/${copy}/ai`)).provider, "", "the key stays in the original");
  } finally {
    await admin(`/projects/${copy}`, { method: "DELETE", body: { confirm: copy } });
    await admin(`/projects/${copy}/permanent`, { method: "DELETE", body: { confirm: copy } });
  }
});

test("a person can forget everything", async () => {
  assert.ok((await kim.get("/memory")).total > 2);
  const { deleted } = await kim.post("/memory/forget", { all: true });
  assert.ok(deleted > 2);
  assert.equal((await kim.get("/memory?old=1")).items.length, 0);
});
