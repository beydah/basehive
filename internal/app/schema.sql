with ns as (select oid, nspname from pg_namespace where nspname = any($1)),
t as (
  select c.oid, n.nspname s, c.relname nm, c.relkind k,
    (select coalesce(json_agg(json_build_object('name', a.attname, 'type', format_type(a.atttypid, a.atttypmod), 'nullable', not a.attnotnull,
        'has_default', a.atthasdef or a.attidentity <> '', 'generated', a.attgenerated <> '' or a.attidentity = 'a',
        'default', case when a.attgenerated = '' then coalesce(pg_get_expr(d.adbin, d.adrelid), '') else '' end) order by a.attnum), '[]')
     from pg_attribute a left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
     where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped) cols,
    (select json_agg(a.attname order by k.i) from pg_index i, unnest(i.indkey) with ordinality k(n, i) join pg_attribute a on a.attnum = k.n
     where i.indrelid = c.oid and i.indisprimary and a.attrelid = c.oid) pk
  from pg_class c join ns n on n.oid = c.relnamespace where c.relkind in ('r', 'v', 'm', 'f', 'p') and not c.relispartition
),
fk as (
  select o.conname nm, n.nspname s, c.relname tb, rn.nspname rs, rc.relname rt,
    (select json_agg(a.attname order by k.i) from unnest(o.conkey) with ordinality k(n, i) join pg_attribute a on a.attrelid = o.conrelid and a.attnum = k.n) cols,
    (select json_agg(a.attname order by k.i) from unnest(o.confkey) with ordinality k(n, i) join pg_attribute a on a.attrelid = o.confrelid and a.attnum = k.n) rcols,
    exists (select 1 from pg_index i where i.indrelid = o.conrelid and i.indisunique and i.indpred is null
      and (select array_agg(x order by x) from unnest(i.indkey::int2[]) x) = (select array_agg(x order by x) from unnest(o.conkey) x)) uq
  from pg_constraint o join pg_class c on c.oid = o.conrelid join ns n on n.oid = c.relnamespace
    join pg_class rc on rc.oid = o.confrelid join ns rn on rn.oid = rc.relnamespace
  where o.contype = 'f' and o.conparentid = 0
),
f as (
  select n.nspname s, p.proname nm, p.proretset rs, p.provolatile vol, p.pronargs, rt.typtype, rt.typname, rn.nspname rns, rt.typrelid, rc.relname rrel, rc.relkind rkind,
    (p.proargmodes is not null and 't' = any(p.proargmodes)) or (p.proargmodes is not null and ('o' = any(p.proargmodes) or 'b' = any(p.proargmodes))) outs,
    (select coalesce(json_agg(json_build_object('name', coalesce(p.proargnames[x.i], ''), 'type', format_type(x.ty, null), 'has_default', x.ino > p.pronargs - p.pronargdefaults) order by x.i), '[]')
     from (select i, ty, row_number() over (order by i) ino from unnest(coalesce(p.proallargtypes, p.proargtypes::oid[])) with ordinality u(ty, i)
           where p.proargmodes is null or p.proargmodes[i] in ('i', 'b', 'v')) x) args,
    a0.relname a0rel, a0n.nspname a0s
  from pg_proc p join ns n on n.oid = p.pronamespace join pg_type rt on rt.oid = p.prorettype join pg_namespace rn on rn.oid = rt.typnamespace
    left join pg_class rc on rc.oid = rt.typrelid
    left join pg_type a0t on p.pronargs = 1 and a0t.oid = p.proargtypes[0] left join pg_class a0 on a0.oid = a0t.typrelid and a0.relkind in ('r', 'v', 'm', 'p') left join pg_namespace a0n on a0n.oid = a0.relnamespace
  where p.prokind = 'f' and rt.typname not in ('trigger', 'event_trigger', 'internal')
    and not exists (select 1 from pg_depend d where d.objid = p.oid and d.classid = 'pg_proc'::regclass and d.deptype = 'e')
)
select json_build_object(
  'tables', (select coalesce(json_agg(json_build_object('schema', s, 'name', nm, 'kind', k, 'columns', cols, 'pk', pk)), '[]') from t),
  'fks', (select coalesce(json_agg(json_build_object('name', nm, 'schema', s, 'table', tb, 'cols', cols, 'ref_schema', rs, 'ref_table', rt, 'ref_cols', rcols, 'unique', uq)), '[]') from fk),
  'funcs', (select coalesce(json_agg(json_build_object('schema', s, 'name', nm, 'args', args, 'ret_set', rs, 'volatility', vol,
      'ret_kind', case when typname = 'void' then 'void' when typtype = 'c' or typname = 'record' or outs then 'row' else 'scalar' end,
      'ret_schema', case when rkind in ('r', 'v', 'm', 'p') then rns else '' end, 'ret_table', case when rkind in ('r', 'v', 'm', 'p') then rrel else '' end,
      'row_schema', coalesce(a0s, ''), 'row_table', coalesce(a0rel, ''))), '[]') from f)
)::text
