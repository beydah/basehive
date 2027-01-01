// Rows of the browser demo, kept in memory: the part of the table API that the panel uses, changes, and simple SELECTs.
import {
  computed,
  convert,
  defaultValue,
  isNumber,
  now,
  order,
  pg,
  plainText,
  rank,
  Refusal,
  sqlText,
  quoteIdent,
} from "./demo-values.js";
import { indexColumns, uniques } from "./demo-schema.js";

export function tableOf(p, name) {
  const t = p.schema.tables.find((x) => x.name === name);
  if (!t) throw new Refusal(404, "table_not_found", "Table not found: " + name);
  return t;
}
const pick = (o, keys) => Object.fromEntries(keys.map((k) => [k, o[k]])),
  unquote = (x) => x.replace(/^"(.*)"$/, "$1");

// ---- reading ----
const likePattern = (v, flags) =>
  new RegExp(
    "^" +
      [...v].map((x) => (x === "%" ? "[^]*" : x === "_" ? "[^]" : x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).join("") +
      "$",
    flags,
  );
/** One condition of the table API ("gte.10", "not.is.null", "in.(a,b)") as a test for a row. */
function condition(t, name, expression) {
  const c = t.columns.find((x) => x.name === name);
  if (!c) throw pg("42703", `column ${t.name}.${name} does not exist`);
  if (expression.startsWith("not.")) {
    const test = condition(t, name, expression.slice(4)),
      isNull = /^not\.is\./.test(expression);
    return (r) => (isNull || r[name] !== null) && !test(r);
  }
  const dot = expression.indexOf("."),
    operator = expression.slice(0, dot),
    value = expression.slice(dot + 1);
  if (operator === "is") return (r) => String(r[name]) === value.toLowerCase();
  if (operator === "like" || operator === "ilike") {
    const pattern = likePattern(value.replaceAll("*", "%"), operator === "ilike" ? "iu" : "u");
    return (r) => r[name] !== null && pattern.test(plainText(r[name]));
  }
  if (operator === "in") {
    const list = [...value.slice(1, -1).matchAll(/"((?:[^"\\]|\\.)*)"|([^,]+)/g)].map((m) =>
        rank(c, convert(c, m[1]?.replace(/\\(.)/g, "$1") ?? m[2])),
      ),
      allowed = new Set(list);
    return (r) => r[name] !== null && allowed.has(rank(c, r[name]));
  }
  const fits = {
    eq: (n) => n === 0,
    neq: (n) => n !== 0,
    gt: (n) => n > 0,
    gte: (n) => n >= 0,
    lt: (n) => n < 0,
    lte: (n) => n <= 0,
  }[operator];
  if (!fits) throw new Refusal(400, "PGRST100", `"failed to parse filter (${expression})"`);
  const wanted = rank(c, c.array || /^json/.test(c.type) ? value : convert(c, value));
  return (r) =>
    r[name] !== null && fits(typeof wanted === "string" ? order(rank(c, r[name]), wanted) : rank(c, r[name]) - wanted);
}
const UID = String.raw`\( SELECT auth\.uid\(\) AS uid\)`,
  POLICIES = [
    [/^true$/, () => () => true],
    [
      /^(\w+)$/,
      ({ m }) =>
        (r) =>
          r[m[1]] === true,
    ],
    [
      new RegExp(`^\\((\\w+) = ${UID}\\)$`),
      ({ m, as }) =>
        (r) =>
          r[m[1]] === as,
    ],
    [
      /^\(+ SELECT auth\.jwt\(\) AS jwt\) -> 'app_metadata'::text\) ->> 'role'::text\) = '(.*)'::text\)$/,
      ({ m, p, as }) => {
        const role = p.users.find((x) => x.id === as)?.app_metadata?.role;
        return () => role === m[1];
      },
    ],
    [
      /^\((\w+) = ANY \(ARRAY\[(.*)\]\)\)$/,
      ({ m }) => {
        const allowed = [...m[2].matchAll(/'([^']*)'/g)].map((x) => x[1]);
        return (r) => allowed.includes(r[m[1]]);
      },
    ],
    // parts of a visible document
    [
      /^\(exists \(select 1 from public\.(\w+) (\w+) where \2\.(\w+) = (\w+)\)\)$/,
      ({ m: [, other, , key, column], p, as }) => {
        const keys = new Set(visibleRows(p, tableOf(p, other), as).map((r) => r[key]));
        return (r) => keys.has(r[column]);
      },
    ],
    // rows that belong to a visible row, or to an own row, of another table
    [
      new RegExp(
        `^\\((\\w+) IN \\( SELECT (\\w+)\\.(\\w+) FROM (?:public\\.)?\\2(?: WHERE \\(\\2\\.(\\w+) = ${UID}\\))?\\)\\)$`,
      ),
      ({ m: [, column, other, key, owner], p, as }) => {
        const rows = visibleRows(p, tableOf(p, other), as).filter((r) => !owner || r[owner] === as),
          keys = new Set(rows.map((r) => r[key]));
        return (r) => keys.has(r[column]);
      },
    ],
  ];
