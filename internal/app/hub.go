package app

import (
	"context"
	"embed"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"golang.org/x/crypto/bcrypt"
)

//go:embed control/*.sql
var controlFS embed.FS

// Hub is the management layer: projects, team, sessions, access, backup scheduler. Every project has its own Server;
// it opens on the first request and closes when idle (sleep). Project data never lives in the database of the hub.
type Hub struct {
	cfg                            *Config
	db                             *pgxpool.Pool // basehive_control
	mu                             sync.RWMutex
	byRef                          map[string]*slot
	provision                      sync.Mutex // creating, copying and deleting projects happen one after the other
	reg                            sync.Mutex // new project record (limit check)
	agents                         agentRing
	access                         atomic.Pointer[Access]
	loadingAccess, loadingProjects sync.Mutex
	jobs                           jobBook
	cron                           cronBook
	backup                         backupState
	offsiteBusy                    sync.Mutex
	offsiteWake                    chan struct{}
	updates                        updateBook
	night                          atomic.Pointer[night]
	nightWake, connectionWake      chan struct{}
	connecting                     sync.Map      // id of a connected app -> *sync.Mutex
	setup                          atomic.Bool   // there is no administrator yet
	again                          chan struct{} // the process should start again, with a new address
	certificate                    atomic.Pointer[Certificate]
	stats                          stats
	hashSlots                      chan struct{}
	apiSlots                       chan struct{} // data requests running at the same time across all projects
	rtQueued                       atomic.Int64  // realtime bytes waiting to be sent across all projects
	dummyHash                      []byte
	limAdmin                       *Limiter
	limInvite                      *Limiter
	codeGate                       sync.Mutex
	started                        time.Time
	ctx                            context.Context
	inner                          *http.ServeMux // internal calls of the MCP tools
}

var projectRef = regexp.MustCompile(`^[a-z][a-z0-9-]{0,28}[a-z0-9]$`)

type ProjectSettings struct {
	Origins    []string    `json:"origins,omitempty"`  // sites that may reach the data API from a browser; empty: any
	MaxRows    int         `json:"max_rows,omitempty"` // most rows per request; 0: server setting
	MaxUpload  int         `json:"max_upload_mb,omitempty"`
	Color      string      `json:"color,omitempty"`
	Automation *bool       `json:"automation,omitempty"` // scheduled jobs and webhooks; empty: on
	Access     *AccessRule `json:"access,omitempty"`     // empty: the API setting of the server
}

type Project struct {
	ID         string          `json:"id"`
	Ref        string          `json:"ref"`
	Name       string          `json:"name"`
	Status     string          `json:"status"`
	Production bool            `json:"production"`
	ParentID   *string         `json:"-"`
	Parent     *string         `json:"parent"`
	Settings   ProjectSettings `json:"settings"`
	Error      *string         `json:"error"`
	CreatedBy  string          `json:"created_by"`
	CreatedAt  time.Time       `json:"created_at"`
	TrashedAt  *time.Time      `json:"trashed_at"`
	Database   string          `json:"-"`
	RolePrefix string          `json:"-"`
	Dir        string          `json:"-"`
	KeyID      string          `json:"-"`
}

func (p *Project) automation() bool { return p.Settings.Automation == nil || *p.Settings.Automation }

// slot is the runtime state of a project. meta is an immutable copy: a new one replaces it when settings change.
type slot struct {
	meta    atomic.Pointer[Project]
	mu      sync.Mutex
	srv     *Server
	n       int           // requests in flight
	last    time.Time     // end of the last request
	busy    chan struct{} // set while an exclusive operation runs (copy, pause, delete); closed when it ends
	opening chan struct{} // set while the project wakes up; closed when it is open or failed
	ready   bool          // roles were synced once in this process
	usage   usage
	log     requestLog
	limits  *limits
}

func (h *Hub) projectConfig(p *Project) *Config {
	c := *h.cfg
	c.Secret = hex.EncodeToString(derive(h.cfg.Master, "project:"+p.KeyID))
	c.Database, c.RolePrefix = p.Database, p.RolePrefix
	c.URL, c.DataDir = h.cfg.URL+"/p/"+p.Ref, filepath.Join(h.cfg.DataDir, p.Dir)
	c.Origins = p.Settings.Origins
	if p.Settings.MaxRows > 0 {
		c.MaxRows = min(p.Settings.MaxRows, 10000)
	}
	if p.Settings.MaxUpload > 0 {
		c.MaxUpload = min(int64(p.Settings.MaxUpload)<<20, h.cfg.MaxUpload)
	}
	return &c
}

func (h *Hub) slot(ref string) *slot { h.mu.RLock(); defer h.mu.RUnlock(); return h.byRef[ref] }

