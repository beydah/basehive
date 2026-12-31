// Table editor: table list on the left; filters, sorting and the data grid on the right. "Save" writes all changes in one transaction.
import { msg } from "./i18n.js";
import {
  $,
  h,
  icon,
  button,
  iconButton,
  menuButton,
  field,
  textInput,
  textArea,
  segmented,
  selectBox,
  dialog,
  confirmDialog,
  toast,
  showError,
  emptyState,
  rowCount,
  errorText,
  parseJson,
  requireFields,
  searchBox,
  q,
  prefs,
  fold,
  copyText,
  loadingState,
  flatten,
} from "./core.js";
import { guard } from "./shell.js";
import { dataGrid, typeKind, convert, toText } from "./grid.js";
import {
  newTableDialog,
  columnDialog,
  dropColumn,
  dropTable,
  truncateTable,
  renameTable,
  tableSql,
} from "./structure.js";

// [operator, label, description, sentence on the filter chip]
const OPERATORS = [
  ["eq", msg("equals"), undefined, (column, value) => msg("{0} equals {1}", column, value)],
  ["neq", msg("does not equal"), undefined, (column, value) => msg("{0} does not equal {1}", column, value)],
  ["ilike", msg("contains"), undefined, (column, value) => msg("{0} contains {1}", column, value)],
  ["starts", msg("starts with"), undefined, (column, value) => msg("{0} starts with {1}", column, value)],
  ["gt", msg("greater than"), undefined, (column, value) => msg("{0} is greater than {1}", column, value)],
  ["gte", msg("greater than or equal"), undefined, (column, value) => msg("{0} is at least {1}", column, value)],
  ["lt", msg("less than"), undefined, (column, value) => msg("{0} is less than {1}", column, value)],
  ["lte", msg("less than or equal"), undefined, (column, value) => msg("{0} is at most {1}", column, value)],
  ["in", msg("in list"), msg("separate with commas"), (column, value) => msg("{0} is one of {1}", column, value)],
  ["is.null", msg("empty"), undefined, (column) => msg("{0} is empty", column)],
  ["not.is.null", msg("not empty"), undefined, (column) => msg("{0} is not empty", column)],
];
const views = {}; // project/table -> {page, pageSize, order, filters, viewAs}
let query = "";
export const filterQuery = ([column, op, value]) =>
  `${q(column)}=${
    op.endsWith("null")
      ? op
      : op === "ilike"
        ? "ilike." + q(`*${value}*`)
        : op === "starts"
          ? "ilike." + q(`${value}*`)
          : op === "in"
            ? "in." +
              q(
                `(${value
                  .split(",")
                  .map((item) => `"${item.trim().replaceAll('"', '\\"')}"`)
                  .join(",")})`,
              )
            : op + "." + q(value)
  }`;

