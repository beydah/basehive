// What the server derives from the structure of a project: advice, the difference to another project and TypeScript types.
// The same rules as in advisor.sql, diff.go and types.go of the server.
import { quoteIdent } from "./demo-values.js";
import { indexColumns } from "./demo-schema.js";

const LEVELS = ["critical", "warning", "info"];
export function advisor(p) {
  const found = [],
    add = (level, kind, code, object, message, fix = null) => found.push({ level, kind, code, object, message, fix });
  for (const t of p.schema.tables) {
    const name = quoteIdent(t.name);
    if (t.kind !== "table") {
      if (p.openViews.has(t.name))
        add(
          "warning",
          "security",
          "view_bypasses_policies",
          t.name,
          "The view reads with the rights of its owner and bypasses row level security.",
          `alter view public.${name} set (security_invoker = true);`,
        );
      continue;
    }
    if (!t.rls)
      add(
        "critical",
        "security",
        "rls_off",
        t.name,
        "Row level security is off: anyone with an API key can access every row of the table.",
        `alter table public.${name} enable row level security;`,
      );
    else if (!t.policies.length)
      add(
        "info",
        "security",
        "no_policies",
        t.name,
        "Row level security is on but there are no policies: only the secret key and the panel can see the table.",
      );
    for (const x of t.policies)
      if (x.cmd !== "SELECT" && (x.check ?? x.using) === "true" && x.roles.some((y) => y === "anon" || y === "public"))
        add(
          "warning",
          "security",
          "write_open_to_all",
          `${t.name} / ${x.name}`,
          `This policy allows writes without any condition (${x.roles.join(", ")}).`,
        );
    if (t.bytes - t.indexes.reduce((a, x) => a + x.bytes, 0) > 65536)
      for (const f of t.fks)
        if (!t.indexes.some((x) => f.columns.every((c, i) => indexColumns(x)[i] === c) && !/ WHERE /.test(x.def)))
          add(
            "warning",
            "performance",
            "relation_without_index",
            `${t.name} / ${f.name}`,
            "The foreign key column has no index; deletes and joins get slower.",
            `create index on public.${name} (${f.columns.map(quoteIdent).join(", ")});`,
          );
    t.indexes.forEach((a, i) => {
      for (const b of t.indexes.slice(i + 1)) {
        const [x, y] = [a, b].map((z) => z.def.replace(/^.*? USING /, ""));
        if (x !== y) continue;
        const [extra, kept] = a.unique ? [b, a] : [a, b];
        add(
          "warning",
          "performance",
          "duplicate_index",
          `${kept.name} = ${extra.name}`,
          "Two indexes do the same work; one is not needed.",
          `drop index public.${quoteIdent(extra.name)};`,
        );
      }
    });
  }
  const key = (x) => [LEVELS.indexOf(x.level), x.kind, x.code, x.object].join("\n");
  return found.sort((a, b) => (key(a) < key(b) ? -1 : 1));
}

// ---- difference to another project ----
/** Every object of a structure as [kind, name] -> definition. */
function flatten({ tables, functions, enums }) {
  const out = new Map(),
    add = (kind, name, text) => out.set(`${kind}\n${name}`, text ?? "");
  for (const t of tables) {
    if (t.kind === "table") add("table", t.name, `row level security ${t.rls ? "on" : "off"}`);
    else add("view", t.name, t.definition?.trim());
    for (const c of t.columns)
      add(
        "column",
        `${t.name}.${c.name}`,
        c.type +
          (c.nullable ? "" : " not null") +
          (c.generated ? ` generated (${c.default ?? ""})` : c.default !== null ? ` default ${c.default}` : "") +
          (c.identity ? " identity" : ""),
      );
    for (const x of t.indexes) add("index", x.name, x.def);
    for (const x of t.constraints) add("constraint", `${t.name}.${x.name}`, x.def);
    for (const x of t.triggers) add("trigger", `${t.name}.${x.name}`, x.def);
    for (const x of t.policies)
      add(
        "policy",
        `${t.name}.${x.name}`,
        `${x.permissive} ${x.cmd} ${[...x.roles].sort().join(", ")}\nusing: ${x.using ?? ""}\ncheck: ${x.check ?? ""}`.trim(),
      );
  }
  for (const f of functions) add("function", `${f.name}(${f.identity})`, f.def);
  for (const e of enums) add("enum", e.name, e.values.join(", "));
  return out;
}
const KINDS = ["table", "view", "column", "constraint", "index", "policy", "trigger", "function", "enum"];
export function difference(p, other) {
  const [here, there] = [flatten(p.schema), flatten(other.schema)],
    items = [];
  for (const id of new Set([...here.keys(), ...there.keys()])) {
    const [a, b] = [here.get(id), there.get(id)],
      [kind, name] = id.split("\n");
    if (a === b) continue;
    const change = b === undefined ? "added" : a === undefined ? "removed" : "changed";
    items.push({ kind, name, change, ...(a && { here: a }), ...(b && { there: b }) });
  }
  const whole = new Map(
      items.filter((x) => /table|view/.test(x.kind) && x.change !== "changed").map((x) => [x.name, x.change]),
    ),
    // the parts of a missing table say nothing new
    shown = items.filter(
      (x) => x.kind === "function" || whole.get(x.name.split(/\.(.*)/s, 1)[0]) !== x.change || !x.name.includes("."),
    );
  shown.sort((a, b) => KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind) || (a.name < b.name ? -1 : 1));
  const migrations = (x) => [...x.get["/migrations"]].reverse(),
    missing = (x, y) =>
      migrations(x)
        .filter((m) => !y.get["/migrations"].some((n) => n.name === m.name))
        .map(({ name, sql, applied_at }) => ({ name, sql, applied_at }));
  return {
    items: shown,
    pending_migrations: missing(p, other),
    incoming_migrations: missing(other, p),
    conflicts: migrations(p)
      .filter((m) => other.get["/migrations"].some((n) => n.name === m.name && n.sql !== m.sql))
      .map((m) => m.name),
  };
}

