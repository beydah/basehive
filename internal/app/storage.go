package app

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/beydah/basehive/internal/rest"
)

// Files are stored under a random version id (storage/ab/<uuid>); the name given by a user is never used
// in a path on disk. Permissions are checked with the row policies on storage.objects.

type storageError struct {
	status        int
	code, message string
}

func (e *storageError) Error() string { return e.message }

func sErr(status int, code, msg string) *storageError { return &storageError{status, code, msg} }

func (s *Server) storageFail(w http.ResponseWriter, err error) {
	var se *storageError
	if !errors.As(err, &se) {
		var mb *http.MaxBytesError
		var ae *rest.APIError
		switch {
		case errors.As(err, &ae):
			se = sErr(ae.Status, ae.Code, ae.Message)
		case errors.As(err, &mb):
			se = sErr(413, "Payload too large", "The object exceeded the maximum allowed size")
		case errors.Is(err, pgx.ErrNoRows):
			se = sErr(404, "not_found", "Object not found")
		case pgCode(err) == "42501":
			se = sErr(403, "Unauthorized", "new row violates row-level security policy")
		case isUnique(err):
			se = sErr(409, "Duplicate", "The resource already exists")
		case pgCode(err) == "23503":
			se = sErr(404, "Bucket not found", "Bucket not found")
		case pgCode(err) == "23514":
			se = sErr(400, "InvalidKey", "Invalid name")
		default:
			slog.Error("file storage", "error", err)
			se = sErr(500, "internal", "Internal error")
		}
	}
	writeJSON(w, se.status, map[string]string{"statusCode": strconv.Itoa(se.status), "error": se.code, "message": se.message})
}

func cleanName(n string) (string, error) {
	n = strings.TrimPrefix(n, "/")
	if n == "" || len(n) > 900 || !utf8.ValidString(n) || strings.ContainsFunc(n, func(r rune) bool { return r < 0x20 || r == 0x7f || r == '\\' }) {
		return "", sErr(400, "InvalidKey", "Invalid key")
	}
	for _, p := range strings.Split(n, "/") {
		if p == "" || p == "." || p == ".." {
			return "", sErr(400, "InvalidKey", "Invalid key")
		}
	}
	return n, nil
}

func (s *Server) filePath(version string) string {
	if !isUUID(version) {
		panic("invalid version id")
	}
	return filepath.Join(s.cfg.DataDir, "storage", version[:2], version)
}

type bucket struct {
	ID        string    `json:"id"`
	Name      string    `json:"name"`
	Owner     string    `json:"owner"`
	Public    bool      `json:"public"`
	SizeLimit *int64    `json:"file_size_limit"`
	Mime      []string  `json:"allowed_mime_types"`
	CreatedAt time.Time `json:"created_at"`
	UpdatedAt time.Time `json:"updated_at"`
}

const bucketCols = "id, name, coalesce(owner::text, ''), public, file_size_limit, allowed_mime_types, created_at, updated_at"

func scanBucket(r pgx.Row) (*bucket, error) {
	b := &bucket{}
	err := r.Scan(&b.ID, &b.Name, &b.Owner, &b.Public, &b.SizeLimit, &b.Mime, &b.CreatedAt, &b.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, sErr(404, "Bucket not found", "Bucket not found")
	}
	return b, err
}

type bucketIn struct {
	ID     string   `json:"id"`
	Name   string   `json:"name"`
	Public *bool    `json:"public"`
	Limit  any      `json:"file_size_limit"`
	Mime   []string `json:"allowed_mime_types"`
}

func sizeLimit(v any) (*int64, error) {
	var n int64
	switch x := v.(type) {
	case nil:
		return nil, nil
	case float64:
		n = int64(x)
	case string:
		u := strings.ToUpper(strings.TrimSpace(x))
		mul := int64(1)
		for suf, m := range map[string]int64{"KB": 1 << 10, "MB": 1 << 20, "GB": 1 << 30} {
			if strings.HasSuffix(u, suf) {
				u, mul = strings.TrimSpace(strings.TrimSuffix(u, suf)), m
				break
			}
		}
		f, err := strconv.ParseInt(u, 10, 64)
		if err != nil || f > 1<<20 && mul > 1 {
			return nil, sErr(400, "invalid_request", "Invalid file size limit")
		}
		n = f * mul
	default:
		return nil, sErr(400, "invalid_request", "Invalid file size limit")
	}
	if n < 0 {
		return nil, sErr(400, "invalid_request", "Invalid file size limit")
	}
	if n == 0 {
		return nil, nil
	}
	return &n, nil
}

