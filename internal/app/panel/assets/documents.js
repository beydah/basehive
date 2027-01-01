// Documents: texts that are found by words and by meaning (RAG). The tables and the search come from the template "rag".
import { msg, lang, serverText } from "./i18n.js";
import {
  h,
  $,
  q,
  icon,
  button,
  iconButton,
  field,
  textInput,
  textArea,
  selectBox,
  searchBox,
  dialog,
  confirmDialog,
  toast,
  emptyState,
  pageHeader,
  table,
  badge,
  errorText,
  flatten,
  fold,
  formatDate,
  formatNumber,
  formatWhen,
  later,
} from "./core.js";
import { applyTemplate } from "./templates.js";

const MOST_BYTES = 2e6; // the server takes no more text for one document

export async function documents(c) {
  return c.path[0] ? documentPage(c, c.path[0]) : documentList(c);
}
const intro = (...extra) =>
  pageHeader(
    msg("Documents"),
    msg("Texts that your app and your agents can search, by words and by meaning."),
    ...extra,
  );

// ---- list, adding and searching ----
async function documentList(c) {
  const [first, ai] = await Promise.all([c.api("/documents"), c.api("/ai")]),
    canWrite = c.can("data");
  if (!first.installed) return [intro(), setUp(c)];
  const list = h("div"),
    found = h("section.stack", { hidden: true, "aria-live": "polite" });
  let query = "",
    drawn = "";
  const draw = (r) => {
    const now = JSON.stringify(r);
    if (now !== drawn) list.replaceChildren(documentTable(c, r, ai, query, load));
    drawn = now;
    if (ai.provider && r.documents.some((x) => x.embedded < x.chunks)) again();
  };
  const load = async () => draw(await c.api("/documents?q=" + q(query))),
    again = later(c, 3, load);
  draw(first);
  let timer;
  const search = searchBox(msg("Search by title or source"), "", (v) => {
    query = v;
    clearTimeout(timer);
    timer = setTimeout(load, 250);
  });
  return [
    intro(),
    aiHint(c, ai),
    h("div.grid-2", {}, canWrite && addCard(c, load), searchCard(c, ai, found)),
    found,
    h(
      "section.stack.tight",
      {},
      h("div.row", {}, h("h2", {}, msg("All documents")), first.total > 6 && h("span.push", {}, search)),
      list,
    ),
  ];
}
/** What is missing for the search by meaning, with the way to the settings. */
function aiHint(c, ai) {
  const text = !ai.provider
    ? msg("No AI provider is set up, so the search works by words only.")
    : !ai.tables.some((t) => t.table === "chunks")
      ? msg("New documents do not get vectors automatically, so the search finds them by words only.")
      : "";
  return (
    text &&
    h(
      "div.notice.info",
      {},
      icon("info"),
      h("span", {}, text),
      h("a.push", { href: c.on + "/settings/ai" }, msg("AI settings")),
    )
  );
}
function setUp(c) {
  return emptyState(
    "documents",
    msg("Search your own texts"),
    msg(
      "Adds the tables “documents” and “chunks” and a search function to your database. Signed-in users of your app can read them; you can change that in the policies.",
    ),
    c.can("schema")
      ? button(
          ["plus", msg("Set up")],
          async () => {
            await applyTemplate(c.api, "rag");
            await c.schema(true);
            toast(msg("Tables added"));
            c.reload();
          },
          "primary",
        )
      : h("span.mute", {}, msg("Ask the project owner to set it up.")),
  );
}
function documentTable(c, { documents: rows, total }, ai, query, load) {
  if (!rows.length)
    return query
      ? emptyState("search", msg("No matches"))
      : emptyState("documents", msg("No documents yet"), msg("Example: help pages, product texts, house rules."));
  const vectors = (x) =>
    x.embedded >= x.chunks
      ? badge(msg("by words and meaning"), "good")
      : ai.provider
        ? h(
            "div.row.start.tight",
            {},
            h("div.meter", {}, h("i", { style: { width: (x.embedded / x.chunks) * 100 + "%" } })),
            h("span.mute", {}, msg("{0} of {1} vectors", x.embedded, x.chunks)),
          )
        : badge(msg("by words"));
  return h(
    "div.stack.tight",
    {},
    table(
      [msg("Document"), msg("Size"), msg("Found"), msg("Updated"), ""],
      rows.map((x) =>
        h(
          "tr",
          {},
          h(
            "td.grow-cell",
            {},
            h("a", { href: `${c.on}/documents/${q(x.id)}` }, x.title),
            x.source && h("span.hint.long", {}, x.source),
          ),
          h(
            "td",
            {},
            msg("{0} {0|part|parts}", x.chunks),
            h("span.hint", {}, msg("{0} characters", formatNumber(x.characters))),
          ),
          h("td", {}, vectors(x)),
          h("td.mute", {}, formatWhen(x.updated_at)),
          h(
            "td",
            {},
            h(
              "div.row",
              {},
              c.can("data") &&
                iconButton(
                  "bin",
                  msg("Delete {0}", x.title),
                  async () => (await deleteDocument(c, x)) && load(),
                  "danger",
                ),
            ),
          ),
        ),
      ),
      "stacked compact",
    ),
    !query && total > rows.length && h("p.mute", {}, msg("The latest {0} of {1} are shown.", rows.length, total)),
  );
}
async function deleteDocument(c, x) {
  if (
    !(await confirmDialog(
      msg("Delete this document?"),
      msg("“{0}” and its parts are deleted permanently and no longer found.", x.title),
    ))
  )
    return false;
  await c.api("/documents/" + q(x.id), { method: "DELETE" });
  toast(msg("Document deleted"));
  return true;
}

