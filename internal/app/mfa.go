package app

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
)

// Second step at sign-in for the users of an app (auth.mfa of the Supabase client), with an authenticator app. The session
// remembers the factor it was confirmed with; "aal" in the token follows from that. Secrets are sealed with the key of the
// server and not of the project, so that they still open in a copy and in a project opened from a backup.

const (
	challengeTTL = 5 * time.Minute
	maxFactors   = 10
	mfaLabel     = "app-second-step"
)

var (
	errFactor   = &authError{404, "mfa_factor_not_found", "Factor not found"}
	errNeedStep = &authError{401, "insufficient_aal", "AAL2 session is required to update email or password when MFA is enabled."}
)

// secondStep tells whether the user has an authenticator app that is turned on.
func (u *User) secondStep() bool {
	var l []struct{ Status string }
	json.Unmarshal(u.Factors, &l)
	return slices.ContainsFunc(l, func(f struct{ Status string }) bool { return f.Status == "verified" })
}

// lockUser lets one change of the sign-in of a user happen at a time: turning on a second step, a new password, a new address.
func lockUser(ctx context.Context, tx pgx.Tx, id string) error {
	_, err := tx.Exec(ctx, "select from auth.users where id = $1 for no key update", id)
	return err
}

// mayChange is the last check before a user changes the own password or address, in the transaction that does it: while the
// request waited, the second step may have been turned on and this session closed.
func (s *Server) mayChange(ctx context.Context, tx pgx.Tx, c *Claims) error {
	if err := lockUser(ctx, tx, c.Sub); err != nil {
		return err
	}
	var open bool
	if err := tx.QueryRow(ctx, "select exists (select from auth.sessions where id = $1 and revoked_at is null)", c.SessionID).Scan(&open); err != nil {
		return err
	}
	if !open {
		return errSessionGone
	}
	enrolled, passed, err := s.assurance(ctx, tx, c)
	if err == nil && enrolled && !passed {
		return errNeedStep
	}
	return err
}

// assurance tells whether a user has a second step, and whether this session has passed it. Both the token and the session
// must say so: an older token of the same session was made before the second step.
func (s *Server) assurance(ctx context.Context, tx rowQuerier, c *Claims) (enrolled, passed bool, err error) {
	err = tx.QueryRow(ctx, `select exists (select from auth.mfa_factors where user_id = $1 and status = 'verified'),
		exists (select from auth.sessions where id = $2 and user_id = $1 and revoked_at is null and factor_id is not null)`, c.Sub, c.SessionID).Scan(&enrolled, &passed)
	return enrolled, passed && c.AAL == "aal2", err
}

type rowQuerier interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

