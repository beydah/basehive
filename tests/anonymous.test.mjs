// Nobody gets anything without signing in: every address in the source is asked with no key, a made-up session and a made-up key.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { BASE, PROJECT } from "./helpers.mjs";

const PUBLIC = [
  "GET /admin/v1/setup", // only whether a set-up is needed
  `GET /p/${PROJECT}/auth/v1/health`,
  `GET /p/${PROJECT}/auth/v1/.well-known/jwks.json`,
  `GET /p/${PROJECT}/auth/v1/authorize`, // start and return of a sign-in with Google or GitHub
  `GET /p/${PROJECT}/auth/v1/callback`,
];

test("no address answers without a sign-in", async () => {
  const dir = new URL("../internal/app/", import.meta.url),
    source = readdirSync(dir)
      .filter((f) => f.endsWith(".go") && !f.endsWith("_test.go"))
      .map((f) => readFileSync(new URL(f, dir), "utf8"))
      .join("\n"),
    routes = [...source.matchAll(/\("(GET|POST|PUT|PATCH|DELETE) (\/[^"]*)"/g)].map((m) => [
      m[1],
      m[2].replace("{$}", "").replace(/\{[^}]+\}/g, "00000000-0000-0000-0000-000000000000"),
    ]);
  assert.ok(routes.length > 150, "the addresses were not found in the source");
  const visitors = [
      {},
      { authorization: `Bearer bh_session_${"A".repeat(43)}` },
      { apikey: `sb_secret_${"A".repeat(40)}`, authorization: "Bearer x.y.z" },
    ],
    asks = routes
      .flatMap(([method, path]) =>
        /^\/(auth|rest|storage|functions|realtime)\//.test(path)
          ? [[method, `/p/${PROJECT}${path}`]]
          : [
              [method, `/admin/v1${path}`],
              [method, `/admin/v1/projects/${PROJECT}${path}`],
            ],
      )
      .filter(([method, path]) => !(method === "POST" && /\/(login|setup|setup\/address)$/.test(path))) // these count attempts
      .flatMap(([method, path]) => visitors.map((headers) => ({ method, path, headers })));
  const open = new Set();
  for (let i = 0; i < asks.length; i += 8)
    await Promise.all(
      asks.slice(i, i + 8).map(async ({ method, path, headers }) => {
        const r = await fetch(BASE + path, {
          method,
          headers: method === "GET" ? headers : { ...headers, "content-type": "application/json" },
          body: method === "GET" ? undefined : "{}",
          redirect: "manual",
        });
        await r.arrayBuffer();
        if (![401, 403, 404, 405].includes(r.status)) open.add(`${method} ${path}`);
      }),
    );
  assert.deepEqual([...open].sort(), PUBLIC.sort());
});
