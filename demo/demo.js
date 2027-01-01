// The browser demo of the panel. It runs before the panel and answers every request to the server from recorded data
// (data/*.json, see record.mjs). Tables, rows and keys can be changed in memory; a reload brings back the recorded state.
import { addKnowledge, aiRoutes } from "./demo-ai.js";
import { advisor, difference, typescript } from "./demo-reports.js";
import {
  atomic,
  changeRows,
  indexAdvice,
  insertRow,
  plain,
  plan,
  readRows,
  result,
  simpleSelect,
  tableOf,
} from "./demo-rows.js";
import { run, setExtension, Unsupported } from "./demo-schema.js";
import { pg, quoteIdent, Refusal, sqlText } from "./demo-values.js";

const DATA = new URL("data/", import.meta.url),
  API = "/admin/v1",
  REPOSITORY = "https://github.com/beydah/basehive",
  MINUTE = 60e3,
  HOUR = 60 * MINUTE,
  DAY = 24 * HOUR,
  load = window.fetch.bind(window); // the real one: only for the files of the demo itself

// ---- texts ----
const read = (store, k) => {
  try {
    return store.getItem(k);
  } catch {
    return null;
  }
};
const text = {
  about: "BaseHive is a self-hosted backend on Postgres. This demo runs on sample data; nothing is stored.",
  docs: "Documentation",
  link: "BaseHive on GitHub",
  close: "Close",
  write:
    "This needs a real server. In the demo you can change tables, rows, keys, documents, memory and queues. Install BaseHive to try the rest.",
  sql: "The demo runs simple SELECTs on one table. Install BaseHive to run this one.",
  schema: "The demo knows the SQL of the panel's own dialogs and templates. Install BaseHive to run this one.",
  failed: "The demo data could not be loaded. Check your connection and reload the page.",
};
const TRANSLATIONS = ["tr"],
  // the same choice as in i18n.js of the panel
  language = [read(localStorage, "basehive.lang"), ...navigator.languages.map((x) => x.split("-")[0])].find(
    (x) => x === "en" || TRANSLATIONS.includes(x),
  ),
  translated =
    language && language !== "en"
      ? load(new URL(`demo-${language}.json`, import.meta.url))
          .then((r) => r.json())
          .then((t) => Object.assign(text, t))
          .catch(console.error)
      : Promise.resolve();

const refuse = (note) => new Refusal(400, "demo", note),
  notFound = () => new Refusal(404, "not_found", "Record not found");

// ---- recorded data ----
const STAMP = /^(\d{4}-\d\d-\d\d)(?:([T ])(\d\d:\d\d:\d\d)(?:(\.\d{1,3})\d*)?(Z|\+00(?::00)?)?)?$/;
/** Recorded clock times are meant as local time of the visitor: the backup of 03:15 stays at 03:15. */
const LOCAL = new Date().getTimezoneOffset() * MINUTE;
/** Moves every date in the data by whole days, so that the story ends today. */
function move(v, days) {
  if (Array.isArray(v)) return v.map((x) => move(x, days));
  if (v && typeof v === "object") {
    for (const k in v) v[k] = move(v[k], days);
    return v;
  }
  const m = typeof v === "string" && v.length < 40 && v.match(STAMP);
  if (!m) return v;
  const [, date, separator, time = "00:00:00", fraction = "", zone] = m,
    at = new Date(Date.parse(`${date}T${time}${fraction}Z`) + days * DAY + (zone ? LOCAL : 0)).toISOString();
  if (!separator) return at.slice(0, 10);
  return at.slice(0, 10) + separator + at.slice(11, fraction ? 23 : 19) + (zone ?? "");
}
const file = async (name) => {
  const r = await load(new URL(name + ".json", DATA));
  if (!r.ok) throw new Error(`${name}: ${r.status}`);
  return r.json();
};
let shift;
const server = file("server").then(({ end, answers }) => {
  shift = Math.floor((Date.now() - LOCAL - end) / DAY);
  move(answers, shift);
  return answers;
});
const projects = new Map();
/** Loads a project when it is opened for the first time and keeps its changes until the page is closed. */
function project(ref) {
  if (!projects.has(ref))
    projects.set(
      ref,
      (async () => {
        const known = (await server)["/projects"].find((x) => x.ref === ref);
        if (!known)
          throw new Refusal(404, "project_not_found", "This project does not exist or you do not have access");
        const p = move(await file(ref), shift);
        p.ref = ref;
        p.logs ??= [];
        p.log = [];
        if (p.like) {
          const base = await project(p.like);
          for (const k of ["visible", "files", "sql", "advice"]) p[k] = { ...base[k], ...p[k] };
          p.tables = { ...base.fresh, ...p.tables };
        }
        p.fresh = p.tables;
        p.rows = Object.fromEntries(
          Object.entries(p.tables).map(([name, { columns, rows }]) => [
            name,
            rows.map((r) => Object.fromEntries(columns.map((c, i) => [c, r[i]]))),
          ]),
        );
        p.next = {}; // the last number of identity columns, by table
        p.openViews = new Set(
          p.get["/advisor"].filter((x) => x.code === "view_bypasses_policies").map((x) => x.object),
        );
        p.answers = new Map(Object.entries(p.sql).map(([k, v]) => [plain(k), v]));
        p.advices = new Map(Object.entries(p.advice).map(([k, v]) => [plain(k), v]));
        const answers = await server;
        await addKnowledge(p, {
          rag: await (await load(new URL("./templates/rag.sql", import.meta.url))).text(),
          run: (sql) => run(p, sql, { insert: () => {} }),
          members: answers["/members"],
          me: answers["/me"],
        });
        fillLog(p);
        return p;
      })(),
    );
  return projects.get(ref);
}

