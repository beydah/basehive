// Server page, "Off-site backups": sends every backup to an S3-compatible bucket and opens copies from it.
import { msg, serverText } from "./i18n.js";
import {
  h,
  api,
  post,
  icon,
  button,
  field,
  textInput,
  checkbox,
  segmented,
  dialog,
  toast,
  emptyState,
  table,
  badge,
  formatDate,
  formatWhen,
  formatBytes,
  settingRow,
  searchBox,
  fold,
  guide,
  docsPage,
} from "./core.js";
import { state } from "./shell.js";
import { watchJob } from "./projects.js";
import { cardError, secretInput } from "./signin.js";

// [name, address for a region, example region, hint, page, name of the page, steps]
const STORAGES = {
  aws: [
    "AWS S3",
    (r) => `https://s3.${r}.amazonaws.com`,
    "eu-central-1",
    msg("The region is part of the address."),
    "https://console.aws.amazon.com/s3/",
    msg("Open S3 in the AWS console"),
    [
      msg("Press “Create bucket”. Note its name and its region, such as eu-central-1."),
      [
        msg("Under IAM > Users create a user for BaseHive that may list, read, write and delete in this bucket."),
        " ",
        h(
          "a",
          { href: docsPage("backups#copies-outside-the-server"), target: "_blank", rel: "noreferrer" },
          msg("Policy to copy"),
        ),
        ".",
      ],
      msg("Open the user > “Security credentials” > “Create access key”, and copy both parts."),
    ],
  ],
  r2: [
    "Cloudflare R2",
    () => "https://ACCOUNT_ID.r2.cloudflarestorage.com",
    "auto",
    msg("Replace ACCOUNT_ID with your Cloudflare account ID."),
    "https://dash.cloudflare.com/?to=/:account/r2/overview",
    msg("Open R2 in the Cloudflare dashboard"),
    [
      msg("Create a bucket and note its name."),
      msg("Press “Manage” next to “API Tokens”, then “Create Account API token”."),
      msg("Permission: “Object Read & Write”, only for this bucket."),
      msg("The next page shows both keys and the address of the storage. Copy all three; they are shown only once."),
    ],
  ],
  b2: [
    "Backblaze B2",
    (r) => `https://s3.${r}.backblazeb2.com`,
    "eu-central-003",
    msg("The region is part of the address."),
    "https://secure.backblaze.com/b2_buckets.htm",
    msg("Open the buckets in Backblaze"),
    [
      msg("Create a private bucket. Its “Endpoint” contains the region: s3.eu-central-003.backblazeb2.com."),
      msg("Under “Application Keys” press “Add a New Application Key”: for this bucket, “Read and Write”."),
      msg("keyID is the access key, applicationKey the secret key. Copy both; the second is shown only once."),
    ],
  ],
  hetzner: [
    "Hetzner",
    (r) => `https://${r}.your-objectstorage.com`,
    "fsn1",
    msg("The region is the location of the bucket: fsn1, nbg1 or hel1."),
    "https://console.hetzner.com/",
    msg("Open the Hetzner console"),
    [
      msg("Open your project, then “Object Storage”, and create a private bucket. Note its location."),
      msg("In the same project: “Security” > “S3 Credentials” > “Generate credentials”."),
      msg("Copy both keys. The secret key is shown only once."),
    ],
  ],
  other: [msg("Other"), () => "", "us-east-1", msg("MinIO or any other storage that speaks the S3 protocol.")],
};
const storageOf = (endpoint) =>
  !endpoint || /\.amazonaws\.com/.test(endpoint)
    ? "aws"
    : /\.r2\.cloudflarestorage\.com/.test(endpoint)
      ? "r2"
      : /\.backblazeb2\.com/.test(endpoint)
        ? "b2"
        : /\.your-objectstorage\.com/.test(endpoint)
          ? "hetzner"
          : "other";
const KINDS = {
  nightly: msg("nightly"),
  update: msg("before an update"),
  manual: msg("manual"),
  deletion: msg("before deletion"),
  import: msg("import"),
};

