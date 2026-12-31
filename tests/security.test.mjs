import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync, createSign } from "node:crypto";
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
  BASE,
  PROJECT,
} from "./helpers.mjs";

const n = `s_note_${suffix}`,
  h = `s_public_${suffix}`,
  bare = `s_nopolicy_${suffix}`;
let publishable, secret, s, a, b, ca, cb;
before(async () => {
  [publishable, secret] = await Promise.all([apiKey("publishable"), apiKey("secret")]);
  s = client(secret);
  await sql(`create table ${n} (id int generated always as identity primary key, owner uuid not null references auth.users(id) on delete cascade, body text);
    create table ${h} (id int primary key, body text); insert into ${h} values (1, 'for everyone');
    create table ${bare} (id int primary key, secret text); insert into ${bare} values (1, 'hidden');
    create function s_hidden_${suffix}() returns text language sql as $$ select 'x' $$;`);
  cleanup.push(() => sql(`drop table ${n}, ${h}, ${bare}; drop function s_hidden_${suffix}`));
  await admin("/policies", { method: "POST", body: { table: n, preset: "own_rows", column: "owner" } });
  await admin("/policies", { method: "POST", body: { table: h, preset: "public_read" } });
  await waitForTable(s, bare);
  [a, b] = await Promise.all([createUser(s, "alice"), createUser(s, "bob")]);
  [ca, cb] = await Promise.all([signedIn(publishable, a), signedIn(publishable, b)]);
  await ca.from(n).insert({ owner: a.id, body: "alice note" });
  await cb.from(n).insert({ owner: b.id, body: "bob note" });
});
after(runCleanup);

test("row level security: everyone sees and changes only their own rows", async () => {
  assert.deepEqual((await ca.from(n).select("body")).data, [{ body: "alice note" }]);
  assert.deepEqual((await cb.from(n).select("body")).data, [{ body: "bob note" }]);
  assert.equal((await ca.from(n).insert({ owner: b.id, body: "fake" })).error.code, "42501");
  assert.deepEqual((await ca.from(n).update({ body: "taken over" }).eq("owner", b.id).select()).data, []);
  assert.equal((await ca.from(n).update({ owner: b.id }).eq("owner", a.id)).error.code, "42501");
  assert.equal((await ca.from(n).delete({ count: "exact" }).eq("owner", b.id)).count, 0);
  assert.equal((await s.from(n).select("id", { count: "exact", head: true })).count, 2);
});

test("a new table has row level security on: without a policy nobody sees it", async () => {
  for (const c of [client(publishable), ca]) assert.deepEqual((await c.from(bare).select()).data, []);
  assert.deepEqual((await s.from(bare).select("secret")).data, [{ secret: "hidden" }]);
  assert.equal((await ca.from(bare).insert({ id: 2, secret: "x" })).error.code, "42501");
});

test("a client that is not signed in only reads the public table: no writes, no function calls", async () => {
  const c = client(publishable);
  assert.equal((await c.from(h).select()).data.length, 1);
  assert.deepEqual((await c.from(n).select()).data, []);
  const w = await c.from(h).insert({ id: 2, body: "x" });
  assert.deepEqual([w.status, w.error.code], [401, "42501"]);
  assert.equal((await c.rpc(`s_hidden_${suffix}`)).error.code, "42501");
});

test("no key, a broken key, a revoked key and an agent key cannot enter the data API", async () => {
  const call = (hd, path = `/rest/v1/${h}`) => fetch(API_URL + path, { headers: hd }).then((r) => r.status);
  assert.equal(await call({}), 401);
  assert.equal(await call({ apikey: "bh_secret_made_up" }), 401);
  assert.equal(await call({ apikey: secret.slice(0, -1) + (secret.endsWith("A") ? "B" : "A") }), 401);
  assert.equal(await call({ apikey: await apiKey("agent", { scopes: ["read", "data"] }) }), 401);
  const k = await admin("/keys", { method: "POST", body: { name: "revoked", kind: "secret" } });
  assert.equal(await call({ apikey: k.key }), 200);
  await admin(`/keys/${k.info.id}`, { method: "DELETE" });
  assert.equal(await call({ apikey: k.key }), 401);
  assert.equal(await call({ apikey: "null", authorization: "Bearer " + ca.session.access_token }), 401);
});

test("the secret key cannot be used from a browser", async () => {
  const r = await fetch(`${API_URL}/rest/v1/${h}`, { headers: { apikey: secret, origin: "https://site.example" } });
  assert.equal(r.status, 401);
  assert.equal(
    (await fetch(`${API_URL}/rest/v1/${h}`, { headers: { apikey: publishable, origin: "https://site.example" } }))
      .status,
    200,
  );
});

