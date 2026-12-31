import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHmac } from "node:crypto";
import { admin, sql, suffix, until, sleep } from "./helpers.mjs";

// Scheduled jobs and webhooks. The receiver runs on this computer; the container reaches it as host.docker.internal.
const t = `auto_${suffix}`,
  received = [];
let server,
  address,
  answer = 200;
before(async () => {
  await sql(`create table ${t} (id int primary key, body text)`);
  server = createServer((q, r) => {
    let b = "";
    q.on("data", (x) => (b += x));
    q.on("end", () => {
      received.push({ h: q.headers, b });
      r.statusCode = answer;
      r.end("ok");
    });
  });
  await new Promise((c) => server.listen(0, "0.0.0.0", c));
  address = `http://${process.env.BASEHIVE_WEBHOOK_HOST ?? "host.docker.internal"}:${server.address().port}/hook?key=secret-${suffix}`;
});
after(async () => {
  for (const h of (await admin("/webhooks")).hooks)
    if (h.name.includes(suffix)) await admin(`/webhooks/${h.id}`, { method: "DELETE" });
  for (const j of (await admin("/cron")).jobs)
    if (j.name?.includes(suffix)) await admin(`/cron/${j.id}`, { method: "DELETE" });
  await sql(`drop table if exists ${t}`);
  server.closeAllConnections?.();
  server.close();
});

test("a scheduled job runs; its result and error are recorded", async () => {
  const { id } = await admin("/cron", {
    method: "POST",
    body: {
      name: "count " + suffix,
      schedule: "1 second",
      command: `insert into ${t} select coalesce(max(id), 1000) + 1, 'job' from ${t} where id >= 1000`,
    },
  });
  await until(async () => Number((await sql(`select count(*) from ${t} where body = 'job'`))[0].rows[0][0]) >= 2);
  await admin(`/cron/${id}`, { method: "PATCH", body: { active: false } });
  await sleep(300);
  const j = (await admin("/cron")).jobs.find((x) => x.id === id);
  assert.deepEqual([j.last_status, j.last_message, j.active, j.failed_7d], ["succeeded", "INSERT 0 1", false, 0]);
  const once = (await sql(`select count(*) from ${t}`))[0].rows[0][0];
  await sleep(1500);
  assert.equal((await sql(`select count(*) from ${t}`))[0].rows[0][0], once, "a disabled job does not run");
  const h = await admin("/cron", {
    method: "POST",
    body: { name: "error " + suffix, schedule: "0 3 * * *", command: "select 1/0", active: false },
  });
  const r = await admin(`/cron/${h.id}/run`, { method: "POST" });
  assert.equal(r.status, "failed");
  assert.match(r.message, /division by zero/);
  assert.equal((await admin(`/cron/${h.id}/runs`))[0].status, "failed");
  await assert.rejects(
    admin("/cron", { method: "POST", body: { name: "count " + suffix, schedule: "0 3 * * *", command: "select 1" } }),
    (x) => x.status === 409,
  );
  await assert.rejects(
    admin("/cron", { method: "POST", body: { name: "x", schedule: "every day", command: "select 1" } }),
    (x) => x.body.code === "bad_schedule",
  );
});

test("a job runs only with the rights of the project; cron.schedule from SQL works too", async () => {
  const { id } = await admin("/cron", {
    method: "POST",
    body: {
      name: "rights " + suffix,
      schedule: "0 3 * * *",
      command: "select encrypted_password from auth.users",
      active: false,
    },
  });
  assert.match((await admin(`/cron/${id}/run`, { method: "POST" })).message, /permission denied/);
  await sql(`select cron.schedule('sql ${suffix}', '30 4 * * *', 'select 2')`);
  const j = await until(async () => (await admin("/cron")).jobs.find((x) => x.name === `sql ${suffix}` && x.next));
  assert.match(j.next, /T04:30:00/, "a job added from SQL counts in UTC like pg_cron");
  await sql(`select cron.unschedule('sql ${suffix}')`);
  assert.ok(!(await admin("/cron")).jobs.some((x) => x.name === `sql ${suffix}`));
  const preview = async (x) =>
    (await admin("/cron/preview", { method: "POST", body: { schedule: "0 9 * * 1", ...x } })).next;
  const o = await preview();
  assert.equal(o.length, 5);
  // the test server has no BASEHIVE_TZ, so its own time zone is UTC; Lima is UTC-5 all year
  assert.match(
    new Date(o[0]).toISOString(),
    /T09:00:00/,
    "a job added from the panel counts in the time zone of the server",
  );
  assert.match(new Date((await preview({ timezone: "America/Lima" }))[0]).toISOString(), /T14:00:00/);
});

