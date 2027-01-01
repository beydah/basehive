import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { admin, BASE, sleep, suffix, totp, until } from "./helpers.mjs";

// Are projects isolated from each other, is the life cycle (create, clone, pause, open from backup, swap, trash, permanent delete) right
const A = `pa-${suffix}`,
  B = `pb-${suffix}`,
  opened = [];
const p = (ref, path, o) => admin(`/projects/${ref}${path}`, o);
const post = (ref, path, body, method = "POST") => p(ref, path, { method, body });
const sql = async (ref, q, o = {}) => (await post(ref, "/sql", { sql: q, write: true, ...o })).results;
const create = async (name, ref, source) => {
  opened.push(ref);
  const r = await admin("/projects", { method: "POST", body: { name, ref, source } });
  assert.equal(r.job.error, "", JSON.stringify(r.job));
  assert.equal(r.project.status, "active");
  return r;
};
const remove = async (ref) => {
  await admin(`/projects/${ref}`, { method: "DELETE", body: { confirm: ref } }).catch(() => {});
  await admin(`/projects/${ref}/permanent`, { method: "DELETE", body: { confirm: ref } }).catch(() => {});
};
const connect = (ref, key, o = {}) =>
  createClient(`${BASE}/p/${ref}`, key, { auth: { persistSession: false, autoRefreshToken: false }, ...o });
const newKey = async (ref, kind, x = {}) => (await post(ref, "/keys", { name: `t-${suffix}`, kind, ...x })).key;

/** A user with an authenticator app in one project; the answer checks that the app works in another one. */
async function withStep(ref) {
  const user = { email: `step-${suffix}@example.test`, password: randomBytes(12).toString("hex") };
  await post(ref, "/users", user);
  const signIn = async (at) => {
    const { auth } = connect(at, await newKey(at, "publishable"));
    const { data, error } = await auth.signInWithPassword(user);
    assert.equal(error, null, error?.message);
    return { auth, factor: data.user.factors?.[0]?.id };
  };
  const { auth } = await signIn(ref);
  const { id, totp: app } = (await auth.mfa.enroll({ factorType: "totp" })).data;
  const first = await auth.mfa.challengeAndVerify({ factorId: id, code: totp(app.secret, -1) });
  assert.equal(first.error, null, first.error?.message);
  return async (at) => {
    const there = await signIn(at);
    assert.equal(there.factor, id);
    const { error } = await there.auth.mfa.challengeAndVerify({ factorId: id, code: totp(app.secret, 1) });
    assert.equal(error, null, error?.message);
  };
}

let ka, kb;
before(async () => {
  await Promise.all([create("Isolation é A " + suffix, A), create("Isolation é B " + suffix, B)]);
  for (const r of [A, B])
    await sql(
      r,
      `create table notes (id int primary key, body text); insert into notes values (1, '${r} data'); create policy read on notes for select to anon using (true)`,
    );
  [ka, kb] = await Promise.all([newKey(A, "secret"), newKey(B, "secret")]);
});
after(async () => {
  for (const r of opened.reverse()) await remove(r);
});

test("each project gives only its own data; a key does not work in the other project", async () => {
  assert.equal((await connect(A, ka).from("notes").select().single()).data.body, `${A} data`);
  assert.equal((await connect(B, kb).from("notes").select().single()).data.body, `${B} data`);
  for (const [r, k] of [
    [A, kb],
    [B, ka],
  ])
    assert.equal((await connect(r, k).from("notes").select()).status, 401);
  assert.equal((await fetch(`${BASE}/p/none-${suffix}/rest/v1/notes`, { headers: { apikey: ka } })).status, 404);
  assert.equal(
    (await fetch(`${BASE}/rest/v1/notes`, { headers: { apikey: ka } })).status,
    404,
    "there is no address without a project",
  );
});

