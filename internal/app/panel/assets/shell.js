// Sign-in, invitation, frame (top bar, icon rail, section menu), command palette and routing.
import { msg, LANGUAGES, lang, languageName, setLanguage, serverText } from "./i18n.js";
import {
  h,
  $,
  q,
  icon,
  api,
  post,
  projectApi,
  onSessionEnd,
  toast,
  showError,
  errorText,
  prefs,
  button,
  iconButton,
  field,
  textInput,
  emptyState,
  openMenu,
  loadingState,
  fold,
  liveBadge,
  badge,
  flatten,
  svg,
  logoUrl,
  calm,
  docsPage,
} from "./core.js";

const root = $("#root");
export const state = { me: null, projects: [], schema: new Map() }; // session state

// Pages load on demand. [file, function]
const GLOBAL = [
  ["projects", msg("Projects"), "box", ["projects", "projects"]],
  ["team", msg("Team"), "users", ["server", "team"], "members"],
  ["agents", msg("Agents & MCP"), "robot", ["server", "agents"], "server"],
  ["server", msg("Server"), "server", ["server", "server"], "server"],
  ["activity", msg("Activity log"), "list", ["server", "auditLog"], "server"],
];
const PROJECT = [
  ["", msg("Overview"), "home", ["projects", "overview"], "read"],
  ["tables", msg("Table editor"), "table", ["tables", "tables"], "read"],
  ["sql", "SQL", "sql", ["sql", "sql"], "read"],
  "-",
  ["database", msg("Database"), "database", ["database", "database"], "read"],
  ["users", msg("Users"), "users", ["app", "users"], "users"],
  ["storage", msg("Files"), "folder", ["app", "storage"], "storage"],
  ["realtime", msg("Realtime updates"), "bolt", ["app", "realtime"], "read"],
  "-",
  ["documents", msg("Documents"), "documents", ["documents", "documents"], "read"],
  ["memory", msg("Memory"), "memory", ["memory", "memory"], "memory"],
  "-",
  ["advisor", msg("Advisor"), "shield", ["monitoring", "advisor"], "read"],
  ["logs", msg("Logs"), "list", ["monitoring", "logs"], "read"],
  ["api", msg("API & connect"), "code", ["connect", "connect"], "read"],
  "+",
  ["settings", msg("Project settings"), "gear", ["settings", "settings"], "read"],
];
export const SUBNAV = {
  database: [
    msg("Database"),
    [
      msg("Structure"),
      ["diagram", msg("Schema diagram")],
      ["tables", msg("Tables")],
      ["functions", msg("Functions")],
      ["triggers", msg("Triggers")],
      ["enums", msg("Enums")],
      ["indexes", msg("Indexes")],
      ["extensions", msg("Extensions")],
    ],
    [msg("Access"), ["policies", msg("Policies")]],
    [
      msg("Automation"),
      ["jobs", msg("Scheduled jobs")],
      ["webhooks", msg("Webhooks"), "schema"],
      ["queues", msg("Queues")],
    ],
    [
      msg("Versions & backups"),
      ["migrations", msg("Migrations")],
      ["compare", msg("Compare")],
      ["backups", msg("Backups")],
    ],
  ],
  advisor: [
    msg("Advisor"),
    [msg("Suggestions"), ["security", msg("Security")], ["performance", msg("Performance")]],
    [msg("Monitoring"), ["queries", msg("Slow queries")], ["connections", msg("Open connections"), "schema"]],
  ],
  api: [
    msg("API & connect"),
    [
      msg("Connect"),
      ["app", msg("App")],
      ["connected", msg("Connected apps"), "keys"],
      ["agent", msg("Agents and MCP")],
      ["keys", msg("API keys"), "keys"],
    ],
    [msg("Docs"), ["tables", msg("Table API")], ["types", msg("TypeScript types")], ["guide", msg("Guide")]],
  ],
  // the one section that belongs to no project
  server: [
    msg("Server"),
    [
      "",
      ["status", msg("Status")],
      ["access", msg("Address and access")],
      ["updates", msg("Updates")],
      ["offsite", msg("Off-site backups")],
      ["limits", msg("Limits")],
    ],
  ],
  settings: [
    msg("Project settings"),
    [
      msg("Settings"),
      ["general", msg("General")],
      ["signin", msg("Sign-in & email"), "settings"],
      ["ai", msg("AI")],
      ["limits", msg("API limits")],
      ["access", msg("Access"), "server"],
      ["members", msg("Members")],
      ["activity", msg("Activity log")],
    ],
  ],
};

