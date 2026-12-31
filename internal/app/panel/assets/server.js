// Server-wide pages: team, agent keys, server status and access, activity log.
import { msg, locale, serverText } from "./i18n.js";
import {
  h,
  api,
  icon,
  button,
  iconButton,
  openMenu,
  field,
  textInput,
  checkbox,
  selectBox,
  dialog,
  confirmDialog,
  toast,
  emptyState,
  pageHeader,
  table,
  badge,
  formatDate,
  formatWhen,
  formatNumber,
  formatBytes,
  formatDuration,
  codeBlock,
  settingRow,
} from "./core.js";
import { state } from "./shell.js";
import { createKeyDialog, keyTable } from "./connect.js";
import { accessField, auditList } from "./settings.js";
import { offsiteSection } from "./offsite.js";

// ---- team ----
const ROLES = [
  ["", msg("No access")],
  ["viewer", msg("Viewer"), msg("read-only")],
  ["developer", msg("Developer"), msg("tables, data, files, backups")],
  ["owner", msg("Owner"), msg("including keys and settings")],
];
export async function team(c) {
  if (!c.me.scopes.includes("members"))
    return [
      pageHeader(msg("Team")),
      emptyState(
        "users",
        msg("Only administrators can see the team"),
        msg("Ask an administrator if you need access to a project."),
      ),
    ];
  const members = await api("/members"),
    activeProjects = state.projects.filter((x) => x.status !== "trashed");
  const invite = (r, name) =>
    dialog(
      msg("Invitation link"),
      [
        h("p", {}, msg("Send this link to {0}; they choose their own password when they open it.", name)),
        codeBlock(r.invite_url, "text"),
        h("p.mute", {}, msg("Valid until {0}, can be used once.", formatDate(r.expires_at))),
        h(
          "div.notice",
          {},
          icon("info"),
          msg(
            "The panel only accepts allowed IP addresses. If the person is elsewhere, add their address on the Server page.",
          ),
        ),
      ],
      { cls: "warn" },
    );
  async function edit(m) {
    const name = textInput({ value: m?.name ?? "", required: true }),
      e = textInput({
        type: "email",
        value: m?.email ?? "",
        required: true,
        disabled: !!m,
      }),
      adminBox = checkbox(
        msg("Administrator"),
        m?.admin,
        msg("Manages all projects, the team and the server."),
        (v) => (projectRoles.hidden = v),
      ),
      roleSelects = Object.fromEntries(
        activeProjects.map((x) => [
          x.ref,
          selectBox(ROLES, m?.projects?.[x.ref] ?? "", undefined, {
            "aria-label": msg("Role in {0}", x.name),
          }),
        ]),
      ),
      projectRoles = h(
        "div.stack.tight",
        {},
        h("span.name", {}, msg("Projects")),
        activeProjects.length
          ? activeProjects.map((x) =>
              h(
                "div.role-row",
                {},
                h("span.truncate", {}, x.name, " ", h("span.mono.mute", {}, x.ref)),
                roleSelects[x.ref],
              ),
            )
          : h("p.mute", {}, msg("There are no projects yet.")),
      );
    projectRoles.hidden = !!m?.admin;
    let r;
    if (
      !(await dialog(
        m ? m.name : msg("Add team member"),
        [
          field(msg("Name"), name),
          field(
            msg("Email"),
            e,
            m
              ? null
              : msg(
                  "They sign in to the panel with this address. The server does not send this mail; you pass on the invitation link.",
                ),
          ),
          adminBox,
          projectRoles,
        ],
        {
          cls: "warn",
          primary: m ? msg("Save") : msg("Add"),
          save: async () => {
            const g = {
              name: name.value,
              admin: adminBox.input.checked,
              projects: adminBox.input.checked
                ? {}
                : Object.fromEntries(
                    Object.entries(roleSelects)
                      .map(([k, s]) => [k, s.val])
                      .filter((x) => x[1]),
                  ),
            };
            r = await api(m ? `/members/${m.id}` : "/members", {
              method: m ? "PATCH" : "POST",
              body: m ? g : { ...g, email: e.value },
            });
          },
        },
      ))
    )
      return;
    if (r?.invite_url) await invite(r, name.value);
    else toast(msg("Saved"));
    c.reload();
  }
  const menu = (anchor, m) =>
    openMenu(
      anchor,
      [
        { label: msg("Edit"), icon: "write", run: () => edit(m) },
        {
          label: m.joined ? msg("Password reset link") : msg("New invitation link"),
          icon: "link",
          run: async () => {
            await invite(await api(`/members/${m.id}/invite`, { method: "POST" }), m.name);
            c.reload();
          },
        },
        {
          label: m.disabled ? msg("Allow sign-in") : msg("Block this member"),
          icon: m.disabled ? "unlock" : "lock",
          run: async () => {
            await api(`/members/${m.id}`, {
              method: "PATCH",
              body: { disabled: !m.disabled },
            });
            c.reload();
          },
        },
        "-",
        {
          label: msg("Remove from the team"),
          icon: "bin",
          cls: "danger",
          run: async () => {
            if (
              await confirmDialog(
                msg("Remove from the team?"),
                msg("{0} is signed out immediately and their agent keys are revoked.", m.name),
                { primary: msg("Remove member") },
              )
            ) {
              await api(`/members/${m.id}`, { method: "DELETE" });
              c.reload();
            }
          },
        },
      ],
      { fromRight: true },
    );
  return [
    pageHeader(
      msg("Team"),
      msg("People who use the panel. Everyone sees only the projects you give them."),
      button(["plus", msg("Add member")], () => edit(), "primary"),
    ),
    members.length
      ? table(
          [msg("Person"), msg("Projects"), msg("Status"), msg("Last sign-in"), ""],
          members.map((m) => {
            const b = iconButton("more", msg("{0} actions", m.name), () => menu(b, m));
            return h(
              "tr",
              {},
              h(
                "td",
                {},
                h(
                  "div.row.start",
                  {},
                  h("span.avatar", { "aria-hidden": "true" }, m.name[0].toLocaleUpperCase(locale)),
                  h("div", {}, m.name, h("span.hint", {}, m.email)),
                ),
              ),
              h(
                "td",
                {},
                h(
                  "div.row.start.tight",
                  {},
                  m.admin
                    ? badge(msg("Administrator: all"), "warn")
                    : Object.entries(m.projects).length
                      ? Object.entries(m.projects).map(([k, r]) =>
                          badge(`${k}: ${ROLES.find((x) => x[0] === r)[1].toLocaleLowerCase(locale)}`),
                        )
                      : h("span.mute", {}, msg("none")),
                ),
              ),
              h(
                "td",
                {},
                m.disabled
                  ? badge(msg("blocked"), "bad")
                  : m.joined
                    ? badge(msg("active"), "good")
                    : new Date(m.invite_expires) < new Date()
                      ? badge(msg("invitation expired"), "bad")
                      : badge(msg("invitation pending"), "warn"),
              ),
              h("td", {}, formatWhen(m.last_login_at)),
              h("td", {}, h("div.row", {}, b)),
            );
          }),
        )
      : emptyState(
          "users",
          msg("No team members yet"),
          msg(
            "Only the root administrator can sign in for now. Add a teammate and give them access to just the projects they need.",
          ),
          button(["plus", msg("Add member")], () => edit(), "primary"),
        ),
  ];
}