func (s *Server) createBucket(ctx context.Context, id Identity, in bucketIn) (*bucket, error) {
	if in.ID == "" {
		in.ID = in.Name
	}
	if in.Name == "" {
		in.Name = in.ID
	}
	lim, err := sizeLimit(in.Limit)
	if err != nil {
		return nil, err
	}
	var b *bucket
	err = s.db.As(ctx, id, func(tx pgx.Tx) (err error) {
		b, err = scanBucket(tx.QueryRow(ctx, "insert into storage.buckets(id, name, public, file_size_limit, allowed_mime_types) values ($1,$2,$3,$4,$5) returning "+bucketCols,
			in.ID, in.Name, in.Public != nil && *in.Public, lim, in.Mime))
		return
	})
	return b, err
}

func (s *Server) dropBucket(ctx context.Context, id Identity, bid string, onlyEmpty bool) error {
	err := s.db.As(ctx, id, func(tx pgx.Tx) error {
		if onlyEmpty {
			_, err := tx.Exec(ctx, "delete from storage.objects where bucket_id = $1", bid)
			return err
		}
		t, err := tx.Exec(ctx, "delete from storage.buckets where id = $1", bid)
		if err == nil && t.RowsAffected() == 0 {
			return sErr(404, "Bucket not found", "Bucket not found")
		}
		if pgCode(err) == "23503" {
			return sErr(409, "InvalidRequest", "The bucket you tried to delete is not empty")
		}
		return err
	})
	s.emptyTrash()
	return err
}

// ---- signed URLs ----

type signedPath struct {
	Op     string `json:"o"` // r: read, w: upload
	Bucket string `json:"b"`
	Name   string `json:"n"`
	Owner  string `json:"u,omitempty"`
	Upsert bool   `json:"x,omitempty"`
	Exp    int64  `json:"e"`
}

func (s *Server) signPath(p signedPath) string {
	b, _ := json.Marshal(p)
	h := hmac.New(sha256.New, derive(s.cfg.Secret, "storage-url"))
	h.Write(b)
	return b64.EncodeToString(b) + "." + b64.EncodeToString(h.Sum(nil))
}

func (s *Server) checkPath(tok, op, bkt, name string) (*signedPath, error) {
	bad := sErr(400, "InvalidSignature", "The signature is invalid or expired")
	a, m, ok := strings.Cut(tok, ".")
	b, e1 := b64.DecodeString(a)
	sig, e2 := b64.DecodeString(m)
	if !ok || e1 != nil || e2 != nil {
		return nil, bad
	}
	h := hmac.New(sha256.New, derive(s.cfg.Secret, "storage-url"))
	h.Write(b)
	var p signedPath
	if !hmac.Equal(h.Sum(nil), sig) || json.Unmarshal(b, &p) != nil || p.Op != op || p.Bucket != bkt || p.Name != name || time.Now().Unix() >= p.Exp {
		return nil, bad
	}
	return &p, nil
}

func escapePath(n string) string { return (&url.URL{Path: n}).EscapedPath() }

// ---- uploads ----

type upload struct {
	Bucket, Name, Type, Cache string
	Upsert                    bool
	Meta                      json.RawMessage
}

// typeOf compares the declared type with the first bytes of the file: HTML cannot be uploaded as an image.
func typeOf(declared string, head []byte) (string, error) {
	sniff, _, _ := mime.ParseMediaType(http.DetectContentType(head))
	d, params, err := mime.ParseMediaType(declared)
	if err != nil || d == "" || d == "application/octet-stream" {
		return sniff, nil
	}
	fam := func(p string) bool { return strings.HasPrefix(d, p) }
	if (fam("image/") || fam("video/") || fam("audio/") || d == "application/pdf") && d != "image/svg+xml" && (sniff == "text/html" || sniff == "text/xml" || strings.HasPrefix(sniff, "text/plain")) {
		return "", sErr(415, "invalid_mime_type", "File content does not match the declared type")
	}
	return mime.FormatMediaType(d, params), nil
}

