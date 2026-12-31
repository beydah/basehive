package rest

import (
	"net/url"
	"sort"
	"strconv"
	"strings"
)

const (
	maxDepth   = 8   // nesting depth of resources / logic
	maxFilters = 200 // number of conditions in one request
	maxItems   = 400 // number of fields in one request
)

type pathStep struct {
	key  string
	text bool // ->> returns text
}

type selItem struct {
	alias, name, hint, cast string
	path                    []pathStep
	embed, inner, spread    bool
	sub                     []selItem
}

type cond struct {
	// leaf
	col   string
	path  []pathStep
	op    string
	quant string // any | all
	lang  string
	val   string
	// node
	logic string // and | or
	kids  []cond
	not   bool
	exist string // presence of an embedded resource (rel=not.is.null)
}

type orderBy struct {
	col        string
	path       []pathStep
	desc       bool
	nullsFirst *bool
}

type node struct {
	conds  []cond
	order  []orderBy
	limit  int // -1: none
	offset int
	kids   map[string]*node
}

func newNode() *node { return &node{limit: -1, kids: map[string]*node{}} }

type Query struct {
	sel        []selItem
	root       *node
	onConflict []string
	columns    []string
	nFilter    int
}

func bad(format string, a ...any) *APIError { return Errf(400, "PGRST100", format, a...) }

// scanner is a small reader for the PostgREST syntax.
type scanner struct {
	s string
	i int
}

func (p *scanner) eof() bool { return p.i >= len(p.s) }
func (p *scanner) peek() byte {
	if p.eof() {
		return 0
	}
	return p.s[p.i]
}
func (p *scanner) has(x string) bool { return strings.HasPrefix(p.s[p.i:], x) }
func (p *scanner) eat(x string) bool {
	if p.has(x) {
		p.i += len(x)
		return true
	}
	return false
}
func (p *scanner) space() {
	for !p.eof() && (p.s[p.i] == ' ' || p.s[p.i] == '\n' || p.s[p.i] == '\t' || p.s[p.i] == '\r') {
		p.i++
	}
}

// name reads a quoted or plain name; it stops at the characters in stop.
func (p *scanner) name(stop string) (string, *APIError) {
	p.space()
	if p.peek() == '"' {
		p.i++
		var b strings.Builder
		for !p.eof() {
			c := p.s[p.i]
			p.i++
			if c == '\\' && !p.eof() {
				b.WriteByte(p.s[p.i])
				p.i++
				continue
			}
			if c == '"' {
				p.space()
				return b.String(), nil
			}
			b.WriteByte(c)
		}
		return "", bad("unterminated quoted name")
	}
	st := p.i
	for !p.eof() {
		c := p.s[p.i]
		if strings.IndexByte(stop, c) >= 0 {
			break
		}
		if c == '-' && p.has("->") {
			break
		}
		p.i++
	}
	n := strings.TrimSpace(p.s[st:p.i])
	if n == "" {
		return "", bad("empty name at position %d", st)
	}
	return n, nil
}

func (p *scanner) jsonPath(stop string) ([]pathStep, *APIError) {
	var out []pathStep
	for p.has("->") {
		p.i += 2
		text := p.eat(">")
		k, err := p.name(stop)
		if err != nil {
			return nil, err
		}
		out = append(out, pathStep{k, text})
		if len(out) > 20 {
			return nil, bad("json path too long")
		}
	}
	return out, nil
}

func (p *scanner) selectList(depth int, count *int) ([]selItem, *APIError) {
	if depth > maxDepth {
		return nil, bad("select nesting too deep")
	}
	var out []selItem
	for {
		p.space()
		if p.eof() || p.peek() == ')' {
			if len(out) > 0 {
				return nil, bad("unexpected end of select list")
			}
			break
		}
		if *count++; *count > maxItems {
			return nil, bad("too many columns in select")
		}
		it, err := p.selectItem(depth, count)
		if err != nil {
			return nil, err
		}
		out = append(out, it)
		p.space()
		if !p.eat(",") {
			break
		}
	}
	return out, nil
}

