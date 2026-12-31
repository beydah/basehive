// Copies of backups in an S3-compatible bucket. Needs a storage server: BASEHIVE_S3_INNER_URL is its address as the
// BaseHive container sees it, see docs/development.md. Skipped without it.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { admin, BASE, suffix, until } from "./helpers.mjs";

const INNER = process.env.BASEHIVE_S3_INNER_URL,
  skip = !INNER,
  A = `off-${suffix}`,
  B = `off-back-${suffix}`,
  bucket = "basehive-test",
  keys = { access: "test-access-key", secret: "test-secret-key" };
const save = (x = {}, secret_key = keys.secret) =>
  admin("/settings/offsite", {
    method: "PUT",
    body: {
      settings: {
        enabled: true,
        endpoint: INNER,
        region: "us-east-1",
        bucket,
        prefix: "copies/" + suffix,
        access_key: keys.access,
        encrypt: true,
        keep_days: 30,
        ...x,
      },
      secret_key,
    },
  });
const sqlIn = async (ref, sql) =>
  (await admin(`/projects/${ref}/sql`, { method: "POST", body: { sql, write: true } })).results;
const file = randomBytes(18 << 20); // larger than one part: the upload is split

before(async () => {
  if (skip) return;
  await admin("/projects", { method: "POST", body: { name: "Off-site", ref: A } });
  await sqlIn(
    A,
    "create table notes(id int primary key, text text); insert into notes values (1, 'kept off-site é 漢字')",
  );
  const secret = (
    await admin(`/projects/${A}/keys`, { method: "POST", body: { name: "s", kind: "secret", expires_in_days: 1 } })
  ).key;
  const c = createClient(`${BASE}/p/${A}`, secret, { auth: { persistSession: false } });
  assert.ifError((await c.storage.createBucket("files")).error);
  assert.ifError((await c.storage.from("files").upload("big.bin", file)).error);
});
after(async () => {
  if (skip) return;
  await save({ enabled: false }).catch(() => {});
  for (const ref of [A, B]) {
    await admin(`/projects/${ref}`, { method: "DELETE", body: { confirm: ref } }).catch(() => {});
    await admin(`/projects/${ref}/permanent`, { method: "DELETE", body: { confirm: ref } }).catch(() => {});
  }
});

test("saving tries the bucket; the secret never comes back", { skip }, async () => {
  await assert.rejects(save({}, "wrong-secret-key"), (e) => /could not be used/.test(e.body.message));
  await assert.rejects(save({ bucket: "does-not-exist-" + suffix }), (e) => e.status === 400);
  await assert.rejects(save({ endpoint: "ftp://x" }), (e) => e.status === 400);
  const r = await save();
  assert.equal(r.has_secret, true);
  assert.doesNotMatch(JSON.stringify(await admin("/settings/offsite")), new RegExp(keys.secret));
  await assert.rejects(
    save({ endpoint: "http://elsewhere.test:9000" }, ""),
    (e) => e.status === 400,
    "a new address needs the key again",
  );
});

test("a backup is copied, survives the project and comes back", { skip }, async () => {
  const { id } = await admin(`/projects/${A}/backups`, { method: "POST" });
  await until(
    async () => (await admin(`/projects/${A}/backups`)).find((x) => x.id === id)?.offsite_at,
    40000,
    "not copied",
  );
  await admin(`/projects/${A}`, { method: "DELETE", body: { confirm: A } });
  await admin(`/projects/${A}/permanent`, { method: "DELETE", body: { confirm: A } });
  const copy = (await admin("/settings/offsite/copies")).find((x) => x.project === A && x.backup === id);
  assert.ok(copy?.encrypted && copy.bytes > file.length, JSON.stringify(copy));

  const r = await admin("/projects", {
    method: "POST",
    body: { name: "Back", ref: B, source: { kind: "offsite", key: copy.key, secret: "f".repeat(64) } },
  }).catch((e) => e);
  assert.match(JSON.stringify(r.body ?? r), /could not be decrypted/, "another secret does not open it");
  await admin(`/projects/${B}`, { method: "DELETE", body: { confirm: B } }).catch(() => {});

  await admin("/projects", {
    method: "POST",
    body: { name: "Back", ref: B, source: { kind: "offsite", key: copy.key } },
  });
  assert.deepEqual((await sqlIn(B, "select text from notes"))[0].rows, [["kept off-site é 漢字"]]);
  const secret = (
    await admin(`/projects/${B}/keys`, { method: "POST", body: { name: "s", kind: "secret", expires_in_days: 1 } })
  ).key;
  const c = createClient(`${BASE}/p/${B}`, secret, { auth: { persistSession: false } });
  const { data, error } = await c.storage.from("files").download("big.bin");
  assert.ifError(error);
  assert.ok(Buffer.from(await data.arrayBuffer()).equals(file), "the file is identical");
});
