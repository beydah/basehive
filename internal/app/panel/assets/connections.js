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
  guide,
  originOf,
} from "./core.js";
import { secretInput } from "./signin.js";

// name; own: hosted by people themselves; page, open: where the token is made; steps to it
const PLATFORMS = {
  vercel: {
    name: "Vercel",
    page: () => "https://vercel.com/account/tokens",
    open: msg("Open tokens in Vercel"),
    steps: [
      msg("Give the token a name, and as “Scope” choose the team that owns the app."),
      msg("Choose how long it is valid. After that BaseHive can no longer send new values."),
      msg("Press “Create” and copy the token at once. It is shown only this one time."),
    ],
  },
  netlify: {
    name: "Netlify",
    page: () => "https://app.netlify.com/user/applications#personal-access-tokens",
    open: msg("Open tokens in Netlify"),
    steps: [
      msg("Press “New access token” and give it a name."),
      msg("Choose how long it is valid. After that BaseHive can no longer send new values."),
      msg("Press “Generate token” and copy it at once. It is shown only this one time."),
    ],
  },
  coolify: {
    name: "Coolify",
    own: true,
    page: (o) => o + "/security/api-tokens",
    open: msg("Open API tokens in Coolify"),
    steps: [
      msg("Under Keys & Tokens > API Tokens press “New Token”."),
      msg("Description: any name. Expires in: “Never”, or BaseHive can send no new values after that day."),
      msg("Permissions: choose “read”, “write” and “deploy”."),
      msg("Press “Create Token” and copy the key at once. Coolify shows it only this one time."),
      msg("The API has to be on, and if “Allowed IPs” is filled in, contain this server: Settings > Advanced."),
    ],
  },
  dokploy: {
    name: "Dokploy",
    own: true,
    page: (o) => o + "/dashboard/settings/profile",
    open: msg("Open your profile in Dokploy"),
    steps: [
      msg("Click your name at the bottom of the menu, then “Profile”, and create a key under “API keys”."),
      msg("It needs full access, or the right to read, change and deploy the app."),
      msg("Copy the key at once. It is shown only this one time."),
    ],
  },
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
  const where = h("div"),
    address = textInput({
      class: "mono",
      placeholder: "https://coolify.example.com",
      onchange: () => {
        address.value = originOf(address.value);
        pick();
      },
    }),
    addressField = field(msg("Address"), address, " "),
    token = secretInput(),
    platform = segmented(
      Object.entries(PLATFORMS).map(([v, x]) => [v, x.name]),
      "vercel",
      () => pick(),
      { "aria-label": msg("Platform") },
    ),
    pick = () => {
      const x = PLATFORMS[platform.val],
        page = x.page(x.own ? originOf(address.value) : "");
      addressField.hidden = !x.own;
      address.placeholder = `https://${platform.val}.example.com`;
      addressField.querySelector(".hint").textContent = msg(
        "Copy it from the browser while you have {0} open.",
        x.name,
      );
      where.replaceChildren(
        guide(msg("Create the token in {0}", x.name), x.steps, /^https?:/.test(page) && page, x.open),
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
        where,
        field(msg("Access token"), token, msg("Stored encrypted, to send new values later.")),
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
      "",
      undefined,
      { empty: msg("Pick an app") },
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
      msg("Connect an app on {0}", PLATFORMS[platform.val].name),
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
          if (!app.val) throw new Error(msg("Pick an app first."));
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
              h("td.single", {}, x.name, h("span.hint", {}, PLATFORMS[x.provider].name)),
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
