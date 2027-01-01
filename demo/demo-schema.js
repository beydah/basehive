// Structure changes in the memory of the browser demo. Understands the SQL that the dialogs of the panel, its templates and
// the sample migrations contain, and nothing else: run() throws Unsupported for everything it does not know.
import { computed, convert, defaultValue, isNumber, now, pg, plainText, quoteIdent, sqlText } from "./demo-values.js";

export class Unsupported extends Error {}

// ---- reading SQL ----
const TOKEN =
  /(\s+|--[^\n]*)|\$(\w*)\$[^]*?\$\2\$|'(?:[^']|'')*'|"(?:[^"]|"")+"|[\p{L}_][\p{L}\p{N}_$]*|\d+(?:\.\d+)?|::|<>|<=|>=|!=|->>|->|&&|[^]/uy;
/** The statements of a text, each as a list of tokens [text, start, end]. */
function split(sql) {
  const out = [[]];
  TOKEN.lastIndex = 0;
  for (let m; TOKEN.lastIndex < sql.length && (m = TOKEN.exec(sql));) {
    if (m[0] === ";") out.push([]);
    else if (!m[1]) out.at(-1).push([m[0], m.index, TOKEN.lastIndex]);
  }
  return out.filter((x) => x.length);
}
const unquoted = (x) => x.slice(1, -1).replaceAll("''", "'");
/** Reads one statement from left to right. */
class Reader {
  constructor(sql, tokens) {
    Object.assign(this, { sql, tokens, at: 0 });
  }
  get next() {
    return this.tokens[this.at]?.[0].toLowerCase() ?? "";
  }
  /** Skips these words if they come next. */
  take(words) {
    const list = words.split(" ");
    if (!list.every((x, i) => this.tokens[this.at + i]?.[0].toLowerCase() === x)) return false;
    this.at += list.length;
    return true;
  }
  need(words) {
    if (!this.take(words)) throw new Unsupported(`expected ${words}, found ${this.next}`);
  }
  name() {
    const x = this.tokens[this.at++]?.[0] ?? "";
    if (x[0] === '"') return x.slice(1, -1).replaceAll('""', '"');
    if (!/^[\p{L}_]/u.test(x)) throw new Unsupported(`expected a name, found ${x}`);
    return x.toLowerCase();
  }
  /** A name with or without a schema: [schema, name]. */
  qualified() {
    const x = this.name();
    return this.take(".") ? [x, this.name()] : ["public", x];
  }
  publicName() {
    const [schema, name] = this.qualified();
    if (schema !== "public") throw new Unsupported(`schema ${schema}`);
    return name;
  }
  string() {
    const x = this.tokens[this.at++]?.[0] ?? "";
    if (x[0] !== "'") throw new Unsupported(`expected a text, found ${x}`);
    return unquoted(x);
  }
  /** The text up to one of these words outside of brackets, or to the end. */
  until(stop) {
    const from = this.at;
    for (let depth = 0; this.at < this.tokens.length; this.at++) {
      const x = this.next;
      if (!depth && this.at > from && (stop.includes(x) || x === ")")) break;
      depth += { "(": 1, "[": 1, ")": -1, "]": -1 }[x] ?? 0;
    }
    return this.sql.slice(this.tokens[from]?.[1], this.tokens[this.at - 1]?.[2]);
  }
  /** The text inside the brackets that come next. */
  group() {
    if (this.next !== "(") throw new Unsupported(`expected a bracket, found ${this.next}`);
    const from = this.at;
    for (let depth = 0; this.at < this.tokens.length;) {
      depth += { "(": 1, ")": -1 }[this.next] ?? 0;
      this.at++;
      if (!depth) return this.sql.slice(this.tokens[from][2], this.tokens[this.at - 1][1]).trim();
    }
    throw new Unsupported("open bracket");
  }
  /** A list in brackets, as text. */
  parts() {
    const text = this.group(),
      inner = new Reader(text, split(text)[0] ?? []),
      out = [];
    while (inner.next) {
      out.push(inner.until([","]));
      inner.take(",");
    }
    return out;
  }
  names() {
    return this.parts().map((x) => new Reader(x, split(x)[0]).name());
  }
  /** The values of a bracket as they are written: texts, numbers, yes or no, null. */
  values() {
    return this.parts().map((x) => {
      if (/^'(?:[^']|'')*'$/.test(x)) return unquoted(x);
      if (/^-?\d+(\.\d+)?$/.test(x) || /^(true|false)$/i.test(x)) return x;
      if (/^null$/i.test(x)) return null;
      if (/^now\(\)$/i.test(x)) return now();
      throw new Unsupported(`value ${x}`);
    });
  }
  rest() {
    this.at = this.tokens.length;
  }
}

// ---- types and expressions, in the words Postgres uses for them ----
const TYPES = {
  int8: "bigint",
  int: "integer",
  int4: "integer",
  int2: "smallint",
  decimal: "numeric",
  float8: "double precision",
  float4: "real",
  bool: "boolean",
  timestamptz: "timestamp with time zone",
  timestamp: "timestamp without time zone",
  time: "time without time zone",
  timetz: "time with time zone",
  varchar: "character varying",
};
const SHORT = Object.fromEntries(
  Object.entries({ ...TYPES, int: null, decimal: null }).map(([short, name]) => [name, short]),
);
const KNOWN =
  /^(text|bigint|integer|smallint|numeric|double precision|real|boolean|date|uuid|jsonb?|bytea|interval|inet|tsvector)$/;
