import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import {
  sql,
  apiKey,
  client,
  createUser,
  signedIn,
  runCleanup,
  suffix,
  API_URL,
  BASE,
  PROJECT,
  root,
} from "./helpers.mjs";

let publishable, secret, s;
before(async () => {
  [publishable, secret] = await Promise.all([apiKey("publishable"), apiKey("secret")]);
  s = client(secret);
});
after(runCleanup);

test("sign-in, user info, getClaims (the signature is verified in the client)", async () => {
  const k = await createUser(s, "claims", { app_metadata: { role: "editor" }, user_metadata: { name: "Zoë" } });
  const c = await signedIn(publishable, k);
  const {
    data: { user },
  } = await c.auth.getUser();
  assert.deepEqual(
    [user.id, user.app_metadata.role, user.user_metadata.name, user.encrypted_password],
    [k.id, "editor", "Zoë", undefined],
  );
  const { data, error } = await c.auth.getClaims();
  assert.equal(error, null);
  assert.deepEqual(
    [data.claims.sub, data.claims.role, data.claims.app_metadata.role, data.header.alg],
    [k.id, "authenticated", "editor", "ES256"],
  );
});

test("a wrong password and an unknown user get the same answer", async () => {
  const k = await createUser(s, "wrong");
  const c = client(publishable);
  const x = await c.auth.signInWithPassword({ email: k.email, password: "wrong-password" });
  const y = await c.auth.signInWithPassword({ email: `none-${suffix}@example.test`, password: "wrong-password" });
  assert.deepEqual([x.error.code, x.error.message, x.error.status], [y.error.code, y.error.message, y.error.status]);
  assert.equal(x.error.code, "invalid_credentials");
});

test("repeated failed attempts are limited", async () => {
  const k = await createUser(s, "limit");
  const c = client(publishable);
  let last;
  for (let i = 0; i < 10; i++) last = await c.auth.signInWithPassword({ email: k.email, password: "wrong-password" });
  assert.equal(last.error.status, 429);
  assert.equal((await c.auth.signInWithPassword({ email: k.email, password: k.password })).error.status, 429);
});

test("the refresh token rotates; reusing an old one closes the session", async () => {
  const k = await createUser(s, "refresh");
  const c = await signedIn(publishable, k);
  const r1 = c.session.refresh_token;
  const refresh = async (t) => {
    const r = await fetch(`${API_URL}/auth/v1/token?grant_type=refresh_token`, {
      method: "POST",
      headers: { apikey: publishable },
      body: JSON.stringify({ refresh_token: t }),
    });
    return { st: r.status, ...(await r.json()) };
  };
  const [i1, i2] = await Promise.all([refresh(r1), refresh(r1)]); // two tabs at the same time
  assert.deepEqual([i1.st, i2.st], [200, 200]);
  const y = await refresh(i1.refresh_token);
  assert.equal(y.st, 200);
  await sql("select 1");
  // outside the 10 second grace period: only the system could move the record back in time, so the test waits
  await new Promise((z) => setTimeout(z, 10500));
  const e = await refresh(r1);
  assert.deepEqual([e.st, e.error_code], [400, "refresh_token_already_used"]);
  assert.equal((await refresh(y.refresh_token)).st, 400, "the whole session of a stolen token is closed");
});

test("public sign-up is off; admin endpoints need the secret key", async () => {
  const c = client(publishable);
  assert.equal(
    (await c.auth.signUp({ email: `x-${suffix}@example.test`, password: "a-long-password" })).error.code,
    "signup_disabled",
  );
  assert.equal((await c.auth.admin.listUsers()).error.status, 403);
  const k = await createUser(s, "regular");
  const u = await signedIn(publishable, k);
  const r = await fetch(`${API_URL}/auth/v1/admin/users`, {
    headers: { apikey: publishable, authorization: "Bearer " + u.session.access_token },
  });
  assert.equal(r.status, 403);
});

