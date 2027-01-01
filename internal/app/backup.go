package app

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

// Backups: a nightly pg_dump (compressed) plus an archive of the stored files for each project, and a dump of the control database.
// They run inside the app so that a backup exists on every host, without extra tools. Restoring: docs/backups.md

type backupState struct{ busy chan struct{} } // one backup at a time: enough disk and CPU for a single project

var backupID = regexp.MustCompile(`^\d{8}T\d{6}-(nightly|manual|import|deletion|update)$`)

func (h *Hub) backupDir(p *Project, id string) string {
	return filepath.Join(h.projectConfig(p).DataDir, "backups", id)
}

func fileSum(p string) (string, int64, error) {
	f, err := os.Open(p)
	if err != nil {
		return "", 0, err
	}
	defer f.Close()
	h := sha256.New()
	n, err := io.Copy(h, f)
	return hex.EncodeToString(h.Sum(nil)), n, err
}

// pgTool runs a Postgres client program with the role of the project; the password only travels in an environment variable.
func (c *Config) pgTool(ctx context.Context, kind, name string, args ...string) *exec.Cmd {
	return c.pgToolAs(ctx, c.roleName(kind), c.Database, name, args...)
}

func (c *Config) pgToolAs(ctx context.Context, role, database, name string, args ...string) *exec.Cmd {
	x := exec.CommandContext(ctx, name, args...)
	x.Env = []string{"PATH=" + os.Getenv("PATH"), "HOME=/tmp", "PGHOST=" + c.DBHost, "PGPORT=" + c.DBPort, "PGDATABASE=" + database,
		"PGUSER=" + role, "PGPASSWORD=" + c.rolePassword(role), "PGCONNECT_TIMEOUT=10"}
	return x
}

func (h *Hub) Backup(ctx context.Context, x *slot, kind string) (id string, err error) {
	wait, cancel := context.WithTimeout(ctx, 2*time.Minute) // waits in line while the backup of another project runs
	defer cancel()
	select {
	case h.backup.busy <- struct{}{}:
		defer func() { <-h.backup.busy }()
	case <-wait.Done():
		return "", &httpError{409, "backup_running", "Another backup is running right now; try again in a moment"}
	}
	return h.backupProject(ctx, x.meta.Load(), kind)
}

func (h *Hub) backupProject(ctx context.Context, p *Project, kind string) (id string, err error) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Minute)
	defer cancel()
	c := h.projectConfig(p)
	for t := time.Now().UTC(); ; t = t.Add(time.Second) { // a second backup in the same second takes the name of the next second
		id = t.Format("20060102T150405") + "-" + kind
		tag, err := h.db.Exec(ctx, "insert into backups(project_id, id, kind, status) values ($1, $2, $3, 'running') on conflict do nothing", p.ID, id, kind)
		if err != nil {
			return id, err
		}
		if tag.RowsAffected() == 1 {
			break
		}
	}
	dir := h.backupDir(p, id)
	dump := filepath.Join(dir, "basehive.dump")
	sum, size := "", int64(0)
	err = func() error {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return err
		}
		out, err := c.pgTool(ctx, "system", "pg_dump", "-Fc", "-Z", "zstd:3", "--no-password", "-f", dump).CombinedOutput()
		if err != nil {
			return fmt.Errorf("pg_dump: %s", tail(string(out), 400))
		}
		// Readability check: the table of contents must list and the users table must be in it
		toc, err := c.pgTool(ctx, "system", "pg_restore", "--list", dump).Output()
		if err != nil || !strings.Contains(string(toc), "TABLE DATA auth users") {
			return errors.New("the backup could not be read")
		}
		n, err := tarDir(filepath.Join(c.DataDir, "storage"), filepath.Join(dir, "storage.tar.gz"))
		if err != nil {
			return err
		}
		if sum, size, err = fileSum(dump); err != nil {
			return err
		}
		size += n
		// Extensions belong to the superuser, pg_restore cannot put them back
		adm, err := pgx.Connect(ctx, c.dsn("admin"))
		if err != nil {
			return hideDSN(err)
		}
		defer adm.Close(context.Background())
		var extra string
		if err := adm.QueryRow(ctx, extrasSQL).Scan(&extra); err != nil {
			return fmt.Errorf("extra data: %w", err)
		}
		if err := os.WriteFile(filepath.Join(dir, "extras.json"), []byte(extra), 0o600); err != nil {
			return err
		}
		// If the control database is lost, this tells whom the backup belongs to
		who, _ := json.Marshal(map[string]string{"ref": p.Ref, "name": p.Name})
		if err := os.WriteFile(filepath.Join(dir, "project.json"), who, 0o600); err != nil {
			return err
		}
		return os.WriteFile(dump+".sha256", []byte(sum+"  basehive.dump\n"), 0o600)
	}()
	st, msg := "ok", ""
	if err != nil {
		st, msg = "fail", tail(err.Error(), 500)
		os.RemoveAll(dir)
		slog.Error("backup failed", "project", p.Ref, "error", msg)
	}
	bg := context.WithoutCancel(ctx)
	h.db.Exec(bg, "update backups set status = $3, bytes = $4, sha256 = nullif($5, ''), error = nullif($6, ''), finished_at = now() where project_id = $1 and id = $2", p.ID, id, st, size, sum, msg)
	if err == nil {
		h.pokeOffsite()
		h.pruneBackups(bg, p)
	}
	return id, err
}

