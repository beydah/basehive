package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/jackc/pgx/v5"
)

// ---- long-running jobs ----

// job is what the panel follows step by step (create, copy, restore, import). It lives in memory.
type job struct {
	mu   sync.Mutex
	ID   string
	Ref  string
	by   string
	Done bool
	Err  string
	Log  []jobLine
	end  time.Time
	fin  chan struct{}
}
type jobLine struct {
	At   time.Time `json:"at"`
	Text string    `json:"text"`
}

func (j *job) say(f string, a ...any) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if len(j.Log) < 500 {
		j.Log = append(j.Log, jobLine{time.Now(), fmt.Sprintf(f, a...)})
	}
}

func (j *job) view() map[string]any {
	j.mu.Lock()
	defer j.mu.Unlock()
	return map[string]any{"id": j.ID, "project": j.Ref, "done": j.Done, "error": j.Err, "log": slices.Clone(j.Log)}
}

type jobBook struct {
	mu sync.Mutex
	m  map[string]*job
}

func (b *jobBook) start(ref, by string) *job {
	j := &job{ID: newUUID(), Ref: ref, by: by, fin: make(chan struct{}), Log: []jobLine{}}
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.m == nil {
		b.m = map[string]*job{}
	}
	b.m[j.ID] = j
	return j
}

func (b *jobBook) get(id string) *job { b.mu.Lock(); defer b.mu.Unlock(); return b.m[id] }

func (b *jobBook) sweep() {
	b.mu.Lock()
	defer b.mu.Unlock()
	for id, j := range b.m {
		j.mu.Lock()
		old := j.Done && time.Since(j.end) > time.Hour
		j.mu.Unlock()
		if old {
			delete(b.m, id)
		}
	}
}

func (j *job) finish(err error) {
	j.mu.Lock()
	j.Done, j.end = true, time.Now()
	if err != nil {
		j.Err = publicError(err)
	}
	j.mu.Unlock()
	close(j.fin)
}

// publicError is a message that may be shown to the user: connection errors can carry a password and arrive here cleaned.
func publicError(err error) string {
	var he *httpError
	if errors.As(err, &he) {
		return he.message
	}
	return tail(err.Error(), 900)
}

// ---- creating projects ----

type projectIn struct {
	Name       string
	Ref        string
	Production bool
	Color      string
	Source     struct {
		Kind     string // empty | clone | backup | offsite | supabase
		Project  string // clone, backup: source project
		Data     *bool  // clone: with its data
		Backup   string // backup
		Dir      string // backup: folder of a backup without an owner (administrators only)
		Key      string // offsite: copy in the bucket (administrators only)
		Secret   string // offsite: BASEHIVE_SECRET of the server that made it; empty: this one
		Database string // supabase: connection string; never stored
		Schema   []string
	}
}

func (h *Hub) countActive(branch bool) int {
	n := 0
	for _, x := range h.slots() {
		if p := x.meta.Load(); p.Status != "trashed" && (p.ParentID != nil) == branch {
			n++
		}
	}
	return n
}

// Latin letters with accents, by the letter that stays. The last ones have no accent to strip, they are spelled out.
var accents = map[string]string{
	"a": "àáâãäåāăąǎǟǡǻȁȃȧḁạảấầẩẫậắằẳẵặ",
	"b": "ḃḅḇ",
	"c": "çćĉċčḉ",
	"d": "ďḋḍḏḑḓ",
	"e": "èéêëēĕėęěȅȇȩḕḗḙḛḝẹẻẽếềểễệ",
	"f": "ḟ",
	"g": "ĝğġģǧǵḡ",
	"h": "ĥȟḣḥḧḩḫẖ",
	"i": "ìíîïĩīĭįǐȉȋḭḯỉị",
	"j": "ĵǰ",
	"k": "ķǩḱḳḵ",
	"l": "ĺļľḷḹḻḽ",
	"m": "ḿṁṃ",
	"n": "ñńņňǹṅṇṉṋ",
	"o": "òóôõöōŏőơǒǫǭȍȏȫȭȯȱṍṏṑṓọỏốồổỗộớờởỡợ",
	"p": "ṕṗ",
	"r": "ŕŗřȑȓṙṛṝṟ",
	"s": "śŝşšșṡṣṥṧṩ",
	"t": "ţťțṫṭṯṱẗ",
	"u": "ùúûüũūŭůűųưǔǖǘǚǜȕȗṳṵṷṹṻụủứừửữự",
	"v": "ṽṿ",
	"w": "ŵẁẃẅẇẉẘ",
	"x": "ẋẍ",
	"y": "ýÿŷȳẏẙỳỵỷỹ",
	"z": "źżžẑẓẕ",
}