export async function tables(ctx) {
  const { path, on, query: params, can } = ctx,
    schema = await ctx.schema(!path[0]),
    name = path[0],
    t = schema.tables.find((x) => x.name === name),
    canEditSchema = can("schema");
  if ((params.has("new") || params.has("import")) && canEditSchema) {
    const fromFile = params.has("import");
    params.delete("new");
    params.delete("import");
    history.replaceState(null, "", location.hash.split("?")[0]);
    setTimeout(async () => (fromFile ? (await import("./import.js")).importDialog(ctx) : createTable()));
  }
  const createTable = async () => {
    const n = await newTableDialog(ctx);
    if (n) ctx.go(`${on}/tables/${q(n)}`);
  };
  if (!name && schema.tables.length && innerWidth > 860) {
    const last = prefs.read("last." + ctx.ref);
    history.replaceState(
      null,
      "",
      `${on}/tables/${q(schema.tables.some((x) => x.name === last) ? last : schema.tables[0].name)}`,
    );
    ctx.path[0] = decodeURIComponent(location.hash.split("/").at(-1));
    return tables(ctx);
  }
  if (!schema.tables.length)
    return h(
      "div.fill-page",
      {},
      emptyState(
        "table",
        msg("No tables yet"),
        msg("Create one by hand, import a file, or hand the job to an agent."),
        canEditSchema && button(["plus", msg("Create table")], createTable, "primary"),
        canEditSchema &&
          button(["sparkles", msg("Start from a template")], async () =>
            (await import("./templates.js")).templateDialog(ctx),
          ),
        canEditSchema &&
          can("data") &&
          button(["upload", msg("Import CSV or Excel")], async () => (await import("./import.js")).importDialog(ctx)),
        h("a.btn", { href: on + "/api/agent" }, icon("robot", 15), msg("Connect an agent")),
      ),
    );
  if (t) prefs.write("last." + ctx.ref, t.name);
  const list = h("nav.obj-list", { "aria-label": msg("Tables") }),
    renderList = () => {
      const matches = schema.tables.filter((x) => fold(x.name).includes(fold(query)));
      list.replaceChildren(
        ...matches.map((x) =>
          h(
            "a",
            {
              href: `${on}/tables/${q(x.name)}`,
              "aria-current": x === t ? "page" : null,
              title: x.comment ?? x.name,
            },
            icon(x.kind === "table" ? "table" : "eye", 15),
            h("span.truncate", {}, x.name),
            x.kind === "table" && !x.rls
              ? h("span.push.bad", { title: msg("Row level security is off") }, icon("unlock", 14))
              : h("span.push", {}, x.kind === "table" ? rowCount(x) : ""),
          ),
        ),
        ...(matches.length ? [] : [h("p.mute.pad", {}, msg("No matching tables"))]),
      );
    };
  renderList();
  const sidebar = h(
    "aside.objects",
    {},
    h(
      "div.obj-top",
      {},
      searchBox(msg("Search tables"), query, (v) => {
        query = v;
        renderList();
      }),
      canEditSchema &&
        menuButton(
          ["plus", msg("New")],
          [
            { label: msg("Table"), icon: "table", run: createTable },
            {
              label: msg("Tables from a template"),
              icon: "sparkles",
              run: async () => (await import("./templates.js")).templateDialog(ctx),
            },
            can("data") && {
              label: msg("Table from a file (CSV, Excel)"),
              icon: "upload",
              run: async () => (await import("./import.js")).importDialog(ctx),
            },
            {
              label: msg("Enum"),
              icon: "list",
              run: async () => (await import("./structure.js")).enumDialog(ctx),
            },
          ],
        ),
    ),
    list,
  );
  if (!t)
    return h(
      "div.split.unselected",
      {},
      sidebar,
      h(
        "div.end",
        {},
        emptyState(
          "table",
          name ? msg("No table with this name") : msg("Pick a table"),
          name ? msg("It may have been deleted or renamed.") : "",
        ),
      ),
    );
  return h("div.split", {}, sidebar, editor(ctx, t, schema));
}

