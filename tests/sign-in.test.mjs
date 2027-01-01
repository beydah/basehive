// Sign-up, confirmation, links, codes, password reset, email change and provider sign-in, all through the unmodified
// supabase-js client. A small SMTP server and a stand-in for Google and GitHub run inside this test.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import http from "node:http";
import { createHash } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { admin, BASE, totp, until, suffix } from "./helpers.mjs";

const REF = `sign-in-${suffix.slice(0, 4)}`,
  API = `${BASE}/p/${REF}`,
  SITE = "https://app.example.test";
const mails = [];
let smtp, pub, secret, person; // person: whoever the provider says is signing in

const smtpServer = net.createServer((c) => {
  let data = false,
    text = "";
  c.on("error", () => {});
  c.write("220 test\r\n");
  c.on("data", (b) => {
    text += b;
    for (;;) {
      if (data) {
        const i = text.indexOf("\r\n.\r\n");
        if (i < 0) return;
        mails.push(decodeMail(text.slice(0, i)));
        text = text.slice(i + 5);
        data = false;
        c.write("250 ok\r\n");
        continue;
      }
      const i = text.indexOf("\r\n");
      if (i < 0) return;
      const l = text.slice(0, i).toUpperCase();
      text = text.slice(i + 2);
      if (l === "DATA") {
        data = true;
        c.write("354 go\r\n");
      } else if (l === "QUIT") c.end("221 bye\r\n");
      else c.write("250 ok\r\n");
    }
  });
});
const decodeMail = (raw) => {
  const text = raw
    .replace(/=\r\n/g, "")
    .replace(/(=[0-9A-F]{2})+/g, (x) => Buffer.from(x.replaceAll("=", ""), "hex").toString());
  return {
    to: raw.match(/^To: <(.+)>/m)?.[1],
    subject: raw.match(/^Subject: (.+)\r$/m)?.[1],
    link: text.match(/https?:\/\/\S+\/auth\/v1\/verify\?\S+/)?.[0],
    code: text.match(/\b\d{6}\b/)?.[0],
    text,
  };
};
const providerServer = http.createServer(async (q, r) => {
  const u = new URL(q.url, "http://x"),
    send = (x) => r.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(x));
  if (u.pathname.endsWith("/token")) {
    let b = "";
    for await (const x of q) b += x;
    const f = new URLSearchParams(b);
    const ok = createHash("sha256").update(f.get("code_verifier")).digest("base64url") === f.get("code");
    return send(
      ok && f.get("client_secret") === "provider-secret" ? { access_token: "at" } : { error: "invalid_grant" },
    );
  }
  if (u.pathname === "/google/user")
    return send({ sub: person.id, email: person.email, email_verified: person.verified, name: person.name });
  if (u.pathname === "/github/user") return send({ id: +person.id, login: "octo", name: person.name });
  if (u.pathname === "/github/emails") return send([{ email: person.email, primary: true, verified: person.verified }]);
  r.writeHead(404).end();
});
const listen = (s, port) => new Promise((ok, no) => s.once("error", no).listen(port, ok));

const client = (flowType = "implicit") => {
  const store = new Map();
  return createClient(API, pub, {
    auth: {
      flowType,
      autoRefreshToken: false,
      persistSession: true,
      detectSessionInUrl: false,
      storage: {
        getItem: (k) => store.get(k) ?? null,
        setItem: (k, v) => void store.set(k, v),
        removeItem: (k) => void store.delete(k),
      },
    },
  });
};
const at = (name) => `${name}-${suffix}@example.test`;
const mailTo = (to, from = 0) => until(() => mails.slice(from).find((m) => m.to === to), 8000, `no email for ${to}`);
/** Opens an address like a browser that does not follow the redirect. */
const visit = async (url, headers = {}) => {
  const r = await fetch(url, { redirect: "manual", headers });
  return { status: r.status, to: r.headers.get("location"), cookie: r.headers.get("set-cookie") };
};
const fragment = (to) => Object.fromEntries(new URLSearchParams(new URL(to).hash.slice(1)));
const settings = (x = {}, secrets = {}) =>
  admin(`/projects/${REF}/sign-in`, {
    method: "PUT",
    body: {
      settings: {
        signup: true,
        confirm: true,
        magic_link: true,
        site_url: SITE,
        redirects: ["https://*.preview.example.test/**", "myapp://callback"],
        language: "en",
        sender_name: "Books",
        sender_email: "no-reply@example.test",
        smtp: { host: "host.docker.internal", port: smtp, user: "", plain: true },
        google: { enabled: true, client_id: "google-id" },
        github: { enabled: true, client_id: "github-id" },
        ...x,
      },
      google_secret: "provider-secret",
      github_secret: "provider-secret",
      ...secrets,
    },
  });

