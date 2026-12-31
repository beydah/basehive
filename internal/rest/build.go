package rest

import (
	"bytes"
	"encoding/json"
	"fmt"
	"sort"
	"strconv"
	"strings"
)

// Stmt is a single statement ready to run. Result columns: body (json text), row count, total (empty if none).
type Stmt struct {
	SQL    string
	Args   [][]byte
	Write  bool
	Limit  int
	Offset int
	Scalar bool // rpc: a single value instead of an array
	Void   bool
	// RowResult: a function that returns one row; the body is still built as an array and the HTTP layer takes the first item
	RowResult bool
}

type builder struct {
	c    *Cache
	sb   strings.Builder
	args [][]byte
	n    int // alias counter
}

func (b *builder) p(v string) string {
	b.args = append(b.args, []byte(v))
	return "$" + strconv.Itoa(len(b.args))
}

func (b *builder) alias() string { b.n++; return "t" + strconv.Itoa(b.n) }

// source is a FROM item: a real table or the result of a data change.
type source struct {
	t     *Table
	alias string
	cte   bool // computed fields are already available as columns
}

func (s source) col(name string) (string, *APIError) {
	if s.t == nil { // result of a function whose table type is unknown
		return s.alias + "." + Ident(name), nil
	}
	if s.t.byName[name] != nil {
		return s.alias + "." + Ident(name), nil
	}
	if sch := s.t.Computed[name]; sch != "" {
		if s.cte {
			return s.alias + "." + Ident(name), nil
		}
		return Ident(sch) + "." + Ident(name) + "(" + s.alias + ")", nil
	}
	return "", Errf(400, "42703", "column %s.%s does not exist", s.t.Name, name)
}

func (b *builder) expr(s source, name string, path []pathStep) (string, *APIError) {
	e, err := s.col(name)
	if err != nil || len(path) == 0 {
		return e, err
	}
	e = "to_jsonb(" + e + ")"
	for _, st := range path {
		op := "->"
		if st.text {
			op = "->>"
		}
		if n, err := strconv.Atoi(st.key); err == nil {
			e += op + strconv.Itoa(n)
		} else {
			e += op + b.p(st.key) + "::text"
		}
	}
	return "(" + e + ")", nil
}

func (b *builder) cond(s source, n *node, sel []selItem, c cond) (string, *APIError) {
	var out string
	if c.logic != "" {
		if len(c.kids) == 0 {
			return "true", nil
		}
		var parts []string
		for _, k := range c.kids {
			x, err := b.cond(s, n, sel, k)
			if err != nil {
				return "", err
			}
			parts = append(parts, x)
		}
		out = "(" + strings.Join(parts, " "+c.logic+" ") + ")"
	} else {
		if s.t != nil && !s.t.has(c.col) && c.op == "is" && c.val == "null" && len(c.path) == 0 {
			for i := range sel {
				if sel[i].embed && (sel[i].alias == c.col || sel[i].alias == "" && sel[i].name == c.col) {
					ex, err := b.exists(s, n, sel[i])
					if err != nil {
						return "", err
					}
					if c.not {
						return ex, nil
					}
					return "not " + ex, nil
				}
			}
		}
		e, err := b.expr(s, c.col, c.path)
		if err != nil {
			return "", err
		}
		sym := ops[c.op]
		switch {
		case c.quant != "":
			v := c.val
			if strings.Contains(c.op, "like") {
				v = strings.ReplaceAll(v, "*", "%")
			}
			out = e + " " + sym + " " + c.quant + "(" + b.p(v) + ")"
		case c.op == "in":
			l, err := inList(c.val)
			if err != nil {
				return "", err
			}
			out = e + " = any(" + b.p(arrayLit(l)) + ")"
		case c.op == "is":
			switch c.val {
			case "null", "true", "false", "unknown":
				out = e + " is " + c.val
			case "not_null":
				out = e + " is not null"
			default:
				return "", bad("is filter accepts null, not_null, true, false or unknown")
			}
		case strings.HasSuffix(c.op, "fts"):
			lang := ""
			if c.lang != "" {
				lang = b.p(c.lang) + "::text::regconfig, "
			}
			if s.t == nil || len(c.path) > 0 || s.t.byName[c.col] == nil || s.t.byName[c.col].Type != "tsvector" {
				e = "to_tsvector(" + lang + e + ")"
			}
			out = e + " @@ " + sym + "(" + lang + b.p(c.val) + ")"
		case strings.Contains(c.op, "like"):
			out = e + " " + sym + " " + b.p(strings.ReplaceAll(c.val, "*", "%"))
		default:
			out = e + " " + sym + " " + b.p(c.val)
		}
	}
	if c.not {
		out = "not (" + out + ")"
	}
	return out, nil
}