// What people type in the search box when they do not know the name of the page
const SEARCH_WORDS = {
  tables: msg("rows data records spreadsheet"),
  sql: msg("query console"),
  users: msg("accounts people invite sign-up"),
  storage: msg("bucket upload images documents"),
  documents: msg("rag vector embedding knowledge base semantic search"),
  memory: msg("remember recall agents learned forget"),
  logs: msg("errors requests"),
  "database/diagram": msg("relations erd"),
  "database/policies": msg("rls row level security permissions"),
  "database/jobs": msg("cron schedule timer"),
  "database/webhooks": "n8n http",
  "database/queues": msg("pgmq message worker background"),
  "database/compare": msg("difference copy migrate"),
  "database/backups": msg("restore download dump"),
  "api/app": msg("url address supabase client"),
  "api/connected": "vercel netlify coolify dokploy env",
  "api/agent": "claude cursor codex ai mcp",
  "api/keys": msg("token secret publishable"),
  "settings/signin": msg("login google github smtp password reset"),
  "settings/ai": msg("gemini openai ollama embedding vector model provider rag"),
  "settings/limits": "cors origin",
  "settings/access": msg("ip allow list"),
  "advisor/queries": msg("performance index"),
  "server/status": msg("memory disk uptime setup"),
  "server/access": msg("domain https allowed ip panel"),
  "server/updates": msg("new version upgrade night time zone coolify"),
  "server/offsite": msg("bucket s3 cloud storage copies"),
  team: msg("members invite role"),
};

// ---- sign-in and invitation ----
/** Quiet background: cells of a honeycomb that light up one after another. */
function honeycomb() {
  const cells = [];
  for (let y = 0; y < 9; y++)
    for (let x = 0; x < 15; x++) {
      const c = svg("path", {
        d: `M${x * 52 + (y % 2 ? 26 : 0)} ${y * 45}m0-28l24.200 14v28l-24.200 14l-24.200-14v-28z`,
      });
      c.style.setProperty("--at", ((x * 7 + y * 13) % 23) * -0.6 + "s");
      cells.push(c);
    }
  return svg(
    "svg",
    { class: "honeycomb", viewBox: "0 0 754 360", preserveAspectRatio: "xMidYMid slice", "aria-hidden": "true" },
    cells,
  );
}
function gate(onSubmit, body) {
  root.replaceChildren(
    h(
      "main.gate",
      {},
      honeycomb(),
      h("form.card", { onsubmit: onSubmit }, h("div.brand", {}, h("img", { src: logoUrl, alt: "" }), "BaseHive"), body),
    ),
  );
}
const submitForm = (error, d, run) => async (e) => {
  e.preventDefault();
  if (d.disabled) return;
  d.disabled = true;
  error.hidden = true;
  try {
    await run();
  } catch (x) {
    error.textContent = x.message;
    error.hidden = false;
  } finally {
    d.disabled = false;
  }
};
function loginGate(notice) {
  state.me = null;
  state.schema.clear();
  const u = textInput({
      name: "user",
      autocomplete: "username",
      required: true,
      autocapitalize: "none",
    }),
    p = textInput({
      name: "password",
      type: "password",
      autocomplete: "current-password",
      required: true,
    }),
    code = textInput({
      name: "code",
      inputmode: "numeric",
      autocomplete: "one-time-code",
      class: "mono code-input",
      spellcheck: "false",
    }),
    first = h("div.stack", {}, field(msg("Username or email"), u), field(msg("Password"), p)),
    second = h(
      "div.stack",
      { hidden: true },
      field(msg("6-digit code"), code, msg("From your authenticator app, or one of your recovery codes")),
    ),
    error = h("div.notice.bad", { role: "alert", hidden: true }),
    d = h("button.btn.primary", { type: "submit" }, msg("Sign in"));
  document.title = msg("Sign in · BaseHive");
  gate(
    submitForm(error, d, async () => {
      try {
        await post("/login", { user: u.value, password: p.value, code: code.value });
      } catch (e) {
        if (e.body?.code === "second_factor_required") {
          first.hidden = true;
          second.hidden = false;
          code.required = true;
          code.focus();
          return;
        }
        if (e.body?.code === "invalid_login" && first.hidden) {
          first.hidden = false;
          second.hidden = true;
          code.required = false;
          code.value = "";
        }
        (first.hidden ? code : p).select();
        throw e;
      }
      await begin();
    }),
    [notice && h("div.notice.good", { role: "status" }, notice), first, second, error, d],
  );
  code.oninput = () => {
    if (/^\d{3} ?\d{3}$/.test(code.value.trim())) d.click();
  };
  u.focus();
}
async function inviteGate(token) {
  let who;
  try {
    who = await post("/invite", { token: token });
  } catch (e) {
    return root.replaceChildren(
      h(
        "main.gate",
        {},
        emptyState(
          "warning",
          msg("Could not open the invitation"),
          e.message,
          button(msg("Sign-in page"), () => {
            location.hash = "";
            location.reload();
          }),
        ),
      ),
    );
  }
  const p = textInput({
      type: "password",
      autocomplete: "new-password",
      required: true,
      minlength: 12,
    }),
    p2 = textInput({
      type: "password",
      autocomplete: "new-password",
      required: true,
    }),
    error = h("div.notice.bad", { role: "alert", hidden: true }),
    d = h("button.btn.primary", { type: "submit" }, msg("Save password and sign in"));
  gate(
    submitForm(error, d, async () => {
      if (p.value !== p2.value) throw new Error(msg("The two passwords do not match."));
      const r = await post("/invite", { token: token, password: p.value });
      history.replaceState(null, "", "#/projects");
      if (r.sign_in) return loginGate(msg("Password saved. Sign in with your code."));
      await begin();
    }),
    [
      h("p", {}, msg("Hello {0}. Choose a password for your account.", who.name)),
      h("input", {
        type: "hidden",
        autocomplete: "username",
        value: who.email,
      }),
      field(msg("New password"), p, msg("At least 12 characters")),
      field(msg("Repeat new password"), p2),
      error,
      d,
    ],
  );
  p.focus();
}
let asked; // an installation without an administrator asks for the set-up instead
onSessionEnd(async () => {
  if (!state.me && !asked) {
    asked = await api("/setup").catch(() => ({}));
    if (asked.needed)
      return (await import("./setup.js")).setupGate(
        { gate, submitForm, done: begin },
        asked.address && !window.isSecureContext, // this computer itself counts as secure
      );
  }
  if (state.me) {
    toast(msg("You have been signed out. Please sign in again."), true);
    document.querySelectorAll("dialog").forEach((x) => x.dismiss?.(null));
  }
  loginGate();
});

