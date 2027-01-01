// Values of the browser demo: errors in the shape of the server, conversion to the type of a column, comparison.

/** An error in the shape of the server: {code, message, detail, hint}. */
export class Refusal extends Error {
  constructor(status, code, message, detail, hint) {
    super(message);
    this.status = status;
    this.body = { code, message, detail, hint };
  }
}
/** An error like Postgres reports it. */
export const pg = (code, message, detail, hint) => new Refusal(400, code, message, detail, hint);
export const quoteIdent = (x) => (/^[a-z_][a-z0-9_]*$/.test(x) ? x : `"${x.replaceAll('"', '""')}"`);
export const now = () => new Date().toISOString().replace("Z", "+00:00");

export const isNumber = (c) => !c.array && /^(smallint|integer|bigint|numeric|real|double precision)/.test(c.type);
const isTime = (c) => !c.array && /^(timestamp|date)/.test(c.type),
  isJson = (c) => !c.array && /^json/.test(c.type);
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** Turns a value into the way it is stored in a column, or fails like Postgres. */
export function convert(c, v) {
  if (v === null || v === undefined) return null;
  const invalid = () => pg("22P02", `invalid input syntax for type ${c.type.replace(/\(.*/, "")}: "${v}"`);
  if (c.enum && !c.array) {
    if (!c.enum.includes(v)) throw pg("22P02", `invalid input value for enum ${c.enum_name}: "${v}"`);
    return v;
  }
  if (c.array || isJson(c)) return v;
  if (isNumber(c)) {
    const whole = /int/.test(c.type);
    if (!(whole ? /^\s*[+-]?\d+\s*$/ : /^\s*[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?\s*$/i).test(String(v))) throw invalid();
    const n = Number(v),
      [, precision, scale] = c.type.match(/\((\d+),(\d+)\)/) ?? [];
    if (Math.abs(n) >= { smallint: 32768, integer: 2147483648 }[c.type] || Math.abs(n) >= 10 ** (precision - scale))
      throw pg("22003", c.type === "numeric" || scale ? "numeric field overflow" : c.type + " out of range");
    return scale ? n.toFixed(scale) : whole && !Number.isSafeInteger(n) ? String(v).trim() : n;
  }
  if (c.type === "boolean") {
    if (typeof v !== "boolean" && !/^(true|false|t|f)$/i.test(v)) throw invalid();
    return typeof v === "boolean" ? v : /^t/i.test(v);
  }
  if (c.type === "uuid") {
    if (!UUID.test(v)) throw invalid();
    return v.toLowerCase();
  }
  if (isTime(c)) {
    const t = Date.parse(String(v).replace(/(:\d\d(?:\.\d+)?[+-]\d\d)$/, "$1:00"));
    if (isNaN(t)) throw pg("22007", `invalid input syntax for type ${c.type}: "${v}"`);
    if (c.type === "date") return String(v).match(/^\d{4}-\d\d-\d\d/)?.[0] ?? new Date(t).toISOString().slice(0, 10);
    return new Date(t).toISOString().replace("Z", "+00:00");
  }
  return typeof v === "object" ? JSON.stringify(v) : String(v);
}
/** The value of the default expression of a column; an owner stays empty, because the panel is not a user of the app. */
export function defaultValue(c) {
  const d = c.default;
  if (d === null || d === undefined || /^auth\./.test(d)) return null;
  if (/^(now\(\)|CURRENT_(TIMESTAMP|DATE))/i.test(d)) return convert(c, now());
  if (/gen_random_uuid/.test(d)) return crypto.randomUUID();
  const quoted = d.match(/^'([^]*)'(?:::|$)/)?.[1].replaceAll("''", "'");
  if (quoted === undefined) return convert(c, d.replace(/^\((.*)\)$/, "$1"));
  return c.array ? quoted.slice(1, -1).split(",").filter(Boolean) : isJson(c) ? JSON.parse(quoted) : convert(c, quoted);
}
/** The value of a generated column; the demo knows products of columns and the words of texts. */
export function computed(t, c, r) {
  const from = t.columns.filter((x) => x !== c && new RegExp(`\\b${x.name}\\b`).test(c.default));
  if (c.type !== "tsvector")
    return convert(
      c,
      from.reduce((a, x) => a * Number(r[x.name]), 1),
    );
  const places = {};
  (
    from
      .map((x) => r[x.name])
      .join(" ")
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  ).forEach((w, i) => (places[w] ??= []).push(i + 1));
  return Object.keys(places)
    .sort()
    .map((w) => `'${w}':${places[w]}`)
    .join(" ");
}
export const plainText = (v) => (typeof v === "object" ? JSON.stringify(v) : String(v));
/** What values are compared by: numbers, moments, the order of an enum or text. */
export const rank = (c, v) =>
  isNumber(c) ? Number(v) : isTime(c) ? Date.parse(v) : c.enum && !c.array ? c.enum.indexOf(v) : plainText(v);
export const order = (a, b) => (typeof a === "string" ? a.localeCompare(b, "en") : a - b);
/** A value the way psql writes it. */
export function sqlText(c, v) {
  if (v === null || v === undefined) return null;
  if (typeof v === "boolean") return v ? "t" : "f";
  if (c.array && Array.isArray(v))
    return `{${v.map((x) => (/[\s,"{}]/.test(x) || x === "" ? JSON.stringify(x) : x)).join(",")}}`;
  if (typeof v === "object")
    return JSON.stringify(v, null, 1)
      .replace(/\n\s*/g, " ")
      .replace(/([{[]) | ([}\]])/g, "$1$2");
  return /^timestamp/.test(c.type) ? v.replace("T", " ").replace(/\+00:00$/, "+00") : String(v);
}
