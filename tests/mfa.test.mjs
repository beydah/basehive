// The second step at sign-in for the users of an app, with the unmodified Supabase client.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { qrMatrix } from "../internal/app/panel/assets/qr.js";
import {
  admin,
  sql,
  apiKey,
  client,
  createUser,
  signedIn,
  cleanup,
  runCleanup,
  sleep,
  suffix,
  totp as code,
  waitForTable,
  API_URL,
} from "./helpers.mjs";

let publishable, secret, s;
before(async () => {
  [publishable, secret] = await Promise.all([apiKey("publishable"), apiKey("secret")]);
  s = client(secret);
});
after(runCleanup);

/** Starts at a moment when the next ten seconds belong to the same code. */
const calm = async () => {
  const left = 30000 - (Date.now() % 30000);
  if (left < 10000) await sleep(left + 100);
};
const wrong = (text) => {
  const right = [-2, -1, 0, 1, 2].map((n) => code(text, n));
  return ["000000", "111111", "222222", "333333", "444444", "555555"].find((x) => !right.includes(x));
};
const claims = (session) => JSON.parse(Buffer.from(session.access_token.split(".")[1], "base64url"));
const good = ({ data, error }) => (assert.equal(error, null, error?.message), data);
const call = async (path, { token, key = publishable, method = "POST", body } = {}) => {
  const r = await fetch(`${API_URL}/auth/v1${path}`, {
    method,
    headers: { apikey: key, authorization: `Bearer ${token ?? key}` },
    body: body && JSON.stringify(body),
  });
  return { status: r.status, headers: r.headers, ...(await r.json().catch(() => ({}))) };
};
/** A user whose second step is on, with a client that has passed it using the code of step -1. */
async function withStep(name) {
  const user = await createUser(s, name);
  const c = await signedIn(publishable, user);
  const f = good(await c.auth.mfa.enroll({ factorType: "totp", friendlyName: "Phone" }));
  await calm();
  good(await c.auth.mfa.challengeAndVerify({ factorId: f.id, code: code(f.totp.secret, -1) }));
  return { user, c, factor: f.id, secret: f.totp.secret };
}

