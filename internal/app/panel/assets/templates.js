// Ready-made schemas (templates/*.sql): tables, relations, indexes and row policies that pass the advisor.
import { msg } from "./i18n.js";
import { h, icon, dialog, toast, codeBlock } from "./core.js";

export const TEMPLATES = [
  ["tasks", "check", msg("To-do lists"), msg("Lists and tasks that only their owner sees")],
  ["blog", "write", msg("Blog"), msg("Public posts, authors, comments")],
  ["shop", "box", msg("Shop"), msg("Products, orders, a few sample products")],
  ["bookings", "clock", msg("Bookings"), msg("Rooms or people that cannot be booked twice")],
  ["chat", "bolt", msg("Team chat"), msg("Rooms with members and realtime messages")],
  ["rag", "documents", msg("Documents & search"), msg("Knowledge base with search by words and meaning")],
];
export const templateSql = async (id) => {
  const r = await fetch(new URL(`./templates/${id}.sql`, import.meta.url));
  if (!r.ok) throw new Error(msg("Could not load the template"));
  return r.text();
};
export function templatePicker(onChange) {
  const box = h("div.option", { role: "radiogroup", "aria-label": msg("Template") });
  TEMPLATES.forEach(([id, glyph, name, text], i) =>
    box.append(
      h(
        "label",
        {},
        h("input", { type: "radio", name: "template", value: id, checked: !i, onchange: () => pick(id) }),
        h("b", {}, icon(glyph), name),
        h("span", {}, text),
      ),
    ),
  );
  const pick = (id) => {
    box.val = id;
    onChange?.(id);
  };
  pick(TEMPLATES[0][0]);
  return box;
}
/** api: the API of the project the template goes into. */
export async function applyTemplate(api, id) {
  await api.post("/migrations", { name: `template_${id}`, sql: await templateSql(id) });
}
export async function templateDialog(ctx) {
  const preview = h("div"),
    show = async (id) => {
      const sql = await templateSql(id);
      if (picker.val === id) preview.replaceChildren(codeBlock(sql, "sql"));
    },
    details = h(
      "details",
      { ontoggle: () => details.open && show(picker.val) },
      h("summary", {}, msg("Show the SQL")),
      preview,
    ),
    picker = templatePicker((id) => details.open && show(id));
  const done = await dialog(
    msg("Start from a template"),
    [
      h("p", {}, msg("Adds the tables with their relations, indexes and row policies. Change anything afterwards.")),
      picker,
      details,
    ],
    { cls: "warn", primary: msg("Add tables"), save: () => applyTemplate(ctx.api, picker.val) },
  );
  if (!done) return;
  toast(msg("Tables added"));
  await ctx.schema(true);
  ctx.reload();
}