/** The rows someone may see ("anon" or the id of a user). A policy the demo cannot read shows nothing. */
export function visibleRows(p, t, as) {
  const rows = p.rows[t.name];
  if (!as) return rows;
  if (t.kind !== "table") {
    // what a view shows was recorded for visitors and for every account
    const seen = p.visible[t.name]?.[as] ?? [];
    return seen === "*" ? rows : seen.map((r) => Object.fromEntries(t.columns.map((c, i) => [c.name, r[i]])));
  }
  if (!t.rls) return rows;
  const role = as === "anon" ? "anon" : "authenticated",
    tests = t.policies
      .filter((x) => /^(ALL|SELECT)$/.test(x.cmd) && x.roles.some((y) => y === role || y === "public"))
      .flatMap((x) => {
        const using = (x.using ?? "").replace(/\s+/g, " "),
          [pattern, test] = POLICIES.find(([y]) => y.test(using)) ?? [];
        return test ? test({ m: using.match(pattern), p, as }) : [];
      });
  return rows.filter((r) => tests.some((f) => f(r)));
}
const sortRows = (t, rows, by) =>
  by.length
    ? [...rows].sort((a, b) => {
        for (const [name, descending, nullsFirst] of by) {
          const c = t.columns.find((x) => x.name === name);
          if (!c) throw pg("42703", `column ${t.name}.${name} does not exist`);
          const [x, y] = [a[name], b[name]];
          if (x === null || y === null) {
            if (x === y) continue;
            return (x === null) === nullsFirst ? -1 : 1;
          }
          const n = order(rank(c, x), rank(c, y));
          if (n) return descending ? -n : n;
        }
        return 0;
      })
    : rows;
/** Answers a request to the table API. */
export function readRows(p, name, query, headers) {
  const t = tableOf(p, name);
  let rows = visibleRows(p, t, headers.get("x-basehive-as"));
  for (const [k, v] of query) {
    if (["select", "order", "limit", "offset"].includes(k)) continue;
    if (k === "or") {
      const tests = [...v.slice(1, -1).matchAll(/"([^"]+)"\.(\w+)\."([^"]*)"/g)].map((m) =>
        condition(t, m[1], `${m[2]}.${m[3]}`),
      );
      rows = rows.filter((r) => tests.some((f) => f(r)));
    } else rows = rows.filter(condition(t, unquote(k), v));
  }
  const by = (query.get("order") ?? "")
    .split(",")
    .filter(Boolean)
    .map((x) => {
      const [column, ...how] = x.split(".");
      return [unquote(column), how.includes("desc"), how.includes("nullsfirst")];
    });
  const total = rows.length,
    offset = Number(query.get("offset") ?? 0),
    page = sortRows(t, rows, by).slice(offset, offset + Number(query.get("limit") ?? 1000)),
    columns = query.get("select")?.split(",").map(unquote);
  return new Response(JSON.stringify(columns?.[0] && columns[0] !== "*" ? page.map((r) => pick(r, columns)) : page), {
    headers: { "content-range": `${page.length ? `${offset}-${offset + page.length - 1}` : "*"}/${total}` },
  });
}

// ---- writing ----
const keyText = (r, names) => JSON.stringify(names.map((k) => plainText(r[k] ?? null))),
  keys = new WeakMap();
