// Shared helpers: signs in to the local BaseHive server as administrator; every test file creates its own tables.
import { createClient } from "@supabase/supabase-js";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";

const envText = (() => {
  for (const p of [process.env.BASEHIVE_ENV, "../.env", ".env"])
    try {
      return readFileSync(p, "utf8");
    } catch {}
  return "";
})();
const setting = (k) => process.env[k] ?? envText.match(new RegExp(`^${k}=(.*)$`, "m"))?.[1]?.trim() ?? "";
export const BASE = setting("BASEHIVE_URL"); // panel and management
export const PROJECT = setting("BASEHIVE_TEST_PROJECT") || "main"; // the project the tests run in
export const API_URL = `${BASE}/p/${PROJECT}`; // the address applications see
const GLOBAL_PATH =
  /^\/(settings|backups\/orphans|me|guide|login|logout|server|projects|members|agents|jobs|invite|updates|setup)\b/; // paths above projects
export const root = { user: setting("BASEHIVE_ROOT_USER"), password: setting("BASEHIVE_ROOT_PASSWORD") };
export const suffix = randomBytes(4).toString("hex");

let session;
/** Calls the management API. Paths below a project mean the test project; server: true asks the server itself. */
export async function admin(path, { method = "GET", body, token, headers = {}, raw, server } = {}) {
  if (!token) {
    session ??= fetch(`${BASE}/admin/v1/login`, {
      method: "POST",
      body: JSON.stringify({ ...root, token: true }),
    }).then(async (r) => {
      if (!r.ok) throw new Error("sign-in: " + (await r.text()));
      return (await r.json()).token;
    });
    token = await session;
  }
  const r = await fetch(`${BASE}/admin/v1${server || GLOBAL_PATH.test(path) ? "" : `/projects/${PROJECT}`}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (raw) return r;
  const j = await r.json().catch(() => null);
  if (!r.ok)
    throw Object.assign(new Error(`${method} ${path}: ${r.status} ${JSON.stringify(j)}`), {
      status: r.status,
      body: j,
    });
  return j;
}
export const sql = async (q, o = {}) =>
  (await admin("/sql", { method: "POST", body: { sql: q, write: true, ...o } })).results;
export async function apiKey(kind, extra = {}) {
  const k = await admin("/keys", {
    method: "POST",
    body: { name: `test-${kind}-${suffix}`, kind, expires_in_days: 1, ...extra },
  });
  cleanup.push(() => admin(`/keys/${k.info.id}`, { method: "DELETE" }).catch(() => {}));
  return k.key;
}
export const cleanup = [];
export async function runCleanup() {
  // test files run at the same time: when two of them drop tables, Postgres may end one of them as a deadlock
  for (const f of cleanup.reverse())
    await Promise.resolve(f()).catch((e) => (/deadlock/i.test(e.message) ? f() : Promise.reject(e)));
}
const options = { auth: { persistSession: false, autoRefreshToken: false } };
export const client = (key, o = {}) => createClient(API_URL, key, { ...options, ...o });
export async function createUser(secret, name, meta = {}) {
  const email = `${name}-${suffix}@example.test`,
    password = randomBytes(12).toString("base64url");
  const { data, error } = await secret.auth.admin.createUser({ email, password, email_confirm: true, ...meta });
  if (error) throw error;
  cleanup.push(() => secret.auth.admin.deleteUser(data.user.id));
  return { id: data.user.id, email, password };
}
export async function signedIn(key, user, o = {}) {
  const c = client(key, o);
  const { data, error } = await c.auth.signInWithPassword({ email: user.email, password: user.password });
  if (error) throw error;
  return Object.assign(c, { session: data.session });
}
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function until(condition, ms = 5000, message = "the expected thing did not happen") {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(25)) {
    const v = await condition();
    if (v) return v;
  }
  throw new Error(message);
}
/** Waits until the API sees newly created tables. */
export const waitForTable = async (secret, table) =>
  until(async () => !(await secret.from(table).select("*").limit(0)).error, 5000, `${table} did not appear in the API`);

// An empty server has no projects. Test files run in parallel processes: whoever loses the race waits for the winner.
async function ensureProject() {
  const find = async () => (await admin("/projects")).find((p) => p.ref === PROJECT);
  if ((await find())?.status === "active") return;
  if (!(await find()))
    await admin("/projects", { method: "POST", body: { name: PROJECT, ref: PROJECT } }).catch((e) => {
      if (e.status !== 409) throw e;
    });
  await until(
    async () => (await find())?.status === "active",
    60000,
    `the test project "${PROJECT}" did not become active`,
  );
}
await ensureProject();
