package app

import (
	"archive/tar"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

// Off-site copies: every finished backup is sent to an S3-compatible bucket in the background, so that it survives
// the loss of the server. Objects: <prefix>/projects/<address>-<id>/<backup>.tar[.enc] and <prefix>/control/<time>.dump[.enc]

type offsiteSettings struct {
	Enabled  bool   `json:"enabled"`
	Endpoint string `json:"endpoint"`
	Region   string `json:"region"`
	Bucket   string `json:"bucket"`
	Prefix   string `json:"prefix"`
	Key      string `json:"access_key"`
	Encrypt  bool   `json:"encrypt"` // with a key derived from BASEHIVE_SECRET
	KeepDays int    `json:"keep_days"`
	secret   string
}

func (o *offsiteSettings) client() *s3Client {
	return &s3Client{endpoint: o.Endpoint, region: o.Region, bucket: o.Bucket, key: o.Key, secret: o.secret}
}

func (o *offsiteSettings) path(p ...string) string {
	return path.Join(append([]string{o.Prefix}, p...)...)
}

var bucketName = regexp.MustCompile(`^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$`)

func (o *offsiteSettings) check() error {
	bad := func(m string) error { return &httpError{400, "bad_offsite", m} }
	for _, s := range []*string{&o.Endpoint, &o.Region, &o.Bucket, &o.Prefix, &o.Key} {
		*s = strings.TrimSpace(*s)
	}
	o.Endpoint, o.Prefix = strings.TrimRight(o.Endpoint, "/"), strings.Trim(o.Prefix, "/")
	if o.Region == "" {
		o.Region = "auto"
	}
	if u, err := url.Parse(o.Endpoint); err != nil || u.Host == "" || u.Scheme != "https" && u.Scheme != "http" || u.User != nil || u.RawQuery != "" {
		return bad("The storage address must look like https://s3.eu-central-1.amazonaws.com")
	}
	if !bucketName.MatchString(o.Bucket) {
		return bad("The bucket name is not valid")
	}
	if !regexp.MustCompile(`^[A-Za-z0-9_/.-]{0,200}$`).MatchString(o.Prefix) || strings.Contains(o.Prefix, "..") || !regexp.MustCompile(`^[a-z0-9-]{1,50}$`).MatchString(o.Region) {
		return bad("The folder or the region is not valid")
	}
	if o.Key == "" || o.secret == "" || strings.ContainsAny(o.Key, " \r\n/,") {
		return bad("Enter the access key and the secret key of the bucket")
	}
	if o.KeepDays < 1 || o.KeepDays > 3650 {
		return bad("Copies can be kept for 1 to 3650 days")
	}
	return nil
}

func (h *Hub) loadOffsite(ctx context.Context) (*offsiteSettings, error) {
	o := &offsiteSettings{Encrypt: true, KeepDays: 30}
	var b, sealed []byte
	err := h.db.QueryRow(ctx, "select (select value from settings where key = 'offsite'), (select value from secrets where key = 'offsite')").Scan(&b, &sealed)
	if err != nil || b == nil {
		return o, err
	}
	if err := json.Unmarshal(b, o); err != nil {
		return nil, err
	}
	if s, err := open(h.cfg.Secret, "offsite", sealed); err == nil {
		o.secret = string(s)
	}
	return o, nil
}

func (h *Hub) saveOffsite(ctx context.Context, o *offsiteSettings) error {
	b, _ := json.Marshal(o)
	sealed, err := seal(h.cfg.Secret, "offsite", []byte(o.secret))
	if err != nil {
		return err
	}
	return pgx.BeginFunc(ctx, h.db, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "insert into settings(key, value) values ('offsite', $1) on conflict (key) do update set value = excluded.value, updated_at = now()", b); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, "insert into secrets(key, value) values ('offsite', $1) on conflict (key) do update set value = excluded.value, updated_at = now()", sealed)
		return err
	})
}

// ---- encryption of a stream ----
// "BHIVE1" + 16 random bytes, then blocks of 4-byte length + AES-256-GCM. The nonce counts the blocks and marks the last
// one: blocks can neither be reordered nor cut off at the end without being noticed.

