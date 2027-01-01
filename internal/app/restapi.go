package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5/pgconn"

	"github.com/beydah/basehive/internal/rest"
)

func restErr(w http.ResponseWriter, e *rest.APIError) { writeJSON(w, e.Status, e) }

// dbError maps a Postgres error to the status codes of PostgREST.
func dbError(err error, anon bool) *rest.APIError {
	var ae *rest.APIError
	if errors.As(err, &ae) {
		return ae
	}
	var pe *pgconn.PgError
	if !errors.As(err, &pe) {
		if errors.Is(err, context.DeadlineExceeded) {
			return rest.Errf(503, "PGRST003", "Timed out acquiring connection from connection pool")
		}
		if errors.Is(err, context.Canceled) {
			return rest.Errf(499, "PGRST000", "Request cancelled")
		}
		slog.Error("database", "error", err)
		return rest.Errf(503, "PGRST001", "Database connection error")
	}
	st := 400
	switch c := pe.Code; {
	case c == "42501":
		st = 403
		if anon {
			st = 401
		}
	case c == "23503", c == "23505":
		st = 409
	case c == "42P01", c == "42883":
		st = 404
	case c == "25006":
		st = 405
	case c == "57014":
		st = 504
	case strings.HasPrefix(c, "PT") && len(c) == 5:
		if n, err := strconv.Atoi(c[2:]); err == nil && n >= 400 && n < 600 {
			st = n
		}
	case strings.HasPrefix(c, "08"), strings.HasPrefix(c, "53"), c == "57P01":
		st = 503
	case strings.HasPrefix(c, "28"), strings.HasPrefix(c, "0L"), strings.HasPrefix(c, "0P"):
		st = 403
	case c == "42P17", strings.HasPrefix(c, "40"), strings.HasPrefix(c, "54"), strings.HasPrefix(c, "55"), strings.HasPrefix(c, "57"), strings.HasPrefix(c, "58"), strings.HasPrefix(c, "XX"):
		st = 500
	}
	e := rest.Errf(st, pe.Code, "%s", pe.Message)
	if pe.Detail != "" {
		e.Details = pe.Detail
	}
	if pe.Hint != "" {
		e.Hint = pe.Hint
	}
	return e
}

type prefer struct {
	ret, count, resolution string
	missingDef             bool
	maxAffected            int
}

func parsePrefer(h []string) prefer {
	p := prefer{maxAffected: -1}
	strict := false
	for _, x := range strings.Split(strings.Join(h, ","), ",") {
		k, v, _ := strings.Cut(strings.TrimSpace(x), "=")
		switch k {
		case "return":
			p.ret = v
		case "count":
			if v == "exact" || v == "planned" || v == "estimated" {
				p.count = v
			}
		case "resolution":
			if v == "merge-duplicates" || v == "ignore-duplicates" {
				p.resolution = v
			}
		case "missing":
			p.missingDef = v == "default"
		case "handling":
			strict = v == "strict"
		case "max-affected":
			if n, err := strconv.Atoi(v); err == nil && n >= 0 {
				p.maxAffected = n
			}
		}
	}
	if !strict {
		p.maxAffected = -1
	}
	return p
}

// profile is the schema of a request: db.schema("pgmq_public") reaches the queues, everything else is public.
func (s *Server) profile(r *http.Request) (string, *rest.APIError) {
	h := "Content-Profile"
	if r.Method == http.MethodGet || r.Method == http.MethodHead {
		h = "Accept-Profile"
	}
	switch v := r.Header.Get(h); v {
	case "", "public":
		return "public", nil
	case "pgmq_public":
		return v, nil
	default:
		return "", rest.Errf(406, "PGRST106", "Invalid schema: %s", v)
	}
}

func rangeHeader(r *http.Request) (from, to int) {
	from, to = -1, -1
	v := r.Header.Get("Range")
	if v == "" || r.Method != http.MethodGet && r.Method != http.MethodHead {
		return
	}
	a, b, ok := strings.Cut(strings.TrimPrefix(v, "items="), "-")
	if !ok {
		return
	}
	n, err := strconv.Atoi(a)
	if err != nil || n < 0 {
		return
	}
	from = n
	if m, err := strconv.Atoi(b); err == nil && m >= n {
		to = m
	}
	return
}

