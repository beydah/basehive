// Project settings: general, API limits, access, members, activity log, danger zone. Sign-in and AI have their own files.
import { msg } from "./i18n.js";
import {
  h,
  api,
  icon,
  button,
  linkButton,
  field,
  textInput,
  textArea,
  switchButton,
  segmented,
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
  settingRow,
  codeBlock,
  fold,
  searchBox,
} from "./core.js";
import { state, loadProjects, render } from "./shell.js";
import { deleteProjectDialog } from "./projects.js";
import { signIn } from "./signin.js";
import { ai } from "./ai.js";

export async function settings(c) {
  return ({ general, signin: signIn, ai, limits, access, members, activity: auditLog }[c.path[0]] ?? general)(c);
}
const patchProject = async (c, changes, message = msg("Saved")) => {
  await api(`/projects/${c.ref}`, { method: "PATCH", body: changes });
  await loadProjects();
  if (message) toast(message);
};

async function general(c) {
  const p = await api(`/projects/${c.ref}`),
    canEdit = c.can("settings"),
    canManage = c.me.scopes.includes("projects"),
    name = textInput({ value: p.name, maxlength: 80, disabled: !canEdit }),
    isActive = p.status === "active",
    others = state.projects.filter((x) => x.ref !== c.ref && x.status === "active" && x.scopes.includes("settings"));
  const swapAddresses = async () => {
    const otherSelect = selectBox(
        [["", msg("Pick a project")], ...others.map((x) => [x.ref, x.name, x.ref])],
        others.find((x) => x.parent === c.ref || x.ref === p.parent)?.ref ?? "",
      ),
      confirmInput = textInput({ class: "mono", placeholder: c.ref });
    if (
      await dialog(
        msg("Swap addresses"),
        [
          h(
            "p",
            {},
            msg(
              "The two projects trade addresses: apps connected to this address start seeing the data of the other project at once. Use it to put a project restored from a backup in place of the live one.",
            ),
          ),
          h("p", {}, msg("The team, the sign-in settings and all other settings stay with the address.")),
          h(
            "div.notice",
            {},
            icon("warning"),
            msg(
              "App keys move with the project. If the restored or copied project does not have the same keys, you have to give your apps new ones.",
            ),
          ),
          field(msg("Other project"), otherSelect),
          field(msg("Type “{0}” to confirm", c.ref), confirmInput),
        ],
        {
          primary: msg("Swap addresses"),
          danger: true,
          save: () => {
            if (!otherSelect.val) throw new Error(msg("Pick the other project"));
            return api(`/projects/${c.ref}/swap`, {
              method: "POST",
              body: { with: otherSelect.val, confirm: confirmInput.value.trim() },
            });
          },
        },
      )
    ) {
      state.schema.clear();
      await loadProjects();
      toast(msg("Addresses swapped"));
      render();
    }
  };
  return [
    pageHeader(msg("General")),
    h(
      "div.settings-card",
      {},
      settingRow(
        msg("Project name"),
        msg("The name shown in the panel."),
        name,
        canEdit &&
          button(msg("Save"), async () => {
            await patchProject(c, { name: name.value });
            render();
          }),
      ),
      settingRow(msg("Address"), msg("The address apps connect to; it never changes."), codeBlock(p.url)),
      settingRow(
        msg("Production project"),
        msg("Shows a LIVE badge at the top so it is not confused with copies."),
        switchButton(
          msg("Production project"),
          p.production,
          async (v) => {
            await patchProject(c, { production: v });
            render();
          },
          { disabled: !canEdit },
        ),
      ),
      settingRow(
        msg("Scheduled jobs and webhooks"),
        msg("When off, no job runs on its own and no request leaves the server. Copies start with this off."),
        switchButton(
          msg("Scheduled jobs and webhooks"),
          p.automation,
          async (v) => {
            if (
              v &&
              p.parent &&
              !(await confirmDialog(
                msg("Turn on automation in a copy?"),
                msg("Webhooks send requests to real addresses; a job may run twice, here and in the live project."),
                { primary: msg("Turn on") },
              ))
            )
              return false;
            await patchProject(c, { automation: v });
            render();
          },
          { disabled: !canEdit },
        ),
      ),
      settingRow(
        msg("Created"),
        null,
        h("span.mute", {}, formatDate(p.created_at), p.created_by && `, ${p.created_by}`),
        p.parent && badge(msg("Copy of {0}", p.parent), "info"),
      ),
      p.database &&
        settingRow(
          msg("Database name"),
          msg("The internal name on the server; useful when you open a backup file by hand."),
          h("code.mute", {}, p.database),
        ),
    ),
    canEdit &&
      h(
        "section.stack.tight",
        {},
        h("h2", {}, msg("Danger zone")),
        h(
          "div.settings-card.danger-zone",
          {},
          isActive &&
            settingRow(
              msg("Restart"),
              msg("Connections drop for a moment, then settings and schema are read again."),
              button(msg("Restart"), async () => {
                await c.api.post("/restart");
                toast(msg("Restarted"));
              }),
            ),
          settingRow(
            isActive ? msg("Stop") : msg("Start"),
            isActive ? msg("Apps cannot connect; no data is deleted.") : msg("The project accepts connections again."),
            button(isActive ? msg("Stop") : msg("Start"), async () => {
              if (
                isActive &&
                !(await confirmDialog(
                  msg("Stop this project?"),
                  msg("Connected apps stop working. You can start it again at any time."),
                  { primary: msg("Stop") },
                ))
              )
                return;
              await c.api.post(isActive ? "/pause" : "/resume");
              await loadProjects();
              render();
            }),
          ),
          canManage &&
            isActive &&
            others.length > 0 &&
            settingRow(
              msg("Swap addresses with another project"),
              msg("Puts a project restored from a backup or prepared as a copy at this address."),
              button(msg("Swap addresses"), swapAddresses),
            ),
          canManage &&
            settingRow(
              msg("Delete project"),
              msg(
                "Moves to the trash and can be restored within {0} days. A backup is taken first.",
                p.trash_days ?? 7,
              ),
              button(msg("Delete project"), () => deleteProjectDialog(p, () => c.go("#/projects")), "danger"),
            ),
        ),
      ),
  ];
}
async function limits(c) {
  const p = await api(`/projects/${c.ref}`),
    s = p.settings ?? {},
    canEdit = c.can("settings"),
    origins = textArea({
      rows: 4,
      class: "mono",
      value: (s.origins ?? []).join("\n"),
      placeholder: "https://app.example.com",
      disabled: !canEdit,
    }),
    maxRows = textInput({
      inputmode: "numeric",
      value: s.max_rows || "",
      placeholder: String(s.server_max_rows ?? ""),
      disabled: !canEdit,
    }),
    maxUpload = textInput({
      inputmode: "numeric",
      value: s.max_upload_mb || "",
      placeholder: String(s.server_max_upload_mb ?? ""),
      disabled: !canEdit,
    });
  const wholeNumber = (input, name) => {
    const n = input.value.trim() ? Number(input.value) : 0;
    if (!Number.isInteger(n) || n < 0) throw new Error(msg("{0}: enter a whole number or leave it empty.", name));
    return n;
  };
  return [
    pageHeader(msg("API limits"), msg("Controls how apps reach this project.")),
    h(
      "div.settings-card",
      {},
      settingRow(
        msg("Allowed sites"),
        msg("Only apps on these sites can connect from a browser. Empty means any site. One address per line."),
        origins,
      ),
      settingRow(
        msg("Most rows per request"),
        msg("Anything beyond this is paginated. Empty means the server setting."),
        maxRows,
      ),
      settingRow(msg("Largest file (MB)"), msg("Server limit: {0} MB.", s.server_max_upload_mb), maxUpload),
    ),
    canEdit &&
      h(
        "div.row",
        {},
        button(
          msg("Save"),
          async () => {
            await patchProject(c, {
              origins: origins.value.split(/\s+/).filter(Boolean),
              max_rows: wholeNumber(maxRows, msg("Most rows per request")),
              max_upload_mb: wholeNumber(maxUpload, msg("Largest file (MB)")),
            });
            c.reload();
          },
          "primary",
        ),
        h("span.mute", {}, msg("The project restarts briefly when you save.")),
      ),
  ];
}

