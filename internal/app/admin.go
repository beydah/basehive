package app

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/beydah/basehive/internal/rest"
)

//go:embed advisor.sql
var advisorSQL string

//go:embed admin-schema.sql
var adminSchemaSQL string

//go:embed guide.md
var guideMD string

type httpError struct {
	status        int
	code, message string
}

func (e *httpError) Error() string { return e.message }

func adminFail(w http.ResponseWriter, err error) {
	var he *httpError
	var ae *authError
	var se *storageError
	var re *rest.APIError
	var pe *pgconn.PgError
	switch {
	case errors.As(err, &he):
	case errors.As(err, &ae):
		he = &httpError{ae.status, ae.code, ae.msg}
	case errors.As(err, &se):
		he = &httpError{se.status, se.code, se.message}
	case errors.As(err, &re):
		he = &httpError{re.Status, re.Code, re.Message}
	case errors.Is(err, errNotFound), errors.Is(err, pgx.ErrNoRows):
		he = &httpError{404, "not_found", "Record not found"}
	case errors.As(err, &pe):
		writeJSON(w, 400, map[string]any{"code": pe.Code, "message": pe.Message, "detail": pe.Detail, "hint": pe.Hint, "position": pe.Position, "where": tail(pe.Where, 300)})
		return
	case errors.Is(err, context.DeadlineExceeded):
		he = &httpError{504, "timeout", "Timed out"}
	default:
		slog.Error("management API", "error", err)
		he = &httpError{500, "internal", "Unexpected error"}
	}
	writeJSON(w, he.status, map[string]string{"code": he.code, "message": he.message})
}

// limitKey treats an IPv6 /64 block as one address.
func limitKey(a netip.Addr) string {
	if a.Is6() {
		p, _ := a.Prefix(64)
		return p.String()
	}
	return a.String()
}

// visitorKey is the address of whoever sends a request, as the limits count it.
func visitorKey(ctx context.Context) string { return limitKey(clientFrom(ctx).IP) }

type adminFn func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error)

func body[T any](w http.ResponseWriter, r *http.Request, max int64) (T, error) {
	var v T
	if err := readJSON(w, r, max, &v); err != nil {
		return v, &httpError{400, "bad_json", "The request body is not valid JSON"}
	}
	return v, nil
}

func principalFrom(r *http.Request) (*principal, error) {
	p, _ := r.Context().Value(principalKey).(*principal)
	if p == nil {
		return nil, errors.New("missing id")
	}
	return p, nil
}

func adminHandler(scope string, who func(*http.Request) (*principal, error), fn adminFn) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		p, err := who(r)
		if err == nil && !p.can(scope) {
			err = &httpError{403, "missing_scope", "This action needs the \"" + scope + "\" permission"}
		}
		var out any
		if err == nil {
			out, err = fn(r.Context(), p, r, w)
		}
		if err != nil {
			adminFail(w, err)
			return
		}
		if out != nil {
			writeJSON(w, 200, out)
		}
	}
}