before(async () => {
  await listen(smtpServer, 0);
  smtp = smtpServer.address().port;
  await listen(providerServer, 8095);
  await admin("/projects?wait=1", { method: "POST", body: { name: "Sign in", ref: REF } });
  await until(async () => (await admin("/projects")).find((x) => x.ref === REF)?.status === "active", 30000);
  const key = (kind) =>
    admin(`/projects/${REF}/keys`, { method: "POST", body: { name: kind, kind, expires_in_days: 1 } });
  [pub, secret] = [(await key("publishable")).key, (await key("secret")).key];
});
after(async () => {
  smtpServer.close();
  providerServer.close();
  providerServer.closeAllConnections();
  await admin(`/projects/${REF}`, { method: "DELETE", body: { confirm: REF } }).catch(() => {});
  await admin(`/projects/${REF}/permanent`, { method: "DELETE", body: { confirm: REF } }).catch(() => {});
});

test("everything is off by default", async () => {
  const c = client();
  assert.equal((await c.auth.signUp({ email: at("early"), password: "password-1" })).error.code, "signup_disabled");
  assert.equal((await c.auth.signInWithOtp({ email: at("early") })).error.code, "otp_disabled");
  assert.equal((await visit(`${API}/auth/v1/authorize?provider=google`)).status, 400);
});

test("settings are checked and secrets never come back", async () => {
  const bad = (x) => assert.rejects(settings(x), (e) => e.status === 400, JSON.stringify(x));
  await bad({ site_url: "" });
  await bad({ site_url: "javascript:alert(1)" });
  await bad({ redirects: ["https://*"] });
  await bad({ redirects: ["https://*.com/**"] });
  await bad({ redirects: ["https://app.example.test@evil.test/**"] });
  await bad({ redirects: ["https://app.example.test**"] });
  await bad({ sender_email: "" });
  await bad({ language: "xx" });
  await bad({ sender_name: "a\r\nBcc: x@example.test" });
  const r = await settings();
  assert.equal(r.has_google_secret, true);
  assert.doesNotMatch(JSON.stringify(r) + JSON.stringify(await admin(`/projects/${REF}/sign-in`)), /provider-secret/);
});

test("sign-up with confirmation link", async () => {
  const c = client(),
    email = at("ada"),
    password = "correct horse";
  const { data, error } = await c.auth.signUp({ email, password, options: { data: { name: "Ada" } } });
  assert.ifError(error);
  assert.deepEqual([data.session, data.user.identities.length, data.user.user_metadata.name], [null, 1, "Ada"]);
  assert.equal((await c.auth.signInWithPassword({ email, password })).error.code, "email_not_confirmed");
  const m = await mailTo(email);
  assert.equal(m.subject, "Confirm your email address");
  assert.equal((await fetch(m.link, { method: "HEAD" })).status, 200, "a link scanner does not spend the link");
  const v = await visit(m.link);
  assert.equal(v.status, 303);
  assert.ok(v.to.startsWith(SITE + "#"), v.to);
  const f = fragment(v.to);
  assert.equal(f.type, "signup");
  const s = await c.auth.setSession(f);
  assert.equal(s.data.user.email, email);
  assert.equal(fragment((await visit(m.link)).to).error_code, "otp_expired", "a link works once");
  assert.ifError((await client().auth.signInWithPassword({ email, password })).error);
});

