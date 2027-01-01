package app

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/mail"
	"net/url"
	"regexp"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
)

type mailServer struct {
	Host  string `json:"host"`
	Port  int    `json:"port"`
	User  string `json:"user"`
	Plain bool   `json:"plain"` // without encryption: only for a relay in a trusted network
}

type providerSettings struct {
	Enabled  bool   `json:"enabled"`
	ClientID string `json:"client_id"`
}

// mailLimits are emails per hour: those one internet address may ask for, and those of the whole project.
type mailLimits struct {
	PerIP int `json:"mails_per_ip"`
	Total int `json:"mails_total"`
}

// One connection sends the emails of a project one after the other, about one each second: a higher limit would only fill the queue.
var defaultMails, mostMails = mailLimits{30, 500}, mailLimits{1000, 3000}

// signInSettings is what the owner of a project decides about its users. Everything is off by default:
// accounts are opened by an administrator until sign-up is turned on.
type signInSettings struct {
	Signup      bool             `json:"signup"`
	Confirm     bool             `json:"confirm"` // new addresses must be confirmed by email
	MagicLink   bool             `json:"magic_link"`
	SiteURL     string           `json:"site_url"`
	Redirects   []string         `json:"redirects"` // further addresses a sign-in may return to
	Language    string           `json:"language"`  // of the emails
	SenderName  string           `json:"sender_name"`
	SenderEmail string           `json:"sender_email"`
	SMTP        mailServer       `json:"smtp"`
	Google      providerSettings `json:"google"`
	GitHub      providerSettings `json:"github"`
	Limits      mailLimits       `json:"limits"`
}

type signInSecrets struct {
	SMTP   string `json:"smtp"`
	Google string `json:"google"`
	GitHub string `json:"github"`
}

type signIn struct {
	signInSettings
	secrets signInSecrets
}

func (c *signIn) mail() bool { return c.SMTP.Host != "" && c.SenderEmail != "" }

func (h *Hub) loadSignIn(ctx context.Context, p *Project) (*signIn, error) {
	c := &signIn{signInSettings: signInSettings{Confirm: true, Language: "en", Redirects: []string{}, Limits: defaultMails}}
	var b, sealed []byte
	err := h.db.QueryRow(ctx, "select settings, secrets from project_sign_in where project_id = $1", p.ID).Scan(&b, &sealed)
	if errors.Is(err, pgx.ErrNoRows) {
		return c, nil
	}
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal(b, &c.signInSettings); err != nil {
		return nil, err
	}
	if len(sealed) > 0 { // after BASEHIVE_SECRET changed the secrets are lost: they must be entered again
		if b, err := open(h.cfg.Secret, "sign-in:"+p.ID, sealed); err == nil {
			json.Unmarshal(b, &c.secrets)
		}
	}
	return c, nil
}

func (h *Hub) saveSignIn(ctx context.Context, p *Project, c *signIn) error {
	b, _ := json.Marshal(c.signInSettings)
	sec, _ := json.Marshal(c.secrets)
	sealed, err := seal(h.cfg.Secret, "sign-in:"+p.ID, sec)
	if err != nil {
		return err
	}
	_, err = h.db.Exec(ctx, `insert into project_sign_in(project_id, settings, secrets) values ($1, $2, $3)
		on conflict (project_id) do update set settings = excluded.settings, secrets = excluded.secrets, updated_at = now()`, p.ID, b, sealed)
	return err
}

// parseReturnURL accepts an address a sign-in may return to; custom schemes are for mobile apps.
func parseReturnURL(s string) (*url.URL, error) {
	u, err := url.Parse(s)
	if err != nil || u.Scheme == "" || u.User != nil || len(s) > 2000 || strings.ContainsAny(s, "\\\r\n\t ") ||
		slices.Contains([]string{"javascript", "data", "vbscript", "file", "blob", "about"}, strings.ToLower(u.Scheme)) ||
		(u.Scheme == "http" || u.Scheme == "https") && u.Hostname() == "" {
		return nil, errors.New("invalid address")
	}
	return u, nil
}

var returnHost = regexp.MustCompile(`^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?$|^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$`)