// ---- traffic: request counts and the log ----
const noise = (n) => {
  const x = Math.sin(n * 12.9898) * 43758.5453;
  return x - Math.floor(x);
};
const BY_HOUR = [6, 4, 3, 2, 2, 4, 10, 22, 38, 52, 60, 64, 70, 66, 62, 64, 70, 82, 96, 100, 88, 62, 36, 16],
  VOLUME = { "demo-shop": 6, "demo-shop-test": 0.2 };
const OPENED = new Date().setMinutes(0, 0, 0);
/** Requests per hour, always the same for the same hour. Every error is in the log too (fillLog), so none is added later. */
function usage(ref, hours) {
  const now = Date.now(),
    last = new Date(now).setMinutes(0, 0, 0);
  return Array.from({ length: hours }, (_, i) => {
    const at = last - (hours - 1 - i) * HOUR,
      n = at / HOUR,
      day = new Date(at),
      part = at === last ? (now - last) / HOUR : 1,
      weekend = day.getDay() % 6 === 0 ? 1.25 : 1,
      requests = Math.round(
        BY_HOUR[day.getHours()] *
          (VOLUME[ref] ?? 0) *
          weekend *
          (0.75 + noise(n) / 2) *
          (1 - (last - at) / DAY / 90) *
          part,
      );
    return {
      hour: day.toISOString(),
      requests,
      errors: at < OPENED && requests > 80 && noise(n + 0.5) < 0.12 ? 1 + Math.floor(noise(n + 0.7) * 3) : 0,
      avg_ms: requests ? 9 + Math.round(noise(n + 0.3) * 14) : 0,
      bytes: requests * 2300,
    };
  });
}
const sum = (list, k) => list.reduce((a, x) => a + x[k], 0);
let logId = 48000;
function addLog(p, entry, at = Date.now()) {
  p.log.unshift({ id: ++logId, at: new Date(at).toISOString(), ...entry });
  p.log.length = Math.min(p.log.length, 2000);
}
/** One more request of an app, picked from the recorded ones. */
function appRequest(p, at, failed = false) {
  const list = p.logs.filter((x) => x.status >= 500 === failed);
  let n = Math.random() * sum(list, "often");
  const { often, ...x } = list.find((y) => (n -= y.often) < 0) ?? list[0];
  addLog(
    p,
    {
      ...x,
      ms: x.ms > 1000 ? x.ms : Math.round(x.ms * (0.6 + Math.random() * 1.8)),
      ip: "198.51.100." + (20 + Math.floor(Math.random() * 60)),
      source: "api",
    },
    at,
  );
}
/** The log of the last day: dense at the end, and with exactly the errors that usage() counts. */
function fillLog(p) {
  if (!p.logs.length) return;
  const times = [],
    end = Date.now();
  for (let at = end; at > end - DAY; at -= Math.random() * (times.length < 240 ? 90e3 : 6 * MINUTE)) times.push([at]);
  for (const { hour, errors } of usage(p.ref, 24))
    for (let i = 0; i < errors; i++) times.push([Date.parse(hour) + Math.random() * HOUR, true]);
  times.sort((a, b) => a[0] - b[0]);
  for (const [at, failed] of times) appRequest(p, at, failed);
}
function logs(p, query) {
  const after = Number(query.get("after")),
    level = query.get("level"),
    area = query.get("area"),
    q = (query.get("q") ?? "").toLowerCase();
  if (after && p.logs.length && Math.random() < 0.6) appRequest(p);
  return p.log
    .filter(
      (x) =>
        x.id > after &&
        (!area || x.path.startsWith(`/${area}/`)) &&
        (!level || x.status >= { warn: 400, error: 500, slow: 0 }[level]) &&
        (level !== "slow" || (x.ms >= 500 && x.status !== 101)) && // 101: a realtime connection, the time it was open
        [x.method, x.path, x.code, x.error, x.status].join(" ").toLowerCase().includes(q),
    )
    .slice(0, Number(query.get("limit")) || 200);
}
/** Writes a change made in the demo into the activity log. */
async function note(p, action, target, detail = null) {
  const answers = await server,
    entry = {
      id: Date.now(),
      at: new Date().toISOString(),
      actor: answers["/me"].name,
      ip: answers["/settings"].your_ip,
    };
  Object.assign(entry, { action, target, detail, ok: true });
  p?.get["/audit"].unshift(entry);
  answers["/audit"].unshift({ ...entry, project: p?.ref ?? null });
}