test("an existing address looks like a new one", async () => {
  const n = mails.length,
    c = client();
  const { data, error } = await c.auth.signUp({ email: at("ada"), password: "another-pass" });
  assert.equal(error?.code, "over_email_send_rate_limit", "one email per minute for each address");
  await settings();
  const r = await fetch(`${API}/auth/v1/recover`, {
    method: "POST",
    headers: { apikey: pub, "content-type": "application/json" },
    body: JSON.stringify({ email: at("nobody") }),
  });
  assert.deepEqual([r.status, await r.json(), data.user], [200, {}, null]);
  await new Promise((ok) => setTimeout(ok, 300));
  assert.equal(mails.slice(n).filter((m) => m.to === at("nobody")).length, 0);
});

test("codes: right one works, five wrong ones lock it", async () => {
  const c = client(),
    email = at("grace");
  assert.ifError((await c.auth.signInWithOtp({ email })).error);
  const { code } = await mailTo(email);
  assert.equal(
    (await c.auth.verifyOtp({ email, token: code === "000000" ? "111111" : "000000", type: "email" })).error.code,
    "otp_expired",
  );
  const { data, error } = await c.auth.verifyOtp({ email, token: code, type: "email" });
  assert.ifError(error);
  assert.equal(data.user.email, email);
  const other = at("linus");
  await c.auth.signInWithOtp({ email: other });
  const m = await mailTo(other);
  for (let i = 0; i < 5; i++)
    await c.auth.verifyOtp({ email: other, token: String((+m.code + 1 + i) % 1e6).padStart(6, "0"), type: "email" });
  assert.ok((await c.auth.verifyOtp({ email: other, token: m.code, type: "email" })).error, "locked");
});

test("password reset with PKCE", async () => {
  const c = client("pkce"),
    email = at("hedy"),
    admins = createClient(API, secret, { auth: { persistSession: false } });
  await admins.auth.admin.createUser({ email, password: "old-password", email_confirm: true });
  const old = client();
  await old.auth.signInWithPassword({ email, password: "old-password" });
  assert.ifError(
    (await c.auth.resetPasswordForEmail(email, { redirectTo: "https://a.preview.example.test/reset?x=1" })).error,
  );
  const v = await visit((await mailTo(email)).link),
    u = new URL(v.to);
  assert.deepEqual(
    [u.host, u.pathname, u.searchParams.get("x"), u.hash],
    ["a.preview.example.test", "/reset", "1", ""],
  );
  const code = u.searchParams.get("code");
  const stolen = await fetch(`${API}/auth/v1/token?grant_type=pkce`, {
    method: "POST",
    headers: { apikey: pub, "content-type": "application/json" },
    body: JSON.stringify({ auth_code: code, code_verifier: "x".repeat(56) }),
  });
  assert.equal(stolen.status, 400, "the code is useless without the verifier of the browser");
  assert.ok((await c.auth.exchangeCodeForSession(code)).error, "and spent after the attempt");
});

test("password reset: new password, old sessions end", async () => {
  const c = client("pkce"),
    email = at("joan"),
    admins = createClient(API, secret, { auth: { persistSession: false } });
  await admins.auth.admin.createUser({ email, password: "old-password", email_confirm: true });
  const old = client();
  await old.auth.signInWithPassword({ email, password: "old-password" });
  await c.auth.resetPasswordForEmail(email);
  const v = await visit((await mailTo(email)).link);
  const { data, error } = await c.auth.exchangeCodeForSession(new URL(v.to).searchParams.get("code"));
  assert.ifError(error);
  assert.equal(data.user.email, email);
  assert.ifError((await c.auth.updateUser({ password: "new-password" })).error);
  assert.ok((await old.auth.getUser()).error, "the old session is closed");
  assert.ok((await client().auth.signInWithPassword({ email, password: "old-password" })).error);
  assert.ifError((await client().auth.signInWithPassword({ email, password: "new-password" })).error);
});

test("a foreign return address is replaced by the site", async () => {
  const c = client();
  for (const [i, to] of [
    "https://evil.test/",
    "https://app.example.test.evil.test/",
    "https://app.example.test@evil.test/",
    "javascript:alert(1)//https://app.example.test",
    "https://x.evil.test/.preview.example.test/",
  ].entries()) {
    const email = at("ret" + i);
    await c.auth.signInWithOtp({ email, options: { emailRedirectTo: to } });
    const v = await visit((await mailTo(email)).link);
    assert.ok(v.to.startsWith(SITE + "#"), `${to} -> ${v.to}`);
  }
});

