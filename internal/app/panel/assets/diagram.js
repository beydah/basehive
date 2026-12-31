// Schema diagram: tables are boxes, relations are lines. Drag and zoom; positions are kept in the browser per project.
import { msg, locale } from "./i18n.js";
import {
  h,
  svg,
  icon,
  iconButton,
  button,
  openMenu,
  menuButton,
  emptyState,
  q,
  prefs,
  selectBox,
  copyText,
  download,
} from "./core.js";
import { newTableDialog, columnDialog, addRelationDialog, tableSql } from "./structure.js";

const NODE_W = 280,
  HEADER_H = 33,
  ROW_H = 26,
  GAP_X = 120,
  GAP_Y = 48;
const asPercent = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 0 });
const height = (t) => HEADER_H + t.columns.length * ROW_H + 1;

/** Layered layout: referenced tables on the left, referencing ones on the right; unrelated tables in a grid below. Returns Map(name -> {x, y}) */
export function autoLayout(tables) {
  const byName = new Map(tables.map((t) => [t.name, t])),
    neighbours = new Map(tables.map((t) => [t.name, new Set()])),
    targets = new Map(tables.map((t) => [t.name, new Set()]));
  for (const t of tables)
    for (const f of t.fks)
      if (f.schema === "public" && byName.has(f.table) && f.table !== t.name) {
        neighbours.get(t.name).add(f.table);
        neighbours.get(f.table).add(t.name);
        targets.get(t.name).add(f.table);
      }
  const seen = new Set(),
    groups = [],
    singles = [];
  for (const t of tables) {
    if (seen.has(t.name)) continue;
    const group = [],
      stack = [t.name];
    seen.add(t.name);
    while (stack.length) {
      const n = stack.pop();
      group.push(n);
      for (const k of neighbours.get(n))
        if (!seen.has(k)) {
          seen.add(k);
          stack.push(k);
        }
    }
    group.length > 1 ? groups.push(group) : singles.push(group[0]);
  }
  const result = new Map(),
    blocks = [];
  for (const group of groups) {
    const layer = new Map(),
      visiting = new Set();
    const depth = (n) => {
      if (layer.has(n)) return layer.get(n);
      if (visiting.has(n)) return -1;
      visiting.add(n);
      let m = -1;
      for (const k of targets.get(n)) m = Math.max(m, depth(k));
      visiting.delete(n);
      layer.set(n, m + 1);
      return m + 1;
    };
    group.forEach(depth);
    // root tables used in one place move right next to their user, which shortens long lines
    for (const n of group)
      if (!targets.get(n).size) {
        const m = Math.min(...[...neighbours.get(n)].map((k) => layer.get(k)));
        if (m - 1 > layer.get(n)) layer.set(n, m - 1);
      }
    let layers = [];
    for (const n of group) (layers[layer.get(n)] ??= []).push(n);
    layers = layers.filter(Boolean).flatMap((k) => {
      const total = k.reduce((a, n) => a + height(byName.get(n)) + GAP_Y, 0),
        pieces = Math.ceil(total / 1500);
      return pieces < 2 ? [k] : Array.from({ length: pieces }, (_, i) => k.filter((_, j) => j % pieces === i));
    });
    const order = new Map();
    layers.forEach((k) => k.forEach((n, i) => order.set(n, i)));
    for (let t = 0; t < 8; t++)
      for (const k of t % 2 ? [...layers].reverse() : layers) {
        const mean = new Map(
          k.map((n) => {
            const v = [...neighbours.get(n)].filter((x) => !k.includes(x)).map((x) => order.get(x));
            return [n, v.length ? v.reduce((a, b) => a + b, 0) / v.length : order.get(n)];
          }),
        );
        k.sort((a, b) => mean.get(a) - mean.get(b));
        k.forEach((n, i) => order.set(n, i));
      }
    const ys = new Map();
    layers.forEach((k) => {
      let y = 0;
      for (const n of k) {
        ys.set(n, y);
        y += height(byName.get(n)) + GAP_Y;
      }
    });
    for (let t = 0; t < 6; t++)
      for (const k of t % 2 ? [...layers].reverse() : layers) {
        // pull towards the middle of the neighbours, then resolve overlaps
        const want = k.map((n) => {
          const v = [...neighbours.get(n)]
            .filter((x) => !k.includes(x))
            .map((x) => ys.get(x) + height(byName.get(x)) / 2)
            .sort((a, b) => a - b);
          return v.length ? v[v.length >> 1] - height(byName.get(n)) / 2 : ys.get(n);
        });
        let bottom = -Infinity;
        k.forEach((n, i) => {
          const y = Math.max(want[i], bottom);
          ys.set(n, y);
          bottom = y + height(byName.get(n)) + GAP_Y;
        });
        const shift = k.reduce((a, n, i) => a + want[i] - ys.get(n), 0) / k.length;
        k.forEach((n) => ys.set(n, ys.get(n) + shift));
      }
    const top = Math.min(...ys.values());
    let blockW = 0,
      blockH = 0;
    const items = group.map((n) => {
      const x = layers.findIndex((k) => k.includes(n)) * (NODE_W + GAP_X),
        y = ys.get(n) - top;
      blockW = Math.max(blockW, x + NODE_W);
      blockH = Math.max(blockH, y + height(byName.get(n)));
      return [n, x, y];
    });
    blocks.push({ items, width: blockW, height: blockH });
  }
  if (singles.length) {
    const cols = Math.max(1, Math.min(singles.length, Math.round(Math.sqrt(singles.length * 1.6)))),
      filled = Array(cols).fill(0),
      items = singles.map((name) => {
        const i = filled.indexOf(Math.min(...filled)),
          y = filled[i];
        filled[i] += height(byName.get(name)) + GAP_Y;
        return [name, i * (NODE_W + 50), y];
      });
    blocks.push({
      items,
      width: cols * (NODE_W + 50) - 50,
      height: Math.max(...filled) - GAP_Y,
      last: true,
    });
  }
  blocks.sort((a, b) => !!a.last - !!b.last || b.width * b.height - a.width * a.height);
  const rowLimit = Math.max(
    blocks[0]?.width ?? 0,
    Math.sqrt(blocks.reduce((a, k) => a + (k.width + 90) * (k.height + 90), 0) * 1.7),
  );
  let x = 0,
    y = 0,
    rowH = 0;
  for (const block of blocks) {
    if (x && x + block.width > rowLimit) {
      x = 0;
      y += rowH + 90;
      rowH = 0;
    }
    for (const [n, a, b] of block.items) result.set(n, { x: Math.round(x + a), y: Math.round(y + b) });
    x += block.width + 90;
    rowH = Math.max(rowH, block.height);
  }
  return result;
}

