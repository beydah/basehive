import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { admin, BASE, suffix } from "./helpers.mjs";

// Team: invitations, roles per project, privilege escalation, sessions and keys of a disabled member
const P1 = `ta-${suffix}`,
  P2 = `tb-${suffix}`,
  members = [];
const password = randomBytes(12).toString("hex");
const invite = async (name, x = {}) => {
  const r = await admin("/members", { method: "POST", body: { name, email: `${name}-${suffix}@example.test`, ...x } });
  members.push(r.id);
  return { ...r, email: `${name}-${suffix}@example.test`, token: r.invite_url.split("/invite/")[1] };
};
const accept = (token, pw) =>
  fetch(`${BASE}/admin/v1/invite`, { method: "POST", body: JSON.stringify({ token, password: pw }) });
const signIn = async (user, pw = password) => {
  const r = await fetch(`${BASE}/admin/v1/login`, {
    method: "POST",
    body: JSON.stringify({ user, password: pw, token: true }),
  });
  return { status: r.status, token: (await r.json()).token };
};
const attempt = (token, path, method = "GET", body) =>
  admin(path, { token, method, body }).then(
    () => 200,
    (e) => e.status,
  );

let developer, viewer, owner;
before(async () => {
  await Promise.all([P1, P2].map((ref) => admin("/projects", { method: "POST", body: { name: ref, ref } })));
  for (const [name, role] of [
    ["dev", "developer"],
    ["view", "viewer"],
    ["own", "owner"],
  ]) {
    const u = await invite(name, { projects: { [P1]: role } });
    assert.equal((await accept(u.token, password)).status, 200);
    u.session = (await signIn(u.email)).token;
    if (name === "dev") developer = u;
    else if (name === "view") viewer = u;
    else owner = u;
  }
});
after(async () => {
  for (const id of members) await admin(`/members/${id}`, { method: "DELETE" }).catch(() => {});
  for (const r of [P1, P2])
    for (const y of ["", "/permanent"])
      await admin(`/projects/${r}${y}`, { method: "DELETE", body: { confirm: r } }).catch(() => {});
});

test("an invitation works once; a weak password and a broken token are refused", async () => {
  const u = await invite("invitee");
  assert.deepEqual(await (await accept(u.token)).json(), { name: "invitee", email: u.email });
  assert.equal((await accept(u.token, "short")).status, 400);
  assert.equal((await signIn(u.email)).status, 401, "no sign-in before a password is set");
  const [a, b] = await Promise.all([accept(u.token, password), accept(u.token, password)]);
  assert.deepEqual([a.status, b.status].sort(), [200, 404], "the same invitation cannot be used twice");
  assert.equal((await accept(u.token, password)).status, 404);
  assert.equal((await accept("made-up", password)).status, 404);
  const y = await admin(`/members/${u.id}/invite`, { method: "POST" });
  assert.equal((await signIn(u.email)).status, 200, "a new invitation does not break the old password");
  assert.equal((await accept(y.invite_url.split("/invite/")[1], password + "2")).status, 200);
  assert.deepEqual([(await signIn(u.email)).status, (await signIn(u.email, password + "2")).status], [401, 200]);
  await assert.rejects(invite("invitee"), (x) => x.status === 409);
});

test("what a role sees and can do", async () => {
  const p = `/projects/${P1}`;
  const allowed = async (u) => [
    await attempt(u.session, p + "/schema"),
    await attempt(u.session, p + "/sql", "POST", { sql: "select 1", write: true }),
    await attempt(u.session, p + "/users"),
    await attempt(u.session, p + "/backups", "POST"),
    await attempt(u.session, p, "PATCH", { name: P1 }),
  ];
  assert.deepEqual(await allowed(viewer), [200, 403, 403, 403, 403]);
  assert.deepEqual(await allowed(developer), [200, 200, 200, 200, 403]);
  assert.deepEqual(await allowed(owner), [200, 200, 200, 200, 200]);
  for (const u of [viewer, developer, owner]) {
    assert.deepEqual(
      (await admin("/me", { token: u.session })).scopes,
      [],
      "the panel expects an empty list, not null",
    );
    assert.deepEqual(
      (await admin("/projects", { token: u.session })).map((x) => x.ref),
      [P1],
    );
    assert.equal(
      await attempt(u.session, `/projects/${P2}/schema`),
      404,
      "even the existence of a project without membership is not told",
    );
    for (const [y, m, b] of [
      ["/members"],
      ["/server"],
      ["/settings"],
      ["/projects", "POST", { name: "x" }],
      ["/agents"],
      [`/projects/${P1}/members`, "PUT", { [u.id]: "owner" }],
    ])
      if (!(u === owner && y.endsWith("/members") && m))
        assert.ok([403, 404, 405].includes(await attempt(u.session, y, m, b)), y);
  }
});