func (b *builder) where(s source, n *node, sel []selItem, extra []string) (string, *APIError) {
	parts := extra
	for _, c := range n.conds {
		x, err := b.cond(s, n, sel, c)
		if err != nil {
			return "", err
		}
		parts = append(parts, x)
	}
	for i := range sel {
		if sel[i].embed && sel[i].inner {
			x, err := b.exists(s, n, sel[i])
			if err != nil {
				return "", err
			}
			parts = append(parts, x)
		}
	}
	if len(parts) == 0 {
		return "", nil
	}
	return " where " + strings.Join(parts, " and "), nil
}

func (b *builder) order(s source, o []orderBy) (string, *APIError) {
	if len(o) == 0 {
		return "", nil
	}
	var parts []string
	for _, x := range o {
		e, err := b.expr(s, x.col, x.path)
		if err != nil {
			return "", err
		}
		if x.desc {
			e += " desc"
		}
		if x.nullsFirst != nil {
			if *x.nullsFirst {
				e += " nulls first"
			} else {
				e += " nulls last"
			}
		}
		parts = append(parts, e)
	}
	return " order by " + strings.Join(parts, ", "), nil
}

func label(it selItem) string {
	if it.alias != "" {
		return it.alias
	}
	if len(it.path) > 0 {
		for i := len(it.path) - 1; i >= 0; i-- {
			if _, err := strconv.Atoi(it.path[i].key); err != nil {
				return it.path[i].key
			}
		}
	}
	return it.name
}

// join builds the FROM and the condition that tie an inner resource to its parent.
func (b *builder) join(parent source, r rel) (from string, child source, on []string) {
	child = source{t: r.target, alias: b.alias()}
	from = r.target.SQL() + " as " + child.alias
	if r.junction != nil {
		j := b.alias()
		from += ", " + r.junction.SQL() + " as " + j
		for i := range r.jParent {
			on = append(on, j+"."+Ident(r.jParent[i])+" = "+parent.alias+"."+Ident(r.parentCols[i]))
		}
		for i := range r.jChild {
			on = append(on, j+"."+Ident(r.jChild[i])+" = "+child.alias+"."+Ident(r.childCols[i]))
		}
		return
	}
	for i := range r.parentCols {
		on = append(on, child.alias+"."+Ident(r.childCols[i])+" = "+parent.alias+"."+Ident(r.parentCols[i]))
	}
	return
}

func (b *builder) resolve(parent source, it selItem) (rel, *APIError) {
	if parent.t == nil {
		return rel{}, bad("embedding is not available on this function result")
	}
	rs, err := b.c.relations(parent.t, it.name, it.hint)
	if err != nil {
		return rel{}, err
	}
	return rs[0], nil
}

func (n *node) kid(it selItem) *node {
	if k := n.kids[it.alias]; it.alias != "" && k != nil {
		return k
	}
	if k := n.kids[it.name]; k != nil {
		return k
	}
	return newNode()
}

func (b *builder) exists(parent source, n *node, it selItem) (string, *APIError) {
	r, err := b.resolve(parent, it)
	if err != nil {
		return "", err
	}
	from, child, on := b.join(parent, r)
	w, err := b.where(child, n.kid(it), it.sub, on)
	if err != nil {
		return "", err
	}
	return "exists (select 1 from " + from + w + ")", nil
}