func (s *Server) enrollFactor(w http.ResponseWriter, r *http.Request) {
	c, ok := s.authUser(w, r)
	if !ok {
		return
	}
	var in struct{ Friendly_name, Factor_type, Issuer string }
	if err := readJSON(w, r, 8<<10, &in); err != nil {
		authErr(w, 400, "bad_json", "Could not parse request body as JSON")
		return
	}
	name, issuer := strings.TrimSpace(in.Friendly_name), strings.TrimSpace(in.Issuer)
	switch {
	case in.Factor_type == "phone" || in.Factor_type == "webauthn":
		authErr(w, 422, "mfa_"+in.Factor_type+"_enroll_not_enabled", "MFA enroll is disabled for "+in.Factor_type+"; use totp")
		return
	case in.Factor_type != "totp":
		authErr(w, 400, "validation_failed", "factor_type needs to be totp")
		return
	case utf8.RuneCountInString(name) > 100 || utf8.RuneCountInString(issuer) > 50 || strings.ContainsAny(issuer, ":\x00") || strings.ContainsRune(name, 0):
		authErr(w, 400, "validation_failed", "friendly_name has at most 100 characters, issuer at most 50 and no colon")
		return
	}
	if issuer == "" {
		for _, x := range []string{s.signInCfg.Load().SiteURL, s.cfg.URL} {
			if u, err := url.Parse(x); err == nil && u.Hostname() != "" {
				issuer = tail(u.Hostname(), 72) // both places in the picture
				break
			}
		}
	}
	who := c.Email
	if who == "" {
		who = c.Sub
	}
	secret := make([]byte, 20)
	rand.Read(secret)
	text := totp32.EncodeToString(secret)
	uri := totpURI(issuer, who, text)
	rows, err := qrMatrix(uri)
	if err != nil {
		authErr(w, 400, "validation_failed", "issuer is too long")
		return
	}
	sealed, err := seal(s.cfg.Master, mfaLabel, secret)
	if err != nil {
		s.authFail(w, err)
		return
	}
	var id string
	err = pgx.BeginFunc(r.Context(), s.db.Sys, func(tx pgx.Tx) error {
		ctx := r.Context()
		if err := tx.QueryRow(ctx, "select id::text from auth.users where id = $1 for no key update", c.Sub).Scan(&id); err != nil { // one at a time
			if errors.Is(err, pgx.ErrNoRows) {
				return errNotFound
			}
			return err
		}
		enrolled, passed, err := s.assurance(ctx, tx, c)
		if err != nil {
			return err
		}
		if enrolled && !passed { // a stolen password must not be enough to add a phone
			return &authError{403, "insufficient_aal", "AAL2 required to enroll a new factor"}
		}
		// What was started and never confirmed makes room
		if _, err := tx.Exec(ctx, "delete from auth.mfa_factors where user_id = $1 and status = 'unverified' and (created_at < now() - $2::interval or friendly_name = $3 and $3 <> '')", c.Sub, challengeTTL, name); err != nil {
			return err
		}
		var n int
		var taken bool
		if err := tx.QueryRow(ctx, "select count(*), coalesce(bool_or(friendly_name = $2 and $2 <> ''), false) from auth.mfa_factors where user_id = $1", c.Sub, name).Scan(&n, &taken); err != nil {
			return err
		}
		if taken {
			return &authError{422, "mfa_factor_name_conflict", "A factor with the friendly name \"" + name + "\" for this user already exists"}
		}
		if n >= maxFactors {
			return &authError{422, "too_many_enrolled_mfa_factors", "Maximum number of factors reached, unenroll to continue"}
		}
		return tx.QueryRow(ctx, "insert into auth.mfa_factors(user_id, friendly_name, secret) values ($1, $2, $3) returning id::text", c.Sub, name, sealed).Scan(&id)
	})
	if err != nil {
		s.authFail(w, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, 200, map[string]any{"id": id, "type": "totp", "friendly_name": name, "totp": map[string]string{"qr_code": qrSVG(rows), "secret": text, "uri": uri}})
}

// totpURI is what the QR code contains. A long address is cut: it is only shown in the authenticator app.
func totpURI(issuer, who, secret string) string {
	for short := []rune(who); ; short = short[:len(short)-1] {
		label := string(short)
		if label != who {
			label += "…"
		}
		u := "otpauth://totp/" + url.PathEscape(issuer) + ":" + url.PathEscape(label) + "?" + url.Values{"secret": {secret}, "issuer": {issuer}}.Encode()
		if len(u) <= qrMax || len(short) == 0 {
			return u
		}
	}
}

func (s *Server) challengeFactor(w http.ResponseWriter, r *http.Request) {
	c, ok := s.authUser(w, r)
	if !ok {
		return
	}
	factor := r.PathValue("id")
	if !isUUID(factor) {
		s.authFail(w, errFactor)
		return
	}
	var id string
	until := time.Now().Add(challengeTTL)
	err := pgx.BeginFunc(r.Context(), s.db.Sys, func(tx pgx.Tx) error {
		ctx := r.Context()
		if err := tx.QueryRow(ctx, "select id::text from auth.mfa_factors where id = $1 and user_id = $2 for update", factor, c.Sub).Scan(&id); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return errFactor
			}
			return err
		}
		// Ten open ones of a session are plenty; nobody fills the table, or pushes out those of somebody else, by asking again and again
		if _, err := tx.Exec(ctx, `delete from auth.mfa_challenges where factor_id = $1 and (expires_at < now() - interval '1 hour'
			or session_id = $2 and id not in (select id from auth.mfa_challenges where factor_id = $1 and session_id = $2 order by created_at desc limit 9))`, factor, c.SessionID); err != nil {
			return err
		}
		err := tx.QueryRow(ctx, `insert into auth.mfa_challenges(factor_id, session_id, expires_at) select $1, id, $3 from auth.sessions
			where id = $2 and user_id = $4 and revoked_at is null returning id::text`, factor, c.SessionID, until, c.Sub).Scan(&id)
		if errors.Is(err, pgx.ErrNoRows) {
			return errSessionGone
		}
		return err
	})
	if err != nil {
		s.authFail(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"id": id, "type": "totp", "expires_at": until.Unix()})
}

var errSessionGone = &authError{403, "session_not_found", "Session from session_id claim in JWT does not exist"}

// codePause is how long a factor rests after wrong codes: nothing up to the 4th in a row, then 15 minutes after every 5th,
// twice as long each time, at most 4 hours. The count is stored, so neither a restart nor another address starts it again.
func codePause(failed int) time.Duration {
	if failed == 0 || failed%5 != 0 {
		return 0
	}
	return min(15*time.Minute<<min(failed/5-1, 8), 4*time.Hour)
}