test("a member cannot make an agent key beyond its own rights; a lower role closes the key", async () => {
  const make = (u, scopes) =>
    admin(`/projects/${P1}/keys`, {
      method: "POST",
      token: u.session,
      body: { name: "member " + suffix, kind: "agent", scopes },
    });
  await assert.rejects(make(viewer, ["read", "data"]), (x) => x.status === 403);
  for (const kind of ["publishable", "secret"])
    await assert.rejects(
      admin(`/projects/${P1}/keys`, { method: "POST", token: viewer.session, body: { name: "x", kind } }),
      (x) => x.status === 403,
    );
  const own = await make(viewer, ["read"]), // everybody may connect their own agents
    list = (u) => admin(`/projects/${P1}/keys`, { token: u.session });
  assert.deepEqual([(await list(viewer)).agents.length, (await list(viewer)).app.length], [1, 0]);
  const foreign = (await make(developer, ["read"])).info.id,
    drop = (id) => admin(`/projects/${P1}/keys/${id}`, { method: "DELETE", token: viewer.session });
  await assert.rejects(drop(foreign), (x) => x.status === 404);
  await assert.rejects(admin(`/projects/${P1}/keys`, { token: own.key }), (x) => x.status === 403);
  await drop(own.info.id);
  assert.equal(await attempt(own.key, `/projects/${P1}/schema`), 401);
  await assert.rejects(make(developer, ["read", "settings"]), (x) => x.status === 403);
  const k = await make(developer, ["read", "schema"]);
  assert.equal(await attempt(k.key, `/projects/${P1}/schema`), 200);
  await admin(`/members/${developer.id}`, { method: "PATCH", body: { projects: { [P1]: "viewer" } } });
  assert.equal(await attempt(k.key, `/projects/${P1}/schema`), 401);
  await admin(`/members/${developer.id}`, { method: "PATCH", body: { projects: { [P1]: "developer" } } });
});

test("a disabled or deleted member is out at once", async () => {
  const u = await invite("leaver", { projects: { [P1]: "developer" } });
  await accept(u.token, password);
  const { token } = await signIn(u.email);
  const k = await admin(`/projects/${P1}/keys`, {
    method: "POST",
    token,
    body: { name: "leaver " + suffix, kind: "agent", scopes: ["read"] },
  });
  assert.equal(await attempt(token, `/projects/${P1}/schema`), 200);
  await admin(`/members/${u.id}`, { method: "PATCH", body: { disabled: true } });
  assert.deepEqual(
    [
      await attempt(token, `/projects/${P1}/schema`),
      await attempt(k.key, `/projects/${P1}/schema`),
      (await signIn(u.email)).status,
    ],
    [401, 401, 401],
  );
  await admin(`/members/${u.id}`, { method: "PATCH", body: { disabled: false } });
  const t2 = (await signIn(u.email)).token;
  assert.equal(await attempt(t2, `/projects/${P1}/schema`), 200);
  await admin(`/members/${u.id}`, { method: "DELETE" });
  assert.equal(await attempt(t2, `/projects/${P1}/schema`), 401);
});

test("a team administrator sees every project but cannot disable themselves", async () => {
  const u = await invite("manager", { admin: true });
  await accept(u.token, password);
  const { token } = await signIn(u.email);
  assert.deepEqual(
    [await attempt(token, `/projects/${P2}/schema`), await attempt(token, "/members"), await attempt(token, "/server")],
    [200, 200, 200],
  );
  assert.equal(await attempt(token, `/members/${u.id}`, "PATCH", { disabled: true }), 409);
  assert.equal(await attempt(token, `/members/${u.id}`, "DELETE"), 409);
});
