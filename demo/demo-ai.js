// Documents, vectors, memory and queues of the browser demo. Nothing is sent anywhere: "meaning" is imitated with groups of
// similar words, and vectors appear after a moment, as if a provider had answered.
import { insertRow, visibleRows } from "./demo-rows.js";
import { now, Refusal } from "./demo-values.js";
import { DOCUMENTS, MEANINGS, MEMORIES, messageOf, QUEUES } from "./demo-ai-data.js";

const HOUR = 3600e3,
  DAY = 24 * HOUR,
  SHOP = "demo-shop",
  ago = (hours) => new Date(Date.now() - hours * HOUR).toISOString().replace("Z", "+00:00"),
  missing = () => new Refusal(404, "not_found", "Record not found");
const noise = (n) => {
  const x = Math.sin(n * 78.233) * 43758.5453;
  return x - Math.floor(x);
};

// ---- searching ----
const COMMON = new Set(
    "a an and are as at can do does for how i in is it long my of on or the to we what when which who you take".split(
      " ",
    ),
  ),
  wordsOf = (text) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [],
  GROUPS = new Map(MEANINGS.flatMap((line, i) => line.split(" ").map((w) => [w, i])));
const meaningOf = (text) => {
  const v = {};
  for (const w of wordsOf(text)) {
    const g = GROUPS.get(w);
    if (g !== undefined) v[g] = (v[g] ?? 0) + 1;
  }
  return v;
};
const nearness = (a, b) => {
  const size = (v) => Math.hypot(...Object.values(v)) || 1;
  return Object.keys(a).reduce((s, k) => s + a[k] * (b[k] ?? 0), 0) / (size(a) * size(b));
};
/** Ranks by words and by meaning and merges both lists, like the server. text(x) and ready(x): what to look at, has a vector. */
function rank(items, query, text, ready) {
  const starts = [...new Set(wordsOf(query))]
      .filter((w) => w.length > 2 && !COMMON.has(w))
      .map((w) => (w.length > 5 ? w.slice(0, -2) : w)),
    place = (score) =>
      new Map(
        items
          .map((x) => [x, score(x)])
          .filter((x) => x[1] > 0)
          .sort((a, b) => b[1] - a[1])
          .map(([x, s], i) => [x, [i + 1, s]]),
      ),
    all = items.map((x) => wordsOf(text(x))),
    weight = new Map(
      starts.map((s) => [
        s,
        Math.log(1 + items.length / (1 + all.filter((l) => l.some((w) => w.startsWith(s))).length)),
      ]),
    ),
    byWord = place((x) => {
      const l = all[items.indexOf(x)];
      return (
        starts.reduce((s, w) => s + l.filter((y) => y.startsWith(w)).length * weight.get(w), 0) /
        Math.sqrt(l.length + 20)
      );
    }),
    meaning = meaningOf(query),
    byMeaning = place((x) => (ready(x) ? nearness(meaning, meaningOf(text(x))) - 0.2 : 0));
  return items
    .filter((x) => byWord.has(x) || byMeaning.has(x))
    .map((x) => {
      const [w] = byWord.get(x) ?? [],
        [m, s] = byMeaning.get(x) ?? [];
      return {
        x,
        w: w ?? null,
        m: m ?? null,
        s: m ? 0.55 + s / 3 : null,
        score: (w ? 1 / (60 + w) : 0) + (m ? 1 / (60 + m) : 0),
      };
    })
    .sort((a, b) => b.score - a.score);
}

// ---- vectors ----
const vector = (n) =>
  `[${Array.from({ length: 768 }, (_, i) => (noise(n * 31 + i) / 14 - 0.0357).toFixed(6)).join(",")}]`;