// cols builds the selected fields and embedded resources. laterals: side joins for "...rel(column)".
func (b *builder) cols(s source, n *node, sel []selItem) (list []string, laterals string, err *APIError) {
	if len(sel) == 0 {
		return []string{s.alias + ".*"}, "", nil
	}
	for _, it := range sel {
		if !it.embed {
			if it.name == "*" && len(it.path) == 0 {
				list = append(list, s.alias+".*")
				continue
			}
			if it.name == "count" && s.t != nil && !s.t.has("count") {
				list = append(list, "count(*) as "+Ident(label(it)))
				continue
			}
			e, err := b.expr(s, it.name, it.path)
			if err != nil {
				return nil, "", err
			}
			if it.cast != "" {
				if !safeType(it.cast) {
					return nil, "", bad("unsupported cast (%s)", clip(it.cast))
				}
				e = "(" + e + ")::" + it.cast
			}
			list = append(list, e+" as "+Ident(label(it)))
			continue
		}
		r, err := b.resolve(s, it)
		if err != nil {
			return nil, "", err
		}
		if len(it.sub) == 0 { // "resource()" only filters and produces no field
			continue
		}
		k := n.kid(it)
		from, child, on := b.join(s, r)
		inner, lat, err := b.cols(child, k, it.sub)
		if err != nil {
			return nil, "", err
		}
		w, err := b.where(child, k, it.sub, on)
		if err != nil {
			return nil, "", err
		}
		o, err := b.order(child, k.order)
		if err != nil {
			return nil, "", err
		}
		q := "select " + strings.Join(inner, ", ") + " from " + from + lat + w + o
		if it.spread {
			if !r.toOne {
				return nil, "", bad("spread is only available for to-one relationships")
			}
			a := b.alias()
			laterals += " left join lateral (" + q + " limit 1) as " + a + " on true"
			list = append(list, a+".*")
			continue
		}
		a := b.alias()
		if r.toOne {
			list = append(list, "(select row_to_json("+a+") from ("+q+" limit 1) as "+a+") as "+Ident(label(it)))
			continue
		}
		if k.limit >= 0 {
			q += " limit " + strconv.Itoa(k.limit)
		}
		if k.offset > 0 {
			q += " offset " + strconv.Itoa(k.offset)
		}
		list = append(list, "coalesce((select json_agg("+a+") from ("+q+") as "+a+"), '[]'::json) as "+Ident(label(it)))
	}
	return list, laterals, nil // an empty list is valid: Postgres accepts "select from t"
}

func safeType(t string) bool {
	for _, c := range t {
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '_' || c == '.' || c == ' ' || c == '[' || c == ']') {
			return false
		}
	}
	return t != ""
}

type Opts struct {
	Count      string // exact | planned | estimated
	MaxRows    int
	RangeFrom  int // Range header; -1 if absent
	RangeTo    int
	Return     string // representation | minimal | headers-only
	Resolution string // merge-duplicates | ignore-duplicates
	MissingDef bool
	Single     bool
}

func (b *builder) finish(q *Query, o Opts, from source, fromSQL string, pre string, write bool) (*Stmt, *APIError) {
	n := q.root
	list, lat, err := b.cols(from, n, q.sel)
	if err != nil {
		return nil, err
	}
	wn := *n
	if write {
		wn.conds = nil // the conditions were applied in the data change
	}
	w, err := b.where(from, &wn, q.sel, nil)
	if err != nil {
		return nil, err
	}
	ord, err := b.order(from, n.order)
	if err != nil {
		return nil, err
	}
	st := &Stmt{Write: write}
	limit, offset := n.limit, n.offset
	if o.RangeFrom > 0 {
		offset = max(offset, o.RangeFrom)
	}
	if o.RangeTo >= 0 && o.RangeFrom >= 0 {
		if l := o.RangeTo - o.RangeFrom + 1; limit < 0 || l < limit {
			limit = max(l, 0)
		}
	}
	if o.MaxRows > 0 && !write && (limit < 0 || limit > o.MaxRows) {
		limit = o.MaxRows
	}
	page := ""
	if limit >= 0 {
		page += " limit " + strconv.Itoa(limit)
	}
	if offset > 0 {
		page += " offset " + strconv.Itoa(offset)
	}
	total := "null::text"
	if o.Count != "" {
		if o.Count != "exact" && w == "" && from.t != nil && from.t.Kind == "r" && !from.cte {
			total = "(select greatest(reltuples, 0)::bigint::text from pg_catalog.pg_class where oid = " + b.p(from.t.SQL()) + "::regclass)"
		} else {
			total = "(select count(*)::text from " + fromSQL + w + ")"
		}
	}
	b.sb.WriteString(pre)
	fmt.Fprintf(&b.sb, "select coalesce(json_agg(_r), '[]'::json)::text, count(_r)::text, %s from (select %s from %s%s%s%s%s) as _r",
		total, strings.Join(list, ", "), fromSQL, lat, w, ord, page)
	st.SQL, st.Args, st.Limit, st.Offset = b.sb.String(), b.args, limit, offset
	return st, nil
}

