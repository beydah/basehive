// Memory: what agents remember. Everybody sees their own; with the permission "memory_review" also that of the others.
import { msg, serverText } from "./i18n.js";
import {
  h,
  q,
  icon,
  button,
  iconButton,
  menuButton,
  field,
  textInput,
  textArea,
  checkbox,
  segmented,
  selectBox,
  searchBox,
  dialog,
  confirmDialog,
  toast,
  emptyState,
  pageHeader,
  showError,
  tabs,
  badge,
  dayChart,
  flatten,
  formatDate,
  formatNumber,
  formatWhen,
  timeAgo,
} from "./core.js";

const KINDS = {
  rule: msg("Rule"),
  preference: msg("Preference"),
  fact: msg("Fact"),
  event: msg("Event"),
  summary: msg("Summary"),
};
const PAGES = { mine, analysis, everyone };

export async function memory(c) {
  const review = c.can("memory_review"),
    page = review && PAGES[c.path[0]] ? c.path[0] : "mine",
    on = c.on + "/memory",
    { extra, body } = await PAGES[page](c);
  return [
    pageHeader(
      msg("Memory"),
      msg("What agents such as Claude keep from one conversation to the next, so that nobody has to say it twice."),
      ...extra,
    ),
    review &&
      tabs(
        [
          ["mine", msg("Mine"), on],
          ["analysis", msg("Analysis"), on + "/analysis"],
          ["everyone", msg("Everyone's memory"), on + "/everyone"],
        ],
        page,
      ),
    ...body,
  ];
}
/** Both pages about other people say that looking leaves a trace. */
const reviewNotice = (c) =>
  h(
    "div.notice.info",
    {},
    icon("eye"),
    h(
      "span.long",
      {},
      msg(
        "Every look at these pages is recorded in the activity log. Tell people that their memory can be reviewed; in many countries employees have to be informed.",
      ),
    ),
    h("a.push", { href: c.on + "/settings/activity" }, msg("Activity log")),
  );

// ---- one memory ----
/** Where a memory comes from. What an agent concluded by itself may be wrong, so it is not written like a fact. */
const origin = (m) =>
  m.said_by === "agent"
    ? ["robot", m.agent ? msg("concluded by {0}", m.agent) : msg("concluded by an agent")]
    : m.said_by === "document"
      ? ["file", m.source ? msg("from {0}", m.source) : msg("from a document")]
      : ["user", m.agent ? msg("told to {0}", m.agent) : msg("written in the panel")];
const part = (glyph, text, title, cls = "") =>
  h("span.memory-part", { title, class: cls }, icon(glyph, 13), h("span.truncate", {}, text));
/** person is team, app, root, member:<id> or user:<id>; without an account only the id is left as a name. */
const personName = (person, name) =>
  person === "team"
    ? msg("Whole team")
    : person === "app"
      ? msg("All users of the app")
      : !name || person.endsWith(":" + name)
        ? msg("Deleted account")
        : name;
/** A row of a list. who: also name the person; note: why it is in the list; open() shows everything. */
const memoryRow = (m, { who, open, note, actions = [] }) =>
  h(
    "li.memory",
    { class: m.replaced_at ? "old" : "" },
    h(
      "div.stack.tight",
      {},
      open
        ? h("button.memory-text", { type: "button", onclick: open, title: msg("Show everything") }, m.content)
        : h("p.memory-text", {}, m.content),
      h(
        "div.memory-parts",
        {},
        who && h("b", {}, personName(m.person, m.person_name)),
        badge(KINDS[m.kind], m.kind === "rule" ? "info" : ""),
        m.shared && !who && badge(msg("Whole team")),
        m.replaced_at && badge(msg("replaced")),
        note && badge(note, "warn"),
        part(...origin(m), undefined, m.said_by === "agent" && !m.confirmed ? "unsure" : ""),
        m.confirmed && part("check", msg("confirmed")),
        m.topic && part("tag", m.topic, msg("Topic")),
        part("flag", `${m.importance}/5`, msg("Importance {0} of 5", m.importance)),
        part(
          "clock",
          m.used_at ? msg("used {0}", timeAgo(m.used_at)) : msg("never used"),
          m.used_at ? msg("{0} {0|time|times}, last on {1}", m.use_count, formatDate(m.used_at)) : null,
        ),
        m.expires_at && part("history", msg("until {0}", formatDate(m.expires_at))),
      ),
    ),
    h("div.row.single.tight", {}, actions),
  );