// ---- agents ----
let showRevoked = false;
export async function agents(c) {
  const all = await api("/agents"),
    keys = showRevoked ? all : all.filter((k) => !k.revoked_at),
    hiddenCount = all.length - keys.length,
    url = c.me.url;
  return [
    pageHeader(
      msg("Agents & MCP"),
      msg("Tools such as Claude use these keys to create projects, set up tables and run checks."),
      button(
        ["plus", msg("Create agent key")],
        async () => {
          if (await createKeyDialog(c, "agent", true)) c.reload();
        },
        "primary",
      ),
    ),
    h(
      "div.settings-card",
      {},
      settingRow(
        msg("MCP address"),
        msg(
          "One address for all projects. To limit a tool to one project, use the address on the “API & connect” page of that project.",
        ),
        codeBlock(`${url}/mcp`),
      ),
      settingRow(
        msg("Management API"),
        msg("For tools without MCP. The guide is at /guide."),
        codeBlock(`${url}/admin/v1`),
      ),
    ),
    keyTable(keys, (k) => api(`/agents/${k.id}`, { method: "DELETE" }), c.reload, true) ??
      emptyState(
        "robot",
        msg("No agent keys yet"),
        msg("For an agent that works in one project, it is safer to create the key in that project."),
      ),
    (hiddenCount > 0 || showRevoked) &&
      h(
        "div.row",
        {},
        button(
          showRevoked ? msg("Hide revoked keys") : msg("Show {0} revoked {0|key|keys}", hiddenCount),
          () => {
            showRevoked = !showRevoked;
            c.reload();
          },
          "small",
        ),
      ),
  ];
}

