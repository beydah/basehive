// Database section, "Queues": work that is done later. The functions in the database are those of Supabase Queues (pgmq).
import { msg } from "./i18n.js";
import {
  h,
  q,
  icon,
  button,
  iconButton,
  switchButton,
  checkbox,
  field,
  textInput,
  textArea,
  selectBox,
  dialog,
  confirmDialog,
  toast,
  emptyState,
  pageHeader,
  tabs,
  table,
  badge,
  codeBlock,
  formatDate,
  formatDuration,
  formatNumber,
  formatWhen,
} from "./core.js";

const PAGE = 50; // a full page of messages may have a next one

export async function queues(c) {
  return c.path[1] ? queuePage(c, c.path[1]) : queueList(c);
}

async function queueList(c) {
  const { queues: list } = await c.api("/queues"),
    canEdit = c.can("schema");
  const create = async () => {
    const name = textInput({ class: "mono", required: true, maxlength: 40, placeholder: "emails" }),
      open = checkbox(
        msg("Signed-in users may add messages"),
        false,
        msg("Only adding. They never see what is in the queue."),
      );
    if (
      await dialog(
        msg("Create queue"),
        [field(msg("Name"), name, msg("Lowercase letters, digits and underscores.")), open],
        {
          primary: msg("Create"),
          save: () => {
            if (!/^[a-z][a-z0-9_]*$/.test(name.value.trim()))
              throw new Error(msg("Use lowercase letters, digits and underscores, and start with a letter."));
            return c.api.post("/queues", { name: name.value.trim(), open_to_users: open.input.checked });
          },
        },
      )
    ) {
      toast(msg("Queue created"));
      c.reload();
    }
  };
  const createButton = canEdit && button(["plus", msg("Create queue")], create, "primary");
  return [
    pageHeader(
      msg("Queues"),
      msg("Put work aside and do it later, one message after the other. A message that fails comes back."),
      list.length > 0 && createButton,
    ),
    list.length
      ? [
          table(
            [
              msg("Queue"),
              msg("Waiting"),
              msg("In progress"),
              msg("Archived"),
              msg("Oldest"),
              msg("Users may add"),
              "",
            ],
            list.map((x) =>
              h(
                "tr",
                {},
                h("td", {}, h("a.mono", { href: `${c.on}/database/queues/${q(x.name)}` }, x.name)),
                h("td", {}, formatNumber(x.waiting)),
                h("td", {}, formatNumber(x.in_progress)),
                h("td.mute", {}, formatNumber(x.archived)),
                h("td.mute", {}, x.waiting + x.in_progress ? formatDuration(x.oldest_s ?? 0) : "–"),
                h(
                  "td",
                  {},
                  switchButton(
                    msg("{0}: signed-in users may add messages", x.name),
                    x.open_to_users,
                    (v) => c.api.post("/queues/" + q(x.name), { open_to_users: v }, "PATCH"),
                    { disabled: !canEdit },
                  ),
                ),
                h(
                  "td",
                  {},
                  canEdit &&
                    h(
                      "div.row",
                      {},
                      iconButton("bin", msg("Delete {0}", x.name), () => deleteQueue(c, x), "danger"),
                    ),
                ),
              ),
            ),
          ),
          example(list[0].name),
        ]
      : emptyState(
          "queue",
          msg("No queues yet"),
          msg("Example: your app adds “send a welcome email”, a worker or n8n picks it up when it has time."),
          createButton,
        ),
  ];
}
async function deleteQueue(c, x) {
  if (
    !(await confirmDialog(
      msg("Delete this queue?"),
      msg("All its messages are deleted permanently, also the archived ones. Apps that use it get an error."),
      { confirmText: x.name },
    ))
  )
    return;
  await c.api("/queues/" + q(x.name), { method: "DELETE" });
  toast(msg("Queue deleted"));
  c.reload();
}
const example = (name) =>
  h(
    "section.stack.tight",
    {},
    h("h2", {}, msg("Use it from your app")),
    h("p.mute", {}, msg("Add a message, from the server or from a browser if users may add messages:")),
    codeBlock(`await db.schema("pgmq_public").rpc("send", { queue_name: "${name}", message: { order: 1042 } });`),
    h(
      "p.mute",
      {},
      msg("Work on messages on the server, with the secret key. What is not deleted after 30 seconds comes back:"),
    ),
    codeBlock(`const queue = db.schema("pgmq_public");
const { data: messages } = await queue.rpc("read", { queue_name: "${name}", sleep_seconds: 30, n: 5 });
for (const m of messages) {
  await work(m.message);
  await queue.rpc("delete", { queue_name: "${name}", message_id: m.msg_id });
}`),
  );

