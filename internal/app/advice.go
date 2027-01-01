package app

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"slices"
	"strings"

	"github.com/beydah/basehive/internal/rest"
)

// Index advice: reads the plan of a query, never runs it. Wherever the plan goes through a whole table to find a few rows,
// the conditions of that step say which index is missing.

const (
	adviceMinRows = 1000 // below this, reading the whole table is as fast as an index
	adviceShare   = 5    // an index pays off when it skips at least four rows out of five
)

type planNode struct {
	Type    string     `json:"Node Type"`
	Schema  string     `json:"Schema"`
	Table   string     `json:"Relation Name"`
	Alias   string     `json:"Alias"`
	Rows    float64    `json:"Plan Rows"`
	Filter  string     `json:"Filter"`
	SortKey []string   `json:"Sort Key"`
	Hash    string     `json:"Hash Cond"`
	Merge   string     `json:"Merge Cond"`
	Join    string     `json:"Join Filter"`
	Plans   []planNode `json:"Plans"`
}

// scanStep is a table read from start to end, with what the steps above do with its rows.
type scanStep struct {
	planNode
	join  []string // conditions that connect it to the other side of a join
	other float64  // rows of that side
	sort  []string // the order of the result, if only its first rows are needed
}

func (n *planNode) scans(above scanStep, out *[]scanStep) {
	if n.Type == "Seq Scan" {
		above.planNode = *n
		*out = append(*out, above)
		return
	}
	down := scanStep{}
	switch n.Type {
	case "Hash", "Gather", "Gather Merge", "Materialize", "Result", "Subquery Scan", "Memoize", "LockRows":
		down = above
	case "Limit":
		down.sort = []string{} // not nil: a limit is above
	case "Sort", "Incremental Sort":
		down = above
		if above.sort != nil && len(above.sort) == 0 {
			down.sort = n.SortKey
		} else {
			down.sort = nil
		}
	}
	join := strings.TrimSpace(n.Hash + n.Merge + n.Join)
	for i := range n.Plans {
		to := down
		if join != "" && len(n.Plans) == 2 {
			to.join, to.other = andParts(join), n.Plans[1-i].Rows
		}
		n.Plans[i].scans(to, out)
	}
}

// andParts splits "((a) AND (b))" into its conditions.
func andParts(s string) []string {
	s = strings.TrimSpace(s)
	for len(s) > 1 && s[0] == '(' && closing(s) == len(s)-1 {
		s = s[1 : len(s)-1]
	}
	var out []string
	for depth, from, i := 0, 0, 0; i <= len(s); i++ {
		switch {
		case i == len(s):
			out = append(out, s[from:])
		case s[i] == '(':
			depth++
		case s[i] == ')':
			depth--
		case depth == 0 && strings.HasPrefix(s[i:], " AND "):
			out = append(out, s[from:i])
			from = i + 5
			i += 4
		}
	}
	if len(out) == 1 {
		return out
	}
	var all []string
	for _, x := range out {
		all = append(all, andParts(x)...)
	}
	return all
}

// closing returns the position of the bracket that closes the first one.
func closing(s string) int {
	depth := 0
	for i := range len(s) {
		switch s[i] {
		case '(':
			depth++
		case ')':
			if depth--; depth == 0 {
				return i
			}
		}
	}
	return -1
}

const planName = `(?:"(?:[^"]|"")+"|[a-z_][a-z0-9_$]*)`

var (
	planText = regexp.MustCompile(`'(?:[^']|'')*'`)
	// EXPLAIN VERBOSE writes columns as table.column, text columns also as (table.column)::text
	planCond = regexp.MustCompile(`^(lower|upper)?\(*(` + planName + `)\.(` + planName + `)\)*(?:::[a-z ]+\)*)? (=|<=|>=|<|>|@>|&&|@@|<=>|<->|<#>)(?: |$)`)
	planPair = regexp.MustCompile(`^\(*(` + planName + `)\.(` + planName + `)\)*(?:::[a-z ]+)? = \(*(` + planName + `)\.(` + planName + `)\)*(?:::[a-z ]+)?$`)
	planSort = regexp.MustCompile(`^(` + planName + `)\.(` + planName + `)( DESC)?( NULLS (?:FIRST|LAST))?$`)
)