/** Reads a type: what schema.tables[].columns[] says about it. */
function typeOf(c, p) {
  let name;
  for (const x of ["double precision", "character varying", "timestamp with time zone"]) if (c.take(x)) name = x;
  const [schema, short] = name ? [] : c.qualified(),
    list = !name && schema === "public" && p.schema.enums.find((x) => x.name === short);
  name ??= TYPES[short] ?? short;
  if (!list && !KNOWN.test(name) && !(name in SHORT) && short !== "vector")
    throw pg("42704", `type "${schema === "public" ? name : `${schema}.${name}`}" does not exist`);
  const size = c.next === "(" ? `(${c.group().replace(/\s+/g, "")})` : "",
    array = c.take("[ ]"),
    udt = list ? name : (SHORT[name] ?? name);
  return {
    type: (short === "vector" ? "extensions." : "") + (list ? quoteIdent(name) : name) + size + (array ? "[]" : ""),
    udt: array ? "_" + udt : udt,
    array,
    enum: list ? [...list.values] : null,
    enum_name: list ? list.name : null,
  };
}
const baseType = (c) => c.type.replace(/\(.*?\)/, "");
/** A default the way Postgres shows it: 'new' -> 'new'::text. Fails if it does not fit the type. */
function defaultOf(text, c) {
  if (/^null$/i.test(text)) return null;
  const quoted = text.match(/^'(?:[^']|'')*'/)?.[0];
  if (quoted) {
    if (!c.array && !/^json/.test(c.type)) convert(c, unquoted(quoted));
    return `${quoted}::${baseType(c)}`;
  }
  if (/^-?[\d.]+$/.test(text) || /^(true|false)$/i.test(text)) {
    const yesNo = !/\d/.test(text);
    if (yesNo ? c.type !== "boolean" : !isNumber(c) && c.type !== "text")
      throw pg(
        "42804",
        `column "${c.name}" is of type ${c.type} but default expression is of type ${yesNo ? "boolean" : /\./.test(text) ? "numeric" : "integer"}`,
      );
    if (!yesNo) convert(c, text);
    return text[0] === "-" ? `'${text}'::integer` : text.toLowerCase();
  }
  if (/^current_(date|timestamp)$/i.test(text)) return text.toUpperCase();
  if (!/^(now|gen_random_uuid|auth\.uid)\(\)$/i.test(text)) throw new Unsupported(`default ${text}`);
  return text.toLowerCase();
}
const UID = "( SELECT auth.uid() AS uid)",
  ROLE = /^\(select auth\.jwt\(\)\) -> 'app_metadata' ->> 'role' = ('(?:[^']|'')*')$/i;
/** A condition the way Postgres shows it, for the shapes that the templates of the panel use; others stay as they are. */
function condition(text, t) {
  const s = text.replace(/\s+/g, " ").trim(),
    role = s.match(ROLE)?.[1];
  if (/^\w+$/.test(s)) return s;
  if (role) return `(((( SELECT auth.jwt() AS jwt) -> 'app_metadata'::text) ->> 'role'::text) = ${role}::text)`;
  const compare = (x) => {
    const [, left, operator, right] = x.match(/^(length\(\w+\)|\w+) (<=|>=|<>|<|>|=) (.+)$/) ?? [],
      c = t.columns.find((y) => y.name === left);
    if (!left) return null;
    if (/^\(select auth\.uid\(\)\)$/i.test(right)) return `(${left} = ${UID})`;
    if (/^-?\d+(\.\d+)?$/.test(right))
      return `(${left} ${operator} ${/^numeric/.test(c?.type) ? `(${right})::numeric` : right})`;
    if (/^'[^']*'$/.test(right) && c) return `(${left} ${operator} ${right}::${baseType(c)})`;
    return /^\w+$/.test(right) ? `(${left} ${operator} ${right})` : null;
  };
  const between = s.match(/^(length\(\w+\)|\w+) between (-?\d+) and (-?\d+)$/i),
    list = (between ? [`${between[1]} >= ${between[2]}`, `${between[1]} <= ${between[3]}`] : s.split(/ and /i)).map(
      compare,
    );
  if (list.some((x) => !x)) return `(${s})`;
  return list.length > 1 ? `(${list.join(" AND ")})` : list[0];
}

// ---- finding things ----
const relation = (p, name) =>
    p.schema.tables.some((t) => t.name === name) || p.schema.tables.some((t) => t.indexes.some((i) => i.name === name)),
  columnOf = (t, name) => {
    const c = t.columns.find((x) => x.name === name);
    if (!c) throw pg("42703", `column "${name}" of relation "${t.name}" does not exist`);
    return c;
  };
function tableOf(p, name) {
  const t = p.schema.tables.find((x) => x.name === name);
  if (!t) throw pg("42P01", `relation "public.${name}" does not exist`);
  return t;
}
function freeName(p, wanted, t) {
  const taken = (x) => relation(p, x) || t?.constraints.some((y) => y.name === x);
  let name = wanted.slice(0, 60);
  for (let n = 1; taken(name); n++) name = wanted.slice(0, 60) + n;
  return name;
}
const word = (x) => new RegExp(`(?<![\\w"])${quoteIdent(x).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w"])`, "g"),
  mentions = (text, x) => word(x).test(text ?? "");
/** The columns of an index, without order and operator class. */
export const indexColumns = (i) =>
  (i.def.match(/ USING \w+ \((.*?)\)(?: WHERE |$)/)?.[1] ?? "")
    .split(", ")
    .map((x) => x.match(/^(?:"((?:[^"]|"")+)"|(\w+))(?= |$)/))
    .map((m) => m?.[1]?.replaceAll('""', '"') ?? m?.[2] ?? "");
/** Unique indexes without a condition, as [name, columns]. */
export const uniques = (t) =>
  t.indexes.filter((i) => i.unique && !/ WHERE /.test(i.def)).map((i) => [i.name, indexColumns(i)]);
function dependents(what, list) {
  if (list.length)
    throw pg(
      "2BP01",
      `cannot drop ${what} because other objects depend on it`,
      list.map((x) => `${x} depends on ${what}`).join("\n"),
      "Use DROP ... CASCADE to drop the dependent objects too.",
    );
}

