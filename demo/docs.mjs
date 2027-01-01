// Turns the Markdown files of the documentation into pages of the website, below docs/ of the target folder. No packages:
// the files use a small part of Markdown, and a link that leads nowhere stops the build. Called by build.mjs.
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), ".."),
  REPO = "https://github.com/beydah/basehive",
  SITE = "https://beydah.github.io/basehive/docs/";
const read = (f) => readFileSync(join(root, f), "utf8").replaceAll("\r\n", "\n");

// file in the repository → name of its page
const PAGES = new Map([
  ["docs/README.md", "index"],
  ...readdirSync(join(root, "docs"))
    .filter((f) => f.endsWith(".md") && f !== "README.md")
    .map((f) => ["docs/" + f, f.slice(0, -3)]),
  ["internal/app/guide.md", "management-api"],
  ["SECURITY.md", "security"],
  ["CHANGELOG.md", "changelog"],
]);

export const escape = (s) =>
  s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
/** The id GitHub gives a heading, so that a link works there and here. */
const slug = (t) =>
  t
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/ /g, "-");
const plain = (t) =>
  t
    .replace(/!?\[([^\]]*)\](?:\([^)]*\)|\[[^\]]*\])/g, "$1")
    .replace(/\[([^\]]+)\]/g, "$1")
    .replace(/\*\*|`/g, "")
    .replace(/(^|\W)\*([^*\s][^*]*)\*/g, "$1$2");

const WORDS = {
  js: "import|from|const|let|await|async|new|return|if|else|for|of|function|export|throw|true|false|null",
  sql: "select|insert|into|values|update|set|delete|from|where|and|or|not|null|create|table|policy|on|for|to|using|with|check|as|in|is|exists|order|by|limit|primary|key|references|default|generated|always|identity|function|returns|language|security|invoker|definer|grant|execute|revoke|alter|enable|row|level|add|constraint|exclude|index|extension|begin|end|if|true|false|public|authenticated|anon",
};
/** Colors for comments, strings and keywords. */
function paint(code, lang) {
  const comment = { sql: "--[^\\n]*", js: "//[^\\n]*" }[lang] ?? "(?<=^|\\s)#[^\\n]*";
  if (lang === "text" || !lang) return escape(code);
  const words = WORDS[lang] ? `\\b(?:${WORDS[lang]})\\b` : "(?!)",
    token = new RegExp(`(${comment})|('[^'\\n]*'|"[^"\\n]*"|\`[^\`]*\`)|(${words})`, lang === "sql" ? "gim" : "gm");
  let out = "",
    at = 0;
  for (const m of code.matchAll(token)) {
    const kind = m[1] ? "comment" : m[2] ? "string" : "keyword";
    out += `${escape(code.slice(at, m.index))}<span class="tok-${kind}">${escape(m[0])}</span>`;
    at = m.index + m[0].length;
  }
  return out + escape(code.slice(at));
}

