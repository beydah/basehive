package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"
)

// Updates of BaseHive itself. Once a day the list of releases is read from GitHub; nothing about this server is sent.
// A container cannot replace itself, and it never gets the Docker socket, which is the key to the whole machine. So the
// work is left to whatever runs BaseHive (installers.go), after a backup of every project. An update counts as done
// when the new version reports itself, not when somebody promised to install it.

const updateWait = 15 * time.Minute // longest time between the call to the installer and the start of the new version

type version [3]int

var versionForm = regexp.MustCompile(`^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})$`)

// parseVersion reads finished releases only: 1.0.0-rc.1 and "dev" are not versions anybody is offered.
func parseVersion(s string) (v version, ok bool) {
	m := versionForm.FindStringSubmatch(s)
	if m == nil {
		return v, false
	}
	for i := range v {
		v[i], _ = strconv.Atoi(m[i+1])
	}
	return v, true
}

func (v version) String() string       { return fmt.Sprintf("%d.%d.%d", v[0], v[1], v[2]) }
func (v version) newer(o version) bool { return slices.Compare(v[:], o[:]) > 0 }
func (v version) fixOf(o version) bool { return v[0] == o[0] && v[1] == o[1] }

type release struct {
	Version string    `json:"version"`
	Notes   string    `json:"notes"`
	URL     string    `json:"url"`
	At      time.Time `json:"at"`
	Manual  bool      `json:"manual"` // the notes name something to do first: never installed without a person
}

// A release whose notes have this heading wants something done by hand.
var manualHeading = regexp.MustCompile(`(?mi)^#{2,4}\s+before you upgrade\s*$`)

type releaseCheck struct {
	At       time.Time `json:"at"`
	Error    string    `json:"error"`
	ETag     string    `json:"etag"`
	Releases []release `json:"releases"`
}

type updateSettings struct {
	Auto   string `json:"auto"` // off | fixes | all
	Kind   string `json:"installer"`
	URL    string `json:"url"`
	Target string `json:"target"`
	token  string
	saved  bool // somebody has chosen, be it "by hand"
}

type updateSecret struct{ Token, URL string }

// public is what may be stored in the open and written to the activity log: the address of a webhook is often its password.
func (u updateSettings) public() updateSettings {
	if u.Kind == "webhook" {
		u.URL = ""
	}
	return u
}

type updateBook struct {
	mu       sync.Mutex
	check    releaseCheck
	checking sync.Mutex
	live     atomic.Int64 // the update this process is working on
}

var updateClient = &http.Client{Timeout: 20 * time.Second}

// newerReleases lists what came after the running version, newest first.
func (h *Hub) newerReleases() []release {
	h.updates.mu.Lock()
	defer h.updates.mu.Unlock()
	out := []release{}
	now, ok := parseVersion(Version)
	if !ok {
		return out
	}
	for _, r := range h.updates.check.Releases {
		if v, ok := parseVersion(r.Version); ok && v.newer(now) {
			out = append(out, r)
		}
	}
	return out
}

// readReleases turns the answer of GitHub into our list; drafts and previews are left out.
func readReleases(b []byte) ([]release, error) {
	var in []struct {
		Tag        string `json:"tag_name"`
		Body       string
		URL        string    `json:"html_url"`
		At         time.Time `json:"published_at"`
		Draft      bool
		Prerelease bool
	}
	if err := json.Unmarshal(b, &in); err != nil {
		return nil, errors.New("the answer is not a list of releases")
	}
	out := []release{}
	for _, x := range in {
		v, ok := parseVersion(x.Tag)
		if !ok || x.Draft || x.Prerelease {
			continue
		}
		if !strings.HasPrefix(x.URL, "https://") {
			x.URL = ""
		}
		out = append(out, release{v.String(), clipText(strings.ReplaceAll(x.Body, "\r\n", "\n"), 20000), x.URL, x.At, manualHeading.MatchString(strings.ReplaceAll(x.Body, "\r\n", "\n"))})
	}
	slices.SortFunc(out, func(a, b release) int {
		x, _ := parseVersion(a.Version)
		y, _ := parseVersion(b.Version)
		return slices.Compare(y[:], x[:])
	})
	return out, nil
}