// checkReturnPattern: "*" stands for any text without "/", "**" for any text. The host may only start with "*.".
func checkReturnPattern(p string) error {
	bad := &httpError{400, "bad_redirect", "A return address must look like https://app.example.com/** or myapp://callback: " + clipText(p, 80)}
	scheme, rest, ok := strings.Cut(p, "://")
	if !ok || len(p) > 500 || !regexp.MustCompile(`^[a-z][a-z0-9+.-]*$`).MatchString(scheme) {
		return bad
	}
	if _, err := parseReturnURL(strings.ReplaceAll(p, "*", "x")); err != nil {
		return bad
	}
	if scheme != "http" && scheme != "https" {
		return nil
	}
	host, _, _ := strings.Cut(rest, "/")
	if !returnHost.MatchString(strings.ToLower(host)) || strings.HasPrefix(host, "*.") && strings.Count(host, ".") < 2 {
		return bad
	}
	return nil
}

func matchReturnPattern(p, s string) bool {
	var b strings.Builder
	b.WriteString("^")
	for i := 0; i < len(p); i++ {
		switch {
		case strings.HasPrefix(p[i:], "**"):
			b.WriteString(".*")
			i++
		case p[i] == '*':
			b.WriteString("[^/?#]*")
		default:
			b.WriteString(regexp.QuoteMeta(p[i : i+1]))
		}
	}
	re, err := regexp.Compile(b.String() + "$")
	return err == nil && re.MatchString(s)
}

// returnURL is where the browser goes after a sign-in: the wanted address if it is allowed, else the address of the site.
func (c *signIn) returnURL(want string) string {
	if want != "" {
		if u, err := parseReturnURL(want); err == nil {
			if site, err := url.Parse(c.SiteURL); err == nil && c.SiteURL != "" && u.Scheme == site.Scheme && u.Host == site.Host {
				return want
			}
			for _, p := range c.Redirects {
				if matchReturnPattern(p, want) {
					return want
				}
			}
		}
	}
	return c.SiteURL
}

func (c *signIn) check() error {
	bad := func(m string) error { return &httpError{400, "bad_sign_in", m} }
	c.SiteURL, c.SenderEmail, c.SMTP.Host = strings.TrimSpace(c.SiteURL), strings.TrimSpace(c.SenderEmail), strings.TrimSpace(c.SMTP.Host)
	c.SenderName, c.Google.ClientID, c.GitHub.ClientID = strings.TrimSpace(c.SenderName), strings.TrimSpace(c.Google.ClientID), strings.TrimSpace(c.GitHub.ClientID)
	if c.SiteURL != "" {
		if u, err := parseReturnURL(c.SiteURL); err != nil || u.Scheme != "https" && u.Scheme != "http" {
			return bad("The site address must look like https://example.com")
		}
	}
	if len(c.Redirects) > 50 {
		return bad("At most 50 return addresses are allowed")
	}
	for i, p := range c.Redirects {
		c.Redirects[i] = strings.TrimSpace(p)
		if err := checkReturnPattern(c.Redirects[i]); err != nil {
			return err
		}
	}
	if c.Language != "en" && dictionaries()[c.Language] == nil {
		return bad("There are no emails in this language")
	}
	if strings.ContainsAny(c.SenderName+c.SMTP.Host+c.SMTP.User, "\r\n\x00") || len(c.SenderName) > 100 {
		return bad("The sender name is not valid")
	}
	if c.SenderEmail != "" {
		if a, err := mail.ParseAddress(c.SenderEmail); err != nil || a.Address != c.SenderEmail {
			return bad("The sender address is not a valid email address")
		}
	}
	if c.SMTP.Host != "" && (c.SMTP.Port < 1 || c.SMTP.Port > 65535 || strings.ContainsAny(c.SMTP.Host, "/ :")) {
		return bad("Enter the host name and the port of the email server")
	}
	if (c.Signup && c.Confirm || c.MagicLink) && !c.mail() {
		return bad("Confirmation emails and sign-in links need an email server and a sender address")
	}
	for _, x := range []struct {
		p      providerSettings
		secret string
	}{{c.Google, c.secrets.Google}, {c.GitHub, c.secrets.GitHub}} {
		if x.p.Enabled && (x.p.ClientID == "" || x.secret == "") {
			return bad("Enter the client ID and the client secret of the provider")
		}
	}
	if (c.Signup || c.MagicLink || c.Google.Enabled || c.GitHub.Enabled) && c.SiteURL == "" {
		return bad("Enter the address of your site: people return to it after signing in")
	}
	if l := c.Limits; l.PerIP < 1 || l.PerIP > mostMails.PerIP || l.Total < 1 || l.Total > mostMails.Total {
		return bad("Allow 1 to 1000 emails per hour for one internet address, and up to 3000 for the project")
	}
	if c.Limits.PerIP > c.Limits.Total {
		return bad("One internet address cannot be allowed more emails than the whole project")
	}
	return nil
}