export async function diagram(c) {
  const { ref, on: base, query, can } = c,
    schema = await c.schema(true),
    tables = schema.tables.filter((t) => t.kind === "table" || t.kind === "view"),
    canEditSchema = can("schema");
  if (!tables.length)
    return h(
      "div.fill-page",
      {},
      emptyState(
        "schema",
        msg("The diagram is empty"),
        msg("Tables appear here as boxes, with lines showing how they are linked."),
        canEditSchema &&
          button(
            ["plus", msg("Create table")],
            async () => {
              if (await newTableDialog(c)) c.reload();
            },
            "primary",
          ),
      ),
    );
  const saved = prefs.read("diagram." + ref, {}),
    auto = autoLayout(tables),
    positions = new Map(tables.map((t) => [t.name, saved.pos?.[t.name] ?? auto.get(t.name)]));
  let scale = 1,
    tx = 0,
    ty = 0,
    selected = null,
    columnMode = saved.columns ?? "all";
  const nodes = new Map(),
    edges = [];
  const viewport = h("div.diagram", {
      tabindex: 0,
      role: "application",
      "aria-label": msg("Diagram: move with the arrow keys, zoom with plus and minus"),
    }),
    stage = h("div.diagram-stage"),
    edgeLayer = svg("svg", { width: 1, height: 1, "aria-hidden": "true" });
  const save = () =>
    prefs.write("diagram." + ref, {
      pos: Object.fromEntries(positions),
      columns: columnMode,
    });
  const visibleColumns = (t) =>
    columnMode === "all"
      ? t.columns
      : t.columns.filter((x) => t.pk.includes(x.name) || t.fks.some((f) => f.columns.includes(x.name)));
  const heightOf = (t) => HEADER_H + visibleColumns(t).length * ROW_H + 1;
  const applyTransform = () => {
    stage.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
    viewport.style.backgroundSize = `${22 * scale}px ${22 * scale}px`;
    viewport.style.backgroundPosition = `${tx}px ${ty}px`;
    zoomLabel.textContent = asPercent.format(scale);
    renderMinimap();
  };
  const bounds = () => {
    let a = Infinity,
      b = Infinity,
      x2 = -Infinity,
      y2 = -Infinity;
    for (const t of tables) {
      const p = positions.get(t.name);
      a = Math.min(a, p.x);
      b = Math.min(b, p.y);
      x2 = Math.max(x2, p.x + NODE_W);
      y2 = Math.max(y2, p.y + heightOf(t));
    }
    return { x: a, y: b, w: x2 - a, h: y2 - b };
  };
  const fitView = () => {
    const b = bounds(),
      W = viewport.clientWidth,
      H = viewport.clientHeight;
    scale = Math.max(0.12, Math.min(1, (W - 60) / b.w, (H - 90) / b.h));
    tx = (W - b.w * scale) / 2 - b.x * scale;
    ty = Math.max(24, (H - 40 - b.h * scale) / 2) - b.y * scale;
    applyTransform();
  };
  const zoom = (factor, mx = viewport.clientWidth / 2, my = viewport.clientHeight / 2) => {
    const next = Math.max(0.12, Math.min(2, scale * factor));
    tx = mx - ((mx - tx) * next) / scale;
    ty = my - ((my - ty) * next) / scale;
    scale = next;
    applyTransform();
  };
  const centerOn = (name) => {
    const t = tables.find((x) => x.name === name),
      p = positions.get(name);
    if (!t) return;
    scale = Math.max(scale, 0.8);
    tx = viewport.clientWidth / 2 - (p.x + NODE_W / 2) * scale;
    ty = viewport.clientHeight / 2 - (p.y + Math.min(heightOf(t), 400) / 2) * scale;
    select(name);
    applyTransform();
  };

  function makeNode(t) {
    const node = h("div.node", { class: selected === t.name ? "selected" : "" }),
      p = positions.get(t.name);
    node.style.transform = `translate(${p.x}px, ${p.y}px)`;
    const more = iconButton("more", msg("{0} actions", t.name), (b) =>
      openMenu(
        b,
        [
          {
            label: msg("Open rows"),
            icon: "table",
            href: `${base}/tables/${q(t.name)}`,
          },
          {
            label: msg("Edit structure"),
            icon: "gear",
            href: `${base}/database/tables/${q(t.name)}`,
          },
          canEditSchema &&
            t.kind === "table" && {
              label: msg("Add column"),
              icon: "plus",
              run: () => columnDialog(c, t),
            },
          canEditSchema &&
            t.kind === "table" && {
              label: msg("Add relation"),
              icon: "link",
              run: () => addRelationDialog(c, t),
            },
          {
            label: msg("Copy SQL"),
            icon: "copy",
            run: () => copyText(tableSql(t)),
          },
        ],
        { fromRight: true },
      ),
    );
    node.append(
      h(
        "div.node-head",
        {},
        icon(t.kind === "table" ? "table" : "eye", 14),
        h("span.truncate", { title: t.comment ?? t.name }, t.name),
        t.kind === "table" &&
          !t.rls &&
          h("span.node-type", { title: msg("Row level security is off") }, icon("unlock", 13)),
        more,
      ),
      ...visibleColumns(t).map((x) => {
        const e = h(
          "div.node-row",
          {
            title: [x.name, x.type, !x.nullable && msg("required"), x.unique && msg("unique"), x.comment]
              .filter(Boolean)
              .join(" · "),
          },
          t.pk.includes(x.name)
            ? icon("key", 12, "key-col")
            : t.fks.some((f) => f.columns.includes(x.name))
              ? icon("link", 12)
              : x.unique
                ? icon("fingerprint", 12)
                : icon("diamond", 12, x.nullable ? "pad-l" : "has-items"),
          h("span.truncate", {}, x.name),
          h("small", {}, x.enum_name ?? shorten(x.type)),
        );
        e.dataset.s = x.name;
        return e;
      }),
    );
    node.dataset.t = t.name;
    return node;
  }
  const shorten = (x) =>
    x
      .replace("timestamp with time zone", "timestamptz")
      .replace("character varying", "varchar")
      .replace("double precision", "float8");
  function renderEdge() {
    edgeLayer.replaceChildren();
    edges.length = 0;
    for (const t of tables)
      for (const f of t.fks) {
        const target = tables.find((x) => x.name === f.table);
        if (!target || f.schema !== "public") continue;
        const path = svg("path", { class: "edge" }),
          dot = svg("circle", { r: 3.5, class: "edge-end" });
        edgeLayer.append(path, dot);
        edges.push({ path, dot, from: t, to: target, fk: f });
      }
    edges.forEach(edgeAnchor);
    emphasize();
  }
  function edgeAnchor(x) {
    const a = positions.get(x.from.name),
      b = positions.get(x.to.name),
      anchorY = (t, name, p) => {
        const i = visibleColumns(t).findIndex((y) => y.name === name);
        return p.y + HEADER_H + (i < 0 ? 0 : i) * ROW_H + ROW_H / 2;
      },
      fromY = anchorY(x.from, x.fk.columns[0], a),
      toY = anchorY(x.to, x.fk.to[0], b);
    if (x.from === x.to) {
      const X = a.x + NODE_W;
      x.path.setAttribute("d", `M${X},${fromY} C${X + 60},${fromY} ${X + 60},${toY} ${X},${toY}`);
      x.dot.setAttribute("cx", X);
      x.dot.setAttribute("cy", toY);
      return;
    }
    const left = b.x + NODE_W / 2 < a.x + NODE_W / 2,
      stacked = Math.abs(a.x - b.x) < NODE_W * 0.8,
      ax = stacked ? a.x + NODE_W : left ? a.x : a.x + NODE_W,
      bx = stacked ? b.x + NODE_W : left ? b.x + NODE_W : b.x,
      bend = stacked ? 70 : Math.max(46, Math.abs(ax - bx) / 2),
      dirA = stacked || !left ? 1 : -1,
      dirB = stacked || left ? 1 : -1;
    x.path.setAttribute("d", `M${ax},${fromY} C${ax + dirA * bend},${fromY} ${bx + dirB * bend},${toY} ${bx},${toY}`);
    x.dot.setAttribute("cx", bx);
    x.dot.setAttribute("cy", toY);
  }
  function emphasize(name = selected) {
    const nearby = new Set([name]);
    for (const x of edges) {
      const lit = name && (x.from.name === name || x.to.name === name);
      if (lit) {
        nearby.add(x.from.name);
        nearby.add(x.to.name);
      }
      x.path.setAttribute("class", "edge" + (lit ? " lit" : name ? " faded" : ""));
      x.dot.setAttribute("class", "edge-end" + (lit ? " lit" : name ? " faded" : ""));
    }
    for (const [n, e] of nodes) {
      e.classList.toggle("selected", n === selected);
      e.classList.toggle("faded", !!name && !nearby.has(n));
      for (const r of e.querySelectorAll(".node-row"))
        r.classList.toggle(
          "linked",
          !!name &&
            edges.some(
              (x) =>
                (x.from.name === name || x.to.name === name) &&
                ((x.from.name === n && x.fk.columns.includes(r.dataset.s)) ||
                  (x.to.name === n && x.fk.to.includes(r.dataset.s))),
            ),
        );
    }
  }
  const select = (name) => {
    selected = name;
    emphasize();
  };
  function renderAll() {
    for (const e of nodes.values()) e.remove();
    nodes.clear();
    for (const t of tables) {
      const e = makeNode(t);
      nodes.set(t.name, e);
      stage.append(e);
    }
    renderEdge();
  }

  // ---- minimap ----
  const minimap = svg("svg", {
      class: "minimap",
      width: 190,
      height: 118,
      "aria-hidden": "true",
    }),
    viewRect = svg("rect", { class: "framed" });
  let miniScale = 1,
    miniOrigin = { x: 0, y: 0 };
  function buildMinimap() {
    const b = bounds();
    miniScale = Math.min(174 / b.w, 102 / b.h);
    miniOrigin = {
      x: b.x - (190 / miniScale - b.w) / 2,
      y: b.y - (118 / miniScale - b.h) / 2,
    };
    minimap.replaceChildren(
      ...tables.map((t) => {
        const p = positions.get(t.name);
        return svg("rect", {
          x: (p.x - miniOrigin.x) * miniScale,
          y: (p.y - miniOrigin.y) * miniScale,
          width: NODE_W * miniScale,
          height: heightOf(t) * miniScale,
          rx: 1,
        });
      }),
      viewRect,
    );
    renderMinimap();
  }
  function renderMinimap() {
    const a = {
      x: (-tx / scale - miniOrigin.x) * miniScale,
      y: (-ty / scale - miniOrigin.y) * miniScale,
      width: (viewport.clientWidth / scale) * miniScale,
      height: (viewport.clientHeight / scale) * miniScale,
    };
    for (const [x, v] of Object.entries(a)) viewRect.setAttribute(x, v);
  }
  const fromMinimap = (e) => {
    const r = minimap.getBoundingClientRect();
    tx = viewport.clientWidth / 2 - ((e.clientX - r.left) / miniScale + miniOrigin.x) * scale;
    ty = viewport.clientHeight / 2 - ((e.clientY - r.top) / miniScale + miniOrigin.y) * scale;
    applyTransform();
  };
  minimap.addEventListener("pointerdown", (e) => {
    e.stopPropagation();
    minimap.setPointerCapture(e.pointerId);
    fromMinimap(e);
    minimap.onpointermove = fromMinimap;
  });
  minimap.addEventListener("pointerup", () => (minimap.onpointermove = null));

  // ---- drag and zoom ----
  const touches = new Map();
  let drag = null,
    pinch = 0;
  viewport.addEventListener("pointerdown", (e) => {
    if (e.target.closest("button,a,.diagram-legend")) return;
    viewport.setPointerCapture(e.pointerId);
    touches.set(e.pointerId, e);
    if (touches.size === 2) {
      const [a, b] = [...touches.values()];
      pinch = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
      drag = null;
      return;
    }
    const node = e.target.closest(".node");
    if (node) {
      select(node.dataset.t);
      stage.append(node);
    }
    drag = {
      node: e.target.closest(".node-head") ? node : null,
      onBackground: !node,
      x: e.clientX,
      y: e.clientY,
      moved: false,
      start: node && { ...positions.get(node.dataset.t) },
      tx,
      ty,
    };
  });
  viewport.addEventListener("pointermove", (e) => {
    if (!touches.has(e.pointerId)) return;
    touches.set(e.pointerId, e);
    if (touches.size === 2) {
      const [a, b] = [...touches.values()],
        m = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY),
        r = viewport.getBoundingClientRect();
      zoom(m / pinch, (a.clientX + b.clientX) / 2 - r.left, (a.clientY + b.clientY) / 2 - r.top);
      pinch = m;
      return;
    }
    if (!drag) return;
    const dx = e.clientX - drag.x,
      dy = e.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    drag.moved = true;
    viewport.classList.add("dragging");
    if (drag.node) {
      const name = drag.node.dataset.t,
        p = {
          x: Math.round((drag.start.x + dx / scale) / 11) * 11,
          y: Math.round((drag.start.y + dy / scale) / 11) * 11,
        };
      positions.set(name, p);
      drag.node.style.transform = `translate(${p.x}px, ${p.y}px)`;
      for (const x of edges) if (x.from.name === name || x.to.name === name) edgeAnchor(x);
    } else {
      tx = drag.tx + dx;
      ty = drag.ty + dy;
      applyTransform();
    }
  });
  const release = (e) => {
    touches.delete(e.pointerId);
    viewport.classList.remove("dragging");
    if (drag?.moved && drag.node) {
      save();
      buildMinimap();
    } else if (drag?.onBackground && !drag.moved) select(null);
    drag = null;
  };
  viewport.addEventListener("pointerup", release);
  viewport.addEventListener("pointercancel", release);
  viewport.addEventListener("dblclick", (e) => {
    const g = e.target.closest(".node");
    if (g && !e.target.closest("button")) c.go(`${base}/tables/${q(g.dataset.t)}`);
  });
  viewport.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      const r = viewport.getBoundingClientRect();
      if (e.ctrlKey || e.metaKey || (!e.shiftKey && Math.abs(e.deltaY) >= 100 && !e.deltaX))
        zoom(Math.exp(-e.deltaY * (Math.abs(e.deltaY) >= 100 ? 0.0012 : 0.01)), e.clientX - r.left, e.clientY - r.top);
      else {
        tx -= e.shiftKey ? e.deltaY : e.deltaX;
        ty -= e.shiftKey ? 0 : e.deltaY;
        applyTransform();
      }
    },
    { passive: false },
  );
  viewport.addEventListener("keydown", (e) => {
    if (e.target !== viewport) return;
    const y = {
      ArrowLeft: [60, 0],
      ArrowRight: [-60, 0],
      ArrowUp: [0, 60],
      ArrowDown: [0, -60],
    }[e.key];
    if (y) {
      tx += y[0];
      ty += y[1];
      applyTransform();
    } else if (e.key === "+" || e.key === "=") zoom(1.2);
    else if (e.key === "-") zoom(1 / 1.2);
    else if (e.key === "0") fitView();
    else if (e.key === "Escape") select(null);
    else return;
    e.preventDefault();
  });

  function downloadSvg() {
    // a standalone SVG, suitable for printing
    const b = bounds(),
      escapeXml = (x) => String(x).replace(/[&<>]/g, (y) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[y]),
      parts = [];
    for (const x of edges)
      parts.push(`<path d="${x.path.getAttribute("d")}" fill="none" stroke="#9aa39f" stroke-width="1.500"/>`);
    for (const t of tables) {
      const p = positions.get(t.name);
      parts.push(
        `<rect x="${p.x}" y="${p.y}" width="${NODE_W}" height="${heightOf(t)}" rx="7" fill="#fff" stroke="#c6ccc9"/><path d="M${p.x},${p.y + HEADER_H}h${NODE_W}" stroke="#e2e6e4"/><text x="${p.x + 12}" y="${p.y + 21}" font-weight="600">${escapeXml(t.name)}</text>`,
      );
      visibleColumns(t).forEach((x, i) =>
        parts.push(
          `<text x="${p.x + 12}" y="${p.y + HEADER_H + i * ROW_H + 17}" font-size="12"${t.pk.includes(x.name) ? ' font-weight="600"' : ""}>${escapeXml(x.name)}</text><text x="${p.x + NODE_W - 12}" y="${p.y + HEADER_H + i * ROW_H + 17}" font-size="11" fill="#636b67" text-anchor="end">${escapeXml(x.enum_name ?? shorten(x.type))}</text>`,
        ),
      );
    }
    download(
      `${ref}-diagram.svg`,
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${b.x - 30} ${b.y - 30} ${b.w + 60} ${b.h + 60}" font-family="system-ui, sans-serif" font-size="13" fill="#171a18"><rect x="${b.x - 30}" y="${b.y - 30}" width="${b.w + 60}" height="${b.h + 60}" fill="#fafbfa"/>${parts.join("")}</svg>`,
      "image/svg+xml",
    );
  }
  const zoomLabel = h("span.mono.schema-text"),
    finder = selectBox(
      tables.map((t) => [t.name, t.name]),
      "",
      (v) => centerOn(v),
      {
        empty: msg("Find a table"),
        "aria-label": msg("Find a table"),
        class: "small",
      },
    );
  const toolbar = h(
    "div.toolbar",
    {},
    h("h1", {}, msg("Diagram")),
    h(
      "span.mute",
      {},
      [
        msg("{0} {0|table|tables}", tables.filter((t) => t.kind === "table").length),
        tables.some((t) => t.kind !== "table") &&
          msg("{0} {0|view|views}", tables.filter((t) => t.kind !== "table").length),
        msg(
          "{0} {0|relation|relations}",
          tables.reduce((a, t) => a + t.fks.length, 0),
        ),
      ]
        .filter(Boolean)
        .join(", "),
    ),
    h(
      "span.push.row.tight",
      {},
      finder,
      menuButton(
        ["columns", msg("Columns")],
        () => [
          {
            label: msg("All"),
            selected: columnMode === "all",
            run: () => setColumnMode("all"),
          },
          {
            label: msg("Keys only"),
            selected: columnMode === "keys",
            run: () => setColumnMode("keys"),
          },
        ],
        "small",
      ),
      button(
        ["star", msg("Arrange automatically")],
        () => {
          for (const [n, p] of autoLayout(tables.map((t) => ({ ...t, columns: visibleColumns(t) }))))
            positions.set(n, p);
          save();
          renderAll();
          buildMinimap();
          fitView();
        },
        "small",
        { title: msg("Lays the boxes out again based on their links") },
      ),
      menuButton(
        ["download", msg("Export")],
        [
          {
            label: msg("Copy schema as SQL"),
            icon: "copy",
            run: () =>
              copyText(
                [
                  ...schema.enums.map(
                    (e) =>
                      `create type public."${e.name}" as enum (${e.values.map((x) => `'${x.replaceAll("'", "''")}'`).join(", ")});`,
                  ),
                  ...byDependency(tables).map(tableSql),
                ].join("\n\n"),
              ),
          },
          {
            label: msg("Download as an image (SVG)"),
            icon: "download",
            run: downloadSvg,
          },
        ],
        "small",
        { fromRight: true },
      ),
      canEditSchema &&
        button(
          ["plus", msg("New table")],
          async () => {
            if (await newTableDialog(c)) c.reload();
          },
          "small primary",
        ),
    ),
  );
  const setColumnMode = (v) => {
    columnMode = v;
    save();
    renderAll();
    buildMinimap();
    applyTransform();
  };
  stage.append(edgeLayer);
  setTimeout(() => viewport.classList.add("settled"), 900); // a table that is raised later must not come in again
  viewport.append(
    stage,
    h(
      "div.diagram-legend",
      {},
      h("span", {}, icon("key", 12, "key-col"), msg("Primary key")),
      h("span", {}, icon("link", 12), msg("Linked")),
      h("span", {}, icon("fingerprint", 12), msg("Unique")),
      h("span", {}, icon("diamond", 12, "has-items"), msg("Required")),
      h("span", {}, icon("diamond", 12, "pad-l"), msg("Can be empty")),
    ),
    minimap,
    h(
      "div.diagram-zoom",
      {},
      iconButton("plus", msg("Zoom in"), () => zoom(1.25)),
      zoomLabel,
      iconButton("minus", msg("Zoom out"), () => zoom(0.8)),
      iconButton("expand", msg("Fit everything"), fitView),
    ),
  );
  renderAll();
  const resizeObserver = new ResizeObserver(() => renderMinimap());
  resizeObserver.observe(viewport);
  c.cleanup(() => resizeObserver.disconnect());
  c.ready = () => {
    buildMinimap();
    fitView();
    if (innerWidth <= 860 && scale < 0.6 && tables.length) {
      scale = 0.75;
      const b = bounds();
      tx = 16 - b.x * scale;
      ty = 24 - b.y * scale;
      applyTransform();
    }
    const t = query.get("table");
    if (t && positions.has(t)) centerOn(t);
    viewport.focus({ preventScroll: true });
  };
  return h("div.fill-page", {}, toolbar, viewport);
}
/** Dependency order: referenced tables first. */
function byDependency(tables) {
  const ordered = [],
    seen = new Set(),
    visit = (t) => {
      if (seen.has(t.name)) return;
      seen.add(t.name);
      for (const f of t.fks) {
        const x = tables.find((y) => y.name === f.table);
        if (x) visit(x);
      }
      ordered.push(t);
    };
  tables.filter((t) => t.kind === "table").forEach(visit);
  return [...ordered, ...tables.filter((t) => t.kind !== "table")];
}
