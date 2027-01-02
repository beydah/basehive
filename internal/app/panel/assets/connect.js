// API and connect: apps, agents (MCP), keys, table API examples, TypeScript types, guide.
import { msg } from "./i18n.js";
import {
  h,
  api,
  icon,
  button,
  segmented,
  linkButton,
  field,
  textInput,
  checkbox,
  selectBox,
  dialog,
  confirmDialog,
  toast,
  emptyState,
  pageHeader,
  table,
  badge,
  formatDate,
  formatWhen,
  codeBlock,
  q,
  download,
  flatten,
} from "./core.js";
import { state } from "./shell.js";
import { connected } from "./connections.js";

export const SCOPES = [
  ["read", msg("Read"), msg("structure, advisor, read-only SQL, logs")],
  ["data", msg("Data"), msg("insert, update and delete rows")],
  ["schema", msg("Structure"), msg("tables, migrations, policies, write SQL, jobs, webhooks")],
  ["users", msg("Users"), msg("add and remove app users")],
  ["keys", msg("Keys"), msg("create and revoke API keys")],
  ["storage", msg("Files"), msg("buckets and files")],
  ["memory", msg("Memory"), msg("remember, recall and forget for the owner of the key")],
  ["backup", msg("Backup"), msg("create and download")],
  ["settings", msg("Project settings"), msg("limits, pause, delete")],
];
// The team and the server stay with people: no agent key can have those permissions
export const GLOBAL_SCOPES = [["projects", msg("Projects"), msg("create, copy and delete projects")]];
const KINDS = {
  publishable: [msg("Publishable"), "info", msg("For the browser side of your app. Sees only what policies allow.")],
  secret: [
    msg("Secret"),
    "warn",
    msg("For the server side of your app. Reads and writes every row; never put it in a browser or in code."),
  ],
  agent: [
    msg("Agent"),
    "good",
    msg("Lets an agent such as Claude manage this project. It cannot go beyond the permissions you pick."),
  ],
};
export async function connect(c) {
  return ({ app, connected, agent, keys, tables, types: typescript, guide }[c.path[0]] ?? app)(c);
}