// adminRoutes is the part of the management API that belongs to a project: /admin/v1/projects/<ref>/... The hub resolves the caller and passes it in the context.
func (s *Server) adminRoutes() http.Handler {
	m := http.NewServeMux()
	h := func(pattern, scope string, fn adminFn) { m.HandleFunc(pattern, adminHandler(scope, principalFrom, fn)) }
	m.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		adminFail(w, &httpError{404, "not_found", "There is no such address; GET /admin/v1/guide lists them all"})
	})
	h("GET /overview", "read", s.overview)
	h("GET /schema", "read", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		schema := r.URL.Query().Get("schema")
		if schema == "" {
			schema = "public"
		}
		if schema == "basehive" || strings.HasPrefix(schema, "pg_") { // internal tables are left out
			return nil, errNotFound
		}
		return s.schemaRaw(ctx, schema)
	})
	h("POST /sql", "read", s.runSQL)
	h("GET /migrations", "read", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		return s.rowsJSON(ctx, "select name, checksum, sql, applied_by, applied_at, ms from basehive.migrations order by applied_at desc limit 500")
	})
	h("POST /migrations", "schema", s.migrateUser)

	// Data: the rest and storage endpoints, run in the panel as the service identity that bypasses row level security, or as the user picked with "X-Basehive-As"
	proxy := func(prefix, scope string, next http.HandlerFunc) {
		m.HandleFunc(prefix+"/", func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Cache-Control", "no-store")
			p, err := principalFrom(r)
			need := scope
			if err == nil && scope == "data" && (r.Method == "GET" || r.Method == "HEAD") && p.can("read") && r.Header.Get("X-Basehive-As") == "" {
				need = "read"
			}
			if err == nil && !p.can(need) {
				err = &httpError{403, "missing_scope", "This action needs the \"" + need + "\" permission"}
			}
			id := Identity{Role: "service_role", Claims: serviceClaims}
			if err == nil {
				if as := r.Header.Get("X-Basehive-As"); as != "" {
					id, err = s.impersonate(r.Context(), as)
				}
			}
			if err != nil {
				adminFail(w, err)
				return
			}
			r2, u := r.WithContext(context.WithValue(r.Context(), identityKey, id)), r.URL
			rec := &recorder{ResponseWriter: w}
			next(rec, r2)
			if r.Method != "GET" && r.Method != "HEAD" && !(scope == "storage" && strings.Contains(u.Path, "/object/list/")) {
				var fail error
				if rec.status >= 400 {
					fail = errors.New("error")
				}
				s.audit(r.Context(), p.Name, map[string]string{"data": "data.", "storage": "file."}[scope]+strings.ToLower(r.Method), strings.TrimPrefix(u.Path, "/"), map[string]string{"as": r.Header.Get("X-Basehive-As")}, fail)
			}
		})
	}
	inner := http.NewServeMux()
	inner.HandleFunc("/rest/v1/{table}", s.restHandler)
	inner.HandleFunc("/rest/v1/rpc/{fn}", s.restHandler)
	proxy("/rest/v1", "data", inner.ServeHTTP)
	proxy("/storage/v1", "storage", s.storageHandler)

	// Users
	h("GET /users", "users", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		q := r.URL.Query()
		page, _ := strconv.Atoi(q.Get("page"))
		per, _ := strconv.Atoi(q.Get("per_page"))
		if per == 0 {
			per = 50
		}
		us, total, err := s.listUsers(ctx, q.Get("q"), page, per)
		return map[string]any{"users": us, "total": total}, err
	})
	h("POST /users", "users", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		in, err := body[userPatch](w, r, 256<<10)
		if err != nil {
			return nil, err
		}
		if in.EmailConfirm == nil { // an account opened by an administrator counts as confirmed
			t := true
			in.EmailConfirm = &t
		}
		u, err := s.createUser(ctx, in)
		if isUnique(err) {
			err = &httpError{409, "email_exists", "A user with this email already exists"}
		}
		s.audit(ctx, p.Name, "user.create", deref(in.Email), nil, err)
		return u, err
	})
	h("PATCH /users/{id}", "users", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		in, err := body[userPatch](w, r, 256<<10)
		if err != nil {
			return nil, err
		}
		u, err := s.updateUser(ctx, r.PathValue("id"), in)
		if isUnique(err) {
			err = &httpError{409, "email_exists", "A user with this email already exists"}
		}
		s.audit(ctx, p.Name, "user.update", r.PathValue("id"), map[string]bool{"password": in.Password != nil, "blocked": in.BanDuration != nil}, err)
		return u, err
	})
	h("DELETE /users/{id}", "users", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		email, err := s.deleteUser(ctx, r.PathValue("id"))
		s.audit(ctx, p.Name, "user.delete", r.PathValue("id")+" "+email, nil, err)
		return map[string]bool{"ok": err == nil}, err
	})
	h("POST /users/invite", "users", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		in, err := body[struct {
			Email string
			Data  json.RawMessage
		}](w, r, 256<<10)
		if err != nil {
			return nil, err
		}
		u, err := s.invite(ctx, in.Email, "", in.Data)
		s.audit(ctx, p.Name, "user.invite", in.Email, nil, err)
		return u, err
	})
	h("POST /users/{id}/signout", "users", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		if !isUUID(r.PathValue("id")) {
			return nil, errNotFound
		}
		err := s.killSessions(ctx, r.PathValue("id"), "", "")
		s.audit(ctx, p.Name, "user.sign_out", r.PathValue("id"), nil, err)
		return map[string]bool{"ok": err == nil}, err
	})

	h("DELETE /users/{id}/factors/{factor}", "users", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		err := s.removeFactor(ctx, r.PathValue("id"), r.PathValue("factor"))
		s.audit(ctx, p.Name, "user.factor_remove", r.PathValue("id"), nil, err)
		return map[string]bool{"ok": err == nil}, err
	})

	// API keys
	s.keyRoutes(h)

	// Policy templates, realtime, extensions
	h("POST /policies", "schema", s.addPolicy)
	h("DELETE /policies/{table}/{name}", "schema", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		q := "drop policy " + rest.Ident(r.PathValue("name")) + " on public." + rest.Ident(r.PathValue("table"))
		_, err := s.db.Admin.Exec(ctx, q)
		s.audit(ctx, p.Name, "policy.delete", r.PathValue("table")+"."+r.PathValue("name"), nil, err)
		return map[string]any{"ok": err == nil, "sql": q}, err
	})
	h("POST /rls", "schema", s.tableSwitch("rls", func(t string, on bool) string {
		return "alter table " + t + map[bool]string{true: " enable", false: " disable"}[on] + " row level security"
	}))
	h("POST /realtime", "schema", s.tableSwitch("realtime", func(t string, on bool) string {
		return "alter publication supabase_realtime" + map[bool]string{true: " add", false: " drop"}[on] + " table " + t
	}))
	h("GET /extensions", "read", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		return s.rowsJSON(ctx, `select a.name, a.default_version, a.installed_version, a.comment, coalesce(v.trusted, false) as can_toggle from pg_available_extensions a
			left join pg_available_extension_versions v on v.name = a.name and v.version = a.default_version where a.installed_version is not null or v.trusted order by a.installed_version is null, a.name`)
	})
	h("POST /extensions", "schema", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		in, err := body[struct {
			Name    string
			Enabled bool
		}](w, r, 4<<10)
		if err != nil {
			return nil, err
		}
		q := "create extension if not exists " + rest.Ident(in.Name) + " schema extensions"
		if !in.Enabled {
			q = "drop extension " + rest.Ident(in.Name)
		}
		_, err = s.db.Admin.Exec(ctx, q)
		s.audit(ctx, p.Name, map[bool]string{true: "extension.enable", false: "extension.disable"}[in.Enabled], in.Name, nil, err)
		return map[string]bool{"ok": err == nil}, err
	})

	// Advisor
	h("GET /advisor", "read", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		return s.rowsJSON(ctx, advisorSQL)
	})
	h("GET /slow", "read", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		return s.rowsJSON(ctx, `select left(s.query, 2000) as query, s.calls, round(s.mean_exec_time::numeric, 1) as mean_ms, round(s.total_exec_time::numeric) as total_ms, s.rows, r.rolname as role
			from extensions.pg_stat_statements s join pg_roles r on r.oid = s.userid join pg_database d on d.oid = s.dbid
			where d.datname = current_database() and r.rolname not in ('postgres', 'basehive_system') and r.rolname !~ '^p_.*_system$' and s.query !~* '^\s*(begin|commit|rollback|set|select set_config|deallocate|discard)' order by s.total_exec_time desc limit 50`)
	})
	h("POST /advisor/index", "read", s.indexAdvice)

	// Backups
	h("GET /backups", "read", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		return s.hub.rowsJSON(ctx, "select id, kind, status, bytes, sha256, error, started_at, finished_at, offsite_at, offsite_error from backups where project_id = $1 order by started_at desc limit 200", s.project().ID)
	})
	h("POST /backups", "backup", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		id, err := s.hub.Backup(ctx, s.slot, "manual")
		s.audit(ctx, p.Name, "backup.create", id, nil, err)
		var he *httpError
		if err != nil && !errors.As(err, &he) {
			err = &httpError{500, "backup_failed", "Backup failed: " + tail(err.Error(), 300)}
		}
		return map[string]string{"id": id, "status": "ok"}, err
	})
	h("DELETE /backups/{id}", "settings", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		id := r.PathValue("id")
		if !backupID.MatchString(id) {
			return nil, errNotFound
		}
		if p.Kind == "agent" {
			return nil, &httpError{403, "human_only", "Only a person can delete a backup, from the panel"}
		}
		t, err := s.hub.db.Exec(ctx, "delete from backups where project_id = $1 and id = $2 and status <> 'running'", s.project().ID, id)
		if err == nil && t.RowsAffected() == 0 {
			return nil, errNotFound
		}
		if err == nil {
			err = os.RemoveAll(s.hub.backupDir(s.project(), id))
		}
		s.audit(ctx, p.Name, "backup.delete", id, nil, err)
		return map[string]bool{"ok": err == nil}, err
	})
	h("GET /backups/{id}/{file}", "backup", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		id, f := r.PathValue("id"), r.PathValue("file")
		if !backupID.MatchString(id) || f != "basehive.dump" && f != "storage.tar.gz" && f != "backup.tar" {
			return nil, errNotFound
		}
		if !p.can("users") || !p.can("keys") { // the dump also contains password hashes
			return nil, &httpError{403, "missing_scope", "Downloading a backup also needs the users and keys permissions"}
		}
		if !p.mayReview() { // and the memory of agents
			var used bool
			if err := s.db.Sys.QueryRow(ctx, "select exists (select from basehive.memories) or exists (select from basehive.memories_forgotten)").Scan(&used); err != nil {
				return nil, err
			}
			if used {
				return nil, &httpError{403, "missing_scope", "This project holds memories of agents. Downloading a backup also needs the permission to review them."}
			}
		}
		if f == "backup.tar" {
			return nil, s.sendBackup(ctx, p, w, id)
		}
		fp, err := os.Open(filepath.Join(s.hub.backupDir(s.project(), id), f))
		if err != nil {
			return nil, errNotFound
		}
		defer fp.Close()
		s.audit(ctx, p.Name, "backup.download", id+"/"+f, nil, nil)
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Content-Disposition", `attachment; filename="`+s.project().Ref+"-"+id+"-"+f+`"`)
		http.ServeContent(w, r, "", time.Time{}, fp)
		return nil, nil
	})

	h("GET /audit", "read", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		before, _ := strconv.ParseInt(r.URL.Query().Get("before"), 10, 64)
		return s.hub.rowsJSON(ctx, "select id, at, actor, ip, action, target, detail, ok from audit where project_id = $2 and ($1 = 0 or id < $1) order by id desc limit 100", before, s.project().ID)
	})
	h("GET /logs", "read", s.logs)
	h("GET /usage", "read", s.usageSeries)
	h("GET /types", "read", s.typescript)
	h("GET /diff/{other}", "read", s.diffWith)
	h("GET /export/{table}", "read", s.exportTable)
	h("POST /rows/{table}", "data", s.changeRows)
	s.sessionRoutes(h)
	s.cronRoutes(h)
	s.signInRoutes(h)
	s.hookRoutes(h)
	s.aiRoutes(h)
	s.documentRoutes(h)
	s.memoryRoutes(h)
	s.queueRoutes(h)
	s.connectionRoutes(h)
	h("GET /openapi", "read", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		tables, funcs, err := s.reachable(ctx, "service_role")
		return openAPI(s.project().Name, s.cfg.URL, tables, funcs), err
	})

	// Saved queries
	h("GET /queries", "read", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		return s.rowsJSON(ctx, "select id, name, sql, updated_at from basehive.saved_queries order by name")
	})
	h("POST /queries", "schema", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		in, err := body[struct{ ID, Name, SQL string }](w, r, 1<<20)
		if err != nil {
			return nil, err
		}
		if in.ID == "" {
			in.ID = newUUID()
		}
		if in.Name = strings.TrimSpace(in.Name); in.Name == "" || !isUUID(in.ID) {
			return nil, &httpError{400, "name_required", "Give the query a name"}
		}
		_, err = s.db.Sys.Exec(ctx, "insert into basehive.saved_queries(id, name, sql) values ($1, $2, $3) on conflict (id) do update set name = excluded.name, sql = excluded.sql, updated_at = now()", in.ID, in.Name, in.SQL)
		return map[string]string{"id": in.ID}, err
	})
	h("DELETE /queries/{id}", "schema", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		if !isUUID(r.PathValue("id")) {
			return nil, errNotFound
		}
		_, err := s.db.Sys.Exec(ctx, "delete from basehive.saved_queries where id = $1", r.PathValue("id"))
		return map[string]bool{"ok": err == nil}, err
	})
	return m
}