test("email change: confirmed at the new address, told to the old one", async () => {
  const c = client(),
    email = at("ada"),
    next = at("ada-new");
  await c.auth.signInWithPassword({ email, password: "correct horse" });
  const { data, error } = await c.auth.updateUser({ email: next });
  assert.ifError(error);
  assert.deepEqual([data.user.email, data.user.new_email], [email, next]);
  const n = mails.length;
  assert.equal(fragment((await visit((await mailTo(next)).link)).to).type, "email_change");
  assert.equal((await mailTo(email, n)).subject, "Your email address was changed");
  assert.ifError((await client().auth.signInWithPassword({ email: next, password: "correct horse" })).error);
});

/** A confirmed account, as an administrator makes it, and a client that is signed in to it. */
async function account(name) {
  const user = { email: at(name), password: "correct horse" };
  const made = await admin(`/projects/${REF}/users`, { method: "POST", body: user });
  const signIn = async () => {
    const c = client();
    assert.ifError((await c.auth.signInWithPassword(user)).error);
    return c;
  };
  return { ...user, id: made.id, signIn };
}
const turnOn = async (c) => {
  const f = (await c.auth.mfa.enroll({ factorType: "totp" })).data;
  assert.ifError((await c.auth.mfa.challengeAndVerify({ factorId: f.id, code: totp(f.totp.secret) })).error);
  return f;
};

test("an email change that somebody else has started ends with a new password and with a second step", async () => {
  for (const [name, protect] of [
    ["step", (c) => turnOn(c)],
    ["password", async (c) => assert.ifError((await c.auth.updateUser({ password: "a new password" })).error)],
  ]) {
    const user = await account("victim-" + name),
      foreign = at("foreign-" + name);
    const [owner, thief] = [await user.signIn(), await user.signIn()]; // both know the password
    assert.ifError((await thief.auth.updateUser({ email: foreign })).error);
    const { link } = await mailTo(foreign);
    await protect(owner);
    const n = mails.length;
    await client().auth.resend({ type: "email_change", email: foreign });
    assert.ok(fragment((await visit(link)).to).error, name);
    assert.equal((await owner.auth.getUser()).data.user.email, user.email);
    assert.ok(!mails.slice(n).some((m) => m.to === foreign), "and no new link comes");
  }
});

test("a link that is opened while the second step is being turned on: one of them wins, neither fails", async () => {
  const server = createClient(API, secret, { auth: { persistSession: false } });
  await Promise.all(
    Array.from({ length: 10 }, async (_, i) => {
      const user = await account("crossing-" + i),
        owner = await user.signIn();
      const { data, error } = await server.auth.admin.generateLink({
        type: "email_change_new",
        email: user.email,
        newEmail: at("crossed-" + i),
      });
      assert.ifError(error);
      const f = (await owner.auth.mfa.enroll({ factorType: "totp" })).data;
      const challengeId = (await owner.auth.mfa.challenge({ factorId: f.id })).data.id;
      const [step, link] = await Promise.all([
        owner.auth.mfa.verify({ factorId: f.id, challengeId, code: totp(f.totp.secret) }),
        client().auth.verifyOtp({ type: "email_change", token_hash: data.properties.hashed_token }),
      ]);
      assert.ifError(step.error);
      assert.ok(!link.error || link.error.code === "otp_expired", link.error?.message);
      const now = (await server.auth.admin.getUserById(user.id)).data.user;
      assert.equal(now.email, link.error ? user.email : at("crossed-" + i));
    }),
  );
});

test("a new address and a new password in one request; an administrator who changes something else", async () => {
  const user = await account("both"),
    next = at("both-new");
  const c = await user.signIn();
  assert.ifError((await c.auth.updateUser({ email: next, password: "a new password" })).error);
  const patch = (body) => admin(`/projects/${REF}/users/${user.id}`, { method: "PATCH", body });
  await patch({ email: user.email, app_metadata: { role: "editor" } }); // the panel always sends the address too
  assert.equal(fragment((await visit((await mailTo(next)).link)).to).type, "email_change");
  assert.ifError((await client().auth.signInWithPassword({ email: next, password: "a new password" })).error);

  const server = createClient(API, secret, { auth: { persistSession: false } });
  const { data } = await server.auth.admin.generateLink({ type: "recovery", email: next });
  await patch({ email: at("both-moved") });
  const old = await client().auth.verifyOtp({ type: "recovery", token_hash: data.properties.hashed_token });
  assert.ok(old.error, "a link at the old address ends when the address changes");
});

