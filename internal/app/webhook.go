package app

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/beydah/basehive/internal/rest"
)

// Webhooks: a change is first written to a queue (in the same transaction) and sent from here.
// If the address does not answer, it is retried with growing delays. Private network addresses are never contacted.

type hookWorker struct {
	s       *Server
	wake    chan struct{}
	pending atomic.Int64
}

var hookRetry = []time.Duration{30 * time.Second, 2 * time.Minute, 10 * time.Minute, time.Hour, 6 * time.Hour}

func (k *hookWorker) poke() {
	select {
	case k.wake <- struct{}{}:
	default:
	}
}

// publicAddr prevents requests into the internal network of the server (database, containers, cloud metadata address).
func publicAddr(a netip.Addr) bool {
	a = a.Unmap()
	return a.IsValid() && a.IsGlobalUnicast() && !a.IsPrivate() && !netip.MustParsePrefix("100.64.0.0/10").Contains(a) && !netip.MustParsePrefix("192.0.0.0/24").Contains(a) && !netip.MustParsePrefix("198.18.0.0/15").Contains(a) && !netip.MustParsePrefix("64:ff9b::/96").Contains(a)
}

// For tests and for a relay in the same network: webhooks, email and sign-in providers may use private addresses.
var allowPrivate = env("ALLOW_PRIVATE_HOSTS", "") == "1"

// outsideDialer connects to addresses that come from the settings of a project.
var outsideDialer = &net.Dialer{Timeout: 5 * time.Second, Control: func(_, addr string, _ syscall.RawConn) error {
	// The check happens on the connected address, after the name was resolved: DNS cannot get around it
	ap, err := netip.ParseAddrPort(addr)
	if err != nil || !publicAddr(ap.Addr()) && !allowPrivate {
		return errors.New("requests to private network addresses are not allowed")
	}
	return nil
}}

var hookClient = &http.Client{
	Timeout:       10 * time.Second,
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	Transport: &http.Transport{Proxy: nil, MaxIdleConns: 10, IdleConnTimeout: 30 * time.Second, TLSHandshakeTimeout: 5 * time.Second,
		ResponseHeaderTimeout: 10 * time.Second, DialContext: outsideDialer.DialContext},
}

type hookRow struct {
	id       int64
	hook     string
	payload  string
	attempts int
	url      string
	headers  map[string]string
	secret   []byte
}

func (k *hookWorker) run(ctx context.Context) {
	for {
		wait := time.Hour
		if k.s.project().automation() {
			n, next, err := k.batch(ctx)
			switch {
			case err != nil && ctx.Err() == nil:
				slog.Warn("webhook queue could not be read", "project", k.s.project().Ref, "error", err)
				wait = 30 * time.Second
			case n > 0:
				continue
			case next != nil:
				wait = max(time.Until(*next), 100*time.Millisecond)
			}
		} else {
			k.pending.Store(0)
		}
		t := time.NewTimer(wait)
		select {
		case <-ctx.Done():
			t.Stop()
			return
		case <-k.wake:
		case <-t.C:
		}
		t.Stop()
	}
}

// batch sends up to 20 due deliveries, four at a time; with n == 0 it returns the time of the next attempt.
func (k *hookWorker) batch(ctx context.Context) (n int, next *time.Time, err error) {
	rows, err := k.s.db.Sys.Query(ctx, `select q.id, q.hook_id::text, q.payload, q.attempts, h.url, h.headers, h.secret from basehive.webhook_queue q join basehive.webhooks h on h.id = q.hook_id
		where q.next_at <= now() order by q.id limit 20`)
	if err != nil {
		return 0, nil, err
	}
	hs, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (h hookRow, err error) {
		err = r.Scan(&h.id, &h.hook, &h.payload, &h.attempts, &h.url, &h.headers, &h.secret)
		return
	})
	if err != nil {
		return 0, nil, err
	}
	var wg sync.WaitGroup
	sem := make(chan struct{}, 4)
	for _, h := range hs {
		sem <- struct{}{}
		wg.Go(func() { defer func() { <-sem }(); k.deliver(ctx, h) })
	}
	wg.Wait()
	var left int64
	if err := k.s.db.Sys.QueryRow(ctx, "select count(*), min(next_at) from basehive.webhook_queue").Scan(&left, &next); err != nil {
		return 0, nil, err
	}
	k.pending.Store(left)
	return len(hs), next, nil
}