export const ACCESS_MODES = [
  ["all", msg("Anywhere")],
  ["allowlist", msg("Allowed IPs")],
  ["internal", msg("Internal only")],
];
/** Access rule field. get() returns {mode, ips}, or null when the default option is picked. */
export function accessField(policy, yourIp, defaultOption) {
  const ips = textArea({
      rows: 4,
      class: "mono",
      value: (policy?.ips ?? []).join("\n"),
      placeholder: "203.0.113.7\n198.51.100.0/24",
    }),
    addressField = field(
      msg("Allowed addresses"),
      h(
        "div.stack.tight",
        {},
        ips,
        h(
          "div.row",
          {},
          button(
            ["plus", msg("My address")],
            () => {
              if (!ips.value.split(/\s+/).includes(yourIp)) ips.value = (ips.value.trim() + "\n" + yourIp).trim();
            },
            "small",
          ),
          h("span.hint.mono", {}, yourIp),
        ),
      ),
      msg("One address or range per line."),
    ),
    modes = [...(defaultOption ? [defaultOption] : []), ...ACCESS_MODES],
    mode = policy?.mode ?? modes[0][0],
    picker = segmented(modes, mode, (v) => (addressField.hidden = v !== "allowlist"));
  addressField.hidden = mode !== "allowlist";
  return {
    el: h("div.stack", {}, picker, addressField),
    get: () =>
      picker.val === defaultOption?.[0] ? null : { mode: picker.val, ips: ips.value.split(/[\s,]+/).filter(Boolean) },
  };
}
async function access(c) {
  const [p, server] = await Promise.all([api(`/projects/${c.ref}`), api("/settings")]),
    apiAccess = accessField(p.settings?.access, server.your_ip, ["default", msg("Server setting")]),
    modeNames = Object.fromEntries(ACCESS_MODES);
  return [
    pageHeader(msg("Access"), msg("Where the API of this project can be reached from. Does not affect the panel.")),
    h(
      "div.settings-card",
      {},
      settingRow(
        msg("App API"),
        msg("Current server setting: {0}. A project setting replaces it.", modeNames[server.access.api.mode]),
        apiAccess.el,
      ),
    ),
    h(
      "div.row",
      {},
      button(
        msg("Save"),
        async () => {
          const v = apiAccess.get();
          if (
            v?.mode === "all" &&
            !(await confirmDialog(
              msg("Open the API to the internet?"),
              msg(
                "Anyone with a key can connect from anywhere. Only do this when row level security is on and the advisor is clean.",
              ),
              { primary: msg("Open") },
            ))
          )
            return;
          await patchProject(c, { access: v });
          c.reload();
        },
        "primary",
      ),
      linkButton(msg("Server setting"), "#/server/access"),
    ),
  ];
}
const ROLES = {
  owner: [msg("Owner"), msg("everything, including keys and deletion")],
  developer: [msg("Developer"), msg("tables, data, users, files, backups")],
  viewer: [msg("Viewer"), msg("read only")],
};
async function members(c) {
  const list = await api(`/projects/${c.ref}/members`);
  return [
    pageHeader(
      msg("Members"),
      msg("Team members who can see this project in the panel."),
      c.me.scopes.includes("members") && linkButton(["users", msg("Manage team")], "#/team", "primary"),
    ),
    list.length
      ? table(
          [msg("Person"), msg("Role"), msg("Last sign-in")],
          list.map((m) =>
            h(
              "tr",
              {},
              h("td", {}, m.name, h("span.hint", {}, m.email)),
              h(
                "td",
                {},
                m.admin ? badge(msg("Administrator"), "warn") : badge(ROLES[m.role][0]),
                " ",
                h("span.mute", {}, m.admin ? msg("all projects") : ROLES[m.role][1]),
              ),
              h("td", {}, formatWhen(m.last_login_at)),
            ),
          ),
        )
      : emptyState("users", msg("No team members yet"), msg("Only the root administrator can see it for now.")),
  ];
}
async function auditLog(c) {
  return [
    pageHeader(
      msg("Activity log"),
      msg("Every change made in this project from the panel, by agents or through the management API."),
    ),
    ...auditList(await c.api("/audit"), (before) => c.api("/audit?before=" + before)),
  ];
}
const ACTIONS = {
  "project.create": msg("Project created"),
  "project.settings": msg("Project settings changed"),
  "project.trash": msg("Project moved to trash"),
  "project.restore": msg("Project restored"),
  "project.purge": msg("Project deleted permanently"),
  "project.swap": msg("Projects swapped"),
  "project.restart": msg("Project restarted"),
  "project.pause": msg("Project paused"),
  "project.resume": msg("Project started"),
  "key.create": msg("Key created"),
  "key.revoke": msg("Key revoked"),
  "settings.access": msg("Access settings changed"),
  "settings.sign_in": msg("Sign-in settings changed"),
  "settings.offsite": msg("Off-site backup settings changed"),
  "member.add": msg("Member added"),
  "member.invite": msg("Invitation renewed"),
  "member.update": msg("Member changed"),
  "member.password": msg("Password set"),
  "member.remove": msg("Member removed"),
  "auth.login": msg("Signed in to the panel"),
  "auth.login_failed": msg("Failed sign-in"),
  "auth.second_factor_on": msg("Two-step sign-in turned on"),
  "auth.second_factor_off": msg("Two-step sign-in turned off"),
  "migration.apply": msg("Migration applied"),
  "job.create": msg("Job added"),
  "job.update": msg("Job changed"),
  "job.delete": msg("Job deleted"),
  "job.run": msg("Job run by hand"),
  "user.create": msg("User added"),
  "user.update": msg("User changed"),
  "user.delete": msg("User deleted"),
  "user.invite": msg("User invited"),
  "user.link": msg("Sign-in link created"),
  "user.sign_out": msg("User sessions ended"),
  "user.factor_remove": msg("Second step of a user removed"),
  sql: msg("SQL run"),
  "extension.enable": msg("Extension turned on"),
  "extension.disable": msg("Extension turned off"),
  "data.change": msg("Rows changed"),
  "data.export": msg("Table downloaded"),
  "data.post": msg("Row added"),
  "data.patch": msg("Row changed"),
  "data.delete": msg("Row deleted"),
  "maintenance.vacuum": msg("Table vacuumed"),
  "maintenance.analyze": msg("Table analyzed"),
  "data.put": msg("Row written"),
  "file.post": msg("File uploaded"),
  "file.put": msg("File changed"),
  "file.delete": msg("File deleted"),
  "webhook.create": msg("Webhook added"),
  "webhook.update": msg("Webhook changed"),
  "webhook.delete": msg("Webhook deleted"),
  "backup.create": msg("Backup finished"),
  "backup.download": msg("Backup downloaded"),
  "backup.delete": msg("Backup deleted"),
  "backup.control": msg("Control database backup"),
  "backup.offsite": msg("Backup sent off-site"),
  "policy.create": msg("Policy added"),
  "policy.delete": msg("Policy deleted"),
  "rls.enable": msg("Row level security turned on"),
  "rls.disable": msg("Row level security turned off"),
  "realtime.enable": msg("Realtime turned on"),
  "realtime.disable": msg("Realtime turned off"),
  "ai.settings": msg("AI settings changed"),
  "ai.table_add": msg("Automatic vectors turned on"),
  "ai.table_remove": msg("Automatic vectors turned off"),
  "ai.table_rebuild": msg("Vectors made again"),
  "document.add": msg("Document added"),
  "document.remove": msg("Document deleted"),
  "memory.overview": msg("Memory analysis opened"),
  "memory.review": msg("Memory of others read"),
  "memory.review_change": msg("Memory of somebody changed"),
  "memory.review_delete": msg("Memory of somebody deleted"),
  "memory.team_add": msg("Memory added for the team"),
  "memory.forget_all": msg("Own memory deleted"),
  "queue.create": msg("Queue created"),
  "queue.update": msg("Queue changed"),
  "queue.delete": msg("Queue deleted"),
  "queue.send": msg("Message added"),
  "queue.message_delete": msg("Message deleted"),
  "queue.purge": msg("Queue emptied"),
  "session.cancel": msg("Query cancelled"),
  "session.terminate": msg("Connection closed"),
};
const actionName = (a) => ACTIONS[a] ?? a;
// Words of the server in the activity log; names and addresses stay as they are
const WORDS = {
    scheduler: msg("scheduler"),
    server: msg("Server"),
    unknown: msg("unknown"),
    nightly: msg("nightly"),
    update: msg("before an update"),
    duplicates: msg("Duplicates"),
    conflicts: msg("Conflicts"),
    sensitive: msg("Sensitive"),
    unused: msg("Never used"),
    unconfirmed: msg("Unconfirmed"),
    manual: msg("manual"),
  },
  word = (x) => WORDS[x] ?? x;