func unquoteName(s string) string {
	if strings.HasPrefix(s, `"`) {
		return strings.ReplaceAll(s[1:len(s)-1], `""`, `"`)
	}
	return s
}

type indexIdea struct {
	method string // "": btree
	keys   []string
	cols   []string // the plain columns among the keys, to compare with the indexes that exist
}

// idea derives an index from the conditions of one scan; rows is the size of the table.
func (n *scanStep) idea(rows float64) *indexIdea {
	var equal, span, special []string
	method := ""
	add := func(to *[]string, key string) {
		if !slices.Contains(*to, key) {
			*to = append(*to, key)
		}
	}
	for _, c := range andParts(planText.ReplaceAllString(n.Filter, "''")) {
		m := planCond.FindStringSubmatch(c)
		if m == nil || unquoteName(m[2]) != n.Alias || strings.Contains(c, " OR ") {
			continue
		}
		key := identIfNeeded(unquoteName(m[3]))
		if m[1] != "" {
			key = m[1] + "(" + key + ")"
		}
		switch m[4] {
		case "=":
			add(&equal, key)
		case "<", ">", "<=", ">=":
			add(&span, key)
		case "@>", "&&", "@@":
			if method == "" {
				method, special = "gin", []string{key}
			}
		}
	}
	if n.other > 0 && n.other*adviceShare < rows {
		for _, c := range n.join {
			if m := planPair.FindStringSubmatch(c); m != nil {
				if unquoteName(m[1]) == n.Alias {
					add(&equal, identIfNeeded(unquoteName(m[2])))
				} else if unquoteName(m[3]) == n.Alias {
					add(&equal, identIfNeeded(unquoteName(m[4])))
				}
			}
		}
	}
	// The nearest vectors: only an index made for the distance helps
	if len(n.sort) == 1 {
		if m := planCond.FindStringSubmatch(strings.TrimLeft(planText.ReplaceAllString(n.sort[0], "''"), "(")); m != nil && unquoteName(m[2]) == n.Alias {
			if ops := map[string]string{"<=>": "vector_cosine_ops", "<->": "vector_l2_ops", "<#>": "vector_ip_ops"}[m[4]]; ops != "" && len(equal) == 0 {
				key := identIfNeeded(unquoteName(m[3]))
				return &indexIdea{"hnsw", []string{key + " " + ops}, []string{key}}
			}
		}
	}
	switch {
	case len(equal) == 0 && method != "":
		return &indexIdea{method, special, special}
	case len(equal) > 3:
		equal = equal[:3]
	}
	keys := slices.Clone(equal)
	cols := slices.Clone(equal)
	if len(span) > 0 { // after a range the order of further columns is of no use
		keys, cols = append(keys, span[0]), append(cols, span[0])
	} else {
		for _, k := range n.sort {
			m := planSort.FindStringSubmatch(k)
			if m == nil || unquoteName(m[1]) != n.Alias {
				break
			}
			col := identIfNeeded(unquoteName(m[2]))
			keys, cols = append(keys, col+strings.ToLower(m[3]+m[4])), append(cols, col)
		}
	}
	if len(keys) == 0 {
		return nil
	}
	return &indexIdea{"", keys, cols}
}

var plainName = regexp.MustCompile(`^[a-z_][a-z0-9_]*$`)

// identIfNeeded keeps simple names readable. Reserved words are few as column names; they stay correct because they are quoted.
func identIfNeeded(s string) string {
	if plainName.MatchString(s) && !reservedWords[s] {
		return s
	}
	return rest.Ident(s)
}

var reservedWords = func() map[string]bool {
	m := map[string]bool{}
	for w := range strings.FieldsSeq(`all analyse analyze and any array as asc asymmetric authorization binary both case cast check collate collation column concurrently constraint create cross current_catalog current_date current_role current_schema current_time current_timestamp current_user default deferrable desc distinct do else end except false fetch for foreign freeze from full grant group having ilike in initially inner intersect into is isnull join lateral leading left like limit localtime localtimestamp natural not notnull null offset on only or order outer overlaps placing primary references returning right select session_user similar some symmetric system_user table tablesample then to trailing true union unique user using variadic verbose when where window with`) {
		m[w] = true
	}
	return m
}()

