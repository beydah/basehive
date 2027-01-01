package app

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

const adminBase = "/admin/v1"

// adminRoutes is the management above projects: sessions, team, projects, agent keys, server settings. Project paths go to the Server of that project.
func (h *Hub) adminRoutes(m *http.ServeMux) {
	on := func(pattern, scope string, fn adminFn) {
		method, path, _ := strings.Cut(pattern, " ")
		m.HandleFunc(method+" "+adminBase+path, adminHandler(scope, h.who, fn))
	}
	m.HandleFunc("POST "+adminBase+"/login", h.login)
	m.HandleFunc("POST "+adminBase+"/invite", h.acceptInvite)
	h.setupRoutes(m, on)
	m.HandleFunc(adminBase+"/", func(w http.ResponseWriter, r *http.Request) {
		adminFail(w, &httpError{404, "not_found", "There is no such address; GET /admin/v1/guide lists them all"})
	})
	m.HandleFunc(adminBase+"/projects/{ref}/{rest...}", h.projectAdmin)
	on("POST /logout", "", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		if p.hash != nil {
			if _, err := h.db.Exec(ctx, "delete from sessions where hash = $1", p.hash); err != nil {
				return nil, err
			}
		}
		http.SetCookie(w, &http.Cookie{Name: h.cookieName(r), Path: "/", MaxAge: -1, HttpOnly: true, Secure: https(r), SameSite: http.SameSiteStrictMode})
		return map[string]bool{"ok": true}, nil
	})
	on("GET /me", "", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		out := map[string]any{"name": p.Name, "kind": p.Kind, "email": p.Email, "admin": p.Admin, "scopes": append([]string{}, p.Scopes...), "url": h.cfg.URL, "version": Version, "max_projects": h.cfg.MaxProjects}
		if p.Kind != "agent" {
			on, err := h.secondFactorOn(ctx, p.MemberID)
			if err != nil {
				return nil, err
			}
			out["second_factor"] = on
			// Anybody on the internet sees the sign-in page; on a laptop or in a private network this is no news
			c := clientFrom(ctx)
			out["open_panel"] = h.access.Load().Panel.Mode == "all" && c.Via != viaDirect && !c.IP.IsPrivate()
			if l := h.newerReleases(); len(l) > 0 && slices.Contains(p.Scopes, "server") {
				out["update"] = l[0].Version
			}
		}
		if p.project != "" {
			if x := h.slotByID(p.project); x != nil {
				out["project"] = x.meta.Load().Ref
			}
		}
		return out, nil
	})
	on("GET /guide", "", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		w.Header().Set("Content-Type", "text/markdown; charset=utf-8")
		w.Write([]byte(h.guide()))
		return nil, nil
	})
	h.projectRoutes(on)
	h.memberRoutes(on)
	h.secondFactorRoutes(on)
	h.offsiteRoutes(on)
	h.updateRoutes(on)

	// Agent keys that work in every project (administrators only)
	on("GET /agents", "server", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		h.agents.flush(ctx, h.db)
		return h.rowsJSON(ctx, "select k.id, k.name, k.hint, k.scopes, (select ref from projects where id = k.project_id) as project, k.created_by, k.created_at, k.expires_at, k.revoked_at, k.last_used_at from agent_keys k order by k.revoked_at is not null, k.created_at desc limit 500")
	})
	on("POST /agents", "server", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		in, err := body[keyIn](w, r, 16<<10)
		if err != nil {
			return nil, err
		}
		var x *slot
		if in.Project != "" {
			if x = h.slot(in.Project); x == nil {
				return nil, errNoProject
			}
		}
		return h.createAgentKey(ctx, p, x, in)
	})
	on("DELETE /agents/{id}", "server", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		name, err := h.revokeAgentKey(ctx, "", r.PathValue("id"))
		h.auditAs(ctx, nil, p.Name, "key.revoke", name, nil, err)
		return map[string]bool{"ok": err == nil}, err
	})

	on("GET /audit", "server", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		before, _ := strconv.ParseInt(r.URL.Query().Get("before"), 10, 64)
		return h.rowsJSON(ctx, "select id, at, project_ref as project, actor, ip, action, target, detail, ok from audit where $1 = 0 or id < $1 order by id desc limit 100", before)
	})
	on("GET /server", "server", h.serverOverview)
	on("GET /settings", "server", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		c := clientFrom(ctx)
		return map[string]any{"access": h.access.Load(), "access_reset": h.cfg.AccessReset, "address": map[string]any{"url": h.cfg.URL, "domain": h.cfg.Domain, "fixed": h.cfg.AddressFixed}, "your_ip": c.IP.String(),
			"via": []string{"direct", "proxy", "external"}[c.Via], "url": h.cfg.URL, "max_rows": h.cfg.MaxRows, "max_upload_mb": h.cfg.MaxUpload >> 20,
			"backup_hour": h.night.Load().Hour, "timezone": h.night.Load().Zone, "backup_keep": h.cfg.BackupKeep, "max_projects": h.cfg.MaxProjects, "idle_minutes": int(h.cfg.IdleAfter.Minutes()), "trash_days": h.cfg.TrashDays}, nil
	})
	on("PUT /settings/access", "server", h.putAccess)
}

func (h *Hub) guide() string { return strings.ReplaceAll(guideMD, "{{URL}}", h.cfg.URL) }

