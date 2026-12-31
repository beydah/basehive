// Package rest turns the PostgREST-compatible query language into a single parameterized SQL statement.
// Security rule: every NAME from the client is looked up in the schema cache and quoted,
// every VALUE travels as a $n parameter and never becomes part of the text.
package rest

import (
	"fmt"
	"sort"
	"strings"
)

type Column struct {
	Name       string `json:"name"`
	Type       string `json:"type"`
	Nullable   bool   `json:"nullable"`
	HasDefault bool   `json:"has_default"`
	Generated  bool   `json:"generated"`
	Default    string `json:"default"`
}

type Table struct {
	Schema   string            `json:"schema"`
	Name     string            `json:"name"`
	Kind     string            `json:"kind"`
	Columns  []Column          `json:"columns"`
	PK       []string          `json:"pk"`
	Computed map[string]string `json:"-"` // field name -> function schema
	byName   map[string]*Column
}

type FK struct {
	Name      string   `json:"name"`
	Schema    string   `json:"schema"`
	Table     string   `json:"table"`
	Cols      []string `json:"cols"`
	RefSchema string   `json:"ref_schema"`
	RefTable  string   `json:"ref_table"`
	RefCols   []string `json:"ref_cols"`
	Unique    bool     `json:"unique"`
}

type Arg struct {
	Name       string `json:"name"`
	Type       string `json:"type"`
	HasDefault bool   `json:"has_default"`
}

type Func struct {
	Schema     string `json:"schema"`
	Name       string `json:"name"`
	Args       []Arg  `json:"args"`
	RetSet     bool   `json:"ret_set"`
	RetKind    string `json:"ret_kind"` // scalar | row | void
	RetSchema  string `json:"ret_schema"`
	RetTable   string `json:"ret_table"`
	Volatility string `json:"volatility"`
	RowSchema  string `json:"row_schema"` // set if the only argument is a table row: computed field
	RowTable   string `json:"row_table"`
}

type Cache struct {
	Tables map[string]*Table
	FKs    []FK
	Funcs  map[string][]*Func
}

func key(schema, name string) string { return schema + "\x00" + name }

func NewCache(tables []Table, fks []FK, funcs []Func) *Cache {
	c := &Cache{Tables: map[string]*Table{}, FKs: fks, Funcs: map[string][]*Func{}}
	for i := range tables {
		t := &tables[i]
		t.byName, t.Computed = map[string]*Column{}, map[string]string{}
		for j := range t.Columns {
			t.byName[t.Columns[j].Name] = &t.Columns[j]
		}
		c.Tables[key(t.Schema, t.Name)] = t
	}
	for i := range funcs {
		f := &funcs[i]
		if f.RowTable != "" && len(f.Args) == 1 && !f.RetSet {
			if t := c.Tables[key(f.RowSchema, f.RowTable)]; t != nil && t.byName[f.Name] == nil {
				t.Computed[f.Name] = f.Schema
				continue
			}
		}
		k := key(f.Schema, f.Name)
		c.Funcs[k] = append(c.Funcs[k], f)
	}
	return c
}

func (c *Cache) Table(schema, name string) *Table { return c.Tables[key(schema, name)] }

func (t *Table) Col(name string) *Column { return t.byName[name] }

func (t *Table) has(name string) bool { return t.byName[name] != nil || t.Computed[name] != "" }

// Ident quotes a name; NUL bytes are rejected.
func Ident(s string) string {
	return `"` + strings.ReplaceAll(strings.ReplaceAll(s, "\x00", ""), `"`, `""`) + `"`
}

func (t *Table) SQL() string { return Ident(t.Schema) + "." + Ident(t.Name) }

// APIError has the same fields as PostgREST; supabase-js shows them as they are.
type APIError struct {
	Status  int    `json:"-"`
	Code    string `json:"code"`
	Message string `json:"message"`
	Details any    `json:"details"`
	Hint    any    `json:"hint"`
}

