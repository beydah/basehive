// Shared pieces: DOM helper (text always goes through textContent), API calls, dialogs, menus, selects, toasts, formatting.
import { msg, locale, serverText } from "./i18n.js";
import { icon } from "./icons.js";
export { icon, svg } from "./icons.js";

export function h(tag, props, ...kids) {
  const [name, ...cls] = tag.split("."),
    e = document.createElement(name || "div");
  if (cls.length) e.className = cls.join(" ");
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (k === "class") e.className += " " + v;
    else if (k === "style")
      for (const [a, b] of Object.entries(v)) e.style.setProperty(a, b); // CSSOM: the CSP does not allow inline styles
    else if (k === "value" || k === "checked" || k === "disabled" || k === "hidden") e[k] = v;
    else e.setAttribute(k, v === true ? "" : v);
  }
  e.append(...flatten(kids));
  return e;
}
export const flatten = (x) => [x].flat(9).filter((y) => y !== null && y !== undefined && y !== false && y !== "");
export const $ = (pick, r = document) => r.querySelector(pick);
export const q = encodeURIComponent;
export const logoUrl = new URL("./logo.svg", import.meta.url).href;
/** True if the person asked the system for less motion. */
export const calm = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
export const quoteIdent = (x) =>
  /^[a-z_][a-z0-9_]*$/.test(x) && !RESERVED.has(x) ? x : `"${String(x).replaceAll('"', '""')}"`;
const RESERVED = new Set(
  "all analyse analyze and any array as asc asymmetric both case cast check collate column constraint create current_date current_role current_time current_timestamp current_user default deferrable desc distinct do else end except false fetch for foreign from grant group having in initially intersect into lateral leading limit localtime localtimestamp not null offset on only or order placing primary references returning select session_user some symmetric table then to trailing true union unique user using variadic when where window with".split(
    " ",
  ),
);
export const sqlLiteral = (x) => `'${String(x).replaceAll("'", "''")}'`;
/** Folds accents and case so that search does not care about "é/e" or the Turkish dotless i. */
export const fold = (x) =>
  String(x ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replaceAll("ı", "i");

// ---- requests ----
export class ApiError extends Error {
  constructor(m, d, g) {
    super(m);
    this.status = d;
    this.body = g;
  }
}
let sessionEnded = () => {};
export const onSessionEnd = (f) => {
  sessionEnded = f;
};
/** Keeps big integers and decimals exact: a number JS cannot hold stays text. */
export const parseJson = (t) =>
  JSON.parse(t, (_, v, c) => (typeof v === "number" && c?.source && String(v) !== c.source ? c.source : v));
export async function api(path, { method = "GET", body, headers = {}, raw, signal } = {}) {
  let r;
  const file = body instanceof Blob;
  try {
    r = await fetch("/admin/v1" + path, {
      method,
      signal: signal,
      headers: {
        "x-basehive": "1",
        ...(body !== undefined && !file ? { "content-type": "application/json" } : {}),
        ...headers,
      },
      body: body === undefined || file ? body : JSON.stringify(body),
    });
  } catch (e) {
    if (e.name === "AbortError") throw e;
    throw new ApiError(msg("Could not reach the server. Check your connection."), 0);
  }
  if (raw && r.ok) return r;
  const t = r.status === 204 ? "" : await r.text();
  let g = null;
  try {
    g = t ? parseJson(t) : null;
  } catch {
    g = r.ok ? t : null;
  }
  if (r.status === 401 && !/^\/(login|invite)/.test(path)) sessionEnded();
  if (!r.ok) throw new ApiError(serverText(g?.message) ?? msg("Error {0}", r.status), r.status, g);
  return g;
}
export const post = (path, body, method = "POST") => api(path, { method, body });
/** The API of one project: paths are relative to the project. */
export const projectApi = (ref) => {
  const o = `/projects/${q(ref)}`;
  const a = (path, x) => api(o + path, x);
  a.post = (path, body, method = "POST") => api(o + path, { method, body });
  a.address = (path) => "/admin/v1" + o + path;
  return a;
};

// ---- toasts ----
export function toast(m, bad) {
  const k = $("#toasts"),
    d = h(
      "div",
      { class: bad ? "bad" : "" },
      icon(bad ? "warning" : "check"),
      h("span", {}, m),
      h(
        "button.glyph",
        {
          type: "button",
          "aria-label": msg("Close"),
          onclick: () => drop(),
        },
        icon("cross", 14),
      ),
    );
  const drop = () => {
    d.remove();
    if (!k.children.length && k.matches(":popover-open")) k.hidePopover();
  };
  if (k.showPopover) {
    k.popover = "manual";
    if (k.matches(":popover-open")) k.hidePopover();
  } // stay above an open dialog
  k.append(d);
  while (k.children.length > 4) k.firstChild.remove();
  k.showPopover?.();
  setTimeout(drop, bad ? 9000 : 3500);
}
// Short wording for common Postgres errors; the original text follows
const PG = {
  23505: msg("This value already exists"),
  23503: msg("The linked row does not exist, or other rows depend on this one"),
  23502: msg("A required field is empty"),
  23514: msg("The value breaks a rule"),
  "22P02": msg("The value does not fit this type"),
  22007: msg("The date format was not understood"),
  22008: msg("The date is not valid"),
  22003: msg("The number does not fit this type"),
  "42P07": msg("A table or index with this name already exists"),
  42701: msg("A column with this name already exists"),
  42710: msg("An object with this name already exists"),
  42723: msg("This function already exists"),
  "42P01": msg("There is no such table"),
  42703: msg("There is no such column"),
  42883: msg("There is no such function, or the argument types do not match"),
  42704: msg("There is no such type or object"),
  42804: msg("The types do not match"),
  42601: msg("SQL syntax error"),
  "2BP01": msg("Other objects depend on this one"),
  42501: msg("You do not have permission for this"),
  57014: msg("The query took too long and was stopped"),
  "55P03": msg("The table is being used by another operation"),
  "40P01": msg("Two operations were waiting for each other, try again"),
  25006: msg("Queries that change data do not run in read-only mode"),
  "57P01": msg("The connection was lost, try again"),
  "42P16": msg("This table definition is not valid"),
  42830: msg("The referenced column must be unique"),
  "0A000": msg("This is not supported"),
};
/** For data errors names the column and value; for structure errors keeps the sentence from Postgres. */
export function errorText(e) {
  const g = e.body ?? {},
    m = e.message ?? "",
    t = PG[g.code],
    name = m.match(/"([^"]+)"/)?.[1];
  if (!t) return [m, g.detail ?? g.details, g.hint].filter(Boolean).join(" · ");
  const match = (g.detail ?? g.details ?? "").match(/\(([^)]+)\)=\((.*?)\)/);
  if (g.code === "23502") return `${t}: ${m.match(/column "([^"]+)"/)?.[1] ?? name ?? ""}`;
  if (g.code === "22P02") {
    const x = m.match(/(?:type|enum) ([\w ]+): "(.*)"$/);
    return x ? msg("“{0}” does not fit the type {1}", x[2], x[1]) : t;
  }
  if (/^23|^22/.test(g.code)) return match ? `${t}: ${match[1]} = ${match[2]}` : name ? `${t}: ${name}` : t;
  return [name ? `${t}: ${name}` : t, g.hint].filter(Boolean).join(" · ");
}
export const showError = (e) => {
  console.error(e);
  toast(errorText(e), true);
};

