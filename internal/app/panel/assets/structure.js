// Dialogs that change the structure: tables, columns, relations, indexes, policies, functions, enums. Each change is saved as a named migration.
import { msg } from "./i18n.js";
import {
  h,
  button,
  iconButton,
  field,
  textInput,
  textArea,
  checkbox,
  selectBox,
  segmented,
  dialog,
  confirmDialog,
  toast,
  quoteIdent,
  sqlLiteral,
  fold,
  highlight,
  icon,
  nameHint,
} from "./core.js";
import { state } from "./shell.js";

export const TYPES = [
  ["text", "text", msg("text")],
  ["bigint", "bigint", msg("whole number")],
  ["integer", "integer", msg("whole number up to 2 billion")],
  ["numeric", "numeric", msg("decimal, money")],
  ["double precision", "double precision", msg("measurement")],
  ["boolean", "boolean", msg("yes / no")],
  ["timestamptz", "timestamptz", msg("date and time")],
  ["date", "date", msg("date")],
  ["time", "time", msg("time")],
  ["uuid", "uuid", msg("unique ID")],
  ["jsonb", "jsonb", msg("structured data")],
  ["text[]", "text[]", msg("list of texts")],
  ["integer[]", "integer[]", msg("list of numbers")],
  ["extensions.vector(1536)", "vector(1536)", msg("AI search")],
  ["bytea", "bytea", msg("binary data")],
];
const types = (schema) => [
  ...schema.enums.map((e) => [
    `public.${quoteIdent(e.name)}`,
    e.name,
    msg("enum: {0}", e.values.slice(0, 4).join(", ")),
  ]),
  ...TYPES,
];
const stamp = () => new Date().toISOString().replace(/\D/g, "").slice(0, 14);
/** Applies a structure change as a migration and refreshes the schema cache. */
export async function migrate(c, name, sql) {
  const r = await c.api.post("/migrations", {
    name: `panel_${stamp()}_${fold(name)
      .replace(/[^a-z0-9]+/g, "_")
      .slice(0, 50)}`,
    sql,
  });
  state.schema.delete(c.ref);
  return r;
}
const checkName = (x, what) => {
  x = x.trim();
  if (!x) throw new Error(msg("{0} name cannot be empty.", what));
  if (x.length > 60) throw new Error(msg("{0} name can have at most 60 characters.", what));
  return x;
};
const pt = (t) => `public.${quoteIdent(t)}`;
/** "categories" -> "category", "boxes" -> "box", "tasks" -> "task": good enough to suggest a column name. */
const singular = (name) =>
  name
    .replace(/ies$/, "y")
    .replace(/(ss|x|ch|sh)es$/, "$1")
    .replace(/(?<![su])s$/, "");
/** Box that shows the SQL that will run, live. */
function previewBox(generate) {
  const pre = h("pre.code.wrap", { tabindex: 0 });
  const box = h("details", {}, h("summary", {}, msg("SQL to run")), pre);
  box.refresh = () => {
    let sql;
    try {
      sql = generate();
    } catch (e) {
      sql = "-- " + e.message;
    }
    pre.replaceChildren(highlight(sql));
  };
  box.ontoggle = box.refresh;
  return box;
}
const defaultText = (type, v) => {
  v = v.trim();
  if (!v) return "";
  if (
    /^(now\(\)|gen_random_uuid\(\)|auth\.uid\(\)|current_|null$|'|\{|\d+(\.\d+)?$|true$|false$|array\[|[a-z_.]+\()/i.test(
      v,
    )
  )
    return v;
  return sqlLiteral(v);
};