func (h *Hub) checkReleases(ctx context.Context) error {
	if h.cfg.UpdateURL == "" {
		return &httpError{409, "updates_off", "The search for new versions is turned off on this server (BASEHIVE_UPDATE_CHECK)"}
	}
	h.updates.checking.Lock()
	defer h.updates.checking.Unlock()
	h.updates.mu.Lock()
	next := h.updates.check
	h.updates.mu.Unlock()
	next.At, next.Error = time.Now().UTC(), ""
	err := func() error {
		req, err := http.NewRequestWithContext(ctx, "GET", h.cfg.UpdateURL+"?per_page=50", nil)
		if err != nil {
			return err
		}
		req.Header.Set("Accept", "application/vnd.github+json")
		req.Header.Set("User-Agent", "basehive") // GitHub insists on a name; no version, no address, no id
		if next.ETag != "" {
			req.Header.Set("If-None-Match", next.ETag)
		}
		res, err := updateClient.Do(req)
		if err != nil {
			return errors.New("the list of versions could not be reached")
		}
		defer res.Body.Close()
		if res.StatusCode == 304 {
			return nil
		}
		if res.StatusCode != 200 {
			return fmt.Errorf("the list of versions answered %d", res.StatusCode)
		}
		b, err := io.ReadAll(io.LimitReader(res.Body, 8<<20))
		if err != nil {
			return errors.New("the answer broke off")
		}
		l, err := readReleases(b)
		if err != nil {
			return err
		}
		next.Releases, next.ETag = l, clipText(res.Header.Get("ETag"), 200)
		return nil
	}()
	if err != nil {
		next.Error = err.Error()
	}
	h.updates.mu.Lock()
	h.updates.check = next
	h.updates.mu.Unlock()
	h.saveSetting(context.WithoutCancel(ctx), "update_check", next)
	return err
}

func (h *Hub) saveSetting(ctx context.Context, key string, v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	_, err = h.db.Exec(ctx, "insert into settings(key, value) values ($1, $2) on conflict (key) do update set value = excluded.value, updated_at = now()", key, b)
	return err
}

// loadSetting leaves v alone when nothing was saved yet.
func (h *Hub) loadSetting(ctx context.Context, key string, v any) error {
	var b []byte
	err := h.db.QueryRow(ctx, "select value from settings where key = $1", key).Scan(&b)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	return json.Unmarshal(b, v)
}

func (h *Hub) loadUpdates(ctx context.Context) (*updateSettings, error) {
	u := &updateSettings{}
	if err := h.loadSetting(ctx, "updates", u); err != nil {
		return nil, err
	}
	if u.saved = u.Auto != ""; !u.saved {
		u.Auto = "off"
	}
	var sealed []byte
	err := h.db.QueryRow(ctx, "select value from secrets where key = 'updates'").Scan(&sealed)
	if errors.Is(err, pgx.ErrNoRows) {
		return u, nil
	}
	if err != nil {
		return nil, err
	}
	var x updateSecret
	if b, err := open(h.cfg.Secret, "updates", sealed); err == nil && json.Unmarshal(b, &x) == nil {
		u.token = x.Token
		if u.Kind == "webhook" {
			u.URL = x.URL
		}
	}
	return u, nil
}

