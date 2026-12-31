// The ready-made schemas of the panel: each one installs in an empty project, passes the advisor and really separates people.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";
import { admin, BASE, suffix } from "./helpers.mjs";

const DIR =
  (process.env.BASEHIVE_PANEL ??
    new URL("../internal/app/panel/assets", import.meta.url).pathname.replace(/^\/(\w:)/, "$1")) + "/templates/";
const refs = [];
after(async () => {
  for (const ref of refs) {
    await admin(`/projects/${ref}`, { method: "DELETE", body: { confirm: ref } }).catch(() => {});
    await admin(`/projects/${ref}/permanent`, { method: "DELETE", body: { confirm: ref } }).catch(() => {});
  }
});
async function install(name) {
  const ref = `tpl-${name}-${suffix}`;
  refs.push(ref);
  await admin("/projects", { method: "POST", body: { name, ref } });
  const project = (path, body) => admin(`/projects/${ref}${path}`, body === undefined ? {} : { method: "POST", body });
  await project("/migrations", { name: "template_" + name, sql: readFileSync(DIR + name + ".sql", "utf8") });
  return { ref, project };
}
async function people({ ref, project }) {
  const key = (await project("/keys", { name: "app", kind: "publishable", expires_in_days: 1 })).key;
  return Promise.all(
    ["a", "b"].map(async (x) => {
      const user = { email: `${x}@example.test`, password: "password " + suffix };
      const { id } = await project("/users", user);
      const c = createClient(`${BASE}/p/${ref}`, key, { auth: { persistSession: false } });
      assert.ifError((await c.auth.signInWithPassword(user)).error);
      return Object.assign(c, { id });
    }),
  );
}
const ok = ({ data, error }) => (assert.ifError(error), data);

for (const name of readdirSync(DIR).map((f) => f.replace(".sql", "")))
  test(`${name}: installs and passes the advisor`, async () => {
    const t = await install(name),
      findings = (await t.project("/advisor")).filter((x) => x.level !== "info");
    assert.deepEqual(findings, []);
    const [a, b] = await people(t);
    if (name === "tasks") {
      const list = ok(await a.from("lists").insert({ name: "Home" }).select().single());
      ok(await a.from("tasks").insert({ list_id: list.id, title: "Water the plants" }));
      assert.equal(ok(await b.from("tasks").select()).length, 0);
      assert.ok(
        (await b.from("tasks").insert({ list_id: list.id, title: "x" })).error,
        "no tasks in the list of another person",
      );
    } else if (name === "chat") {
      const room = ok(await a.from("rooms").insert({ name: "Team" }).select().single());
      ok(await a.from("room_members").insert({ room_id: room.id, user_id: a.id }));
      ok(await a.from("messages").insert({ room_id: room.id, body: "hello" }));
      assert.equal(ok(await b.from("messages").select()).length, 0);
      assert.ok(
        (await b.from("room_members").insert({ room_id: room.id, user_id: b.id })).error,
        "nobody adds themselves",
      );
      ok(await a.from("room_members").insert({ room_id: room.id, user_id: b.id }));
      assert.equal(ok(await b.from("messages").select()).length, 1);
    } else if (name === "bookings") {
      const at = (h) => new Date(Date.now() + h * 3600e3).toISOString();
      ok(await a.from("bookings").insert({ resource_id: 1, starts_at: at(24), ends_at: at(26) }));
      assert.equal(
        (await b.from("bookings").insert({ resource_id: 1, starts_at: at(25), ends_at: at(27) })).error?.code,
        "23P01",
      );
      ok(await b.from("bookings").insert({ resource_id: 2, starts_at: at(25), ends_at: at(27) }));
      assert.equal(ok(await b.from("bookings").select()).length, 1, "bookings of others stay hidden");
      assert.equal(ok(await b.rpc("taken_times", { resource: 1, day: at(24).slice(0, 10) })).length, 1);
    } else if (name === "shop") {
      assert.equal(ok(await b.from("products").select("name, categories(name)")).length, 3);
      assert.ok(
        (await b.from("products").update({ price: 0 }).eq("id", 1).select()).data.length === 0,
        "prices are read-only",
      );
      assert.ok((await b.from("orders").insert({ total: 1 })).error);
    } else if (name === "blog") {
      await t.project("/sql", { sql: `insert into authors values ('${a.id}', 'A')`, write: true });
      ok(await a.from("posts").insert({ author_id: a.id, slug: "first", title: "First" }));
      assert.equal(ok(await b.from("posts").select()).length, 0, "drafts are private");
      ok(await a.from("posts").update({ status: "published" }).eq("slug", "first"));
      const [post] = ok(await b.from("posts").select("id, authors(name)"));
      ok(await b.from("comments").insert({ post_id: post.id, body: "Nice" }));
      assert.ok((await b.from("posts").insert({ author_id: a.id, slug: "x", title: "x" })).error);
    }
  });