const (
	identityKey  ctxKey = 2
	principalKey ctxKey = 3
)

// impersonate runs a request as someone else: anon or a user id.
func (s *Server) impersonate(ctx context.Context, as string) (Identity, error) {
	if as == "anon" {
		return Identity{Role: "anon", Claims: anonClaims}, nil
	}
	if !isUUID(as) {
		return Identity{}, &httpError{400, "bad_user", "X-Basehive-As must be anon or a user id"}
	}
	u, err := scanUser(s.db.Sys.QueryRow(ctx, "select "+userCols+" from auth.users where id = $1", as))
	if err != nil {
		return Identity{}, err
	}
	now, aal := time.Now(), "aal1"
	if u.secondStep() { // what the person sees after signing in completely
		aal = "aal2"
	}
	c, _ := json.Marshal(Claims{Iss: s.signer.iss, Sub: u.ID, Aud: "authenticated", Exp: now.Add(time.Minute).Unix(), Iat: now.Unix(), Email: u.Email, Phone: u.Phone,
		AppMeta: rawOr(u.AppMeta, "{}"), UserMeta: rawOr(u.UserMeta, "{}"), Role: "authenticated", AAL: aal, AMR: []amr{}, SessionID: "00000000-0000-4000-8000-000000000000"})
	return Identity{Role: "authenticated", Claims: string(c), Sub: u.ID}, nil
}

