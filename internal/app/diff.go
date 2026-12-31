package app

import (
	"context"
	"fmt"
	"net/http"
	"slices"
	"sort"
	"strings"
	"time"
)

// Schema diff: compares the public schema of two projects object by object and lists migrations applied in one but not in the other.

type diffItem struct {
	Kind   string `json:"kind"` // table, column, index, constraint, policy, trigger, function, enum
	Name   string `json:"name"`
	Change string `json:"change"` // added: only in this project, removed: only in the other one, changed
	Here   string `json:"here,omitempty"`
	There  string `json:"there,omitempty"`
}

func flatten(d *schemaDoc) map[[2]string]string {
	m := map[[2]string]string{}
	str := func(s *string) string {
		if s == nil {
			return ""
		}
		return *s
	}
	for _, t := range d.Tables {
		def := map[bool]string{true: "row level security on", false: "row level security off"}[t.RLS]
		if t.Kind != "table" {
			def = strings.TrimSpace(str(t.Definition))
		}
		m[[2]string{map[bool]string{true: "table", false: "view"}[t.Kind == "table"], t.Name}] = def
		for _, c := range t.Columns {
			x := c.Type
			if !c.Nullable {
				x += " not null"
			}
			if c.Generated {
				x += " generated (" + str(c.Default) + ")"
			} else if c.Default != nil {
				x += " default " + *c.Default
			}
			if c.Identity {
				x += " identity"
			}
			m[[2]string{"column", t.Name + "." + c.Name}] = x
		}
		for _, x := range t.Indexes {
			m[[2]string{"index", x.Name}] = x.Def
		}
		for _, x := range t.Constraints {
			m[[2]string{"constraint", t.Name + "." + x.Name}] = x.Def
		}
		for _, x := range t.Triggers {
			m[[2]string{"trigger", t.Name + "." + x.Name}] = x.Def
		}
		for _, x := range t.Policies {
			r := slices.Clone(x.Roles)
			sort.Strings(r)
			m[[2]string{"policy", t.Name + "." + x.Name}] = strings.TrimSpace(fmt.Sprintf("%s %s %s\nusing: %s\ncheck: %s", x.Permissive, x.Cmd, strings.Join(r, ", "), str(x.Using), str(x.Check)))
		}
	}
	for _, f := range d.Functions {
		m[[2]string{"function", f.Name + "(" + f.Identity + ")"}] = str(f.Def)
	}
	for _, e := range d.Enums {
		m[[2]string{"enum", e.Name}] = strings.Join(e.Values, ", ")
	}
	return m
}

func diffDocs(here, there *schemaDoc) []diffItem {
	a, b, out := flatten(here), flatten(there), []diffItem{}
	for k, v := range a {
		if w, ok := b[k]; !ok {
			out = append(out, diffItem{k[0], k[1], "added", v, ""})
		} else if v != w {
			out = append(out, diffItem{k[0], k[1], "changed", v, w})
		}
	}
	for k, w := range b {
		if _, ok := a[k]; !ok {
			out = append(out, diffItem{k[0], k[1], "removed", "", w})
		}
	}
	// If the table itself is missing, listing its columns, indexes and policies is just noise
	whole := map[string]string{}
	for _, x := range out {
		if (x.Kind == "table" || x.Kind == "view") && x.Change != "changed" {
			whole[x.Name] = x.Change
		}
	}
	out = slices.DeleteFunc(out, func(x diffItem) bool {
		t, _, ok := strings.Cut(x.Name, ".")
		return ok && x.Kind != "function" && whole[t] == x.Change
	})
	order := []string{"table", "view", "column", "constraint", "index", "policy", "trigger", "function", "enum"}
	slices.SortFunc(out, func(x, y diffItem) int {
		if c := slices.Index(order, x.Kind) - slices.Index(order, y.Kind); c != 0 {
			return c
		}
		return strings.Compare(x.Name, y.Name)
	})
	return out
}

type migrationRow struct {
	Name     string    `json:"name"`
	SQL      string    `json:"sql"`
	At       time.Time `json:"applied_at"`
	checksum string
}

func (s *Server) migrationRows(ctx context.Context) ([]migrationRow, error) {
	rows, err := s.db.Sys.Query(ctx, "select name, sql, applied_at, checksum from basehive.migrations order by applied_at, name")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []migrationRow{}
	for rows.Next() {
		var m migrationRow
		if err := rows.Scan(&m.Name, &m.SQL, &m.At, &m.checksum); err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

func (s *Server) diffWith(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
	x := s.hub.slot(r.PathValue("other"))
	// The hub is asked again for the permission in the other project: p is a copy narrowed to this one but still carries the project list
	if x == nil || x == s.slot || p.in(x.meta.Load().ID) == nil {
		return nil, errNoProject
	}
	o, leave, err := s.hub.enter(ctx, x)
	if err != nil {
		return nil, err
	}
	defer leave()
	here, err := s.schemaDoc(ctx)
	if err != nil {
		return nil, err
	}
	there, err := o.schemaDoc(ctx)
	if err != nil {
		return nil, err
	}
	a, err := s.migrationRows(ctx)
	if err != nil {
		return nil, err
	}
	b, err := o.migrationRows(ctx)
	if err != nil {
		return nil, err
	}
	have := map[string]string{}
	for _, m := range b {
		have[m.Name] = m.checksum
	}
	pending, conflict := []migrationRow{}, []string{}
	for _, m := range a {
		if c, ok := have[m.Name]; !ok {
			pending = append(pending, m)
		} else if c != m.checksum {
			conflict = append(conflict, m.Name)
		}
	}
	mine, incoming := map[string]bool{}, []migrationRow{}
	for _, m := range a {
		mine[m.Name] = true
	}
	for _, m := range b {
		if !mine[m.Name] {
			incoming = append(incoming, m)
		}
	}
	// pending: here but not in the other project; incoming: there but not here
	return map[string]any{"items": diffDocs(here, there), "pending_migrations": pending, "incoming_migrations": incoming, "conflicts": conflict}, nil
}
