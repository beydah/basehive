package app

import (
	"context"
	"errors"
	"log/slog"
	"math/bits"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
)

// Scheduled jobs: the cron.job table is in the database of the project, the clock is in the hub; that way a sleeping project wakes up in time.

type schedule struct {
	every                      time.Duration // "30 seconds"
	min, hour, dom, month, dow uint64
	anyDom, anyDow             bool
	loc                        *time.Location
}

var everySeconds = regexp.MustCompile(`(?i)^([1-9]|[1-5][0-9]) seconds?$`)
var cronNames = map[string]string{"@hourly": "0 * * * *", "@daily": "0 0 * * *", "@midnight": "0 0 * * *", "@weekly": "0 0 * * 0", "@monthly": "0 0 1 * *"}

func parseSchedule(s, tz string) (*schedule, error) {
	loc, err := time.LoadLocation(tz)
	if err != nil {
		return nil, errors.New("unknown time zone: " + tz)
	}
	s = strings.TrimSpace(s)
	if m := everySeconds.FindStringSubmatch(s); m != nil {
		n, _ := strconv.Atoi(m[1])
		return &schedule{every: time.Duration(n) * time.Second, loc: loc}, nil
	}
	if x, ok := cronNames[strings.ToLower(s)]; ok {
		s = x
	}
	f := strings.Fields(s)
	if len(f) != 5 {
		return nil, errors.New("the schedule needs 5 parts (minute hour day month weekday)")
	}
	c := &schedule{loc: loc, anyDom: f[2] == "*", anyDow: f[4] == "*"}
	for i, x := range []struct {
		to     *uint64
		lo, hi int
		names  string
	}{{&c.min, 0, 59, ""}, {&c.hour, 0, 23, ""}, {&c.dom, 1, 31, ""}, {&c.month, 1, 12, "jan feb mar apr may jun jul aug sep oct nov dec"}, {&c.dow, 0, 7, "sun mon tue wed thu fri sat"}} {
		if *x.to, err = cronField(f[i], x.lo, x.hi, x.names); err != nil {
			return nil, err
		}
	}
	if c.dow&(1<<7) != 0 { // 7 is Sunday too
		c.dow |= 1
	}
	return c, nil
}

func cronField(s string, lo, hi int, names string) (uint64, error) {
	bad := errors.New("could not read the schedule: " + s)
	num := func(v string) (int, error) {
		if i := strings.Index(names, strings.ToLower(v)); names != "" && len(v) == 3 && i >= 0 && i%4 == 0 {
			return i/4 + lo, nil
		}
		n, err := strconv.Atoi(v)
		if err != nil || n < lo || n > hi {
			return 0, bad
		}
		return n, nil
	}
	var out uint64
	for _, p := range strings.Split(s, ",") {
		r, st, hasStep := strings.Cut(p, "/")
		step := 1
		if hasStep {
			n, err := strconv.Atoi(st)
			if err != nil || n < 1 || n > hi {
				return 0, bad
			}
			step = n
		}
		a, b := lo, hi
		if r != "*" {
			x, y, isRange := strings.Cut(r, "-")
			var err error
			if a, err = num(x); err != nil {
				return 0, err
			}
			b = a
			if isRange {
				if b, err = num(y); err != nil {
					return 0, err
				}
			} else if hasStep {
				b = hi
			}
			if b < a {
				return 0, bad
			}
		} else if hi == 7 {
			b = 6
		}
		for i := a; i <= b; i += step {
			out |= 1 << uint(i)
		}
	}
	return out, nil
}

