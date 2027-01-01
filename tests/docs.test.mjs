// The documentation: links lead somewhere, settings and tools are complete, and the examples run.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createClient } from "@supabase/supabase-js";
import { admin, BASE, suffix, until } from "./helpers.mjs";

const ROOT = resolve(process.env.BASEHIVE_REPO ?? new URL("..", import.meta.url).pathname.replace(/^\/(\w:)/, "$1"));
const read = (f) => readFileSync(join(ROOT, f), "utf8");
const PAGES = [
  ...readdirSync(ROOT).filter((f) => f.endsWith(".md")),
  ...readdirSync(join(ROOT, "docs"))
    .filter((f) => f.endsWith(".md"))
    .map((f) => "docs/" + f),
  "internal/app/guide.md",
  "llms.txt",
];
const withoutCode = (s) => s.replace(/^( *)```[^]*?^\1```/gm, "");
const anchors = (f) => {
  const seen = {};
  return [...withoutCode(read(f)).matchAll(/^#{1,6} (.+)$/gm)].map(([, t]) => {
    const a = t
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .replace(/ /g, "-");
    const n = (seen[a] = (seen[a] ?? -1) + 1);
    return n ? `${a}-${n}` : a;
  });
};

test("links between the pages lead somewhere", () => {
  const bad = [];
  for (const page of PAGES)
    for (const [, link] of withoutCode(read(page)).matchAll(/(?:\]\(|href="|src="|\]: )([^)"\s]+)/g)) {
      if (/^(https?:|mailto:)/.test(link)) continue;
      const [file, anchor] = link.split("#"),
        target = file ? join(dirname(page), file) : page;
      if (!existsSync(join(ROOT, target))) bad.push(`${page}: ${link}`);
      else if (anchor && !anchors(target).includes(anchor)) bad.push(`${page}: ${link} (no such heading)`);
    }
  assert.deepEqual(bad, []);
  const index = read("docs/README.md");
  for (const f of readdirSync(join(ROOT, "docs")).filter((f) => f.endsWith(".md") && f !== "README.md"))
    assert.ok(index.includes(`(${f})`), `${f} is missing in docs/README.md`);
});

test("every setting is documented, and every documented setting exists", () => {
  const code = ["config.go", "webhook.go", "oauth.go", "panel.go", "platforms.go"]
      .map((f) => read("internal/app/" + f))
      .join("\n"),
    compose = read("docker-compose.yml") + read("compose.https.yml"),
    exists = new Set([
      ...[...code.matchAll(/\benv(?:Int)?\("([A-Z_]+)"/g)].map((m) => "BASEHIVE_" + m[1]),
      ...(code + compose).match(/BASEHIVE_[A-Z_]+[A-Z]/g),
    ]),
    docs = read("docs/configuration.md") + read("docs/development.md"),
    named = new Set([...docs.matchAll(/\| `?(BASEHIVE_[A-Z_]+)`/g)].map((m) => m[1]));
  for (const [, l] of docs.matchAll(/^\| (`BASEHIVE_[^|]+)\|/gm))
    for (const x of l.match(/BASEHIVE_[A-Z_]+/g)) named.add(x);
  assert.deepEqual(
    [...exists].filter((x) => !named.has(x)),
    [],
    "not documented",
  );
  const tests = readdirSync(join(ROOT, "tests"))
    .filter((f) => f.endsWith(".mjs"))
    .map((f) => read("tests/" + f))
    .join("\n");
  assert.deepEqual(
    [...named].filter((x) => !exists.has(x) && !tests.includes(x)),
    [],
    "does not exist",
  );
  for (const x of read(".env.example").match(/BASEHIVE_[A-Z_]+(?==)/g)) assert.ok(named.has(x), x);
});

test("the files for one-click installers are ready to use", async () => {
  const { importText } = await import(pathToFileURL(join(ROOT, "deploy/dokploy/build.mjs")));
  assert.equal(read("deploy/dokploy/import.txt").trim(), importText().trim(), "run node deploy/dokploy/build.mjs");
  assert.ok(read("compose.one-click.yml").length < 8192, "the API of Hostinger takes at most 8192 characters");
  for (const f of ["compose.one-click.yml", "deploy/coolify.yml", "deploy/dokploy/docker-compose.yml"])
    for (const image of ["basehive", "basehive-db"])
      assert.match(read(f), new RegExp(`image: ghcr\\.io/beydah/${image}:latest\\n`), f);
});

test("the list of agent tools and permissions is complete", () => {
  const tools = [...read("internal/app/mcp.go").matchAll(/\{name: "(\w+)"/g)].map((m) => m[1]),
    page = read("docs/agents.md");
  assert.ok(tools.length > 20);
  assert.deepEqual(
    tools.filter((t) => !page.includes("`" + t + "`")),
    [],
  );
  const scopes = read("internal/app/team.go")
    .match(/var allScopes = \[\]string\{([^}]+)\}/)[1]
    .match(/\w+/g);
  for (const s of scopes) {
    assert.ok(page.includes(`| \`${s}\` |`), s);
    assert.ok(read("internal/app/guide.md").includes("`" + s + "`"), s);
  }
});

// The SQL and JavaScript blocks of a page run one after another in a new project. `js no-test` marks what cannot run here.
const AsyncFunction = (async () => {}).constructor;
for (const page of ["quickstart", "documents", "memory", "queues", "api"])
  test(`the examples in ${page}.md run`, async (t) => {
    const ref = `ex-${page}-${suffix}`,
      project = (path, body) => admin(`/projects/${ref}${path}`, body ? { method: "POST", body } : {});
    await admin("/projects", { method: "POST", body: { name: page, ref } });
    t.after(async () => {
      await admin(`/projects/${ref}`, { method: "DELETE", body: { confirm: ref } });
      await admin(`/projects/${ref}/permanent`, { method: "DELETE", body: { confirm: ref } });
    });
    const user = { email: "ada@example.com", password: "password " + suffix, app_metadata: { team: "blue" } },
      { id: userId } = await project("/users", user),
      key = async (kind) => (await project("/keys", { name: kind, kind, expires_in_days: 1 })).key,
      open = (k) => createClient(`${BASE}/p/${ref}`, k, { auth: { persistSession: false } }),
      db = open(await key("publishable")),
      server = open(await key("secret"));
    assert.ifError((await db.auth.signInWithPassword(user)).error);
    if (["documents", "api"].includes(page)) {
      await project("/migrations", { name: "template_rag", sql: read("internal/app/panel/assets/templates/rag.sql") });
      await until(async () => (await project("/documents")).installed);
    }
    let n = 0;
    for (const [, indent, kind, code] of read(`docs/${page}.md`).matchAll(/^( *)```(sql|js)\n([^]*?)^\1```/gm)) {
      n++;
      const text = code.replaceAll("\n" + indent, "\n");
      try {
        if (kind === "sql") await project("/sql", { sql: text, write: true });
        else {
          const errors = [],
            log = { ...console, log: () => {} };
          // Every answer that carries an error counts, also if the example does not look at it
          const spy = (c) =>
            new Proxy(c, {
              get: (o, k) => {
                const v = o[k];
                if (k === "functions") return { invoke: async (...a) => note(await v.invoke(...a)) };
                if (k === "schema") return (...a) => ({ rpc: async (...b) => note(await v.apply(o, a).rpc(...b)) });
                return typeof v === "function" ? v.bind(o) : v;
              },
            });
          const note = (r) => (r.error && errors.push(r.error), r);
          await new AsyncFunction("db", "server", "userId", "console", text)(spy(db), spy(server), userId, log);
          if (!text.includes("error.context"))
            for (const e of errors) throw Object.assign(new Error(e.message), { detail: await e.context?.text?.() });
        }
      } catch (e) {
        throw new Error(`${page}.md: ${e.message} ${e.detail ?? ""}\n${text}`, { cause: e });
      }
    }
    assert.ok(n > 0 || page === "api");
  });