// Read is for GET/HEAD.
func (c *Cache) Read(t *Table, q *Query, o Opts) (*Stmt, *APIError) {
	b := &builder{c: c}
	s := source{t: t, alias: b.alias()}
	return b.finish(q, o, s, t.SQL()+" as "+s.alias, "", false)
}

// returning finds the columns needed from the result of a change: the requested ones plus the keys of embedded resources.
func (b *builder) returning(t *Table, s source, q *Query, o Opts) (string, *APIError) {
	if o.Return != "representation" {
		return "1 as _x", nil
	}
	need, all := map[string]bool{}, len(q.sel) == 0
	for _, it := range q.sel {
		switch {
		case it.embed:
			r, err := b.resolve(s, it)
			if err != nil {
				return "", err
			}
			for _, c := range r.parentCols {
				need[c] = true
			}
		case it.name == "*":
			all = true
		default:
			if !t.has(it.name) {
				return "", Errf(400, "42703", "column %s.%s does not exist", t.Name, it.name)
			}
			need[it.name] = true
		}
	}
	for _, x := range q.root.order {
		if !t.has(x.col) {
			return "", Errf(400, "42703", "column %s.%s does not exist", t.Name, x.col)
		}
		need[x.col] = true
	}
	var out []string
	if all {
		out = append(out, s.alias+".*")
	}
	names := make([]string, 0, len(need))
	for n := range need {
		names = append(names, n)
	}
	sort.Strings(names)
	for _, n := range names {
		if all && t.byName[n] != nil {
			continue
		}
		e, _ := s.col(n)
		out = append(out, e+" as "+Ident(n))
	}
	if len(out) == 0 {
		return "1 as _x", nil
	}
	return strings.Join(out, ", "), nil
}

func (b *builder) mutation(t *Table, q *Query, o Opts, dml string) (*Stmt, *APIError) {
	pre := "with _src as (" + dml + ") "
	if o.Return != "representation" {
		total := "null::text"
		if o.Count != "" {
			total = "count(*)::text"
		}
		b.sb.WriteString(pre + "select '[]'::text, count(*)::text, " + total + " from _src")
		return &Stmt{SQL: b.sb.String(), Args: b.args, Write: true, Limit: -1}, nil
	}
	s := source{t: t, alias: b.alias(), cte: true}
	return b.finish(q, o, s, "_src as "+s.alias, pre, true)
}

// payload parses the request body: rows and the columns to use.
func payload(body []byte, t *Table, q *Query) (arr []byte, n int, cols []string, err *APIError) {
	body = bytes.TrimSpace(body)
	if len(body) == 0 {
		return nil, 0, nil, Errf(400, "PGRST102", "Empty or invalid json")
	}
	var rows []map[string]json.RawMessage
	if body[0] == '[' {
		if e := json.Unmarshal(body, &rows); e != nil {
			return nil, 0, nil, Errf(400, "PGRST102", "Empty or invalid json")
		}
		arr = body
	} else {
		var one map[string]json.RawMessage
		if e := json.Unmarshal(body, &one); e != nil {
			return nil, 0, nil, Errf(400, "PGRST102", "Empty or invalid json")
		}
		rows, arr = append(rows, one), append(append([]byte{'['}, body...), ']')
	}
	if len(rows) == 0 {
		return arr, 0, nil, nil
	}
	if q.columns != nil {
		cols = q.columns
	} else {
		for k := range rows[0] {
			cols = append(cols, k)
		}
		sort.Strings(cols)
		for _, r := range rows[1:] {
			if len(r) != len(cols) {
				return nil, 0, nil, Errf(400, "PGRST102", "All object keys must match")
			}
			for _, k := range cols {
				if _, ok := r[k]; !ok {
					return nil, 0, nil, Errf(400, "PGRST102", "All object keys must match")
				}
			}
		}
	}
	for _, k := range cols {
		if t.byName[k] == nil {
			return nil, 0, nil, Errf(400, "PGRST204", "Could not find the '%s' column of '%s' in the schema cache", k, t.Name)
		}
	}
	return arr, len(rows), cols, nil
}

func idents(v []string, prefix string) string {
	out := make([]string, len(v))
	for i, x := range v {
		out[i] = prefix + Ident(x)
	}
	return strings.Join(out, ", ")
}