// ---- theme ----
const theme = () => document.documentElement.dataset.theme;
export function setTheme(v) {
  const k = document.documentElement;
  k.classList.add("no-anim");
  k.dataset.theme = v;
  setTimeout(() => k.classList.remove("no-anim"), 60);
  try {
    localStorage.setItem("basehive.theme", v);
  } catch {
    /* private window */
  }
}
/** Switches the theme with a circle that opens from the pressed button. */
function toggleTheme(p, from) {
  const next = theme() === "dark" ? "light" : "dark",
    change = () => {
      setTheme(next);
      renderTop(p);
    };
  if (!document.startViewTransition || calm()) return change();
  const b = from?.getBoundingClientRect?.() ?? { left: innerWidth, top: 0, width: 0, height: 0 },
    x = b.left + b.width / 2,
    y = b.top + b.height / 2;
  document.startViewTransition(change).ready.then(
    () =>
      document.documentElement.animate(
        {
          clipPath: [`circle(0 at ${x}px ${y}px)`, `circle(${Math.hypot(innerWidth, innerHeight)}px at ${x}px ${y}px)`],
        },
        { duration: 420, easing: "cubic-bezier(0.3, 0, 0.1, 1)", pseudoElement: "::view-transition-new(root)" },
      ),
    () => {},
  );
}

// ---- frame ----
let top, rail, side, content, body;
export async function loadProjects() {
  state.projects = await api("/projects");
  return state.projects;
}
export const findProject = (ref) => state.projects.find((x) => x.ref === ref);
const allowed = (y, p) =>
  !y || (["server", "members", "projects"].includes(y) ? state.me.scopes.includes(y) : (p?.scopes ?? []).includes(y));

