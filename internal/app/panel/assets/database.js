// Database section: schema diagram, tables, functions, triggers, enums, indexes, extensions, policies, scheduled jobs, webhooks, migrations, compare and backups.
import { msg, locale, serverText } from "./i18n.js";
import {
  h,
  api,
  icon,
  button,
  iconButton,
  menuButton,
  openMenu,
  linkButton,
  field,
  textInput,
  textArea,
  checkbox,
  switchButton,
  segmented,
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
  formatNumber,
  rowCount,
  formatBytes,
  codeBlock,
  q,
  quoteIdent,
  fold,
  searchBox,
  copyText,
} from "./core.js";
import { state } from "./shell.js";
import { diagram } from "./diagram.js";
import {
  migrate,
  newTableDialog,
  columnDialog,
  dropColumn,
  addRelationDialog,
  addIndexDialog,
  addPolicyDialog,
  enumDialog,
  dropTable,
  renameTable,
  tableSql,
} from "./structure.js";
import { newProjectDialog } from "./projects.js";

const COMMANDS = {
    SELECT: msg("read"),
    INSERT: msg("insert"),
    UPDATE: msg("update"),
    DELETE: msg("delete"),
    ALL: msg("all"),
  },
  ROLE_NAMES = {
    anon: msg("visitor"),
    authenticated: msg("signed in"),
    public: msg("everyone"),
    service_role: msg("server"),
  };
const roleNames = (list) =>
  []
    .concat(list)
    .join(",")
    .replace(/[{}]/g, "")
    .split(",")
    .map((x) => ROLE_NAMES[x] ?? x)
    .join(", ");
export async function database(c) {
  return (
    {
      diagram,
      tables: c.path[1] ? tablePage : tableList,
      functions,
      triggers,
      enums,
      indexes,
      extensions,
      policies,
      jobs,
      webhooks,
      migrations,
      compare,
      backups,
    }[c.path[0]] ?? tableList
  )(c);
}
/** A table with a search box above it; `empty` is shown when there are no items at all. */
function filterList(placeholder, headers, items, textOf, row, empty) {
  const results = h("div"),
    render = (query = "") => {
      const matches = items.filter((x) => fold(textOf(x)).includes(fold(query)));
      results.replaceChildren(
        matches.length ? table(headers, matches.map(row)) : emptyState("search", msg("No matches")),
      );
    };
  if (!items.length) return [empty];
  render();
  return [items.length > 6 && h("div.row", {}, searchBox(placeholder, "", render)), results];
}

async function tableList(c) {
  const { on, can } = c,
    s = await c.schema(true),
    canEditSchema = can("schema");
  const createTable = async () => {
    const created = await newTableDialog(c);
    if (created) c.go(`${on}/database/tables/${q(created)}`);
  };
  const rowMenu = (t) =>
    iconButton("more", msg("{0} actions", t.name), (b) =>
      openMenu(
        b,
        [
          {
            label: msg("Open rows"),
            icon: "table",
            href: `${on}/tables/${q(t.name)}`,
          },
          {
            label: msg("Show in diagram"),
            icon: "schema",
            href: `${on}/database/diagram?table=${q(t.name)}`,
          },
          {
            label: msg("Copy SQL"),
            icon: "copy",
            run: () => copyText(tableSql(t)),
          },
          canEditSchema &&
            t.kind === "table" && {
              label: msg("Run maintenance (vacuum)"),
              icon: "star",
              run: async () => {
                await c.api.post("/maintain", {
                  Table: t.name,
                  Action: "vacuum",
                });
                toast(msg("Maintenance finished"));
                c.reload();
              },
            },
          canEditSchema && "-",
          canEditSchema && {
            label: msg("Delete"),
            icon: "bin",
            cls: "danger",
            run: async () => {
              if (await dropTable(c, t)) c.reload();
            },
          },
        ],
        { fromRight: true },
      ),
    );
  return [
    pageHeader(
      msg("Tables"),
      msg(
        "{0} {0|table|tables}, {1} {1|view|views}",
        s.tables.filter((t) => t.kind === "table").length,
        s.tables.filter((t) => t.kind !== "table").length,
      ),
      canEditSchema && button(["plus", msg("New table")], createTable, "primary"),
    ),
    ...filterList(
      msg("Search tables"),
      [msg("Name"), msg("Rows"), msg("Size"), msg("Permissions"), msg("Realtime"), ""],
      s.tables,
      (t) => t.name + " " + (t.comment ?? ""),
      (t) =>
        h(
          "tr",
          {},
          h(
            "td",
            {},
            h(
              "div.row.start",
              {},
              icon(t.kind === "table" ? "table" : "eye", 15, "mute"),
              h("a.mono", { href: `${on}/database/tables/${q(t.name)}` }, t.name),
              t.kind !== "table" && badge(msg("view")),
            ),
            t.comment && h("span.hint", {}, t.comment),
          ),
          h("td", {}, t.kind === "table" ? rowCount(t) : "–"),
          h("td", {}, t.kind === "view" ? "–" : formatBytes(t.bytes)),
          h(
            "td",
            {},
            t.kind !== "table"
              ? "–"
              : !t.rls
                ? badge([icon("unlock", 12), msg("Off")], "bad")
                : t.policies.length
                  ? badge(msg("{0} {0|policy|policies}", t.policies.length), "good")
                  : h(
                      "span",
                      {
                        title: msg("Visible only to the secret key and the panel"),
                      },
                      badge(msg("No policies")),
                    ),
          ),
          h(
            "td",
            {},
            t.kind === "table" &&
              switchButton(
                msg("{0} realtime", t.name),
                t.realtime,
                (v) => c.api.post("/realtime", { table: t.name, enabled: v }),
                { disabled: !canEditSchema },
              ),
          ),
          h("td", {}, h("div.row", {}, rowMenu(t))),
        ),
      emptyState(
        "table",
        msg("No tables yet"),
        "",
        canEditSchema && button(["plus", msg("Create table")], createTable, "primary"),
      ),
    ),
  ];
}