func (s *Server) store(ctx context.Context, w http.ResponseWriter, id Identity, owner string, up upload, body io.Reader) (string, string, error) {
	name, err := cleanName(up.Name)
	if err != nil {
		return "", "", err
	}
	b, err := s.bucket(ctx, up.Bucket)
	if err != nil {
		return "", "", err
	}
	limit := s.cfg.MaxUpload
	if b.SizeLimit != nil && *b.SizeLimit < limit {
		limit = *b.SizeLimit
	}
	dir := filepath.Join(s.cfg.DataDir, "storage", "tmp")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", "", err
	}
	f, err := os.CreateTemp(dir, "upload-*")
	if err != nil {
		return "", "", err
	}
	defer os.Remove(f.Name())
	defer f.Close()
	h := sha256.New()
	head := make([]byte, 512)
	n, err := io.ReadFull(body, head)
	if err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) {
		return "", "", err
	}
	head = head[:n]
	typ, err := typeOf(up.Type, head)
	if err != nil {
		return "", "", err
	}
	if len(b.Mime) > 0 && !mimeAllowed(b.Mime, typ) {
		return "", "", sErr(415, "invalid_mime_type", "mime type "+typ+" is not supported")
	}
	mw := io.MultiWriter(f, h)
	mw.Write(head)
	size, err := io.Copy(mw, io.LimitReader(body, limit-int64(n)+1))
	if err != nil {
		return "", "", err
	}
	if size += int64(n); size > limit {
		return "", "", sErr(413, "Payload too large", "The object exceeded the maximum allowed size")
	}
	if err := f.Sync(); err != nil {
		return "", "", err
	}
	f.Close()
	ver := newUUID()
	dst := s.filePath(ver)
	if err := os.MkdirAll(filepath.Dir(dst), 0o700); err != nil {
		return "", "", err
	}
	if up.Cache == "" {
		up.Cache = "no-cache"
	} else if _, err := strconv.Atoi(up.Cache); err == nil {
		up.Cache = "max-age=" + up.Cache
	}
	meta, _ := json.Marshal(map[string]any{"eTag": fmt.Sprintf("\"%x\"", h.Sum(nil)[:16]), "size": size, "mimetype": typ, "cacheControl": up.Cache,
		"lastModified": time.Now().UTC().Format(time.RFC3339), "contentLength": size, "httpStatusCode": 200})
	var own *string
	if owner != "" {
		own = &owner
	}
	q := "insert into storage.objects(bucket_id, name, owner, version, metadata, user_metadata, id) values ($1,$2,$3,$4,$5,$6,$7)"
	if up.Upsert {
		q += " on conflict (bucket_id, name) do update set version = excluded.version, metadata = excluded.metadata, user_metadata = excluded.user_metadata, owner = excluded.owner, updated_at = now()"
	}
	var um any
	if len(up.Meta) > 0 {
		um = up.Meta
	}
	oid := newUUID()
	err = s.db.As(ctx, id, func(tx pgx.Tx) (err error) {
		if args := []any{up.Bucket, name, own, ver, meta, um, oid}; up.Upsert { // the file may exist already with an id of its own
			err = tx.QueryRow(ctx, q+" returning id::text", args...).Scan(&oid)
		} else { // "returning" would ask for the right to read, and a policy for writing has to be enough
			_, err = tx.Exec(ctx, q, args...)
		}
		if err != nil {
			return err
		}
		return os.Rename(f.Name(), dst)
	})
	if err != nil {
		os.Remove(dst)
		return "", "", err
	}
	s.emptyTrash()
	return oid, name, nil
}

func mimeAllowed(list []string, t string) bool {
	t, _, _ = mime.ParseMediaType(t)
	for _, m := range list {
		if m == "*/*" || m == t || strings.HasSuffix(m, "/*") && strings.HasPrefix(t, strings.TrimSuffix(m, "*")) {
			return true
		}
	}
	return false
}