// ---- TypeScript types ----
const text = JSON.stringify,
  keyOf = (x) => (/^[A-Za-z_$][\w$]*$/.test(x) ? x : text(x)),
  union = (list, separator = " | ") => list.map((x) => text(x)).join(separator);
const SIMPLE = {
  boolean: "boolean",
  json: "Json",
  jsonb: "Json",
  void: "undefined",
  record: "Record<string, unknown>",
};
function typeOf(type, enums) {
  const array = type.endsWith("[]"),
    base = type
      .replace(/\[\]$/, "")
      .replace(/\(.*\)/, "")
      .trim(),
    name = base.replaceAll('"', ""),
    out = /^(smallint|integer|bigint|real|double precision|numeric)$/.test(base)
      ? "number"
      : (SIMPLE[base] ??
        (enums.some((x) => x.name === name) ? `Database["public"]["Enums"][${text(name)}]` : "string"));
  return array ? (out.includes(" ") ? `(${out})[]` : `${out}[]`) : out;
}
export function typescript({ tables, functions, enums }) {
  const lines = [],
    add = (depth, line) => lines.push("  ".repeat(depth) + line),
    type = (x) => typeOf(x, enums),
    none = "[_ in never]: never";
  for (const [title, list, kinds] of [
    ["Tables", tables.filter((t) => t.kind === "table"), ["Row", "Insert", "Update"]],
    ["Views", tables.filter((t) => t.kind !== "table"), ["Row"]],
  ]) {
    add(2, `${title}: {`);
    for (const t of list) {
      add(3, `${keyOf(t.name)}: {`);
      for (const kind of kinds) {
        add(4, `${kind}: {`);
        for (const c of t.columns) {
          const free = kind === "Update" || (kind === "Insert" && (c.nullable || c.default !== null || c.identity)),
            never = kind !== "Row" && c.generated,
            value = type(c.type) + (c.nullable || title === "Views" ? " | null" : "");
          add(5, `${keyOf(c.name)}${free || never ? "?" : ""}: ${never ? "never" : value}`);
        }
        add(4, "}");
      }
      const relations = t.fks
        .filter((f) => f.schema === "public")
        .map((f) => {
          const one =
            f.columns.join() === t.pk.join() ||
            (f.columns.length === 1 && t.columns.some((c) => c.name === f.columns[0] && c.unique));
          return `{ foreignKeyName: ${text(f.name)}; columns: [${union(f.columns, ", ")}]; isOneToOne: ${one}; referencedRelation: ${text(f.table)}; referencedColumns: [${union(f.to, ", ")}] },`;
        });
      if (relations.length) {
        add(4, "Relationships: [");
        for (const x of relations) add(5, x);
        add(4, "]");
      } else add(4, "Relationships: []");
      add(3, "}");
    }
    if (!list.length) add(3, none);
    add(2, "}");
  }
  add(2, "Functions: {");
  const callable = functions.filter((f, i) => !f.trigger && functions.findIndex((x) => x.name === f.name) === i);
  for (const f of callable) {
    const part = (a, i) =>
        `${keyOf(a.name || `arg${i + 1}`)}${a.optional && a.mode !== "t" ? "?" : ""}: ${type(a.type)}`,
      input = f.params.map(part).filter((_, i) => "ivb".includes(f.params[i].mode)),
      output = f.params.map(part).filter((_, i) => !"iv".includes(f.params[i].mode)),
      returns = f.returns_table
        ? `Database["public"]["Tables"][${text(f.returns_table)}]["Row"]`
        : output.length
          ? `{ ${output.join("; ")} }`
          : type(f.returns.replace(/^SETOF /, ""));
    add(
      3,
      `${keyOf(f.name)}: { Args: ${input.length ? `{ ${input.join("; ")} }` : "Record<PropertyKey, never>"}; Returns: ${returns}${f.set ? "[]" : ""} }`,
    );
  }
  if (!callable.length) add(3, none);
  add(2, "}");
  add(2, "Enums: {");
  for (const x of enums) add(3, `${keyOf(x.name)}: ${union(x.values)}`);
  if (!enums.length) add(3, none);
  add(2, "}");
  add(2, "CompositeTypes: {");
  add(3, none);
  add(2, "}");
  const table = 'Database["public"]["Tables"]';
  return `// Generated by BaseHive; do not edit.
export type Json = string | number | boolean | null | { [key: string]: Json | undefined } | Json[]

export type Database = {
  public: {
${lines.join("\n")}
  }
}

export type Tables<T extends keyof ${table}> = ${table}[T]["Row"]
export type TablesInsert<T extends keyof ${table}> = ${table}[T]["Insert"]
export type TablesUpdate<T extends keyof ${table}> = ${table}[T]["Update"]
export type Enums<T extends keyof Database["public"]["Enums"]> = Database["public"]["Enums"][T]
`;
}