// openUpdates runs at the start: it tells whether an update that was under way has arrived.
func (h *Hub) openUpdates(ctx context.Context) error {
	if err := h.loadSetting(ctx, "update_check", &h.updates.check); err != nil {
		return err
	}
	now, released := parseVersion(Version)
	var last string
	if err := h.loadSetting(ctx, "version", &last); err != nil {
		return err
	}
	var id int64
	var status, to string
	err := h.db.QueryRow(ctx, "select id, status, to_version from updates where status in ('backup', 'installing')").Scan(&id, &status, &to)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	arrived := false
	if id != 0 {
		want, _ := parseVersion(to)
		switch {
		case status == "backup":
			h.endUpdate(ctx, id, errors.New(stoppedEarly))
		case released && !want.newer(now):
			arrived = true
			h.endUpdate(ctx, id, nil)
		}
	}
	// Installed by hand or by another tool: the list of updates should show it too
	if old, ok := parseVersion(last); ok && released && old != now && !arrived {
		if _, err := h.db.Exec(ctx, "insert into updates(from_version, to_version, started_by, status, finished_at) values ($1, $2, '', 'ok', now())", last, Version); err != nil {
			return err
		}
	}
	return h.saveSetting(ctx, "version", Version)
}

const stoppedEarly = "The update stopped before anything was installed"

func (h *Hub) endUpdate(ctx context.Context, id int64, failure error) {
	ctx, stop := settled(ctx)
	defer stop()
	for _, f := range []string{updateRequest, updateFailed, updateDone} {
		os.Remove(filepath.Join(h.cfg.DataDir, f))
	}
	st, msg := "ok", ""
	if failure != nil {
		st, msg = "fail", clipText(publicError(failure), 500)
	}
	var by, from, to string
	err := h.db.QueryRow(ctx, "update updates set status = $2, error = nullif($3, ''), finished_at = now() where id = $1 and status in ('backup', 'installing') returning started_by, from_version, to_version", id, st, msg).Scan(&by, &from, &to)
	if err != nil {
		if !errors.Is(err, pgx.ErrNoRows) {
			slog.Error("the end of an update could not be recorded", "error", err)
		}
		return
	}
	h.auditAs(ctx, nil, by, "update.finish", to, map[string]string{"from": from}, failure)
	slog.Info("update finished", "from", from, "to", to, "ok", failure == nil, "error", msg)
}

// endLateUpdates gives up on an installer that says it failed, or that took the order and never delivered.
func (h *Hub) endLateUpdates(ctx context.Context) {
	var id int64
	var status, to string
	var test, quiet, late bool
	if h.db.QueryRow(ctx, `select id, status, to_version, from_version = to_version, coalesce(installing_at, started_at) < now() - interval '2 minutes', coalesce(installing_at, started_at) < now() - $1::interval
		from updates where status in ('backup', 'installing')`, updateWait).Scan(&id, &status, &to, &test, &quiet, &late) != nil {
		return
	}
	if status == "backup" { // the database was away when its end should have been written down
		if quiet && h.updates.live.Load() != id {
			h.endUpdate(ctx, id, errors.New(stoppedEarly))
		}
		return
	}
	u, err := h.loadUpdates(ctx)
	if err != nil {
		return
	}
	b, err := os.ReadFile(filepath.Join(h.cfg.DataDir, updateFailed))
	_, waiting := os.Stat(filepath.Join(h.cfg.DataDir, updateRequest))
	_, done := os.Stat(filepath.Join(h.cfg.DataDir, updateDone))
	switch {
	case err == nil:
		h.endUpdate(ctx, id, errors.New("The installation failed. "+tail(string(b), 400)))
	case quiet && waiting == nil:
		h.endUpdate(ctx, id, errors.New("The helper on this server does not answer. Set it up with: install.sh --auto-update"))
	case test && done == nil:
		h.endUpdate(ctx, id, nil)
	case test && quiet && u.Kind != "helper" && u.Kind != "coolify": // these two tell: one says so, the other always restarts
		h.endUpdate(ctx, id, nil)
	case late:
		h.endUpdate(ctx, id, errors.New("Version "+to+" did not start within 15 minutes. Look at the log of the last deployment."))
	}
}

// pinned is the version somebody fixed in the environment: the installer would fetch the same images again.
func pinned() string {
	if v := env("VERSION", "latest"); v != "latest" {
		return v
	}
	return ""
}