func (k *hookWorker) deliver(ctx context.Context, h hookRow) {
	status, ms, err := k.send(ctx, h)
	if ctx.Err() != nil {
		return // the project is closing: the record stays in the queue
	}
	ok, msg := err == nil && status >= 200 && status < 300, ""
	if err != nil {
		msg = tail(err.Error(), 300)
	}
	var ev struct{ Type string }
	json.Unmarshal([]byte(h.payload), &ev)
	db := k.s.db.Sys
	if ok || h.attempts >= len(hookRetry) {
		if !ok {
			msg = strings.TrimSpace(msg + " (last attempt, given up)")
		}
		_, err = db.Exec(ctx, "delete from basehive.webhook_queue where id = $1", h.id)
	} else {
		_, err = db.Exec(ctx, "update basehive.webhook_queue set attempts = attempts + 1, next_at = now() + $2::int * interval '1 second' where id = $1", h.id, int(hookRetry[h.attempts].Seconds()))
	}
	if err != nil {
		slog.Warn("webhook record could not be updated", "error", err)
	}
	db.Exec(ctx, "insert into basehive.webhook_log(hook_id, delivery, event, status, ms, attempt, error) values ($1, $2, $3, nullif($4, 0), $5, $6, nullif($7, ''))", h.hook, h.id, ev.Type, status, ms, h.attempts+1, msg)
}

func (k *hookWorker) send(ctx context.Context, h hookRow) (status int, ms int64, err error) {
	secret, err := open(k.s.cfg.Secret, "webhook", h.secret)
	if err != nil {
		return 0, 0, errors.New("could not decrypt the signing key; delete the webhook and add it again")
	}
	req, err := http.NewRequestWithContext(ctx, "POST", h.url, strings.NewReader(h.payload))
	if err != nil {
		return 0, 0, errors.New("invalid address")
	}
	for n, v := range h.headers {
		req.Header.Set(n, v)
	}
	ts := strconv.FormatInt(time.Now().Unix(), 10)
	m := hmac.New(sha256.New, secret)
	m.Write([]byte(ts + "." + h.payload))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "basehive-webhook")
	req.Header.Set("X-Basehive-Delivery", strconv.FormatInt(h.id, 10))
	req.Header.Set("X-Basehive-Signature", "t="+ts+",v1="+hex.EncodeToString(m.Sum(nil)))
	start := time.Now()
	res, err := hookClient.Do(req)
	ms = time.Since(start).Milliseconds()
	if err != nil {
		var ue *url.Error
		if errors.As(err, &ue) { // the address itself is not logged (it may contain a key)
			err = ue.Err
		}
		return 0, ms, err
	}
	defer res.Body.Close()
	io.Copy(io.Discard, io.LimitReader(res.Body, 64<<10))
	return res.StatusCode, ms, nil
}

// syncHooks puts triggers on tables with a webhook and removes them where none is left.
func (s *Server) syncHooks(ctx context.Context) error {
	rows, err := s.db.Sys.Query(ctx, `with want as (select c.oid, c.relname from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p') and c.relname in (select table_name from basehive.webhooks where active)),
		have as (select c.oid, c.relname from pg_trigger g join pg_class c on c.oid = g.tgrelid where g.tgname = 'basehive_webhook' and not g.tgisinternal and c.relnamespace = 'public'::regnamespace and not c.relispartition)
		select coalesce(w.relname, h.relname)::text, w.oid is not null from want w full join have h on h.oid = w.oid where w.oid is null or h.oid is null`)
	if err != nil {
		return err
	}
	type job struct {
		t   string
		add bool
	}
	js, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (j job, err error) { err = r.Scan(&j.t, &j.add); return })
	if err != nil {
		return err
	}
	for _, j := range js {
		q := "drop trigger if exists basehive_webhook on public." + rest.Ident(j.t)
		if j.add {
			q = "create trigger basehive_webhook after insert or update or delete on public." + rest.Ident(j.t) + " for each row execute function basehive.webhook()"
		}
		if _, err := s.db.Admin.Exec(ctx, q); err != nil {
			return err
		}
	}
	return nil
}