// rowsJSON returns the rows of a system query as a JSON array.
func (s *Server) rowsJSON(ctx context.Context, q string, args ...any) (json.RawMessage, error) {
	var raw json.RawMessage
	err := s.db.Sys.QueryRow(ctx, "select coalesce(json_agg(_x), '[]') from ("+strings.TrimRight(strings.TrimSpace(q), ";")+") _x", args...).Scan(&raw)
	return raw, err
}

func (s *Server) overview(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
	var db map[string]any
	s.freshStats(ctx)
	err := s.db.Sys.QueryRow(ctx, `select json_build_object('version', current_setting('server_version'), 'bytes', pg_database_size(current_database()),
		'connections', (select count(*) from pg_stat_activity where datname = current_database()),
		'cache_hit', (select round(100.0 * sum(blks_hit) / nullif(sum(blks_hit + blks_read), 0), 1) from pg_stat_database where datname = current_database()),
		'tables', (select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind in ('r', 'p')),
		'functions', (select count(*) from pg_proc p where p.pronamespace = 'public'::regnamespace and not exists (select 1 from pg_depend d where d.objid = p.oid and d.classid = 'pg_proc'::regclass and d.deptype = 'e')),
		'rows', (select coalesce(sum(coalesce(nullif(pg_stat_get_live_tuples(c.oid), 0), greatest(c.reltuples, 0)::bigint)), 0) from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind = 'r'),
		'users', (select count(*) from auth.users), 'sessions', (select count(*) from auth.sessions where revoked_at is null),
		'keys', (select count(*) from basehive.api_keys where revoked_at is null), 'jobs', (select count(*) from cron.job where active), 'webhooks', (select count(*) from basehive.webhooks where active),
		'last_migration', (select json_build_object('name', name, 'at', applied_at) from basehive.migrations order by applied_at desc limit 1))`).Scan(&db)
	if err != nil {
		return nil, err
	}
	var buckets, objects, size int64
	// Tables of the project: not with the system role
	err = s.db.Admin.QueryRow(ctx, "select (select count(*) from storage.buckets), count(*), coalesce(sum((metadata ->> 'size')::bigint), 0) from storage.objects").Scan(&buckets, &objects, &size)
	if err != nil {
		return nil, err
	}
	db["buckets"], db["objects"], db["object_bytes"] = buckets, objects, size
	last, err := s.hub.rowsJSON(ctx, "select id, status, finished_at as at, bytes from backups where project_id = $1 order by started_at desc limit 1", s.project().ID)
	if err != nil {
		return nil, err
	}
	conns, chans, _ := s.rt.counts()
	return map[string]any{"db": db, "last_backup": last, "realtime": map[string]any{"connections": conns, "channels": chans}, "hooks_pending": s.hooks.pending.Load(), "version": Version, "url": s.cfg.URL}, nil
}

