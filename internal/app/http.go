package app

import (
	"context"
	"encoding/json"
	"errors"
	"html"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"runtime/debug"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
)

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	if v != nil {
		json.NewEncoder(w).Encode(v)
	}
}

// readJSON reads a limited body; unknown fields are not an error (client versions send extra ones).
func readJSON(w http.ResponseWriter, r *http.Request, max int64, v any) error {
	b, err := io.ReadAll(http.MaxBytesReader(w, r.Body, max))
	if err != nil {
		return err
	}
	if len(b) == 0 {
		return nil
	}
	return json.Unmarshal(b, v)
}

func isUnique(err error) bool { return pgCode(err) == "23505" }

func pgCode(err error) string {
	var pe *pgconn.PgError
	if errors.As(err, &pe) {
		return pe.Code
	}
	return ""
}

// ---- client address and access settings ----

type via int

const (
	viaDirect   via = iota // inside the server: no proxy header, private address
	viaProxy               // through a reverse proxy
	viaExternal            // straight from outside
)

type client struct {
	IP  netip.Addr
	Via via
}

// clientOf trusts the header only when the peer is trusted (private network).
// The proxy drops an X-Forwarded-For sent from outside and writes the address it sees, so the rightmost value is used.
func clientOf(r *http.Request) client {
	ap, err := netip.ParseAddrPort(r.RemoteAddr)
	if err != nil {
		return client{Via: viaExternal}
	}
	peer := ap.Addr().Unmap()
	forwarded := r.Header.Get("X-Forwarded-For") != "" || r.Header.Get("Forwarded") != "" || r.Header.Get("X-Real-Ip") != "" || r.Header.Get("X-Forwarded-Host") != ""
	// Our own HTTPS port faces the internet. Docker may show its gateway instead of the visitor there: a private address is no proof of being inside.
	if r.TLS != nil || !peer.IsPrivate() && !peer.IsLoopback() {
		return client{peer, viaExternal}
	}
	if !forwarded {
		return client{peer, viaDirect}
	}
	a, _ := lastAddr(r, "X-Forwarded-For") // an unreadable address stays invalid: the allowlist rejects it
	return client{a, viaProxy}
}

// lastAddr reads the last address of a header.
func lastAddr(r *http.Request, h string) (netip.Addr, bool) {
	v := r.Header.Values(h)
	if len(v) == 0 {
		return netip.Addr{}, false
	}
	s := v[len(v)-1]
	a, err := netip.ParseAddr(strings.TrimSpace(s[strings.LastIndexByte(s, ',')+1:]))
	return a.Unmap(), err == nil
}

// forVisitor lets the server of an app name the person it is working for in Sb-Forwarded-For, a name taken from Supabase.
// Otherwise all people who sign in through that server share one limit. Call it only after a secret key was checked: others could
// escape the limits with invented addresses. The access rules were applied before and still go by the real connection.
func forVisitor(r *http.Request) *http.Request {
	a, ok := lastAddr(r, "Sb-Forwarded-For")
	if !ok {
		return r
	}
	c := clientFrom(r.Context())
	c.IP = a.WithZone("") // a zone ("%eth0") is free text, and the address is stored with the session
	return r.WithContext(context.WithValue(r.Context(), clientKey, c))
}

type AccessRule struct {
	Mode string   `json:"mode"` // all | allowlist | internal
	IPs  []string `json:"ips"`
	nets []netip.Prefix
}

type Access struct {
	Panel AccessRule `json:"panel"`
	API   AccessRule `json:"api"`
}

func (a *AccessRule) compile() error {
	switch a.Mode {
	case "all", "allowlist", "internal":
	default:
		return errors.New("the access mode must be all, allowlist or internal")
	}
	a.nets = nil
	for _, s := range a.IPs {
		s = strings.TrimSpace(s)
		if !strings.Contains(s, "/") {
			ip, err := netip.ParseAddr(s)
			if err != nil {
				return errors.New("invalid IP: " + s)
			}
			a.nets = append(a.nets, netip.PrefixFrom(ip.Unmap(), ip.Unmap().BitLen()))
			continue
		}
		p, err := netip.ParsePrefix(s)
		if err != nil {
			return errors.New("invalid IP range: " + s)
		}
		a.nets = append(a.nets, p.Masked())
	}
	if a.Mode == "allowlist" && len(a.nets) == 0 {
		return errors.New("the list of allowed IPs cannot be empty")
	}
	return nil
}

