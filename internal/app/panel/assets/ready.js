// What makes a server ready for real use: shown after the installation and on the status page until it is done.
import { msg } from "./i18n.js";
import { h, api, icon, showError } from "./core.js";
import { render } from "./shell.js";

/** One line: done or not, a link or something to do here. */
const line = ([done, title, text, href, run]) =>
  h(
    "li",
    {},
    icon(done ? "check" : "go", 15, done ? "ok" : ""),
    h(
      "div",
      {},
      run && !done
        ? h("button.rel", { type: "button", onclick: () => run().catch(showError) }, title)
        : h("a", { href }, title),
      h("p.mute", {}, text),
    ),
  );

/** The steps this person may take. Each tells whether it is done. */
async function steps(me) {
  const server = me.scopes.includes("server"),
    [updates, offsite] = await Promise.all([
      server && api("/updates").catch(() => null),
      me.admin && api("/settings/offsite").catch(() => null),
    ]);
  return [
    [
      me.second_factor,
      msg("Turn on two-step sign-in"),
      msg("The panel can reach all data; a password alone is not enough."),
      "#/server/status",
      async () =>
        (await import("./account.js")).secondFactorDialog(me, (on) => {
          me.second_factor = on;
          render();
        }),
    ],
    updates && [
      updates.chosen,
      msg("Choose who installs updates"),
      msg("New versions close security holes. Then one click is enough, or none."),
      "#/server/updates",
    ],
    offsite && [
      offsite.settings.enabled,
      msg("Send backups to another place"),
      msg("Nightly backups stay on this server until you connect a bucket."),
      "#/server/offsite",
    ],
  ].filter(Boolean);
}

/** For the first visit: also what nobody can check off. */
export async function readyList(me) {
  return h(
    "ol.steps",
    {},
    [
      ...(await steps(me)),
      me.scopes.includes("server") && [
        false,
        msg("Limit who can reach the panel"),
        msg("Choose the addresses that may open it."),
        "#/server/access",
      ],
      me.scopes.includes("members") && [
        false,
        msg("Invite your team"),
        msg("Each person gets their own account and permissions."),
        "#/team",
      ],
    ]
      .filter(Boolean)
      .map(line),
  );
}

/** For the status page; gone once everything is done. */
export async function readyCard(me) {
  const list = await steps(me),
    open = list.filter((x) => !x[0]).length;
  return (
    open > 0 &&
    h(
      "section.card",
      {},
      h(
        "div.card-head",
        {},
        h("h2", {}, msg("Before real use")),
        h("span.mute", {}, msg("{0} of {1} done", list.length - open, list.length)),
      ),
      h("ol.steps", {}, list.map(line)),
    )
  );
}