// ---- adding ----
function addCard(c, added) {
  const input = h("input", {
      type: "file",
      accept: ".md,.markdown,.txt,.html,.htm,.csv",
      multiple: true,
      hidden: true,
      onchange: () => {
        const files = [...input.files];
        input.value = "";
        addFiles(files);
      },
    }),
    results = h("ul.job-log.short", { "aria-live": "polite", hidden: true });
  const addFiles = async (files) => {
    const lines = files.map((file) => {
      const state = h("span.mute", {}, msg("waiting")),
        el = h("li", {}, icon("clock", 16, "mute"), h("span.long", {}, h("b", {}, file.name), " ", state));
      return { file, el, state };
    });
    results.replaceChildren(...lines.map((x) => x.el));
    results.hidden = false;
    let good = 0;
    for (const { file, el, state } of lines) {
      const finish = (glyph, cls, text) => {
        el.className = "";
        el.prepend(icon(glyph, 16, cls));
        state.textContent = text;
      };
      el.firstChild.remove();
      el.className = "running";
      try {
        const done = await c.api.post("/documents", { ...(await readDocument(file)), source: file.name });
        good++;
        finish("check", "ok", resultText(done));
      } catch (e) {
        finish("warning", "cell-text", errorText(e));
      }
    }
    if (good) await added();
  };
  const zone = h(
    "div.drop-zone",
    {
      ondragover: (e) => {
        e.preventDefault();
        zone.classList.add("hovering");
      },
      ondragleave: () => zone.classList.remove("hovering"),
      ondrop: (e) => {
        e.preventDefault();
        zone.classList.remove("hovering");
        if (e.dataTransfer.files.length) addFiles([...e.dataTransfer.files]);
      },
    },
    icon("upload", 24),
    h("p", {}, msg("Drop .md, .txt, .html or .csv files here")),
    h(
      "div.row",
      {},
      button(msg("Choose files"), () => input.click()),
      button(msg("Paste text"), async () => (await pasteDialog(c)) && added()),
    ),
  );
  return h(
    "section.card.stack",
    {},
    h("h2", {}, msg("Add documents")),
    input,
    zone,
    results,
    h("p.hint", {}, msg("Adding a file with the same name again replaces the earlier version.")),
  );
}
const resultText = (r) =>
  r.replaced
    ? msg("replaced, {0} {0|part|parts}, {1} unchanged", r.chunks, r.reused)
    : msg("added, {0} {0|part|parts}", r.chunks);
