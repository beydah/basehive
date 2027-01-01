// Project settings, "AI": the provider that turns texts into vectors, the tables that are filled, memory for app users, cost.
import { msg, serverText } from "./i18n.js";
import {
  h,
  q,
  icon,
  button,
  iconButton,
  field,
  textInput,
  checkbox,
  selectBox,
  dialog,
  confirmDialog,
  toast,
  emptyState,
  pageHeader,
  settingRow,
  table,
  badge,
  dayChart,
  flatten,
  formatNumber,
  formatWhen,
  later,
  switchButton,
  guide,
  docsPage,
} from "./core.js";
import { cardError, secretInput } from "./signin.js";

const MOST_COLUMNS = 5; // that one vector can be made from

export async function ai(c) {
  const saved = await c.api("/ai"),
    live = h("div.stack.wide-gap");
  let drawn = "";
  // the form above stays as it is while numbers and bars move on
  const draw = (s) => {
    const now = JSON.stringify(s);
    if (now !== drawn) live.replaceChildren(...flatten([state(c, s, load), tables(c, s, load), usage(s)]));
    drawn = now;
    if (s.provider && s.status.waiting > 0) again();
  };
  const load = async () => draw(await c.api("/ai")),
    again = later(c, 3, load);
  draw(saved);
  return [
    pageHeader(
      msg("AI"),
      msg("Turns texts into vectors, so that they are found by meaning: documents, the memory of agents, your tables."),
    ),
    provider(c, saved),
    live,
    appMemory(c, saved),
  ];
}

