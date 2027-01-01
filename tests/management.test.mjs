import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { admin, sql, apiKey, client, runCleanup, cleanup, waitForTable, suffix, API_URL, until } from "./helpers.mjs";

let agent;
before(async () => {
  agent = await apiKey("agent", { scopes: ["read", "data", "schema", "users", "keys", "storage", "backup"] });
});
after(runCleanup);
const ag = (path, o = {}) => admin(path, { token: agent, ...o });
const post = (path, body, m = "POST") => ag(path, { method: m, body });

test("an agent sets up from start to end: migration, policy, user, key, app", async () => {
  assert.match(await (await ag("/guide", { raw: true })).text(), /\/admin\/v1/);
  const t = `m_task_${suffix}`;
  const migration = {
    name: `001_tasks_${suffix}`,
    sql: `create table ${t} (id bigint generated always as identity primary key, owner uuid not null default auth.uid() references auth.users(id) on delete cascade, title text not null, done bool not null default false);`,
  };
  assert.equal((await post("/migrations", migration)).status, "applied");
  assert.equal((await post("/migrations", migration)).status, "already_applied");
  await assert.rejects(post("/migrations", { ...migration, sql: "select 2" }), (x) => x.status === 409);
  cleanup.push(() => sql(`drop table ${t}`));
  const p = await post("/policies", { table: t, preset: "own_rows", column: "owner", dry: true });
  assert.match(p.sql, /select auth\.uid\(\)/);
  assert.equal((await post("/policies", { table: t, preset: "own_rows", column: "owner" })).applied, true);
  await post("/realtime", { table: t, enabled: true });
  const u = await post("/users", {
    email: `agent-${suffix}@example.test`,
    password: "given-by-the-agent-1",
    app_metadata: { role: "member" },
  });
  cleanup.push(() => ag(`/users/${u.id}`, { method: "DELETE" }));
  const k = await post("/keys", { name: `app-${suffix}`, kind: "publishable" });
  cleanup.push(() => ag(`/keys/${k.info.id}`, { method: "DELETE" }));
  const c = client(k.key);
  assert.equal(
    (await c.auth.signInWithPassword({ email: `agent-${suffix}@example.test`, password: "given-by-the-agent-1" }))
      .error,
    null,
  );
  const r = await until(async () => {
    const x = await c.from(t).insert({ title: "first tâsk" }).select().single();
    return x.error ? null : x.data;
  });
  assert.deepEqual([r.title, r.owner], ["first tâsk", u.id]);
  const sm = (await ag("/schema")).tables.find((x) => x.name === t);
  assert.deepEqual([sm.rls, sm.realtime, sm.policies.length, sm.pk], [true, true, 1, ["id"]]);
  // "try as this user"
  const rows = (as) =>
    ag(`/rest/v1/${t}?select=id`, { headers: as ? { "x-basehive-as": as } : {} }).then((x) => x.length);
  assert.deepEqual([await rows(), await rows(u.id), await rows("anon")], [1, 1, 0]);
  const q = await post("/sql", { sql: `select count(*) from ${t}`, as: "anon" });
  assert.deepEqual(q.results[0].rows, [["0"]]);
});

test("a contact form: visitors add rows but cannot read them, and only where it was allowed", async () => {
  const t = `m_contact_${suffix}`,
    u = `m_closed_${suffix}`;
  const columns = "(id bigint generated always as identity primary key, message text not null)";
  await sql(`create table ${t} ${columns}; create table ${u} ${columns};
    create policy "open, but not granted" on ${u} for insert to anon with check (true)`);
  cleanup.push(() => sql(`drop table ${t}, ${u}`));
  await post("/policies", { table: t, preset: "public_insert" });
  const visitor = client(await apiKey("publishable"));
  await waitForTable(client(await apiKey("secret")), u);
  assert.equal((await visitor.from(t).insert({ message: "hello" })).error, null);
  assert.deepEqual((await visitor.from(t).select()).data, []);
  assert.equal((await visitor.from(u).insert({ message: "hello" })).error.code, "42501");
  assert.deepEqual((await ag(`/rest/v1/${t}?select=message`)).at(0), { message: "hello" });
});

test("a migration is one transaction: a failed one leaves nothing behind", async () => {
  const t = `m_half_${suffix}`;
  await assert.rejects(
    post("/migrations", { name: `half_${suffix}`, sql: `create table ${t} (id int); select 1/0;` }),
    (x) => x.body.code === "22012",
  );
  await assert.rejects(
    post("/migrations", { name: `committed_${suffix}`, sql: `create table ${t}_2 (id int); commit;` }),
    (x) => x.body.code === "transaction_control",
  );
  const r = await post("/sql", {
    sql: `select to_regclass('${t}'), (select count(*) from basehive.migrations where name like '%_${suffix}' and name like 'half%')`,
    write: true,
  });
  assert.deepEqual(r.results[0].rows, [[null, "0"]]);
  await sql(`drop table if exists ${t}_2`);
});