func (s *Server) uploadHTTP(w http.ResponseWriter, r *http.Request, id Identity, owner, bkt, name string, upsert bool) {
	r.Body = http.MaxBytesReader(w, r.Body, s.cfg.MaxUpload+1<<20)
	up := upload{Bucket: bkt, Name: name, Upsert: upsert, Type: r.Header.Get("Content-Type"), Cache: strings.TrimPrefix(r.Header.Get("Cache-Control"), "max-age=")}
	if m, err := base64.StdEncoding.DecodeString(r.Header.Get("X-Metadata")); err == nil && json.Valid(m) && len(m) <= 8<<10 {
		up.Meta = m
	}
	body := io.Reader(r.Body)
	if strings.HasPrefix(up.Type, "multipart/form-data") {
		mr, err := r.MultipartReader()
		if err != nil {
			s.storageFail(w, sErr(400, "invalid_request", "Invalid multipart body"))
			return
		}
		body = nil
		for i := 0; i < 10; i++ {
			p, err := mr.NextPart()
			if err != nil {
				break
			}
			if p.FileName() == "" && p.FormName() != "" {
				v, _ := io.ReadAll(io.LimitReader(p, 8<<10))
				switch p.FormName() {
				case "cacheControl":
					up.Cache = string(v)
				case "metadata":
					if json.Valid(v) {
						up.Meta = v
					}
				}
				continue
			}
			up.Type, body = p.Header.Get("Content-Type"), p
			break
		}
		if body == nil {
			s.storageFail(w, sErr(400, "invalid_request", "No file in request"))
			return
		}
	}
	oid, n, err := s.store(r.Context(), w, id, owner, up, body)
	if err != nil {
		s.storageFail(w, err)
		return
	}
	writeJSON(w, 200, map[string]string{"Id": oid, "Key": bkt + "/" + n, "path": n})
}

// ---- serving ----

type object struct {
	ID, Bucket, Name, Version string
	Meta                      struct {
		ETag         string `json:"eTag"`
		Size         int64  `json:"size"`
		Mimetype     string `json:"mimetype"`
		CacheControl string `json:"cacheControl"`
	}
	UserMeta json.RawMessage
	Created  time.Time
	Updated  time.Time
}

type queryer interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}

func findObject(ctx context.Context, q queryer, bkt, name string) (*object, error) {
	o := &object{}
	var m []byte
	err := q.QueryRow(ctx, "select id::text, bucket_id, name, version::text, metadata, user_metadata, created_at, updated_at from storage.objects where bucket_id = $1 and name = $2", bkt, name).
		Scan(&o.ID, &o.Bucket, &o.Name, &o.Version, &m, &o.UserMeta, &o.Created, &o.Updated)
	if err != nil {
		return nil, err
	}
	return o, json.Unmarshal(m, &o.Meta)
}

// bucket and object read for addresses that need no key. The tables belong to the project (people write policies for them), so the
// system role must not query them: see db/project.sql.
func (s *Server) bucket(ctx context.Context, id string) (b *bucket, err error) {
	err = s.db.as(ctx, serviceIdentity, func(tx pgx.Tx) (err error) {
		b, err = scanBucket(tx.QueryRow(ctx, "select "+bucketCols+" from storage.buckets where id = $1", id))
		return
	})
	return
}

func (s *Server) object(ctx context.Context, bkt, name string) (o *object, err error) {
	err = s.db.as(ctx, serviceIdentity, func(tx pgx.Tx) (err error) { o, err = findObject(ctx, tx, bkt, name); return })
	return
}

func inlineSafe(t string) bool {
	t, _, _ = mime.ParseMediaType(t)
	return t != "image/svg+xml" && (strings.HasPrefix(t, "image/") || strings.HasPrefix(t, "video/") || strings.HasPrefix(t, "audio/")) || t == "application/pdf" || t == "text/plain"
}

