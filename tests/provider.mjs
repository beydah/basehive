// A provider for vectors that works without a network: texts about the same thing get similar vectors, also with other words.
import { createServer } from "node:http";

const THINGS = [
  ["refund", "money back", "reimburse", "iade"],
  ["ship", "deliver", "courier", "parcel"],
  ["password", "sign in", "log in", "account"],
  ["short", "brief", "concise", "answer"],
  ["berlin", "munich", "city", "lives", "live"],
  ["size", "fit", "large", "small"],
];
export function vectorOf(text, n) {
  const v = Array(n).fill(0.01);
  THINGS.forEach((words, i) => words.forEach((w) => text.toLowerCase().includes(w) && (v[i] += 1)));
  for (let i = 0; i < text.length; i++) v[10 + (text.charCodeAt(i) % (n - 10))] += 0.02; // a little of its own
  return v;
}
/** state.fail: status code to answer with; state.delay: ms to wait first; texts with BADTEXT are always refused. */
export async function startProvider() {
  const state = { fail: 0, delay: 0, calls: [], keys: new Set() };
  const server = createServer((q, r) => {
    let b = "";
    q.on("data", (x) => (b += x));
    q.on("end", async () => {
      if (state.delay) await new Promise((c) => setTimeout(c, state.delay));
      const send = (code, x) => {
        r.writeHead(code, { "content-type": "application/json" });
        r.end(JSON.stringify(x));
      };
      const { model, input, dimensions } = JSON.parse(b);
      state.keys.add(q.headers.authorization);
      if (q.headers.authorization !== "Bearer test-key") return send(401, { error: { message: "wrong key" } });
      if (state.fail) return send(state.fail, { error: { message: "out of order" } });
      if (input.some((x) => x.includes("BADTEXT"))) return send(400, { error: { message: "text refused" } });
      state.calls.push({ model, input });
      const data = input.map((x, index) => ({ index, embedding: vectorOf(x, dimensions) }));
      send(200, { data: data.reverse(), usage: { prompt_tokens: input.length * 10, total_tokens: input.length * 10 } });
    });
  });
  await new Promise((c) => server.listen(0, "0.0.0.0", c));
  state.url = `http://${process.env.BASEHIVE_WEBHOOK_HOST ?? "host.docker.internal"}:${server.address().port}/v1`;
  state.settings = { provider: "custom", url: state.url, model: "test-model", dimensions: 768, key: "test-key" };
  state.close = () => (server.closeAllConnections?.(), server.close());
  return state;
}
