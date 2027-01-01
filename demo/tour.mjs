// Records docs/images/tour.gif and the screenshots for the README from the demo. Needs Chrome and ffmpeg.
//   node demo/build.mjs && node demo/tour.mjs            (CHROME=<path of the browser>)
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url)),
  out = join(here, "../docs/images"),
  work = mkdtempSync(join(tmpdir(), "basehive-tour-")),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  [W, H] = [1280, 800];
const TYPES = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".json": "application/json",
};
const server = createServer((q, r) => {
  const path = decodeURIComponent(new URL(q.url, "http://x").pathname).replace(/\/$/, "/index.html");
  try {
    const body = readFileSync(join(here, "dist", path));
    r.writeHead(200, { "content-type": TYPES[extname(path)] ?? "application/octet-stream" }).end(body);
  } catch {
    r.writeHead(404).end();
  }
});
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
const home = `http://127.0.0.1:${server.address().port}/`;

const chrome = spawn(
  process.env.CHROME ?? "google-chrome",
  [
    "--headless=new",
    "--remote-debugging-port=0",
    "--hide-scrollbars",
    `--user-data-dir=${join(work, "profile")}`,
    home,
  ],
  { stdio: ["ignore", "ignore", "pipe"] },
);
const tidy = () => {
  chrome.kill();
  server.close();
};
process.on("uncaughtException", (e) => {
  console.error(e);
  tidy();
  process.exit(1);
});
const port = await new Promise((ok, no) => {
  let text = "";
  chrome.on("error", no);
  chrome.stderr.on("data", (b) => {
    const m = (text += b).match(/ws:\/\/127\.0\.0\.1:(\d+)/);
    if (m) ok(m[1]);
  });
});
const [page] = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).filter((x) => x.type === "page"),
  socket = new WebSocket(page.webSocketDebuggerUrl),
  open = new Map(),
  frames = [];
await new Promise((ok) => (socket.onopen = ok));
let id = 0,
  recording = false;
const send = (method, params = {}) =>
  new Promise((ok, no) => {
    open.set(++id, [ok, no]);
    socket.send(JSON.stringify({ id, method, params }));
  });
socket.onmessage = ({ data }) => {
  const m = JSON.parse(data);
  if (m.id) {
    const [ok, no] = open.get(m.id);
    open.delete(m.id);
    return m.error ? no(new Error(m.error.message)) : ok(m.result);
  }
  if (m.method === "Page.screencastFrame") {
    send("Page.screencastFrameAck", { sessionId: m.params.sessionId });
    if (recording) frames.push([m.params.metadata.timestamp, m.params.data]);
  }
};
const run = async (expression) => {
  const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? "script error");
  return r.result.value;
};
// Headless Chrome shows no pointer, so the page gets one
const POINTER = `(() => { const c = document.createElementNS("http://www.w3.org/2000/svg", "svg"); c.id = "tour-pointer"; c.setAttribute("viewBox", "0 0 24 24");
  c.innerHTML = '<path d="M5 2l14 11-6.5 1L9 21z" fill="#fff" stroke="#111" stroke-width="1.5" stroke-linejoin="round"/>';
  c.style.cssText = "position:fixed;left:0;top:0;width:24px;height:24px;z-index:2147483647;pointer-events:none;translate:640px 420px;transition:translate .55s cubic-bezier(.3,.7,.2,1)";
  c.popover = "manual"; document.body.append(c); })()`;
const mouse = (type, x, y, clicks = 0) =>
  send("Input.dispatchMouseEvent", { type, x, y, button: clicks ? "left" : "none", clickCount: clicks });