func (h *Hub) slots() []*slot {
	h.mu.RLock()
	defer h.mu.RUnlock()
	out := make([]*slot, 0, len(h.byRef))
	for _, x := range h.byRef {
		out = append(out, x)
	}
	return out
}

func (h *Hub) slotByID(id string) *slot {
	for _, x := range h.slots() {
		if x.meta.Load().ID == id {
			return x
		}
	}
	return nil
}

const projectCols = `p.id::text, p.ref, p.name, p.status, p.production, p.parent_id::text, (select q.ref from projects q where q.id = p.parent_id), p.settings, p.error, p.created_by, p.created_at, p.trashed_at, p.database, p.role_prefix, p.dir, p.key_id::text`

func scanProject(r pgx.Row) (*Project, error) {
	p := &Project{}
	var set []byte
	if err := r.Scan(&p.ID, &p.Ref, &p.Name, &p.Status, &p.Production, &p.ParentID, &p.Parent, &set, &p.Error, &p.CreatedBy, &p.CreatedAt, &p.TrashedAt, &p.Database, &p.RolePrefix, &p.Dir, &p.KeyID); err != nil {
		return nil, err
	}
	if err := json.Unmarshal(set, &p.Settings); err != nil {
		return nil, err
	}
	if a := p.Settings.Access; a != nil {
		if err := a.compile(); err != nil {
			return nil, err
		}
	}
	return p, nil
}

// loadProjects reads the project list into memory; open projects are left alone.
func (h *Hub) loadProjects(ctx context.Context) error {
	h.loadingProjects.Lock()
	defer h.loadingProjects.Unlock()
	ctx, stop := settled(ctx)
	defer stop()
	rows, err := h.db.Query(ctx, "select "+projectCols+" from projects p")
	if err != nil {
		return err
	}
	ps, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (*Project, error) { return scanProject(r) })
	if err != nil {
		return err
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	old := map[string]*slot{}
	for _, x := range h.byRef {
		old[x.meta.Load().ID] = x
	}
	m := map[string]*slot{}
	for _, p := range ps {
		x := old[p.ID]
		if x == nil {
			x = &slot{last: time.Now(), limits: newLimits()}
		}
		x.meta.Store(p)
		m[p.Ref] = x
	}
	h.byRef = m
	return nil
}

var (
	errNoProject = &httpError{404, "project_not_found", "This project does not exist or you do not have access"}
	errBusy      = &httpError{503, "project_busy", "The project is being copied or restarted; try again in a few seconds"}
)

// enter puts a project to use (waking it up if needed). The returned leave must be called.
func (h *Hub) enter(ctx context.Context, x *slot) (*Server, func(), error) {
	t, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	for {
		x.mu.Lock()
		w := x.busy
		if w == nil {
			w = x.opening
		}
		if w != nil {
			x.mu.Unlock()
			select {
			case <-w:
				continue
			case <-t.Done():
				return nil, nil, errBusy
			}
		}
		p := x.meta.Load()
		if p.Status != "active" {
			x.mu.Unlock()
			return nil, nil, &httpError{503, "project_" + p.Status, map[string]string{"paused": "The project is paused; it can be started again from the panel", "trashed": "The project is in the trash", "creating": "The project is being set up", "failed": "The project failed to open; the panel shows the reason"}[p.Status]}
		}
		if x.srv == nil {
			// Opened without the lock: whoever only looks at the project, such as the project list, does not wait for it
			start, done := time.Now(), make(chan struct{})
			x.opening = done
			x.mu.Unlock()
			srv, err := h.openProject(x, p)
			x.mu.Lock()
			x.opening = nil
			close(done)
			if err != nil {
				x.mu.Unlock()
				slog.Error("project failed to open", "project", p.Ref, "error", err)
				return nil, nil, &httpError{503, "project_unavailable", "The project database cannot be reached right now"}
			}
			x.srv = srv
			slog.Info("project woke up", "project", p.Ref, "ms", time.Since(start).Milliseconds())
		}
		x.n++
		srv := x.srv
		x.mu.Unlock()
		var once sync.Once
		return srv, func() {
			once.Do(func() { x.mu.Lock(); x.n--; x.last = time.Now(); x.mu.Unlock() })
		}, nil
	}
}

func (h *Hub) openProject(x *slot, p *Project) (*Server, error) {
	ctx, cancel := context.WithTimeout(h.ctx, openTimeout)
	defer cancel()
	if !x.ready {
		if err := h.syncRoles(ctx, p); err != nil {
			return nil, err
		}
		x.ready = true
	}
	return openServer(ctx, h, x, p)
}