test("a user token and a file link do not work in the other project", async () => {
  const email = `y-${suffix}@example.test`,
    password = randomBytes(12).toString("hex");
  const [pubA, pubB] = await Promise.all([newKey(A, "publishable"), newKey(B, "publishable")]);
  for (const r of [A, B]) await post(r, "/users", { email, password });
  const { data } = await connect(A, pubA).auth.signInWithPassword({ email, password });
  const call = (ref, key) =>
    fetch(`${BASE}/p/${ref}/auth/v1/user`, {
      headers: { apikey: key, authorization: `Bearer ${data.session.access_token}` },
    }).then((r) => r.status);
  assert.equal(await call(A, pubA), 200);
  assert.ok([401, 403].includes(await call(B, pubB)), "it does not pass in the other project even with the same email");
  const s = connect(A, ka);
  await s.storage.createBucket("docs");
  await s.storage.from("docs").upload("a.txt", "secret", { contentType: "text/plain" });
  await connect(B, kb).storage.createBucket("docs");
  const u = new URL((await s.storage.from("docs").createSignedUrl("a.txt", 60)).data.signedUrl);
  assert.equal((await fetch(u)).status, 200);
  assert.notEqual(
    (await fetch(u.href.replace(`/p/${A}/`, `/p/${B}/`))).status,
    200,
    "a signed link belongs to its project",
  );
});

test("SQL of one project cannot reach another database, its role or its queries", async () => {
  const [[database]] = (await sql(B, "select current_database()"))[0].rows;
  const session = (await sql(B, "select session_user, current_user"))[0].rows[0];
  assert.match(session[0], /^p_.*_admin$/);
  assert.equal(session[1], "basehive_admin");
  const prefix = session[0].replace(/_admin$/, "");
  for (const q of [
    `drop database "${database}"`,
    `alter database "${database}" owner to basehive_admin`,
    `set role "${prefix}_admin"`,
    `set role "${prefix}_system"`,
    `set session authorization "${prefix}_admin"`,
    `alter role "${prefix}_admin" password 'x'`,
    `alter role "${prefix}_api" nologin`,
    `grant "${prefix}_admin" to basehive_admin`,
    `create database copy template "${database}"`,
  ])
    await assert.rejects(
      sql(A, q),
      (x) =>
        (x.status === 400 && x.body.code === "42501") || assert.fail(`${q}: ${JSON.stringify(x.body ?? x.message)}`),
      q,
    );
  await sql(A, `grant connect on database "${database}" to basehive_admin`).catch(() => {}); // a GRANT without the right may pass with a warning; the result is checked below
  assert.deepEqual(
    (
      await sql(
        A,
        `select has_database_privilege('basehive_admin', '${database}', 'connect'), has_database_privilege(session_user, '${database}', 'connect')`,
      )
    )[0].rows,
    [["f", "f"]],
  );
  // query text is not visible from the other project: neither from SQL nor from the session list
  const marker = `very-secret-${suffix}`,
    long = sql(B, `select pg_sleep(1.5), '${marker}'`);
  const sees = async (r) => JSON.stringify(await p(r, "/activity")).includes(marker);
  await until(() => sees(B));
  assert.equal(await sees(A), false);
  assert.deepEqual(
    (
      await sql(A, `select count(*) from pg_stat_activity where query like '%${marker}%' and pid <> pg_backend_pid()`)
    )[0].rows,
    [["0"]],
  );
  await long;
});

test("an agent key works only in its project; it cannot get server or team rights", async () => {
  const t = await newKey(A, "agent", { scopes: ["read", "schema", "keys", "settings"] });
  assert.ok((await p(A, "/overview", { token: t })).db.tables >= 1);
  for (const path of ["/overview", "/schema", "/keys"])
    await assert.rejects(p(B, path, { token: t }), (x) => x.status === 404);
  assert.deepEqual(
    (await admin("/projects", { token: t })).map((x) => x.ref),
    [A],
  );
  for (const [path, method, body] of [
    ["/projects", "POST", { name: "x" }],
    ["/members", "GET"],
    ["/server", "GET"],
    ["/settings", "GET"],
    ["/agents", "GET"],
    [`/projects/${A}`, "DELETE", { confirm: A }],
  ])
    await assert.rejects(admin(path, { method, body, token: t }), (x) => x.status === 403, path);
  await assert.rejects(post(A, "/keys", { name: "x", kind: "agent", scopes: ["projects"] }), (x) => x.status === 400);
  await assert.rejects(p(A, `/diff/${B}`, { token: t }), (x) => x.status === 404);
  await assert.rejects(
    admin(`/projects/${A}`, { method: "PATCH", token: t, body: { access: { mode: "all" } } }),
    (x) => x.status === 403,
    "an agent cannot loosen the access setting",
  );
});