// ---- buttons and fields ----
/** Button that runs a job and locks while it runs. label: text or [icon, text]. */
let lastButton; // last pressed button: does not spin while its dialog is open
export function button(name, run, cls = "", extra = {}) {
  const b = h(
    "button.btn",
    {
      type: "button",
      class: cls,
      ...extra,
      onclick: async (e) => {
        if (b.getAttribute("aria-busy")) return;
        b.setAttribute("aria-busy", "true");
        lastButton = b;
        try {
          await run(b, e);
        } catch (x) {
          if (x.name !== "AbortError") showError(x);
        } finally {
          b.removeAttribute("aria-busy");
        }
      },
    },
    Array.isArray(name) ? [icon(name[0], 15), h("span", {}, name[1])] : name,
  );
  return b;
}
export const iconButton = (glyph, name, run, cls = "", extra = {}) => {
  const b = button("", run, "glyph " + cls, {
    "aria-label": name,
    title: name,
    ...extra,
  });
  b.append(icon(glyph));
  return b;
};
export const linkButton = (name, href, cls = "", extra = {}) =>
  h("a.btn", { href, class: cls, ...extra }, Array.isArray(name) ? [icon(name[0], 15), h("span", {}, name[1])] : name);
/** Page of the documentation, such as "updates" or "sign-in#limits". */
export const docsPage = (page) => {
  const [name, part] = page.split("#");
  return `https://beydah.github.io/basehive/docs/${name}.html${part ? "#" + part : ""}`;
};
/** Numbered steps; each is a text or a list of parts. */
export const stepList = (steps) =>
  h(
    "ol.steps",
    {},
    steps.map((x, i) => h("li", {}, h("span.mono.mute", { "aria-hidden": "true" }, i + 1), h("span", {}, x))),
  );
