// Projects: card list, new project (empty, copy, backup, Supabase), trash and the project home page.
import { msg, locale, serverText } from "./i18n.js";
import {
  h,
  svg,
  icon,
  api,
  post,
  projectApi,
  button,
  iconButton,
  field,
  textInput,
  textArea,
  checkbox,
  selectBox,
  segmented,
  dialog,
  confirmDialog,
  openMenu,
  toast,
  emptyState,
  pageHeader,
  badge,
  liveBadge,
  formatWhen,
  formatDate,
  formatNumber,
  compactNumber,
  formatBytes,
  fold,
  searchBox,
  copyText,
  prefs,
  showError,
  countUp,
} from "./core.js";
import { state, loadProjects, render } from "./shell.js";
import { templatePicker, applyTemplate } from "./templates.js";

const slug = (x) =>
  fold(x)
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^[^a-z]+/, "")
    .slice(0, 30)
    .replace(/-+$/, "");
const sparkline = (series) => {
  const max = Math.max(...series, 1),
    slot = 110 / series.length;
  return svg(
    "svg",
    { class: "sparkline", viewBox: "0 0 110 30", "aria-hidden": "true" },
    series.map((v, i) => {
      const y = v ? Math.max(2, (v / max) * 28) : 1;
      return svg("rect", {
        x: (i * slot).toFixed(2),
        y: 30 - y,
        width: (slot - 1.3).toFixed(2),
        height: y,
        rx: 1,
        class: v ? "" : "zero",
      });
    }),
  );
};

/** "backup {time}" with the time as an element, so that the sentence stays in one piece for translation. */
const backupAge = (at) => {
  const [before, after] = msg("backup {0}", "\u0000").split("\u0000");
  return [before, formatWhen(at), after];
};