const memoryList = (rows) => h("div.card.filled", {}, h("ul", {}, rows));
/** Everything about a memory. actions: [name, run, cls]; the window closes after each of them. */
const showMemory = (m, actions) =>
  dialog(
    KINDS[m.kind],
    [
      h("p.text-block", {}, m.content),
      h(
        "dl.facts",
        {},
        [
          [msg("Person"), personName(m.person, m.person_name)],
          [msg("Topic"), m.topic],
          [msg("Origin"), origin(m)[1]],
          [msg("Agent"), m.agent],
          [msg("Source"), m.source],
          [msg("Importance"), msg("{0} of 5", m.importance)],
          [msg("Checked"), m.said_by === "agent" && (m.confirmed ? msg("confirmed by a person") : msg("not yet"))],
          [msg("Added"), formatDate(m.created_at)],
          [
            msg("Used"),
            m.use_count ? msg("{0} {0|time|times}, last on {1}", m.use_count, formatDate(m.used_at)) : msg("never"),
          ],
          [msg("Versions"), m.versions > 1 && formatNumber(m.versions)],
          [msg("Replaced"), m.replaced_at && formatDate(m.replaced_at)],
          [msg("Expires"), m.expires_at && formatDate(m.expires_at)],
        ]
          .filter((x) => x[1])
          .map(([a, b]) => [h("dt", {}, a), h("dd", {}, b)]),
      ),
      actions.length > 0 &&
        h(
          "div.row",
          {},
          actions.map(([name, run, cls]) =>
            button(
              name,
              async (b) => {
                if ((await run()) !== false) b.closest("dialog")?.dismiss(true);
              },
              cls,
            ),
          ),
        ),
    ],
    { cls: "warn" },
  );
/** Adds (without m) or corrects a memory. send(values) does it; its answer is returned. */
async function memoryDialog(title, m, send, { expires, hint } = {}) {
  const text = textArea({ rows: 5, required: true, maxlength: 4000, value: m?.content ?? "" }),
    kind = segmented(Object.entries(KINDS), m?.kind ?? "preference", undefined, { "aria-label": msg("Kind") }),
    topic = textInput({ value: m?.topic ?? "", maxlength: 80, placeholder: msg("writing style") }),
    importance = segmented(
      [1, 2, 3, 4, 5].map((x) => [x, String(x)]),
      m?.importance ?? 3,
      undefined,
      { "aria-label": msg("Importance") },
    ),
    days = selectBox(
      [
        [0, msg("Never")],
        [7, msg("In 7 days")],
        [30, msg("In 30 days")],
        [365, msg("In 1 year")],
      ],
      0,
    );
  let answer;
  await dialog(
    title,
    [
      hint && h("p", {}, hint),
      field(msg("What to remember"), text, msg("One statement, written so that it is clear without the conversation.")),
      field(msg("Kind"), kind),
      field(msg("Topic (optional)"), topic, msg("A new memory about the same topic takes the place of the old one.")),
      field(msg("Importance"), importance),
      expires && field(msg("Forget it"), days),
    ],
    {
      cls: "warn",
      save: async () => {
        answer = await send({
          content: text.value.trim(),
          kind: kind.val,
          topic: topic.value.trim(),
          importance: Number(importance.val),
          ...(expires && days.val && { expires_in_days: days.val }),
        });
      },
    },
  );
  return answer;
}
/** What can be done with a memory. base: address of the list it belongs to; done() refreshes the page. */
const actionsFor = (c, base, done) => {
  const change = (m, body, text) => async () => {
    await c.api.post(`${base}/${q(m.id)}`, body, "PATCH");
    toast(text);
    await done("change", m);
  };
  return {
    confirm: (m) => change(m, { confirmed: true }, msg("Confirmed")),
    share: (m) => async () => {
      const text = m.content.slice(0, 200);
      if (
        !(await confirmDialog(
          msg("Share this memory?"),
          m.person.startsWith("user:")
            ? msg("From now on it is known to everybody who uses the app: “{0}”", text)
            : msg("From now on the agents of everybody in this project know it: “{0}”", text),
          { primary: msg("Share"), harmless: true },
        ))
      )
        return false;
      return change(m, { shared: true }, msg("Shared"))();
    },
    correct: (m) => async () => {
      const answer = await memoryDialog(
        msg("Correct"),
        m,
        (values) => c.api.post(`${base}/${q(m.id)}`, values, "PATCH"),
        {
          hint: msg("The old version stays in the history."),
        },
      );
      if (!answer) return false;
      toast(msg("Saved"));
      return done("change", m);
    },
    remove: (m) => async () => {
      if (
        !(await confirmDialog(
          msg("Forget this?"),
          msg("“{0}” is deleted permanently, with its older versions.", m.content.slice(0, 200)),
          { primary: msg("Forget") },
        ))
      )
        return false;
      await c.api(`${base}/${q(m.id)}`, { method: "DELETE" });
      toast(msg("Forgotten"));
      return done("remove", m);
    },
  };
};
const replacedBox = (onChange) => checkbox(msg("Older versions too"), false, null, onChange);
const kindSelect = (onChange) =>
  selectBox([["", msg("All kinds")], ...Object.entries(KINDS)], "", onChange, { "aria-label": msg("Kind") });
