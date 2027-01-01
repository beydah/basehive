// Package app: router, auth, storage, realtime, management API and panel.
package app

import (
	"cmp"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"golang.org/x/crypto/acme"
)

type Config struct {
	Master       string // BASEHIVE_SECRET: only used to derive keys
	Secret       string // same as Master in the hub; in a project a secret of its own derived from it
	Database     string
	RolePrefix   string
	RootUser     string
	RootPassword string
	URL          string // address seen from outside, without a trailing /
	AddressFixed bool   // BASEHIVE_URL is set: the address cannot be changed in the panel
	DBHost       string
	DBPort       string
	DataDir      string
	Listen       string
	Domain       string   // serve HTTPS for this name with a certificate of our own
	ACME         string   // certificate authority
	Origins      []string // allowed origins for the API outside the panel; empty: any (an API key is needed anyway)
	MaxUpload    int64
	MaxBody      int64
	MaxRows      int
	BackupHour   int
	BackupKeep   int
	MaxProjects  int
	IdleAfter    time.Duration // a project goes to sleep after this long without requests
	TrashDays    int
	ImportHosts  []string   // imports from the panel are only allowed from databases on these hosts
	AIHosts      []string   // AI providers in the private network that projects may use, for example ollama:11434
	AccessFirst  AccessRule // access that applies until settings are saved in the panel
	AccessReset  bool
	TZ           *time.Location
	UpdateURL    string // list of releases; empty: nobody asks for new versions
}

func env(k, def string) string {
	if v := strings.TrimSpace(os.Getenv("BASEHIVE_" + k)); v != "" {
		return v
	}
	return def
}

func envInt(k string, def int) int {
	if n, err := strconv.Atoi(env(k, "")); err == nil {
		return n
	}
	return def
}

func list(s string) (out []string) {
	for _, x := range strings.Split(s, ",") {
		if x = strings.TrimRight(strings.TrimSpace(x), "/"); x != "" {
			out = append(out, x)
		}
	}
	return
}

// firstAccess: empty or "all" means from anywhere, "internal" only from inside the server, anything else is a comma-separated IP list.
func firstAccess(v string) AccessRule {
	switch v {
	case "", "all", "internal":
		return AccessRule{Mode: cmp.Or(v, "all"), IPs: []string{}}
	}
	return AccessRule{Mode: "allowlist", IPs: list(v)}
}

func LoadConfig() (*Config, error) {
	c := &Config{
		Secret: env("SECRET", ""), RootUser: env("ROOT_USER", ""), RootPassword: os.Getenv("BASEHIVE_ROOT_PASSWORD"),
		URL: strings.TrimRight(env("URL", "http://localhost:8000"), "/"), DBHost: env("DB_HOST", "basehive-db"), DBPort: env("DB_PORT", "5432"),
		DataDir: env("DATA_DIR", "/data"), Listen: env("LISTEN", ":8000"),
		Domain: strings.ToLower(env("HTTPS_DOMAIN", "")), ACME: env("ACME_URL", acme.LetsEncryptURL),
		MaxUpload: int64(envInt("MAX_UPLOAD_MB", 50)) << 20, MaxBody: int64(envInt("MAX_BODY_MB", 10)) << 20, MaxRows: envInt("MAX_ROWS", 1000),
		BackupHour: envInt("BACKUP_HOUR", 3), BackupKeep: envInt("BACKUP_KEEP", 7), AccessReset: env("ACCESS_RESET", "") == "1", AccessFirst: firstAccess(env("ACCESS_DEFAULT", "")),
		Database: "basehive_control", MaxProjects: envInt("MAX_PROJECTS", 10), IdleAfter: time.Duration(max(envInt("IDLE_MINUTES", 10), 1)) * time.Minute, TrashDays: max(envInt("TRASH_DAYS", 7), 1),
		ImportHosts: list(env("IMPORT_HOSTS", ".supabase.co,.supabase.com")), AIHosts: list(env("AI_HOSTS", "")),
		UpdateURL: env("UPDATE_URL", "https://api.github.com/repos/beydah/basehive/releases"),
	}
	if env("UPDATE_CHECK", "on") == "off" {
		c.UpdateURL = ""
	}
	c.AddressFixed = env("URL", "") != ""
	var e []string
	if f := env("SECRET_FILE", ""); c.Secret == "" && f != "" { // compose.one-click.yml: the database container made it
		b, err := os.ReadFile(f)
		if err != nil {
			e = append(e, "BASEHIVE_SECRET_FILE cannot be read: "+err.Error())
		}
		c.Secret = strings.TrimSpace(string(b))
	}
	c.Master = c.Secret
	if len(c.Secret) < 32 {
		e = append(e, "BASEHIVE_SECRET must have at least 32 characters (openssl rand -hex 32)")
	}
	if c.RootUser != "" || c.RootPassword != "" { // without both, the first administrator is created in the browser (setup.go)
		if len(c.RootUser) < 3 {
			e = append(e, "BASEHIVE_ROOT_USER must have at least 3 characters")
		}
		if len(c.RootPassword) < 12 {
			e = append(e, "BASEHIVE_ROOT_PASSWORD must have at least 12 characters")
		}
	}
	if u, err := url.Parse(c.URL); err != nil || u.Host == "" || u.Scheme != "http" && u.Scheme != "https" {
		e = append(e, "BASEHIVE_URL must be a valid address")
	} else if c.Domain != "" && c.URL != "https://"+c.Domain {
		e = append(e, "BASEHIVE_URL must be https://"+c.Domain+" when HTTPS is on for this domain")
	}
	loc, err := time.LoadLocation(env("TZ", "UTC"))
	if err != nil {
		e = append(e, "BASEHIVE_TZ is not a known time zone (for example Europe/Berlin)")
	}
	c.TZ = loc
	if len(e) > 0 {
		return nil, errors.New(strings.Join(e, "; "))
	}
	return c, nil
}

// Secure tells whether cookies get the Secure flag.
func (c *Config) Secure() bool { return strings.HasPrefix(c.URL, "https://") }

// derive creates a purpose-bound key from the single secret (HMAC-SHA256, with a separate purpose label).
func derive(secret, label string) []byte {
	m := hmac.New(sha256.New, []byte(secret))
	m.Write([]byte(label))
	return m.Sum(nil)
}

// roleName is a login role of the project: system, admin, reader or api.
func (c *Config) roleName(kind string) string { return c.RolePrefix + "_" + kind }

func (c *Config) rolePassword(role string) string {
	return hex.EncodeToString(derive(c.Master, "db:"+role))
}

func (c *Config) dsnAs(role, database string) string {
	return fmt.Sprintf("postgres://%s:%s@%s:%s/%s?sslmode=disable&connect_timeout=5&application_name=basehive", role, c.rolePassword(role), c.DBHost, c.DBPort, database)
}

// dsn is the connection string for the database of the project with one of its own roles.
func (c *Config) dsn(kind string) string {
	d := c.dsnAs(c.roleName(kind), c.Database)
	if kind == "system" { // built-in functions only: a project can write its own ones with the same names in public
		d += "&search_path=" + url.QueryEscape("pg_catalog, pg_temp")
	}
	return d
}

// hubDSN points to the control database; the password is derived the same way as in db/entrypoint.sh.
func (c *Config) hubDSN() string { return c.dsnAs("basehive_hub", "basehive_control") }