// ---- SQL ----

type sqlColumn struct {
	Name string `json:"name"`
	Type string `json:"type"`
}
type sqlResult struct {
	Columns   []sqlColumn `json:"columns"`
	Rows      [][]*string `json:"rows"`
	Command   string      `json:"command"`
	Affected  int64       `json:"affected"`
	Truncated bool        `json:"truncated"`
}

const (
	sqlMaxRows  = 1000
	sqlMaxBytes = 8 << 20
)

// execSQL runs the text with the simple protocol (it may hold several statements); rows and bytes are limited.
func execSQL(ctx context.Context, c *pgx.Conn, q string) ([]sqlResult, error) {
	mrr := c.PgConn().Exec(ctx, q)
	out, size := []sqlResult{}, 0
	for mrr.NextResult() {
		rr := mrr.ResultReader()
		x := sqlResult{Columns: []sqlColumn{}, Rows: [][]*string{}}
		for _, f := range rr.FieldDescriptions() {
			t := strconv.Itoa(int(f.DataTypeOID))
			if d, ok := c.TypeMap().TypeForOID(f.DataTypeOID); ok {
				t = d.Name
			}
			x.Columns = append(x.Columns, sqlColumn{f.Name, t})
		}
		for rr.NextRow() {
			if len(x.Rows) >= sqlMaxRows || size > sqlMaxBytes {
				x.Truncated = true
				continue
			}
			vs := rr.Values()
			row := make([]*string, len(vs))
			for i, v := range vs {
				if v != nil {
					t := string(v)
					row[i] = &t
					size += len(v)
				}
			}
			x.Rows = append(x.Rows, row)
		}
		tag, err := rr.Close()
		if err != nil {
			mrr.Close()
			return nil, err
		}
		x.Command, x.Affected = strings.Fields(tag.String() + " -")[0], tag.RowsAffected()
		out = append(out, x)
	}
	return out, mrr.Close()
}