func (p *scanner) selectItem(depth int, count *int) (selItem, *APIError) {
	var it selItem
	if p.eat("...") {
		it.spread = true
	}
	const stop = ",():!"
	n, err := p.name(stop)
	if err != nil {
		return it, err
	}
	if p.peek() == ':' && !p.has("::") {
		p.i++
		it.alias = n
		if n, err = p.name(stop); err != nil {
			return it, err
		}
	}
	it.name = n
	if it.path, err = p.jsonPath(stop); err != nil {
		return it, err
	}
	for p.eat("!") {
		h, err := p.name(stop)
		if err != nil {
			return it, err
		}
		switch h {
		case "inner":
			it.inner = true
		case "left":
		default:
			it.hint = h
		}
	}
	if p.eat("::") {
		if it.cast, err = p.name(",()"); err != nil {
			return it, err
		}
	}
	if p.eat("(") {
		it.embed = true
		if it.sub, err = p.selectList(depth+1, count); err != nil {
			return it, err
		}
		p.space()
		if !p.eat(")") {
			return it, bad("missing ')' in select")
		}
	} else if it.spread {
		return it, bad("spread needs an embedded resource")
	}
	return it, nil
}

var ops = map[string]string{
	"eq": "=", "neq": "<>", "gt": ">", "gte": ">=", "lt": "<", "lte": "<=", "like": "like", "ilike": "ilike",
	"match": "~", "imatch": "~*", "in": "in", "is": "is", "isdistinct": "is distinct from",
	"cs": "@>", "cd": "<@", "ov": "&&", "sl": "<<", "sr": ">>", "nxr": "&<", "nxl": "&>", "adj": "-|-",
	"fts": "to_tsquery", "plfts": "plainto_tsquery", "phfts": "phraseto_tsquery", "wfts": "websearch_to_tsquery",
}

// opValue splits "not.eq.5", "fts(turkish).ali" and "eq(any).{1,2}".
func opValue(s string) (c cond, err *APIError) {
	if strings.HasPrefix(s, "not.") {
		c.not, s = true, s[4:]
	}
	op, val, ok := strings.Cut(s, ".")
	if !ok {
		return c, bad("failed to parse filter (%s)", clip(s))
	}
	if i := strings.IndexByte(op, '('); i > 0 && strings.HasSuffix(op, ")") {
		mod := op[i+1 : len(op)-1]
		op = op[:i]
		if strings.HasSuffix(op, "fts") {
			c.lang = mod
		} else if mod == "any" || mod == "all" {
			c.quant = mod
		} else {
			return c, bad("unknown modifier (%s)", clip(mod))
		}
	}
	if ops[op] == "" {
		return c, bad("unknown operator (%s)", clip(op))
	}
	if c.quant != "" && !strings.Contains(" eq like ilike gt gte lt lte match imatch ", " "+op+" ") {
		return c, bad("operator %s does not accept any/all", op)
	}
	c.op, c.val = op, val
	return c, nil
}

func clip(s string) string {
	if len(s) > 60 {
		return s[:60] + "..."
	}
	return s
}

// logicList reads the body of "(a.eq.1,or(b.gt.2,c.is.null))".
func (p *scanner) logicList(depth int, q *Query) ([]cond, *APIError) {
	if depth > maxDepth {
		return nil, bad("logic nesting too deep")
	}
	p.space()
	if !p.eat("(") {
		return nil, bad("expected '(' in logic tree")
	}
	var out []cond
	for {
		if q.nFilter++; q.nFilter > maxFilters {
			return nil, bad("too many filters")
		}
		p.space()
		save := p.i
		not := p.eat("not.")
		if p.has("and(") || p.has("or(") {
			l := "and"
			if !p.eat("and") {
				p.eat("or")
				l = "or"
			}
			kids, err := p.logicList(depth+1, q)
			if err != nil {
				return nil, err
			}
			out = append(out, cond{logic: l, kids: kids, not: not})
		} else {
			p.i = save
			col, err := p.name(".,()")
			if err != nil {
				return nil, err
			}
			path, err := p.jsonPath(".,()")
			if err != nil {
				return nil, err
			}
			if !p.eat(".") {
				return nil, bad("expected operator after column in logic tree")
			}
			raw := p.logicValue()
			c, err := opValue(raw)
			if err != nil {
				return nil, err
			}
			if len(c.val) > 1 && c.val[0] == '"' && c.val[len(c.val)-1] == '"' && c.op != "in" {
				c.val = unquote(c.val)
			}
			c.col, c.path = col, path
			out = append(out, c)
		}
		p.space()
		if p.eat(",") {
			continue
		}
		if p.eat(")") {
			return out, nil
		}
		return nil, bad("missing ')' in logic tree")
	}
}