/** Searchable activity table with an "Older" button that loads the next page. */
export function auditList(firstPage, loadOlder, showProject) {
  if (!firstPage.length) return [emptyState("list", msg("Nothing recorded yet"))];
  let page = firstPage,
    query = "";
  const searchText = (x) => fold([actionName(x.action), x.actor, x.target, x.project, x.ip].join(" ")),
    matches = (x) => searchText(x).includes(query),
    tbody = h("tbody"),
    add = (entries) =>
      tbody.append(
        ...entries.map((x) =>
          h(
            "tr",
            {
              class: x.detail ? "clickable" : "",
              hidden: !matches(x),
              "data-m": searchText(x),
              onclick: x.detail
                ? () =>
                    dialog(
                      actionName(x.action),
                      h(
                        "dl.facts",
                        {},
                        [
                          [msg("Time"), formatDate(x.at)],
                          [msg("Who"), word(x.actor)],
                          [msg("Address"), x.ip],
                          [msg("Target"), word(x.target)],
                        ]
                          .filter(([, value]) => value)
                          .map(([a, b]) => [h("dt", {}, a), h("dd", {}, b)]),
                        Object.entries(x.detail).map(([a, b]) => [
                          h("dt", {}, a),
                          h(
                            "dd",
                            {},
                            typeof b === "string" && b.length > 80
                              ? codeBlock(b, a === "sql" ? "sql" : "")
                              : h("span.mono", {}, typeof b === "object" ? JSON.stringify(b) : String(b)),
                          ),
                        ]),
                      ),
                      { cls: "wide" },
                    )
                : null,
            },
            h("td", {}, formatWhen(x.at)),
            h("td", {}, word(x.actor)),
            showProject && h("td.mono", {}, x.project ?? "–"),
            h(
              "td",
              {},
              h(
                "span",
                { title: x.action },
                badge(x.ok ? actionName(x.action) : msg("{0}: failed", actionName(x.action)), x.ok ? "" : "bad"),
              ),
            ),
            h("td", {}, h("div.truncate.w-md", { title: x.target }, word(x.target) ?? "–")),
            h("td.mono.mute", {}, x.ip ?? "–"),
          ),
        ),
      );
  add(page);
  const olderButton = button(msg("Older"), async () => {
    page = await loadOlder(page.at(-1).id);
    add(page);
    olderButton.hidden = page.length < 100;
  });
  olderButton.hidden = page.length < 100;
  const search = searchBox(msg("Search action, person or target"), "", (v) => {
    query = fold(v);
    for (const r of tbody.rows) r.hidden = !r.dataset.m.includes(query);
  });
  return [
    h("div.row", {}, search),
    h(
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
              [msg("Time"), msg("Who"), showProject && msg("Project"), msg("Action"), msg("Target"), "IP"]
                .filter(Boolean)
                .map((x) => h("th", { scope: "col" }, x)),
            ),
          ),
          tbody,
        ),
      ),
    ),
    h("div.row", {}, olderButton),
  ];
}
