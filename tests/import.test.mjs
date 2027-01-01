import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { admin, BASE, suffix, totp } from "./helpers.mjs";

// Importing a Supabase project from the panel. Source: a separate Postgres loaded with source.sql; skipped without it.
const source = process.env.BASEHIVE_SOURCE,
  ref = `im-${suffix}`;
after(async () => {
  for (const y of ["", "/permanent"])
    await admin(`/projects/${ref}${y}`, { method: "DELETE", body: { confirm: ref } }).catch(() => {});
});
const p = (path, o) => admin(`/projects/${ref}${path}`, o);

test("a Supabase project is imported as a new project", { skip: !source }, async () => {
  const r = await admin("/projects", {
    method: "POST",
    body: { name: "Imported é", ref, source: { kind: "supabase", database: source } },
  });
  assert.equal(r.job.error, "", JSON.stringify(r.job));
  assert.ok(
    !JSON.stringify(r).includes(new URL(source).password),
    "the source password is not written into the job record",
  );
  assert.match(
    JSON.stringify(r.job.log),
    /Warning: visitors .*anon.*: people"/,
    "a table that visitors could write to",
  );
  const warnings = r.job.log.map((x) => x.text).filter((x) => x.startsWith("Warning: "));
  for (const [what, name] of [
    ["triggers on the table of users", "on_auth_user_created"],
    ["scheduled jobs", "nightly (0 3 * * *), job 2 (*/5 * * * *)"],
    ["policies for files", "Own pictures"],
    ["secrets in the Vault", "mail_key"],
    ["other schemas", "reports"],
    ["second step at sign-in of 1 users", "encrypted"],
  ])
    assert.ok(
      warnings.some((x) => x.includes(what) && x.includes(name)),
      `${what}: ${name} is not named in ${JSON.stringify(warnings)}`,
    );
  const schema = await p("/schema"),
    g = schema.tables.find((x) => x.name === "tasks");
  assert.deepEqual(
    [g.rls, g.policies.length, g.realtime, g.columns.find((c) => c.name === "embedding").type, g.fks[0].table],
    [true, 1, true, "vector(3)", "people"],
  );
  assert.deepEqual(
    [schema.enums[0].values, schema.functions.map((x) => x.name), schema.tables.map((x) => x.name)],
    [
      ["open", "closed"],
      ["closed", "is_member", "new_person", "total"],
      ["notes", "open_tasks", "people", "tasks"],
    ],
  );
  const key = (await p("/keys", { method: "POST", body: { name: "t", kind: "publishable" } })).key;
  const c = createClient(`${BASE}/p/${ref}`, key, { auth: { persistSession: false } });
  const { data, error } = await c.auth.signInWithPassword({
    email: "moved@example.test",
    password: "old-password-123",
  });
  assert.equal(error, null, "the old password works");
  assert.deepEqual(
    [data.user.id, data.user.app_metadata.role, data.user.user_metadata.name],
    ["11111111-1111-4111-8111-111111111111", "admin", "José Moved"],
  );
  // The authenticator app keeps working
  assert.equal((await c.auth.mfa.getAuthenticatorAssuranceLevel()).data.nextLevel, "aal2");
  assert.deepEqual(
    data.user.factors.map((f) => [f.friendly_name, f.status]),
    [["Phone", "verified"]],
  );
  const step = await c.auth.mfa.challengeAndVerify({
    factorId: data.user.factors[0].id,
    code: totp("JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP"),
  });
  assert.equal(step.error, null, step.error?.message);
  assert.equal(
    (await c.from("tasks").select("*", { count: "exact", head: true })).count,
    500,
    "the row level security policy knows the moved user",
  );
  assert.equal((await c.rpc("total")).data, 500, "a function that everybody could call");
  assert.deepEqual((await c.from("notes").select("body")).data, [{ body: "for members" }], "a policy that calls one");
  assert.equal((await c.rpc("closed")).error.code, "42501", "a closed function stays closed");
  const y = await c.from("tasks").insert({ person: data.user.id, title: "new" });
  assert.equal(y.status, 403, "there is no insert policy");
  const removed = (await p("/users?q=")).users.find((x) => x.id.startsWith("2222"));
  assert.ok(!removed.email && removed.banned_until, "a user deleted in the source arrives closed to sign-in");
  const s = await p("/sql", {
    method: "POST",
    body: {
      sql: "insert into tasks (title) values ('later') returning id; select id, public from storage.buckets; select count(*) from people",
      write: true,
    },
  });
  assert.ok(Number(s.results[0].rows[0][0]) > 500, "the identity counter goes on where it was");
  assert.deepEqual(
    s.results.slice(1).map((x) => x.rows),
    [[["images", "t"]], [["3"]]],
  );
});

test("a source that is not allowed is refused and no project is created", async () => {
  for (const database of [
    "postgresql://postgres:x@127.0.0.1:5432/postgres",
    "postgresql://postgres:x@basehive-db:5432/basehive_control",
    "file:///etc/passwd",
    "",
  ])
    await assert.rejects(
      admin("/projects", { method: "POST", body: { name: "x", ref, source: { kind: "supabase", database } } }),
      (x) => x.status === 400,
    );
  // other test files open projects in parallel, so look for the refused one instead of counting them
  assert.ok(!(await admin("/projects")).some((x) => x.name === "x"), "no project was created");
});