// ---- schedules ----
/** The next (step 1) or the last (step -1) n times of a schedule. The demo knows only the time zone of the visitor. */
function cronTimes(schedule, n, step = 1) {
  const parts = schedule.trim().split(/\s+/);
  if (parts.length !== 5)
    throw new Refusal(400, "bad_schedule", "the schedule needs 5 parts (minute hour day month weekday)");
  const LIMITS = [
    [0, 59],
    [0, 23],
    [1, 31],
    [1, 12],
    [0, 7],
  ];
  const [minutes, hours, days, months, weekdays] = parts.map((part, i) => {
    const [low, high] = LIMITS[i],
      allowed = new Set();
    for (const x of part.split(",")) {
      const m = x.match(/^(?:\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/),
        from = Number(m?.[1] ?? low),
        to = Number(m?.[2] ?? (m?.[1] && !m[3] ? m[1] : high)),
        every = Number(m?.[3] ?? 1);
      if (!m || from < low || to > high || to < from || every < 1)
        throw new Refusal(400, "bad_schedule", "could not read the schedule: " + part);
      for (let v = from; v <= to; v += every) allowed.add(i === 4 ? v % 7 : v);
    }
    return allowed;
  });
  // like cron: if both the day and the weekday are limited, one of them is enough
  const dayFits = (t) => {
    const a = days.has(t.getDate()),
      b = weekdays.has(t.getDay());
    return months.has(t.getMonth() + 1) && (parts[2] !== "*" && parts[4] !== "*" ? a || b : a && b);
  };
  const out = [],
    t = new Date();
  t.setSeconds(0, 0);
  if (step > 0) t.setMinutes(t.getMinutes() + 1);
  for (const end = Date.now() + step * 800 * DAY; out.length < n && (end - t) * step > 0;) {
    if (!dayFits(t)) {
      step > 0 ? t.setHours(24, 0) : t.setHours(0, -1);
      continue;
    }
    if (minutes.has(t.getMinutes()) && hours.has(t.getHours())) out.push(t.toISOString());
    t.setMinutes(t.getMinutes() + step);
  }
  return out;
}
const jobRuns = (p, job) => {
  const outcomes = p.runs[job.id] ?? [];
  return cronTimes(job.schedule, outcomes.length, -1).map((start, i) => {
    const [status, message, ms] = outcomes[i];
    return { id: 5000 - i, status, message, start, end: new Date(Date.parse(start) + ms).toISOString() };
  });
};
const cron = (p) => ({
  ...p.get["/cron"],
  jobs: p.get["/cron"].jobs.map((job) => {
    const [last] = jobRuns(p, job);
    return {
      ...job,
      last_status: last?.status ?? null,
      last_message: last?.message ?? null,
      last_start: last?.start ?? null,
      last_end: last?.end ?? null,
      next: cronTimes(job.schedule, 1)[0] ?? null,
    };
  }),
});

// ---- SQL and structure ----
/** Runs statements that change the structure, all or none, and writes them into the activity. */
async function change(p, sql, action, target, detail) {
  const twin = await twinOf(p, sql);
  let done;
  try {
    done = atomic(p, () => run(p, sql, { twin, insert: (t, set) => insertRow(p, t, set) }));
  } catch (e) {
    throw e instanceof Unsupported ? refuse(text.schema) : e;
  }
  await note(p, action, target, detail);
  return done;
}
/** The structure of another project in which the same migration was applied. */
async function twinOf(p, sql) {
  for (const loading of projects.values()) {
    const other = await loading.catch(() => p);
    if (other !== p && other.get["/migrations"].some((m) => m.sql === sql)) return other.schema;
  }
}
async function migrate(p, { name, sql }) {
  const list = p.get["/migrations"],
    known = list.find((x) => x.name === name.trim());
  if (!name.trim() || !sql.trim()) throw new Refusal(400, "name_required", "A migration needs a name and SQL");
  if (known && known.sql !== sql)
    throw new Refusal(
      409,
      "checksum_mismatch",
      "A migration with this name and different content was already applied; use a new name",
    );
  const ms = 4 + Math.round(Math.random() * 14);
  if (known) return { status: "already_applied", name, ms };
  await change(p, sql, "migration.apply", name.trim());
  list.unshift({
    name: name.trim(),
    sql,
    applied_by: (await server)["/me"].name,
    applied_at: new Date().toISOString(),
    ms,
  });
  return { status: "applied", name, ms };
}
async function runSql(p, { sql, as, write }) {
  const query = plain(sql),
    known = !as && p.answers.get(query);
  if (known) return { ...known, read_only: !write };
  const answer = (results) => ({ results, ms: 1 + Math.round(Math.random() * 3), read_only: !write }),
    [, command] = query.match(/^(create|alter|drop|truncate|comment|insert|grant|revoke)\b/i) ?? [];
  if (command && !as) {
    if (!write) throw pg("25006", `cannot execute ${command.toUpperCase()} in a read-only transaction`);
    const done = await change(p, sql, "sql", "", { sql: sql.slice(0, 1000), as: "" });
    return answer(done.map(([name, rows]) => ({ ...result([], []), command: name, affected: rows })));
  }
  const [, explained] = query.match(/^explain \(analyze, buffers\) (.*)$/i) ?? [],
    found = explained ? plan(p, explained) : simpleSelect(p, query, as);
  if (!found) throw refuse(text.sql);
  return answer([found]);
}
function setSwitch(p, key, { table, enabled }) {
  tableOf(p, table)[key] = enabled;
  note(p, `${key}.${enabled ? "enable" : "disable"}`, table);
  return { ok: true };
}
/** The SQL that a policy template stands for; the same wording as on the server. */
function policySql(p, { table, preset, column, value }) {
  const t = tableOf(p, table),
    on = `on public.${quoteIdent(table)}`,
    c = t.columns.find((x) => x.name === column);
  const own = () => {
    if (!c) throw new Refusal(400, "column_required", "Pick a column of the table for this template");
    if (c.type !== "uuid") throw new Refusal(400, "column_type", "The user column must be of type uuid");
    return `${quoteIdent(column)} = (select auth.uid())`;
  };
  const role = () => {
    if (!value) throw new Refusal(400, "value_required", "Give the app role for this template (app_metadata.role)");
    return `(select auth.jwt()) -> 'app_metadata' ->> 'role' = '${value.replaceAll("'", "''")}'`;
  };
  const lines = {
    own_rows: () => [`create policy "own rows" ${on} for all to authenticated using (${own()}) with check (${own()});`],
    read_all_write_own: () => [
      `create policy "signed-in users read" ${on} for select to authenticated using (true);`,
      `create policy "insert own rows" ${on} for insert to authenticated with check (${own()});`,
      `create policy "update own rows" ${on} for update to authenticated using (${own()}) with check (${own()});`,
      `create policy "delete own rows" ${on} for delete to authenticated using (${own()});`,
    ],
    authenticated_read: () => [`create policy "signed-in users read" ${on} for select to authenticated using (true);`],
    authenticated_all: () => [
      `create policy "signed-in users read and write" ${on} for all to authenticated using (true) with check (true);`,
    ],
    public_read: () => [`create policy "anyone can read" ${on} for select to anon, authenticated using (true);`],
    public_insert: () => [
      `grant insert ${on} to anon;`,
      `create policy "anyone can add rows" ${on} for insert to anon, authenticated with check (true);`,
    ],
    app_role: () => [
      `create policy ${quoteIdent(value.slice(0, 40) + " role reads and writes")} ${on} for all to authenticated using (${role()}) with check (${role()});`,
    ],
  }[preset]();
  if (/auth\.uid/.test(lines.join()) && t.pk[0] !== column)
    lines.push(
      `create index if not exists ${quoteIdent(`${table}_${column}`.slice(0, 55) + "_idx")} ${on} (${quoteIdent(column)});`,
    );
  return [`alter table public.${quoteIdent(table)} enable row level security;`, ...lines].join("\n");
}

// ---- keys and backups ----
/** Creates a key for a project (or, without one, for the whole server). The value is the same obvious placeholder every time. */
async function createKey(p, { name, kind, scopes = [], expires_in_days: days }) {
  const answers = await server,
    at = Date.now(),
    info = {
      id: crypto.randomUUID(),
      name: name.trim(),
      kind,
      hint: "demo",
      scopes,
      created_by: answers["/me"].name,
      created_at: new Date(at).toISOString(),
      expires_at: Number(days) ? new Date(at + days * DAY).toISOString() : null,
      revoked_at: null,
      last_used_at: null,
    };
  if (!info.name) throw new Refusal(400, "name_required", "Give the key a name");
  if (kind === "agent") answers["/agents"].unshift({ ...info, project: p?.ref ?? null });
  p?.get["/keys"][kind === "agent" ? "agents" : "app"].unshift(info);
  await note(p, "key.create", info.name, { kind, ...(kind === "agent" && { scopes }), days: Number(days) || 0 });
  return {
    key: `bh_${kind}_demo_not_a_real_key`,
    info,
    note: "This key will not be shown again.",
    ...(kind === "agent" && { mcp_url: `${answers["/me"].url}/mcp${p ? "/" + p.ref : ""}` }),
  };
}
/** Revokes a key; the key of an agent is in the list of its project and in the list of the server. */
async function revokeKey(p, id) {
  const { "/agents": agents } = await server,
    ref = p?.ref ?? agents.find((x) => x.id === id)?.project,
    keys = ref ? (await project(ref)).get["/keys"] : { app: [], agents: [] },
    found = [...agents, ...keys.app, ...keys.agents].filter((x) => x.id === id);
  if (!found.length) throw notFound();
  for (const x of found) x.revoked_at = new Date().toISOString();
  for (const list of [agents, keys.app, keys.agents]) list.sort((a, b) => !!a.revoked_at - !!b.revoked_at);
  await note(p, "key.revoke", found[0].name);
  return { ok: true };
}
async function createBackup(p) {
  const list = p.get["/backups"],
    started = new Date(),
    finished = new Date(started.getTime() + 1800).toISOString(),
    id = `${started.toISOString().slice(0, 19).replace(/[-:]/g, "")}-manual`,
    offsite = (await server)["/settings/offsite"].settings.enabled;
  list.unshift({
    id,
    kind: "manual",
    status: "ok",
    bytes: (list[0]?.bytes ?? 96000) + 640,
    error: null,
    started_at: started.toISOString(),
    finished_at: finished,
    offsite_at: offsite ? finished : null,
    offsite_error: null,
  });
  (await server)["/projects/stats"].find((x) => x.ref === p.ref).last_backup = { at: finished, status: "ok" };
  await note(p, "backup.create", "manual");
  return { id, status: "ok" };
}

// ---- files ----
function listObjects(p, bucket, { prefix = "", search = "", limit = 1000, offset = 0, sortBy }) {
  const at = prefix && prefix.replace(/\/*$/, "/"),
    folders = new Map(),
    files = [];
  for (const x of p.files[bucket] ?? []) {
    if (!x.name.startsWith(at)) continue;
    const [first, ...rest] = x.name.slice(at.length).split("/");
    if (!first.toLowerCase().includes(search.toLowerCase())) continue;
    if (rest.length) folders.set(first, { name: first, id: null, updated_at: null, created_at: null, metadata: null });
    else files.push({ ...x, name: first });
  }
  const key = sortBy?.column ?? "name",
    down = sortBy?.order === "desc" ? -1 : 1;
  files.sort((a, b) => down * String(a[key]).localeCompare(String(b[key])));
  return [...folders.values(), ...files].slice(offset, offset + limit);
}

// ---- answers ----
const GET = {
  "": async (p) => p.get[""],
  "/overview": (p) => {
    const o = p.get["/overview"],
      tables = p.schema.tables.filter((t) => t.kind === "table"),
      [last] = p.get["/migrations"],
      [backup] = p.get["/backups"];
    return {
      ...o,
      db: {
        ...o.db,
        tables: tables.length,
        functions: p.schema.functions.length,
        rows: tables.reduce((a, t) => a + p.rows[t.name].length, 0),
        keys: p.get["/keys"].app.filter((x) => !x.revoked_at).length,
        last_migration: last ? { name: last.name, at: last.applied_at } : null,
      },
      last_backup: backup
        ? [{ id: backup.id, status: backup.status, at: backup.finished_at, bytes: backup.bytes }]
        : [],
    };
  },
  "/schema": (p) => ({
    ...p.schema,
    tables: p.schema.tables.map((t) => {
      if (t.kind !== "table") return t;
      const rows = p.rows[t.name].length,
        // the size of a new table: its indexes, one page for long texts and the pages of its rows
        bytes = t.bytes || 8192 * (1 + Math.ceil(rows / 60)) + t.indexes.reduce((a, x) => a + x.bytes, 0);
      return { ...t, rows, bytes };
    }),
  }),
  "/advisor": advisor,
  "/types": (p) => typescript(p.schema),
  "/usage": (p, { query }) => usage(p.ref, Math.min(Number(query.get("hours")) || 24, 24 * 90)),
  "/logs": (p, { query }) => logs(p, query),
  "/users": (p, { query }) => {
    const q = (query.get("q") ?? "").toLowerCase(),
      per = Number(query.get("per_page")) || 50,
      from = ((Number(query.get("page")) || 1) - 1) * per,
      found = p.users.filter((u) => u.email.includes(q) || u.id.startsWith(q));
    return { users: found.slice(from, from + per), total: found.length };
  },
  "/cron": cron,
  "/audit": (p, { query }) => (query.get("before") ? [] : p.get["/audit"]),
  "/storage/v1/bucket": (p) => p.buckets,
  "/cron/:/runs": (p, { args: [id] }) =>
    jobRuns(
      p,
      p.get["/cron"].jobs.find((x) => String(x.id) === id),
    ),
  "/webhooks/:/log": (p, { args: [id] }) => p.deliveries[id] ?? [],
  "/diff/:": async (p, { args: [other] }) => difference(p, await project(other)),
  "/rest/v1/:": (p, { args: [table], query, headers }) => readRows(p, table, query, headers),
};
const POST = {
  "/rows/:": (p, { args: [table], body }) => {
    const done = changeRows(p, table, body);
    note(p, "data.change", table, done.count);
    return done;
  },
  "/migrations": (p, { body }) => migrate(p, body),
  "/sql": (p, { body }) => runSql(p, body),
  "/advisor/index": (p, { body }) => {
    const known = p.advices.get(plain(body.sql)) ?? indexAdvice(p, plain(body.sql));
    if (!known) throw refuse(text.sql);
    return known;
  },
  "/rls": (p, { body }) => setSwitch(p, "rls", body),
  "/realtime": (p, { body }) => setSwitch(p, "realtime", body),
  "/cron/preview": (p, { body }) => ({ next: cronTimes(body.schedule, 5) }),
  "/policies": async (p, { body }) => {
    const sql = policySql(p, body);
    if (!body.dry) await change(p, sql, "policy.create", body.table, { template: body.preset });
    return { sql, applied: !body.dry };
  },
  "/extensions": async (p, { body: { name, enabled } }) => {
    setExtension(p, name, enabled);
    await note(p, `extension.${enabled ? "enable" : "disable"}`, name);
    return { ok: true };
  },
  "/keys": (p, { body }) => createKey(p, body),
  "/backups": createBackup,
  "/queries": (p, { body }) => {
    const list = p.get["/queries"],
      at = list.findIndex((x) => x.id === body.id),
      entry = {
        id: body.id ?? crypto.randomUUID(),
        name: body.name,
        sql: body.sql,
        updated_at: new Date().toISOString(),
      };
    if (at >= 0) list.splice(at, 1);
    list.unshift(entry);
    return { id: entry.id };
  },
  "/storage/v1/object/list/:": (p, { args: [bucket], body }) => listObjects(p, bucket, body),
};
/** Removes an entry from a recorded list. */
const removeFrom =
  (list, action) =>
  async (p, { args: [id] }) => {
    const at = p.get[list].findIndex((x) => x.id === id);
    if (at < 0) throw notFound();
    p.get[list].splice(at, 1);
    if (action) await note(p, action, id);
    return { ok: true };
  };
const DELETE = {
  "/keys/:": (p, { args: [id] }) => revokeKey(p, id),
  "/policies/:/:": async (p, { args: [table, name] }) => {
    const sql = `drop policy ${quoteIdent(name)} on public.${quoteIdent(table)};`;
    await change(p, sql, "policy.delete", `${table}.${name}`);
    return { ok: true, sql };
  },
  "/queries/:": removeFrom("/queries"),
  "/backups/:": removeFrom("/backups", "backup.delete"),
};
const ago = (hours) => new Date(Date.now() - hours * 3600e3).toISOString();
const connected = (p) =>
  p.ref === "demo-shop"
    ? [
        {
          id: "6f1d2c9a-0000-4000-8000-000000000001",
          provider: "vercel",
          target: "team_demo/prj_demo",
          name: "demo-shop-web",
          settings: {
            url: "",
            names: {
              url: ["NEXT_PUBLIC_SUPABASE_URL"],
              publishable: ["NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY"],
              secret: [],
            },
            deploy: true,
          },
          status: "ok",
          error: null,
          created_by: "Ada",
          created_at: ago(200),
          synced_at: ago(30),
        },
      ]
    : [];
const updates = () => ({
  version: "0.4.1",
  enabled: true,
  checked_at: ago(5),
  error: "",
  newer: [],
  settings: { auto: "fixes", installer: "coolify", url: "https://coolify.example.com", target: "k4s8wc0demo" },
  has_token: true,
  chosen: true,
  night: { hour: 3, zone: "Europe/Berlin" },
  history: [
    {
      id: 1,
      from_version: "0.4.0",
      to_version: "0.4.1",
      started_by: "Ada",
      status: "ok",
      error: null,
      started_at: ago(400),
    },
  ],
  helper_seen: null,
  suggested: { installer: "coolify", target: "k4s8wc0demo" },
});
const AI = aiRoutes(note, async () => (await server)["/me"]),
  ROUTES = {
    ...AI,
    GET: { ...GET, ...AI.GET, "/connections": connected },
    POST: { ...POST, ...AI.POST },
    DELETE: { ...DELETE, ...AI.DELETE },
  };
function find(routes = {}, path) {
  const parts = path.split("/");
  for (const [pattern, answer] of Object.entries(routes)) {
    const wanted = pattern.split("/");
    if (wanted.length === parts.length && wanted.every((x, i) => x === ":" || x === parts[i]))
      return [answer, parts.filter((_, i) => wanted[i] === ":").map(decodeURIComponent)];
  }
}
/** An address the demo does not know, for example after an update of the panel: an empty answer keeps the page usable. */
const unknown = (path) => {
  console.warn("BaseHive demo: no recorded answer for", path);
  return [];
};
async function answerProject(ref, path, request) {
  const p = await project(ref),
    [answer, args] = find(ROUTES[request.method], path) ?? [];
  if (answer) return answer(p, { ...request, args });
  if (request.method !== "GET") throw refuse(text.write);
  const object = path.match(/^\/storage\/v1\/object\/authenticated\/(.+)$/);
  if (object) return load(new URL("files/" + object[1], DATA));
  return p.get[path] ?? unknown(path);
}
async function answerServer(path, { method, query, body }) {
  const answers = await server,
    agent = method === "DELETE" && path.match(/^\/agents\/([^/]+)$/)?.[1];
  if (agent) return revokeKey(null, agent);
  if (method === "POST" && path === "/agents")
    return createKey(body.project ? await project(body.project) : null, { ...body, kind: "agent" });
  const member = method === "PATCH" && answers["/members"].find((x) => path === "/members/" + x.id);
  if (member && Object.keys(body).join() === "memory_review") {
    member.memory_review = body.memory_review;
    await note(null, "member.update", member.email, { memory_review: body.memory_review });
    return { ok: true };
  }
  if (method !== "GET") throw refuse(text.write);
  if (path === "/projects/stats")
    return answers[path].map((x) => {
      const day = usage(x.ref, 24);
      return { ...x, requests: sum(day, "requests"), errors: sum(day, "errors"), series: day.map((y) => y.requests) };
    });
  if (path === "/server") {
    const [hour] = usage("demo-shop", 2);
    return { ...answers[path], requests: { hour: hour.requests, errors: hour.errors, avg_ms: hour.avg_ms } };
  }
  if (path === "/updates") return updates();
  if (path === "/settings")
    return {
      ...answers[path],
      timezone: updates().night.zone,
      address: { url: "https://db.example.com", domain: "", fixed: true },
    };
  if (path === "/audit" && query.get("before")) return [];
  return answers[path] ?? unknown(path);
}
async function answer(url, { method = "GET", body, headers, signal } = {}) {
  const path = url.pathname.slice(API.length),
    started = performance.now(),
    inProject = path.match(/^\/projects\/(?!stats$)([^/]+)(.*)$/),
    request = {
      method,
      query: url.searchParams,
      headers: new Headers(headers),
      body: typeof body === "string" ? JSON.parse(body) : body,
    };
  await translated;
  let r;
  try {
    r = await (inProject
      ? answerProject(decodeURIComponent(inProject[1]), inProject[2], request)
      : answerServer(path, request));
    signal?.throwIfAborted();
    if (!(r instanceof Response)) r = typeof r === "string" ? new Response(r) : Response.json(r);
  } catch (e) {
    if (signal?.aborted) throw e;
    if (!(e instanceof Refusal)) console.error(e);
    const x = e instanceof Refusal ? e : new Refusal(500, "demo", text.failed);
    r = Response.json(x.body, { status: x.status });
  }
  // like on the server, data requests made in the panel show up in the log too
  if (inProject && /^\/(rest|storage)\//.test(inProject[2])) {
    const p = await project(inProject[1]).catch(() => null),
      ip = (await server.catch(() => null))?.["/settings"].your_ip;
    if (p)
      addLog(p, {
        method,
        path: inProject[2],
        params: [...new Set(url.searchParams.keys())].sort(),
        status: r.status,
        ms: 1 + Math.round(performance.now() - started),
        bytes: (await r.clone().arrayBuffer()).byteLength,
        ip,
        source: "panel",
      });
  }
  return r;
}
const isApi = (url) => url.origin === location.origin && url.pathname.startsWith(API + "/");
window.fetch = (input, init) => {
  const url = new URL(input.url ?? input, location.href);
  return isApi(url) ? answer(url, init) : load(input, init);
};

// ---- downloads: links to the server become files made in the browser ----
async function exportTable(ref, name, format) {
  const { download, csv } = await import("./core.js"),
    p = await project(ref),
    t = tableOf(p, name),
    columns = t.columns.map((c) => c.name),
    rows = p.rows[name];
  const content =
    format === "json"
      ? rows.map((r) => JSON.stringify(r) + "\n").join("")
      : format === "excel"
        ? "\uFEFF" +
          [columns, ...rows.map((r) => t.columns.map((c) => sqlText(c, r[c.name]) ?? ""))]
            .map((r) => r.map((x) => (/[";\n]/.test(x) ? `"${x.replaceAll('"', '""')}"` : x)).join(";"))
            .join("\r\n")
        : csv(
            columns,
            rows.map((r) => t.columns.map((c) => sqlText(c, r[c.name]))),
          ).slice(1); // without the BOM
  const day = new Date().toISOString().slice(2, 10).replaceAll("-", "");
  download(`${ref}-${name}-${day}.${format === "json" ? "ndjson" : "csv"}`, content);
  note(p, "data.export", name, { format });
}
const onLink = async (e) => {
  const a = e.target.closest?.("a[href]"),
    url = a && new URL(a.href);
  if (!url || !isApi(url)) return;
  e.preventDefault();
  const [, ref, table] = url.pathname.match(/\/projects\/([^/]+)\/export\/(.+)$/) ?? [];
  if (table) return exportTable(decodeURIComponent(ref), decodeURIComponent(table), url.searchParams.get("format"));
  (await import("./core.js")).toast(text.write, true);
};
addEventListener("click", onLink, true);
addEventListener("auxclick", onLink, true);

const style = new CSSStyleSheet();
style.replaceSync(`
    #toasts .demo-note > .icon { color: var(--info); }
  body:has(.demo-bar) { display: flex; flex-direction: column; height: 100dvh; }
  body:has(.demo-bar) #root { flex: 1; min-height: 0; contain: layout; } /* the mobile menu is placed below the bar */
  body:has(.demo-bar) .shell { height: 100%; }
  body:has(.demo-bar) .skip:not(:focus-visible) { translate: 0 -240px; } /* it starts below the bar, so it has to go further up */
  .demo-bar { display: flex; align-items: center; justify-content: center; gap: 4px 14px; flex: none; padding: 4px 8px 4px 14px;
    background: var(--primary); color: var(--primary-ink); font-size: 12.5px; line-height: 1.35; }
  .demo-bar a { color: inherit; font-weight: 600; text-decoration: underline; text-underline-offset: 2px; white-space: nowrap; }
  .demo-bar button { flex: none; width: 26px; height: 26px; border: 0; border-radius: 6px; background: none; color: inherit; font: inherit; font-size: 17px; line-height: 1; cursor: pointer; }
  @media (max-width: 640px) {
    .demo-bar { flex-wrap: wrap; justify-content: flex-start; padding-block: 6px; }
    .demo-bar span { flex: 1 0 calc(100% - 60px); }
    .demo-bar button { order: 1; }
    .demo-bar a { order: 2; }
  }
  .demo-bar button:hover { background: rgb(255 255 255 / 0.18); }
  .demo-bar :focus-visible { outline: 2px solid currentColor; outline-offset: 1px; }`);
document.adoptedStyleSheets.push(style);

// ---- notes ----
/** What the demo cannot do is no error: its notes lose the red look that the panel gives to every refusal. */
function calmNotes() {
  for (const x of document.querySelectorAll(".notice.bad, #toasts > .bad, .demo-note")) {
    const ours = [text.write, text.sql, text.schema].includes(x.textContent.trim());
    if (ours === x.classList.contains("demo-note")) continue;
    x.classList.toggle("bad", !ours); // a dialog uses the same box again for a real error
    x.classList.toggle("info", ours);
    x.classList.toggle("demo-note", ours);
    if (ours) import("./icons.js").then(({ icon }) => x.querySelector(":scope > .icon")?.replaceWith(icon("info")));
  }
}
new MutationObserver(calmNotes).observe(document.body, { childList: true, subtree: true });

// ---- banner ----
if (read(sessionStorage, "basehive.demo") !== "closed") {
  await translated;
  const bar = document.createElement("aside"),
    about = document.createElement("span"),
    docs = document.createElement("a"),
    link = document.createElement("a"),
    close = document.createElement("button");
  bar.className = "demo-bar";
  about.textContent = text.about;
  Object.assign(docs, { href: "docs/index.html", textContent: text.docs });
  Object.assign(link, { href: REPOSITORY, target: "_blank", rel: "noopener", textContent: text.link });
  Object.assign(close, { type: "button", ariaLabel: text.close, title: text.close, textContent: "×" });
  close.onclick = () => {
    bar.remove();
    try {
      sessionStorage.setItem("basehive.demo", "closed");
    } catch {
      /* private window: the bar comes back after a reload */
    }
  };
  bar.append(about, docs, link, close);
  document.body.prepend(bar);
}