function shell() {
  top = h("header.top");
  rail = h("nav.rail", { "aria-label": msg("Main menu") });
  side = h("nav.side", { "aria-label": msg("Section menu") });
  content = h("main.content", { id: "content", tabindex: "-1" });
  body = h("div.body", {}, content);
  const skip = h(
    "button.btn.skip",
    { type: "button", onclick: () => ($(".grid[tabindex]", content) ?? content).focus() },
    msg("Skip to the content"),
  );
  root.replaceChildren(h("div.shell", {}, skip, top, rail, body));
  rail.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && rail.classList.contains("open")) mobileMenu(false, true);
  });
}
function mobileMenu(open, back) {
  rail.classList.toggle("open", open);
  $(".scrim")?.remove();
  const toggle = $(".menu-toggle");
  toggle?.setAttribute("aria-expanded", String(open));
  if (back) toggle?.focus();
  if (open) {
    rail.before(
      h("button.scrim", {
        type: "button",
        "aria-label": msg("Close menu"),
        onclick: () => mobileMenu(false, true),
      }),
    );
    $("a", rail)?.focus();
  }
}
function renderTop(p) {
  const picker = () =>
    openMenu(d, [
      { title: msg("Projects") },
      ...state.projects
        .filter((x) => x.status !== "trashed")
        .map((x) => ({
          label: x.name,
          icon: x.parent ? "branch" : "box",
          href: `#/p/${x.ref}`,
          selected: x.ref === p?.ref,
        })),
      "-",
      { label: msg("All projects"), icon: "grid", href: "#/projects" },
      state.me.scopes.includes("projects") && {
        label: msg("New project"),
        icon: "plus",
        href: "#/projects/new",
      },
    ]);
  const d = h(
    "button.btn.project-switch",
    {
      type: "button",
      "aria-haspopup": "menu",
      "aria-expanded": "false",
      onclick: picker,
    },
    h("span.truncate", {}, p ? p.name : msg("Pick a project")),
    icon("picker", 13, "caret"),
  );
  const t = iconButton(theme() === "dark" ? "sun" : "moon", msg("Change theme"), (b) => toggleTheme(p, b), "hide-sm");
  const person = h(
    "button.btn.glyph",
    {
      type: "button",
      "aria-haspopup": "menu",
      "aria-label": msg("My account"),
      onclick: () =>
        openMenu(
          person,
          [
            {
              title: state.me.name + (state.me.email ? ` · ${state.me.email}` : ""),
              asIs: true,
            },
            {
              label: msg("Two-step sign-in"),
              icon: "fingerprint",
              selected: state.me.second_factor,
              run: async () =>
                (await import("./account.js")).secondFactorDialog(state.me, (on) => {
                  state.me.second_factor = on;
                  toast(on ? msg("Two-step sign-in is on") : msg("Two-step sign-in is off"));
                }),
            },
            {
              label: msg("Documentation"),
              icon: "book",
              run: () => window.open(docsPage("index"), "_blank", "noreferrer"),
            },
            {
              label: msg("Keyboard shortcuts"),
              icon: "keyboard",
              shortHint: "?",
              run: showShortcuts,
            },
            {
              label: theme() === "dark" ? msg("Light theme") : msg("Dark theme"),
              icon: theme() === "dark" ? "sun" : "moon",
              run: () => toggleTheme(p, person),
            },
            "-",
            { title: msg("Language") },
            ...LANGUAGES.map((x) => ({
              label: languageName(x),
              icon: "globe",
              selected: x === lang,
              run: () => x !== lang && setLanguage(x),
            })),
            "-",
            {
              label: msg("Sign out"),
              icon: "logout",
              run: async () => {
                await post("/logout");
                loginGate();
              },
            },
          ],
          { fromRight: true },
        ),
    },
    icon("user"),
  );
  top.replaceChildren(
    ...flatten([
      iconButton("menu", msg("Menu"), () => mobileMenu(!rail.classList.contains("open")), "menu-toggle", {
        "aria-expanded": "false",
      }),
      h("a.logo", { href: "#/projects" }, h("img", { src: logoUrl, alt: "BaseHive" }), h("span", {}, "BaseHive")),
      h("span.italic", { "aria-hidden": "true" }, "/"),
      d,
      p &&
        h(
          "span.row.tight.single",
          {},
          p.production && liveBadge(),
          p.parent && badge(msg("COPY"), "info large"),
          p.status === "paused" && badge(msg("PAUSED"), "large"),
        ),
      h(
        "div.push",
        {},
        h(
          "button.search-btn",
          {
            type: "button",
            "aria-label": msg("Search, Ctrl K"),
            onclick: commandPalette,
          },
          icon("search", 15),
          h("span", {}, msg("Search…")),
          h("kbd", {}, "Ctrl K"),
        ),
        p && h("a.btn.hide-sm", { href: `#/p/${p.ref}/api/app` }, icon("link", 14), msg("Connect")),
        t,
        person,
      ),
    ]),
  );
}
/** Draws the links once per project; later only the current one changes, so that the marker can glide to it. */
function markCurrent(nav, key, build, current) {
  if (nav.dataset.key !== key) {
    nav.dataset.key = key;
    build();
  }
  for (const a of nav.querySelectorAll("a"))
    a.dataset.name === current ? a.setAttribute("aria-current", "page") : a.removeAttribute("aria-current");
  placeMark(nav);
}
function placeMark(nav) {
  const a = $("[aria-current]", nav),
    m = $(".nav-mark", nav);
  if (!m) return;
  m.hidden = !a;
  if (!a) return;
  m.style.setProperty("translate", `${a.offsetLeft}px ${a.offsetTop}px`);
  m.style.setProperty("width", a.offsetWidth + "px");
  m.style.setProperty("height", a.offsetHeight + "px");
}
function renderRail(p, section) {
  const l = p ? PROJECT : GLOBAL,
    on = p ? `#/p/${p.ref}` : "#";
  markCurrent(
    rail,
    `${p?.ref} ${p?.scopes} ${state.me.update}`,
    () =>
      rail.replaceChildren(
        h(
          "div.rail-inner",
          {
            // after a click the open menu would cover the list next to it
            onclick: (e) => e.detail && e.currentTarget.classList.add("folded"),
            onpointerleave: (e) => e.currentTarget.classList.remove("folded"),
          },
          h("i.nav-mark"),
          l.map((x) =>
            x === "-"
              ? h("hr")
              : x === "+"
                ? h("span.clear")
                : allowed(x[4], p) &&
                  h(
                    "a",
                    { href: on + (x[0] ? "/" + x[0] : ""), "data-name": x[0] },
                    icon(x[2], 17),
                    h("span", {}, x[1]),
                    x[0] === "server" &&
                      state.me.update &&
                      h("i.news", { title: msg("Version {0} is available", state.me.update) }),
                  ),
          ),
        ),
      ),
    section,
  );
}
function renderNav(p, section, sub) {
  const a = (p || !current.ref) && SUBNAV[section],
    base = p ? `#/p/${p.ref}/${section}` : `#/${section}`;
  if (!a) {
    side.remove();
    return;
  }
  if (!side.isConnected) body.prepend(side);
  markCurrent(
    side,
    `${p?.ref} ${section} ${state.me.update}`,
    () =>
      side.replaceChildren(
        h("i.nav-mark"),
        h("h2", {}, a[0]),
        ...a.slice(1).flatMap(([g, ...l]) => {
          const links = l.filter((x) => allowed(x[2], p));
          return links.length
            ? [
                g && h("div.group", {}, g),
                ...links.map((x) =>
                  h(
                    "a",
                    { href: `${base}/${x[0]}`, "data-name": x[0] },
                    x[1],
                    section === "server" &&
                      x[0] === "updates" &&
                      state.me.update &&
                      h("i.news", { title: msg("Version {0} is available", state.me.update) }),
                  ),
                ),
              ]
            : [];
        }),
      ),
    sub,
  );
  if (innerWidth <= 860) $("[aria-current]", side)?.scrollIntoView({ inline: "center", block: "nearest" });
}