// ---- provider ----
const ABOUT = {
  "": [msg("Off"), msg("Search by words only. No text leaves the server.")],
  gemini: [null, msg("Texts are sent to Google.")],
  openai: [null, msg("Texts are sent to OpenAI.")],
  ollama: [null, msg("Runs next to BaseHive. Texts stay on your server.")],
  custom: [msg("Other address"), msg("Any service with the same interface as OpenAI.")],
};
// Where the key of a provider is made: [name, page, name of the page, steps]
const KEYS = {
  gemini: [
    "Google AI Studio",
    "https://aistudio.google.com/apikey",
    msg("Open API keys in Google AI Studio"),
    [
      msg("Sign in with a Google account and press “Create API key”."),
      msg("Copy the key and paste it here. The free tier is enough for a start."),
    ],
  ],
  openai: [
    "OpenAI",
    "https://platform.openai.com/api-keys",
    msg("Open API keys at OpenAI"),
    [
      msg("Create a key and copy it at once. It is shown only this one time."),
      msg("The account needs credit for the API; a subscription to ChatGPT does not count."),
    ],
  ],
  ollama: [
    "Ollama",
    docsPage("documents#with-a-model-on-your-own-server"),
    msg("How to start Ollama next to BaseHive"),
    [
      msg("Ollama needs its own container next to BaseHive and no key. The guide has the lines to copy."),
      msg("Then press “Test and save”. The first answer takes a few seconds, because the model is loaded."),
    ],
  ],
};
const hostOf = (url) => {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
};
function provider(c, saved) {
  const canEdit = c.can("settings"),
    { el, attempt } = cardError(),
    input = (o) => textInput({ class: "mono", disabled: !canEdit, oninput: () => explain(), ...o }),
    url = input({ type: "url" }),
    model = input(),
    dimensions = input({ inputmode: "numeric" }),
    daily = input({ inputmode: "numeric", value: saved.daily_tokens }),
    key = secretInput({ class: "mono", disabled: !canEdit }),
    privacy = h("div.notice", { role: "status" }),
    keyHint = h("p"),
    keyGuide = h("div.stack"),
    keyRow = settingRow(msg("API key"), null, key),
    guideRow = settingRow(msg("Where it comes from"), msg("What you need at the provider, step by step."), keyGuide),
    rows = h(
      "div",
      {},
      guideRow,
      keyRow,
      settingRow(msg("Address"), msg("Where the service answers; usually ends with /v1."), url),
      settingRow(msg("Model"), msg("The name of an embedding model."), model),
      settingRow(
        msg("Dimensions"),
        msg("Numbers per vector. Must match your columns: vector(768) needs 768."),
        dimensions,
      ),
      settingRow(msg("Most tokens per day"), msg("After that new texts wait until the next day."), daily),
    );
  keyRow.firstChild.append(keyHint);
  const go = h("span"),
    goHint = h("span.mute"),
    goButton = button(go, () => save(), "primary");
  let picked = "";
  // a saved key belongs to the address it was entered for
  const sameAddress = () =>
      picked === saved.provider && url.value.trim().replace(/\/+$/, "") === saved.url.replace(/\/+$/, ""),
    stays = () => saved.private_hosts.some((x) => x === hostOf(url.value) || x === hostOf(url.value).split(":")[0]);
  const explain = () => {
    const off = !picked,
      host = hostOf(url.value),
      inside = !off && stays(),
      kept = saved.has_key && sameAddress();
    rows.hidden = off;
    go.textContent = off ? msg("Save") : msg("Test and save");
    goHint.textContent = off ? "" : msg("Before saving, one short test text is sent.");
    goButton.disabled = off && !saved.provider;
    privacy.className = "notice " + (off || inside ? "good" : "");
    privacy.replaceChildren(
      icon(off || inside ? "shield" : "globe"),
      h(
        "span.long",
        {},
        off
          ? msg("No text leaves the server. Vectors that exist stay, new texts are found by words only.")
          : inside
            ? msg("{0} runs in your own network: the texts stay there.", host)
            : host
              ? msg(
                  "Documents, questions, the memory of agents and the columns below are sent to {0}. Check that you may pass these texts on.",
                  host,
                )
              : msg("The texts are sent to this address. Check that you may pass them on."),
      ),
    );
    key.placeholder = kept ? "••••••••" : "";
    keyHint.textContent = kept
      ? msg("Saved and never shown. Leave it empty to keep it.")
      : inside
        ? msg("Not needed for most services in your own network.")
        : msg("Encrypted on the server and never shown again.");
  };
  const pick = (id) => {
    picked = id;
    const x = id && id === saved.provider ? saved : (saved.presets.find((y) => y.id === id) ?? {});
    url.value = x.url ?? "";
    model.value = x.model ?? "";
    dimensions.value = x.dimensions ?? 768;
    const [name, page, open, steps] = KEYS[id] ?? [];
    guideRow.hidden = !steps || (id === saved.provider && saved.has_key); // nobody needs it again
    keyGuide.replaceChildren(
      ...(steps
        ? [guide(id === "ollama" ? msg("Start Ollama") : msg("Create the key at {0}", name), steps, page, open)]
        : []),
    );
    explain();
  };
  const cards = h(
    "div.option.dense",
    { role: "radiogroup", "aria-label": msg("Provider") },
    ["", ...saved.presets.map((x) => x.id)].map((id) =>
      h(
        "label",
        {},
        h("input", {
          type: "radio",
          name: "provider",
          value: id,
          checked: id === saved.provider,
          disabled: !canEdit,
          onchange: () => pick(id),
        }),
        h("b", {}, ABOUT[id]?.[0] ?? saved.presets.find((x) => x.id === id).name),
        h("span", {}, ABOUT[id]?.[1]),
      ),
    ),
  );
  pick(saved.provider);
  const save = () =>
    attempt(async () => {
      const again = saved.tables.reduce((a, t) => a + t.rows, 0),
        changed =
          saved.provider && (model.value.trim() !== saved.model || Number(dimensions.value) !== saved.dimensions);
      if (!picked) await c.api.post("/ai", { provider: "", app_memory: saved.app_memory }, "PUT");
      else {
        if (!key.value && !sameAddress() && saved.presets.find((x) => x.id === picked)?.key && picked !== "custom")
          throw new Error(msg("Enter the key of this provider."));
        if (
          changed &&
          again > 0 &&
          !(await confirmDialog(
            msg("Make all vectors again?"),
            msg(
              "Vectors of different models cannot be compared. {0} {0|text is|texts are} sent again and count towards the daily limit.",
              again,
            ),
            { primary: msg("Continue"), harmless: true },
          ))
        )
          return;
        const r = await c.api.post(
          "/ai",
          {
            provider: picked,
            url: url.value.trim(),
            model: model.value.trim(),
            dimensions: Number(dimensions.value),
            daily_tokens: Number(daily.value),
            app_memory: saved.app_memory,
            ...(key.value ? { key: key.value } : !sameAddress() && { key: "" }),
          },
          "PUT",
        );
        toast(
          r.queued
            ? msg("Saved. {0} {0|text gets|texts get} a new vector.", r.queued)
            : msg("The provider answered. Saved."),
        );
      }
      if (!picked) toast(msg("Saved"));
      c.reload();
    });
  return h(
    "section.stack",
    {},
    cards,
    privacy,
    h("div.settings-card", {}, rows, canEdit && h("div.card-foot.wrap", {}, goHint, h("span.push", {}, goButton))),
    el,
  );
}

