// Vectors that are filled automatically, and the knowledge base on top of them.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";
import { admin, BASE, suffix, until } from "./helpers.mjs";
import { startProvider } from "./provider.mjs";

const PANEL =
  process.env.BASEHIVE_PANEL ??
  new URL("../internal/app/panel/assets", import.meta.url).pathname.replace(/^\/(\w:)/, "$1");
const ref = `docs-${suffix}`,
  call = (path, method, body, o) => admin(`/projects/${ref}${path}`, { method, body, ...o }),
  get = (path) => call(path, "GET"),
  post = (path, body) => call(path, "POST", body),
  sql = async (q) => (await post("/sql", { sql: q, write: true })).results.at(-1)?.rows;
const refused = (p, code) => assert.rejects(p, (e) => (assert.equal(e.body?.code, code), true));
let provider;
before(async () => {
  provider = await startProvider();
  await admin("/projects", { method: "POST", body: { name: "Documents", ref } });
});
after(async () => {
  provider.close();
  await admin(`/projects/${ref}`, { method: "DELETE", body: { confirm: ref } }).catch(() => {});
  await admin(`/projects/${ref}/permanent`, { method: "DELETE", body: { confirm: ref } }).catch(() => {});
});
const settled = () => until(async () => (await get("/ai")).status.waiting === 0, 20000);

test("the provider is asked once before the settings are saved", async () => {
  const off = await get("/ai");
  assert.equal(off.provider, "", "off by default");
  for (const k of ["private_hosts", "presets", "tables", "candidates", "usage"])
    assert.ok(Array.isArray(off[k]), `the panel expects a list: ${k}`);
  await refused(call("/ai", "PUT", { ...provider.settings, key: "wrong" }), "ai_failed");
  await refused(call("/ai", "PUT", { ...provider.settings, url: "ftp://x" }), "bad_ai");
  assert.equal((await get("/ai")).provider, "");
  const s = await call("/ai", "PUT", provider.settings);
  assert.deepEqual([s.provider, s.has_key, s.model, s.daily_tokens], ["custom", true, "test-model", 1000000]);
  assert.ok(!JSON.stringify(s).includes("test-key"), "the key is never sent back");
  await refused(
    call("/ai", "PUT", { ...provider.settings, key: undefined, url: provider.url + "/other" }),
    "key_needed",
  );
});

test("rows get their vector when they are added or changed", async () => {
  await sql(`create table notes (a int, b text, title text, body text, embedding extensions.vector(768), updated int default 0, primary key (a, b));
    insert into notes (a, b, title, body) select i, 'x', 'Note ' || i, 'Parcel number ' || i from generate_series(1, 70) i`);
  const c = (await get("/ai")).candidates.find((x) => x.table === "notes");
  assert.deepEqual([c.target, c.type, c.columns], ["embedding", "vector(768)", ["b", "title", "body"]]);
  await assert.rejects(
    post("/ai/tables", { table: "notes", columns: ["nope"], target: "embedding" }),
    /no text column nope/,
  );
  const { id } = await post("/ai/tables", { table: "notes", columns: ["title", "body"], target: "embedding" });
  await settled();
  let t = (await get("/ai")).tables.find((x) => x.id === id);
  assert.deepEqual([t.rows, t.done, t.waiting, t.failed], [70, 70, 0, 0]);
  assert.ok(provider.calls.every((x) => x.input.length <= 32));

  const near = async (q) =>
    (await sql(`select a from notes order by embedding <=> (select embedding from notes where a = ${q}) limit 2`)).map(
      (x) => Number(x[0]),
    );
  await sql(
    `update notes set body = 'I want my money back' where a = 5; update notes set body = 'How to get a refund' where a = 6`,
  );
  await settled();
  assert.deepEqual((await near(5)).sort(), [5, 6]);

  const before = provider.calls.length;
  await sql(`update notes set updated = 1`);
  await sql(
    `update notes set embedding = null where a = 7; update notes set title = 'x', embedding = (select embedding from notes where a = 1) where a = 8`,
  );
  await new Promise((c) => setTimeout(c, 500));
  assert.equal(provider.calls.length, before, "other columns and vectors of the app do not cost anything");
  await sql(`update notes set title = '', body = null where a = 9; delete from notes where a = 10`);
  await settled();
  assert.deepEqual(await sql(`select embedding is null from notes where a = 9`), [["t"]]);
});

test("a refused text does not hold up the others; an outage is made up for", async () => {
  await sql(
    `insert into notes (a, b, title) values (101, 'x', 'Good one'), (102, 'x', 'BADTEXT'), (103, 'x', 'Good two')`,
  );
  await until(async () => (await sql(`select count(embedding) from notes where a in (101, 103)`))[0][0] == 2);
  let s = await get("/ai");
  assert.equal(s.tables[0].waiting, 1, "the refused one is tried again later");
  assert.equal(s.status.error, "");
  await sql(`delete from notes where a = 102`);

  provider.fail = 503;
  await sql(`insert into notes (a, b, title) values (104, 'x', 'During the outage')`);
  await until(async () => (await get("/ai")).status.error.includes("503"));
  s = await get("/ai");
  assert.ok(s.status.retry_at, "waits before the next try");
  provider.fail = 0;
  await post("/ai/retry", {});
  await until(async () => (await sql(`select embedding is not null from notes where a = 104`))[0][0] === "t");
  await settled();
});

