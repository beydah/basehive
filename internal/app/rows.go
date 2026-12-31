package app

import (
	"context"
	"encoding/json"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/beydah/basehive/internal/rest"
)

// Batch row changes: used by the table editor of the panel and by file imports. Everything is one transaction: all or nothing.
// Values are converted to the type of the column with jsonb_populate_record; no value ever enters the SQL text.

type rowChange struct {
	Op  string // insert, update, delete
	Key json.RawMessage
	Old json.RawMessage // the old values that were read: the update stops if the row changed in the meantime
	Set json.RawMessage // a record or a list of records for insert
}

func jsonKeys(raw json.RawMessage) ([]string, error) {
	var m map[string]json.RawMessage
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil, &httpError{400, "bad_json", "Could not read the changes"}
	}
	ks := make([]string, 0, len(m))
	for k := range m {
		ks = append(ks, k)
	}
	slices.Sort(ks)
	return ks, nil
}

func (s *Server) changeRows(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
	in, err := body[struct {
		Changes []rowChange
		Columns []string // bulk insert only
		Upsert  bool
		Skip    bool // bulk insert: leave rows with an existing key as they are
	}](w, r, 40<<20)
	if err != nil {
		return nil, err
	}
	name := r.PathValue("table")
	t, err := s.publicTable(name)
	if err != nil {
		return nil, err
	}
	if len(in.Changes) == 0 || len(in.Changes) > 5000 {
		return nil, &httpError{400, "bad_changes", "Send between 1 and 5000 changes at a time"}
	}
	tn, cols := t.SQL(), map[string]bool{}
	for _, c := range t.Columns {
		cols[c.Name] = true
	}
	check := func(ks []string) error {
		for _, k := range ks {
			if !cols[k] {
				return &httpError{400, "unknown_column", "There is no such column: " + clipText(k, 80)}
			}
		}
		return nil
	}
	list := func(ks []string, f func(string) string, sep string) string {
		out := make([]string, len(ks))
		for i, k := range ks {
			out[i] = f(rest.Ident(k))
		}
		return strings.Join(out, sep)
	}
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	out, count := []json.RawMessage{}, map[string]int64{}
	err = pgx.BeginFunc(ctx, s.db.Admin, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "select set_config('statement_timeout', '120000', true)"); err != nil {
			return err
		}
		for i, c := range in.Changes {
			if c.Op == "insert" {
				ks, many := in.Columns, len(c.Set) > 0 && c.Set[0] == '['
				if !many {
					if ks, err = jsonKeys(c.Set); err != nil {
						return err
					}
				}
				if err := check(ks); err != nil {
					return err
				}
				id := func(x string) string { return x }
				q := "insert into " + tn + " default values"
				args := []any{}
				if len(ks) > 0 {
					fn := map[bool]string{true: "jsonb_populate_recordset", false: "jsonb_populate_record"}[many]
					q = "insert into " + tn + " (" + list(ks, id, ", ") + ") overriding system value select " + list(ks, id, ", ") + " from " + fn + "(null::" + tn + ", $1)"
					args = append(args, string(c.Set))
				} else if many {
					return &httpError{400, "bad_changes", "The columns to write were not given"}
				}
				if in.Upsert && len(t.PK) > 0 {
					rest := slices.DeleteFunc(slices.Clone(ks), func(k string) bool { return slices.Contains(t.PK, k) })
					q += " on conflict (" + list(t.PK, id, ", ") + ") do "
					if len(rest) == 0 {
						q += "nothing"
					} else {
						q += "update set " + list(rest, func(x string) string { return x + " = excluded." + x }, ", ")
					}
				}
				if in.Skip && !in.Upsert && many && len(t.PK) > 0 {
					q += " on conflict (" + list(t.PK, id, ", ") + ") do nothing"
				}
				if many {
					tag, err := tx.Exec(ctx, q, args...)
					if err != nil {
						return err
					}
					count["insert"] += tag.RowsAffected()
				} else {
					var row json.RawMessage
					if err := tx.QueryRow(ctx, "with _x as ("+q+" returning *) select to_jsonb(_x.*) from _x", args...).Scan(&row); err != nil {
						return err
					}
					out = append(out, row)
					count["insert"]++
				}
				// Numbers that came with the rows: the counter of the column goes on behind the highest one
				for _, k := range ks {
					if c := t.Col(k); c != nil && slices.Contains([]string{"bigint", "integer", "smallint"}, c.Type) {
						if _, err := tx.Exec(ctx, "select setval(x.s, greatest((select max("+rest.Ident(k)+")::bigint from "+tn+"), nextval(x.s))) from (select pg_get_serial_sequence($1, $2)::regclass as s) x where x.s is not null", tn, k); err != nil {
							return err
						}
					}
				}
				continue
			}
			if len(t.PK) == 0 {
				return &httpError{400, "no_primary_key", "Rows cannot be changed in a table without a primary key"}
			}
			key, err := jsonKeys(c.Key)
			if err != nil {
				return err
			}
			if pk := slices.Sorted(slices.Values(t.PK)); !slices.Equal(key, pk) {
				return &httpError{400, "bad_key", "The primary key of the row is missing"}
			}
			where := list(key, func(x string) string { return "_t." + x + " = _k." + x }, " and ")
			args := []any{string(c.Key)}
			var q string
			switch c.Op {
			case "delete":
				q = "delete from " + tn + " _t using jsonb_populate_record(null::" + tn + ", $1) _k where " + where
			case "update":
				set, err := jsonKeys(c.Set)
				if err != nil {
					return err
				}
				if err := check(set); err != nil {
					return err
				}
				if len(set) == 0 {
					continue
				}
				from := "jsonb_populate_record(null::" + tn + ", $1) _k, jsonb_populate_record(null::" + tn + ", $2) _n"
				args = append(args, string(c.Set))
				if len(c.Old) > 0 && string(c.Old) != "null" {
					old, err := jsonKeys(c.Old)
					if err != nil {
						return err
					}
					if err := check(old); err != nil {
						return err
					}
					from += ", jsonb_populate_record(null::" + tn + ", $3) _o"
					args = append(args, string(c.Old))
					where += " and " + list(old, func(x string) string { return "to_jsonb(_t." + x + ") is not distinct from to_jsonb(_o." + x + ")" }, " and ")
				}
				q = "update " + tn + " _t set " + list(set, func(x string) string { return x + " = _n." + x }, ", ") + " from " + from + " where " + where + " returning to_jsonb(_t.*)"
				var row json.RawMessage
				if err := tx.QueryRow(ctx, q, args...).Scan(&row); err == pgx.ErrNoRows {
					return &httpError{409, "row_changed", strconv.Itoa(i+1) + " in the batch was changed or deleted while you were editing. Nothing was saved; refresh the page and try again."}
				} else if err != nil {
					return err
				}
				out = append(out, row)
				count["update"]++
				continue
			default:
				return &httpError{400, "bad_op", "The operation must be insert, update or delete"}
			}
			tag, err := tx.Exec(ctx, q, args...)
			if err != nil {
				return err
			}
			count["delete"] += tag.RowsAffected()
		}
		return nil
	})
	s.audit(ctx, p.Name, "data.change", name, count, err)
	if err != nil {
		return nil, err
	}
	return map[string]any{"rows": out, "count": count}, nil
}
