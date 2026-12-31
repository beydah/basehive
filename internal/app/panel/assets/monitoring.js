// Monitoring: security and performance advisor, slow queries, open connections, request log.
import { msg, locale, serverText } from "./i18n.js";
import {
  h,
  icon,
  button,
  segmented,
  dialog,
  confirmDialog,
  toast,
  emptyState,
  pageHeader,
  table,
  badge,
  formatDate,
  formatNumber,
  formatBytes,
  formatDuration,
  codeBlock,
  searchBox,
  selectBox,
  q,
} from "./core.js";
import { state } from "./shell.js";

const SEVERITY = {
  critical: [msg("Critical"), "bad"],
  warning: [msg("Warning"), "warn"],
  info: [msg("Info"), "info"],
};
export async function advisor(c) {
  return (
    {
      security: () => hints(c, "security"),
      performance: () => hints(c, "performance"),
      queries: () => queries(c),
      connections: () => sessions(c),
    }[c.path[0]] ?? (() => hints(c, "security"))
  )();
}

async function hints(c, kind) {
  const [all, schema] = await Promise.all([c.api("/advisor"), c.schema()]),
    objectLink = (x) =>
      schema.tables.some((t) => t.name === x.object)
        ? h(
            "a.mono",
            {
              href: `${c.on}/database/tables/${q(x.object)}/${kind === "security" ? "policies" : "indexes"}`,
            },
            x.object,
          )
        : h("span.mono", {}, x.object),
    found = all.filter((x) => x.kind === kind),
    canFix = c.can("schema"),
    countOf = (s) => found.filter((x) => x.level === s).length;
  /** What a fix means for the apps, for the fixes that can lock somebody out. */
  const consequence = (x) => {
    if (!/enable row level security/i.test(x.fix)) return null;
    const n = schema.tables.find((t) => t.name === x.object)?.policies.length ?? 0;
    return h(
      "p",
      {},
      h("b.mono", {}, x.object),
      " ",
      n
        ? msg("Apps will only reach the rows that its {0} {0|policy allows|policies allow}.", n)
        : msg("It has no policy yet, so apps will not see any row until you add one. The secret key still works."),
    );
  };
  const runFixes = async (items) => {
    if (
      await dialog(
        items.length > 1 ? msg("{0} {0|fix|fixes} will run", items.length) : msg("This SQL will run"),
        [items.map(consequence), codeBlock(items.map((x) => x.fix).join("\n"), "sql")],
        {
          primary: msg("Run"),
          cls: "warn",
          save: () =>
            c.api.post("/sql", {
              sql: items.map((x) => x.fix).join("\n"),
              write: true,
            }),
        },
      )
    ) {
      state.schema.delete(c.ref);
      toast(msg("Fixed"));
      c.reload();
    }
  };
  const groups = Object.entries(
    Object.groupBy
      ? Object.groupBy(found, (x) => x.message)
      : found.reduce((a, x) => ((a[x.message] ??= []).push(x), a), {}),
  ).sort((a, b) => Object.keys(SEVERITY).indexOf(a[1][0].level) - Object.keys(SEVERITY).indexOf(b[1][0].level));
  return [
    pageHeader(
      kind === "security" ? msg("Security") : msg("Performance"),
      kind === "security"
        ? msg("Finds permission gaps directly in the database.")
        : msg("Finds structures that can slow things down."),
      button(["reload", msg("Check again")], () => c.reload()),
    ),
    h(
      "div.tiles",
      {},
      Object.entries(SEVERITY).map(([k, [name, r]]) =>
        h(
          "div.tile",
          {},
          h("span.eyebrow", {}, name),
          h("strong.row", {}, h("i.dot", { class: countOf(k) ? r : "good" }), formatNumber(countOf(k))),
        ),
      ),
    ),
    found.length
      ? groups.map(([, items]) => {
          const fixable = items.filter((x) => x.fix);
          return h(
            "section.card.filled",
            {},
            h(
              "div.tree-head",
              {},
              badge(...SEVERITY[items[0].level]),
              h("span.long", {}, serverText(items[0].message)),
              canFix &&
                fixable.length > 1 &&
                h(
                  "span.push",
                  {},
                  button(msg("Fix all {0}", fixable.length), () => runFixes(fixable), "small"),
                ),
            ),
            h(
              "ul",
              {},
              items.map((x) =>
                h(
                  "li.tree-row",
                  {},
                  objectLink(x),
                  x.fix && h("code.truncate.mute", { title: x.fix }, x.fix),
                  x.fix &&
                    canFix &&
                    h(
                      "span.push",
                      {},
                      button(msg("Fix"), () => runFixes([x]), "small"),
                    ),
                ),
              ),
            ),
          );
        })
      : emptyState(
          "check",
          msg("No problems found"),
          kind === "security"
            ? msg("Row level security is on for every table and there are no risky policies.")
            : msg("No missing or unnecessary indexes."),
        ),
  ];
}
async function queries(c) {
  const rows = await c.api("/slow"),
    maxTotal = rows.reduce((a, x) => a + Number(x.total_ms), 0) || 1;
  const showQuery = (x) =>
    dialog(
      msg("Query"),
      [
        codeBlock(x.query, "sql"),
        h(
          "div.tiles",
          {},
          [
            [msg("Calls"), formatNumber(x.calls)],
            [msg("Average"), msg("{0} ms", formatNumber(x.mean_ms))],
            [msg("Total"), msg("{0} ms", formatNumber(x.total_ms))],
            [msg("Rows"), formatNumber(x.rows)],
          ].map(([a, b]) => h("div.tile", {}, h("span.eyebrow", {}, a), h("strong", {}, b))),
        ),
        h(
          "p.mute",
          {},
          msg(
            "$1 and $2 stand for hidden values. For an index suggestion, run the query with real values in the SQL editor.",
          ),
        ),
      ],
      { cls: "wide" },
    );
  return [
    pageHeader(
      msg("Slow queries"),
      msg("Queries that take the most total time come first."),
      button(["reload", msg("Refresh")], () => c.reload()),
    ),
    rows.length
      ? table(
          [msg("Query"), msg("Share"), msg("Calls"), msg("Average"), msg("Total")],
          rows.slice(0, 40).map((x) =>
            h(
              "tr.clickable",
              {
                tabindex: 0,
                onclick: () => showQuery(x),
                onkeydown: (e) => e.key === "Enter" && showQuery(x),
              },
              h("td", {}, h("div.truncate.mono.w-lg", {}, x.query.replace(/\s+/g, " "))),
              h(
                "td",
                {},
                h(
                  "div.meter",
                  {
                    title: (x.total_ms / maxTotal).toLocaleString(locale, {
                      style: "percent",
                      maximumFractionDigits: 0,
                    }),
                  },
                  h("i", {
                    style: {
                      width: Math.max(2, (x.total_ms / maxTotal) * 100) + "%",
                    },
                  }),
                ),
              ),
              h("td", {}, formatNumber(x.calls)),
              h(
                "td",
                {},
                badge(msg("{0} ms", formatNumber(x.mean_ms)), x.mean_ms > 500 ? "bad" : x.mean_ms > 100 ? "warn" : ""),
              ),
              h("td", {}, msg("{0} ms", formatNumber(x.total_ms))),
            ),
          ),
        )
      : emptyState("chart", msg("No measurements yet"), msg("Collected here as your apps run queries.")),
  ];
}
async function sessions(c) {
  const connections = await c.api("/activity"),
    STATES = {
      active: [msg("running"), "good"],
      idle: [msg("idle"), ""],
      "idle in transaction": [msg("idle in transaction"), "warn"],
    };
  return [
    pageHeader(
      msg("Open connections"),
      msg("Connections to the database of this project."),
      button(["reload", msg("Refresh")], () => c.reload()),
    ),
    connections.length
      ? table(
          [msg("ID"), msg("Who"), msg("Status"), msg("Duration"), msg("Query"), ""],
          connections.map((x) =>
            h(
              "tr",
              {},
              h("td.mono", {}, x.pid),
              h("td", {}, x.role),
              h(
                "td",
                {},
                badge(...(STATES[x.state] ?? [x.state ?? "–", ""])),
                x.blocked_by?.length > 0 && badge(msg("blocked by {0}", x.blocked_by.join(", ")), "bad"),
              ),
              h("td", {}, x.state === "idle" ? "–" : formatDuration(x.seconds ?? 0)),
              h("td", {}, h("div.truncate.mono.w-lg", { title: x.query }, x.query)),
              h(
                "td",
                {},
                h(
                  "div.row",
                  {},
                  x.state === "active" &&
                    button(
                      msg("Stop"),
                      async () => {
                        await c.api.post(`/activity/${x.pid}/cancel`);
                        c.reload();
                      },
                      "small",
                    ),
                  button(
                    msg("Disconnect"),
                    async () => {
                      if (
                        await confirmDialog(
                          msg("Close this connection?"),
                          msg("Any unfinished transaction is rolled back."),
                          { primary: msg("Close connection") },
                        )
                      ) {
                        await c.api.post(`/activity/${x.pid}/terminate`);
                        c.reload();
                      }
                    },
                    "small danger",
                  ),
                ),
              ),
            ),
          ),
        )
      : emptyState("check", msg("No open connections")),
  ];
}