// ---- server ----
export async function server(c) {
  const [status, settings, offsite] = await Promise.all([
      api("/server"),
      api("/settings"),
      c.me.admin && offsiteSection(c),
    ]),
    tunnel = settings.tunnel,
    ratioBar = (used, total) =>
      h(
        "div.meter.wide",
        {},
        h("i", {
          class: used / total > 0.85 ? "filled" : "",
          style: { width: Math.min(100, (used / total) * 100) + "%" },
        }),
      ),
    tile = (name, value, sub, extra) =>
      h("div.tile", {}, h("span.eyebrow", {}, name), h("strong", {}, value), extra, h("span.mute", {}, sub)),
    memoryLimit = status.app.container_limit > 0 && status.app.container_limit < 1e12 ? status.app.container_limit : 0;
  const panelAccess = accessField(settings.access.panel, settings.your_ip),
    apiAccess = accessField(settings.access.api, settings.your_ip),
    tokenInput = textInput({
      type: "password",
      placeholder: msg("The token from Cloudflare"),
    });
  const saveAccess = async () => {
    const access = { panel: panelAccess.get(), api: apiAccess.get() };
    if (
      Object.values(access).some((x) => x.mode === "all") &&
      !(await confirmDialog(
        msg("Open to the internet?"),
        msg(
          "With “Anywhere” the address is open to everyone; sign-in is still protected by the password and the attempt limit.",
        ),
        { primary: msg("Open") },
      ))
    )
      return;
    try {
      await api("/settings/access", { method: "PUT", body: access });
    } catch (e) {
      if (e.body?.code !== "would_lock_out") throw e;
      if (
        !(await confirmDialog(
          msg("You are about to lock yourself out"),
          msg("{0} To get back in you would have to set BASEHIVE_ACCESS_RESET=1 on the server.", e.message),
          { primary: msg("Save anyway") },
        ))
      )
        return;
      await api("/settings/access?force=1", { method: "PUT", body: access });
    }
    toast(msg("Access settings saved"));
    c.reload();
  };
  return [
    pageHeader(
      msg("Server"),
      `BaseHive ${status.app.version.slice(0, 7)}, Postgres ${status.db.version.split(" ")[0]}`,
      button(["reload", msg("Refresh")], () => c.reload()),
    ),
    settings.access_reset &&
      h(
        "div.notice",
        {},
        icon("warning"),
        msg(
          "BASEHIVE_ACCESS_RESET is on: access settings are not applied right now. Remove the environment variable when you are done.",
        ),
      ),
    h(
      "div.tiles",
      {},
      tile(
        msg("Projects"),
        msg("{0} awake", status.awake.length),
        msg(
          "{0} {0|project|projects}, {1} at most",
          state.projects.filter((x) => x.status !== "trashed").length,
          settings.max_projects,
        ),
      ),
      tile(
        msg("Memory"),
        formatBytes(status.app.container_bytes || status.app.heap_bytes),
        memoryLimit ? msg("limit {0}", formatBytes(memoryLimit)) : msg("app"),
        memoryLimit > 0 && ratioBar(status.app.container_bytes, memoryLimit),
      ),
      tile(
        msg("Database connections"),
        `${status.db.connections} / ${status.db.max_connections}`,
        msg("all projects"),
        ratioBar(status.db.connections, status.db.max_connections),
      ),
      tile(msg("Databases"), formatBytes(status.db.bytes), msg("{0} free on disk", formatBytes(status.app.disk_free))),
      tile(
        msg("Requests, 1 hour"),
        formatNumber(status.requests.hour),
        msg("{0} ms on average, {1} {1|error|errors}", formatNumber(status.requests.avg_ms), status.requests.errors),
      ),
      tile(
        msg("Uptime"),
        formatDuration(status.app.uptime_s),
        msg("Backup every night at {0}:15", String(settings.backup_hour).padStart(2, "0")),
      ),
    ),
    h(
      "section.stack.tight",
      {},
      h("h2", {}, msg("Access")),
      h(
        "div.settings-card",
        {},
        settingRow(
          msg("Panel and management API"),
          msg("Who can open this screen, the agents and MCP."),
          panelAccess.el,
        ),
        settingRow(
          msg("App API"),
          msg(
            "Where apps can reach the data from. Apps on the same Docker network use http://basehive:8000 when “Internal only” is selected.",
          ),
          apiAccess.el,
        ),
        h(
          "div.card-foot",
          {},
          h("span.mute", {}, msg("The database port is never opened to the internet, whatever you choose here.")),
          h("span.push", {}, button(msg("Save access"), saveAccess, "primary")),
        ),
      ),
    ),
    h(
      "section.stack.tight",
      {},
      h(
        "h2.row",
        {},
        msg("Tunnel"),
        tunnel.connected
          ? badge(msg("connected"), "good")
          : tunnel.running
            ? badge(msg("connecting"), "warn")
            : badge(msg("off")),
      ),
      h(
        "div.settings-card",
        {},
        tunnel.error && h("div.notice.bad", {}, serverText(tunnel.error)),
        settingRow(
          "Cloudflare Tunnel",
          h(
            "span",
            {},
            (() => {
              // the address is shown as code in the middle of one translatable sentence
              const [before, after] = msg(
                "Gives access from outside without opening a port on the server. In the Cloudflare Zero Trust dashboard create a tunnel under Networks > Tunnels, set the service address to {0} and paste the token here.",
                "\u0000",
              ).split("\u0000");
              return [before, h("code", {}, tunnel.service), after];
            })(),
          ),
          h(
            "div.stack",
            {},
            field(msg("Token"), tokenInput, msg("Stored encrypted. Leave empty to use the saved one.")),
            h(
              "div.row",
              {},
              button(tunnel.running ? msg("Reconnect") : msg("Start tunnel"), async () => {
                await api("/settings/tunnel", {
                  method: "PUT",
                  body: { enabled: true, token: tokenInput.value },
                });
                toast(msg("Starting the tunnel"));
                setTimeout(() => c.isCurrent() && c.reload(), 4000);
              }),
              tunnel.running &&
                button(msg("Stop tunnel"), async () => {
                  await api("/settings/tunnel", {
                    method: "PUT",
                    body: { enabled: false },
                  });
                  c.reload();
                }),
            ),
          ),
        ),
      ),
    ),
    offsite,
    h(
      "section.stack.tight",
      {},
      h("h2", {}, msg("Limits")),
      h("p.mute", {}, msg("Changed with environment variables on the server.")),
      h(
        "div.card",
        {},
        h(
          "dl.facts",
          {},
          [
            [msg("Most projects"), `${settings.max_projects} (BASEHIVE_MAX_PROJECTS)`],
            [
              msg("Sleeps after"),
              msg("{0} {0|minute|minutes} without requests; wakes up on the next one", settings.idle_minutes),
            ],
            [msg("Trash"), msg("{0} {0|day|days}", settings.trash_days)],
            [msg("Rows per request"), formatNumber(settings.max_rows)],
            [msg("Largest file"), msg("{0} MB", settings.max_upload_mb)],
            [msg("Nightly backup"), msg("last {0} nights per project", settings.backup_keep)],
          ].map(([x, y]) => [h("dt", {}, x), h("dd", {}, y)]),
        ),
      ),
    ),
  ];
}
export async function auditLog() {
  return [
    pageHeader(
      msg("Activity log"),
      msg(
        "Changes made in any project from the panel, by agents or through the management API. Kept for one year and cannot be deleted from the panel.",
      ),
    ),
    ...auditList(await api("/audit"), (before) => api("/audit?before=" + before), true),
  ];
}