func (s *Server) signInRoutes(h func(pattern, scope string, fn adminFn)) {
	view := func(c *signIn) map[string]any {
		return map[string]any{"settings": c.signInSettings, "has_password": c.secrets.SMTP != "", "has_google_secret": c.secrets.Google != "", "has_github_secret": c.secrets.GitHub != "",
			"callback_url": s.cfg.URL + "/auth/v1/callback", "mail_error": s.mail.lastError(), "languages": append([]string{"en"}, dictionaryNames()...)}
	}
	h("GET /sign-in", "settings", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		return view(s.signInCfg.Load()), nil
	})
	h("PUT /sign-in", "settings", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		in, err := body[struct {
			Settings                                    json.RawMessage
			SMTP_password, Google_secret, GitHub_secret string
		}](w, r, 64<<10)
		if err != nil {
			return nil, err
		}
		if len(in.Settings) == 0 || string(in.Settings) == "null" {
			return nil, &httpError{400, "empty", "Nothing to save"}
		}
		s.signInEdit.Lock()
		defer s.signInEdit.Unlock()
		ctx, stop := settled(ctx)
		defer stop()
		old := s.signInCfg.Load()
		// A client of an older version does not know the limits: what it leaves out stays as it is
		c := &signIn{signInSettings: signInSettings{Limits: old.Limits}, secrets: old.secrets}
		if json.Unmarshal(in.Settings, &c.signInSettings) != nil {
			return nil, &httpError{400, "bad_json", "The request body is not valid JSON"}
		}
		if c.Redirects == nil {
			c.Redirects = []string{}
		}
		// A stored password must not travel to another server than the one it was entered for
		if in.SMTP_password != "" || c.SMTP.Host != old.SMTP.Host || c.SMTP.User != old.SMTP.User {
			c.secrets.SMTP = in.SMTP_password
		}
		if in.Google_secret != "" {
			c.secrets.Google = strings.TrimSpace(in.Google_secret)
		}
		if in.GitHub_secret != "" {
			c.secrets.GitHub = strings.TrimSpace(in.GitHub_secret)
		}
		if err = c.check(); err == nil {
			if err = s.hub.saveSignIn(ctx, s.project(), c); err == nil {
				s.signInCfg.Store(c)
			}
		}
		s.audit(ctx, p.Name, "settings.sign_in", "", map[string]any{"signup": c.Signup, "confirm": c.Confirm, "magic_link": c.MagicLink, "google": c.Google.Enabled, "github": c.GitHub.Enabled, "smtp": c.SMTP.Host, "mails_per_ip": c.Limits.PerIP, "mails_total": c.Limits.Total}, err)
		if err != nil {
			return nil, err
		}
		return view(c), nil
	})
	h("POST /sign-in/test-mail", "settings", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		in, err := body[struct{ To string }](w, r, 4<<10)
		if err != nil {
			return nil, err
		}
		to, ae := cleanEmail(in.To)
		if ae != nil {
			return nil, &httpError{400, "bad_email", "Enter a valid email address"}
		}
		c := s.signInCfg.Load()
		if !c.mail() {
			return nil, &httpError{400, "no_mail_server", "Save an email server and a sender address first"}
		}
		if d := s.limMail.Blocked("test:" + p.Name); d > 0 {
			return nil, &httpError{429, "rate_limit", "Wait a minute before sending another test email"}
		}
		s.limMail.Hit("test:" + p.Name)
		if err := sendMail(ctx, c, s.testMail(c, to)); err != nil {
			return nil, &httpError{400, "mail_failed", "The email could not be sent: " + clipText(err.Error(), 300)}
		}
		return map[string]string{"sent": to}, nil
	})
}