// logicValue reads operator and value up to a ',' or ')' at the top level.
func (p *scanner) logicValue() string {
	st, depth, quoted := p.i, 0, false
	for ; !p.eof(); p.i++ {
		c := p.s[p.i]
		if quoted {
			if c == '\\' {
				p.i++
			} else if c == '"' {
				quoted = false
			}
			continue
		}
		switch c {
		case '"':
			quoted = true
		case '(', '{', '[':
			depth++
		case ')', '}', ']':
			if depth == 0 {
				return p.s[st:min(p.i, len(p.s))]
			}
			depth--
		case ',':
			if depth == 0 {
				return p.s[st:p.i]
			}
		}
	}
	p.i = min(p.i, len(p.s))
	return p.s[st:p.i]
}

func unquote(s string) string {
	s = s[1 : len(s)-1]
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		if s[i] == '\\' && i+1 < len(s) {
			i++
		}
		b.WriteByte(s[i])
	}
	return b.String()
}

// inList splits "(a,\"b,c\",d)".
func inList(s string) ([]string, *APIError) {
	if len(s) < 2 || s[0] != '(' || s[len(s)-1] != ')' {
		return nil, bad("in filter needs a parenthesised list")
	}
	s = s[1 : len(s)-1]
	out := []string{}
	if strings.TrimSpace(s) == "" {
		return out, nil
	}
	p := scanner{s: s}
	for {
		p.space()
		if p.peek() == '"' {
			v, err := p.name("")
			if err != nil {
				return nil, err
			}
			out = append(out, v)
		} else {
			st := p.i
			for !p.eof() && p.peek() != ',' {
				p.i++
			}
			out = append(out, p.s[st:p.i])
		}
		if !p.eat(",") {
			break
		}
	}
	if !p.eof() {
		return nil, bad("malformed in list")
	}
	return out, nil
}

