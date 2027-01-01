package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/mail"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"golang.org/x/crypto/bcrypt"
)

const accessTTL = time.Hour

type User struct {
	ID          string          `json:"id"`
	Aud         string          `json:"aud"`
	Role        string          `json:"role"`
	Email       string          `json:"email"`
	EmailConf   *time.Time      `json:"email_confirmed_at"`
	Phone       string          `json:"phone"`
	Confirmed   *time.Time      `json:"confirmed_at"`
	LastSignIn  *time.Time      `json:"last_sign_in_at"`
	AppMeta     json.RawMessage `json:"app_metadata"`
	UserMeta    json.RawMessage `json:"user_metadata"`
	Identities  json.RawMessage `json:"identities"`
	Factors     json.RawMessage `json:"factors,omitempty"` // second steps at sign-in, see mfa.go
	BannedUntil *time.Time      `json:"banned_until,omitempty"`
	CreatedAt   time.Time       `json:"created_at"`
	UpdatedAt   time.Time       `json:"updated_at"`
	Anonymous   bool            `json:"is_anonymous"`

	ConfirmationSent *time.Time `json:"confirmation_sent_at,omitempty"`
	NewEmail         string     `json:"new_email,omitempty"`
}

const userCols = `id::text, aud, role, coalesce(email, ''), email_confirmed_at, coalesce(phone, ''), last_sign_in_at, raw_app_meta_data, raw_user_meta_data, banned_until, created_at, updated_at,
	(select coalesce(jsonb_agg(jsonb_build_object('identity_id', i.id, 'id', i.provider_id, 'user_id', i.user_id, 'identity_data', i.identity_data, 'provider', i.provider, 'last_sign_in_at', i.last_sign_in_at,
		'created_at', i.created_at, 'updated_at', i.updated_at) order by i.created_at), '[]') from auth.identities i where i.user_id = users.id),
	(select jsonb_agg(jsonb_build_object('id', f.id, 'friendly_name', f.friendly_name, 'factor_type', f.factor_type, 'status', f.status, 'created_at', f.created_at, 'updated_at', f.updated_at) order by f.created_at)
		from auth.mfa_factors f where f.user_id = users.id)`

// hasStep is the condition in a query on auth.users; the same as secondStep.
const hasStep = "exists (select from auth.mfa_factors f where f.user_id = users.id and f.status = 'verified')"

func scanUser(r pgx.Row, extra ...any) (*User, error) {
	u := &User{}
	err := r.Scan(append([]any{&u.ID, &u.Aud, &u.Role, &u.Email, &u.EmailConf, &u.Phone, &u.LastSignIn, &u.AppMeta, &u.UserMeta, &u.BannedUntil, &u.CreatedAt, &u.UpdatedAt, &u.Identities, &u.Factors}, extra...)...)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, errNotFound
	}
	if err != nil {
		return nil, err
	}
	u.Confirmed = u.EmailConf
	var meta struct{ Providers []string }
	if json.Unmarshal(u.AppMeta, &meta); slices.Contains(meta.Providers, "email") { // the address itself is an identity too, but needs no row
		var l []any
		json.Unmarshal(u.Identities, &l)
		u.Identities, _ = json.Marshal(append([]any{map[string]any{"identity_id": u.ID, "id": u.ID, "user_id": u.ID, "provider": "email", "last_sign_in_at": u.LastSignIn, "created_at": u.CreatedAt, "updated_at": u.UpdatedAt,
			"identity_data": map[string]any{"sub": u.ID, "email": u.Email, "email_verified": u.EmailConf != nil, "phone_verified": false}}}, l...))
	}
	return u, nil
}

func authErr(w http.ResponseWriter, status int, code, msg string) {
	writeJSON(w, status, map[string]any{"code": status, "error_code": code, "msg": msg})
}

type authError struct {
	status    int
	code, msg string
}

func (e *authError) Error() string { return e.msg }

