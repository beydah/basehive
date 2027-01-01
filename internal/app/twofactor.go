package app

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha1"
	"crypto/subtle"
	"encoding/base32"
	"encoding/binary"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

// Two-step sign-in to the panel with an authenticator app (TOTP, RFC 6238: SHA-1, 6 digits, 30 seconds).
// An empty member id is the root administrator. Agent keys are not affected: they are limited by their permissions.

var totp32 = base32.StdEncoding.WithPadding(base32.NoPadding)

func totpCode(secret []byte, step int64) string {
	m := hmac.New(sha1.New, secret)
	binary.Write(m, binary.BigEndian, step)
	h := m.Sum(nil)
	o := h[len(h)-1] & 15
	return fmt.Sprintf("%06d", (binary.BigEndian.Uint32(h[o:])&0x7fffffff)%1000000)
}

// totpStep returns the time step a code belongs to; the clock of the phone may be 30 seconds off.
func totpStep(secret []byte, code string, now time.Time) (int64, bool) {
	at := now.Unix() / 30
	var found int64
	for d := int64(-1); d <= 1; d++ {
		if subtle.ConstantTimeCompare([]byte(totpCode(secret, at+d)), []byte(code)) == 1 {
			found = at + d
		}
	}
	return found, found != 0
}

func cleanCode(s string) string {
	return strings.ToLower(strings.NewReplacer(" ", "", "-", "").Replace(s))
}

func (h *Hub) secondFactorOn(ctx context.Context, member string) (on bool, err error) {
	err = h.db.QueryRow(ctx, "select exists (select 1 from second_factor where member_id is not distinct from nullif($1, '')::uuid and confirmed)", member).Scan(&on)
	return on, err
}

var (
	errNeedCode  = &httpError{401, "second_factor_required", "Enter the 6-digit code from your authenticator app"}
	errWrongTOTP = &httpError{401, "second_factor_wrong", "The code is wrong or was already used"}
)

// checkSecondFactor spends a code of the app or a recovery code. The row lock makes sure that a code works only once.
func (h *Hub) checkSecondFactor(ctx context.Context, member, code string, confirmed bool) error {
	return pgx.BeginFunc(ctx, h.db, func(tx pgx.Tx) error {
		var sealed []byte
		var last int64
		var recovery [][]byte
		err := tx.QueryRow(ctx, "select secret, last_step, recovery from second_factor where member_id is not distinct from nullif($1, '')::uuid and confirmed = $2 for update", member, confirmed).Scan(&sealed, &last, &recovery)
		if errors.Is(err, pgx.ErrNoRows) {
			if confirmed {
				return nil // not turned on
			}
			return &httpError{409, "second_factor_not_started", "Start again: scan a new code"}
		}
		if err != nil {
			return err
		}
		code = cleanCode(code)
		if code == "" {
			return errNeedCode
		}
		if len(code) == 6 {
			secret, err := open(h.cfg.Secret, "second-factor", sealed)
			if err != nil {
				return errors.New("the second factor could not be decrypted (BASEHIVE_SECRET may have changed); see basehive reset-2fa")
			}
			step, ok := totpStep(secret, code, time.Now())
			if !ok || step <= last {
				return errWrongTOTP
			}
			_, err = tx.Exec(ctx, "update second_factor set last_step = $2 where member_id is not distinct from nullif($1, '')::uuid", member, step)
			return err
		}
		for i, x := range recovery {
			if hmac.Equal(x, hashToken("recovery:"+code)) {
				_, err := tx.Exec(ctx, "update second_factor set recovery = $2 where member_id is not distinct from nullif($1, '')::uuid", member, append(recovery[:i:i], recovery[i+1:]...))
				return err
			}
		}
		return errWrongTOTP
	})
}

// tryCode is checkSecondFactor with a limit. One code after the other: many sent at the same time must not get past it.
func (h *Hub) tryCode(ctx context.Context, key, member, code string, confirmed bool) error {
	h.codeGate.Lock()
	defer h.codeGate.Unlock()
	if h.limAdmin.Blocked(key) > 0 {
		return &httpError{429, "too_many_attempts", "Too many attempts. Try again later."}
	}
	err := h.checkSecondFactor(ctx, member, code, confirmed)
	var he *httpError
	if errors.As(err, &he) && he != errNeedCode {
		h.limAdmin.Hit(key)
	}
	return err
}

// ownPassword asks for the password again before the sign-in of an account is changed: an open panel is not enough.
func (h *Hub) ownPassword(ctx context.Context, p *principal, pass string) error {
	if p.Kind == "agent" {
		return &httpError{403, "human_only", "Only a person has a second step"}
	}
	key := "2fa-pw:" + p.MemberID
	user := h.cfg.RootUser
	if p.MemberID != "" {
		user = p.Email
	}
	m, _, err := h.checkLogin(ctx, user, pass, key)
	var he *httpError
	if err != nil && (!errors.As(err, &he) || he.status == 429) {
		return err
	}
	if err != nil || m != p.MemberID {
		return &httpError{403, "wrong_password", "The password is wrong"}
	}
	return nil
}