function editor(ctx, t, schema) {
  const { on, can } = ctx,
    api = ctx.api,
    viewKey = ctx.ref + "/" + t.name,
    view = (views[viewKey] ??= {
      page: 0,
      pageSize: 100,
      order: t.pk[0] ? [[t.pk[0], false]] : [],
      filters: [],
      viewAs: "",
    }),
    writable = can("data") && t.kind === "table" && t.pk.length > 0 && !view.viewAs;
  // Saved in the browser: g = column widths, hidden = hidden columns
  const layoutState = prefs.read("grid." + viewKey, {
      g: {},
      hidden: t.columns.filter((x) => /^vector/.test(x.type)).map((x) => x.name),
    }),
    saveLayout = () => prefs.write("grid." + viewKey, layoutState);
  view.filters = view.filters.filter((x) => t.columns.some((y) => y.name === x[0]));
  view.order = view.order.filter((x) => t.columns.some((y) => y.name === x[0]));
  const fkColumns = Object.fromEntries(
    t.fks
      .filter((x) => x.columns.length === 1)
      .map((x) => [x.columns[0], { table: x.table, schema: x.schema, col: x.to[0] }]),
  );
  const columns = t.columns
    .filter((x) => !layoutState.hidden.includes(x.name))
    .map((x) => ({
      ...x,
      pk: t.pk.includes(x.name),
      fk: fkColumns[x.name]?.schema === "public" ? fkColumns[x.name] : null,
      readOnlyReason: x.generated
        ? msg("{0} is calculated automatically", x.name)
        : x.identity
          ? msg("{0} increments automatically", x.name)
          : t.pk.includes(x.name)
            ? msg("The primary key cannot be changed here")
            : "",
    }));
  const panel = h("div.end"),
    filterBar = h("div"),
    body = h("div.end", { style: { flex: "1" } }, loadingState()),
    footer = h("div.status-bar"),
    changeBar = h("div.change-bar", { hidden: true, role: "status" }),
    selectionBar = h("span.row.tight");
  let grid,
    rows = [],
    total = 0,
    requestCount = 0,
    request;
  const headers = () => ({ ...(view.viewAs && { "x-basehive-as": view.viewAs }) });
  const queryString = () =>
    [
      `select=${columns.map((x) => q(/^[a-z_][a-z0-9_]*$/.test(x.name) ? x.name : `"${x.name}"`)).join(",")}`,
      ...view.filters.map(filterQuery),
      ...(view.order.length
        ? [
            `order=${view.order.map(([x, descending]) => `${q(/^[a-z_][a-z0-9_]*$/.test(x) ? x : `"${x}"`)}.${descending ? "desc" : "asc"}.nullslast`).join(",")}`,
          ]
        : []),
    ].join("&");
  async function loadRows() {
    const mine = ++requestCount;
    request?.abort();
    request = new AbortController();
    try {
      const r = await api(
          `/rest/v1/${q(t.name)}?${queryString()}&limit=${view.pageSize}&offset=${view.page * view.pageSize}`,
          {
            raw: true,
            signal: request.signal,
            headers: {
              prefer: t.rows > 50000 && !view.filters.length ? "count=estimated" : "count=exact",
              ...headers(),
            },
          },
        ),
        text = await r.text();
      if (mine !== requestCount) return;
      rows = parseJson(text);
      total = Number(r.headers.get("content-range")?.split("/")[1]) || rows.length;
      renderGrid();
    } catch (e) {
      if (e.name !== "AbortError" && mine === requestCount)
        body.replaceChildren(h("div.notice.bad", { style: { margin: "14px" } }, errorText(e)));
    }
    renderFooter();
  }
  function renderGrid() {
    grid?.destroy();
    grid = null;
    if (!rows.length) {
      body.replaceChildren(
        emptyState(
          "table",
          view.filters.length
            ? msg("No rows match this filter")
            : view.viewAs
              ? msg("This user cannot see any rows")
              : msg("The table is empty"),
          view.viewAs && !view.filters.length ? msg("The policies do not show any rows to this user.") : "",
          view.filters.length
            ? button(msg("Clear filters"), () => {
                view.filters = [];
                view.page = 0;
                renderChips();
                return loadRows();
              })
            : writable && button(["plus", msg("Add row")], () => rowDialog(), "primary"),
          !view.filters.length &&
            writable &&
            button(["upload", msg("Import a file")], async () => (await import("./import.js")).importDialog(ctx, t)),
        ),
      );
      return;
    }
    grid = dataGrid({
      label: t.name,
      columns,
      rows,
      editable: writable,
      selectable: writable,
      widths: layoutState.g,
      onResize: saveLayout,
      order: view.order,
      onEdit: renderChanges,
      onSelect: renderSelection,
      openRow: (r) => rowDialog(r),
      openRef,
      onHeaderMenu: (x) => [
        {
          label: msg("Sort ascending"),
          icon: "up",
          run: () => sortBy(x.name, false),
        },
        {
          label: msg("Sort descending"),
          icon: "down",
          run: () => sortBy(x.name, true),
        },
        view.order.some((y) => y[0] === x.name) && {
          label: msg("Clear sorting"),
          icon: "cross",
          run: () => {
            view.order = view.order.filter((y) => y[0] !== x.name);
            return refresh();
          },
        },
        "-",
        {
          label: msg("Filter by this column"),
          icon: "filter",
          run: () => filterDialog([x.name, "eq", ""]),
        },
        {
          label: msg("Hide column"),
          icon: "eye",
          run: () => {
            layoutState.hidden.push(x.name);
            saveLayout();
            ctx.reload();
          },
        },
        { label: msg("Copy name"), icon: "copy", run: () => copyText(x.name) },
        can("schema") && t.kind === "table" && "-",
        can("schema") &&
          t.kind === "table" && {
            label: msg("Edit column"),
            icon: "write",
            run: () =>
              columnDialog(
                ctx,
                t,
                t.columns.find((y) => y.name === x.name),
              ),
          },
        can("schema") &&
          t.kind === "table" &&
          !x.pk && {
            label: msg("Delete column"),
            icon: "bin",
            cls: "danger",
            run: () => dropColumn(ctx, t, x),
          },
      ],
      onContextMenu: ({ row, column: x, value }) => [
        {
          label: msg("Filter by this value"),
          icon: "filter",
          run: () => addFilter(value === null ? [x.name, "is.null", ""] : [x.name, "eq", toText(value)]),
        },
        x.fk &&
          value !== null && {
            label: msg("Open row in {0}", x.fk.table),
            icon: "go",
            run: () => openRef(x, value),
          },
        "-",
        {
          label: msg("Open row"),
          icon: "expand",
          shortHint: "Shift Enter",
          run: () => rowDialog(row),
        },
        writable && {
          label: msg("Duplicate row"),
          icon: "copy",
          run: () => rowDialog(row, true),
        },
        {
          label: msg("Copy row as JSON"),
          icon: "code",
          run: () => copyText(JSON.stringify(row, null, 2)),
        },
        writable && {
          label: msg("Delete row"),
          icon: "bin",
          cls: "danger",
          run: () => deleteRows([row]),
        },
      ],
    });
    body.replaceChildren(grid);
  }
  const openRef = (x, v) => {
    views[ctx.ref + "/" + x.fk.table] = {
      page: 0,
      pageSize: 100,
      order: [],
      filters: [[x.fk.col, "eq", toText(v)]],
      viewAs: view.viewAs,
    };
    ctx.go(`${on}/tables/${q(x.fk.table)}`);
  };
  const settleChanges = async () => {
    if (!grid?.dirty.size) return true;
    const r = await dialog(
      msg("You have unsaved changes"),
      h("p", {}, msg("Changes in {0} {0|row|rows} will be lost if you continue without saving.", grid.dirty.size)),
      {
        primary: msg("Save and continue"),
        save: () => save(false),
        alt: button(msg("Continue without saving"), (b) => b.closest("dialog").dismiss("discard"), "danger"),
      },
    );
    if (r === "discard") grid.discardChanges();
    return !!r;
  };
  async function refresh() {
    if (!(await settleChanges())) return;
    renderChips();
    await loadRows();
  }
  const sortBy = (column, descending) => {
    view.order = [[column, descending], ...view.order.filter((x) => x[0] !== column)].slice(0, 3);
    view.page = 0;
    return refresh();
  };
  const addFilter = (filter) => {
    view.filters.push(filter);
    view.page = 0;
    return refresh();
  };
  // ---- batch save ----
  const keyOf = (r) => Object.fromEntries(t.pk.map((x) => [x, r[x]]));
  async function save(reload = true) {
    const changes = [...grid.dirty].map(([r, set]) => {
      const previous = grid.row(r);
      return {
        op: "update",
        key: keyOf(previous),
        old: Object.fromEntries(Object.keys(set).map((x) => [x, previous[x] ?? null])),
        set,
      };
    });
    if (!changes.length) return;
    await api.post(`/rows/${q(t.name)}`, { changes });
    toast(msg("{0} {0|row|rows} saved", changes.length));
    grid.dirty.clear();
    renderChanges(0);
    if (reload) {
      const y = grid.scrollTop,
        x = grid.scrollLeft,
        at = grid.position();
      await loadRows();
      if (grid) {
        if (at) grid.moveTo(at.r, at.i);
        grid.scrollTop = y;
        grid.scrollLeft = x;
        grid.focus({ preventScroll: true });
      }
    }
  }
  function renderChanges(n) {
    changeBar.hidden = !n;
    guard.ask = n ? settleChanges : null;
    changeBar.replaceChildren(
      icon("write", 15),
      msg("Unsaved changes in {0} {0|row|rows}", n),
      h(
        "span.push.row",
        {},
        button(msg("Cancel"), () => grid.discardChanges(), "small"),
        button(["check", msg("Save")], () => save(), "small primary", {
          title: "Ctrl S",
        }),
      ),
    );
  }
  async function deleteRows(list) {
    if (
      !(await confirmDialog(
        msg("Delete {0} {0|row|rows}?", list.length),
        msg("Other rows linked to them may be deleted too, depending on the relation. The only way back is a backup."),
      ))
    )
      return;
    const r = await api.post(`/rows/${q(t.name)}`, {
      changes: list.map((x) => ({ op: "delete", key: keyOf(x) })),
    });
    toast(msg("{0} {0|row|rows} deleted", r.count.delete));
    await loadRows();
    renderSelection(0);
  }
  function renderSelection(n) {
    selectionBar.replaceChildren(
      ...flatten(
        n
          ? [
              button(
                ["bin", msg("Delete {0} {0|row|rows}", n)],
                () => deleteRows([...grid.selected].sort((x, y) => x - y).map((r) => grid.row(r))),
                "small danger",
              ),
              button(
                ["copy", "JSON"],
                () =>
                  copyText(
                    JSON.stringify(
                      [...grid.selected].map((r) => grid.row(r)),
                      null,
                      2,
                    ),
                  ),
                "small",
              ),
            ]
          : [],
      ),
    );
  }
  // ---- row dialog ----
  async function rowDialog(r, duplicate) {
    if (r && !(await settleChanges())) return;
    if (r && !duplicate && t.pk.length) {
      const l = await api(`/rest/v1/${q(t.name)}?${t.pk.map((x) => `${q(x)}=eq.${q(r[x])}`).join("&")}`, {
        headers: headers(),
      });
      r = l[0] ?? r;
    } // include hidden columns
    const fields = t.columns.filter((x) => !x.generated || (r && !duplicate)).map((x) => makeField(x, r, duplicate));
    const saved = await dialog(
      !r
        ? msg("{0}: new row", t.name)
        : duplicate
          ? msg("{0}: duplicate row", t.name)
          : writable
            ? msg("Edit row")
            : msg("Row"),
      fields.map((x) => x.el),
      {
        cls: "drawer",
        primary: r && !duplicate ? msg("Save") : msg("Add"),
        save: writable
          ? async () => {
              const values = {},
                previous = {},
                wrong = [];
              for (const x of fields) {
                let v;
                try {
                  v = x.read?.();
                } catch (e) {
                  wrong.push([x.input, e.message]);
                }
                const c = x.column;
                if (v === undefined && x.read && !c.nullable && !c.default && !wrong.some((y) => y[0] === x.input))
                  wrong.push([x.input, msg("Fill in this field")]);
                if (v === undefined) continue;
                if (r && !duplicate) {
                  if (JSON.stringify(v) === JSON.stringify(r[x.column.name])) continue;
                  previous[x.column.name] = r[x.column.name];
                }
                values[x.column.name] = v;
              }
              requireFields(wrong);
              if (r && !duplicate && !Object.keys(values).length) return true;
              await api.post(`/rows/${q(t.name)}`, {
                changes: [
                  r && !duplicate
                    ? { op: "update", key: keyOf(r), old: previous, set: values }
                    : { op: "insert", set: values },
                ],
              });
            }
          : null,
        alt:
          writable &&
          r &&
          !duplicate &&
          button(
            ["bin", msg("Delete")],
            async (b) => {
              b.closest("dialog").dismiss(null);
              await deleteRows([r]);
            },
            "danger",
          ),
      },
    );
    if (saved) {
      toast(r && !duplicate ? msg("Saved") : msg("Row added"));
      await loadRows();
    }
  }
  function makeField(x, r, duplicate) {
    const kind = typeKind(x),
      v = r && !(duplicate && t.pk.includes(x.name)) ? r[x.name] : undefined,
      edit = r && !duplicate,
      hint = [
        x.type,
        !x.nullable && !x.default && !x.identity && msg("required"),
        x.default && !x.generated && msg("default: {0}", x.default.slice(0, 60)),
        x.comment,
      ]
        .filter(Boolean)
        .join(" · "),
      fk = fkColumns[x.name];
    if (x.generated || x.identity || (edit && t.pk.includes(x.name)) || !writable)
      return {
        column: x,
        el: h(
          "div.field",
          {},
          h("span.name", {}, x.name),
          v === undefined
            ? h("span.mute", {}, msg("filled in automatically"))
            : h("span.mono.long", {}, v === null ? "NULL" : toText(v)),
          h("span.hint", {}, hint),
        ),
      };
    if (kind === "boolean" || kind === "enum") {
      const choices =
          kind === "enum"
            ? x.enum.map((y) => [y, y])
            : [
                [true, "true"],
                [false, "false"],
              ],
        options = [
          ...(edit ? [] : [["\u0001", x.default ? msg("default") : msg("not set")]]),
          ...choices,
          ...(x.nullable ? [["\0", "NULL"]] : []),
        ],
        first = v === undefined ? "\u0001" : v === null ? "\0" : v,
        control = options.length > 5 ? selectBox(options, first) : segmented(options, first);
      return {
        column: x,
        input: control.button ?? control,
        el: field(x.name, control, hint),
        read: () => (control.val === "\u0001" ? undefined : control.val === "\0" ? null : control.val),
      };
    }
    const text = v === undefined || v === null ? "" : typeof v === "object" ? JSON.stringify(v, null, 2) : String(v),
      long = kind === "json" || text.length > 70 || text.includes("\n"),
      input =
        long || (kind === "text" && /text/.test(x.type))
          ? textArea({
              class: kind === "json" ? "mono" : "",
              rows: Math.min(16, Math.max(long ? 4 : 1, text.split("\n").length + (long ? 1 : 0))),
              value: text,
              placeholder: edit ? "" : x.default ? msg("default") : x.nullable ? "NULL" : "",
            })
          : textInput({
              value: text,
              class: ["uuid", "array"].includes(kind) ? "mono" : "",
              placeholder: edit ? "" : x.default ? msg("default") : x.nullable ? "NULL" : "",
              inputmode: kind === "number" ? "decimal" : null,
            });
    let edited = false,
      isNull = v === null;
    input.addEventListener("input", () => {
      edited = true;
      isNull = false;
      nullButton && nullButton.setAttribute("aria-pressed", "false");
    });
    const nullButton =
        x.nullable &&
        button(
          "NULL",
          () => {
            isNull = true;
            edited = true;
            input.value = "";
            nullButton.setAttribute("aria-pressed", "true");
          },
          "small plain",
          { "aria-pressed": String(isNull) },
        ),
      pickButton =
        fk?.schema === "public" &&
        button(
          ["search", msg("Pick")],
          async () => {
            const picked = await selectRow(
              ctx,
              schema.tables.find((y) => y.name === fk.table),
              fk.col,
            );
            if (picked !== undefined) {
              input.value = toText(picked);
              edited = true;
              isNull = false;
            }
          },
          "small plain",
        );
    const fieldEl = field(x.name, input, hint);
    if (nullButton || pickButton)
      fieldEl.querySelector("label").after(h("span.row.tight.field-inline", {}, pickButton, nullButton));
    return {
      column: x,
      input,
      el: fieldEl,
      read: () => {
        if (!edited) return v === undefined ? undefined : v;
        if (isNull) return null;
        return input.value === "" && !edit ? undefined : convert(x, input.value);
      },
    };
  }
  // ---- toolbar ----
  async function filterDialog(filter = [t.columns[0].name, "eq", ""], index = -1) {
    const columnSelect = selectBox(
        t.columns.map((x) => [x.name, x.name, x.type]),
        filter[0],
      ),
      operatorSelect = selectBox(OPERATORS, filter[1], () => (valueField.hidden = operatorSelect.val.endsWith("null"))),
      valueInput = textInput({ value: filter[2] }),
      valueField = field(msg("Value"), valueInput);
    valueField.hidden = filter[1].endsWith("null");
    if (
      await dialog(
        index < 0 ? msg("Add filter") : msg("Edit filter"),
        [field(msg("Column"), columnSelect), field(msg("Condition"), operatorSelect), valueField],
        {
          primary: msg("Apply"),
          save: () => {
            const next = [
              columnSelect.val,
              operatorSelect.val,
              operatorSelect.val.endsWith("null") ? "" : valueInput.value,
            ];
            index < 0 ? view.filters.push(next) : (view.filters[index] = next);
            view.page = 0;
            return true;
          },
        },
      )
    )
      await refresh();
  }
  function renderChips() {
    const chips = [
      ...view.filters.map((filter, i) =>
        h(
          "span.chip-x",
          {},
          h(
            "button.glyph",
            { type: "button", onclick: () => filterDialog(filter, i) },
            OPERATORS.find((x) => x[0] === filter[1])[3](filter[0], filter[2]),
          ),
          h(
            "button.glyph",
            {
              type: "button",
              "aria-label": msg("Remove filter: {0}", filter[0]),
              onclick: () => {
                view.filters.splice(i, 1);
                view.page = 0;
                refresh();
              },
            },
            icon("cross", 13),
          ),
        ),
      ),
      view.viewAs &&
        h(
          "span.chip-x",
          {},
          icon("user", 13),
          view.viewAs === "anon"
            ? msg("You are viewing as a visitor who is not signed in")
            : msg("You are viewing as the selected user"),
          h(
            "button.glyph",
            {
              type: "button",
              "aria-label": msg("Back to administrator"),
              onclick: () => {
                view.viewAs = "";
                ctx.reload();
              },
            },
            icon("cross", 13),
          ),
        ),
    ].filter(Boolean);
    filterBar.className = chips.length ? "chips" : "";
    filterBar.replaceChildren(...chips);
  }
  const pickUser = async () => {
    const search = textInput({ placeholder: msg("Search by email") }),
      list = h("ul.stack.tight"),
      listUsers = async () => {
        const r = await api(`/users?q=${q(search.value)}&per_page=8`);
        list.replaceChildren(
          ...r.users.map((u) =>
            h(
              "li",
              {},
              button(
                u.email || u.id,
                (b) => {
                  view.viewAs = u.id;
                  b.closest("dialog").dismiss(true);
                },
                "plain",
              ),
            ),
          ),
        );
      };
    let timer;
    search.oninput = () => {
      clearTimeout(timer);
      timer = setTimeout(listUsers, 250);
    };
    await listUsers();
    if (await dialog(msg("View as which user?"), [search, list])) ctx.reload();
  };
  const viewAsItems = () => [
    { title: msg("See the table as someone else") },
    {
      label: msg("Administrator (all rows)"),
      selected: !view.viewAs,
      run: () => {
        view.viewAs = "";
        ctx.reload();
      },
    },
    {
      label: msg("Visitor who is not signed in"),
      selected: view.viewAs === "anon",
      run: () => {
        view.viewAs = "anon";
        ctx.reload();
      },
    },
    can("users") && {
      label: msg("A user…"),
      selected: view.viewAs && view.viewAs !== "anon",
      run: pickUser,
    },
  ];
  const exportUrl = (f) => api.address(`/export/${q(t.name)}?format=${f}`),
    canEditSchema = can("schema");
  const toolbar = h(
    "div.toolbar.one-row",
    {},
    h("a.btn.glyph.back-mobile", { href: on + "/tables", "aria-label": msg("Table list") }, icon("left")),
    h("h1.mono", {}, t.name),
    button(["filter", msg("Filter rows")], () => filterDialog(), "small"),
    menuButton(
      ["sort", msg("Sort")],
      () => [
        { title: msg("By column") },
        ...t.columns.map((x) => {
          const s = view.order.find((y) => y[0] === x.name);
          return {
            label: x.name + (s ? (s[1] ? " ↓" : " ↑") : ""),
            selected: !!s,
            run: () => sortBy(x.name, s ? !s[1] : false),
          };
        }),
        view.order.length > 0 && "-",
        view.order.length > 0 && {
          label: msg("Clear sorting"),
          icon: "cross",
          run: () => {
            view.order = [];
            return refresh();
          },
        },
      ],
      "small",
    ),
    layoutState.hidden.length > 0 &&
      menuButton(
        ["eye", msg("{0} hidden", layoutState.hidden.length)],
        () => [
          { title: msg("Show") },
          ...layoutState.hidden.map((x) => ({
            label: x,
            icon: "plus",
            run: () => {
              layoutState.hidden = layoutState.hidden.filter((y) => y !== x);
              saveLayout();
              ctx.reload();
            },
          })),
        ],
        "small",
      ),
    selectionBar,
    h(
      "span.push.row.tight",
      {},
      t.kind === "table" &&
        h(
          "a.btn.small",
          {
            href: `${on}/database/tables/${q(t.name)}/policies`,
            class: t.rls ? "" : "danger",
          },
          icon(t.rls ? "lock" : "unlock", 14),
          t.rls ? msg("{0} {0|policy|policies}", t.policies.length) : msg("Security off"),
        ),
      menuButton(
        [
          "user",
          view.viewAs
            ? view.viewAs === "anon"
              ? msg("View as: visitor")
              : msg("View as: user")
            : msg("View as: administrator"),
        ],
        viewAsItems,
        "small",
        { fromRight: true },
      ),
      iconButton("reload", msg("Refresh"), refresh),
      menuButton(
        ["more", ""],
        [
          {
            label: msg("Edit structure"),
            icon: "gear",
            href: `${on}/database/tables/${q(t.name)}`,
          },
          {
            label: msg("Show in diagram"),
            icon: "schema",
            href: `${on}/database/diagram?table=${q(t.name)}`,
          },
          {
            label: msg("API example"),
            icon: "code",
            href: `${on}/api/tables?table=${q(t.name)}`,
          },
          {
            label: msg("Copy SQL"),
            icon: "copy",
            run: () => copyText(tableSql(t)),
          },
          "-",
          { title: msg("Download the whole table") },
          { label: "CSV", icon: "download", href: exportUrl("csv") },
          { label: msg("CSV for Excel"), icon: "download", href: exportUrl("excel") },
          {
            label: msg("JSON (one per line)"),
            icon: "download",
            href: exportUrl("json"),
          },
          canEditSchema && "-",
          canEditSchema &&
            t.kind === "table" && {
              label: msg("Rename"),
              icon: "write",
              run: async () => {
                const n = await renameTable(ctx, t);
                if (n) ctx.go(`${on}/tables/${q(n)}`);
              },
            },
          canEditSchema &&
            t.kind === "table" && {
              label: msg("Empty the table"),
              icon: "cross",
              cls: "danger",
              run: async () => {
                if (await truncateTable(ctx, t)) await loadRows();
              },
            },
          canEditSchema && {
            label: t.kind === "table" ? msg("Delete table") : msg("Delete view"),
            icon: "bin",
            cls: "danger",
            run: async () => {
              if (await dropTable(ctx, t)) ctx.go(on + "/tables");
            },
          },
        ],
        "glyph",
        { "aria-label": msg("Table actions"), fromRight: true },
      ),
      writable &&
        menuButton(
          ["plus", msg("Add")],
          [
            { label: msg("Row"), icon: "list", run: () => rowDialog() },
            canEditSchema && {
              label: msg("Column"),
              icon: "columns",
              run: () => columnDialog(ctx, t),
            },
            {
              label: msg("From a file (CSV, Excel)"),
              icon: "upload",
              run: async () => (await import("./import.js")).importDialog(ctx, t),
            },
          ],
          "small primary",
          { fromRight: true },
        ),
    ),
  );
  function renderFooter() {
    if (t.kind === "table" && t.rls && !view.filters.length && !view.viewAs) {
      t.rows = total;
      const count = $(".objects [aria-current] .push");
      if (count) count.textContent = rowCount(t);
    }
    const pageCount = Math.max(1, Math.ceil(total / view.pageSize)),
      goToPage = async (n) => {
        if (!(await settleChanges())) return;
        view.page = Math.max(0, Math.min(pageCount - 1, n));
        await loadRows();
      };
    footer.replaceChildren(
      iconButton("left", msg("Previous page"), () => goToPage(view.page - 1), "", {
        disabled: view.page <= 0,
      }),
      h("span", {}, msg("Page {0} / {1}", view.page + 1, pageCount)),
      iconButton("right", msg("Next page"), () => goToPage(view.page + 1), "", {
        disabled: view.page + 1 >= pageCount,
      }),
      selectBox(
        [
          [100, msg("{0} rows", 100)],
          [250, msg("{0} rows", 250)],
          [500, msg("{0} rows", 500)],
          [1000, msg("{0} rows", 1000)],
        ],
        view.pageSize,
        (v) => {
          view.pageSize = v;
          view.page = 0;
          refresh();
        },
        { "aria-label": msg("Rows per page"), class: "small" },
      ),
      h("span", {}, msg("{0} {0|row|rows}", total)),
      h(
        "span.push.row",
        {},
        !writable &&
          h(
            "span",
            {},
            view.viewAs
              ? msg("Editing is off while viewing as someone else")
              : t.kind !== "table"
                ? msg("Views are read-only")
                : !t.pk.length
                  ? msg("No primary key, so rows cannot be edited")
                  : msg("You have read access only"),
          ),
        h("a", { href: `${on}/database/tables/${q(t.name)}` }, msg("Structure")),
      ),
    );
  }
  const onKey = (e) => {
    if (
      (e.ctrlKey || e.metaKey) &&
      e.key.toLowerCase() === "s" &&
      grid?.dirty.size &&
      !document.querySelector("dialog[open]")
    ) {
      e.preventDefault();
      save().catch(showError);
    }
  };
  addEventListener("keydown", onKey);
  ctx.cleanup(() => {
    removeEventListener("keydown", onKey);
    request?.abort();
    grid?.destroy();
  });
  renderChips();
  loadRows();
  panel.append(toolbar, filterBar, body, changeBar, footer);
  return panel;
}

