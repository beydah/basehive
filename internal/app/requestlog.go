package app

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

// The request log lives in memory (last 1000 requests per project); hourly totals are written to the control database.

type logEntry struct {
	ID     int64     `json:"id"`
	At     time.Time `json:"at"`
	Method string    `json:"method"`
	Path   string    `json:"path"`
	Params []string  `json:"params,omitempty"` // names only: values may contain personal data
	Status int       `json:"status"`
	MS     int64     `json:"ms"`
	Bytes  int64     `json:"bytes"`
	IP     string    `json:"ip"`
	Source string    `json:"source"` // api | panel | agent
	Code   string    `json:"code,omitempty"`
	Error  string    `json:"error,omitempty"`
}

const logSize = 1000

type requestLog struct {
	mu   sync.Mutex
	next int64
	ring [logSize]logEntry
}

func (l *requestLog) add(e logEntry) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.next++
	e.ID = l.next
	l.ring[l.next%logSize] = e
}

// list returns newest first; with after only the ones that came later (live view).
func (l *requestLog) list(keep func(*logEntry) bool, after int64, limit int) []logEntry {
	l.mu.Lock()
	defer l.mu.Unlock()
	out := []logEntry{}
	for id := l.next; id > max(after, l.next-logSize, 0) && len(out) < limit; id-- {
		if e := l.ring[id%logSize]; keep(&e) {
			out = append(out, e)
		}
	}
	return out
}

type usage struct {
	mu sync.Mutex
	m  map[int64]*usageRow // hour -> totals not written yet
}
type usageRow struct{ n, errs, ms, bytes int64 }

func (x *slot) record(r *http.Request, path string, rec *recorder, d time.Duration, source string) {
	h := time.Now().Unix() / 3600
	x.usage.mu.Lock()
	if x.usage.m == nil {
		x.usage.m = map[int64]*usageRow{}
	}
	u := x.usage.m[h]
	if u == nil {
		u = &usageRow{}
		x.usage.m[h] = u
	}
	u.n++
	if rec.status != 0 { // a realtime connection lasts for hours; that says nothing about speed
		u.ms += d.Milliseconds()
	}
	u.bytes += rec.bytes
	if rec.status >= 500 {
		u.errs++
	}
	x.usage.mu.Unlock()
	e := logEntry{At: time.Now(), Method: r.Method, Path: clipText(path, 300), Status: rec.status, MS: d.Milliseconds(), Bytes: rec.bytes, IP: clientFrom(r.Context()).IP.String(), Source: source}
	if e.Status == 0 {
		e.Status = 101 // realtime connection: taken over before a response is written
	}
	for k := range r.URL.Query() {
		if k != "apikey" && k != "token" {
			e.Params = append(e.Params, clipText(k, 40))
		}
	}
	slices.Sort(e.Params)
	if len(rec.fail) > 0 {
		var f struct {
			Code    any    `json:"code"`
			Message string `json:"message"`
			Msg     string `json:"msg"`
			Error   string `json:"error_code"`
		}
		if json.Unmarshal(rec.fail, &f) == nil {
			switch c := f.Code.(type) {
			case string:
				e.Code = c
			}
			if f.Error != "" {
				e.Code = f.Error
			}
			e.Error = clipText(f.Message+f.Msg, 240)
		}
	}
	x.log.add(e)
}

func (h *Hub) flushUsage(ctx context.Context) {
	for _, x := range h.slots() {
		x.usage.mu.Lock()
		m := x.usage.m
		x.usage.m = nil
		x.usage.mu.Unlock()
		for hour, u := range m {
			if _, err := h.db.Exec(ctx, `insert into usage_hourly(project_id, hour, requests, errors, ms, bytes) values ($1, to_timestamp($2), $3, $4, $5, $6)
				on conflict (project_id, hour) do update set requests = usage_hourly.requests + excluded.requests, errors = usage_hourly.errors + excluded.errors, ms = usage_hourly.ms + excluded.ms, bytes = usage_hourly.bytes + excluded.bytes`,
				x.meta.Load().ID, hour*3600, u.n, u.errs, u.ms, u.bytes); err != nil && ctx.Err() == nil {
				slog.Warn("usage could not be written", "error", err)
			}
		}
	}
}

func (s *Server) logs(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
	q := r.URL.Query()
	after, _ := strconv.ParseInt(q.Get("after"), 10, 64)
	limit, _ := strconv.Atoi(q.Get("limit"))
	if limit <= 0 || limit > logSize {
		limit = 200
	}
	area, level, text := q.Get("area"), q.Get("level"), strings.ToLower(q.Get("q"))
	return s.slot.log.list(func(e *logEntry) bool {
		return (area == "" || strings.HasPrefix(e.Path, "/"+area+"/")) && (level == "" || level == "error" && e.Status >= 500 || level == "warn" && e.Status >= 400 || level == "slow" && e.MS >= 500 && e.Status != 101) &&
			(text == "" || strings.Contains(strings.ToLower(e.Method+" "+e.Path+" "+e.Code+" "+e.Error+" "+strconv.Itoa(e.Status)), text))
	}, after, limit), nil
}

func (s *Server) usageSeries(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
	s.hub.flushUsage(ctx)
	hours, _ := strconv.Atoi(r.URL.Query().Get("hours"))
	if hours <= 0 || hours > 24*90 {
		hours = 24
	}
	return s.hub.rowsJSON(ctx, `select g as hour, coalesce(u.requests, 0) as requests, coalesce(u.errors, 0) as errors, coalesce(u.ms / nullif(u.requests, 0), 0) as avg_ms, coalesce(u.bytes, 0) as bytes
		from generate_series(date_trunc('hour', now()) - ($2::int - 1) * interval '1 hour', date_trunc('hour', now()), '1 hour') g left join usage_hourly u on u.hour = g and u.project_id = $1 order by g`, s.project().ID, hours)
}