/** The rows of a list by the value of some columns. Kept per list, so that an import does not search all rows again and again. */
function rowsBy(rows, names) {
  if (!keys.has(rows)) keys.set(rows, new Map());
  const known = keys.get(rows),
    id = names.join("\n");
  if (!known.has(id)) known.set(id, [names, new Map(rows.map((r) => [keyText(r, names), r]))]);
  return known.get(id)[1];
}
const own = new WeakSet(); // lists that belong to the change that is running; all others stay as they are for a rollback
function addRow(p, name, r) {
  if (!own.has(p.rows[name])) {
    p.rows[name] = [...p.rows[name]];
    own.add(p.rows[name]);
  }
  p.rows[name].push(r);
  for (const [names, map] of keys.get(p.rows[name])?.values() ?? []) map.set(keyText(r, names), r);
}
/** Runs a change of rows; if a part of it fails, nothing is changed. */
export function atomic(p, change) {
  const before = { ...p.rows };
  try {
    return change();
  } catch (e) {
    p.rows = before;
    throw e;
  } finally {
    for (const rows of Object.values(p.rows)) own.delete(rows);
  }
}
/** Checks and writes the changes of a request. */
export const changeRows = (p, name, { changes, columns, upsert, skip }) =>
  atomic(p, () => {
    const t = tableOf(p, name),
      count = {},
      rows = [],
      add = (op, n = 1) => (count[op] = (count[op] ?? 0) + n);
    for (const [i, x] of changes.entries()) {
      if (x.op === "insert") {
        const list = [x.set].flat().filter((set) => !skip || !p.rows[t.name].some(matchKey(t, set)));
        for (const set of list) rows.push(insertRow(p, t, columns ? pick(set, columns) : set, upsert));
        add("insert", list.length);
      } else if (x.op === "update") {
        rows.push(updateRow(p, t, x, i));
        add("update");
      } else add("delete", deleteRows(p, t, matchKey(t, x.key)));
    }
    return { rows, count };
  });
