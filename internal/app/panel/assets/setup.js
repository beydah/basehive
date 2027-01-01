// The first visit of an installation without settings: code, domain, first administrator. Also the address row of the Server page.
import { msg } from "./i18n.js";
import { h, api, post, button, field, textInput, segmented, dialog, settingRow, codeBlock, toast } from "./core.js";
import { browserZone } from "./updates.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Waits until BaseHive is back after a restart and, if it has a domain, until the certificate is there. */
async function ready(seconds, domain) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(1500)) {
    await sleep(1500);
    try {
      const s = await api("/setup");
      if (!domain || s.https === "ready") return true;
    } catch {
      /* it is starting */
    }
  }
  return false;
}

/** gate and submitForm come from the frame; done signs in. */
export async function setupGate({ gate, submitForm, done }, needsAddress) {
  let code = new URLSearchParams(location.hash.split("?")[1]).get("code") ?? "";
  if (code) history.replaceState(null, "", location.pathname); // the code came along from the other address
  const codeInput = () =>
    textInput({
      class: "mono code-input",
      value: code,
      required: true,
      placeholder: "XXXX-XXXX-XXXX",
      autocapitalize: "characters",
      spellcheck: "false",
    });
  const errorBox = () => h("div.notice.bad", { role: "alert", hidden: true }),
    submit = (text) => h("button.btn.primary", { type: "submit" }, text),
    codeHint = [
      msg("It is in the log of the container “basehive”. In Coolify, Dokploy or hPanel open the service, then “Logs”."),
      " ",
      msg("In a terminal:"),
      " ",
      h("code", {}, "docker compose logs basehive"),
    ];
  document.title = msg("Set up BaseHive");
  if (needsAddress) addressStep();
  else accountStep();

  function addressStep() {
    const c = codeInput(),
      domain = textInput({ class: "mono", placeholder: "db.example.com", autocapitalize: "none", spellcheck: "false" }),
      error = errorBox(),
      go = submit(msg("Turn on HTTPS")),
      wait = h("div.notice.info", { role: "status", hidden: true });
    const without = button(msg("Go on without HTTPS"), async () => {
      code = c.value;
      error.hidden = true;
      try {
        await post("/setup/address", { code }); // also forgets a domain that did not work
        await ready(30);
        accountStep();
      } catch (e) {
        error.textContent = e.message;
        error.hidden = false;
      }
    });
    gate(
      submitForm(error, go, async () => {
        code = c.value;
        const { url } = await post("/setup/address", { code, domain: domain.value });
        wait.hidden = false;
        wait.textContent = msg("Getting a certificate for {0}. This takes up to a minute.", url.slice(8));
        if (await ready(90, url.startsWith("https")))
          return void location.assign(`${url}/#/setup?code=${encodeURIComponent(code)}`);
        wait.hidden = true;
        throw new Error(
          msg("There is no certificate yet. The domain must point to this server, and ports 80 and 443 must be open."),
        );
      }),
      [
        h(
          "div.stack.tight",
          {},
          h("h1", {}, msg("Welcome")),
          h("p.mute", {}, msg("Two short steps, and your server is ready.")),
        ),
        field(msg("Code"), c, codeHint),
        field(
          msg("Domain"),
          domain,
          msg(
            "It must already point to this server. BaseHive gets the certificate from Let's Encrypt, whose terms of service you accept with this.",
          ),
        ),
        error,
        wait,
        go,
        h(
          "div.stack.tight",
          {},
          without,
          h("p.hint", {}, msg("Without HTTPS, anybody on the way can read your password.")),
        ),
      ],
    );
    (code ? domain : c).focus();
  }

  function accountStep() {
    const c = codeInput(),
      name = textInput({ autocomplete: "name", required: true, maxlength: 80 }),
      email = textInput({ type: "email", autocomplete: "username", required: true }),
      p = textInput({ type: "password", autocomplete: "new-password", required: true, minlength: 12 }),
      p2 = textInput({ type: "password", autocomplete: "new-password", required: true }),
      error = errorBox(),
      go = submit(msg("Create my account"));
    gate(
      submitForm(error, go, async () => {
        if (p.value !== p2.value) throw new Error(msg("The two passwords do not match."));
        const r = await api("/setup", {
          method: "POST",
          raw: true,
          body: { code: c.value, name: name.value, email: email.value, password: p.value, zone: browserZone() },
        });
        if (r.headers.get("x-basehive-restart")) await ready(60);
        await done();
      }),
      [
        h(
          "div.stack.tight",
          {},
          h("h1", {}, msg("Your account")),
          h("p.mute", {}, msg("It manages this server. You can add a team later.")),
        ),
        field(msg("Code"), c, codeHint),
        field(msg("Name"), name),
        field(msg("Email"), email),
        field(msg("Password"), p, msg("At least 12 characters")),
        field(msg("Repeat password"), p2),
        error,
        go,
      ],
    );
    (code ? name : c).focus();
  }
}

/** "Address" on the Server page. */
export function addressRow({ address }) {
  const change = async () => {
    const domain = textInput({ class: "mono", value: address.domain, placeholder: "db.example.com" }),
      url = textInput({
        class: "mono",
        value: address.domain ? "" : address.url,
        placeholder: "https://db.example.com",
      }),
      domainField = field(
        msg("Domain"),
        domain,
        msg("It must already point to this server, with ports 80 and 443 open."),
      ),
      urlField = field(
        msg("Address"),
        url,
        msg("For a server behind a proxy that takes care of HTTPS, or for a first try without HTTPS."),
      ),
      kind = segmented(
        [
          ["domain", msg("HTTPS by BaseHive")],
          ["url", msg("Another way")],
        ],
        address.domain || !address.url.startsWith("https") ? "domain" : "url",
        () => pick(),
        { "aria-label": msg("Kind of address") },
      ),
      pick = () => {
        domainField.hidden = kind.val !== "domain";
        urlField.hidden = kind.val !== "url";
      };
    pick();
    let next;
    if (
      !(await dialog(
        msg("Change the address"),
        [
          kind,
          domainField,
          urlField,
          h(
            "p.mute",
            {},
            msg(
              "BaseHive starts again. Apps that use the old address must be changed; connected apps follow by themselves.",
            ),
          ),
        ],
        {
          cls: "warn",
          primary: msg("Change"),
          save: async () => {
            const body = kind.val === "domain" ? { domain: domain.value } : { url: url.value };
            if (kind.val === "domain" && !domain.value.trim()) throw new Error(msg("Enter the domain."));
            next = (await post("/settings/address", body, "PUT")).url;
          },
        },
      ))
    )
      return;
    toast(msg("BaseHive starts again with the address {0}", next));
    if (await ready(60, kind.val === "domain")) location.assign(next + "/#/server/access");
    else toast(msg("{0} does not answer yet. Check the domain and the ports 80 and 443.", next), true);
  };
  return settingRow(
    msg("Address"),
    address.fixed ? msg("Set by BASEHIVE_URL on the server.") : msg("Panel, apps and agents use this address."),
    codeBlock(address.url, "text"),
    !address.fixed && button(msg("Change"), change),
  );
}