/** Waits until somebody stops typing. */
const calmly = (run) => {
  let timer;
  return (v) => {
    clearTimeout(timer);
    timer = setTimeout(() => run(v), 300);
  };
};

// ---- own memory ----
async function mine(c) {
  const filter = { q: "", kind: "", old: false },
    first = await c.api("/memory"),
    list = h("div.stack.tight"),
    load = async () => draw(await c.api(`/memory?q=${q(filter.q)}&kind=${filter.kind}${filter.old ? "&old=1" : ""}`)),
    can = actionsFor(c, "/memory", () => load());
  const set = (k) => (v) => {
    filter[k] = v;
    return load();
  };
  const add = async () => {
    const r = await memoryDialog(msg("Add memory"), null, (values) => c.api.post("/memory", values), {
      expires: true,
    });
    if (!r) return;
    toast(
      r.status === "known"
        ? msg("This was already known")
        : r.status === "replaced"
          ? msg("Saved in place of an older one")
          : msg("Saved"),
    );
    await load();
    if (r.status === "stored" && r.similar?.length)
      await dialog(msg("These sound similar"), [
        h("p", {}, msg("If one of them is outdated, forget it. Otherwise an agent may find both.")),
        h(
          "ul.stack.tight",
          {},
          r.similar.map((m) => {
            const row = memoryRow(m, {
              open: null,
              actions: iconButton(
                "bin",
                msg("Forget"),
                async () => (await can.remove(m)()) !== false && row.remove(),
                "danger",
              ),
            });
            return row;
          }),
        ),
      ]);
  };
  const open = (m) =>
    showMemory(
      m,
      [!m.replaced_at && [msg("Edit"), can.correct(m)], [msg("Forget"), can.remove(m), "danger"]].filter(Boolean),
    );
  const draw = ({ items, total }) =>
    list.replaceChildren(
      ...flatten([
        items.length
          ? memoryList(
              items.map((m) =>
                memoryRow(m, {
                  open: () => open(m),
                  actions: flatten([
                    !m.replaced_at && iconButton("write", msg("Edit"), can.correct(m)),
                    iconButton("bin", msg("Forget"), can.remove(m), "danger"),
                  ]),
                }),
              ),
            )
          : filter.q || filter.kind
            ? emptyState("search", msg("No matches"))
            : emptyState(
                "memory",
                msg("Nothing remembered yet"),
                msg("Connect an agent over MCP with the permission “Memory”, or write something down yourself."),
                h("a.btn", { href: c.on + "/api/agent" }, msg("Connect an agent")),
              ),
        !filter.q &&
          !filter.kind &&
          total > items.length &&
          h("p.mute", {}, msg("{0} of {1} are shown. Search to find the others.", items.length, total)),
      ]),
    );
  const forgetAll = async () => {
    if (
      !(await confirmDialog(
        msg("Forget everything?"),
        msg("All memories about you in this project are deleted permanently. What is shared with the team stays."),
        { primary: msg("Forget everything"), confirmText: c.ref },
      ))
    )
      return;
    await c.api.post("/memory/forget", { all: true });
    toast(msg("Forgotten"));
    c.reload();
  };
  draw(first);
  return {
    extra: [
      button(["target", msg("Try it")], () => tryDialog(c)),
      button(["plus", msg("Add memory")], add, "primary"),
      first.total > 0 &&
        menuButton(
          ["more", ""],
          [{ label: msg("Forget everything"), icon: "bin", cls: "danger", run: forgetAll }],
          "glyph",
          { "aria-label": msg("More actions"), fromRight: true },
        ),
    ],
    body: [
      first.total > 0 &&
        h(
          "div.row",
          {},
          searchBox(msg("Search my memory"), "", calmly(set("q"))),
          kindSelect(set("kind")),
          replacedBox(set("old")),
        ),
      list,
      looks(first.reviews ?? []),
    ],
  };
}
/** Who looked at my memory: nobody should have to ask for it. */
function looks(reviews) {
  const list = h("ul"),
    show = (n) =>
      list.replaceChildren(
        ...flatten([
          reviews.slice(0, n).map((x) => h("li.tree-row", {}, x.by, h("span.push.mute", {}, formatWhen(x.at)))),
          reviews.length > n &&
            h(
              "li.tree-row",
              {},
              button(msg("Show all {0}", reviews.length), () => show(reviews.length), "small"),
            ),
        ]),
      );
  show(4);
  return h(
    "section.stack.tight",
    {},
    h("h2", {}, msg("Who looked at my memory")),
    reviews.length
      ? h("div.card.filled", {}, list)
      : h("p.mute", {}, msg("Nobody so far. When somebody does, their name and the time appear here.")),
  );
}
/** Shows what an agent would get for a question. */
function tryDialog(c) {
  const question = textInput({
      type: "search",
      placeholder: msg("How should I write emails?"),
      onkeydown: (e) => {
        if (e.key !== "Enter") return;
        e.preventDefault();
        go.click();
      },
    }),
    answer = h("div.stack", { "aria-live": "polite" }),
    block = (title, text, items) =>
      items.length > 0 &&
      h(
        "section.stack.tight",
        {},
        h("h3", {}, title),
        h("p.mute", {}, text),
        memoryList(items.map((m) => memoryRow(m, { open: null }))),
      ),
    go = button(
      ["search", msg("Ask")],
      async () => {
        const query = question.value.trim();
        if (!query) return question.focus();
        const r = await c.api.post("/memory/recall", { query, limit: 8 });
        answer.replaceChildren(
          ...flatten([
            block(msg("Rules"), msg("An agent always gets these first."), r.rules),
            block(
              msg("Fits the question"),
              r.mode === "words"
                ? msg("Found by words only, best first.")
                : msg("Found by words and meaning, best first."),
              r.memories,
            ),
            !r.rules.length && !r.memories.length && emptyState("search", msg("Nothing fits this question")),
          ]),
        );
      },
      "primary",
    );
  return dialog(
    msg("What would an agent know?"),
    [
      field(
        msg("Question"),
        h("div.ask", {}, question, go),
        msg("Uses your own memory and what is shared with the team. Nothing is changed."),
      ),
      answer,
    ],
    { cls: "wide" },
  );
}