test("admin: list, update, ban, delete", async () => {
  const k = await createUser(s, "managed");
  const l = await s.auth.admin.listUsers({ page: 1, perPage: 1000 });
  assert.ok(l.data.users.some((u) => u.id === k.id) && l.data.total >= 1);
  assert.equal((await s.auth.admin.getUserById(k.id)).data.user.email, k.email);
  const g = await s.auth.admin.updateUserById(k.id, {
    app_metadata: { role: "admin" },
    user_metadata: { x: 1, deep: { empty: null } },
  });
  assert.deepEqual(
    [g.data.user.app_metadata.role, g.data.user.app_metadata.provider, g.data.user.user_metadata],
    ["admin", "email", { x: 1, deep: { empty: null } }],
  );
  const h = await s.auth.admin.updateUserById(k.id, { user_metadata: { x: null } });
  assert.deepEqual(h.data.user.user_metadata, { deep: { empty: null } }, "null removes a value, but only at the top");
  const c = await signedIn(publishable, k);
  await s.auth.admin.updateUserById(k.id, { ban_duration: "24h" });
  assert.notEqual((await c.auth.getUser()).error, null, "the open session of a banned user is closed");
  assert.equal((await client(publishable).auth.signInWithPassword(k)).error.code, "user_banned");
  await s.auth.admin.updateUserById(k.id, { ban_duration: "none", password: "brand-new-password-1" });
  assert.equal(
    (await client(publishable).auth.signInWithPassword({ email: k.email, password: "brand-new-password-1" })).error,
    null,
  );
  assert.equal(
    (await s.auth.admin.createUser({ email: k.email, password: "a-long-password" })).error.code,
    "email_exists",
  );
  assert.equal(
    (await s.auth.admin.createUser({ email: `short-${suffix}@example.test`, password: "short" })).error.code,
    "weak_password",
  );
  assert.equal(
    (await s.auth.admin.createUser({ email: "invalid", password: "a-long-password" })).error.code,
    "validation_failed",
  );
  assert.equal(
    (
      await s.auth.admin.createUser({
        email: `role-${suffix}@example.test`,
        password: "a-long-password",
        role: "service_role",
      })
    ).error.code,
    "validation_failed",
  );
  assert.equal((await s.auth.admin.deleteUser(k.id)).error, null);
  assert.equal((await s.auth.admin.getUserById(k.id)).error.status, 404);
});

test("users change their own password, not their email or role", async () => {
  const k = await createUser(s, "self");
  const [c, other] = await Promise.all([signedIn(publishable, k), signedIn(publishable, k)]);
  assert.equal((await c.auth.updateUser({ password: "changed-password-9" })).error, null);
  assert.equal((await c.auth.getUser()).error, null, "this session goes on");
  assert.notEqual((await other.auth.getUser()).error, null, "other sessions are closed");
  assert.equal((await c.auth.updateUser({ email: `new-${suffix}@example.test` })).error.code, "email_change_disabled");
  await c.auth.updateUser({ data: { role: "admin" } });
  assert.equal((await s.auth.admin.getUserById(k.id)).data.user.app_metadata.role, undefined);
});

test("administrator sign-in: cookie, CSRF protection and sign-out", async () => {
  const signIn = (password) =>
    fetch(`${BASE}/admin/v1/login`, { method: "POST", body: JSON.stringify({ user: root.user, password }) });
  assert.equal((await signIn("wrong")).status, 401);
  const r = await signIn(root.password);
  assert.equal(r.status, 200);
  const cookie = r.headers.get("set-cookie");
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  const c = cookie.split(";")[0];
  assert.equal((await fetch(`${BASE}/admin/v1/me`, { headers: { cookie: c } })).status, 200);
  // a writing request with a cookie but without the panel header is refused (CSRF)
  assert.equal(
    (await fetch(`${BASE}/admin/v1/projects/${PROJECT}/backups`, { method: "POST", headers: { cookie: c } })).status,
    403,
  );
  assert.equal(
    (
      await fetch(`${BASE}/admin/v1/logout`, {
        method: "POST",
        headers: { cookie: c, "x-basehive": "1", origin: "https://evil.example" },
      })
    ).status,
    403,
  );
  assert.equal(
    (await fetch(`${BASE}/admin/v1/logout`, { method: "POST", headers: { cookie: c, "x-basehive": "1" } })).status,
    200,
  );
  assert.equal((await fetch(`${BASE}/admin/v1/me`, { headers: { cookie: c } })).status, 401);
});