func (h *Hub) updateReady(u *updateSettings) error {
	switch {
	case Version == "dev":
		return &httpError{409, "update_dev", "This is a development build; updates are for released versions"}
	case pinned() != "":
		return &httpError{409, "update_pinned", "This installation is fixed to version " + pinned() + " by BASEHIVE_VERSION. Remove that line to receive updates."}
	case u.Kind == "":
		return &httpError{409, "update_no_installer", "Choose first how this server is updated"}
	}
	return nil
}

// beginUpdate records the update and returns its id; a second one at the same time is refused by the index.
func (h *Hub) beginUpdate(ctx context.Context, actor, to string) (id int64, err error) {
	err = h.db.QueryRow(ctx, "insert into updates(from_version, to_version, started_by, status) values ($1, $2, $3, 'backup') on conflict do nothing returning id", Version, to, actor).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		err = &httpError{409, "update_running", "An update is already running"}
	}
	h.updates.live.Store(id)
	h.auditAs(ctx, nil, actor, "update.start", to, map[string]string{"from": Version}, err)
	return id, err
}

// install hands over to the installer. If all goes well, this process is stopped a moment later and the new one reports.
func (h *Hub) install(ctx context.Context, id int64, u *updateSettings, to string) {
	// A project that is being created, copied or restored would be cut off
	h.provision.Lock()
	defer h.provision.Unlock()
	if _, err := h.db.Exec(ctx, "update updates set status = 'installing', installing_at = now() where id = $1", id); err != nil {
		h.endUpdate(ctx, id, err)
		return
	}
	// If this process is being stopped, the installer has begun: the next start tells how it went
	if err := h.callInstaller(ctx, u, to); err != nil && ctx.Err() == nil {
		h.endUpdate(ctx, id, err)
	}
}

// updateNow makes a backup of everything and installs the version. test: the same version again, without a backup.
// Installers fetch the newest images, whatever version is asked for, so the list must be fresh: nobody should get a version
// they have not seen.
func (h *Hub) updateNow(ctx context.Context, actor string, u *updateSettings, to string, test bool) error {
	if err := h.updateReady(u); err != nil {
		return err
	}
	if err := h.checkReleases(ctx); err != nil {
		var he *httpError
		if errors.As(err, &he) {
			return err
		}
		return &httpError{502, "update_check", "Could not look for new versions: " + err.Error()}
	}
	newer := h.newerReleases()
	if test && len(newer) > 0 {
		return &httpError{409, "update_waiting", "A newer version is waiting, and the test would install it. Install it instead."}
	}
	if !test && (len(newer) == 0 || newer[0].Version != to) { // the page was open while another version came out
		return &httpError{409, "update_gone", "This is not the newest version any more. Look at the list again."}
	}
	id, err := h.beginUpdate(ctx, actor, to)
	if err != nil {
		return err
	}
	go func() {
		defer h.updates.live.Store(0)
		ctx := h.ctx
		if !test {
			if err := h.backupAll(ctx, "update", actor); err != nil {
				h.endUpdate(ctx, id, fmt.Errorf("Nothing was installed, because the backup failed: %w", err))
				return
			}
		}
		h.install(ctx, id, u, to)
	}()
	return nil
}

// nightlyUpdate runs right after the nightly backup, which takes the place of the backup before an update.
func (h *Hub) nightlyUpdate(ctx context.Context, backups error) {
	u, err := h.loadUpdates(ctx)
	if err != nil || u.Auto == "off" || h.updateReady(u) != nil {
		return
	}
	if h.checkReleases(ctx) != nil { // the installer fetches the newest images, and nobody knows what they are
		return
	}
	to, ok := autoTarget(u.Auto, h.newerReleases())
	if !ok {
		return
	}
	id, err := h.beginUpdate(ctx, "scheduler", to)
	if err != nil {
		return
	}
	defer h.updates.live.Store(0)
	if backups != nil {
		h.endUpdate(ctx, id, fmt.Errorf("Nothing was installed, because the backup failed: %w", backups))
		return
	}
	h.install(ctx, id, u, to)
}

