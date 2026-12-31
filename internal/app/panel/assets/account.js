// The signed-in account: two-step sign-in and the shortcut list.
import { msg } from "./i18n.js";
import { h, api, dialog, field, textInput, svg, button, copyText, download, checkbox } from "./core.js";
import { qrMatrix, qrPath } from "./qr.js";

export const codeInput = (extra = {}) =>
  textInput({
    inputmode: "numeric",
    autocomplete: "one-time-code",
    spellcheck: "false",
    class: "mono code-input",
    ...extra,
  });
const passwordInput = () => textInput({ type: "password", autocomplete: "current-password", required: true });

/** Turns the second step on or off; done(true|false) reports the new state. */
export async function secondFactorDialog(me, done) {
  if (me.second_factor) {
    const p = passwordInput(),
      c = codeInput({ required: true });
    const off = await dialog(
      msg("Turn off two-step sign-in"),
      [
        h("p", {}, msg("After this, your password alone is enough to sign in.")),
        field(msg("Password"), p),
        field(msg("6-digit code or a recovery code"), c),
      ],
      {
        primary: msg("Turn off"),
        danger: true,
        save: () => api("/me/second-factor", { method: "DELETE", body: { password: p.value, code: c.value } }),
      },
    );
    if (off) done(false);
    return;
  }
  const p = passwordInput();
  let start;
  await dialog(
    msg("Two-step sign-in"),
    [
      h(
        "p",
        {},
        msg(
          "Signing in will also ask for a code from an authenticator app on your phone, such as Google Authenticator, Microsoft Authenticator or 1Password.",
        ),
      ),
      field(msg("Password"), p),
    ],
    {
      primary: msg("Continue"),
      save: async () => {
        start = await api("/me/second-factor", { method: "POST", body: { password: p.value } });
      },
    },
  );
  if (!start) return;
  const rows = qrMatrix(start.uri),
    n = rows.length + 8,
    c = codeInput({ required: true, maxlength: 7 });
  let codes;
  await dialog(
    msg("Scan the code"),
    [
      h(
        "div.qr",
        {},
        svg(
          "svg",
          { viewBox: `-4 -4 ${n} ${n}`, role: "img", "aria-label": msg("QR code for the authenticator app") },
          svg("path", { d: qrPath(rows) }),
        ),
      ),
      h(
        "details",
        {},
        h("summary", {}, msg("Cannot scan it?")),
        h("p.hint", {}, msg("Type this key into the app:")),
        h(
          "div.row",
          {},
          h("code.long", {}, start.secret.replace(/(.{4})(?=.)/g, "$1 ")),
          button(["copy", msg("Copy")], () => copyText(start.secret), "small"),
        ),
      ),
      field(msg("6-digit code shown by the app"), c),
    ],
    {
      primary: msg("Turn on"),
      save: async () => {
        codes = (await api("/me/second-factor/confirm", { method: "POST", body: { code: c.value } })).recovery_codes;
      },
    },
  );
  if (!codes) return;
  done(true);
  const kept = checkbox(msg("I have saved these codes"), false);
  await dialog(
    msg("Two-step sign-in is on"),
    [
      h(
        "p",
        {},
        msg(
          "If you lose your phone, each of these codes signs you in once. They are shown only now: keep them in a safe place.",
        ),
      ),
      h(
        "ul.recovery-codes",
        {},
        codes.map((x) => h("li.mono", {}, x)),
      ),
      h(
        "div.row",
        {},
        button(["copy", msg("Copy")], () => copyText(codes.join("\n"))),
        button(["download", msg("Download")], () =>
          download("basehive-recovery-codes.txt", codes.join("\n") + "\n", "text/plain"),
        ),
      ),
      kept,
    ],
    {
      fixed: true,
      primary: msg("Done"),
      save: () => {
        if (!kept.input.checked) throw new Error(msg("Save the codes first, then tick the box."));
      },
    },
  );
}

export const shortcutsDialog = (groups) =>
  dialog(
    msg("Keyboard shortcuts"),
    groups.map(([title, rows]) =>
      h(
        "section.shortcuts",
        {},
        h("h3", {}, title),
        h(
          "dl",
          {},
          rows.map(([keys, what]) =>
            h(
              "div",
              {},
              h("dt", {}, what),
              h(
                "dd",
                {},
                keys.split(" ").map((k) => h("kbd", {}, k)),
              ),
            ),
          ),
        ),
      ),
    ),
    { cls: "wide" },
  );