func (a *AccessRule) Allows(c client) bool {
	switch a.Mode {
	case "internal":
		return c.Via == viaDirect
	case "allowlist":
		if c.Via == viaDirect {
			return true
		}
		for _, n := range a.nets {
			if c.IP.IsValid() && n.Contains(c.IP) {
				return true
			}
		}
		return false
	}
	return true
}

// ---- attempt limits ----

type window struct {
	n     int
	until time.Time
}

// Limiter is a fixed-window counter with an upper bound on memory.
type Limiter struct {
	mu  sync.Mutex
	m   map[string]*window
	max int
	per time.Duration
}

func NewLimiter(max int, per time.Duration) *Limiter {
	return &Limiter{m: map[string]*window{}, max: max, per: per}
}

func (l *Limiter) sweep(now time.Time) {
	if len(l.m) < 10000 {
		return
	}
	for k, w := range l.m {
		if now.After(w.until) {
			delete(l.m, k)
		}
	}
	for k := range l.m { // still full: drop entries at random
		if len(l.m) < 10000 {
			break
		}
		delete(l.m, k)
	}
}

// Blocked returns the remaining time if the limit was exceeded.
func (l *Limiter) Blocked(k string) time.Duration { return l.Over(k, l.max) }

// Over is Blocked for a limit that can change while the server runs.
func (l *Limiter) Over(k string, limit int) time.Duration {
	l.mu.Lock()
	defer l.mu.Unlock()
	w := l.m[k]
	if w == nil || w.n < limit {
		return 0
	}
	return max(time.Until(w.until), 0)
}

func (l *Limiter) Hit(k string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now()
	w := l.m[k]
	if w == nil || now.After(w.until) {
		l.sweep(now)
		w = &window{until: now.Add(l.per)}
		l.m[k] = w
	}
	w.n++
}

// forget drops what has run out.
func (l *Limiter) forget() {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now()
	for k, w := range l.m {
		if now.After(w.until) {
			delete(l.m, k)
		}
	}
}

func (l *Limiter) Reset(k string) { l.mu.Lock(); delete(l.m, k); l.mu.Unlock() }

// ---- middleware ----

type recorder struct {
	http.ResponseWriter
	status int
	bytes  int64
	fail   []byte // start of the error response: the log shows the code and the message
}

func (r *recorder) WriteHeader(s int) {
	if r.status == 0 {
		r.status = s
	}
	r.ResponseWriter.WriteHeader(s)
}
func (r *recorder) Write(b []byte) (int, error) {
	if r.status == 0 {
		r.status = 200
	}
	if r.status >= 400 && len(r.fail) < 600 {
		r.fail = append(r.fail, b[:min(len(b), 600)]...)
	}
	n, err := r.ResponseWriter.Write(b)
	r.bytes += int64(n)
	return n, err
}
func (r *recorder) Unwrap() http.ResponseWriter { return r.ResponseWriter }

type ctxKey int

const clientKey ctxKey = 1

func clientFrom(ctx context.Context) client { c, _ := ctx.Value(clientKey).(client); return c }