func (s *Server) restHandler(w http.ResponseWriter, r *http.Request) {
	id, e := s.requestIdentity(r)
	schema := ""
	if e == nil {
		schema, e = s.profile(r)
	}
	if e != nil {
		restErr(w, e)
		return
	}
	c := s.db.Cache()
	if c == nil {
		restErr(w, rest.Errf(503, "PGRST002", "Schema cache is not ready"))
		return
	}
	name, fn := r.PathValue("table"), r.PathValue("fn")
	pf := parsePrefer(r.Header.Values("Prefer"))
	head, get := r.Method == http.MethodHead, r.Method == http.MethodGet || r.Method == http.MethodHead
	o := rest.Opts{Count: pf.count, MaxRows: s.cfg.MaxRows, Resolution: pf.resolution, MissingDef: pf.missingDef, Return: pf.ret,
		Single: strings.Contains(r.Header.Get("Accept"), "application/vnd.pgrst.object")}
	o.RangeFrom, o.RangeTo = rangeHeader(r)
	if head && pf.count != "" { // only the count is wanted: no body is produced
		o.RangeFrom, o.RangeTo = 0, -1
		o.MaxRows = 0
	}
	var body []byte
	var err error
	if !get && r.Method != http.MethodDelete {
		if body, err = io.ReadAll(http.MaxBytesReader(w, r.Body, s.cfg.MaxBody)); err != nil {
			restErr(w, rest.Errf(413, "PGRST102", "Request body is too large"))
			return
		}
	}
	var st *rest.Stmt
	if fn != "" {
		st, e = s.rpc(c, r, schema, fn, body, o, get)
	} else {
		t := c.Table(schema, name)
		if t == nil {
			restErr(w, rest.Errf(404, "PGRST205", "Could not find the table '%s.%s' in the schema cache", schema, name))
			return
		}
		var q *rest.Query
		if q, e = rest.Parse(r.URL.Query(), nil); e == nil {
			switch r.Method {
			case http.MethodGet, http.MethodHead:
				if head && pf.count != "" {
					q.CountOnly()
				}
				st, e = c.Read(t, q, o)
			case http.MethodPost:
				st, e = c.Insert(t, q, o, body)
			case http.MethodPatch:
				st, e = c.Update(t, q, o, body)
			case http.MethodDelete:
				st, e = c.Delete(t, q, o)
			default:
				e = rest.Errf(405, "PGRST105", "Unsupported HTTP method: %s", r.Method)
			}
		}
	}
	if e != nil {
		restErr(w, e)
		return
	}
	// Writes that expect a single record or a limited number of rows are rolled back if the condition fails
	single := o.Single && !st.Scalar
	check := func(res *result) error {
		n, _ := strconv.Atoi(res.Rows)
		if single && n != 1 && (get || fn != "" || pf.ret == "representation") {
			er := rest.Errf(406, "PGRST116", "Cannot coerce the result to a single JSON object")
			er.Details = fmt.Sprintf("The result contains %d rows", n)
			return er
		}
		if pf.maxAffected >= 0 && n > pf.maxAffected {
			er := rest.Errf(400, "PGRST124", "Query result exceeds max-affected preference constraint")
			er.Details = fmt.Sprintf("The query affects %d rows", n)
			return er
		}
		return nil
	}
	var verify func(*result) error
	if st.Write && (single || pf.maxAffected >= 0) {
		verify = check
	}
	res, err := s.db.Exec(r.Context(), id, st, r.Method, r.URL.Path, verify)
	if err == nil && verify == nil {
		err = check(res)
	}
	if err != nil {
		restErr(w, dbError(err, id.Role == "anon"))
		return
	}
	s.writeRest(w, r, res, st, pf, o, fn != "", single)
}