// serve delivers user files from the same address as the panel; types that could run scripts are therefore downloaded and
// every response carries a sandbox policy.
func (s *Server) serve(w http.ResponseWriter, r *http.Request, o *object, public bool) {
	f, err := os.Open(s.filePath(o.Version))
	if err != nil {
		slog.Error("file missing on disk", "version", o.Version)
		s.storageFail(w, sErr(404, "not_found", "Object not found"))
		return
	}
	defer f.Close()
	h := w.Header()
	h.Set("Content-Type", o.Meta.Mimetype)
	h.Set("ETag", o.Meta.ETag)
	h.Set("Content-Security-Policy", "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox")
	h.Set("Cross-Origin-Resource-Policy", "cross-origin")
	cc := o.Meta.CacheControl
	if !public {
		cc = "private, " + cc
	}
	h.Set("Cache-Control", cc)
	dl, has := r.URL.Query()["download"]
	if has || !inlineSafe(o.Meta.Mimetype) {
		fn := path.Base(o.Name)
		if has && dl[0] != "" {
			fn = path.Base(dl[0])
		}
		h.Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": fn}))
	}
	http.ServeContent(w, r, "", o.Updated, f)
}

// emptyTrash removes the files of deleted records in the background.
func (s *Server) emptyTrash() {
	select {
	case s.trash <- struct{}{}:
	default:
	}
}

func (s *Server) trashLoop(ctx context.Context) {
	t := time.NewTicker(10 * time.Minute)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		case <-s.trash:
		}
		for s.trashBatch(ctx) == trashSize {
		}
	}
}

const trashSize = 1000

// trashBatch removes one batch of deleted files from the disk and returns how many are gone.
func (s *Server) trashBatch(ctx context.Context) (gone int) {
	rows, err := s.db.Sys.Query(ctx, "select version::text from storage.trash limit $1", trashSize)
	if err != nil {
		return 0
	}
	vs, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return 0
	}
	for _, v := range vs {
		if err := os.Remove(s.filePath(v)); err == nil || errors.Is(err, os.ErrNotExist) {
			if _, err := s.db.Sys.Exec(ctx, "delete from storage.trash where version = $1", v); err == nil {
				gone++
			}
		}
	}
	return gone
}

type listIn struct {
	Prefix string `json:"prefix"`
	Search string `json:"search"`
	Limit  int    `json:"limit"`
	Offset int    `json:"offset"`
	SortBy struct{ Column, Order string }
}

func likeEsc(s string) string { return strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(s) }

func listObjects(ctx context.Context, tx pgx.Tx, bkt string, in listIn) (json.RawMessage, error) {
	if in.Limit <= 0 || in.Limit > 1000 {
		in.Limit = 100
	}
	pre := strings.Trim(in.Prefix, "/")
	if pre != "" {
		pre += "/"
	}
	col := map[string]string{"": "name", "name": "name", "updated_at": "updated_at", "created_at": "created_at", "last_accessed_at": "last_accessed_at"}[in.SortBy.Column]
	if col == "" {
		return nil, sErr(400, "invalid_request", "Invalid sort column")
	}
	if strings.EqualFold(in.SortBy.Order, "desc") {
		col += " desc nulls last"
	}
	var out json.RawMessage
	err := tx.QueryRow(ctx, `with o as (select substr(name, length($2) + 1) rel, * from storage.objects where bucket_id = $1 and name like $3),
	e as (
	  select rel as name, id, updated_at, created_at, last_accessed_at, metadata from o where position('/' in rel) = 0
	  union all
	  select distinct split_part(rel, '/', 1), null::uuid, null::timestamptz, null::timestamptz, null::timestamptz, null::jsonb from o where position('/' in rel) > 0
	) select coalesce(json_agg(x), '[]') from (select * from e where name ilike $4 order by (id is null) desc, `+col+`, name limit $5 offset $6) x`,
		bkt, pre, likeEsc(pre)+"%", "%"+likeEsc(in.Search)+"%", in.Limit, max(in.Offset, 0)).Scan(&out)
	return out, err
}

func (s *Server) removeObjects(ctx context.Context, id Identity, bkt string, names []string) (json.RawMessage, error) {
	var out json.RawMessage
	err := s.db.As(ctx, id, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, `with d as (delete from storage.objects where bucket_id = $1 and name = any($2) returning id, bucket_id, name, owner, version, created_at, updated_at, metadata)
			select coalesce(json_agg(d), '[]') from d`, bkt, names).Scan(&out)
	})
	s.emptyTrash()
	return out, err
}