export async function newTableDialog(c) {
  const schema = await c.schema(),
    typeList = types(schema),
    name = textInput({
      required: true,
      placeholder: "tasks",
      class: "mono",
    }),
    commentInput = textInput({ placeholder: msg("optional") }),
    body = h("div.stack.tight"),
    rows = [];
  const key = segmented(
      [
        ["identity", msg("Number (1, 2, 3…)")],
        ["uuid", "uuid"],
      ],
      "identity",
      () => preview.refresh(),
    ),
    owner = checkbox(
      msg("Every row has an owner"),
      false,
      msg("Adds an owner_id column; signed-in users see and change only their own rows."),
      () => preview.refresh(),
    ),
    realtime = checkbox(msg("Realtime updates"), false, msg("Changes are sent to open apps right away.")),
    createdAt = checkbox(msg("Record creation time"), true, msg("Adds a created_at column."), () => preview.refresh());
  const tables = schema.tables.filter((x) => x.kind === "table" && x.pk.length === 1);
  const add = (x = {}) => {
    const row = {
      label: textInput({
        class: "mono",
        placeholder: "column_name",
        "aria-label": msg("Column name"),
        value: x.label ?? "",
        oninput: () => preview.refresh(),
      }),
      type: selectBox(typeList, x.type ?? "text", () => preview.refresh(), {
        "aria-label": msg("Type"),
      }),
      v: textInput({
        class: "mono",
        placeholder: msg("default"),
        "aria-label": msg("Default value"),
        oninput: () => preview.refresh(),
      }),
      z: checkbox(msg("Required"), x.required, null, () => preview.refresh()),
      fk: null,
    };
    const linkButton = iconButton(
      "link",
      msg("Link to another table"),
      async () => {
        const t = await pickRelation(tables, row.fk);
        if (t === undefined) return;
        row.fk = t;
        if (t) {
          row.type.setValue(typeName(t.type));
          if (!row.label.value) row.label.value = singular(t.table) + "_id";
        }
        linkButton.setAttribute("aria-pressed", String(!!t));
        linkButton.title = t ? `→ ${t.table}.${t.columns}` : msg("Link to another table");
        preview.refresh();
      },
      "",
      { "aria-pressed": "false" },
    );
    row.el = h(
      "div.col-list",
      {},
      row.label,
      row.type,
      row.v,
      row.z,
      h(
        "span.row.tight.single",
        {},
        tables.length > 0 && linkButton,
        iconButton("cross", msg("Remove column"), () => {
          rows.splice(rows.indexOf(row), 1);
          row.el.remove();
          preview.refresh();
        }),
      ),
      nameHint(row.label),
    );
    rows.push(row);
    body.append(row.el);
  };
  const typeName = (t) =>
    typeList.find((x) => x[0] === t)?.[0] ?? { "timestamp with time zone": "timestamptz" }[t] ?? t;
  const generate = () => {
    const table = pt(checkName(name.value, msg("Table"))),
      filled = rows.filter((s) => s.label.value.trim()),
      hasId = filled.some((s) => s.label.value.trim() === "id");
    const lines = [
      ...(hasId
        ? []
        : [
            `  id ${key.val === "uuid" ? "uuid primary key default gen_random_uuid()" : "bigint generated always as identity primary key"}`,
          ]),
      ...(owner.input.checked
        ? ["  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade"]
        : []),
      ...filled.map((s) => {
        const n = s.label.value.trim(),
          fallback = defaultText(s.type.val, s.v.value);
        return `  ${quoteIdent(n)} ${s.type.val}${n === "id" ? " primary key" : s.z.input.checked ? " not null" : ""}${fallback ? ` default ${fallback}` : ""}${s.fk ? ` references ${pt(s.fk.table)}(${quoteIdent(s.fk.columns)}) on delete ${s.fk.onDelete}` : ""}`;
      }),
      ...(createdAt.input.checked && !filled.some((s) => s.label.value.trim() === "created_at")
        ? ["  created_at timestamptz not null default now()"]
        : []),
    ];
    return [
      `create table ${table} (\n${lines.join(",\n")}\n);`,
      commentInput.value.trim() && `comment on table ${table} is ${sqlLiteral(commentInput.value.trim())};`,
      ...filled.filter((s) => s.fk).map((s) => `create index on ${table} (${quoteIdent(s.label.value.trim())});`),
      owner.input.checked &&
        `create index on ${table} (owner_id);
create policy "own rows" on ${table} for all to authenticated using (owner_id = (select auth.uid())) with check (owner_id = (select auth.uid()));`,
    ]
      .filter(Boolean)
      .join("\n");
  };
  const preview = previewBox(generate);
  name.oninput = () => preview.refresh();
  add();
  add();
  const okay = await dialog(
    msg("New table"),
    [
      h(
        "div.two-col",
        {},
        h("div.stack.tight", {}, field(msg("Name"), name), nameHint(name)),
        field(msg("Description"), commentInput),
      ),
      h(
        "div.stack.tight",
        {},
        h("div.row", {}, h("h3", {}, msg("Columns")), h("span.push", {}, segmentedField(msg("ID type"), key))),
        body,
        h(
          "div.row",
          {},
          button(
            ["plus", msg("Add column")],
            () => {
              add();
              rows.at(-1).label.focus();
            },
            "small outlined",
          ),
        ),
      ),
      owner,
      createdAt,
      realtime,
      h(
        "div.notice.info",
        {},
        icon("shield"),
        msg("Row level security is on from the start: apps see no rows in this table until you add a policy."),
      ),
      preview,
    ],
    {
      cls: "wide",
      primary: msg("Create the table"),
      save: async () => {
        await migrate(c, name.value, generate());
        if (realtime.input.checked)
          await c.api.post("/realtime", {
            table: name.value.trim(),
            enabled: true,
          });
        state.schema.delete(c.ref);
      },
    },
  );
  if (!okay) return null;
  toast(msg("Table created"));
  return name.value.trim();
}
const segmentedField = (label, control) => h("span.row.tight", {}, h("span.mute", {}, label), control);
const ON_DELETE = [
  ["no action", msg("Block: cannot be deleted while rows are linked")],
  ["cascade", msg("Delete linked rows too")],
  ["set null", msg("Clear the link (NULL)")],
];
async function pickRelation(tables, previous) {
  const t = selectBox(
      tables.map((x) => [x.name, x.name]),
      previous?.table,
    ),
    s = selectBox(ON_DELETE, previous?.onDelete ?? "no action");
  let removed = false;
  const result = await dialog(
    msg("Link to another table"),
    [
      field(msg("Table"), t, msg("The column links to the primary key of that table.")),
      field(msg("When the linked row is deleted"), s),
    ],
    {
      primary: msg("Link it"),
      save: () => true,
      alt:
        previous &&
        button(
          msg("Remove link"),
          (b) => {
            removed = true;
            b.closest("dialog").dismiss(true);
          },
          "danger",
        ),
    },
  );
  if (!result) return undefined;
  if (removed) return null;
  const x = tables.find((y) => y.name === t.val);
  return {
    table: x.name,
    columns: x.pk[0],
    type: x.columns.find((y) => y.name === x.pk[0]).type,
    onDelete: s.val,
  };
}

