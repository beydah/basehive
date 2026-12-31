package app

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/beydah/basehive/internal/rest"
)

// Key is an API key. The plain text is shown once when it is created; the database holds its SHA-256 hash
// (the key is 256 random bits, so a slow hash is not needed).
type Key struct {
	ID        string     `json:"id"`
	Name      string     `json:"name"`
	Kind      string     `json:"kind"`
	Hint      string     `json:"hint"`
	Scopes    []string   `json:"scopes"`
	CreatedBy string     `json:"created_by"`
	CreatedAt time.Time  `json:"created_at"`
	ExpiresAt *time.Time `json:"expires_at"`
	RevokedAt *time.Time `json:"revoked_at"`
	LastUsed  *time.Time `json:"last_used_at"`
}

type KeyRing struct {
	loading sync.Mutex // two reloads at once could end with the older list
	mu      sync.RWMutex
	m       map[[32]byte]*Key
	used    map[string]time.Time
}

// settled is for changes that are also kept in memory, such as a revoked key: once the database has them, the copy in
// memory must follow, even if the client has gone away.
func settled(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.WithoutCancel(ctx), 15*time.Second)
}

func (k *KeyRing) load(ctx context.Context, d *DB) error {
	k.loading.Lock()
	defer k.loading.Unlock()
	ctx, stop := settled(ctx)
	defer stop()
	rows, err := d.Sys.Query(ctx, `select hash, id, name, kind, hint, scopes, created_by, created_at, expires_at from basehive.api_keys where revoked_at is null and kind <> 'agent'`)
	if err != nil {
		return err
	}
	m := map[[32]byte]*Key{}
	var h []byte
	for rows.Next() {
		x := &Key{}
		if err := rows.Scan(&h, &x.ID, &x.Name, &x.Kind, &x.Hint, &x.Scopes, &x.CreatedBy, &x.CreatedAt, &x.ExpiresAt); err != nil {
			rows.Close()
			return err
		}
		m[[32]byte(h)] = x
	}
	if rows.Err() != nil {
		return rows.Err()
	}
	k.mu.Lock()
	k.m = m
	if k.used == nil {
		k.used = map[string]time.Time{}
	}
	k.mu.Unlock()
	return nil
}

func (k *KeyRing) find(tok string) *Key {
	if !strings.HasPrefix(tok, "bh_") || len(tok) > 100 {
		return nil
	}
	h := [32]byte(hashToken(tok))
	k.mu.RLock()
	x := k.m[h]
	k.mu.RUnlock()
	if x == nil || x.ExpiresAt != nil && time.Now().After(*x.ExpiresAt) {
		return nil
	}
	k.mu.Lock()
	k.used[x.ID] = time.Now()
	k.mu.Unlock()
	return x
}

// flush writes the last-used times in batches.
func (k *KeyRing) flush(ctx context.Context, d *DB) {
	k.mu.Lock()
	u := k.used
	k.used = map[string]time.Time{}
	k.mu.Unlock()
	for id, t := range u {
		d.Sys.Exec(ctx, "update basehive.api_keys set last_used_at = $2 where id = $1", id, t)
	}
}

func newKey(kind string) (tok, hint string) {
	tok = "bh_" + kind + "_" + randToken(32)
	return tok, tok[len(tok)-4:]
}

func (s *Server) createKey(ctx context.Context, name, kind string, scopes []string, by string, exp *time.Time) (string, *Key, error) {
	tok, hint := newKey(kind)
	x := &Key{Name: name, Kind: kind, Hint: hint, Scopes: scopes, CreatedBy: by, ExpiresAt: exp}
	err := s.db.Sys.QueryRow(ctx, `insert into basehive.api_keys(name, kind, hint, hash, scopes, created_by, expires_at) values ($1,$2,$3,$4,$5,$6,$7) returning id, created_at`,
		name, kind, hint, hashToken(tok), scopes, by, exp).Scan(&x.ID, &x.CreatedAt)
	if err != nil {
		return "", nil, err
	}
	return tok, x, s.keys.load(ctx, s.db)
}

