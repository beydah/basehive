// Two-step sign-in to the panel. Uses a team member, never the root account that the other tests sign in with.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { admin, BASE, root, suffix, sleep, totp } from "./helpers.mjs";

const email = `two-step-${suffix}@example.test`,
  password = "a long password " + suffix;
let id;
const post = (path, body, headers = {}) =>
  fetch(`${BASE}/admin/v1${path}`, { method: "POST", headers, body: JSON.stringify(body) });
const login = async (x = {}) => {
  const r = await post("/login", { user: email, password, token: true, ...x });
  return { status: r.status, ...(await r.json()) };
};

before(async () => {
  const m = await admin("/members", { method: "POST", body: { email, name: "Two Step", projects: {} } });
  id = m.id ?? (await admin("/members")).find((x) => x.email === email).id;
  const token = new URL(m.invite_url).hash.split("/").at(-1);
  assert.equal((await post("/invite", { token, password })).status, 200);
});
after(() => admin(`/members/${id}`, { method: "DELETE" }).catch(() => {}));

test("turn on, sign in with a code, a code works once, recovery code, turn off", async () => {
  const first = await login();
  assert.equal(first.status, 200);
  const call = (path, body, method = "POST") => admin(path, { method, body, token: first.token });
  assert.equal((await call("/me", undefined, "GET")).second_factor, false);
  const from = async (ip) =>
    (await admin("/me", { token: first.token, headers: ip ? { "x-forwarded-for": ip } : {} })).open_panel;
  assert.deepEqual([await from("198.51.100.9"), await from("192.168.1.4"), await from()], [true, false, false]);
  await assert.rejects(call("/me/second-factor", { password: "wrong" }), (e) => e.status === 403);
  const { secret, uri } = await call("/me/second-factor", { password });
  assert.match(uri, /^otpauth:\/\/totp\/BaseHive/);
  assert.equal((await login()).status, 200, "not active before it is confirmed");
  await assert.rejects(call("/me/second-factor/confirm", { code: "000000" }), (e) => e.status === 400);
  const other = await login();
  const { recovery_codes: codes } = await call("/me/second-factor/confirm", { code: totp(secret) });
  assert.equal(codes.length, 10);
  await assert.rejects(admin("/me", { token: other.token }), (e) => e.status === 401, "older sessions end");

  assert.equal((await login()).code, "second_factor_required");
  assert.equal((await login({ password: "wrong", code: totp(secret) })).code, "invalid_login");
  assert.equal((await login({ code: totp(secret) })).code, "second_factor_wrong", "the code used to confirm is spent");
  await sleep(30100 - (Date.now() % 30000));
  const code = totp(secret);
  assert.equal((await login({ code: code.slice(0, 3) + " " + code.slice(3) })).status, 200);
  assert.equal((await login({ code })).code, "second_factor_wrong", "and works once");
  assert.equal((await login({ code: codes[0] })).status, 200);
  assert.equal((await login({ code: codes[0] })).code, "second_factor_wrong", "a recovery code works once too");
  assert.equal((await call("/me", undefined, "GET")).second_factor, true);
  await assert.rejects(call("/me/second-factor", { password, code: "111111" }, "DELETE"), (e) => e.status === 400);
  await call("/me/second-factor", { password, code: codes[1] }, "DELETE");
  assert.equal((await login()).status, 200);
});

test("an administrator can turn it off for a member; agents have no second step", async () => {
  const { token } = await login();
  const { secret } = await admin("/me/second-factor", { method: "POST", token, body: { password } });
  await admin("/me/second-factor/confirm", { method: "POST", token, body: { code: totp(secret) } });
  assert.equal((await login()).code, "second_factor_required");
  await admin(`/members/${id}/second-factor`, { method: "DELETE" });
  assert.equal((await login()).status, 200);
  const agent = (
    await admin("/agents", { method: "POST", body: { name: "2fa " + suffix, scopes: ["read"], expires_in_days: 1 } })
  ).key;
  await assert.rejects(
    admin("/me/second-factor", { method: "POST", token: agent, body: { password } }),
    (e) => e.status === 403,
  );
});

test("signing in does not clear the count of wrong passwords for the root account", async () => {
  const headers = { "x-forwarded-for": "203.0.113.200" },
    wrong = async () =>
      (await (await post("/login", { user: root.user, password: "wrong", token: true }, headers)).json()).code;
  for (let i = 0; i < 4; i++) assert.equal(await wrong(), "invalid_login");
  assert.equal((await post("/login", { user: email, password, token: true }, headers)).status, 200);
  assert.deepEqual([await wrong(), await wrong()], ["invalid_login", "too_many_attempts"]);
});

test("attempts sent at the same time do not get past the limit", async () => {
  const together = async (body, ip) => {
    const answers = await Promise.all(
      Array.from({ length: 30 }, () =>
        post("/login", { token: true, ...body }, { "x-forwarded-for": ip }).then((r) => r.json()),
      ),
    );
    return (code) => answers.filter((x) => x.code === code).length;
  };
  const passwords = await together({ user: `nobody-${suffix}@example.test`, password: "wrong" }, "203.0.113.201"),
    tried = passwords("invalid_login");
  assert.ok(tried >= 5 && tried <= 6, `${tried} passwords were tried`); // two are compared at a time
  const { token } = await login();
  const { secret } = await admin("/me/second-factor", { method: "POST", token, body: { password } });
  await admin("/me/second-factor/confirm", { method: "POST", token, body: { code: totp(secret) } });
  const codes = await together({ user: email, password, code: "000000" }, "203.0.113.202");
  assert.equal(codes("second_factor_wrong"), 5);
  assert.equal(codes("too_many_attempts"), 25);
});
