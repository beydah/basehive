// The documentation on the website: all pages are made and every link in them, and from the panel, leads somewhere. Needs no server.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = resolve(process.env.BASEHIVE_REPO ?? new URL("..", import.meta.url).pathname.replace(/^\/(\w:)/, "$1"));
let site, pages;
before(() => {
  site = mkdtempSync(join(tmpdir(), "basehive-site-"));
  execFileSync(process.execPath, [join(ROOT, "demo/build.mjs"), join(site, "out")]);
  const dir = join(site, "out/docs");
  pages = Object.fromEntries(
    readdirSync(dir)
      .filter((f) => f.endsWith(".html"))
      .map((f) => [f, readFileSync(join(dir, f), "utf8")]),
  );
});
after(() => rmSync(site, { recursive: true, force: true }));
const ids = (html) => [...html.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]);

test("links, pictures and files of the pages exist", () => {
  assert.ok(Object.keys(pages).length >= 20);
  const bad = [];
  for (const [name, html] of Object.entries(pages)) {
    assert.equal(new Set(ids(html)).size, ids(html).length, `${name}: an id twice`);
    for (const [, link] of html.matchAll(/(?:href|src)="([^"]+)"/g)) {
      if (/^(https?:|mailto:)/.test(link)) continue;
      const [file, part] = link.split("#"),
        target = file || name;
      if (!existsSync(join(site, "out/docs", dirname(target), target.split("/").at(-1)))) bad.push(`${name}: ${link}`);
      else if (part && !ids(pages[target]).includes(part)) bad.push(`${name}: ${link} (no such heading)`);
    }
  }
  assert.deepEqual(bad, []);
});

test("no Markdown is left over, and no page needs inline scripts or styles", () => {
  for (const [name, html] of Object.entries(pages)) {
    const text = html.replace(/<(code|script)\b[^]*?<\/\1>/g, "").replace(/<[^>]+>/g, "");
    assert.doesNotMatch(text, /\*\*|\]\(|`|[\uE000]/, name);
    assert.doesNotMatch(html, /<script(?![^>]* src=)|<style| style=| on[a-z]+="/, name);
  }
});

test("text from the files cannot become HTML", async () => {
  const { render } = await import(pathToFileURL(join(ROOT, "demo/docs.mjs"))),
    { html, headings } = render(
      "# A\n\n## What & why `x`\n\n<img src=x onerror=alert(1)> [a **b** `c<d>`](updates.md#coolify) and \"q\"\n\n| a | b |\n| --- | --- |\n| `x \\| y` | <b>z</b> |\n\n1. one\n   more\n2. two\n\n```sql\nselect '<b>'; -- no\n```\n",
    );
  assert.doesNotMatch(html, /<(img|b)\b/);
  assert.match(html, /<a href="updates\.html#coolify">a <strong>b<\/strong> <code>c&lt;d&gt;<\/code><\/a>/);
  assert.match(html, /<code>x \| y<\/code>/);
  assert.match(html, /<span class="tok-string">'&lt;b&gt;'<\/span>; <span class="tok-comment">-- no<\/span>/);
  assert.equal(headings[1].id, "what--why-x");
  assert.throws(() => render("[a](nowhere.md)"), /leads nowhere/);
});

test("the help links of the panel lead to a page", () => {
  const assets = join(ROOT, "internal/app/panel/assets"),
    links = readdirSync(assets)
      .filter((f) => f.endsWith(".js"))
      .flatMap((f) => [...readFileSync(join(assets, f), "utf8").matchAll(/docsPage\("([^"]+)"\)/g)].map((m) => m[1]));
  assert.ok(links.length >= 3);
  for (const link of links) {
    const [page, part] = link.split("#");
    assert.ok(pages[page + ".html"], link);
    if (part) assert.ok(ids(pages[page + ".html"]).includes(part), link);
  }
});
