package app

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"math/big"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

// Sign-up, confirmation, sign-in links, password reset and email change; same endpoints and answers as Supabase Auth.

const linkTTL, codeTTL = time.Hour, 5 * time.Minute

var (
	errLink     = &authError{403, "otp_expired", "Email link is invalid or has expired"}
	errCode     = &authError{403, "otp_expired", "Token has expired or is invalid"}
	errNoSignup = &authError{422, "signup_disabled", "Signups not allowed for this instance"}
	errMailRate = &authError{429, "over_email_send_rate_limit", "For security purposes, you can only request this once every 60 seconds"}
)

// flow is what a client sends along so that the result returns to the right place (PKCE).
type flow struct {
	Code_challenge, Code_challenge_method string
}

func (f *flow) check() *authError {
	f.Code_challenge_method = strings.ToLower(f.Code_challenge_method)
	if f.Code_challenge == "" {
		f.Code_challenge_method = ""
		return nil
	}
	if len(f.Code_challenge) < 43 || len(f.Code_challenge) > 128 || f.Code_challenge_method != "s256" && f.Code_challenge_method != "plain" {
		return &authError{400, "validation_failed", "code challenge does not have the expected format"}
	}
	return nil
}

func (s *Server) codeHash(kind, email, code string) []byte {
	m := hmac.New(sha256.New, derive(s.cfg.Secret, "email-code"))
	m.Write([]byte(kind + "\n" + email + "\n" + code))
	return m.Sum(nil)
}

// newLink creates the secret of an email: a link and a 6-digit code. An earlier one of the same kind stops working.
// check: what must still be true at the moment of writing, for a change of the address.
func (s *Server) newLink(ctx context.Context, uid, kind, email string, f flow, check func(context.Context, pgx.Tx) error) (token, code string, err error) {
	n, err := rand.Int(rand.Reader, big.NewInt(1000000))
	if err != nil {
		return "", "", err
	}
	token, code = randToken(32), fmt.Sprintf("%06d", n)
	err = pgx.BeginFunc(ctx, s.db.Sys, func(tx pgx.Tx) error {
		if check != nil {
			if err := check(ctx, tx); err != nil {
				return err
			}
		}
		_, err := tx.Exec(ctx, `insert into auth.one_time_tokens(user_id, kind, token_hash, code_hash, email, challenge, challenge_method, expires_at)
		values ($1, $2, $3, $4, $5, nullif($6, ''), nullif($7, ''), $8) on conflict (user_id, kind) do update set token_hash = excluded.token_hash, code_hash = excluded.code_hash,
		attempts = 0, email = excluded.email, challenge = excluded.challenge, challenge_method = excluded.challenge_method, created_at = now(), expires_at = excluded.expires_at`,
			uid, kind, hashToken(token), s.codeHash(kind, email, code), email, f.Code_challenge, f.Code_challenge_method, time.Now().Add(linkTTL))
		return err
	})
	return token, code, err
}

func (s *Server) linkURL(token, kind, redirect string) string {
	return s.cfg.URL + "/auth/v1/verify?" + url.Values{"token": {token}, "type": {kind}, "redirect_to": {redirect}}.Encode()
}

func (s *Server) sendLink(ctx context.Context, uid, kind, email, redirect string, f flow, check func(context.Context, pgx.Tx) error) error {
	c := s.signInCfg.Load()
	if !c.mail() {
		return &authError{400, "email_provider_disabled", "This project has no email server"}
	}
	token, code, err := s.newLink(ctx, uid, kind, email, f, check)
	if err != nil {
		return err
	}
	x := mailTexts[kind]
	s.mail.add(s.buildMail(c, email, x.subject, x.text, x.button, s.linkURL(token, kind, c.returnURL(redirect)), code,
		"The link and the code work once and expire in one hour. If you did not ask for this, you can ignore this email."))
	return nil
}

