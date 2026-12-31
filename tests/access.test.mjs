import { test, after } from "node:test";
import assert from "node:assert/strict";
import { admin, BASE, PROJECT } from "./helpers.mjs";

// A reverse proxy (such as Traefik) adds X-Forwarded-For to requests from outside; a direct request counts as internal.
const outside = (ip, path) => fetch(BASE + path, { headers: { "x-forwarded-for": ip } }).then((r) => r.status);
const set = (b, o = "") => admin("/settings/access" + o, { method: "PUT", body: b });
const open = { panel: { mode: "all" }, api: { mode: "all" } };
after(() => set(open));

test("access setting: from anywhere, allowed IPs, only from inside the server", async () => {
  const P = "/",
    A = `/p/${PROJECT}/auth/v1/health`;
  assert.deepEqual([await outside("198.51.100.9", P), await outside("198.51.100.9", A)], [200, 200]);
  await set({ panel: { mode: "allowlist", ips: ["203.0.113.0/24", "2001:db8::/32"] }, api: { mode: "internal" } });
  assert.deepEqual(
    [await outside("203.0.113.7", P), await outside("2001:db8::5", P), await outside("198.51.100.9", P)],
    [200, 200, 403],
  );
  assert.deepEqual([await outside("203.0.113.7", A), (await fetch(BASE + A)).status], [403, 200]);
  // the address the client wrote itself does not count: the one the proxy added is the rightmost
  assert.equal(await outside("203.0.113.7, 198.51.100.9", P), 403);
  assert.equal(await outside("broken", P), 403);
  assert.equal(
    (
      await fetch(BASE + P, {
        headers: { "x-forwarded-for": "198.51.100.9", "cf-connecting-ip": "203.0.113.7", "x-real-ip": "203.0.113.7" },
      })
    ).status,
    403,
  );
  assert.equal(await outside("198.51.100.9", "/health"), 200, "the health check is always open");
  await set(open);
});

test("an access setting that would lock the administrator out asks for confirmation", async () => {
  const b = { panel: { mode: "internal" }, api: { mode: "all" } };
  await assert.rejects(
    admin("/settings/access", { method: "PUT", body: b, headers: { "x-forwarded-for": "198.51.100.9" } }),
    (x) => x.status === 409 && x.body.code === "would_lock_out",
  );
});