// storageHandler splits paths itself: object names may contain '/' and encoded characters.
func (s *Server) storageHandler(w http.ResponseWriter, r *http.Request) {
	esc := strings.TrimPrefix(r.URL.EscapedPath(), "/storage/v1/")
	var seg []string
	for _, p := range strings.Split(esc, "/") {
		u, err := url.PathUnescape(p)
		if err != nil {
			s.storageFail(w, sErr(400, "InvalidKey", "Invalid key"))
			return
		}
		seg = append(seg, u)
	}
	at := func(i int) string {
		if i < len(seg) {
			return seg[i]
		}
		return ""
	}
	rest := func(i int) string {
		if i < len(seg) {
			return strings.Join(seg[i:], "/")
		}
		return ""
	}
	ctx, m := r.Context(), r.Method
	get := m == "GET" || m == "HEAD"
	// --- addresses without a key: public buckets and signed URLs
	if seg[0] == "object" {
		switch {
		case at(1) == "public" && get, at(1) == "info" && at(2) == "public" && get:
			i := 2
			if at(1) == "info" {
				i = 3
			}
			b, err := s.bucket(ctx, at(i))
			if err == nil && !b.Public {
				err = sErr(404, "Bucket not found", "Bucket not found")
			}
			var o *object
			if err == nil {
				o, err = s.object(ctx, at(i), rest(i+1))
			}
			if err != nil {
				s.storageFail(w, err)
				return
			}
			if i == 3 {
				writeInfo(w, o)
				return
			}
			s.serve(w, r, o, true)
			return
		case at(1) == "sign" && get:
			_, err := s.checkPath(r.URL.Query().Get("token"), "r", at(2), rest(3))
			var o *object
			if err == nil {
				o, err = s.object(ctx, at(2), rest(3))
			}
			if err != nil {
				s.storageFail(w, err)
				return
			}
			s.serve(w, r, o, false)
			return
		case at(1) == "upload" && at(2) == "sign" && m == "PUT":
			p, err := s.checkPath(r.URL.Query().Get("token"), "w", at(3), rest(4))
			if err != nil {
				s.storageFail(w, err)
				return
			}
			s.uploadHTTP(w, r, Identity{Role: "service_role", Claims: serviceClaims}, p.Owner, at(3), rest(4), p.Upsert)
			return
		}
	}
	id, e := s.requestIdentity(r)
	if e != nil {
		s.storageFail(w, sErr(e.Status, "Unauthorized", e.Message))
		return
	}
	if seg[0] == "bucket" {
		s.bucketHTTP(w, r, id, at(1), at(2))
		return
	}
	if seg[0] != "object" {
		s.storageFail(w, sErr(404, "not_found", "Not found"))
		return
	}
	var out any
	var err error
	switch {
	case at(1) == "list" && m == "POST":
		var in listIn
		if readJSON(w, r, 64<<10, &in) != nil {
			err = sErr(400, "invalid_request", "Invalid body")
			break
		}
		err = s.db.As(ctx, id, func(tx pgx.Tx) (err error) { out, err = listObjects(ctx, tx, at(2), in); return })
	case at(1) == "sign" && m == "POST":
		out, err = s.signHTTP(w, r, id, at(2), rest(3))
	case at(1) == "upload" && at(2) == "sign" && m == "POST":
		var name string
		if name, err = cleanName(rest(4)); err != nil {
			break
		}
		up := r.Header.Get("X-Upsert") == "true"
		// Permission is tested when signing: the same record is tried and rolled back
		err = s.db.As(ctx, id, func(tx pgx.Tx) error {
			q := "insert into storage.objects(bucket_id, name, owner) values ($1, $2, nullif($3, '')::uuid)"
			if up {
				q += " on conflict (bucket_id, name) do update set updated_at = now()"
			}
			if _, err := tx.Exec(ctx, q, at(3), name, id.Sub); err != nil {
				return err
			}
			return errRollback
		})
		if errors.Is(err, errRollback) {
			tok := s.signPath(signedPath{Op: "w", Bucket: at(3), Name: name, Owner: id.Sub, Upsert: up, Exp: time.Now().Add(2 * time.Hour).Unix()})
			out, err = map[string]string{"url": "/object/upload/sign/" + escapePath(at(3)+"/"+name) + "?token=" + tok, "token": tok}, nil
		}
	case (at(1) == "move" || at(1) == "copy") && m == "POST":
		out, err = s.moveCopy(w, r, id, at(1))
	case m == "DELETE" && len(seg) == 2:
		var in struct{ Prefixes []string }
		if readJSON(w, r, 1<<20, &in) != nil || len(in.Prefixes) > 1000 {
			err = sErr(400, "invalid_request", "Invalid body")
			break
		}
		out, err = s.removeObjects(ctx, id, at(1), in.Prefixes)
	case m == "DELETE":
		var d json.RawMessage
		if d, err = s.removeObjects(ctx, id, at(1), []string{rest(2)}); err == nil && string(d) == "[]" {
			err = sErr(404, "not_found", "Object not found")
		}
		out = map[string]string{"message": "Successfully deleted"}
	case get:
		i, info := 1, false
		if at(1) == "authenticated" {
			i = 2
		} else if at(1) == "info" {
			i, info = 2, true
			if at(2) == "authenticated" {
				i = 3
			}
		}
		var o *object
		if err = s.db.As(ctx, id, func(tx pgx.Tx) (err error) { o, err = findObject(ctx, tx, at(i), rest(i+1)); return }); err != nil {
			break
		}
		if info {
			writeInfo(w, o)
			return
		}
		s.serve(w, r, o, false)
		return
	case m == "POST", m == "PUT":
		s.uploadHTTP(w, r, id, id.Sub, at(1), rest(2), m == "PUT" || r.Header.Get("X-Upsert") == "true")
		return
	default:
		err = sErr(405, "method_not_allowed", "Method not allowed")
	}
	if err != nil {
		s.storageFail(w, err)
		return
	}
	writeJSON(w, 200, out)
}