/** Dialog to pick a row from a linked table; returns the chosen key. */
export async function selectRow(ctx, t, column) {
  const input = textInput({ placeholder: msg("Search") }),
    results = h("div.scroll-x"),
    textColumns = t.columns.filter((x) => /text|char/.test(x.type) && !/\[\]/.test(x.type)).slice(0, 4),
    visible = [
      ...new Set([column, ...textColumns.map((x) => x.name), ...t.columns.slice(0, 5).map((x) => x.name)]),
    ].slice(0, 5);
  let picked, timer;
  const showRows = async () => {
    const filter =
      input.value.trim() && textColumns.length
        ? `&or=(${textColumns.map((x) => `${q(`"${x.name}"`)}.ilike.${q(`"*${input.value.trim().replace(/["\\]/g, "")}*"`)}`).join(",")})`
        : "";
    const l = await ctx.api(`/rest/v1/${q(t.name)}?limit=30${filter}`);
    results.replaceChildren(
      h(
        "table",
        {},
        h(
          "thead",
          {},
          h(
            "tr",
            {},
            visible.map((x) => h("th", {}, x)),
          ),
        ),
        h(
          "tbody",
          {},
          l.map((r) =>
            h(
              "tr.clickable",
              {
                tabindex: 0,
                onclick: (e) => {
                  picked = r[column];
                  e.currentTarget.closest("dialog").dismiss(true);
                },
                onkeydown: (e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    picked = r[column];
                    e.currentTarget.closest("dialog").dismiss(true);
                  }
                },
              },
              visible.map((x) => h("td", {}, h("div.truncate", { style: { "max-width": "220px" } }, toText(r[x])))),
            ),
          ),
        ),
      ),
    );
  };
  input.oninput = () => {
    clearTimeout(timer);
    timer = setTimeout(() => showRows().catch(showError), 250);
  };
  input.onkeydown = (e) => {
    if (e.key === "Enter") e.preventDefault();
  };
  await showRows();
  return (await dialog(msg("Pick from {0}", t.name), [textColumns.length > 0 && input, results], { cls: "wide" }))
    ? picked
    : undefined;
}