async function tablePage(c) {
  const { on, path, can } = c,
    s = await c.schema(true),
    t = s.tables.find((x) => x.name === path[1]),
    canEditSchema = can("schema"),
    api = c.api;
  if (!t)
    return emptyState(
      "table",
      msg("No table with this name"),
      msg("It may have been deleted or renamed."),
      linkButton(msg("Tables"), on + "/database/tables"),
    );
  const isView = t.kind !== "table",
    TABS = [
      ["columns", msg("Columns"), t.columns.length],
      !isView && ["relations", msg("Relations"), t.fks.length],
      !isView && ["indexes", msg("Indexes"), t.indexes.length],
      !isView && ["policies", msg("Policies"), t.policies.length],
      !isView && ["triggers", msg("Triggers"), t.triggers.length],
      ["sql", "SQL"],
    ].filter(Boolean),
    tab = TABS.some((x) => x[0] === path[2]) ? path[2] : "columns",
    base = `${on}/database/tables/${q(t.name)}`;
  const incoming = s.tables.flatMap((x) =>
    x.fks.filter((f) => f.table === t.name && f.schema === "public").map((f) => ({ ...f, who: x.name })),
  );
  const content = {
    columns: () => [
      table(
        [msg("Name"), msg("Type"), msg("Default"), msg("Attributes"), ""],
        t.columns.map((x) =>
          h(
            "tr",
            {},
            h(
              "td",
              {},
              h(
                "div.row.start",
                {},
                t.pk.includes(x.name) && icon("key", 13, "key-col"),
                t.fks.some((f) => f.columns.includes(x.name)) && icon("link", 13, "mute"),
                h("span.mono", {}, x.name),
              ),
              x.comment && h("span.hint", {}, x.comment),
            ),
            h(
              "td.mono",
              {},
              x.enum_name ? h("span", { title: x.enum.join(", ") }, x.enum_name + (x.array ? "[]" : "")) : x.type,
            ),
            h(
              "td",
              {},
              h(
                "div.truncate.mono.mute.w-sm",
                { title: x.default },
                x.identity ? msg("auto-increments") : (x.default ?? "–"),
              ),
            ),
            h(
              "td",
              {},
              h(
                "div.row.start.tight",
                {},
                !x.nullable && badge(msg("required")),
                x.unique && badge(msg("unique")),
                x.generated && badge(msg("generated")),
              ),
            ),
            h(
              "td",
              {},
              canEditSchema &&
                !isView &&
                h(
                  "div.row",
                  {},
                  iconButton("write", msg("Edit column {0}", x.name), () => columnDialog(c, t, x)),
                  !t.pk.includes(x.name) &&
                    iconButton("bin", msg("Delete column {0}", x.name), () => dropColumn(c, t, x), "danger"),
                ),
            ),
          ),
        ),
      ),
      canEditSchema &&
        !isView &&
        h(
          "div.row",
          {},
          button(["plus", msg("Add column")], () => columnDialog(c, t), "outlined"),
        ),
    ],
    relations: () => [
      t.fks.length
        ? table(
            [msg("Column"), msg("References"), msg("On delete"), ""],
            t.fks.map((f) =>
              h(
                "tr",
                {},
                h("td.mono", {}, f.columns.join(", ")),
                h(
                  "td",
                  {},
                  f.schema === "public"
                    ? h("a.mono", { href: `${on}/database/tables/${q(f.table)}` }, `${f.table}.${f.to.join(", ")}`)
                    : h("span.mono", {}, `${f.schema}.${f.table}.${f.to.join(", ")}`),
                ),
                h(
                  "td",
                  {},
                  {
                    CASCADE: msg("linked rows are deleted too"),
                    "SET NULL": msg("the link is cleared"),
                    "SET DEFAULT": msg("reverts to the default"),
                  }[f.on_delete] ?? msg("blocks deletion"),
                ),
                h(
                  "td",
                  {},
                  canEditSchema &&
                    h(
                      "div.row",
                      {},
                      iconButton(
                        "bin",
                        msg("Remove relation"),
                        async () => {
                          if (
                            await confirmDialog(
                              msg("Remove this relation?"),
                              msg("No data is deleted; Postgres just stops checking that the linked row exists."),
                              { primary: msg("Remove") },
                            )
                          ) {
                            await migrate(
                              c,
                              t.name + "_drop_relation",
                              `alter table public.${quoteIdent(t.name)} drop constraint ${quoteIdent(f.name)};`,
                            );
                            c.reload();
                          }
                        },
                        "danger",
                      ),
                    ),
                ),
              ),
            ),
          )
        : emptyState(
            "link",
            msg("This table does not reference any other table"),
            msg("A relation lets a column point to a row in another table."),
          ),
      canEditSchema &&
        h(
          "div.row",
          {},
          button(["plus", msg("Add relation")], () => addRelationDialog(c, t), "outlined"),
        ),
      incoming.length > 0 &&
        h(
          "section.stack.tight",
          {},
          h("h2", {}, msg("Tables that reference this one")),
          h(
            "div.row",
            {},
            incoming.map((f) =>
              h(
                "a.btn.small.mono",
                { href: `${on}/database/tables/${q(f.who)}/relations` },
                `${f.who}.${f.columns.join(", ")}`,
              ),
            ),
          ),
        ),
    ],
    indexes: () => [
      table(
        [msg("Name"), msg("Definition"), msg("Size"), msg("Usage"), ""],
        t.indexes.map((i) => indexRow(c, i, t.name, canEditSchema)),
      ),
      canEditSchema &&
        h(
          "div.row",
          {},
          button(["plus", msg("Add index")], () => addIndexDialog(c, t.name), "outlined"),
        ),
    ],
    policies: () => [
      h(
        "div.card.row",
        {},
        switchButton(
          msg("Row level security"),
          t.rls,
          async (v) => {
            if (
              !v &&
              !(await confirmDialog(
                msg("Turn off row level security?"),
                msg("Anyone with an API key will be able to read and change every row in this table."),
                { primary: msg("Turn off") },
              ))
            )
              return false;
            await api.post("/rls", { table: t.name, enabled: v });
            c.reload();
          },
          { disabled: !canEditSchema },
        ),
        h(
          "div",
          {},
          h("h3", {}, msg("Row level security")),
          h(
            "p.mute",
            {},
            !t.rls
              ? msg("Off: anyone with an API key can access every row.")
              : t.policies.length
                ? msg("On: only rows allowed by the policies below are visible.")
                : msg("On, no policies: apps cannot see any rows."),
          ),
        ),
      ),
      policyList(c, [t]),
      canEditSchema &&
        h(
          "div.row",
          {},
          button(["plus", msg("Add policy")], () => addPolicyDialog(c, t.name), "outlined"),
        ),
    ],
    triggers: () => [
      t.triggers.length
        ? table(
            [msg("Name"), msg("Definition"), ""],
            t.triggers.map((x) => triggerRow(c, x, t.name, canEditSchema)),
          )
        : emptyState(
            "bolt",
            msg("No triggers"),
            msg("Functions that run automatically when a row changes appear here."),
          ),
    ],
    sql: () => [codeBlock(tableSql(t), "sql")],
  }[tab]();
  return [
    pageHeader(
      h("span.row", {}, h("a.mute", { href: on + "/database/tables" }, msg("Tables")), "/", h("span.mono", {}, t.name)),
      t.comment ?? (isView ? msg("View") : msg("{0} rows, {1}", rowCount(t), formatBytes(t.bytes))),
      linkButton(["table", msg("Open rows")], `${on}/tables/${q(t.name)}`),
      canEditSchema &&
        !isView &&
        button(["write", msg("Rename")], async () => {
          const n = await renameTable(c, t);
          if (n) c.go(`${on}/database/tables/${q(n)}`);
        }),
      canEditSchema &&
        iconButton(
          "bin",
          msg("Delete"),
          async () => {
            if (await dropTable(c, t)) c.go(on + "/database/tables");
          },
          "danger",
        ),
    ),
    h(
      "nav.tabs",
      {},
      TABS.map(([k, name, n]) =>
        h(
          "a",
          { href: `${base}/${k}`, "aria-current": k === tab ? "page" : null },
          name,
          n !== undefined && h("span.mute", {}, ` ${n}`),
        ),
      ),
    ),
    ...content,
  ];
}
const indexRow = (c, i, t, canEditSchema, inTable) =>
  h(
    "tr",
    {},
    inTable && h("td.mono", {}, h("a", { href: `${c.on}/database/tables/${q(t)}/indexes` }, t)),
    h(
      "td.mono",
      {},
      i.name,
      " ",
      i.primary ? badge(msg("primary")) : i.unique && badge(msg("unique")),
      !i.valid && badge(msg("damaged"), "bad"),
    ),
    h("td", {}, h("div.truncate.mono.mute.w-md", { title: i.def }, i.def.replace(/^.* USING /, ""))),
    h("td", {}, formatBytes(i.bytes)),
    h("td", {}, i.scans ? formatNumber(i.scans) : h("span.mute", {}, msg("never"))),
    h(
      "td",
      {},
      canEditSchema &&
        !i.primary &&
        h(
          "div.row",
          {},
          iconButton(
            "bin",
            msg("Delete index"),
            async () => {
              if (
                await confirmDialog(
                  msg("Delete this index?"),
                  msg("No data is deleted; queries that use this index may get slower."),
                )
              ) {
                await migrate(c, i.name + "_drop", `drop index public.${quoteIdent(i.name)};`);
                c.reload();
              }
            },
            "danger",
          ),
        ),
    ),
  );