const PRESETS = [
  ["read", msg("Read only"), ["read"]],
  ["build", msg("Builds apps"), ["read", "data", "schema"]],
  ["full", msg("Full access"), SCOPES.map((x) => x[0])],
];
/** Dialog that creates a key; global: an agent key for the whole server. Without the permission "keys" only agent keys exist. */
export async function createKeyDialog(c, initialKind = "publishable", serverWide) {
  const name = textInput({
      placeholder: initialKind === "agent" ? msg("Claude Code, laptop") : msg("booking app"),
      required: true,
      maxlength: 100,
    }),
    expirySelect = selectBox(
      [
        [0, msg("Never expires")],
        [30, msg("30 days")],
        [90, msg("90 days")],
        [365, msg("1 year")],
      ],
      initialKind === "agent" ? 90 : 0,
    ),
    allowed = serverWide ? null : c.p.scopes,
    scopes = [...SCOPES, ...(serverWide ? GLOBAL_SCOPES : [])].filter((y) => serverWide || allowed.includes(y[0])),
    presets = PRESETS.filter(([v, , s]) => serverWide || v === "full" || s.every((x) => allowed.includes(x))),
    start = presets.find((x) => x[0] === "build") ?? presets.at(-1),
    boxes = scopes.map(([v, a, i]) => Object.assign(checkbox(a, start[2].includes(v), i), { v })),
    preset = segmented(
      presets.map((x) => [x[0], x[1]]),
      start[0],
      (v) => {
        const s = PRESETS.find((x) => x[0] === v)[2];
        for (const k of boxes) k.input.checked = s.includes(k.v);
      },
    ),
    project =
      serverWide &&
      selectBox(
        [
          ["", msg("All projects")],
          ...state.projects.filter((x) => x.status !== "trashed").map((x) => [x.ref, x.name, x.ref]),
        ],
        "",
        (ref) => {
          // a key for one project cannot create others
          const all = boxes.find((k) => k.v === "projects");
          all.hidden = Boolean(ref);
          if (ref) all.input.checked = false;
        },
      );
  const agentFields = h(
      "div.stack",
      {},
      h("div.stack.tight", {}, h("span.name", {}, msg("What can it do?")), preset),
      h("div.grid-wrap", { role: "group", "aria-label": msg("Permissions") }, boxes),
    ),
    hint = h("p.mute"),
    kind = segmented(
      Object.entries(KINDS)
        .filter(([v]) => !serverWide || v === "agent")
        .map(([v, t]) => [v, t[0]]),
      initialKind,
      (v) => change(v),
    ),
    change = (v) => {
      agentFields.hidden = v !== "agent";
      hint.textContent = serverWide
        ? msg("The agent works with the permissions you pick, in one project or in all of them.")
        : KINDS[v][2];
    };
  change(initialKind);
  let created;
  if (
    !(await dialog(
      initialKind === "agent" ? msg("Create agent key") : msg("Create key"),
      [
        !serverWide && c.can("keys") && field(msg("Type"), kind),
        hint,
        field(msg("Name"), name, msg("Say where you will use it so you recognise it when revoking.")),
        project && field(msg("In which project"), project),
        agentFields,
        field(msg("Expires"), expirySelect),
      ],
      {
        cls: "warn",
        primary: msg("Create"),
        save: async () => {
          const s = boxes.filter((k) => k.input.checked).map((k) => k.v);
          if (kind.val === "agent" && !s.length) throw new Error(msg("Pick at least one permission."));
          const key = {
            name: name.value,
            kind: kind.val,
            scopes: kind.val === "agent" ? s : [],
            expires_in_days: expirySelect.val,
          };
          created = serverWide
            ? await api("/agents", {
                method: "POST",
                body: { ...key, project: project.val || undefined },
              })
            : await c.api.post("/keys", key);
        },
      },
    ))
  )
    return;
  await dialog(
    msg("Copy the key now"),
    [
      h(
        "div.notice",
        {},
        icon("warning"),
        msg("This key will not be shown again. Do not paste it into chats or code; put it in an environment variable."),
      ),
      codeBlock(created.key, "text"),
      kind.val === "agent" &&
        created.mcp_url &&
        h(
          "div.stack.tight",
          {},
          h("h3", {}, msg("To add it to Claude Code")),
          codeBlock(mcpCommand(created.mcp_url, project?.val || c?.ref), "text"),
          h(
            "p.mute",
            {},
            msg(
              "First put the key in the BASEHIVE_AGENT_KEY environment variable, open a new terminal, then run this command.",
            ),
          ),
        ),
    ],
    { cls: "warn", fixed: true, cancelText: msg("I copied it, close") },
  );
  return created;
}
const onWindows = /Win/i.test(navigator.userAgent),
  mcpCommand = (url, ref) =>
    `claude mcp add --transport http basehive${ref ? "-" + ref : ""} ${url} --header "Authorization: Bearer ${onWindows ? "$env:BASEHIVE_AGENT_KEY" : "$BASEHIVE_AGENT_KEY"}"`; // PowerShell or bash
const envCommand = onWindows
  ? 'setx BASEHIVE_AGENT_KEY "your-key"'
  : "echo 'export BASEHIVE_AGENT_KEY=\"your-key\"' >> ~/.profile";