/** One file as HTML, with its headings and the links that have to be checked. */
export function render(source, file = "docs/README.md") {
  const headings = [],
    links = [],
    used = {},
    references = {},
    texts = []; // for the search: one per section
  source = source.replace(/^\[([^\]]+)\]: (\S+)$/gm, (_, name, url) => ((references[name.toLowerCase()] = url), ""));

  const href = (url) => {
    if (/^(https?:|mailto:)/.test(url)) return url;
    const [path, part] = url.split("#"),
      target = path ? posix.join(posix.dirname(file), path) : file,
      page = PAGES.get(target);
    if (page) {
      links.push({ page, part, url });
      return (path ? page + ".html" : "") + (part ? "#" + part : "");
    }
    if (!existsSync(join(root, target))) throw new Error(`${file}: ${url} leads nowhere`);
    return `${REPO}/blob/main/${target}${part ? "#" + part : ""}`;
  };
  const link = (text, url) => {
    const to = href(url);
    return `<a href="${escape(to)}"${/^https?:/.test(to) ? ' rel="noreferrer"' : ""}>${text}</a>`;
  };
  const inline = (text) => {
    const kept = [],
      keep = (html) => `\uE000${kept.push(html) - 1}\uE000`;
    let s = text.replace(/`([^`]+)`/g, (_, c) => keep(`<code>${escape(c)}</code>`));
    s = escape(s)
      .replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_, alt, src) => keep(`<img src="${src}" alt="${alt}" loading="lazy" />`))
      .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, t, url) => keep(`<a>${t}\uE000${url.replaceAll("&amp;", "&")}`))
      .replace(/\[([^\]]+)\](?:\[\])?(?!\()/g, (all, t) =>
        references[t.toLowerCase()] ? keep(`<a>${t}\uE000${references[t.toLowerCase()]}`) : all,
      )
      .replace(/(?<![\w"=/])https?:\/\/[^\s<>)|]+[^\s<>)|.,;:]/g, (url) =>
        keep(link(url, url.replaceAll("&amp;", "&"))),
      )
      .replace(/\*\*([^*]+(?:\*(?!\*)[^*]+)*)\*\*/g, "<strong>$1</strong>")
      .replace(/(?<![*\w])\*([^*\s](?:[^*]*[^*\s])?)\*(?![*\w])/g, "<em>$1</em>");
    // a link can hold code or bold text, and bold text a link
    for (let n = 0; n < 4 && s.includes("\uE000"); n++)
      s = s.replace(/\uE000(\d+)\uE000/g, (_, i) => {
        const html = kept[i];
        if (!html.startsWith("<a>")) return html;
        const cut = html.lastIndexOf("\uE000"),
          label = html.slice(3, cut).replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
        return link(label, html.slice(cut + 1));
      });
    return s;
  };

  const say = (t) => texts.at(-1)?.words.push(t);
  function blocks(lines) {
    let out = "";
    for (let i = 0; i < lines.length;) {
      const l = lines[i];
      let m;
      if (!l.trim()) i++;
      else if ((m = l.match(/^```(\w*)(.*)$/))) {
        const end = lines.findIndex((x, n) => n > i && x.startsWith("```"));
        if (end < 0) throw new Error(`${file}: a code block does not end`);
        const code = lines.slice(i + 1, end).join("\n");
        out += `<div class="code-field"><pre class="code" tabindex="0"><code>${paint(code, m[1])}</code></pre></div>\n`;
        say(code);
        i = end + 1;
      } else if ((m = l.match(/^(#{1,6}) (.+)$/))) {
        const text = plain(m[2]),
          base = slug(text),
          n = (used[base] = (used[base] ?? -1) + 1),
          id = n ? `${base}-${n}` : base,
          level = m[1].length;
        headings.push({ level, id, text });
        texts.push({ id: level === 1 ? "" : id, title: text, words: [] });
        out +=
          level === 1
            ? `<h1>${inline(m[2])}</h1>\n`
            : `<h${level} id="${id}">${inline(m[2])}<a class="anchor" href="#${id}" aria-label="Link to this section">#</a></h${level}>\n`;
        i++;
      } else if (l.startsWith("|")) {
        const rows = [];
        for (; i < lines.length && lines[i].startsWith("|"); i++)
          rows.push(
            lines[i]
              .replace(/^\||\|\s*$/g, "")
              .split(/(?<!\\)\|/)
              .map((x) => x.trim().replaceAll("\\|", "|")),
          );
        const row = (cells, tag) => `<tr>${cells.map((c) => `<${tag}>${inline(c)}</${tag}>`).join("")}</tr>`;
        if (!rows[1]?.every((c) => /^:?-+:?$/.test(c))) throw new Error(`${file}: a table without a head: ${l}`);
        if (rows.some((r) => r.length !== rows[0].length))
          throw new Error(`${file}: a row of the table "${rows[0].join(" | ")}" has another number of cells`);
        rows.slice(2).forEach((r) => say(plain(r.join(" "))));
        out += `<div class="scroll-x" tabindex="0" role="region" aria-label="Table"><table><thead>${row(rows[0], "th")}</thead><tbody>${rows
          .slice(2)
          .map((r) => row(r, "td"))
          .join("")}</tbody></table></div>\n`;
      } else if (l.startsWith(">")) {
        const quote = [];
        for (; i < lines.length && lines[i].startsWith(">"); i++) quote.push(lines[i].replace(/^> ?/, ""));
        out += `<blockquote>${blocks(quote)}</blockquote>\n`;
      } else if ((m = l.match(/^(?:([-*])|(\d+)\.) /))) {
        const ordered = !!m[2],
          item = ordered ? /^\d+\. / : /^[-*] /,
          items = [],
          start = ordered ? Number(m[2]) : 1;
        let loose = false;
        for (; i < lines.length; i++) {
          const x = lines[i];
          if (item.test(x)) items.push([x.replace(item, "")]);
          else if (/^ {2,}\S/.test(x)) items.at(-1).push(x.replace(/^ {2,3}/, ""));
          else if (!x.trim() && /^ {2,}\S/.test(lines[i + 1] ?? "")) (items.at(-1).push(""), (loose = true));
          else if (!x.trim() && item.test(lines[i + 1] ?? "")) loose = true;
          else break;
        }
        const tag = ordered ? "ol" : "ul";
        out += `<${tag}${start > 1 ? ` start="${start}"` : ""}>${items
          .map((x) => {
            const html = blocks(x).trim();
            return `<li>${loose ? html : html.replace(/^<p>([^]*?)<\/p>/, "$1")}</li>`;
          })
          .join("")}</${tag}>\n`;
      } else {
        const text = [];
        for (; i < lines.length && lines[i].trim() && !/^(```|#{1,6} |\||>|[-*] |\d+\. )/.test(lines[i]); i++)
          text.push(lines[i]);
        if (!text.length) throw new Error(`${file}: cannot read "${l}"`);
        say(plain(text.join(" ")));
        const picture = text.length === 1 && /^!\[[^\]]*\]\([^)]+\)$/.test(text[0]);
        out += picture ? `<figure>${inline(text[0])}</figure>\n` : `<p>${inline(text.join("\n"))}</p>\n`;
      }
    }
    return out;
  }
  const html = blocks(source.split("\n"));
  return { html, headings, links, texts };
}

/** The menu: the tables of docs/README.md, in their order. */
function menu() {
  const groups = [];
  for (const l of read("docs/README.md").split("\n")) {
    const title = l.match(/^## (.+)/),
      row = l.match(/^\| \[([^\]]+)\]\(([^)]+)\)/);
    if (title) groups.push([title[1], []]);
    else if (row) groups.at(-1)[1].push([PAGES.get(posix.join("docs", row[2])), row[1]]);
  }
  return groups;
}

const icon = (shapes, size = 17) =>
  `<svg class="icon" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${shapes
    .map((s) =>
      typeof s === "string"
        ? `<path d="${s}"/>`
        : s.length === 3
          ? `<circle cx="${s[0]}" cy="${s[1]}" r="${s[2]}"/>`
          : `<rect x="${s[0]}" y="${s[1]}" width="${s[2]}" height="${s[3]}" rx="${s[4]}"/>`,
    )
    .join("")}</svg>`;

/** dist: target folder; assets: folder of the scripts and styles in it; policy: Content-Security-Policy; icons: of the panel. */
export function buildDocs({ dist, assets, policy, icons }) {
  const out = join(dist, "docs"),
    groups = menu(),
    order = [["index", "Overview"], ...groups.flatMap((g) => g[1])],
    pages = new Map([...PAGES].map(([file, name]) => [name, { file, ...render(read(file), file) }]));
  for (const [name, p] of pages) {
    if (name !== "index" && !order.some((x) => x[0] === name))
      throw new Error(`${p.file} is missing in docs/README.md`);
    for (const { page, part, url } of p.links)
      if (part && !pages.get(page).headings.some((x) => x.id === part))
        throw new Error(`${p.file}: ${url}: no such heading`);
  }
  mkdirSync(join(out, "images"), { recursive: true });
  for (const { html } of pages.values())
    for (const [, image] of html.matchAll(/<img src="(images\/[^"]+)"/g))
      cpSync(join(root, "docs", image), join(out, image));
  for (const f of ["docs.css", "docs.js"]) cpSync(join(root, "demo/docs", f), join(dist, assets, f));

  for (const [name, p] of pages) {
    const at = order.findIndex((x) => x[0] === name),
      title = order[at][1],
      nav = (x) => `<a href="${x[0]}.html"${x[0] === name ? ' aria-current="page"' : ""}>${escape(x[1])}</a>`,
      parts = p.headings.filter((x) => x.level === 2),
      about = (p.texts[0].words[0] ?? "").slice(0, 200),
      step = (x, text, cls) =>
        x
          ? `<a class="${cls}" href="${x[0]}.html"><span class="mute">${text}</span>${escape(x[1])}</a>`
          : "<span></span>",
      a = "../" + assets;
    writeFileSync(
      join(out, name + ".html"),
      `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta http-equiv="Content-Security-Policy" content="${policy}" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="dark light" />
    <meta name="description" content="${escape(about)}" />
    <title>${name === "index" ? "BaseHive documentation" : `${escape(title)} · BaseHive documentation`}</title>
    <link rel="canonical" href="${SITE}${name === "index" ? "" : name + ".html"}" />
    <link rel="icon" href="${a}/logo.svg" type="image/svg+xml" />
    <link rel="preload" href="${a}/geist.woff2" as="font" type="font/woff2" crossorigin />
    <script src="${a}/theme.js"></script>
    <link rel="stylesheet" href="${a}/panel.css" />
    <link rel="stylesheet" href="${a}/docs.css" />
    <script type="module" src="${a}/docs.js"></script>
  </head>
  <body class="docs">
    <a class="btn skip" href="#text">Skip to the text</a>
    <header>
      <button type="button" class="btn glyph menu-button" aria-label="Menu" aria-expanded="false" aria-controls="menu">${icon(icons.menu)}</button>
      <a class="logo" href="index.html"><img src="${a}/logo.svg" alt="" width="26" height="26" />BaseHive <span class="mute">Docs</span></a>
      <form class="find" role="search">
        <label class="sr-only" for="q">Search the documentation</label>
        <input class="input" id="q" type="search" placeholder="Search…" autocomplete="off" role="combobox" aria-expanded="false" aria-controls="found" />
        <div id="found" role="listbox" aria-label="Search results" hidden></div>
      </form>
      <a class="btn wide-only" href="../index.html">Try the panel</a>
      <a class="btn wide-only" href="${REPO}">GitHub</a>
      <button type="button" class="btn glyph theme-button" aria-label="Change theme">${icon(icons.sun)}</button>
    </header>
    <div class="frame">
      <nav id="menu" aria-label="Documentation">
        ${nav(order[0])}
        ${groups.map(([g, l]) => `<h2>${escape(g)}</h2>\n        ${l.map(nav).join("\n        ")}`).join("\n        ")}
        <div class="narrow-only"><a href="../index.html">Try the panel</a><a href="${REPO}">GitHub</a></div>
      </nav>
      <main id="text" tabindex="-1">
        <article class="prose">
${p.html}        </article>
        <footer>
          <div class="steps-between">${step(order[at - 1], "Before", "before")}${step(order[at + 1], "Next", "next")}</div>
          <p class="mute">Something wrong or missing? <a href="${REPO}/edit/main/${p.file}" rel="noreferrer">Improve this page on GitHub</a></p>
        </footer>
      </main>
      ${parts.length > 1 ? `<aside aria-label="On this page"><h2>On this page</h2>${parts.map((x) => `<a href="#${x.id}">${escape(x.text)}</a>`).join("")}</aside>` : "<span></span>"}
    </div>
  </body>
</html>
`,
    );
  }
  const index = order.flatMap(([name, title]) =>
    pages.get(name).texts.map((x) => ({
      page: name,
      title,
      part: x.id,
      head: x.title,
      text: x.words.join(" ").replace(/\s+/g, " "),
    })),
  );
  writeFileSync(join(dist, assets, "docs.json"), JSON.stringify(index));
  return pages.size;
}