/** What has to be done at another service: the steps, and a button to the page where they begin. Folded once it is done. */
export const guide = (title, steps, page, open, folded) => {
  const parts = [
    stepList(steps),
    page && linkButton(["globe", open], page, "small", { target: "_blank", rel: "noreferrer" }),
  ];
  return folded
    ? h("details.guide", {}, h("summary", {}, title), h("div", {}, parts))
    : h("div.guide", {}, h("h3", {}, title), parts);
};
/** Address of a panel from whatever was pasted: people copy it from the browser, with the path of a page. */
export const originOf = (text) => {
  const t = text.trim();
  if (!t) return "";
  try {
    return new URL(/^https?:\/\//i.test(t) ? t : "https://" + t).origin;
  } catch {
    return t;
  }
};
export async function copyText(m, what = msg("Copied")) {
  try {
    await navigator.clipboard.writeText(m);
    toast(what);
  } catch {
    toast(msg("Could not copy; select the text by hand"), true);
  }
}
export const codeBlock = (m, lang) =>
  h(
    "div.code-field",
    {},
    h("pre.code", { tabindex: 0, class: lang === "text" ? "wrap" : "" }, lang === "sql" ? highlight(m) : m),
    iconButton("copy", msg("Copy"), () => copyText(typeof m === "string" ? m : m.textContent)),
  );

let lastId = 0;
export const uid = () => "x" + ++lastId;
export function field(name, entry, hint) {
  const id = uid(),
    target = entry.button ?? (entry.matches?.("input,textarea,button") ? entry : null);
  if (target) target.id = id;
  if (entry.button) target.setAttribute("aria-labelledby", `${id}l ${id}`);
  const hintEl = hint && h("span.hint", { id: id + "i" }, hint);
  if (hintEl && target) target.setAttribute("aria-describedby", id + "i");
  if (!target) entry.setAttribute?.("aria-label", name);
  return h(
    "div.field",
    {},
    target ? h("label", { for: id, id: id + "l" }, name) : h("span.name", {}, name),
    entry,
    hintEl,
  );
}
export const textInput = (o = {}) => h("input.input", { type: "text", autocomplete: "off", ...o });
export const textArea = (o = {}) => {
  const e = h("textarea.input", {
    spellcheck: "false",
    ...o,
    value: undefined,
  });
  e.value = o.value ?? "";
  return e;
};
export function checkbox(name, on, hint, onChange) {
  const i = h("input", {
    type: "checkbox",
    checked: !!on,
    onchange: () => onChange?.(i.checked),
  });
  return Object.assign(h("label.check", {}, i, h("span", {}, name, hint && h("span.hint", {}, hint))), { input: i });
}
/** Toggle switch: goes back to the old state if the action fails. */
export function switchButton(name, on, run, extra = {}) {
  const b = h("button.switch", {
    type: "button",
    role: "switch",
    "aria-checked": String(!!on),
    "aria-label": name,
    ...extra,
    onclick: async () => {
      if (b.getAttribute("aria-busy")) return;
      const next = b.getAttribute("aria-checked") !== "true";
      b.setAttribute("aria-busy", "true");
      try {
        if ((await run(next)) !== false) b.setAttribute("aria-checked", String(next));
      } catch (e) {
        showError(e);
      } finally {
        b.removeAttribute("aria-busy");
      }
    },
  });
  return b;
}
/** Up to five options: a group of buttons, all visible. */
export function segmented(choices, value, onChange = () => {}, extra = {}) {
  const g = h("div.segmented", { role: "radiogroup", ...extra });
  const pick = (v, notice) => {
    g.val = v;
    for (const b of g.children) {
      const a = b.dataset.v === String(v);
      b.setAttribute("aria-checked", a);
      b.tabIndex = a ? 0 : -1;
    }
    if (notice) onChange(v);
  };
  for (const [v, l] of choices)
    g.append(
      h(
        "button",
        {
          type: "button",
          role: "radio",
          "data-v": v,
          onclick: () => pick(v, true),
        },
        l,
      ),
    );
  g.addEventListener("keydown", (e) => {
    const y = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!y) return;
    e.preventDefault();
    const n = (choices.findIndex((x) => String(x[0]) === String(g.val)) + y + choices.length) % choices.length;
    pick(choices[n][0], true);
    g.children[n].focus();
  });
  pick(value ?? choices[0][0]);
  g.pick = pick;
  return g;
}