// verifyFactor checks a code. The row lock makes sure that a code works once and that guesses are counted one by one.
func (s *Server) verifyFactor(w http.ResponseWriter, r *http.Request) {
	c, ok := s.authUser(w, r)
	if !ok {
		return
	}
	var in struct{ Challenge_id, Code string }
	if err := readJSON(w, r, 8<<10, &in); err != nil {
		authErr(w, 400, "bad_json", "Could not parse request body as JSON")
		return
	}
	factor := r.PathValue("id")
	if !isUUID(factor) {
		s.authFail(w, errFactor)
		return
	}
	if !isUUID(in.Challenge_id) {
		authErr(w, 400, "validation_failed", "challenge_id must be the id of a challenge")
		return
	}
	var out map[string]any
	var fail *authError // after a wrong code the count must be stored: no error, or the transaction would be undone
	var wait time.Duration
	var ended []string
	ctx, stop := settled(r.Context()) // a closed connection must not undo the count of wrong codes
	defer stop()
	err := pgx.BeginFunc(ctx, s.db.Sys, func(tx pgx.Tx) error {
		var status string
		var sealed []byte
		var last int64
		var failed int
		var blocked *time.Time
		// Of two factors that are confirmed for the first time at the same moment, the second needs the first
		if err := lockUser(ctx, tx, c.Sub); err != nil {
			return err
		}
		err := tx.QueryRow(ctx, "select status, secret, last_step, failed, blocked_until from auth.mfa_factors where id = $1 and user_id = $2 for update", factor, c.Sub).Scan(&status, &sealed, &last, &failed, &blocked)
		if errors.Is(err, pgx.ErrNoRows) {
			return errFactor
		}
		if err != nil {
			return err
		}
		if blocked != nil && blocked.After(time.Now()) {
			wait = time.Until(*blocked)
			fail = &authError{429, "over_request_rate_limit", "Too many wrong codes. Try again later"}
			return nil
		}
		var until time.Time
		err = tx.QueryRow(ctx, "select expires_at from auth.mfa_challenges where id = $1 and factor_id = $2 and session_id = $3", in.Challenge_id, factor, c.SessionID).Scan(&until)
		if errors.Is(err, pgx.ErrNoRows) {
			return &authError{422, "mfa_factor_not_found", "MFA factor with the provided challenge ID not found"}
		}
		if err != nil {
			return err
		}
		if until.Before(time.Now()) {
			return &authError{422, "mfa_challenge_expired", "MFA challenge " + in.Challenge_id + " has expired, verify against another challenge or create a new challenge."}
		}
		enrolled, passed, err := s.assurance(ctx, tx, c)
		if err != nil {
			return err
		}
		if status != "verified" && enrolled && !passed {
			return &authError{403, "insufficient_aal", "AAL2 required to verify a new factor"}
		}
		secret, err := open(s.cfg.Master, mfaLabel, sealed)
		if err != nil {
			return errors.New("the secret of a second step could not be decrypted (BASEHIVE_SECRET may have changed); remove the factor of this user")
		}
		step, right := totpStep(secret, cleanCode(in.Code), time.Now())
		if !right || step <= last {
			failed++
			var pause *time.Time
			if d := codePause(failed); d > 0 {
				t := time.Now().Add(d)
				pause = &t
				slog.Warn("too many wrong codes for the second step of a user", "user", c.Sub, "pause", d.String())
			}
			fail = &authError{422, "mfa_verification_failed", "Invalid TOTP code entered"}
			_, err := tx.Exec(ctx, "update auth.mfa_factors set failed = $2, blocked_until = $3 where id = $1", factor, failed, pause)
			return err
		}
		if _, err := tx.Exec(ctx, "update auth.mfa_factors set status = 'verified', last_step = $2, failed = 0, blocked_until = null, updated_at = case when status = 'verified' then updated_at else now() end where id = $1", factor, step); err != nil {
			return err
		}
		// The same order as in refresh: first the tokens, then the session
		if _, err := tx.Exec(ctx, "select from auth.refresh_tokens where session_id = $1 order by id for update", c.SessionID); err != nil {
			return err
		}
		t, err := tx.Exec(ctx, "update auth.sessions set factor_id = $3, factor_at = now(), refreshed_at = now() where id = $1 and user_id = $2 and revoked_at is null", c.SessionID, c.Sub, factor)
		if err != nil {
			return err
		}
		if t.RowsAffected() == 0 {
			return errSessionGone
		}
		// A refresh token from before the second step must not lead to a session that has passed it
		if _, err := tx.Exec(ctx, "delete from auth.refresh_tokens where session_id = $1", c.SessionID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "delete from auth.mfa_challenges where session_id = $1", c.SessionID); err != nil {
			return err
		}
		if status != "verified" { // turned on just now: what was started without a second step ends, above all a change of the address
			if _, err := tx.Exec(ctx, "delete from auth.one_time_tokens where user_id = $1", c.Sub); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, "delete from auth.mfa_factors where user_id = $1 and status = 'unverified'", c.Sub); err != nil {
				return err
			}
			rows, err := tx.Query(ctx, "update auth.sessions set revoked_at = now() where user_id = $1 and revoked_at is null and factor_id is null returning id::text", c.Sub)
			if err != nil {
				return err
			}
			if ended, err = pgx.CollectRows(rows, pgx.RowTo[string]); err != nil {
				return err
			}
		}
		u, err := scanUser(tx.QueryRow(ctx, "select "+userCols+" from auth.users where id = $1", c.Sub))
		if err != nil {
			return err
		}
		if u.BannedUntil != nil && u.BannedUntil.After(time.Now()) {
			return &authError{400, "user_banned", "User is banned"}
		}
		out, err = s.session(ctx, tx, u, c.SessionID, nil)
		return err
	})
	if err == nil {
		s.ended(ended)
	}
	if err == nil && fail != nil {
		err = fail
		if wait > 0 {
			w.Header().Set("Retry-After", strconv.Itoa(int(wait.Seconds())+1))
		}
	}
	if err != nil {
		s.authFail(w, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, 200, out)
}