func (s *Server) revokeKey(ctx context.Context, id string) (string, error) {
	ctx, stop := settled(ctx)
	defer stop()
	var name string
	err := s.db.Sys.QueryRow(ctx, "update basehive.api_keys set revoked_at = now() where id = $1 and revoked_at is null returning name", id).Scan(&name)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", errNotFound
	}
	if err != nil {
		return "", err
	}
	return name, s.keys.load(ctx, s.db)
}

var errNotFound = errors.New("record not found")

const (
	anonClaims    = `{"role":"anon"}`
	serviceClaims = `{"role":"service_role"}`
)

func bearer(r *http.Request) string {
	a := r.Header.Get("Authorization")
	if len(a) > 7 && strings.EqualFold(a[:7], "bearer ") {
		return strings.TrimSpace(a[7:])
	}
	return ""
}

// identify works out who sent a request to the data API: first the API key, then the user token on top of it, if any.
func (s *Server) identify(r *http.Request, apikey, token string) (Identity, *rest.APIError) {
	if apikey == "" && strings.HasPrefix(token, "bh_") {
		apikey = token
	}
	if apikey == "" {
		return Identity{}, rest.Errf(401, "no_api_key", "No API key found in request")
	}
	k := s.keys.find(apikey)
	if k == nil || k.Kind == "agent" {
		return Identity{}, rest.Errf(401, "invalid_api_key", "Invalid API key")
	}
	if k.Kind == "secret" && r != nil {
		// A secret key in a browser has leaked: a key that bypasses row level security is not accepted from there
		if f := r.Header.Get("Sec-Fetch-Site"); f != "" && f != "none" || r.Header.Get("Origin") != "" {
			return Identity{}, rest.Errf(401, "secret_key_in_browser", "Forbidden use of secret API key in browser")
		}
	}
	if token != "" && token != apikey {
		c, body, err := s.signer.Verify(token)
		if err != nil {
			return Identity{}, rest.Errf(401, "PGRST301", "%s", map[bool]string{true: "JWT expired", false: "JWT invalid"}[errors.Is(err, errExpired)])
		}
		if s.revoked.has(c.SessionID) {
			return Identity{}, rest.Errf(401, "PGRST301", "JWT revoked")
		}
		return Identity{Role: "authenticated", Claims: string(body), Sub: c.Sub, Session: c.SessionID, Exp: c.Exp}, nil
	}
	if k.Kind == "secret" {
		return Identity{Role: "service_role", Claims: serviceClaims}, nil
	}
	return Identity{Role: "anon", Claims: anonClaims}, nil
}

func (s *Server) requestIdentity(r *http.Request) (Identity, *rest.APIError) {
	if id, ok := r.Context().Value(identityKey).(Identity); ok { // from inside the management API, which has already checked the permission
		return id, nil
	}
	return s.identify(r, r.Header.Get("Apikey"), bearer(r))
}

// revokedSet also rejects access tokens of closed sessions that have not expired yet.
type revokedSet struct {
	mu sync.RWMutex
	m  map[string]time.Time
}

func (v *revokedSet) has(id string) bool {
	v.mu.RLock()
	defer v.mu.RUnlock()
	_, ok := v.m[id]
	return ok
}

func (v *revokedSet) load(ctx context.Context, d *DB) error {
	rows, err := d.Sys.Query(ctx, "select id::text, revoked_at from auth.sessions where revoked_at > now() - interval '65 minutes'")
	if err != nil {
		return err
	}
	m := map[string]time.Time{}
	for rows.Next() {
		var id string
		var t time.Time
		if err := rows.Scan(&id, &t); err != nil {
			rows.Close()
			return err
		}
		m[id] = t
	}
	v.mu.Lock()
	v.m = m
	v.mu.Unlock()
	return rows.Err()
}

func (v *revokedSet) add(ids []string) {
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.m == nil {
		v.m = map[string]time.Time{}
	}
	for _, id := range ids {
		v.m[id] = time.Now()
	}
}

func (v *revokedSet) sweep() {
	v.mu.Lock()
	defer v.mu.Unlock()
	for k, t := range v.m {
		if time.Since(t) > 65*time.Minute {
			delete(v.m, k)
		}
	}
}

func rawOr(b json.RawMessage, def string) json.RawMessage {
	if len(b) == 0 || string(b) == "null" {
		return json.RawMessage(def)
	}
	return b
}