func (h *Hub) secondFactorRoutes(on func(pattern, scope string, fn adminFn)) {
	type in struct{ Password, Code string }
	on("POST /me/second-factor", "", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		x, err := body[in](w, r, 4<<10)
		if err != nil {
			return nil, err
		}
		if err := h.ownPassword(ctx, p, x.Password); err != nil {
			return nil, err
		}
		if on, err := h.secondFactorOn(ctx, p.MemberID); err != nil || on {
			if err == nil {
				err = &httpError{409, "second_factor_on", "The second step is already turned on"}
			}
			return nil, err
		}
		secret := make([]byte, 20)
		rand.Read(secret)
		sealed, err := seal(h.cfg.Secret, "second-factor", secret)
		if err != nil {
			return nil, err
		}
		if _, err := h.db.Exec(ctx, "insert into second_factor(member_id, secret) values (nullif($1, '')::uuid, $2) on conflict on constraint second_factor_member_key do update set secret = excluded.secret, last_step = 0, recovery = '{}', created_at = now() where not second_factor.confirmed", p.MemberID, sealed); err != nil {
			return nil, err
		}
		who := p.Email
		if who == "" {
			who = h.cfg.RootUser
		}
		host := h.cfg.URL
		if u, err := url.Parse(h.cfg.URL); err == nil {
			host = u.Host
		}
		label := url.PathEscape("BaseHive:" + who + "@" + host)
		if p.Email != "" {
			label = url.PathEscape("BaseHive:" + who)
		}
		return map[string]string{"secret": totp32.EncodeToString(secret), "uri": "otpauth://totp/" + label + "?" + url.Values{"secret": {totp32.EncodeToString(secret)}, "issuer": {"BaseHive"}}.Encode()}, nil
	})
	on("POST /me/second-factor/confirm", "", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		x, err := body[in](w, r, 4<<10)
		if err != nil {
			return nil, err
		}
		if p.Kind == "agent" {
			return nil, &httpError{403, "human_only", "Only a person has a second step"}
		}
		if len(cleanCode(x.Code)) != 6 {
			return nil, errNeedCode
		}
		key := "2fa:" + p.MemberID
		if err := h.tryCode(ctx, key, p.MemberID, x.Code, false); err != nil {
			if errors.Is(err, errWrongTOTP) {
				err = &httpError{400, "second_factor_wrong", errWrongTOTP.message} // 401 would sign the panel out
			}
			return nil, err
		}
		var codes []string
		var hashes [][]byte
		for range 10 {
			b := make([]byte, 10)
			rand.Read(b)
			c := strings.ToLower(totp32.EncodeToString(b))
			codes = append(codes, c[:4]+"-"+c[4:8]+"-"+c[8:12]+"-"+c[12:])
			hashes = append(hashes, hashToken("recovery:"+c))
		}
		_, err = h.db.Exec(ctx, "update second_factor set confirmed = true, recovery = $2 where member_id is not distinct from nullif($1, '')::uuid", p.MemberID, hashes)
		if err == nil { // other open sessions were signed in without the second step
			_, err = h.db.Exec(ctx, "delete from sessions where member_id is not distinct from nullif($1, '')::uuid and hash <> $2", p.MemberID, p.hash)
		}
		h.auditAs(ctx, nil, p.Name, "auth.second_factor_on", "", nil, err)
		return map[string]any{"recovery_codes": codes}, err
	})
	on("DELETE /me/second-factor", "", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		x, err := body[in](w, r, 4<<10)
		if err != nil {
			return nil, err
		}
		if err := h.ownPassword(ctx, p, x.Password); err != nil {
			return nil, err
		}
		if err := h.tryCode(ctx, "2fa-pw:"+p.MemberID, p.MemberID, x.Code, true); err != nil {
			var he *httpError
			if errors.As(err, &he) && he.status == 401 {
				err = &httpError{400, he.code, he.message}
			}
			return nil, err
		}
		_, err = h.db.Exec(ctx, "delete from second_factor where member_id is not distinct from nullif($1, '')::uuid", p.MemberID)
		h.auditAs(ctx, nil, p.Name, "auth.second_factor_off", "", nil, err)
		return map[string]bool{"ok": err == nil}, err
	})
	on("DELETE /members/{id}/second-factor", "members", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		id := r.PathValue("id")
		if !isUUID(id) {
			return nil, errNotFound
		}
		if id == p.MemberID {
			return nil, &httpError{409, "self_lockout", "Turn off your own second step in your account menu"}
		}
		var email string
		err := h.db.QueryRow(ctx, "delete from second_factor f using members m where m.id = f.member_id and m.id = $1 returning m.email", id).Scan(&email)
		h.auditAs(ctx, nil, p.Name, "auth.second_factor_off", email, nil, err)
		return map[string]bool{"ok": err == nil}, err
	})
}

// ResetSecondFactor is the way back in from the server when the phone and the recovery codes are lost:
// docker compose exec basehive basehive reset-2fa <username or email>
func ResetSecondFactor(ctx context.Context, cfg *Config, user string) error {
	c, err := pgx.Connect(ctx, cfg.hubDSN())
	if err != nil {
		return hideDSN(err)
	}
	defer c.Close(ctx)
	q := "delete from second_factor where member_id = (select id from members where lower(email) = lower($1))"
	if user == cfg.RootUser {
		q = "delete from second_factor where member_id is null and $1 <> ''"
	}
	t, err := c.Exec(ctx, q, user)
	if err == nil && t.RowsAffected() == 0 {
		return errors.New("this account has no second step")
	}
	return err
}