test("turning it on, passing it, and the token that says so", async () => {
  const user = await createUser(s, "mfa-on");
  const [c, other] = [await signedIn(publishable, user), await signedIn(publishable, user)];
  assert.deepEqual(good(await c.auth.mfa.getAuthenticatorAssuranceLevel()).nextLevel, "aal1");

  const f = good(await c.auth.mfa.enroll({ factorType: "totp", friendlyName: "Phone", issuer: "My shop" }));
  assert.equal(f.type, "totp");
  assert.match(f.totp.secret, /^[A-Z2-7]{32}$/);
  const uri = new URL(f.totp.uri);
  assert.deepEqual(
    [uri.searchParams.get("secret"), uri.searchParams.get("issuer"), decodeURIComponent(uri.pathname)],
    [f.totp.secret, "My shop", `/My shop:${user.email}`],
  );
  assert.match(f.totp.qr_code, /^data:image\/svg\+xml;utf-8,<svg [^#\n]*<\/svg>$/);
  const dark = qrMatrix(f.totp.uri).flatMap((r, y) => r.flatMap((on, x) => (on ? `M${x + 4} ${y + 4}h1v1h-1z` : [])));
  assert.equal(f.totp.qr_code.match(/fill="black" d="([^"]*)"/)[1], dark.join(""), "the same picture as in the panel");

  // Until a code was entered nothing changes
  let list = good(await c.auth.mfa.listFactors());
  assert.deepEqual([list.all.length, list.all[0].status, list.totp.length], [1, "unverified", 0]);
  assert.equal(good(await c.auth.mfa.getAuthenticatorAssuranceLevel()).nextLevel, "aal1");

  await calm();
  const ch = good(await c.auth.mfa.challenge({ factorId: f.id }));
  assert.ok(ch.type === "totp" && ch.expires_at > Date.now() / 1000 + 200);
  const bad = await c.auth.mfa.verify({ factorId: f.id, challengeId: ch.id, code: wrong(f.totp.secret) });
  assert.deepEqual([bad.error.status, bad.error.code], [422, "mfa_verification_failed"]);
  const v = good(await c.auth.mfa.verify({ factorId: f.id, challengeId: ch.id, code: code(f.totp.secret, -1) }));
  assert.ok(v.access_token && v.refresh_token && v.user.factors[0].status === "verified");

  const level = good(await c.auth.mfa.getAuthenticatorAssuranceLevel());
  assert.deepEqual([level.currentLevel, level.nextLevel], ["aal2", "aal2"]);
  assert.deepEqual(
    level.currentAuthenticationMethods.map((m) => m.method),
    ["totp", "password"],
  );
  list = good(await c.auth.mfa.listFactors());
  assert.deepEqual([list.totp.length, list.totp[0].friendly_name, list.totp[0].secret], [1, "Phone", undefined]);

  // Sessions from before the second step have ended
  assert.equal((await other.auth.getUser()).error?.name, "AuthSessionMissingError");

  // The level stays when the session is renewed, and signing in again starts at the first step
  const renewed = good(await c.auth.refreshSession());
  assert.deepEqual([claims(renewed.session).aal, claims(renewed.session).amr.length], ["aal2", 2]);
  const again = await signedIn(publishable, user);
  assert.equal(claims(again.session).aal, "aal1");
  assert.deepEqual(good(await again.auth.mfa.getAuthenticatorAssuranceLevel()).nextLevel, "aal2");
  good(await again.auth.mfa.challengeAndVerify({ factorId: f.id, code: code(f.totp.secret) }));
  assert.equal(good(await again.auth.mfa.getAuthenticatorAssuranceLevel()).currentLevel, "aal2");
  assert.equal((await c.auth.getUser()).error, null, "other devices that passed the second step stay signed in");
});

test("a code works once, a challenge belongs to one session and one factor", async () => {
  const { user, factor, secret: text } = await withStep("mfa-once");
  const [a, b] = [await signedIn(publishable, user), await signedIn(publishable, user)];
  await calm();
  const ca = good(await a.auth.mfa.challenge({ factorId: factor }));
  const foreign = await b.auth.mfa.verify({ factorId: factor, challengeId: ca.id, code: code(text) });
  assert.equal(foreign.error.code, "mfa_factor_not_found");
  const cb = good(await b.auth.mfa.challenge({ factorId: factor }));
  // At the same time from two sessions: only one may win
  const both = await Promise.all([
    a.auth.mfa.verify({ factorId: factor, challengeId: ca.id, code: code(text) }),
    b.auth.mfa.verify({ factorId: factor, challengeId: cb.id, code: code(text) }),
  ]);
  assert.deepEqual(both.map((x) => x.error?.code ?? "ok").sort(), ["mfa_verification_failed", "ok"]);
  const older = await (both[0].error ? a : b).auth.mfa.challengeAndVerify({ factorId: factor, code: code(text, -1) });
  assert.equal(older.error.code, "mfa_verification_failed", "an older code does not work after a newer one");
});

test("after five wrong codes the factor rests, for the right code and for every session", async () => {
  const { user, factor, secret: text } = await withStep("mfa-limit");
  const c = await signedIn(publishable, user);
  const token = c.session.access_token;
  const { id } = await call(`/factors/${factor}/challenge`, { token });
  const tries = await Promise.all(
    Array.from({ length: 12 }, () =>
      call(`/factors/${factor}/verify`, { token, body: { challenge_id: id, code: wrong(text) } }),
    ),
  );
  assert.deepEqual(tries.map((x) => x.status).sort(), [...Array(5).fill(422), ...Array(7).fill(429)]);
  const d = await signedIn(publishable, user);
  const r = await d.auth.mfa.challengeAndVerify({ factorId: factor, code: code(text) });
  assert.deepEqual([r.error.status, r.error.code], [429, "over_request_rate_limit"]);
  const { challenge_id, ...x } = { challenge_id: id, code: code(text) };
  const wait = await call(`/factors/${factor}/verify`, { token, body: { challenge_id, ...x } });
  assert.ok(+wait.headers.get("retry-after") > 800);
});

test("another session cannot push out an open challenge", async () => {
  const { user, factor, secret: text } = await withStep("mfa-flood");
  const [c, thief] = [await signedIn(publishable, user), await signedIn(publishable, user)];
  await calm();
  const mine = good(await c.auth.mfa.challenge({ factorId: factor }));
  const token = thief.session.access_token;
  await Promise.all(Array.from({ length: 25 }, () => call(`/factors/${factor}/challenge`, { token })));
  good(await c.auth.mfa.verify({ factorId: factor, challengeId: mine.id, code: code(text) }));
});

test("at the same moment: renewing the session, and a new password from somebody who knows the old one", async () => {
  await Promise.all(
    Array.from({ length: 8 }, async (_, i) => {
      const user = await createUser(s, `mfa-race-${i}`);
      const [c, thief] = [await signedIn(publishable, user), await signedIn(publishable, user)];
      const token = c.session.access_token;
      const f = await call("/factors", { token, body: { factor_type: "totp" } });
      const { id } = await call(`/factors/${f.id}/challenge`, { token });
      const body = { challenge_id: id, code: code(f.totp.secret) };
      const other =
        i % 2 &&
        call("/user", { token: thief.session.access_token, method: "PUT", body: { password: "stolen-password" } });
      await sleep(i * 12);
      const [step, renewed] = await Promise.all([
        call(`/factors/${f.id}/verify`, { token, body }),
        call("/token?grant_type=refresh_token", { body: { refresh_token: c.session.refresh_token } }),
      ]);
      const taken = await other;
      const all = [step, renewed, taken].filter(Boolean);
      assert.ok(
        all.every((x) => x.status < 500),
        all.map((x) => `${x.status} ${x.msg ?? ""}`).join(", "),
      );
      // Whichever came first wins completely: the second step with its session, or the new password
      assert.equal(step.status === 200, taken?.status !== 200);
      if (step.status === 200) {
        assert.equal(claims(step).aal, "aal2");
        assert.equal((await call("/user", { token: step.access_token, method: "GET" })).status, 200);
      }
    }),
  );
});

test("the first step alone changes neither the factors nor the password or address", async () => {
  const { user, c, factor } = await withStep("mfa-guard");
  const thief = await signedIn(publishable, user); // knows the password only
  const refused = async (p) => (await p).error?.code;
  assert.equal(await refused(thief.auth.mfa.enroll({ factorType: "totp", friendlyName: "Mine" })), "insufficient_aal");
  assert.equal(await refused(thief.auth.mfa.unenroll({ factorId: factor })), "insufficient_aal");
  assert.equal(await refused(thief.auth.updateUser({ password: "another-long-password" })), "insufficient_aal");
  assert.equal(await refused(thief.auth.updateUser({ email: `taken-${suffix}@example.test` })), "insufficient_aal");
  good(await thief.auth.updateUser({ data: { theme: "dark" } }));

  // Nor does a link from the mailbox (a forgotten password)
  const link = good(await s.auth.admin.generateLink({ type: "recovery", email: user.email }));
  const r = client(publishable);
  const opened = good(await r.auth.verifyOtp({ type: "recovery", token_hash: link.properties.hashed_token }));
  assert.equal(claims(opened.session).aal, "aal1");
  assert.equal(await refused(r.auth.updateUser({ password: "another-long-password" })), "insufficient_aal");

  // The owner can do all of it
  good(await c.auth.updateUser({ password: "another-long-password" }));
  const second = good(await c.auth.mfa.enroll({ factorType: "totp", friendlyName: "Tablet" }));
  good(await c.auth.mfa.unenroll({ factorId: second.id }));
  good(await c.auth.mfa.unenroll({ factorId: factor }));
  assert.equal(good(await c.auth.mfa.listFactors()).all.length, 0);
  assert.equal(
    claims(good(await c.auth.refreshSession()).session).aal,
    "aal1",
    "without the factor the level falls back",
  );
});

test("a token from before the second step stays at the first, also within the same session", async () => {
  const user = await createUser(s, "mfa-old-token");
  const c = await signedIn(publishable, user);
  const { access_token: old, refresh_token: oldRefresh } = c.session;
  const f = good(await c.auth.mfa.enroll({ factorType: "totp" }));
  await calm();
  good(await c.auth.mfa.challengeAndVerify({ factorId: f.id, code: code(f.totp.secret, -1) }));
  assert.equal((await call(`/factors/${f.id}`, { token: old, method: "DELETE" })).error_code, "insufficient_aal");
  assert.equal((await call("/factors", { token: old, body: { factor_type: "totp" } })).error_code, "insufficient_aal");
  const r = await call("/token?grant_type=refresh_token", { body: { refresh_token: oldRefresh } });
  assert.equal(r.error_code, "refresh_token_not_found");
  assert.equal((await c.auth.getUser()).error, null, "and trying it does not end the session");
});

test("other people's factors, odd input and what is not supported", async () => {
  const { factor } = await withStep("mfa-owner");
  const c = await signedIn(publishable, await createUser(s, "mfa-stranger"));
  const token = c.session.access_token;
  const refused = async (p) => (await p).error?.code;
  assert.equal(await refused(c.auth.mfa.challenge({ factorId: factor })), "mfa_factor_not_found");
  assert.equal(await refused(c.auth.mfa.unenroll({ factorId: factor })), "mfa_factor_not_found");
  for (const id of ["x", "00000000-0000-4000-8000-000000000000"])
    for (const [path, method] of [
      ["/challenge", "POST"],
      ["/verify", "POST"],
      ["", "DELETE"],
    ]) {
      const body = { challenge_id: factor, code: "123456" };
      assert.equal((await call(`/factors/${id}${path}`, { token, method, body })).error_code, "mfa_factor_not_found");
    }
  assert.equal(
    (await call("/factors", { token, body: { factor_type: "phone" } })).error_code,
    "mfa_phone_enroll_not_enabled",
  );
  assert.equal((await call("/factors", { token, body: {} })).error_code, "validation_failed");
  assert.equal((await call("/factors", { token, body: { factor_type: "totp", issuer: "a:b" } })).status, 400);
  assert.equal((await call("/factors", { body: { factor_type: "totp" } })).status, 403, "the key alone is nobody");

  const first = good(await c.auth.mfa.enroll({ factorType: "totp", friendlyName: "One" }));
  const again = good(await c.auth.mfa.enroll({ factorType: "totp", friendlyName: "One" }));
  assert.notEqual(first.id, again.id, "starting again with the same name replaces what was never confirmed");
  assert.equal(good(await c.auth.mfa.listFactors()).all.length, 1);
  await calm();
  good(await c.auth.mfa.challengeAndVerify({ factorId: again.id, code: code(again.totp.secret, -1) }));
  assert.equal(
    await refused(c.auth.mfa.enroll({ factorType: "totp", friendlyName: "One" })),
    "mfa_factor_name_conflict",
  );
  for (let i = 0; i < 9; i++) good(await c.auth.mfa.enroll({ factorType: "totp", friendlyName: `F${i}` }));
  assert.equal(await refused(c.auth.mfa.enroll({ factorType: "totp" })), "too_many_enrolled_mfa_factors");
});

test("a long address still fits into the picture", async () => {
  const user = await createUser(s, `mfa-${"long".repeat(12)}`);
  const c = await signedIn(publishable, user);
  const f = good(await c.auth.mfa.enroll({ factorType: "totp", issuer: "Ünlü çiçekçi — ş" }));
  assert.ok(f.totp.uri.length <= 230 && f.totp.uri.includes(`secret=${f.totp.secret}`));
  assert.equal(new URL(f.totp.uri).searchParams.get("issuer"), "Ünlü çiçekçi — ş");
  const long = await c.auth.mfa.enroll({ factorType: "totp", issuer: "ş".repeat(50) });
  assert.equal(long.error.code, "validation_failed");
});

test("row policies can ask for the second step; secrets stay out of reach", async () => {
  const t = `mfa_${suffix}`;
  cleanup.push(() => sql(`drop table if exists public.${t}`));
  // The policy from the documentation of Supabase: whoever has a second step must have used it
  await sql(`create table public.${t} (id int primary key); insert into public.${t} values (1);
    alter table public.${t} enable row level security; grant select on public.${t} to authenticated;
    create policy everybody on public.${t} for select to authenticated using (true);
    create policy second on public.${t} as restrictive to authenticated using (
      array[(select auth.jwt()->>'aal')] <@ (select case when count(id) > 0 then array['aal2'] else array['aal1', 'aal2'] end
        from auth.mfa_factors where (select auth.uid()) = user_id and status = 'verified'));`);
  await waitForTable(s, t);
  const count = async (c) => good(await c.from(t).select("id")).length;
  const { user, c } = await withStep("mfa-policy");
  const [firstOnly, without] = [
    await signedIn(publishable, user),
    await signedIn(publishable, await createUser(s, "mfa-without")),
  ];
  assert.deepEqual(await Promise.all([c, firstOnly, without].map(count)), [1, 0, 1]);
  const seen = await admin(`/rest/v1/${t}?select=id`, { headers: { "x-basehive-as": user.id } });
  assert.equal(seen.length, 1, "the panel shows what the user sees after both steps");

  await assert.rejects(sql("select secret from auth.mfa_factors"), /permission denied/);
  await assert.rejects(sql("update auth.mfa_factors set status = 'verified'"), /permission denied/);
  await assert.rejects(sql("select * from auth.mfa_challenges"), /permission denied/);
  await sql("select id, user_id, status from auth.mfa_factors limit 1");
});

test("an administrator sees and removes the factors of a user", async () => {
  const { user, c, factor } = await withStep("mfa-admin");
  const l = good(await s.auth.admin.mfa.listFactors({ userId: user.id }));
  assert.deepEqual([l.factors.length, l.factors[0].id, l.factors[0].secret], [1, factor, undefined]);
  const own = { token: c.session.access_token, method: "GET" };
  assert.equal((await call(`/admin/users/${user.id}/factors`, own)).status, 403);
  assert.equal((await call(`/admin/users/${user.id}/factors/${factor}`, { ...own, method: "DELETE" })).status, 403);
  const other = await createUser(s, "mfa-admin-other");
  assert.equal(
    (await s.auth.admin.mfa.deleteFactor({ userId: other.id, id: factor })).error.code,
    "mfa_factor_not_found",
  );

  const row = async () => (await admin(`/users?q=${encodeURIComponent(user.email)}`)).users[0];
  assert.equal((await row()).factors[0].friendly_name, "Phone");
  await admin(`/users/${user.id}/factors/${factor}`, { method: "DELETE" });
  assert.equal((await row()).factors, undefined);
  assert.equal((await c.auth.getUser()).error?.name, "AuthSessionMissingError", "the sessions end as well");
  assert.equal(claims((await signedIn(publishable, user)).session).aal, "aal1");
  await assert.rejects(admin(`/users/${user.id}/factors/${factor}`, { method: "DELETE" }), (e) => e.status === 404);
});
