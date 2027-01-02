// Connected apps: a server on this computer plays Vercel, Netlify, Coolify and Dokploy and keeps their environment variables.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { API_URL, BASE, admin, suffix, until } from "./helpers.mjs";

const inner = `http://${process.env.BASEHIVE_WEBHOOK_HOST ?? "host.docker.internal"}:8091`,
  token = `token-${suffix}`,
  calls = [],
  json = (res, status, out) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(out));
let envs = { vercel: [], netlify: [], coolify: [] },
  dokploy = '# mine\nKEEP="two\nlines"\nNEXT_PUBLIC_SUPABASE_URL=https://old.example.com\n',
  ids = 0,
  broken = null;

// Each platform answers the way its own documentation describes it
const routes = {
  "GET /vercel/v2/teams": () => ({ teams: [{ id: "team_1", name: "Hive" }] }),
  "GET /vercel/v10/projects": (r) =>
    r.query.get("teamId") === "team_1"
      ? r.query.get("from")
        ? { projects: [{ id: "prj_2", name: "another" }], pagination: { next: null } }
        : { projects: [{ id: "prj_1", name: "shop" }], pagination: { next: 1700000000000 } }
      : { projects: [{ id: "prj_1", name: "shop" }], pagination: { next: null } },
  "GET /vercel/v10/projects/prj_1/env": () => ({ envs: envs.vercel.map(({ id, key }) => ({ id, key })) }),
  "POST /vercel/v10/projects/prj_1/env": (r) => {
    assert.equal(r.query.get("upsert"), "true");
    assert.equal(r.query.get("teamId"), "team_1");
    for (const x of r.body) {
      envs.vercel = envs.vercel.filter((y) => y.key !== x.key);
      envs.vercel.push({ id: `env${++ids}`, ...x });
    }
    return { created: [], failed: [] };
  },
  "GET /vercel/v9/projects/prj_1": () => ({
    name: "shop",
    link: { type: "github", repoId: 42, productionBranch: "main" },
  }),
  "POST /vercel/v13/deployments": () => ({ id: "dpl_1" }),
  "GET /netlify/api/v1/sites": () => [{ id: "site-1", name: "blog", account_slug: "hive", account_name: "Hive" }],
  "GET /netlify/api/v1/accounts/hive/env": () => envs.netlify.map(({ key }) => ({ key })),
  "POST /netlify/api/v1/accounts/hive/env": (r) => (envs.netlify.push(...r.body), r.body),
  "POST /netlify/api/v1/sites/site-1/builds": () => ({ id: "b1" }),
  "GET /coolify/api/v1/applications": () => [{ uuid: "app-1", name: "web", fqdn: "https://web.example.com" }],
  "GET /coolify/api/v1/services": () => [
    { uuid: "svc-1", name: "n8n" },
    { uuid: "svc-2", name: "another BaseHive" },
    { uuid: "own-basehive", name: "this BaseHive" }, // COOLIFY_RESOURCE_UUID in compose.test.yml
  ],
  "GET /coolify/api/v1/services/svc-2/envs": () => [{ uuid: "env-root", key: "BASEHIVE_ROOT_USER" }],
  "GET /coolify/api/v1/services/own-basehive/envs": () => [],
  "GET /coolify/api/v1/applications/app-1/envs": () => envs.coolify.map(({ uuid, key }) => ({ uuid, key })),
  "PATCH /coolify/api/v1/applications/app-1/envs/bulk": (r) => {
    for (const x of r.body.data) {
      envs.coolify = envs.coolify.filter((y) => y.key !== x.key);
      envs.coolify.push({ uuid: `env${++ids}`, ...x });
    }
    return [];
  },
  "POST /coolify/api/v1/deploy": () => ({ deployments: [] }),
  "GET /dokploy/api/project.all": () => [
    {
      name: "Hive",
      environments: [{ name: "production", applications: [{ applicationId: "a-1", name: "api" }], compose: [] }],
    },
  ],
  "GET /dokploy/api/application.one": () => ({
    env: dokploy,
    buildArgs: "X=1",
    buildSecrets: null,
    createEnvFile: true,
  }),
  "POST /dokploy/api/application.saveEnvironment": (r) => {
    assert.equal(r.body.applicationId, "a-1");
    assert.deepEqual([r.body.buildArgs, r.body.buildSecrets, r.body.createEnvFile], ["X=1", null, true]);
    dokploy = r.body.env;
    return true;
  },
  "POST /dokploy/api/application.deploy": () => true,
};
const server = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (d) => (raw += d));
  req.on("end", () => {
    const u = new URL(req.url, "http://x"),
      r = { method: req.method, path: u.pathname, query: u.searchParams, body: raw ? JSON.parse(raw) : null };
    calls.push(r);
    const dok = r.path.startsWith("/dokploy/");
    if ((dok ? req.headers["x-api-key"] : req.headers.authorization) !== (dok ? token : `Bearer ${token}`))
      return json(res, 403, { error: { message: "Not authorized" } });
    if (broken?.test(`${r.method} ${r.path}`)) return json(res, 500, { message: "over there something broke" });
    const gone = r.path.match(
      /^\/(vercel)\/v9\/projects\/prj_1\/env\/(.+)$|^\/(netlify)\/api\/v1\/accounts\/hive\/env\/(.+)$|^\/(coolify)\/api\/v1\/applications\/app-1\/envs\/(env.+)$/,
    );
    if (gone) {
      const [p, id] = gone.slice(1).filter(Boolean);
      if (r.method === "PUT") envs[p] = envs[p].map((x) => (x.key === id ? r.body : x));
      else envs[p] = envs[p].filter((x) => ![x.id, x.uuid, x.key].includes(id));
      return res.writeHead(204).end();
    }
    const f = routes[`${r.method} ${r.path}`];
    if (!f) return json(res, 404, { message: `no route ${r.method} ${r.path}` });
    json(res, 200, f(r));
  });
});
const post = (path, body) => admin(path, { method: "POST", body }),
  list = () => admin("/connections"),
  refused = (code) => (e) => (assert.equal(e.body?.code, code, e.message), true),
  value = (p, k) => envs[p].find((x) => x.key === k)?.value,
  works = async (key) => (await fetch(`${API_URL}/auth/v1/settings`, { headers: { apikey: key } })).status === 200,
  keyNames = async () => (await admin("/keys")).app.filter((k) => !k.revoked_at).map((k) => k.name),
  names = {
    url: ["NEXT_PUBLIC_SUPABASE_URL"],
    publishable: ["NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "NEXT_PUBLIC_SUPABASE_ANON_KEY"],
    secret: ["SUPABASE_SERVICE_ROLE_KEY"],
  };
before(() => new Promise((r) => server.listen(8091, r)));
after(async () => {
  for (const c of await list()) await admin(`/connections/${c.id}?force=1`, { method: "DELETE" });
  server.close();
});

test("the apps of every platform are listed", async () => {
  const apps = async (provider, url) => post("/connections/apps", { provider, url, token });
  assert.deepEqual(await apps("vercel"), [
    { id: "team_1/prj_2", name: "another", note: "Hive" },
    { id: "team_1/prj_1", name: "shop", note: "Hive" }, // once, although the personal account shows it as well
  ]);
  assert.deepEqual(await apps("netlify"), [{ id: "hive/site-1", name: "blog", note: "Hive" }]);
  assert.deepEqual(await apps("coolify", `${inner}/coolify/`), [
    { id: "services/svc-2", name: "another BaseHive" },
    { id: "services/svc-1", name: "n8n" },
    { id: "applications/app-1", name: "web", note: "https://web.example.com" },
  ]);
  assert.deepEqual(await apps("dokploy", `${inner}/dokploy`), [
    { id: "application/a-1", name: "api", note: "Hive / production" },
  ]);
  await assert.rejects(post("/connections/apps", { provider: "vercel", token: "wrong" }), (e) => {
    assert.equal(e.status, 422);
    assert.match(e.body.message, /Vercel answered 403: Not authorized/);
    return true;
  });
  await assert.rejects(post("/connections/apps", { provider: "heroku", token }), refused("bad_connection"));
  await assert.rejects(
    post("/connections/apps", { provider: "coolify", url: "ftp://x", token }),
    refused("bad_connection"),
  );
});

test("a key of BaseHive is not sent to a platform, and a BaseHive server is not an app", async () => {
  const before = calls.length;
  for (const key of ["bh_agent_x", " bh_secret_x "])
    await assert.rejects(
      post("/connections/apps", { provider: "dokploy", url: `${inner}/dokploy`, token: key }),
      (e) => {
        assert.equal(e.body.code, "bad_connection");
        assert.match(e.body.message, /key of BaseHive.*Dokploy/);
        return true;
      },
    );
  assert.equal(calls.length, before, "nothing left this server");

  for (const target of ["services/svc-2", "services/own-basehive"])
    await assert.rejects(
      post("/connections", {
        provider: "coolify",
        url: `${inner}/coolify`,
        token,
        target,
        name: "x",
        names,
        deploy: true,
      }),
      refused("own_server"),
    );
  assert.ok(!calls.slice(before).some((x) => x.method !== "GET"), "nothing was written or built");
  assert.equal((await list()).length, 0);
  assert.ok(!(await keyNames()).includes("Coolify: x"));
});

test("Vercel: connect, new keys, disconnect", async () => {
  envs.vercel = [
    { id: "envMine", key: "MINE", value: "stays" },
    { id: "envOld", key: "NEXT_PUBLIC_SUPABASE_URL", value: "https://old.example.com" },
  ];
  const connect = { provider: "vercel", token, target: "team_1/prj_1", name: `shop-${suffix}`, names, deploy: true };
  await assert.rejects(post("/connections", connect), (e) => {
    assert.equal(e.body.code, "names_taken");
    assert.equal(e.body.message, "NEXT_PUBLIC_SUPABASE_URL");
    return true;
  });
  assert.equal(value("vercel", "NEXT_PUBLIC_SUPABASE_URL"), "https://old.example.com");
  assert.ok(!(await keyNames()).includes(`Vercel: shop-${suffix}`), "nothing is left behind");
  await assert.rejects(
    post("/connections", { ...connect, names: { ...names, secret: ["NEXT_PUBLIC_SECRET"] } }),
    refused("bad_names"),
  );

  const [c] = await post("/connections", { ...connect, replace: true });
  assert.equal(c.status, "ok");
  assert.ok(!JSON.stringify(c).includes(token));
  assert.equal(value("vercel", "NEXT_PUBLIC_SUPABASE_URL"), API_URL);
  const publishable = value("vercel", "NEXT_PUBLIC_SUPABASE_ANON_KEY"),
    secret = envs.vercel.find((x) => x.key === "SUPABASE_SERVICE_ROLE_KEY");
  assert.match(publishable, /^bh_publishable_/);
  assert.equal(value("vercel", "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY"), publishable);
  assert.match(secret.value, /^bh_secret_/);
  assert.equal(secret.type, "sensitive");
  assert.deepEqual(secret.target, ["production", "preview"]);
  assert.ok((await works(publishable)) && (await works(secret.value)));
  const build = calls.findLast((x) => x.path === "/vercel/v13/deployments");
  assert.deepEqual(build.body.gitSource, { type: "github", ref: "main", repoId: 42 });
  await assert.rejects(post("/connections", { ...connect, replace: true }), refused("connected"));

  // new keys: the app gets them, and the old ones go on for a day because the version online still uses them
  broken = /POST .*\/env$/;
  await assert.rejects(post(`/connections/${c.id}/sync`, { new_keys: true }), refused("platform"));
  broken = null;
  assert.equal((await list())[0].status, "fail");
  assert.equal((await keyNames()).filter((x) => x === `Vercel: shop-${suffix}`).length, 2);
  const [s] = await post(`/connections/${c.id}/sync`, { new_keys: true, deploy: false });
  assert.equal(s.status, "ok");
  assert.equal(s.settings.deploy, false);
  const next = value("vercel", "NEXT_PUBLIC_SUPABASE_ANON_KEY");
  assert.notEqual(next, publishable);
  assert.ok((await works(next)) && (await works(publishable)));
  broken = /deployments$/; // the values arrived: the new keys must stay, even if the build did not start
  const [b] = await post(`/connections/${c.id}/sync`, { new_keys: true, deploy: true });
  broken = null;
  assert.equal(b.status, "fail");
  assert.ok(await works(value("vercel", "NEXT_PUBLIC_SUPABASE_ANON_KEY")));
  const old = (await admin("/keys")).app.filter((k) => k.name === `Vercel: shop-${suffix}` && k.expires_at);
  assert.equal(old.length, 4);

  await admin(`/connections/${c.id}`, { method: "DELETE" });
  assert.deepEqual(
    envs.vercel.map((x) => x.key),
    ["MINE"],
  );
  assert.ok(!(await works(next)));
  assert.equal((await list()).length, 0);
});

test("Netlify, Coolify and Dokploy get the same values in their own way", async () => {
  envs.netlify = [
    { key: "MINE", value: "stays" },
    { key: "VITE_SUPABASE_URL", value: "old" },
  ];
  envs.coolify = [{ uuid: "envMine", key: "MINE", value: "stays" }];
  const vite = { url: ["VITE_SUPABASE_URL"], publishable: ["VITE_SUPABASE_ANON_KEY"], secret: ["BASEHIVE_SECRET_KEY"] };
  await post("/connections", {
    provider: "netlify",
    token,
    target: "hive/site-1",
    name: "blog",
    names: vite,
    deploy: true,
    replace: true,
  });
  const at = (k) => envs.netlify.find((x) => x.key === k);
  assert.deepEqual(at("VITE_SUPABASE_URL").values, [{ context: "all", value: API_URL }]);
  assert.equal(at("BASEHIVE_SECRET_KEY").is_secret, true);
  assert.ok(at("BASEHIVE_SECRET_KEY").values.every((x) => x.context !== "all" && x.value.startsWith("bh_secret_")));
  assert.ok(calls.some((x) => x.path.endsWith("/sites/site-1/builds")));

  await post("/connections", {
    provider: "coolify",
    url: `${inner}/coolify`,
    token,
    target: "applications/app-1",
    name: "web",
    names,
    deploy: true,
  });
  assert.equal(value("coolify", "NEXT_PUBLIC_SUPABASE_URL"), API_URL);
  assert.equal(calls.findLast((x) => x.path === "/coolify/api/v1/deploy").query.get("uuid"), "app-1");

  const noSecret = { ...names, secret: [] };
  await assert.rejects(
    post("/connections", {
      provider: "dokploy",
      url: `${inner}/dokploy`,
      token,
      target: "application/a-1",
      name: "api",
      names: noSecret,
    }),
    refused("names_taken"),
  );
  await post("/connections", {
    provider: "dokploy",
    url: `${inner}/dokploy`,
    token,
    target: "application/a-1",
    name: "api",
    names: noSecret,
    replace: true,
  });
  assert.ok(dokploy.startsWith(`# mine\nKEEP="two\nlines"\nNEXT_PUBLIC_SUPABASE_URL=${API_URL}\n`), dokploy);
  assert.match(dokploy, /\nNEXT_PUBLIC_SUPABASE_ANON_KEY=bh_publishable_/);
  assert.ok(!dokploy.includes("bh_secret_"));

  for (const c of await list()) await admin(`/connections/${c.id}`, { method: "DELETE" });
  assert.equal(dokploy, '# mine\nKEEP="two\nlines"');
  assert.deepEqual(
    [...envs.netlify, ...envs.coolify].map((x) => x.key),
    ["MINE", "MINE"],
  );
});

test("a platform that does not answer leaves nothing half done", async () => {
  envs.coolify = [];
  const connect = {
    provider: "coolify",
    url: `${inner}/coolify`,
    token,
    target: "applications/app-1",
    name: "web",
    names,
    deploy: true,
  };
  broken = /PATCH/;
  await assert.rejects(post("/connections", connect), refused("platform"));
  assert.equal((await list()).length, 0);
  assert.ok(!(await keyNames()).includes("Coolify: web"));

  broken = /deploy$/; // the values arrived, only the new build did not start
  const [c] = await post("/connections", connect);
  assert.equal(c.status, "fail");
  assert.match(c.error, /values are in place.*over there something broke/);
  broken = /./;
  await assert.rejects(admin(`/connections/${c.id}`, { method: "DELETE" }), refused("platform"));
  assert.equal((await list()).length, 1);
  await admin(`/connections/${c.id}?force=1`, { method: "DELETE" });
  broken = null;
  assert.equal((await list()).length, 0);
  assert.ok(!(await keyNames()).includes("Coolify: web"));
});

test("when two projects trade addresses, a connected app stays with the address", async (t) => {
  const [a, b] = ["conn-a-", "conn-b-"].map((x) => x + suffix);
  for (const ref of [a, b]) await post("/projects", { name: ref, ref });
  t.after(async () => {
    for (const ref of [a, b]) {
      await admin(`/projects/${ref}`, { method: "DELETE", body: { confirm: ref } });
      await admin(`/projects/${ref}/permanent`, { method: "DELETE", body: { confirm: ref } });
    }
  });
  envs.vercel = [];
  const at = (ref) => admin(`/projects/${ref}/connections`),
    answers = async (ref, key) =>
      (await fetch(`${BASE}/p/${ref}/auth/v1/settings`, { headers: { apikey: key } })).status === 200;
  await post(`/projects/${a}/connections`, { provider: "vercel", token, target: "team_1/prj_1", name: "shop", names });
  const old = value("vercel", "NEXT_PUBLIC_SUPABASE_ANON_KEY");
  assert.ok(await answers(a, old));

  await post(`/projects/${a}/swap`, { with: b, confirm: a }); // as after a restore: another database answers at the old address
  await until(
    async () => value("vercel", "NEXT_PUBLIC_SUPABASE_ANON_KEY") !== old && (await at(a))[0]?.status === "ok",
  );
  assert.equal(value("vercel", "NEXT_PUBLIC_SUPABASE_URL"), `${BASE}/p/${a}`);
  assert.ok(await answers(a, value("vercel", "NEXT_PUBLIC_SUPABASE_ANON_KEY")));
  assert.ok(await answers(a, value("vercel", "SUPABASE_SERVICE_ROLE_KEY")));
  assert.equal((await at(b)).length, 0);
  const [c] = await at(a);
  await admin(`/projects/${a}/connections/${c.id}`, { method: "DELETE" });
  assert.deepEqual(envs.vercel, []);
});

test("only people with the right permission connect apps", async () => {
  const k = await admin("/keys", {
    method: "POST",
    body: { name: `conn-${suffix}`, kind: "agent", scopes: ["read", "data", "schema"], expires_in_days: 1 },
  });
  try {
    await assert.rejects(admin("/connections", { token: k.key }), { status: 403 });
    await assert.rejects(
      admin("/connections/apps", { method: "POST", body: { provider: "vercel", token }, token: k.key }),
      { status: 403 },
    );
  } finally {
    await admin(`/keys/${k.info.id}`, { method: "DELETE" });
  }
  await assert.rejects(admin("/connections/00000000-0000-0000-0000-000000000000/sync", { method: "POST", body: {} }), {
    status: 404,
  });
});