/** Rows wait in the order of the table; about five of them are done every second. */
function wait(p, t, rows) {
  let at = Math.max(Date.now(), ...p.ai.waiting.values());
  for (const r of rows) {
    r[t.target] = null;
    p.ai.waiting.set(r, (at += 200));
  }
}
/** What a provider would have answered since the last look. */
function settle(p) {
  if (!p.ai.provider) return;
  for (const t of p.vectors)
    for (const r of p.rows[t.table] ?? []) {
      if (r[t.target] !== null) continue;
      if (!p.ai.waiting.has(r)) wait(p, t, [r]); // added in the table editor
      if (p.ai.waiting.get(r) > Date.now()) continue;
      r[t.target] = vector(++p.ai.made);
      p.ai.waiting.delete(r);
      count(p, t.columns.reduce((a, c) => a + String(r[c] ?? "").length, 0) / 4);
    }
}
function count(p, tokens) {
  const day = new Date().toISOString().slice(0, 10);
  let x = p.ai.usage.find((y) => y.day === day);
  if (!x) p.ai.usage.push((x = { day, tokens: 0, requests: 0 }));
  x.tokens += Math.round(tokens);
  x.requests++;
}
const PRESETS = [
  ["gemini", "Google Gemini", "https://generativelanguage.googleapis.com/v1beta/openai", "gemini-embedding-001", true],
  ["openai", "OpenAI", "https://api.openai.com/v1", "text-embedding-3-small", true],
  ["ollama", "Ollama", "http://ollama:11434/v1", "embeddinggemma", false],
  ["custom", "", "", "", true],
].map(([id, name, url, model, key]) => ({ id, name, url, model, dimensions: 768, key }));
function aiState(p) {
  settle(p);
  const { provider, url, model, dimensions, has_key, app_memory, daily_tokens, usage } = p.ai,
    tables = p.vectors
      .filter((t) => p.rows[t.table])
      .map((t) => {
        const rows = p.rows[t.table],
          done = rows.filter((r) => r[t.target] !== null).length;
        return { ...t, type: "vector(768)", rows: rows.length, done, waiting: rows.length - done, failed: 0 };
      });
  return {
    ...{
      provider,
      url,
      model,
      dimensions,
      has_key,
      app_memory,
      daily_tokens,
      presets: PRESETS,
      private_hosts: ["ollama"],
    },
    usage: usage.filter((x) => Date.now() - Date.parse(x.day) < 14 * DAY),
    status: { waiting: tables.reduce((a, t) => a + t.waiting, 0), failed: 0, error: "", retry_at: null },
    tables,
    candidates: p.schema.tables
      .filter((t) => t.kind === "table" && t.pk.length)
      .flatMap((t) =>
        t.columns
          .filter((c) => c.udt === "vector" && !p.vectors.some((x) => x.table === t.name && x.target === c.name))
          .map((c) => ({
            table: t.name,
            target: c.name,
            type: c.type.replace("extensions.", ""),
            columns: t.columns.filter((x) => x.type === "text").map((x) => x.name),
          })),
      ),
  };
}

// ---- documents ----
const installed = (p) => !!p.rows.documents && !!p.rows.chunks,
  partsOf = (p, id) => p.rows.chunks.filter((x) => x.document_id === id).sort((a, b) => a.position - b.position);
