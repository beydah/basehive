// Data grid: draws only the visible rows, is navigated with the keyboard and edited in place. Changes pile up and the caller saves them together.
// Keys: arrows, Shift to select, Ctrl+arrow jumps to the edge, Enter/F2 edits, Delete clears, Ctrl+C/V copies and pastes as a table.
import { msg, locale } from "./i18n.js";
import { h, icon, iconButton, openMenu, toast, textArea, textInput, button, copyText, formatDate } from "./core.js";

const ROW_HEIGHT = 32,
  HEAD = 34,
  GUTTER = 46;
export function typeKind(column) {
  const t = column.type ?? "";
  if (/\[\]$/.test(t)) return "array";
  if (column.enum) return "enum";
  if (/^jsonb?$/.test(t)) return "json";
  if (/^(smallint|integer|bigint|real|double precision|numeric|int[248]|float[48]|oid)/.test(t)) return "number";
  if (/^bool/.test(t)) return "boolean";
  if (/^(timestamp|date|time)/.test(t)) return "time";
  if (t === "uuid") return "uuid";
  return "text";
}
const WIDTHS = {
  number: 110,
  boolean: 90,
  enum: 140,
  time: 210,
  uuid: 288,
  json: 240,
  array: 200,
  text: 220,
};
export const toText = (value) =>
  value === null || value === undefined ? "" : typeof value === "object" ? JSON.stringify(value) : String(value);
/** Turns typed text into the value the API expects for the column type. */
export function convert(column, text) {
  const kind = typeKind(column);
  if (text === "" && kind !== "text") return null;
  if (kind === "json" || kind === "array") {
    try {
      return JSON.parse(text);
    } catch {
      if (kind === "array")
        return text
          .replace(/^\{|\}$/g, "")
          .split(",")
          .map((x) => x.trim().replace(/^"|"$/g, ""))
          .filter((x) => x !== "");
      throw new Error(msg("{0}: not valid JSON.", column.name));
    }
  }
  if (kind === "boolean") {
    const word = text.trim().toLocaleLowerCase(locale);
    if (["true", "t", "1", "yes", msg("true"), msg("yes")].includes(word)) return true;
    if (["false", "f", "0", "no", msg("no"), msg("false")].includes(word)) return false;
    throw new Error(msg("{0}: must be true or false.", column.name));
  }
  if (kind === "enum" && !column.enum.includes(text))
    throw new Error(msg("{0}: value not in the list ({1}).", column.name, text));
  if (kind === "number") {
    const digits = text.trim().replace(/\s/g, "");
    return /^-?\d{1,3}(\.\d{3})*,\d+$|^-?\d+,\d+$/.test(digits) ? digits.replaceAll(".", "").replace(",", ".") : digits;
  }
  return text;
}
const writeTime = (v) =>
  String(v)
    .replace("T", " ")
    .replace(/\.\d+(?=[+-]|$|Z)/, "");
let gridCount = 0;

