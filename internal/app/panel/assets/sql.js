// SQL editor: tabs, highlighting, table and column suggestions, result grid, saved queries and history.
import { msg, locale, serverText } from "./i18n.js";
import {
  h,
  icon,
  button,
  iconButton,
  openMenu,
  textInput,
  field,
  selectBox,
  checkbox,
  dialog,
  confirmDialog,
  toast,
  showError,
  errorText,
  emptyState,
  codeBlock,
  download,
  csv,
  prefs,
  highlight,
  KEYWORDS,
  copyText,
  searchBox,
  fold,
  timeAgo,
  quoteIdent,
  formatNumber,
} from "./core.js";
import { dataGrid } from "./grid.js";

const SAMPLES = [
  [
    msg("Table sizes"),
    "select relname as table_name, pg_size_pretty(pg_total_relation_size(oid)) as size\nfrom pg_class\nwhere relnamespace = 'public'::regnamespace and relkind = 'r'\norder by pg_total_relation_size(oid) desc;",
  ],
  [
    msg("Policies"),
    "select tablename, policyname, cmd, roles, qual\nfrom pg_policies\nwhere schemaname = 'public'\norder by 1, 2;",
  ],
  [
    msg("Recent sign-ins"),
    "select email, last_sign_in_at\nfrom auth.users\norder by last_sign_in_at desc nulls last\nlimit 20;",
  ],
  [
    msg("Unused indexes"),
    "select relname as table_name, indexrelname as index_name, idx_scan as scans\nfrom pg_stat_user_indexes\nwhere idx_scan = 0\norder by 1;",
  ],
];
const FUNCTIONS =
  "count sum avg min max coalesce now current_date date_trunc extract to_char json_agg jsonb_agg json_build_object jsonb_build_object array_agg string_agg row_number rank lag lead round abs lower upper trim length substring replace split_part unnest generate_series gen_random_uuid".split(
    " ",
  );