function place(box, target, fromRight) {
  const r = target.getBoundingClientRect();
  box.style.minWidth = Math.max(r.width, 140) + "px";
  const y = box.offsetHeight,
    w = box.offsetWidth;
  box.style.left = Math.max(8, Math.min(fromRight ? r.right - w : r.left, innerWidth - w - 8)) + "px";
  box.style.top =
    Math.max(
      8,
      r.bottom + y + 12 > innerHeight && r.top > y ? r.top - y - 4 : Math.min(r.bottom + 4, innerHeight - y - 8),
    ) + "px";
}
/** Drop-down menu. items: {label, icon, run, href, cls, shortHint, selected, disabled, reason} | "-" | {title} */
export function openMenu(target, items, { fromRight } = {}) {
  const m = h("div.menu", { role: "menu", popover: "auto" }),
    l = [];
  for (const o of items.filter(Boolean)) {
    if (o === "-") {
      m.append(h("hr"));
      continue;
    }
    if (o.title) {
      m.append(h("div.menu-title", { class: o.asIs ? "as-is" : "" }, o.title));
      continue;
    }
    const inner = [
      o.icon && icon(o.icon, 15),
      h("span.truncate", {}, o.label),
      o.selected && icon("check", 14, "push"),
      o.shortHint && h("kbd", {}, o.shortHint),
    ];
    const b = o.href
      ? h(
          "a",
          {
            role: "menuitem",
            href: o.href,
            tabindex: -1,
            class: o.cls ?? "",
            onclick: () => m.hidePopover(),
          },
          inner,
        )
      : h(
          "button",
          {
            type: "button",
            role: "menuitem",
            tabindex: -1,
            class: o.cls ?? "",
            disabled: !!o.disabled,
            title: o.reason ?? null,
            onclick: async () => {
              m.hidePopover();
              try {
                await o.run();
              } catch (e) {
                showError(e);
              }
            },
          },
          inner,
        );
    m.append(b);
    if (!o.disabled) l.push(b);
  }
  m.addEventListener("keydown", (e) => {
    const i = l.indexOf(document.activeElement),
      y = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (y) {
      e.preventDefault();
      l[(i + y + l.length) % l.length]?.focus();
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      l.at(e.key === "Home" ? 0 : -1)?.focus();
    } else if (e.key === "Tab") m.hidePopover();
    else if (e.key.length === 1) {
      const k = fold(e.key),
        b = [...l.slice(i + 1), ...l].find((x) => fold(x.textContent).startsWith(k));
      b?.focus();
    }
  });
  m.addEventListener("toggle", (e) => {
    if (e.newState === "closed") {
      target.setAttribute?.("aria-expanded", "false");
      m.remove();
    }
  });
  (target.closest?.("dialog") ?? document.body).append(m);
  m.showPopover();
  target.setAttribute?.("aria-expanded", "true");
  place(m, target, fromRight);
  l[0]?.focus({ preventScroll: true });
  return m;
}
export const menuButton = (name, items, cls = "", extra = {}) => {
  const b = h(
    "button.btn",
    {
      type: "button",
      class: cls,
      "aria-haspopup": "menu",
      "aria-expanded": "false",
      ...extra,
      onclick: () =>
        openMenu(b, typeof items === "function" ? items() : items, {
          fromRight: extra.fromRight,
        }),
    },
    Array.isArray(name) ? [icon(name[0], 15), name[1] && h("span", {}, name[1])] : name,
    name[1] && Array.isArray(name) && icon("down", 13, "caret"),
  );
  return b;
};