const triggerRow = (c, x, t, canEditSchema, inTable) =>
  h(
    "tr",
    {},
    inTable && h("td.mono", {}, h("a", { href: `${c.on}/database/tables/${q(t)}/triggers` }, t)),
    h("td.mono", {}, x.name, !x.enabled && badge(msg("off"))),
    h(
      "td",
      {},
      h("div.truncate.mono.mute.w-md", { title: x.def }, x.def.replace(/^CREATE (CONSTRAINT )?TRIGGER \S+ /, "")),
    ),
    h(
      "td",
      {},
      canEditSchema &&
        h(
          "div.row",
          {},
          iconButton(
            "bin",
            msg("Delete trigger"),
            async () => {
              if (
                await confirmDialog(
                  msg("Delete this trigger?"),
                  msg("{0} will stop running; its function stays.", x.name),
                )
              ) {
                await migrate(c, x.name + "_drop", `drop trigger ${quoteIdent(x.name)} on public.${quoteIdent(t)};`);
                c.reload();
              }
            },
            "danger",
          ),
        ),
    ),
  );
const policyList = (c, tables) => {
  const canEditSchema = c.can("schema"),
    rows = tables.flatMap((t) => t.policies.map((p) => ({ ...p, t: t.name })));
  return (
    rows.length > 0 &&
    table(
      [tables.length > 1 && msg("Table"), msg("Policy"), msg("Who"), msg("What"), msg("Condition"), ""].filter(
        (x) => x !== false,
      ),
      rows.map((p) =>
        h(
          "tr",
          {},
          tables.length > 1 && h("td.mono", {}, h("a", { href: `${c.on}/database/tables/${q(p.t)}/policies` }, p.t)),
          h("td", {}, p.name, p.permissive !== "PERMISSIVE" && badge(msg("restrictive"), "warn")),
          h("td", {}, roleNames(p.roles)),
          h("td", {}, COMMANDS[p.cmd]),
          h(
            "td",
            {},
            h(
              "div.stack.tight.mono.long",
              {},
              p.using && h("span", {}, p.using),
              p.check && p.check !== p.using && h("span.mute", {}, msg("on write: {0}", p.check)),
            ),
          ),
          h(
            "td",
            {},
            canEditSchema &&
              h(
                "div.row",
                {},
                iconButton(
                  "bin",
                  msg("Delete policy"),
                  async () => {
                    if (
                      await confirmDialog(
                        msg("Delete this policy?"),
                        msg("Rows allowed by “{0}” will no longer be visible.", p.name),
                      )
                    ) {
                      await c.api(`/policies/${q(p.t)}/${q(p.name)}`, {
                        method: "DELETE",
                      });
                      c.reload();
                    }
                  },
                  "danger",
                ),
              ),
          ),
        ),
      ),
    )
  );
};

async function policies(c) {
  const s = await c.schema(true),
    tables = s.tables.filter((t) => t.kind === "table"),
    unprotected = tables.filter((t) => !t.rls),
    withoutPolicy = tables.filter((t) => t.rls && !t.policies.length),
    canEditSchema = c.can("schema");
  return [
    pageHeader(
      msg("Policies"),
      msg("Decides which rows each app user can see and change."),
      canEditSchema && tables.length > 0 && button(["plus", msg("Add policy")], () => addPolicyDialog(c), "primary"),
    ),
    unprotected.length > 0 &&
      h(
        "div.notice.bad",
        {},
        icon("unlock"),
        h(
          "span",
          {},
          msg("Row level security is off, so anyone with an API key has access to:"),
          " ",
          unprotected.map((t, i) => [
            i > 0 && ", ",
            h("a.mono", { href: `${c.on}/database/tables/${q(t.name)}/policies` }, t.name),
          ]),
        ),
        canEditSchema &&
          h(
            "span.push",
            {},
            button(
              msg("Turn on for all"),
              async () => {
                for (const t of unprotected) await c.api.post("/rls", { table: t.name, enabled: true });
                c.reload();
              },
              "small",
            ),
          ),
      ),
    policyList(c, tables) ||
      (tables.length
        ? emptyState(
            "shield",
            msg("No policies yet"),
            msg("Apps cannot see any rows with the publishable key. Start from one of the ready-made templates."),
          )
        : emptyState("table", msg("Create a table first"))),
    withoutPolicy.length > 0 &&
      h(
        "p.mute",
        {},
        msg("Tables without policies (visible only to the secret key and the panel):"),
        " ",
        withoutPolicy.map((t, i) => [
          i > 0 && ", ",
          h("a.mono", { href: `${c.on}/database/tables/${q(t.name)}/policies` }, t.name),
        ]),
      ),
  ];
}