func (h *Hub) loadAccess(ctx context.Context) error {
	h.loadingAccess.Lock()
	defer h.loadingAccess.Unlock()
	a := &Access{Panel: h.cfg.AccessFirst, API: h.cfg.AccessFirst}
	if h.cfg.AccessReset { // for an administrator locked out of the panel: BASEHIVE_ACCESS_RESET=1
		a = &Access{Panel: AccessRule{Mode: "all", IPs: []string{}}, API: AccessRule{Mode: "all", IPs: []string{}}}
		slog.Warn("BASEHIVE_ACCESS_RESET is on: access is open from anywhere")
	} else {
		var raw []byte
		err := h.db.QueryRow(ctx, "select value from settings where key = 'access'").Scan(&raw)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		if err == nil {
			if err := json.Unmarshal(raw, a); err != nil {
				return err
			}
		}
	}
	if err := errors.Join(a.Panel.compile(), a.API.compile()); err != nil {
		return err
	}
	h.access.Store(a)
	return nil
}

func (h *Hub) putAccess(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
	in, err := body[Access](w, r, 64<<10)
	if err != nil {
		return nil, err
	}
	for _, x := range []*AccessRule{&in.Panel, &in.API} {
		if x.IPs == nil {
			x.IPs = []string{}
		}
		if err := x.compile(); err != nil {
			return nil, &httpError{400, "invalid_access", err.Error()}
		}
	}
	c := clientFrom(ctx)
	if !in.Panel.Allows(c) && r.URL.Query().Get("force") != "1" {
		return nil, &httpError{409, "would_lock_out", "This setting would lock you (" + c.IP.String() + ") out of the panel. If you are sure, confirm and try again."}
	}
	ctx, stop := settled(ctx)
	defer stop()
	b, _ := json.Marshal(in)
	_, err = h.db.Exec(ctx, "insert into settings(key, value) values ('access', $1) on conflict (key) do update set value = excluded.value, updated_at = now()", b)
	h.auditAs(ctx, nil, p.Name, "settings.access", "", in, err)
	if err != nil {
		return nil, err
	}
	if err := h.loadAccess(ctx); err != nil {
		return nil, err
	}
	return h.access.Load(), nil
}

// projectAdmin forwards /admin/v1/projects/<ref>/... to the project; permissions are narrowed to the project here.
func (h *Hub) projectAdmin(w http.ResponseWriter, r *http.Request) {
	p, err := h.who(r)
	if err != nil {
		adminFail(w, err)
		return
	}
	x := h.slot(r.PathValue("ref"))
	if x == nil || p.in(x.meta.Load().ID) == nil {
		adminFail(w, errNoProject)
		return
	}
	h.serveProjectAdmin(w, r, p.in(x.meta.Load().ID), x, adminBase+"/projects/"+r.PathValue("ref"))
}

func (h *Hub) serveProjectAdmin(w http.ResponseWriter, r *http.Request, p *principal, x *slot, prefix string) {
	srv, leave, err := h.enter(r.Context(), x)
	if err != nil {
		adminFail(w, err)
		return
	}
	defer leave()
	r2 := stripPath(r, prefix)
	r2 = r2.WithContext(context.WithValue(r2.Context(), principalKey, p))
	if path := r2.URL.Path; strings.HasPrefix(path, "/rest/") || strings.HasPrefix(path, "/storage/") { // data requests made in the panel should show up in the log too
		start, rec := time.Now(), &recorder{ResponseWriter: w}
		defer func() {
			src := "panel"
			if p.Kind == "agent" {
				src = "agent"
			}
			x.record(r2, path, rec, time.Since(start), src)
		}()
		w = rec
	}
	srv.admin.ServeHTTP(w, r2)
}

func readInt(p string) int64 {
	b, _ := os.ReadFile(p)
	n, _ := strconv.ParseInt(strings.TrimSpace(string(b)), 10, 64)
	return n
}

func (h *Hub) serverOverview(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
	var db json.RawMessage
	if err := h.db.QueryRow(ctx, `select json_build_object('version', current_setting('server_version'), 'max_connections', current_setting('max_connections')::int,
		'connections', (select count(*) from pg_stat_activity where backend_type = 'client backend'), 'started_at', pg_postmaster_start_time(), 'shared_buffers', current_setting('shared_buffers'),
		'bytes', (select sum(pg_database_size(oid)) from pg_database where datallowconn or datname = 'basehive_template'))`).Scan(&db); err != nil {
		return nil, err
	}
	var ms runtime.MemStats
	runtime.ReadMemStats(&ms)
	n, e, avg := h.stats.hour()
	awake := []string{}
	for _, x := range h.slots() {
		x.mu.Lock()
		if x.srv != nil {
			awake = append(awake, x.meta.Load().Ref)
		}
		x.mu.Unlock()
	}
	slices.Sort(awake)
	return map[string]any{"db": db, "app": map[string]any{"version": Version, "uptime_s": int(time.Since(h.started).Seconds()), "heap_bytes": ms.HeapAlloc,
		"container_bytes": readInt("/sys/fs/cgroup/memory.current"), "container_limit": readInt("/sys/fs/cgroup/memory.max"), "goroutines": runtime.NumGoroutine(), "disk_free": diskFree(h.cfg.DataDir)},
		"requests": map[string]int64{"hour": n, "errors": e, "avg_ms": avg}, "awake": awake}, nil
}