func (s *Server) writeRest(w http.ResponseWriter, r *http.Request, res *result, st *rest.Stmt, pf prefer, o rest.Opts, rpc, single bool) {
	h, rows := w.Header(), 0
	rows, _ = strconv.Atoi(res.Rows)
	total, terr := strconv.Atoi(res.Total)
	status := 200
	get := r.Method == http.MethodGet || r.Method == http.MethodHead
	{
		rng, tot := "*", "*"
		switch {
		case !get && !rpc && r.Method != http.MethodPatch: // POST and DELETE do not report a range
		case st.Scalar || st.Void:
			rng = "0-0"
		case rows > 0:
			rng = fmt.Sprintf("%d-%d", st.Offset, st.Offset+rows-1)
		}
		if terr == nil {
			tot = res.Total
			if get && rows == 0 && st.Offset > 0 && st.Offset >= total {
				h.Set("Content-Range", "*/"+tot)
				e := rest.Errf(416, "PGRST103", "Requested range not satisfiable")
				e.Details = fmt.Sprintf("An offset of %d was requested, but there are only %d rows.", st.Offset, total)
				restErr(w, e)
				return
			}
			if get && rows < total && r.Method == http.MethodGet {
				status = 206
			}
		}
		h.Set("Content-Range", rng+"/"+tot)
	}
	var applied []string
	if pf.ret != "" {
		applied = append(applied, "return="+pf.ret)
	}
	if pf.count != "" {
		applied = append(applied, "count="+pf.count)
	}
	if pf.resolution != "" {
		applied = append(applied, "resolution="+pf.resolution)
	}
	if len(applied) > 0 {
		h.Set("Preference-Applied", strings.Join(applied, ", "))
	}
	if !get && !rpc {
		if r.Method == http.MethodPost {
			status = 201
		}
		if pf.ret != "representation" {
			if status == 200 {
				status = 204
			}
			w.WriteHeader(status)
			return
		}
	}
	if st.Void {
		w.WriteHeader(204)
		return
	}
	body := res.Body
	ct := "application/json; charset=utf-8"
	if single || st.Scalar && len(body) > 1 && body[0] == '[' && rpc && st.RowResult {
		if single {
			ct = "application/vnd.pgrst.object+json; charset=utf-8"
		}
		if rows == 0 {
			body = []byte("null")
		} else {
			body = body[1 : len(body)-1]
		}
	}
	h.Set("Content-Type", ct)
	h.Set("Content-Length", strconv.Itoa(len(body)))
	w.WriteHeader(status)
	if r.Method != http.MethodHead {
		w.Write(body)
	}
}

func (s *Server) rpc(c *rest.Cache, r *http.Request, schema, fn string, body []byte, o rest.Opts, get bool) (*rest.Stmt, *rest.APIError) {
	given := map[string]bool{}
	var args []byte
	vals := r.URL.Query()
	if get {
		names := map[string]string{}
		for _, f := range c.Overloads(schema, fn) {
			for _, a := range f.Args {
				names[a.Name] = a.Type
			}
		}
		m := map[string]any{}
		for k := range vals {
			if t, ok := names[k]; ok && k != "" {
				given[k] = true
				m[k] = vals.Get(k)
				if (t == "json" || t == "jsonb") && json.Valid([]byte(vals.Get(k))) {
					m[k] = json.RawMessage(vals.Get(k))
				}
			}
		}
		args, _ = json.Marshal(m)
	} else {
		if len(strings.TrimSpace(string(body))) == 0 {
			body = []byte("{}")
		}
		var m map[string]json.RawMessage
		if json.Unmarshal(body, &m) != nil {
			return nil, rest.Errf(400, "PGRST102", "Empty or invalid json")
		}
		for k := range m {
			given[k] = true
		}
		args = body
	}
	f, e := c.Pick(schema, fn, given)
	if e != nil {
		return nil, e
	}
	skip := map[string]bool{}
	if get {
		skip = given
	}
	q, e := rest.Parse(vals, skip)
	if e != nil {
		return nil, e
	}
	return c.Call(f, q, o, args, given, get)
}