// next returns the first run after t; the zero value if there is none within four years (for example 31 February).
func (c *schedule) next(t time.Time) time.Time {
	if c.every > 0 {
		return t.Add(c.every)
	}
	t = t.In(c.loc).Truncate(time.Minute).Add(time.Minute)
	for end := t.AddDate(4, 0, 0); t.Before(end); {
		if c.month&(1<<uint(t.Month())) == 0 {
			t = time.Date(t.Year(), t.Month()+1, 1, 0, 0, 0, 0, c.loc)
			continue
		}
		dom, dow := c.dom&(1<<uint(t.Day())) != 0, c.dow&(1<<uint(t.Weekday())) != 0
		ok := dom && dow
		if !c.anyDom && !c.anyDow { // cron convention: if both fields are set, one match is enough
			ok = dom || dow
		}
		if !ok {
			t = time.Date(t.Year(), t.Month(), t.Day()+1, 0, 0, 0, 0, c.loc)
			continue
		}
		if c.hour&(1<<uint(t.Hour())) == 0 {
			n := t.Truncate(time.Hour).Add(time.Hour)
			if !n.After(t) {
				n = t.Add(time.Hour)
			}
			t = n
			continue
		}
		if rest := c.min >> uint(t.Minute()); rest != 0 {
			return t.Add(time.Duration(bits.TrailingZeros64(rest)) * time.Minute)
		}
		t = t.Add(time.Duration(60-t.Minute()) * time.Minute)
	}
	return time.Time{}
}

type cronJob struct {
	id      int64
	sch     *schedule
	at      time.Time
	running bool
}

type cronBook struct {
	mu sync.Mutex
	m  map[string]map[int64]*cronJob // project id -> jobs
}

func (b *cronBook) set(project string, jobs map[int64]*cronJob) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.m == nil {
		b.m = map[string]map[int64]*cronJob{}
	}
	for id, j := range jobs {
		if o := b.m[project][id]; o != nil {
			j.running = o.running
		}
	}
	b.m[project] = jobs
}

func (b *cronBook) drop(project string) { b.mu.Lock(); delete(b.m, project); b.mu.Unlock() }

func (b *cronBook) nextRun(project string, id int64) *time.Time {
	b.mu.Lock()
	defer b.mu.Unlock()
	if j := b.m[project][id]; j != nil && !j.at.IsZero() {
		t := j.at
		return &t
	}
	return nil
}

func (s *Server) loadCron(ctx context.Context) error {
	s.loadingCron.Lock()
	defer s.loadingCron.Unlock()
	rows, err := s.db.Sys.Query(ctx, "select jobid, schedule, timezone from cron.job where active")
	if err != nil {
		return err
	}
	defer rows.Close()
	now, jobs := time.Now(), map[int64]*cronJob{}
	for rows.Next() {
		var id int64
		var sch, tz string
		if err := rows.Scan(&id, &sch, &tz); err != nil {
			return err
		}
		c, err := parseSchedule(sch, tz)
		if err != nil {
			slog.Warn("schedule could not be read", "project", s.project().Ref, "job", id, "error", err)
			continue
		}
		jobs[id] = &cronJob{id: id, sch: c, at: c.next(now)}
	}
	if rows.Err() == nil {
		s.hub.cron.set(s.project().ID, jobs)
	}
	return rows.Err()
}

// cronLoop starts jobs that are due; a new run is skipped while the previous one is still going.
func (h *Hub) cronLoop(ctx context.Context) {
	for t := time.NewTicker(time.Second); ; {
		var now time.Time
		select {
		case <-ctx.Done():
			return
		case now = <-t.C:
		}
		type due struct {
			project string
			job     *cronJob
		}
		var ds []due
		h.cron.mu.Lock()
		for p, js := range h.cron.m {
			for _, j := range js {
				if j.at.IsZero() || now.Before(j.at) {
					continue
				}
				j.at = j.sch.next(now)
				if !j.running {
					j.running = true
					ds = append(ds, due{p, j})
				}
			}
		}
		h.cron.mu.Unlock()
		for _, d := range ds {
			go func() {
				defer func() {
					h.cron.mu.Lock()
					d.job.running = false
					if j := h.cron.m[d.project][d.job.id]; j != nil {
						j.running = false
					}
					h.cron.mu.Unlock()
				}()
				x := h.slotByID(d.project)
				if x == nil || !x.meta.Load().automation() {
					return
				}
				s, leave, err := h.enter(ctx, x)
				if err != nil {
					slog.Warn("scheduled job could not be started", "project", x.meta.Load().Ref, "error", err)
					return
				}
				defer leave()
				s.runJob(s.ctx, d.job.id)
			}()
		}
	}
}