// Insert is POST; with Resolution set it updates or skips on conflict.
func (c *Cache) Insert(t *Table, q *Query, o Opts, body []byte) (*Stmt, *APIError) {
	b := &builder{c: c}
	arr, n, cols, err := payload(body, t, q)
	if err != nil {
		return nil, err
	}
	s := source{t: t, alias: b.alias()}
	dml := "insert into " + t.SQL() + " as " + s.alias
	switch {
	case n == 0:
		dml += " select * from " + t.SQL() + " where false"
	case len(cols) == 0:
		dml += " default values"
	default:
		src := b.p(string(arr)) + "::json"
		if o.MissingDef {
			var defs []string
			for _, k := range cols {
				if col := t.byName[k]; col.HasDefault && !col.Generated && col.Default != "" {
					defs = append(defs, b.p(k)+"::text, "+col.Default)
				}
			}
			if len(defs) > 0 && len(defs) <= 45 {
				src = "(select json_agg(jsonb_build_object(" + strings.Join(defs, ", ") + ") || _e) from jsonb_array_elements(" + strings.TrimSuffix(src, "::json") + "::jsonb) as _e)"
			}
		}
		dml += " (" + idents(cols, "") + ") select " + idents(cols, "_b.") + " from json_populate_recordset(null::" + t.SQL() + ", " + src + ") as _b"
	}
	if o.Resolution != "" && n > 0 && len(cols) > 0 {
		target := q.onConflict
		if len(target) == 0 {
			target = t.PK
		}
		for _, k := range target {
			if t.byName[k] == nil {
				return nil, Errf(400, "PGRST204", "Could not find the '%s' column of '%s' in the schema cache", k, t.Name)
			}
		}
		if len(target) > 0 {
			dml += " on conflict (" + idents(target, "") + ")"
			if o.Resolution == "merge-duplicates" {
				var set []string
				for _, k := range cols {
					set = append(set, Ident(k)+" = excluded."+Ident(k))
				}
				dml += " do update set " + strings.Join(set, ", ")
			} else {
				dml += " do nothing"
			}
		}
	}
	ret, err := b.returning(t, s, q, o)
	if err != nil {
		return nil, err
	}
	return b.mutation(t, q, o, dml+" returning "+ret)
}

func (b *builder) mustFilter(s source, q *Query, verb string) (string, *APIError) {
	w, err := b.where(s, &node{conds: q.root.conds}, nil, nil)
	if err != nil {
		return "", err
	}
	if w == "" {
		return "", Errf(400, "21000", "%s requires a WHERE clause", verb)
	}
	return w, nil
}

func (c *Cache) Update(t *Table, q *Query, o Opts, body []byte) (*Stmt, *APIError) {
	b := &builder{c: c}
	arr, n, cols, err := payload(body, t, q)
	if err != nil {
		return nil, err
	}
	if n != 1 {
		return nil, Errf(400, "PGRST102", "Update needs exactly one object")
	}
	s := source{t: t, alias: b.alias()}
	if len(cols) == 0 {
		b.sb.WriteString("select '[]'::text, '0'::text, null::text")
		return &Stmt{SQL: b.sb.String(), Write: true, Limit: -1}, nil
	}
	var set []string
	for _, k := range cols {
		set = append(set, Ident(k)+" = _b."+Ident(k))
	}
	dml := "update " + t.SQL() + " as " + s.alias + " set " + strings.Join(set, ", ") +
		" from (select " + idents(cols, "") + " from json_populate_recordset(null::" + t.SQL() + ", " + b.p(string(arr)) + "::json)) as _b"
	w, err := b.mustFilter(s, q, "UPDATE")
	if err != nil {
		return nil, err
	}
	ret, err := b.returning(t, s, q, o)
	if err != nil {
		return nil, err
	}
	return b.mutation(t, q, o, dml+w+" returning "+ret)
}

func (c *Cache) Delete(t *Table, q *Query, o Opts) (*Stmt, *APIError) {
	b := &builder{c: c}
	s := source{t: t, alias: b.alias()}
	w, err := b.mustFilter(s, q, "DELETE")
	if err != nil {
		return nil, err
	}
	ret, err := b.returning(t, s, q, o)
	if err != nil {
		return nil, err
	}
	return b.mutation(t, q, o, "delete from "+t.SQL()+" as "+s.alias+w+" returning "+ret)
}