var errRollback = errors.New("rollback")

func writeInfo(w http.ResponseWriter, o *object) {
	writeJSON(w, 200, map[string]any{"id": o.ID, "name": o.Name, "bucket_id": o.Bucket, "version": o.Version, "size": o.Meta.Size, "content_type": o.Meta.Mimetype,
		"cache_control": o.Meta.CacheControl, "etag": o.Meta.ETag, "metadata": rawOr(o.UserMeta, "{}"), "last_modified": o.Updated, "created_at": o.Created})
}

func (s *Server) signHTTP(w http.ResponseWriter, r *http.Request, id Identity, bkt, name string) (any, error) {
	var in struct {
		ExpiresIn int64    `json:"expiresIn"`
		Paths     []string `json:"paths"`
	}
	if readJSON(w, r, 1<<20, &in) != nil || in.ExpiresIn <= 0 || in.ExpiresIn > 366*86400 || len(in.Paths) > 1000 {
		return nil, sErr(400, "invalid_request", "expiresIn must be between 1 second and 1 year")
	}
	one := name != ""
	if one {
		in.Paths = []string{name}
	}
	found := map[string]bool{}
	err := s.db.As(r.Context(), id, func(tx pgx.Tx) error { // only a file they can see may be signed
		rows, err := tx.Query(r.Context(), "select name from storage.objects where bucket_id = $1 and name = any($2)", bkt, in.Paths)
		if err != nil {
			return err
		}
		ns, err := pgx.CollectRows(rows, pgx.RowTo[string])
		for _, n := range ns {
			found[n] = true
		}
		return err
	})
	if err != nil {
		return nil, err
	}
	exp := time.Now().Unix() + 1 + in.ExpiresIn // rounding to seconds must not end the link early
	link := func(n string) string {
		return "/object/sign/" + escapePath(bkt+"/"+n) + "?token=" + s.signPath(signedPath{Op: "r", Bucket: bkt, Name: n, Exp: exp})
	}
	if one {
		if !found[name] {
			return nil, sErr(404, "not_found", "Object not found")
		}
		return map[string]string{"signedURL": link(name)}, nil
	}
	out := []map[string]any{}
	for _, p := range in.Paths {
		if found[p] {
			out = append(out, map[string]any{"error": nil, "path": p, "signedURL": link(p)})
		} else {
			out = append(out, map[string]any{"error": "Either the object does not exist or you do not have access to it", "path": p, "signedURL": nil})
		}
	}
	return out, nil
}

