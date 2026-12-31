// The panel has no build step; a typo would only show in the browser. Needs no server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const K = process.env.BASEHIVE_PANEL ?? new URL("../internal/app/panel/assets/", import.meta.url),
  D = K instanceof URL ? K : new URL(`file:///${K.replace(/\\/g, "/").replace(/\/?$/, "/")}`);
const files = readdirSync(D).filter((x) => x.endsWith(".js")),
  text = Object.fromEntries(files.map((x) => [x, readFileSync(new URL(x, D), "utf8")]));
const exportsOf = (m) =>
  new Set(
    [...m.matchAll(/^export (?:async )?(?:function\*?|const|let|class) ([\w$]+)/gm)]
      .map((x) => x[1])
      .concat(
        [...m.matchAll(/^export \{([^}]+)\}/gm)].flatMap((x) =>
          x[1].split(",").map((y) => y.trim().split(" as ").at(-1)),
        ),
      ),
  );

test("panel files parse", () => {
  for (const x of files) execFileSync(process.execPath, ["--check", "--input-type=module"], { input: text[x] });
});
test("every imported name is exported by its source", () => {
  for (const x of files)
    for (const [, names, source] of text[x].matchAll(/^import \{([^}]+)\} from "\.\/([^"]+)";/gm))
      for (const name of names
        .split(",")
        .map((y) => y.trim().split(" as ")[0])
        .filter(Boolean))
        assert.ok(exportsOf(text[source]).has(name), `${x}: ${name} is missing in ${source}`);
});
test("every page function the shell opens exists", () => {
  const l = [...text["shell.js"].matchAll(/\["([a-z]+)", "([a-z][\w$]*)"\]/g)].filter((x) => text[x[1] + ".js"]);
  assert.ok(l.length > 10);
  for (const [, d, f] of l) assert.ok(exportsOf(text[d + ".js"]).has(f), `${d}.js: ${f}`);
});
test("innerHTML and the browser's own dialogs are not used", () => {
  for (const x of files)
    assert.doesNotMatch(
      text[x],
      /\.innerHTML|insertAdjacentHTML|document\.write|\beval\(|[^.\w]alert\(|[^.\w]confirm\(|[^.\w]prompt\(/,
      x,
    );
});