type indexTip struct {
	SQL   string `json:"sql"`
	Table string `json:"table"`
	Reads int64  `json:"reads"` // rows the query goes through today
	Finds int64  `json:"finds"` // rows it is looking for
}

func (s *Server) indexAdvice(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
	in, err := body[struct{ SQL string }](w, r, 256<<10)
	if err != nil {
		return nil, err
	}
	q := strings.TrimRight(strings.TrimSpace(in.SQL), "; \n\t")
	if u := strings.ToLower(q); !strings.HasPrefix(u, "select") && !strings.HasPrefix(u, "with") || strings.Contains(q, ";") {
		return nil, &httpError{400, "select_only", "Index suggestions work for a single SELECT query only"}
	}
	conn, err := s.db.Reader.Acquire(ctx)
	if err != nil {
		return nil, err
	}
	defer conn.Release()
	// generic_plan allows $1 in the query; only the connection below pgx sends it as it is
	res, err := conn.Conn().PgConn().Exec(ctx, "explain (generic_plan, verbose, format json) "+q).ReadAll()
	if err != nil {
		return nil, err
	}
	if len(res) != 1 || len(res[0].Rows) != 1 {
		return nil, errors.New("explain gave no plan")
	}
	raw := res[0].Rows[0][0]
	var plan []struct{ Plan planNode }
	if err := json.Unmarshal(raw, &plan); err != nil || len(plan) == 0 {
		return nil, err
	}
	var steps []scanStep
	plan[0].Plan.scans(scanStep{}, &steps)
	tips := []indexTip{}
	for _, n := range steps {
		if n.Schema != "public" {
			continue
		}
		var rows float64
		var have []tableIndex
		// A table that was never analyzed has no row count yet: about 50 rows fit on a page
		err := conn.QueryRow(ctx, `select case when c.reltuples >= 0 then c.reltuples else pg_relation_size(c.oid) / 8192 * 50 end::float8,
			(select coalesce(json_agg(json_build_object('def', pg_get_indexdef(i.indexrelid), 'keys', (select json_agg(pg_get_indexdef(i.indexrelid, k, true) order by k) from generate_series(1, i.indnkeyatts) k))), '[]')
			 from pg_index i where i.indrelid = c.oid and i.indisvalid and i.indpred is null)
			from pg_class c where c.oid = to_regclass($1)`, "public."+rest.Ident(n.Table)).Scan(&rows, &have)
		if err != nil {
			return nil, err
		}
		idea := n.idea(rows)
		if idea == nil || rows < adviceMinRows {
			continue
		}
		finds := n.Rows
		if len(n.join) > 0 && n.other > 0 {
			finds = min(finds, n.other)
		}
		if finds*adviceShare > rows && len(n.sort) == 0 {
			continue
		}
		if slices.ContainsFunc(have, idea.coveredBy) {
			continue
		}
		t := indexTip{Table: n.Table, Reads: int64(rows), Finds: int64(finds), SQL: "create index on public." + identIfNeeded(n.Table)}
		if idea.method != "" {
			t.SQL += " using " + idea.method
		}
		t.SQL += " (" + strings.Join(idea.keys, ", ") + ")"
		if !slices.ContainsFunc(tips, func(x indexTip) bool { return x.SQL == t.SQL }) {
			tips = append(tips, t)
		}
	}
	return map[string]any{"suggestions": tips}, nil
}

type tableIndex struct {
	Def  string
	Keys []string
}

// coveredBy: the index starts with the same columns, in any order. Distances and contents need the same kind of index, too.
func (i *indexIdea) coveredBy(x tableIndex) bool {
	if !strings.Contains(x.Def, " USING "+cmp.Or(i.method, "btree")+" (") || len(x.Keys) < len(i.cols) {
		return false
	}
	if i.method != "" {
		return strings.Contains(x.Def, "("+i.keys[0]+")")
	}
	for _, c := range x.Keys[:len(i.cols)] {
		if !slices.Contains(i.cols, strings.ReplaceAll(c, "::text", "")) {
			return false
		}
	}
	return true
}
