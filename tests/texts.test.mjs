// Every text of the panel exists in every language, and the dictionaries hold nothing that is not used any more.
// (The texts of the server are checked by internal/app/i18n_test.go.)
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { parse } from "acorn";
import { full } from "acorn-walk";

const DIR =
  process.env.BASEHIVE_PANEL ??
  new URL("../internal/app/panel/assets/", import.meta.url).pathname.replace(/^\/(\w:)/, "$1");
const read = (f) => readFileSync(`${DIR}/${f}`, "utf8");
const used = new Map();
const odd = [];

for (const file of readdirSync(DIR).filter((f) => f.endsWith(".js"))) {
  const collect = (n) => {
    if (n.type === "Literal" && typeof n.value === "string") used.set(n.value, file);
    else if (n.type === "TemplateLiteral" && !n.expressions.length) used.set(n.quasis[0].value.cooked, file);
    else if (n.type === "ConditionalExpression") [n.consequent, n.alternate].forEach(collect);
    else if (n.type === "LogicalExpression") [n.left, n.right].forEach(collect);
    else odd.push(`${file}:${n.loc.start.line}`);
  };
  full(parse(read(file), { sourceType: "module", ecmaVersion: "latest", locations: true }), (n) => {
    if (n.type === "CallExpression" && n.callee.name === "msg") collect(n.arguments[0]);
  });
}

test("texts are written out where they are used", () => {
  assert.deepEqual(odd, [], "msg() needs a plain text, not a variable: otherwise nobody notices a missing translation");
  assert.ok(used.size > 1000, `only ${used.size} texts found`);
});

const args = (s) => [...new Set([...s.matchAll(/\{(\d)\}/g)].map((m) => m[1]))].sort().join();
for (const file of readdirSync(`${DIR}/i18n`).filter((f) => !f.endsWith(".server.json")))
  test(`${file} is complete`, () => {
    const words = JSON.parse(read("i18n/" + file));
    assert.deepEqual(
      [...used.keys()].filter((x) => !words[x]),
      [],
      "missing",
    );
    assert.deepEqual(
      Object.keys(words).filter((x) => !used.has(x)),
      [],
      "not used any more",
    );
    assert.deepEqual(
      Object.entries(words)
        .filter(([k, v]) => args(k) !== args(v))
        .map(([k]) => k),
      [],
      "the arguments differ",
    );
  });