/** Moves the pointer to an element (a script that returns it), and clicks. */
async function point(find) {
  const [x, y] = await run(`(async () => { let e;
    for (let i = 0; i < 60 && !(e = ${find}); i++) await new Promise((f) => setTimeout(f, 100));
    if (!e) throw new Error("not found: " + ${JSON.stringify(find)});
    const b = e.getBoundingClientRect(); return [b.x + Math.min(b.width / 2, 90), b.y + b.height / 2]; })()`);
  await run(`document.getElementById("tour-pointer").style.translate = "${x}px ${y}px"`);
  await sleep(620);
  await mouse("mouseMoved", x, y);
  await mouse("mousePressed", x, y, 1);
  await mouse("mouseReleased", x, y, 1);
}
const type = async (text, pause = 28) => {
  for (const c of text) {
    await send("Input.insertText", { text: c });
    await sleep(pause);
  }
};
const key = async (k, code, modifiers = 0) => {
  for (const type of ["keyDown", "keyUp"])
    await send("Input.dispatchKeyEvent", { type, key: k, code: k, windowsVirtualKeyCode: code, modifiers });
};
const CELL = `document.querySelectorAll('[role=gridcell]')[2]`, // the name of the first product
  QUESTION = `[...document.querySelectorAll('.content label')].find((x) => /^Question/.test(x.textContent.trim()))?.parentElement.querySelector('input')`,
  link = (href) => `document.querySelector('.rail a[href="#/p/demo-shop${href}"]')`,
  named = (sel, text) => `[...document.querySelectorAll('${sel}')].find((x) => x.textContent.trim() === '${text}')`,
  still = async (name) =>
    writeFileSync(
      join(out, name),
      Buffer.from((await send("Page.captureScreenshot", { format: "png" })).data, "base64"),
    );

await send("Page.enable");
await send("Page.setBypassCSP", { enabled: true });
await send("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: 1, mobile: false });
await send("Page.navigate", { url: home });
await sleep(800);
await run(`localStorage.setItem("basehive.lang", "en"); localStorage.setItem("basehive.theme", "dark")`);
await send("Page.navigate", { url: home + "#/p/demo-shop" });
await send("Page.reload"); // only the part after # changed: the settings count from the next load
await sleep(2500);
await run(POINTER);
await run(`document.querySelector(".demo-bar button")?.click()`);
await sleep(600);

await send("Page.startScreencast", { format: "jpeg", quality: 95, maxWidth: W, maxHeight: H });
recording = true;
await sleep(1500);
await point(link("/tables"));
await sleep(1100);
await point(`document.querySelector('a[href$="/tables/products"]')`);
await sleep(1100);
await point(CELL);
await sleep(250);
await key("Enter", 13);
await sleep(250);
await key("a", 65, 2);
await type("Monstera deliciosa");
await sleep(300);
await key("Enter", 13);
await sleep(500);
await point(named("button", "Save"));
await sleep(1300);
await point(link("/database"));
await sleep(1500);
await point(`[...document.querySelectorAll('.node-head')].find((x) => /^orders/.test(x.textContent.trim()))`);
await sleep(1900);
await still("diagram.png");
await point(link("/sql"));
await sleep(900);
await point(
  `[...document.querySelectorAll('.side a, .side button, main a, main button')].find((x) => /^Best sellers/.test(x.textContent.trim()))`,
);
await sleep(700);
await point(named("button", "Run"));
await sleep(1700);
await still("sql.png");
await point(link("/documents"));
await sleep(1100);
await point(QUESTION);
await type("Can I send a plant back?");
await sleep(200);
await key("Enter", 13);
await sleep(2400);
await still("documents.png");
await point(link("/memory"));
await sleep(1700);
await still("memory.png");
await point(link(""));
await sleep(900);
await point(`document.querySelector('[aria-label="Change theme"]')`);
await sleep(1900);
recording = false;
await send("Page.stopScreencast");
await still("overview-light.png");

mkdirSync(join(work, "f"));
const list = frames.map(([t, data], i) => {
  const f = join(work, "f", `${String(i).padStart(5, "0")}.jpg`).replaceAll("\\", "/");
  writeFileSync(f, Buffer.from(data, "base64"));
  return `file '${f}'\nduration ${Math.max(0.01, (frames[i + 1]?.[0] ?? t + 1.2) - t).toFixed(3)}`;
});
writeFileSync(join(work, "list.txt"), list.join("\n") + "\n");
const r = spawnSync(
  "ffmpeg",
  [
    ..."-y -v error -f concat -safe 0 -i".split(" "),
    join(work, "list.txt"),
    "-filter_complex",
    "fps=10,scale=1000:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=128:stats_mode=diff[p];[b][p]paletteuse=dither=none:diff_mode=rectangle",
    join(out, "tour.gif"),
  ],
  { stdio: "inherit" },
);
socket.close();
tidy();
await sleep(500);
rmSync(work, { recursive: true, force: true, maxRetries: 5 });
console.log(`${frames.length} frames`);
process.exit(r.status ?? 1);
