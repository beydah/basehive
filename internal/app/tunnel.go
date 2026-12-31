package app

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/exec"
	"regexp"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
)

// Tunnel is an optional Cloudflare tunnel. The token is entered in the panel, stored encrypted and
// handed to cloudflared only in an environment variable (it is not visible in the process list).
type Tunnel struct {
	mu      sync.Mutex
	cancel  context.CancelFunc
	running bool
	port    string
	err     string
}

func portOf(listen string) string {
	if _, p, err := net.SplitHostPort(listen); err == nil {
		return p
	}
	return "8000"
}

var tunnelToken = regexp.MustCompile(`^[A-Za-z0-9+/=_-]{40,1000}$`)

func (t *Tunnel) stop() {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.cancel != nil {
		t.cancel()
		t.cancel = nil
	}
	t.running = false
}

func (t *Tunnel) start(token string) error {
	bin, err := exec.LookPath("cloudflared")
	if err != nil {
		return errors.New("cloudflared is not part of this image")
	}
	t.stop()
	ctx, cancel := context.WithCancel(context.Background())
	t.mu.Lock()
	t.cancel, t.running, t.err = cancel, true, ""
	t.mu.Unlock()
	go func() {
		for wait := 2 * time.Second; ctx.Err() == nil; wait = min(wait*2, 2*time.Minute) {
			begin := time.Now()
			c := exec.CommandContext(ctx, bin, "tunnel", "--no-autoupdate", "--loglevel", "warn", "--metrics", "127.0.0.1:20241", "run")
			c.Env = []string{"TUNNEL_TOKEN=" + token, "HOME=/tmp", "PATH=" + os.Getenv("PATH")}
			err := c.Run()
			if ctx.Err() != nil {
				return
			}
			slog.Warn("tunnel process ended, restarting", "error", err)
			t.mu.Lock()
			t.err = "The tunnel closed; check the token."
			t.mu.Unlock()
			if time.Since(begin) > 5*time.Minute {
				wait = 2 * time.Second
			}
			select {
			case <-ctx.Done():
			case <-time.After(wait):
			}
		}
	}()
	return nil
}

func (t *Tunnel) status() map[string]any {
	t.mu.Lock()
	run, e := t.running, t.err
	t.mu.Unlock()
	ready := false
	if run {
		c := http.Client{Timeout: time.Second}
		if r, err := c.Get("http://127.0.0.1:20241/ready"); err == nil {
			ready = r.StatusCode == 200
			r.Body.Close()
		}
	}
	if ready {
		e = ""
	}
	return map[string]any{"running": run, "connected": ready, "error": e, "service": "http://localhost:" + t.port}
}

func (h *Hub) startTunnel(ctx context.Context) error {
	var on bool
	var sealed []byte
	err := h.db.QueryRow(ctx, "select coalesce((select value = 'true' from settings where key = 'tunnel'), false), (select value from secrets where key = 'tunnel')").Scan(&on, &sealed)
	if err != nil || !on || len(sealed) == 0 {
		return err
	}
	tok, err := open(h.cfg.Secret, "tunnel", sealed)
	if err != nil {
		return errors.New("could not decrypt the tunnel token (BASEHIVE_SECRET may have changed), enter it again")
	}
	return h.tunnel.start(string(tok))
}

// setTunnel uses the stored token when none is given.
func (h *Hub) setTunnel(ctx context.Context, on bool, token string) error {
	if token != "" {
		if !tunnelToken.MatchString(token) {
			return &httpError{400, "invalid_token", "The tunnel token does not look valid"}
		}
		sealed, err := seal(h.cfg.Secret, "tunnel", []byte(token))
		if err != nil {
			return err
		}
		if _, err := h.db.Exec(ctx, "insert into secrets(key, value) values ('tunnel', $1) on conflict (key) do update set value = excluded.value, updated_at = now()", sealed); err != nil {
			return err
		}
	}
	var has bool
	if err := h.db.QueryRow(ctx, "select exists (select 1 from secrets where key = 'tunnel')").Scan(&has); err != nil {
		return err
	}
	if on && !has {
		return &httpError{400, "token_required", "Enter the tunnel token first"}
	}
	if _, err := h.db.Exec(ctx, "insert into settings(key, value) values ('tunnel', to_jsonb($1::bool)) on conflict (key) do update set value = excluded.value, updated_at = now()", on); err != nil {
		return err
	}
	h.tunnel.stop()
	if !on {
		return nil
	}
	return h.startTunnel(ctx)
}

func (h *Hub) loadAccess(ctx context.Context) error {
	h.loadingAccess.Lock()
	defer h.loadingAccess.Unlock()
	a := &Access{Panel: h.cfg.AccessFirst, API: h.cfg.AccessFirst}
	if h.cfg.AccessReset { // for an administrator locked out of the panel: BASEHIVE_ACCESS_RESET=1
		a = &Access{Panel: AccessRule{Mode: "all", IPs: []string{}}, API: AccessRule{Mode: "all", IPs: []string{}}}
		slog.Warn("BASEHIVE_ACCESS_RESET is on: access is open from anywhere")
	} else {
		var raw []byte
		err := h.db.QueryRow(ctx, "select value from settings where key = 'access'").Scan(&raw)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		if err == nil {
			if err := json.Unmarshal(raw, a); err != nil {
				return err
			}
		}
	}
	if err := errors.Join(a.Panel.compile(), a.API.compile()); err != nil {
		return err
	}
	h.access.Store(a)
	return nil
}