// ---- parts of a table ----
function addIndex(p, t, { name, columns, names, method = "btree", unique = false, primary = false, where = "" }) {
  const def = `CREATE ${unique ? "UNIQUE " : ""}INDEX ${quoteIdent(name)} ON public.${quoteIdent(t.name)} USING ${method} (${columns ?? names.map(quoteIdent).join(", ")})${where && ` WHERE ${where}`}`;
  if (unique && !where) {
    const seen = new Set();
    for (const r of p.rows[t.name]) {
      const key = names.map((x) => r[x]);
      if (key.includes(null)) continue;
      if (seen.has(key.map(plainText).join("\n")))
        throw pg(
          "23505",
          `could not create unique index "${name}"`,
          `Key (${names.join(", ")})=(${key.join(", ")}) is duplicated.`,
        );
      seen.add(key.map(plainText).join("\n"));
    }
  }
  t.indexes.push({ name, def, bytes: p.rows[t.name].length ? 16384 : 8192, scans: 0, unique, primary, valid: true });
}
function requireValues(p, t, c) {
  if (p.rows[t.name].some((r) => r[c.name] === null))
    throw pg("23502", `column "${c.name}" of relation "${t.name}" contains null values`);
  c.nullable = false;
}
function primaryKey(p, t, names, name = freeName(p, t.name + "_pkey")) {
  if (t.pk.length) throw pg("42P16", `multiple primary keys for table "${t.name}" are not allowed`);
  for (const x of names) requireValues(p, t, columnOf(t, x));
  t.pk = names;
  addIndex(p, t, { name, names, unique: true, primary: true });
}
function unique(p, t, names, name = freeName(p, `${t.name}_${names.join("_")}_key`)) {
  for (const x of names) columnOf(t, x);
  addIndex(p, t, { name, names, unique: true });
  t.constraints.push({ name, type: "u", def: `UNIQUE (${names.map(quoteIdent).join(", ")})` });
}
function check(p, t, text, column, name) {
  const used = t.columns.filter((c) => mentions(text, c.name)),
    base = column ?? (used.length === 1 ? used[0].name : null);
  name ??= freeName(p, [t.name, base, "check"].filter(Boolean).join("_"), t);
  t.constraints.push({ name, type: "c", def: `CHECK (${condition(text, t)})` });
}
const family = (c) => (isNumber(c) ? "number" : /^(text|character)/.test(c.type) ? "text" : c.type);
/** Reads "references ..." and returns the function that adds the relation. */
function reference(c, p, t, names, name) {
  const [schema, target] = c.qualified(),
    columns = c.next === "(" ? c.names() : null,
    actions = { delete: "NO ACTION", update: "NO ACTION" };
  while (c.take("on")) {
    const event = c.name();
    actions[event] = ["cascade", "restrict", "set null", "set default", "no action"]
      .find((x) => c.take(x))
      ?.toUpperCase();
    if (!actions[event]) throw new Unsupported("action of a relation");
  }
  return () => {
    const people = schema === "auth" && target === "users",
      there = people ? null : tableOf(p, target),
      to = columns ?? there?.pk ?? ["id"],
      column = columnOf(t, names[0]),
      toColumn = people ? { name: "id", type: "uuid" } : columnOf(there, to[0]);
    name ??= freeName(p, `${t.name}_${names.join("_")}_fkey`, t);
    if (!people && !uniques(there).some(([, x]) => x.join() === to.join()))
      throw pg("42830", `there is no unique constraint matching given keys for referenced table "${target}"`);
    if (family(column) !== family(toColumn))
      throw pg(
        "42804",
        `foreign key constraint "${name}" cannot be implemented`,
        `Key columns "${names[0]}" and "${to[0]}" are of incompatible types: ${column.type} and ${toColumn.type}.`,
      );
    const known = new Set((people ? p.users : p.rows[target]).map((r) => String(r[to[0]]))),
      lost = p.rows[t.name].find((r) => r[names[0]] !== null && !known.has(String(r[names[0]])));
    if (lost)
      throw pg(
        "23503",
        `insert or update on table "${t.name}" violates foreign key constraint "${name}"`,
        `Key (${names[0]})=(${lost[names[0]]}) is not present in table "${target}".`,
      );
    t.fks.push({
      name,
      columns: names,
      schema,
      table: target,
      to,
      on_delete: actions.delete,
      on_update: actions.update,
    });
    const list = (x) => x.map(quoteIdent).join(", "),
      suffix = Object.entries(actions).filter(([, x]) => x !== "NO ACTION");
    t.constraints.push({
      name,
      type: "f",
      def: `FOREIGN KEY (${list(names)}) REFERENCES ${people ? "auth." : ""}${quoteIdent(target)}(${list(to)})${suffix.map(([k, x]) => ` ON ${k.toUpperCase()} ${x}`).join("")}`,
    });
  };
}
/** Reads a rule for the whole table; false if a column comes next. */
function tableRule(c, p, t) {
  const name = c.take("constraint") ? c.name() : undefined;
  if (c.take("primary key")) primaryKey(p, t, c.names(), name);
  else if (c.take("unique")) unique(p, t, c.names(), name);
  else if (c.take("check")) check(p, t, c.group(), null, name);
  else if (c.take("foreign key")) {
    const names = c.names();
    c.need("references");
    reference(c, p, t, names, name)();
  } else if (c.take("exclude using")) {
    const def = `EXCLUDE USING ${c.name()} (${c.group()})${c.take("where") ? ` WHERE (${condition(c.group(), t)})` : ""}`;
    t.constraints.push({ name: name ?? freeName(p, t.name + "_excl"), type: "x", def });
  } else if (name) throw new Unsupported(`constraint ${c.next}`);
  else return false;
  return true;
}
const AFTER_DEFAULT = ["not", "null", "primary", "unique", "references", "check", "constraint", ","];
/** Reads a column and adds it; existing rows get its default. */
function column(c, p, t) {
  const x = {
    name: c.name(),
    ...typeOf(c, p),
    nullable: true,
    default: null,
    identity: false,
    generated: false,
    comment: null,
    unique: false,
  };
  if (t.columns.some((y) => y.name === x.name))
    throw pg("42701", `column "${x.name}" of relation "${t.name}" already exists`);
  const rules = [];
  let name;
  while (![",", ")", ""].includes(c.next)) {
    const own = name;
    name = undefined;
    if (c.take("not null")) rules.push(() => requireValues(p, t, x));
    else if (c.take("primary key")) rules.push(() => primaryKey(p, t, [x.name], own));
    else if (c.take("unique")) rules.push(() => unique(p, t, [x.name], own));
    else if (c.take("default")) x.default = defaultOf(c.until(AFTER_DEFAULT), x);
    else if (c.take("references")) rules.push(reference(c, p, t, [x.name], own));
    else if (c.take("check")) {
      const text = c.group();
      rules.push(() => check(p, t, text, x.name, own));
    } else if (c.take("generated always as identity") || c.take("generated by default as identity")) {
      x.identity = true;
      x.nullable = false;
    } else if (c.take("generated always as")) {
      const text = c.group();
      if (x.type !== "tsvector" && !/^\w+( \* \w+)+$/.test(text)) throw new Unsupported(`generated as ${text}`);
      x.default = `(${text})`;
      x.generated = true;
      c.need("stored");
    } else if (c.take("constraint")) name = c.name();
    else if (!c.take("null")) throw new Unsupported(`column ${x.name}: ${c.next}`);
  }
  t.columns.push(x);
  p.rows[t.name] = p.rows[t.name].map((r, i) => ({
    ...r,
    [x.name]: x.identity ? i + 1 : x.generated ? computed(t, x, r) : defaultValue(x),
  }));
  for (const f of rules) f();
}