// ---- what is waiting ----
function state(c, { provider: on, status: s }, load) {
  if (!on || (!s.waiting && !s.failed && !s.error)) return null;
  const retry =
    c.can("schema") &&
    (s.failed > 0 || s.error) &&
    h(
      "span.push",
      {},
      button(
        ["reload", msg("Try again now")],
        async () => {
          await c.api.post("/ai/retry");
          await load();
        },
        "small",
      ),
    );
  return h(
    "div.notice",
    { class: s.failed ? "bad" : s.error ? "" : "info", role: "status" },
    icon(s.failed || s.error ? "warning" : "clock"),
    h(
      "span.long",
      {},
      [
        s.waiting > 0 && msg("{0} {0|text waits|texts wait} for a vector.", s.waiting),
        s.failed > 0 && msg("{0} {0|text|texts} could not be turned into a vector.", s.failed),
        serverText(s.error),
      ]
        .filter(Boolean)
        .join(" "),
      s.retry_at && [" ", msg("Next try:"), " ", formatWhen(s.retry_at)],
    ),
    retry,
  );
}

// ---- tables ----
function tables(c, s, load) {
  const canEdit = c.can("schema"),
    run = (path, method = "POST", body) => c.api("/ai/tables" + path, { method, body });
  const add = async () => {
    const pick = selectBox(
        s.candidates.map((x, i) => [i, `${x.table}.${x.target}`, x.type]),
        0,
        () => fill(),
      ),
      boxes = h("div.stack.tight");
    let list = [];
    const fill = () => {
      list = s.candidates[pick.val].columns.map((name, i) => Object.assign(checkbox(name, i < 2), { name }));
      boxes.replaceChildren(...list);
    };
    fill();
    if (
      await dialog(
        msg("Fill a column automatically"),
        [
          h("p", {}, msg("Each new or changed row gets a vector made from the texts you pick.")),
          field(msg("Vector column"), pick),
          field(msg("Made from"), boxes),
        ],
        {
          primary: msg("Add"),
          save: () => {
            const columns = list.filter((x) => x.input.checked).map((x) => x.name);
            if (!columns.length) throw new Error(msg("Pick at least one column."));
            if (columns.length > MOST_COLUMNS) throw new Error(msg("Pick at most {0} columns.", MOST_COLUMNS));
            const { table: name, target } = s.candidates[pick.val];
            return run("", "POST", { table: name, columns, target });
          },
        },
      )
    ) {
      toast(msg("Added"));
      await load();
    }
  };
  const addButton =
    canEdit && s.candidates.length > 0 && button(["plus", msg("Add column")], add, s.tables.length ? "small" : "");
  return h(
    "section.stack.tight",
    {},
    h("div.row", {}, h("h2", {}, msg("Filled automatically")), s.tables.length > 0 && h("span.push", {}, addButton)),
    s.tables.length
      ? table(
          [msg("Column"), msg("Made from"), msg("Progress"), ""],
          s.tables.map((x) =>
            h(
              "tr",
              {},
              h("td", {}, h("span.mono", {}, `${x.table}.${x.target}`), h("span.hint.mono", {}, x.type)),
              h("td.mono.mute", {}, x.columns.join(", ")),
              h(
                "td",
                {},
                x.error && h("span.bad-text.long", {}, serverText(x.error)),
                !x.error &&
                  h(
                    "div.row.start",
                    {},
                    h("div.meter", {}, h("i", { style: { width: (x.rows ? (x.done / x.rows) * 100 : 0) + "%" } })),
                    h("span", {}, msg("{0} of {1}", formatNumber(x.done), formatNumber(x.rows))),
                    x.waiting > 0 && badge(msg("{0} waiting", x.waiting)),
                    x.failed > 0 && badge(msg("{0} failed", x.failed), "bad"),
                  ),
              ),
              h(
                "td",
                {},
                canEdit &&
                  h(
                    "div.row",
                    {},
                    iconButton("reload", msg("Make all vectors again"), async () => {
                      if (
                        await confirmDialog(
                          msg("Make all vectors again?"),
                          msg(
                            "{0} {0|text is|texts are} sent to the provider again and {0|counts|count} towards the daily limit.",
                            x.rows,
                          ),
                          { primary: msg("Continue"), harmless: true },
                        )
                      ) {
                        await run(`/${q(x.id)}/rebuild`);
                        await load();
                      }
                    }),
                    iconButton(
                      "bin",
                      msg("Stop filling"),
                      async () => {
                        if (
                          await confirmDialog(
                            msg("Stop filling this column?"),
                            msg("The vectors in {0} stay. New and changed rows get none.", `${x.table}.${x.target}`),
                            { primary: msg("Stop") },
                          )
                        ) {
                          await run("/" + q(x.id), "DELETE");
                          await load();
                        }
                      },
                      "danger",
                    ),
                  ),
              ),
            ),
          ),
          "stacked compact",
        )
      : emptyState(
          "sparkles",
          msg("No column is filled automatically"),
          s.candidates.length
            ? msg("Pick a vector column and the texts it is made from.")
            : msg("Set up “Documents”, or add a column of type vector(768) to one of your tables."),
          addButton,
        ),
  );
}