test("another model embeds everything again, turning off and on does not", async () => {
  const before = provider.calls.length;
  await call("/ai", "PUT", { provider: "" });
  assert.equal((await get("/ai")).provider, "");
  let s = await call("/ai", "PUT", provider.settings);
  assert.equal(s.queued, 0);
  assert.equal(provider.calls.length, before + 1, "only the test question");
  s = await call("/ai", "PUT", { ...provider.settings, key: undefined, model: "other-model" });
  assert.ok(s.queued >= 70, String(s.queued));
  await settled();
  const sent = provider.calls.filter((x) => x.model === "other-model").flatMap((x) => x.input).length;
  assert.ok(sent >= 70, String(sent));
});

test("a table that refuses its vectors holds up neither the others nor the search", async () => {
  await sql(`create table small (id int primary key, name text, v extensions.vector(64)); insert into small values (1, 'a parcel');
    create table picky (id int primary key, name text, v extensions.vector(768), check (v is null or name <> 'no'));
    insert into picky values (1, 'yes'), (2, 'no'), (3, 'yes as well');`);
  for (const table of ["small", "picky"]) await post("/ai/tables", { table, columns: ["name"], target: "v" });
  await sql(`insert into notes (a, b, title) values (300, 'x', 'A parcel for the others')`);
  await until(async () => (await sql("select embedding is not null from notes where a = 300"))[0][0]);
  await until(async () => (await sql("select count(v) from picky"))[0][0] == 2);
  const s = await get("/ai"),
    of = (name) => s.tables.find((x) => x.table === name);
  assert.equal(s.status.error, "", "the provider is fine");
  assert.deepEqual([of("small").failed, of("picky").done], [1, 2]);
  // With the number of dimensions corrected the table that did not fit is filled without anybody pressing a button
  const full = Number((await sql("select count(*) from notes where concat(title, body) <> ''"))[0][0]);
  for (const [dimensions, fits, done] of [
    [64, "small", 1],
    [768, "notes", full],
  ]) {
    await call("/ai", "PUT", { ...provider.settings, dimensions });
    await until(async () => {
      const x = (await get("/ai")).tables.find((x) => x.table === fits);
      return x.waiting + x.failed === 0 && x.done === done;
    }, 20000);
  }
  for (const table of ["small", "picky"]) await call(`/ai/tables/${of(table).id}`, "DELETE");
  await sql("drop table small, picky");
});

test("the daily limit stops the worker, not the search by words", async () => {
  const used = (await get("/ai")).usage.at(-1).tokens;
  await call("/ai", "PUT", { ...provider.settings, model: "other-model", daily_tokens: Math.max(used - 1, 1) });
  await sql(`insert into notes (a, b, title) values (105, 'x', 'Over the limit')`);
  await until(async () => (await get("/ai")).status.error.includes("daily limit"));
  await call("/ai", "PUT", { ...provider.settings, model: "other-model", daily_tokens: 1000000 });
  await settled();
});

test("documents: added in parts, replaced by source, found by words and by meaning", async () => {
  assert.deepEqual(await get("/documents"), { installed: false, total: 0, documents: [] });
  await refused(post("/documents", { title: "x", text: "y" }), "no_documents");
  await post("/migrations", { name: "template_rag", sql: readFileSync(PANEL + "/templates/rag.sql", "utf8") });
  await until(async () => (await get("/documents")).installed);
  const text = `# Help\n\n## Refunds\n\nYou have 14 days to send something back. The refund arrives within a week.\n\n## Delivery\n\nA courier brings the parcel in two days.\n\n## Sizes\n\n| Size | Chest |\n|---|---|\n| S | 90 |\n`;
  const a = await post("/documents", { title: "Help", text, source: "help.md", metadata: { lang: "en" } });
  assert.deepEqual([a.chunks, a.reused, a.replaced], [3, 0, false]);
  await post("/documents", {
    title: "Accounts",
    text: "You can change your password in the settings.",
    source: "account.md",
  });
  await settled();
  const ids = async () =>
    (await sql(`select id, heading from chunks where document_id = '${a.id}' order by position`)).map(String);
  const old = await ids();
  assert.deepEqual(
    old.map((x) => x.split(",")[1]),
    ["Help > Refunds", "Help > Delivery", "Help > Sizes"],
  );
  const b = await post("/documents", {
    title: "Help",
    text: text.replace("## Refunds", "## New\n\nHello.\n\n## Refunds"),
    source: "help.md",
  });
  assert.deepEqual([b.id, b.chunks, b.reused, b.replaced], [a.id, 4, 3, true]);
  assert.deepEqual(
    (await ids()).filter((x) => !x.includes("New")),
    old,
    "unchanged parts keep their row",
  );
  await settled();
  const l = await get("/documents?q=hel");
  assert.deepEqual([l.total, l.documents.length, l.documents[0].chunks, l.documents[0].embedded], [2, 1, 4, 4]);
  assert.equal((await get(`/documents/${a.id}`)).parts.length, 4);

  const find = (query, o) => post("/documents/search", { query, ...o });
  let r = await find("How do I get reimbursed?");
  assert.equal(r.mode, "both");
  assert.deepEqual(
    [r.results[0].heading, r.results[0].word_rank, r.results[0].meaning_rank],
    ["Help > Refunds", null, 1],
  );
  r = await find("parcel");
  assert.deepEqual([r.results[0].heading, r.results[0].word_rank], ["Help > Delivery", 1]);
  assert.equal(r.results[0].source, "help.md");
  assert.equal(
    (await find("password", { filter: { lang: "en" } })).results.every((x) => x.title === "Help"),
    true,
  );
  assert.equal((await find("parcel", { limit: 1 })).results.length, 1);
  provider.fail = 500;
  r = await find("courier of today");
  assert.deepEqual([r.mode, r.results[0].heading], ["words", "Help > Delivery"]);
  assert.match(r.note, /500/);
  provider.fail = 0;
  await post("/ai/retry", {});
  await refused(find(" "), "query_required");
  await refused(post("/documents", { title: "x", text: "# only a heading" }), "no_text");
  for (const q of ["'); drop table chunks; --", "a & | ! ( ) :* <->", "🙂", "%_\\"]) await find(q);
});