func (h *Hub) middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start, rec := time.Now(), &recorder{ResponseWriter: w}
		c := clientOf(r)
		r = r.WithContext(context.WithValue(r.Context(), clientKey, c))
		ref, sub, api := splitProject(r.URL.Path)
		var x *slot
		if api {
			x = h.slot(ref)
		}
		defer func() {
			if e := recover(); e != nil {
				if e == http.ErrAbortHandler {
					panic(e)
				}
				slog.Error("unexpected error", "error", e, "path", r.URL.Path, "stack", string(debug.Stack()))
				if rec.status == 0 {
					writeJSON(rec, 500, map[string]string{"code": "500", "message": "internal error"})
				}
			}
			d := time.Since(start)
			if r.URL.Path == "/health" {
				return
			}
			took := d
			if rec.status == 0 { // a realtime connection: how long it stayed open is not a response time
				took = 0
			}
			h.stats.add(rec.status, took)
			if x != nil {
				x.record(r, sub, rec, d, "api")
			}
			if rec.status >= 400 || took > time.Second {
				// The query text is not logged: filter values may contain personal data
				slog.Info("request", "method", r.Method, "path", r.URL.Path, "status", rec.status, "ms", d.Milliseconds())
			}
		}()
		hd := rec.Header()
		hd.Set("X-Content-Type-Options", "nosniff")
		hd.Set("Referrer-Policy", "no-referrer")
		hd.Set("X-Frame-Options", "DENY")
		hd.Set("Cross-Origin-Opener-Policy", "same-origin")
		if h.cfg.Secure() {
			hd.Set("Strict-Transport-Security", "max-age=31536000")
		}
		if r.URL.Path == "/health" {
			h.health(rec, r)
			return
		}
		acc := h.access.Load()
		rule := &acc.Panel
		if api {
			rule = &acc.API
			if x != nil && x.meta.Load().Settings.Access != nil {
				rule = x.meta.Load().Settings.Access
			}
		}
		if !rule.Allows(c) {
			denied(rec, r, c)
			return
		}
		if x != nil && cors(rec, r, x.meta.Load().Settings.Origins) {
			return
		}
		next.ServeHTTP(rec, r)
	})
}

// denied answers a request stopped by the access settings. People see only their own address and can ask for it to be allowed.
func denied(w http.ResponseWriter, r *http.Request, c client) {
	if strings.HasPrefix(r.URL.Path, "/p/") || !strings.Contains(r.Header.Get("Accept"), "text/html") {
		writeJSON(w, 403, map[string]string{"code": "access_denied", "message": "This address is closed to your current location (access settings)."})
		return
	}
	lang := pageLang(r)
	writePage(w, 403, lang, translate(lang, "No access from this connection"),
		"<p>"+translate(lang, "This address is only open to allowed internet connections. The address of your connection:")+"</p><p><code>"+html.EscapeString(c.IP.String())+
			"</code></p><p>"+translate(lang, "Ask the administrator to add it to the list of allowed addresses.")+"</p>")
}

// writePage is the look of the few pages the server writes itself; content is HTML.
func writePage(w http.ResponseWriter, status int, lang, title, content string) {
	h := w.Header()
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("Cache-Control", "no-store")
	h.Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
	w.WriteHeader(status)
	strings.NewReplacer("{lang}", lang, "{title}", html.EscapeString(title), "{content}", content).WriteString(w, plainPage)
}

const plainPage = `<!doctype html><html lang="{lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>{title}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0e0d0c;color:#f5f3f0;font:15px/1.6 system-ui,sans-serif}main{max-width:400px;margin:16px;padding:24px;background:#171513;border:1px solid #2e2a26;border-radius:12px}h1{margin:0 0 8px;font-size:18px}p{margin:0 0 12px;color:#c9c3bb}code{font:14px ui-monospace,monospace;color:#ffb27a;background:#231f1b;padding:2px 6px;border-radius:6px}</style></head>
<body><main><h1>{title}</h1>{content}</main></body></html>`

// cors: the data API uses no cookies, the identity travels only in headers; restricting origins is therefore optional.
func cors(w http.ResponseWriter, r *http.Request, origins []string) (done bool) {
	o := r.Header.Get("Origin")
	if o == "" {
		return false
	}
	h := w.Header()
	h.Add("Vary", "Origin")
	if !originOK(origins, o) {
		if r.Method == http.MethodOptions {
			w.WriteHeader(403)
			return true
		}
		return false
	}
	h.Set("Access-Control-Allow-Origin", o)
	h.Set("Access-Control-Expose-Headers", "Content-Range, Content-Length, Location, X-Total-Count, Link, Preference-Applied")
	if r.Method == http.MethodOptions {
		h.Set("Access-Control-Allow-Methods", "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS")
		if q := r.Header.Get("Access-Control-Request-Headers"); q != "" {
			h.Set("Access-Control-Allow-Headers", q)
		}
		h.Set("Access-Control-Max-Age", "7200")
		w.WriteHeader(204)
		return true
	}
	return false
}

func originOK(origins []string, o string) bool {
	return len(origins) == 0 || slices.Contains(origins, o)
}

func hostOnly(h string) string {
	if a, _, err := net.SplitHostPort(h); err == nil {
		return a
	}
	return h
}
