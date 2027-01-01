import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { sql, apiKey, client, createUser, signedIn, runCleanup, cleanup, suffix, API_URL } from "./helpers.mjs";

const privateBucket = `private-${suffix}`,
  publicBucket = `public-${suffix}`;
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
let publishable, secret, s, a, b, ca, cb;
before(async () => {
  [publishable, secret] = await Promise.all([apiKey("publishable"), apiKey("secret")]);
  s = client(secret);
  assert.equal((await s.storage.createBucket(privateBucket, { public: false, fileSizeLimit: 200000 })).error, null);
  assert.equal(
    (await s.storage.createBucket(publicBucket, { public: true, allowedMimeTypes: ["image/*", "text/plain"] })).error,
    null,
  );
  cleanup.push(async () => {
    for (const x of [privateBucket, publicBucket]) {
      await s.storage.emptyBucket(x);
      await s.storage.deleteBucket(x);
    }
  });
  await sql(
    `create policy "${privateBucket}" on storage.objects for all to authenticated using (bucket_id = '${privateBucket}' and (storage.foldername(name))[1] = (select auth.uid())::text) with check (bucket_id = '${privateBucket}' and (storage.foldername(name))[1] = (select auth.uid())::text)`,
  ).catch(async (x) => {
    throw x;
  });
  cleanup.push(() => sql(`drop policy "${privateBucket}" on storage.objects`));
  [a, b] = await Promise.all([createUser(s, "file-a"), createUser(s, "file-b")]);
  [ca, cb] = await Promise.all([signedIn(publishable, a), signedIn(publishable, b)]);
});
after(runCleanup);
const ok = ({ data, error }) => {
  assert.equal(error, null, error?.message);
  return data;
};

test("upload, download, list, move, copy, delete", async () => {
  const d = ca.storage.from(privateBucket),
    file = `${a.id}/fólder/ñew filé.txt`;
  ok(await d.upload(file, "hello wørld 漢字", { contentType: "text/plain;charset=UTF-8" }));
  assert.equal(await ok(await d.download(file)).text(), "hello wørld 漢字");
  assert.equal((await d.upload(file, "second")).error.statusCode, "409");
  ok(await d.upload(file, "second", { upsert: true }));
  ok(await d.update(file, "third!"));
  assert.equal(await ok(await d.download(file)).text(), "third!");
  ok(await d.copy(file, `${a.id}/copy.txt`));
  ok(await d.move(`${a.id}/copy.txt`, `${a.id}/moved.txt`));
  const l = ok(await d.list(a.id, { sortBy: { column: "name", order: "asc" } }));
  assert.deepEqual(
    l.map((x) => [x.name, x.id === null]),
    [
      ["fólder", true],
      ["moved.txt", false],
    ],
  );
  assert.equal(ok(await d.info(`${a.id}/moved.txt`)).size, 6);
  assert.equal(ok(await d.remove([`${a.id}/moved.txt`, `${b.id}/none.txt`])).length, 1);
  assert.notEqual((await d.download(`${a.id}/moved.txt`)).error, null);
});

test("permissions: another user's folder cannot be written, read, signed or deleted", async () => {
  const path = `${a.id}/secret.txt`;
  ok(await ca.storage.from(privateBucket).upload(path, "alice"));
  const d = cb.storage.from(privateBucket);
  assert.equal((await d.upload(`${a.id}/fake.txt`, "x")).error.statusCode, "403");
  assert.equal((await d.upload(path, "x", { upsert: true })).error.statusCode, "403");
  assert.notEqual((await d.download(path)).error, null);
  assert.notEqual((await d.createSignedUrl(path, 60)).error, null);
  assert.deepEqual(ok(await d.remove([path])), []);
  assert.notEqual((await client(publishable).storage.from(privateBucket).download(path)).error, null);
  assert.equal(
    (await fetch(`${API_URL}/storage/v1/object/public/${privateBucket}/${path}`)).status,
    404,
    "a private bucket is not served on the public address",
  );
  assert.equal(await ok(await ca.storage.from(privateBucket).download(path)).text(), "alice");
});

test("a policy for writing is enough to upload, as in Supabase; replacing a file needs one for reading too", async () => {
  const b = `inbox-${suffix}`;
  cleanup.push(async () => {
    await s.storage.emptyBucket(b);
    await s.storage.deleteBucket(b);
    await sql(`drop policy if exists "inbox ${suffix}" on storage.objects`);
  });
  assert.equal((await s.storage.createBucket(b)).error, null);
  await sql(
    `create policy "inbox ${suffix}" on storage.objects for insert to authenticated with check (bucket_id = '${b}')`,
  );
  const files = (await signedIn(publishable, await createUser(s, "inbox"))).storage.from(b);
  const { data, error } = await files.upload("letter.txt", "hello", { contentType: "text/plain" });
  assert.equal(error, null, error?.message);
  assert.equal(data.id, (await sql(`select id from storage.objects where bucket_id = '${b}'`))[0].rows[0][0]);
  assert.ok((await files.download("letter.txt")).error, "the file cannot be read back");
  assert.equal((await files.upload("letter.txt", "again", { contentType: "text/plain" })).error.statusCode, "409");
  const replaced = await files.upload("letter.txt", "other", { contentType: "text/plain", upsert: true });
  assert.ok(replaced.error);
  assert.equal(await (await s.storage.from(b).download("letter.txt")).data.text(), "hello");
});