test("an account with a second step is never taken for one that nobody has confirmed", async () => {
  const user = await account("unconfirmed");
  await turnOn(await user.signIn());
  await admin(`/projects/${REF}/users/${user.id}`, { method: "PATCH", body: { email_confirm: false } });
  const { data } = await client().auth.signUp({ email: user.email, password: "password of somebody else" });
  assert.notEqual(data.user.id, user.id);
  assert.equal(data.user.factors, undefined);
  await viaProvider("google", { sub: "g-step", email: user.email, email_verified: true });
  await admin(`/projects/${REF}/users/${user.id}`, { method: "PATCH", body: { email_confirm: true } });
  await user.signIn(); // the password is still the old one
});

async function viaProvider(name, who, c = client("pkce"), { cookie = true, options = {} } = {}) {
  person = who;
  const { data } = await c.auth.signInWithOAuth({ provider: name, options: { skipBrowserRedirect: true, ...options } });
  const a = await visit(data.url),
    u = new URL(a.to),
    q = u.searchParams;
  assert.equal(q.get("client_id"), name + "-id");
  const back = new URL(q.get("redirect_uri"));
  back.searchParams.set("code", q.get("code_challenge")); // the stand-in checks the verifier against this
  back.searchParams.set("state", q.get("state"));
  const v = await visit(back.href, cookie ? { cookie: a.cookie.split(";")[0] } : {});
  const code = new URL(v.to).searchParams.get("code");
  return { v, c, ...(code ? await c.auth.exchangeCodeForSession(code) : { error: fragment(v.to) }) };
}

test("Google and GitHub: new account, same account next time", async () => {
  for (const [name, id] of [
    ["google", "1001"],
    ["github", "2002"],
  ]) {
    const who = { id, email: at("via-" + name), verified: true, name: "Mary Shelley" };
    const a = await viaProvider(name, who);
    assert.ifError(a.error);
    assert.deepEqual([a.data.user.email, a.data.user.app_metadata.provider], [who.email, name]);
    assert.equal(a.data.user.identities[0].provider, name);
    const b = await viaProvider(name, { ...who, email: at("renamed-" + name) });
    assert.equal(b.data.user.id, a.data.user.id, "the provider id counts, not the address");
  }
});

test("provider sign-in cannot be forged or joined over an unverified address", async () => {
  const who = { id: "3003", email: at("mallory"), verified: true, name: "M" };
  assert.equal((await viaProvider("google", who, undefined, { cookie: false })).error.error_code, "bad_oauth_state");
  const x = await viaProvider("google", { ...who, email: at("ada-new"), verified: false });
  assert.equal(x.error.error_code, "provider_email_needs_verification");
  const ok = await viaProvider("google", { ...who, id: "3004", email: at("ada-new") });
  assert.deepEqual(ok.data.user.app_metadata.providers.sort(), ["email", "google"], "a verified address joins");
});

test("a password typed before the address was confirmed never opens the account", async () => {
  const email = at("victim"),
    password = "attacker-pass";
  await client().auth.signUp({ email, password });
  await viaProvider("github", { id: "4004", email, verified: true, name: "V" });
  assert.equal((await client().auth.signInWithPassword({ email, password })).error.code, "invalid_credentials");
});

test("sign-up without confirmation, and closed sign-up", async () => {
  await settings({ confirm: false });
  const { data, error } = await client().auth.signUp({ email: at("quick"), password: "password-1" });
  assert.ifError(error);
  assert.ok(data.session);
  await settings({ signup: false });
  const x = await viaProvider("google", { id: "5005", email: at("late"), verified: true, name: "L" });
  assert.equal(x.error.error_code, "signup_disabled");
  await settings();
});

