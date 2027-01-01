package app

import (
	"context"
	"crypto/subtle"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
	"time"
)

// The first visit. An installation without any settings (compose.one-click.yml) has no administrator. Until there is one,
// the panel asks for a code that only somebody who can read the log of the container knows, then for an address and an account.

// address is how people reach this server. It is saved here only when BASEHIVE_URL is not set.
type address struct {
	URL    string `json:"url"`
	Domain string `json:"domain"` // BaseHive gets the certificate for it; empty: plain HTTP, or a proxy in front takes care of HTTPS
}

var domainForm = regexp.MustCompile(`^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$`)

func (a *address) check(ctx context.Context) error {
	a.Domain = strings.ToLower(strings.TrimSpace(a.Domain))
	if a.Domain == "" {
		u, err := url.Parse(strings.TrimRight(strings.TrimSpace(a.URL), "/"))
		if err != nil || u.Host == "" || u.Scheme != "https" && u.Scheme != "http" || u.Path+u.RawQuery+u.Fragment != "" || u.User != nil || len(a.URL) > 300 {
			return &httpError{400, "bad_address", "The address must look like https://db.example.com"}
		}
		a.URL = u.Scheme + "://" + u.Host
		return nil
	}
	if len(a.Domain) > 253 || !domainForm.MatchString(a.Domain) {
		return &httpError{400, "bad_address", "The domain must look like db.example.com"}
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if _, err := net.DefaultResolver.LookupHost(ctx, a.Domain); err != nil { // the certificate would fail, and the panel would be gone
		return &httpError{400, "no_dns", "There is no DNS record for " + a.Domain + " yet. Point the domain at this server first; a new record can take a few minutes."}
	}
	a.URL = "https://" + a.Domain
	return nil
}

func (h *Hub) loadAddress(ctx context.Context) error {
	if h.cfg.AddressFixed {
		return nil
	}
	a := address{URL: h.cfg.URL}
	err := h.loadSetting(ctx, "address", &a)
	h.cfg.URL, h.cfg.Domain = a.URL, a.Domain
	return err
}

// Again tells the program to start once more.
func (h *Hub) Again() <-chan struct{} { return h.again }

// Show lets the panel tell when the certificate has arrived.
func (h *Hub) Show(c *Certificate) { h.certificate.Store(c) }

// saveAddress stores the address. Certificates, sessions and every open project depend on it, so the process starts again.
func (h *Hub) saveAddress(ctx context.Context, actor string, a address) error {
	err := h.saveSetting(ctx, "address", a)
	h.auditAs(ctx, nil, actor, "settings.address", a.URL, nil, err)
	if err == nil && (a.URL != h.cfg.URL || a.Domain != h.cfg.Domain) {
		time.AfterFunc(300*time.Millisecond, func() { // first the answer to this request
			select {
			case h.again <- struct{}{}:
			default:
			}
		})
	}
	return err
}

// setupCode stays the same until the set-up is done, also after a restart.
func (h *Hub) setupCode() string {
	const letters = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
	b, out := derive(h.cfg.Master, "setup"), []byte{}
	for i := range 12 {
		if i > 0 && i%4 == 0 {
			out = append(out, '-')
		}
		out = append(out, letters[b[i]%32])
	}
	return string(out)
}

func (h *Hub) openSetup(ctx context.Context) error {
	if h.cfg.RootUser != "" {
		return nil
	}
	var ready bool
	if err := h.db.QueryRow(ctx, "select exists (select from members where admin and not disabled and password_hash is not null)").Scan(&ready); err != nil || ready {
		return err
	}
	h.setup.Store(true)
	where := "http://<address of this server>:8000"
	if h.cfg.AddressFixed || h.cfg.Domain != "" {
		where = h.cfg.URL
	}
	fmt.Fprintf(os.Stdout, "\n  BaseHive is ready to be set up.\n\n    Open   %s\n    Code   %s\n\n", where, h.setupCode())
	return nil
}

func (h *Hub) checkSetup(r *http.Request, code string) error {
	if !h.setup.Load() {
		return &httpError{409, "set_up", "This server is already set up. Sign in."}
	}
	k := "setup:" + limitKey(clientFrom(r.Context()).IP)
	if h.limAdmin.Blocked(k) > 0 {
		return &httpError{429, "too_many_attempts", "Too many attempts. Try again later."}
	}
	code = strings.NewReplacer("-", "", " ", "").Replace(strings.ToUpper(code))
	if subtle.ConstantTimeCompare([]byte(code), []byte(strings.ReplaceAll(h.setupCode(), "-", ""))) != 1 {
		h.limAdmin.Hit(k)
		return &httpError{403, "wrong_code", "The code is wrong. It is in the log of the basehive container."}
	}
	return nil
}

func (h *Hub) setupRoutes(m *http.ServeMux, on func(pattern, scope string, fn adminFn)) {
	open := func(pattern string, fn func(w http.ResponseWriter, r *http.Request) error) {
		method, path, _ := strings.Cut(pattern, " ")
		m.HandleFunc(method+" "+adminBase+path, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Cache-Control", "no-store")
			err := error(errOrigin)
			if sameOrigin(r) {
				err = fn(w, r)
			}
			if err != nil {
				adminFail(w, err)
			}
		})
	}
	origin := func(r *http.Request) address {
		if https(r) {
			return address{URL: "https://" + r.Host}
		}
		return address{URL: "http://" + r.Host}
	}
	zone := func(ctx context.Context, z string) { // the browser knows it; if it is strange, the environment counts
		n := night{Hour: h.cfg.BackupHour, Zone: z}
		if z != "" && n.check() == nil && env("TZ", "") == "" && h.saveSetting(ctx, "night", n) == nil {
			h.night.Store(&n)
			select {
			case h.nightWake <- struct{}{}:
			default:
			}
		}
	}
	open("GET /setup", func(w http.ResponseWriter, r *http.Request) error {
		out := map[string]any{"needed": h.setup.Load(), "https": ""}
		if h.setup.Load() { // the address is asked for when nothing in front of BaseHive speaks HTTPS
			out["address"] = !h.cfg.AddressFixed && !https(r)
		}
		if c := h.certificate.Load(); c != nil {
			out["https"] = "waiting"
			if c.current.Load() != nil {
				out["https"] = "ready"
			}
		}
		writeJSON(w, 200, out)
		return nil
	})
	open("POST /setup/address", func(w http.ResponseWriter, r *http.Request) error {
		in, err := body[struct{ Code, Domain string }](w, r, 4<<10)
		if err == nil {
			err = h.checkSetup(r, in.Code)
		}
		if err != nil {
			return err
		}
		if h.cfg.AddressFixed {
			return errFixedAddress
		}
		a := address{Domain: in.Domain}
		if strings.TrimSpace(a.Domain) == "" {
			a = origin(r)
		}
		if err := a.check(r.Context()); err != nil {
			return err
		}
		if err := h.saveAddress(r.Context(), "setup", a); err != nil {
			return err
		}
		writeJSON(w, 200, map[string]string{"url": a.URL})
		return nil
	})
	open("POST /setup", func(w http.ResponseWriter, r *http.Request) error {
		in, err := body[struct{ Code, Name, Email, Password, Zone string }](w, r, 8<<10)
		if err == nil {
			err = h.checkSetup(r, in.Code)
		}
		if err != nil {
			return err
		}
		email, ae := cleanEmail(in.Email)
		if ae != nil {
			return &httpError{400, "bad_email", "Enter a valid email address"}
		}
		name, err := labelOf(in.Name, 80)
		if err != nil {
			return err
		}
		hash, err := h.memberPassword(in.Password)
		if err != nil {
			return err
		}
		ctx, stop := settled(r.Context())
		defer stop()
		if !h.setup.CompareAndSwap(true, false) { // somebody else was faster
			return h.checkSetup(r, in.Code)
		}
		var id string
		err = h.db.QueryRow(ctx, `insert into members(email, name, admin, password_hash) values ($1, $2, true, $3)
			on conflict (lower(email)) do update set name = excluded.name, admin = true, disabled = false, password_hash = excluded.password_hash returning id::text`, email, name, hash).Scan(&id)
		h.auditAs(ctx, nil, name, "setup.done", email, nil, err)
		if err != nil {
			h.setup.Store(true)
			return err
		}
		slog.Info("the first administrator was created")
		zone(ctx, in.Zone)
		var a address
		if !h.cfg.AddressFixed && h.loadSetting(ctx, "address", &a) == nil && a.URL == "" {
			if a = origin(r); a.check(ctx) == nil && a.URL != h.cfg.URL {
				h.saveAddress(ctx, name, a)
				w.Header().Set("X-Basehive-Restart", "1")
			}
		}
		h.startSession(w, r, id, name, false)
		return nil
	})
	on("PUT /settings/address", "server", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		if h.cfg.AddressFixed {
			return nil, errFixedAddress
		}
		a, err := body[address](w, r, 4<<10)
		if err != nil {
			return nil, err
		}
		if err := a.check(ctx); err != nil {
			return nil, err
		}
		if a.URL == h.cfg.URL && a.Domain == h.cfg.Domain {
			return nil, &httpError{409, "same_address", "This is already the address of the server"}
		}
		return map[string]string{"url": a.URL}, h.saveAddress(ctx, p.Name, a)
	})
}

var errFixedAddress = &httpError{409, "address_fixed", "The address is set by BASEHIVE_URL and cannot be changed here"}