export async function columnDialog(c, t, column) {
  const schema = await c.schema(),
    typeList = types(schema),
    oldType =
      column &&
      (typeList.find(
        (x) =>
          x[0] === column.type ||
          x[1] === column.type ||
          (column.type === "timestamp with time zone" && x[0] === "timestamptz"),
      )?.[0] ??
        column.type);
  if (column && !typeList.some((x) => x[0] === oldType)) typeList.unshift([oldType, oldType, msg("current type")]);
  const name = textInput({
      class: "mono",
      required: true,
      placeholder: "column_name",
      value: column?.name ?? "",
    }),
    type = selectBox(typeList, oldType ?? "text", () => preview.refresh()),
    defaultInput = textInput({
      class: "mono",
      placeholder: msg("0, text, now()"),
      value: column?.default ?? "",
    }),
    requiredBox = checkbox(
      msg("Required"),
      column ? !column.nullable : false,
      column
        ? msg("Cannot be turned on while some rows have no value.")
        : msg("A table with data also needs a default value."),
      () => preview.refresh(),
    ),
    uniqueBox = checkbox(msg("Unique"), column?.unique, msg("No two rows can have the same value."), () =>
      preview.refresh(),
    ),
    commentInput = textInput({ value: column?.comment ?? "", placeholder: msg("optional") });
  const generate = () => {
    const n = checkName(name.value, msg("Column")),
      table = pt(t.name),
      ident = quoteIdent(n),
      fallback = defaultText(type.val, defaultInput.value),
      statements = [];
    if (!column) {
      statements.push(
        `alter table ${table} add column ${ident} ${type.val}${requiredBox.input.checked ? " not null" : ""}${fallback ? ` default ${fallback}` : ""}${uniqueBox.input.checked ? " unique" : ""};`,
      );
      if (commentInput.value.trim())
        statements.push(`comment on column ${table}.${ident} is ${sqlLiteral(commentInput.value.trim())};`);
      return statements.join("\n");
    }
    if (n !== column.name)
      statements.push(`alter table ${table} rename column ${quoteIdent(column.name)} to ${ident};`);
    if (type.val !== oldType)
      statements.push(`alter table ${table} alter column ${ident} type ${type.val} using ${ident}::${type.val};`);
    if (defaultInput.value.trim() !== (column.default ?? ""))
      statements.push(
        `alter table ${table} alter column ${ident} ${fallback ? `set default ${fallback}` : "drop default"};`,
      );
    if (requiredBox.input.checked === column.nullable)
      statements.push(
        `alter table ${table} alter column ${ident} ${requiredBox.input.checked ? "set" : "drop"} not null;`,
      );
    if (uniqueBox.input.checked && !column.unique) statements.push(`alter table ${table} add unique (${ident});`);
    if (commentInput.value.trim() !== (column.comment ?? ""))
      statements.push(
        `comment on column ${table}.${ident} is ${commentInput.value.trim() ? sqlLiteral(commentInput.value.trim()) : "null"};`,
      );
    return statements.join("\n");
  };
  const preview = previewBox(generate);
  name.oninput = defaultInput.oninput = commentInput.oninput = () => preview.refresh();
  if (column?.unique) uniqueBox.hidden = true;
  if (column?.identity || column?.generated) defaultInput.disabled = true;
  if (
    !(await dialog(
      column ? `${t.name}.${column.name}` : msg("Add a column to {0}", t.name),
      [
        field(msg("Name"), name),
        nameHint(name),
        field(msg("Type"), type),
        field(msg("Default value"), defaultInput, msg("Plain text needs no quotes; functions such as now() work too.")),
        requiredBox,
        uniqueBox,
        field(msg("Description"), commentInput),
        preview,
      ],
      {
        primary: column ? msg("Save") : msg("Add"),
        cls: "drawer",
        save: async () => {
          const m = generate();
          if (m) await migrate(c, `${t.name}_${name.value}`, m);
        },
      },
    ))
  )
    return;
  toast(column ? msg("Column updated") : msg("Column added"));
  c.reload();
}
export async function dropColumn(c, t, column) {
  if (
    await confirmDialog(
      msg("Delete column {0}?", column.name),
      msg(
        "The data in the column and the indexes and views that use it are deleted permanently. Taking a backup first is a good idea.",
      ),
      { primary: msg("Delete column"), confirmText: column.name },
    )
  ) {
    await migrate(
      c,
      `${t.name}_${column.name}_drop`,
      `alter table ${pt(t.name)} drop column ${quoteIdent(column.name)};`,
    );
    toast(msg("Column deleted"));
    c.reload();
  }
}

