// Pages for the users, files and realtime updates of an app.
import { msg, locale } from "./i18n.js";
import {
  h,
  icon,
  button,
  iconButton,
  openMenu,
  menuButton,
  segmented,
  field,
  textInput,
  textArea,
  checkbox,
  switchButton,
  dialog,
  confirmDialog,
  toast,
  emptyState,
  pageHeader,
  table,
  badge,
  formatDate,
  formatWhen,
  formatNumber,
  formatBytes,
  codeBlock,
  q,
  errorText,
  searchBox,
  copyText,
  download,
  prefs,
  loadingState,
} from "./core.js";
import { state } from "./shell.js";
import { canSendMail } from "./signin.js";

// ---- users ----
const generatePassword = () => {
  const alphabet = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789",
    chars = [];
  while (chars.length < 16) {
    const [byte] = crypto.getRandomValues(new Uint8Array(1));
    if (byte < 250 - (250 % alphabet.length)) chars.push(alphabet[byte % alphabet.length]);
  }
  return chars.join("").replace(/(.{4})(?=.)/g, "$1-");
};
const isBlocked = (u) => u.banned_until && new Date(u.banned_until) > new Date();
let userSearch = "",
  userPage = 1;
export async function users(c) {
  const api = c.api,
    list = h("div.stack");
  let searchTimer;
  async function editUser(u) {
    const emailInput = textInput({
        type: "email",
        value: u?.email ?? "",
        required: true,
      }),
      passwordInput = textInput({
        class: "mono",
        value: u ? "" : generatePassword(),
        autocomplete: "new-password",
      }),
      roleInput = textInput({
        value: u?.app_metadata?.role ?? "",
        placeholder: msg("consultant"),
      }),
      metaInput = textArea({
        class: "mono",
        rows: 5,
        value: JSON.stringify(u?.user_metadata ?? {}, null, 2),
      }),
      blockBox = checkbox(
        msg("Block sign-in"),
        u && isBlocked(u),
        msg("The account and its data stay, but the user cannot sign in."),
      );
    if (
      await dialog(
        u ? u.email || msg("User") : msg("Add a user"),
        [
          field(msg("Email"), emailInput),
          h(
            "div.stack.tight",
            {},
            field(
              u ? msg("New password") : msg("Password"),
              passwordInput,
              u
                ? msg("Leave empty to keep the current one. Changing it ends all sessions.")
                : msg("You pass it on to the user; it will not be shown again."),
            ),
            h(
              "div.row.tight",
              {},
              u &&
                button(
                  msg("Generate password"),
                  () => {
                    passwordInput.value = generatePassword();
                  },
                  "small",
                ),
              button(["copy", msg("Copy")], () => copyText(passwordInput.value), "small"),
            ),
          ),
          field(
            msg("App role"),
            roleInput,
            msg("app_metadata.role. Used in policies; users cannot change it themselves."),
          ),
          field(
            msg("User details (JSON)"),
            metaInput,
            msg("user_metadata. Users can change it themselves, so do not use it for permissions."),
          ),
          u && secondSteps(u),
          u && blockBox,
          u &&
            h(
              "dl.facts",
              {},
              h("dt", {}, msg("User ID")),
              h("dd.mono", {}, u.id),
              h("dt", {}, msg("Created")),
              h("dd", {}, formatDate(u.created_at)),
              h("dt", {}, msg("Last sign-in")),
              h("dd", {}, formatDate(u.last_sign_in_at)),
            ),
        ],
        {
          cls: "drawer",
          primary: u ? msg("Save") : msg("Add"),
          save: async () => {
            let userMeta;
            try {
              userMeta = JSON.parse(metaInput.value || "{}");
            } catch {
              throw new Error(msg("User details are not valid JSON."));
            }
            if (u) for (const key of Object.keys(u.user_metadata ?? {})) if (!(key in userMeta)) userMeta[key] = null;
            const payload = {
              email: emailInput.value,
              user_metadata: userMeta,
              app_metadata: { role: roleInput.value.trim() || null },
              ...(passwordInput.value ? { password: passwordInput.value } : {}),
            };
            if (u && blockBox.input.checked !== !!isBlocked(u))
              payload.ban_duration = blockBox.input.checked ? "876000h" : "none";
            await api.post(u ? `/users/${u.id}` : "/users", payload, u ? "PATCH" : "POST");
          },
        },
      )
    ) {
      toast(u ? msg("Saved") : msg("User added"));
      await loadUsers();
    }
  }
  /** The authenticator apps of a user. Nobody can add one here, but an administrator helps when a phone is lost. */
  function secondSteps(u) {
    const apps = (u.factors ?? []).filter((f) => f.status === "verified");
    if (!apps.length) return null;
    const rows = h("div.stack.tight");
    const draw = () =>
      rows.replaceChildren(
        ...(apps.length
          ? apps.map((f) =>
              h(
                "div.row",
                {},
                h(
                  "div",
                  {},
                  f.friendly_name || msg("Authenticator app"),
                  h("span.hint", {}, msg("since {0}", formatDate(f.created_at))),
                ),
                button(
                  msg("Remove"),
                  async () => {
                    if (
                      !(await confirmDialog(
                        msg("Remove the second step?"),
                        msg(
                          "This authenticator app stops working and all sessions of this user end. Without another one the password alone is enough to sign in. Make sure that it is really the user who asks for it.",
                        ),
                        { primary: msg("Remove") },
                      ))
                    )
                      return;
                    await api(`/users/${u.id}/factors/${f.id}`, { method: "DELETE" });
                    apps.splice(apps.indexOf(f), 1);
                    draw();
                    toast(msg("Second step removed"));
                    await loadUsers();
                  },
                  "small danger push",
                ),
              ),
            )
          : [h("span.mute", {}, msg("None"))]),
      );
    draw();
    return field(msg("Second step at sign-in"), rows);
  }
  async function inviteUser() {
    // the settings are only visible to owners; for the others the server says it if there is no email server
    if (c.can("settings") && !canSendMail((await api("/sign-in")).settings)) {
      if (
        await dialog(
          msg("Invite by email"),
          h("p", {}, msg("Invitations need an email server and the address of your site. Set them up first.")),
          { primary: msg("Set up email"), save: () => true },
        )
      )
        c.go(`${c.on}/settings/signin`);
      return;
    }
    const emailInput = textInput({ type: "email", required: true });
    if (
      await dialog(
        msg("Invite by email"),
        field(
          msg("Email"),
          emailInput,
          msg("The link in the email opens your site, signed in. Let people choose a password there."),
        ),
        { primary: msg("Send"), save: () => api.post("/users/invite", { email: emailInput.value }) },
      )
    ) {
      toast(msg("Invitation sent to {0}", emailInput.value));
      await loadUsers();
    }
  }
  const userMenu = (anchor, u) =>
    openMenu(
      anchor,
      [
        { label: msg("Edit"), icon: "write", run: () => editUser(u) },
        { label: msg("Copy ID"), icon: "copy", run: () => copyText(u.id) },
        {
          label: msg("End sessions"),
          icon: "logout",
          run: async () => {
            await api.post(`/users/${u.id}/signout`);
            toast(msg("Sessions ended"));
          },
        },
        "-",
        {
          label: msg("Delete"),
          icon: "bin",
          cls: "danger",
          run: async () => {
            if (
              await confirmDialog(
                msg("Delete this user?"),
                msg("The account and the rows linked to it (if the relation allows) are deleted permanently."),
                { confirmText: u.email || u.id },
              )
            ) {
              await api(`/users/${u.id}`, { method: "DELETE" });
              toast(msg("Deleted"));
              await loadUsers();
            }
          },
        },
      ],
      { fromRight: true },
    );
  async function loadUsers() {
    const r = await api(`/users?q=${q(userSearch)}&page=${userPage}&per_page=50`),
      pageCount = Math.max(1, Math.ceil(r.total / 50));
    if (!c.isCurrent()) return;
    list.replaceChildren(
      ...[
        r.users.length
          ? table(
              [msg("User"), msg("Role"), msg("Last sign-in"), msg("Created"), ""],
              r.users.map((u) => {
                const moreButton = iconButton("more", msg("{0} actions", u.email), () => userMenu(moreButton, u));
                return h(
                  "tr.clickable",
                  {
                    onclick: (e) => {
                      if (!e.target.closest("button")) editUser(u);
                    },
                  },
                  h(
                    "td",
                    {},
                    h(
                      "div.row.start",
                      {},
                      h("span.avatar", { "aria-hidden": "true" }, (u.email || "?")[0].toLocaleUpperCase(locale)),
                      h("div", {}, u.email || h("span.mute", {}, msg("no email")), h("span.hint.mono", {}, u.id)),
                      isBlocked(u) && badge(msg("blocked"), "bad"),
                      !u.email_confirmed_at && badge(msg("unconfirmed"), "warn"),
                      u.factors?.some((f) => f.status === "verified") && badge(msg("two steps"), "good"),
                    ),
                  ),
                  h("td", {}, u.app_metadata?.role ? badge(u.app_metadata.role, "info") : "–"),
                  h("td", {}, formatWhen(u.last_sign_in_at)),
                  h("td", {}, formatWhen(u.created_at)),
                  h("td", {}, h("div.row", {}, moreButton)),
                );
              }),
            )
          : emptyState(
              "users",
              userSearch ? msg("No matching users") : msg("No users yet"),
              userSearch
                ? ""
                : msg("Add the people who will sign in to your app here, or turn on sign-ups in the Sign-in settings."),
              !userSearch && button(["plus", msg("Add a user")], () => editUser(), "primary"),
            ),
        pageCount > 1 &&
          h(
            "div.row",
            {},
            iconButton(
              "left",
              msg("Previous page"),
              () => {
                userPage--;
                return loadUsers();
              },
              "",
              { disabled: userPage <= 1 },
            ),
            h("span.mute", {}, msg("Page {0} / {1} · {2} {2|user|users}", userPage, pageCount, r.total)),
            iconButton(
              "right",
              msg("Next page"),
              () => {
                userPage++;
                return loadUsers();
              },
              "",
              { disabled: userPage >= pageCount },
            ),
          ),
      ].filter(Boolean),
    );
  }
  userPage = 1;
  await loadUsers();
  return [
    pageHeader(
      msg("Users"),
      msg("People who sign in to the app of this project, not the panel team."),
      button(["mail", msg("Invite by email")], inviteUser),
      button(["plus", msg("Add a user")], () => editUser(), "primary"),
    ),
    h(
      "div.row",
      {},
      searchBox(msg("Search by email or ID"), userSearch, (v) => {
        userSearch = v;
        userPage = 1;
        clearTimeout(searchTimer);
        searchTimer = setTimeout(loadUsers, 250);
      }),
    ),
    list,
  ];
}