test("links for apps that send their own emails, invitations", async () => {
  const admins = createClient(API, secret, { auth: { persistSession: false } }),
    email = at("own-mail");
  const { data, error } = await admins.auth.admin.generateLink({ type: "magiclink", email });
  assert.ifError(error);
  const c = client();
  assert.ifError((await c.auth.verifyOtp({ token_hash: data.properties.hashed_token, type: "magiclink" })).error);
  assert.ifError((await admins.auth.admin.inviteUserByEmail(at("guest"))).error);
  assert.equal(fragment((await visit((await mailTo(at("guest"))).link)).to).type, "invite");
  assert.ok((await client().auth.admin.generateLink({ type: "magiclink", email })).error, "only with the secret key");
  // from the panel
  const user = await admin(`/projects/${REF}/users/invite`, { method: "POST", body: { email: at("panel-guest") } });
  assert.equal(user.email, at("panel-guest"));
  assert.ok((await mailTo(at("panel-guest"))).link);
  await assert.rejects(
    admin(`/projects/${REF}/users/invite`, { method: "POST", body: { email } }),
    "already has an account",
  );
});

test("a password set by a stranger does not survive an invitation", async () => {
  const email = at("invited-later"),
    password = "strangers-password";
  assert.ifError((await client().auth.signUp({ email, password })).error);
  await mailTo(email);
  await admin(`/projects/${REF}/users/invite`, { method: "POST", body: { email } });
  let m;
  await until(async () => (m = mails.findLast((x) => x.to === email && /type=invite/.test(x.link))));
  assert.equal(fragment((await visit(m.link)).to).type, "invite");
  assert.equal((await client().auth.signInWithPassword({ email, password })).error?.code, "invalid_credentials");
});

/** A call to the sign-in API from one address of the internet, or from a server that names its visitor. */
const call = async (path, body, { key = pub, from, visitor } = {}) => {
  const r = await fetch(`${API}/auth/v1/${path}`, {
    method: "POST",
    headers: {
      apikey: key,
      "content-type": "application/json",
      ...(from && { "x-forwarded-for": from }),
      ...(visitor !== undefined && { "sb-forwarded-for": visitor }),
    },
    body: JSON.stringify(body),
  });
  return r.ok ? "ok" : (await r.json()).error_code;
};
let strangers = 0;
const askMail = (o) => call("recover", { email: at(`stranger-${++strangers}`) }, o);
const MAIL_LIMIT = "over_email_send_rate_limit",
  USUAL = { mails_per_ip: 30, mails_total: 500 };

test("how many emails one address and the project may ask for is a setting", async () => {
  const limits = async (x) => (await settings({ limits: x })).settings.limits;
  assert.deepEqual((await admin(`/projects/${REF}/sign-in`)).settings.limits, USUAL, "the defaults");
  const many = { mails_per_ip: 200, mails_total: 600 };
  assert.deepEqual(await limits(many), many);
  assert.deepEqual(await limits(undefined), many, "a client that does not know the limits leaves them alone");
  assert.deepEqual(await limits({ mails_total: 700 }), { ...many, mails_total: 700 });
  for (const x of [
    { mails_per_ip: 0 },
    { mails_total: 0 },
    { mails_per_ip: -1 },
    { mails_per_ip: 1001, mails_total: 3000 },
    { mails_per_ip: 20, mails_total: 10 },
    { mails_total: 3001 },
    { mails_per_ip: 1.5 },
  ])
    await assert.rejects(limits(x), (e) => e.status === 400, JSON.stringify(x));

  await limits({ mails_per_ip: 2, mails_total: 500 });
  const cafe = { from: "203.0.113.50" };
  assert.deepEqual([await askMail(cafe), await askMail(cafe), await askMail(cafe)], ["ok", "ok", MAIL_LIMIT]);
  assert.equal(await askMail({ from: "203.0.113.51" }), "ok", "another address has its own count");
  await limits({ mails_per_ip: 3, mails_total: 500 });
  assert.deepEqual([await askMail(cafe), await askMail(cafe)], ["ok", MAIL_LIMIT], "a new limit counts at once");

  await limits({ mails_per_ip: 1, mails_total: 1 });
  assert.equal(await askMail({ from: "203.0.113.52" }), MAIL_LIMIT, "the project has sent more than one already");
  await settings({ limits: USUAL });
  assert.equal(await askMail({ from: "203.0.113.52" }), "ok");
});