var unaccent = sync.OnceValue(func() *strings.Replacer {
	pairs := []string{"ı", "i", "ß", "ss", "ø", "o", "ł", "l", "đ", "d", "æ", "ae", "œ", "oe", "þ", "th", "ð", "d"}
	for to, from := range accents {
		for _, c := range from {
			pairs = append(pairs, string(c), to)
		}
	}
	return strings.NewReplacer(pairs...)
})

// foldName lowers the text and strips accents: "Crème" becomes "creme".
func foldName(s string) string {
	return unaccent().Replace(strings.Map(func(r rune) rune {
		if unicode.Is(unicode.Mn, r) { // an accent written as a character of its own
			return -1
		}
		return r
	}, strings.ToLower(s)))
}

func slugify(s string) string {
	var b strings.Builder
	for _, c := range foldName(s) {
		if c >= 'a' && c <= 'z' || c >= '0' && c <= '9' && b.Len() > 0 {
			b.WriteRune(c)
		} else if b.Len() > 0 && !strings.HasSuffix(b.String(), "-") {
			b.WriteByte('-')
		}
	}
	return strings.Trim(b.String()[:min(b.Len(), 30)], "-")
}

// createProject adds the record and does the setup in the background.
func (h *Hub) createProject(ctx context.Context, p *principal, in projectIn) (*Project, *job, error) {
	name, err := labelOf(in.Name, 80)
	if err != nil {
		return nil, nil, err
	}
	if in.Ref == "" {
		in.Ref = slugify(name)
	}
	if in.Ref == "stats" { // GET /projects/stats has another meaning
		return nil, nil, &httpError{409, "ref_taken", "This address is reserved; pick another one"}
	}
	if !projectRef.MatchString(in.Ref) || strings.Contains(in.Ref, "--") {
		return nil, nil, &httpError{400, "bad_ref", "The address must start with a lowercase letter and may contain only letters, digits and hyphens (2-30 characters)"}
	}
	id := newUUID()
	np := &Project{ID: id, KeyID: id, Ref: in.Ref, Name: name, Status: "creating", Production: in.Production, CreatedBy: p.Name, Database: dbName(in.Ref, id), RolePrefix: dbName(in.Ref, id), Dir: "projects/" + id}
	np.Settings.Color = clipText(in.Color, 20)
	var src *slot
	var run func(ctx context.Context, j *job) error
	switch in.Source.Kind {
	case "", "empty":
		run = func(ctx context.Context, j *job) error {
			j.say("Creating the database from the template")
			return h.createDatabase(ctx, np, templateDB)
		}
	case "clone", "backup":
		if in.Source.Kind == "backup" && in.Source.Dir != "" {
			if !p.Admin {
				return nil, nil, &httpError{403, "missing_scope", "Only an administrator can open a backup without an owner"}
			}
			l, err := h.orphanBackups(ctx)
			if err != nil {
				return nil, nil, err
			}
			if !slices.ContainsFunc(l, func(o orphan) bool { return o.Dir == in.Source.Dir && o.Backup == in.Source.Backup }) {
				return nil, nil, errNotFound
			}
			off := false
			np.Settings.Automation, np.Production = &off, false
			dir := filepath.Join(h.cfg.DataDir, in.Source.Dir, "backups", in.Source.Backup)
			run = func(ctx context.Context, j *job) error { return h.restoreInto(ctx, dir, np, j) }
			break
		}
		if src = h.slot(in.Source.Project); src == nil || p.in(src.meta.Load().ID) == nil {
			return nil, nil, errNoProject
		}
		if q := p.in(src.meta.Load().ID); !q.can("backup") || !q.can("users") || !q.can("keys") { // a copy carries all data of the source
			return nil, nil, &httpError{403, "missing_scope", "You are not allowed to copy this project"}
		}
		sp := src.meta.Load()
		off := false
		np.Settings.Automation, np.Settings.Origins, np.Settings.MaxRows, np.Settings.MaxUpload = &off, sp.Settings.Origins, sp.Settings.MaxRows, sp.Settings.MaxUpload
		np.Production = false
		if in.Source.Kind == "clone" {
			np.ParentID, np.Parent = &sp.ID, &sp.Ref
			run = func(ctx context.Context, j *job) error {
				return h.cloneInto(ctx, src, np, in.Source.Data == nil || *in.Source.Data, j)
			}
		} else {
			if !backupID.MatchString(in.Source.Backup) {
				return nil, nil, errNotFound
			}
			np.KeyID = sp.KeyID // open sessions stay valid if it takes the place of the original
			dir := h.backupDir(sp, in.Source.Backup)
			run = func(ctx context.Context, j *job) error { return h.restoreInto(ctx, dir, np, j) }
		}
	case "offsite":
		if !p.Admin {
			return nil, nil, &httpError{403, "missing_scope", "Only an administrator can open a backup without an owner"}
		}
		o, err := h.loadOffsite(ctx)
		if err != nil {
			return nil, nil, err
		}
		if !strings.HasPrefix(in.Source.Key, o.path("projects")+"/") || strings.Contains(in.Source.Key, "..") {
			return nil, nil, errNotFound
		}
		secret := in.Source.Secret
		if secret == "" {
			secret = h.cfg.Secret
		}
		off := false
		np.Settings.Automation, np.Production = &off, false
		run = func(ctx context.Context, j *job) error {
			dir := filepath.Join(h.cfg.DataDir, np.Dir, "offsite")
			defer os.RemoveAll(dir)
			j.say("Downloading the backup")
			if err := h.fetchOffsite(ctx, o, in.Source.Key, secret, dir); err != nil {
				return err
			}
			return h.restoreInto(ctx, dir, np, j)
		}
	case "supabase":
		if err := h.checkImport(in.Source.Database); err != nil {
			return nil, nil, err
		}
		run = func(ctx context.Context, j *job) error { return h.importInto(ctx, in.Source.Database, np, j) }
	default:
		return nil, nil, &httpError{400, "unknown_source", "The source must be empty, clone, backup, offsite or supabase"}
	}
	h.reg.Lock()
	branch := np.ParentID != nil
	if h.countActive(branch) >= h.cfg.MaxProjects {
		h.reg.Unlock()
		return nil, nil, &httpError{409, "project_limit", fmt.Sprintf(map[bool]string{true: "At most %d copies can be created (BASEHIVE_MAX_PROJECTS)", false: "At most %d projects can be created (BASEHIVE_MAX_PROJECTS)"}[branch], h.cfg.MaxProjects)}
	}
	set, _ := json.Marshal(np.Settings)
	err = pgx.BeginFunc(ctx, h.db, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "insert into projects(id, ref, name, database, role_prefix, dir, key_id, status, production, parent_id, settings, created_by) values ($1, $2, $3, $4, $5, $6, $7, 'creating', $8, $9, $10, $11)",
			np.ID, np.Ref, np.Name, np.Database, np.RolePrefix, np.Dir, np.KeyID, np.Production, np.ParentID, set, np.CreatedBy); err != nil {
			return err
		}
		if p.Kind == "member" && !p.Admin { // the member who creates the project (for now only an administrator) becomes its owner
			_, err := tx.Exec(ctx, "insert into member_projects(member_id, project_id, role) values ($1, $2, 'owner')", p.MemberID, np.ID)
			return err
		}
		return nil
	})
	if err == nil {
		err = h.loadProjects(ctx) // so that the next request counts correctly
	}
	h.reg.Unlock()
	if isUnique(err) {
		err = &httpError{409, "ref_taken", "This address is taken (possibly by a project in the trash); pick another one"}
	}
	h.auditAs(ctx, np, p.Name, "project.create", np.Ref, map[string]string{"source": in.Source.Kind, "project": in.Source.Project, "backup": in.Source.Backup}, err)
	if err != nil {
		return nil, nil, err
	}
	j := h.jobs.start(np.Ref, p.Name)
	go func() {
		bg, cancel := context.WithTimeout(context.WithoutCancel(ctx), 60*time.Minute)
		defer cancel()
		h.provision.Lock()
		err := os.MkdirAll(filepath.Join(h.projectConfig(np).DataDir, "storage"), 0o700)
		if err == nil {
			err = run(bg, j)
		}
		h.provision.Unlock()
		st, msg := "active", ""
		if err != nil {
			st, msg = "failed", publicError(err)
			slog.Error("project setup failed", "project", np.Ref, "error", msg)
		}
		if _, e := h.db.Exec(bg, "update projects set status = $2, error = nullif($3, ''), updated_at = now() where id = $1", np.ID, st, msg); e != nil {
			err = errors.Join(err, e)
		}
		if e := h.loadProjects(bg); e != nil {
			err = errors.Join(err, e)
		}
		if err == nil {
			j.say("Opening the project")
			var leave func()
			if _, leave, err = h.enter(bg, h.slotByID(np.ID)); err == nil {
				leave()
				j.say("Ready")
			}
		}
		j.finish(err)
	}()
	return np, j, nil
}

