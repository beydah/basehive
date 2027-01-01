// Server page, "Updates": new versions of BaseHive, when they are installed and by whom, and the hour of the night work.
import { msg, serverText, lang } from "./i18n.js";
import {
  h,
  api,
  post,
  icon,
  button,
  field,
  textInput,
  segmented,
  selectBox,
  dialog,
  confirmDialog,
  toast,
  table,
  badge,
  formatDate,
  formatWhen,
  settingRow,
  codeBlock,
  guide,
  docsPage,
  originOf,
} from "./core.js";
import { cardError, secretInput } from "./signin.js";
import { markdown } from "./connect.js";

const RELEASES = "https://github.com/beydah/basehive/releases",
  HELP = docsPage("updates");
/** The notes link to files of the repository; the same pages are on the website. */
const readable = (notes) =>
  notes
    .replace(/^#{1,2} /gm, "### ")
    .replace(/\]\(docs\/([a-z-]+)\.md(#[\w-]+)?\)/g, (_, page, part = "") => `](${docsPage(page + part)})`);
/** Link to a page of the panel that runs the containers, as long as its address is known. */
const over = (origin, path, text) =>
  /^https?:/.test(origin) ? h("a", { href: origin + path, target: "_blank", rel: "noreferrer" }, text) : text;
// name; hint: what it is; page, open: where the key is made; steps to it; id: what the address of its page gives away
const INSTALLERS = {
  coolify: {
    name: "Coolify",
    page: (o) => o + "/security/api-tokens",
    open: msg("Open API tokens in Coolify"),
    steps: (o) => [
      msg("Under Keys & Tokens > API Tokens press “New Token”."),
      msg("Description: any name. Expires in: “Never”. With a date, updates stop on that day."),
      msg("Permissions: choose “deploy” and take “read” away. Nothing else is needed."),
      msg("Press “Create Token” and copy the key at once. Coolify shows it only this one time."),
      [
        msg("If the API is off, turn it on:"),
        " ",
        over(o, "/settings/advanced", "Settings > Advanced > API access"),
        ".",
      ],
    ],
    id: /\/(?:service|application)\/([A-Za-z0-9_-]+)/,
  },
  dokploy: {
    name: "Dokploy",
    page: (o) => o + "/dashboard/settings/profile",
    open: msg("Open your profile in Dokploy"),
    steps: () => [
      msg("Click your name at the bottom of the menu, then “Profile”, and create a key under “API keys”."),
      msg("It may have full access or only read and deploy the service of BaseHive."),
      msg("Copy the key at once. It is shown only this one time."),
    ],
    id: /\/compose\/([A-Za-z0-9_-]+)/,
  },
  hostinger: {
    name: "Hostinger",
    hint: msg("For projects in the Docker manager of a VPS."),
    page: () => "https://hpanel.hostinger.com/profile/api",
    open: msg("Open the API page in hPanel"),
    steps: () => [
      msg("Press “New token” and give it a name."),
      msg("Choose how long it is valid. When it runs out, updates stop until you enter a new one."),
      msg("Copy the key at once. It is shown only this one time."),
    ],
  },
  helper: {
    name: msg("This machine (Docker Compose)"),
    hint: msg(
      "A small job on the machine looks every minute whether a new version is wanted. BaseHive itself gets no access to Docker.",
    ),
  },
  webhook: {
    name: msg("Another tool (address)"),
    hint: msg(
      "The address is called with POST and has to pull the images and start the containers again. In Portainer Business: Stacks > your stack > Editor > Webhooks > “Create a stack webhook”.",
    ),
  },
};
const AUTO = [
  ["off", msg("Never")],
  ["fixes", msg("Small ones")],
  ["all", msg("All")],
];
const AUTO_HINT = {
  off: msg("You start every update here."),
  fixes: msg("Corrections such as 1.2.3 to 1.2.4 are installed at night. Versions with new features wait for you."),
  all: msg("New versions are installed at night, also those with new features."),
};
const zoneName = (z) => z.replaceAll("_", " ");
const zones = (own) => {
  const l = Intl.supportedValuesOf?.("timeZone") ?? [];
  return [...new Set(["UTC", own, ...l])].map((z) => [z, zoneName(z)]);
};
export const browserZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** Shows what is new in every version between this one and the newest. */
const notesDialog = (list, install) =>
  dialog(
    msg("What is new"),
    [
      list.some((r) => r.manual) &&
        h(
          "div.notice",
          {},
          icon("warning"),
          msg("One of these versions wants something done by hand first. Read “Before you upgrade” below."),
        ),
      ...list.map((r) =>
        h(
          "section.stack.tight",
          {},
          h("h3.row", {}, r.version, h("span.mute", {}, formatDate(r.at))),
          markdown(readable(r.notes) || "–"),
        ),
      ),
    ],
    install ? { cls: "wide", primary: msg("Install {0}", list[0].version), save: () => true } : { cls: "wide" },
  );

export async function updatesSection(c) {
  let u = await api("/updates"),
    timer;
  const { el: error, attempt } = cardError();
  const running = () => ["backup", "installing"].includes(u.history[0]?.status) && u.history[0];

  // ---- the version, and what is going on ----
  const install = async () => {
    const list = u.newer;
    if (!(await notesDialog(list, true))) return;
    u = await post("/updates/install", { version: list[0].version });
    show();
  };
  /** Looks every few seconds; while the new version starts, nobody answers for a moment. */
  const watch = () => {
    clearTimeout(timer);
    if (!running()) return;
    timer = setTimeout(async () => {
      if (!c.isCurrent()) return;
      const before = u.version,
        was = running();
      try {
        u = await api("/updates");
      } catch (e) {
        // While containers start again, the proxy and a server without its database answer all sorts of errors.
        if (e.status === 401 || e.status === 403) return;
        return watch();
      }
      if (!running()) {
        const last = u.history[0];
        if (last.status === "ok") {
          if (u.version !== before) {
            toast(msg("BaseHive {0} is running", u.version));
            return void setTimeout(() => location.reload(), 1200); // the panel has changed as well
          }
          const test = was.from_version === was.to_version,
            sure = ["helper", "coolify"].includes(u.settings.installer); // others may not restart what is up to date
          toast(!test ? msg("Done") : sure ? msg("The test worked") : msg("The installer took the order"));
        }
      }
      show();
    }, 3000);
  };
  const versionRows = () => {
    const now = running(),
      last = u.history[0],
      newest = u.newer[0];
    if (now)
      return [
        settingRow(
          now.from_version === now.to_version ? msg("Testing the installer") : msg("Installing {0}", now.to_version),
          msg("The panel may be gone for a minute. You can close this page."),
          h(
            "ul.job-log.short",
            { "aria-live": "polite" },
            now.from_version !== now.to_version &&
              h(
                "li",
                { class: now.status === "backup" ? "running" : "" },
                now.status !== "backup" && icon("check", 14),
                h("span", {}, msg("Backup of all projects")),
              ),
            h(
              "li",
              { class: now.status === "installing" ? "running" : "waiting" },
              h("span", {}, msg("The installer fetches and starts the version")),
            ),
          ),
          now.status === "installing" &&
            button(msg("Stop waiting"), async () => {
              u = await post("/updates/cancel");
              show();
            }),
        ),
      ];
    return [
      last?.status === "fail" &&
        h(
          "div.notice.bad",
          {},
          icon("warning"),
          h(
            "span",
            {},
            last.from_version === last.to_version
              ? msg("The last test failed. {0}", serverText(last.error))
              : msg("Version {0} was not installed. {1}", last.to_version, serverText(last.error)),
          ),
        ),
      settingRow(
        newest ? msg("Version {0} is available", newest.version) : msg("Version {0}", u.version),
        [
          newest ? msg("Running now: {0}.", u.version) + " " : "",
          u.error
            ? msg("The last look for new versions failed: {0}.", serverText(u.error))
            : u.checked_at
              ? [msg("Last look:"), " ", formatWhen(u.checked_at)]
              : u.enabled
                ? msg("Nobody has looked for new versions yet.")
                : msg("The search for new versions is turned off (BASEHIVE_UPDATE_CHECK)."),
        ],
        u.enabled &&
          button(msg("Look now"), () =>
            attempt(async () => {
              u = await post("/updates/check");
              show();
              if (!u.newer.length) toast(msg("This is the newest version"));
            }),
          ),
        newest &&
          (u.blocked
            ? button(msg("What is new"), () => notesDialog(u.newer))
            : button(["download", msg("Install")], () => attempt(install), "primary")),
      ),
      newest &&
        u.blocked &&
        h(
          "div.notice.info",
          {},
          icon("info"),
          h(
            "span",
            {},
            u.blocked.code === "update_no_installer"
              ? msg("Choose who installs it, or do it yourself:")
              : serverText(u.blocked.message),
            " ",
            h("a", { href: HELP, target: "_blank", rel: "noreferrer" }, msg("how to update")),
          ),
        ),
    ];
  };

  // ---- when ----
  const autoHint = h("span.hint"),
    auto = segmented(
      AUTO,
      u.settings.auto,
      (v) =>
        attempt(async () => {
          try {
            u = await api("/settings/updates", { method: "PUT", body: { ...u.settings, auto: v } });
            toast(msg("Saved"));
          } finally {
            show();
          }
        }),
      { "aria-label": msg("Install by itself") },
    );
  const saveNight = (change) =>
      attempt(async () => {
        u = await api("/settings/night", {
          method: "PUT",
          body: { hour: u.night.hour, zone: u.night.zone, ...change },
        });
        toast(msg("Saved"));
        show();
      }),
    hour = selectBox(
      Array.from({ length: 24 }, (_, i) => [i, `${String(i).padStart(2, "0")}:15`]),
      u.night.hour,
      (v) => saveNight({ hour: v }),
      { "aria-label": msg("Time") },
    ),
    zone = selectBox(zones(u.night.zone), u.night.zone, (v) => saveNight({ zone: v }), {
      "aria-label": msg("Time zone"),
    }),
    mine = browserZone(),
    zoneHint = h("span.hint");

  // ---- by whom ----
  const first = u.settings.installer || u.suggested?.installer || "",
    address = textInput({
      class: "mono",
      value: u.settings.url,
      placeholder: "https://coolify.example.com",
      onchange: () => {
        if (kind.val !== "webhook") address.value = originOf(address.value);
        showGuide();
      },
    }),
    /** An input that also takes the address of a page and keeps the id in it. */
    idInput = (id, o) =>
      textInput({
        class: "mono",
        onchange: (e) => (e.target.value = e.target.value.match(id())?.[1] ?? e.target.value.trim()),
        ...o,
      }),
    service = idInput(() => INSTALLERS[kind.val].id, { value: u.settings.target || u.suggested?.target || "" }),
    machine = idInput(() => /\/vps\/(\d+)/),
    project = textInput({ class: "mono", placeholder: "basehive" }),
    token = secretInput(),
    addressField = field(msg("Address"), address, " "),
    serviceField = field(
      msg("Id of the service"),
      service,
      msg("Open the service of BaseHive over there and paste the address of that page. The id is taken from it."),
    ),
    knownService = h("p.hint", {}, msg("The id of the service is known already: {0}.", u.suggested?.target ?? "")),
    machineField = field(
      msg("Id of the virtual machine"),
      machine,
      msg("Open the VPS in hPanel and paste the address of that page. The number is taken from it."),
    ),
    projectField = field(msg("Name of the project"), project, msg("As the Docker manager of the VPS shows it.")),
    tokenField = field(
      msg("Key"),
      token,
      msg("Stored encrypted. Leave empty to keep the saved one; a new address needs it again."),
    ),
    guideBox = h("div"),
    saveHint = h("span.hint"),
    saveLabel = h("span"),
    hint = h("p.mute"),
    seen = h("p.mute"),
    helper = h(
      "div.stack.tight",
      {},
      h(
        "p",
        {},
        msg("Run this once on the machine, as the user who installed BaseHive. It also installs the newest version:"),
      ),
      codeBlock(
        "curl -fsSL https://raw.githubusercontent.com/beydah/basehive/main/install.sh | sh -s -- --auto-update",
        "text",
      ),
      seen,
    ),
    kind = selectBox(
      [["", msg("By hand")], ...Object.entries(INSTALLERS).map(([v, x]) => [v, x.name])],
      first,
      (v) => {
        // what was typed for one tool must not go to another
        const own = v === u.settings.installer ? u.settings : {};
        address.value = own.url ?? "";
        service.value = own.target || (v === u.suggested?.installer && u.suggested.target) || "";
        [machine.value, project.value = ""] = v === "hostinger" ? (own.target ?? "").split("/") : [""];
        token.value = "";
        pick();
      },
      { "aria-label": msg("Installed by") },
    ),
    test = button(msg("Test"), () =>
      attempt(async () => {
        if (
          !(await confirmDialog(
            msg("Test the installer?"),
            msg("It installs version {0} once more. Apps and the panel may be gone for a minute.", u.version),
            { primary: msg("Test"), harmless: true },
          ))
        )
          return;
        u = await post("/updates/test");
        show();
      }),
    );
  if (u.settings.installer === "hostinger") [machine.value, project.value] = u.settings.target.split("/");
  const showGuide = () => {
    const x = INSTALLERS[kind.val],
      origin = ["coolify", "dokploy"].includes(kind.val) ? originOf(address.value) : "",
      page = x?.page?.(origin);
    guideBox.replaceChildren(
      ...(x?.steps
        ? [
            guide(
              msg("Create the key in {0}", x.name),
              x.steps(origin),
              /^https?:/.test(page) && page, // not before the address is typed
              x.open,
              kind.val === u.settings.installer && u.has_token,
            ),
          ]
        : []),
    );
  };
  const pick = () => {
    const v = kind.val,
      own = v === u.settings.installer,
      checked = ["coolify", "dokploy", "hostinger"].includes(v),
      known = v === "coolify" && !!u.suggested?.target && service.value === u.suggested.target;
    hint.textContent = v ? (INSTALLERS[v].hint ?? "") : msg("You get the news here and run the upgrade yourself.");
    hint.hidden = !hint.textContent;
    showGuide();
    saveLabel.textContent = checked ? msg("Check and save") : msg("Save");
    saveHint.textContent = checked ? msg("The key is tried out. Nothing is installed.") : "";
    addressField.hidden = !["coolify", "dokploy", "webhook"].includes(v);
    serviceField.hidden = known || !["coolify", "dokploy"].includes(v);
    knownService.hidden = !known;
    machineField.hidden = projectField.hidden = v !== "hostinger";
    tokenField.hidden = ["", "helper"].includes(v);
    helper.hidden = v !== "helper";
    address.placeholder =
      { dokploy: "https://dokploy.example.com", webhook: "https://portainer.example.com/api/stacks/webhooks/…" }[v] ??
      "https://coolify.example.com";
    addressField.querySelector(".hint").textContent =
      v === "webhook"
        ? msg("It is stored like a password if it holds a secret: only administrators see it.")
        : msg("Copy it from the browser while you have {0} open.", INSTALLERS[v]?.name ?? "");
    token.placeholder = own && u.has_token ? msg("Saved") : "";
    test.hidden = !own || !v || !!u.blocked || u.newer.length > 0 || !!running();
  };
  const saveInstaller = () =>
    attempt(async () => {
      const v = kind.val;
      u = await api("/settings/updates", {
        method: "PUT",
        body: {
          auto: v ? u.settings.auto : "off",
          installer: v,
          url: ["coolify", "dokploy", "webhook"].includes(v) ? address.value : "",
          target: v === "hostinger" ? `${machine.value.trim()}/${project.value.trim()}` : service.value,
          token: token.value,
          check: true, // also a stored key
        },
      }).catch((e) => {
        const steps = guideBox.querySelector("details");
        if (steps) steps.open = true; // now they are needed again
        throw e;
      });
      token.value = "";
      toast(u.has_token && v !== "webhook" ? msg("The key works. Saved.") : msg("Saved"));
      show();
    });

  const historyDialog = () =>
    dialog(
      msg("Earlier updates"),
      table(
        [msg("Time"), msg("Version"), msg("Started by"), msg("Result")],
        u.history.map((x) =>
          h(
            "tr",
            {},
            h("td", {}, formatDate(x.started_at)),
            h(
              "td.mono",
              {},
              x.from_version === x.to_version ? msg("{0} (test)", x.to_version) : `${x.from_version} → ${x.to_version}`,
            ),
            h("td", {}, x.started_by === "scheduler" ? msg("at night") : x.started_by || msg("outside of BaseHive")),
            h(
              "td",
              {},
              x.status === "ok"
                ? badge(msg("installed"), "good")
                : x.status === "fail"
                  ? badge(msg("failed"), "bad")
                  : badge(msg("running"), "warn"),
              x.error && h("span.hint", {}, serverText(x.error)),
            ),
          ),
        ),
      ),
      { cls: "wide" },
    );
  const foot = h("span.push.row");
  let top = []; // the rows about the version, redrawn on every change
  function show() {
    top.forEach((x) => x.remove());
    top = versionRows().filter(Boolean);
    card.prepend(...top);
    auto.pick(u.settings.auto);
    autoHint.textContent =
      AUTO_HINT[u.settings.auto] +
      (u.tonight ? " " + msg("Next: {0}, {1}.", u.tonight.version, formatDate(u.tonight.at)) : "");
    zoneHint.replaceChildren();
    if (mine && mine !== u.night.zone && zones(mine).some((x) => x[0] === mine))
      zoneHint.append(
        msg("Your browser is in {0}.", zoneName(mine)),
        " ",
        button(
          msg("Use it"),
          async () => {
            zone.setValue(mine);
            await saveNight({ zone: mine });
          },
          "small",
        ),
      );
    seen.textContent = u.helper_seen
      ? msg("It looked last on {0}.", formatDate(u.helper_seen))
      : msg("It has not looked yet.");
    foot.replaceChildren(...[u.history.length > 0 && button(msg("History"), historyDialog), test].filter(Boolean));
    pick();
    watch();
  }
  c.cleanup(() => clearTimeout(timer));
  // whoever has not chosen yet begins there; nothing is installed without it
  const when = [
      settingRow(
        msg("Install by itself"),
        [msg("Right after the nightly backup. Versions that want something done by hand always wait for you.")],
        h("div.stack.tight", {}, auto, autoHint),
      ),
      settingRow(
        msg("Time of the night work"),
        msg("For backups and updates. New scheduled jobs start with this time zone as well."),
        h("div.stack.tight", {}, h("div.row.start", {}, hour, zone), zoneHint),
      ),
    ],
    who = [
      settingRow(
        msg("Installed by"),
        msg(
          "A container cannot replace itself, so BaseHive calls whoever runs it. It counts as installed when the new version reports back.",
        ),
        h(
          "div.stack",
          {},
          kind,
          hint,
          addressField,
          knownService,
          serviceField,
          machineField,
          projectField,
          guideBox,
          tokenField,
          helper,
          error,
          h("div.row.start", {}, button(saveLabel, saveInstaller, "primary"), saveHint),
        ),
      ),
    ];
  const card = h(
    "div.settings-card",
    {},
    ...(u.settings.installer ? [when, who] : [who, when]).flat(),
    h(
      "div.card-foot.row",
      {},
      h(
        "span.mute",
        {},
        h("a", { href: RELEASES, target: "_blank", rel: "noreferrer" }, msg("All versions")),
        " · ",
        h("a", { href: HELP, target: "_blank", rel: "noreferrer", hreflang: lang === "en" ? null : "en" }, msg("Help")),
      ),
      foot,
    ),
  );
  show();
  return card;
}