test("signed links expire and cannot be turned to another file", async () => {
  const d = ca.storage.from(privateBucket);
  for (const x of ["i1.txt", "i2.txt"]) ok(await d.upload(`${a.id}/${x}`, x));
  const u = ok(await d.createSignedUrl(`${a.id}/i1.txt`, 1)).signedUrl;
  assert.equal(await (await fetch(u)).text(), "i1.txt");
  assert.equal((await fetch(u.replace("i1.txt", "i2.txt"))).status, 400);
  assert.equal((await fetch(u.slice(0, -3) + "AAA")).status, 400);
  await new Promise((r) => setTimeout(r, 2200));
  assert.equal((await fetch(u)).status, 400);
  const many = ok(await d.createSignedUrls([`${a.id}/i2.txt`, "none"], 60));
  assert.deepEqual(
    many.map((x) => !!x.signedUrl),
    [true, false],
  );
  const y = ok(await d.createSignedUploadUrl(`${a.id}/signed.txt`));
  ok(await client(publishable).storage.from(privateBucket).uploadToSignedUrl(`${a.id}/signed.txt`, y.token, "signed"));
  assert.notEqual(
    (await client(publishable).storage.from(privateBucket).uploadToSignedUrl(`${a.id}/other.txt`, y.token, "x")).error,
    null,
  );
  assert.equal((await cb.storage.from(privateBucket).createSignedUploadUrl(`${a.id}/x.txt`)).error.statusCode, "403");
  assert.equal((await d.list(a.id)).data.filter((x) => x.name === "signed.txt").length, 1);
});

test("limits: size, type, fake image, path escape", async () => {
  assert.equal(
    (await ca.storage.from(privateBucket).upload(`${a.id}/big.bin`, Buffer.alloc(200001))).error.statusCode,
    "413",
  );
  const d = s.storage.from(publicBucket);
  assert.equal(
    (await d.upload("a.pdf", Buffer.from("%PDF-1.4"), { contentType: "application/pdf" })).error.statusCode,
    "415",
  );
  assert.equal(
    (await d.upload("fake.png", "<html><script>alert(1)</script></html>", { contentType: "image/png" })).error
      .statusCode,
    "415",
  );
  for (const path of [
    "../x.png",
    "a/../../x.png",
    "a/./b.png",
    "%2e%2e/x.png",
    "a\\b.png",
    "a//b.png",
    "..%2f..%2fetc.png",
  ]) {
    const r = await fetch(`${API_URL}/storage/v1/object/${publicBucket}/${path}`, {
      method: "POST",
      headers: { apikey: secret, "content-type": "image/png" },
      body: png,
      redirect: "manual",
    });
    if (r.status === 200) assert.doesNotMatch((await r.json()).Key, /\.\./, path);
  }
});

test("public bucket: caching, range requests, SVG and HTML do not run", async () => {
  const d = s.storage.from(publicBucket);
  ok(await d.upload("image.png", png, { contentType: "image/png", cacheControl: "3600" }));
  const r = await fetch(d.getPublicUrl("image.png").data.publicUrl);
  assert.deepEqual(
    [r.status, r.headers.get("content-type"), r.headers.get("cache-control"), r.headers.get("content-disposition")],
    [200, "image/png", "max-age=3600", null],
  );
  assert.match(r.headers.get("content-security-policy"), /sandbox/);
  assert.equal((await fetch(r.url, { headers: { "if-none-match": r.headers.get("etag") } })).status, 304);
  assert.equal((await fetch(r.url, { headers: { range: "bytes=0-3" } })).status, 206);
  ok(
    await d.upload("x.svg", "<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>", {
      contentType: "image/svg+xml",
    }),
  );
  assert.match((await fetch(d.getPublicUrl("x.svg").data.publicUrl)).headers.get("content-disposition"), /attachment/);
  assert.equal(
    (await client(publishable).storage.from(publicBucket).upload("anon.png", png, { contentType: "image/png" })).error
      .statusCode,
    "403",
  );
});

test("a bucket with files is not deleted; it is after emptying", async () => {
  const k = `temp-${suffix}`;
  ok(await s.storage.createBucket(k));
  ok(await s.storage.from(k).upload("a.txt", "a"));
  assert.notEqual((await s.storage.deleteBucket(k)).error, null);
  ok(await s.storage.emptyBucket(k));
  ok(await s.storage.deleteBucket(k));
  assert.notEqual((await ca.storage.createBucket(`forbidden-${suffix}`)).error, null);
});