// exclusive closes the project and runs fn; requests that arrive meanwhile wait. Copying needs a source database without connections.
func (h *Hub) exclusive(ctx context.Context, x *slot, fn func() error) error {
	x.mu.Lock()
	for x.opening != nil {
		w := x.opening
		x.mu.Unlock()
		<-w
		x.mu.Lock()
	}
	if x.busy != nil {
		x.mu.Unlock()
		return errBusy
	}
	x.busy = make(chan struct{})
	x.mu.Unlock()
	defer func() { x.mu.Lock(); close(x.busy); x.busy = nil; x.last = time.Now(); x.mu.Unlock() }()
	for end := time.Now().Add(15 * time.Second); ; time.Sleep(15 * time.Millisecond) { // let running requests finish
		x.mu.Lock()
		n, srv := x.n, x.srv
		if n == 0 || time.Now().After(end) || ctx.Err() != nil {
			x.srv = nil
			x.mu.Unlock()
			if srv != nil {
				srv.close()
			}
			break
		}
		x.mu.Unlock()
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	return fn()
}

// sleepLoop closes unused projects so that connections and the schema cache do not hold memory.
func (h *Hub) sleepLoop(ctx context.Context) {
	for t := time.NewTicker(30 * time.Second); ; {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		for _, x := range h.slots() {
			x.limits.forget()
			x.mu.Lock()
			srv := x.srv
			if srv == nil || x.busy != nil || x.n > 0 || time.Since(x.last) < h.cfg.IdleAfter || srv.awake() {
				x.mu.Unlock()
				continue
			}
			x.srv = nil
			x.mu.Unlock()
			srv.close()
			slog.Info("project went to sleep", "project", x.meta.Load().Ref)
		}
	}
}

// NewHub connects to the control database, registers the projects and starts the background work.
func NewHub(ctx context.Context, cfg *Config) (*Hub, http.Handler, error) {
	db, err := pool(ctx, cfg.hubDSN(), 6, 2*time.Minute, false)
	if err != nil {
		return nil, nil, err
	}
	h := &Hub{cfg: cfg, db: db, ctx: ctx, byRef: map[string]*slot{}, hashSlots: make(chan struct{}, 2), apiSlots: make(chan struct{}, 48), started: time.Now(),
		limAdmin: NewLimiter(5, 15*time.Minute), limInvite: NewLimiter(20, 15*time.Minute), backup: backupState{make(chan struct{}, 1)}, offsiteWake: make(chan struct{}, 1), nightWake: make(chan struct{}, 1), connectionWake: make(chan struct{}, 1), again: make(chan struct{}, 1)}
	if err := waitDB(ctx, db); err != nil {
		return nil, nil, err
	}
	if err := migrate(ctx, db, controlFS, "control/*.sql", "system_migrations"); err != nil {
		return nil, nil, err
	}
	if h.dummyHash, err = bcrypt.GenerateFromPassword([]byte(randToken(16)), 11); err != nil {
		return nil, nil, err
	}
	// Interrupted setups: if the process ended, nobody is working on them any more
	if _, err := db.Exec(ctx, "update projects set status = 'failed', error = 'Setup was interrupted (the server restarted). Delete it and try again.' where status = 'creating'; update backups set status = 'fail', error = 'interrupted', finished_at = now() where status = 'running'"); err != nil {
		return nil, nil, err
	}
	for _, f := range []func(context.Context) error{h.loadAddress, h.openSetup, h.endOldRootSessions, h.loadProjects, h.agents.loadFrom(db), h.loadAccess, h.loadNight, h.openUpdates} {
		if err := f(ctx); err != nil {
			return nil, nil, err
		}
	}
	go h.sleepLoop(ctx)
	go h.backupLoop(ctx)
	go h.offsiteLoop(ctx)
	go h.housekeeping(ctx)
	go h.cronLoop(ctx)
	go h.updateLoop(ctx)
	go h.connectionLoop(ctx)
	go h.warmUp(ctx)
	return h, h.routes(), nil
}

// endOldRootSessions signs the root administrator out everywhere after the name or the password in .env was changed.
func (h *Hub) endOldRootSessions(ctx context.Context) error {
	mark := derive(h.cfg.Secret, "root:"+h.cfg.RootUser+"\x00"+h.cfg.RootPassword)
	_, err := h.db.Exec(ctx, `with old as (select value from secrets where key = 'root_login'),
		gone as (delete from sessions where member_id is null and exists (select 1 from old where value <> $1))
		insert into secrets(key, value) values ('root_login', $1) on conflict (key) do update set value = excluded.value`, mark)
	return err
}

// warmUp opens every project once: system migrations are applied, scheduled jobs and pending webhooks are read.
func (h *Hub) warmUp(ctx context.Context) {
	for _, x := range h.slots() {
		if ctx.Err() != nil {
			return
		}
		if x.meta.Load().Status == "active" {
			if _, leave, err := h.enter(ctx, x); err == nil {
				leave()
			}
		}
	}
}

func waitDB(ctx context.Context, p *pgxpool.Pool) error {
	for i := 0; ; i++ {
		t, cancel := context.WithTimeout(ctx, 5*time.Second)
		err := p.Ping(t)
		cancel()
		if err == nil {
			return nil
		}
		if i > 40 || ctx.Err() != nil {
			return fmt.Errorf("could not connect to the database: %w", hideDSN(err))
		}
		time.Sleep(1500 * time.Millisecond)
	}
}

// close shuts down all projects (graceful shutdown).
func (h *Hub) Close() {
	var wg sync.WaitGroup
	for _, x := range h.slots() {
		x.mu.Lock()
		srv := x.srv
		x.srv = nil
		x.mu.Unlock()
		if srv != nil {
			wg.Go(srv.close)
		}
	}
	wg.Wait()
}

func (h *Hub) health(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	defer cancel()
	if err := h.db.Ping(ctx); err != nil {
		writeJSON(w, 503, map[string]string{"status": "fail"})
		return
	}
	writeJSON(w, 200, map[string]string{"status": "pass", "version": Version})
}

func (h *Hub) housekeeping(ctx context.Context) {
	t := time.NewTicker(time.Minute)
	defer t.Stop()
	for i := 0; ; i++ {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		h.agents.flush(ctx, h.db)
		h.flushUsage(ctx)
		h.jobs.sweep()
		h.endLateUpdates(ctx)
		if i%60 != 0 {
			continue
		}
		for _, q := range []string{
			"delete from sessions where expires_at < now()",
			"update members set invite_hash = null, invite_expires = null where invite_expires < now()",
			"delete from audit where at < now() - interval '365 days'",
			"delete from usage_hourly where hour < now() - interval '90 days'",
		} {
			if _, err := h.db.Exec(ctx, q); err != nil && ctx.Err() == nil {
				slog.Warn("cleanup", "error", err)
			}
		}
		h.purgeTrash(ctx)
	}
}

func (h *Hub) auditAs(ctx context.Context, p *Project, actor, action, target string, detail any, failure error) {
	var d, id, ref *string
	if detail != nil {
		b, _ := json.Marshal(detail)
		x := string(b)
		d = &x
	}
	if p != nil {
		id, ref = &p.ID, &p.Ref
	}
	if _, err := h.db.Exec(context.WithoutCancel(ctx), "insert into audit(project_id, project_ref, actor, ip, action, target, detail, ok) values ($1, $2, $3, nullif($4, 'invalid IP'), $5, nullif($6, ''), $7::jsonb, $8)",
		id, ref, actor, clientFrom(ctx).IP.String(), action, target, d, failure == nil); err != nil {
		slog.Error("activity log could not be written", "error", err)
	}
}

func (h *Hub) rowsJSON(ctx context.Context, q string, args ...any) (json.RawMessage, error) {
	var raw json.RawMessage
	err := h.db.QueryRow(ctx, "select coalesce(json_agg(_x), '[]') from ("+q+") _x", args...).Scan(&raw)
	return raw, err
}

// ---- routing ----

func (h *Hub) routes() http.Handler {
	m := http.NewServeMux()
	m.HandleFunc("/p/{ref}/", h.projectAPI)
	h.adminRoutes(m)
	h.mcpRoutes(m)
	panelRoutes(m)
	h.inner = m
	return h.middleware(m)
}

func splitProject(path string) (ref, rest string, ok bool) {
	s, found := strings.CutPrefix(path, "/p/")
	if !found {
		return "", "", false
	}
	ref, rest, _ = strings.Cut(s, "/")
	return ref, "/" + rest, true
}

// projectAPI is the data address used by apps: /p/<ref>/rest/v1/...
func (h *Hub) projectAPI(w http.ResponseWriter, r *http.Request) {
	ref, _, _ := splitProject(r.URL.Path)
	x := h.slot(ref)
	if x == nil { // denied and cors live in the middleware; only known projects get here
		writeJSON(w, 404, map[string]string{"code": "project_not_found", "message": "No such project"})
		return
	}
	srv, leave, err := h.enter(r.Context(), x)
	if err != nil {
		w.Header().Set("Retry-After", "5")
		adminFail(w, err)
		return
	}
	defer leave()
	r2 := stripPath(r, "/p/"+ref)
	if r2.URL.Path == "/realtime/v1/websocket" {
		leave() // a connection left open must not hold up a copy or a pause; it closes when the server does
	}
	srv.api.ServeHTTP(w, r2)
}

// stripPath removes a prefix and keeps the escaped path (such as %2F in file names).
func stripPath(r *http.Request, prefix string) *http.Request {
	r2 := r.WithContext(r.Context())
	u := *r.URL
	u.Path = strings.TrimPrefix(u.Path, prefix)
	u.RawPath = strings.TrimPrefix(u.RawPath, prefix)
	r2.URL = &u
	return r2
}
