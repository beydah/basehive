-- $1: schema name. The panel, agents, TypeScript types and the schema diff all use this output.
with ns as (select oid, nspname from pg_namespace where nspname = $1),
ext as (select objid, classid from pg_depend where deptype = 'e')
select json_build_object(
  'schema', $1::text,
  'schemas', (select json_agg(nspname order by nspname = 'public' desc, nspname) from pg_namespace where nspname !~ '^(pg_|information_schema)' and nspname not in ('basehive', 'extensions')),
  'tables', (select coalesce(json_agg(x order by x.name), '[]') from (
    select c.relname as name, case c.relkind when 'v' then 'view' when 'm' then 'matview' else 'table' end as kind, c.relrowsecurity as rls, obj_description(c.oid, 'pg_class') as comment,
      coalesce(nullif(pg_stat_get_live_tuples(c.oid), 0), greatest(c.reltuples, 0)::bigint) as rows, c.relpages > 30000 as rows_about, pg_total_relation_size(c.oid) as bytes, pg_stat_get_dead_tuples(c.oid) as dead,
      pg_stat_get_numscans(c.oid) as seq_scans, greatest(pg_stat_get_last_autovacuum_time(c.oid), pg_stat_get_last_vacuum_time(c.oid)) as vacuumed_at,
      case when c.relkind in ('v', 'm') then pg_get_viewdef(c.oid, true) end as definition,
      exists (select 1 from pg_publication_tables p where p.pubname = 'supabase_realtime' and p.schemaname = $1 and p.tablename = c.relname) as realtime,
      (select coalesce(json_agg(json_build_object('name', a.attname, 'type', regexp_replace(format_type(a.atttypid, a.atttypmod), '\m(public|extensions)\.', '', 'g'), 'udt', t.typname, 'array', t.typcategory = 'A', 'nullable', not a.attnotnull, 'default', pg_get_expr(d.adbin, d.adrelid),
          'identity', a.attidentity <> '', 'generated', a.attgenerated <> '', 'comment', col_description(c.oid, a.attnum),
          'unique', exists (select 1 from pg_index i where i.indrelid = c.oid and i.indisunique and i.indnkeyatts = 1 and i.indkey[0] = a.attnum and i.indpred is null),
          'enum', (select json_agg(e.enumlabel order by e.enumsortorder) from pg_enum e where e.enumtypid = case when t.typcategory = 'A' then t.typelem else t.oid end),
          'enum_name', case when exists (select 1 from pg_enum e where e.enumtypid = t.oid) then t.typname when t.typcategory = 'A' and exists (select 1 from pg_enum e where e.enumtypid = t.typelem) then (select typname from pg_type where oid = t.typelem) end) order by a.attnum), '[]')
        from pg_attribute a join pg_type t on t.oid = a.atttypid left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped) as columns,
      (select coalesce(json_agg(a.attname order by k.i), '[]') from pg_index i, unnest(i.indkey) with ordinality k(n, i) join pg_attribute a on a.attnum = k.n where i.indrelid = c.oid and i.indisprimary and a.attrelid = c.oid) as pk,
      (select coalesce(json_agg(json_build_object('name', o.conname, 'columns', (select json_agg(a.attname order by k.i) from unnest(o.conkey) with ordinality k(n, i) join pg_attribute a on a.attrelid = o.conrelid and a.attnum = k.n),
          'schema', fn.nspname, 'table', f.relname, 'to', (select json_agg(a.attname order by k.i) from unnest(o.confkey) with ordinality k(n, i) join pg_attribute a on a.attrelid = o.confrelid and a.attnum = k.n),
          'on_delete', case o.confdeltype when 'c' then 'CASCADE' when 'n' then 'SET NULL' when 'd' then 'SET DEFAULT' when 'r' then 'RESTRICT' else 'NO ACTION' end,
          'on_update', case o.confupdtype when 'c' then 'CASCADE' when 'n' then 'SET NULL' when 'd' then 'SET DEFAULT' when 'r' then 'RESTRICT' else 'NO ACTION' end) order by o.conname), '[]')
        from pg_constraint o join pg_class f on f.oid = o.confrelid join pg_namespace fn on fn.oid = f.relnamespace where o.conrelid = c.oid and o.contype = 'f') as fks,
      (select coalesce(json_agg(json_build_object('name', ic.relname, 'def', pg_get_indexdef(i.indexrelid), 'bytes', pg_relation_size(i.indexrelid), 'scans', s.idx_scan, 'unique', i.indisunique, 'primary', i.indisprimary, 'valid', i.indisvalid) order by ic.relname), '[]')
        from pg_index i join pg_class ic on ic.oid = i.indexrelid left join pg_stat_all_indexes s on s.indexrelid = i.indexrelid where i.indrelid = c.oid) as indexes,
      (select coalesce(json_agg(json_build_object('name', o.conname, 'type', o.contype, 'def', pg_get_constraintdef(o.oid)) order by o.conname), '[]') from pg_constraint o where o.conrelid = c.oid and o.contype in ('f', 'c', 'u')) as constraints,
      (select coalesce(json_agg(json_build_object('name', p.policyname, 'cmd', p.cmd, 'roles', p.roles, 'using', p.qual, 'check', p.with_check, 'permissive', p.permissive) order by p.policyname), '[]')
        from pg_policies p where p.schemaname = $1 and p.tablename = c.relname) as policies,
      (select coalesce(json_agg(json_build_object('name', g.tgname, 'def', pg_get_triggerdef(g.oid), 'enabled', g.tgenabled <> 'D', 'function', regexp_replace(g.tgfoid::regproc::text, '\m(public|extensions)\.', '', 'g')) order by g.tgname), '[]') from pg_trigger g where g.tgrelid = c.oid and not g.tgisinternal and g.tgname not in ('basehive_realtime', 'basehive_webhook')) as triggers
    from pg_class c where c.relnamespace = (select oid from ns) and c.relkind in ('r', 'p', 'v', 'm') and not c.relispartition
      and not exists (select 1 from ext u where u.objid = c.oid and u.classid = 'pg_class'::regclass)) x),
  'functions', (select coalesce(json_agg(json_build_object('name', p.proname, 'args', regexp_replace(pg_get_function_arguments(p.oid), '\m(public|extensions)\.', '', 'g'), 'identity', pg_get_function_identity_arguments(p.oid), 'returns', regexp_replace(pg_get_function_result(p.oid), '\m(public|extensions)\.', '', 'g'), 'language', l.lanname, 'security_definer', p.prosecdef,
      'trigger', p.prorettype = 'trigger'::regtype, 'comment', obj_description(p.oid, 'pg_proc'), 'def', case when p.prokind in ('f', 'p') then pg_get_functiondef(p.oid) end,
      'params', (select coalesce(json_agg(json_build_object('name', coalesce(p.proargnames[i], ''), 'type', regexp_replace(format_type(t, null), '\m(public|extensions)\.', '', 'g'), 'mode', coalesce(p.proargmodes[i], 'i'), 'optional', i > p.pronargs - p.pronargdefaults) order by i), '[]') from unnest(coalesce(p.proallargtypes, p.proargtypes::oid[])) with ordinality u(t, i)),
      'set', p.proretset, 'returns_table', (select c.relname from pg_class c where c.reltype = p.prorettype and c.relnamespace = p.pronamespace and c.relkind in ('r', 'v', 'm', 'p')),
      'anon', has_function_privilege('anon', p.oid, 'execute'), 'authenticated', has_function_privilege('authenticated', p.oid, 'execute')) order by p.proname, p.oid), '[]')
    from pg_proc p join pg_language l on l.oid = p.prolang where p.pronamespace = (select oid from ns) and not exists (select 1 from ext u where u.objid = p.oid and u.classid = 'pg_proc'::regclass)),
  'enums', (select coalesce(json_agg(json_build_object('name', t.typname, 'values', (select json_agg(e.enumlabel order by e.enumsortorder) from pg_enum e where e.enumtypid = t.oid)) order by t.typname), '[]')
    from pg_type t where t.typnamespace = (select oid from ns) and t.typtype = 'e' and not exists (select 1 from ext u where u.objid = t.oid and u.classid = 'pg_type'::regclass))
)