// ---- messages ----
async function queuePage(c, name) {
  const state = c.query.get("state") === "archived" ? "archived" : "waiting",
    on = `${c.on}/database/queues/${q(name)}`,
    path = `/queues/${q(name)}/messages`,
    [{ queues: list }, { messages }] = await Promise.all([c.api("/queues"), c.api(`${path}?state=${state}`)]),
    x = list.find((y) => y.name === name),
    canWrite = c.can("data");
  if (!x) throw Object.assign(new Error(msg("There is no queue with this name.")), { icon: "queue" });
  const remove = async (m) => {
    if (!(await confirmDialog(msg("Delete this message?"), msg("Message {0} is deleted permanently.", m.id))))
      return false;
    await c.api(`${path}/${q(m.id)}`, { method: "DELETE" });
    c.reload();
  };
  const show = (m) =>
    dialog(
      msg("Message {0}", m.id),
      [
        codeBlock(JSON.stringify(m.message, null, 2)),
        h(
          "dl.facts",
          {},
          [
            [msg("Added"), formatDate(m.enqueued_at)],
            [msg("Attempts"), formatNumber(m.read_count)],
            !m.archived_at && [msg("Visible from"), formatDate(m.visible_at)],
            m.archived_at && [msg("Archived"), formatDate(m.archived_at)],
          ]
            .filter(Boolean)
            .map(([a, b]) => [h("dt", {}, a), h("dd", {}, b)]),
        ),
      ],
      { cls: "warn" },
    );
  const row = (m) => {
    const hidden = !m.archived_at && new Date(m.visible_at) > new Date();
    return h(
      "tr.clickable",
      {
        tabindex: 0,
        onclick: (e) => e.target.closest(".btn") || show(m),
        onkeydown: (e) => e.key === "Enter" && e.target === e.currentTarget && show(m),
      },
      h("td.mono.mute", {}, m.id),
      h("td.grow-cell", {}, h("div.truncate.mono.w-lg", {}, JSON.stringify(m.message))),
      h(
        "td",
        {},
        m.archived_at
          ? badge(msg("archived"))
          : !hidden
            ? badge(msg("ready"), "good")
            : h(
                "span",
                { title: msg("Visible from {0}", formatDate(m.visible_at)) },
                badge(m.read_count ? msg("being worked on") : msg("delayed"), "info"),
              ),
        m.read_count > 0 && h("span.hint", {}, msg("{0} {0|attempt|attempts}", m.read_count)),
      ),
      h("td.mute", {}, formatWhen(m.archived_at ?? m.enqueued_at)),
      h(
        "td",
        {},
        canWrite &&
          h(
            "div.row",
            {},
            iconButton("bin", msg("Delete message {0}", m.id), () => remove(m), "danger"),
          ),
      ),
    );
  };
  const body = messages.map(row),
    shown = table([msg("ID"), msg("Message"), msg("Status"), msg("Time"), ""], body, "stacked compact");
  let last = messages;
  const older = button(msg("Older"), async () => {
    last = (await c.api(`${path}?state=${state}&before=${q(last.at(-1).id)}`)).messages;
    shown.querySelector("tbody").append(...last.map(row));
    older.hidden = last.length < PAGE;
  });
  older.hidden = messages.length < PAGE;
  const send = async () => {
    const text = textArea({ class: "mono", rows: 8, value: '{\n  "test": true\n}', required: true }),
      delay = selectBox(
        [
          [0, msg("Now")],
          [60, msg("In 1 minute")],
          [3600, msg("In 1 hour")],
          [86400, msg("In 1 day")],
        ],
        0,
      );
    if (
      await dialog(msg("Add message"), [field(msg("Message (JSON)"), text), field(msg("Visible from"), delay)], {
        primary: msg("Add"),
        save: () => {
          let message;
          try {
            message = JSON.parse(text.value);
          } catch {
            throw new Error(msg("This is not valid JSON."));
          }
          return c.api.post(path, { message, delay_s: delay.val });
        },
      })
    ) {
      toast(msg("Message added"));
      c.reload();
    }
  };
  const purge = async () => {
    if (
      !(await confirmDialog(
        msg("Empty this queue?"),
        msg(
          "{0} {0|message|messages} that nobody has worked on are deleted permanently. Archived ones stay.",
          x.waiting + x.in_progress,
        ),
        { primary: msg("Empty it") },
      ))
    )
      return;
    await c.api.post(`/queues/${q(name)}/purge`);
    toast(msg("Queue emptied"));
    c.reload();
  };
  return [
    h("nav.crumbs", {}, icon("left", 13), h("a", { href: c.on + "/database/queues" }, msg("Queues"))),
    pageHeader(
      name,
      null,
      canWrite && x.waiting + x.in_progress > 0 && button(msg("Empty it"), purge, "danger"),
      canWrite && button(["plus", msg("Add message")], send, "primary"),
    ),
    tabs(
      [
        ["waiting", msg("In the queue"), on, formatNumber(x.waiting + x.in_progress)],
        ["archived", msg("Archived"), on + "?state=archived", formatNumber(x.archived)],
      ],
      state,
    ),
    messages.length
      ? [shown, h("div.row", {}, older)]
      : emptyState(
          "queue",
          state === "archived" ? msg("Nothing archived yet") : msg("The queue is empty"),
          state === "archived" ? msg("Messages that a worker archives instead of deleting stay here.") : null,
        ),
  ];
}