func (s *Server) runSQL(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
	in, err := body[struct {
		SQL     string
		Write   bool
		As      string
		Timeout int `json:"timeout_s"`
	}](w, r, 4<<20)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(in.SQL) == "" {
		return nil, &httpError{400, "empty", "There is no SQL to run"}
	}
	if (in.Write || in.As != "") && !p.can("schema") {
		return nil, &httpError{403, "missing_scope", "SQL that writes needs the \"schema\" permission"}
	}
	t := time.Duration(min(max(in.Timeout, 0), 600)) * time.Second
	if t == 0 {
		t = 30 * time.Second
	}
	ctx, cancel := context.WithTimeout(ctx, t+5*time.Second)
	defer cancel()
	pl := s.db.Reader
	if in.Write || in.As != "" {
		pl = s.db.Admin
	}
	conn, err := pl.Acquire(ctx)
	if err != nil {
		return nil, err
	}
	defer conn.Release()
	if _, err := conn.Exec(ctx, "select set_config('statement_timeout', $1, false)", strconv.FormatInt(t.Milliseconds(), 10)); err != nil {
		return nil, err
	}
	start := time.Now()
	var res []sqlResult
	if in.As != "" {
		var id Identity
		if id, err = s.impersonate(ctx, in.As); err != nil {
			return nil, err
		}
		if _, err = conn.Exec(ctx, "begin"); err != nil {
			return nil, err
		}
		if _, err = conn.Exec(ctx, "select set_config('role', $1, true), set_config('request.jwt.claims', $2, true)", id.Role, id.Claims); err != nil {
			return nil, err
		}
		if res, err = execSQL(ctx, conn.Conn(), in.SQL); err == nil && in.Write {
			_, err = conn.Exec(ctx, "commit")
		}
	} else {
		res, err = execSQL(ctx, conn.Conn(), in.SQL)
	}
	if in.Write && err == nil && slices.ContainsFunc(res, func(x sqlResult) bool { return isDDL(x.Command) }) {
		conn.Release() // the refresh needs a connection of the same small pool
		s.reloadSchema(ctx)
	}
	if in.Write || in.As != "" {
		s.audit(ctx, p.Name, "sql", "", map[string]any{"sql": clipText(in.SQL, 1000), "as": in.As}, err)
	}
	if err != nil {
		return nil, err
	}
	return map[string]any{"results": res, "ms": time.Since(start).Milliseconds(), "read_only": !in.Write}, nil
}