/** Many options: a list that is filtered by typing and works with the keyboard. choices: [value, label, description?] */
export function selectBox(choices, value, onChange = () => {}, extra = {}) {
  let over = 0,
    view = choices;
  const searchField =
    choices.length > 9 &&
    h("input.input", {
      type: "text",
      placeholder: msg("Search"),
      "aria-label": msg("Search the list"),
      autocomplete: "off",
    });
  const b = h("button.btn.has-caret", {
      type: "button",
      "aria-haspopup": "listbox",
      "aria-expanded": "false",
      ...extra,
    }),
    ul = h("ul", { role: "listbox" }),
    l = h("div.list", { popover: "auto" }, searchField, ul);
  const write = () =>
    b.replaceChildren(
      h("span.truncate", {}, choices.find((x) => x[0] === b.val)?.[1] ?? extra.empty ?? msg("Pick")),
      icon("picker", 13, "caret"),
    );
  const paint = () => {
    [...ul.children].forEach((x, i) => x.classList.toggle("over", i === over));
    ul.children[over]?.scrollIntoView({ block: "nearest" });
  };
  const close = () => {
    l.hidePopover();
    b.focus();
  };
  const pick = (i) => {
    if (!view[i]) return;
    b.val = view[i][0];
    write();
    close();
    onChange(b.val);
  };
  const fill = () => {
    ul.replaceChildren(
      ...view.map(([v, name, open], i) =>
        h(
          "li",
          {
            role: "option",
            "aria-selected": String(v === b.val),
            onclick: () => pick(i),
            onpointermove: () => {
              if (over !== i) {
                over = i;
                paint();
              }
            },
          },
          h("span", {}, name, open && h("small", {}, open)),
          v === b.val && icon("check", 14, "push"),
        ),
      ),
    );
    paint();
  };
  const open = () => {
    view = choices;
    over = Math.max(
      0,
      view.findIndex((x) => x[0] === b.val),
    );
    if (searchField) searchField.value = "";
    (b.closest("dialog") ?? document.body).append(l);
    fill();
    l.showPopover();
    place(l, b);
    paint();
    searchField?.focus?.();
  };
  if (searchField)
    searchField.addEventListener("input", () => {
      const k = fold(searchField.value);
      view = choices.filter((x) => fold(x[1] + " " + (x[2] ?? "")).includes(k));
      over = 0;
      fill();
    });
  l.addEventListener("toggle", (e) => {
    b.setAttribute("aria-expanded", String(e.newState === "open"));
    if (e.newState === "closed") l.remove();
  });
  const isOpen = () => l.isConnected && l.matches(":popover-open");
  b.addEventListener("click", () => (isOpen() ? l.hidePopover() : open()));
  const onKey = (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!isOpen()) return open();
      over = (over + (e.key === "ArrowDown" ? 1 : -1) + view.length) % view.length;
      paint();
    } else if (e.key === "Enter" && isOpen()) {
      e.preventDefault();
      pick(over);
    } else if (e.key === "Escape" && isOpen()) {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.target === b && e.key.length === 1 && e.key !== " " && !e.ctrlKey && !e.metaKey) {
      if (!isOpen()) open();
      const i = view.findIndex((x) => fold(x[1]).startsWith(fold(e.key)));
      if (i >= 0 && !searchField) {
        over = i;
        paint();
      }
    }
  };
  b.addEventListener("keydown", onKey);
  l.addEventListener("keydown", onKey);
  b.val = value ?? choices[0]?.[0];
  write();
  b.button = b;
  b.setValue = (v) => {
    b.val = v;
    write();
  };
  return b;
}

// ---- dialogs ----
// ---- fields that need attention ----
class FieldsMarked extends Error {}
function markField(entry, text) {
  const box = entry.closest(".field") ?? entry.parentElement,
    note = h("span.field-error", { id: uid() }, text);
  box.querySelector(".field-error")?.remove();
  box.append(note);
  entry.setAttribute("aria-invalid", "true");
  entry.setAttribute("aria-errormessage", note.id);
  const clear = () => {
    note.remove();
    entry.removeAttribute("aria-invalid");
    entry.removeAttribute("aria-errormessage");
    for (const x of ["input", "click"]) box.removeEventListener(x, clear);
  };
  for (const x of ["input", "click"]) box.addEventListener(x, clear);
}
/** Marks every [entry, text] and goes to the first one; the save of a dialog stops without another message. */
export function requireFields(list) {
  if (!list.length) return;
  for (const x of list) markField(...x);
  list[0][0].focus({ preventScroll: true });
  list[0][0].closest(".field")?.scrollIntoView({ block: "center" });
  throw new FieldsMarked();
}
/** The checks of the browser (required, email, ...), but in our design and in the language of the panel. */
const checkEntries = (form) =>
  requireFields(
    [...form.elements]
      .filter((x) => x.willValidate && !x.checkValidity() && x.offsetParent)
      .map((x) => [
        x,
        x.validity.valueMissing
          ? msg("Fill in this field")
          : x.validity.typeMismatch && x.type === "email"
            ? msg("Enter an email address")
            : x.validationMessage,
      ]),
  );
