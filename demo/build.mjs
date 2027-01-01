// The website: copies the panel to demo/dist, adds the demo scripts and the recorded data, and below docs/ the documentation. Any static web server can show the result,
// also below a path like /basehive/.   node demo/build.mjs [target folder]
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildDocs } from "./docs.mjs";

const here = dirname(fileURLToPath(import.meta.url)),
  panel = resolve(process.env.PANEL_DIR ?? join(here, "../internal/app/panel")),
  dist = resolve(process.argv[2] ?? join(here, "dist"));
const files = (dir) =>
  readdirSync(dir, { recursive: true })
    .map((x) => join(dir, x))
    .filter((x) => statSync(x).isFile())
    .sort();

// Like on the server the folder name contains a hash: after an update nobody gets a mix of old and new files.
const scripts = readdirSync(here).filter((x) => /^demo.*\.js(on)?$/.test(x)),
  hash = createHash("sha256");
for (const f of [
  ...files(panel),
  ...scripts.map((x) => join(here, x)),
  ...files(join(here, "data")),
  ...files(join(here, "docs")),
])
  hash.update(readFileSync(f));
const assets = `assets/${hash.digest("hex").slice(0, 12)}`;

rmSync(dist, { recursive: true, force: true });
mkdirSync(join(dist, assets), { recursive: true });
cpSync(join(panel, "assets"), join(dist, assets), { recursive: true });
for (const x of scripts) cpSync(join(here, x), join(dist, assets, x));
cpSync(join(here, "data"), join(dist, assets, "data"), { recursive: true });

// The policy of the panel (panel.go) as a tag: the browser itself makes sure that nothing but the own files is loaded.
const policy =
  "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; form-action 'none'; base-uri 'none'";
const page = readFileSync(join(panel, "index.html"), "utf8"),
  shell = /( *)<script type="module" src="assets\/shell\.js"><\/script>/;
if (!shell.test(page)) throw new Error("index.html: the script tag of shell.js was not found");
writeFileSync(
  join(dist, "index.html"),
  page
    .replace(
      '<meta charset="utf-8" />',
      (x) => `${x}\n    <meta http-equiv="Content-Security-Policy" content="${policy}" />`,
    )
    // unlike a real panel the demo may be found by search engines
    .replace(
      '<meta name="robots" content="noindex, nofollow" />',
      '<meta name="description" content="Try the BaseHive panel in your browser: a light, self-hosted backend on Postgres. Sample data, nothing to install." />',
    )
    .replace(shell, (x, space) => `${space}<script type="module" src="assets/demo.js"></script>\n${x}`)
    .replaceAll('"assets/', `"${assets}/`),
);
const { ICONS } = await import(pathToFileURL(join(panel, "assets/icons.js"))),
  pages = buildDocs({ dist, assets, policy, icons: ICONS });
writeFileSync(join(dist, ".nojekyll"), ""); // GitHub Pages: serve the files as they are

const all = files(dist);
console.log(
  `${dist}: ${pages} pages of documentation, ${all.length} files, ${(all.reduce((a, f) => a + statSync(f).size, 0) / 1024).toFixed(0)} KB`,
);