export async function addRelationDialog(c, t) {
  const schema = await c.schema(),
    targets = schema.tables.filter((x) => x.kind === "table" && x.pk.length === 1),
    columnSelect = selectBox(
      t.columns.map((x) => [x.name, x.name, x.type]),
      t.columns.find((x) => !t.pk.includes(x.name))?.name,
    ),
    targetSelect = selectBox(targets.map((x) => [x.name, x.name])),
    onDeleteSelect = selectBox(ON_DELETE, "no action");
  if (!targets.length) throw new Error(msg("No other table has a single primary key column to link to."));
  if (
    await dialog(
      msg("Add relation"),
      [
        field(msg("{0} column", t.name), columnSelect),
        field(msg("Table to link to"), targetSelect),
        field(msg("When the linked row is deleted"), onDeleteSelect),
      ],
      {
        primary: msg("Add"),
        save: async () => {
          const x = targets.find((y) => y.name === targetSelect.val);
          await migrate(
            c,
            `${t.name}_${columnSelect.val}_relation`,
            `alter table ${pt(t.name)} add foreign key (${quoteIdent(columnSelect.val)}) references ${pt(x.name)}(${quoteIdent(x.pk[0])}) on delete ${onDeleteSelect.val};\ncreate index if not exists ${quoteIdent(`${t.name}_${columnSelect.val}_idx`)} on ${pt(t.name)} (${quoteIdent(columnSelect.val)});`,
          );
        },
      },
    )
  ) {
    toast(msg("Relation added"));
    c.reload();
  }
}
export async function addIndexDialog(c, table) {
  const schema = await c.schema(),
    tables = schema.tables.filter((x) => x.kind !== "view"),
    tableSelect = selectBox(
      tables.map((x) => [x.name, x.name]),
      table ?? tables[0]?.name,
      () => columns(),
    ),
    columnList = h("div.stack.tight"),
    kind = selectBox(
      [
        ["btree", msg("Sorted (btree)"), msg("equality, ranges, sorting; right for most cases")],
        ["gin", msg("Lists and JSON (gin)"), msg("text[], jsonb, full text")],
        ["gin_trgm", msg("Text search"), "ilike '%word%'"],
        ["hnsw", msg("Vectors (hnsw)"), msg("AI search")],
      ],
      "btree",
    ),
    uniqueBox = checkbox(msg("Unique"), false);
  const columns = () => {
    columnList.replaceChildren(
      ...tables
        .find((x) => x.name === tableSelect.val)
        .columns.map((x) => Object.assign(checkbox(x.name, false, x.type), { v: x.name })),
    );
  };
  if (!tables.length) return toast(msg("Create a table first"), true);
  columns();
  if (
    await dialog(
      msg("Add index"),
      [
        field(msg("Table"), tableSelect),
        field(msg("Columns"), columnList, msg("Order matters: put the column you filter by most first.")),
        field(msg("Type"), kind),
        uniqueBox,
      ],
      {
        primary: msg("Add"),
        save: async () => {
          const picked = [...columnList.children].filter((x) => x.input.checked).map((x) => quoteIdent(x.v));
          if (!picked.length) throw new Error(msg("Pick at least one column."));
          const using = {
            btree: ["btree", ""],
            gin: ["gin", ""],
            gin_trgm: ["gin", " extensions.gin_trgm_ops"],
            hnsw: ["hnsw", " extensions.vector_cosine_ops"],
          }[kind.val];
          await migrate(
            c,
            `${tableSelect.val}_index`,
            `${kind.val === "gin_trgm" ? "create extension if not exists pg_trgm schema extensions;\n" : ""}create ${uniqueBox.input.checked ? "unique " : ""}index on ${pt(tableSelect.val)} using ${using[0]} (${picked.map((x) => x + using[1]).join(", ")});`,
          );
        },
      },
    )
  ) {
    toast(msg("Index added"));
    c.reload();
  }
}