// ---- files ----
const STORAGE = "/storage/v1",
  encodePath = (y) => y.split("/").map(q).join("/"),
  IMAGE = /^image\/(png|jpe?g|webp|gif|avif)$/;
export async function storage(c) {
  const api = c.api,
    [bucket, ...path] = c.path,
    buckets = await api(STORAGE + "/bucket"),
    current = buckets.find((x) => x.id === bucket);
  async function bucketDialog(x) {
    const name = textInput({
        value: x?.id ?? "",
        placeholder: "documents",
        disabled: !!x,
        class: "mono",
        required: true,
      }),
      publicBox = checkbox(msg("Public"), x?.public, msg("Anyone with the link can see the file.")),
      limitInput = textInput({
        value: x?.file_size_limit ? Math.round(x.file_size_limit / 1048576) : "",
        placeholder: msg("project limit"),
        inputmode: "numeric",
      }),
      typesInput = textInput({
        value: x?.allowed_mime_types?.join(", ") ?? "",
        placeholder: "image/*, application/pdf",
      });
    if (
      await dialog(
        x ? msg("{0} settings", x.id) : msg("New bucket"),
        [
          field(msg("Name"), name, msg("Lowercase letters, digits and hyphens. Cannot be changed later.")),
          publicBox,
          field(msg("Largest file (MB)"), limitInput),
          field(msg("Allowed types"), typesInput, msg("Leave empty to allow all types")),
        ],
        {
          primary: x ? msg("Save") : msg("Create"),
          save: () =>
            api.post(
              STORAGE + "/bucket" + (x ? "/" + q(x.id) : ""),
              {
                id: name.value.trim(),
                name: name.value.trim(),
                public: publicBox.input.checked,
                file_size_limit: limitInput.value ? Number(limitInput.value) * 1048576 : null,
                allowed_mime_types: typesInput.value.trim() ? typesInput.value.split(",").map((y) => y.trim()) : null,
              },
              x ? "PUT" : "POST",
            ),
        },
      )
    ) {
      if (!x) c.go(`${c.on}/storage/${q(name.value.trim())}`);
      c.reload();
    }
  }
  const deleteBucket = async (x) => {
    if (
      await confirmDialog(msg("Delete this bucket?"), msg("All files in the bucket are deleted permanently too."), {
        confirmText: x.id,
      })
    ) {
      await api.post(`${STORAGE}/bucket/${q(x.id)}/empty`);
      await api(`${STORAGE}/bucket/${q(x.id)}`, { method: "DELETE" });
      toast(msg("Bucket deleted"));
      c.go(c.on + "/storage");
      if (!bucket) c.reload();
    }
  };
  if (!buckets.length)
    return h(
      "div.fill-page",
      {},
      emptyState(
        "folder",
        msg("No buckets yet"),
        msg(
          "A bucket is the top folder that holds your files. Each one has its own access, size limit and allowed types.",
        ),
        button(["plus", msg("Create bucket")], () => bucketDialog(), "primary"),
      ),
    );
  if (!bucket && innerWidth > 860) {
    history.replaceState(null, "", `${c.on}/storage/${q(buckets[0].id)}`);
    c.path[0] = buckets[0].id;
    return storage(c);
  }
  const sidebar = h(
    "aside.objects",
    {},
    h(
      "div.obj-top",
      {},
      button(["plus", msg("New bucket")], () => bucketDialog()),
    ),
    h(
      "nav.obj-list",
      { "aria-label": msg("Buckets") },
      buckets.map((x) =>
        h(
          "a",
          {
            href: `${c.on}/storage/${q(x.id)}`,
            "aria-current": x === current ? "page" : null,
          },
          icon("folder", 15),
          h("span.truncate", {}, x.id),
          x.public && h("span.push", { title: msg("Public") }, icon("globe", 14)),
        ),
      ),
    ),
  );
  if (!current)
    return h("div.split.unselected", {}, sidebar, h("div.end", {}, emptyState("folder", msg("Pick a bucket"))));
  const dir = path.join("/"),
    fullPath = (n) => (dir ? dir + "/" : "") + n,
    folderUrl = (p) => `${c.on}/storage/${[bucket, ...p].map(q).join("/")}`,
    selected = new Set(),
    body = h("div.content-pad", {}, loadingState()),
    summary = h("span"),
    selectionActions = h("span.row.tight"),
    thumbUrls = [];
  let objects = [],
    layout = prefs.read("files", "list"),
    searchText = "",
    sortBy = "name";
  const fetchBlob = (n) =>
    api(`${STORAGE}/object/authenticated/${q(bucket)}/${encodePath(fullPath(n))}`, {
      raw: true,
    }).then((r) => r.blob());
  async function loadObjects() {
    objects = [];
    for (let offset = 0; offset < 10000; offset += 1000) {
      const batch = await api.post(`${STORAGE}/object/list/${q(bucket)}`, {
        prefix: dir,
        limit: 1000,
        offset: offset,
        search: searchText || undefined,
        sortBy: { column: sortBy, order: sortBy === "name" ? "asc" : "desc" },
      });
      objects.push(...batch);
      if (batch.length < 1000) break;
    }
    if (!c.isCurrent()) return;
    selected.clear();
    render();
  }
  const uploadFiles = async (files) => {
    // [File, path inside the current folder]
    const notice = h("div.notice.info", { role: "status" }, ""),
      total = files.length;
    main.insertBefore(notice, body);
    let done = 0,
      failed = 0;
    for (const [f, name] of files) {
      notice.textContent = msg("Uploading {0} / {1}: {2}", done + 1, total, name);
      try {
        await api(`${STORAGE}/object/${q(bucket)}/${encodePath(fullPath(name))}`, {
          method: "POST",
          body: f,
          headers: {
            "content-type": f.type || "application/octet-stream",
            "x-upsert": "false",
          },
        });
      } catch (e) {
        if (e.body?.error === "Duplicate" || e.status === 409 || /exists/i.test(e.message)) {
          if (
            await confirmDialog(msg("The file already exists"), msg("Overwrite {0}?", name), {
              primary: msg("Overwrite"),
            })
          )
            await api(`${STORAGE}/object/${q(bucket)}/${encodePath(fullPath(name))}`, {
              method: "POST",
              body: f,
              headers: {
                "content-type": f.type || "application/octet-stream",
                "x-upsert": "true",
              },
            });
          else failed++;
        } else {
          failed++;
          toast(`${name}: ${e.message}`, true);
        }
      }
      done++;
    }
    notice.remove();
    if (total - failed) toast(msg("{0} {0|file|files} uploaded", total - failed));
    await loadObjects();
  };
  const fileInput = h("input", {
    type: "file",
    multiple: true,
    hidden: true,
    onchange: async () => {
      const f = [...fileInput.files].map((x) => [x, x.name]);
      fileInput.value = "";
      await uploadFiles(f);
    },
  });
  const shareLink = async (file) => {
    if (current.public)
      return copyText(
        `${state.me.url}/p/${c.ref}${STORAGE}/object/public/${q(bucket)}/${encodePath(fullPath(file.name))}`,
        msg("Link copied"),
      );
    const expiryPicker = segmented(
      [
        [3600, msg("1 hour")],
        [86400, msg("1 day")],
        [604800, msg("7 days")],
      ],
      3600,
    );
    await dialog(
      msg("Temporary link"),
      [
        h("p", {}, msg("Anyone with the link can download the file until it expires.")),
        field(msg("Expires"), expiryPicker),
      ],
      {
        primary: msg("Create and copy"),
        save: async () => {
          const r = await api.post(`${STORAGE}/object/sign/${q(bucket)}/${encodePath(fullPath(file.name))}`, {
            expiresIn: Number(expiryPicker.val),
          });
          await copyText(`${state.me.url}/p/${c.ref}${STORAGE}${r.signedURL}`, msg("Link copied"));
        },
      },
    );
  };
  const deleteFiles = async (names) => {
    if (
      await confirmDialog(
        names.length > 1 ? msg("Delete {0} {0|file|files}?", names.length) : msg("Delete this file?"),
        names.slice(0, 5).join(", ") + (names.length > 5 ? "…" : ""),
      )
    ) {
      await api(`${STORAGE}/object/${q(bucket)}`, {
        method: "DELETE",
        body: { prefixes: names.map(fullPath) },
      });
      toast(msg("Deleted"));
      await loadObjects();
    }
  };
  const moveFile = async (file) => {
    const pathInput = textInput({
      class: "mono",
      value: fullPath(file.name),
      required: true,
    });
    if (
      await dialog(msg("Move or rename"), field(msg("New path"), pathInput, msg("Use / for folders.")), {
        save: () =>
          api.post(`${STORAGE}/object/move`, {
            bucketId: bucket,
            sourceKey: fullPath(file.name),
            destinationKey: pathInput.value.trim(),
          }),
      })
    ) {
      toast(msg("Moved"));
      await loadObjects();
    }
  };
  async function preview(d) {
    const content = await fetchBlob(d.name),
      mime = d.metadata.mimetype,
      url = URL.createObjectURL(content);
    const view = IMAGE.test(mime)
      ? h("img.thumb", { src: url, alt: d.name })
      : /^(text\/|application\/(json|xml))/.test(mime) && content.size < 1e6
        ? h("pre.code.wrap", { tabindex: 0 }, await content.text())
        : emptyState("file", msg("No preview"), msg("Download the file to open it."));
    await dialog(
      d.name,
      [
        view,
        h(
          "dl.facts",
          {},
          h("dt", {}, msg("Type")),
          h("dd", {}, mime),
          h("dt", {}, msg("Size")),
          h("dd", {}, formatBytes(d.metadata.size)),
          h("dt", {}, msg("Changed")),
          h("dd", {}, formatDate(d.updated_at)),
          h("dt", {}, msg("Path")),
          h("dd.mono", {}, `${bucket}/${fullPath(d.name)}`),
        ),
        h(
          "div.row",
          {},
          button(["download", msg("Download")], () => download(d.name, content)),
          button(["link", msg("Link")], () => shareLink(d)),
        ),
      ],
      { cls: "wide" },
    );
    URL.revokeObjectURL(url);
  }
  const fileMenu = (anchor, d) =>
    openMenu(
      anchor,
      [
        { label: msg("Preview"), icon: "eye", run: () => preview(d) },
        {
          label: msg("Download"),
          icon: "download",
          run: async () => download(d.name, await fetchBlob(d.name)),
        },
        {
          label: current.public ? msg("Copy link") : msg("Temporary link"),
          icon: "link",
          run: () => shareLink(d),
        },
        { label: msg("Move / rename"), icon: "write", run: () => moveFile(d) },
        "-",
        {
          label: msg("Delete"),
          icon: "bin",
          cls: "danger",
          run: () => deleteFiles([d.name]),
        },
      ],
      { fromRight: true },
    );
  function render() {
    const folders = objects.filter((d) => d.id === null),
      files = objects.filter((d) => d.id !== null);
    summary.textContent = [
      folders.length && msg("{0} {0|folder|folders}", folders.length),
      msg("{0} {0|file|files}", files.length),
      files.length > 0 && formatBytes(files.reduce((x, d) => x + Number(d.metadata?.size ?? 0), 0)),
    ]
      .filter(Boolean)
      .join(", ");
    selectionActions.replaceChildren(
      ...(selected.size
        ? [
            button(
              ["bin", msg("Delete {0} {0|file|files}", selected.size)],
              () => deleteFiles([...selected]),
              "small danger",
            ),
          ]
        : []),
    );
    if (!objects.length)
      return void body.replaceChildren(
        emptyState(
          "upload",
          searchText ? msg("No matching files") : msg("This folder is empty"),
          searchText ? "" : msg("Drop files here or choose them."),
          !searchText && button(["upload", msg("Choose files")], () => fileInput.click(), "primary"),
        ),
      );
    const rowCheckbox = (d) =>
      h("input", {
        type: "checkbox",
        "aria-label": msg("Select {0}", d.name),
        checked: selected.has(d.name),
        onclick: (e) => {
          e.stopPropagation();
          e.target.checked ? selected.add(d.name) : selected.delete(d.name);
          selectionActions.replaceChildren(
            ...(selected.size
              ? [
                  button(
                    ["bin", msg("Delete {0} {0|file|files}", selected.size)],
                    () => deleteFiles([...selected]),
                    "small danger",
                  ),
                ]
              : []),
          );
        },
      });
    const moreButton = (d) => {
      const more = iconButton("more", msg("{0} actions", d.name), () => fileMenu(more, d));
      return more;
    };
    body.replaceChildren(
      layout === "list"
        ? h(
            "div.scroll-x",
            {},
            h(
              "table",
              {},
              h(
                "thead",
                {},
                h(
                  "tr",
                  {},
                  ["", msg("Name"), msg("Type"), msg("Size"), msg("Changed"), ""].map((x) => h("th", {}, x)),
                ),
              ),
              h(
                "tbody",
                {},
                folders.map((d) =>
                  h(
                    "tr",
                    {},
                    h("td"),
                    h(
                      "td",
                      { colspan: 5 },
                      h("a.row.tight.start", { href: folderUrl([...path, d.name]) }, icon("folder", 16), d.name),
                    ),
                  ),
                ),
                files.map((d) =>
                  h(
                    "tr.clickable",
                    {
                      onclick: (e) => {
                        if (!e.target.closest("button,input")) preview(d).catch((x) => toast(x.message, true));
                      },
                    },
                    h("td.narrow-cell", {}, rowCheckbox(d)),
                    h("td", {}, h("span.row.tight.start", {}, icon("file", 16, "mute"), d.name)),
                    h("td.mute", {}, d.metadata.mimetype),
                    h("td", {}, formatBytes(d.metadata.size)),
                    h("td", {}, formatWhen(d.updated_at)),
                    h("td", {}, h("div.row", {}, moreButton(d))),
                  ),
                ),
              ),
            ),
          )
        : h(
            "div.file-grid",
            {},
            folders.map((d) =>
              h(
                "a.file",
                { href: folderUrl([...path, d.name]) },
                h("div.on", {}, icon("folder", 34)),
                h("div.file-name.truncate", {}, d.name),
              ),
            ),
            files.map((d) => {
              const o = h(
                "button.on",
                {
                  type: "button",
                  "aria-label": msg("Preview {0}", d.name),
                  onclick: () => preview(d).catch((x) => toast(x.message, true)),
                },
                icon("file", 30),
              );
              if (IMAGE.test(d.metadata.mimetype) && d.metadata.size < 4e6) thumbnails.observe(Object.assign(o, { d }));
              return h(
                "div.file",
                {},
                o,
                h("div.file-name", {}, h("span.truncate", { title: d.name }, d.name), moreButton(d)),
              );
            }),
          ),
    );
  }
  const thumbnails = new IntersectionObserver((e) => {
    for (const x of e)
      if (x.isIntersecting) {
        thumbnails.unobserve(x.target);
        fetchBlob(x.target.d.name)
          .then((f) => {
            const url = URL.createObjectURL(f);
            thumbUrls.push(url);
            x.target.replaceChildren(h("img", { src: url, alt: "" }));
          })
          .catch(() => {});
      }
  });
  c.cleanup(() => {
    thumbnails.disconnect();
    thumbUrls.forEach(URL.revokeObjectURL);
  });
  let searchTimer;
  const layoutToggle = h(
    "span.row.tight",
    {},
    ...[
      ["list", "list", msg("List")],
      ["grid", "grid", msg("Grid")],
    ].map(([v, glyph, name]) => {
      const x = iconButton(
        glyph,
        name,
        () => {
          layout = v;
          prefs.write("files", v);
          for (const y of layoutToggle.children) y.setAttribute("aria-pressed", String(y === x));
          render();
        },
        "",
        { "aria-pressed": String(layout === v) },
      );
      return x;
    }),
  );
  const main = h(
    "div.end",
    {},
    h(
      "div.toolbar",
      {},
      h("a.btn.glyph.back-mobile", { href: c.on + "/storage", "aria-label": msg("Buckets") }, icon("left")),
      h(
        "nav.crumbs",
        { "aria-label": msg("Location") },
        h("a", { href: folderUrl([]) }, bucket),
        path.map((p, i) => ["/", h("a", { href: folderUrl(path.slice(0, i + 1)) }, p)]),
      ),
      current.public ? badge(msg("public"), "warn") : badge(msg("private"), "good"),
      selectionActions,
      h(
        "span.push.row.tight",
        {},
        searchBox(msg("Search in this folder"), "", (v) => {
          searchText = v;
          clearTimeout(searchTimer);
          searchTimer = setTimeout(loadObjects, 250);
        }),
        layoutToggle,
        menuButton(
          ["more", ""],
          [
            {
              label: msg("New folder"),
              icon: "folder",
              run: async () => {
                const nameInput = textInput({ required: true, placeholder: "2026" });
                if (
                  await dialog(
                    msg("New folder"),
                    field(msg("Name"), nameInput, msg("It becomes permanent once you upload the first file.")),
                    {
                      primary: msg("Open"),
                      save: () =>
                        /[\\/]/.test(nameInput.value)
                          ? (() => {
                              throw new Error(msg("The name cannot contain /."));
                            })()
                          : true,
                    },
                  )
                )
                  c.go(folderUrl([...path, nameInput.value.trim()]));
              },
            },
            {
              label: msg("Bucket settings"),
              icon: "gear",
              run: () => bucketDialog(current),
            },
            "-",
            {
              label: msg("Delete bucket"),
              icon: "bin",
              cls: "danger",
              run: () => deleteBucket(current),
            },
          ],
          "glyph",
          { "aria-label": msg("Bucket actions"), fromRight: true },
        ),
        fileInput,
        button(["upload", msg("Upload")], () => fileInput.click(), "small primary"),
      ),
    ),
    body,
    h(
      "div.status-bar",
      {},
      summary,
      h(
        "span.push",
        {},
        current.public
          ? msg("Anyone with the link can see the files in this bucket.")
          : msg("Policies on storage.objects decide who can see them."),
      ),
    ),
  );
  main.addEventListener("dragover", (e) => {
    if (e.dataTransfer.types.includes("Files")) {
      e.preventDefault();
      body.classList.add("hovering");
    }
  });
  main.addEventListener("dragleave", (e) => {
    if (!main.contains(e.relatedTarget)) body.classList.remove("hovering");
  });
  main.addEventListener("drop", async (e) => {
    e.preventDefault();
    body.classList.remove("hovering");
    const dropped = [],
      walk = async (entry, prefix) => {
        if (entry.isFile) dropped.push([await new Promise((r, j) => entry.file(r, j)), prefix + entry.name]);
        else {
          const reader = entry.createReader();
          for (;;) {
            const entries = await new Promise((r, j) => reader.readEntries(r, j));
            if (!entries.length) break;
            for (const child of entries) await walk(child, prefix + entry.name + "/");
          }
        }
      };
    const roots = [...e.dataTransfer.items].map((x) => x.webkitGetAsEntry?.()).filter(Boolean);
    for (const x of roots) await walk(x, "");
    if (dropped.length) uploadFiles(dropped).catch((x) => toast(x.message, true));
  });
  loadObjects().catch((e) => body.replaceChildren(h("div.notice.bad", {}, errorText(e))));
  return h("div.split", {}, sidebar, main);
}

