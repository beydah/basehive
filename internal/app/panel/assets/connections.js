// "Connected apps": puts the address and the keys of a project into an app on Vercel, Netlify, Coolify or Dokploy.
import { msg, serverText } from "./i18n.js";
import {
  h,
  icon,
  button,
  iconButton,
  openMenu,
  field,
  textInput,
  segmented,
  selectBox,
  checkbox,
  dialog,
  confirmDialog,
  toast,
  emptyState,
  pageHeader,
  table,
  badge,
  formatWhen,
} from "./core.js";
import { secretInput } from "./signin.js";

// [name, where the token is made, page for it, hosted by people themselves]
const PLATFORMS = {
  vercel: [
    "Vercel",
    msg("Create a token for the team that owns the app."),
    "https://vercel.com/account/settings/tokens",
  ],
  netlify: [
    "Netlify",
    msg("Create a personal access token."),
    "https://app.netlify.com/user/applications#personal-access-tokens",
  ],
  coolify: [
    "Coolify",
    msg("Create a token under Keys & Tokens > API tokens with the permissions read, write and deploy."),
    "",
    true,
  ],
  dokploy: ["Dokploy", msg("Create a key under Settings > Profile > API keys."), "", true],
};
// What build tools hand on to the browser starts with a fixed word
const FRAMEWORKS = {
  next: ["Next.js", "NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY, NEXT_PUBLIC_SUPABASE_ANON_KEY"],
  vite: ["Vite", "VITE_SUPABASE_URL", "VITE_SUPABASE_PUBLISHABLE_KEY, VITE_SUPABASE_ANON_KEY"],
  nuxt: ["Nuxt", "NUXT_PUBLIC_SUPABASE_URL", "NUXT_PUBLIC_SUPABASE_KEY"],
  svelte: ["SvelteKit, Astro", "PUBLIC_SUPABASE_URL", "PUBLIC_SUPABASE_PUBLISHABLE_KEY, PUBLIC_SUPABASE_ANON_KEY"],
  expo: ["Expo", "EXPO_PUBLIC_SUPABASE_URL", "EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY, EXPO_PUBLIC_SUPABASE_ANON_KEY"],
  other: [msg("Other"), "SUPABASE_URL", "SUPABASE_PUBLISHABLE_KEY, SUPABASE_ANON_KEY"],
};
const names = (s) =>
  s
    .split(/[\s,]+/)
    .map((x) => x.trim())
    .filter(Boolean);

/** First the account, then the app and its variables. */
async function connectDialog(c) {
  const where = h("p.mute"),
    address = textInput({ class: "mono", placeholder: "https://coolify.example.com" }),
    addressField = field(msg("Address"), address, msg("Where you open its panel, without a path.")),
    token = secretInput({ autofocus: true }),
    platform = segmented(
      Object.entries(PLATFORMS).map(([v, x]) => [v, x[0]]),
      "vercel",
      () => pick(),
      { "aria-label": msg("Platform") },
    ),
    pick = () => {
      const [, hint, page, own] = PLATFORMS[platform.val];
      addressField.hidden = !own;
      address.placeholder = `https://${platform.val}.example.com`;
      where.replaceChildren(
        hint,
        " ",
        page ? h("a", { href: page, target: "_blank", rel: "noreferrer" }, msg("Open the page")) : "",
      );
    };
  pick();
  let apps;
  const account = () => ({ provider: platform.val, url: address.value, token: token.value });
  if (
    !(await dialog(
      msg("Connect an app"),
      [
        field(msg("Where does the app run?"), platform),
        addressField,
        h(
          "div.stack.tight",
          {},
          field(msg("Access token"), token, msg("Stored encrypted, to send new values later.")),
          where,
        ),
      ],
      {
        cls: "warn",
        primary: msg("Show my apps"),
        save: async () => {
          apps = await c.api.post("/connections/apps", account());
          if (!apps.length) throw new Error(msg("This account has no apps."));
        },
      },
    ))
  )
    return;

  const app = selectBox(
      apps.map((a) => [a.id, a.name, a.note]),
      apps[0].id,
    ),
    url = textInput({ class: "mono" }),
    publishable = textInput({ class: "mono" }),
    secret = textInput({ class: "mono", value: "SUPABASE_SERVICE_ROLE_KEY" }),
    secretField = field(msg("Variable for the secret key"), secret),
    withSecret = checkbox(
      msg("Also give it a secret key"),
      false,
      msg("Only for apps with server code of their own: it reads and writes every row."),
      (v) => (secretField.hidden = !v),
    ),
    deploy = checkbox(msg("Build the app again"), true, msg("New values only count after a new build.")),
    framework = selectBox(
      Object.entries(FRAMEWORKS).map(([v, x]) => [v, x[0]]),
      "next",
      () => fill(),
    ),
    fill = () => ([, url.value, publishable.value] = FRAMEWORKS[framework.val]);
  fill();
  secretField.hidden = true;
  const save = (replace) =>
    c.api.post("/connections", {
      ...account(),
      target: app.val,
      name: apps.find((a) => a.id === app.val).name,
      names: {
        url: names(url.value),
        publishable: names(publishable.value),
        secret: withSecret.input.checked ? names(secret.value) : [],
      },
      deploy: deploy.input.checked,
      replace,
    });
  if (
    await dialog(
      msg("Connect an app on {0}", PLATFORMS[platform.val][0]),
      [
        h("div.two-col", {}, field(msg("App"), app), field(msg("Made with"), framework)),
        field(msg("Variable for the address"), url),
        field(msg("Variables for the publishable key"), publishable, msg("Separate several names with commas.")),
        withSecret,
        secretField,
        deploy,
      ],
      {
        cls: "warn",
        primary: msg("Connect"),
        save: async () => {
          try {
            await save(false);
          } catch (e) {
            if (e.body?.code !== "names_taken") throw e;
            if (
              !(await confirmDialog(
                msg("Replace the values?"),
                msg("The app already has these variables: {0}. Their old values are lost.", e.body.message),
                { primary: msg("Replace") },
              ))
            )
              return false;
            await save(true);
          }
        },
      },
    )
  ) {
    toast(msg("The app is connected"));
    c.reload();
  }
}