test("clone: data comes, keys and sessions do not; jobs and webhooks are off; diff and pending migration", async () => {
  await post(A, "/cron", { name: "daily", schedule: "0 3 * * *", command: "select 1" });
  await post(A, "/migrations", { name: "001_base", sql: "create table base (id int primary key)" });
  const K = `pk-${suffix}`;
  const step = await withStep(A);
  await create("Copy " + suffix, K, { kind: "clone", project: A });
  await step(K);
  assert.deepEqual((await sql(K, "select body from notes where id = 1"))[0].rows, [[`${A} data`]]);
  assert.equal(
    (await connect(K, ka).from("notes").select()).status,
    401,
    "the key of the source does not work in the copy",
  );
  assert.equal((await connect(A, ka).from("notes").select()).status, 200, "the source goes on working");
  assert.deepEqual(
    [(await p(K, "/cron")).automation, (await p(A, "/cron")).automation, (await p(K, "/cron")).jobs.length],
    [false, true, 1],
  );
  const kk = connect(K, await newKey(K, "secret"));
  assert.equal(
    await (await kk.storage.from("docs").download("a.txt")).data.text(),
    "secret",
    "files are in the copy too",
  );
  await kk.storage.from("docs").remove(["a.txt"]);
  assert.equal(
    await (await connect(A, ka).storage.from("docs").download("a.txt")).data.text(),
    "secret",
    "deleting in the copy does not touch the source",
  );
  await post(K, "/migrations", {
    name: "002_new",
    sql: "alter table notes add column star boolean not null default false; create index notes_body on notes (body)",
  });
  const f = await p(K, `/diff/${A}`);
  assert.deepEqual(
    f.items.map((x) => [x.change, x.kind, x.name]),
    [
      ["added", "column", "notes.star"],
      ["added", "index", "notes_body"],
    ],
  );
  assert.deepEqual(
    [f.pending_migrations, f.incoming_migrations].map((l) => l.map((x) => x.name)),
    [["002_new"], []],
  );
  const reverse = await p(A, `/diff/${K}`);
  assert.deepEqual(
    [reverse.pending_migrations, reverse.incoming_migrations].map((l) => l.map((x) => x.name)),
    [[], ["002_new"]],
    "seen from the main project the migration is on the incoming side",
  );
  assert.equal(
    (await p(K, "/schema")).tables.find((x) => x.name === "notes").rows,
    1,
    "in a small table the row count is real, not an estimate",
  );
  const Y = `ps-${suffix}`;
  await create("Structure " + suffix, Y, { kind: "clone", project: A, data: false });
  assert.deepEqual(
    (await sql(Y, "select (select count(*) from notes), (select count(*) from storage.objects)"))[0].rows,
    [["0", "0"]],
  );
  assert.equal((await p(Y, "/users")).total, 0);
});

test("requests that arrive during a clone wait and do not fail", async () => {
  let stop = false;
  const statuses = {};
  const traffic = Promise.all(
    Array.from({ length: 6 }, async () => {
      while (!stop) {
        const r = await fetch(`${BASE}/p/${B}/rest/v1/notes?select=id`, { headers: { apikey: kb } });
        await r.text();
        statuses[r.status] = (statuses[r.status] ?? 0) + 1;
      }
    }),
  );
  await create("Under load " + suffix, `pl-${suffix}`, { kind: "clone", project: B });
  stop = true;
  await traffic;
  assert.deepEqual(Object.keys(statuses), ["200"], JSON.stringify(statuses));
});