func (h *Hub) cloneInto(ctx context.Context, src *slot, np *Project, data bool, j *job) error {
	sp := src.meta.Load()
	if sp.Status != "active" && sp.Status != "paused" {
		return &httpError{409, "source_unavailable", "The source project cannot be copied right now"}
	}
	start := time.Now()
	j.say("Copying %s (requests that arrive meanwhile wait)", sp.Name)
	err := h.exclusive(ctx, src, func() error { return h.createDatabase(ctx, np, sp.Database) })
	if err != nil {
		return err
	}
	j.say("Database copied in %.1f s", time.Since(start).Seconds())
	if err := h.wipeClone(ctx, np, data); err != nil {
		return err
	}
	if data {
		n, err := linkFiles(filepath.Join(h.projectConfig(sp).DataDir, "storage"), filepath.Join(h.projectConfig(np).DataDir, "storage"))
		if err != nil {
			return err
		}
		j.say("%d files linked", n)
	} else {
		j.say("Rows, users and files were left out; only the structure was copied")
	}
	j.say("API keys and sessions did not carry over; scheduled jobs and webhooks are off")
	return nil
}

// setStatus closes the project and changes its status.
func (h *Hub) setStatus(ctx context.Context, x *slot, status string) error {
	p := x.meta.Load()
	return h.exclusive(ctx, x, func() error {
		if _, err := h.db.Exec(ctx, "update projects set status = $2, trashed_at = case when $2 = 'trashed' then now() end, updated_at = now() where id = $1", p.ID, status); err != nil {
			return err
		}
		h.cron.drop(p.ID)
		return h.loadProjects(ctx)
	})
}