/** options: {label, columns, rows, editable, selectable, rowNumbers, widths, onResize, order, onHeaderMenu(column), onEdit(count), onSelect(count), openRow(row), openRef(column, value), onContextMenu({row, column, value})} */
export function dataGrid(options) {
  const gridId = "grid" + ++gridCount,
    columns = options.columns,
    widths = options.widths ?? {},
    keyOf = (c) => c.key ?? c.name;
  let rows = options.rows,
    active = null,
    anchor = null,
    first = -1,
    last = -1,
    cellEditor = null,
    dragging = false;
  const selected = new Set(),
    dirty = new Map(),
    drawn = new Map();
  const grid = h("div.grid", {
      tabindex: 0,
      role: "grid",
      "aria-label": options.label,
      "aria-rowcount": rows.length + 1,
      "aria-colcount": columns.length,
      "aria-multiselectable": "true",
    }),
    inner = h("div.grid-inner"),
    header = h("div.grid-header", { role: "row" });
  const hasGutter = options.selectable !== false || options.rowNumbers,
    widthOf = (c) =>
      widths[c.name] ??
      Math.max(
        WIDTHS[typeKind(c)],
        Math.min(
          300,
          Math.ceil(
            c.name.length * 7.7 +
              Math.min(c.type?.length ?? 0, 11) * 6.7 +
              (c.pk || c.fk ? 19 : 0) +
              (options.onHeaderMenu ? 60 : 26),
          ),
        ),
      ),
    leftOf = (i) => (hasGutter ? GUTTER : 0) + columns.slice(0, i).reduce((a, c) => a + widthOf(c), 0);
  const value = (r, c) => {
    const changes = dirty.get(r);
    return changes && keyOf(c) in changes ? changes[keyOf(c)] : rows[r]?.[keyOf(c)];
  };
  const isDirty = (r, c) => {
    const changes = dirty.get(r);
    return !!changes && keyOf(c) in changes;
  };

  function fillCell(box, r, i) {
    const column = columns[i],
      v = value(r, column),
      kind = typeKind(column);
    box.className =
      "grid-cell" +
      (kind === "number" ? " num" : ["uuid", "json", "array"].includes(kind) ? " code-cell" : "") +
      (v === null || v === undefined ? " pad-v" : "") +
      (isDirty(r, column) ? " dirty" : "") +
      (inRange(r, i) ? " search-row" : "") +
      (active?.r === r && active.i === i ? " grow" : "");
    box.setAttribute("aria-selected", String(inRange(r, i)));
    box.replaceChildren();
    const expand = i === 0 && options.openRow && !column.fk && expandButton(r);
    if (v === null || v === undefined) {
      box.textContent = v === undefined ? msg("default") : "NULL";
      if (expand) box.append(expand);
      return;
    }
    const text = toText(v);
    if (kind === "enum") box.append(h("span.chip", {}, text));
    else box.textContent = (kind === "time" ? writeTime(text) : text).slice(0, 300).replace(/\n/g, " ⏎ ");
    box.title = kind === "time" && /T|:/.test(text) ? formatDate(text) : text.length > 28 ? text.slice(0, 700) : "";
    if (expand) box.append(expand);
    if (column.fk && options.openRef)
      box.append(
        h(
          "button.glyph.fk",
          {
            type: "button",
            tabindex: -1,
            "aria-label": msg("Open in {0}", column.fk.table),
            title: msg("Open in {0}", column.fk.table),
            onclick: (e) => {
              e.stopPropagation();
              options.openRef(column, v);
            },
          },
          icon("go", 13),
        ),
      );
  }
  const expandButton = (r) =>
    h(
      "button.glyph.fk.expand",
      {
        type: "button",
        tabindex: -1,
        "aria-label": msg("Open row"),
        title: msg("Open row") + " (Shift Enter)",
        onclick: (e) => {
          e.stopPropagation();
          options.openRow(rows[r], r);
        },
      },
      icon("expand", 13),
    );
  function renderRow(r) {
    const row = h("div.grid-row", {
      role: "row",
      "aria-rowindex": r + 2,
      class: selected.has(r) ? "selected" : "",
      style: { transform: `translateY(${HEAD + r * ROW_HEIGHT}px)` },
    });
    if (hasGutter)
      row.append(
        h(
          "div.grid-check",
          {},
          options.rowNumbers
            ? h("span.no", {}, r + 1)
            : h("input", {
                type: "checkbox",
                tabindex: -1,
                "aria-label": msg("Select row {0}", r + 1),
                checked: selected.has(r),
                onclick: (e) => {
                  e.stopPropagation();
                  selectRow(r, e.target.checked, e.shiftKey);
                },
              }),
        ),
      );
    columns.forEach((c, i) => {
      const d = h("div", {
        role: "gridcell",
        id: `${gridId}-${r}-${i}`,
        "aria-colindex": i + 1,
        style: { width: widthOf(c) + "px" },
      });
      d.dataset.r = r;
      d.dataset.i = i;
      fillCell(d, r, i);
      row.append(d);
    });
    return row;
  }
  function render(all) {
    const from = Math.max(0, Math.floor((grid.scrollTop - 200) / ROW_HEIGHT)),
      to = Math.min(rows.length, Math.ceil((grid.scrollTop + (grid.clientHeight || 800) + 260) / ROW_HEIGHT));
    if (!all && from === first && to === last) return;
    if (all) {
      for (const x of drawn.values()) x.remove();
      drawn.clear();
    }
    for (const [r, x] of drawn)
      if (r < from || r >= to) {
        x.remove();
        drawn.delete(r);
      }
    const added = document.createDocumentFragment();
    for (let r = from; r < to; r++)
      if (!drawn.has(r)) {
        const x = renderRow(r);
        drawn.set(r, x);
        added.append(x);
      }
    inner.append(added);
    first = from;
    last = to;
  }
  const cellAt = (r, i) => drawn.get(r)?.children[i + (hasGutter ? 1 : 0)];
  const repaint = () => {
    for (const [r, x] of drawn) {
      x.classList.toggle("selected", selected.has(r));
      const check = x.querySelector(".grid-check input");
      if (check) check.checked = selected.has(r);
      columns.forEach((_, i) => fillCell(cellAt(r, i), r, i));
    }
  };
  function renderHead() {
    header.replaceChildren(
      ...(hasGutter
        ? [
            h(
              "div.grid-check",
              {},
              !options.rowNumbers &&
                h("input", {
                  type: "checkbox",
                  "aria-label": msg("Select all rows on this page"),
                  onchange: (e) => {
                    selected.clear();
                    if (e.target.checked) rows.forEach((_, i) => selected.add(i));
                    repaint();
                    options.onSelect?.(selected.size);
                  },
                }),
            ),
          ]
        : []),
      ...columns.map((c, i) => {
        const sort = options.order?.find((x) => x[0] === c.name),
          grip = h("span.grip", { "aria-hidden": "true" });
        const head = h(
          "div.grid-head",
          {
            role: "columnheader",
            "aria-colindex": i + 1,
            "aria-sort": sort ? (sort[1] ? "descending" : "ascending") : null,
            title: [c.name, c.type, c.comment].filter(Boolean).join(" · "),
            style: { width: widthOf(c) + "px" },
          },
          c.pk && icon("key", 13, "key-col"),
          c.fk && icon("link", 13),
          h("span.truncate", {}, c.name),
          h("small", {}, c.type),
          sort && icon(sort[1] ? "down" : "up", 13),
          options.onHeaderMenu &&
            iconButton("down", msg("{0} column actions", c.name), (d) => openMenu(d, options.onHeaderMenu(c))),
          grip,
        );
        grip.onpointerdown = (e) => {
          e.preventDefault();
          e.stopPropagation();
          grip.setPointerCapture(e.pointerId);
          grip.classList.add("drag");
          const x0 = e.clientX,
            w0 = widthOf(c);
          grip.onpointermove = (m) => {
            widths[c.name] = Math.max(60, Math.min(900, w0 + m.clientX - x0));
            head.style.width = widths[c.name] + "px";
            for (const r of drawn.keys()) cellAt(r, i).style.width = widths[c.name] + "px";
          };
          grip.onpointerup = () => {
            grip.onpointermove = null;
            grip.classList.remove("drag");
            updateSize();
            options.onResize?.(widths);
          };
        };
        grip.ondblclick = () => {
          widths[c.name] = Math.max(
            70,
            Math.min(
              620,
              Math.max(
                c.name.length * 8 + 80,
                ...rows.slice(0, 200).map((r) => toText(r[keyOf(c)]).slice(0, 90).length * 7.4 + 24),
              ),
            ),
          );
          renderHead();
          render(true);
          updateSize();
          options.onResize?.(widths);
        };
        return head;
      }),
    );
  }
  const updateSize = () => {
    inner.style.height = HEAD + rows.length * ROW_HEIGHT + "px";
    inner.style.width = leftOf(columns.length) + "px";
  };

  // ---- selection ----
  const range = () =>
    active && {
      r1: Math.min(active.r, anchor.r),
      r2: Math.max(active.r, anchor.r),
      i1: Math.min(active.i, anchor.i),
      i2: Math.max(active.i, anchor.i),
    };
  function inRange(r, i) {
    if (!active || !anchor || (active.r === anchor.r && active.i === anchor.i)) return false;
    const a = range();
    return r >= a.r1 && r <= a.r2 && i >= a.i1 && i <= a.i2;
  }
  function moveTo(r, i, extend) {
    if (!rows.length || !columns.length) return;
    active = {
      r: Math.max(0, Math.min(rows.length - 1, r)),
      i: Math.max(0, Math.min(columns.length - 1, i)),
    };
    if (!extend || !anchor) anchor = { ...active };
    const y = active.r * ROW_HEIGHT,
      x = leftOf(active.i),
      w = widthOf(columns[active.i]),
      k = hasGutter ? GUTTER : 0;
    if (y < grid.scrollTop) grid.scrollTop = y;
    else if (y + ROW_HEIGHT + HEAD > grid.scrollTop + grid.clientHeight)
      grid.scrollTop = y + ROW_HEIGHT + HEAD - grid.clientHeight + 2;
    if (x - k < grid.scrollLeft) grid.scrollLeft = x - k;
    else if (x + w > grid.scrollLeft + grid.clientWidth)
      grid.scrollLeft = Math.min(x - k, x + w - grid.clientWidth + 2);
    render();
    repaint();
    grid.setAttribute("aria-activedescendant", `${gridId}-${active.r}-${active.i}`);
  }
  let lastPicked = 0;
  function selectRow(r, checked, extend) {
    const [a, b] = extend ? [Math.min(r, lastPicked), Math.max(r, lastPicked)] : [r, r];
    for (let x = a; x <= b; x++) checked ? selected.add(x) : selected.delete(x);
    lastPicked = r;
    repaint();
    options.onSelect?.(selected.size);
  }

  // ---- editing ----
  function setCell(r, i, v) {
    const column = columns[i],
      key = keyOf(column),
      previous = rows[r][key];
    const changes = dirty.get(r) ?? {};
    if (v === previous || (v !== null && previous !== null && previous !== undefined && toText(v) === toText(previous)))
      delete changes[key];
    else changes[key] = v;
    Object.keys(changes).length ? dirty.set(r, changes) : dirty.delete(r);
    const box = cellAt(r, i);
    if (box) fillCell(box, r, i);
    options.onEdit?.(dirty.size);
  }
  const isWritable = (c) => options.editable && !c.readOnlyReason;
  function closeEditor(refocus = true) {
    if (!cellEditor) return;
    const node = cellEditor;
    cellEditor = null;
    node.remove();
    if (refocus) grid.focus({ preventScroll: true });
  }
  function startEdit(r, i, initial) {
    const column = columns[i],
      kind = typeKind(column),
      v = value(r, column);
    if (!options.editable) return options.openRow?.(rows[r], r);
    if (column.readOnlyReason) return toast(column.readOnlyReason, true);
    moveTo(r, i);
    const box = cellAt(r, i);
    if (kind === "boolean" || kind === "enum") {
      const choices =
        kind === "boolean"
          ? [
              [true, "true"],
              [false, "false"],
            ]
          : column.enum.map((x) => [x, x]);
      return void openMenu(box, [
        ...choices.map(([x, name]) => ({
          label: name,
          selected: x === v,
          run: () => {
            setCell(r, i, x);
            grid.focus({ preventScroll: true });
          },
        })),
        column.nullable && "-",
        column.nullable && {
          label: "NULL",
          selected: v === null,
          run: () => {
            setCell(r, i, null);
            grid.focus({ preventScroll: true });
          },
        },
      ]);
    }
    const text = toText(v),
      large = kind === "json" || (kind === "text" && (text.length > 60 || text.includes("\n")));
    const input = large
      ? textArea({
          class: kind === "json" ? "mono" : "",
          rows: 8,
          "aria-label": column.name,
        })
      : textInput({ "aria-label": column.name });
    input.value = initial ?? (kind === "json" && v !== null && v !== undefined ? JSON.stringify(v, null, 2) : text);
    let done = false;
    const finish = (dr, di) => {
      if (done) return;
      let x;
      try {
        x =
          input.value === text && v !== null && v !== undefined
            ? v
            : input.value === "" && (v === null || v === undefined)
              ? v
              : convert(column, input.value);
      } catch (e) {
        return toast(e.message, true);
      }
      done = true;
      closeEditor();
      if (x !== v) setCell(r, i, x);
      if (dr || di) moveTo(r + dr, i + di);
    };
    const cancel = () => {
      done = true;
      closeEditor();
    };
    cellEditor = h(
      "div.grid-editor",
      {
        class: large ? "wide-field" : "",
        style: {
          left:
            Math.max(grid.scrollLeft + 4, Math.min(leftOf(i), large ? grid.scrollLeft + grid.clientWidth - 400 : 1e9)) +
            "px",
          top: HEAD + r * ROW_HEIGHT + "px",
          ...(large ? {} : { width: Math.max(widthOf(column), 130) + "px" }),
        },
      },
      input,
      large &&
        h(
          "div.row",
          {},
          column.nullable &&
            button(
              msg("Set to NULL"),
              () => {
                done = true;
                closeEditor();
                setCell(r, i, null);
              },
              "small",
            ),
          h(
            "span.push.row",
            {},
            button(msg("Cancel"), cancel, "small"),
            button(msg("OK"), () => finish(0, 0), "small primary"),
          ),
        ),
    );
    input.onkeydown = (e) => {
      e.stopPropagation();
      if (e.key === "Escape") {
        e.preventDefault();
        cancel();
      } else if (e.key === "Enter" && (!large || e.ctrlKey || e.metaKey) && !e.isComposing) {
        e.preventDefault();
        finish(1, 0);
      } else if (e.key === "Tab" && !large) {
        e.preventDefault();
        finish(0, e.shiftKey ? -1 : 1);
      }
    };
    input.onpaste = (e) => e.stopPropagation();
    input.oncopy = (e) => e.stopPropagation();
    if (!large) input.onblur = () => finish(0, 0);
    inner.append(cellEditor);
    if (large && HEAD + r * ROW_HEIGHT + cellEditor.offsetHeight > grid.scrollTop + grid.clientHeight)
      cellEditor.style.top =
        Math.max(grid.scrollTop + HEAD, grid.scrollTop + grid.clientHeight - cellEditor.offsetHeight - 6) + "px";
    input.focus({ preventScroll: true });
    input.setSelectionRange(input.value.length, input.value.length); // the next letter must not wipe the cell
  }
  const tsvCell = (x) => (/[\t\n"]/.test(x) ? `"${x.replaceAll('"', '""')}"` : x);
  const selectionAsTsv = () => {
    const a = range(),
      lines = [];
    if (a.r1 === a.r2 && a.i1 === a.i2) return toText(value(a.r1, columns[a.i1]));
    for (let r = a.r1; r <= a.r2; r++)
      lines.push(
        columns
          .slice(a.i1, a.i2 + 1)
          .map((c) => tsvCell(toText(value(r, c))))
          .join("\t"),
      );
    return lines.join("\n");
  };
  function pasteText(text) {
    const table = [];
    let line = [""],
      inQuotes = false;
    for (let i = 0; i < text.length; i++) {
      const char = text[i];
      if (inQuotes) {
        if (char === '"') {
          if (text[i + 1] === '"') {
            line[line.length - 1] += '"';
            i++;
          } else inQuotes = false;
        } else line[line.length - 1] += char;
      } else if (char === '"' && line.at(-1) === "") inQuotes = true;
      else if (char === "\t") line.push("");
      else if (char === "\n") {
        table.push(line);
        line = [""];
      } else if (char !== "\r") line[line.length - 1] += char;
    }
    if (line.length > 1 || line[0] !== "") table.push(line);
    const a = range(),
      single = table.length === 1 && table[0].length === 1,
      targets = [];
    if (single) for (let r = a.r1; r <= a.r2; r++) for (let i = a.i1; i <= a.i2; i++) targets.push([r, i, table[0][0]]);
    else
      table.forEach((x, dr) =>
        x.forEach((v, di) => {
          if (a.r1 + dr < rows.length && a.i1 + di < columns.length) targets.push([a.r1 + dr, a.i1 + di, v]);
        }),
      );
    let skipped = 0;
    const writes = [];
    for (const [r, i, v] of targets) {
      if (!isWritable(columns[i])) {
        skipped++;
        continue;
      }
      writes.push([r, i, v === "NULL" && columns[i].nullable ? null : convert(columns[i], v)]);
    } // convert everything first: if one value is invalid, nothing is written
    for (const x of writes) setCell(...x);
    if (skipped) toast(msg("{0} {0|cell|cells} skipped because the column cannot be edited", skipped), true);
  }
  grid.addEventListener("copy", (e) => {
    if (!active || cellEditor) return;
    e.preventDefault();
    e.clipboardData.setData("text/plain", selectionAsTsv());
    const a = range();
    toast(msg("{0} {0|cell|cells} copied", (a.r2 - a.r1 + 1) * (a.i2 - a.i1 + 1)));
  });
  grid.addEventListener("paste", (e) => {
    if (!active || cellEditor || !options.editable) return;
    e.preventDefault();
    try {
      pasteText(e.clipboardData.getData("text/plain"));
    } catch (x) {
      toast(x.message, true);
    }
  });
  grid.addEventListener("keydown", (e) => {
    if (e.target !== grid) return;
    const ctrl = e.ctrlKey || e.metaKey,
      a = active ?? { r: 0, i: 0 },
      pageRows = Math.max(1, Math.floor((grid.clientHeight - HEAD) / ROW_HEIGHT) - 1);
    const step = {
      ArrowDown: [ctrl ? 1e9 : 1, 0],
      ArrowUp: [ctrl ? -1e9 : -1, 0],
      ArrowRight: [0, ctrl ? 1e9 : 1],
      ArrowLeft: [0, ctrl ? -1e9 : -1],
      PageDown: [pageRows, 0],
      PageUp: [-pageRows, 0],
    }[e.key];
    if (step) {
      e.preventDefault();
      active ? moveTo(a.r + step[0], a.i + step[1], e.shiftKey) : moveTo(0, 0);
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      moveTo(ctrl ? (e.key === "Home" ? 0 : 1e9) : a.r, e.key === "Home" ? 0 : 1e9, e.shiftKey);
    } else if (!active) return;
    else if (e.key === "Enter" && e.shiftKey) {
      e.preventDefault();
      options.openRow?.(rows[a.r], a.r);
    } else if (e.key === "Enter" || e.key === "F2") {
      e.preventDefault();
      startEdit(a.r, a.i);
    } else if (e.key === " " && options.selectable !== false && !options.rowNumbers) {
      e.preventDefault();
      selectRow(a.r, !selected.has(a.r));
    } else if (ctrl && e.key.toLowerCase() === "a") {
      e.preventDefault();
      anchor = { r: 0, i: 0 };
      active = { r: rows.length - 1, i: columns.length - 1 };
      repaint();
    } else if ((e.key === "Delete" || e.key === "Backspace") && options.editable) {
      e.preventDefault();
      const area = range();
      for (let r = area.r1; r <= area.r2; r++)
        for (let i = area.i1; i <= area.i2; i++)
          if (isWritable(columns[i])) {
            if (columns[i].nullable) setCell(r, i, null);
            else if (typeKind(columns[i]) === "text") setCell(r, i, "");
            else toast(msg("{0} is required", columns[i].name), true);
          }
    } else if (e.key === "Escape") {
      anchor = { ...active };
      repaint();
    } else if (
      e.key.length === 1 &&
      !ctrl &&
      !e.altKey &&
      options.editable &&
      !["boolean", "enum", "json"].includes(typeKind(columns[a.i]))
    ) {
      e.preventDefault();
      startEdit(a.r, a.i, e.key);
    }
  });
  const positionOf = (e) => {
    const box = e.target.closest?.(".grid-cell");
    return box && inner.contains(box) ? { r: +box.dataset.r, i: +box.dataset.i } : null;
  };
  inner.addEventListener("pointerdown", (e) => {
    if (e.target.closest(".grid-editor,button,input")) return;
    const pos = positionOf(e);
    if (!pos) return;
    if (cellEditor) cellEditor.querySelector(".wide-field textarea") ? null : closeEditor();
    if (e.button === 2 && inRange(pos.r, pos.i)) return;
    dragging = e.button === 0 && e.pointerType === "mouse";
    moveTo(pos.r, pos.i, e.shiftKey);
  });
  inner.addEventListener("pointermove", (e) => {
    if (!dragging || !(e.buttons & 1)) return;
    const pos = positionOf(e);
    if (pos && (pos.r !== active.r || pos.i !== active.i)) moveTo(pos.r, pos.i, true);
  });
  const listeners = new AbortController();
  addEventListener("pointerup", () => (dragging = false), {
    signal: listeners.signal,
  });
  inner.addEventListener("dblclick", (e) => {
    const pos = positionOf(e);
    if (pos && !e.target.closest("button")) startEdit(pos.r, pos.i);
  });
  inner.addEventListener("contextmenu", (e) => {
    const pos = positionOf(e);
    if (!pos) return;
    e.preventDefault();
    const column = columns[pos.i],
      current = value(pos.r, column);
    openMenu({ getBoundingClientRect: () => new DOMRect(e.clientX, e.clientY, 0, 0) }, [
      {
        label: msg("Copy"),
        icon: "copy",
        shortHint: "Ctrl C",
        run: () => copyText(selectionAsTsv()),
      },
      isWritable(column) && {
        label: msg("Edit"),
        icon: "write",
        shortHint: "Enter",
        run: () => startEdit(pos.r, pos.i),
      },
      isWritable(column) &&
        column.nullable &&
        current !== null && {
          label: msg("Set to NULL"),
          icon: "diamond",
          run: () => setCell(pos.r, pos.i, null),
        },
      isDirty(pos.r, column) && {
        label: msg("Undo change"),
        icon: "reload",
        run: () => setCell(pos.r, pos.i, rows[pos.r][keyOf(column)]),
      },
      ...(options.onContextMenu?.({ row: rows[pos.r], r: pos.r, column, value: current }) ?? []),
    ]);
  });
  let frame;
  grid.addEventListener(
    "scroll",
    () => {
      frame ??= requestAnimationFrame(() => {
        frame = null;
        render();
      });
    },
    { passive: true },
  );
  const resizeObs = new ResizeObserver(() => render());
  resizeObs.observe(grid);

  renderHead();
  updateSize();
  inner.prepend(header);
  grid.append(inner);
  render(true);
  // Reached with the Tab key: show where the arrow keys start
  grid.addEventListener("focus", () => {
    if (!active && rows.length && grid.matches(":focus-visible")) moveTo(0, 0);
  });
  Object.assign(grid, {
    dirty,
    selected,
    moveTo,
    position: () => active && { ...active },
    discardChanges() {
      dirty.clear();
      repaint();
      options.onEdit?.(0);
    },
    row: (r) => rows[r],
    destroy: () => {
      resizeObs.disconnect();
      listeners.abort();
    },
  });
  return grid;
}