// ---- analysis ----
let period = 30;
async function analysis(c) {
  const r = await c.api("/memory/review/overview?days=" + period),
    t = r.totals,
    people = (x) => `${c.on}/memory/everyone?person=${q(x.person)}`,
    memories = (n) => msg("{0} {1|memory|memories}", formatNumber(n), n),
    tile = (name, value, sub) =>
      h("div.tile", {}, h("span.eyebrow", {}, name), h("strong", {}, formatNumber(value)), h("span.mute", {}, sub));
  return {
    extra: [
      segmented(
        [
          [7, msg("7 days")],
          [30, msg("30 days")],
          [90, msg("90 days")],
        ],
        period,
        (v) => {
          period = v;
          c.reload();
        },
        { "aria-label": msg("Period") },
      ),
    ],
    body: [
      reviewNotice(c),
      h(
        "div.tiles",
        {},
        tile(msg("Memories"), t.items, msg("{0} {0|rule|rules}, {1} replaced", t.rules, t.replaced)),
        tile(msg("People"), t.people, msg("with {0} {0|agent|agents}", t.agents)),
        tile(msg("Concluded by agents"), t.by_agent, msg("{0} not confirmed by a person", r.findings.unconfirmed)),
        tile(
          msg("Never used"),
          t.never_used,
          t.expiring > 0 ? msg("{0} {0|expires|expire} soon", t.expiring) : msg("no agent has asked for them"),
        ),
      ),
      h(
        "div.grid-2",
        {},
        h(
          "section.card.stack",
          {},
          h("h2", {}, msg("New memories per day")),
          dayChart(Object.fromEntries(r.by_day.map((x) => [x.day, x.n])), period, memories),
        ),
        ranking(
          msg("Kinds"),
          r.by_kind.map((x) => ({ name: KINDS[x.kind] ?? x.kind, n: x.n })),
        ),
        ranking(
          msg("People"),
          r.people.map((x) => ({
            name: personName(x.person, x.name),
            href: people(x),
            sub: [
              { user: msg("user of the app"), team: msg("shared"), app: msg("shared") }[x.kind] ?? msg("team member"),
              x.agents > 0 && msg("{0} {0|agent|agents}", x.agents),
            ]
              .filter(Boolean)
              .join(", "),
            n: x.items,
          })),
        ),
        ranking(
          msg("Agents"),
          r.agents.map((x) => ({
            name: x.agent,
            href: `${c.on}/memory/everyone?agent=${q(x.agent)}`,
            sub: x.by_agent > 0 && msg("{0} concluded by itself", x.by_agent),
            n: x.items,
          })),
        ),
        ranking(
          msg("Topics"),
          r.topics.map((x) => ({
            name: x.topic,
            href: `${c.on}/memory/everyone?q=${q(x.topic)}`,
            sub: msg("{0} {0|person|people}", x.people),
            n: x.n,
          })),
          "full",
        ),
      ),
      findings(c, r.findings),
    ],
  };
}
/** Named bars, the longest first. */
function ranking(title, rows, cls = "") {
  const most = Math.max(...rows.map((x) => x.n), 1);
  return h(
    "section.card.stack",
    { class: cls },
    h("h2", {}, title),
    rows.length
      ? h(
          "ul.ranking",
          {},
          rows
            .slice(0, 8)
            .map((x) =>
              h(
                "li",
                {},
                h(
                  "div",
                  {},
                  x.href ? h("a.truncate", { href: x.href }, x.name) : h("span.truncate", {}, x.name),
                  x.sub && h("span.hint.truncate", {}, x.sub),
                ),
                h("div.meter.wide", {}, h("i", { style: { width: (x.n / most) * 100 + "%" } })),
                h("span", {}, formatNumber(x.n)),
              ),
            ),
        )
      : h("p.mute", {}, msg("Nothing yet")),
  );
}
const FINDINGS = {
  duplicates: [msg("Duplicates"), msg("The same thing was remembered more than once. Keep the better one.")],
  conflicts: [msg("Conflicts"), msg("These may contradict each other. Keep the one that is true.")],
  sensitive: [msg("Sensitive"), msg("Looks like something that should not be kept, such as health or card data.")],
  unused: [msg("Never used"), msg("Older than a month and no agent ever needed it.")],
  unconfirmed: [
    msg("Unconfirmed"),
    msg("An agent concluded this by itself. Confirm what is true, correct or delete the rest."),
  ],
};
function findings(c, counts) {
  const list = h("div.stack"),
    about = h("p.mute"),
    left = { ...counts },
    names = {};
  let type = Object.keys(FINDINGS).find((x) => counts[x]) ?? "duplicates",
    groups = 0;
  const write = () => {
    for (const [k, el] of Object.entries(names)) el.textContent = `${FINDINGS[k][0]} ${formatNumber(left[k])}`;
  };
  const load = async () => {
    const wanted = type;
    about.textContent = FINDINGS[type][1];
    const r = await c.api("/memory/review/findings?type=" + type);
    if (wanted !== type) return;
    groups = r.groups.length;
    const isPair = ["duplicates", "conflicts"].includes(type);
    list.replaceChildren(
      ...flatten(
        !groups
          ? emptyState("check", msg("Nothing to do here"))
          : isPair
            ? r.groups.map(pairCard)
            : h("div.card.filled", {}, h("ul", {}, r.groups.map(single))),
      ),
    );
  };
  /** Solved on the spot: it leaves the list. Only when the list is empty the next ones are fetched. */
  const solved = async (el) => {
    el.remove();
    left[type] = Math.max(0, left[type] - 1);
    write();
    if (!--groups) await load();
  };
  const buttons = (m, can) => [
    iconButton("write", msg("Correct"), can.correct(m)),
    iconButton("bin", msg("Delete"), can.remove(m), "danger"),
  ];
  const single = ({ reason, items: [m] }) => {
    const can = actionsFor(c, "/memory/review", () => solved(row)),
      row = memoryRow(m, {
        who: true,
        open: () => showMemory(m, []),
        note: type === "sensitive" && serverText(reason),
        actions: flatten([type === "unconfirmed" && button(msg("Confirm"), can.confirm(m), "small"), buttons(m, can)]),
      });
    return row;
  };
  const pairCard = ({ items }) => {
    const rows = new Map();
    const drop = async (m) => {
      rows.get(m).remove();
      rows.delete(m);
      if (rows.size === 1) await solved(card);
    };
    const can = actionsFor(c, "/memory/review", (what, m) => (what === "remove" ? drop(m) : load()));
    const keep = (m) => async () => {
      const others = [...rows.keys()].filter((x) => x !== m);
      if (
        !(await confirmDialog(
          msg("Keep only this one?"),
          msg("“{0}” stays. {1} {1|other is|others are} deleted permanently.", m.content.slice(0, 200), others.length),
          { primary: msg("Delete the {0|other one|others}", others.length) },
        ))
      )
        return;
      for (const x of others) {
        await c.api("/memory/review/" + q(x.id), { method: "DELETE" });
        await drop(x);
      }
      toast(msg("Done"));
    };
    for (const m of items)
      rows.set(
        m,
        memoryRow(m, {
          who: true,
          open: () => showMemory(m, []),
          actions: [button(msg("Keep this one"), keep(m), "small"), ...buttons(m, can)],
        }),
      );
    const card = h("div.card.filled", {}, h("ul", {}, [...rows.values()]));
    return card;
  };
  const pick = segmented(
    Object.keys(FINDINGS).map((k) => [k, (names[k] = h("span"))]),
    type,
    (v) => {
      type = v;
      load().catch(showError);
    },
    { "aria-label": msg("Findings") },
  );
  write();
  load().catch(showError);
  return h("section.stack", {}, h("div.stack.tight", {}, h("h2", {}, msg("Worth a look")), about), pick, list);
}