async function functions(c) {
  const s = await c.schema(true),
    canEditSchema = c.can("schema");
  const edit = async (f) => {
    const editor = textArea({
      class: "mono",
      rows: 18,
      "aria-label": "SQL",
      value:
        f?.def ??
        "create or replace function public.hello(name text)\nreturns text\nlanguage sql\nstable\nset search_path = ''\nas $$\n  select 'Hello ' || name;\n$$;\n\nrevoke execute on function public.hello(text) from anon;",
    });
    if (
      await dialog(
        f ? f.name : msg("New function"),
        [f && h("p.mute", {}, f.comment ?? msg("The new version takes effect as soon as you save.")), editor],
        {
          cls: "wide",
          primary: f ? msg("Save") : msg("Create"),
          save: canEditSchema ? () => migrate(c, (f?.name ?? "function") + "_save", editor.value) : null,
        },
      )
    ) {
      toast(msg("Saved"));
      c.reload();
    }
  };
  return [
    pageHeader(
      msg("Functions"),
      msg("SQL that runs inside the database. Apps call it with /rest/v1/rpc/<name>."),
      canEditSchema && button(["plus", msg("New function")], () => edit(), "primary"),
    ),
    ...filterList(
      msg("Search functions"),
      [msg("Name"), msg("Returns"), msg("Callable by"), ""],
      s.functions,
      (f) => f.name + f.args,
      (f) =>
        h(
          "tr",
          {},
          h("td", {}, h("span.mono", {}, f.name), h("span.hint.mono", {}, f.args || msg("no arguments"))),
          h("td.mono", {}, h("div.truncate.w-sm", { title: f.returns }, f.returns)),
          h(
            "td",
            {},
            h(
              "div.row.start.tight",
              {},
              f.trigger
                ? badge(msg("trigger"))
                : [
                    f.anon ? badge(msg("visitor"), f.security_definer ? "bad" : "warn") : null,
                    f.authenticated && badge(msg("signed in"), "info"),
                    !f.anon && !f.authenticated && badge(msg("server only")),
                  ],
              f.security_definer &&
                h(
                  "span",
                  { title: msg("security definer: bypasses policies") },
                  badge(msg("security definer"), "warn"),
                ),
            ),
          ),
          h(
            "td",
            {},
            h(
              "div.row",
              {},
              button(canEditSchema ? msg("Edit") : msg("View source"), () => edit(f), "small"),
              canEditSchema &&
                iconButton(
                  "bin",
                  msg("Delete"),
                  async () => {
                    if (
                      await confirmDialog(
                        msg("Delete this function?"),
                        msg("Apps that call {0}({1}) will get an error.", f.name, f.identity),
                      )
                    ) {
                      await migrate(c, f.name + "_drop", `drop function public.${quoteIdent(f.name)}(${f.identity});`);
                      c.reload();
                    }
                  },
                  "danger",
                ),
            ),
          ),
        ),
      emptyState("fn", msg("No functions yet"), msg("Use one to do several steps in a single call.")),
    ),
  ];
}
async function triggers(c) {
  const s = await c.schema(true),
    l = s.tables.flatMap((t) => t.triggers.map((x) => ({ ...x, t: t.name }))),
    canEditSchema = c.can("schema"),
    triggerFunctions = s.functions.filter((x) => x.trigger);
  const add = async () => {
    const tables = s.tables.filter((t) => t.kind === "table");
    if (!tables.length || !triggerFunctions.length)
      return dialog(
        msg("Add trigger"),
        h("p", {}, msg("First create a function that “returns trigger” (Functions page).")),
      );
    const name = textInput({
        class: "mono",
        required: true,
        placeholder: "updated_at",
      }),
      tableSelect = selectBox(tables.map((x) => [x.name, x.name])),
      functionSelect = selectBox(triggerFunctions.map((x) => [x.name, x.name])),
      timing = segmented(
        [
          ["before", msg("Before")],
          ["after", msg("After")],
        ],
        "before",
      ),
      events = ["insert", "update", "delete"].map((x) =>
        Object.assign(
          checkbox(
            {
              insert: msg("Insert"),
              update: msg("Update"),
              delete: msg("Delete rows"),
            }[x],
            x === "update",
          ),
          { v: x },
        ),
      );
    if (
      await dialog(
        msg("Add trigger"),
        [
          field(msg("Name"), name),
          field(msg("Table"), tableSelect),
          field(msg("Function"), functionSelect),
          field(msg("When"), timing),
          field(msg("On which event"), h("div.row", {}, events)),
        ],
        {
          primary: msg("Add"),
          save: () => {
            const picked = events.filter((x) => x.input.checked).map((x) => x.v);
            if (!picked.length) throw new Error(msg("Pick at least one event."));
            return migrate(
              c,
              name.value,
              `create trigger ${quoteIdent(name.value.trim())} ${timing.val} ${picked.join(" or ")} on public.${quoteIdent(tableSelect.val)} for each row execute function public.${quoteIdent(functionSelect.val)}();`,
            );
          },
        },
      )
    )
      c.reload();
  };
  return [
    pageHeader(
      msg("Triggers"),
      msg("Functions that run when a row is inserted, updated or deleted."),
      canEditSchema && button(["plus", msg("Add trigger")], add, "primary"),
    ),
    ...filterList(
      msg("Search triggers"),
      [msg("Table"), msg("Name"), msg("Definition"), ""],
      l,
      (x) => x.t + x.name + x.def,
      (x) => triggerRow(c, x, x.t, canEditSchema, true),
      emptyState("bolt", msg("No triggers yet")),
    ),
  ];
}
async function enums(c) {
  const s = await c.schema(true),
    canEditSchema = c.can("schema"),
    usedBy = (e) =>
      s.tables
        .filter((t) => t.kind === "table")
        .flatMap((t) => t.columns.filter((x) => x.enum_name === e.name).map((x) => `${t.name}.${x.name}`));
  return [
    pageHeader(
      msg("Enums"),
      msg("Limits the values a column can hold; shown as a dropdown in the table editor."),
      canEditSchema && button(["plus", msg("New enum")], () => enumDialog(c), "primary"),
    ),
    ...filterList(
      msg("Search enums"),
      [msg("Name"), msg("Values"), msg("Used by"), ""],
      s.enums,
      (e) => e.name + e.values.join(" "),
      (e) =>
        h(
          "tr",
          {},
          h("td.mono", {}, e.name),
          h(
            "td",
            {},
            h(
              "div.row.start.tight",
              {},
              e.values.map((x) => badge(x)),
            ),
          ),
          h("td.mono.mute", {}, usedBy(e).join(", ") || "–"),
          h(
            "td",
            {},
            canEditSchema &&
              h(
                "div.row",
                {},
                button(msg("Add value"), () => enumDialog(c, e), "small"),
                !usedBy(e).length &&
                  iconButton(
                    "bin",
                    msg("Delete"),
                    async () => {
                      if (await confirmDialog(msg("Delete this enum?"), e.name)) {
                        await migrate(c, e.name + "_drop", `drop type public.${quoteIdent(e.name)};`);
                        c.reload();
                      }
                    },
                    "danger",
                  ),
              ),
          ),
        ),
      emptyState("list", msg("No enums yet"), msg("Example: pending, approved, cancelled.")),
    ),
  ];
}
async function indexes(c) {
  const s = await c.schema(true),
    canEditSchema = c.can("schema"),
    rows = s.tables.flatMap((t) => t.indexes.map((i) => ({ ...i, t: t.name })));
  return [
    pageHeader(
      msg("Indexes"),
      msg("Speeds up reads and slows down writes a little. Deleting unused ones frees space."),
      canEditSchema && button(["plus", msg("Add index")], () => addIndexDialog(c), "primary"),
    ),
    ...filterList(
      msg("Search indexes"),
      [msg("Table"), msg("Name"), msg("Definition"), msg("Size"), msg("Usage"), ""],
      rows,
      (i) => i.t + i.name + i.def,
      (i) => indexRow(c, i, i.t, canEditSchema, true),
      emptyState("search", msg("No indexes yet")),
    ),
  ];
}
async function extensions(c) {
  const available = await c.api("/extensions"),
    canEditSchema = c.can("schema");
  return [
    pageHeader(msg("Extensions"), msg("Adds new abilities to Postgres.")),
    ...filterList(
      msg("Search extensions"),
      [msg("Extension"), msg("What it does"), msg("Version"), msg("On")],
      [...available].sort((a, b) => !!b.installed_version - !!a.installed_version || a.name.localeCompare(b.name)),
      (x) => x.name + x.comment,
      (x) =>
        h(
          "tr",
          {},
          h("td.mono", {}, x.name),
          h("td.mute", {}, x.comment),
          h("td.mono", {}, x.installed_version ?? x.default_version),
          h(
            "td",
            {},
            switchButton(
              x.name,
              !!x.installed_version,
              async (v) => {
                if (
                  !v &&
                  !(await confirmDialog(
                    msg("Turn off {0}?", x.name),
                    msg("It stays on if any table or function uses it."),
                    { primary: msg("Turn off") },
                  ))
                )
                  return false;
                await c.api.post("/extensions", { name: x.name, enabled: v });
              },
              {
                disabled: !canEditSchema || !x.can_toggle,
                title: x.can_toggle ? null : msg("Required by the server or not available here"),
              },
            ),
          ),
        ),
    ),
  ];
}