export async function offsiteSection(c) {
  let saved = await api("/settings/offsite");
  const s = saved.settings,
    { el: error, attempt } = cardError(),
    form = h("div.settings-card"),
    actions = h("span.push.row"),
    copies = h("div.stack");
  const endpoint = textInput({ class: "mono", value: s.endpoint, placeholder: "https://s3.example.com" }),
    region = textInput({ class: "mono", value: s.region, oninput: () => fillAddress() }),
    bucket = textInput({ class: "mono", value: s.bucket, placeholder: "my-backups" }),
    folder = textInput({ class: "mono", value: s.prefix, placeholder: "basehive" }),
    accessKey = textInput({ class: "mono", value: s.access_key }),
    secretKey = secretInput(),
    encrypt = checkbox(msg("Encrypt the copies"), s.encrypt),
    keepDays = textInput({
      inputmode: "numeric",
      value: s.keep_days,
      "aria-label": msg("Days to keep nightly copies"),
    }),
    guideBox = h("div"),
    storageHint = h("span.hint");
  let lastRegion;
  const fillAddress = () => {
      const address = STORAGES[storage.val][1],
        next = region.value.trim();
      if (endpoint.value === address(lastRegion)) endpoint.value = address(next); // one typed by hand is left alone
      lastRegion = next;
    },
    pickStorage = (v) => {
      const own = v === storageOf(saved.settings.endpoint) && saved.settings;
      region.value = lastRegion = own.region || STORAGES[v][2];
      endpoint.value = own.endpoint || STORAGES[v][1](lastRegion);
      storageHint.textContent = STORAGES[v][3];
      const [name, , , , page, open, steps] = STORAGES[v];
      guideBox.replaceChildren(
        ...(steps ? [guide(msg("Bucket and key at {0}", name), steps, page, open, own && saved.has_secret)] : []),
      );
    },
    storage = segmented(
      Object.entries(STORAGES).map(([v, x]) => [v, x[0]]),
      storageOf(s.endpoint),
      pickStorage,
      { "aria-label": msg("Storage") },
    );
  pickStorage(storage.val);

  const typed = (enabled) => ({
      enabled,
      endpoint: endpoint.value.trim(),
      region: region.value.trim(),
      bucket: bucket.value.trim(),
      prefix: folder.value.trim(),
      access_key: accessKey.value.trim(),
      encrypt: encrypt.input.checked,
      keep_days: Math.trunc(Number(keepDays.value)) || 0,
    }),
    save = async (settings, done) => {
      saved = await api("/settings/offsite", {
        method: "PUT",
        body: { settings, secret_key: settings.enabled ? secretKey.value : "" },
      });
      secretKey.value = "";
      show();
      toast(done);
      // sending starts in the background: look again a little later
      if (settings.enabled)
        setTimeout(async () => {
          if (!c.isCurrent()) return;
          saved = await api("/settings/offsite");
          show();
        }, 4000);
    };
  const sendNow = async () => {
    try {
      saved = await post("/settings/offsite/run");
      toast(msg("Everything is sent"));
    } catch (e) {
      saved = await api("/settings/offsite");
      if (!saved.status?.error) throw e; // else the first row of the card says it
    } finally {
      show();
    }
  };
  let status = []; // rows at the top of the card while sending is on
  function show() {
    const on = saved.settings.enabled,
      last = saved.status;
    secretKey.placeholder = saved.has_secret ? msg("Saved") : "";
    status.forEach((x) => x.remove());
    status = !on
      ? []
      : [
          last?.error &&
            h(
              "div.notice.bad",
              {},
              icon("warning"),
              h("span", {}, msg("The last run failed; it is tried again every hour. {0}", serverText(last.error))),
            ),
          settingRow(
            msg("Last run"),
            saved.waiting
              ? msg("{0} {0|backup is|backups are} waiting to be sent.", saved.waiting)
              : msg("All recent backups are in the bucket."),
            last ? formatWhen(last.at) : h("span.mute", {}, msg("not yet")),
            button(["upload", msg("Send now")], () => attempt(sendNow)),
          ),
        ].filter(Boolean);
    form.prepend(...status);
    actions.replaceChildren(
      ...[
        on &&
          button(msg("Stop sending"), () =>
            attempt(() => save({ ...saved.settings, enabled: false }, msg("Backups are no longer sent"))),
          ),
        button(
          on ? msg("Save") : msg("Start sending"),
          () => attempt(() => save(typed(true), on ? msg("Saved") : msg("The bucket works; backups are being sent"))),
          "primary",
        ),
      ].filter(Boolean),
    );
    copiesRow.hidden = !saved.has_secret || !saved.settings.endpoint;
  }
  const copiesRow = settingRow(
    msg("Copies in the bucket"),
    msg("Open a copy as a new project. This also works on a new server that uses the same bucket."),
    button(msg("Show copies"), () =>
      attempt(async () => {
        copies.replaceChildren(...copyList(await api("/settings/offsite/copies")));
      }),
    ),
  );
  form.append(
    settingRow(
      msg("Storage"),
      msg(
        "Every finished backup is also copied to a storage bucket, so that it survives the loss of this server. Create the bucket and a key for it at your storage provider first.",
      ),
      h("div.stack", {}, h("div.stack.tight", {}, storage, storageHint), guideBox),
    ),
    settingRow(
      msg("Bucket"),
      msg("The folder is optional; it helps when several servers share a bucket."),
      field(msg("Region"), region),
      field(msg("Address"), endpoint),
      field(msg("Bucket name"), bucket),
      field(msg("Folder"), folder),
    ),
    settingRow(
      msg("Key"),
      msg("It needs permission to read, write, list and delete in this bucket."),
      h(
        "div.stack",
        {},
        field(msg("Access key"), accessKey),
        field(
          msg("Secret key"),
          secretKey,
          msg("Stored encrypted. Leave empty to keep the saved one; a new address needs it again."),
        ),
      ),
    ),
    settingRow(
      msg("Encryption"),
      msg(
        "Encrypted copies can only be opened with the BASEHIVE_SECRET of this server, so keep it in another safe place too.",
      ),
      encrypt,
    ),
    settingRow(
      msg("Keep nightly copies"),
      msg("Older ones are deleted from the bucket, but never the newest three of a project. Other copies stay."),
      h("div.row", {}, keepDays, msg("days")),
    ),
    copiesRow,
    error,
    h(
      "div.card-foot.row", // wraps on a phone
      {},
      h("span.mute", {}, msg("First, a small test file is written to the bucket and deleted again.")),
      actions,
    ),
  );
  show();
  return h("section.stack.tight", {}, form, copies);
}