func (s *Server) unenrollFactor(w http.ResponseWriter, r *http.Request) {
	c, ok := s.authUser(w, r)
	if !ok {
		return
	}
	factor := r.PathValue("id")
	if !isUUID(factor) {
		s.authFail(w, errFactor)
		return
	}
	err := pgx.BeginFunc(r.Context(), s.db.Sys, func(tx pgx.Tx) error {
		var status string
		err := tx.QueryRow(r.Context(), "select status from auth.mfa_factors where id = $1 and user_id = $2 for update", factor, c.Sub).Scan(&status)
		if errors.Is(err, pgx.ErrNoRows) {
			return errFactor
		}
		if err != nil {
			return err
		}
		if _, passed, err := s.assurance(r.Context(), tx, c); err != nil {
			return err
		} else if status == "verified" && !passed {
			return &authError{422, "insufficient_aal", "AAL2 required to unenroll verified factor"}
		}
		_, err = tx.Exec(r.Context(), "delete from auth.mfa_factors where id = $1", factor)
		return err
	})
	if err != nil {
		s.authFail(w, err)
		return
	}
	writeJSON(w, 200, map[string]string{"id": factor})
}

// removeFactor is the way back in when the phone is lost. Whoever has it may also have an open session, so all of them end.
func (s *Server) removeFactor(ctx context.Context, user, factor string) error {
	if !isUUID(user) || !isUUID(factor) {
		return errFactor
	}
	t, err := s.db.Sys.Exec(ctx, "delete from auth.mfa_factors where id = $1 and user_id = $2", factor, user)
	if err != nil {
		return err
	}
	if t.RowsAffected() == 0 {
		return errFactor
	}
	return s.killSessions(ctx, user, "", "")
}

func (s *Server) mfaRoutes(m *http.ServeMux, key, service func(http.HandlerFunc) http.HandlerFunc) {
	m.HandleFunc("POST /auth/v1/factors", key(s.enrollFactor))
	m.HandleFunc("POST /auth/v1/factors/{id}/challenge", key(s.challengeFactor))
	m.HandleFunc("POST /auth/v1/factors/{id}/verify", key(s.verifyFactor))
	m.HandleFunc("DELETE /auth/v1/factors/{id}", key(s.unenrollFactor))
	m.HandleFunc("GET /auth/v1/admin/users/{id}/factors", service(func(w http.ResponseWriter, r *http.Request) {
		if !isUUID(r.PathValue("id")) {
			s.authFail(w, errNotFound)
			return
		}
		u, err := scanUser(s.db.Sys.QueryRow(r.Context(), "select "+userCols+" from auth.users where id = $1", r.PathValue("id")))
		if err != nil {
			s.authFail(w, err)
			return
		}
		if u.Factors == nil {
			u.Factors = json.RawMessage("[]")
		}
		writeJSON(w, 200, u.Factors)
	}))
	m.HandleFunc("DELETE /auth/v1/admin/users/{id}/factors/{factor}", service(func(w http.ResponseWriter, r *http.Request) {
		err := s.removeFactor(r.Context(), r.PathValue("id"), r.PathValue("factor"))
		s.audit(r.Context(), "secret key", "user.factor_remove", r.PathValue("id"), nil, err)
		if err != nil {
			s.authFail(w, err)
			return
		}
		writeJSON(w, 200, map[string]string{"id": r.PathValue("factor")})
	}))
}
