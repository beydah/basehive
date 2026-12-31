with t as (
  select c.oid, c.relname, c.relkind, c.relrowsecurity, c.reloptions from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm') and not c.relispartition
    and not exists (select 1 from pg_depend d where d.objid = c.oid and d.classid = 'pg_class'::regclass and d.deptype = 'e')
), pol as (select * from pg_policies where schemaname = 'public'),
ix as (select i.*, c.relname iname, pg_relation_size(i.indexrelid) sz, s.idx_scan from pg_index i join pg_class c on c.oid = i.indexrelid left join pg_stat_user_indexes s on s.indexrelid = i.indexrelid where i.indrelid in (select oid from t))
select * from (
  select 'critical' level, 'security' kind, 'rls_off' code, relname object, 'Row level security is off: anyone with an API key can access every row of the table.' message,
    format('alter table public.%I enable row level security;', relname) fix from t where relkind in ('r', 'p') and not relrowsecurity
  union all
  select 'warning', 'security', 'write_open_to_all', p.tablename || ' / ' || p.policyname, 'This policy allows writes without any condition (' || array_to_string(p.roles, ', ') || ').', null
    from pol p where p.permissive = 'PERMISSIVE' and p.cmd <> 'SELECT' and coalesce(p.with_check, p.qual) = 'true' and ('anon' = any(p.roles) or 'public' = any(p.roles))
  union all
  select 'warning', 'security', 'view_bypasses_policies', relname, 'The view reads with the rights of its owner and bypasses row level security.', format('alter view public.%I set (security_invoker = true);', relname)
    from t where relkind = 'v' and not coalesce(reloptions::text ~* 'security_invoker=(true|on|1)', false)
      and (has_table_privilege('anon', oid, 'select') or has_table_privilege('authenticated', oid, 'select'))
  union all
  select 'warning', 'security', 'function_search_path', p.proname, 'The function runs with the rights of its owner but does not fix its search_path.', format('alter function %s set search_path = '''';', p.oid::regprocedure)
    from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prosecdef and not coalesce(p.proconfig::text ~ 'search_path', false)
      and not exists (select 1 from pg_depend d where d.objid = p.oid and d.classid = 'pg_proc'::regclass and d.deptype = 'e')
  union all
  select 'warning', 'security', 'function_open_to_all', p.proname, 'A function that runs with the rights of its owner can be called by visitors who are not signed in.', format('revoke execute on function %s from anon, public;', p.oid::regprocedure)
    from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prosecdef and p.prorettype <> 'trigger'::regtype and has_function_privilege('anon', p.oid, 'execute')
      and not exists (select 1 from pg_depend d where d.objid = p.oid and d.classid = 'pg_proc'::regclass and d.deptype = 'e')
  union all
  select 'info', 'security', 'no_policies', relname, 'Row level security is on but there are no policies: only the secret key and the panel can see the table.', null
    from t where relkind in ('r', 'p') and relrowsecurity and not exists (select 1 from pol where tablename = relname)
  union all
  select 'warning', 'performance', 'policy_runs_per_row', p.tablename || ' / ' || p.policyname, 'auth.uid() is computed again for every row; write it as (select auth.uid()).', null
    from pol p where concat(p.qual, ' ', p.with_check) ~ 'auth\.(uid|jwt|role|email)\(\)' and concat(p.qual, ' ', p.with_check) !~* 'select auth\.(uid|jwt|role|email)\(\)'
  union all
  select 'warning', 'performance', 'relation_without_index', t.relname || ' / ' || o.conname, 'The foreign key column has no index; deletes and joins get slower.',
    format('create index on public.%I (%s);', t.relname, (select string_agg(quote_ident(a.attname), ', ' order by k.i) from unnest(o.conkey) with ordinality k(n, i) join pg_attribute a on a.attrelid = o.conrelid and a.attnum = k.n))
    from pg_constraint o join t on t.oid = o.conrelid where o.contype = 'f' and pg_relation_size(t.oid) > 65536
      and not exists (select 1 from ix where ix.indrelid = o.conrelid and ix.indpred is null and (ix.indkey::int2[])[0:cardinality(o.conkey) - 1] @> o.conkey)
  union all
  select 'warning', 'performance', 'duplicate_index', a.iname || ' = ' || b.iname, 'Two indexes do the same work; one is not needed.', format('drop index public.%I;', case when a.indisprimary or a.indisunique then b.iname else a.iname end)
    from ix a join ix b on a.indrelid = b.indrelid and a.indexrelid < b.indexrelid and a.indkey::text = b.indkey::text and a.indclass::text = b.indclass::text and a.indoption::text = b.indoption::text
      and coalesce(a.indpred::text, '') = coalesce(b.indpred::text, '') and coalesce(a.indexprs::text, '') = coalesce(b.indexprs::text, '')
  union all
  select 'warning', 'performance', 'no_primary_key', relname, 'There is no primary key: row editing and realtime do not work.', null
    from t where relkind in ('r', 'p') and not exists (select 1 from ix where ix.indrelid = t.oid and ix.indisprimary)
  union all
  select 'info', 'performance', 'unused_index', iname, 'The index was never used and takes ' || pg_size_pretty(sz) || '.', null
    from ix where coalesce(idx_scan, 0) = 0 and not indisunique and sz > 1048576
  union all
  select 'info', 'performance', 'dead_rows', s.relname, 'The table has many dead rows (' || s.n_dead_tup || ').', format('vacuum analyze public.%I;', s.relname)
    from pg_stat_user_tables s where s.schemaname = 'public' and s.n_dead_tup > 5000 and s.n_dead_tup > s.n_live_tup * 0.3
) x order by array_position(array['critical', 'warning', 'info'], level), kind, code, object