// Pick chooses the function that matches the given argument names.
func (c *Cache) Pick(schema, name string, args map[string]bool) (*Func, *APIError) {
	var hit []*Func
	for _, f := range c.Funcs[key(schema, name)] {
		seen, ok := 0, true
		for _, a := range f.Args {
			if args[a.Name] && a.Name != "" {
				seen++
			} else if !a.HasDefault {
				ok = false
			}
		}
		if ok && seen == len(args) {
			hit = append(hit, f)
		}
	}
	names := make([]string, 0, len(args))
	for a := range args {
		names = append(names, a)
	}
	sort.Strings(names)
	switch len(hit) {
	case 0:
		return nil, Errf(404, "PGRST202", "Could not find the function %s.%s(%s) in the schema cache", schema, name, strings.Join(names, ", "))
	case 1:
		return hit[0], nil
	}
	return nil, Errf(300, "PGRST203", "Could not choose the best candidate function for %s.%s(%s)", schema, name, strings.Join(names, ", "))
}

// Overloads finds which query keys are arguments in a GET call.
func (c *Cache) Overloads(schema, name string) []*Func { return c.Funcs[key(schema, name)] }

// Call is a function call; args is a JSON object.
func (c *Cache) Call(f *Func, q *Query, o Opts, args []byte, given map[string]bool, readOnly bool) (*Stmt, *APIError) {
	b := &builder{c: c}
	var defs, pass []string
	for _, a := range f.Args {
		if given[a.Name] {
			defs = append(defs, Ident(a.Name)+" "+a.Type) // the type comes from the catalog, never from the client
			pass = append(pass, Ident(a.Name)+" := _a."+Ident(a.Name))
		}
	}
	pre, from := "", ""
	if len(defs) > 0 {
		from = "json_to_record(" + b.p(string(args)) + "::json) as _a(" + strings.Join(defs, ", ") + "), lateral "
	}
	call := Ident(f.Schema) + "." + Ident(f.Name) + "(" + strings.Join(pass, ", ") + ")"
	if f.RetKind != "row" {
		b.sb.WriteString("select ")
		switch {
		case f.RetKind == "void":
			b.sb.WriteString("'null'::text, count(*)::text, null::text from " + from + call + " as _v")
		case f.RetSet:
			b.sb.WriteString("coalesce(json_agg(_v), '[]'::json)::text, count(*)::text, null::text from " + from + call + " as _v")
		default:
			b.sb.WriteString("coalesce((json_agg(_v)->0)::text, 'null'), '1', null::text from " + from + call + " as _v")
		}
		return &Stmt{SQL: b.sb.String(), Args: b.args, Write: !readOnly, Limit: -1, Scalar: !f.RetSet, Void: f.RetKind == "void"}, nil
	}
	s := source{alias: b.alias()}
	if f.RetTable != "" {
		s.t = c.Table(f.RetSchema, f.RetTable)
	}
	st, err := b.finish(q, o, s, from+call+" as "+s.alias, pre, false)
	if err != nil {
		return nil, err
	}
	st.Write, st.Scalar, st.RowResult = !readOnly, !f.RetSet, !f.RetSet
	return st, nil
}

// FilterSQL turns a single-table "column=op.value" filter into a boolean expression (for realtime).
func (c *Cache) FilterSQL(t *Table, alias, filter string, args [][]byte) (string, [][]byte, *APIError) {
	col, rest, ok := strings.Cut(filter, "=")
	if !ok {
		return "", nil, bad("failed to parse filter (%s)", clip(filter))
	}
	cd, err := opValue(rest)
	if err != nil {
		return "", nil, err
	}
	if t.byName[col] == nil {
		return "", nil, Errf(400, "42703", "column %s.%s does not exist", t.Name, col)
	}
	cd.col = col
	b := &builder{c: c, args: args}
	x, err := b.cond(source{t: t, alias: alias}, newNode(), nil, cd)
	return x, b.args, err
}

// FilterEq returns the column and values if the filter is just an equality or a list (to compare with the key on deletes).
func FilterEq(filter string) (col string, vals []string, ok bool) {
	col, r, found := strings.Cut(filter, "=")
	if !found {
		return "", nil, false
	}
	cd, err := opValue(r)
	if err != nil || cd.not {
		return "", nil, false
	}
	switch cd.op {
	case "eq":
		return col, []string{cd.val}, true
	case "in":
		l, err := inList(cd.val)
		return col, l, err == nil
	}
	return "", nil, false
}
