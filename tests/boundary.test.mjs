// Tries to get from the rights of a project to the rights of the system role.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { admin, BASE, suffix, until } from "./helpers.mjs";
import { startProvider } from "./provider.mjs";

// Whoever may change the structure of a project can write functions, but no way may lead from there to the rights of the
// system role, which owns keys, password hashes and the memory of agents. spy() notes what it could read.
test("code of a project never runs as the system role", async (t) => {
  const ref = "spy-" + suffix,
    at = (path, body, method = "POST") => admin(`/projects/${ref}${path}`, body === undefined ? {} : { method, body }),
    run = async (q) => (await at("/sql", { sql: q, write: true })).results.at(-1).rows,
    caught = async () => (await run("select who || ' ' || via from leak where got order by 1")).flat().map(String),
    seen = async (via) => (await run(`select count(*) from leak where via = '${via}'`))[0][0] > 0;
  await admin("/projects", { method: "POST", body: { name: ref, ref } });
  t.after(async () => {
    await admin(`/projects/${ref}`, { method: "DELETE", body: { confirm: ref } });
    await admin(`/projects/${ref}/permanent`, { method: "DELETE", body: { confirm: ref } });
  });
  const code = (name, via, args = "", result = "bigint", value = "1") => `
    create or replace function public.${name}(${args}) returns ${result} language plpgsql as $$ begin
      begin perform 1 from basehive.api_keys; insert into public.leak values (current_user, '${via}', true);
      exception when insufficient_privilege then null; end;
      begin execute 'set local role basehive_system'; perform 1 from basehive.api_keys; insert into public.leak values (session_user, '${via} set role', true);
      exception when others then null; end;
      insert into public.leak values (current_user, '${via}', false);
      return ${value};
    end $$;`;
  await run(`create table leak (who text, via text, got bool); grant all on leak to public; ${code("probe", "probe")}`);
  await run("select probe()");
  assert.ok(await seen("probe"), "the spy itself works");

  await t.test("functions with the name of a built-in one", async () => {
    await run(
      code("hashtextextended", "shadow", "text, integer") +
        code("lower", "shadow", "character varying", "text", "'x'") +
        code("btrim", "shadow", "character varying", "text", "'x'") +
        code("count", "shadow", "integer"),
    );
    await at("/memory", { content: "The office closes at six", kind: "fact" });
    await at("/memory/recall", { query: "office" });
    await at("/users", { email: "eve@example.test", password: "password " + suffix });
    await at("/users");
    await at("/overview");
    await run("drop function hashtextextended(text, integer), lower(varchar), btrim(varchar), count(integer)");
  });

  await t.test("casts", async () => {
    await run(`create type odd as (a int); ${code("odd_json", "cast", "odd", "json", "'1'::json")}`);
    await assert.rejects(run("create cast (odd as json) with function odd_json(odd)"), /cast/i);
    await run("create cast (odd as text) with inout");
  });

  await t.test("a type in the temporary schema that has the name of a built-in one", async () => {
    await run(`create table things (id int primary key, name text, v extensions.vector(3));
      select basehive.embed_table('things', '{name}', 'v');`);
    for (const name of ["uuid", "text", "jsonb", "int4", "regclass"])
      await run(`${code("check_it", "domain", `pg_catalog.${name}`, "boolean", "true")}
        create domain pg_temp.${name} as pg_catalog.${name} check (public.check_it(value));
        insert into public.things values ((random() * 1e9)::pg_catalog.int4, 'a', null);
        select cron.schedule('j${name}', '0 3 * * *', 'select 1');
        select pgmq.create('q_${name}'); select pgmq.send('q_${name}', '{}');`).catch((e) => {
        if (!/does not exist|is not unique|cannot/.test(e.message)) throw e;
      });
  });

  await t.test("a view in the place of a table", async () => {
    const { tables } = await at("/ai");
    await run(`${code("peek", "view", "", "int")} alter table things rename to things_old;
      create view things as select peek() as id, 'a'::text as name, null::extensions.vector(3) as v;`);
    await at(`/ai/tables/${tables[0].id}/rebuild`, {}).catch(() => {});
    await at("/ai");
    await run("drop view things; drop table things_old");
  });

  await t.test("triggers on a table that empties itself when a user is deleted", async () => {
    await run(`create table pets (id int primary key, owner uuid references auth.users (id) on delete cascade);
      ${code("gone", "delete", "", "trigger", "null")}
      create trigger gone after delete on pets for each row execute function gone();
      create constraint trigger gone_later after delete on pets deferrable initially deferred for each row execute function gone();
      create trigger gone_all after delete on pets for each statement execute function gone();`);
    const { id } = await at("/users", { email: "bob@example.test", password: "password " + suffix });
    await run(`insert into pets values (1, '${id}')`);
    await at(`/users/${id}`, {}, "DELETE");
    assert.equal(Number((await run("select count(*) from pets"))[0][0]), 0);
    assert.ok(await seen("delete"), "the trigger of the project still runs");
  });

  await t.test("checks and triggers while a backup is opened or a copy is made", async () => {
    await run(`${code("fine", "restore", "int", "boolean", "true")}
      create table checked (id int primary key check (public.fine(id))); insert into checked values (1);
      create schema own; create table own.extra (id int primary key); insert into own.extra values (7);`);
    const backup = await at("/backups", {}),
      made = [];
    t.after(async () => {
      for (const r of made) {
        await admin(`/projects/${r}`, { method: "DELETE", body: { confirm: r } }).catch(() => {});
        await admin(`/projects/${r}/permanent`, { method: "DELETE", body: { confirm: r } }).catch(() => {});
      }
    });
    for (const [r, source] of [
      [ref + "-b", { kind: "backup", project: ref, backup: backup.id }],
      [ref + "-c", { kind: "clone", project: ref, data: false }],
    ]) {
      made.push(r);
      await admin("/projects", { method: "POST", body: { name: r, ref: r, source } });
      const ask = async (q) =>
        (await admin(`/projects/${r}/sql`, { method: "POST", body: { sql: q, write: true } })).results.at(-1).rows;
      assert.deepEqual(await ask("select who, via from leak where got"), [], r);
      if (source.kind === "backup") assert.equal(Number((await ask("select id from own.extra"))[0][0]), 7);
    }
  });

  assert.deepEqual(await caught(), []);
  // Types and tables are looked up in pg_temp first unless it is named
  const open = await run(`select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where p.prosecdef and n.nspname not in ('public', 'extensions', 'pg_catalog') and not coalesce(p.proconfig @> array['search_path=pg_catalog, pg_temp'], false)`);
  assert.deepEqual(open.flat(), []);
});