/** Dialog: stays open if save throws. cls: "wide", "drawer" (long forms: asks before it throws typed text away). */
export function dialog(
  title,
  body,
  { primary: main = msg("Save"), save, cls = "", danger, alt: sub, cancelText: cancelLabel, fixed } = {},
) {
  return new Promise((resolve) => {
    const id = uid(),
      error = h("div.notice.bad", { role: "alert", hidden: true }),
      earlier = document.activeElement,
      busy = lastButton?.getAttribute("aria-busy") && lastButton;
    if (busy) busy.removeAttribute("aria-busy"); // the button behind the dialog stops spinning
    const close = (v) => {
      if (!d.isConnected) return;
      d.close();
      d.remove();
      if (busy && v) busy.setAttribute("aria-busy", "true");
      if (earlier?.isConnected) earlier.focus?.();
      resolve(v);
    };
    let typed = false;
    const cancel = async () => {
      if (
        typed &&
        save &&
        cls.includes("drawer") &&
        !(await confirmDialog(msg("Discard your input?"), msg("What you typed in this form will be lost."), {
          primary: msg("Discard"),
        }))
      )
        return;
      close(null);
    };
    const submit = save && h("button.btn.primary", { type: "submit", class: danger ? "danger" : "" }, main);
    const f = h(
      "form",
      {
        method: "dialog",
        novalidate: true,
        oninput: () => (typed = true),
        onsubmit: async (e) => {
          e.preventDefault();
          if (!save || submit.getAttribute("aria-busy")) return;
          submit.setAttribute("aria-busy", "true");
          error.hidden = true;
          try {
            checkEntries(f);
            const v = await save();
            if (v !== false) close(v ?? true);
          } catch (x) {
            if (x instanceof FieldsMarked) return;
            error.textContent = errorText(x);
            error.hidden = false;
            error.scrollIntoView({ block: "nearest" });
          } finally {
            submit.removeAttribute("aria-busy");
          }
        },
      },
      h(
        "div.dialog-head",
        {},
        h("h2", { id }, title),
        !fixed &&
          h(
            "button.btn.glyph",
            {
              type: "button",
              "aria-label": msg("Close"),
              onclick: cancel,
            },
            icon("cross"),
          ),
      ),
      h("div.dialog-body", {}, flatten(body), error),
      (save || sub || fixed) &&
        h(
          "div.dialog-foot",
          {},
          sub,
          h(
            "span.push.row",
            {},
            (!fixed || cancelLabel) &&
              h(
                "button.btn",
                { type: "button", onclick: cancel },
                cancelLabel ?? (save ? msg("Cancel") : msg("Close")),
              ),
            submit,
          ),
        ),
    );
    const d = h(
      "dialog",
      {
        class: cls,
        "aria-labelledby": id,
        oncancel: (e) => {
          if (e.target !== d) return;
          e.preventDefault();
          if (!fixed) cancel();
        },
        onkeydown: (e) => {
          if (fixed && e.key === "Escape") e.preventDefault();
        },
      },
      f,
    );
    d.dismiss = close;
    f.dismiss = close;
    document.body.append(d);
    d.showModal();
    (
      f.querySelector("[autofocus]") ??
      f.querySelector(".dialog-body input:not([type=checkbox]):not([disabled]), .dialog-body textarea") ??
      submit
    )?.focus();
  });
}
/** Warns when a name would need quotes in SQL and suggests a better one. */
export function nameHint(g) {
  const p = h("p.hint.name-hint", { hidden: true }),
    check = () => {
      const v = g.value.trim(),
        o = fold(v)
          .replace(/[^a-z0-9_]+/g, "_")
          .replace(/^_+|_+$/g, "")
          .replace(/^(\d)/, "_$1");
      p.hidden = !v || /^[a-z_][a-z0-9_]*$/.test(v) || !o;
      if (!p.hidden)
        p.replaceChildren(
          msg("Needs quotes in SQL and the API. "),
          h(
            "button.rel",
            {
              type: "button",
              onclick: () => {
                g.value = o;
                g.dispatchEvent(new Event("input", { bubbles: true }));
                g.focus();
              },
            },
            msg("Use {0}", o),
          ),
        );
    };
  g.addEventListener("input", check);
  return p;
}
/** Confirmation for things that cannot be undone; with confirmText the user has to type it. */
export function confirmDialog(
  title,
  description,
  { primary: main = msg("Delete"), confirmText: phrase, harmless } = {},
) {
  const g = phrase && textInput({ placeholder: phrase, class: "mono" });
  return dialog(title, [h("p", {}, description), g && field(msg("Type “{0}” to confirm", phrase), g)], {
    primary: main,
    danger: !harmless,
    save: () => {
      if (phrase && g.value.trim() !== phrase) throw new Error(msg("The name you typed does not match."));
      return true;
    },
  });
}

// ---- formatting ----
export const formatDate = (t) =>
  t
    ? new Date(t).toLocaleString(locale, {
        dateStyle: "medium",
        timeStyle: "short",
      })
    : "–";
const relative = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
export function timeAgo(t) {
  if (!t) return "–";
  const seconds = (new Date(t) - Date.now()) / 1000,
    a = Math.abs(seconds);
  const [n, b] =
    a < 60
      ? [seconds, "second"]
      : a < 3600
        ? [seconds / 60, "minute"]
        : a < 86400
          ? [seconds / 3600, "hour"]
          : [seconds / 86400, "day"];
  return a > 30 * 86400 ? formatDate(t) : relative.format(Math.round(n), b);
}
export const formatWhen = (t) => h("time", { datetime: t ?? "", title: formatDate(t) }, timeAgo(t));
export const rowCount = (t) => (t.rows_about ? "~" : "") + compactNumber(t.rows); // ~: Postgres estimate for a large table
export const formatNumber = (n) => Number(n ?? 0).toLocaleString(locale);
export const compactNumber = (n) =>
  Number(n ?? 0).toLocaleString(locale, {
    notation: Number(n) >= 10000 ? "compact" : "standard",
    maximumFractionDigits: 1,
  });