test("a new project is opened from a backup and swapped onto the main address", async () => {
  // the three kinds of triggers that BaseHive itself puts on tables
  await sql(B, "alter table notes add v extensions.vector(4)");
  await post(B, "/realtime", { table: "notes", enabled: true });
  await post(B, "/webhooks", { name: "h", table: "notes", events: ["INSERT"], url: "https://example.com/hook" });
  await post(B, "/ai/tables", { table: "notes", target: "v", columns: ["body"] });
  const triggers = async (ref) =>
    (
      await sql(ref, "select tgname from pg_trigger where tgrelid = 'notes'::regclass and not tgisinternal order by 1")
    )[0].rows.flat();
  // a function that everybody may call and one with the usual rights: what anon and authenticated may do with them
  await sql(
    B,
    "create function open_f() returns int language sql as 'select 1'; grant execute on function open_f() to public; create function usual_f() returns int language sql as 'select 1'",
  );
  const rights = async (ref) =>
    (
      await sql(
        ref,
        "select f, has_function_privilege('anon', f, 'execute'), has_function_privilege('authenticated', f, 'execute') from unnest(array['open_f()', 'usual_f()']) f",
      )
    )[0].rows;
  const allowed = [
    ["open_f()", "t", "t"],
    ["usual_f()", "f", "t"],
  ];
  assert.deepEqual(await rights(B), allowed);
  const own = await triggers(B);
  assert.equal(own.length, 3, own.join());
  const step = await withStep(B);
  const y = await post(B, "/backups");
  const before = (await p(B, "/schema")).tables.find((x) => x.name === "notes");
  await admin(`/projects/${B}/ai`, { method: "PUT", body: { provider: "", app_memory: true } });
  await sql(B, "drop table notes");
  const G = `pr-${suffix}`;
  await create("Restored " + suffix, G, { kind: "backup", project: B, backup: y.id });
  const after = (await p(G, "/schema")).tables.find((x) => x.name === "notes");
  for (const k of ["columns", "pk", "policies", "rls"]) assert.deepEqual(after[k], before[k], k);
  await step(G);
  assert.deepEqual(await triggers(G), own, "realtime, webhooks and vectors go on");
  assert.deepEqual(await rights(G), allowed, "the rights on functions are the same");
  await sql(G, "drop function usual_f(); create function usual_f() returns int language sql as 'select 1'");
  assert.deepEqual(await rights(G), allowed, "and so are those of a function made afterwards");
  assert.deepEqual(
    (
      await sql(
        G,
        "select has_table_privilege('anon', 'notes', 'select'), has_table_privilege('anon', 'notes', 'insert')",
      )
    )[0].rows,
    [["t", "f"]],
  );
  await assert.rejects(post(B, "/swap", { with: G }), (x) => x.body.code === "confirm_required");
  await assert.rejects(post(B, "/swap", { confirm: B }), (x) => x.body.code === "with_required");
  await assert.rejects(
    admin("/projects", { method: "POST", body: { name: "Stats" } }),
    (x) => x.body.code === "ref_taken",
    "GET /projects/stats has another meaning",
  );
  await admin(`/projects/${B}`, {
    method: "PATCH",
    body: { max_rows: 77, access: { mode: "allowlist", ips: ["203.0.113.5"] } },
  });
  await post(B, "/swap", { with: G, confirm: B });
  const [atB, atG] = [(await admin(`/projects/${B}`)).settings, (await admin(`/projects/${G}`)).settings];
  assert.deepEqual([atB.max_rows, atG.max_rows], [77, 0], "settings stay with the address");
  const memory = async (ref) => (await admin(`/projects/${ref}/ai`)).app_memory;
  assert.deepEqual([await memory(B), await memory(G)], [true, false], "the AI settings too");
  assert.deepEqual([atB.access?.mode, atG.access?.mode], ["allowlist", "allowlist"], "neither side opens up");
  await admin(`/projects/${B}`, { method: "PATCH", body: { max_rows: 0, access: null } });
  assert.equal(
    (await connect(B, kb).from("notes").select().single()).data.body,
    `${B} data`,
    "same address, same key, the data is back",
  );
  assert.equal(
    (await connect(G, kb).from("notes").select()).status,
    404,
    "the broken state stays on the other address",
  );
});

test("pause, resume, trash, restore, permanent delete", async () => {
  const R = `pc-${suffix}`,
    health = () => fetch(`${BASE}/p/${R}/auth/v1/health`).then((r) => r.status);
  await create("Cycle " + suffix, R);
  await post(R, "/pause");
  assert.equal(await health(), 503);
  await post(R, "/resume");
  assert.equal(await health(), 200);
  await assert.rejects(
    admin(`/projects/${R}`, { method: "DELETE", body: { confirm: "wrong" } }),
    (x) => x.body.code === "confirm_required",
  );
  await assert.rejects(
    admin(`/projects/${R}/permanent`, { method: "DELETE", body: { confirm: R } }),
    (x) => x.body.code === "wrong_status",
    "it must be in the trash first",
  );
  const c = await admin(`/projects/${R}`, { method: "DELETE", body: { confirm: R } });
  assert.match(c.backup, /-deletion$/, "a backup is taken before deleting");
  assert.equal(await health(), 503);
  await assert.rejects(
    admin("/projects", { method: "POST", body: { name: "same name", ref: R } }),
    (x) => x.body.code === "ref_taken",
  );
  await post(R, "/untrash");
  assert.equal(await health(), 200);
  await remove(R);
  assert.ok(!(await admin("/projects")).some((x) => x.ref === R));
});

