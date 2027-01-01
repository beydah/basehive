// Tries to get from the rights of a project to the rights of the system role.
import { test } from "node:test";
import assert from "node:assert/strict";
import { admin, suffix } from "./helpers.mjs";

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