export function formatBytes(n) {
  n = Number(n ?? 0);
  const b = [msg("bytes"), "KB", "MB", "GB"];
  let i = 0;
  while (n >= 1000 && i < 3) {
    n /= 1024;
    i++;
  }
  return n.toLocaleString(locale, { maximumFractionDigits: i && n < 100 ? 1 : 0 }) + " " + b[i];
}
export function formatDuration(seconds) {
  const g = Math.floor(seconds / 86400),
    hours = Math.floor((seconds % 86400) / 3600),
    d = Math.floor((seconds % 3600) / 60);
  return g
    ? msg("{0} d {1} h", g, hours)
    : hours
      ? msg("{0} h {1} min", hours, d)
      : d
        ? msg("{0} min", d)
        : msg("{0} s", Math.round(seconds));
}

// ---- page parts ----
export const badge = (m, cls = "") => h("span.badge", { class: cls }, m);
export const liveBadge = () =>
  h(
    "span.badge.warn.large",
    { title: msg("Marked as a live project: dangerous actions ask for its name first") },
    msg("LIVE"),
  );
export const emptyState = (glyph, title, m, ...extra) =>
  h(
    "div.pad",
    {},
    h("span.notice-icon", {}, icon(glyph, 22)),
    h("h2", {}, title),
    m && h("p", {}, m),
    extra.length > 0 && h("div.row", {}, extra),
  );
export const pageHeader = (b, description, ...extra) =>
  h(
    "header.page-head",
    {},
    h("div", {}, h("h1", {}, b), description && h("p", {}, description)),
    h("div.row", {}, extra),
  );
/** Links between the parts of one page: [key, name, address, count?] */
export const tabs = (list, current) =>
  h(
    "nav.tabs",
    {},
    list.map(([key, name, href, n]) =>
      h(
        "a",
        { href, "aria-current": key === current ? "page" : null },
        name,
        n !== undefined && h("span.mute", {}, ` ${n}`),
      ),
    ),
  );
export const table = (headers, rows, cls = "") =>
  h(
    "div.card.filled",
    {},
    h(
      "div.scroll-x",
      {},
      h(
        "table",
        { class: cls },
        h(
          "thead",
          {},
          h(
            "tr",
            {},
            headers.map((b) => h("th", { scope: "col" }, b || h("span.sr-only", {}, msg("Action")))),
          ),
        ),
        h("tbody", {}, rows),
      ),
    ),
  );
export const loadingState = () =>
  h("div.loading", { role: "status" }, h("span.sr-only", {}, msg("Loading")), h("i"), h("i"), h("i"));
/** Counts up to the number when a page opens; format writes it. */
export function countUp(value, format = formatNumber) {
  const e = h("span", {}, format(value)),
    n = Number(value);
  if (!(n > 0) || calm() || document.hidden) return e;
  const start = performance.now(),
    step = (now) => {
      const t = Math.min(1, (now - start) / 600);
      e.textContent = format(t === 1 ? value : Math.round(n * (1 - (1 - t) ** 3)));
      if (t < 1 && e.isConnected) requestAnimationFrame(step);
    };
  requestAnimationFrame(step);
  return e;
}
/** Gives a function that runs job some seconds later, unless the page was left. Pages that show progress reload with it. */
export function later(ctx, seconds, job) {
  let timer;
  const start = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!ctx.isCurrent()) return;
      if (document.hidden) start();
      else job().catch(start);
    }, seconds * 1000);
  };
  ctx.cleanup(() => clearTimeout(timer));
  return start;
}
/** Thin bars, one per day, the last one is today. values: day (2027-01-31) -> number; text(n) names a number. */
export function dayChart(values, days, text) {
  const all = Array.from({ length: days }, (_, i) => {
      const t = new Date();
      t.setUTCDate(t.getUTCDate() - (days - 1 - i));
      const day = t.toISOString().slice(0, 10);
      return [day, Number(values[day] ?? 0)];
    }),
    max = Math.max(...all.map((x) => x[1]), 1),
    sum = all.reduce((a, x) => a + x[1], 0),
    shortDay = (x) => new Date(x + "T12:00:00").toLocaleDateString(locale, { day: "numeric", month: "short" }),
    tip = h("div.tooltip", { hidden: true }),
    show = (e, [day, n]) => {
      tip.replaceChildren(h("b", {}, text(n)), h("div.mute", {}, shortDay(day)));
      tip.hidden = false;
      const x = e.currentTarget.offsetLeft + e.currentTarget.offsetWidth / 2 - tip.offsetWidth / 2;
      tip.style.left = Math.max(0, Math.min(x, wrap.offsetWidth - tip.offsetWidth)) + "px";
    };
  const wrap = h(
    "figure.chart.day-chart",
    {},
    h("div.chart-top.mute", {}, compactNumber(max)),
    h(
      "div.bars",
      { role: "img", "aria-label": msg("{0} days, {1} in total, {2} at most", days, text(sum), text(max)) },
      all.map((x) =>
        h(
          "span",
          { onpointerenter: (e) => show(e, x), onpointerleave: () => (tip.hidden = true) },
          x[1] > 0 && h("i", { style: { height: Math.max(2, (x[1] / max) * 100) + "%" } }),
        ),
      ),
    ),
    h("div.chart-axis", {}, h("span", {}, shortDay(all[0][0])), h("span.push", {}, msg("today"))),
    tip,
  );
  return wrap;
}
/** Setting row: description on the left, control on the right. */
export const settingRow = (name, description, ...controls) =>
  h(
    "div.setting-row",
    {},
    h("div", {}, h("h3", {}, name), description && h("p", {}, description)),
    h("div.setting-value", {}, controls),
  );