test("address rules, project settings and origin restriction", async () => {
  for (const ref of ["a", "Upper", "1digit", "under_score", "trail-", "two--dashes", "x".repeat(31), "../etc"])
    await assert.rejects(
      admin("/projects", { method: "POST", body: { name: "x", ref } }),
      (x) => x.status === 400,
      ref,
    );
  await sql(A, "insert into notes select g, 'x' from generate_series(2, 20) g");
  await admin(`/projects/${A}`, { method: "PATCH", body: { origins: ["https://app.example/"], max_rows: 5 } });
  const preflight = (ref, origin) =>
    fetch(`${BASE}/p/${ref}/rest/v1/notes`, {
      method: "OPTIONS",
      headers: { origin, "access-control-request-method": "GET" },
    });
  assert.equal(
    (await preflight(A, "https://app.example")).headers.get("access-control-allow-origin"),
    "https://app.example",
  );
  assert.equal((await preflight(A, "https://other.example")).status, 403);
  assert.equal((await preflight(B, "https://other.example")).status, 204, "the setting affects only that project");
  assert.equal((await connect(A, ka).from("notes").select()).data.length, 5);
  await admin(`/projects/${A}`, { method: "PATCH", body: { origins: [], max_rows: 0 } });
  assert.equal((await connect(A, ka).from("notes").select()).data.length, 20);
  await assert.rejects(
    admin(`/projects/${A}`, { method: "PATCH", body: { origins: ["https://x.example/path"] } }),
    (x) => x.status === 400,
  );
});

test("long SQL does not hold up a change of the structure", async () => {
  await sql(B, "create table live (id int primary key)");
  const long = [1, 2].map(() => sql(B, "select pg_sleep(6)"));
  await sleep(500);
  const start = Date.now();
  await sql(B, "alter publication supabase_realtime add table live");
  await post(B, "/migrations", { name: "live-" + suffix, sql: "alter table live add note text" });
  assert.ok(Date.now() - start < 4000, `${Date.now() - start} ms`);
  const at = await sql(
    B,
    "select count(*) from pg_trigger where tgname = 'basehive_realtime' and tgrelid = 'live'::regclass",
  );
  assert.equal(Number(at[0].rows[0][0]), 1);
  await Promise.all(long);
});

test("the access setting of a project replaces that of the server", async () => {
  const outside = (ref) =>
    fetch(`${BASE}/p/${ref}/auth/v1/health`, { headers: { "x-forwarded-for": "198.51.100.9" } }).then((r) => r.status);
  await admin(`/projects/${A}`, { method: "PATCH", body: { access: { mode: "allowlist", ips: ["203.0.113.5"] } } });
  assert.deepEqual([await outside(A), await outside(B)], [403, 200]);
  await admin(`/projects/${A}`, { method: "PATCH", body: { access: null } });
  assert.equal(await outside(A), 200);
});

test("TypeScript types, export, logs and usage", async () => {
  assert.match(
    await (await p(A, "/types", { raw: true })).text(),
    /notes: \{\s+Row: \{\s+id: number\s+body: string \| null/,
  );
  await sql(
    A,
    `create table exported (id int primary key, body text, j jsonb); insert into exported values (1, E'line "one"\\nsecond; line', '{"a":"é"}'), (2, null, null)`,
  );
  assert.equal(
    await (await p(A, "/export/exported", { raw: true })).text(),
    'id,body,j\n1,"line ""one""\nsecond; line","{""a"": ""é""}"\n2,,\n',
  );
  const nd = (await (await p(A, "/export/exported?format=json", { raw: true })).text())
    .trim()
    .split("\n")
    .map((x) => JSON.parse(x));
  assert.deepEqual(nd[0], { id: 1, body: 'line "one"\nsecond; line', j: { a: "é" } });
  const x = Buffer.from(await (await p(A, "/export/exported?format=excel", { raw: true })).arrayBuffer());
  assert.deepEqual([...x.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  await assert.rejects(p(A, "/export/none"), (e) => e.status === 404);
  await fetch(`${BASE}/p/${A}/rest/v1/missing_table?email=eq.hidden%40example.test`, { headers: { apikey: ka } });
  const g = await until(async () => (await p(A, "/logs?q=missing_table"))[0]);
  assert.deepEqual([g.status, g.source, g.params, g.code], [404, "api", ["email"], "PGRST205"]);
  assert.ok(!JSON.stringify(await p(A, "/logs")).includes("hidden%40"), "filter values are not written into the log");
  const u = await p(A, "/usage?hours=24");
  assert.equal(u.length, 24);
  assert.ok(u.at(-1).requests > 0);
});