func isDDL(cmd string) bool {
	return cmd == "CREATE" || cmd == "ALTER" || cmd == "DROP" || cmd == "GRANT" || cmd == "REVOKE" || cmd == "DO" || cmd == "COMMIT"
}

// reloadSchema refreshes the schema before the response returns: an agent that creates a table must be able to use it in its next call.
func (s *Server) reloadSchema(ctx context.Context) {
	if err := s.db.Reload(ctx); err != nil {
		slog.Error("schema refresh failed", "error", err)
	}
}

func clipText(s string, n int) string {
	r := []rune(s)
	if len(r) > n {
		return string(r[:n]) + "…"
	}
	return s
}

// migrateUser applies a named migration in one transaction; the same name and content never run twice.
func (s *Server) migrateUser(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
	in, err := body[struct{ Name, SQL string }](w, r, 16<<20)
	if err != nil {
		return nil, err
	}
	in.Name = strings.TrimSpace(in.Name)
	if in.Name == "" || len(in.Name) > 200 || strings.TrimSpace(in.SQL) == "" {
		return nil, &httpError{400, "name_required", "A migration needs a name and SQL"}
	}
	sum := b64.EncodeToString(hashToken(in.SQL))
	ctx, cancel := context.WithTimeout(ctx, 10*time.Minute)
	defer cancel()
	conn, err := s.db.Admin.Acquire(ctx)
	if err != nil {
		return nil, err
	}
	defer conn.Release()
	start, status := time.Now(), "applied"
	err = func() error {
		if _, err := conn.Exec(ctx, "begin; set local statement_timeout = '10min'; select pg_advisory_xact_lock(727275)"); err != nil {
			return err
		}
		var old string
		err := conn.QueryRow(ctx, "select checksum from basehive.migrations where name = $1", in.Name).Scan(&old)
		if err == nil {
			if old == sum {
				status = "already_applied"
				return nil
			}
			return &httpError{409, "checksum_mismatch", "A migration with this name and different content was already applied; use a new name"}
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		if _, err := conn.Conn().PgConn().Exec(ctx, in.SQL).ReadAll(); err != nil {
			return err
		}
		if conn.Conn().PgConn().TxStatus() != 'T' {
			return &httpError{400, "transaction_control", "A migration cannot contain begin/commit; it already runs in one transaction"}
		}
		if _, err := conn.Exec(ctx, "reset role; insert into basehive.migrations(name, checksum, sql, applied_by, ms) values ("+quote(in.Name)+", "+quote(sum)+", "+quote(in.SQL)+", "+quote(p.Name)+", "+strconv.FormatInt(time.Since(start).Milliseconds(), 10)+")"); err != nil {
			return err
		}
		_, err = conn.Exec(ctx, "commit")
		return err
	}()
	conn.Release() // the refresh needs a connection of the same small pool
	if status == "applied" {
		s.reloadSchema(ctx)
		s.audit(ctx, p.Name, "migration.apply", in.Name, nil, err)
	}
	if err != nil {
		return nil, err
	}
	return map[string]any{"status": status, "name": in.Name, "ms": time.Since(start).Milliseconds()}, nil
}

// quote returns a string literal; standard_conforming_strings is on, so doubling the quotes is enough.
func quote(s string) string {
	return "'" + strings.ReplaceAll(strings.ReplaceAll(s, "\x00", ""), "'", "''") + "'"
}

func (s *Server) publicTable(name string) (*rest.Table, error) {
	t := s.db.Cache().Table("public", name)
	if t == nil {
		return nil, &httpError{404, "table_not_found", "Table not found: " + name}
	}
	return t, nil
}

func (s *Server) tableSwitch(label string, build func(string, bool) string) adminFn {
	return func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		in, err := body[struct {
			Table   string
			Enabled bool
		}](w, r, 4<<10)
		if err != nil {
			return nil, err
		}
		t, err := s.publicTable(in.Table)
		if err != nil {
			return nil, err
		}
		q := build(t.SQL(), in.Enabled)
		if _, err = s.db.Admin.Exec(ctx, q); err == nil {
			s.reloadSchema(ctx)
		}
		s.audit(ctx, p.Name, label+map[bool]string{true: ".enable", false: ".disable"}[in.Enabled], in.Table, nil, err)
		return map[string]any{"ok": err == nil, "sql": q}, err
	}
}