export async function logs(c) {
  const list = h("div.log", {
      role: "log",
      tabindex: 0,
      "aria-label": msg("Requests"),
    }),
    counter = h("span.mute"),
    filter = { area: "", level: "", q: "" };
  let lastId = 0,
    live = true,
    timer,
    shown = 0;
  const row = (x) =>
    h(
      "button.log-row",
      { type: "button", onclick: () => detail(x) },
      h("time", {}, new Date(x.at).toLocaleTimeString(locale)),
      h("span.log-status", { class: x.status >= 500 ? "bad" : x.status >= 400 ? "warn" : "good" }, x.status),
      h("span.log-method", {}, x.method),
      h("span.truncate", {}, x.path, x.params && h("span.mute", {}, "?" + x.params)),
      h("span.log-path.truncate", {}, serverText(x.error) ?? x.code ?? ""),
      h("span.log-ms", { class: x.ms >= 500 ? "cell-text" : "" }, msg("{0} ms", formatNumber(x.ms))),
    );
  const detail = (x) =>
    dialog(
      `${x.method} ${x.path}`,
      h(
        "dl.facts",
        {},
        [
          [msg("Time"), formatDate(x.at)],
          [msg("Status"), x.status],
          [msg("Duration"), msg("{0} ms", formatNumber(x.ms))],
          [msg("Size"), formatBytes(x.bytes)],
          [msg("Address"), x.ip],
          [msg("Source"), x.source],
          [msg("Filter"), x.params],
          [msg("Error code"), x.code],
          [msg("Error"), serverText(x.error)],
        ]
          .filter((y) => y[1] !== undefined && y[1] !== "" && y[1] !== null)
          .map(([a, b]) => [h("dt", {}, a), h("dd.mono", {}, String(b))]),
      ),
      { cls: "drawer" },
    );
  async function fetchLogs(reset) {
    if (reset) {
      lastId = 0;
      shown = 0;
      list.replaceChildren();
    }
    const entries = await c.api(
      `/logs?area=${filter.area}&level=${filter.level}&q=${q(filter.q)}&after=${lastId}&limit=${lastId ? 200 : 300}`,
    );
    if (!c.isCurrent()) return;
    const sorted = [...entries].sort((a, b) => b.id - a.id);
    if (sorted.length) {
      lastId = sorted[0].id;
      if (!shown) list.replaceChildren();
      list.prepend(...sorted.map(row));
      shown += sorted.length;
      while (list.children.length > 1000) list.lastChild.remove();
    }
    if (!shown)
      list.replaceChildren(
        emptyState(
          "list",
          msg("No records"),
          filter.level || filter.q || filter.area
            ? msg("No requests match this filter.")
            : msg("Requests from your apps appear here."),
        ),
      );
    counter.textContent = msg("{0} {0|record|records}", shown);
  }
  const schedule = () => {
    clearTimeout(timer);
    if (live && c.isCurrent())
      timer = setTimeout(async () => {
        try {
          if (!document.hidden) await fetchLogs();
        } catch {
          /* retried on the next round */
        }
        schedule();
      }, 2500);
  };
  await fetchLogs(true);
  schedule();
  c.cleanup(() => clearTimeout(timer));
  const liveButton = button(
    ["pause", msg("Live")],
    () => {
      live = !live;
      liveButton.setAttribute("aria-pressed", String(live));
      liveButton.replaceChildren(icon(live ? "pause" : "play", 15), h("span", {}, live ? msg("Live") : msg("Paused")));
      schedule();
    },
    "small",
    { "aria-pressed": "true" },
  );
  let searchTimer;
  return h(
    "div.fill-page",
    {},
    h(
      "div.toolbar",
      {},
      h("h1", {}, msg("Logs")),
      searchBox(msg("Search path, error or status"), "", (v) => {
        filter.q = v;
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => fetchLogs(true), 300);
      }),
      segmented(
        [
          ["", msg("All")],
          ["warn", msg("Failed")],
          ["error", msg("Server error")],
          ["slow", msg("Slow")],
        ],
        "",
        (v) => {
          filter.level = v;
          fetchLogs(true);
        },
        { "aria-label": msg("Type") },
      ),
      selectBox(
        [
          ["", msg("All areas")],
          ["rest", msg("Tables")],
          ["auth", msg("User sign-in")],
          ["storage", msg("Files")],
          ["realtime", msg("Realtime")],
        ],
        "",
        (v) => {
          filter.area = v;
          fetchLogs(true);
        },
        { "aria-label": msg("Area"), class: "small" },
      ),
      h("span.push.row.tight", {}, counter, liveButton),
    ),
    list,
    h(
      "div.status-bar",
      {},
      msg(
        "Recent requests are kept in memory and cleared when the server restarts. Filter values and keys are never logged.",
      ),
    ),
  );
}