func (s *Server) authFail(w http.ResponseWriter, err error) {
	var ae *authError
	switch {
	case errors.As(err, &ae):
		authErr(w, ae.status, ae.code, ae.msg)
	case errors.Is(err, errNotFound):
		authErr(w, 404, "user_not_found", "User not found")
	case isUnique(err):
		authErr(w, 422, "email_exists", "A user with this email address has already been registered")
	default:
		logAuth(err)
		authErr(w, 500, "unexpected_failure", "Internal error")
	}
}

func logAuth(err error) { slog.Error("auth service", "error", err) }

// bcrypt is expensive: at most two run at the same time.
func (s *Server) withHash(ctx context.Context, fn func()) error {
	select {
	case s.hashSlots <- struct{}{}:
		defer func() { <-s.hashSlots }()
		fn()
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func checkPassword(p string) *authError {
	if len([]rune(p)) < 8 {
		return &authError{422, "weak_password", "Password should be at least 8 characters."}
	}
	if len(p) > 72 { // bcrypt ignores everything after 72 bytes; reject instead of cutting silently
		return &authError{422, "validation_failed", "Password cannot be longer than 72 bytes"}
	}
	return nil
}

func (s *Server) hashPassword(ctx context.Context, p string) (string, error) {
	if e := checkPassword(p); e != nil {
		return "", e
	}
	var h []byte
	var err error
	if e := s.withHash(ctx, func() { h, err = bcrypt.GenerateFromPassword([]byte(p), 11) }); e != nil {
		return "", e
	}
	return string(h), err
}

func cleanEmail(e string) (string, *authError) {
	e = strings.ToLower(strings.TrimSpace(e))
	a, err := mail.ParseAddress(e)
	if err != nil || a.Address != e || len(e) > 254 {
		return "", &authError{400, "validation_failed", "Unable to validate email address: invalid format"}
	}
	return e, nil
}

// ---- sessions ----

func (s *Server) session(ctx context.Context, tx pgx.Tx, u *User, sid string, parent *int64) (map[string]any, error) {
	var first amr
	var second *int64
	if err := tx.QueryRow(ctx, "select method, extract(epoch from created_at)::bigint, case when factor_id is not null then extract(epoch from factor_at)::bigint end from auth.sessions where id = $1", sid).Scan(&first.Method, &first.Timestamp, &second); err != nil {
		return nil, err
	}
	aal, how := "aal1", []amr{first}
	if second != nil {
		aal, how = "aal2", []amr{{"totp", *second}, first} // the latest first
	}
	rt := randToken(32)
	if _, err := tx.Exec(ctx, "insert into auth.refresh_tokens(token_hash, session_id, parent_id) values ($1, $2, $3)", hashToken(rt), sid, parent); err != nil {
		return nil, err
	}
	now := time.Now()
	exp := now.Add(accessTTL).Unix()
	at, err := s.signer.Sign(Claims{Sub: u.ID, Aud: "authenticated", Exp: exp, Iat: now.Unix(), Email: u.Email, Phone: u.Phone, AppMeta: rawOr(u.AppMeta, "{}"),
		UserMeta: rawOr(u.UserMeta, "{}"), Role: "authenticated", AAL: aal, AMR: how, SessionID: sid})
	if err != nil {
		return nil, err
	}
	return map[string]any{"access_token": at, "token_type": "bearer", "expires_in": int(accessTTL.Seconds()), "expires_at": exp, "refresh_token": rt, "user": u, "weak_password": nil}, nil
}

func (s *Server) token(w http.ResponseWriter, r *http.Request) {
	var in struct{ Email, Password, Refresh_token, Auth_code, Code_verifier string }
	if err := readJSON(w, r, 64<<10, &in); err != nil {
		authErr(w, 400, "bad_json", "Could not parse request body as JSON")
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	switch r.URL.Query().Get("grant_type") {
	case "password":
		s.signIn(w, r, in.Email, in.Password)
	case "refresh_token":
		s.refresh(w, r, in.Refresh_token)
	case "pkce":
		s.exchangeCode(w, r, in.Auth_code, in.Code_verifier)
	default:
		authErr(w, 400, "validation_failed", "unsupported grant_type")
	}
}

var errCreds = &authError{400, "invalid_credentials", "Invalid login credentials"}

func (s *Server) signIn(w http.ResponseWriter, r *http.Request, email, pass string) {
	ctx, ip := r.Context(), visitorKey(r.Context())
	email = strings.ToLower(strings.TrimSpace(email))
	k1, k2, k3 := "p:"+email+"|"+ip, "e:"+email, "i:"+ip
	if len(email) > 254 || len(pass) > 1024 {
		s.authFail(w, errCreds)
		return
	}
	blocked := func() time.Duration { return max(s.limPair.Blocked(k1), s.limEmail.Blocked(k2), s.limIP.Blocked(k3)) }
	tooMany := func(d time.Duration) {
		w.Header().Set("Retry-After", strconv.Itoa(int(d.Seconds())+1))
		authErr(w, 429, "over_request_rate_limit", "Request rate limit reached")
	}
	if d := blocked(); d > 0 {
		tooMany(d)
		return
	}
	var hash *string
	u, err := scanUser(s.db.Sys.QueryRow(ctx, "select "+userCols+", encrypted_password from auth.users where lower(email) = $1", email), &hash)
	if err != nil && !errors.Is(err, errNotFound) {
		s.authFail(w, err)
		return
	}
	h := s.dummyHash // spend the same time when the user does not exist
	if u != nil && hash != nil && *hash != "" {
		h = []byte(*hash)
	}
	// Checked again and counted while no more than two passwords are compared: many sent at the same time must not get past the limit
	ok, wait := false, time.Duration(0)
	if err := s.withHash(ctx, func() {
		if wait = blocked(); wait > 0 {
			return
		}
		ok = bcrypt.CompareHashAndPassword(h, []byte(pass)) == nil && u != nil && hash != nil
		if !ok {
			s.limPair.Hit(k1)
			s.limEmail.Hit(k2)
			s.limIP.Hit(k3)
		}
	}); err != nil {
		s.authFail(w, err)
		return
	}
	if wait > 0 {
		tooMany(wait)
		return
	}
	if !ok {
		s.authFail(w, errCreds)
		return
	}
	if u.BannedUntil != nil && u.BannedUntil.After(time.Now()) {
		authErr(w, 400, "user_banned", "User is banned")
		return
	}
	if u.EmailConf == nil {
		authErr(w, 400, "email_not_confirmed", "Email not confirmed")
		return
	}
	s.limPair.Reset(k1)
	out, err := s.openSession(ctx, r, u, "password")
	if err != nil {
		s.authFail(w, err)
		return
	}
	writeJSON(w, 200, out)
}

// refresh rotates the single-use refresh token. A used token is accepted within 10 seconds (parallel requests)
// or while its child was never used (the response did not reach the client); otherwise it counts as stolen and the session is closed.
func (s *Server) refresh(w http.ResponseWriter, r *http.Request, tok string) {
	ctx := r.Context()
	ip := "r:" + visitorKey(ctx)
	if d := s.limIP.Blocked(ip); d > 0 {
		authErr(w, 429, "over_request_rate_limit", "Request rate limit reached")
		return
	}
	var out map[string]any
	var dead []string
	var fail *authError
	err := pgx.BeginFunc(ctx, s.db.Sys, func(tx pgx.Tx) error {
		var id int64
		var sid, uid string
		var used, revoked *time.Time
		err := tx.QueryRow(ctx, `select t.id, t.used_at, s.id::text, s.user_id::text, s.revoked_at from auth.refresh_tokens t join auth.sessions s on s.id = t.session_id
			where t.token_hash = $1 for update of t, s`, hashToken(tok)).Scan(&id, &used, &sid, &uid, &revoked)
		if errors.Is(err, pgx.ErrNoRows) {
			fail = &authError{400, "refresh_token_not_found", "Invalid Refresh Token: Refresh Token Not Found"}
			return nil
		}
		if err != nil {
			return err
		}
		if revoked != nil {
			fail = &authError{400, "session_not_found", "Session from session_id claim in JWT does not exist"}
			return nil
		}
		if used != nil && time.Since(*used) > 10*time.Second {
			var active bool
			if err := tx.QueryRow(ctx, `select exists (select 1 from auth.refresh_tokens where parent_id = $1) and not exists (select 1 from auth.refresh_tokens where parent_id = $1 and used_at is not null)`, id).Scan(&active); err != nil {
				return err
			}
			if !active {
				dead = []string{sid}
				fail = &authError{400, "refresh_token_already_used", "Invalid Refresh Token: Already Used"}
				_, err := tx.Exec(ctx, "update auth.sessions set revoked_at = now() where id = $1", sid)
				return err
			}
		}
		u, err := scanUser(tx.QueryRow(ctx, "select "+userCols+" from auth.users where id = $1", uid))
		if err != nil {
			return err
		}
		if u.BannedUntil != nil && u.BannedUntil.After(time.Now()) {
			fail = &authError{400, "user_banned", "User is banned"}
			return nil
		}
		if _, err := tx.Exec(ctx, "update auth.refresh_tokens set used_at = coalesce(used_at, now()) where id = $1", id); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "update auth.sessions set refreshed_at = now() where id = $1", sid); err != nil {
			return err
		}
		out, err = s.session(ctx, tx, u, sid, &id)
		return err
	})
	if len(dead) > 0 {
		s.revoked.add(dead)
		slog.Warn("a used refresh token came back, session closed")
	}
	if err != nil {
		s.authFail(w, err)
		return
	}
	if fail != nil {
		s.limIP.Hit(ip)
		s.authFail(w, fail)
		return
	}
	writeJSON(w, 200, out)
}

// killSessions closes the sessions of a user; keep leaves that session open, only closes just that one.
func (s *Server) killSessions(ctx context.Context, uid, only, keep string) error {
	ctx, stop := settled(ctx)
	defer stop()
	var ids []string
	err := pgx.BeginFunc(ctx, s.db.Sys, func(tx pgx.Tx) (err error) {
		ids, err = endSessions(ctx, tx, uid, only, keep)
		return err
	})
	if err == nil {
		s.ended(ids)
	}
	return err
}

// endSessions does the part in the database; call ended with the answer once the transaction is committed.
func endSessions(ctx context.Context, tx pgx.Tx, uid, only, keep string) ([]string, error) {
	rows, err := tx.Query(ctx, `update auth.sessions set revoked_at = now() where user_id = $1 and revoked_at is null
		and ($2 = '' or id::text = $2) and ($3 = '' or id::text <> $3) returning id::text`, uid, only, keep)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}

func (s *Server) ended(ids []string) {
	if len(ids) > 0 {
		s.revoked.add(ids)
		s.rt.dropSessions(ids)
	}
}

func (s *Server) authUser(w http.ResponseWriter, r *http.Request) (*Claims, bool) {
	c, _, err := s.signer.Verify(bearer(r))
	if err != nil {
		authErr(w, 403, "bad_jwt", "invalid JWT: "+err.Error())
		return nil, false
	}
	if s.revoked.has(c.SessionID) {
		authErr(w, 403, "session_not_found", "Session from session_id claim in JWT does not exist")
		return nil, false
	}
	return c, true
}

func (s *Server) getUser(w http.ResponseWriter, r *http.Request) {
	c, ok := s.authUser(w, r)
	if !ok {
		return
	}
	u, err := scanUser(s.db.Sys.QueryRow(r.Context(), "select "+userCols+" from auth.users where id = $1", c.Sub))
	if err != nil {
		s.authFail(w, err)
		return
	}
	writeJSON(w, 200, u)
}

func (s *Server) putUser(w http.ResponseWriter, r *http.Request) {
	c, ok := s.authUser(w, r)
	if !ok {
		return
	}
	var in struct {
		Email, Password, Current_password *string
		Data                              json.RawMessage
		flow
	}
	if err := readJSON(w, r, 256<<10, &in); err != nil {
		authErr(w, 400, "bad_json", "Could not parse request body as JSON")
		return
	}
	if in.Password != nil || in.Email != nil && *in.Email != "" && !strings.EqualFold(strings.TrimSpace(*in.Email), c.Email) {
		if enrolled, passed, err := s.assurance(r.Context(), s.db.Sys, c); err != nil {
			s.authFail(w, err)
			return
		} else if enrolled && !passed { // also after a link for a forgotten password: a taken-over mailbox is not enough
			s.authFail(w, errNeedStep)
			return
		}
	}
	newEmail := ""
	if in.Email != nil && *in.Email != "" && !strings.EqualFold(strings.TrimSpace(*in.Email), c.Email) {
		var err error
		if newEmail, err = s.changeEmail(r.Context(), r, c, *in.Email, in.flow); err != nil {
			s.authFail(w, err)
			return
		}
	}
	u, err := s.updateUser(r.Context(), c.Sub, userPatch{Password: in.Password, UserMeta: in.Data, by: c, asked: newEmail})
	if err != nil {
		s.authFail(w, err)
		return
	}
	u.NewEmail = newEmail
	writeJSON(w, 200, u)
}

func (s *Server) logout(w http.ResponseWriter, r *http.Request) {
	c, ok := s.authUser(w, r)
	if !ok {
		return
	}
	only, keep := "", ""
	switch r.URL.Query().Get("scope") {
	case "local":
		only = c.SessionID
	case "others":
		keep = c.SessionID
	}
	if err := s.killSessions(r.Context(), c.Sub, only, keep); err != nil {
		s.authFail(w, err)
		return
	}
	w.WriteHeader(204)
}

// ---- administration (secret key or panel) ----

type userPatch struct {
	ID           string          `json:"id"`
	Email        *string         `json:"email"`
	Password     *string         `json:"password"`
	Phone        *string         `json:"phone"`
	EmailConfirm *bool           `json:"email_confirm"`
	UserMeta     json.RawMessage `json:"user_metadata"`
	AppMeta      json.RawMessage `json:"app_metadata"`
	BanDuration  *string         `json:"ban_duration"`
	Role         *string         `json:"role"`
	by           *Claims         // the user itself; empty for an administrator
	asked        string          // the address that the same request wants to change to
}

func checkMeta(b json.RawMessage) *authError {
	var m map[string]any
	if len(b) > 0 && string(b) != "null" && json.Unmarshal(b, &m) != nil {
		return &authError{400, "validation_failed", "metadata must be an object"}
	}
	if len(b) > 64<<10 {
		return &authError{400, "validation_failed", "metadata is too large"}
	}
	return nil
}

func (p *userPatch) check() error {
	if p.Role != nil && *p.Role != "" && *p.Role != "authenticated" {
		return &authError{400, "validation_failed", "role must be authenticated; use app_metadata for application roles"}
	}
	for _, b := range []json.RawMessage{p.UserMeta, p.AppMeta} {
		if e := checkMeta(b); e != nil {
			return e
		}
	}
	return nil
}

func (s *Server) createUser(ctx context.Context, p userPatch) (*User, error) {
	if err := p.check(); err != nil {
		return nil, err
	}
	if p.Email == nil {
		return nil, &authError{400, "validation_failed", "An email address is required"}
	}
	email, e := cleanEmail(*p.Email)
	if e != nil {
		return nil, e
	}
	var hash *string
	if p.Password != nil && *p.Password != "" {
		h, err := s.hashPassword(ctx, *p.Password)
		if err != nil {
			return nil, err
		}
		hash = &h
	}
	if p.ID == "" {
		p.ID = newUUID()
	} else if !isUUID(p.ID) {
		return nil, &authError{400, "validation_failed", "id must be a uuid"}
	}
	return scanUser(s.db.Sys.QueryRow(ctx, `insert into auth.users(id, email, encrypted_password, phone, email_confirmed_at, raw_user_meta_data, raw_app_meta_data)
		values ($1, $2, $3, nullif($4, ''), case when $5 then now() end, $6, '{"provider":"email","providers":["email"]}'::jsonb || $7::jsonb) returning `+userCols,
		p.ID, email, hash, deref(p.Phone), p.EmailConfirm != nil && *p.EmailConfirm, rawOr(p.UserMeta, "{}"), rawOr(p.AppMeta, "{}")))
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

func (s *Server) updateUser(ctx context.Context, id string, p userPatch) (*User, error) {
	if !isUUID(id) {
		return nil, errNotFound
	}
	if err := p.check(); err != nil {
		return nil, err
	}
	var email, hash *string
	if p.Email != nil {
		e, aerr := cleanEmail(*p.Email)
		if aerr != nil {
			return nil, aerr
		}
		email = &e
	}
	if p.Password != nil {
		h, err := s.hashPassword(ctx, *p.Password)
		if err != nil {
			return nil, err
		}
		hash = &h
	}
	var ban *time.Time
	if p.BanDuration != nil && *p.BanDuration != "none" {
		d, err := time.ParseDuration(*p.BanDuration)
		if err != nil || d <= 0 {
			return nil, &authError{400, "validation_failed", "invalid format for ban duration"}
		}
		t := time.Now().Add(min(d, 100*365*24*time.Hour))
		ban = &t
	}
	var u *User
	var ids []string
	ctx, stop := settled(ctx) // a closed connection must not hide which sessions ended
	defer stop()
	err := pgx.BeginFunc(ctx, s.db.Sys, func(tx pgx.Tx) (err error) {
		keep := ""
		if p.by != nil {
			keep = p.by.SessionID
			if hash != nil {
				if err := s.mayChange(ctx, tx, p.by); err != nil {
					return err
				}
			}
		}
		moved := false
		if email != nil {
			if err := tx.QueryRow(ctx, "select email is distinct from $2 from auth.users where id = $1", id, *email).Scan(&moved); errors.Is(err, pgx.ErrNoRows) {
				return errNotFound
			} else if err != nil {
				return err
			}
		}
		u, err = scanUser(tx.QueryRow(ctx, `update auth.users set email = coalesce($2, email), encrypted_password = coalesce($3, encrypted_password),
		phone = case when $4::text is null then phone else nullif($4, '') end,
		email_confirmed_at = case when $5::bool is null then email_confirmed_at when $5 then coalesce(email_confirmed_at, now()) end,
		raw_user_meta_data = (select coalesce(jsonb_object_agg(key, value), '{}') from jsonb_each(raw_user_meta_data || $6::jsonb) where value <> 'null'),
		raw_app_meta_data = (select coalesce(jsonb_object_agg(key, value), '{}') from jsonb_each(raw_app_meta_data || $7::jsonb) where value <> 'null'),
		banned_until = case when $8 then $9 else banned_until end, updated_at = now() where id = $1 returning `+userCols,
			id, email, hash, p.Phone, p.EmailConfirm, rawOr(p.UserMeta, "{}"), rawOr(p.AppMeta, "{}"), p.BanDuration != nil, ban))
		if err != nil {
			return err
		}
		if hash != nil || moved { // links that somebody else may have asked for, a change of the address too
			if _, err := tx.Exec(ctx, "delete from auth.one_time_tokens where user_id = $1 and kind in ('recovery', 'magiclink', 'email_change') and email <> $2", id, p.asked); err != nil {
				return err
			}
		}
		if hash != nil || ban != nil {
			ids, err = endSessions(ctx, tx, id, "", keep)
		}
		return err
	})
	if err != nil {
		return nil, err
	}
	s.ended(ids)
	return u, nil
}

func (s *Server) deleteUser(ctx context.Context, id string) (string, error) {
	if !isUUID(id) {
		return "", errNotFound
	}
	if err := s.killSessions(ctx, id, "", ""); err != nil {
		return "", err
	}
	var email string
	// Rows of the project that go with the user can have triggers. They run with the rights of this connection, never with those of the system role.
	err := s.db.Remove.QueryRow(ctx, "delete from auth.users where id = $1 returning coalesce(email, '')", id).Scan(&email)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", errNotFound
	}
	if pgCode(err) == "23503" {
		return "", &authError{409, "conflict", "User is still referenced by other records"}
	}
	return email, err
}

func (s *Server) listUsers(ctx context.Context, q string, page, per int) ([]*User, int, error) {
	per = min(max(per, 1), 1000)
	page = max(page, 1)
	var total int
	like := "%" + strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(strings.ToLower(q)) + "%"
	if err := s.db.Sys.QueryRow(ctx, "select count(*) from auth.users where $1 = '%%' or lower(email) like $1 or id::text like $1", like).Scan(&total); err != nil {
		return nil, 0, err
	}
	rows, err := s.db.Sys.Query(ctx, "select "+userCols+" from auth.users where $1 = '%%' or lower(email) like $1 or id::text like $1 order by created_at desc, id limit $2 offset $3", like, per, (page-1)*per)
	if err != nil {
		return nil, 0, err
	}
	out := []*User{}
	defer rows.Close()
	for rows.Next() {
		u, err := scanUser(rows)
		if err != nil {
			return nil, 0, err
		}
		out = append(out, u)
	}
	return out, total, rows.Err()
}

func (s *Server) authAdmin(w http.ResponseWriter, r *http.Request) {
	id, e := s.requestIdentity(r)
	if e != nil {
		authErr(w, e.Status, "bad_jwt", e.Message)
		return
	}
	if id.Role != "service_role" {
		authErr(w, 403, "not_admin", "User not allowed")
		return
	}
	ctx, uid := r.Context(), r.PathValue("id")
	var u *User
	var err error
	switch {
	case uid == "" && r.Method == "GET":
		page, _ := strconv.Atoi(r.URL.Query().Get("page"))
		per, _ := strconv.Atoi(r.URL.Query().Get("per_page"))
		if per == 0 {
			per = 50
		}
		us, total, err := s.listUsers(ctx, r.URL.Query().Get("filter"), page, per)
		if err != nil {
			s.authFail(w, err)
			return
		}
		last := max((total+per-1)/per, 1)
		link := fmt.Sprintf(`</auth/v1/admin/users?page=%d&per_page=%d>; rel="last"`, last, per)
		if max(page, 1) < last {
			link = fmt.Sprintf(`</auth/v1/admin/users?page=%d&per_page=%d>; rel="next", `, max(page, 1)+1, per) + link
		}
		w.Header().Set("X-Total-Count", strconv.Itoa(total))
		w.Header().Set("Link", link)
		writeJSON(w, 200, map[string]any{"users": us, "aud": "authenticated"})
		return
	case uid == "" && r.Method == "POST", uid != "" && r.Method == "PUT":
		var p userPatch
		if readJSON(w, r, 256<<10, &p) != nil {
			authErr(w, 400, "bad_json", "Could not parse request body as JSON")
			return
		}
		if uid == "" {
			u, err = s.createUser(ctx, p)
		} else {
			u, err = s.updateUser(ctx, uid, p)
		}
		s.audit(ctx, "secret key", map[bool]string{true: "user.create", false: "user.update"}[uid == ""], uid, nil, err)
	case uid != "" && r.Method == "GET":
		if !isUUID(uid) {
			err = errNotFound
			break
		}
		u, err = scanUser(s.db.Sys.QueryRow(ctx, "select "+userCols+" from auth.users where id = $1", uid))
	case uid != "" && r.Method == "DELETE":
		_, err = s.deleteUser(ctx, uid)
		s.audit(ctx, "secret key", "user.delete", uid, nil, err)
		if err == nil {
			writeJSON(w, 200, map[string]any{})
			return
		}
	default:
		authErr(w, 405, "method_not_allowed", "Method not allowed")
		return
	}
	if err != nil {
		s.authFail(w, err)
		return
	}
	writeJSON(w, 200, u)
}

func (s *Server) authRoutes(m *http.ServeMux) {
	key := func(h http.HandlerFunc) http.HandlerFunc { // every call needs a valid API key
		return func(w http.ResponseWriter, r *http.Request) {
			k := s.keys.find(r.Header.Get("Apikey"))
			if k == nil || k.Kind == "agent" {
				authErr(w, 401, "no_authorization", "Invalid API key")
				return
			}
			if k.Kind == "secret" {
				r = forVisitor(r)
			}
			h(w, r)
		}
	}
	m.HandleFunc("GET /auth/v1/.well-known/jwks.json", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "public, max-age=600")
		writeJSON(w, 200, s.signer.JWKS())
	})
	m.HandleFunc("GET /auth/v1/health", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, map[string]string{"name": "basehive", "version": Version, "description": "basehive auth"})
	})
	m.HandleFunc("GET /auth/v1/settings", key(func(w http.ResponseWriter, r *http.Request) {
		c := s.signInCfg.Load()
		writeJSON(w, 200, map[string]any{"external": map[string]bool{"email": true, "phone": false, "anonymous_users": false, "google": c.Google.Enabled, "github": c.GitHub.Enabled}, "disable_signup": !c.Signup, "mailer_autoconfirm": !c.Confirm, "phone_autoconfirm": false})
	}))
	m.HandleFunc("POST /auth/v1/token", key(s.token))
	m.HandleFunc("GET /auth/v1/user", key(s.getUser))
	m.HandleFunc("PUT /auth/v1/user", key(s.putUser))
	m.HandleFunc("POST /auth/v1/logout", key(s.logout))
	m.HandleFunc("/auth/v1/admin/users", s.authAdmin)
	m.HandleFunc("/auth/v1/admin/users/{id}", s.authAdmin)
	m.HandleFunc("POST /auth/v1/signup", key(s.signup))
	m.HandleFunc("POST /auth/v1/recover", key(s.mailRequest("recover")))
	m.HandleFunc("POST /auth/v1/otp", key(s.mailRequest("otp")))
	m.HandleFunc("POST /auth/v1/magiclink", key(s.mailRequest("otp")))
	m.HandleFunc("POST /auth/v1/resend", key(s.mailRequest("resend")))
	m.HandleFunc("POST /auth/v1/verify", key(s.verifyPost))
	service := func(h http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			if id, e := s.requestIdentity(r); e != nil {
				authErr(w, e.Status, "bad_jwt", e.Message)
			} else if id.Role != "service_role" {
				authErr(w, 403, "not_admin", "User not allowed")
			} else {
				h(w, r)
			}
		}
	}
	s.mfaRoutes(m, key, service)
	m.HandleFunc("POST /auth/v1/admin/generate_link", service(s.generateLink))
	m.HandleFunc("POST /auth/v1/invite", service(func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			Email string
			Data  json.RawMessage
		}
		if readJSON(w, r, 256<<10, &in) != nil {
			authErr(w, 400, "bad_json", "Could not parse request body as JSON")
			return
		}
		u, err := s.invite(r.Context(), in.Email, redirectParam(r), in.Data)
		s.audit(r.Context(), "secret key", "user.invite", in.Email, nil, err)
		if err != nil {
			s.authFail(w, err)
			return
		}
		writeJSON(w, 200, u)
	}))
	// Opened by the browser itself, so without an API key
	m.HandleFunc("GET /auth/v1/verify", s.verifyLink)
	m.HandleFunc("GET /auth/v1/authorize", s.authorize)
	m.HandleFunc("GET /auth/v1/callback", s.oauthCallback)
	m.HandleFunc("/auth/v1/", func(w http.ResponseWriter, r *http.Request) {
		authErr(w, 404, "not_supported", "This auth endpoint is not available on BaseHive")
	})
}