export function searchBox(placeholder, value, onChange, extra = {}) {
  const g = textInput({
    type: "search",
    placeholder: placeholder,
    "aria-label": placeholder,
    value: value ?? "",
    ...extra,
    oninput: () => onChange(g.value.trim()),
  });
  return Object.assign(h("span.search", {}, icon("search", 15), g), {
    input: g,
  });
}
export function download(name, content, kind = "text/csv;charset=utf-8") {
  const u = URL.createObjectURL(content instanceof Blob ? content : new Blob([content], { type: kind }));
  h("a", { href: u, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(u), 5000);
}
export const csv = (headers, rows) =>
  "\uFEFF" +
  [headers, ...rows]
    .map((r) =>
      r
        .map((x) => {
          x = x === null || x === undefined ? "" : typeof x === "object" ? JSON.stringify(x) : String(x);
          if (/^[=+\-@\t\r]/.test(x) && isNaN(x)) x = "'" + x;
          return /[",\n;]/.test(x) ? `"${x.replaceAll('"', '""')}"` : x;
        })
        .join(","),
    )
    .join("\r\n");
/** Preferences kept in the browser (may be unavailable in private mode). */
export const prefs = {
  read: (k, y) => {
    try {
      return JSON.parse(localStorage.getItem("basehive." + k)) ?? y;
    } catch {
      return y;
    }
  },
  write: (k, v) => {
    try {
      localStorage.setItem("basehive." + k, JSON.stringify(v));
    } catch {
      /* storage is full */
    }
  },
};

// ---- SQL highlighting ----
const WORDS = new Set(
  "select from where and or not null is in exists between like ilike as on join left right inner outer full cross group by order having limit offset union all distinct insert into values update set delete returning create table view materialized index unique primary key foreign references constraint check default alter add drop column rename to function trigger returns language begin end if then else elsif case when declare return new old for each row execute procedure before after policy using with recursive enable disable level security grant revoke cascade restrict extension schema type enum generated always identity stored replace explain analyze true false asc desc nulls first last do loop raise perform security definer invoker stable immutable volatile truncate commit rollback lateral over partition window filter comment only".split(
    " ",
  ),
);
const TOKEN =
  /(--[^\n]*|\/\*[\s\S]*?(?:\*\/|$))|('(?:[^']|'')*'?|\$([a-zA-Z_]*)\$[\s\S]*?(?:\$\3\$|$))|("(?:[^"]|"")*"?)|(\b\d+(?:\.\d+)?\b)|([a-zA-Z_\u00c0-\u024f][\w\u00c0-\u024f]*)|([\s\S])/g;
export function highlight(m) {
  const f = document.createDocumentFragment();
  let plainText = "";
  const add = (c, t) => {
    if (plainText) {
      f.append(plainText);
      plainText = "";
    }
    f.append(h("span", { class: c }, t));
  };
  for (const x of m.matchAll(TOKEN)) {
    if (x[1]) add("tok-comment", x[0]);
    else if (x[2]) add("tok-string", x[0]);
    else if (x[5]) add("tok-number", x[0]);
    else if (x[6] && WORDS.has(x[6].toLowerCase())) add("tok-keyword", x[0]);
    else plainText += x[0];
  }
  if (plainText) f.append(plainText);
  return f;
}
export const KEYWORDS = [...WORDS];