// ---- realtime ----
export async function realtime(c) {
  const [schema, overview] = await Promise.all([c.schema(true), c.api("/overview")]),
    tables = schema.tables.filter((t) => t.kind === "table"),
    canEditSchema = c.can("schema"),
    published = tables.filter((t) => t.realtime);
  return [
    pageHeader(
      msg("Realtime updates"),
      msg("Changes in published tables reach connected apps without a page refresh."),
    ),
    h(
      "div.tiles",
      {},
      [
        [msg("Connected apps"), formatNumber(overview.realtime.connections)],
        [msg("Open channels"), formatNumber(overview.realtime.channels)],
        [msg("Published tables"), `${published.length} / ${tables.length}`],
      ].map(([a, b]) => h("div.tile", {}, h("span.eyebrow", {}, a), h("strong", {}, b))),
    ),
    tables.length
      ? table(
          [msg("Table"), msg("Who receives it"), msg("Published")],
          tables.map((t) =>
            h(
              "tr",
              {},
              h("td", {}, h("a.mono", { href: `${c.on}/database/tables/${q(t.name)}` }, t.name)),
              h(
                "td.mute",
                {},
                !t.rls
                  ? h("span.cell-text", {}, msg("Everyone: row level security is off"))
                  : t.policies.some((p) => ["SELECT", "ALL"].includes(p.cmd))
                    ? msg("People allowed by a select policy")
                    : msg("Nobody: there is no select policy"),
              ),
              h(
                "td",
                {},
                switchButton(
                  msg("{0} is published", t.name),
                  t.realtime,
                  (v) => c.api.post("/realtime", { table: t.name, enabled: v }),
                  { disabled: !canEditSchema },
                ),
              ),
            ),
          ),
        )
      : emptyState("bolt", msg("Create a table first")),
    published.length > 0 &&
      h(
        "section.stack.tight",
        {},
        h("h2", {}, msg("Listen from your app")),
        codeBlock(`db.channel("changes")
  .on("postgres_changes", { event: "*", schema: "public", table: "${published[0].name}" }, (event) => console.log(event))
  .subscribe();`),
      ),
  ];
}