const TEMPLATES = [
  ["own_rows", msg("Everyone sees and changes their own rows")],
  ["read_all_write_own", msg("Signed-in users read everything, change their own rows")],
  ["authenticated_read", msg("Signed-in users can read")],
  ["authenticated_all", msg("Signed-in users can read and change")],
  ["app_role", msg("One app role can read and change")],
  ["public_read", msg("Anyone can read without signing in")],
  ["public_insert", msg("Anyone can add rows but not read them (contact form)")],
  ["sql", msg("I will write it myself (SQL)")],
];
export async function addPolicyDialog(c, table) {
  const schema = await c.schema(),
    tables = schema.tables.filter((x) => x.kind === "table"),
    tableSelect = selectBox(
      tables.map((x) => [x.name, x.name]),
      table ?? tables[0]?.name,
      () => {
        if (presetSelect.val === "own_rows" && !hasUuid(tableSelect.val)) presetSelect.setValue("authenticated_read");
        change();
      },
    ),
    columnBox = h("div"),
    roleInput = textInput({ placeholder: msg("admin"), oninput: () => change() }),
    roleField = field(msg("App role"), roleInput, msg("The app_metadata.role value of the user")),
    sqlArea = textArea({ class: "mono", rows: 7, "aria-label": "SQL" });
  if (!tables.length) return toast(msg("Create a table first"), true);
  let userColumn,
    changes = 0;
  const hasUuid = (name) => tables.find((x) => x.name === name)?.columns.some((x) => x.type === "uuid"),
    presetSelect = selectBox(TEMPLATES, hasUuid(tableSelect.val) ? "own_rows" : "authenticated_read", () => change()),
    payload = (dry) => ({
      table: tableSelect.val,
      preset: presetSelect.val,
      column: userColumn?.val ?? "",
      value: roleInput.value,
      dry,
    });
  async function change() {
    const mine = ++changes,
      uuidColumns = tables.find((x) => x.name === tableSelect.val).columns.filter((x) => x.type === "uuid"),
      needsColumn = ["own_rows", "read_all_write_own"].includes(presetSelect.val);
    if (columnBox.dataset.t !== tableSelect.val) {
      columnBox.dataset.t = tableSelect.val;
      userColumn = uuidColumns.length
        ? selectBox(
            uuidColumns.map((x) => [x.name, x.name]),
            uuidColumns.find((x) => /user|owner|author|created_by/.test(x.name))?.name ?? uuidColumns[0].name,
            () => change(),
          )
        : null;
      columnBox.replaceChildren(
        userColumn
          ? field(msg("User column"), userColumn, msg("The column that holds the ID of the row's owner"))
          : h("div.notice", {}, msg("This table has no uuid column. Add an owner column first to use this template.")),
      );
    }
    columnBox.hidden = !needsColumn;
    roleField.hidden = presetSelect.val !== "app_role";
    sqlArea.readOnly = presetSelect.val !== "sql";
    if (presetSelect.val === "sql") {
      if (!/create policy/i.test(sqlArea.value) || sqlArea.dataset.k !== "sql")
        sqlArea.value = `create policy "policy name" on ${pt(tableSelect.val)}
  for select to authenticated
  using (true);`;
      sqlArea.dataset.k = "sql";
      return;
    }
    let sql;
    try {
      sql = (await c.api.post("/policies", payload(true))).sql;
    } catch (e) {
      sql = "-- " + e.message;
    }
    if (mine === changes) {
      sqlArea.value = sql;
      sqlArea.dataset.k = "";
    }
  }
  change();
  if (
    await dialog(
      msg("Add a policy"),
      [
        field(msg("Table"), tableSelect),
        field(msg("Who can do what?"), presetSelect),
        columnBox,
        roleField,
        field(msg("SQL to run"), sqlArea),
      ],
      {
        primary: msg("Add"),
        cls: "drawer",
        save: async () => {
          if (presetSelect.val === "sql") await migrate(c, `${tableSelect.val}_policy`, sqlArea.value);
          else await c.api.post("/policies", payload(false));
          state.schema.delete(c.ref);
        },
      },
    )
  ) {
    toast(msg("Policy added"));
    c.reload();
  }
}