// autoTarget picks the newest version if the setting allows the whole way there. The images of the newest release are the
// only ones an installer fetches, so "fixes" waits as soon as a version with new features is out.
func autoTarget(auto string, newer []release) (string, bool) {
	now, _ := parseVersion(Version)
	if len(newer) == 0 || slices.ContainsFunc(newer, func(r release) bool { return r.Manual }) {
		return "", false
	}
	to, _ := parseVersion(newer[0].Version)
	return newer[0].Version, auto == "all" || auto == "fixes" && to.fixOf(now)
}

// updateLoop looks once a day, for the first time a few minutes after the start.
func (h *Hub) updateLoop(ctx context.Context) {
	if h.cfg.UpdateURL == "" {
		return
	}
	h.updates.mu.Lock()
	wait := max(time.Until(h.updates.check.At.Add(24*time.Hour)), time.Minute)
	h.updates.mu.Unlock()
	for {
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
		if err := h.checkReleases(ctx); err != nil && ctx.Err() == nil {
			slog.Warn("could not look for new versions", "error", err)
		}
		wait = 24 * time.Hour
	}
}

// ---- the night ----

// night is the hour of the backup and of automatic updates. Saved in the panel; until then the environment counts.
type night struct {
	Hour int    `json:"hour"`
	Zone string `json:"zone"`
	loc  *time.Location
}

func (n *night) check() error {
	loc, err := time.LoadLocation(n.Zone)
	if err != nil || n.Zone == "" || n.Zone == "Local" {
		return &httpError{400, "bad_zone", "This is not a known time zone (for example Europe/Berlin)"}
	}
	if n.Hour < 0 || n.Hour > 23 {
		return &httpError{400, "bad_hour", "The hour must be between 0 and 23"}
	}
	n.loc = loc
	return nil
}

// next is the coming quarter past the hour. A day on which the clock skips that hour uses the hour after it.
func (n *night) next(now time.Time) time.Time {
	now = now.In(n.loc)
	for d := 0; ; d++ {
		if t := time.Date(now.Year(), now.Month(), now.Day()+d, n.Hour, 15, 0, 0, n.loc); t.After(now) {
			return t
		}
	}
}

func (h *Hub) loadNight(ctx context.Context) error {
	n := &night{Hour: h.cfg.BackupHour, Zone: h.cfg.TZ.String(), loc: h.cfg.TZ}
	if err := h.loadSetting(ctx, "night", n); err != nil {
		return err
	}
	if err := n.check(); err != nil { // the environment has an hour that does not exist
		n = &night{Hour: 3, Zone: "UTC", loc: time.UTC}
	}
	h.night.Store(n)
	return nil
}

// ---- management API ----