const sealMagic, sealBlock = "BHIVE1", 64 << 10

func streamCipher(secret string, salt []byte) (cipher.AEAD, error) {
	b, err := aes.NewCipher(derive(secret, "backup:"+string(salt)))
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(b)
}

func blockNonce(i uint64, last bool) []byte {
	n := make([]byte, 12)
	binary.BigEndian.PutUint64(n[3:11], i)
	if last {
		n[11] = 1
	}
	return n
}

func sealStream(dst io.Writer, src io.Reader, secret string) error {
	salt := make([]byte, 16)
	rand.Read(salt)
	g, err := streamCipher(secret, salt)
	if err != nil {
		return err
	}
	if _, err := dst.Write(append([]byte(sealMagic), salt...)); err != nil {
		return err
	}
	buf, next := make([]byte, sealBlock), make([]byte, sealBlock)
	n, err := io.ReadFull(src, buf)
	for i := uint64(0); ; i++ {
		if err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) {
			return err
		}
		m := 0
		last := err != nil
		if !last {
			m, err = io.ReadFull(src, next)
			if err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) {
				return err
			}
			last = m == 0
		}
		out := g.Seal(make([]byte, 4, n+32), blockNonce(i, last), buf[:n], nil)
		binary.BigEndian.PutUint32(out, uint32(len(out)-4))
		if _, werr := dst.Write(out); werr != nil {
			return werr
		}
		if last {
			return nil
		}
		buf, next, n = next, buf, m
	}
}

var errSealed = errors.New("the copy could not be decrypted: it was made with another BASEHIVE_SECRET, or it is damaged")

func openStream(dst io.Writer, src io.Reader, secret string) error {
	head := make([]byte, len(sealMagic)+16)
	if _, err := io.ReadFull(src, head); err != nil || string(head[:len(sealMagic)]) != sealMagic {
		return errSealed
	}
	g, err := streamCipher(secret, head[len(sealMagic):])
	if err != nil {
		return err
	}
	size, buf := make([]byte, 4), make([]byte, sealBlock+g.Overhead())
	for i := uint64(0); ; i++ {
		if _, err := io.ReadFull(src, size); err != nil {
			return errors.New("the copy is incomplete")
		}
		n := binary.BigEndian.Uint32(size)
		if int(n) > len(buf) {
			return errSealed
		}
		if _, err := io.ReadFull(src, buf[:n]); err != nil {
			return errors.New("the copy is incomplete")
		}
		last := false
		p, err := g.Open(nil, blockNonce(i, false), buf[:n], nil)
		if err != nil {
			if p, err = g.Open(nil, blockNonce(i, true), buf[:n], nil); err != nil {
				return errSealed
			}
			last = true
		}
		if _, err := dst.Write(p); err != nil {
			return err
		}
		if last {
			return nil
		}
	}
}

// DecryptCopy opens an encrypted copy that was downloaded from the bucket by hand.
func DecryptCopy(cfg *Config, dst io.Writer, src io.Reader) error {
	return openStream(dst, src, cfg.Secret)
}

// ---- sending ----

var backupFiles = []string{"project.json", "extras.json", "basehive.dump.sha256", "basehive.dump", "storage.tar.gz"}

func (h *Hub) offsitePut(ctx context.Context, o *offsiteSettings, key string, write func(io.Writer) error) (int64, error) {
	pr, pw := io.Pipe()
	go func() {
		if !o.Encrypt {
			pw.CloseWithError(write(pw))
			return
		}
		ir, iw := io.Pipe()
		go func() { iw.CloseWithError(write(iw)) }()
		err := sealStream(pw, ir, h.cfg.Secret)
		ir.CloseWithError(err)
		pw.CloseWithError(err)
	}()
	if o.Encrypt {
		key += ".enc"
	}
	n, err := o.client().put(ctx, key, pr)
	pr.CloseWithError(errors.New("upload ended"))
	return n, err
}

func (h *Hub) pokeOffsite() {
	select {
	case h.offsiteWake <- struct{}{}:
	default:
	}
}