const PAGE = 50;
function copyList(list) {
  if (!list.length)
    return [emptyState("cloud", msg("No copies yet"), msg("They appear here after the first backup is sent."))];
  let query = "",
    limit = PAGE;
  const output = h("div.stack"),
    render = () => {
      const matches = list.filter((x) => fold(x.project).includes(query));
      output.replaceChildren(
        table(
          [msg("Project"), msg("Time"), msg("Type"), msg("Size"), ""],
          matches.slice(0, limit).map((x) =>
            h(
              "tr",
              {},
              h("td", {}, x.project),
              h("td", {}, formatDate(x.at)),
              h("td", {}, KINDS[x.kind] ?? x.kind, " ", x.encrypted && badge(msg("encrypted"))),
              h("td", {}, formatBytes(x.bytes)),
              h(
                "td",
                {},
                h(
                  "div.row",
                  {},
                  button(msg("Open as a new project"), () => openCopy(x), "small"),
                ),
              ),
            ),
          ),
        ),
      );
      if (matches.length > limit)
        output.append(
          h(
            "div.row",
            {},
            button(msg("Show more"), () => {
              limit += PAGE;
              render();
            }),
          ),
        );
    };
  render();
  return [
    list.length > 10 &&
      h(
        "div.row",
        {},
        searchBox(msg("Search by project"), "", (v) => {
          query = fold(v);
          limit = PAGE;
          render();
        }),
      ),
    output,
  ].filter(Boolean);
}

async function openCopy(x) {
  // the old address if it is free, so that apps find the project again on a new server
  let address = x.project;
  for (let n = 2; state.projects.some((p) => p.ref === address); n++)
    address = `${x.project.slice(0, 27).replace(/-+$/, "")}-${n}`;
  const name = textInput({ value: address, required: true, maxlength: 80 }),
    ref = textInput({ class: "mono", value: address, required: true, maxlength: 30, oninput: () => showAddress() }),
    refField = field(msg("Address"), ref, " "),
    showAddress = () => {
      refField.querySelector(".hint").textContent = msg(
        "{0}/p/{1} · cannot be changed later",
        state.me.url,
        ref.value || "…",
      );
    },
    secret = secretInput({ class: "mono" }),
    secretField = field(
      msg("BASEHIVE_SECRET of that server"),
      secret,
      msg("Only used to open this copy; it is not stored."),
    ),
    foreign = checkbox(msg("This copy was made by another server"), false, null, (v) => {
      secretField.hidden = !v;
      if (v) secret.focus();
    });
  secretField.hidden = true;
  showAddress();
  let job;
  if (
    await dialog(
      msg("Open as a new project"),
      [
        h(
          "p",
          {},
          msg(
            "The backup of {0} from {1} opens next to your other projects. Scheduled jobs and webhooks stay off until you turn them on.",
            x.project,
            formatDate(x.at),
          ),
        ),
        h("div.two-col", {}, field(msg("Project name"), name), refField),
        x.encrypted && foreign,
        x.encrypted && secretField,
      ],
      {
        cls: "warn",
        primary: msg("Open as a new project"),
        save: async () => {
          if (foreign.input.checked && !secret.value.trim())
            throw new Error(msg("Enter the BASEHIVE_SECRET of the server that made this copy."));
          job = await post("/projects?wait=0", {
            name: name.value,
            ref: ref.value.trim(),
            source: { kind: "offsite", key: x.key, secret: foreign.input.checked ? secret.value.trim() : "" },
          });
        },
      },
    )
  )
    await watchJob(job, msg("Restoring from the backup"));
}