test("webhook: events are sent signed, other events are not, a failed delivery stays queued", async () => {
  const w = await admin("/webhooks", {
    method: "POST",
    body: {
      name: "hook " + suffix,
      table: t,
      events: ["INSERT", "DELETE"],
      url: address,
      headers: { "X-Custom": "value" },
    },
  });
  await sql(
    `insert into ${t} values (1, 'é "quote"'); update ${t} set body = 'b' where id = 1; delete from ${t} where id = 1`,
  );
  await until(() => received.length >= 2);
  await sleep(300);
  const o = received.map((x) => JSON.parse(x.b)).sort((a, b) => b.type.localeCompare(a.type));
  assert.deepEqual(
    o.map((x) => x.type),
    ["INSERT", "DELETE"],
  );
  assert.deepEqual(
    [o[0].record, o[1].old_record, o[0].table, o[0].schema],
    [{ id: 1, body: 'é "quote"' }, { id: 1, body: "b" }, t, "public"],
  );
  const g = received[0],
    [, ts, v1] = g.h["x-basehive-signature"].match(/^t=(\d+),v1=([0-9a-f]{64})$/);
  assert.equal(createHmac("sha256", w.secret).update(`${ts}.${g.b}`).digest("hex"), v1);
  assert.equal(g.h["x-custom"], "value");
  answer = 500;
  await sql(`insert into ${t} values (2, 'x')`);
  const l = await until(async () => (await admin(`/webhooks/${w.id}/log`)).find((x) => x.status === 500));
  assert.equal(l.attempt, 1);
  assert.equal((await admin("/webhooks")).hooks.find((x) => x.id === w.id).queued, 1, "waits to be tried again");
  answer = 200;
  const s = await admin(`/webhooks/${w.id}/test`, { method: "POST" });
  assert.equal(s.status, 200);
  const list = JSON.stringify(await admin("/webhooks")) + JSON.stringify(await admin(`/webhooks/${w.id}/log`));
  assert.ok(
    !list.includes(w.secret) && !list.includes('"value"'),
    "the signing secret and header values are not given back",
  );
  await admin(`/webhooks/${w.id}`, { method: "PATCH", body: { active: false } });
  assert.equal(
    (await sql(`select count(*) from pg_trigger where tgrelid = '${t}'::regclass and tgname = 'basehive_webhook'`))[0]
      .rows[0][0],
    "0",
    "a disabled webhook does not slow the table",
  );
});

test("the webhook address and headers are checked", async () => {
  const attempt = (x) =>
    admin("/webhooks", {
      method: "POST",
      body: { name: "k " + suffix, table: t, events: ["INSERT"], url: "https://example.test/x", ...x },
    });
  for (const x of [
    { url: "ftp://a.b/c" },
    { url: "javascript:alert(1)" },
    { url: "https://u:p@example.test/" },
    { events: [] },
    { events: ["TRUNCATE"] },
    { headers: { Host: "x" } },
    { headers: { "X-A": "a\r\nB: c" } },
  ])
    await assert.rejects(attempt(x), (e) => e.status === 400, JSON.stringify(x));
  await assert.rejects(attempt({ table: "no_such_table" }), (e) => e.status === 404);
});