const matchKey = (t, key) => (r) => t.pk.every((c) => String(r[c]) === String(key[c]));
/** The next number of an identity column; like in Postgres a deleted number does not come back. */
function nextNumber(p, t, c) {
  const last = p.next[t.name] ?? 0;
  let n = last + 1;
  // the first time, and after rows with numbers of their own, the highest one counts
  if (!last || rowsBy(p.rows[t.name], [c.name]).has(keyText({ [c.name]: n }, [c.name])))
    n = 1 + p.rows[t.name].reduce((a, r) => Math.max(a, r[c.name]), last);
  return (p.next[t.name] = n);
}
function checkRow(p, t, r, previous) {
  for (const c of t.columns) {
    if (c.generated) r[c.name] = computed(t, c, r);
    if (r[c.name] === null && !c.nullable)
      throw pg("23502", `null value in column "${c.name}" of relation "${t.name}" violates not-null constraint`);
  }
  for (const k of t.constraints.filter((x) => x.type === "c"))
    for (const [, length, name, operator, limit] of k.def.matchAll(
      /\((length\()?(\w+)\)? (>=|<=|>|<) \(?'?(-?[\d.]+)/g,
    )) {
      const v = length ? r[name]?.length : r[name];
      if (v === null || v === undefined || !(length || isNumber(t.columns.find((c) => c.name === name)))) continue;
      if (!{ ">=": v >= +limit, "<=": v <= +limit, ">": v > +limit, "<": v < +limit }[operator])
        throw pg("23514", `new row for relation "${t.name}" violates check constraint "${k.name}"`);
    }
  for (const [name, names] of uniques(t)) {
    if (names.some((c) => (r[c] ?? null) === null)) continue;
    const other = rowsBy(p.rows[t.name], names).get(keyText(r, names));
    if (other && other !== previous)
      throw pg(
        "23505",
        `duplicate key value violates unique constraint "${name}"`,
        `Key (${names.join(", ")})=(${names.map((c) => r[c]).join(", ")}) already exists.`,
      );
  }
  for (const f of t.fks) {
    if (f.columns.some((c) => r[c] === null)) continue;
    const there = f.schema === "public" ? p.rows[f.table] : p.users,
      wanted = Object.fromEntries(f.to.map((c, i) => [c, r[f.columns[i]]]));
    if (!rowsBy(there, f.to).has(keyText(wanted, f.to)))
      throw pg(
        "23503",
        `insert or update on table "${t.name}" violates foreign key constraint "${f.name}"`,
        `Key (${f.columns.join(", ")})=(${f.columns.map((c) => r[c]).join(", ")}) is not present in table "${f.table}".`,
      );
  }
}
function setValues(t, r, set) {
  for (const [k, v] of Object.entries(set)) {
    const c = t.columns.find((x) => x.name === k);
    if (!c) throw new Refusal(400, "unknown_column", "There is no such column: " + k);
    r[k] = convert(c, v);
  }
}
export function insertRow(p, t, set, upsert) {
  const existing = upsert && p.rows[t.name].find(matchKey(t, set));
  if (existing) return updateRow(p, t, { key: set, set });
  const r = Object.fromEntries(
    t.columns.map((c) => [
      c.name,
      c.name in set || c.generated ? null : c.identity ? nextNumber(p, t, c) : defaultValue(c),
    ]),
  );
  setValues(t, r, set);
  checkRow(p, t, r);
  addRow(p, t.name, r);
  return r;
}
function updateRow(p, t, { key, old, set }, i = 0) {
  const previous = p.rows[t.name].find(matchKey(t, key)),
    same = (k) =>
      plainText(previous[k]) ===
      plainText(
        convert(
          t.columns.find((c) => c.name === k),
          old[k],
        ),
      );
  if (!previous || !Object.keys(old ?? {}).every(same))
    throw new Refusal(
      409,
      "row_changed",
      `${i + 1} in the batch was changed or deleted while you were editing. Nothing was saved; refresh the page and try again.`,
    );
  const r = { ...previous };
  setValues(t, r, set);
  if ("updated_at" in r && t.triggers.some((x) => x.function.endsWith("set_updated_at"))) r.updated_at = now();
  checkRow(p, t, r, previous);
  p.rows[t.name] = p.rows[t.name].map((x) => (x === previous ? r : x));
  return r;
}
function deleteRows(p, t, test) {
  const gone = p.rows[t.name].filter(test);
  if (!gone.length) return 0;
  p.rows[t.name] = p.rows[t.name].filter((r) => !gone.includes(r));
  for (const other of p.schema.tables)
    for (const f of other.fks.filter((x) => x.schema === "public" && x.table === t.name)) {
      const lost = new Set(gone.map((r) => String(r[f.to[0]]))),
        [column] = f.columns,
        points = (r) => r[column] !== null && lost.has(String(r[column])),
        first = p.rows[other.name].find(points);
      if (!first) continue;
      if (f.on_delete === "CASCADE") deleteRows(p, other, points);
      else if (f.on_delete === "SET NULL")
        p.rows[other.name] = p.rows[other.name].map((r) => (points(r) ? { ...r, [column]: null } : r));
      else
        throw pg(
          "23503",
          `update or delete on table "${t.name}" violates foreign key constraint "${f.name}" on table "${other.name}"`,
          `Key (${f.to[0]})=(${first[column]}) is still referenced from table "${other.name}".`,
        );
    }
  return gone.length;
}

// ---- SQL ----
export const plain = (sql) =>
  sql
    .replace(/--[^\n]*/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[; ]+$/, "");
export const result = (columns, rows, affected = rows.length) => ({
  columns,
  rows,
  command: "SELECT",
  affected,
  truncated: affected > rows.length,
});
const literal = (x) =>
  /^'(?:[^']|'')*'$/.test(x)
    ? x.slice(1, -1).replaceAll("''", "'")
    : /^(-?[\d.]+|true|false)$/i.test(x)
      ? x
      : undefined;