// ---- scheduled jobs ----
const PRESETS = [
  ["*/5 * * * *", msg("Every 5 minutes")],
  ["0 * * * *", msg("Every hour")],
  ["0 3 * * *", msg("Every night at 03:00")],
  ["0 9 * * 1", msg("Mondays at 09:00")],
  ["0 0 1 * *", msg("First day of the month")],
];
const presetLabel = (x) => PRESETS.find((y) => y[0] === x)?.[1];
const autoWarning = (c, cron) =>
  !cron.automation &&
  h(
    "div.notice.info",
    {},
    icon("info"),
    msg(
      "Scheduled jobs and webhooks are off in this project. Copies start this way so they do not touch live systems.",
    ),
    c.can("settings") && h("a.push", { href: c.on + "/settings/general" }, msg("Turn on in settings")),
  );
async function jobs(c) {
  const cron = await c.api("/cron"),
    canEditSchema = c.can("schema"),
    formatRunTime = (t) =>
      t
        ? new Date(t).toLocaleString(locale, {
            weekday: "short",
            day: "numeric",
            month: "short",
            hour: "2-digit",
            minute: "2-digit",
          })
        : "–";
  async function edit(x) {
    const name = textInput({
        value: x?.name ?? "",
        required: true,
        placeholder: msg("Clean up old records"),
      }),
      schedule = textInput({
        class: "mono",
        value: x?.schedule ?? "0 3 * * *",
        required: true,
        oninput: () => preview(),
      }),
      zone = selectBox(
        [
          ["Europe/Istanbul", msg("Istanbul")],
          ["UTC", "UTC"],
          ["Europe/London", msg("London")],
        ].concat(
          x && !["Europe/Istanbul", "UTC", "Europe/London"].includes(x.timezone) ? [[x.timezone, x.timezone]] : [],
        ),
        x?.timezone ?? "Europe/Istanbul",
        () => preview(),
      ),
      command = textArea({
        class: "mono",
        rows: 7,
        value: x?.command ?? "",
        placeholder: "delete from logs where created_at < now() - interval '90 days'",
      }),
      nextRuns = h("p.mute", { "aria-live": "polite" });
    let timer;
    const preview = () => {
      clearTimeout(timer);
      timer = setTimeout(async () => {
        try {
          const r = await c.api.post("/cron/preview", {
            schedule: schedule.value,
            timezone: zone.val,
          });
          nextRuns.textContent = msg("Next: {0}", r.next.slice(0, 3).map(formatRunTime).join(" · "));
          nextRuns.className = "mute";
        } catch (e) {
          nextRuns.textContent = e.message;
          nextRuns.className = "cell-text";
        }
      }, 250);
    };
    preview();
    if (
      await dialog(
        x ? x.name : msg("Add scheduled job"),
        [
          field(msg("Name"), name),
          field(msg("When"), schedule, msg("minute hour day month weekday")),
          h(
            "div.row.tight",
            {},
            PRESETS.map(([a, b]) =>
              button(
                b,
                () => {
                  schedule.value = a;
                  preview();
                },
                "small",
              ),
            ),
          ),
          nextRuns,
          field(msg("Time zone"), zone),
          field(msg("SQL to run"), command),
        ],
        {
          cls: "drawer",
          primary: x ? msg("Save") : msg("Add"),
          save: () =>
            c.api.post(
              x ? `/cron/${x.id}` : "/cron",
              {
                name: name.value,
                schedule: schedule.value.trim(),
                command: command.value,
                timezone: zone.val,
              },
              x ? "PATCH" : "POST",
            ),
        },
      )
    ) {
      toast(x ? msg("Saved") : msg("Job added"));
      c.reload();
    }
  }
  const showRuns = async (x) => {
    const runs = await c.api(`/cron/${x.id}/runs`);
    await dialog(
      msg("{0}: recent runs", x.name),
      runs.length
        ? table(
            [msg("Time"), msg("Duration"), msg("Result")],
            runs.map((r) =>
              h(
                "tr",
                {},
                h("td", {}, formatDate(r.start)),
                h("td", {}, r.end ? msg("{0} ms", formatNumber(new Date(r.end) - new Date(r.start))) : "–"),
                h(
                  "td",
                  {},
                  badge(
                    {
                      succeeded: msg("ok"),
                      failed: msg("error"),
                      running: msg("running"),
                    }[r.status] ?? r.status,
                    r.status === "failed" ? "bad" : r.status === "succeeded" ? "good" : "",
                  ),
                  " ",
                  h("span.mute.long", {}, serverText(r.message ?? "")),
                ),
              ),
            ),
          )
        : emptyState("clock", msg("Has not run yet")),
      { cls: "wide" },
    );
  };
  return [
    pageHeader(
      msg("Scheduled jobs"),
      msg("Runs SQL at the times you choose."),
      canEditSchema && button(["plus", msg("Add job")], () => edit(), "primary"),
    ),
    autoWarning(c, cron),
    ...filterList(
      msg("Search jobs"),
      [msg("On"), msg("Job"), msg("Time"), msg("Last run"), msg("Next run"), ""],
      cron.jobs,
      (x) => (x.name ?? "") + x.command,
      (x) =>
        h(
          "tr",
          {},
          h(
            "td",
            {},
            switchButton(x.name ?? msg("job"), x.active, (a) => c.api.post(`/cron/${x.id}`, { active: a }, "PATCH"), {
              disabled: !canEditSchema,
            }),
          ),
          h("td", {}, x.name, h("div.truncate.mono.mute.w-md", { title: x.command }, x.command)),
          h(
            "td",
            {},
            presetLabel(x.schedule) ?? h("span.mono", {}, x.schedule),
            presetLabel(x.schedule) && h("span.hint.mono", {}, x.schedule),
          ),
          h(
            "td",
            {},
            x.last_status
              ? h(
                  "div.stack.tight",
                  {},
                  h(
                    "div.row.start.tight",
                    {},
                    h("i.dot", {
                      class: x.last_status === "failed" ? "bad" : "good",
                    }),
                    formatWhen(x.last_start),
                  ),
                  x.last_status === "failed" &&
                    h(
                      "span.cell-text.truncate.w-md",
                      { title: serverText(x.last_message) },
                      serverText(x.last_message),
                    ),
                )
              : h("span.mute", {}, msg("never")),
          ),
          h("td.mute", {}, x.active && cron.automation ? formatRunTime(x.next) : "–"),
          h(
            "td",
            {},
            h(
              "div.row",
              {},
              iconButton("list", msg("History"), () => showRuns(x)),
              canEditSchema &&
                iconButton("play", msg("Run now"), async () => {
                  const r = await c.api.post(`/cron/${x.id}/run`);
                  if (r?.status === "failed" || r?.error) toast(serverText(r.message ?? r.error), true);
                  else toast(msg("Done"));
                  c.reload();
                }),
              canEditSchema && iconButton("write", msg("Edit"), () => edit(x)),
              canEditSchema &&
                iconButton(
                  "bin",
                  msg("Delete"),
                  async () => {
                    if (await confirmDialog(msg("Delete this job?"), x.name)) {
                      await c.api(`/cron/${x.id}`, { method: "DELETE" });
                      c.reload();
                    }
                  },
                  "danger",
                ),
            ),
          ),
        ),
      emptyState(
        "clock",
        msg("No jobs yet"),
        msg("Example: clean up old records every night, refresh a summary table every morning."),
        canEditSchema && button(["plus", msg("Add job")], () => edit(), "primary"),
      ),
    ),
  ];
}

