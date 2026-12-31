// Imports CSV and Excel files into a table. The file is read in the browser and rows are sent in batches of 2000.
import { msg, lang, locale, serverText } from "./i18n.js";
import {
  h,
  icon,
  button,
  field,
  textInput,
  checkbox,
  selectBox,
  dialog,
  toast,
  formatBytes,
  fold,
  q,
  quoteIdent,
  flatten,
} from "./core.js";
import { state } from "./shell.js";
import { migrate, TYPES } from "./structure.js";
import { convert, typeKind } from "./grid.js";

/** RFC 4180 CSV; the separator is detected. Returns an array of rows (text). */
export function parseCsv(text) {
  text = text.replace(/^\uFEFF/, "");
  const sample = text
      .slice(0, 20000)
      .replace(/"(?:[^"]|"")*"/g, "")
      .split(/\r?\n/)
      .slice(0, 10),
    separator = [",", ";", "\t", "|"]
      .map((a) => [a, Math.min(...sample.filter(Boolean).map((s) => s.split(a).length))])
      .sort((a, b) => b[1] - a[1])[0][0];
  const rows = [];
  let row = [],
    i = 0;
  const n = text.length;
  while (i <= n) {
    let value = "";
    if (text[i] === '"') {
      for (i++; i < n; i++) {
        if (text[i] === '"') {
          if (text[i + 1] === '"') {
            value += '"';
            i++;
          } else {
            i++;
            break;
          }
        } else value += text[i];
      }
      while (i < n && text[i] !== separator && text[i] !== "\n" && text[i] !== "\r") value += text[i++];
    } else {
      let j = i;
      while (j < n && text[j] !== separator && text[j] !== "\n" && text[j] !== "\r") j++;
      value = text.slice(i, j);
      i = j;
    }
    row.push(value);
    if (i >= n) {
      if (row.length > 1 || row[0] !== "") rows.push(row);
      break;
    }
    if (text[i] === separator) {
      i++;
      continue;
    }
    if (text[i] === "\r") i++;
    if (text[i] === "\n") i++;
    rows.push(row);
    row = [];
  }
  return rows.filter((r) => r.some((x) => x !== ""));
}

// ---- xlsx: zip + xml, no library ----
async function unzip(file) {
  const view = new DataView(await file.arrayBuffer()),
    decoder = new TextDecoder();
  let eocd = view.byteLength - 22;
  while (eocd >= 0 && view.getUint32(eocd, true) !== 0x06054b50) eocd--;
  if (eocd < 0) throw new Error(msg("Could not open the file. It must be saved as .xlsx."));
  const entries = new Map();
  let p = view.getUint32(eocd + 16, true);
  for (let i = 0, n = view.getUint16(eocd + 10, true); i < n; i++) {
    const nl = view.getUint16(p + 28, true);
    entries.set(decoder.decode(new Uint8Array(view.buffer, p + 46, nl)), {
      y: view.getUint16(p + 10, true),
      s: view.getUint32(p + 20, true),
      open: view.getUint32(p + 24, true),
      o: view.getUint32(p + 42, true),
    });
    p += 46 + nl + view.getUint16(p + 30, true) + view.getUint16(p + 32, true);
  }
  return async (name) => {
    const x = entries.get(name);
    if (!x) return null;
    if (x.open > 200e6) throw new Error(msg("The sheet is too large. Save it as CSV and try again."));
    const start = x.o + 30 + view.getUint16(x.o + 26, true) + view.getUint16(x.o + 28, true),
      bytes = new Uint8Array(view.buffer, start, x.s);
    if (x.y === 0) return decoder.decode(bytes);
    return new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).text();
  };
}
const xml = (text) => new DOMParser().parseFromString(text, "application/xml"),
  byTag = (n, name) => [...n.getElementsByTagNameNS("*", name)];