export async function enumDialog(c, enumType) {
  const name = textInput({
      class: "mono",
      required: true,
      value: enumType?.name ?? "",
      placeholder: "order_status",
      disabled: !!enumType,
    }),
    valuesInput = textArea({
      rows: 7,
      placeholder: msg("pending\napproved\ncancelled"),
      value: "",
    });
  if (
    await dialog(
      enumType ? msg("Add to {0}", enumType.name) : msg("New list of values"),
      [
        !enumType && field(msg("Name"), name),
        enumType && h("p.mute", {}, msg("Current values: {0}", enumType.values.join(", "))),
        field(
          enumType ? msg("New values") : msg("Values"),
          valuesInput,
          msg("One value per line. A value cannot be deleted once added, only renamed."),
        ),
      ],
      {
        primary: enumType ? msg("Add") : msg("Create"),
        save: () => {
          const values = [
            ...new Set(
              valuesInput.value
                .split("\n")
                .map((x) => x.trim())
                .filter(Boolean),
            ),
          ];
          if (!values.length) throw new Error(msg("Enter at least one value."));
          return migrate(
            c,
            name.value + "_enum",
            enumType
              ? values
                  .map((x) => `alter type ${pt(enumType.name)} add value if not exists ${sqlLiteral(x)};`)
                  .join("\n")
              : `create type ${pt(checkName(name.value, msg("List")))} as enum (${values.map(sqlLiteral).join(", ")});`,
          );
        },
      },
    )
  ) {
    toast(msg("Saved"));
    c.reload();
  }
}