export async function sql(ctx) {
  const { ref, can } = ctx,
    api = ctx.api,
    schema = await ctx.schema(),
    canWrite = can("schema"),
    state = prefs.read("sql." + ref, null) ?? {
      open: 0,
      tab: [
        {
          label: msg("Query 1"),
          sql: schema.tables[0] ? `select *\nfrom ${quoteIdent(schema.tables[0].name)}\nlimit 100;` : "select now();",
        },
      ],
    };
  // state is saved in the browser: open = index of the shown tab, tab = the tabs, ratio = height of the editor
  let savedQueries = await api("/queries"),
    resultGrid,
    running,
    saveTimer;
  state.open = Math.min(state.open, state.tab.length - 1);
  const currentTab = () => state.tab[state.open],
    // results stay in memory only
    persistNow = () =>
      prefs.write("sql." + ref, { ...state, tab: state.tab.map((x) => ({ ...x, result: undefined })) }),
    persist = () => {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(persistNow, 300);
    };
  // ---- editor ----
  const gutter = h("div.sql-gutter", { "aria-hidden": "true" }),
    colored = h("pre", { "aria-hidden": "true" }),
    ta = h("textarea", {
      spellcheck: "false",
      autocapitalize: "off",
      autocomplete: "off",
      wrap: "off",
      "aria-label": "SQL",
      "aria-describedby": "sql-ip",
    }),
    suggest = h("ul.sql-suggest", {
      role: "listbox",
      "aria-label": msg("Suggestions"),
      hidden: true,
    });
  const box = h("div.sql-box", {}, h("div.sql-inner", {}, gutter, h("div.sql-text", {}, colored, ta)));
  let errorPosition = -1,
    lineCount = 0;
  function paint() {
    const text = ta.value,
      n = text.split("\n").length;
    if (n !== lineCount) {
      gutter.textContent = Array.from({ length: n }, (_, i) => i + 1).join("\n");
      lineCount = n;
    }
    if (text.length > 60000) colored.textContent = text + "\n";
    else if (errorPosition >= 0) {
      const length = text.slice(errorPosition).match(/^[\w"]+|^\S/)?.[0].length ?? 1;
      colored.replaceChildren(
        highlight(text.slice(0, errorPosition)),
        h("span.invalid", {}, text.slice(errorPosition, errorPosition + length)),
        highlight(text.slice(errorPosition + length)),
        "\n",
      );
    } else colored.replaceChildren(highlight(text), "\n");
  }
  const insertText = (text, from = ta.selectionStart, to = ta.selectionEnd) => {
    ta.focus();
    ta.setSelectionRange(from, to);
    if (!document.execCommand("insertText", false, text)) {
      ta.setRangeText(text, from, to, "end");
      ta.dispatchEvent(new Event("input"));
    }
  }; // keeps the undo history
  ta.addEventListener("input", () => {
    currentTab().sql = ta.value;
    errorPosition = -1;
    paint();
    persist();
    openSuggest();
  });
  // ---- suggestions ----
  let suggestions = [],
    active = 0,
    wordStart = 0;
  const columnsOf = (t) => schema.tables.find((x) => x.name === t)?.columns.map((x) => [x.name, x.type]) ?? [];
  function candidates(textBefore, word) {
    const statement = ta.value.slice(ta.value.lastIndexOf(";", ta.selectionStart - 1) + 1).split(";")[0],
      aliases = [
        ...statement.matchAll(
          /\b(?:from|join|update|into)\s+(?:public\.)?"?(\w+)"?(?:\s+(?:as\s+)?(?!where|on|set|join|left|inner|right|order|group|limit|values|cross|full|using)(\w+))?/gi,
        ),
      ].map((x) => [x[1], x[2]]);
    const dot = textBefore.match(/"?(\w+)"?\.$/);
    if (dot) {
      const t = aliases.find((x) => x[1] === dot[1])?.[0] ?? dot[1];
      if (t === "public") return schema.tables.map((x) => [x.name, msg("table")]);
      if (t === "auth")
        return [
          ["users", msg("table")],
          ["uid()", msg("function")],
          ["jwt()", msg("function")],
          ["role()", msg("function")],
        ];
      return columnsOf(t);
    }
    const expectsTable = /\b(from|join|update|into|table)\s+$/i.test(textBefore);
    if (word.length < 1 && !expectsTable) return [];
    const table = schema.tables.map((x) => [x.name, x.kind === "table" ? msg("table") : msg("view")]),
      columns = [...new Map(aliases.flatMap((x) => columnsOf(x[0])))];
    if (expectsTable) return table;
    return [
      ...columns,
      ...table,
      ...schema.functions.filter((x) => !x.trigger).map((x) => [x.name + "()", msg("function")]),
      ...FUNCTIONS.map((x) => [x + "()", msg("function")]),
      ...KEYWORDS.map((x) => [x, ""]),
    ];
  }
  function openSuggest(force) {
    const i = ta.selectionStart,
      m = ta.value.slice(0, i),
      word = m.match(/[\w\u00c0-\u024f]*$/)[0],
      before = m.slice(0, i - word.length);
    if (
      ta.selectionEnd !== i ||
      (/'[^']*$/.test(
        before
          .split("\n")
          .at(-1)
          .replace(/'[^']*'/g, ""),
      ) &&
        !force) ||
      /--[^\n]*$/.test(before)
    )
      return closeSuggest();
    const typed = fold(word);
    suggestions = [...new Map(candidates(before, word || (force ? " " : "")).map((x) => [x[0], x])).values()]
      .filter((x) => fold(x[0]).includes(typed.trim()) && x[0] !== word)
      .sort((x, y) => fold(y[0]).startsWith(typed) - fold(x[0]).startsWith(typed))
      .slice(0, 40);
    if (!suggestions.length) return closeSuggest();
    active = 0;
    wordStart = i - word.length;
    const r = ta.getBoundingClientRect(),
      lines = m.split("\n"),
      width = charWidth(),
      x =
        r.left +
        6 +
        lines
          .at(-1)
          .slice(0, lines.at(-1).length - word.length)
          .replace(/\t/g, "  ").length *
          width,
      y = r.top + 12 + lines.length * 20;
    suggest.hidden = false;
    renderSuggest();
    suggest.style.left = Math.min(x, innerWidth - 240) + "px";
    suggest.style.top = (y + suggest.offsetHeight > innerHeight ? y - 24 - suggest.offsetHeight : y) + "px";
  }
  let cachedWidth;
  const charWidth = () =>
    (cachedWidth ??= (() => {
      const x = h(
        "span.mono",
        {
          style: {
            "font-size": "13px",
            position: "absolute",
            visibility: "hidden",
          },
        },
        "m".repeat(100),
      );
      document.body.append(x);
      const w = x.getBoundingClientRect().width / 100;
      x.remove();
      return w;
    })());
  const renderSuggest = () => {
    suggest.replaceChildren(
      ...suggestions.map((x, i) =>
        h(
          "li",
          {
            role: "option",
            "aria-selected": String(i === active),
            class: i === active ? "over" : "",
            onpointerdown: (e) => {
              e.preventDefault();
              active = i;
              pickSuggest();
            },
          },
          x[0],
          h("small", {}, x[1]),
        ),
      ),
    );
    suggest.children[active]?.scrollIntoView({ block: "nearest" });
  };
  const closeSuggest = () => {
    suggest.hidden = true;
    suggestions = [];
  };
  function pickSuggest() {
    const x = suggestions[active][0],
      caret = ta.selectionStart,
      isCall = x.endsWith("()"),
      insert = isCall ? x : KEYWORDS.includes(x) ? x : quoteIdent(x);
    closeSuggest();
    insertText(insert, wordStart, caret);
    if (isCall) ta.setSelectionRange(ta.selectionStart - 1, ta.selectionStart - 1);
    closeSuggest();
  }
  ta.addEventListener("keydown", (e) => {
    const ctrl = e.ctrlKey || e.metaKey;
    if (!suggest.hidden) {
      const y = { ArrowDown: 1, ArrowUp: -1 }[e.key];
      if (y) {
        e.preventDefault();
        active = (active + y + suggestions.length) % suggestions.length;
        return renderSuggest();
      }
      if ((e.key === "Enter" && !ctrl) || e.key === "Tab") {
        e.preventDefault();
        return pickSuggest();
      }
      if (e.key === "Escape") {
        e.preventDefault();
        return closeSuggest();
      }
    }
    if (e.key === "Enter" && ctrl) {
      e.preventDefault();
      closeSuggest();
      run().catch(showError);
    } else if (ctrl && e.key.toLowerCase() === "s") {
      e.preventDefault();
      if (canWrite) saveQuery().catch(showError);
    } else if (ctrl && e.key === " ") {
      e.preventDefault();
      openSuggest(true);
    } else if (ctrl && e.key === "/") {
      e.preventDefault();
      const value = ta.value,
        start = value.lastIndexOf("\n", ta.selectionStart - 1) + 1,
        nextBreak = value.indexOf("\n", ta.selectionEnd),
        end = nextBreak < 0 ? value.length : nextBreak,
        lines = value.slice(start, end).split("\n"),
        commented = lines.every((x) => /^\s*--/.test(x) || !x.trim());
      const text = lines.map((x) => (commented ? x.replace(/^(\s*)-- ?/, "$1") : x.trim() ? "-- " + x : x)).join("\n");
      insertText(text, start, end);
      ta.setSelectionRange(start, start + text.length);
    } else if (e.key === "Tab" && !e.shiftKey && !e.altKey && ta.selectionStart === ta.selectionEnd && !escPressed) {
      e.preventDefault();
      insertText("  ");
    } else if (e.key === "Enter") {
      const indent = ta.value.slice(0, ta.selectionStart).split("\n").at(-1).match(/^\s*/)[0];
      if (indent) {
        e.preventDefault();
        insertText("\n" + indent);
      }
    }
    escPressed = e.key === "Escape"; // Esc then Tab leaves the field with the keyboard
  });
  let escPressed = false;
  ta.addEventListener("blur", () => setTimeout(closeSuggest, 120));
  ta.addEventListener("click", closeSuggest);

  // ---- running ----
  const resultPane = h("div.sql-result", { "aria-live": "polite" }),
    writeToggle = checkbox(msg("Allow writes"), false),
    people = [
      ["", msg("Administrator"), msg("all rows")],
      ["anon", msg("Visitor"), msg("not signed in")],
      ["*", msg("A user…"), msg("test your policies")],
    ],
    runAsSelect = selectBox(
      people,
      "",
      async (v) => {
        if (v !== "*") return;
        const u = await pickUser();
        if (u) {
          if (!people.some((x) => x[0] === u.id)) people.splice(2, 0, [u.id, u.email || u.id, msg("user")]);
          runAsSelect.setValue(u.id);
        } else runAsSelect.setValue("");
      },
      { "aria-label": msg("Run as"), class: "small" },
    );
  async function pickUser() {
    const { users } = await api("/users?per_page=100");
    if (!users.length) return toast(msg("This project has no users"), true);
    const userSelect = selectBox(users.map((u) => [u.id, u.email || u.id, u.app_metadata?.role]));
    return (await dialog(msg("Which user?"), field(msg("User"), userSelect), {
      primary: msg("Pick"),
      save: () => true,
    }))
      ? users.find((u) => u.id === userSelect.val)
      : null;
  }
  const runButton = button(["play", msg("Run")], () => run(), "small primary", {
      title: "Ctrl Enter",
    }),
    stopButton = button(msg("Stop"), () => running?.abort(), "small");
  stopButton.hidden = true;
  const selectedSql = () => {
    const selection = ta.value.slice(ta.selectionStart, ta.selectionEnd);
    return selection.trim() ? [selection, ta.selectionStart] : [ta.value, 0];
  };
  async function run(explain = "") {
    const [text, offset] = selectedSql(),
      allowWrites = writeToggle.input.checked,
      tab = currentTab();
    if (!text.trim()) return;
    if (
      allowWrites &&
      /\b(drop|truncate)\b|\bdelete\s+from\s+[\w."]+\s*(;|$)|\bupdate\s+[\w."]+\s+set\b(?![\s\S]*\bwhere\b)/i.test(
        text.replace(/--[^\n]*/g, ""),
      ) &&
      !(await confirmDialog(
        msg("This SQL can change a lot of data"),
        msg("It contains drop, truncate, or delete / update without a condition. The only way back is a backup."),
        { primary: msg("Run") },
      ))
    )
      return;
    running?.abort();
    const controller = (running = new AbortController());
    errorPosition = -1;
    paint();
    stopButton.hidden = false;
    runButton.disabled = true;
    const seconds = (n) => n.toLocaleString(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
    const t0 = performance.now(),
      ticker = setInterval(
        () => (summary.textContent = msg("Running, {0} s", seconds((performance.now() - t0) / 1000))),
        100,
      );
    try {
      tab.result = await api("/sql", {
        method: "POST",
        body: {
          sql: explain + text,
          write: allowWrites,
          as: runAsSelect.val,
          timeout_s: 60,
        },
        signal: controller.signal,
      });
      if (explain) tab.result.plan = true;
      addHistory(text);
      if (allowWrites && /\b(create|alter|drop)\b/i.test(text)) ctx.schema(true);
    } catch (e) {
      tab.result =
        e.name === "AbortError"
          ? { error: msg("Stopped") }
          : {
              error: e.message,
              summary: e.body?.code && errorText(e),
              details: [e.body?.detail, e.body?.hint].filter(Boolean).map(serverText),
              offerWrite: !allowWrites && canWrite && (e.body?.code === "25006" || /read-only/i.test(e.message)),
            };
      const position = e.body?.position;
      if (position > 0 && tab === currentTab()) {
        errorPosition = offset + position - 1 - explain.length;
        const line = ta.value.slice(0, errorPosition).split("\n").length;
        tab.result.line = line;
        paint();
      }
    } finally {
      clearInterval(ticker);
      stopButton.hidden = true;
      runButton.disabled = false;
      if (tab === currentTab()) renderResult();
    }
  }
  const summary = h("span"),
    statusBar = h("div.status-bar", {}, summary);
  function renderResult(i = 0) {
    resultGrid?.destroy();
    resultGrid = null;
    const r = currentTab().result;
    statusBar.replaceChildren(summary);
    if (!r) {
      summary.textContent = "";
      resultPane.replaceChildren(
        emptyState(
          "sql",
          msg("Results appear here"),
          msg("Press Ctrl Enter to run. If you select text, only that part runs."),
        ),
      );
      return;
    }
    if (r.error) {
      summary.textContent = "";
      resultPane.replaceChildren(
        h(
          "div.notice.bad",
          { role: "alert" },
          icon("warning"),
          h(
            "div.stack.tight",
            {},
            h("strong", {}, r.line ? msg("Line {0}: {1}", r.line, r.summary || r.error) : r.summary || r.error),
            r.summary && r.summary !== r.error && h("span.mono", {}, r.error),
            r.details?.map((x) => h("span", {}, x)),
          ),
          r.offerWrite &&
            button(
              msg("Allow writes and run"),
              () => {
                writeToggle.input.checked = true;
                return run();
              },
              "small",
            ),
        ),
      );
      return;
    }
    const x = r.results[i];
    summary.textContent = [
      msg("{0} ms", r.ms),
      x &&
        (x.columns.length
          ? x.truncated
            ? msg("{0} {0|row|rows}, first {1} shown", x.affected, x.rows.length)
            : msg("{0} {0|row|rows}", x.affected)
          : null),
      r.read_only && msg("read-only"),
    ]
      .filter(Boolean)
      .join(" · ");
    if (r.results.length > 1)
      statusBar.prepend(
        h(
          "span.row.tight",
          {},
          r.results.map((y, index) =>
            button(`${index + 1}. ${y.command?.split(" ")[0] ?? ""}`, () => renderResult(index), "small", {
              "aria-pressed": String(index === i),
            }),
          ),
        ),
      );
    if (!x?.columns.length)
      return void resultPane.replaceChildren(
        h("div.notice.good", {}, icon("check"), msg("{0}: {1} {1|row|rows}", x?.command ?? msg("OK"), x?.affected)),
      );
    if (r.plan) return void resultPane.replaceChildren(codeBlock(x.rows.map((y) => y[0]).join("\n")));
    if (!x.rows.length)
      return void resultPane.replaceChildren(emptyState("table", msg("The query ran and returned no rows")));
    resultGrid = dataGrid({
      label: msg("Result"),
      rowNumbers: true,
      columns: x.columns.map((y, n) => ({ ...y, key: n })),
      rows: x.rows,
      editable: false,
    });
    resultPane.replaceChildren(resultGrid);
    statusBar.append(
      h(
        "span.push.row.tight",
        {},
        button(msg("Copy as table"), () =>
          copyText(
            [x.columns.map((y) => y.name), ...x.rows]
              .map((y) =>
                y
                  .map((z) => (z ?? "") + "")
                  .map((z) => (/[\t\n"]/.test(z) ? `"${z.replaceAll('"', '""')}"` : z))
                  .join("\t"),
              )
              .join("\n"),
          ),
        ),
        button(
          ["download", "CSV"],
          () =>
            download(
              currentTab().label + ".csv",
              csv(
                x.columns.map((y) => y.name),
                x.rows,
              ),
            ),
          "small",
        ),
        button(
          ["download", "JSON"],
          () =>
            download(
              currentTab().label + ".json",
              JSON.stringify(
                x.rows.map((y) => Object.fromEntries(x.columns.map((z, n) => [z.name, y[n]]))),
                null,
                2,
              ),
              "application/json",
            ),
          "small",
        ),
      ),
    );
  }
  async function suggestIndex() {
    const r = await api.post("/advisor/index", { sql: selectedSql()[0] });
    await dialog(
      msg("Index suggestion"),
      r.suggestions.length
        ? [
            ...r.suggestions.map((x) =>
              h(
                "p",
                {},
                msg(
                  "The query reads about {0} rows of {1} to find about {2}.",
                  formatNumber(x.reads),
                  x.table,
                  formatNumber(x.finds),
                ),
              ),
            ),
            codeBlock(r.suggestions.map((x) => x.sql + ";").join("\n"), "sql"),
          ]
        : h("p", {}, msg("This query does not need a new index.")),
      { cls: "warn" },
    );
  }

  // ---- tabs ----
  const tabStrip = h("div.sql-tabs", { role: "tablist" });
  function showTab(i) {
    state.open = i;
    ta.value = currentTab().sql;
    lineCount = 0;
    errorPosition = -1;
    paint();
    renderTabs();
    renderResult();
    persist();
  }
  function openTab(name, text, id) {
    const i = id ? state.tab.findIndex((x) => x.id === id) : -1;
    if (i >= 0) return showTab(i);
    let n = 1;
    while (state.tab.some((x) => x.label === msg("Query {0}", n))) n++;
    state.tab.push({ label: name ?? msg("Query {0}", n), sql: text ?? "", id });
    showTab(state.tab.length - 1);
    ta.focus();
  }
  function renderTabs() {
    tabStrip.replaceChildren(
      ...state.tab.map((x, i) =>
        h(
          "div",
          { class: i === state.open ? "open" : "" },
          h(
            "button.truncate",
            {
              type: "button",
              role: "tab",
              "aria-selected": String(i === state.open),
              onclick: () => showTab(i),
              ondblclick: () => renameTab(x),
            },
            x.label,
          ),
          state.tab.length > 1 &&
            h(
              "button.glyph",
              {
                type: "button",
                "aria-label": msg("Close tab {0}", x.label),
                onclick: () => {
                  state.tab.splice(i, 1);
                  showTab(Math.min(state.open > i ? state.open - 1 : state.open, state.tab.length - 1));
                },
              },
              icon("cross", 13),
            ),
        ),
      ),
      iconButton("plus", msg("New query"), () => openTab()),
    );
  }
  async function renameTab(x) {
    const input = textInput({ value: x.label });
    if (
      await dialog(msg("Rename tab"), field(msg("Name"), input), {
        save: () => {
          x.label = input.value.trim() || x.label;
          return true;
        },
      })
    ) {
      renderTabs();
      persist();
    }
  }
  /** True for a tab that still has the name "Query 3". */
  function isDefaultName(label) {
    const [before, after] = msg("Query {0}", "\n").split("\n");
    const n = label.slice(before.length, label.length - after.length);
    return label.startsWith(before) && label.endsWith(after) && /^\d+$/.test(n);
  }
  async function saveQuery() {
    const x = currentTab(),
      name = textInput({
        value: x.id || !isDefaultName(x.label) ? x.label : "",
        placeholder: msg("Weekly report"),
        required: true,
      });
    if (
      !(await dialog(msg("Save query"), field(msg("Name"), name, msg("Everyone in the project can see it.")), {
        save: async () => {
          const r = await api.post("/queries", {
            id: x.id ?? "",
            name: name.value,
            sql: x.sql,
          });
          x.id = r.id ?? x.id;
          x.label = name.value.trim();
        },
      }))
    )
      return;
    toast(msg("Saved"));
    savedQueries = await api("/queries");
    renderTabs();
    renderSide();
    persist();
  }
  const readHistory = () => prefs.read("sqlg." + ref, []),
    addHistory = (text) => {
      prefs.write(
        "sqlg." + ref,
        [{ m: text.trim().slice(0, 4000), t: Date.now() }, ...readHistory().filter((x) => x.m !== text.trim())].slice(
          0,
          40,
        ),
      );
      renderSide();
    };
  // ---- side panel ----
  let filterText = "";
  const list = h("div.obj-list"),
    side = h(
      "aside.objects",
      {},
      h(
        "div.obj-top",
        {},
        searchBox(msg("Search queries"), "", (v) => {
          filterText = v;
          renderSide();
        }),
        button(["plus", msg("New query")], () => openTab()),
      ),
      list,
    );
  function renderSide() {
    const matches = (x) => fold(x).includes(fold(filterText)),
      queries = savedQueries.filter((x) => matches(x.name + x.sql)),
      recent = readHistory()
        .filter((x) => matches(x.m))
        .slice(0, 15);
    list.replaceChildren(
      h("div.menu-title", {}, msg("Saved queries")),
      ...(queries.length
        ? queries.map((x) => {
            const more = iconButton("more", msg("{0} actions", x.name), () =>
              openMenu(more, [
                {
                  label: msg("Open"),
                  icon: "go",
                  run: () => openTab(x.name, x.sql, x.id),
                },
                canWrite && {
                  label: msg("Delete"),
                  icon: "bin",
                  cls: "danger",
                  run: async () => {
                    if (await confirmDialog(msg("Delete this saved query?"), x.name)) {
                      await api(`/queries/${x.id}`, { method: "DELETE" });
                      for (const s2 of state.tab) if (s2.id === x.id) delete s2.id;
                      savedQueries = await api("/queries");
                      renderSide();
                    }
                  },
                },
              ]),
            );
            return h(
              "div.obj-row",
              {},
              h(
                "button.obj",
                { type: "button", onclick: () => openTab(x.name, x.sql, x.id) },
                icon("sql", 14),
                h("span.truncate", {}, x.name),
              ),
              more,
            );
          })
        : [h("p.mute.obj-empty", {}, msg("Nothing here yet. Press Ctrl S to save."))]),
      h("div.menu-title", {}, msg("Ready-made examples")),
      ...SAMPLES.filter((x) => matches(x[0])).map((x) =>
        h(
          "button.obj",
          { type: "button", onclick: () => openTab(x[0], x[1]) },
          icon("star", 14),
          h("span.truncate", {}, x[0]),
        ),
      ),
      ...(recent.length
        ? [
            h("div.menu-title", {}, msg("History")),
            ...recent.map((x) =>
              h(
                "button.obj",
                { type: "button", title: x.m, onclick: () => openTab(null, x.m) },
                icon("clock", 14),
                h("span.truncate.mono", {}, x.m.replace(/\s+/g, " ")),
                h("span.push", {}, timeAgo(x.t)),
              ),
            ),
          ]
        : []),
    );
  }
  // ---- split bar ----
  const resizer = h("div.resizer", {
      role: "separator",
      "aria-orientation": "horizontal",
      "aria-label": msg("Height of the result area"),
      tabindex: 0,
    }),
    setRatio = (percent) => {
      state.ratio = Math.max(15, Math.min(85, percent));
      box.style.flexBasis = state.ratio + "%";
      resultPane.style.flexBasis = 100 - state.ratio + "%";
      persist();
    };
  resizer.onpointerdown = (e) => {
    resizer.setPointerCapture(e.pointerId);
    const top = box.getBoundingClientRect().top,
      total = box.offsetHeight + resultPane.offsetHeight;
    resizer.onpointermove = (m) => setRatio(((m.clientY - top) / total) * 100);
  };
  resizer.onpointerup = () => (resizer.onpointermove = null);
  resizer.onkeydown = (e) => {
    const y = { ArrowUp: -4, ArrowDown: 4 }[e.key];
    if (y) {
      e.preventDefault();
      setRatio((state.ratio ?? 46) + y);
    }
  };
  if (state.ratio) setRatio(state.ratio);
  document.body.append(suggest);
  ctx.cleanup(() => {
    suggest.remove();
    running?.abort();
    resultGrid?.destroy();
    clearTimeout(saveTimer);
    persistNow();
  });
  showTab(state.open);
  renderSide();
  ctx.ready = () => innerWidth > 860 && ta.focus();
  const root = h(
    "div.split.sql-split",
    {},
    side,
    h(
      "div.end",
      {},
      tabStrip,
      box,
      resizer,
      h(
        "div.toolbar",
        {},
        h(
          "button.btn.glyph.mobile-only",
          {
            type: "button",
            "aria-label": msg("Saved and recent queries"),
            onclick: () => root.classList.toggle("nav-open"),
          },
          icon("list"),
        ),
        runButton,
        stopButton,
        h("span.sep"),
        canWrite && h("span", { title: msg("When off, no data can change") }, writeToggle),
        canWrite && runAsSelect,
        h(
          "span.sr-only",
          { id: "sql-ip" },
          msg("Ctrl Enter runs, Ctrl Space opens suggestions, Escape then Tab leaves the editor."),
        ),
        h(
          "span.push.row.tight",
          {},
          button(["chart", msg("Show plan")], () => run("explain (analyze, buffers) "), "small"),
          button(msg("Suggest index"), suggestIndex, "small"),
          canWrite && button(["star", msg("Save")], saveQuery, "small", { title: "Ctrl S" }),
        ),
      ),
      resultPane,
      statusBar,
    ),
  );
  list.addEventListener("click", (e) => {
    if (e.target.closest(".obj")) root.classList.remove("nav-open");
  });
  return root;
}
