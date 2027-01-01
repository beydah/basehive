// New versions: the list of releases, the night, the installers and the history. A server on this computer stands in for GitHub
// and for the installer. The last test restarts the server and needs the name of its container in BASEHIVE_CONTAINER.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFileSync } from "node:child_process";
import { BASE, admin, until, suffix } from "./helpers.mjs";

const HOST = process.env.BASEHIVE_WEBHOOK_HOST ?? "host.docker.internal",
  inner = `http://${HOST}:8096`,
  token = `token-${suffix}`,
  release = (v, body = `### Added\n\n- Something in ${v}`, extra = {}) => ({
    tag_name: `v${v}`,
    body,
    html_url: `https://github.com/beydah/basehive/releases/tag/v${v}`,
    published_at: "2027-01-01T00:00:00Z",
    ...extra,
  });
let releases = [release("1.2.3")],
  etag = 1,
  answer = () => [200, { deployments: [{ message: "queued", deployment_uuid: "d1" }] }],
  seen = [];
const publish = (...l) => ((releases = l), etag++);
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    seen.push({ method: req.method, url: req.url, headers: req.headers, body });
    if (req.url.startsWith("/releases")) {
      if (req.headers["if-none-match"] === `"${etag}"`) return res.writeHead(304).end();
      if (releases === null) return res.writeHead(500).end("broken");
      return res.writeHead(200, { etag: `"${etag}"` }).end(JSON.stringify(releases));
    }
    const [status, out] = answer(req, body);
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(out));
  });
});
const coolify = { installer: "coolify", url: `${inner}/coolify`, target: "abc123service" },
  save = (body) => admin("/settings/updates", { method: "PUT", body: { auto: "off", ...body } }),
  check = () => admin("/updates/check", { method: "POST" }),
  post = (path, body = {}) => admin(path, { method: "POST", body }),
  refused = (code) => (e) => (assert.equal(e.body?.code, code), true),
  ended = () =>
    until(async () => (await admin("/updates")).history[0]?.status === "fail", 30000, "the update did not end");
let first;
before(async () => {
  await new Promise((r) => server.listen(8096, r));
  first = (await admin("/updates")).night;
  await post("/updates/cancel").catch(() => {});
});
after(async () => {
  await post("/updates/cancel").catch(() => {});
  await save({ installer: "" });
  await admin("/settings/night", { method: "PUT", body: first });
  publish(release("1.2.3"));
  await check();
  server.close();
});

test("new versions are found, and nothing about the server is sent", async () => {
  publish(
    release("1.2.4"),
    release("1.10.0"),
    release("1.9.0"),
    release("2.0.0-rc.1", "", { prerelease: true }),
    release("3.0.0", "", { draft: true }),
    release("1.2.3"),
    release("0.9.0"),
  );
  seen = [];
  const u = await check();
  assert.equal(u.version, "1.2.3");
  assert.deepEqual(
    u.newer.map((x) => x.version),
    ["1.10.0", "1.9.0", "1.2.4"],
  );
  assert.match(u.newer[0].notes, /Something in 1\.10\.0/);
  assert.equal((await admin("/me")).update, "1.10.0");
  const [r] = seen;
  assert.equal(r.headers["user-agent"], "basehive");
  assert.equal(r.url, "/releases?per_page=50");
  assert.ok(!JSON.stringify(r).includes("1.2.3"), "the own version stays here");

  await check(); // not changed: the list from before still counts
  assert.ok(seen[1].headers["if-none-match"]);
  assert.equal((await admin("/updates")).newer.length, 3);
  publish(release("1.2.4"));
  releases = null;
  await assert.rejects(check(), refused("update_check"));
  const broken = await admin("/updates");
  assert.match(broken.error, /500/);
  assert.equal(broken.newer.length, 3);
});

test("the settings are checked and the key stays secret", async () => {
  publish(release("1.2.4"), release("1.2.3"));
  await check();
  await assert.rejects(post("/updates/install", { version: "1.2.4" }), refused("update_no_installer"));
  await assert.rejects(save({ ...coolify }), refused("bad_updates"));
  await assert.rejects(save({ installer: "ftp", url: inner }), refused("bad_updates"));
  await assert.rejects(save({ installer: "", auto: "all" }), refused("bad_updates"));
  const u = await save({ ...coolify, token });
  assert.equal(u.has_token, true);
  assert.equal(u.blocked, null);
  assert.ok(!JSON.stringify(u).includes(token));
  await save({ ...coolify, auto: "all" }); // the stored key stays
  await assert.rejects(save({ ...coolify, url: "https://elsewhere.example.com" }), refused("bad_updates")); // but never travels to another address
  const log = JSON.stringify(await admin("/audit", { server: true }));
  assert.ok(log.includes("settings.updates") && !log.includes(token));

  const key = await post("/agents", {
    name: `updates-${suffix}`,
    kind: "agent",
    scopes: ["read", "schema"],
    expires_in_days: 1,
  });
  try {
    for (const [path, method] of [
      ["/updates", "GET"],
      ["/settings/updates", "PUT"],
      ["/updates/install", "POST"],
    ])
      await assert.rejects(admin(path, { method, body: method === "GET" ? undefined : {}, token: key.key }), {
        status: 403,
      });
    assert.equal((await admin("/me", { token: key.key })).update, undefined);
  } finally {
    await admin(`/agents/${key.info.id}`, { method: "DELETE" });
  }
});