func (s *Server) moveCopy(w http.ResponseWriter, r *http.Request, id Identity, op string) (any, error) {
	var in struct{ BucketId, SourceKey, DestinationKey, DestinationBucket string }
	if readJSON(w, r, 64<<10, &in) != nil {
		return nil, sErr(400, "invalid_request", "Invalid body")
	}
	dst, err := cleanName(in.DestinationKey)
	if err != nil {
		return nil, err
	}
	if in.DestinationBucket == "" {
		in.DestinationBucket = in.BucketId
	}
	ctx := r.Context()
	if op == "move" {
		err = s.db.As(ctx, id, func(tx pgx.Tx) error {
			t, err := tx.Exec(ctx, "update storage.objects set bucket_id = $3, name = $4, updated_at = now() where bucket_id = $1 and name = $2", in.BucketId, in.SourceKey, in.DestinationBucket, dst)
			if err == nil && t.RowsAffected() == 0 {
				return pgx.ErrNoRows
			}
			return err
		})
		return map[string]string{"message": "Successfully moved"}, err
	}
	var o *object
	if err := s.db.As(ctx, id, func(tx pgx.Tx) (err error) { o, err = findObject(ctx, tx, in.BucketId, in.SourceKey); return }); err != nil {
		return nil, err
	}
	f, err := os.Open(s.filePath(o.Version))
	if err != nil {
		return nil, pgx.ErrNoRows
	}
	defer f.Close()
	oid, n, err := s.store(ctx, w, id, id.Sub, upload{Bucket: in.DestinationBucket, Name: dst, Type: o.Meta.Mimetype, Cache: strings.TrimPrefix(o.Meta.CacheControl, "max-age="), Meta: o.UserMeta, Upsert: r.Header.Get("X-Upsert") == "true"}, f)
	if err != nil {
		return nil, err
	}
	return map[string]string{"Id": oid, "Key": in.DestinationBucket + "/" + n}, nil
}

func (s *Server) bucketHTTP(w http.ResponseWriter, r *http.Request, id Identity, bid, sub string) {
	ctx := r.Context()
	var out any
	var err error
	var in bucketIn
	switch {
	case r.Method == "GET" && bid == "":
		err = s.db.As(ctx, id, func(tx pgx.Tx) error {
			var raw json.RawMessage
			err := tx.QueryRow(ctx, "select coalesce(json_agg(b order by b.name), '[]') from storage.buckets b").Scan(&raw)
			out = raw
			return err
		})
	case r.Method == "GET":
		err = s.db.As(ctx, id, func(tx pgx.Tx) (err error) {
			out, err = scanBucket(tx.QueryRow(ctx, "select "+bucketCols+" from storage.buckets where id = $1", bid))
			return
		})
	case r.Method == "POST" && bid == "":
		if readJSON(w, r, 64<<10, &in) != nil {
			err = sErr(400, "invalid_request", "Invalid body")
			break
		}
		var b *bucket
		if b, err = s.createBucket(ctx, id, in); err == nil {
			out = map[string]string{"name": b.Name}
		}
	case r.Method == "PUT" && bid != "":
		if readJSON(w, r, 64<<10, &in) != nil {
			err = sErr(400, "invalid_request", "Invalid body")
			break
		}
		var lim *int64
		if lim, err = sizeLimit(in.Limit); err != nil {
			break
		}
		err = s.db.As(ctx, id, func(tx pgx.Tx) error {
			t, err := tx.Exec(ctx, "update storage.buckets set public = coalesce($2, public), file_size_limit = $3, allowed_mime_types = $4, updated_at = now() where id = $1", bid, in.Public, lim, in.Mime)
			if err == nil && t.RowsAffected() == 0 {
				return sErr(404, "Bucket not found", "Bucket not found")
			}
			return err
		})
		out = map[string]string{"message": "Successfully updated"}
	case r.Method == "POST" && sub == "empty":
		err = s.dropBucket(ctx, id, bid, true)
		out = map[string]string{"message": "Successfully emptied"}
	case r.Method == "DELETE" && bid != "":
		err = s.dropBucket(ctx, id, bid, false)
		out = map[string]string{"message": "Successfully deleted"}
	default:
		err = sErr(405, "method_not_allowed", "Method not allowed")
	}
	if err != nil {
		s.storageFail(w, err)
		return
	}
	writeJSON(w, 200, out)
}