type hookIn struct {
	Name    string
	Table   string
	Events  []string
	URL     string
	Headers map[string]string
	Active  *bool
}

var hookReserved = []string{"host", "content-length", "content-type", "transfer-encoding", "connection", "x-basehive-signature", "x-basehive-delivery"}

func (s *Server) checkHook(in *hookIn) error {
	var err error
	if in.Name, err = labelOf(in.Name, 80); err != nil {
		return err
	}
	if _, err := s.publicTable(in.Table); err != nil {
		return err
	}
	if len(in.Events) == 0 || slices.ContainsFunc(in.Events, func(e string) bool { return e != "INSERT" && e != "UPDATE" && e != "DELETE" }) {
		return &httpError{400, "bad_events", "Pick at least one event: INSERT, UPDATE, DELETE"}
	}
	u, err := url.Parse(strings.TrimSpace(in.URL))
	if err != nil || u.Host == "" || u.Scheme != "https" && u.Scheme != "http" || u.User != nil {
		return &httpError{400, "bad_url", "The address must be a full address starting with https://"}
	}
	if ip, err := netip.ParseAddr(u.Hostname()); err == nil && !publicAddr(ip) && !allowPrivate {
		return &httpError{400, "bad_url", "Requests to private network addresses are not allowed"}
	}
	in.URL = u.String()
	if len(in.Headers) > 20 {
		return &httpError{400, "bad_headers", "At most 20 headers can be added"}
	}
	for n, v := range in.Headers {
		if n == "" || strings.ContainsAny(n, " \r\n:") || strings.ContainsAny(v, "\r\n") || slices.Contains(hookReserved, strings.ToLower(n)) {
			return &httpError{400, "bad_headers", "This header cannot be used: " + clipText(n, 60)}
		}
	}
	if in.Headers == nil {
		in.Headers = map[string]string{}
	}
	return nil
}