test("a forged user token is refused", async () => {
  const [head, payload, signature] = ca.session.access_token.split(".");
  const b64 = (x) => Buffer.from(typeof x === "string" ? x : JSON.stringify(x)).toString("base64url");
  const c = JSON.parse(Buffer.from(payload, "base64url"));
  const header = JSON.parse(Buffer.from(head, "base64url"));
  assert.equal(header.alg, "ES256");
  const jwks = await (await fetch(`${API_URL}/auth/v1/.well-known/jwks.json`)).json();
  assert.equal(jwks.keys[0].d, undefined);
  const raised = b64({ ...c, role: "service_role", sub: b.id });
  const none = `${b64({ alg: "none", typ: "JWT", kid: header.kid })}.${raised}.`;
  const hs = `${b64({ alg: "HS256", typ: "JWT", kid: header.kid })}.${raised}`;
  const hsSigned = hs + "." + createHmac("sha256", JSON.stringify(jwks.keys[0])).update(hs).digest("base64url");
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const es = `${head}.${raised}`;
  const esSigned =
    es +
    "." +
    createSign("SHA256").update(es).sign({ key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
  for (const t of [
    none,
    hsSigned,
    esSigned,
    `${head}.${raised}.${signature}`,
    `${head}.${payload}.${"A".repeat(86)}`,
    `${head}.${payload}`,
    "x",
  ]) {
    const r = await fetch(`${API_URL}/rest/v1/${n}`, {
      headers: { apikey: publishable, authorization: "Bearer " + t },
    });
    assert.equal(r.status, 401, t.slice(0, 40));
  }
});

test("internal schemas and password hashes are closed to the outside", async () => {
  for (const t of ["users", "api_keys", "pg_authid", "auth.users", "settings"])
    assert.equal((await s.from(t).select()).status, 404);
  assert.equal((await s.schema("auth").from("users").select()).error.code, "PGRST106");
  assert.equal((await s.schema("basehive").from("api_keys").select()).error.code, "PGRST106");
  const forbidden = [
    "select encrypted_password from auth.users",
    "select * from auth.refresh_tokens",
    "select * from basehive.api_keys",
    "select secret from basehive.webhooks",
    "insert into cron.job(schedule, command) values ('* * * * *', 'select 1')",
    "select * from extensions.pg_stat_statements",
    "select * from pg_authid",
    "select pg_read_file('/etc/passwd')",
    "copy (select 1) to program 'id'",
    "copy (select 1) to '/tmp/x'",
    "create role intruder superuser",
    "alter role basehive_admin superuser",
    "set role postgres",
    "set role basehive_system",
    "alter system set log_statement = 'all'",
    "select lo_import('/etc/passwd')",
    "drop event trigger basehive_ddl",
    "create extension dblink",
    "create extension postgres_fdw",
    "create database leak",
    "drop database basehive_control",
    "alter role basehive_hub password 'x'",
    "set role basehive_hub",
    "grant basehive_system to basehive_admin",
    `create function s_evil_${suffix}() returns trigger language plpgsql as 'begin return new; end'; create trigger k after insert on auth.users for each row execute function s_evil_${suffix}()`,
  ];
  for (const q of forbidden)
    await assert.rejects(sql(q), (x) => x.status === 400 && ["42501", "0A000", "58P01"].includes(x.body.code), q);
  // the trigger attempt is one transaction, so the function does not stay either
  assert.deepEqual((await sql(`select count(*) from pg_proc where proname = 's_evil_${suffix}'`))[0].rows, [["0"]]);
});

test("SQL injection: names and values never mix into the text", async () => {
  const attempt = async (q) => {
    const r = await fetch(`${API_URL}/rest/v1/${h}?${q}`, { headers: { apikey: secret } });
    await r.text();
    return r.status;
  };
  const hostile = [
    "select=id;drop table x",
    'select="id"";drop"',
    "id=eq.1;drop table x",
    "id=eq.1' or '1'='1",
    "body=eq.' or 1=1--",
    "order=id;select 1",
    "order=id.desc,(select 1)",
    "select=id::text;select 1",
    "select=id::text)from pg_authid--",
    "body=fts(simple';drop).x",
    'body=in.("a\\"),b)',
    "or=(id.eq.1,body.eq.'))--)",
    "select=body->'a'->>b",
    "limit=1;x",
    "body->>x'||'=eq.1",
    "id=eq.1%00",
  ];
  for (const q of hostile) {
    const st = await attempt(q.replace(/ /g, "%20"));
    assert.ok(st < 500, `${q} -> ${st}`);
  }
  assert.equal((await s.from(h).select().eq("body", "' or 1=1--")).data.length, 0);
  assert.equal((await s.from(h).select()).data.length, 1);
});

test("an agent key does only what it was given and cannot create a stronger one", async () => {
  const t = await apiKey("agent", { scopes: ["read", "keys"] });
  assert.ok((await admin("/schema", { token: t })).tables.length);
  const denied = async (path, o) =>
    await assert.rejects(admin(path, { token: t, ...o }), (x) => x.status === 403, path);
  await denied("/sql", { method: "POST", body: { sql: "select 1", write: true } });
  await denied("/migrations", { method: "POST", body: { name: "x", sql: "select 1" } });
  await denied("/users");
  await denied("/keys", { method: "POST", body: { name: "x", kind: "secret" } });
  await denied("/keys", { method: "POST", body: { name: "x", kind: "agent", scopes: ["schema"] } });
  await denied("/settings/access", { method: "PUT", body: {} });
  await denied("/backups", { method: "POST" });
  await denied(`/rest/v1/${h}`, { method: "POST", body: { id: 9 } });
  await denied("/sql", { method: "POST", body: { sql: "select 1", as: a.id } });
  const reads = await admin("/sql", { method: "POST", token: t, body: { sql: `select count(*) from ${h}` } });
  assert.deepEqual(reads.results[0].rows, [["1"]]);
  for (const q of [
    `insert into ${h} values (5, 'x')`,
    `set default_transaction_read_only = off; delete from ${h}`,
    "select encrypted_password from auth.users",
  ])
    await assert.rejects(
      admin("/sql", { method: "POST", token: t, body: { sql: q } }),
      (x) => ["25006", "42501"].includes(x.body.code),
      q,
    );
});

test("the management API cannot be called from another site or without a session", async () => {
  assert.equal((await fetch(`${BASE}/admin/v1/projects/${PROJECT}/overview`)).status, 401);
  assert.equal(
    (await fetch(`${BASE}/admin/v1/login`, { method: "POST", headers: { origin: "https://evil.example" }, body: "{}" }))
      .status,
    403,
  );
  const r = await fetch(`${BASE}/admin/v1/me`, {
    method: "OPTIONS",
    headers: { origin: "https://evil.example", "access-control-request-method": "GET" },
  });
  assert.equal(r.headers.get("access-control-allow-origin"), null);
});

test("after sign-out the access token is invalid at once", async () => {
  const c = await signedIn(publishable, a);
  const call = () =>
    fetch(`${API_URL}/rest/v1/${n}`, {
      headers: { apikey: publishable, authorization: "Bearer " + c.session.access_token },
    }).then((r) => r.status);
  assert.equal(await call(), 200);
  await c.auth.signOut({ scope: "local" });
  assert.equal(await call(), 401);
  assert.deepEqual(
    (await ca.from(n).select("body")).data,
    [{ body: "alice note" }],
    "the other session is not affected",
  );
});

test("panel security headers", async () => {
  const r = await fetch(BASE + "/");
  const csp = r.headers.get("content-security-policy");
  assert.match(csp, /default-src 'none'/);
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
  assert.equal(r.headers.get("x-frame-options"), "DENY");
  assert.equal((await fetch(BASE + "/assets/../../../etc/passwd")).status, 404);
  assert.equal((await fetch(BASE + "/.env")).status, 404);
});

test("keys created and revoked at the same moment: every change counts at once", async () => {
  const create = () =>
      admin("/keys", { method: "POST", body: { name: `race-${suffix}`, kind: "publishable", expires_in_days: 1 } }),
    status = (k) => fetch(`${API_URL}/rest/v1/${n}?limit=0`, { headers: { apikey: k.key } }).then((r) => r.status);
  let old = await Promise.all(Array.from({ length: 6 }, create));
  for (let round = 0; round < 6; round++) {
    const [fresh] = await Promise.all([
      Promise.all(Array.from({ length: 6 }, create)),
      ...old.map((k) => admin(`/keys/${k.info.id}`, { method: "DELETE" })),
    ]);
    assert.deepEqual(await Promise.all(old.map(status)), Array(6).fill(401), "a revoked key still works");
    assert.ok(!(await Promise.all(fresh.map(status))).includes(401), "a new key does not work");
    old = fresh;
  }
  await Promise.all(old.map((k) => admin(`/keys/${k.info.id}`, { method: "DELETE" })));
});
