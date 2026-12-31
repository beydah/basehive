package app

import (
	"context"
	"net/http"
	"slices"
	"strconv"
	"time"
)

// exportTable streams a table as CSV or JSON; rows never pile up in memory.
func (s *Server) exportTable(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
	name, format := r.PathValue("table"), r.URL.Query().Get("format")
	t, err := s.publicTable(name)
	if err != nil {
		return nil, err
	}
	q := "copy (select * from " + t.SQL() + ") to stdout with (format csv, header true)"
	ct, ext := "text/csv; charset=utf-8", "csv"
	switch format {
	case "", "csv":
	case "excel": // Excel in many European locales expects semicolons and a BOM
		q = "copy (select * from " + t.SQL() + ") to stdout with (format csv, header true, delimiter ';')"
	case "json":
		q, ct, ext = "copy (select row_to_json(_x) from "+t.SQL()+" _x) to stdout with (format csv, quote e'\\x01', delimiter e'\\x02')", "application/x-ndjson; charset=utf-8", "ndjson"
	default:
		return nil, &httpError{400, "bad_format", "The format must be csv, excel or json"}
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Minute)
	defer cancel()
	c, err := s.db.Reader.Acquire(ctx)
	if err != nil {
		return nil, err
	}
	defer c.Release()
	if _, err := c.Exec(ctx, "select set_config('statement_timeout', '600000', false)"); err != nil {
		return nil, err
	}
	s.audit(ctx, p.Name, "data.export", name, map[string]string{"format": ext}, nil)
	w.Header().Set("Content-Type", ct)
	w.Header().Set("Content-Disposition", `attachment; filename="`+s.project().Ref+"-"+slugify(name)+"-"+time.Now().Format("060102")+"."+ext+`"`)
	if format == "excel" {
		w.Write([]byte("\xef\xbb\xbf"))
	}
	if _, err := c.Conn().PgConn().CopyTo(ctx, w, q); err != nil {
		panic(http.ErrAbortHandler) // the response has started: cut the connection so that half a file is not taken for a complete one
	}
	return nil, nil
}

// sessionRoutes covers database connections, locks and maintenance.
func (s *Server) sessionRoutes(h func(pattern, scope string, fn adminFn)) {
	h("GET /activity", "schema", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		return s.rowsJSON(ctx, `select a.pid, regexp_replace(a.usename, '^p_.*_', '') as role, a.state, a.wait_event_type as wait, left(a.query, 1000) as query, a.query_start, a.xact_start, extract(epoch from now() - a.query_start)::int as seconds,
			extract(epoch from now() - a.xact_start)::int as xact_seconds, pg_blocking_pids(a.pid) as blocked_by from pg_stat_activity a
			where a.datname = current_database() and a.backend_type = 'client backend' and a.pid <> pg_backend_pid() and not (a.state = 'idle' and a.query ~* '^\s*listen') order by a.state = 'active' desc, a.query_start`)
	})
	h("POST /activity/{pid}/{action}", "schema", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		pid, err := strconv.Atoi(r.PathValue("pid"))
		fn := map[string]string{"cancel": "pg_cancel_backend", "terminate": "pg_terminate_backend"}[r.PathValue("action")]
		if err != nil || fn == "" {
			return nil, errNotFound
		}
		var ok *bool // only connections to this database
		err = s.db.Sys.QueryRow(ctx, "select (select "+fn+"(pid) from pg_stat_activity where pid = $1 and datname = current_database() and backend_type = 'client backend')", pid).Scan(&ok)
		s.audit(ctx, p.Name, "session."+r.PathValue("action"), r.PathValue("pid"), nil, err)
		if err == nil && ok == nil {
			return nil, errNotFound
		}
		return map[string]any{"ok": ok}, err
	})
	h("POST /maintain", "schema", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		in, err := body[struct{ Table, Action string }](w, r, 4<<10)
		if err != nil {
			return nil, err
		}
		if !slices.Contains([]string{"vacuum", "analyze"}, in.Action) {
			return nil, &httpError{400, "bad_action", "The action must be vacuum or analyze"}
		}
		t, err := s.publicTable(in.Table)
		if err != nil {
			return nil, err
		}
		q := map[string]string{"vacuum": "vacuum (analyze) ", "analyze": "analyze "}[in.Action] + t.SQL()
		ctx, cancel := context.WithTimeout(ctx, 10*time.Minute)
		defer cancel()
		_, err = s.db.Admin.Exec(ctx, q)
		s.audit(ctx, p.Name, "maintenance."+in.Action, in.Table, nil, err)
		return map[string]bool{"ok": err == nil}, err
	})
}