async function app(c) {
  const url = `${state.me.url}/p/${c.ref}`,
    s = await c.schema(),
    t = s.tables.find((x) => x.kind === "table")?.name ?? "tasks",
    output = h("div.stack");
  const EXAMPLES = {
    next: [
      "Next.js",
      [
        `# .env.local\nNEXT_PUBLIC_SUPABASE_URL=${url}\nNEXT_PUBLIC_SUPABASE_ANON_KEY=bh_publishable_...\nSUPABASE_SERVICE_ROLE_KEY=bh_secret_...`,
        `// lib/db.ts
import { createClient } from "@supabase/supabase-js";

export const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!);

// usage
const { data, error } = await db.from("${t}").select("*").limit(20);`,
      ],
    ],
    vite: [
      "React / Vite",
      [
        `# .env.local\nVITE_SUPABASE_URL=${url}\nVITE_SUPABASE_ANON_KEY=bh_publishable_...`,
        `// src/db.ts\nimport { createClient } from "@supabase/supabase-js";\n\nexport const db = createClient(import.meta.env.VITE_SUPABASE_URL, import.meta.env.VITE_SUPABASE_ANON_KEY);`,
      ],
    ],
    py: [
      "Python",
      [
        `pip install supabase`,
        `import os
from supabase import create_client

db = create_client("${url}", os.environ["BASEHIVE_SECRET_KEY"])
rows = db.table("${t}").select("*").limit(20).execute().data`,
      ],
    ],
    n8n: [
      "n8n",
      [
        `Host:  ${url}
Service Role Secret:  bh_secret_...`,
        msg(
          'Pick the "Supabase" node in n8n, create a new credential and enter the two values above.\nReading, inserting, updating and deleting rows works out of the box.\nFor the other direction (notify n8n when a table changes) use Database > Webhooks.',
        ),
      ],
    ],
    curl: ["curl", [`curl "${url}/rest/v1/${t}?select=*&limit=20" \\\n  -H "apikey: bh_publishable_..."`]],
  };
  const render = (v) => output.replaceChildren(...EXAMPLES[v][1].map((x) => codeBlock(x)));
  render("next");
  return [
    pageHeader(
      msg("Connect an app"),
      msg(
        "Apps built with the Supabase client library connect without code changes; only the address and the key change.",
      ),
      c.can("keys") &&
        button(
          ["key", msg("Create key")],
          async () => {
            if (await createKeyDialog(c)) c.reload();
          },
          "primary",
        ),
    ),
    h(
      "div.settings-card",
      {},
      h(
        "div.setting-row",
        {},
        h(
          "div",
          {},
          h("h3", {}, msg("Project URL")),
          h("p", {}, msg("Tables, auth, files and realtime all live under this address.")),
        ),
        codeBlock(url),
      ),
      h(
        "div.setting-row",
        {},
        h(
          "div",
          {},
          h("h3", {}, msg("Key")),
          h("p", {}, msg("Create a publishable key for the browser and a secret key for the server.")),
        ),
        h(
          "div.setting-value",
          {},
          c.can("keys")
            ? linkButton(["key", msg("Keys")], c.on + "/api/keys")
            : h("span.mute", {}, msg("Ask the project owner for a key.")),
        ),
      ),
    ),
    h(
      "section.stack",
      {},
      segmented(
        Object.entries(EXAMPLES).map(([v, x]) => [v, x[0]]),
        "next",
        render,
        { "aria-label": msg("App type") },
      ),
      output,
    ),
    h(
      "section.stack.tight",
      {},
      h("h2", {}, msg("Search and memory")),
      h(
        "p.mute",
        {},
        msg("Ready-made functions, no server code needed. Remember and recall belong to the person who is signed in."),
        " ",
        h("a", { href: c.on + "/settings/ai" }, msg("Turn memory on for users")),
      ),
      codeBlock(`// find the right parts of your documents
const { data } = await db.functions.invoke("search", { body: { query: "How do refunds work?", limit: 5 } });

// keep something about the person, and ask for it later
await db.functions.invoke("remember", { body: { content: "Prefers short answers", kind: "preference" } });
const { data: known } = await db.functions.invoke("recall", { body: { query: "How should I answer?" } });`),
    ),
    h(
      "section.stack.tight",
      {},
      h("h2", {}, msg("For other tools")),
      h("p.mute", {}, msg("Both addresses need a publishable key. Secret keys are refused there.")),
      h(
        "div.settings-card",
        {},
        h(
          "div.setting-row.one",
          {},
          h("div", {}, h("h3", {}, "OpenAPI"), h("p", {}, msg("For Dify, n8n, Postman and code generators."))),
          codeBlock(`${url}/rest/v1/?apikey=bh_publishable_...`),
        ),
        h(
          "div.setting-row.one",
          {},
          h(
            "div",
            {},
            h("h3", {}, "llms.txt"),
            h("p", {}, msg("A short description of this project for AI tools. Give them this link.")),
          ),
          codeBlock(`${url}/llms.txt?apikey=bh_publishable_...`),
        ),
      ),
    ),
  ];
}
async function agent(c) {
  const mcp = `${state.me.url}/mcp/${c.ref}`,
    output = h("div.stack"),
    TOOLS = {
      claude: ["Claude Code", [mcpCommand(mcp, c.ref)]],
      json: [
        "Cursor / VS Code",
        [
          JSON.stringify(
            {
              mcpServers: {
                [`basehive-${c.ref}`]: {
                  url: mcp,
                  headers: { Authorization: "Bearer ${BASEHIVE_AGENT_KEY}" },
                },
              },
            },
            null,
            2,
          ),
        ],
      ],
      api: [
        msg("Agent without MCP"),
        [
          msg(
            'BaseHive server: {0}\nManagement API of the project: {0}/admin/v1/projects/{1}\nAuth: send the key from the BASEHIVE_AGENT_KEY environment variable in the "Authorization: Bearer" header; never write the key down anywhere.\nFirst read the guide with GET {0}/admin/v1/guide, then the current structure with /schema.\nMake table changes as named migrations with POST /migrations, and clear the output of GET /advisor when you are done.',
            state.me.url,
            c.ref,
          ),
        ],
      ],
    },
    render = (v) => output.replaceChildren(...TOOLS[v][1].map((x) => codeBlock(x, v === "json" ? "" : "text")));
  render("claude");
  // everybody may connect agents of their own; the page with all keys needs a permission
  const agentKeys = (await c.api("/keys")).agents.filter((x) => !x.revoked_at);
  return [
    pageHeader(
      msg("Agents and MCP"),
      msg("A tool such as Claude can connect to this project and set up tables, policies and jobs on its own."),
      button(
        ["robot", msg("Create agent key")],
        async () => {
          if (await createKeyDialog(c, "agent")) c.reload();
        },
        "primary",
      ),
    ),
    h(
      "div.settings-card",
      {},
      h(
        "div.setting-row",
        {},
        h(
          "div",
          {},
          h("h3", {}, msg("1. Create a key")),
          h("p", {}, msg("Grant only the permissions it needs. The key works in this project only.")),
        ),
        h(
          "div.setting-value",
          {},
          h(
            "span.mute",
            {},
            agentKeys.length ? msg("{0} active agent {0|key|keys}", agentKeys.length) : msg("No agent keys yet"),
          ),
        ),
      ),
      h(
        "div.setting-row",
        {},
        h(
          "div",
          {},
          h("h3", {}, msg("2. Put it in an environment variable")),
          h(
            "p",
            {},
            msg("Do not paste it into chats or code. Then open a new terminal; open ones do not see the new value."),
          ),
        ),
        codeBlock(envCommand),
      ),
      h(
        "div.setting-row",
        {},
        h(
          "div",
          {},
          h("h3", {}, msg("3. Add it to your tool")),
          h("p", {}, msg("MCP address:")),
          h("code.mute", {}, mcp),
        ),
        h(
          "div.stack",
          {},
          segmented(
            Object.entries(TOOLS).map(([v, x]) => [v, x[0]]),
            "claude",
            render,
            { "aria-label": msg("Tool") },
          ),
          output,
        ),
      ),
    ),
    !c.can("keys") &&
      agentKeys.length > 0 &&
      h(
        "section.stack.tight",
        {},
        h("h2", {}, msg("Your agent keys")),
        keyTable(agentKeys, (k) => c.api(`/keys/${k.id}`, { method: "DELETE" }), c.reload),
      ),
    h(
      "section.stack.tight",
      {},
      h("h2", {}, msg("A first task for your agent")),
      codeBlock(
        msg(
          "Connect to the project on BaseHive and read the guide. Set up the tables, relations and policies needed to track bookings; show me your plan first. When you are done, run the advisor and fix the remaining warnings.",
        ),
        "text",
      ),
    ),
    h(
      "div.notice.info",
      {},
      icon("info"),
      msg(
        "Have big changes made in a test copy first, then move them to production from the “Compare” page. Everything the agent does is recorded.",
      ),
    ),
  ];
}
let showRevoked = false;
async function keys(c) {
  const result = await c.api("/keys"),
    all = [...result.app, ...result.agents],
    shown = showRevoked ? all : all.filter((k) => !k.revoked_at),
    hiddenCount = all.length - shown.length;
  return [
    pageHeader(
      msg("API keys"),
      msg("Apps and agents connect to this project with a key."),
      button(
        ["plus", msg("Create key")],
        async () => {
          if (await createKeyDialog(c)) c.reload();
        },
        "primary",
      ),
    ),
    keyTable(shown, (k) => c.api(`/keys/${k.id}`, { method: "DELETE" }), c.reload) ??
      emptyState(
        "key",
        msg("No keys yet"),
        msg("Create a publishable key for the browser, a secret key for the server, or an agent key for an agent."),
      ),
    (hiddenCount > 0 || showRevoked) &&
      h(
        "div.row",
        {},
        button(
          showRevoked ? msg("Hide revoked keys") : msg("Show {0} revoked {0|key|keys}", hiddenCount),
          () => {
            showRevoked = !showRevoked;
            c.reload();
          },
          "small",
        ),
      ),
  ];
}
export function keyTable(keys, revoke, reload, showProject) {
  if (!keys.length) return null;
  const scopeName = (s) => [...SCOPES, ...GLOBAL_SCOPES].find((y) => y[0] === s)?.[1] ?? s;
  return table(
    [msg("Name"), showProject ? msg("Project") : msg("Type"), msg("Permissions"), msg("Last used"), msg("Expiry"), ""],
    keys.map((k) => {
      const expired = k.expires_at && new Date(k.expires_at) < new Date();
      return h(
        "tr",
        {},
        h("td", {}, k.name, h("span.hint.mono", {}, `…${k.hint} · ${k.created_by}`)),
        h(
          "td",
          {},
          showProject
            ? k.project
              ? h("a.mono", { href: "#/p/" + k.project }, k.project)
              : badge(msg("all projects"), "warn")
            : badge(KINDS[k.kind][0], KINDS[k.kind][1]),
        ),
        h(
          "td.mute",
          {},
          k.scopes?.length
            ? k.scopes.map(scopeName).join(", ")
            : k.kind === "secret"
              ? msg("All rows")
              : msg("What policies allow"),
        ),
        h("td", {}, k.last_used_at ? formatWhen(k.last_used_at) : h("span.mute", {}, msg("never"))),
        h(
          "td",
          {},
          k.revoked_at
            ? badge(msg("revoked"), "bad")
            : expired
              ? badge(msg("expired"), "bad")
              : k.expires_at
                ? formatDate(k.expires_at)
                : msg("never expires"),
        ),
        h(
          "td",
          {},
          !k.revoked_at &&
            h(
              "div.row",
              {},
              button(
                msg("Revoke"),
                async () => {
                  if (
                    await confirmDialog(
                      msg("Revoke this key?"),
                      msg("Any app or agent using “{0}” loses access immediately. This cannot be undone.", k.name),
                      { primary: msg("Revoke") },
                    )
                  ) {
                    await revoke(k);
                    toast(msg("Revoked"));
                    reload();
                  }
                },
                "small danger",
              ),
            ),
        ),
      );
    }),
  );
}
async function tables(c) {
  const s = await c.schema(),
    items = [
      ...s.tables.map((t) => ({ t, label: t.name })),
      ...s.functions.filter((f) => !f.trigger).map((f) => ({ f, label: f.name + "()" })),
    ],
    base = `${state.me.url}/p/${c.ref}`,
    output = h("div.stack");
  if (!items.length)
    return [
      pageHeader(msg("Table API")),
      emptyState(
        "code",
        msg("No tables yet"),
        msg("Ready-made examples for each table appear here once you create one."),
      ),
    ];
  let client = "js";
  const want = c.query.get("table"),
    pick = selectBox(
      items.map((x) => [x.label, x.label, x.f ? msg("function") : ""]),
      want && items.some((x) => x.label === want) ? want : items[0].label,
      () => render(),
      { "aria-label": msg("Table") },
    );
  const sample = (x) =>
    x.enum
      ? JSON.stringify(x.enum[0])
      : /int|numeric|double|real/.test(x.type)
        ? "1"
        : /bool/.test(x.type)
          ? "true"
          : /timestamp|date/.test(x.type)
            ? '"2027-01-15"'
            : /json/.test(x.type)
              ? "{}"
              : /\[\]/.test(x.type)
                ? "[]"
                : x.type === "uuid"
                  ? '"00000000-0000-0000-0000-000000000000"'
                  : '"text"';
  function render() {
    const { t, f } = items.find((x) => x.label === pick.val),
      sections = [];
    const example = (title, js, http) =>
      sections.push(h("section.stack.tight", {}, h("h2", {}, title), codeBlock(client === "js" ? js : http)));
    if (f) {
      const args = f.params.filter((p) => ["i", "b"].includes(p.mode)),
        argList = `{ ${args.map((p) => `${p.name}: ${sample(p)}`).join(", ")} }`;
      example(
        msg("Call"),
        `const { data, error } = await db.rpc("${f.name}"${args.length ? ", " + argList : ""});`,
        `curl -X POST "${base}/rest/v1/rpc/${f.name}" \\\n  -H "apikey: $BASEHIVE_KEY" -H "Content-Type: application/json" \\\n  -d '${argList.replace(/(\w+):/g, '"$1":')}'`,
      );
      output.replaceChildren(f.comment && h("p.mute", {}, f.comment), ...sections);
      return;
    }
    const required = t.columns.filter((x) => !x.identity && !x.generated && !x.nullable && !x.default).slice(0, 4),
      picked = required.length ? required : t.columns.filter((x) => !x.identity && !x.generated).slice(0, 2),
      body = `{ ${picked.map((x) => `${x.name}: ${sample(x)}`).join(", ")} }`,
      json = body.replace(/(\w+): /g, '"$1": '),
      pk = t.pk[0],
      start = `-H "apikey: $BASEHIVE_KEY"`,
      cols = t.columns
        .slice(0, 3)
        .map((x) => x.name)
        .join(", ");
    example(
      msg("Read rows"),
      `const { data, error } = await db\n  .from("${t.name}")\n  .select("${cols}")\n  .order("${pk ?? t.columns[0].name}")\n  .limit(20);`,
      `curl "${base}/rest/v1/${t.name}?select=${cols.replaceAll(", ", ",")}&order=${pk ?? t.columns[0].name}&limit=20" \\\n  ${start}`,
    );
    const fk = t.fks.find((x) => x.schema === "public");
    if (fk)
      example(
        msg("Read with a linked table"),
        `const { data } = await db\n  .from("${t.name}")\n  .select("*, ${fk.table}(*)");`,
        `curl "${base}/rest/v1/${t.name}?select=*,${fk.table}(*)" \\\n  ${start}`,
      );
    if (t.kind === "table") {
      example(
        msg("Insert a row"),
        `const { data, error } = await db\n  .from("${t.name}")\n  .insert(${body})\n  .select();`,
        `curl -X POST "${base}/rest/v1/${t.name}" \\\n  ${start} -H "Content-Type: application/json" \\\n  -H "Prefer: return=representation" \\\n  -d '${json}'`,
      );
      if (pk) {
        example(
          msg("Update a row"),
          `await db.from("${t.name}")\n  .update(${body})\n  .eq("${pk}", ${sample(t.columns.find((x) => x.name === pk))});`,
          `curl -X PATCH "${base}/rest/v1/${t.name}?${pk}=eq.1" \\\n  ${start} -H "Content-Type: application/json" \\\n  -d '${json}'`,
        );
        example(
          msg("Delete a row"),
          `await db.from("${t.name}")\n  .delete()\n  .eq("${pk}", ${sample(t.columns.find((x) => x.name === pk))});`,
          `curl -X DELETE "${base}/rest/v1/${t.name}?${pk}=eq.1" \\\n  ${start}`,
        );
      }
    }
    output.replaceChildren(
      ...flatten([
        t.kind === "table" &&
          (!t.rls
            ? h(
                "div.notice.bad",
                {},
                icon("unlock"),
                msg("Row level security is off: the publishable key can access every row."),
              )
            : !t.policies.length &&
              h(
                "div.notice",
                {},
                icon("lock"),
                msg("This table has no policies: the publishable key gets an empty list."),
                h("a.push", { href: `${c.on}/database/tables/${q(t.name)}/policies` }, msg("Add policy")),
              )),
        table(
          [msg("Column"), msg("Type"), ""],
          t.columns.map((x) =>
            h(
              "tr",
              {},
              h("td.mono", {}, x.name),
              h("td.mono.mute", {}, x.type),
              h(
                "td.mute",
                {},
                [
                  t.pk.includes(x.name) && msg("primary key"),
                  !x.nullable && !x.default && !x.identity && msg("required"),
                  x.comment,
                ]
                  .filter(Boolean)
                  .join(", "),
              ),
            ),
          ),
        ),
        ...sections,
      ]),
    );
  }
  render();
  return [
    pageHeader(msg("Table API"), msg("Ready-made requests for every table and function.")),
    h(
      "div.row",
      {},
      pick,
      segmented(
        [
          ["js", "JavaScript"],
          ["http", "curl"],
        ],
        "js",
        (v) => {
          client = v;
          render();
        },
        { "aria-label": msg("Language") },
      ),
    ),
    output,
  ];
}
async function typescript(c) {
  const t = await (await c.api("/types", { raw: true })).text();
  return [
    pageHeader(
      msg("TypeScript types"),
      msg("Types for your tables, views and functions. Download again when the structure changes."),
      button(["download", "database.types.ts"], () => download("database.types.ts", t, "text/plain"), "primary"),
    ),
    codeBlock(`import { createClient } from "@supabase/supabase-js";
import type { Database } from "./database.types";

const db = createClient<Database>(url, key);`),
    h("div.long-code", {}, codeBlock(t)),
  ];
}