func (h *Hub) purge(ctx context.Context, x *slot) error {
	p := x.meta.Load()
	h.provision.Lock()
	defer h.provision.Unlock()
	return h.exclusive(ctx, x, func() error {
		if err := h.dropDatabase(ctx, p); err != nil {
			return err
		}
		if _, err := h.db.Exec(ctx, "delete from projects where id = $1", p.ID); err != nil {
			return err
		}
		h.cron.drop(p.ID)
		return errors.Join(h.loadProjects(ctx), h.agents.loadFrom(h.db)(ctx))
	})
}

// purgeTrash permanently deletes projects whose time in the trash is up.
func (h *Hub) purgeTrash(ctx context.Context) {
	for _, x := range h.slots() {
		p := x.meta.Load()
		if p.Status == "trashed" && p.TrashedAt != nil && time.Since(*p.TrashedAt) > time.Duration(h.cfg.TrashDays)*24*time.Hour {
			err := h.purge(ctx, x)
			h.auditAs(ctx, p, "scheduler", "project.purge", p.Ref, nil, err)
			if err != nil {
				slog.Error("trash could not be emptied", "project", p.Ref, "error", err)
			}
		}
	}
}

// swap exchanges the addresses of two projects: the one restored from a backup takes the real address, the broken one steps aside.
func (h *Hub) swap(ctx context.Context, a, b *slot) error {
	pa, pb := a.meta.Load(), b.meta.Load()
	if pa.Status != "active" || pb.Status != "active" {
		return &httpError{409, "not_active", "Both projects must be running"}
	}
	return h.exclusive(ctx, a, func() error {
		return h.exclusive(ctx, b, func() error {
			inA, err := h.loadSignIn(ctx, pa)
			if err != nil {
				return err
			}
			inB, err := h.loadSignIn(ctx, pb)
			if err != nil {
				return err
			}
			aiA, err := h.loadAI(ctx, pa.ID)
			if err != nil {
				return err
			}
			aiB, err := h.loadAI(ctx, pb.ID)
			if err != nil {
				return err
			}
			err = pgx.BeginFunc(ctx, h.db, func(tx pgx.Tx) error {
				// Settings belong to the address. If only one side limits who may connect, both do afterwards: neither the
				// address nor the data of the limited project may open up by a swap.
				sa, sb := pb.Settings, pa.Settings
				if sa.Access == nil {
					sa.Access = sb.Access
				}
				if sb.Access == nil {
					sb.Access = sa.Access
				}
				if _, err := tx.Exec(ctx, "set constraints projects_ref_key deferred"); err != nil {
					return err
				}
				for _, x := range []struct {
					id, ref, name string
					prod          bool
					set           ProjectSettings
				}{{pa.ID, pb.Ref, pb.Name, pb.Production, sa}, {pb.ID, pa.Ref, pa.Name, pa.Production, sb}} {
					j, _ := json.Marshal(x.set)
					if _, err := tx.Exec(ctx, "update projects set ref = $2, name = $3, production = $4, settings = $5, parent_id = null, updated_at = now() where id = $1", x.id, x.ref, x.name, x.prod, j); err != nil {
						return err
					}
				}
				// Memberships move with the address: the team of the real project must stay with it
				if _, err := tx.Exec(ctx, "create temp table swapped on commit drop as select * from member_projects where project_id in ($1, $2)", pa.ID, pb.ID); err != nil {
					return err
				}
				if _, err := tx.Exec(ctx, "delete from member_projects where project_id in ($1, $2)", pa.ID, pb.ID); err != nil {
					return err
				}
				if _, err := tx.Exec(ctx, "insert into member_projects select member_id, case when project_id = $1 then $2::uuid else $1::uuid end, role from swapped", pa.ID, pb.ID); err != nil {
					return err
				}
				if _, err := tx.Exec(ctx, "update agent_keys set project_id = case when project_id = $1 then $2::uuid else $1::uuid end where project_id in ($1, $2)", pa.ID, pb.ID); err != nil {
					return err
				}
				// Connected apps belong to the address as well. Without a known address connectionLoop looks after their keys
				if _, err := tx.Exec(ctx, "set constraints connections_target_key deferred"); err != nil {
					return err
				}
				_, err := tx.Exec(ctx, `update connections set project_id = case when project_id = $1 then $2::uuid else $1::uuid end, settings = settings || '{"address": ""}' where project_id in ($1, $2)`, pa.ID, pb.ID)
				return err
			})
			if err != nil {
				return err
			}
			// So do the sign-in settings and the AI provider: apps keep signing people in and searching at the same address
			if err := errors.Join(h.saveSignIn(ctx, pa, inB), h.saveSignIn(ctx, pb, inA), h.saveAI(ctx, pa.ID, aiB), h.saveAI(ctx, pb.ID, aiA)); err != nil {
				return err
			}
			h.cron.drop(pa.ID)
			h.cron.drop(pb.ID)
			select {
			case h.connectionWake <- struct{}{}:
			default:
			}
			return errors.Join(h.loadProjects(ctx), h.agents.loadFrom(h.db)(ctx))
		})
	})
}