// ---- webhooks ----
const EVENTS = [
  ["INSERT", msg("Insert")],
  ["UPDATE", msg("Update")],
  ["DELETE", msg("Delete rows")],
];
async function webhooks(c) {
  const [hooks, s] = await Promise.all([c.api("/webhooks"), c.schema()]),
    tables = s.tables.filter((t) => t.kind === "table");
  async function edit(x) {
    const name = textInput({
        value: x?.name ?? "",
        required: true,
        placeholder: msg("n8n: new booking"),
      }),
      t = selectBox(
        tables.map((y) => [y.name, y.name]),
        x?.table,
      ),
      events = EVENTS.map(([k, l]) =>
        Object.assign(checkbox(l, x ? x.events.includes(k) : k === "INSERT"), {
          v: k,
        }),
      ),
      url = textInput({
        type: "url",
        class: "mono",
        value: x?.url ?? "",
        required: true,
        placeholder: "https://n8n.example.com/webhook/...",
      }),
      headers = textArea({
        class: "mono",
        rows: 2,
        placeholder: "Authorization: Bearer ...",
      });
    let result;
    if (
      !(await dialog(
        x ? x.name : msg("Add webhook"),
        [
          field(msg("Name"), name),
          field(msg("Table"), t),
          field(msg("On which event"), h("div.row", {}, events)),
          field(
            msg("Destination URL"),
            url,
            msg("The address from the “Webhook” node in n8n. HTTPS and publicly reachable addresses only."),
          ),
          field(
            msg("Extra headers"),
            headers,
            x?.header_names?.length
              ? msg("Saved: {0}. Type them again to change them.", x.header_names.join(", "))
              : msg("One per line. Sent over an encrypted connection and never shown again."),
          ),
        ],
        {
          cls: "drawer",
          primary: x ? msg("Save") : msg("Add"),
          save: async () => {
            const picked = events.filter((y) => y.input.checked).map((y) => y.v);
            if (!picked.length) throw new Error(msg("Pick at least one event."));
            const headerMap = headers.value.trim()
              ? Object.fromEntries(
                  headers.value
                    .trim()
                    .split("\n")
                    .map((l) => {
                      const i = l.indexOf(":");
                      if (i < 1) throw new Error(msg("Headers must look like “Name: value”."));
                      return [l.slice(0, i).trim(), l.slice(i + 1).trim()];
                    }),
                )
              : undefined;
            result = await c.api.post(
              x ? `/webhooks/${x.id}` : "/webhooks",
              {
                name: name.value,
                table: t.val,
                events: picked,
                url: url.value.trim(),
                headers: headerMap,
                ...(x ? {} : { active: true }),
              },
              x ? "PATCH" : "POST",
            );
          },
        },
      ))
    )
      return;
    if (result?.secret)
      await dialog(
        msg("Webhook added"),
        [
          h("p", {}, msg("Use this signing key if you want to verify that requests really come from here. Optional.")),
          h("div.notice", {}, msg("This key will not be shown again.")),
          codeBlock(result.secret),
          h("p.mute", {}, msg("See “Webhook signature” in the Guide for how to verify it.")),
        ],
        { fixed: true, cancelText: msg("I copied it, close") },
      );
    c.reload();
  }
  const showDeliveries = async (x) => {
    const entries = await c.api(`/webhooks/${x.id}/log`);
    await dialog(
      msg("{0}: recent deliveries", x.name),
      entries.length
        ? table(
            [msg("Time"), msg("Result"), msg("Duration"), msg("Details")],
            entries.map((r) =>
              h(
                "tr",
                {},
                h("td", {}, formatDate(r.at)),
                h(
                  "td",
                  {},
                  badge(
                    r.status ? String(r.status) : msg("unreachable"),
                    r.status >= 200 && r.status < 300 ? "good" : "bad",
                  ),
                ),
                h("td", {}, msg("{0} ms", formatNumber(r.ms))),
                h("td.mute.long", {}, serverText(r.error ?? r.response ?? "")),
              ),
            ),
          )
        : emptyState("list", msg("No deliveries yet")),
      { cls: "wide" },
    );
  };
  return [
    pageHeader(
      msg("Webhooks"),
      msg(
        "Notifies an address such as n8n when a row in a table changes. If it cannot be reached, delivery is retried with growing delays.",
      ),
      tables.length > 0 && button(["plus", msg("Add webhook")], () => edit(), "primary"),
    ),
    autoWarning(c, hooks),
    hooks.hooks.length
      ? table(
          [msg("On"), msg("Webhook"), msg("Events"), msg("Last delivery"), ""],
          hooks.hooks.map((x) =>
            h(
              "tr",
              {},
              h(
                "td",
                {},
                switchButton(x.name, x.active, (a) => c.api.post(`/webhooks/${x.id}`, { active: a }, "PATCH")),
              ),
              h("td", {}, x.name, h("div.truncate.mono.mute.w-md", { title: x.url }, x.url)),
              h(
                "td",
                {},
                h("span.mono", {}, x.table),
                h("span.hint", {}, x.events.map((e) => EVENTS.find((y) => y[0] === e)?.[1]).join(", ")),
              ),
              h(
                "td",
                {},
                x.last
                  ? h(
                      "div.row.start.tight",
                      {},
                      badge(
                        x.last.status ? String(x.last.status) : msg("unreachable"),
                        x.last.status >= 200 && x.last.status < 300 ? "good" : "bad",
                      ),
                      h("span.mute", {}, formatWhen(x.last.at)),
                    )
                  : h("span.mute", {}, msg("none yet")),
                x.queued > 0 && h("span.hint", {}, msg("{0} waiting", x.queued)),
              ),
              h(
                "td",
                {},
                h(
                  "div.row",
                  {},
                  button(
                    msg("Test"),
                    async () => {
                      const r = await c.api.post(`/webhooks/${x.id}/test`);
                      r.status >= 200 && r.status < 300
                        ? toast(msg("Delivered ({0}, {1} ms)", r.status, r.ms))
                        : toast(serverText(r.error) || msg("The other side returned {0}", r.status), true);
                      c.reload();
                    },
                    "small",
                  ),
                  iconButton("list", msg("Deliveries"), () => showDeliveries(x)),
                  iconButton("write", msg("Edit"), () => edit(x)),
                  iconButton(
                    "bin",
                    msg("Delete"),
                    async () => {
                      if (await confirmDialog(msg("Delete this webhook?"), x.name)) {
                        await c.api(`/webhooks/${x.id}`, { method: "DELETE" });
                        c.reload();
                      }
                    },
                    "danger",
                  ),
                ),
              ),
            ),
          ),
        )
      : emptyState(
          "bolt",
          tables.length ? msg("No webhooks yet") : msg("Create a table first"),
          msg("Example: send new sign-ups to n8n and trigger an email or chat message from there."),
          tables.length > 0 && button(["plus", msg("Add webhook")], () => edit(), "primary"),
        ),
  ];
}