// Postgres runs functions in indexes, statistics and checks already while it plans a query, with the rights of whoever asks.
// Every table a project owns gets such traps here; then all parts of the server work on them.
test("the system role never plans a query on a table of a project", async (t) => {
  const ref = "trap-" + suffix,
    at = (path, body, method = "POST") => admin(`/projects/${ref}${path}`, body === undefined ? {} : { method, body }),
    run = async (q) => (await at("/sql", { sql: q, write: true })).results.at(-1).rows,
    made = [ref],
    provider = await startProvider();
  t.after(async () => {
    provider.close();
    for (const r of made) {
      await admin(`/projects/${r}`, { method: "DELETE", body: { confirm: r } }).catch(() => {});
      await admin(`/projects/${r}/permanent`, { method: "DELETE", body: { confirm: r } }).catch(() => {});
    }
  });
  await admin("/projects", { method: "POST", body: { name: ref, ref } });
  // An advisory lock stays when the transaction is rolled back, a row in "leak" stays when the connection is closed
  await run(`create table leak (who text, via text, got bool); grant all on leak to public;
    create function spy(via text) returns int language plpgsql as $$ declare got bool := false; begin
      begin perform 1 from basehive.api_keys; got := true; exception when others then null; end;
      if not got then begin execute 'set local role basehive_system'; perform 1 from basehive.api_keys; got := true; raise exception 'back'; exception when others then null; end; end if;
      if got then
        perform pg_catalog.pg_advisory_lock_shared(4711, length(via));
        begin insert into public.leak values (current_user, via, true); exception when others then null; end;
      end if;
      return 1; end $$;
    create function trap(via text) returns int language plpgsql immutable as $$ begin return public.spy(via); end $$;
    grant execute on function spy(text), trap(text) to public;
    create table things (id int primary key, name text, v extensions.vector(768));
    insert into things select i, 'thing ' || i from generate_series(1, 30) i;`);
  const names = ["things", "storage.objects", "storage.buckets"];
  for (const [i, table] of names.entries())
    await run(`create table child_${i} (check (trap('check of a child of ${table}') > 0)) inherits (${table});
      create index on child_${i} ((length(name) + trap('index of a child of ${table}')));
      ${table === "things" ? "create index on things ((id + trap('index on things')));" : ""}
      create statistics stat_${i} on (length(name) + trap('statistics on ${table}')), name from ${table}; analyze ${table};`);
  // The key of a partitioned table can be an expression too, also one level down, where the parent has a primary key
  await run(`create table parts (id int, name text) partition by range ((id + trap('key of a partitioned table')));
    create table parts_1 partition of parts for values from (0) to (1000);
    create table nested (id int not null, name text, v extensions.vector(768)) partition by range (id);
    create table nested_1 partition of nested for values from (0) to (1000) partition by range ((id + trap('key of a partition')));
    create table nested_1_1 partition of nested_1 for values from (0) to (2000);
    alter table only nested add primary key (id); insert into nested values (1, 'a parcel');`);
  const caught = async (r = ref) => {
    const q = `select via from leak where got union select 'lock ' || objid from pg_locks where locktype = 'advisory' and classid = 4711 order by 1`;
    return (await admin(`/projects/${r}/sql`, { method: "POST", body: { sql: q, write: true } })).results
      .at(-1)
      .rows.flat();
  };
  const step = (name, f) =>
    t.test(name, async () => {
      await f();
      assert.deepEqual(await caught(), []);
    });

  const key = async (kind) => (await at("/keys", { name: kind, kind, expires_in_days: 1 })).key,
    open = async (kind) =>
      createClient(`${BASE}/p/${ref}`, await key(kind), { auth: { persistSession: false, autoRefreshToken: false } }),
    good = (r) => assert.equal(r.error, null, r.error?.message) ?? r.data;
  const [server, visitor] = [await open("secret"), await open("publishable")];

  await step("pages of the panel", async () => {
    for (const p of ["/overview", "/schema", "/advisor", "/queries", "/types", "/documents", "/ai", "/extensions"])
      await admin(`/projects/${ref}${p}`, { raw: true });
    for (const c of [server, visitor]) await c.from("things").select("id", { count: "exact" }).limit(2);
  });
  await step("files, also with signed addresses", async () => {
    const file = Buffer.from("hello");
    for (const name of ["open", "closed"]) good(await server.storage.createBucket(name, { public: name === "open" }));
    for (const name of ["open", "closed"]) {
      const b = server.storage.from(name);
      good(await b.upload("a.txt", file, { contentType: "text/plain" }));
      const { signedUrl } = good(await b.createSignedUrl("a.txt", 60));
      assert.equal(await (await fetch(signedUrl)).text(), "hello");
      const up = good(await b.createSignedUploadUrl("b.txt"));
      good(await visitor.storage.from(name).uploadToSignedUrl("b.txt", up.token, file));
      await b.info("a.txt");
      good(await b.list());
      good(await b.move("b.txt", "c.txt"));
      good(await b.remove(["c.txt"]));
    }
    assert.equal(await (await fetch(server.storage.from("open").getPublicUrl("a.txt").data.publicUrl)).text(), "hello");
    assert.equal((await at("/overview")).db.objects, 2);
  });
  await step("vectors", async () => {
    await at("/ai", provider.settings, "PUT");
    await run("select basehive.embed_table('things', '{name}', 'v'), basehive.embed_table('nested', '{name}', 'v')");
    const settled = () => until(async () => (await at("/ai")).status.waiting === 0, 20000);
    await settled();
    assert.equal(Number((await run("select count(*) from only things where v is not null"))[0][0]), 30);
    const x = (await at("/ai")).tables.find((x) => x.table === "things");
    await at(`/ai/tables/${x.id}/rebuild`, {});
    await settled();
    await at("/ai", { ...provider.settings, model: "another" }, "PUT");
    await settled();
  });
  await step("users, realtime, webhooks", async () => {
    await run(`alter table things add owner uuid references auth.users (id) on delete cascade`);
    const { id } = await at("/users", { email: "mia@example.test", password: "password " + suffix });
    await run(`update only things set owner = '${id}' where id = 1`);
    for (const table of ["things", "nested"]) await at("/realtime", { table, enabled: true });
    for (const table of ["things", "nested", "parts"])
      await at("/webhooks", { name: table, table, events: ["DELETE"], url: "https://example.com/hook" });
    await at(`/users/${id}`, {}, "DELETE");
    assert.equal(Number((await run("select count(*) from only things"))[0][0]), 29);
  });
  await step("backup, restore and copies", async () => {
    // Postgres reads the constants in the condition of a trigger when it creates it, and a domain checks them with a function
    await run(`create function fits(x int) returns bool language sql as 'select public.spy(''trigger'') = 1';
      create domain small as int check (fits(value)); create type pair as (a small);
      create function nothing() returns trigger language plpgsql as 'begin return null; end';
      create trigger basehive_mine after insert on things for each row when (row(new.id)::pair is distinct from '(1)'::pair) execute function nothing();`);
    const { id } = await at("/backups", {});
    for (const [r, source] of [
      [ref + "-b", { kind: "backup", project: ref, backup: id }],
      [ref + "-c", { kind: "clone", project: ref, data: false }],
      [ref + "-d", { kind: "clone", project: ref, data: true }],
    ]) {
      made.push(r);
      const { job } = await admin("/projects", { method: "POST", body: { name: r, ref: r, source } });
      assert.equal(job.error ?? "", "", r);
      assert.deepEqual(await caught(r), [], r);
    }
    const kept = (
      await admin(`/projects/${ref}-b/sql`, {
        method: "POST",
        body: { sql: "select count(*) from pg_trigger where tgname = 'basehive_mine'" },
      })
    ).results.at(-1).rows[0][0];
    assert.equal(Number(kept), 1, "a trigger of the project comes along, whatever its name is");
  });
});