test("what the night will install", async () => {
  const auto = async (v) => (await save({ ...coolify, auto: v })).tonight?.version;
  await save({ ...coolify, token });
  publish(release("1.2.4"), release("1.2.3"));
  await check();
  assert.equal(await auto("fixes"), "1.2.4");
  publish(release("1.3.0"), release("1.2.4"));
  await check();
  assert.equal(await auto("fixes"), undefined); // the newest images are the only ones an installer gets
  assert.equal(await auto("all"), "1.3.0");
  assert.equal(await auto("off"), undefined);
  publish(release("1.4.0"), release("1.3.0", "### Changed\n\n- x\n\n### Before you upgrade\n\n- Read this"));
  const u = await check();
  assert.deepEqual(
    u.newer.map((x) => x.manual),
    [false, true],
  );
  assert.equal(await auto("all"), undefined);

  const night = (body) => admin("/settings/night", { method: "PUT", body });
  await assert.rejects(night({ hour: 3, zone: "Mars/Base" }), refused("bad_zone"));
  await assert.rejects(night({ hour: 24, zone: "UTC" }), refused("bad_hour"));
  publish(release("1.3.0"));
  await check();
  await auto("all");
  const t = new Date((await night({ hour: 4, zone: "Asia/Tokyo" })).tonight.at);
  assert.equal(t.toISOString().slice(11, 16), "19:15");
  assert.ok(t > new Date() && t - new Date() < 864e5);
  const plan = await admin("/cron/preview", { method: "POST", body: { schedule: "0 9 * * *", command: "select 1" } });
  assert.match(plan.next[0], /T09:00:00\+09:00$/); // scheduled jobs start from the same zone
  await admin("/settings/night", { method: "PUT", body: first });
});

test("a key is tried out before it is saved", async () => {
  const good = answer,
    settings = async () => (await admin("/updates")).settings,
    fails = async (status, body, expected, more = {}) => {
      answer = () => [status, body];
      await assert.rejects(save({ ...coolify, token: `wrong-${suffix}`, ...more }), (e) => {
        assert.equal(e.body?.code, "installer_refused");
        assert.match(e.body.message, expected);
        assert.ok(!e.body.message.includes(suffix), "the key is not repeated");
        return true;
      });
    };
  await save({ installer: "" });
  assert.equal((await admin("/updates")).chosen, true, "by hand is a choice too");
  // what Coolify answers to a call without a service: the key is good, and nothing is installed
  answer = () => [400, { message: "You must provide uuid or tag." }];
  seen = [];
  await save({ ...coolify, token: ` Bearer ${token} ` }); // pasted with what stands in front of it
  assert.equal(seen[0].method + seen[0].url, "POST/coolify/api/v1/deploy");
  assert.equal(seen[0].headers.authorization, `Bearer ${token}`);
  const before = await settings();

  await fails(401, { message: "Unauthenticated." }, /does not know this key/);
  await fails(403, { message: "Missing required permissions: deploy" }, /may not install updates/);
  await fails(403, { message: "API is disabled." }, /API of Coolify is off/);
  await fails(403, { message: "You are not allowed to access the API." }, /Allowed IPs/);
  await fails(404, { message: "Not found." }, /not the address of Coolify/);
  await fails(400, { message: "Bad request" }, /not the address of Coolify/);
  await fails(302, {}, /another address/);
  await fails(500, { message: "broken" }, /500: broken/);
  await fails(401, {}, /cannot be reached/, { url: `http://${HOST}:1` });
  const dokploy = { installer: "dokploy", url: inner, target: "compose-1" };
  await fails(404, { message: "Compose not found" }, /does not find this service/, dokploy);
  assert.equal(seen.at(-1).url, "/api/compose.one?composeId=compose-1");
  assert.deepEqual(await settings(), before, "a wrong key changes nothing");

  seen = [];
  await save({ ...coolify, auto: "fixes" }); // nothing about the key changed
  assert.equal(seen.length, 0);
  await save(coolify);
  assert.equal(seen.length, 0);
  answer = () => [401, {}];
  await assert.rejects(save({ ...coolify, check: true }), refused("installer_refused")); // asked for: the stored key too
  assert.equal(seen.at(-1).headers.authorization, `Bearer ${token}`);
  answer = good;
});