// offsiteLoop sends what is not in the bucket yet: right after a backup, and once an hour whatever failed before.
func (h *Hub) offsiteLoop(ctx context.Context) {
	t := time.NewTicker(time.Hour)
	defer t.Stop()
	for {
		if err := h.offsiteRun(ctx); err != nil && ctx.Err() == nil {
			slog.Error("off-site copy failed", "error", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		case <-h.offsiteWake:
		}
	}
}

func (h *Hub) offsiteRun(ctx context.Context) error {
	h.offsiteBusy.Lock()
	defer h.offsiteBusy.Unlock()
	o, err := h.loadOffsite(ctx)
	if err != nil || !o.Enabled {
		return err
	}
	rows, err := h.db.Query(ctx, `select b.project_id::text, b.id, p.ref, p.dir from backups b join projects p on p.id = b.project_id
		where b.status = 'ok' and b.offsite_at is null and b.started_at > now() - interval '14 days' order by b.started_at`)
	if err != nil {
		return err
	}
	type item struct{ Project, ID, Ref, Dir string }
	l, err := pgx.CollectRows(rows, pgx.RowToStructByPos[item])
	if err != nil {
		return err
	}
	var failed error
	for _, x := range l {
		dir := filepath.Join(h.cfg.DataDir, x.Dir, "backups", x.ID)
		if _, err := os.Stat(filepath.Join(dir, "basehive.dump")); err != nil {
			continue
		}
		t, cancel := context.WithTimeout(ctx, 6*time.Hour)
		_, err := h.offsitePut(t, o, o.path("projects", x.Ref+"-"+x.Project[:8], x.ID+".tar"), func(w io.Writer) error {
			tw := tar.NewWriter(w)
			for _, f := range backupFiles {
				if err := addFile(tw, filepath.Join(dir, f), f); err != nil && !errors.Is(err, os.ErrNotExist) {
					return err
				}
			}
			return tw.Close()
		})
		cancel()
		if err != nil {
			failed = err
			h.db.Exec(context.WithoutCancel(ctx), "update backups set offsite_error = $3 where project_id = $1 and id = $2", x.Project, x.ID, clipText(err.Error(), 300))
			break // the next one would most likely fail as well; tried again in an hour
		}
		if _, err := h.db.Exec(ctx, "update backups set offsite_at = now(), offsite_error = null where project_id = $1 and id = $2", x.Project, x.ID); err != nil {
			return err
		}
	}
	if failed == nil {
		failed = h.offsiteControl(ctx, o)
	}
	if failed == nil {
		failed = h.offsitePrune(ctx, o)
	}
	st := map[string]any{"at": time.Now().UTC(), "error": ""}
	if failed != nil {
		st["error"] = clipText(failed.Error(), 300)
		h.auditAs(ctx, nil, "scheduler", "backup.offsite", "", nil, failed)
	}
	b, _ := json.Marshal(st)
	h.db.Exec(context.WithoutCancel(ctx), "insert into settings(key, value) values ('offsite_status', $1) on conflict (key) do update set value = excluded.value, updated_at = now()", b)
	return failed
}

// offsiteControl sends the newest dump of the control database: projects, team and settings.
func (h *Hub) offsiteControl(ctx context.Context, o *offsiteSettings) error {
	l, _ := filepath.Glob(filepath.Join(h.cfg.DataDir, "control-backups", "*.dump"))
	if len(l) == 0 {
		return nil
	}
	f := l[len(l)-1]
	name := filepath.Base(f)
	var sent string
	h.db.QueryRow(ctx, "select value #>> '{}' from settings where key = 'offsite_control'").Scan(&sent)
	if sent == name {
		return nil
	}
	if _, err := h.offsitePut(ctx, o, o.path("control", name), func(w io.Writer) error {
		in, err := os.Open(f)
		if err != nil {
			return err
		}
		defer in.Close()
		_, err = io.Copy(w, in)
		return err
	}); err != nil {
		return err
	}
	b, _ := json.Marshal(name)
	_, err := h.db.Exec(ctx, "insert into settings(key, value) values ('offsite_control', $1) on conflict (key) do update set value = excluded.value, updated_at = now()", b)
	return err
}

type offsiteCopy struct {
	Key     string    `json:"key"`
	Project string    `json:"project"` // address at the time of the backup
	Folder  string    `json:"-"`
	Backup  string    `json:"backup"`
	Kind    string    `json:"kind"`
	At      time.Time `json:"at"`
	Bytes   int64     `json:"bytes"`
	Sealed  bool      `json:"encrypted"`
}

func (h *Hub) offsiteList(ctx context.Context, o *offsiteSettings) ([]offsiteCopy, error) {
	pre := o.path("projects") + "/"
	l, err := o.client().list(ctx, pre)
	if err != nil {
		return nil, err
	}
	out := []offsiteCopy{}
	for _, x := range l {
		folder, file, ok := strings.Cut(strings.TrimPrefix(x.Key, pre), "/")
		file, sealed := strings.CutSuffix(file, ".enc")
		id, isTar := strings.CutSuffix(file, ".tar")
		if !ok || !isTar || !backupID.MatchString(id) || len(folder) < 10 {
			continue
		}
		stamp, kind, _ := strings.Cut(id, "-")
		at, err := time.Parse("20060102T150405", stamp)
		if err != nil {
			continue
		}
		out = append(out, offsiteCopy{x.Key, folder[:len(folder)-9], folder, id, kind, at, x.Size, sealed})
	}
	slices.SortFunc(out, func(a, b offsiteCopy) int { return b.At.Compare(a.At) })
	return out, nil
}

// offsitePrune deletes nightly copies older than keep_days, but never the newest three of a project.
func (h *Hub) offsitePrune(ctx context.Context, o *offsiteSettings) error {
	limit := time.Now().AddDate(0, 0, -o.KeepDays)
	l, err := h.offsiteList(ctx, o)
	if err != nil {
		return err
	}
	seen := map[string]int{}
	var drop []string
	for _, x := range l {
		if seen[x.Folder]++; seen[x.Folder] > 3 && x.Kind == "nightly" && x.At.Before(limit) {
			drop = append(drop, x.Key)
		}
	}
	ctl, err := o.client().list(ctx, o.path("control")+"/")
	if err != nil {
		return err
	}
	slices.SortFunc(ctl, func(a, b s3Object) int { return strings.Compare(b.Key, a.Key) })
	for i, x := range ctl {
		if i >= 3 && x.LastModified.Before(limit) && strings.Contains(path.Base(x.Key), ".dump") {
			drop = append(drop, x.Key)
		}
	}
	for _, k := range drop {
		if _, _, err := o.client().call(ctx, "DELETE", k, nil, nil); err != nil {
			return err
		}
	}
	return nil
}

// fetchOffsite brings a copy back into an empty folder. secret: BASEHIVE_SECRET of the server that made it.
func (h *Hub) fetchOffsite(ctx context.Context, o *offsiteSettings, key, secret, dir string) error {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	res, err := o.client().do(ctx, "GET", key, nil, nil)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	var src io.Reader = res.Body
	if strings.HasSuffix(key, ".enc") {
		pr, pw := io.Pipe()
		defer pr.Close()
		go func() { pw.CloseWithError(openStream(pw, res.Body, secret)) }()
		src = pr
	}
	tr := tar.NewReader(src)
	for {
		x, err := tr.Next()
		if errors.Is(err, io.EOF) {
			// read to the end: only then the last block has proven that nothing is missing
			_, err = io.Copy(io.Discard, src)
			return err
		}
		if err != nil {
			return err
		}
		if !slices.Contains(backupFiles, x.Name) || x.Typeflag != tar.TypeReg {
			return errors.New("unexpected file name in the archive")
		}
		f, err := os.OpenFile(filepath.Join(dir, x.Name), os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0o600)
		if err != nil {
			return err
		}
		_, err = io.Copy(f, tr)
		if err = errors.Join(err, f.Close()); err != nil {
			return err
		}
	}
}

func (h *Hub) offsiteRoutes(on func(pattern, scope string, fn adminFn)) {
	human := func(p *principal) error {
		if p.Kind == "agent" {
			return &httpError{403, "human_only", "Only a person can change where backups are sent"}
		}
		return nil
	}
	view := func(ctx context.Context, o *offsiteSettings) (any, error) {
		var st json.RawMessage
		var waiting int
		err := h.db.QueryRow(ctx, "select (select value from settings where key = 'offsite_status'), (select count(*) from backups where status = 'ok' and offsite_at is null and started_at > now() - interval '14 days')").Scan(&st, &waiting)
		return map[string]any{"settings": o, "has_secret": o.secret != "", "status": st, "waiting": waiting}, err
	}
	on("GET /settings/offsite", "server", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		o, err := h.loadOffsite(ctx)
		if err != nil {
			return nil, err
		}
		return view(ctx, o)
	})
	// Saving tries the bucket first: a small object is written, read back and deleted
	on("PUT /settings/offsite", "server", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		if err := human(p); err != nil {
			return nil, err
		}
		in, err := body[struct {
			Settings   *offsiteSettings
			Secret_key string
		}](w, r, 16<<10)
		if err != nil {
			return nil, err
		}
		if in.Settings == nil {
			return nil, &httpError{400, "empty", "Nothing to save"}
		}
		o := in.Settings
		old, err := h.loadOffsite(ctx)
		if err != nil {
			return nil, err
		}
		// A stored key must not be sent to another address than the one it was entered for
		if o.secret = strings.TrimSpace(in.Secret_key); o.secret == "" && strings.TrimRight(o.Endpoint, "/") == old.Endpoint {
			o.secret = old.secret
		}
		if o.Enabled || o.secret != "" { // turning it off must work even if the stored key can no longer be read
			if err := o.check(); err != nil {
				return nil, err
			}
		}
		if o.Enabled {
			if err := h.offsiteTry(ctx, o); err != nil {
				return nil, &httpError{400, "offsite_failed", "The bucket could not be used: " + clipText(err.Error(), 300)}
			}
		}
		err = h.saveOffsite(ctx, o)
		h.auditAs(ctx, nil, p.Name, "settings.offsite", o.Bucket, map[string]any{"enabled": o.Enabled, "encrypt": o.Encrypt, "keep_days": o.KeepDays}, err)
		if err != nil {
			return nil, err
		}
		h.pokeOffsite()
		return view(ctx, o)
	})
	on("GET /settings/offsite/copies", "server", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		o, err := h.loadOffsite(ctx)
		if err != nil {
			return nil, err
		}
		if o.Endpoint == "" || o.secret == "" {
			return []offsiteCopy{}, nil
		}
		l, err := h.offsiteList(ctx, o)
		if err != nil {
			return nil, &httpError{400, "offsite_failed", "The bucket could not be used: " + clipText(err.Error(), 300)}
		}
		return l, nil
	})
	on("POST /settings/offsite/run", "server", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		if err := h.offsiteRun(ctx); err != nil {
			return nil, &httpError{400, "offsite_failed", "The bucket could not be used: " + clipText(err.Error(), 300)}
		}
		o, err := h.loadOffsite(ctx)
		if err != nil {
			return nil, err
		}
		return view(ctx, o)
	})
}

func (h *Hub) offsiteTry(ctx context.Context, o *offsiteSettings) error {
	ctx, cancel := context.WithTimeout(ctx, 40*time.Second)
	defer cancel()
	c, k, want := o.client(), o.path("basehive-test-"+randToken(6)), randToken(16)
	if _, err := c.put(ctx, k, strings.NewReader(want)); err != nil {
		return err
	}
	got, _, err := c.call(ctx, "GET", k, nil, nil)
	if err != nil {
		return fmt.Errorf("reading: %w", err)
	}
	if string(got) != want {
		return errors.New("the storage returned something else than was written")
	}
	if _, err := c.list(ctx, k); err != nil {
		return fmt.Errorf("listing: %w", err)
	}
	if _, _, err := c.call(ctx, "DELETE", k, nil, nil); err != nil {
		return fmt.Errorf("deleting: %w", err)
	}
	return nil
}