// ---- command palette ----
export function commandPalette() {
  if ($("dialog.palette") || !state.me) return;
  const p = findProject(current.ref),
    l = [];
  const add = (group, name, glyph, run, extra = "", words = "") =>
    l.push({
      group,
      label: name,
      icon: glyph,
      run,
      extra,
      search: fold(name + " " + extra + " " + words),
    });
  const goTo = (u) => () => {
    location.hash = u;
  };
  if (p) {
    for (const x of PROJECT)
      if (Array.isArray(x) && allowed(x[4], p))
        add(msg("Pages"), x[1], x[2], goTo(`#/p/${p.ref}/${x[0]}`), "", SEARCH_WORDS[x[0]]);
    for (const [b, a] of Object.entries(SUBNAV))
      for (const [, ...s] of b === "server" ? [] : a.slice(1))
        for (const x of s)
          if (allowed(x[2], p))
            add(
              msg("Pages"),
              x[1],
              PROJECT.find((y) => y[0] === b)[2],
              goTo(`#/p/${p.ref}/${b}/${x[0]}`),
              a[0],
              SEARCH_WORDS[b + "/" + x[0]],
            );
    for (const t of state.schema.get(p.ref)?.tables ?? [])
      add(msg("Tables"), t.name, t.kind === "table" ? "table" : "eye", goTo(`#/p/${p.ref}/tables/${q(t.name)}`));
  }
  for (const x of state.projects)
    if (x.status !== "trashed" && x.ref !== p?.ref)
      add(msg("Projects"), x.name, x.parent ? "branch" : "box", goTo(`#/p/${x.ref}`), x.ref);
  for (const x of GLOBAL) if (allowed(x[4])) add(msg("Server"), x[1], x[2], goTo(`#/${x[0]}`), "", SEARCH_WORDS[x[0]]);
  if (allowed("server"))
    for (const x of SUBNAV.server[1].slice(1))
      add(msg("Server"), x[1], "server", goTo(`#/server/${x[0]}`), "", SEARCH_WORDS[`server/${x[0]}`]);
  if (p && allowed("schema", p)) {
    add(msg("Actions"), msg("New table"), "plus", goTo(`#/p/${p.ref}/tables?new`), "", msg("create add"));
    add(msg("Actions"), msg("Import a file"), "upload", goTo(`#/p/${p.ref}/tables?import`), "", "csv excel xlsx");
  }
  if (p && allowed("backup", p))
    add(msg("Actions"), msg("Back up now"), "archive", async () => {
      toast(msg("Backing up"));
      await projectApi(p.ref).post("/backups");
      toast(msg("Backup finished"));
    });
  add(msg("Actions"), msg("Change theme"), "moon", () => toggleTheme(p), "", msg("dark light mode"));
  for (const x of LANGUAGES)
    if (x !== lang)
      add(msg("Actions"), languageName(x), "globe", () => setLanguage(x), msg("Language"), "language translation");
  add(msg("Actions"), msg("Keyboard shortcuts"), "keyboard", showShortcuts);
  const g = textInput({
      placeholder: msg("Search pages, tables or projects"),
      "aria-label": msg("Search"),
      role: "combobox",
      "aria-expanded": "true",
      "aria-controls": "palette-list",
    }),
    ul = h("ul", { id: "palette-list", role: "listbox" });
  let view = [],
    over = 0;
  const close = () => {
    d.close();
    d.remove();
  };
  const pick = async (o) => {
    close();
    try {
      await o.run();
    } catch (e) {
      showError(e);
    }
  };
  const paint = () => {
    ul.querySelectorAll("[role=option]").forEach((x, i) => {
      x.classList.toggle("over", i === over);
      x.setAttribute("aria-selected", String(i === over));
      if (i === over) {
        g.setAttribute("aria-activedescendant", x.id);
        x.scrollIntoView({ block: "nearest" });
      }
    });
  };
  const render = () => {
    const k = fold(g.value.trim()).split(/\s+/).filter(Boolean);
    view = l.filter((x) => k.every((y) => x.search.includes(y)));
    if (k.length) view.sort((a, b) => b.search.startsWith(k[0]) - a.search.startsWith(k[0]));
    view = view.slice(0, 60);
    over = 0;
    let last = "";
    ul.replaceChildren(
      ...view
        .flatMap((o, i) => [
          !k.length && o.group !== last && h("li.menu-title", { role: "presentation" }, (last = o.group)),
          h(
            "li",
            {
              role: "option",
              id: "pl" + i,
              onclick: () => pick(o),
              onpointermove: () => {
                if (over !== i) {
                  over = i;
                  paint();
                }
              },
            },
            icon(o.icon),
            h("span.truncate", {}, o.label),
            h("small", {}, o.extra || (k.length ? o.group : "")),
          ),
        ])
        .filter(Boolean),
      ...(view.length ? [] : [h("li.menu-title", {}, msg("No results"))]),
    );
    paint();
  };
  g.oninput = render;
  const d = h(
    "dialog.palette",
    {
      "aria-label": msg("Search"),
      oncancel: (e) => {
        e.preventDefault();
        close();
      },
      onclick: (e) => e.target === d && close(),
      onkeydown: (e) => {
        const y = { ArrowDown: 1, ArrowUp: -1 }[e.key];
        if (y && view.length) {
          e.preventDefault();
          over = (over + y + view.length) % view.length;
          paint();
        } else if (e.key === "Enter" && view[over]) {
          e.preventDefault();
          pick(view[over]);
        }
      },
    },
    h("div", {}, g, ul),
  );
  d.dismiss = close;
  document.body.append(d);
  d.showModal();
  render();
  g.focus();
}