func (e *APIError) Error() string { return e.Code + ": " + e.Message }

func Errf(status int, code, format string, a ...any) *APIError {
	return &APIError{Status: status, Code: code, Message: fmt.Sprintf(format, a...)}
}

// rel is the relation between two tables: ParentCols[i] = ChildCols[i]; with Junction it is many-to-many.
type rel struct {
	target     *Table
	parentCols []string
	childCols  []string
	toOne      bool
	junction   *Table
	jParent    []string // columns of the junction table that point to the parent
	jChild     []string // columns of the junction table that point to the target
	label      string
}

func (c *Cache) relations(parent *Table, name, hint string) ([]rel, *APIError) {
	var out []rel
	match := func(fk *FK, target, junction string) bool {
		if hint == "" {
			return true
		}
		if fk.Name == hint || junction == hint || target == hint {
			return true
		}
		return len(fk.Cols) == 1 && fk.Cols[0] == hint
	}
	for i := range c.FKs {
		fk := &c.FKs[i]
		if fk.Schema == parent.Schema && fk.Table == parent.Name {
			byCol := len(fk.Cols) == 1 && fk.Cols[0] == name
			if (fk.RefTable == name || fk.Name == name || byCol) && match(fk, fk.RefTable, "") {
				if t := c.Table(fk.RefSchema, fk.RefTable); t != nil {
					out = append(out, rel{target: t, parentCols: fk.Cols, childCols: fk.RefCols, toOne: true, label: fk.Name})
				}
			}
		}
		if fk.RefSchema == parent.Schema && fk.RefTable == parent.Name && (fk.Table == name || fk.Name == name) && match(fk, fk.Table, "") {
			if t := c.Table(fk.Schema, fk.Table); t != nil {
				if fk.Schema == parent.Schema && fk.Table == parent.Name && fk.RefTable == name && hint == "" {
					continue // a table that references itself: already added above as many-to-one, must not become ambiguous without a hint
				}
				out = append(out, rel{target: t, parentCols: fk.RefCols, childCols: fk.Cols, toOne: fk.Unique, label: fk.Name})
			}
		}
	}
	if len(out) == 0 {
		for i := range c.FKs {
			a := &c.FKs[i]
			if a.RefSchema != parent.Schema || a.RefTable != parent.Name {
				continue
			}
			for j := range c.FKs {
				b := &c.FKs[j]
				if i == j || b.Schema != a.Schema || b.Table != a.Table || b.RefTable != name {
					continue
				}
				jt, t := c.Table(a.Schema, a.Table), c.Table(b.RefSchema, b.RefTable)
				if jt == nil || t == nil || !(match(a, name, a.Table) || match(b, name, a.Table)) {
					continue
				}
				if !subset(append(append([]string{}, a.Cols...), b.Cols...), jt.PK) {
					continue
				}
				out = append(out, rel{target: t, parentCols: a.RefCols, childCols: b.RefCols, junction: jt, jParent: a.Cols, jChild: b.Cols, label: a.Table})
			}
		}
	}
	switch len(out) {
	case 0:
		return nil, Errf(400, "PGRST200", "Could not find a relationship between '%s' and '%s' in the schema cache", parent.Name, name)
	case 1:
		return out, nil
	}
	var labels []string
	for _, r := range out {
		labels = append(labels, r.label)
	}
	sort.Strings(labels)
	e := Errf(300, "PGRST201", "Could not embed because more than one relationship was found for '%s' and '%s'", parent.Name, name)
	e.Details, e.Hint = labels, "Try changing '"+name+"' to one of: "+name+"!"+strings.Join(labels, ", "+name+"!")
	return nil, e
}

func subset(a, b []string) bool {
	m := map[string]bool{}
	for _, x := range b {
		m[x] = true
	}
	for _, x := range a {
		if !m[x] {
			return false
		}
	}
	return true
}