test("SQL: several statements, limit, error position, timeout, no leftovers", async () => {
  const r = await post("/sql", { sql: "select 1 as a; select g, null as empty from generate_series(1, 1500) g" });
  assert.deepEqual(
    [r.read_only, r.results[0].rows, r.results[1].rows.length, r.results[1].truncated, r.results[1].affected],
    [true, [["1"]], 1000, true, 1500],
  );
  await assert.rejects(
    post("/sql", { sql: "select * from missing" }),
    (x) => x.body.code === "42P01" && x.body.position === 15,
  );
  await assert.rejects(post("/sql", { sql: "select pg_sleep(5)", timeout_s: 1 }), (x) => x.body.code === "57014");
  await post("/sql", { sql: "set role anon; set search_path = none", write: true });
  for (let i = 0; i < 4; i++)
    assert.deepEqual(
      (await post("/sql", { sql: "select current_user, current_setting('search_path')", write: true })).results[0].rows,
      [["basehive_admin", "public, extensions"]],
    );
});

test("vector search and index advice", async () => {
  const t = `m_vector_${suffix}`;
  await sql(`create extension if not exists vector schema extensions; create table ${t} (id int primary key, kind int, v vector(3)); insert into ${t} select g, g % 500, array[g, 1, 0]::vector from generate_series(1, 20000) g;
    create index on ${t} using hnsw (v vector_l2_ops); analyze ${t};
    create function search_${suffix}(q vector, n int) returns table(id int, distance float) language sql stable as $$ select id, v <-> q from ${t} order by v <-> q limit n $$;`);
  cleanup.push(() => sql(`drop function search_${suffix}; drop table ${t}`));
  const s = client(await apiKey("secret"));
  await waitForTable(s, t);
  assert.deepEqual((await s.rpc(`search_${suffix}`, { q: "[42,1,0]", n: 1 })).data, [{ id: 42, distance: 0 }]);
  const o = await post("/advisor/index", { sql: `select * from ${t} where kind = 5` });
  assert.deepEqual(o.suggestions, [{ sql: `create index on public.${t} (kind)`, table: t, reads: 20000, finds: 40 }]);
  const near = (op) => `select id from ${t} order by v ${op} '[1,2,3]' limit 5`;
  assert.match(
    (await post("/advisor/index", { sql: near("<=>") })).suggestions[0].sql,
    /using hnsw \(v vector_cosine_ops\)$/,
  );
  for (const x of [
    near("<->"),
    `select * from ${t}`,
    `select * from ${t} where id = 5`,
    `select * from ${t} where kind = $1 or id = $2`,
  ])
    assert.deepEqual((await post("/advisor/index", { sql: x })).suggestions, [], x);
  await sql(o.suggestions[0].sql);
  assert.deepEqual((await post("/advisor/index", { sql: `select * from ${t} where kind = 5` })).suggestions, []);
});

test("the advisor finds the gap; it leaves the list once fixed", async () => {
  const t = `m_open_${suffix}`;
  await sql(`create table ${t} (id int primary key)`);
  cleanup.push(() => sql(`drop table ${t}`));
  await until(async () => {
    try {
      return await post("/rls", { table: t, enabled: false });
    } catch {
      return null;
    }
  });
  const found = async () => (await ag("/advisor")).filter((x) => x.object === t).map((x) => x.code);
  assert.deepEqual(await found(), ["rls_off"]);
  await post("/rls", { table: t, enabled: true });
  assert.deepEqual(await found(), ["no_policies"]);
});

test("a backup is taken, listed, downloaded; the audit log is kept", async () => {
  const y = await post("/backups");
  const l = (await ag("/backups")).find((x) => x.id === y.id);
  assert.equal(l.status, "ok");
  assert.ok(l.bytes > 1000);
  const f = Buffer.from(await (await ag(`/backups/${y.id}/basehive.dump`, { raw: true })).arrayBuffer());
  assert.equal(f.subarray(0, 5).toString(), "PGDMP");
  const tar = Buffer.from(await (await ag(`/backups/${y.id}/backup.tar`, { raw: true })).arrayBuffer()),
    names = [];
  for (let i = 0; i + 512 <= tar.length && tar[i];) {
    const name = tar.toString("utf8", i, i + 100).replace(/\0.*$/s, ""),
      n = parseInt(tar.toString("ascii", i + 124, i + 136), 8);
    names.push(name.split("/")[1]);
    i += 512 + Math.ceil(n / 512) * 512;
  }
  assert.deepEqual(
    names,
    ["basehive.dump", "basehive.dump.sha256", "extras.json", "project.json", "storage.tar.gz"],
    "the full backup carries every file needed to restore",
  );
  assert.equal((await ag(`/backups/${y.id}/..%2f..%2fetc`, { raw: true })).status, 404);
  const k = await ag("/audit");
  assert.ok(k.some((x) => x.action === "backup.create" && x.actor.startsWith("agent: ")));
  assert.ok(!JSON.stringify(k).includes(agent));
});

test("overview and settings can be read; an invalid access setting is refused", async () => {
  const o = await ag("/overview");
  assert.ok(o.db.bytes > 0 && o.db.tables >= 0 && o.url === API_URL);
  assert.ok(["all", "allowlist", "internal"].includes((await admin("/settings")).access.panel.mode));
  await assert.rejects(ag("/settings"), (x) => x.status === 403, "a project-bound agent cannot see server settings");
  const set = (b) => admin("/settings/access", { method: "PUT", body: b });
  await assert.rejects(set({ panel: { mode: "allowlist", ips: [] }, api: { mode: "all" } }), (x) => x.status === 400);
  await assert.rejects(set({ panel: { mode: "tunnel" }, api: { mode: "all" } }), (x) => x.status === 400);
});