// ---- keyboard shortcuts ----
// "g" and then the letter opens a page
const LETTERS = {
  o: "",
  t: "tables",
  s: "sql",
  d: "database",
  u: "users",
  f: "storage",
  a: "advisor",
  l: "logs",
  c: "api",
};
const showShortcuts = async () => {
  const name = (x) => PROJECT.find((y) => y[0] === x)[1];
  (await import("./account.js")).shortcutsDialog([
    [
      msg("Everywhere"),
      [
        ["Ctrl K", msg("Search and commands")],
        ["?", msg("This list")],
        ["G P", msg("All projects")],
        ...Object.entries(LETTERS).map(([k, x]) => ["G " + k.toUpperCase(), name(x)]),
      ],
    ],
    [
      msg("Table editor"),
      [
        ["↑ ↓ ← →", msg("Move between cells")],
        ["Enter", msg("Edit the cell")],
        ["Shift Enter", msg("Open the row")],
        ["Ctrl S", msg("Save the changes")],
        ["Ctrl C", msg("Copy the selected cells")],
      ],
    ],
    [
      "SQL",
      [
        ["Ctrl Enter", msg("Run")],
        ["Ctrl Space", msg("Suggestions")],
        ["Tab", msg("Accept a suggestion or indent")],
      ],
    ],
  ]);
};
let prefix = 0;
addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "k") {
    e.preventDefault();
    $("dialog.palette") ? $("dialog.palette").dismiss() : commandPalette();
    return;
  }
  if (e.ctrlKey || e.metaKey || e.altKey || !state.me || $("dialog[open]")) return;
  if (e.target.closest?.("input, textarea, select, [contenteditable], [role=grid], [role=menu], [role=listbox]"))
    return;
  const k = e.key.toLowerCase();
  if (Date.now() - prefix < 1200) {
    prefix = 0;
    const p = findProject(current.ref);
    if (k === "p") location.hash = "#/projects";
    else if (p && k in LETTERS && allowed(PROJECT.find((x) => x[0] === LETTERS[k])[4], p))
      location.hash = `#/p/${p.ref}/${LETTERS[k]}`;
    else return;
    e.preventDefault();
  } else if (k === "g") prefix = Date.now();
  else if (e.key === "?") {
    e.preventDefault();
    showShortcuts();
  }
});

