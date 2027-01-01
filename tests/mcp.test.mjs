import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { admin, BASE, PROJECT, suffix, until } from "./helpers.mjs";

// The MCP server is tried with the official client: can an agent build an app from start to end
const agentKey = async (scopes, project = PROJECT) =>
  (await admin("/agents", { method: "POST", body: { name: `mcp-${suffix}`, scopes, project } })).key;
const connect = async (key, path = "/mcp") => {
  const c = new Client({ name: "test", version: "1" });
  await c.connect(
    new StreamableHTTPClientTransport(new URL(BASE + path), {
      requestInit: { headers: { authorization: `Bearer ${key}` } },
    }),
  );
  return c;
};
const invoke = async (c, name, args = {}) => {
  const r = await c.callTool({ name, arguments: args });
  if (r.isError) throw new Error(r.content[0].text);
  try {
    return JSON.parse(r.content[0].text);
  } catch {
    return r.content[0].text;
  }
};
const toRemove = [];
let fullKey;
before(async () => {
  fullKey = await agentKey(["read", "data", "schema", "users", "keys", "storage", "backup", "projects"], null);
});
after(async () => {
  for (const ref of toRemove)
    for (const y of ["", "/permanent"])
      await admin(`/projects/${ref}${y}`, { method: "DELETE", body: { confirm: ref } }).catch(() => {});
  for (const k of await admin("/agents"))
    if (k.name === `mcp-${suffix}`) await admin(`/agents/${k.id}`, { method: "DELETE" });
});

test("an agent builds a project from start to end", async () => {
  const c = await connect(fullKey),
    project = `mcp-${suffix}`;
  toRemove.push(project);
  assert.match(await invoke(c, "get_guide"), /BaseHive/);
  await invoke(c, "create_project", { name: "MCP trial", ref: project });
  assert.ok((await invoke(c, "list_projects")).some((x) => x.ref === project));
  await invoke(c, "apply_migration", {
    project,
    name: "001_tasks",
    sql: "create table tasks (id bigint generated always as identity primary key, title text not null, owner uuid not null default auth.uid())",
  });
  assert.ok(
    JSON.stringify(await invoke(c, "get_advisors", { project })).includes("tasks"),
    "the advisor reports a table without a policy",
  );
  await invoke(c, "add_policy", { project, table: "tasks", preset: "own_rows", column: "owner" });
  const u = await invoke(c, "create_user", {
    project,
    email: `mcp-${suffix}@example.test`,
    password: "a-long-password",
  });
  const uid = u.id ?? u.user?.id;
  await invoke(c, "execute_sql", {
    project,
    sql: `insert into tasks (title, owner) values ('first', '${uid}')`,
    write: true,
  });
  await assert.rejects(invoke(c, "execute_sql", { project, sql: "delete from tasks" }), /25006|read-only/);
  assert.deepEqual(
    (await invoke(c, "execute_sql", { project, sql: "select title from tasks", as: uid })).results[0].rows,
    [["first"]],
  );
  assert.deepEqual(
    (await invoke(c, "execute_sql", { project, sql: "select title from tasks", as: "anon" })).results[0].rows,
    [],
  );
  assert.match(await invoke(c, "generate_typescript_types", { project }), /tasks: \{/);
  assert.match(
    (await invoke(c, "create_api_key", { project, name: "app", kind: "publishable" })).key,
    /^bh_publishable_/,
  );
  await invoke(c, "create_bucket", { project, name: "images", public: true });
  assert.equal((await invoke(c, "list_tables", { project })).tables[0].policies.length, 1);
  assert.ok((await invoke(c, "create_backup", { project })).id);
  await c.close();
});

test("the tool list follows the permissions; a project-bound connection cannot reach another project", async () => {
  const reader = await connect(await agentKey(["read"]));
  const names = (await reader.listTools()).tools.map((x) => x.name);
  assert.ok(names.includes("list_tables") && !names.includes("apply_migration") && !names.includes("create_project"));
  assert.ok(
    !(await reader.listTools()).tools.find((x) => x.name === "list_tables").inputSchema.properties.project,
    "a project-bound key is not asked for a project",
  );
  await assert.rejects(invoke(reader, "apply_migration", { name: "x", sql: "select 1" }), /missing_scope.*permission/);
  await assert.rejects(invoke(reader, "list_tables", { project: "other" }), /only works in the project/);
  await reader.close();
  const fixed = await connect(fullKey, `/mcp/${PROJECT}`);
  assert.ok((await invoke(fixed, "get_project")).url.endsWith(`/p/${PROJECT}`));
  await assert.rejects(invoke(fixed, "list_tables", { project: "other" }), /only works in the project/);
  await fixed.close();
  for (const [key, path] of [
    ["bh_agent_made_up", "/mcp"],
    [await agentKey(["read"]), "/mcp/no-such"],
  ])
    await assert.rejects(connect(key, path));
});

test("transport rules: identity, origin, method", async () => {
  const send = (o = {}) =>
    fetch(`${BASE}/mcp`, {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      ...o,
      headers: { authorization: `Bearer ${fullKey}`, "content-type": "application/json", ...o.headers },
    });
  assert.deepEqual(
    [
      (await send()).status,
      (await send({ headers: { authorization: "" } })).status,
      (await send({ headers: { origin: "https://evil.example" } })).status,
      (await send({ method: "GET", body: undefined })).status,
      (await send({ body: "broken" })).status,
    ],
    [200, 401, 403, 405, 400],
  );
  assert.equal(
    (await send({ body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) })).status,
    202,
  );
  assert.equal(
    (await (await send({ body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "none" }) })).json()).error.code,
    -32601,
  );
});

test("an agent reads documents and keeps a memory", async () => {
  const ref = `mcp-docs-${suffix}`,
    full = await connect(fullKey);
  await invoke(full, "create_project", { name: "Knowledge", ref });
  try {
    const c = await connect(await agentKey(["read", "data", "schema", "memory"], ref)),
      names = (await c.listTools()).tools.map((x) => x.name);
    for (const t of ["search_documents", "add_document", "remember", "recall", "forget"])
      assert.ok(names.includes(t), t);
    const panel =
      process.env.BASEHIVE_PANEL ??
      new URL("../internal/app/panel/assets", import.meta.url).pathname.replace(/^\/(\w:)/, "$1");
    await invoke(c, "apply_migration", {
      name: "template_rag",
      sql: readFileSync(panel + "/templates/rag.sql", "utf8"),
    });
    await until(async () =>
      invoke(c, "add_document", { title: "House rules", text: "Quiet hours start at ten.", source: "rules.md" }).catch(
        () => false,
      ),
    );
    const found = await invoke(c, "search_documents", { query: "When do the quiet hours start?", limit: 3 });
    assert.deepEqual([found.mode, found.results[0].source], ["words", "rules.md"]);
    const { id } = await invoke(c, "remember", {
      content: "Prefers metric units",
      kind: "preference",
      said_by: "person",
    });
    assert.equal((await invoke(c, "recall", { query: "Which units?" })).memories[0].id, id);
    assert.equal((await invoke(c, "forget", { id })).deleted, 1);
    assert.equal((await invoke(c, "recall", {})).memories.length, 0);
    await c.close();
    const reader = await connect(await agentKey(["read"], ref));
    assert.ok(!(await reader.listTools()).tools.some((x) => x.name === "recall"));
    await reader.close();
  } finally {
    await full.close();
    await admin(`/projects/${ref}`, { method: "DELETE", body: { confirm: ref } });
    await admin(`/projects/${ref}/permanent`, { method: "DELETE", body: { confirm: ref } });
  }
});
