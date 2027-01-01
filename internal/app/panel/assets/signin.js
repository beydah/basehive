// Project settings, "Sign-in & email": sign-up, return addresses, email server and its limits, Google and GitHub.
import { msg, serverText, languageName } from "./i18n.js";
import {
  h,
  icon,
  button,
  field,
  textInput,
  textArea,
  switchButton,
  segmented,
  selectBox,
  checkbox,
  dialog,
  toast,
  pageHeader,
  settingRow,
  codeBlock,
  errorText,
  stepList,
  guide,
} from "./core.js";

/** True if the project can send emails that lead back to its site. */
export const canSendMail = (s) => !!(s.smtp.host && s.sender_email && s.site_url);

/** Error line of a card. attempt() runs a job, shows its error there and tells whether it worked. */
export function cardError() {
  const el = h("div.notice.bad", { role: "alert", hidden: true });
  return {
    el,
    attempt: async (run) => {
      el.hidden = true;
      try {
        await run();
        return true;
      } catch (e) {
        el.textContent = errorText(e);
        el.hidden = false;
        el.scrollIntoView({ block: "nearest" });
        return false;
      }
    },
  };
}
export const secretInput = (o) => textInput({ type: "password", autocomplete: "new-password", ...o });
const section = (title, ...rows) =>
  h("section.stack.tight", {}, title && h("h2", {}, title), h("div.settings-card", {}, rows));