function summary(p, d) {
  const parts = partsOf(p, d.id);
  return { ...d, chunks: parts.length, embedded: parts.filter((x) => x.embedding !== null).length };
}
/** Cuts at headings and, in long texts, between paragraphs: [heading, content]. */
function cut(title, text) {
  const out = [];
  let path = [title],
    part = "";
  const flush = () => {
    if (part.trim()) out.push([path.join(" > "), part.trim()]);
    part = "";
  };
  for (const block of text.replace(/\r/g, "").split(/\n(?=#{1,6} )|\n\s*\n/)) {
    const [, marks, name, rest = ""] = block.match(/^(#{1,6}) +([^\n]+)\n?([^]*)$/) ?? [];
    if (marks) {
      flush();
      path = [title, ...path.slice(1, marks.length - 1), ...(name.trim() === title ? [] : [name.trim()])];
    }
    const body = marks ? rest : block;
    if (part && part.length + body.length > 800) flush();
    for (const x of body.match(/[^]{1,1500}(?:\s|$)|[^]{1,1500}/g) ?? []) {
      if (part.length + x.length > 1500) flush();
      part += x + "\n\n";
    }
  }
  flush();
  return out;
}
function addDocument(p, { title, source = null, parts, characters, created = now(), updated = created }) {
  const table = (name) => p.schema.tables.find((t) => t.name === name),
    old = source && p.rows.documents.find((x) => x.source === source),
    before = old ? partsOf(p, old.id) : [];
  const d =
    old ?? insertRow(p, table("documents"), { title, source, characters, created_at: created, updated_at: updated });
  if (old) Object.assign(old, { title, characters, updated_at: now() });
  const same = (x, [heading, content]) => x.heading === heading && x.content === content,
    kept = before.filter((x) => parts.some((y) => same(x, y)));
  p.rows.chunks = p.rows.chunks.filter((x) => x.document_id !== d.id || kept.includes(x));
  parts.forEach(([heading, content], i) => {
    const known = kept.find((x) => same(x, [heading, content]));
    if (known) known.position = i + 1;
    else insertRow(p, table("chunks"), { document_id: d.id, position: i + 1, heading, content });
  });
  return { id: d.id, chunks: parts.length, reused: kept.length, replaced: !!old };
}

// ---- memory ----
const valid = (m) => !m.replaced_at && !(m.expires_at && new Date(m.expires_at) < new Date()),
  recent = (a, b) => b.created_at.localeCompare(a.created_at),
  seen = ({ tag: _, ...m }) => m;
function memoriesOf(p, { person, agent, kind, q, old }) {
  const text = (q ?? "").trim().toLowerCase();
  return p.ai.memories
    .filter(
      (m) =>
        (!person || m.person === person) &&
        (!agent || m.agent === agent) &&
        (!kind || m.kind === kind) &&
        (old || valid(m)) &&
        `${m.content} ${m.topic}`.toLowerCase().includes(text),
    )
    .sort(recent);
}
const SECRET =
  /\b(password|passwort|parola|şifre)\b\s*[:=]|\b(sk|bh_secret|ghp|AKIA)[-_]?[A-Za-z0-9_]{12,}|\b(?:\d[ -]?){15,16}\b/i;
function checkMemory({ content }) {
  if (!content?.trim()) throw new Refusal(400, "content_required", "Enter what to remember (at most 4000 characters)");
  if (SECRET.test(content))
    throw new Refusal(
      400,
      "looks_secret",
      "This looks like a password, a key or a card number. Agents see memories again and again, so secrets do not belong here.",
    );
}
function remember(p, person, body) {
  checkMemory(body);
  const mine = p.ai.memories.filter((m) => m.person === person.id && valid(m)),
    known = mine.find((m) => m.content.toLowerCase() === body.content.trim().toLowerCase()),
    topic = (body.topic ?? "").trim().toLowerCase();
  if (known) return { id: known.id, status: "known", similar: [] };
  const old = topic ? mine.filter((m) => m.topic === topic && m.kind === body.kind) : [],
    words = new Set(wordsOf(body.content)),
    shared = (m) => wordsOf(m.content).filter((w) => w.length > 2 && words.has(w)).length / Math.min(words.size, 8),
    m = newMemory(person, {
      ...body,
      topic,
      said_by: "person",
      confirmed: true,
      versions: 1 + Math.max(0, ...old.map((x) => x.versions)),
      expires_at: body.expires_in_days ? ago(-24 * body.expires_in_days) : null,
    });
  for (const x of old) x.replaced_at = now();
  p.ai.memories.push(m);
  const similar = mine.filter((x) => !old.includes(x) && shared(x) >= 0.5).slice(0, 3);
  return { id: m.id, status: old.length ? "replaced" : "stored", similar: similar.map(seen) };
}
const newMemory = (person, more) => ({
  id: crypto.randomUUID(),
  person: person.id,
  person_name: person.name,
  agent: "",
  kind: "fact",
  topic: "",
  source: "",
  importance: 3,
  shared: person.id === "team" || person.id === "app",
  confirmed: false,
  created_at: now(),
  replaced_at: null,
  expires_at: null,
  used_at: null,
  use_count: 0,
  versions: 1,
  ...more,
});
/** A new text is a new version, everything else changes in place. */
function correct(p, m, body) {
  const text = body.content?.trim();
  if (text && text !== m.content) {
    checkMemory(body);
    p.ai.memories.push({ ...m, id: crypto.randomUUID(), replaced_at: now(), versions: m.versions });
    Object.assign(m, {
      content: text,
      said_by: "person",
      confirmed: true,
      created_at: now(),
      versions: m.versions + 1,
    });
    delete m.tag;
  }
  for (const k of ["kind", "importance", "confirmed"]) if (body[k] !== undefined) m[k] = body[k];
  if (body.topic !== undefined) m.topic = body.topic.trim().toLowerCase();
  if (body.shared)
    Object.assign(m, { person: m.person.startsWith("user:") ? "app" : "team", person_name: "", shared: true });
  return { ok: true };
}
const FINDINGS = {
  duplicates: (all) => pairs(all, "same", "These say nearly the same"),
  conflicts: (all) => pairs(all, "against", "These may contradict each other"),
  sensitive: (all) => one(all, (m) => m.tag?.sensitive, "May be about somebody's health"),
  unused: (all) =>
    one(
      all,
      (m) => !m.use_count && m.kind !== "rule" && Date.now() - Date.parse(m.created_at) > 30 * DAY,
      "No agent has asked for it in 30 days",
    ),
  unconfirmed: (all) =>
    one(all, (m) => m.said_by === "agent" && !m.confirmed, "An agent concluded this; nobody has confirmed it"),
};
const one = (all, test, reason) => all.filter(test).map((m) => ({ reason, items: [m] }));
function pairs(all, key, reason) {
  const groups = {};
  for (const m of all) if (m.tag?.[key]) (groups[m.tag[key]] ??= []).push(m);
  return Object.values(groups)
    .filter((l) => l.length > 1)
    .map((items) => ({ reason, items }));
}
const tally = (list, key) => {
  const out = new Map();
  for (const m of list) if (m[key]) out.set(m[key], [...(out.get(m[key]) ?? []), m]);
  return [...out].sort((a, b) => b[1].length - a[1].length);
};
function overview(p, days) {
  const all = p.ai.memories.filter(valid),
    used = (l, k) => new Set(l.map((m) => m[k]).filter(Boolean)).size,
    byAgent = (l) => l.filter((m) => m.said_by === "agent").length,
    last_at = (l) => [...l].sort(recent)[0].created_at;
  return {
    totals: {
      items: all.length,
      people: used(
        all.filter((m) => !m.shared),
        "person",
      ),
      agents: used(all, "agent"),
      rules: all.filter((m) => m.kind === "rule").length,
      by_agent: byAgent(all),
      never_used: all.filter((m) => !m.use_count).length,
      replaced: p.ai.memories.filter((m) => m.replaced_at).length,
      expiring: all.filter((m) => m.expires_at && Date.parse(m.expires_at) < Date.now() + 7 * DAY).length,
    },
    by_day: Array.from({ length: days }, (_, i) => {
      const day = ago(24 * (days - 1 - i)).slice(0, 10);
      return { day, n: p.ai.memories.filter((m) => m.created_at.startsWith(day)).length };
    }),
    by_kind: tally(all, "kind").map(([kind, l]) => ({ kind, n: l.length })),
    people: tally(all, "person").map(([person, l]) => ({
      person,
      name: l[0].person_name,
      kind: person.split(":")[0],
      items: l.length,
      agents: used(l, "agent"),
      last_at: last_at(l),
    })),
    agents: tally(all, "agent").map(([agent, l]) => ({
      agent,
      items: l.length,
      by_agent: byAgent(l),
      last_at: last_at(l),
    })),
    topics: tally(all, "topic")
      .slice(0, 50)
      .map(([topic, l]) => ({ topic, n: l.length, people: used(l, "person") })),
    findings: Object.fromEntries(Object.entries(FINDINGS).map(([k, f]) => [k, f(all).length])),
  };
}

// ---- queues ----
function queueOf(p, name) {
  const x = p.ai.queues.find((y) => y.name === name);
  if (!x) throw missing();
  return x;
}
const message = (p, body, age, hidden = 0, more = {}) => ({
  id: ++p.ai.messageId,
  message: body,
  read_count: 0,
  enqueued_at: ago(age / 3600),
  visible_at: ago((hidden ? -hidden : age) / 3600),
  archived_at: null,
  ...more,
});
function queueState(x) {
  const open = x.messages.filter((m) => !m.archived_at),
    hidden = open.filter((m) => new Date(m.visible_at) > new Date()).length,
    oldest = Math.min(...open.map((m) => Date.parse(m.enqueued_at)));
  return {
    name: x.name,
    open_to_users: x.open_to_users,
    created_at: x.created_at,
    waiting: open.length - hidden,
    in_progress: hidden,
    archived: x.messages.length - open.length,
    oldest_s: open.length ? Math.round((Date.now() - oldest) / 1000) : null,
  };
}

/** Gives a project the new tables and their content. rag: the SQL of the template; run(sql) applies it. */
export async function addKnowledge(p, { rag, run, members, me }) {
  p.ai = {
    ...{ provider: "", url: "", model: "", dimensions: 768, has_key: false, app_memory: false, daily_tokens: 1000000 },
    ...{ usage: [], waiting: new Map(), made: 0, memories: [], reviews: [], queues: [], messageId: 0 },
  };
  p.vectors = [];
  if (!p.rows.products) return; // the empty project
  await run(rag);
  p.get["/migrations"].unshift({ name: "template_rag", sql: rag, applied_by: me.name, applied_at: ago(1910), ms: 21 });
  p.get["/migrations"].sort((a, b) => b.applied_at.localeCompare(a.applied_at));
  for (const [source, title, created, updated, parts] of DOCUMENTS)
    addDocument(p, {
      title,
      source,
      characters: parts.reduce((a, x) => a + x[0].length + x[1].length + 6, 0),
      parts: parts.map(([heading, text]) => [`${title} > ${heading}`, text]),
      created: ago(created),
      updated: ago(updated),
    });
  if (p.ref !== SHOP) return;

  Object.assign(p.ai, { ...PRESETS[0], provider: "gemini", has_key: true, app_memory: true });
  const fresh = p.rows.documents.find((x) => x.title === DOCUMENTS.at(-1)[1]).id;
  for (const r of p.rows.chunks) if (r.document_id !== fresh || r.position < 3) r.embedding = vector(++p.ai.made);
  for (let i = 13; i > 0; i--)
    if (i % 6 !== 4)
      p.ai.usage.push({
        day: ago(24 * i).slice(0, 10),
        tokens: Math.round(1800 + noise(i) * 5200 + (i === 9 ? 14800 : 0)),
        requests: Math.round(12 + noise(i + 0.5) * 60),
      });
  count(p, 2140);
  p.ai.usage.at(-1).requests = 23;

  const personOf = (who) => {
    if (who === "team") return { id: "team", name: "" };
    if (who === "root") return { id: "root", name: me.name };
    const member = members.find((x) => x.name === who);
    return member
      ? { id: "member:" + member.id, name: who }
      : { id: "user:" + p.users.find((x) => x.email === who).id, name: who };
  };
  p.ai.memories = MEMORIES.map(
    ([who, agent, kind, topic, content, said_by, importance, days, used, use_count, more = {}], i) => {
      const { confirmed = said_by === "person", versions = 1, old, expires, source = "", ...tag } = more;
      return newMemory(personOf(who), {
        ...{ agent, kind, topic, content, said_by, source, importance, confirmed, versions, use_count, tag },
        created_at: ago(days * 24 + noise(i) * 9),
        used_at: used === null ? null : ago(used),
        replaced_at: old ? ago((days - old) * 24) : null,
        expires_at: expires ? ago(-24 * expires) : null,
      });
    },
  );
  p.ai.reviews = [
    { at: ago(51), by: members[0].name },
    { at: ago(220), by: members[0].name },
  ];
  p.ai.queues = QUEUES.map(([name, open_to_users, archived, oldest, waiting, busy], n) => {
    const x = { name, open_to_users, created_at: ago(900 - n * 200), messages: [] };
    for (let i = archived; i > 0; i--) {
      const age = 6000 + i * 2900;
      x.messages.push(
        message(p, messageOf(name, i), age, 0, { read_count: i % 17 ? 1 : 2, archived_at: ago((age - 40) / 3600) }),
      );
    }
    for (let i = 0; i < waiting + busy; i++) {
      const working = i < busy;
      x.messages.push(
        message(
          p,
          messageOf(name, archived + i + 1),
          Math.round(oldest * (1 - i / (waiting + busy))),
          working ? 20 + i * 4 : 0,
          working ? { read_count: 1 } : {},
        ),
      );
    }
    return x;
  });
}

/** The answers for these pages. note(p, action, target, detail) writes into the activity log. */
export const aiRoutes = (note, me) => {
  const mine = async () => ({ id: "root", name: (await me()).name }),
    memoryOf = (p, id, person) => {
      const m = p.ai.memories.find((x) => x.id === id && (!person || x.person === person));
      if (!m) throw missing();
      return m;
    },
    forget = (p, m) => {
      p.ai.memories = p.ai.memories.filter((x) => x !== m);
      return { deleted: 1 };
    },
    documentOf = (p, id) => {
      const d = p.rows.documents?.find((x) => x.id === id);
      if (!d) throw missing();
      return d;
    },
    tableOf = (p, id) => {
      const t = p.vectors.find((x) => x.id === id);
      if (!t) throw missing();
      return t;
    };
  return {
    GET: {
      "/ai": aiState,
      "/documents": (p, { query }) => {
        if (!installed(p)) return { installed: false, total: 0, documents: [] };
        settle(p);
        const text = (query.get("q") ?? "").toLowerCase(),
          list = p.rows.documents.filter((d) => `${d.title} ${d.source ?? ""}`.toLowerCase().includes(text));
        return {
          installed: true,
          total: p.rows.documents.length,
          documents: list.sort((a, b) => b.updated_at.localeCompare(a.updated_at)).map((d) => summary(p, d)),
        };
      },
      "/documents/:": (p, { args: [id] }) => {
        settle(p);
        const d = documentOf(p, id);
        return {
          ...summary(p, d),
          parts: partsOf(p, id).map(({ id: part, position, heading, content, embedding }) => ({
            ...{ id: part, position, heading, content },
            embedded: embedding !== null,
          })),
        };
      },
      "/memory": async (p, { query }) => {
        const { id } = await mine(),
          items = memoriesOf(p, { person: id, kind: query.get("kind"), q: query.get("q"), old: query.get("old") });
        return {
          items: items.map(seen),
          total: p.ai.memories.filter((m) => m.person === id && valid(m)).length,
          reviews: p.ai.reviews,
        };
      },
      "/memory/review/overview": (p, { query }) => {
        note(p, "memory.overview", "");
        return overview(p, Number(query.get("days")) || 30);
      },
      "/memory/review/findings": (p, { query }) => {
        const type = query.get("type"),
          groups = FINDINGS[type](p.ai.memories.filter(valid).sort(recent));
        note(p, "memory.review", type, { records: groups.reduce((a, g) => a + g.items.length, 0) });
        return { groups: groups.map((g) => ({ ...g, items: g.items.map(seen) })) };
      },
      "/memory/review": (p, { query }) => {
        const wanted = Object.fromEntries(query),
          all = memoriesOf(p, wanted),
          items = all.filter((m) => !wanted.before || m.created_at < wanted.before).slice(0, 50);
        note(p, "memory.review", items[0] && wanted.person ? items[0].person_name : "", { records: items.length });
        return { items: items.map(seen), total: all.length, next: items.length === 50 ? items[49].created_at : "" };
      },
      "/queues": (p) => ({ queues: p.ai.queues.map(queueState) }),
      "/queues/:/messages": (p, { args: [name], query }) => {
        const before = Number(query.get("before")) || Infinity,
          archived = query.get("state") === "archived";
        return {
          messages: queueOf(p, name)
            .messages.filter((m) => !!m.archived_at === archived && m.id < before)
            .sort((a, b) => b.id - a.id)
            .slice(0, 50),
        };
      },
    },
    PUT: {
      "/ai": async (p, { body }) => {
        const first =
          p.ai.provider !== body.provider || p.ai.model !== body.model || p.ai.dimensions !== body.dimensions;
        if (!body.provider)
          Object.assign(p.ai, { provider: "", url: "", model: "", has_key: false, app_memory: body.app_memory });
        else {
          const { key, ...settings } = body;
          await new Promise((done) => setTimeout(done, 700)); // the test a real server would make
          Object.assign(p.ai, settings, { has_key: key === undefined ? p.ai.has_key : !!key });
        }
        await note(p, "ai.settings", p.ai.provider, { model: p.ai.model, address: p.ai.url });
        if (!body.provider || !first) return aiState(p);
        for (const t of p.vectors) wait(p, t, p.rows[t.table] ?? []);
        return { ...aiState(p), queued: p.ai.waiting.size };
      },
    },
    POST: {
      "/ai/tables": async (p, { body }) => {
        const t = { id: crypto.randomUUID(), ...body };
        p.vectors.push(t);
        await note(p, "ai.table_add", t.table, { columns: t.columns, target: t.target });
        return { id: t.id };
      },
      "/ai/tables/:/rebuild": async (p, { args: [id] }) => {
        const t = tableOf(p, id);
        wait(p, t, p.rows[t.table]);
        await note(p, "ai.table_rebuild", t.table);
        return { ok: true };
      },
      "/ai/retry": () => ({ queued: 0 }),
      "/documents": async (p, { body: { title, text, source } }) => {
        if (!installed(p))
          throw new Refusal(
            404,
            "no_documents",
            'The tables for documents are missing. Add the template "Documents & search" first.',
          );
        const parts = cut(title, text);
        if (!parts.length) throw new Refusal(400, "no_text", "The document has no text");
        const r = addDocument(p, { title, source, parts, characters: [...text].length });
        await note(p, "document.add", title, { parts: r.chunks, replaced: r.replaced });
        return r;
      },
      "/documents/search": (p, { body: { query, limit = 8, as } }) => {
        settle(p);
        const may = (name) =>
            visibleRows(
              p,
              p.schema.tables.find((t) => t.name === name),
              as,
            ),
          documents = new Map(may("documents").map((d) => [d.id, d])),
          found = rank(
            may("chunks").filter((x) => documents.has(x.document_id)),
            query,
            (x) => `${x.heading} ${x.content}`,
            (x) => p.ai.provider && x.embedding !== null,
          );
        if (p.ai.provider) count(p, query.length / 4);
        return {
          ms: (p.ai.provider ? 90 : 3) + Math.round(Math.random() * 20),
          mode: p.ai.provider ? "both" : "words",
          ...(!p.ai.provider && { note: "No provider is set; the search works by words only" }),
          results: found.slice(0, limit).map(({ x, w, m, s, score }) => ({
            ...{ id: x.id, document_id: x.document_id, heading: x.heading, content: x.content },
            ...{ title: documents.get(x.document_id).title, source: documents.get(x.document_id).source },
            ...{ score, word_rank: w, meaning_rank: m, similarity: s },
          })),
        };
      },
      "/memory": async (p, { body }) => remember(p, await mine(), body),
      "/memory/forget": async (p) => {
        const { id } = await mine();
        p.ai.memories = p.ai.memories.filter((m) => m.person !== id);
        await note(p, "memory.forget_all", "");
        return { ok: true };
      },
      "/memory/recall": async (p, { body: { query, limit = 8 } }) => {
        const { id } = await mine(),
          all = p.ai.memories.filter((m) => valid(m) && (m.person === id || m.person === "team")),
          found = rank(
            all.filter((m) => m.kind !== "rule"),
            query,
            (m) => `${m.topic} ${m.content}`,
            () => p.ai.provider,
          );
        return {
          rules: all
            .filter((m) => m.kind === "rule")
            .sort((a, b) => b.importance - a.importance)
            .map(seen),
          memories: found.slice(0, limit).map(({ x, score }) => ({ ...seen(x), score })),
          mode: p.ai.provider ? "both" : "words",
        };
      },
      "/memory/review": async (p, { body }) => {
        const r = remember(p, { id: "team", name: "" }, body);
        await note(p, "memory.team_add", r.id);
        return r;
      },
      "/queues": async (p, { body }) => {
        if (p.ai.queues.some((x) => x.name === body.name))
          throw new Refusal(409, "exists", "There is already a queue with this name");
        p.ai.queues.push({ name: body.name, open_to_users: !!body.open_to_users, created_at: now(), messages: [] });
        p.ai.queues.sort((a, b) => a.name.localeCompare(b.name));
        await note(p, "queue.create", body.name, { open_to_users: !!body.open_to_users });
        return { name: body.name };
      },
      "/queues/:/messages": async (p, { args: [name], body: { message: content, delay_s: delay } }) => {
        const m = message(p, content, 0, Number(delay) || 0);
        queueOf(p, name).messages.push(m);
        await note(p, "queue.send", name);
        return { id: m.id };
      },
      "/queues/:/purge": async (p, { args: [name] }) => {
        const x = queueOf(p, name),
          before = x.messages.length;
        x.messages = x.messages.filter((m) => m.archived_at);
        await note(p, "queue.purge", name, { messages: before - x.messages.length });
        return { deleted: before - x.messages.length };
      },
    },
    PATCH: {
      "/memory/:": async (p, { args: [id], body }) => correct(p, memoryOf(p, id, (await mine()).id), body),
      "/memory/review/:": async (p, { args: [id], body }) => {
        const m = memoryOf(p, id);
        await note(p, "memory.review_change", m.person_name, { person: m.person, id });
        return correct(p, m, body);
      },
      "/queues/:": async (p, { args: [name], body }) => {
        queueOf(p, name).open_to_users = body.open_to_users;
        await note(p, "queue.update", name, { open_to_users: body.open_to_users });
        return { ok: true };
      },
    },
    DELETE: {
      "/ai/tables/:": async (p, { args: [id] }) => {
        const t = tableOf(p, id);
        p.vectors = p.vectors.filter((x) => x !== t);
        await note(p, "ai.table_remove", t.table);
        return { ok: true };
      },
      "/documents/:": async (p, { args: [id] }) => {
        const d = documentOf(p, id);
        p.rows.documents = p.rows.documents.filter((x) => x !== d);
        p.rows.chunks = p.rows.chunks.filter((x) => x.document_id !== id);
        await note(p, "document.remove", d.title);
        return { ok: true };
      },
      "/memory/:": async (p, { args: [id] }) => forget(p, memoryOf(p, id, (await mine()).id)),
      "/memory/review/:": async (p, { args: [id] }) => {
        const m = memoryOf(p, id);
        await note(p, "memory.review_delete", m.person_name, { person: m.person, id });
        forget(p, m);
        return { ok: true };
      },
      "/queues/:": async (p, { args: [name] }) => {
        const x = queueOf(p, name);
        p.ai.queues = p.ai.queues.filter((y) => y !== x);
        await note(p, "queue.delete", name);
        return { ok: true };
      },
      "/queues/:/messages/:": async (p, { args: [name, id] }) => {
        const x = queueOf(p, name);
        x.messages = x.messages.filter((m) => String(m.id) !== id);
        await note(p, "queue.message_delete", name, { id: Number(id) });
        return { ok: true };
      },
    },
  };
};