export async function connected(c) {
  const list = await c.api("/connections");
  const sync = async (x, body, done) => {
    const after = (await c.api.post(`/connections/${x.id}/sync`, body)).find((y) => y.id === x.id);
    if (after.status === "ok") toast(done);
    c.reload();
  };
  const remove = async (x) => {
    if (
      !(await confirmDialog(
        msg("Disconnect {0}?", x.name),
        msg(
          "The variables BaseHive wrote are removed from the app, and its keys stop working at once. The version online now loses its connection.",
        ),
        { primary: msg("Disconnect") },
      ))
    )
      return;
    try {
      await c.api(`/connections/${x.id}`, { method: "DELETE" });
    } catch (e) {
      if (!["platform", "secret_changed"].includes(e.body?.code)) throw e;
      if (
        !(await confirmDialog(
          msg("Remove it only here?"),
          msg("{0} The variables stay in the app, but the keys stop working.", e.message),
          { primary: msg("Remove") },
        ))
      )
        return;
      await c.api(`/connections/${x.id}?force=1`, { method: "DELETE" });
    }
    c.reload();
  };
  const menu = (b, x) =>
    openMenu(
      b,
      [
        { label: msg("Send the values again"), icon: "reload", run: () => sync(x, {}, msg("The values are sent")) },
        {
          label: msg("New keys"),
          icon: "key",
          run: async () => {
            if (
              await confirmDialog(
                msg("New keys for {0}?", x.name),
                msg("The app gets new keys. The old ones work for one more day, until the new version is online."),
                { primary: msg("New keys"), harmless: true },
              )
            )
              await sync(x, { new_keys: true }, msg("The app has new keys"));
          },
        },
        {
          label: msg("Build again after changes"),
          icon: "go",
          selected: x.settings.deploy,
          run: () => sync(x, { deploy: !x.settings.deploy }, msg("Saved")),
        },
        "-",
        { label: msg("Disconnect"), icon: "bin", cls: "danger", run: () => remove(x) },
      ],
      { fromRight: true },
    );
  const add = (cls) => button(["plus", msg("Connect an app")], () => connectDialog(c), cls);
  return [
    pageHeader(
      msg("Connected apps"),
      msg("BaseHive writes its address and keys into the environment variables of your app and keeps them up to date."),
      list.length > 0 && add("primary"),
    ),
    list.length
      ? table(
          [msg("App"), msg("Status"), msg("Variables"), msg("Last sent"), ""],
          list.map((x) => {
            const b = iconButton("more", msg("{0} actions", x.name), () => menu(b, x));
            return h(
              "tr",
              {},
              h("td.single", {}, x.name, h("span.hint", {}, PLATFORMS[x.provider][0])),
              h(
                "td.telling",
                {},
                x.status === "ok" ? badge(msg("up to date"), "good") : badge(msg("needs attention"), "bad"),
                x.error && h("span.hint", {}, serverText(x.error)),
              ),
              h(
                "td",
                {},
                h(
                  "div.stack.tight",
                  {},
                  [...x.settings.names.url, ...x.settings.names.publishable, ...(x.settings.names.secret ?? [])].map(
                    (n) => h("code", {}, n),
                  ),
                ),
              ),
              h("td", {}, formatWhen(x.synced_at)),
              h("td", {}, h("div.row", {}, b)),
            );
          }),
        )
      : emptyState(
          "link",
          msg("No connected apps yet"),
          msg(
            "Connect an app on Vercel, Netlify, Coolify or Dokploy, and it gets everything it needs without copying keys by hand.",
          ),
          add("primary"),
        ),
    h(
      "div.notice.info",
      {},
      icon("info"),
      msg(
        "Every connection has its own keys. If you change the address of this server, connected apps follow within a minute.",
      ),
    ),
  ];
}