export async function projects({ me, path, go, reload }) {
  const [all, stats] = await Promise.all([loadProjects(), api("/projects/stats")]),
    statsByRef = Object.fromEntries(stats.map((x) => [x.ref, x])),
    canCreate = me.scopes.includes("projects");
  const view = prefs.read("projects", { format: "cards", order: "name" });
  let query = "",
    status = "all";
  const listBox = h("div"),
    kept = all.filter((x) => x.status !== "trashed"),
    trashed = all.filter((x) => x.status === "trashed");
  const menu = (b, p) =>
    openMenu(
      b,
      [
        { label: msg("Open"), icon: "go", href: `#/p/${p.ref}` },
        { label: msg("Copy URL"), icon: "copy", run: () => copyText(p.url) },
        canCreate &&
          p.status === "active" && {
            label: msg("Create a test copy"),
            icon: "branch",
            run: () => newProjectDialog({ kind: "clone", source: p.ref }),
          },
        p.scopes.includes("settings") && {
          label: msg("Settings"),
          icon: "gear",
          href: `#/p/${p.ref}/settings`,
        },
        p.scopes.includes("settings") &&
          p.status === "active" && {
            label: msg("Pause"),
            icon: "pause",
            run: async () => {
              if (
                await confirmDialog(
                  msg("Pause this project?"),
                  msg(
                    "Apps connected to {0} will stop working. No data is deleted and you can restart it at any time.",
                    p.name,
                  ),
                  { primary: msg("Pause") },
                )
              ) {
                await projectApi(p.ref).post("/pause");
                reload();
              }
            },
          },
        p.scopes.includes("settings") &&
          p.status === "paused" && {
            label: msg("Restart"),
            icon: "play",
            run: async () => {
              await projectApi(p.ref).post("/resume");
              reload();
            },
          },
        p.scopes.includes("settings") && state.me.scopes.includes("projects") && "-",
        p.scopes.includes("settings") &&
          state.me.scopes.includes("projects") && {
            label: msg("Delete project"),
            icon: "bin",
            cls: "danger",
            run: () => deleteProjectDialog(p, reload),
          },
      ],
      { fromRight: true },
    );
  const statusBadge = (p) =>
    p.status === "active"
      ? h(
          "span.row.tight",
          {},
          h("i.dot", { class: p.awake ? "good" : "" }),
          h("span.mute", {}, p.awake ? msg("Running") : msg("Asleep")),
        )
      : h(
          "span.row.tight",
          {},
          h("i.dot", { class: p.status === "failed" ? "bad" : "warn" }),
          h(
            "span.mute",
            {},
            {
              paused: msg("Paused"),
              creating: msg("Preparing"),
              failed: msg("Failed to open"),
            }[p.status],
          ),
        );
  const badges = (p) => [p.production && liveBadge(), p.parent && badge(msg("COPY: {0}", p.parent), "info large")];
  const card = (p) => {
    const x = statsByRef[p.ref] ?? {};
    const more = iconButton("more", msg("{0} actions", p.name), () => menu(more, p));
    return h(
      "article.project",
      {},
      h("a", { href: `#/p/${p.ref}` }, p.name),
      more,
      h("div.row.tight", {}, h("span.mono.mute.truncate", {}, "/p/" + p.ref), badges(p)),
      h(
        "div.foot-row",
        {},
        h(
          "dl",
          {},
          h("div", {}, h("dt", {}, msg("Size")), h("dd", {}, formatBytes(x.bytes))),
          h("div", {}, h("dt", {}, msg("Requests, 24 h")), h("dd", {}, formatNumber(x.requests))),
        ),
        x.series && sparkline(x.series),
      ),
      h(
        "div.row",
        {},
        statusBadge(p),
        h(
          "span.push.mute",
          { title: x.last_backup ? formatDate(x.last_backup.at) : "" },
          x.last_backup?.at ? backupAge(x.last_backup.at) : msg("no backup"),
        ),
      ),
    );
  };
  const row = (p) => {
    const x = statsByRef[p.ref] ?? {};
    const more = iconButton("more", msg("{0} actions", p.name), () => menu(more, p));
    return h(
      "tr.clickable",
      {
        onclick: (e) => {
          if (!e.target.closest("button,a")) go(`#/p/${p.ref}`);
        },
      },
      h("td", {}, h("div.row.start", {}, h("a", { href: `#/p/${p.ref}` }, p.name), badges(p))),
      h("td.mono.mute", {}, "/p/" + p.ref),
      h("td", {}, statusBadge(p)),
      h("td", {}, formatBytes(x.bytes)),
      h("td", {}, formatNumber(x.requests)),
      h("td", {}, formatWhen(x.last_backup?.at)),
      h("td", {}, h("div.row", {}, more)),
    );
  };
  const renderList = () => {
    const needle = fold(query),
      shown = kept.filter(
        (p) =>
          fold(p.name + " " + p.ref).includes(needle) &&
          (status === "all" ||
            (status === "live" ? p.production : status === "copy" ? p.parent : p.status !== "active")),
      );
    shown.sort((a, b) =>
      view.order === "name"
        ? a.name.localeCompare(b.name, locale)
        : view.order === "size"
          ? (statsByRef[b.ref]?.bytes ?? 0) - (statsByRef[a.ref]?.bytes ?? 0)
          : view.order === "requests"
            ? (statsByRef[b.ref]?.requests ?? 0) - (statsByRef[a.ref]?.requests ?? 0)
            : new Date(b.created_at) - new Date(a.created_at),
    );
    prefs.write("projects", view);
    listBox.replaceChildren(
      !kept.length
        ? canCreate
          ? welcome(me)
          : emptyState("box", msg("No projects yet"), msg("Projects appear here once an administrator adds you."))
        : !shown.length
          ? emptyState("search", msg("No matching projects"), msg("Change the search or the filter."))
          : view.format === "cards"
            ? h("div.project-grid", {}, shown.map(card))
            : h(
                "div.card.filled",
                {},
                h(
                  "div.scroll-x",
                  {},
                  h(
                    "table",
                    {},
                    h(
                      "thead",
                      {},
                      h(
                        "tr",
                        {},
                        [
                          msg("Project"),
                          msg("Address"),
                          msg("Status"),
                          msg("Size"),
                          msg("Requests, 24 h"),
                          msg("Last backup"),
                          "",
                        ].map((x) => h("th", { scope: "col" }, x || h("span.sr-only", {}, msg("Action")))),
                      ),
                    ),
                    h("tbody", {}, shown.map(row)),
                  ),
                ),
              ),
    );
  };
  renderList();
  if (path[0] === "new" && canCreate) {
    history.replaceState(null, "", "#/projects");
    setTimeout(() => newProjectDialog());
  }
  const layoutToggle = h(
    "span.row.tight",
    {},
    ...[
      ["cards", "grid", msg("Cards")],
      ["list", "list", msg("List")],
    ].map(([format, glyph, label]) => {
      const b = iconButton(
        glyph,
        label,
        () => {
          view.format = format;
          for (const x of layoutToggle.children) x.setAttribute("aria-pressed", String(x === b));
          renderList();
        },
        "",
        { "aria-pressed": String(view.format === format) },
      );
      return b;
    }),
  );
  return [
    pageHeader(
      msg("Projects"),
      msg("{0} / {1} projects", kept.length, me.max_projects),
      canCreate &&
        button(["plus", msg("New project")], () => newProjectDialog(), "primary", {
          disabled: kept.length + trashed.length >= me.max_projects,
          title: kept.length + trashed.length >= me.max_projects ? msg("Project limit reached") : null,
        }),
    ),
    kept.length > 0 &&
      h(
        "div.row",
        {},
        searchBox(msg("Search projects"), "", (v) => {
          query = v;
          renderList();
        }),
        selectBox(
          [
            ["all", msg("All")],
            ["live", msg("Live")],
            ["copy", msg("Copies")],
            ["stopped", msg("Not running")],
          ],
          "all",
          (v) => {
            status = v;
            renderList();
          },
          { "aria-label": msg("Status") },
        ),
        selectBox(
          [
            ["name", msg("By name")],
            ["new", msg("Newest")],
            ["size", msg("Largest")],
            ["requests", msg("Most requests")],
          ],
          view.order,
          (v) => {
            view.order = v;
            renderList();
          },
          { "aria-label": msg("Sort by") },
        ),
        h("span.push", {}, layoutToggle),
      ),
    openNotice(me),
    listBox,
    trashed.length > 0 &&
      h(
        "section.stack.tight",
        {},
        h("h2", {}, msg("Trash")),
        h(
          "div.card.filled.scroll-x",
          {},
          h(
            "table",
            {},
            h(
              "tbody",
              {},
              trashed.map((p) =>
                h(
                  "tr",
                  {},
                  h("td", {}, p.name, " ", h("span.mono.mute", {}, "/p/" + p.ref)),
                  h("td.mute", {}, msg("Deleted permanently on {0}", formatDate(p.purge_at))),
                  h(
                    "td",
                    {},
                    p.scopes.includes("settings") &&
                      canCreate &&
                      h(
                        "div.row",
                        {},
                        button(
                          msg("Restore"),
                          async () => {
                            await projectApi(p.ref).post("/untrash");
                            toast(msg("Project restored"));
                            reload();
                          },
                          "small",
                        ),
                        button(
                          msg("Delete permanently"),
                          async () => {
                            if (
                              await confirmDialog(
                                msg("Delete this project permanently?"),
                                msg("The database, users, files and backups are erased. There is no way back."),
                                {
                                  primary: msg("Delete permanently"),
                                  confirmText: p.ref,
                                },
                              )
                            ) {
                              await api(`/projects/${p.ref}/permanent`, {
                                method: "DELETE",
                                body: { confirm: p.ref },
                              });
                              toast(msg("Deleted permanently"));
                              reload();
                            }
                          },
                          "small danger",
                        ),
                      ),
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
  ];
}

/** New project dialog; preset: {kind, source, archive}, where archive is the id of a backup. */
/** First visit: ways to start, then what makes the server ready for real use. */
function welcome(me) {
  const start = (glyph, title, text, preset, cls = "") =>
    h(
      "button.start-card",
      { type: "button", class: cls, onclick: () => newProjectDialog(preset).catch(showError) },
      h("span.notice-icon", {}, icon(glyph, 20)),
      h("b", {}, title),
      h("span", {}, text),
    );
  const next = (done, title, text, href, run) =>
    h(
      "li",
      {},
      icon(done ? "check" : "go", 15, done ? "ok" : ""),
      h(
        "div",
        {},
        run
          ? h("button.rel", { type: "button", onclick: () => run().catch(showError) }, title)
          : h("a", { href }, title),
        h("p.mute", {}, text),
      ),
    );
  return h(
    "div.stack.welcome",
    {},
    h(
      "section.card.welcome-card",
      {},
      h("h2", {}, msg("Welcome to BaseHive")),
      h("p.mute", {}, msg("Every project has its own database, users, keys and files. How do you want to start?")),
      h(
        "div.start-grid",
        {},
        start("plus", msg("Empty project"), msg("Start from scratch"), {}, "main"),
        start("sparkles", msg("From a template"), msg("To-do, blog, shop, bookings, chat or documents"), {
          kind: "template",
        }),
        start("link", msg("Move from Supabase"), msg("Tables, policies and users"), { kind: "supabase" }),
      ),
    ),
    h(
      "section.card",
      {},
      h("div.card-head", {}, h("h2", {}, msg("Before real use"))),
      h(
        "ol.steps",
        {},
        next(
          me.second_factor,
          msg("Turn on two-step sign-in"),
          msg("The panel can reach all data; a password alone is not enough."),
          null,
          async () =>
            (await import("./account.js")).secondFactorDialog(me, (on) => {
              me.second_factor = on;
              render();
            }),
        ),
        me.scopes.includes("server") &&
          next(
            false,
            msg("Send backups to another place"),
            msg("Nightly backups stay on this server until you connect a bucket."),
            "#/server",
          ),
        me.scopes.includes("server") &&
          next(false, msg("Limit who can reach the panel"), msg("Choose the addresses that may open it."), "#/server"),
        me.scopes.includes("members") &&
          next(false, msg("Invite your team"), msg("Each person gets their own account and permissions."), "#/team"),
      ),
    ),
  );
}
/** Stays until the second step is on: a panel that the whole internet can open should not hang on one password. */
function openNotice(me) {
  if (!me.open_panel || me.second_factor) return null;
  const box = h(
    "div.notice.ask",
    {},
    icon("warning"),
    h("span", {}, msg("Anybody on the internet can open the sign-in page, and only a password protects your account.")),
    button(msg("Turn on two-step sign-in"), async () =>
      (await import("./account.js")).secondFactorDialog(me, (on) => {
        me.second_factor = on;
        if (on) box.remove();
      }),
    ),
  );
  return box;
}
export async function newProjectDialog(preset = {}) {
  const sources = state.projects.filter(
    (x) => ["active", "paused"].includes(x.status) && ["backup", "users", "keys"].every((y) => x.scopes.includes(y)),
  );
  const orphans = state.me.admin ? await api("/backups/orphans").catch(() => []) : [],
    DISK = "?disk"; // backups left on disk that no listed project owns
  let kind = preset.kind ?? "empty",
    addressEdited = false;
  const name = textInput({
      required: true,
      maxlength: 80,
      placeholder: msg("Bookings"),
      oninput: () => {
        if (!addressEdited) address.value = slug(name.value);
        setAddress();
      },
    }),
    address = textInput({
      class: "mono",
      required: true,
      maxlength: 30,
      placeholder: "bookings",
      oninput: () => {
        addressEdited = true;
        setAddress();
      },
    }),
    addressField = field(msg("Address"), address, " ");
  const setAddress = () => {
    addressField.querySelector(".hint").textContent = msg(
      "{0}/p/{1} · cannot be changed later",
      state.me.url,
      address.value || "…",
    );
  };
  const source =
      sources.length || orphans.length
        ? selectBox(
            [
              ...sources.map((x) => [x.ref, x.name, x.ref]),
              ...(orphans.length
                ? [
                    [
                      DISK,
                      msg("Backups found on disk"),
                      msg("{0} {0|backup does|backups do} not belong to any project", orphans.length),
                    ],
                  ]
                : []),
            ],
            preset.source ?? sources[0]?.ref ?? DISK,
            () => {
              loadBackups();
              suggestName();
            },
          )
        : null,
    copyData = checkbox(
      msg("Copy the data too"),
      true,
      msg("When off, only tables, policies and functions are copied."),
    );
  const backupPicker = h("div"),
    productionBox = checkbox(
      msg("Production project"),
      false,
      msg("Shows a LIVE badge in the panel and asks for the name before deletion."),
    ),
    dsnInput = textArea({
      class: "mono",
      rows: 3,
      placeholder: "postgresql://postgres.xxxx:PASSWORD@aws-0-eu-central-1.pooler.supabase.com:5432/postgres",
    });
  let backup;
  async function loadBackups() {
    if (kind !== "backup" || !source) return;
    if (source.val === DISK) {
      backup = selectBox(
        orphans.map((x, i) => [
          String(i),
          `${x.name || x.ref || msg("Unknown name")}, ${formatDate(x.at)}`,
          formatBytes(x.bytes),
        ]),
        "0",
        () => suggestName(),
      );
      return void backupPicker.replaceChildren(field(msg("Backup"), backup));
    }
    backup = null;
    backupPicker.replaceChildren(h("p.mute", {}, msg("Reading backups…")));
    try {
      const list = (await projectApi(source.val)("/backups")).filter((x) => x.status === "ok");
      backup = list.length
        ? selectBox(
            list.map((x) => [
              x.id,
              formatDate(x.finished_at),
              `${{ nightly: msg("nightly backup"), manual: msg("manual backup"), deletion: msg("before deletion"), update: msg("before an update") }[x.kind] ?? x.kind}, ${formatBytes(x.bytes)}`,
            ]),
            preset.archive ?? list[0].id,
          )
        : null;
      backupPicker.replaceChildren(
        backup ? field(msg("Backup"), backup) : h("div.notice", {}, msg("This project has no healthy backup.")),
      );
    } catch (e) {
      backupPicker.replaceChildren(h("div.notice.bad", {}, e.message));
    }
  }
  const suggestName = () => {
    if (addressEdited || !source || !["clone", "backup"].includes(kind)) return;
    const base = sources.find((x) => x.ref === source.val) ?? {
        ref: orphans[backup?.val || 0]?.ref || msg("restored"),
        name: orphans[backup?.val || 0]?.name || msg("Backup"),
      },
      suffix = kind === "clone" ? msg("test") : msg("from backup");
    let n = 1,
      ref;
    do {
      ref = slug(`${base.ref}-${suffix}${n > 1 ? "-" + n : ""}`);
      n++;
    } while (state.projects.some((x) => x.ref === ref));
    name.value = `${base.name} ${suffix}${n > 2 ? " " + (n - 1) : ""}`;
    address.value = ref;
    setAddress();
  };
  const KINDS = [
    ["empty", "plus", msg("Empty project"), msg("Start from scratch")],
    ["template", "sparkles", msg("From a template"), msg("To-do, blog, shop, bookings, chat or documents")],
    ["clone", "branch", msg("Copy of a project"), msg("Duplicate a project to try things out")],
    ["backup", "archive", msg("From a backup"), msg("Open an earlier state as a new project")],
    ["supabase", "link", msg("Move from Supabase"), msg("Tables, policies and users")],
  ];
  const kindPicker = h(
    "div.option",
    { role: "radiogroup", "aria-label": msg("How should it start?") },
    KINDS.filter(
      (x) => sources.length || (x[0] === "backup" && orphans.length) || !["clone", "backup"].includes(x[0]),
    ).map(([value, glyph, title, hint]) =>
      h(
        "label",
        {},
        h("input", {
          type: "radio",
          name: "kind",
          value: value,
          checked: value === kind,
          onchange: () => {
            kind = value;
            syncForm();
          },
        }),
        h("b", {}, icon(glyph), title),
        h("span", {}, hint),
      ),
    ),
  );
  const sourceField = source && field(msg("Source project"), source),
    supabaseBox = h(
      "div.stack",
      {},
      field(
        msg("Supabase connection string"),
        dsnInput,
        msg(
          'In the Supabase dashboard press Connect, copy the "Session pooler" address and replace [YOUR-PASSWORD] with your database password. The address is not stored.',
        ),
      ),
      h(
        "div.notice",
        {},
        icon("info"),
        h(
          "span",
          {},
          msg(
            "The source is only read, nothing changes there. Stored files, Edge Functions and external sign-ins (Google etc.) are not moved.",
          ),
        ),
      ),
    );
  const templates = templatePicker(),
    templateBox = h("div.stack.tight", {}, h("span.eyebrow", {}, msg("Template")), templates);
  const syncForm = () => {
    if (sourceField) sourceField.hidden = !["clone", "backup"].includes(kind);
    copyData.hidden = kind !== "clone";
    backupPicker.hidden = kind !== "backup";
    supabaseBox.hidden = kind !== "supabase";
    templateBox.hidden = kind !== "template";
    productionBox.hidden = ["clone", "backup"].includes(kind);
    loadBackups();
    suggestName();
  };
  syncForm();
  setAddress();
  let job;
  const created = await dialog(
    msg("New project"),
    [
      kindPicker,
      templateBox,
      sourceField,
      backupPicker,
      supabaseBox,
      h("div.two-col", {}, field(msg("Project name"), name), addressField),
      copyData,
      productionBox,
    ],
    {
      cls: "warn",
      primary: msg("Create project"),
      save: async () => {
        if (kind === "backup" && !backup) throw new Error(msg("Pick a backup first."));
        if (kind === "clone" && source.val === DISK) throw new Error(msg("Pick a project to copy."));
        const orphan = kind === "backup" && source.val === DISK && orphans[backup.val];
        const origin =
          kind === "empty" || kind === "template"
            ? undefined
            : kind === "clone"
              ? { kind, project: source.val, data: copyData.input.checked }
              : kind === "backup"
                ? orphan
                  ? { kind, dir: orphan.dir, backup: orphan.backup }
                  : { kind, project: source.val, backup: backup.val }
                : { kind, database: dsnInput.value.trim() };
        job = await post("/projects?wait=0", {
          name: name.value,
          ref: address.value.trim(),
          production: !productionBox.hidden && productionBox.input.checked,
          source: origin,
        });
      },
    },
  );
  if (created)
    await watchJob(
      job,
      {
        empty: msg("Creating the project"),
        template: msg("Creating the project"),
        clone: msg("Preparing the copy"),
        backup: msg("Restoring from the backup"),
        supabase: msg("Moving from Supabase"),
      }[kind],
      kind === "template" && [
        msg("Adding the tables of the template"),
        () => applyTemplate(projectApi(job.project.ref), templates.val),
      ],
    );
}
/** Moves to the trash; permanent deletion is a separate step there. */
export async function deleteProjectDialog(p, after) {
  const days = p.trash_days ?? 7;
  if (
    !(await confirmDialog(
      msg("Delete this project?"),
      msg(
        "{0} stops immediately and moves to the trash. It is deleted permanently after {1} days. A backup is taken first.",
        p.name,
        days,
      ),
      { confirmText: p.ref },
    ))
  )
    return;
  await api(`/projects/${p.ref}`, {
    method: "DELETE",
    body: { confirm: p.ref },
  });
  await loadProjects();
  toast(msg("Project is in the trash"));
  after();
}
/** Shows a long job step by step; the job goes on if the dialog is closed. last: [text, function] to run at the end. */
export async function watchJob({ project, job }, title, last) {
  const log = h("ul.job-log", { "aria-live": "polite" });
  let done = false,
    dismissed = false;
  const renderJob = (j) =>
    log.replaceChildren(
      ...j.log.map((x, i) =>
        h(
          "li",
          { class: !j.done && i === j.log.length - 1 ? "running" : "" },
          (j.done || i < j.log.length - 1) && icon(x.text.startsWith("Warning") ? "warning" : "check", 14),
          h("span", {}, serverText(x.text)),
        ),
      ),
      j.error && h("li", {}, h("div.notice.bad", {}, serverText(j.error))),
    );
  renderJob(job);
  const closed = dialog(title, log, {
    primary: msg("Open project"),
    cancelText: msg("Close"),
    save: () => {
      if (!done) throw new Error(msg("Not finished yet; it keeps running if you close this window."));
      return true;
    },
  });
  closed.then((v) => {
    dismissed = true;
    if (v && done) location.hash = `#/p/${project.ref}`;
  });
  for (let j = job; !dismissed || !j.done;) {
    if (j.done && last && !j.error) {
      j = { ...j, done: false, log: [...j.log.filter((x) => x.text !== "Ready"), { text: last[0] }] };
      renderJob(j);
      j = await last[1]().then(
        () => ({ ...j, done: true, log: [...j.log, { text: "Ready" }] }),
        (e) => ({ ...j, done: true, error: e.message }),
      );
      renderJob(j);
    }
    if (j.done) {
      done = !j.error;
      await loadProjects();
      if (location.hash.startsWith("#/projects") || !location.hash) render();
      if (dismissed)
        toast(j.error ? `${project.name}: ${serverText(j.error)}` : msg("{0} is ready", project.name), !!j.error);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 700));
    j = await api("/jobs/" + job.id);
    renderJob(j);
  }
}

// ---- project home ----
/** Requests per hour: one series plus the error share; hover shows the hour and the count. */
export function requestChart(series) {
  const max = Math.max(...series.map((x) => x.requests), 4),
    W = 720,
    H = 150,
    left = 34,
    slot = (W - left) / series.length,
    y = (v) => 128 - (v / max) * 118,
    tip = h("div.tooltip", { hidden: true }),
    clock = (t) =>
      new Date(t).toLocaleString(
        locale,
        series.length > 48
          ? {
              day: "numeric",
              month: "short",
              hour: "2-digit",
              minute: "2-digit",
            }
          : { hour: "2-digit", minute: "2-digit" },
      );
  const wrap = h("figure.chart", {}, tip),
    step = Math.ceil(series.length / 6),
    barWidth = Math.max(1, slot - Math.min(2, slot * 0.25));
  const chart = svg(
    "svg",
    {
      viewBox: `0 0 ${W} ${H}`,
      preserveAspectRatio: "none",
      role: "img",
      "aria-label": msg("Requests per hour; {0} at most", max),
    },
    [0, 0.5, 1].map((part) =>
      svg("line", {
        class: "gridline",
        x1: left,
        x2: W,
        y1: y(max * part),
        y2: y(max * part),
        "vector-effect": "non-scaling-stroke",
      }),
    ),
    series.map((x, i) =>
      svg(
        "g",
        {
          onpointerenter: () => {
            tip.replaceChildren(
              h("b", {}, msg("{0} {0|request|requests}", x.requests)),
              h(
                "div.mute",
                {},
                [
                  clock(x.hour),
                  msg("{0} ms on average", formatNumber(x.avg_ms)),
                  x.errors && msg("{0} {0|error|errors}", x.errors),
                ]
                  .filter(Boolean)
                  .join(" · "),
              ),
            );
            tip.hidden = false;
            const r = wrap.getBoundingClientRect(),
              px = ((left + (i + 0.5) * slot) / W) * r.width;
            tip.style.left = Math.max(0, Math.min(px - tip.offsetWidth / 2, r.width - tip.offsetWidth)) + "px";
            tip.style.top = "-6px";
          },
          onpointerleave: () => (tip.hidden = true),
        },
        svg("rect", {
          class: "hit",
          x: left + i * slot,
          y: 0,
          width: slot,
          height: 128,
        }),
        x.requests > 0 &&
          svg("rect", {
            class: "bar",
            x: left + i * slot,
            y: Math.min(y(x.requests), 126),
            width: barWidth,
            height: Math.max(2, 128 - y(x.requests)),
            rx: Math.min(2, barWidth / 3),
          }),
        x.errors > 0 &&
          svg("rect", {
            class: "invalid",
            x: left + i * slot,
            y: Math.min(y(x.errors), 126),
            width: barWidth,
            height: Math.max(2, 128 - y(x.errors)),
          }),
      ),
    ),
  );
  // Each label sits under the middle of its own bar: it is "step" bars wide and the first one is shifted left by half a step.
  const axis = h(
    "div.chart-axis",
    {},
    series
      .filter((_, i) => i % step === 0)
      .map((x) => {
        const label = h("span", {}, clock(x.hour));
        label.style.flexBasis = ((step * slot) / W) * 100 + "%";
        return label;
      }),
  );
  axis.firstChild.style.marginLeft = ((left + (slot - step * slot) / 2) / W) * 100 + "%";
  wrap.prepend(h("div.chart-top.mute", {}, formatNumber(max)), chart);
  wrap.append(axis);
  return wrap;
}

export async function overview(ctx) {
  const { p, ref, api, on: base, can, isCurrent: current, schema, reload } = ctx;
  const [info, advice, structure] = await Promise.all([api("/overview"), api("/advisor"), schema()]),
    lastBackup = info.last_backup[0],
    critical = advice.filter((x) => x.level === "critical"),
    warnings = advice.filter((x) => x.level === "warning");
  const tile = (name, value, sub, href) =>
    h(
      href ? "a.tile" : "div.tile",
      { href },
      h("span.eyebrow", {}, name),
      h("strong", {}, value),
      h("span.mute", {}, sub),
    );
  const chart = h("div"),
    range = prefs.read("chart", 24),
    loadUsage = async (hours) => {
      prefs.write("chart", hours);
      const usage = await api(`/usage?hours=${hours}`);
      if (!current()) return;
      const total = usage.reduce((x, y) => x + y.requests, 0),
        errors = usage.reduce((x, y) => x + y.errors, 0),
        ms = usage.reduce((x, y) => x + y.avg_ms * y.requests, 0);
      chart.replaceChildren(
        h(
          "div.row",
          { style: { "margin-bottom": "10px" } },
          h(
            "strong",
            {},
            countUp(total, (n) => msg("{0} {0|request|requests}", n)),
          ),
          h(
            "span.mute",
            {},
            msg(
              "{0} ms on average · {1} server {1|error|errors}",
              total ? formatNumber(Math.round(ms / total)) : 0,
              errors,
            ),
          ),
        ),
        total
          ? requestChart(usage)
          : h(
              "p.mute.chart-empty",
              {},
              msg("No requests in this period. They appear here hour by hour once an app connects."),
            ),
      );
    };
  await loadUsage(range);
  const backupStale = !lastBackup || lastBackup.status !== "ok" || Date.now() - new Date(lastBackup.at) > 36 * 3600e3,
    isEmpty = !structure.tables.length,
    started = !isEmpty && info.db.users > 0 && info.db.keys > 0;
  const step = (done, name, text, href, action) =>
    h(
      "li",
      {},
      icon(done ? "check" : "go", 15, done ? "ok" : ""),
      h("div", {}, h("a", { href }, name), h("p.mute", {}, text)),
      action,
    );
  return [
    pageHeader(
      h(
        "span.row",
        {},
        p.name,
        p.production && liveBadge(),
        p.parent && badge(msg("COPY: {0}", p.parent), "info large"),
      ),
      h(
        "span.row.tight",
        {},
        h("code", {}, info.url),
        iconButton("copy", msg("Copy URL"), () => copyText(info.url)),
      ),
      h("a.btn", { href: base + "/api/app" }, icon("link", 15), msg("Connect an app")),
      can("backup") &&
        state.me.scopes.includes("projects") &&
        button(["branch", msg("Test copy")], () => newProjectDialog({ kind: "clone", source: ref })),
    ),
    critical.length > 0 &&
      h(
        "div.notice.bad",
        {},
        icon("warning"),
        msg(
          "{0} security {0|issue|issues}: {1}",
          critical.length,
          critical
            .slice(0, 3)
            .map((x) => x.object)
            .join(", ") + (critical.length > 3 ? "…" : ""),
        ),
        h("a.push", { href: base + "/advisor/security" }, msg("Review and fix")),
      ),
    backupStale &&
      !isEmpty &&
      h(
        "div.notice",
        {},
        icon("archive"),
        lastBackup
          ? msg("Last healthy backup: {0}", formatDate(lastBackup.at))
          : msg("This project has no backup yet. The first one runs tonight."),
        can("backup") &&
          h(
            "span.push",
            {},
            button(
              msg("Back up now"),
              async () => {
                await api.post("/backups");
                toast(msg("Backup finished"));
                reload();
              },
              "small",
            ),
          ),
      ),
    !p.automation &&
      (info.db.jobs > 0 || info.db.webhooks > 0) &&
      h(
        "div.notice.info",
        {},
        icon("info"),
        msg(
          "Scheduled jobs and webhooks are off in this copy ({0} {0|job|jobs}, {1} {1|webhook|webhooks}).",
          info.db.jobs,
          info.db.webhooks,
        ),
        h("a.push", { href: base + "/settings/general" }, msg("Turn on in settings")),
      ),
    !started &&
      !prefs.read("started." + ref) &&
      h(
        "section.card",
        {},
        h(
          "div.card-head",
          {},
          h("h2", {}, msg("Getting started")),
          iconButton(
            "cross",
            msg("Hide"),
            () => {
              prefs.write("started." + ref, true);
              reload();
            },
            "push",
          ),
        ),
        h(
          "ol.steps",
          {},
          step(
            !isEmpty,
            msg("Create your first table"),
            msg("By hand, from a template or from a CSV / Excel file."),
            base + (isEmpty && can("schema") ? "/tables?new" : "/tables"),
            isEmpty &&
              can("schema") &&
              h(
                "span.push",
                {},
                button(
                  ["sparkles", msg("Templates")],
                  async () => (await import("./templates.js")).templateDialog(ctx),
                  "small",
                ),
              ),
          ),
          step(info.db.users > 0, msg("Add a user"), msg("People who will sign in to your app."), base + "/users"),
          step(
            info.db.keys > 0,
            msg("Connect your app"),
            msg("Put the URL and the key in your app's settings."),
            base + "/api/app",
          ),
          step(
            false,
            msg("Hand it to an agent"),
            msg("A tool such as Claude can connect over MCP and set up the tables for you."),
            base + "/api/agent",
          ),
        ),
      ),
    h(
      "div.tiles",
      {},
      tile(
        msg("Database"),
        formatBytes(info.db.bytes),
        msg("{0} {0|table|tables}, {1} {1|row|rows}", info.db.tables, compactNumber(info.db.rows)),
        base + "/database/tables",
      ),
      tile(
        msg("Users"),
        formatNumber(info.db.users),
        msg("{0} open {0|session|sessions}", info.db.sessions),
        can("users") ? base + "/users" : null,
      ),
      tile(
        msg("Files"),
        formatBytes(info.db.object_bytes),
        msg("{0} {0|file|files}, {1} {1|bucket|buckets}", info.db.objects, info.db.buckets),
        can("storage") ? base + "/storage" : null,
      ),
      tile(
        msg("Realtime connections"),
        formatNumber(info.realtime.connections),
        msg("{0} {0|channel|channels}", info.realtime.channels),
        base + "/realtime",
      ),
      tile(
        msg("Last backup"),
        lastBackup ? formatWhen(lastBackup.at) : msg("None"),
        lastBackup ? formatBytes(lastBackup.bytes) : msg("Taken every night"),
        base + "/database/backups",
      ),
      tile(
        msg("Last migration"),
        info.db.last_migration ? formatWhen(info.db.last_migration.at) : msg("None"),
        info.db.last_migration ? h("span.truncate", {}, info.db.last_migration.name) : msg("No structure changes"),
        base + "/database/migrations",
      ),
    ),
    h(
      "section.card",
      {},
      h(
        "div.card-head",
        {},
        h("h2", {}, msg("Requests")),
        h(
          "span.push",
          {},
          segmented(
            [
              [24, msg("24 hours")],
              [168, msg("7 days")],
              [720, msg("30 days")],
            ],
            range,
            loadUsage,
            { "aria-label": msg("Period") },
          ),
        ),
      ),
      chart,
    ),
    h(
      "div.grid-2",
      {},
      h(
        "section.card",
        {},
        h("div.card-head", {}, h("h2", {}, msg("Advisor")), h("a.push", { href: base + "/advisor" }, msg("Show all"))),
        advice.length
          ? h(
              "ul.stack.tight",
              {},
              [...critical, ...warnings, ...advice.filter((x) => x.level === "info")].slice(0, 5).map((x) =>
                h(
                  "li",
                  {},
                  h(
                    "a.finding",
                    { href: `${base}/advisor/${x.kind}` },
                    h("i.dot", {
                      class: { critical: "bad", warning: "warn" }[x.level] ?? "",
                    }),
                    h("span", {}, h("b.mono", {}, x.object), " ", h("span.mute", {}, serverText(x.message))),
                  ),
                ),
              ),
            )
          : h("p.mute.row.tight", {}, icon("check", 15), msg("Nothing to fix.")),
      ),
      h(
        "section.card",
        {},
        h(
          "div.card-head",
          {},
          h("h2", {}, msg("Largest tables")),
          h("a.push", { href: base + "/database/tables" }, msg("Show all")),
        ),
        isEmpty
          ? h("p.mute", {}, msg("There are no tables yet."))
          : h(
              "ul.stack.tight",
              {},
              structure.tables
                .filter((x) => x.kind === "table")
                .sort((x, y) => y.bytes - x.bytes)
                .slice(0, 5)
                .map((t) =>
                  h(
                    "li.row.single",
                    {},
                    h("a.mono.truncate", { href: `${base}/tables/${encodeURIComponent(t.name)}` }, t.name),
                    h("span.push.mute", {}, msg("{0} {0|row|rows}", compactNumber(t.rows))),
                    h("span", {}, formatBytes(t.bytes)),
                  ),
                ),
            ),
      ),
    ),
  ];
}
