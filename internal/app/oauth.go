package app

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

// Sign-in through Google and GitHub (OAuth 2 with PKCE). The state is encrypted and bound to the browser with a cookie:
// a link made by somebody else cannot sign a visitor into a foreign account.

type oauthProfile struct {
	ID, Email, Name, Avatar, Login string
	Verified                       bool
}

type oauthProvider struct {
	authorize, token, scopes string
	profile                  func(ctx context.Context, p oauthProvider, token string) (*oauthProfile, error)
	user, emails             string
}

// OAUTH_TEST_URL replaces the providers with one local test server.
var oauthTest = env("OAUTH_TEST_URL", "")

var oauthProviders = func() map[string]oauthProvider {
	m := map[string]oauthProvider{
		"google": {authorize: "https://accounts.google.com/o/oauth2/v2/auth", token: "https://oauth2.googleapis.com/token", scopes: "openid email profile",
			user: "https://openidconnect.googleapis.com/v1/userinfo", profile: googleProfile},
		"github": {authorize: "https://github.com/login/oauth/authorize", token: "https://github.com/login/oauth/access_token", scopes: "read:user user:email",
			user: "https://api.github.com/user", emails: "https://api.github.com/user/emails", profile: githubProfile},
	}
	if oauthTest != "" {
		for k, p := range m {
			b := oauthTest + "/" + k
			p.authorize, p.token, p.user, p.emails = b+"/authorize", b+"/token", b+"/user", b+"/emails"
			m[k] = p
		}
	}
	return m
}()

func (c *signIn) provider(name string) (id, secret string, ok bool) {
	switch name {
	case "google":
		return c.Google.ClientID, c.secrets.Google, c.Google.Enabled
	case "github":
		return c.GitHub.ClientID, c.secrets.GitHub, c.GitHub.Enabled
	}
	return "", "", false
}

func providerJSON(ctx context.Context, req *http.Request, out any) error {
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "basehive")
	res, err := hookClient.Do(req.WithContext(ctx))
	if err != nil {
		return err
	}
	defer res.Body.Close()
	b, err := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if err != nil {
		return err
	}
	if res.StatusCode != 200 {
		return fmt.Errorf("provider answered %d", res.StatusCode)
	}
	return json.Unmarshal(b, out)
}