// ---- endpoints ----

func (h *Hub) view(x *slot, p *principal) map[string]any {
	m := x.meta.Load()
	role := "admin"
	if p.Kind == "agent" {
		role = "agent"
	} else if !p.Admin {
		role = p.projects[m.ID]
	}
	x.mu.Lock()
	up := x.srv != nil
	x.mu.Unlock()
	out := map[string]any{"ref": m.Ref, "name": m.Name, "status": m.Status, "awake": up, "production": m.Production, "parent": m.Parent, "color": m.Settings.Color, "url": h.cfg.URL + "/p/" + m.Ref,
		"error": m.Error, "created_at": m.CreatedAt, "created_by": m.CreatedBy, "trashed_at": m.TrashedAt, "automation": m.automation(), "role": role, "scopes": p.in(m.ID).Scopes}
	if m.TrashedAt != nil {
		out["purge_at"] = m.TrashedAt.Add(time.Duration(h.cfg.TrashDays) * 24 * time.Hour)
	}
	return out
}

func (h *Hub) projectRoutes(on func(pattern, scope string, fn adminFn)) {
	// scopes are checked per project, so it is done by hand here: owner means the "settings" permission
	get := func(p *principal, r *http.Request, scope string) (*slot, error) {
		x := h.slot(r.PathValue("ref"))
		if x == nil {
			return nil, errNoProject
		}
		q := p.in(x.meta.Load().ID)
		if q == nil {
			return nil, errNoProject
		}
		if !q.can(scope) {
			return nil, &httpError{403, "missing_scope", "You do not have the \"" + scope + "\" permission in this project"}
		}
		return x, nil
	}
	on("GET /projects", "", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		out := []map[string]any{}
		for _, x := range h.slots() {
			if p.in(x.meta.Load().ID) != nil {
				out = append(out, h.view(x, p))
			}
		}
		slices.SortFunc(out, func(a, b map[string]any) int {
			return strings.Compare(slugify(a["name"].(string)), slugify(b["name"].(string)))
		})
		return out, nil
	})
	on("GET /projects/stats", "", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		h.flushUsage(ctx)
		ids := []string{}
		for _, x := range h.slots() {
			if p.in(x.meta.Load().ID) != nil {
				ids = append(ids, x.meta.Load().ID)
			}
		}
		return h.rowsJSON(ctx, `select p.ref, pg_database_size(d.oid) as bytes, coalesce((select sum(requests) from usage_hourly u where u.project_id = p.id and hour > now() - interval '24 hours'), 0) as requests,
			coalesce((select sum(errors) from usage_hourly u where u.project_id = p.id and hour > now() - interval '24 hours'), 0) as errors,
			(select json_agg(coalesce(u.requests, 0) order by g) from generate_series(date_trunc('hour', now()) - interval '23 hours', date_trunc('hour', now()), '1 hour') g left join usage_hourly u on u.hour = g and u.project_id = p.id) as series,
			(select json_build_object('at', finished_at, 'status', status) from backups b where b.project_id = p.id order by started_at desc limit 1) as last_backup
			from projects p left join pg_database d on d.datname = p.database where p.id::text = any($1)`, ids)
	})
	on("GET /backups/orphans", "projects", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		if !p.Admin {
			return []orphan{}, nil
		}
		return h.orphanBackups(ctx)
	})
	on("POST /projects", "projects", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		in, err := body[projectIn](w, r, 64<<10)
		if err != nil {
			return nil, err
		}
		np, j, err := h.createProject(ctx, p, in)
		if err != nil {
			return nil, err
		}
		wait := 60 * time.Second
		if r.URL.Query().Get("wait") == "0" {
			wait = 0
		}
		select { // for short jobs an agent gets the finished project in one call
		case <-j.fin:
		case <-time.After(wait):
		case <-ctx.Done():
		}
		return map[string]any{"project": h.view(h.slotByID(np.ID), p), "job": j.view()}, nil
	})
	on("GET /jobs/{id}", "", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		j := h.jobs.get(r.PathValue("id"))
		if j == nil || j.by != p.Name && !p.Admin {
			return nil, errNotFound
		}
		return j.view(), nil
	})
	on("GET /projects/{ref}", "", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		x, err := get(p, r, "read")
		if err != nil {
			return nil, err
		}
		out, s := h.view(x, p), x.meta.Load().Settings
		out["settings"] = map[string]any{"origins": s.Origins, "max_rows": s.MaxRows, "max_upload_mb": s.MaxUpload, "access": s.Access, "server_max_rows": h.cfg.MaxRows, "server_max_upload_mb": h.cfg.MaxUpload >> 20}
		out["database"] = x.meta.Load().Database
		out["trash_days"] = h.cfg.TrashDays
		return out, nil
	})
	on("PATCH /projects/{ref}", "", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		x, err := get(p, r, "settings")
		if err != nil {
			return nil, err
		}
		in, err := body[struct {
			Name       *string
			Production *bool
			Color      *string
			Automation *bool
			Origins    *[]string
			MaxRows    *int            `json:"max_rows"`
			MaxUpload  *int            `json:"max_upload_mb"`
			Access     json.RawMessage // server administrators only; null: back to the server setting
		}](w, r, 64<<10)
		if err != nil {
			return nil, err
		}
		m := *x.meta.Load()
		restart := false
		if in.Name != nil {
			if m.Name, err = labelOf(*in.Name, 80); err != nil {
				return nil, err
			}
		}
		if in.Production != nil {
			m.Production = *in.Production
		}
		if in.Color != nil {
			m.Settings.Color = clipText(*in.Color, 20)
		}
		if in.Automation != nil {
			m.Settings.Automation = in.Automation
		}
		if in.Origins != nil {
			m.Settings.Origins = nil
			for _, o := range *in.Origins {
				o = strings.TrimRight(strings.TrimSpace(o), "/")
				if o == "" {
					continue
				}
				if !strings.HasPrefix(o, "https://") && !strings.HasPrefix(o, "http://") || strings.Count(o, "/") != 2 {
					return nil, &httpError{400, "bad_origin_value", "A site address must look like https://example.com: " + clipText(o, 80)}
				}
				m.Settings.Origins = append(m.Settings.Origins, o)
			}
			restart = true
		}
		if in.MaxRows != nil {
			m.Settings.MaxRows, restart = min(max(*in.MaxRows, 0), 10000), true
		}
		if in.MaxUpload != nil {
			m.Settings.MaxUpload, restart = min(max(*in.MaxUpload, 0), int(h.cfg.MaxUpload>>20)), true
		}
		if len(in.Access) > 0 {
			if !p.can("server") {
				return nil, &httpError{403, "missing_scope", "Only a server administrator can change the access settings"}
			}
			m.Settings.Access = nil
			if string(in.Access) != "null" {
				a := &AccessRule{}
				if json.Unmarshal(in.Access, a) != nil {
					return nil, &httpError{400, "bad_json", "Could not read the access settings"}
				}
				if a.IPs == nil {
					a.IPs = []string{}
				}
				if err := a.compile(); err != nil {
					return nil, &httpError{400, "invalid_access", err.Error()}
				}
				m.Settings.Access = a
			}
		}
		set, _ := json.Marshal(m.Settings)
		_, err = h.db.Exec(ctx, "update projects set name = $2, production = $3, settings = $4, updated_at = now() where id = $1", m.ID, m.Name, m.Production, set)
		h.auditAs(ctx, &m, p.Name, "project.settings", m.Ref, in, err)
		if err == nil {
			err = h.loadProjects(ctx)
		}
		if err == nil && restart {
			err = h.exclusive(ctx, x, func() error { return nil }) // opens again with the new settings
		}
		if err != nil {
			return nil, err
		}
		return h.view(x, p), nil
	})
	change := func(path, action string, from []string, to string) {
		on("POST /projects/{ref}/"+path, "", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
			x, err := get(p, r, "settings")
			if err != nil {
				return nil, err
			}
			m := x.meta.Load()
			if !slices.Contains(from, m.Status) {
				return nil, &httpError{409, "wrong_status", "The project is not in the right state for this (" + m.Status + ")"}
			}
			err = h.setStatus(ctx, x, to)
			h.auditAs(ctx, m, p.Name, action, m.Ref, nil, err)
			if err == nil && to == "active" { // opens right away: a problem should show up now
				var leave func()
				if _, leave, err = h.enter(ctx, x); err == nil {
					leave()
				}
			}
			if err != nil {
				return nil, err
			}
			return h.view(x, p), nil
		})
	}
	change("pause", "project.pause", []string{"active"}, "paused")
	change("resume", "project.resume", []string{"paused"}, "active")
	change("untrash", "project.restore", []string{"trashed"}, "active")
	on("POST /projects/{ref}/restart", "", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		x, err := get(p, r, "settings")
		if err != nil {
			return nil, err
		}
		err = h.exclusive(ctx, x, func() error { return nil })
		h.auditAs(ctx, x.meta.Load(), p.Name, "project.restart", "", nil, err)
		return map[string]bool{"ok": err == nil}, err
	})
	confirm := func(w http.ResponseWriter, r *http.Request, x *slot) error {
		in, err := body[struct{ Confirm string }](w, r, 4<<10)
		if err == nil && in.Confirm != x.meta.Load().Ref {
			err = &httpError{400, "confirm_required", "Confirm with the address of the project: {\"confirm\": \"" + x.meta.Load().Ref + "\"}"}
		}
		return err
	}
	on("DELETE /projects/{ref}", "projects", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		x, err := get(p, r, "settings")
		if err != nil {
			return nil, err
		}
		if err := confirm(w, r, x); err != nil {
			return nil, err
		}
		m := x.meta.Load()
		if m.Status == "trashed" {
			return nil, &httpError{409, "wrong_status", "The project is already in the trash"}
		}
		if m.Status == "failed" || m.Status == "creating" {
			if m.Status == "creating" {
				return nil, &httpError{409, "wrong_status", "The project is still being set up"}
			}
			err = h.purge(ctx, x) // a project that never opened has nothing to keep
			h.auditAs(ctx, m, p.Name, "project.purge", m.Ref, nil, err)
			return map[string]any{"ok": err == nil, "permanent": true}, err
		}
		backup := ""
		if m.Status == "active" { // the final state is backed up before deletion
			if backup, err = h.Backup(ctx, x, "deletion"); err != nil {
				return nil, &httpError{500, "backup_failed", "The backup before deletion failed, the project was not deleted: " + publicError(err)}
			}
		}
		err = h.setStatus(ctx, x, "trashed")
		h.auditAs(ctx, m, p.Name, "project.trash", m.Ref, nil, err)
		return map[string]any{"ok": err == nil, "permanent": false, "days": h.cfg.TrashDays, "backup": backup}, err
	})
	on("DELETE /projects/{ref}/permanent", "projects", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		x, err := get(p, r, "settings")
		if err != nil {
			return nil, err
		}
		if p.Kind == "agent" {
			return nil, &httpError{403, "human_only", "Only a person can delete permanently, from the panel"}
		}
		if err := confirm(w, r, x); err != nil {
			return nil, err
		}
		m := x.meta.Load()
		if m.Status != "trashed" && m.Status != "failed" {
			return nil, &httpError{409, "wrong_status", "Move the project to the trash first"}
		}
		err = h.purge(ctx, x)
		h.auditAs(ctx, m, p.Name, "project.purge", m.Ref, nil, err)
		return map[string]bool{"ok": err == nil}, err
	})
	on("POST /projects/{ref}/swap", "projects", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		x, err := get(p, r, "settings")
		if err != nil {
			return nil, err
		}
		in, err := body[struct{ With, Confirm string }](w, r, 4<<10)
		if err != nil {
			return nil, err
		}
		if in.With == "" {
			return nil, &httpError{400, "with_required", "\"with\" names the project to trade addresses with"}
		}
		y := h.slot(in.With)
		if y == nil || y == x || p.in(y.meta.Load().ID) == nil || !p.in(y.meta.Load().ID).can("settings") {
			return nil, errNoProject
		}
		a, b := x.meta.Load(), y.meta.Load()
		if in.Confirm != a.Ref {
			return nil, &httpError{400, "confirm_required", "Confirm with the address of the project: " + a.Ref}
		}
		err = h.swap(ctx, x, y)
		h.auditAs(ctx, a, p.Name, "project.swap", a.Ref+" <-> "+b.Ref, nil, err)
		return map[string]bool{"ok": err == nil}, err
	})
	on("GET /projects/{ref}/members", "", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		x, err := get(p, r, "read")
		if err != nil {
			return nil, err
		}
		return h.rowsJSON(ctx, "select m.name, m.email, m.admin, case when m.admin then 'owner' else mp.role end as role, m.last_login_at from members m left join member_projects mp on mp.member_id = m.id and mp.project_id = $1 where not m.disabled and (m.admin or mp.role is not null) order by m.name", x.meta.Load().ID)
	})
}