export async function readXlsx(file) {
  const readEntry = await unzip(file),
    wb = await readEntry("xl/workbook.xml"),
    rel = await readEntry("xl/_rels/workbook.xml.rels");
  if (!wb || !rel) throw new Error(msg("Could not read the Excel file."));
  const workbook = xml(wb),
    targets = Object.fromEntries(
      byTag(xml(rel), "Relationship").map((x) => [
        x.getAttribute("Id"),
        x.getAttribute("Target").replace(/^\/?(xl\/)?/, "xl/"),
      ]),
    ),
    date1904 = byTag(workbook, "workbookPr")[0]?.getAttribute("date1904") === "1";
  const sharedXml = await readEntry("xl/sharedStrings.xml"),
    sharedStrings = sharedXml
      ? byTag(xml(sharedXml), "si").map((x) =>
          byTag(x, "t")
            .filter((y) => y.parentNode.localName !== "rPh")
            .map((y) => y.textContent)
            .join(""),
        )
      : [],
    stylesXml = await readEntry("xl/styles.xml");
  let dateStyles = [];
  if (stylesXml) {
    const x = xml(stylesXml),
      own = Object.fromEntries(
        byTag(x, "numFmt").map((y) => [y.getAttribute("numFmtId"), y.getAttribute("formatCode")]),
      );
    dateStyles = byTag(byTag(x, "cellXfs")[0] ?? x, "xf").map((y) => {
      const n = +y.getAttribute("numFmtId"),
        k = own[n]?.replace(/"[^"]*"|\[[^\]]*\]|\\./g, "");
      return (n >= 14 && n <= 22) || (n >= 45 && n <= 47) || (k && /[ymdhs]/i.test(k))
        ? n === 14 || n === 15 || n === 16 || n === 17 || (k && !/[hs]/i.test(k))
          ? "g"
          : "z"
        : "";
    });
  }
  const excelDate = (n, style) => {
    const d = new Date(Math.round((n + (date1904 ? 1462 : 0) - 25569) * 86400000));
    return style === "g"
      ? d.toISOString().slice(0, 10)
      : n < 1
        ? d.toISOString().slice(11, 19)
        : d.toISOString().slice(0, 19).replace("T", " ");
  };
  const sheets = byTag(workbook, "sheet").map((x) => ({
    label: x.getAttribute("name"),
    path: targets[
      x.getAttributeNS("http://schemas.openxmlformats.org/officeDocument/2006/relationships", "id") ??
        x.getAttribute("r:id")
    ],
  }));
  return sheets.map((s) => ({
    label: s.label,
    read: async () => {
      const sheetXml = await readEntry(s.path),
        rows = [];
      if (!sheetXml) return rows;
      for (const r of byTag(xml(sheetXml), "row")) {
        const row = [];
        for (const c of byTag(r, "c")) {
          const ref = c.getAttribute("r")?.match(/^[A-Z]+/)?.[0],
            i = ref ? [...ref].reduce((a, x) => a * 26 + x.charCodeAt(0) - 64, 0) - 1 : row.length,
            t = c.getAttribute("t"),
            v = byTag(c, "v")[0]?.textContent;
          let value = "";
          if (t === "s") value = sharedStrings[+v] ?? "";
          else if (t === "inlineStr")
            value = byTag(c, "t")
              .map((x) => x.textContent)
              .join("");
          else if (t === "b") value = v === "1" ? "true" : "false";
          else if (t === "e") value = "";
          else if (v !== undefined) {
            const style = dateStyles[+c.getAttribute("s")];
            value = style && t !== "str" ? excelDate(+v, style) : t === "str" ? v : String(+v);
          }
          while (row.length < i) row.push("");
          row[i] = value;
        }
        if (row.some((x) => x !== "")) rows.push(row);
      }
      const width = Math.max(0, ...rows.map((x) => x.length));
      for (const x of rows) while (x.length < width) x.push("");
      return rows;
    },
  }));
}

const DOTTED_DATE = /^(\d{1,2})[./](\d{1,2})[./](\d{4})(?:\s+(\d{1,2}:\d{2}(?::\d{2})?))?$/,
  toIsoDate = (x) => {
    const m = x.match(DOTTED_DATE);
    return m ? `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}${m[4] ? " " + m[4] : ""}` : x;
  };