/** Reads: select columns or count(*) from one table, with simple conditions, order by, limit and offset. Otherwise null. */
function parse(p, sql) {
  const m = sql.match(
    /^select (\*|count\(\*\)|[\w", ]+?) from (?:public\.)?"?(\w+)"?(?: where (.+?))?(?: order by ([\w", ]+?))?(?: limit (\d+))?(?: offset (\d+))?$/i,
  );
  if (!m) return null;
  const [, list, name, where, by, limit, offset] = m,
    t = p.schema.tables.find((x) => x.name === name.toLowerCase());
  if (!t) throw pg("42P01", `relation "${name}" does not exist`);
  const conditions = [];
  for (const part of where?.match(/(?:'(?:[^']|'')*'|[^'])+?(?= and |$)/gi) ?? []) {
    const x = part
      .replace(/^ ?and /i, "")
      .trim()
      .match(/^"?(\w+)"?\s*(is not null|is null|(=|<>|!=|<=|>=|<|>|like|ilike)\s*(.+))$/i);
    if (!x) return null;
    const value = x[3] && literal(x[4]);
    if (x[3] && value === undefined) return null;
    const operator = (x[3] ?? x[2]).toLowerCase().replace("!=", "<>"),
      short = { "=": "eq", "<>": "neq", "<": "lt", "<=": "lte", ">": "gt", ">=": "gte" }[operator] ?? operator;
    conditions.push({
      column: x[1],
      operator,
      value,
      test: condition(t, x[1], x[3] ? `${short}.${value}` : /not/.test(operator) ? "not.is.null" : "is.null"),
    });
  }
  const sorting = [];
  for (const x of by?.split(",") ?? []) {
    const s = x.trim().match(/^"?(\w+)"?(?: (asc|desc))?(?: nulls (first|last))?$/i);
    if (!s) return null;
    const descending = /desc/i.test(s[2] ?? "");
    sorting.push([s[1], descending, s[3] ? /first/i.test(s[3]) : descending]);
  }
  const count = /^count/i.test(list),
    columns =
      count || list === "*"
        ? t.columns
        : list.split(",").map((x) => {
            const wanted = unquote(x.trim()),
              c = t.columns.find((y) => y.name === wanted);
            if (!c) throw pg("42703", `column "${wanted}" does not exist`);
            return c;
          });
  return { t, count, columns, conditions, sorting, limit: limit && Number(limit), offset: Number(offset ?? 0) };
}
export function simpleSelect(p, sql, as) {
  if (/^select now\(\)$/i.test(sql))
    return result([{ name: "now", type: "timestamptz" }], [[now().replace("T", " ").replace("+00:00", "+00")]]);
  const q = parse(p, sql);
  if (!q) return null;
  let rows = visibleRows(p, q.t, as).filter((r) => q.conditions.every((x) => x.test(r)));
  if (q.count) return result([{ name: "count", type: "int8" }], [[String(rows.length)]]);
  rows = sortRows(q.t, rows, q.sorting).slice(q.offset, q.offset + (q.limit ?? Infinity));
  return result(
    q.columns.map((c) => ({ name: c.name, type: c.udt })),
    rows.slice(0, 1000).map((r) => q.columns.map((c) => sqlText(c, r[c.name]))),
    rows.length,
  );
}

// ---- query plans: estimated with the cost rules of Postgres, for the SELECTs above ----
const WIDTH = { bool: 1, int2: 2, int4: 4, date: 4, int8: 8, float8: 8, timestamptz: 8, numeric: 6, uuid: 16 },
  widthOf = (columns) => columns.reduce((a, c) => a + (WIDTH[c.udt] ?? (c.enum ? 4 : 24)), 0),
  pagesOf = (p, t) => Math.max(1, Math.ceil((p.rows[t.name].length * (widthOf(t.columns) + 28)) / 8192)),
  indexCost = (matches, pages) => 8.28 + 0.01 * matches + 0.5 * (Math.min(matches, pages) - 1),
  /** Conditions that an index on their column can answer. */
  indexable = (x) => ["=", "<", "<=", ">", ">="].includes(x.operator);