// ---- tables ----
function createTable(c, p) {
  const again = c.take("if not exists"),
    name = c.publicName();
  if (relation(p, name)) {
    if (again) return c.rest();
    throw pg("42P07", `relation "${name}" already exists`);
  }
  const t = {
    name,
    kind: "table",
    rls: true, // the server turns it on for every new table
    comment: null,
    rows: 0,
    rows_about: false,
    bytes: 0,
    dead: 0,
    seq_scans: 0,
    vacuumed_at: null,
    definition: null,
    realtime: false,
    columns: [],
    pk: [],
    fks: [],
    indexes: [],
    constraints: [],
    policies: [],
    triggers: [],
  };
  p.schema.tables.push(t);
  p.rows[name] = [];
  c.need("(");
  do tableRule(c, p, t) || column(c, p, t);
  while (c.take(","));
  c.need(")");
}
const DROP = { table: "table", view: "view", "materialized view": "matview" };
function dropTable(c, p, kind) {
  const maybe = c.take("if exists"),
    name = c.publicName(),
    t = p.schema.tables.find((x) => x.name === name);
  if (!t && maybe) return c.rest();
  if (t?.kind !== DROP[kind]) throw pg("42P01", `${kind} "${name}" does not exist`);
  const others = p.schema.tables.filter((x) => x !== t),
    points = (f) => f.schema === "public" && f.table === name,
    views = others.filter((x) => x.kind !== "table" && mentions(x.definition, name));
  if (c.take("cascade")) {
    for (const x of others) {
      const gone = x.fks.filter(points).map((f) => f.name);
      x.fks = x.fks.filter((f) => !points(f));
      x.constraints = x.constraints.filter((k) => !gone.includes(k.name));
    }
    p.schema.tables = p.schema.tables.filter((x) => !views.includes(x));
  } else {
    dependents(`${kind} ${name}`, [
      ...others.flatMap((x) => x.fks.filter(points).map((f) => `constraint ${f.name} on table ${x.name}`)),
      ...views.map((x) => `view ${x.name}`),
    ]);
  }
  p.schema.tables = p.schema.tables.filter((x) => x !== t);
  for (const k of ["rows", "visible", "next"]) delete p[k][name];
}
function renameTable(p, t, name) {
  if (relation(p, name)) throw pg("42P07", `relation "${name}" already exists`);
  const old = t.name,
    swap = (x) => x?.replace(word(old), quoteIdent(name)) ?? null;
  t.name = name;
  for (const k of ["rows", "visible", "next"])
    if (old in p[k]) {
      p[k][name] = p[k][old];
      delete p[k][old];
    }
  for (const x of p.schema.tables) {
    for (const f of x.fks) if (f.schema === "public" && f.table === old) f.table = name;
    for (const k of x.constraints) k.def = k.def.replace(/ REFERENCES .*/, swap);
    if (x.kind !== "table") x.definition = swap(x.definition);
  }
  for (const i of t.indexes) i.def = i.def.replace(/ ON .*? USING /, ` ON public.${quoteIdent(name)} USING `);
  for (const x of t.triggers) x.def = x.def.replace(/ ON .*? FOR /, ` ON public.${quoteIdent(name)} FOR `);
}
function renameColumn(p, t, old, name) {
  const c = columnOf(t, old),
    swap = (x) => x?.replace(word(old), quoteIdent(name)) ?? null,
    names = (list) => list.map((x) => (x === old ? name : x));
  if (t.columns.some((x) => x.name === name))
    throw pg("42701", `column "${name}" of relation "${t.name}" already exists`);
  c.name = name;
  t.pk = names(t.pk);
  for (const x of t.columns) if (x.generated) x.default = swap(x.default);
  for (const i of t.indexes) i.def = i.def.replace(/ USING .*/, swap);
  for (const k of t.constraints) k.def = k.def.replace(/^(?:(?! REFERENCES ).)*/, swap);
  for (const x of t.policies) Object.assign(x, { using: swap(x.using), check: swap(x.check) });
  for (const f of t.fks) f.columns = names(f.columns);
  for (const x of p.schema.tables)
    for (const f of x.fks.filter((y) => y.schema === "public" && y.table === t.name)) {
      f.to = names(f.to);
      const k = x.constraints.find((y) => y.name === f.name);
      if (k) k.def = k.def.replace(/(?<= REFERENCES [^(]*\().*?(?=\))/, swap);
    }
  p.rows[t.name] = p.rows[t.name].map((r) =>
    Object.fromEntries(Object.entries(r).map(([k, v]) => [k === old ? name : k, v])),
  );
}
function dropColumn(p, t, name, cascade) {
  columnOf(t, name);
  const uses = (list) => list.includes(name),
    outside = p.schema.tables.flatMap((x) =>
      x.fks.filter((f) => f.schema === "public" && f.table === t.name && uses(f.to)).map((f) => [x, f]),
    ),
    views = p.schema.tables.filter(
      (x) => x.kind !== "table" && mentions(x.definition, t.name) && mentions(x.definition, name),
    ),
    policies = t.policies.filter((x) => mentions(x.using, name) || mentions(x.check, name));
  if (!cascade)
    dependents(`column ${name} of table ${t.name}`, [
      ...outside.map(([x, f]) => `constraint ${f.name} on table ${x.name}`),
      ...views.map((x) => `view ${x.name}`),
      ...policies.map((x) => `policy ${x.name} on table ${t.name}`),
    ]);
  const gone = t.fks.filter((f) => uses(f.columns)).map((f) => f.name);
  t.fks = t.fks.filter((f) => !gone.includes(f.name));
  for (const [x, f] of outside) dropConstraint(p, x, f.name);
  p.schema.tables = p.schema.tables.filter((x) => !views.includes(x));
  t.policies = t.policies.filter((x) => !policies.includes(x));
  const indexes = t.indexes.filter((i) => uses(indexColumns(i))).map((i) => i.name);
  t.indexes = t.indexes.filter((i) => !indexes.includes(i.name));
  t.constraints = t.constraints.filter(
    (k) => !gone.includes(k.name) && !indexes.includes(k.name) && !(k.type === "c" && mentions(k.def, name)),
  );
  if (uses(t.pk)) t.pk = [];
  t.columns = t.columns.filter((x) => x.name !== name);
  p.rows[t.name] = p.rows[t.name].map(({ [name]: _, ...r }) => r);
}
function dropConstraint(p, t, name) {
  if (![...t.constraints, ...t.indexes].some((x) => x.name === name))
    throw pg("42704", `constraint "${name}" of relation "${t.name}" does not exist`);
  if (t.indexes.some((i) => i.name === name && i.primary)) t.pk = [];
  for (const k of ["constraints", "indexes", "fks"]) t[k] = t[k].filter((x) => x.name !== name);
}
function changeType(c, p, t, x) {
  const to = { ...x, ...typeOf(c, p) };
  if (c.take("using")) c.until([","]);
  const cast = (v) => {
    if (v === null) return null;
    const text = typeof v === "boolean" ? String(v) : sqlText(x, v);
    if (to.array && !x.array) throw pg("22P02", `malformed array literal: "${text}"`);
    if (to.array) return v;
    if (/^json/.test(to.type)) {
      try {
        return JSON.parse(text);
      } catch {
        throw pg("22P02", `invalid input syntax for type json: "${text}"`);
      }
    }
    return convert(to, isNumber(x) && /int/.test(to.type) ? Math.round(Number(v)) : text);
  };
  p.rows[t.name] = p.rows[t.name].map((r) => ({ ...r, [x.name]: cast(r[x.name]) }));
  if (to.default) to.default = defaultOf(to.default.replace(/^('(?:[^']|'')*')::.*$/, "$1"), to);
  Object.assign(x, to);
}
function alterColumn(c, p, t) {
  const x = columnOf(t, c.name());
  if (c.take("type") || c.take("set data type")) changeType(c, p, t, x);
  else if (c.take("set default")) x.default = defaultOf(c.until([","]), x);
  else if (c.take("drop default")) x.default = null;
  else if (c.take("set not null")) requireValues(p, t, x);
  else if (c.take("drop not null")) {
    if (t.pk.includes(x.name)) throw pg("42P16", `column "${x.name}" is in a primary key`);
    x.nullable = true;
  } else throw new Unsupported(`alter column ${c.next}`);
}
function alterTable(c, p) {
  c.take("only");
  const t = tableOf(p, c.publicName());
  do {
    if (c.take("enable row level security")) t.rls = true;
    else if (c.take("disable row level security")) t.rls = false;
    else if (c.take("rename to")) renameTable(p, t, c.name());
    else if (c.take("rename column") || c.take("rename")) {
      const old = c.name();
      c.need("to");
      renameColumn(p, t, old, c.name());
    } else if (c.take("add column")) {
      if (c.take("if not exists") && t.columns.some((x) => x.name === c.next)) c.until([","]);
      else column(c, p, t);
    } else if (c.take("add")) tableRule(c, p, t) || column(c, p, t);
    else if (c.take("drop constraint")) dropConstraint(p, t, c.name());
    else if (c.take("drop column") || c.take("drop")) dropColumn(p, t, c.name(), c.take("cascade"));
    else if (c.take("alter column") || c.take("alter")) alterColumn(c, p, t);
    else throw new Unsupported(`alter table ${c.next}`);
  } while (c.take(","));
}
function truncate(c, p) {
  const t = tableOf(p, c.publicName()),
    other = p.schema.tables.find((x) => x !== t && x.fks.some((f) => f.schema === "public" && f.table === t.name));
  if (other)
    throw pg(
      "0A000",
      "cannot truncate a table referenced in a foreign key constraint",
      `Table "${other.name}" references "${t.name}".`,
      `Truncate table "${other.name}" at the same time, or use TRUNCATE ... CASCADE.`,
    );
  if (c.take("restart identity")) delete p.next[t.name];
  p.rows[t.name] = [];
}

// ---- indexes, policies, triggers, lists of values, functions ----
function createIndex(c, p, isUnique = false) {
  const again = c.take("if not exists");
  let name = c.next === "on" ? null : c.name();
  c.need("on");
  const t = tableOf(p, c.publicName()),
    method = c.take("using") ? c.name() : "btree",
    parts = c.parts().map((x) => new Reader(x, split(x)[0])),
    names = parts.map((x) => columnOf(t, x.name()).name),
    columns = parts.map((x, i) => {
      const rest = x.next ? " " + x.until([]) : "";
      return (
        quoteIdent(names[i]) +
        rest.replace(/ asc$/i, "").replace(/ (desc|nulls (first|last))/gi, (y) => y.toUpperCase())
      );
    }),
    first = columnOf(t, names[0]);
  if (name && relation(p, name)) {
    if (again) return c.rest();
    throw pg("42P07", `relation "${name}" already exists`);
  }
  if (method === "gin" && !/ /.test(columns[0]) && !first.array && !/^(jsonb|tsvector)/.test(first.type))
    throw pg("42704", `data type ${first.type} has no default operator class for access method "gin"`);
  if ((/trgm/.test(columns[0]) && first.type !== "text") || (method === "hnsw" && first.udt !== "vector"))
    throw pg("42804", `operator class "${columns[0].split(" ").at(-1)}" does not accept data type ${first.type}`);
  name ??= freeName(p, `${t.name}_${names.join("_")}_idx`);
  const where = c.take("where") ? condition(c.until([]), t) : "";
  addIndex(p, t, { name, columns: columns.join(", "), names, method, unique: isUnique, where });
}
function dropIndex(c, p) {
  const name = c.publicName(),
    t = p.schema.tables.find((x) => x.indexes.some((i) => i.name === name));
  if (!t) throw pg("42704", `index "${name}" does not exist`);
  if (
    t.pk.length && t.indexes.some((i) => i.name === name && i.primary)
      ? true
      : t.constraints.some((k) => k.name === name)
  )
    throw pg(
      "2BP01",
      `cannot drop index ${name} because constraint ${name} on table ${t.name} requires it`,
      undefined,
      `You can drop constraint ${name} on table ${t.name} instead.`,
    );
  t.indexes = t.indexes.filter((i) => i.name !== name);
}
function createPolicy(c, p) {
  const name = c.name();
  c.need("on");
  const t = tableOf(p, c.publicName()),
    permissive = c.take("as restrictive") ? "RESTRICTIVE" : "PERMISSIVE",
    cmd = c.take("for") ? c.name().toUpperCase() : "ALL",
    roles = [];
  if (c.take("to"))
    do roles.push(c.name());
    while (c.take(","));
  const using = c.take("using") ? condition(c.group(), t) : null,
    checked = c.take("with check") ? condition(c.group(), t) : null;
  if (t.policies.some((x) => x.name === name))
    throw pg("42710", `policy "${name}" for table "${t.name}" already exists`);
  t.policies.push({ name, cmd, roles: roles.length ? roles : ["public"], using, check: checked, permissive });
}
/** Drops a policy or a trigger: both have a name per table. */
function dropFrom(c, p, kind) {
  const maybe = c.take("if exists"),
    name = c.name();
  c.need("on");
  const t = tableOf(p, c.publicName()),
    list = { policy: "policies", trigger: "triggers" }[kind];
  if (!maybe && !t[list].some((x) => x.name === name))
    throw pg("42704", `${kind} "${name}" for table "${t.name}" does not exist`);
  t[list] = t[list].filter((x) => x.name !== name);
}
function createType(c, p) {
  const name = c.publicName();
  c.need("as enum");
  if (p.schema.enums.some((x) => x.name === name)) throw pg("42710", `type "${name}" already exists`);
  p.schema.enums.push({ name, values: c.values() });
}
const usersOf = (p, list) =>
  p.schema.tables.flatMap((t) => t.columns.filter((x) => x.enum_name === list).map((x) => [t, x]));
function alterType(c, p) {
  const name = c.publicName(),
    list = p.schema.enums.find((x) => x.name === name);
  if (!list) throw pg("42704", `type "${name}" does not exist`);
  c.need("add value");
  const maybe = c.take("if not exists"),
    value = c.string();
  if (list.values.includes(value)) {
    if (maybe) return;
    throw pg("42710", `enum label "${value}" already exists`);
  }
  list.values.push(value);
  for (const [, x] of usersOf(p, name)) x.enum = [...list.values];
}
function dropType(c, p) {
  const name = c.publicName();
  if (!p.schema.enums.some((x) => x.name === name)) throw pg("42704", `type "${name}" does not exist`);
  dependents(
    `type ${name}`,
    usersOf(p, name).map(([t, x]) => `column ${x.name} of table ${t.name}`),
  );
  p.schema.enums = p.schema.enums.filter((x) => x.name !== name);
}
/** name type [default x], as {name, type, optional, text}. */
function parameter(text, p) {
  const c = new Reader(text, split(text)[0]),
    name = c.name(),
    { type } = typeOf(c, p),
    fallback = c.take("default") || c.take("=") ? c.until([]) : null;
  return {
    name,
    type,
    optional: !!fallback,
    text: `${name} ${type}${fallback ? ` DEFAULT ${/^null$/i.test(fallback) ? "NULL::" + type : fallback}` : ""}`,
  };
}
function createFunction(c, p, replace) {
  const name = c.publicName(),
    params = c.parts().map((x) => parameter(x, p)),
    f = { language: "sql", security_definer: false },
    out = [];
  let returns = "void",
    set = false,
    volatility = "",
    path = "",
    body;
  while (c.next) {
    if (c.take("returns table")) {
      for (const x of c.parts()) out.push(parameter(x, p));
      returns = `TABLE(${out.map((x) => x.text).join(", ")})`;
      set = true;
    } else if (c.take("returns")) {
      set = c.take("setof");
      returns = (set ? "SETOF " : "") + (["trigger", "void", "record"].find((x) => c.take(x)) ?? typeOf(c, p).type);
    } else if (c.take("language")) f.language = c.name();
    else if (c.take("security definer")) f.security_definer = true;
    else if (c.take("security invoker") || c.take("volatile")) continue;
    else if (c.take("stable")) volatility = " STABLE";
    else if (c.take("immutable")) volatility = " IMMUTABLE";
    else if (c.take("set search_path")) {
      if (!c.take("=")) c.need("to");
      path = `\n SET search_path TO ${c.until(["as", "language", "stable", "security"])}`;
    } else if (c.take("as")) {
      body = c.tokens[c.at++][0].match(/^\$(\w*)\$([^]*)\$\1\$$/)?.[2];
      if (body === undefined) throw new Unsupported("body of a function");
    } else throw new Unsupported(`function ${c.next}`);
  }
  if (body === undefined) throw new Unsupported("a function without a body");
  const args = params.map((x) => x.text).join(", "),
    identity = params.map((x) => `${x.name} ${x.type}`).join(", "),
    old = p.schema.functions.find((x) => x.name === name && x.identity === identity),
    modes = `${volatility}${f.security_definer ? " SECURITY DEFINER" : ""}`,
    entry = ({ text: _, ...x }, mode) => ({ ...x, mode, optional: x.optional || mode === "t" });
  if (old && !replace) throw pg("42723", `function "${name}" already exists with same argument types`);
  p.schema.functions = p.schema.functions.filter((x) => x !== old);
  p.schema.functions.push({
    name,
    args,
    identity,
    returns,
    ...f,
    trigger: returns === "trigger",
    comment: old?.comment ?? null,
    def: `CREATE OR REPLACE FUNCTION public.${quoteIdent(name)}(${args})\n RETURNS ${returns}\n LANGUAGE ${f.language}${modes && "\n" + modes}${path}\nAS $function$${body}$function$\n`,
    params: [...params.map((x) => entry(x, "i")), ...out.map((x) => entry(x, "t"))],
    set,
    returns_table: null,
    anon: false,
    authenticated: true,
  });
}
const functionOf = (c, p) => {
  const name = c.publicName(),
    types = (c.next === "(" ? c.parts() : []).map((x) => x.split(" ").at(-1)).join(),
    f = p.schema.functions.find(
      (x) =>
        x.name === name &&
        (!types ||
          x.params
            .filter((y) => y.mode === "i")
            .map((y) => y.type.split(" ").at(-1))
            .join() === types),
    );
  if (!f) throw pg("42883", `function ${name}(${types}) does not exist`);
  return f;
};
function dropFunction(c, p) {
  const f = functionOf(c, p);
  dependents(`function ${f.name}(${f.identity})`, [
    ...p.schema.tables.flatMap((t) =>
      t.triggers.filter((x) => x.function === f.name).map((x) => `trigger ${x.name} on table ${t.name}`),
    ),
    ...p.schema.tables.flatMap((t) =>
      t.policies
        .filter((x) => mentions(x.using, f.name) || mentions(x.check, f.name))
        .map((x) => `policy ${x.name} on table ${t.name}`),
    ),
  ]);
  p.schema.functions = p.schema.functions.filter((x) => x !== f);
}
function createTrigger(c, p) {
  const name = c.name(),
    timing = ["before", "after"].find((x) => c.take(x)),
    events = [];
  if (!timing) throw new Unsupported(`trigger ${c.next}`);
  do events.push(c.name().toUpperCase());
  while (c.take("or"));
  c.need("on");
  const t = tableOf(p, c.publicName());
  c.need("for each row execute function");
  const f = c.publicName();
  if (c.group()) throw new Unsupported("arguments of a trigger");
  if (!p.schema.functions.some((x) => x.name === f)) throw pg("42883", `function public.${f}() does not exist`);
  if (t.triggers.some((x) => x.name === name))
    throw pg("42710", `trigger "${name}" for relation "${t.name}" already exists`);
  t.triggers.push({
    name,
    def: `CREATE TRIGGER ${quoteIdent(name)} ${timing.toUpperCase()} ${events.join(" OR ")} ON public.${quoteIdent(t.name)} FOR EACH ROW EXECUTE FUNCTION ${quoteIdent(f)}()`,
    enabled: true,
    function: f,
  });
}
/** What a view returns cannot be worked out here: it is taken from the project where the same migration was recorded. */
function createView(c, p, { twin }) {
  const name = c.publicName(),
    view = twin?.tables.find((x) => x.name === name);
  if (!view) throw new Unsupported("a new view");
  if (relation(p, name)) throw pg("42P07", `relation "${name}" already exists`);
  if (!c.take("with ( security_invoker = true )")) p.openViews.add(name);
  c.rest();
  p.schema.tables.push(structuredClone(view));
  p.rows[name] = [];
}
function alterView(c, p) {
  const name = tableOf(p, c.publicName()).name;
  c.need("set ( security_invoker = true )");
  p.openViews.delete(name);
}
export function setExtension(p, name, on) {
  const x = p.get["/extensions"].find((y) => y.name === name);
  if (!x) throw pg("0A000", `extension "${name}" is not available`);
  x.installed_version = on ? (x.installed_version ?? x.default_version) : null;
}
function createExtension(c, p) {
  c.take("if not exists");
  setExtension(p, c.name(), true);
  c.take("with");
  if (c.take("schema")) c.name();
}
function publish(c, p) {
  const on = c.take("add table");
  if (!on) c.need("drop table");
  tableOf(p, c.publicName()).realtime = on;
}
function comment(c, p) {
  let target;
  if (c.take("column")) {
    const parts = [c.name()];
    while (c.take(".")) parts.push(c.name());
    target = columnOf(tableOf(p, parts.at(-2)), parts.at(-1));
  } else if (c.take("function")) target = functionOf(c, p);
  else if (c.take("table") || c.take("view")) target = tableOf(p, c.publicName());
  else throw new Unsupported(`comment on ${c.next}`);
  c.need("is");
  target.comment = c.take("null") ? null : c.string();
}
/** insert ... values, and the way the shop template fills its products: values joined with a table that has the ids. */
function insert(c, p, tools) {
  const t = tableOf(p, c.publicName()),
    names = c.names(),
    lists = [];
  const values = () => {
    do lists.push(c.values());
    while (c.take(","));
  };
  let sets;
  if (c.take("values")) {
    values();
    sets = lists.map((x) => Object.fromEntries(names.map((k, i) => [k, x[i]])));
  } else {
    c.need("select");
    const picked = c.until(["from"]).split(/\s*,\s*/);
    c.need("from");
    const inner = c.group();
    c = Object.assign(new Reader(c.sql, c.tokens), { at: c.at, outer: c });
    const v = c.name(),
      columns = c.names();
    c.need("join");
    const other = tableOf(p, c.publicName()),
      o = c.name(),
      [left, right] = (c.need("on"), c.until([])).split(/\s*=\s*/);
    const list = new Reader(inner, split(inner)[0]);
    list.need("values");
    do lists.push(list.values());
    while (list.take(","));
    c.outer.rest();
    const value = (x, r, s) => (x.startsWith(v + ".") ? r : x.startsWith(o + ".") ? s : {})[x.split(".")[1]];
    sets = lists
      .map((x) => Object.fromEntries(columns.map((k, i) => [k, x[i]])))
      .flatMap((r) =>
        p.rows[other.name]
          .filter((s) => String(value(left, r, s)) === String(value(right, r, s)))
          .map((s) => Object.fromEntries(names.map((k, i) => [k, value(picked[i], r, s)]))),
      );
  }
  for (const set of sets) tools.insert(t, set);
  return sets.length;
}
const nothing = (c) => c.rest();
/** The call at the end of the template for documents: the column gets its vectors automatically (demo-ai.js). */
function fillWithVectors(c, p) {
  const [name, columns, target] = c.parts().map(unquoted);
  columnOf(tableOf(p, name), target);
  p.vectors = [
    ...(p.vectors ?? []),
    { id: crypto.randomUUID(), table: name, columns: columns.slice(1, -1).split(","), target },
  ];
}

const STATEMENTS = [
  ["create table", createTable],
  ["create index", (c, p) => createIndex(c, p)],
  ["create unique index", (c, p) => createIndex(c, p, true)],
  ["create policy", createPolicy],
  ["create type", createType],
  ["create trigger", createTrigger],
  ["create function", (c, p) => createFunction(c, p, false)],
  ["create or replace function", (c, p) => createFunction(c, p, true)],
  ["create view", createView],
  ["create extension", createExtension],
  ["alter table", alterTable],
  ["alter type", alterType],
  ["alter view", alterView],
  ["alter publication supabase_realtime", publish],
  ...Object.keys(DROP).map((kind) => ["drop " + kind, (c, p) => dropTable(c, p, kind)]),
  ["drop index", dropIndex],
  ["drop policy", (c, p) => dropFrom(c, p, "policy")],
  ["drop trigger", (c, p) => dropFrom(c, p, "trigger")],
  ["drop type", dropType],
  ["drop function", dropFunction],
  ["truncate table", truncate],
  ["comment on", comment],
  ["select basehive . embed_table", fillWithVectors],
  ["insert into", insert],
  // who may call or read something is not shown in the panel
  ["grant", nothing],
  ["revoke", nothing],
];
/** Texts of Postgres that the demo writes in a simpler way come from the project where the same migration was recorded. */
function polish(p, before, twin) {
  const same = (x) => (y) => y.name === x.name;
  for (const t of p.schema.tables) {
    const like = twin.tables.find(same(t)),
      old = before.tables.find(same(t));
    if (!like) continue;
    for (const kind of ["columns", "constraints", "policies", "indexes", "triggers"])
      for (const x of t[kind]) if (!old?.[kind].some(same(x))) Object.assign(x, like[kind].find(same(x)));
  }
  for (const f of p.schema.functions)
    if (!before.functions.some(same(f))) Object.assign(f, twin.functions.find(same(f)));
}
const KEPT = ["schema", "rows", "visible", "next", "openViews", "vectors"];
/**
 * Runs statements in a project: all of them or none. Returns [command, rows] for each.
 * tools: insert(table, values); twin: the structure of a project where the same migration was applied.
 */
export function run(p, sql, tools) {
  const before = {
      ...Object.fromEntries(KEPT.map((k) => [k, p[k]])),
      get: { ...p.get, "/extensions": structuredClone(p.get["/extensions"]) },
    },
    statements = split(sql);
  if (!statements.length) throw new Unsupported("no statement");
  p.schema = structuredClone(p.schema);
  p.openViews = new Set(p.openViews);
  for (const k of ["rows", "visible", "next"]) p[k] = { ...p[k] };
  try {
    const done = statements.map((tokens) => {
      const c = new Reader(sql, tokens),
        [, statement] = STATEMENTS.find(([words]) => c.take(words)) ?? [];
      if (!statement) throw new Unsupported(c.next);
      const rows = statement(c, p, tools);
      if (c.next) throw new Unsupported(`text after the statement: ${c.next}`);
      return [tokens[0][0].toUpperCase(), rows ?? 0];
    });
    if (tools.twin) polish(p, before.schema, tools.twin);
    for (const list of [
      p.schema.tables,
      p.schema.functions,
      p.schema.enums,
      ...p.schema.tables.flatMap((t) => [t.fks, t.indexes, t.constraints, t.policies, t.triggers]),
    ])
      list.sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const t of p.schema.tables) {
      const alone = uniques(t).filter(([, names]) => names.length === 1);
      for (const x of t.columns) x.unique = alone.some(([, [name]]) => name === x.name);
    }
    return done;
  } catch (e) {
    p.get["/extensions"] = before.get["/extensions"];
    for (const k of KEPT) p[k] = before[k];
    throw e;
  }
}