// The words convert() in grid.js reads as a boolean; 1/0 and t/f alone do not make a column boolean
const BOOLEAN_WORDS = ["true", "false", "yes", "no", msg("true"), msg("false"), msg("yes"), msg("no")];
/** Suggests a column type from its values. */
export function guessType(values) {
  const filled = values.filter((x) => x !== "" && x !== undefined);
  if (!filled.length) return "text";
  const always = (r) => filled.every((x) => r.test(x));
  if (filled.every((x) => BOOLEAN_WORDS.includes(x.trim().toLocaleLowerCase(locale)))) return "boolean";
  if (always(/^-?(0|[1-9]\d{0,14})$/)) return "bigint"; // leading zeros (phone, postal code) stay text
  if (always(/^-?(0|[1-9]\d{0,14})([.,]\d+)?$/) || always(/^-?\d{1,3}(\.\d{3})+(,\d+)?$/)) return "numeric";
  if (always(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)) return "uuid";
  if (filled.every((x) => /^\d{4}-\d{2}-\d{2}$/.test(x) || (DOTTED_DATE.test(x) && !x.includes(":")))) return "date";
  if (filled.every((x) => /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(x) || DOTTED_DATE.test(x))) return "timestamptz";
  if (
    filled.every((x) => {
      if (!/^[[{]/.test(x)) return false;
      try {
        JSON.parse(x);
        return true;
      } catch {
        return false;
      }
    })
  )
    return "jsonb";
  return "text";
}
const columnName = (x, i) =>
  fold(x)
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .replace(/^(\d)/, "c_$1")
    .slice(0, 50) || `column_${i + 1}`;

export async function importDialog(ctx, t) {
  const accept = ".csv,.tsv,.txt,.xlsx",
    fileInput = h("input", { type: "file", accept: accept, hidden: true }),
    dropZone = h(
      "div.drop-zone",
      {},
      icon("upload", 24),
      h("p", {}, msg("Drop a CSV or Excel (.xlsx) file here")),
      button(msg("Choose file"), () => fileInput.click()),
      h("p.hint", {}, msg("The first row must contain the headers. The file is read in your browser.")),
    ),
    wrap = h("div.stack", {}, fileInput, dropZone),
    progress = h("span.mute");
  let rows = null,
    headers = [],
    mappings = [],
    file,
    sheetName;
  const isNew = !t,
    tableName = textInput({ class: "mono", required: true }),
    upsert =
      t && t.pk.length
        ? checkbox(
            msg("Overwrite rows that have the same key"),
            false,
            msg("Key: {0}. When off, rows that already exist are skipped.", t.pk.join(", ")),
          )
        : null;
  async function readFile(picked) {
    file = picked;
    dropZone.replaceChildren(h("p", {}, msg("Reading…")));
    if (picked.size > 60e6) throw new Error(msg("The file is larger than 60 MB. Split it and try again."));
    if (/\.xls$/i.test(picked.name))
      throw new Error(msg("The old .xls format cannot be read. In Excel, use “Save as” and pick .xlsx or CSV."));
    if (/\.xlsx$/i.test(picked.name)) {
      const sheets = await readXlsx(picked);
      let parsed = [];
      for (const x of sheets) {
        parsed = await x.read();
        sheetName = x.label;
        if (parsed.length) break;
      }
      const sheetSelect =
        sheets.length > 1 &&
        selectBox(
          sheets.map((x) => [x.label, x.label]),
          sheetName,
          async (v) => {
            sheetName = v;
            showPreview(await sheets.find((x) => x.label === v).read(), sheetSelect);
          },
        );
      return showPreview(parsed, sheetSelect);
    }
    const buffer = await picked.arrayBuffer();
    let text;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    } catch {
      text = new TextDecoder(lang === "tr" ? "windows-1254" : "windows-1252").decode(buffer);
    } // CSV files from old Excel versions
    showPreview(parseCsv(text));
  }
  function showPreview(parsed, sheetSelect) {
    if (parsed.length < 2) throw new Error(msg("The file needs a header row and at least one data row."));
    headers = parsed[0].map((x) => x.trim());
    rows = parsed.slice(1);
    const taken = new Set(),
      names = headers.map((b, i) => {
        let n = columnName(b, i),
          k = 2;
        const a = n;
        while (taken.has(n)) n = `${a}_${k++}`;
        taken.add(n);
        return n;
      });
    if (isNew) {
      tableName.value ||= columnName(file.name.replace(/\.\w+$/, ""), 0);
      mappings = names.map((n, i) => ({
        include: checkbox("", !!headers[i] || rows.some((x) => x[i])),
        name: textInput({
          class: "mono",
          value: n,
          "aria-label": msg("Name of column {0}", headers[i]),
        }),
        type: selectBox(TYPES, guessType(rows.slice(0, 3000).map((x) => x[i] ?? "")), undefined, {
          "aria-label": msg("Type of {0}", headers[i]),
        }),
      }));
    } else {
      const writable = t.columns.filter((x) => !x.generated);
      mappings = headers.map((b, i) => {
        const match = writable.find((x) => fold(x.name) === fold(b) || columnName(x.name, 0) === names[i]);
        return {
          target: selectBox(
            [["", msg("Skip")], ...writable.map((x) => [x.name, x.name, x.type])],
            match?.name ?? "",
            undefined,
            {
              "aria-label": msg("Target column for {0}", b),
            },
          ),
        };
      });
    }
    wrap.replaceChildren(
      ...flatten([
        h(
          "div.row",
          {},
          icon("file", 17),
          h("strong", {}, file.name),
          h(
            "span.mute",
            {},
            msg("{0} {0|row|rows}, {1} {1|column|columns}, {2}", rows.length, headers.length, formatBytes(file.size)),
          ),
          sheetSelect,
          h(
            "span.push",
            {},
            button(msg("Another file"), () => fileInput.click(), "small"),
          ),
        ),
        isNew &&
          field(
            msg("Table name"),
            tableName,
            msg("Row level security is on from the start; apps see nothing until you add a policy."),
          ),
        h(
          "div.preview.mono-2",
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
                [
                  isNew && msg("Include"),
                  msg("Header in the file"),
                  isNew ? msg("Column name") : msg("Column in the table"),
                  isNew && msg("Type"),
                  msg("Example"),
                ]
                  .filter(Boolean)
                  .map((x) => h("th", {}, x)),
              ),
            ),
            h(
              "tbody",
              {},
              headers.map((b, i) =>
                h(
                  "tr",
                  {},
                  isNew && h("td", {}, mappings[i].include),
                  h("td", {}, b || h("span.mute", {}, msg("Column {0}", i + 1))),
                  h("td", {}, isNew ? mappings[i].name : mappings[i].target),
                  isNew && h("td", {}, mappings[i].type),
                  h(
                    "td.mute",
                    {},
                    rows
                      .slice(0, 40)
                      .map((x) => x[i])
                      .filter(Boolean)
                      .slice(0, 3)
                      .join(" · ")
                      .slice(0, 80),
                  ),
                ),
              ),
            ),
          ),
        ),
        upsert,
        progress,
        fileInput,
      ]),
    );
  }
  let created = false,
    sent = 0,
    written = 0;
  fileInput.onchange = () => {
    const f = fileInput.files[0];
    fileInput.value = "";
    if (f) loadFile(f);
  };
  const loadFile = (f) => {
    sent = written = 0; // another file starts from its first row
    return readFile(f).catch((e) => {
      toast(e.message, true);
      if (!rows)
        dropZone.replaceChildren(
          icon("upload", 24),
          h("p", {}, e.message),
          button(msg("Choose another file"), () => fileInput.click()),
        );
    });
  };
  dropZone.ondragover = (e) => {
    e.preventDefault();
    dropZone.classList.add("hovering");
  };
  dropZone.ondragleave = () => dropZone.classList.remove("hovering");
  dropZone.ondrop = (e) => {
    e.preventDefault();
    dropZone.classList.remove("hovering");
    const f = e.dataTransfer.files[0];
    if (f) loadFile(f);
  };
  const done = await dialog(t ? msg("Import into {0}", t.name) : msg("Create table from a file"), wrap, {
    cls: "wide",
    primary: msg("Import"),
    save: async () => {
      if (!rows) throw new Error(msg("Choose a file first."));
      let chosen;
      const targetName = t?.name ?? tableName.value.trim();
      if (isNew) {
        chosen = mappings
          .map((x, i) => ({
            i,
            name: x.name.value.trim(),
            type: x.type.val,
            nullable: true,
          }))
          .filter((x) => mappings[x.i].include.input.checked);
        if (!chosen.length) throw new Error(msg("Pick at least one column."));
        if (chosen.some((x) => !x.name)) throw new Error(msg("A column name is empty."));
        if (new Set(chosen.map((x) => x.name)).size !== chosen.length)
          throw new Error(msg("Two columns have the same name."));
      } else {
        chosen = mappings
          .map((x, i) => ({
            ...t.columns.find((y) => y.name === x.target.val),
            i,
          }))
          .filter((x) => x.name);
        if (!chosen.length) throw new Error(msg("Match at least one column."));
        if (new Set(chosen.map((x) => x.name)).size !== chosen.length)
          throw new Error(msg("Two headers point to the same column."));
      }
      const data = rows.map((r, n) =>
        Object.fromEntries(
          chosen.map((x) => {
            let v = r[x.i] ?? "";
            if (v === "") return [x.name, null];
            if (typeKind(x) === "time") v = toIsoDate(v);
            try {
              return [x.name, convert(x, v)];
            } catch (e) {
              throw new Error(msg("Row {0}: {1}", n + 2, e.message));
            }
          }),
        ),
      );
      if (isNew && !created) {
        const id = chosen.find((x) => x.name === "id"),
          idIsUnique =
            id && new Set(data.map((x) => String(x.id))).size === data.length && !data.some((x) => x.id === null);
        await migrate(
          ctx,
          targetName + "_from_file",
          `create table public.${quoteIdent(targetName)} (\n${[!id && "  id bigint generated always as identity primary key", ...chosen.map((x) => `  ${quoteIdent(x.name)} ${x.type}${x === id && idIsUnique ? " primary key" : ""}`)].filter(Boolean).join(",\n")}\n);`,
        );
        created = true;
      }
      const BATCH = 2000;
      for (; sent < data.length; sent += BATCH) {
        progress.textContent = msg("{0} / {1} rows imported", sent, data.length);
        try {
          const r = await ctx.api.post(`/rows/${q(targetName)}`, {
            changes: [{ op: "insert", set: data.slice(sent, sent + BATCH) }],
            columns: chosen.map((x) => x.name),
            upsert: !!upsert?.input.checked,
            skip: !!upsert && !upsert.input.checked,
          });
          written += r.count.insert;
        } catch (e) {
          throw new Error(
            msg(
              "{0} rows imported, then the next batch failed: {1}{2}. Fix it and press “Import” again to continue where it stopped.",
              sent,
              e.message,
              e.body?.detail ? " · " + serverText(e.body.detail) : "",
            ),
          );
        }
      }
    },
  });
  if (created || sent) state.schema.delete(ctx.ref);
  if (done) {
    toast(
      written < rows.length
        ? msg("{0} {0|row|rows} imported, {1} existed already", written, rows.length - written)
        : msg("{0} {0|row|rows} imported", rows.length),
    );
    const url = `${ctx.on}/tables/${q(t?.name ?? tableName.value.trim())}`;
    location.hash === url ? ctx.reload() : ctx.go(url);
  } else if (created) ctx.reload();
}