// ---- migrations, compare, backups ----
async function migrations(c) {
  const result = await c.api("/migrations"),
    canEditSchema = c.can("schema");
  const add = async () => {
    const name = textInput({
        class: "mono",
        required: true,
        placeholder: "004_new_column",
      }),
      sqlInput = textArea({ class: "mono", rows: 14 });
    if (
      await dialog(
        msg("Run migration"),
        [
          field(msg("Name"), name, msg("A migration with the same name never runs twice.")),
          field("SQL", sqlInput, msg("If anything fails, none of it is applied.")),
        ],
        {
          cls: "wide",
          primary: msg("Apply"),
          save: () =>
            c.api.post("/migrations", {
              name: name.value.trim(),
              sql: sqlInput.value,
            }),
        },
      )
    ) {
      state.schema.delete(c.ref);
      toast(msg("Applied"));
      c.reload();
    }
  };
  return [
    pageHeader(
      msg("Migrations"),
      msg("The ordered history of changes to the database structure. Changes made in the panel are recorded here too."),
      canEditSchema && button(["plus", msg("Run migration")], add, "primary"),
    ),
    ...filterList(
      msg("Search migrations"),
      [msg("Name"), msg("Who"), msg("Time"), ""],
      [...result].sort((a, b) => new Date(b.applied_at) - new Date(a.applied_at)),
      (x) => x.name + (x.sql ?? ""),
      (x) =>
        h(
          "tr",
          {},
          h("td.mono", {}, x.name),
          h("td", {}, x.applied_by ?? "–"),
          h("td", {}, formatWhen(x.applied_at)),
          h(
            "td",
            {},
            h(
              "div.row",
              {},
              x.sql && button("SQL", () => dialog(x.name, codeBlock(x.sql, "sql"), { cls: "wide" }), "small"),
            ),
          ),
        ),
      emptyState("branch", msg("No migrations yet"), msg("Migrations appear here once you create a table.")),
    ),
  ];
}
async function compare(c) {
  const others = state.projects.filter((x) => x.ref !== c.ref && x.status === "active"),
    output = h("div.stack"),
    initialRef = c.path[1] ?? c.p.parent ?? state.projects.find((x) => x.parent === c.ref)?.ref ?? others[0]?.ref;
  if (!others.length)
    return [
      pageHeader(msg("Compare")),
      emptyState(
        "branch",
        msg("No other project to compare with"),
        msg("Create a test copy, try the change there, then see the difference here."),
        c.me.scopes.includes("projects") &&
          button(
            ["branch", msg("Create a test copy")],
            () => newProjectDialog({ kind: "clone", source: c.ref }),
            "primary",
          ),
      ),
    ];
  const KINDS = {
      table: msg("table"),
      view: msg("view"),
      column: msg("column"),
      index: msg("index"),
      constraint: msg("constraint"),
      policy: msg("policy"),
      trigger: msg("trigger"),
      function: msg("function"),
      enum: msg("enum"),
    },
    projectName = (r) => state.projects.find((x) => x.ref === r)?.name ?? r;
  async function showDiff(ref) {
    output.replaceChildren(h("p.mute", {}, msg("Comparing…")));
    const diff = await c.api(`/diff/${q(ref)}`);
    if (!c.isCurrent()) return;
    const incoming = diff.incoming_migrations ?? [],
      pending = diff.pending_migrations ?? [];
    const migrationList = (migrations) =>
      h(
        "ul.stack.tight",
        {},
        migrations.map((m) => h("li", {}, h("details", {}, h("summary.mono", {}, m.name), codeBlock(m.sql, "sql")))),
      );
    output.replaceChildren(
      ...[
        incoming.length > 0 &&
          h(
            "section.card.stack",
            {},
            h(
              "div.row",
              {},
              h(
                "div",
                {},
                h(
                  "h2",
                  {},
                  msg("{1} {1|migration|migrations} in {0} {1|is|are} missing here", projectName(ref), incoming.length),
                ),
                h(
                  "p.mute",
                  {},
                  msg("Applying them in order gives this project the same structure. Data is not moved."),
                ),
              ),
              c.can("schema") &&
                h(
                  "span.push",
                  {},
                  button(
                    msg("Apply here"),
                    async () => {
                      if (
                        !(await confirmDialog(
                          msg("Apply {0} {0|migration|migrations} to {1}?", incoming.length, c.p.name),
                          msg("This project is backed up first. If a migration fails, the run stops there."),
                          { primary: msg("Back up and apply"), harmless: true },
                        ))
                      )
                        return;
                      await c.api.post("/backups");
                      for (const m of incoming)
                        await c.api.post("/migrations", {
                          name: m.name,
                          sql: m.sql,
                        });
                      state.schema.delete(c.ref);
                      toast(msg("Applied"));
                      await showDiff(ref);
                    },
                    "primary",
                  ),
                ),
            ),
            h(
              "ul.stack.tight",
              {},
              incoming.map((m) =>
                h("li", {}, h("details", {}, h("summary.mono", {}, m.name), codeBlock(m.sql, "sql"))),
              ),
            ),
          ),
        pending.length > 0 &&
          h(
            "section.card.stack",
            {},
            h(
              "div.row",
              {},
              h(
                "div",
                {},
                h(
                  "h2",
                  {},
                  msg(
                    "{0} {0|migration|migrations} in this project {0|is|are} missing from {1}",
                    pending.length,
                    projectName(ref),
                  ),
                ),
                h("p.mute", {}, msg("To move them over, open the compare page of that project.")),
              ),
              h(
                "a.btn.push",
                { href: `#/p/${ref}/database/compare/${c.ref}` },
                icon("right", 15),
                h("span", {}, msg("Open that project")),
              ),
            ),
            migrationList(pending),
          ),
        diff.conflicts?.length > 0 &&
          h(
            "div.notice",
            {},
            msg("Migrations with the same name but different content: {0}", diff.conflicts.join(", ")),
          ),
        diff.items.length
          ? table(
              [msg("What"), msg("Name"), c.p.name, projectName(ref)],
              diff.items.map((x) =>
                h(
                  "tr",
                  {},
                  h("td", {}, KINDS[x.kind] ?? x.kind),
                  h("td.mono", {}, x.name),
                  h("td", {}, x.here ? h("div.mono.long", {}, serverText(x.here)) : h("span.mute", {}, msg("none"))),
                  h("td", {}, x.there ? h("div.mono.long", {}, serverText(x.there)) : h("span.mute", {}, msg("none"))),
                ),
              ),
            )
          : emptyState(
              "check",
              msg("Same structure"),
              msg("The tables, policies and functions of the two projects are identical."),
            ),
      ].filter(Boolean),
    );
  }
  showDiff(others.some((x) => x.ref === initialRef) ? initialRef : others[0].ref).catch((e) =>
    output.replaceChildren(h("div.notice.bad", {}, e.message)),
  );
  return [
    pageHeader(
      msg("Compare"),
      msg(
        "Shows how the structure of two projects differs. Try a change in a copy, then bring it to production from here.",
      ),
    ),
    h(
      "div.row",
      {},
      h("strong", {}, c.p.name),
      icon("right", 15, "mute"),
      selectBox(
        others.map((x) => [x.ref, x.name, x.ref]),
        others.some((x) => x.ref === initialRef) ? initialRef : others[0].ref,
        showDiff,
        { "aria-label": msg("Other project") },
      ),
    ),
    output,
  ];
}
async function backups(c) {
  const list = await c.api("/backups"),
    canBackup = c.can("backup"),
    [server, offsite] = c.me.scopes.includes("server")
      ? await Promise.all([api("/settings").catch(() => null), api("/settings/offsite").catch(() => null)])
      : [null, null],
    copied = offsite?.settings.enabled || list.some((x) => x.offsite_at),
    KINDS = {
      nightly: msg("nightly"),
      manual: msg("manual"),
      deletion: msg("before deletion"),
      import: msg("import"),
    };
  return [
    pageHeader(
      msg("Backups"),
      server
        ? msg(
            "Taken every night at {0}:15; the last {1} nights and the first backup of each of the last 4 weeks are kept. Manual backups are never removed.",
            String(server.backup_hour).padStart(2, "0"),
            server.backup_keep,
          )
        : msg("Taken automatically every night. Manual backups are never removed."),
      canBackup &&
        button(
          ["archive", msg("Back up now")],
          async () => {
            await c.api.post("/backups");
            toast(msg("Backup finished"));
            c.reload();
          },
          "primary",
        ),
    ),
    !copied &&
      h(
        "div.notice.info",
        {},
        icon("cloud"),
        msg("Backups live on this server only. If the server is lost, they are lost too."),
        server && h("a.push", { href: "#/server" }, msg("Send copies to cloud storage")),
      ),
    list.length
      ? table(
          [msg("Time"), msg("Type"), msg("Status"), msg("Size"), copied && msg("Cloud copy"), ""].filter(
            (x) => x !== false,
          ),
          list.map((x) =>
            h(
              "tr",
              {},
              h("td.nowrap", {}, formatDate(x.started_at)),
              h("td", {}, KINDS[x.kind] ?? x.kind),
              h(
                "td",
                {},
                x.status === "ok"
                  ? badge(msg("healthy"), "good")
                  : x.status === "running"
                    ? badge(msg("in progress"), "warn")
                    : h("div.stack.tight", {}, badge(msg("failed"), "bad"), h("span.mute", {}, serverText(x.error))),
              ),
              h("td", {}, x.bytes ? formatBytes(x.bytes) : "–"),
              copied &&
                h(
                  "td",
                  {},
                  x.offsite_at
                    ? h("span.row.tight.start", {}, icon("check", 14, "ok"), formatWhen(x.offsite_at))
                    : x.offsite_error
                      ? h("span", { title: serverText(x.offsite_error) }, badge(msg("failed"), "bad"))
                      : "–",
                ),
              h(
                "td",
                {},
                h(
                  "div.row",
                  {},
                  x.status === "ok" &&
                    canBackup && [
                      c.me.scopes.includes("projects") &&
                        button(
                          msg("Restore as a new project"),
                          () =>
                            newProjectDialog({
                              kind: "backup",
                              source: c.ref,
                              archive: x.id,
                            }),
                          "small",
                        ),
                      menuButton(
                        ["download", msg("Download")],
                        [
                          {
                            label: msg("Full backup (.tar)"),
                            icon: "archive",
                            href: c.api.address(`/backups/${x.id}/backup.tar`),
                          },
                          "-",
                          {
                            label: msg("Database only"),
                            icon: "database",
                            href: c.api.address(`/backups/${x.id}/basehive.dump`),
                          },
                          {
                            label: msg("Files only"),
                            icon: "folder",
                            href: c.api.address(`/backups/${x.id}/storage.tar.gz`),
                          },
                        ],
                        "small",
                        { fromRight: true },
                      ),
                    ],
                  c.can("settings") &&
                    x.status !== "running" &&
                    iconButton(
                      "bin",
                      msg("Delete backup"),
                      async () => {
                        if (
                          await confirmDialog(
                            msg("Delete this backup?"),
                            msg("The backup from {0} will be deleted permanently.", formatDate(x.started_at)),
                          )
                        ) {
                          await c.api(`/backups/${x.id}`, { method: "DELETE" });
                          c.reload();
                        }
                      },
                      "danger",
                    ),
                ),
              ),
            ),
          ),
          "stacked",
        )
      : emptyState("archive", msg("No backups yet"), msg("The first backup runs tonight.")),
  ];
}