// addPolicy turns a policy template into visible SQL; with dry it only returns the SQL.
func (s *Server) addPolicy(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
	in, err := body[struct {
		Table, Preset, Column, Value string
		Dry                          bool
	}](w, r, 8<<10)
	if err != nil {
		return nil, err
	}
	t, err := s.publicTable(in.Table)
	if err != nil {
		return nil, err
	}
	col := func() (string, error) {
		c := t.Col(in.Column)
		if c == nil {
			return "", &httpError{400, "column_required", "Pick a column of the table for this template"}
		}
		if c.Type != "uuid" {
			return "", &httpError{400, "column_type", "The user column must be of type uuid"}
		}
		return rest.Ident(in.Column) + " = (select auth.uid())", nil
	}
	mk := func(name, rest_ string) string {
		return "create policy " + rest.Ident(name) + " on " + t.SQL() + " " + rest_ + ";"
	}
	var q []string
	switch in.Preset {
	case "own_rows":
		c, err := col()
		if err != nil {
			return nil, err
		}
		q = append(q, mk("own rows", "for all to authenticated using ("+c+") with check ("+c+")"))
	case "read_all_write_own":
		c, err := col()
		if err != nil {
			return nil, err
		}
		q = append(q, mk("signed-in users read", "for select to authenticated using (true)"), mk("insert own rows", "for insert to authenticated with check ("+c+")"),
			mk("update own rows", "for update to authenticated using ("+c+") with check ("+c+")"), mk("delete own rows", "for delete to authenticated using ("+c+")"))
	case "authenticated_read":
		q = append(q, mk("signed-in users read", "for select to authenticated using (true)"))
	case "authenticated_all":
		q = append(q, mk("signed-in users read and write", "for all to authenticated using (true) with check (true)"))
	case "public_read":
		q = append(q, mk("anyone can read", "for select to anon, authenticated using (true)"))
	case "public_insert": // for example a contact form; visitors have no write access to tables otherwise
		q = append(q, "grant insert on "+t.SQL()+" to anon;", mk("anyone can add rows", "for insert to anon, authenticated with check (true)"))
	case "app_role":
		if in.Value == "" {
			return nil, &httpError{400, "value_required", "Give the app role for this template (app_metadata.role)"}
		}
		c := "(select auth.jwt()) -> 'app_metadata' ->> 'role' = " + quote(in.Value)
		q = append(q, mk(clipText(in.Value, 40)+" role reads and writes", "for all to authenticated using ("+c+") with check ("+c+")"))
	default:
		return nil, &httpError{400, "unknown_preset", "Template: own_rows, read_all_write_own, authenticated_read, authenticated_all, public_read, public_insert, app_role"}
	}
	q = append([]string{"alter table " + t.SQL() + " enable row level security;"}, q...)
	if strings.Contains(strings.Join(q, " "), "auth.uid()") {
		if t.PK == nil || t.PK[0] != in.Column {
			q = append(q, "create index if not exists "+rest.Ident(clipText(t.Name+"_"+in.Column, 55)+"_idx")+" on "+t.SQL()+" ("+rest.Ident(in.Column)+");")
		}
	}
	sql := strings.Join(q, "\n")
	if in.Dry {
		return map[string]any{"sql": sql, "applied": false}, nil
	}
	conn, err := s.db.Admin.Acquire(ctx)
	if err != nil {
		return nil, err
	}
	defer conn.Release()
	_, err = conn.Conn().PgConn().Exec(ctx, sql).ReadAll()
	s.audit(ctx, p.Name, "policy.create", in.Table, map[string]string{"template": in.Preset}, err)
	return map[string]any{"sql": sql, "applied": err == nil}, err
}