// ---- memory for the users of the app ----
function appMemory(c, saved) {
  const name = msg("Users of the app may keep a memory");
  return h(
    "div.settings-card",
    {},
    settingRow(
      name,
      msg(
        "Signed-in users can then call remember, recall and forget, each for themselves. Your own server can always do it with the secret key.",
      ),
      switchButton(
        name,
        saved.app_memory,
        async (on) => {
          const { provider, url, model, dimensions, daily_tokens } = await c.api("/ai");
          await c.api.post("/ai", { provider, url, model, dimensions, daily_tokens, app_memory: on }, "PUT");
          saved.app_memory = on;
          toast(msg("Saved"));
        },
        { disabled: !c.can("settings") },
      ),
    ),
  );
}

// ---- cost ----
function usage(s) {
  const values = Object.fromEntries(s.usage.map((x) => [x.day, x.tokens])),
    today = s.usage.find((x) => x.day === new Date().toISOString().slice(0, 10)),
    tokens = (n) => msg("{0} {1|token|tokens}", formatNumber(n), n);
  if (!s.provider && !s.usage.length) return null;
  return h(
    "section.stack.tight",
    {},
    h("h2", {}, msg("Use")),
    h(
      "div.card.stack",
      {},
      h(
        "div.row",
        {},
        h("strong", {}, tokens(today?.tokens ?? 0)),
        h(
          "span.mute",
          {},
          msg("today, of at most {0}", formatNumber(s.daily_tokens)),
          " · ",
          msg("{0} {0|request|requests}", today?.requests ?? 0),
        ),
      ),
      dayChart(values, 14, tokens),
    ),
  );
}