func (s *Server) hookRoutes(h func(pattern, scope string, fn adminFn)) {
	h("GET /webhooks", "schema", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		raw, err := s.rowsJSON(ctx, `select h.id, h.name, h.table_name as table, h.events, h.url, (select coalesce(json_agg(k order by k), '[]') from jsonb_object_keys(h.headers) k) as header_names, h.active, h.created_at,
			(select count(*) from basehive.webhook_queue q where q.hook_id = h.id) as queued, (select json_build_object('status', l.status, 'at', l.at, 'error', l.error, 'ms', l.ms) from basehive.webhook_log l where l.hook_id = h.id order by id desc limit 1) as last
			from basehive.webhooks h order by h.name`)
		return map[string]any{"hooks": raw, "automation": s.project().automation()}, err
	})
	h("POST /webhooks", "schema", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		in, err := body[hookIn](w, r, 64<<10)
		if err != nil {
			return nil, err
		}
		if err := s.checkHook(&in); err != nil {
			return nil, err
		}
		secret := "whsec_" + randToken(24)
		sealed, err := seal(s.cfg.Secret, "webhook", []byte(secret))
		if err != nil {
			return nil, err
		}
		var id string
		err = s.db.Sys.QueryRow(ctx, "insert into basehive.webhooks(name, table_name, events, url, headers, secret, active) values ($1, $2, $3, $4, $5, $6, $7) returning id::text", in.Name, in.Table, in.Events, in.URL, in.Headers, sealed, in.Active == nil || *in.Active).Scan(&id)
		if err == nil {
			err = s.syncHooks(ctx)
		}
		s.audit(ctx, p.Name, "webhook.create", in.Name, map[string]any{"table": in.Table, "events": in.Events}, err)
		return map[string]string{"id": id, "secret": secret, "note": "The signing key will not be shown again."}, err
	})
	h("PATCH /webhooks/{id}", "schema", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		id := r.PathValue("id")
		in, err := body[hookIn](w, r, 64<<10)
		if err != nil {
			return nil, err
		}
		if !isUUID(id) {
			return nil, errNotFound
		}
		cur := hookIn{}
		if err := s.db.Sys.QueryRow(ctx, "select name, table_name, events, url, headers from basehive.webhooks where id = $1", id).Scan(&cur.Name, &cur.Table, &cur.Events, &cur.URL, &cur.Headers); err != nil {
			return nil, err
		}
		if in.Name == "" {
			in.Name = cur.Name
		}
		if in.Table == "" {
			in.Table = cur.Table
		}
		if in.Events == nil {
			in.Events = cur.Events
		}
		if in.URL == "" {
			in.URL = cur.URL
		}
		if in.Headers == nil {
			in.Headers = cur.Headers
		}
		if err := s.checkHook(&in); err != nil {
			return nil, err
		}
		_, err = s.db.Sys.Exec(ctx, "update basehive.webhooks set name = $2, table_name = $3, events = $4, url = $5, headers = $6, active = coalesce($7, active) where id = $1", id, in.Name, in.Table, in.Events, in.URL, in.Headers, in.Active)
		if err == nil {
			err = s.syncHooks(ctx)
		}
		s.audit(ctx, p.Name, "webhook.update", in.Name, map[string]any{"active": in.Active}, err)
		return map[string]bool{"ok": err == nil}, err
	})
	h("DELETE /webhooks/{id}", "schema", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		if !isUUID(r.PathValue("id")) {
			return nil, errNotFound
		}
		var name string
		err := s.db.Sys.QueryRow(ctx, "delete from basehive.webhooks where id = $1 returning name", r.PathValue("id")).Scan(&name)
		if err == nil {
			err = s.syncHooks(ctx)
		}
		s.audit(ctx, p.Name, "webhook.delete", name, nil, err)
		return map[string]bool{"ok": err == nil}, err
	})
	h("GET /webhooks/{id}/log", "schema", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		if !isUUID(r.PathValue("id")) {
			return nil, errNotFound
		}
		return s.rowsJSON(ctx, "select id, delivery, event, status, ms, attempt, error, at from basehive.webhook_log where hook_id = $1 order by id desc limit 100", r.PathValue("id"))
	})
	// Sends a sample record right away; it is not queued and not retried
	h("POST /webhooks/{id}/test", "schema", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		if !isUUID(r.PathValue("id")) {
			return nil, errNotFound
		}
		x := hookRow{hook: r.PathValue("id")}
		var table string
		if err := s.db.Sys.QueryRow(ctx, "select table_name, url, headers, secret from basehive.webhooks where id = $1", x.hook).Scan(&table, &x.url, &x.headers, &x.secret); err != nil {
			return nil, err
		}
		b, _ := json.Marshal(map[string]any{"type": "TEST", "table": table, "schema": "public", "record": map[string]string{"message": "BaseHive test request"}, "old_record": nil})
		x.payload = string(bytes.TrimSpace(b))
		status, ms, err := s.hooks.send(ctx, x)
		msg := ""
		if err != nil {
			msg = tail(err.Error(), 300)
		}
		s.db.Sys.Exec(ctx, "insert into basehive.webhook_log(hook_id, event, status, ms, attempt, error) values ($1, 'TEST', nullif($2, 0), $3, 1, nullif($4, ''))", x.hook, status, ms, msg)
		return map[string]any{"status": status, "ms": ms, "error": msg}, nil
	})
}