test("an IPv6 network counts as one address", async () => {
  await settings({ limits: { mails_per_ip: 1, mails_total: 500 } });
  assert.equal(await askMail({ from: "2001:db8:1:1::1" }), "ok");
  assert.equal(await askMail({ from: "2001:db8:1:1:ffff::2" }), MAIL_LIMIT);
  assert.equal(await askMail({ from: "2001:db8:1:2::1" }), "ok");
  await settings({ limits: USUAL });
});

test("the server of an app names its visitor, only with the secret key", async () => {
  await settings({ limits: { mails_per_ip: 1, mails_total: 500 } });
  const app = { key: secret, from: "198.51.100.20" };
  assert.equal(await askMail({ ...app, visitor: "203.0.113.60" }), "ok");
  assert.equal(await askMail({ ...app, visitor: "203.0.113.60" }), MAIL_LIMIT);
  assert.equal(await askMail({ ...app, visitor: "203.0.113.61" }), "ok");
  assert.equal(await askMail({ from: "203.0.113.61" }), MAIL_LIMIT, "the same person without the server of the app");
  assert.equal(await askMail({ ...app, visitor: "203.0.113.61, 203.0.113.62" }), "ok", "the last one of a list counts");
  assert.equal(await askMail({ from: "203.0.113.62" }), MAIL_LIMIT);

  // an invented address must not open a fresh count
  const open = { from: "198.51.100.21" };
  assert.equal(await askMail({ ...open, visitor: "203.0.113.70" }), "ok");
  assert.equal(await askMail({ ...open, visitor: "203.0.113.71" }), MAIL_LIMIT, "ignored with the publishable key");
  // what is not an address counts for the server of the app
  assert.equal(await askMail({ ...app, visitor: "unknown" }), "ok");
  assert.equal(await askMail({ ...app, visitor: "" }), MAIL_LIMIT);
  assert.equal(await askMail({ ...app, visitor: "203.0.113.80:4711" }), MAIL_LIMIT);
  // a zone is free text: it must not make one address into many
  assert.equal(await askMail({ ...app, visitor: "fe80::1%a" }), "ok");
  assert.equal(await askMail({ ...app, visitor: "fe80::1%b" }), MAIL_LIMIT);
  await settings({ limits: USUAL });
});

test("wrong passwords count for the visitor the server names", async () => {
  const admins = createClient(API, secret, { auth: { persistSession: false } }),
    email = at("behind-server"),
    password = "password-of-this-test";
  assert.ifError((await admins.auth.admin.createUser({ email, password, email_confirm: true })).error);
  const app = { key: secret, from: "198.51.100.30" },
    signIn = (pass, visitor) => call("token?grant_type=password", { email, password: pass }, { ...app, visitor });
  for (let i = 0; i < 8; i++) assert.equal(await signIn("wrong", "203.0.113.90"), "invalid_credentials");
  assert.equal(await signIn(password, "203.0.113.90"), "over_request_rate_limit");
  assert.equal(await signIn(password, "203.0.113.91"), "ok", "somebody else on the same server gets in");
});

test("wrong passwords sent at the same time do not get past the limit", async () => {
  const ask = () =>
    call("token?grant_type=password", { email: at("ada"), password: "wrong" }, { from: "203.0.113.95" });
  const answers = await Promise.all(Array.from({ length: 40 }, ask)),
    tried = answers.filter((x) => x === "invalid_credentials").length;
  assert.ok(tried >= 8 && tried <= 9, `${tried} passwords were tried`); // two are compared at a time
});

test("a named visitor does not open a closed project", async () => {
  const access = (x) => admin(`/projects/${REF}`, { method: "PATCH", body: { access: x } });
  await access({ mode: "allowlist", ips: ["203.0.113.5"] });
  const r = await fetch(`${API}/auth/v1/settings`, {
    headers: { apikey: secret, "x-forwarded-for": "198.51.100.9", "sb-forwarded-for": "203.0.113.5" },
  });
  await access(null);
  assert.equal(r.status, 403);
});