func providerGet(ctx context.Context, address, token string, out any) error {
	req, err := http.NewRequest("GET", address, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	return providerJSON(ctx, req, out)
}

func googleProfile(ctx context.Context, p oauthProvider, token string) (*oauthProfile, error) {
	var u struct {
		Sub, Email, Name, Picture string
		Email_verified            bool
	}
	if err := providerGet(ctx, p.user, token, &u); err != nil {
		return nil, err
	}
	return &oauthProfile{ID: u.Sub, Email: u.Email, Name: u.Name, Avatar: u.Picture, Verified: u.Email_verified}, nil
}

func githubProfile(ctx context.Context, p oauthProvider, token string) (*oauthProfile, error) {
	var u struct {
		ID                      json.Number
		Login, Name, Avatar_url string
	}
	if err := providerGet(ctx, p.user, token, &u); err != nil {
		return nil, err
	}
	var l []struct {
		Email             string
		Primary, Verified bool
	}
	if err := providerGet(ctx, p.emails, token, &l); err != nil {
		return nil, err
	}
	out := &oauthProfile{ID: u.ID.String(), Login: u.Login, Name: u.Name, Avatar: u.Avatar_url}
	for _, x := range l {
		if x.Verified && (x.Primary || out.Email == "") {
			out.Email, out.Verified = x.Email, true
		}
	}
	return out, nil
}

type oauthState struct {
	Provider, Redirect, Challenge, Method, Nonce, Verifier string
	Until                                                  int64
}

const oauthCookie = "basehive-oauth"

var (
	scopeText     = regexp.MustCompile(`^[A-Za-z0-9_.:/ -]{0,500}$`)
	passOnParams  = []string{"prompt", "access_type", "login_hint", "hd", "include_granted_scopes", "allow_signup"}
	errOAuthState = &authError{400, "bad_oauth_state", "OAuth state is missing or has expired; start again"}
)

func (s *Server) authorize(w http.ResponseWriter, r *http.Request) {
	q, c := r.URL.Query(), s.signInCfg.Load()
	name := q.Get("provider")
	id, _, ok := c.provider(name)
	if !ok {
		authErr(w, 400, "validation_failed", "Unsupported provider: provider is not enabled")
		return
	}
	f := flow{q.Get("code_challenge"), q.Get("code_challenge_method")}
	if e := f.check(); e != nil {
		s.authFail(w, e)
		return
	}
	if !scopeText.MatchString(q.Get("scopes")) {
		authErr(w, 400, "validation_failed", "scopes are not valid")
		return
	}
	st := oauthState{Provider: name, Redirect: c.returnURL(q.Get("redirect_to")), Challenge: f.Code_challenge, Method: f.Code_challenge_method, Nonce: randToken(18), Verifier: randToken(32), Until: time.Now().Add(10 * time.Minute).Unix()}
	b, _ := json.Marshal(st)
	sealed, err := seal(s.cfg.Secret, "oauth-state", b)
	if err != nil {
		s.authFail(w, err)
		return
	}
	http.SetCookie(w, &http.Cookie{Name: oauthCookie, Value: st.Nonce, Path: s.cookiePath(), MaxAge: 600, HttpOnly: true, Secure: s.cfg.Secure(), SameSite: http.SameSiteLaxMode})
	p := oauthProviders[name]
	h := sha256.Sum256([]byte(st.Verifier))
	v := url.Values{"client_id": {id}, "redirect_uri": {s.cfg.URL + "/auth/v1/callback"}, "response_type": {"code"}, "scope": {strings.TrimSpace(p.scopes + " " + q.Get("scopes"))},
		"state": {b64.EncodeToString(sealed)}, "code_challenge": {b64.EncodeToString(h[:])}, "code_challenge_method": {"S256"}}
	for _, k := range passOnParams {
		if x := q.Get(k); x != "" {
			v.Set(k, clipText(x, 200))
		}
	}
	w.Header().Set("Cache-Control", "no-store")
	http.Redirect(w, r, p.authorize+"?"+v.Encode(), http.StatusFound)
}

func (s *Server) cookiePath() string {
	u, _ := url.Parse(s.cfg.URL)
	return u.Path + "/auth/v1/callback"
}

func (s *Server) oauthCallback(w http.ResponseWriter, r *http.Request) {
	ctx, q, c := r.Context(), r.URL.Query(), s.signInCfg.Load()
	var st oauthState
	sealed, err := b64.DecodeString(q.Get("state"))
	if err == nil {
		var b []byte
		if b, err = open(s.cfg.Secret, "oauth-state", sealed); err == nil {
			err = json.Unmarshal(b, &st)
		}
	}
	ck, cerr := r.Cookie(oauthCookie)
	http.SetCookie(w, &http.Cookie{Name: oauthCookie, Path: s.cookiePath(), MaxAge: -1, HttpOnly: true, Secure: s.cfg.Secure(), SameSite: http.SameSiteLaxMode})
	if err != nil || cerr != nil || ck.Value != st.Nonce || time.Now().Unix() > st.Until {
		s.returnError(w, r, c.SiteURL, errOAuthState)
		return
	}
	id, secret, ok := c.provider(st.Provider)
	if !ok || q.Get("code") == "" {
		s.returnError(w, r, st.Redirect, &authError{403, "access_denied", "The sign-in was cancelled"})
		return
	}
	p := oauthProviders[st.Provider]
	form := url.Values{"grant_type": {"authorization_code"}, "client_id": {id}, "client_secret": {secret}, "code": {q.Get("code")}, "redirect_uri": {s.cfg.URL + "/auth/v1/callback"}, "code_verifier": {st.Verifier}}
	var tok struct{ Access_token, Error string }
	req, _ := http.NewRequest("POST", p.token, strings.NewReader(form.Encode()))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	if err := providerJSON(ctx, req, &tok); err != nil || tok.Access_token == "" {
		logAuth(fmt.Errorf("%s token: %v %s", st.Provider, err, clipText(tok.Error, 80)))
		s.returnError(w, r, st.Redirect, &authError{500, "unexpected_failure", "Unable to exchange external code"})
		return
	}
	pr, err := p.profile(ctx, p, tok.Access_token)
	if err != nil || pr.ID == "" {
		logAuth(fmt.Errorf("%s profile: %v", st.Provider, err))
		s.returnError(w, r, st.Redirect, &authError{500, "unexpected_failure", "Error getting user profile from external provider"})
		return
	}
	u, err := s.providerUser(ctx, st.Provider, pr)
	if err != nil {
		s.returnError(w, r, st.Redirect, err)
		return
	}
	s.returnUser(w, r, st.Redirect, u, "oauth", "", st.Challenge, st.Method)
}

// providerUser finds or opens the account that belongs to a profile. Accounts are joined only over an address
// that the provider has verified.
func (s *Server) providerUser(ctx context.Context, provider string, p *oauthProfile) (*User, error) {
	data, _ := json.Marshal(map[string]any{"sub": p.ID, "provider_id": p.ID, "email": p.Email, "email_verified": p.Verified, "name": p.Name, "full_name": p.Name, "avatar_url": p.Avatar, "user_name": p.Login})
	var out *User
	err := pgx.BeginFunc(ctx, s.db.Sys, func(tx pgx.Tx) error {
		var uid string
		err := tx.QueryRow(ctx, "update auth.identities set identity_data = $3, last_sign_in_at = now(), updated_at = now() where provider = $1 and provider_id = $2 returning user_id::text", provider, p.ID, data).Scan(&uid)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		if uid == "" {
			email, ae := cleanEmail(p.Email)
			if ae != nil || !p.Verified {
				return &authError{403, "provider_email_needs_verification", "The provider did not return a verified email address"}
			}
			var confirmed bool
			err := tx.QueryRow(ctx, "select id::text, email_confirmed_at is not null or "+hasStep+" from auth.users where lower(email) = $1 for update", email).Scan(&uid, &confirmed)
			switch {
			case errors.Is(err, pgx.ErrNoRows):
				if !s.signInCfg.Load().Signup {
					return errNoSignup
				}
				if err := tx.QueryRow(ctx, `insert into auth.users(email, email_confirmed_at, raw_user_meta_data, raw_app_meta_data) values ($1, now(), $2, jsonb_build_object('provider', $3::text, 'providers', jsonb_build_array($3::text))) returning id::text`, email, data, provider).Scan(&uid); err != nil {
					return err
				}
			case err != nil:
				return err
			case !confirmed: // somebody typed this address but never confirmed it: their password must not open the account
				if _, err := tx.Exec(ctx, "update auth.users set encrypted_password = null, raw_user_meta_data = $2, email_confirmed_at = now() where id = $1", uid, data); err != nil {
					return err
				}
				fallthrough
			default:
				if _, err := tx.Exec(ctx, `update auth.users set raw_app_meta_data = raw_app_meta_data || jsonb_build_object('providers', (select jsonb_agg(distinct x) from jsonb_array_elements_text(coalesce(raw_app_meta_data -> 'providers', '[]') || jsonb_build_array($2::text)) x)),
					raw_user_meta_data = $3::jsonb || raw_user_meta_data where id = $1`, uid, provider, data); err != nil {
					return err
				}
			}
			if _, err := tx.Exec(ctx, "insert into auth.identities(user_id, provider, provider_id, identity_data) values ($1, $2, $3, $4)", uid, provider, p.ID, data); err != nil {
				return err
			}
		}
		out, err = scanUser(tx.QueryRow(ctx, "select "+userCols+" from auth.users where id = $1", uid))
		if err == nil && out.BannedUntil != nil && out.BannedUntil.After(time.Now()) {
			return &authError{403, "user_banned", "User is banned"}
		}
		return err
	})
	return out, err
}