test("an update makes a backup first and then calls the installer", async () => {
  await save({ ...coolify, token });
  publish(release("1.2.4"));
  await check();
  await assert.rejects(post("/updates/install", { version: "1.3.0" }), refused("update_gone"));
  await assert.rejects(post("/updates/test"), refused("update_waiting"));

  answer = () => [401, { message: "Unauthenticated." }];
  seen = [];
  assert.equal((await post("/updates/install", { version: "1.2.4" })).history[0].status, "backup");
  await assert.rejects(post("/updates/install", { version: "1.2.4" }), refused("update_running"));
  await ended();
  const { history } = await admin("/updates");
  assert.match(history[0].error, /Coolify does not know this key/);
  assert.equal(history[0].from_version + history[0].to_version, "1.2.31.2.4");
  const call = seen.find((x) => x.url.startsWith("/coolify"));
  assert.equal(call.method + call.url, "POST/coolify/api/v1/deploy?uuid=abc123service");
  assert.equal(call.headers.authorization, `Bearer ${token}`);
  const backups = await admin("/backups");
  assert.ok(JSON.stringify(backups).includes("-update"));

  // Coolify says 200 as well when the key may not deploy this service
  answer = () => [200, { deployments: [{ message: "Unauthorized to deploy basehive", resource_uuid: "abc" }] }];
  await post("/updates/install", { version: "1.2.4" });
  await ended();
  assert.match((await admin("/updates")).history[0].error, /Unauthorized/);
});

test("the other installers", async () => {
  publish(release("1.2.3"));
  await check();
  answer = (req) => (req.method === "GET" ? [200, {}] : [500, { error: { message: "no luck" } }]);
  const call = async (settings) => {
    await save({ token, ...settings });
    seen = [];
    await post("/updates/test");
    await ended();
    return seen.find((x) => !x.url.startsWith("/releases"));
  };
  const dokploy = await call({ installer: "dokploy", url: inner, target: "compose-1" });
  assert.equal(dokploy.url, "/api/compose.deploy");
  assert.equal(dokploy.headers["x-api-key"], token);
  assert.equal(JSON.parse(dokploy.body).composeId, "compose-1");
  assert.match((await admin("/updates")).history[0].error, /500: no luck/);
  const hook = await call({ installer: "webhook", url: `${inner}/hook?secret=${suffix}`, token: "" });
  assert.equal(hook.method + hook.url, `POST/hook?secret=${suffix}`);
  assert.equal(hook.headers.authorization, undefined);
  await save({ installer: "webhook", url: `http://${HOST}:1/hook?secret=${suffix}` });
  await post("/updates/test");
  await ended();
  const { history } = await admin("/updates");
  assert.match(history[0].error, /cannot be reached/);
  assert.ok(!history[0].error.includes(suffix), "the address may hold a secret");
  const log = (await admin("/audit", { server: true })).filter((x) => x.action === "settings.updates").slice(0, 2);
  assert.ok(log.length > 0 && !JSON.stringify(log).includes("/hook"), "nor does it belong in the activity log");
});

test("the helper on the host, and the end of an update", { skip: !process.env.BASEHIVE_CONTAINER }, async () => {
  const name = process.env.BASEHIVE_CONTAINER,
    run = (input, ...args) => execFileSync("docker", args, { input, encoding: "utf8" }),
    ask = () => run("", "exec", name, "basehive", "update-wanted").trim(),
    up = () =>
      until(async () => (await fetch(`${BASE}/health`).catch(() => null))?.ok, 60000, "the server did not come back"),
    state = async () => (await admin("/updates")).history[0];
  publish(release("1.2.3"));
  await check();
  await save({ installer: "helper" });
  assert.equal(ask(), "");
  assert.ok(new Date() - new Date((await admin("/updates")).helper_seen) < 60000);
  await post("/updates/test");
  await until(async () => (await state()).status === "installing", 5000, "the order was not given");
  assert.equal(ask(), "1.2.3");
  assert.equal(ask(), "", "an order is given once");
  run("curl: (28) timed out", "exec", "-i", name, "basehive", "update-failed");
  await until(async () => (await state()).status === "fail", 70000, "the failure did not arrive");
  assert.match((await state()).error, /timed out/);
  await post("/updates/test");
  await until(async () => ask() === "1.2.3", 5000, "the second order was not given");
  assert.equal((await state()).status, "installing");
  run("", "exec", name, "basehive", "update-done");
  assert.equal((await state()).status, "ok");

  await save({ ...coolify, token });
  answer = () => [200, { deployments: [{ message: "queued" }] }];
  await post("/updates/test");
  await until(async () => (await state()).status === "installing", 5000, "the installer was not called");
  run("", "restart", "-t", "5", name);
  await up();
  assert.equal((await state()).status, "ok");
  assert.ok((await state()).finished_at);
});