// runJob runs a job with the rights of basehive_admin and stores the result.
func (s *Server) runJob(ctx context.Context, id int64) (status, message string, err error) {
	ctx, cancel := context.WithTimeout(ctx, 11*time.Minute)
	defer cancel()
	var cmd string
	var run int64
	if err := s.db.Sys.QueryRow(ctx, "insert into cron.job_run_details(jobid, command, status) select jobid, command, 'running' from cron.job where jobid = $1 returning runid, command", id).Scan(&run, &cmd); err != nil {
		return "", "", err
	}
	status = "succeeded"
	err = func() error {
		c, err := s.db.Admin.Acquire(ctx)
		if err != nil {
			return err
		}
		defer c.Release()
		if _, err := c.Exec(ctx, "select set_config('statement_timeout', '600000', false)"); err != nil {
			return err
		}
		res, err := c.Conn().PgConn().Exec(ctx, cmd).ReadAll()
		if err == nil && len(res) > 0 {
			message = res[len(res)-1].CommandTag.String()
		}
		return err
	}()
	if err != nil {
		status, message = "failed", tail(err.Error(), 500)
	}
	_, err = s.db.Sys.Exec(context.WithoutCancel(ctx), "update cron.job_run_details set status = $2, return_message = $3, end_time = now() where runid = $1", run, status, message)
	return status, message, err
}