// ---- routing ----
export let current = {};
let counter = 0,
  cleanup = [],
  lastKey;
/** Asks before leaving a page with unsaved work. */
export const guard = { ask: null };
function parseRoute() {
  const [path, search] = location.hash.replace(/^#\/?/, "").split("?"),
    p = path.split("/").filter(Boolean).map(decodeURIComponent);
  if (p[0] === "p" && p[1])
    return {
      ref: p[1],
      section: p[2] ?? "",
      path: p.slice(3),
      query: new URLSearchParams(search),
    };
  return {
    section: p[0] || "projects",
    path: p.slice(1),
    query: new URLSearchParams(search),
  };
}
export async function render() {
  if (!state.me) return;
  const mine = ++counter;
  document.querySelectorAll("[popover=auto]:popover-open").forEach((x) => x.hidePopover());
  current = parseRoute();
  if (current.section === "invite") return void location.reload();
  if (current.ref && !findProject(current.ref)) {
    try {
      await loadProjects();
    } catch (e) {
      return showError(e);
    }
    if (mine !== counter) return;
  }
  const p = current.ref && findProject(current.ref),
    l = (current.ref ? PROJECT : GLOBAL).filter(Array.isArray),
    m = l.find((x) => x[0] === current.section) ?? l[0];
  const menu = (p || !current.ref) && SUBNAV[m[0]];
  if (menu && !current.path[0]) current.path[0] = menu[1][1][0];
  mobileMenu(false);
  renderTop(p);
  renderRail(current.ref ? p : null, m[0]);
  const sub =
    menu &&
    menu
      .slice(1)
      .flatMap((g) => g.slice(1))
      .find((x) => x[0] === current.path[0]);
  renderNav(p, m[0], current.path[0]);
  document.title = [sub?.[1] ?? m[1], p?.name, "BaseHive"].filter(Boolean).join(" · ");
  for (const f of cleanup.splice(0)) f();
  guard.ask = null;
  const key = [current.ref, m[0], menu ? current.path[0] : ""].join("/");
  // only a new page moves in; refreshing the same page does not
  content.classList.toggle("enter", lastKey !== key);
  if (lastKey !== key) {
    content.replaceChildren(loadingState());
    content.scrollTop = 0;
  }
  lastKey = key;
  const c = {
    p,
    ref: p?.ref,
    me: state.me,
    path: current.path,
    query: current.query,
    api: p && projectApi(p.ref),
    can: (y) => allowed(y, p),
    reload: render,
    isCurrent: () => mine === counter,
    cleanup: (f) => cleanup.push(f),
    go: (u) => {
      location.hash = u;
    },
    on: p ? `#/p/${p.ref}` : "#",
    schema: async (fresh) => {
      if (fresh || !state.schema.has(p.ref)) state.schema.set(p.ref, await projectApi(p.ref)("/schema"));
      return state.schema.get(p.ref);
    },
  };
  try {
    if (current.ref && !p)
      throw Object.assign(new Error(msg("This project does not exist or you do not have access.")), { icon: "box" });
    if (p && p.status !== "active" && m[0] !== "settings")
      return void content.replaceChildren(h("div.page", {}, statusCard(c)));
    if (!allowed(m[4], p) || (sub && !allowed(sub[2], p)))
      throw Object.assign(new Error(msg("You do not have permission for this page. Ask the project owner.")), {
        icon: "lock",
      });
    const hadFocus = content.contains(document.activeElement) || document.activeElement === document.body;
    const mod = await import(`./${m[3][0]}.js`),
      g = flatten(await mod[m[3][1]](c)).filter((x) => x instanceof Node);
    if (mine !== counter) return;
    content.replaceChildren(
      ...(g[0]?.classList?.contains("fill-page") || g[0]?.classList?.contains("split")
        ? g
        : [h("div.page", { class: g[0]?.dataset?.narrow ? "narrow" : "" }, g)]),
    );
    if (hadFocus && document.activeElement === document.body) content.focus({ preventScroll: true });
    c.ready?.();
  } catch (e) {
    if (mine !== counter || !state.me) return;
    console.error(e);
    // After a server update an open tab can mix old and new files: reload once
    if (
      (e instanceof SyntaxError || /dynamically imported module|module script/i.test(e.message)) &&
      Date.now() - prefs.read("reloaded", 0) > 60000
    ) {
      prefs.write("reloaded", Date.now());
      return void location.reload();
    }
    content.replaceChildren(
      h(
        "div.page",
        {},
        emptyState(
          e.icon ?? "warning",
          e.icon ? m[1] : msg("Could not open the page"),
          errorText(e),
          button(msg("Try again"), render),
        ),
      ),
    );
  }
}
function statusCard({ p, api: a, can }) {
  const T = {
    paused: ["pause", msg("Project paused"), msg("Apps cannot connect to this project right now. Your data is safe.")],
    creating: ["clock", msg("Setting up the project"), msg("It opens here when it is ready.")],
    failed: [
      "warning",
      msg("Could not open the project"),
      serverText(p.error) || msg("Setup did not finish. Delete the project and create it again."),
    ],
    trashed: ["bin", msg("Project is in the trash"), msg("Open the Projects page to restore it.")],
  }[p.status] ?? ["warning", msg("Project unavailable"), ""];
  if (p.status === "creating") {
    const z = setTimeout(async () => {
      await loadProjects();
      render();
    }, 2000);
    cleanup.push(() => clearTimeout(z));
  }
  return emptyState(
    ...T,
    p.status === "paused" &&
      can("settings") &&
      button(
        ["play", msg("Restart")],
        async () => {
          await a.post("/resume");
          await loadProjects();
          render();
        },
        "primary",
      ),
    h("a.btn", { href: "#/projects" }, msg("Projects")),
  );
}
const INVITE = "#/invite/";
let undo = false;
addEventListener("resize", () => [rail, side].forEach((x) => x && placeMark(x)));
addEventListener("hashchange", async (e) => {
  if (undo) {
    undo = false;
    return;
  }
  if (guard.ask && !(await guard.ask())) {
    undo = true;
    location.hash = new URL(e.oldURL).hash;
    return;
  }
  if (location.hash.startsWith(INVITE)) return void inviteGate(location.hash.slice(INVITE.length));
  render().catch(showError);
});
addEventListener("beforeunload", (e) => {
  if (guard.ask) e.preventDefault();
});
addEventListener("unhandledrejection", (e) => {
  if (e.reason?.message && e.reason.name !== "AbortError") showError(e.reason);
});

async function begin() {
  state.me = await api("/me");
  await loadProjects();
  lastKey = null;
  shell();
  await render();
}
if (location.hash.startsWith(INVITE)) inviteGate(location.hash.slice(INVITE.length));
else
  begin().catch((e) => {
    if (e.status !== 401)
      root.replaceChildren(
        h(
          "main.gate",
          {},
          emptyState(
            "warning",
            msg("Could not open the panel"),
            e.message,
            button(msg("Try again"), () => location.reload()),
          ),
        ),
      );
  });