async function pasteDialog(c) {
  const title = textInput({ required: true, maxlength: 300, placeholder: msg("Returns and refunds") }),
    source = textInput({ class: "mono", placeholder: "https://example.com/help/returns" }),
    text = textArea({ rows: 14, required: true });
  let result;
  await dialog(
    msg("Paste text"),
    [
      field(msg("Title"), title),
      field(msg("Text"), text, msg("Headings such as “# Costs” help the search to find the right part.")),
      field(
        msg("Source (optional)"),
        source,
        msg("Where it comes from, for example an address. The same source again replaces the document."),
      ),
    ],
    {
      cls: "drawer",
      primary: msg("Add"),
      save: async () => {
        checkSize(text.value);
        result = await c.api.post("/documents", {
          title: title.value.trim(),
          text: text.value,
          ...(source.value.trim() && { source: source.value.trim() }),
        });
      },
    },
  );
  if (result) toast(`${title.value.trim()}: ${resultText(result)}`);
  return result;
}
function checkSize(text) {
  if (!text.trim()) throw new Error(msg("There is no text in it."));
  if (new Blob([text]).size > MOST_BYTES) throw new Error(msg("The text is larger than 2 MB. Split it and try again."));
}
/** Title and text of a file. The name without its ending is the title, unless the text has a better one. */
async function readDocument(file) {
  const [, name, ending] = file.name.match(/^(.*?)\.(\w+)$/) ?? [];
  if (!/^(md|markdown|txt|html?|csv)$/i.test(ending ?? ""))
    throw new Error(msg("Only .md, .txt, .html and .csv can be read. Save other files as text first."));
  if (file.size > 10 * MOST_BYTES) throw new Error(msg("The text is larger than 2 MB. Split it and try again."));
  const bytes = await file.arrayBuffer();
  let text, title;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    text = new TextDecoder(lang === "tr" ? "windows-1254" : "windows-1252").decode(bytes); // old editors
  }
  if (/^html?$/i.test(ending)) [title, text] = readHtml(text);
  else if (/^(md|markdown)$/i.test(ending)) title = text.match(/^# +(.+)$/m)?.[1].trim();
  checkSize(text);
  return { title: (title || name).slice(0, 300), text };
}
const BLOCK = /^(P|DIV|SECTION|ARTICLE|UL|OL|DL|DT|DD|TABLE|TR|PRE|BLOCKQUOTE|FIGURE|BR|HR)$/;
/** The readable text of a page; its headings stay headings. The page is parsed but never shown, so nothing in it runs. */
function readHtml(html) {
  const page = new DOMParser().parseFromString(html, "text/html"),
    out = [];
  page.querySelectorAll("script, style, noscript, template, svg, nav, footer").forEach((x) => x.remove());
  const walk = (parent) => {
    for (const x of parent.childNodes) {
      if (x.nodeType === Node.TEXT_NODE) out.push(x.data.replace(/\s+/g, " "));
      if (x.nodeType !== Node.ELEMENT_NODE) continue;
      const level = x.tagName.match(/^H([1-6])$/)?.[1],
        block = level || BLOCK.test(x.tagName);
      if (level) out.push(`\n\n${"#".repeat(level)} `);
      else if (x.tagName === "LI") out.push("\n- ");
      else if (block) out.push("\n");
      else if (/^T[DH]$/.test(x.tagName)) out.push(" ");
      walk(x);
      if (block) out.push("\n");
    }
  };
  walk(page.body);
  const text = out
    .join("")
    .replace(/[ \t]*\n[ \t]*/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return [page.title.trim(), text];
}

// ---- trying the search ----
function searchCard(c, ai, found) {
  const question = textInput({
      type: "search",
      placeholder: msg("How long do refunds take?"),
      onkeydown: (e) => {
        if (e.key !== "Enter") return;
        e.preventDefault();
        go.click();
      },
    }),
    people = [
      ["", msg("Administrator"), msg("all documents")],
      ["anon", msg("Visitor"), msg("not signed in")],
      c.can("users") && ["*", msg("A user…"), msg("test your policies")],
    ].filter(Boolean),
    who = selectBox(people, "", async (v) => {
      if (v !== "*") return;
      const u = await pickUser(c);
      if (u && !people.some((x) => x[0] === u.id)) people.splice(2, 0, [u.id, u.email || u.id, msg("user")]);
      who.setValue(u?.id ?? "");
    }),
    go = button(
      ["search", msg("Search")],
      async () => {
        const query = question.value.trim();
        if (!query) return question.focus();
        const r = await c.api.post("/documents/search", { query, limit: 8, ...(who.val && { as: who.val }) });
        found.replaceChildren(...resultCards(c, ai, r, query, () => (found.hidden = true)));
        found.hidden = false;
      },
      "primary",
    );
  return h(
    "section.card.stack",
    {},
    h("h2", {}, msg("Try a search")),
    field(msg("Question"), question),
    field(msg("Who asks"), who, msg("The policies decide which documents somebody finds.")),
    h("div.row", {}, go),
  );
}
async function pickUser(c) {
  const { users } = await c.api("/users?per_page=100");
  if (!users.length) return toast(msg("This project has no users"), true);
  const pick = selectBox(users.map((u) => [u.id, u.email || u.id, u.app_metadata?.role]));
  return (
    (await dialog(msg("Who asks"), field(msg("User"), pick), { primary: msg("Pick") })) &&
    users.find((u) => u.id === pick.val)
  );
}
function resultCards(c, ai, { results, ms, mode, note }, query, close) {
  const is = marker(query);
  return flatten([
    h(
      "div.row",
      {},
      h("h2", {}, msg("{0} {0|result|results}", results.length)),
      h("span.mute", {}, msg("{0} ms", formatNumber(ms))),
      h("span.push", {}, iconButton("cross", msg("Close the results"), close)),
    ),
    ai.provider && note && h("div.notice.info", {}, icon("info"), h("span", {}, serverText(note))),
    results.length
      ? [
          h(
            "p.mute",
            {},
            mode === "words"
              ? msg("Found by words only.")
              : msg("“words #1” is the best match by words, “meaning #1” the best by meaning. Both lists count."),
          ),
          results.map((r) =>
            h(
              "article.card.stack.tight",
              {},
              h(
                "div.row",
                {},
                h("a", { href: `${c.on}/documents/${q(r.document_id)}?part=${q(r.id)}` }, r.title),
                h("span.mute.long", {}, inside(r.heading, r.title)),
                h(
                  "span.push.row.tight",
                  {},
                  r.word_rank && badge(msg("words #{0}", r.word_rank)),
                  r.meaning_rank && badge(msg("meaning #{0}", r.meaning_rank), "info"),
                ),
              ),
              h("p.clamp", {}, marked(r.content, is)),
            ),
          ),
        ]
      : emptyState("search", msg("Nothing found"), msg("Try other words, or ask as somebody who may read more.")),
  ]);
}
/** Tells whether a word of a text belongs to the question; like the search it ignores the ending of long words. */
function marker(query) {
  const starts = (fold(query).match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter((x) => x.length > 1)
    .map((x) => [x.length > 5 ? x.slice(0, -2) : x, x.length > 3]);
  return (word) => starts.some(([x, more]) => (more ? fold(word).startsWith(x) : fold(word) === x));
}
/** The headings above a part; the title, which comes first, is already on the page. */
const inside = (heading, title) =>
  heading.startsWith(title) ? heading.slice(title.length).replace(/^ > /, "") : heading;
const marked = (text, is) => text.split(/([\p{L}\p{N}]+)/u).map((x, i) => (i % 2 && is(x) ? h("mark", {}, x) : x));

// ---- one document ----
async function documentPage(c, id) {
  const d = await c.api("/documents/" + q(id)),
    wanted = c.query.get("part"),
    facts = [
      [msg("Source"), d.source && (/^https?:\/\//.test(d.source) ? sourceLink(d.source) : d.source)],
      [msg("Size"), msg("{0} {0|part|parts}, {1} characters", d.chunks, formatNumber(d.characters))],
      [msg("Added"), formatDate(d.created_at)],
      d.updated_at !== d.created_at && [msg("Updated"), formatDate(d.updated_at)],
      Object.keys(d.metadata ?? {}).length > 0 && [msg("Details"), h("code", {}, JSON.stringify(d.metadata))],
    ].filter((x) => x && x[1]);
  c.ready = () => wanted && $(".picked")?.scrollIntoView({ block: "center" });
  return [
    h("nav.crumbs", {}, icon("left", 13), h("a", { href: c.on + "/documents" }, msg("Documents"))),
    pageHeader(
      d.title,
      null,
      c.can("data") &&
        button(["bin", msg("Delete")], async () => (await deleteDocument(c, d)) && c.go(c.on + "/documents"), "danger"),
    ),
    h(
      "div.card",
      {},
      h(
        "dl.facts",
        {},
        facts.map(([a, b]) => [h("dt", {}, a), h("dd", {}, b)]),
      ),
    ),
    h(
      "section.stack",
      {},
      h(
        "div",
        {},
        h("h2", {}, msg("Parts")),
        h("p.mute", {}, msg("The search looks at each part on its own and returns the parts that fit best.")),
      ),
      d.parts.map((x) =>
        h(
          "article.card.stack.tight",
          { class: String(x.id) === wanted ? "picked" : "" },
          h(
            "div.row",
            {},
            h("span.eyebrow", {}, String(x.position)),
            h("h3.long", {}, inside(x.heading, d.title)),
            !x.embedded && h("span.push", {}, badge(msg("no vector yet"))),
          ),
          h("p.text-block", {}, x.content),
        ),
      ),
    ),
  ];
}
const sourceLink = (x) => h("a", { href: x, rel: "noopener noreferrer", target: "_blank" }, x);