func (s *Server) cronRoutes(h func(pattern, scope string, fn adminFn)) {
	type in struct {
		Name     string
		Schedule string
		Command  string
		Timezone string
		Active   *bool
	}
	check := func(x *in) error {
		if x.Timezone == "" {
			x.Timezone = s.hub.night.Load().Zone
		}
		if _, err := parseSchedule(x.Schedule, x.Timezone); err != nil {
			return &httpError{400, "bad_schedule", err.Error()}
		}
		if strings.TrimSpace(x.Command) == "" {
			return &httpError{400, "empty", "There is no SQL to run"}
		}
		return nil
	}
	pid := func(r *http.Request) int64 { n, _ := strconv.ParseInt(r.PathValue("id"), 10, 64); return n }
	reload := func(ctx context.Context, err error) error {
		if err != nil {
			return err
		}
		return s.loadCron(ctx)
	}
	h("GET /cron", "read", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		rows, err := s.db.Sys.Query(ctx, `select j.jobid, j.jobname, j.schedule, j.command, j.timezone, j.active, d.status, d.return_message, d.start_time, d.end_time,
			(select count(*) from cron.job_run_details x where x.jobid = j.jobid and x.status = 'failed' and x.start_time > now() - interval '7 days') from cron.job j
			left join lateral (select * from cron.job_run_details x where x.jobid = j.jobid order by runid desc limit 1) d on true order by coalesce(j.jobname, ''), j.jobid`)
		if err != nil {
			return nil, err
		}
		type job struct {
			ID       int64      `json:"id"`
			Name     *string    `json:"name"`
			Schedule string     `json:"schedule"`
			Command  string     `json:"command"`
			Timezone string     `json:"timezone"`
			Active   bool       `json:"active"`
			Status   *string    `json:"last_status"`
			Message  *string    `json:"last_message"`
			Start    *time.Time `json:"last_start"`
			End      *time.Time `json:"last_end"`
			Failed   int        `json:"failed_7d"`
			Next     *time.Time `json:"next"`
		}
		js, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (j job, err error) {
			err = r.Scan(&j.ID, &j.Name, &j.Schedule, &j.Command, &j.Timezone, &j.Active, &j.Status, &j.Message, &j.Start, &j.End, &j.Failed)
			j.Next = s.hub.cron.nextRun(s.project().ID, j.ID)
			return
		})
		return map[string]any{"jobs": js, "automation": s.project().automation()}, err
	})
	h("GET /cron/{id}/runs", "read", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		return s.rowsJSON(ctx, "select runid as id, status, return_message as message, start_time as start, end_time as end from cron.job_run_details where jobid = $1 order by runid desc limit 100", pid(r))
	})
	h("POST /cron", "schema", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		x, err := body[in](w, r, 1<<20)
		if err != nil {
			return nil, err
		}
		if x.Name, err = labelOf(x.Name, 100); err != nil {
			return nil, err
		}
		if err := check(&x); err != nil {
			return nil, err
		}
		var id int64
		err = s.db.Sys.QueryRow(ctx, "insert into cron.job(jobname, schedule, command, timezone, active) values ($1, $2, $3, $4, $5) returning jobid", x.Name, x.Schedule, x.Command, x.Timezone, x.Active == nil || *x.Active).Scan(&id)
		if isUnique(err) {
			err = &httpError{409, "name_taken", "A job with this name already exists"}
		}
		s.audit(ctx, p.Name, "job.create", x.Name, map[string]string{"schedule": x.Schedule}, err)
		return map[string]int64{"id": id}, reload(ctx, err)
	})
	h("PATCH /cron/{id}", "schema", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		x, err := body[in](w, r, 1<<20)
		if err != nil {
			return nil, err
		}
		cur := in{}
		if err := s.db.Sys.QueryRow(ctx, "select coalesce(jobname, ''), schedule, command, timezone from cron.job where jobid = $1", pid(r)).Scan(&cur.Name, &cur.Schedule, &cur.Command, &cur.Timezone); err != nil {
			return nil, err
		}
		for _, f := range []struct{ v, d *string }{{&x.Name, &cur.Name}, {&x.Schedule, &cur.Schedule}, {&x.Command, &cur.Command}, {&x.Timezone, &cur.Timezone}} {
			if *f.v == "" {
				*f.v = *f.d
			}
		}
		if err := check(&x); err != nil {
			return nil, err
		}
		_, err = s.db.Sys.Exec(ctx, "update cron.job set jobname = nullif($2, ''), schedule = $3, command = $4, timezone = $5, active = coalesce($6, active) where jobid = $1", pid(r), x.Name, x.Schedule, x.Command, x.Timezone, x.Active)
		if isUnique(err) {
			err = &httpError{409, "name_taken", "A job with this name already exists"}
		}
		s.audit(ctx, p.Name, "job.update", x.Name, map[string]any{"schedule": x.Schedule, "active": x.Active}, err)
		return map[string]bool{"ok": err == nil}, reload(ctx, err)
	})
	h("DELETE /cron/{id}", "schema", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		var name string
		err := s.db.Sys.QueryRow(ctx, "delete from cron.job where jobid = $1 returning coalesce(jobname, jobid::text)", pid(r)).Scan(&name)
		s.audit(ctx, p.Name, "job.delete", name, nil, err)
		return map[string]bool{"ok": err == nil}, reload(ctx, err)
	})
	h("POST /cron/{id}/run", "schema", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		st, msg, err := s.runJob(ctx, pid(r))
		name := r.PathValue("id")
		s.db.Sys.QueryRow(ctx, "select coalesce(jobname, jobid::text) from cron.job where jobid = $1", pid(r)).Scan(&name)
		s.audit(ctx, p.Name, "job.run", name, nil, err)
		return map[string]string{"status": st, "message": msg}, err
	})
	h("POST /cron/preview", "read", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		x, err := body[in](w, r, 4<<10)
		if err != nil {
			return nil, err
		}
		if x.Timezone == "" {
			x.Timezone = s.hub.night.Load().Zone
		}
		c, err := parseSchedule(x.Schedule, x.Timezone)
		if err != nil {
			return nil, &httpError{400, "bad_schedule", err.Error()}
		}
		out := []time.Time{}
		for t, i := time.Now(), 0; i < 5; i++ {
			if t = c.next(t); t.IsZero() {
				break
			}
			out = append(out, t)
		}
		return map[string]any{"next": out}, nil
	})
}