const extrasSQL = `select json_build_object('extensions', (select coalesce(json_agg(json_build_object('name', extname, 'schema', extnamespace::regnamespace::text) order by extname), '[]') from pg_extension where extname <> 'plpgsql'))::text`

type backupExtras struct {
	Extensions []struct{ Name, Schema string }
}

func tail(s string, n int) string {
	s = strings.TrimSpace(s)
	if len(s) > n {
		return s[len(s)-n:]
	}
	return s
}

func tarDir(src, dst string) (int64, error) {
	f, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return 0, err
	}
	defer f.Close()
	gz, _ := gzip.NewWriterLevel(f, gzip.BestSpeed)
	tw := tar.NewWriter(gz)
	err = filepath.WalkDir(src, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return nil
			}
			return err
		}
		if d.IsDir() {
			if d.Name() == "tmp" {
				return filepath.SkipDir
			}
			return nil
		}
		in, err := os.Open(p)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) { // deleted in the meantime
				return nil
			}
			return err
		}
		defer in.Close()
		st, err := in.Stat()
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(src, p)
		if err := tw.WriteHeader(&tar.Header{Name: filepath.ToSlash(rel), Mode: 0o600, Size: st.Size(), ModTime: st.ModTime()}); err != nil {
			return err
		}
		_, err = io.Copy(tw, in)
		return err
	})
	if err = errors.Join(err, tw.Close(), gz.Close()); err != nil {
		return 0, err
	}
	st, err := f.Stat()
	if err != nil {
		return 0, err
	}
	return st.Size(), nil
}

// pruneBackups keeps the last N nightly backups and the first one of each week (4 weeks), and the last three made before an
// update; manual ones are never touched.
func (h *Hub) pruneBackups(ctx context.Context, p *Project) {
	rows, err := h.db.Query(ctx, "select id, kind, started_at from backups where project_id = $1 and kind in ('nightly', 'update') and status = 'ok' order by started_at desc", p.ID)
	if err != nil {
		return
	}
	defer rows.Close()
	i, before, weeks := 0, 0, map[string]bool{}
	var drop []string
	for rows.Next() {
		var id, kind string
		var at time.Time
		if rows.Scan(&id, &kind, &at) != nil {
			return
		}
		if kind == "update" {
			if before++; before > 3 {
				drop = append(drop, id)
			}
			continue
		}
		y, w := at.ISOWeek()
		k := fmt.Sprint(y, w)
		if i++; i <= h.cfg.BackupKeep {
			weeks[k] = true
			continue
		}
		if !weeks[k] && len(weeks) < 5 {
			weeks[k] = true
			continue
		}
		drop = append(drop, id)
	}
	rows.Close()
	for _, id := range drop {
		if backupID.MatchString(id) && os.RemoveAll(h.backupDir(p, id)) == nil {
			h.db.Exec(ctx, "delete from backups where project_id = $1 and id = $2", p.ID, id)
		}
	}
}

func (h *Hub) backupLoop(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case <-h.nightWake: // another hour or time zone was saved
			continue
		case <-time.After(time.Until(h.night.Load().next(time.Now()))):
		}
		h.nightlyUpdate(ctx, h.backupAll(ctx, "nightly", "scheduler"))
	}
}

// backupAll backs up the control database and the projects one by one; it waits for a manual backup that is still running.
// One failure does not stop the others.
func (h *Hub) backupAll(ctx context.Context, kind, actor string) error {
	h.backup.busy <- struct{}{}
	defer func() { <-h.backup.busy }()
	var failed error
	if err := h.backupControl(ctx); err != nil {
		slog.Error("control database backup failed", "error", err)
		h.auditAs(ctx, nil, actor, "backup.control", "", nil, err)
		failed = fmt.Errorf("control database: %w", err)
	}
	for _, x := range h.slots() {
		if p := x.meta.Load(); p.Status == "active" || p.Status == "paused" {
			id, err := h.backupProject(ctx, p, kind)
			h.auditAs(ctx, p, actor, "backup.create", id, nil, err)
			if err != nil && failed == nil {
				failed = fmt.Errorf("project %s: %w", p.Ref, err)
			}
		}
	}
	return failed
}