// mayMail limits emails per address, per visitor and per project, whether the address has an account or not.
func (s *Server) mayMail(ctx context.Context, email string) *authError {
	ip := "ip:" + clientFrom(ctx).IP.String()
	if s.limMail.Blocked("to:"+email) > 0 {
		return errMailRate
	}
	if s.limMailIP.Blocked(ip) > 0 || s.limMailAll.Blocked("all") > 0 {
		return &authError{429, "over_email_send_rate_limit", "Email rate limit exceeded"}
	}
	s.limMail.Hit("to:" + email)
	s.limMailIP.Hit(ip)
	s.limMailAll.Hit("all")
	return nil
}

func (s *Server) userByEmail(ctx context.Context, email string) (*User, error) {
	u, err := scanUser(s.db.Sys.QueryRow(ctx, "select "+userCols+" from auth.users where lower(email) = $1", email))
	if errors.Is(err, errNotFound) {
		return nil, nil
	}
	return u, err
}

func (s *Server) signup(w http.ResponseWriter, r *http.Request) {
	ctx, c := r.Context(), s.signInCfg.Load()
	var in struct {
		Email, Password, Phone string
		Data                   json.RawMessage
		flow
	}
	if err := readJSON(w, r, 256<<10, &in); err != nil {
		authErr(w, 400, "bad_json", "Could not parse request body as JSON")
		return
	}
	if !c.Signup {
		s.authFail(w, errNoSignup)
		return
	}
	if in.Email == "" {
		authErr(w, 422, "anonymous_provider_disabled", "Anonymous sign-ins are disabled")
		return
	}
	email, ae := cleanEmail(in.Email)
	if ae == nil {
		ae = in.flow.check()
	}
	if ae == nil {
		ae = checkMeta(in.Data)
	}
	if ae == nil {
		ae = s.mayMail(ctx, email)
	}
	if ae != nil {
		s.authFail(w, ae)
		return
	}
	hash, err := s.hashPassword(ctx, in.Password)
	if err != nil {
		s.authFail(w, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	u, err := s.userByEmail(ctx, email)
	if err != nil {
		s.authFail(w, err)
		return
	}
	now := time.Now()
	known := u != nil && (u.EmailConf != nil || u.secondStep()) // whoever has a second step has used the account before
	switch {
	case known && !c.Confirm:
		authErr(w, 422, "user_already_exists", "User already registered")
		return
	case known: // the answer looks like a new account so that nobody can test which addresses exist
		writeJSON(w, 200, &User{ID: newUUID(), Aud: "authenticated", Role: "authenticated", Email: email, AppMeta: json.RawMessage(`{"provider":"email","providers":["email"]}`), UserMeta: rawOr(in.Data, "{}"),
			Identities: json.RawMessage("[]"), ConfirmationSent: &now, CreatedAt: now, UpdatedAt: now})
		return
	case u != nil: // never confirmed: the last sign-up counts
		u, err = scanUser(s.db.Sys.QueryRow(ctx, "update auth.users set encrypted_password = $2, raw_user_meta_data = $3, email_confirmed_at = case when $4 then now() end, updated_at = now() where id = $1 and email_confirmed_at is null and not "+hasStep+" returning "+userCols,
			u.ID, hash, rawOr(in.Data, "{}"), !c.Confirm))
	default:
		u, err = scanUser(s.db.Sys.QueryRow(ctx, `insert into auth.users(email, encrypted_password, raw_user_meta_data, raw_app_meta_data, email_confirmed_at)
			values ($1, $2, $3, '{"provider":"email","providers":["email"]}', case when $4 then now() end) returning `+userCols, email, hash, rawOr(in.Data, "{}"), !c.Confirm))
	}
	if err != nil {
		s.authFail(w, err)
		return
	}
	if !c.Confirm {
		out, err := s.openSession(ctx, r, u, "password")
		if err != nil {
			s.authFail(w, err)
			return
		}
		writeJSON(w, 200, out)
		return
	}
	if err := s.sendLink(ctx, u.ID, "signup", email, redirectParam(r), in.flow, nil); err != nil {
		s.authFail(w, err)
		return
	}
	u.ConfirmationSent = &now
	writeJSON(w, 200, u)
}

func redirectParam(r *http.Request) string { return r.URL.Query().Get("redirect_to") }

// mailRequest answers /recover, /otp and /resend: always the same empty answer, whether or not the address has an account.
func (s *Server) mailRequest(purpose string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		ctx, c := r.Context(), s.signInCfg.Load()
		var in struct {
			Email, Phone, Type string
			Data               json.RawMessage
			Create_user        *bool
			flow
		}
		if err := readJSON(w, r, 256<<10, &in); err != nil {
			authErr(w, 400, "bad_json", "Could not parse request body as JSON")
			return
		}
		if in.Phone != "" {
			authErr(w, 400, "phone_provider_disabled", "Unsupported phone provider")
			return
		}
		if purpose == "otp" && !c.MagicLink {
			authErr(w, 422, "otp_disabled", "Sign-in links are disabled for this project")
			return
		}
		email, ae := cleanEmail(in.Email)
		if ae == nil {
			ae = in.flow.check()
		}
		if ae == nil {
			ae = checkMeta(in.Data)
		}
		if ae == nil && !c.mail() {
			ae = &authError{400, "email_provider_disabled", "This project has no email server"}
		}
		if ae == nil {
			ae = s.mayMail(ctx, email)
		}
		if ae != nil {
			s.authFail(w, ae)
			return
		}
		u, err := s.userByEmail(ctx, email)
		if err != nil {
			s.authFail(w, err)
			return
		}
		kind := map[string]string{"recover": "recovery", "otp": "magiclink"}[purpose]
		var check func(context.Context, pgx.Tx) error
		switch {
		case purpose == "resend" && in.Type == "signup":
			if kind = "signup"; u != nil && u.EmailConf != nil {
				u = nil
			}
		case purpose == "resend" && in.Type == "email_change": // the address is not in use yet: find who asked for it
			kind = "email_change"
			var uid string
			err = s.db.Sys.QueryRow(ctx, "select user_id::text from auth.one_time_tokens where kind = 'email_change' and email = $1 order by created_at desc limit 1", email).Scan(&uid)
			if u = nil; err == nil {
				u = &User{ID: uid}
				check = func(ctx context.Context, tx pgx.Tx) error { // only renews: what a new password or a second step has ended stays ended
					if err := lockUser(ctx, tx, uid); err != nil {
						return err
					}
					err := tx.QueryRow(ctx, "select user_id::text from auth.one_time_tokens where user_id = $1 and kind = 'email_change' and email = $2", uid, email).Scan(&uid)
					if errors.Is(err, pgx.ErrNoRows) {
						return errLink
					}
					return err
				}
			} else if !errors.Is(err, pgx.ErrNoRows) {
				s.authFail(w, err)
				return
			}
		case purpose == "resend":
			authErr(w, 400, "validation_failed", "Missing one of these types: signup, email_change")
			return
		case purpose == "otp" && u == nil && c.Signup && (in.Create_user == nil || *in.Create_user):
			u, err = scanUser(s.db.Sys.QueryRow(ctx, `insert into auth.users(email, raw_user_meta_data, raw_app_meta_data) values ($1, $2, '{"provider":"email","providers":["email"]}') returning `+userCols, email, rawOr(in.Data, "{}")))
			if err != nil && !isUnique(err) {
				s.authFail(w, err)
				return
			}
		}
		if u != nil && (u.BannedUntil == nil || u.BannedUntil.Before(time.Now())) {
			if err := s.sendLink(ctx, u.ID, kind, email, redirectParam(r), in.flow, check); err != nil && err != errLink {
				s.authFail(w, err)
				return
			}
		}
		writeJSON(w, 200, map[string]any{})
	}
}

type usedLink struct {
	user              *User
	oldEmail          string // set when the address was changed
	kind              string
	challenge, method string
}

// useLink spends a link (token) or a code (email + code) and applies what it stands for.
func (s *Server) useLink(ctx context.Context, kinds []string, token, email, code string) (*usedLink, error) {
	fail := errLink
	if token == "" {
		fail = errCode
	}
	var out *usedLink
	err := pgx.BeginFunc(ctx, s.db.Sys, func(tx pgx.Tx) error {
		var uid, kind, addr, challenge, method string
		var hash []byte
		var attempts int
		var expires time.Time
		q, args := "token_hash = $2", []any{kinds, hashToken(token)}
		if token == "" {
			q, args = "email = $2 order by created_at desc limit 1", []any{kinds, email}
		}
		// The user first, as everywhere: a new password or a second step may be ending this link right now
		err := tx.QueryRow(ctx, "select user_id::text from auth.one_time_tokens where kind = any($1) and "+q, args...).Scan(&uid)
		if errors.Is(err, pgx.ErrNoRows) {
			return fail
		}
		if err == nil {
			err = lockUser(ctx, tx, uid)
		}
		if err != nil {
			return err
		}
		err = tx.QueryRow(ctx, "select user_id::text, kind, email, coalesce(challenge, ''), coalesce(challenge_method, ''), code_hash, attempts, expires_at from auth.one_time_tokens where kind = any($1) and "+q+" for update", args...).
			Scan(&uid, &kind, &addr, &challenge, &method, &hash, &attempts, &expires)
		if errors.Is(err, pgx.ErrNoRows) {
			return fail
		}
		if err != nil {
			return err
		}
		if time.Now().After(expires) || attempts >= 5 {
			return fail
		}
		if token == "" && !hmac.Equal(hash, s.codeHash(kind, addr, code)) {
			// counted outside this transaction, which is about to be rolled back
			return errWrongCode{uid, kind}
		}
		if _, err := tx.Exec(ctx, "delete from auth.one_time_tokens where user_id = $1 and (kind <> 'email_change' or $2 = 'email_change')", uid, kind); err != nil {
			return err
		}
		oldEmail := ""
		if kind == "email_change" {
			if err := tx.QueryRow(ctx, "select coalesce(email, '') from auth.users where id = $1", uid).Scan(&oldEmail); err != nil {
				return err
			}
		}
		// A password set before the address was confirmed may belong to somebody else: only the sign-up link itself confirms it
		u, err := scanUser(tx.QueryRow(ctx, `update auth.users set email = case when $2 = 'email_change' then $3 else email end,
			encrypted_password = case when email_confirmed_at is null and $2 not in ('signup', 'email_change') and not `+hasStep+` then null else encrypted_password end,
			email_confirmed_at = coalesce(email_confirmed_at, now()), updated_at = now() where id = $1 returning `+userCols, uid, kind, addr))
		if err != nil {
			return err
		}
		if u.BannedUntil != nil && u.BannedUntil.After(time.Now()) {
			return &authError{403, "user_banned", "User is banned"}
		}
		out = &usedLink{u, oldEmail, kind, challenge, method}
		return nil
	})
	var wrong errWrongCode
	if errors.As(err, &wrong) {
		s.db.Sys.Exec(ctx, "update auth.one_time_tokens set attempts = attempts + 1 where user_id = $1 and kind = $2", wrong.uid, wrong.kind)
		return nil, errCode
	}
	if err == nil && out.oldEmail != "" {
		if c := s.signInCfg.Load(); c.mail() {
			s.mail.add(s.buildMail(c, out.oldEmail, "Your email address was changed", "Your account at {0} now uses another email address.", "", "", "", "If this was not you, contact the site right away."))
		}
	}
	return out, err
}

type errWrongCode struct{ uid, kind string }

func (errWrongCode) Error() string { return errCode.msg }

func kindsOf(t string) []string {
	switch t {
	case "email":
		return []string{"signup", "magiclink"}
	case "signup", "invite", "magiclink", "recovery", "email_change":
		return []string{t}
	}
	return nil
}

func (s *Server) openSession(ctx context.Context, r *http.Request, u *User, method string) (out map[string]any, err error) {
	err = pgx.BeginFunc(ctx, s.db.Sys, func(tx pgx.Tx) error {
		var sid string
		if err := tx.QueryRow(ctx, "insert into auth.sessions(user_id, ip, user_agent, method) values ($1, $2, left($3, 300), $4) returning id::text", u.ID, clientFrom(ctx).IP.String(), r.UserAgent(), method).Scan(&sid); err != nil {
			return err
		}
		if err := tx.QueryRow(ctx, "update auth.users set last_sign_in_at = now() where id = $1 returning last_sign_in_at", u.ID).Scan(&u.LastSignIn); err != nil {
			return err
		}
		out, err = s.session(ctx, tx, u, sid, nil)
		return err
	})
	return out, err
}

// verifyPost is verifyOtp() of the client: a code typed by the user, or the token of a link.
func (s *Server) verifyPost(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var in struct{ Type, Email, Token, Token_hash string }
	if err := readJSON(w, r, 64<<10, &in); err != nil {
		authErr(w, 400, "bad_json", "Could not parse request body as JSON")
		return
	}
	ip := "v:" + clientFrom(ctx).IP.String()
	if s.limIP.Blocked(ip) > 0 {
		authErr(w, 429, "over_request_rate_limit", "Request rate limit reached")
		return
	}
	kinds := kindsOf(in.Type)
	email := strings.ToLower(strings.TrimSpace(in.Email))
	if kinds == nil || in.Token_hash == "" && (email == "" || in.Token == "") {
		authErr(w, 400, "validation_failed", "Verify requires a type and either a token hash or an email and a token")
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	x, err := s.useLink(ctx, kinds, in.Token_hash, email, strings.TrimSpace(in.Token))
	if err != nil {
		s.limIP.Hit(ip)
		s.authFail(w, err)
		return
	}
	out, err := s.openSession(ctx, r, x.user, "otp")
	if err != nil {
		s.authFail(w, err)
		return
	}
	writeJSON(w, 200, out)
}

// verifyLink is the link in an email. A HEAD request (link scanners) does not spend it.
func (s *Server) verifyLink(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	to := s.signInCfg.Load().returnURL(q.Get("redirect_to"))
	if r.Method == http.MethodHead {
		return
	}
	ip := "v:" + clientFrom(r.Context()).IP.String()
	if s.limIP.Blocked(ip) > 0 {
		s.returnError(w, r, to, &authError{429, "over_request_rate_limit", "Request rate limit reached"})
		return
	}
	token := q.Get("token_hash")
	if token == "" {
		token = q.Get("token")
	}
	kinds := kindsOf(q.Get("type"))
	if kinds == nil || token == "" {
		s.returnError(w, r, to, errLink)
		return
	}
	x, err := s.useLink(r.Context(), kinds, token, "", "")
	if err != nil {
		s.limIP.Hit(ip)
		s.returnError(w, r, to, err)
		return
	}
	s.returnUser(w, r, to, x.user, "otp", x.kind, x.challenge, x.method)
}

// returnUser sends the browser back to the site, signed in: with a one-time code (PKCE) or with the session after the "#".
func (s *Server) returnUser(w http.ResponseWriter, r *http.Request, to string, u *User, how, kind, challenge, method string) {
	ctx := r.Context()
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	if to == "" {
		s.authPage(w, r, 200, "Your email address is confirmed", "You can close this page and sign in.")
		return
	}
	dest, err := url.Parse(to)
	if err != nil {
		s.returnError(w, r, "", err)
		return
	}
	if challenge != "" {
		code := newUUID()
		if _, err := s.db.Sys.Exec(ctx, "insert into auth.flow_codes(code_hash, user_id, challenge, challenge_method, method, expires_at) values ($1, $2, $3, $4, $5, $6)", hashToken(code), u.ID, challenge, method, how, time.Now().Add(codeTTL)); err != nil {
			s.returnError(w, r, to, err)
			return
		}
		q := dest.Query()
		q.Set("code", code)
		dest.RawQuery = q.Encode()
		http.Redirect(w, r, dest.String(), http.StatusSeeOther)
		return
	}
	out, err := s.openSession(ctx, r, u, how)
	if err != nil {
		s.returnError(w, r, to, err)
		return
	}
	f := url.Values{"access_token": {out["access_token"].(string)}, "refresh_token": {out["refresh_token"].(string)}, "token_type": {"bearer"},
		"expires_in": {strconv.Itoa(out["expires_in"].(int))}, "expires_at": {strconv.FormatInt(out["expires_at"].(int64), 10)}}
	if kind != "" {
		f.Set("type", kind)
	}
	dest.Fragment, dest.RawFragment = "", ""
	http.Redirect(w, r, dest.String()+"#"+f.Encode(), http.StatusSeeOther)
}

func (s *Server) returnError(w http.ResponseWriter, r *http.Request, to string, err error) {
	var ae *authError
	if !errors.As(err, &ae) {
		if isUnique(err) {
			ae = &authError{422, "email_exists", "A user with this email address has already been registered"}
		} else {
			logAuth(err)
			ae = &authError{500, "unexpected_failure", "Internal error"}
		}
	}
	w.Header().Set("Cache-Control", "no-store")
	dest, perr := url.Parse(to)
	if to == "" || perr != nil {
		s.authPage(w, r, ae.status, "This link does not work", ae.msg)
		return
	}
	kind := "access_denied"
	if ae.status >= 500 {
		kind = "server_error"
	}
	v := url.Values{"error": {kind}, "error_code": {ae.code}, "error_description": {ae.msg}}
	q := dest.Query()
	for k := range v {
		q.Set(k, v.Get(k))
	}
	dest.RawQuery, dest.Fragment, dest.RawFragment = q.Encode(), "", ""
	http.Redirect(w, r, dest.String()+"#"+v.Encode(), http.StatusSeeOther)
}

// authPage is shown when a project has no site to return to.
func (s *Server) authPage(w http.ResponseWriter, r *http.Request, status int, title, text string) {
	lang := pageLang(r)
	writePage(w, status, lang, translate(lang, title), "<p>"+html.EscapeString(translate(lang, text))+"</p>")
}

// exchangeCode is the last step of PKCE: only the browser that started the sign-in knows the verifier.
func (s *Server) exchangeCode(w http.ResponseWriter, r *http.Request, code, verifier string) {
	ctx := r.Context()
	if code == "" || verifier == "" || len(verifier) > 256 {
		authErr(w, 400, "validation_failed", "invalid request: both auth code and code verifier should be non-empty")
		return
	}
	var uid, challenge, method, how string
	var expires time.Time
	err := s.db.Sys.QueryRow(ctx, "delete from auth.flow_codes where code_hash = $1 returning user_id::text, challenge, challenge_method, method, expires_at", hashToken(code)).Scan(&uid, &challenge, &method, &how, &expires)
	if errors.Is(err, pgx.ErrNoRows) || err == nil && time.Now().After(expires) {
		authErr(w, 404, "flow_state_not_found", "invalid flow state, no valid flow state found")
		return
	}
	if err != nil {
		s.authFail(w, err)
		return
	}
	got := verifier
	if method == "s256" {
		h := sha256.Sum256([]byte(verifier))
		got = b64.EncodeToString(h[:])
	}
	if subtle.ConstantTimeCompare([]byte(got), []byte(challenge)) != 1 {
		authErr(w, 400, "bad_code_verifier", "code challenge does not match previously saved code verifier")
		return
	}
	u, err := scanUser(s.db.Sys.QueryRow(ctx, "select "+userCols+" from auth.users where id = $1", uid))
	if err != nil {
		s.authFail(w, err)
		return
	}
	if u.BannedUntil != nil && u.BannedUntil.After(time.Now()) {
		authErr(w, 400, "user_banned", "User is banned")
		return
	}
	out, err := s.openSession(ctx, r, u, how)
	if err != nil {
		s.authFail(w, err)
		return
	}
	writeJSON(w, 200, out)
}

// changeEmail sends a link to the new address; the address changes when it is used.
func (s *Server) changeEmail(ctx context.Context, r *http.Request, by *Claims, want string, f flow) (string, error) {
	email, ae := cleanEmail(want)
	if ae == nil {
		ae = f.check()
	}
	if ae == nil && !s.signInCfg.Load().mail() {
		ae = &authError{422, "email_change_disabled", "Email can only be changed by an administrator"}
	}
	if ae == nil {
		ae = s.mayMail(ctx, email)
	}
	if ae != nil {
		return "", ae
	}
	if u, err := s.userByEmail(ctx, email); err != nil || u != nil {
		if err == nil {
			err = &authError{422, "email_exists", "A user with this email address has already been registered"}
		}
		return "", err
	}
	return email, s.sendLink(ctx, by.Sub, "email_change", email, redirectParam(r), f, func(ctx context.Context, tx pgx.Tx) error { return s.mayChange(ctx, tx, by) })
}

// invite opens an account and sends the invitation; for the secret key and the panel.
func (s *Server) invite(ctx context.Context, email, redirect string, data json.RawMessage) (*User, error) {
	e, ae := cleanEmail(email)
	if ae != nil {
		return nil, ae
	}
	if !s.signInCfg.Load().mail() {
		return nil, &authError{400, "email_provider_disabled", "This project has no email server"}
	}
	u, err := s.userByEmail(ctx, e)
	if err != nil {
		return nil, err
	}
	if u != nil && u.EmailConf != nil {
		return nil, &authError{422, "email_exists", "A user with this email address has already been registered"}
	}
	if u == nil {
		if u, err = s.createUser(ctx, userPatch{Email: &e, UserMeta: data}); err != nil {
			return nil, err
		}
	}
	return u, s.sendLink(ctx, u.ID, "invite", e, redirect, flow{}, nil)
}

// generateLink returns the link instead of sending it: for apps that send their own emails.
func (s *Server) generateLink(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var in struct {
		Type, Email, New_email, Password, Redirect_to string
		Data                                          json.RawMessage
	}
	if err := readJSON(w, r, 256<<10, &in); err != nil {
		authErr(w, 400, "bad_json", "Could not parse request body as JSON")
		return
	}
	kind := in.Type
	if kind == "email_change_new" || kind == "email_change_current" {
		kind = "email_change"
	}
	email, ae := cleanEmail(in.Email)
	if ae != nil || kindsOf(kind) == nil || kind == "email" {
		authErr(w, 400, "validation_failed", "A type and a valid email address are required")
		return
	}
	u, err := s.userByEmail(ctx, email)
	if err == nil && u == nil {
		if kind == "signup" || kind == "invite" || kind == "magiclink" {
			p := userPatch{Email: &email, UserMeta: in.Data}
			if in.Password != "" {
				p.Password = &in.Password
			}
			u, err = s.createUser(ctx, p)
		} else {
			err = errNotFound
		}
	} else if err == nil && (kind == "signup" || kind == "invite") && u.EmailConf != nil {
		err = &authError{422, "email_exists", "A user with this email address has already been registered"}
	}
	if err == nil && kind == "email_change" {
		if email, ae = cleanEmail(in.New_email); ae != nil {
			err = ae
		}
	}
	var token, code string
	if err == nil {
		token, code, err = s.newLink(ctx, u.ID, kind, email, flow{}, nil)
	}
	s.audit(ctx, "secret key", "user.link", in.Type, nil, err)
	if err != nil {
		s.authFail(w, err)
		return
	}
	to := in.Redirect_to
	if to == "" {
		to = redirectParam(r)
	}
	to = s.signInCfg.Load().returnURL(to)
	b, _ := json.Marshal(u)
	var out map[string]any
	json.Unmarshal(b, &out)
	out["action_link"], out["email_otp"], out["hashed_token"], out["redirect_to"], out["verification_type"] = s.linkURL(token, kind, to), code, token, to, in.Type
	writeJSON(w, 200, out)
}