// Email providers: [name, host, port, username if it is the same for all, page, name of the page, steps]
const MAIL = {
  google: [
    "Gmail, Google Workspace",
    "smtp.gmail.com",
    587,
    "",
    "https://myaccount.google.com/apppasswords",
    msg("Open app passwords at Google"),
    [
      msg("The account needs 2-Step Verification; without it Google offers no app passwords."),
      msg("Create an app password and use it as the password here, without the spaces."),
      msg("Username and sender are the full email address of the account."),
    ],
  ],
  resend: [
    "Resend",
    "smtp.resend.com",
    587,
    "resend",
    "https://resend.com/api-keys",
    msg("Open API keys at Resend"),
    [
      msg("Verify your domain first under “Domains”."),
      msg("Create an API key that may send emails and use it as the password here."),
      msg("The username is always “resend”. The sender is an address of your domain."),
    ],
  ],
  brevo: [
    "Brevo",
    "smtp-relay.brevo.com",
    587,
    "",
    "https://app.brevo.com/settings/keys/smtp",
    msg("Open SMTP keys at Brevo"),
    [
      msg("The page shows the login; that is the username here."),
      msg("Create an SMTP key and use it as the password. An API key does not work."),
      msg("The sender must be verified at Brevo."),
    ],
  ],
  microsoft: [
    "Microsoft 365",
    "smtp.office365.com",
    587,
    "",
    "https://admin.microsoft.com/",
    msg("Open the Microsoft 365 admin center"),
    [
      msg(
        "An administrator has to allow it for the mailbox: Users > Active users > the person > Mail > “Manage email apps” > “Authenticated SMTP”.",
      ),
      msg("It does not work while the security defaults of the organization are on."),
      msg("Username and sender are the address of the mailbox."),
    ],
  ],
  other: [msg("Other")],
};
export async function signIn(c) {
  let saved = await c.api("/sign-in");
  const updates = [], // what each card shows about the saved settings
    refresh = () => updates.forEach((f) => f());
  /** Saves one card. The rest comes from the server, not from what is typed in the other cards. */
  const save = async (change, secrets = {}) => {
    const { settings } = await c.api("/sign-in");
    saved = await c.api.post("/sign-in", { settings: { ...settings, ...change }, ...secrets }, "PUT");
    refresh();
    toast(msg("Saved"));
  };
  const cards = [
    signupCard,
    addressCard,
    mailCard,
    limitCard,
    () => providerCard("google", "Google", "https://console.cloud.google.com/auth/clients", GOOGLE_STEPS),
    () => providerCard("github", "GitHub", "https://github.com/settings/developers", GITHUB_STEPS),
    examples,
  ].map((f) => f());
  refresh();
  return [
    pageHeader(
      msg("Sign-in & email"),
      msg("How people sign in to your app, and the emails it sends them. Does not affect the panel."),
    ),
    cards,
  ];

  function signupCard() {
    const { el, attempt } = cardError(),
      s = saved.settings,
      missing = h("span"),
      notice = h("div.notice.info", {}, icon("info"), missing),
      toggle = (name, key) => switchButton(name, s[key], (v) => attempt(() => save({ [key]: v })));
    updates.push(() => {
      const { site_url: site, smtp, sender_email: sender } = saved.settings,
        mail = smtp.host && sender;
      notice.hidden = !!(site && mail);
      missing.textContent = mail
        ? msg("Enter the address of your site below first: people return to it after signing in.")
        : site
          ? msg("Confirmation emails and sign-in links need an email server. Set it up below first.")
          : msg("Enter the address of your site and an email server below first.");
    });
    return section(
      msg("Sign-up"),
      notice,
      settingRow(
        msg("Anyone can sign up"),
        msg(
          "When on, anyone who can reach this project can open an account and gets the same rights as every signed-in user. Check your policies first. When off, only you add people.",
        ),
        toggle(msg("Anyone can sign up"), "signup"),
      ),
      settingRow(
        msg("Confirm new addresses"),
        msg(
          "New people can sign in only after they open the link in an email. Without this, someone can sign up with an address that is not theirs.",
        ),
        toggle(msg("Confirm new addresses"), "confirm"),
      ),
      settingRow(
        msg("Sign-in links and codes"),
        msg("People can sign in without a password, with a link or a 6-digit code they get by email."),
        toggle(msg("Sign-in links and codes"), "magic_link"),
      ),
      el,
    );
  }

  function addressCard() {
    const { el, attempt } = cardError(),
      s = saved.settings,
      site = textInput({
        type: "url",
        class: "mono",
        value: s.site_url,
        placeholder: "https://example.com",
        "aria-label": msg("Site address"),
      }),
      redirects = textArea({
        rows: 4,
        class: "mono",
        value: s.redirects.join("\n"),
        placeholder: "https://app.example.com/**\nmyapp://callback",
        "aria-label": msg("Other return addresses"),
      });
    return section(
      msg("Addresses"),
      settingRow(msg("Site address"), msg("People return here after they sign in or open a link in an email."), site),
      settingRow(
        msg("Other return addresses"),
        msg(
          "Every page of your site is allowed already. Add other addresses here, one per line: “*” stands for any text up to the next “/”, “**” for any text.",
        ),
        redirects,
      ),
      el,
      h(
        "div.card-foot",
        {},
        h(
          "span.push",
          {},
          button(
            msg("Save"),
            () =>
              attempt(() => save({ site_url: site.value, redirects: redirects.value.split(/\s+/).filter(Boolean) })),
            "primary",
          ),
        ),
      ),
    );
  }

  function mailCard() {
    const { el, attempt } = cardError(),
      s = saved.settings,
      host = textInput({ class: "mono", value: s.smtp.host, placeholder: "smtp.example.com" }),
      port = textInput({ class: "mono", inputmode: "numeric", value: s.smtp.port || 587 }),
      user = textInput({ class: "mono", value: s.smtp.user }),
      mailGuide = h("div"),
      showMailGuide = (v) => {
        const [name, , , , page, open, steps] = MAIL[v] ?? [];
        mailGuide.replaceChildren(
          ...(steps ? [guide(msg("How to set up {0}", name.split(",")[0]), steps, page, open)] : []),
        );
      },
      provider = selectBox(
        [["", msg("Choose one")], ...Object.entries(MAIL).map(([v, x]) => [v, x[0]])],
        s.smtp.host ? (Object.keys(MAIL).find((v) => MAIL[v][1] === s.smtp.host) ?? "other") : "",
        (v) => {
          const [, address, number, login] = MAIL[v] ?? [];
          if (address) {
            if (login || Object.values(MAIL).some((x) => x[3] && x[3] === user.value)) user.value = login;
            [host.value, port.value] = [address, number];
          }
          showMailGuide(v);
        },
        { "aria-label": msg("Email provider") },
      ),
      password = secretInput(),
      senderName = textInput({ value: s.sender_name, maxlength: 100, placeholder: c.p.name }),
      senderEmail = textInput({ type: "email", value: s.sender_email, placeholder: "hello@example.com" }),
      language = selectBox(
        saved.languages.map((x) => [x, languageName(x)]),
        s.language,
        undefined,
        { "aria-label": msg("Language of the emails") },
      ),
      plain = checkbox(
        msg("Send without encryption"),
        s.smtp.plain,
        msg("Others can read the password and the emails on the way. Only for an email server in your own network."),
      ),
      failed = h("span"),
      notice = h("div.notice.bad", {}, icon("warning"), failed);
    updates.push(() => {
      password.value = "";
      password.placeholder = saved.has_password ? msg("Saved") : "";
      notice.hidden = !saved.mail_error;
      failed.textContent = msg("The last email could not be sent: {0}", serverText(saved.mail_error));
    });
    const typed = () => ({
        sender_name: senderName.value.trim(),
        sender_email: senderEmail.value.trim(),
        language: language.val,
        smtp: {
          host: host.value.trim(),
          port: host.value.trim() ? Math.trunc(Number(port.value)) || 0 : 0,
          user: user.value.trim(),
          plain: plain.input.checked,
        },
      }),
      flat = ({ sender_name: name, sender_email: email, language: l, smtp: m }) =>
        [name, email, l, m.host, m.port, m.user, m.plain].join("\n"),
      saveMail = () => {
        const x = typed(),
          old = saved.settings.smtp;
        // the server forgets the password in this case: it must not travel to a server it was not entered for
        if (
          x.smtp.user &&
          saved.has_password &&
          !password.value &&
          (x.smtp.host !== old.host || x.smtp.user !== old.user)
        )
          throw new Error(msg("Enter the password again: the saved one belongs to the earlier server and user."));
        return save(x, { smtp_password: password.value });
      },
      testMail = async () => {
        if (flat(typed()) !== flat(saved.settings) || password.value)
          throw new Error(msg("Save your changes first: the test uses the saved settings."));
        if (!saved.settings.smtp.host || !saved.settings.sender_email)
          throw new Error(msg("Save an email server and a sender address first."));
        const to = textInput({ type: "email", value: c.me.email ?? "", required: true });
        if (
          await dialog(msg("Send a test email"), field(msg("To"), to), {
            primary: msg("Send"),
            save: () => c.api.post("/sign-in/test-mail", { to: to.value }),
          })
        )
          toast(msg("Test email sent to {0}", to.value));
      };
    return section(
      msg("Email server"),
      notice,
      settingRow(
        msg("Email provider"),
        msg("Emails are sent through your provider. Choose it, and the server is filled in."),
        h("div.stack", {}, provider, mailGuide),
      ),
      settingRow(
        msg("Server"),
        msg("Filled in for the providers above. Of others you find these details in their help pages."),
        field(msg("Host"), host),
        field(msg("Port"), port, msg("Usually 587 or 465")),
      ),
      settingRow(
        msg("Account"),
        msg("What BaseHive uses to sign in to the email server."),
        field(msg("Username"), user),
        field(msg("Password"), password, msg("Stored encrypted. Leave empty to keep the saved one.")),
      ),
      settingRow(
        msg("Sender"),
        msg("What people see as the sender. Most providers only accept an address of your own domain."),
        field(msg("Name"), senderName),
        field(msg("Email"), senderEmail),
      ),
      settingRow(
        msg("Language of the emails"),
        msg("Used for confirmations, sign-in links, invitations and password resets."),
        language,
      ),
      settingRow(msg("Encryption"), msg("The connection to the email server is encrypted."), plain),
      el,
      h(
        "div.card-foot",
        {},
        button(["mail", msg("Send a test email")], () => attempt(testMail)),
        h(
          "span.push",
          {},
          button(msg("Save"), () => attempt(saveMail), "primary"),
        ),
      ),
    );
  }

  function limitCard() {
    const { el, attempt } = cardError(),
      s = saved.settings.limits,
      number = (value, label) => textInput({ class: "mono", inputmode: "numeric", value, "aria-label": label }),
      perAddress = number(s.mails_per_ip, msg("For one internet address")),
      total = number(s.mails_total, msg("For the whole project")),
      whole = (input) => (/^\s*\d+\s*$/.test(input.value) && Number(input.value)) || -1; // the server explains what is allowed
    return section(
      msg("Emails per hour"),
      settingRow(
        msg("For one internet address"),
        msg(
          "People who share a connection, such as in a café or an office, count as one address. Allow more if many of them sign in by email. At most 1000.",
        ),
        perAddress,
      ),
      settingRow(
        msg("For the whole project"),
        msg(
          "Keeps somebody from using up what your email provider allows. Once it is reached, nobody gets an email until the hour is over, so keep it well above the limit for one address. At most 3000.",
        ),
        total,
      ),
      el,
      h(
        "div.card-foot",
        {},
        h(
          "span.push",
          {},
          button(
            msg("Save"),
            () => attempt(() => save({ limits: { mails_per_ip: whole(perAddress), mails_total: whole(total) } })),
            "primary",
          ),
        ),
      ),
    );
  }

  function providerCard(key, name, url, steps) {
    const { el, attempt } = cardError(),
      s = saved.settings[key],
      clientId = textInput({ class: "mono", value: s.client_id }),
      secret = secretInput();
    updates.push(() => {
      secret.value = "";
      secret.placeholder = saved[`has_${key}_secret`] ? msg("Saved") : "";
    });
    const saveProvider = (enabled) =>
      save({ [key]: { enabled, client_id: clientId.value } }, { [`${key}_secret`]: secret.value });
    return section(
      key === "google" && msg("Google and GitHub"),
      settingRow(
        msg("Sign in with {0}", name),
        msg("New people can only get in this way while “Anyone can sign up” is on."),
        switchButton(msg("Sign in with {0}", name), s.enabled, (v) => attempt(() => saveProvider(v))),
      ),
      h(
        "div.setting-row",
        {},
        h(
          "div.stack",
          {},
          h("h3", {}, msg("How to set it up")),
          stepList(steps),
          h("div.row", {}, h("a", { href: url, target: "_blank", rel: "noopener" }, msg("Open {0}", name))),
        ),
        h(
          "div.stack",
          {},
          field(msg("Callback address"), codeBlock(saved.callback_url, "text")),
          field(msg("Client ID"), clientId),
          field(msg("Client secret"), secret, msg("Stored encrypted. Leave empty to keep the saved one.")),
        ),
      ),
      el,
      h(
        "div.card-foot",
        {},
        h(
          "span.push",
          {},
          button(msg("Save"), () => attempt(() => saveProvider(saved.settings[key].enabled)), "primary"),
        ),
      ),
    );
  }

  function examples() {
    const output = h("div.stack"),
      show = (v) => {
        const site = (saved.settings.site_url || "https://example.com").replace(/\/+$/, "");
        output.replaceChildren(codeBlock(EXAMPLES[v](site)));
      },
      picker = segmented(
        [
          ["signUp", msg("Sign up")],
          ["password", msg("Password")],
          ["link", msg("Email link")],
          ["provider", "Google / GitHub"],
          ["reset", msg("New password")],
        ],
        "signUp",
        show,
        { "aria-label": msg("Example") },
      );
    updates.push(() => show(picker.val));
    return h(
      "section.stack",
      {},
      h(
        "div",
        {},
        h("h2", {}, msg("How to use it in your app")),
        h("p.mute", {}, msg("With the Supabase client library; “db” is the client from the “API & connect” page.")),
      ),
      picker,
      output,
    );
  }
}