// arrayLit builds a Postgres array literal; every item is quoted.
func arrayLit(v []string) string {
	var b strings.Builder
	b.WriteByte('{')
	for i, x := range v {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteByte('"')
		b.WriteString(strings.NewReplacer(`\`, `\\`, `"`, `\"`).Replace(x))
		b.WriteByte('"')
	}
	b.WriteByte('}')
	return b.String()
}

func parseOrder(s string) ([]orderBy, *APIError) {
	p := scanner{s: s}
	var out []orderBy
	for !p.eof() {
		n, err := p.name(".,()")
		if err != nil {
			return nil, err
		}
		if p.peek() == '(' {
			return nil, bad("ordering by an embedded column is not supported")
		}
		o := orderBy{col: n}
		if o.path, err = p.jsonPath(".,"); err != nil {
			return nil, err
		}
		for p.eat(".") {
			m, err := p.name(".,")
			if err != nil {
				return nil, err
			}
			t, f := true, false
			switch m {
			case "asc":
			case "desc":
				o.desc = true
			case "nullsfirst":
				o.nullsFirst = &t
			case "nullslast":
				o.nullsFirst = &f
			default:
				return nil, bad("unknown order modifier (%s)", clip(m))
			}
		}
		out = append(out, o)
		if len(out) > 20 {
			return nil, bad("too many order columns")
		}
		if !p.eat(",") {
			break
		}
	}
	return out, nil
}

func parseCols(s string) ([]string, *APIError) {
	p := scanner{s: s}
	var out []string
	for !p.eof() {
		n, err := p.name(",")
		if err != nil {
			return nil, err
		}
		if out = append(out, n); len(out) > maxItems {
			return nil, bad("too many columns")
		}
		if !p.eat(",") {
			break
		}
	}
	return out, nil
}

func nonNeg(k, v string) (int, *APIError) {
	n, err := strconv.Atoi(v)
	if err != nil || n < 0 || n > 1<<31-1 {
		return 0, bad("%s must be a non-negative integer", k)
	}
	return n, nil
}

// at finds or creates the node for a path such as "author.book.title" and returns the last part.
func (q *Query) at(k string) (*node, string, *APIError) {
	n := q.root
	p := scanner{s: k}
	for depth := 0; ; depth++ {
		if depth > maxDepth {
			return nil, "", bad("path too deep")
		}
		st := p.i
		part, err := p.name(".")
		if err != nil {
			return nil, "", err
		}
		if p.eof() || p.peek() != '.' {
			return n, k[st:], nil
		}
		p.i++
		if part == "not" {
			return n, k[st:], nil
		}
		if n.kids[part] == nil {
			n.kids[part] = newNode()
		}
		n = n.kids[part]
	}
}

// Parse reads the URL query. skip: keys that are function arguments and not conditions.
func Parse(v url.Values, skip map[string]bool) (*Query, *APIError) {
	q := &Query{root: newNode()}
	keys := make([]string, 0, len(v))
	for k := range v {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		if skip[k] || k == "apikey" {
			continue
		}
		switch k {
		case "select":
			p, n := scanner{s: v.Get(k)}, 0
			var err *APIError
			if q.sel, err = p.selectList(0, &n); err != nil {
				return nil, err
			}
			if !p.eof() {
				return nil, bad("unexpected '%s' in select", clip(p.s[p.i:]))
			}
			continue
		case "on_conflict", "columns":
			cols, err := parseCols(v.Get(k))
			if err != nil {
				return nil, err
			}
			if k == "columns" {
				q.columns = cols
			} else {
				q.onConflict = cols
			}
			continue
		}
		n, last, err := q.at(k)
		if err != nil {
			return nil, err
		}
		for _, val := range v[k] {
			switch last {
			case "order":
				o, err := parseOrder(val)
				if err != nil {
					return nil, err
				}
				n.order = append(n.order, o...)
			case "limit":
				if n.limit, err = nonNeg("limit", val); err != nil {
					return nil, err
				}
			case "offset":
				if n.offset, err = nonNeg("offset", val); err != nil {
					return nil, err
				}
			case "and", "or", "not.and", "not.or":
				p := scanner{s: val}
				kids, err := p.logicList(0, q)
				if err != nil {
					return nil, err
				}
				if !p.eof() {
					return nil, bad("unexpected text after logic tree")
				}
				n.conds = append(n.conds, cond{logic: strings.TrimPrefix(last, "not."), not: strings.HasPrefix(last, "not."), kids: kids})
			default:
				if q.nFilter++; q.nFilter > maxFilters {
					return nil, bad("too many filters")
				}
				c, err := opValue(val)
				if err != nil {
					return nil, err
				}
				p := scanner{s: last}
				if c.col, err = p.name(""); err != nil {
					return nil, err
				}
				if c.path, err = p.jsonPath(""); err != nil {
					return nil, err
				}
				if !p.eof() {
					return nil, bad("unexpected text in column name")
				}
				n.conds = append(n.conds, c)
			}
		}
	}
	return q, nil
}

// CountOnly avoids producing rows when only the total is wanted.
func (q *Query) CountOnly() {
	q.root.limit, q.root.offset, q.root.order = 0, 0, nil
	keep := q.sel[:0]
	for _, it := range q.sel {
		if it.embed && it.inner { // !inner changes the total
			keep = append(keep, it)
		}
	}
	if q.sel = keep; len(keep) == 0 {
		q.sel = nil
	}
}