/** Just enough Markdown for the guide; raw HTML is never interpreted. */
export function markdown(m) {
  const inline = (t) => {
    const o = [];
    let i = 0;
    for (const x of t.matchAll(/`([^`]+)`|\*\*([^*]+)\*\*|\[([^\]]+)\]\((https?:[^)]+)\)/g)) {
      o.push(t.slice(i, x.index));
      o.push(
        x[1] !== undefined
          ? h("code", {}, x[1])
          : x[2] !== undefined
            ? h("strong", {}, inline(x[2]))
            : h("a", { href: x[4], rel: "noopener", target: "_blank" }, x[3]),
      );
      i = x.index + x[0].length;
    }
    o.push(t.slice(i));
    return o;
  };
  const lines = m.replace(/\r/g, "").split("\n"),
    out = [];
  let i = 0;
  const splitCells = (s) =>
    s
      .trim()
      .replace(/^\||\|$/g, "")
      .split(/(?<!\\)\|/)
      .map((x) => x.trim().replaceAll("\\|", "|"));
  while (i < lines.length) {
    const s = lines[i];
    let x;
    if (/^```/.test(s)) {
      const b = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i])) b.push(lines[i++]);
      i++;
      out.push(codeBlock(b.join("\n"), s.slice(3).trim()));
    } else if ((x = s.match(/^(#{1,3}) (.+)/))) {
      out.push(h(["h1", "h2", "h3"][x[1].length - 1], {}, inline(x[2])));
      i++;
    } else if (/^\|/.test(s) && /^\|[\s:|-]+\|?$/.test(lines[i + 1] ?? "")) {
      const b = splitCells(s),
        g = [];
      i += 2;
      while (i < lines.length && /^\|/.test(lines[i])) g.push(splitCells(lines[i++]));
      out.push(
        h(
          "div.scroll-x",
          {},
          h(
            "table",
            {},
            h(
              "thead",
              {},
              h(
                "tr",
                {},
                b.map((y) => h("th", {}, inline(y))),
              ),
            ),
            h(
              "tbody",
              {},
              g.map((r) =>
                h(
                  "tr",
                  {},
                  r.map((y) => h("td", {}, inline(y))),
                ),
              ),
            ),
          ),
        ),
      );
    } else if (/^\s*([-*]|\d+\.) /.test(s)) {
      const l = h(/^\s*\d/.test(s) ? "ol" : "ul");
      while (i < lines.length && (x = lines[i].match(/^\s*(?:[-*]|\d+\.) (.*)/))) {
        let t = x[1];
        i++;
        while (i < lines.length && /^\s{2,}\S/.test(lines[i]) && !/^\s*([-*]|\d+\.) /.test(lines[i]))
          t += " " + lines[i++].trim();
        l.append(h("li", {}, inline(t)));
      }
      out.push(l);
    } else if (!s.trim()) i++;
    else {
      const b = [s];
      i++;
      while (i < lines.length && lines[i].trim() && !/^(#|```|\||\s*([-*]|\d+\.) )/.test(lines[i])) b.push(lines[i++]);
      out.push(h("p", {}, inline(b.join(" "))));
    }
  }
  return h("article.prose", {}, out);
}
async function guide() {
  const t = await (await api("/guide", { raw: true })).text();
  return [
    pageHeader(
      msg("Guide"),
      msg("The full user guide, also read by agents."),
      button(["download", msg("Download")], () => download("basehive-guide.md", t, "text/markdown")),
    ),
    markdown(t.replace(/^# .*\n/, "")),
  ];
}