// ---- the memory of everybody ----
async function everyone(c) {
  const filter = {
      person: c.query.get("person") ?? "",
      agent: c.query.get("agent") ?? "",
      kind: "",
      q: c.query.get("q") ?? "",
      old: "",
    },
    address = (before = "") =>
      "/memory/review?" + new URLSearchParams(Object.entries({ ...filter, before }).filter((x) => x[1])),
    [people, first] = await Promise.all([c.api("/memory/review/overview?days=30"), c.api(address())]),
    list = h("ul"),
    box = h("div"),
    count = h("span.mute", { "aria-live": "polite" });
  let next = "";
  const load = async () => show(await c.api(address())),
    can = actionsFor(c, "/memory/review", () => load());
  const set = (k) => (v) => {
    filter[k] = v === true ? "1" : v || "";
    return load().catch(showError);
  };
  const row = (m) =>
    memoryRow(m, {
      who: true,
      open: () =>
        showMemory(
          m,
          [
            !m.replaced_at && [msg("Correct"), can.correct(m)],
            !m.replaced_at && !m.confirmed && m.said_by === "agent" && [msg("Confirm"), can.confirm(m)],
            !m.replaced_at &&
              !m.shared && [
                m.person.startsWith("user:") ? msg("Share with all users") : msg("Share with the team"),
                can.share(m),
              ],
            [msg("Delete"), can.remove(m), "danger"],
          ].filter(Boolean),
        ),
    });
  const more = button(msg("Show more"), async () => {
    const r = await c.api(address(next));
    list.append(...r.items.map(row));
    next = r.next;
    more.hidden = !next;
  });
  const show = (r) => {
    next = r.next;
    more.hidden = !next;
    count.textContent = msg("{0} {1|memory|memories}", formatNumber(r.total), r.total);
    list.replaceChildren(...r.items.map(row));
    box.replaceChildren(
      r.items.length ? h("div.card.filled", {}, list) : emptyState("search", msg("No memories match this filter")),
    );
  };
  show(first);
  const add = async () => {
    const r = await memoryDialog(
      msg("Add for the team"),
      { kind: "rule", importance: 4 },
      (values) => c.api.post("/memory/review", values),
      { hint: msg("The agents of everybody in this project get to know it.") },
    );
    if (!r) return;
    toast(msg("Saved"));
    await load();
  };
  return {
    extra: [button(["plus", msg("Add for the team")], add, "primary")],
    body: [
      reviewNotice(c),
      h(
        "div.row",
        {},
        searchBox(msg("Search the text"), filter.q, calmly(set("q"))),
        selectBox(
          [["", msg("Everybody")], ...people.people.map((x) => [x.person, personName(x.person, x.name)])],
          filter.person,
          set("person"),
          { "aria-label": msg("Person") },
        ),
        selectBox(
          [["", msg("All agents")], ...people.agents.map((x) => [x.agent, x.agent])],
          filter.agent,
          set("agent"),
          { "aria-label": msg("Agent") },
        ),
        kindSelect(set("kind")),
        replacedBox(set("old")),
        h("span.push", {}, count),
      ),
      box,
      h("div.row", {}, more),
    ],
  };
}