// backupControl dumps the project list, the team and the activity log; keeps the last 14 days.
func (h *Hub) backupControl(ctx context.Context) error {
	dir := filepath.Join(h.cfg.DataDir, "control-backups")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	f := filepath.Join(dir, time.Now().UTC().Format("20060102T150405")+".dump")
	if out, err := h.cfg.pgToolAs(ctx, "basehive_hub", h.cfg.Database, "pg_dump", "-Fc", "-Z", "zstd:3", "--no-password", "-f", f).CombinedOutput(); err != nil {
		os.Remove(f)
		return fmt.Errorf("pg_dump: %s", tail(string(out), 300))
	}
	old, _ := filepath.Glob(filepath.Join(dir, "*.dump")) // sorted by name, which means by time
	for len(old) > 14 {
		os.Remove(old[0])
		old = old[1:]
	}
	return nil
}

type orphan struct {
	Dir    string    `json:"dir"`
	Backup string    `json:"backup"`
	Ref    string    `json:"ref,omitempty"`
	Name   string    `json:"name,omitempty"`
	Bytes  int64     `json:"bytes"`
	At     time.Time `json:"at"`
}

// orphanBackups lists backups that are on disk but in no project's list. If the database volume is lost
// and the files survive, projects are opened again from these.
func (h *Hub) orphanBackups(ctx context.Context) ([]orphan, error) {
	rows, err := h.db.Query(ctx, "select p.dir || '|' || b.id from backups b join projects p on p.id = b.project_id")
	if err != nil {
		return nil, err
	}
	known, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, err
	}
	dumps, err := filepath.Glob(filepath.Join(h.cfg.DataDir, "projects", "*", "backups", "*", "basehive.dump"))
	if err != nil {
		return nil, err
	}
	first, _ := filepath.Glob(filepath.Join(h.cfg.DataDir, "backups", "*", "basehive.dump"))
	out := []orphan{}
	for _, f := range append(first, dumps...) {
		id := filepath.Base(filepath.Dir(f))
		dir, err := filepath.Rel(h.cfg.DataDir, filepath.Dir(filepath.Dir(filepath.Dir(f))))
		if err != nil || !backupID.MatchString(id) || slices.Contains(known, dir+"|"+id) {
			continue
		}
		if _, err := os.Stat(f + ".sha256"); err != nil { // interrupted
			continue
		}
		st, err := os.Stat(f)
		if err != nil {
			continue
		}
		o := orphan{Dir: dir, Backup: id, Bytes: st.Size(), At: st.ModTime()}
		if b, err := os.ReadFile(filepath.Join(filepath.Dir(f), "project.json")); err == nil {
			json.Unmarshal(b, &o)
			o.Dir, o.Backup = dir, id
		}
		out = append(out, o)
	}
	slices.SortFunc(out, func(a, b orphan) int { return strings.Compare(b.Backup, a.Backup) })
	return out, nil
}

// sendBackup downloads all files of a backup as one tar; unpacked, it can be put under /data/projects/<id>/backups/.
func (s *Server) sendBackup(ctx context.Context, p *principal, w http.ResponseWriter, id string) error {
	dir := s.hub.backupDir(s.project(), id)
	if _, err := os.Stat(filepath.Join(dir, "basehive.dump")); err != nil {
		return errNotFound
	}
	s.audit(ctx, p.Name, "backup.download", id, nil, nil)
	w.Header().Set("Content-Type", "application/x-tar")
	w.Header().Set("Content-Disposition", `attachment; filename="`+s.project().Ref+"-"+id+`.tar"`)
	tw := tar.NewWriter(w)
	for _, f := range []string{"basehive.dump", "basehive.dump.sha256", "extras.json", "project.json", "storage.tar.gz"} {
		if err := addFile(tw, filepath.Join(dir, f), id+"/"+f); err != nil && !errors.Is(err, os.ErrNotExist) {
			slog.Error("backup download was interrupted", "error", err)
			panic(http.ErrAbortHandler) // the response has started: cut the connection so that the download is not taken for complete
		}
	}
	return tw.Close()
}

func addFile(tw *tar.Writer, src, name string) error {
	f, err := os.Open(src)
	if err != nil {
		return err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return err
	}
	if err := tw.WriteHeader(&tar.Header{Name: name, Size: st.Size(), Mode: 0o600, ModTime: st.ModTime()}); err != nil {
		return err
	}
	_, err = io.Copy(tw, f)
	return err
}