test("the policies decide what the app finds and adds", async () => {
  const key = (await post("/keys", { name: "app", kind: "publishable", expires_in_days: 1 })).key,
    secret = (await post("/keys", { name: "server", kind: "secret", expires_in_days: 1 })).key,
    url = `${BASE}/p/${ref}`,
    o = { auth: { persistSession: false } },
    user = { email: "a@example.test", password: "password " + suffix };
  const { id } = await post("/users", user);
  const visitor = createClient(url, key, o),
    person = createClient(url, key, o),
    server = createClient(url, secret, o);
  assert.ifError((await person.auth.signInWithPassword(user)).error);
  const search = (c, query) => c.functions.invoke("search", { body: { query } });
  assert.equal((await search(visitor, "parcel")).error.context.status, 401);

  // Somebody who leaves, or a slow answer, does not switch off the search by meaning for everybody
  provider.delay = 600;
  const headers = {
    apikey: key,
    authorization: `Bearer ${(await person.auth.getSession()).data.session.access_token}`,
  };
  await Promise.all(
    [1, 2, 3].map((i) =>
      fetch(`${url}/functions/v1/search`, {
        ...{ method: "POST", headers, body: JSON.stringify({ query: "gone " + i }) },
        signal: AbortSignal.timeout(250),
      }).catch(() => {}),
    ),
  );
  provider.delay = 0;
  const { data: after } = await search(person, "Is the money back soon?");
  assert.deepEqual([after.mode, after.note], ["both", undefined]);
  provider.fail = 503;
  const { data: words } = await search(person, "parcel in an outage");
  assert.deepEqual([words.mode, words.note], ["words", "Searched by words only"], "no details for users of the app");
  assert.match((await search(server, "another outage")).data.note, /503/);
  provider.fail = 0;
  await post("/ai/retry", {});
  assert.equal((await search(person, "parcel")).data.results[0].heading, "Help > Delivery");
  assert.equal((await search(server, "parcel")).data.results[0].heading, "Help > Delivery");
  assert.equal(
    (await person.functions.invoke("add-document", { body: { title: "x", text: "y" } })).error.context.status,
    403,
  );
  assert.equal((await server.functions.invoke("add-document", { body: { title: "x", text: "y" } })).data.chunks, 1);
  assert.equal((await person.functions.invoke("nope", { body: {} })).error.context.status, 404);
  await sql(`drop policy "signed-in users read documents" on documents;
    create policy "by reader" on documents for select to authenticated using (metadata ->> 'reader' = (select auth.uid())::text)`);
  assert.equal((await search(person, "parcel")).data.results.length, 0);
  assert.equal((await post("/documents/search", { query: "parcel", as: id })).results.length, 0);
  await sql(`update documents set metadata = '{"reader": "${id}"}' where title = 'Accounts'`);
  assert.deepEqual(
    (await search(person, "where is my parcel and my password")).data.results.map((x) => x.title),
    ["Accounts"],
  );
});

test("removing a table from the automatic filling leaves its vectors alone", async () => {
  const t = (await get("/ai")).tables.find((x) => x.table === "notes");
  await call(`/ai/tables/${t.id}`, "DELETE");
  assert.ok((await sql(`select count(embedding) from notes`))[0][0] > 60);
  assert.deepEqual(
    await sql(`select tgname from pg_trigger where tgrelid = 'notes'::regclass and tgname like 'basehive_embed%'`),
    [],
  );
  await sql(`drop table chunks cascade`);
  const s = await get("/ai");
  assert.match(s.tables[0].error, /no table chunks/i);
  await call(`/ai/tables/${s.tables[0].id}`, "DELETE");
});