// updateRoutes: the permission "server" is never given to an agent, so only administrators get here.
func (h *Hub) updateRoutes(on func(pattern, scope string, fn adminFn)) {
	view := func(ctx context.Context) (any, error) {
		h.endLateUpdates(ctx) // whoever watches should not wait for the next minute
		u, err := h.loadUpdates(ctx)
		if err != nil {
			return nil, err
		}
		history, err := h.rowsJSON(ctx, "select id, from_version, to_version, started_by, status, error, started_at, finished_at from updates order by id desc limit 20")
		if err != nil {
			return nil, err
		}
		h.updates.mu.Lock()
		c := h.updates.check
		h.updates.mu.Unlock()
		out := map[string]any{"version": Version, "enabled": h.cfg.UpdateURL != "", "checked_at": nil, "error": c.Error, "newer": h.newerReleases(), "settings": u, "has_token": u.token != "", "chosen": u.saved || h.cfg.UpdateURL == "" || pinned() != "",
			"night": h.night.Load(), "history": history, "blocked": nil, "helper_seen": helperSeen(h.cfg.DataDir), "suggested": suggestedInstaller()}
		if !c.At.IsZero() {
			out["checked_at"] = c.At
		}
		if err := h.updateReady(u); err != nil {
			out["blocked"] = map[string]string{"code": err.(*httpError).code, "message": err.Error()}
		}
		if to, ok := autoTarget(u.Auto, h.newerReleases()); ok && out["blocked"] == nil {
			out["tonight"] = map[string]any{"version": to, "at": h.night.Load().next(time.Now())}
		}
		return out, nil
	}
	on("GET /updates", "server", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		return view(ctx)
	})
	on("POST /updates/check", "server", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		if err := h.checkReleases(ctx); err != nil {
			var he *httpError
			if errors.As(err, &he) {
				return nil, err
			}
			return nil, &httpError{502, "update_check", "Could not look for new versions: " + err.Error()}
		}
		return view(ctx)
	})
	on("PUT /settings/updates", "server", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		in, err := body[struct {
			updateSettings
			Token string `json:"token"`
			Check bool   `json:"check"` // try the key even if nothing about it has changed
		}](w, r, 16<<10)
		if err != nil {
			return nil, err
		}
		old, err := h.loadUpdates(ctx)
		if err != nil {
			return nil, err
		}
		u := &in.updateSettings
		u.token = strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(in.Token), "Bearer "))
		typed := u.token != ""
		if u.token == "" && u.Kind == old.Kind && strings.TrimRight(strings.TrimSpace(u.URL), "/") == old.URL { // a stored key only goes to the address it was entered for
			u.token = old.token
		}
		if err := u.check(); err != nil {
			return nil, err
		}
		if in.Check || typed || u.Kind != old.Kind || u.URL != old.URL || u.Target != old.Target { // a wrong key is found now, not on the night of an update
			if err := tryInstaller(ctx, u); err != nil {
				return nil, err
			}
		}
		ctx, stop := settled(ctx)
		defer stop()
		b, _ := json.Marshal(updateSecret{u.token, u.URL})
		sealed, err := seal(h.cfg.Secret, "updates", b)
		if err != nil {
			return nil, err
		}
		if _, err = h.db.Exec(ctx, "insert into secrets(key, value) values ('updates', $1) on conflict (key) do update set value = excluded.value, updated_at = now()", sealed); err == nil {
			err = h.saveSetting(ctx, "updates", u.public())
		}
		h.auditAs(ctx, nil, p.Name, "settings.updates", "", u.public(), err)
		if err != nil {
			return nil, err
		}
		return view(ctx)
	})
	on("PUT /settings/night", "server", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		n, err := body[night](w, r, 1<<10)
		if err != nil {
			return nil, err
		}
		if err := n.check(); err != nil {
			return nil, err
		}
		err = h.saveSetting(ctx, "night", n)
		h.auditAs(ctx, nil, p.Name, "settings.night", "", n, err)
		if err != nil {
			return nil, err
		}
		h.night.Store(&n)
		select {
		case h.nightWake <- struct{}{}:
		default:
		}
		return view(ctx)
	})
	on("POST /updates/install", "server", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		in, err := body[struct{ Version string }](w, r, 1<<10)
		if err != nil {
			return nil, err
		}
		u, err := h.loadUpdates(ctx)
		if err != nil {
			return nil, err
		}
		if err := h.updateNow(ctx, p.Name, u, in.Version, false); err != nil {
			return nil, err
		}
		return view(ctx)
	})
	// The deployment failed over there: no need to wait for the rest of the 15 minutes before the next attempt
	on("POST /updates/cancel", "server", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		var id int64
		err := h.db.QueryRow(ctx, "select id from updates where status = 'installing'").Scan(&id)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, &httpError{409, "update_none", "No installation is under way"}
		}
		if err != nil {
			return nil, err
		}
		h.endUpdate(ctx, id, errors.New("Stopped waiting for the installer"))
		return view(ctx)
	})
	// Installs the running version again: shows that the installer works before a night depends on it
	on("POST /updates/test", "server", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		u, err := h.loadUpdates(ctx)
		if err != nil {
			return nil, err
		}
		if err := h.updateNow(ctx, p.Name, u, Version, true); err != nil {
			return nil, err
		}
		return view(ctx)
	})
}