const GOOGLE_STEPS = [
  msg("In the Google Cloud console, create a client of the type “Web application”."),
  msg("Add the callback address under “Authorized redirect URIs”."),
  msg("Copy the client ID and the client secret, and paste them here."),
];
const GITHUB_STEPS = [
  msg("On GitHub, open Settings > Developer settings > OAuth Apps and create an app."),
  msg("Enter the callback address as “Authorization callback URL”."),
  msg("Create a client secret, then paste the client ID and the secret here."),
];
const EXAMPLES = {
  signUp: (site) => `const { data, error } = await db.auth.signUp({
  email,
  password,
  options: { emailRedirectTo: "${site}/welcome" },
});`,
  password: () => `const { data, error } = await db.auth.signInWithPassword({ email, password });`,
  link: (site) => `// sends a link and a 6-digit code
await db.auth.signInWithOtp({ email, options: { emailRedirectTo: "${site}" } });

// if the person types the code instead of opening the link
const { data, error } = await db.auth.verifyOtp({ email, token: code, type: "email" });`,
  provider: (site) => `// or "github"
await db.auth.signInWithOAuth({ provider: "google", options: { redirectTo: "${site}" } });`,
  reset: (site) => `await db.auth.resetPasswordForEmail(email, { redirectTo: "${site}/new-password" });

// on that page, after the person opened the link
await db.auth.updateUser({ password });`,
};