export async function renameTable(c, t) {
  const name = textInput({ class: "mono", value: t.name, required: true });
  if (
    await dialog(
      msg("Rename table"),
      [
        h("div.notice", {}, icon("warning"), msg("Apps that use the table by its old name will stop working.")),
        field(msg("New name"), name),
      ],
      {
        save: () =>
          migrate(
            c,
            t.name + "_rename",
            `alter table ${pt(t.name)} rename to ${quoteIdent(checkName(name.value, msg("Table")))};`,
          ),
      },
    )
  ) {
    toast(msg("Renamed"));
    return name.value.trim();
  }
}
export async function truncateTable(c, t) {
  if (
    await confirmDialog(
      msg("Empty {0}?", t.name),
      msg(
        "All rows in the table are deleted permanently; the table and its policies stay. Taking a backup first is a good idea.",
      ),
      { primary: msg("Empty it"), confirmText: t.name },
    )
  ) {
    await migrate(c, t.name + "_truncate", `truncate table ${pt(t.name)} restart identity;`);
    toast(msg("Table emptied"));
    return true;
  }
}
export async function dropTable(c, t) {
  const isView = t.kind !== "table";
  if (
    await confirmDialog(
      msg("Delete {0}?", t.name),
      isView
        ? msg("The view is deleted; the data stays in the underlying tables.")
        : msg("The table and all of its rows are deleted permanently. Taking a backup first is a good idea."),
      {
        primary: isView ? msg("Delete view") : msg("Delete table"),
        confirmText: t.name,
      },
    )
  ) {
    await migrate(
      c,
      t.name + "_drop",
      `drop ${{ table: "table", view: "view", matview: "materialized view" }[t.kind]} ${pt(t.name)};`,
    );
    toast(msg("Deleted"));
    return true;
  }
}

/** SQL that creates the table: to share it or hand it to an agent. */
export function tableSql(t) {
  if (t.kind !== "table")
    return `create ${t.kind === "view" ? "view" : "materialized view"} ${pt(t.name)} as\n${t.definition ?? ""}`;
  const lines = t.columns.map(
    (col) =>
      `  ${quoteIdent(col.name)} ${col.type}${col.identity ? " generated always as identity" : col.generated ? ` generated always as (${col.default}) stored` : col.default ? ` default ${col.default}` : ""}${!col.nullable && !col.identity ? " not null" : ""}`,
  );
  if (t.pk.length) lines.push(`  primary key (${t.pk.map(quoteIdent).join(", ")})`);
  for (const k of t.constraints) lines.push(`  constraint ${quoteIdent(k.name)} ${k.def}`);
  return [
    `create table ${pt(t.name)} (\n${lines.join(",\n")}\n);`,
    t.rls && `alter table ${pt(t.name)} enable row level security;`,
    ...t.indexes.filter((i) => !i.primary && !t.constraints.some((k) => k.name === i.name)).map((i) => i.def + ";"),
    ...t.policies.map(
      (p) =>
        `create policy ${quoteIdent(p.name)} on ${pt(t.name)}${p.permissive === "PERMISSIVE" ? "" : " as restrictive"} for ${p.cmd.toLowerCase()} to ${[].concat(p.roles).join(", ").replace(/[{}]/g, "")}${p.using ? ` using (${p.using})` : ""}${p.check ? ` with check (${p.check})` : ""};`,
    ),
    ...t.triggers.map((g) => g.def + ";"),
    t.comment && `comment on table ${pt(t.name)} is ${sqlLiteral(t.comment)};`,
  ]
    .filter(Boolean)
    .join("\n");
}