/** The cheapest way to read the rows: all of them, or with an index. */
function scan(p, { t, conditions }) {
  const rows = p.rows[t.name],
    pages = pagesOf(p, t),
    fits = (list) => rows.filter((r) => list.every((x) => x.test(r))).length,
    best = { cost: pages + 0.01 * rows.length + 0.0025 * rows.length * conditions.length, read: rows.length, pages };
  for (const index of t.indexes) {
    const first = conditions.find((x) => indexable(x) && x.column === indexColumns(index)[0]);
    if (!first || / WHERE /.test(index.def)) continue;
    const read = fits([first]),
      cost = indexCost(read, pages);
    if (cost < best.cost) Object.assign(best, { cost, read, index, first, pages: Math.min(read, pages) + 2 });
  }
  return { ...best, found: fits(conditions) };
}
/** The answer to "explain (analyze, buffers) select ...". */
export function plan(p, sql) {
  const q = parse(p, sql);
  if (!q || q.t.kind !== "table") return null;
  const { t, conditions, sorting } = q,
    s = scan(p, q),
    width = q.count ? 0 : widthOf(q.columns),
    steps = [],
    n = (x, digits = 2) => x.toFixed(digits),
    buffers = `Buffers: shared hit=${s.pages}`,
    write = (list) => {
      const texts = list.map(({ column, operator, value }) => {
        const c = t.columns.find((x) => x.name === column);
        if (value === undefined) return `(${column} ${operator.toUpperCase()})`;
        const sign = { like: "~~", ilike: "~~*" }[operator] ?? operator,
          whole = isNumber(c) && c.type !== "numeric" && !/^numeric/.test(c.type);
        return `(${column} ${sign} ${whole ? value : `'${value.replaceAll("'", "''")}'::${c.type.replace(/\(.*/, "")}`})`;
      });
      return texts.length > 1 ? `(${texts.join(" AND ")})` : texts[0];
    };
  let time = 0.012 + s.read * 0.00016,
    rows = s.found,
    cost = [s.index ? 0.28 : 0, s.cost];
  const step = (name, details, start = 0.011) =>
    steps.unshift([
      `${name}  (cost=${n(cost[0])}..${n(cost[1])} rows=${Math.max(rows, 1)} width=${q.count && steps.length ? 8 : width}) (actual time=${n(start, 3)}..${n(time, 3)} rows=${rows} loops=1)`,
      ...details,
      buffers,
    ]);
  const others = conditions.filter((x) => x !== s.first);
  step(s.index ? `Index Scan using ${s.index.name} on ${t.name}` : `Seq Scan on ${t.name}`, [
    ...(s.index ? [`Index Cond: ${write([s.first])}`] : []),
    ...(others.length ? [`Filter: ${write(others)}`, `Rows Removed by Filter: ${s.read - s.found}`] : []),
  ]);
  if (q.count) {
    cost = [cost[1] + rows * 0.0025, cost[1] + rows * 0.0025 + 0.01];
    time += 0.004 + rows * 0.00005;
    rows = 1;
    step("Aggregate", [], time - 0.001);
  } else {
    const end = Math.min(rows, q.offset + (q.limit ?? Infinity));
    if (sorting.length) {
      const compare = 0.005 * rows * Math.log2(Math.max(Math.min(rows, 2 * end), 2));
      cost = [cost[1] + compare, cost[1] + compare + rows * 0.0025];
      time += 0.01 + rows * 0.0003;
      const total = rows,
        top = end < total / 2;
      if (top) rows = end;
      step(
        "Sort",
        [
          `Sort Key: ${sorting.map(([k, down, first]) => k + (down ? " DESC" : "") + (first === down ? "" : first ? " NULLS FIRST" : " NULLS LAST")).join(", ")}`,
          `Sort Method: ${top ? "top-N heapsort" : "quicksort"}  Memory: ${25 + Math.ceil(((top ? 2 * end : total) * (width + 16)) / 1024)}kB`,
        ],
        time - 0.004,
      );
    }
    if (q.limit !== undefined) {
      const part = (x) => cost[0] + ((cost[1] - cost[0]) * x) / Math.max(s.found, 1);
      cost = [part(Math.min(q.offset, end)), part(end)];
      rows = Math.max(end - q.offset, 0);
      time += 0.003;
      step("Limit", [], sorting.length ? time - 0.005 : 0.012);
    }
  }
  const lines = steps.flatMap(([head, ...details], depth) => [
    depth ? " ".repeat(6 * depth - 4) + "->  " + head : head,
    ...details.map((x) => " ".repeat(6 * depth + 2) + x),
  ]);
  lines.push(`Planning Time: ${n(0.09 + 0.03 * conditions.length, 3)} ms`, `Execution Time: ${n(time + 0.02, 3)} ms`);
  return {
    ...result(
      [{ name: "QUERY PLAN", type: "text" }],
      lines.map((x) => [x]),
    ),
    command: "EXPLAIN",
    affected: 0,
  };
}
/** The answer of the index advisor: an index for the condition that leaves the fewest rows, if it makes the query cheaper. */
export function indexAdvice(p, sql) {
  const q = parse(p, sql);
  if (!q || q.t.kind !== "table") return null;
  const rows = p.rows[q.t.name],
    before = scan(p, q),
    options = q.conditions.filter(indexable).map((x) => ({
      column: x.column,
      finds: rows.filter(x.test).length,
    })),
    best = options.sort((a, b) => a.finds - b.finds)[0],
    helps = best && indexCost(best.finds, pagesOf(p, q.t)) < before.cost;
  return {
    suggestions: helps
      ? [
          {
            table: q.t.name,
            reads: rows.length,
            finds: best.finds,
            sql: `create index on public.${quoteIdent(q.t.name)} (${quoteIdent(best.column)})`,
          },
        ]
      : [],
  };
}
