package app

import (
	"context"
	"log/slog"
	"net/http"
	"sync"
	"sync/atomic"
	"time"
)

// Version is set at build time with -ldflags.
var Version = "dev"

// Server is an open (awake) project: it has its own database connections, keys, signing key and realtime hub.
type Server struct {
	hub                     *Hub
	slot                    *slot
	cfg                     *Config
	db                      *DB
	signer                  *Signer
	keys                    KeyRing
	revoked                 revokedSet
	rt                      *Realtime
	hooks                   *hookWorker
	embed                   *embedder
	mail                    *mailer
	signInCfg               atomic.Pointer[signIn]
	signInEdit, loadingCron sync.Mutex
	aiEdit                  sync.Mutex
	hashSlots               chan struct{}
	dummyHash               []byte
	trash                   chan struct{}
	*limits
	api    http.Handler // /rest/v1, /auth/v1, /storage/v1, /realtime/v1
	admin  http.Handler // the project part of the management API
	ctx    context.Context
	cancel context.CancelFunc
	wg     sync.WaitGroup
}

// limits count attempts, emails and questions of one project. They stay with its slot: a project must not forget them when it goes to sleep.
type limits struct {
	limPair    *Limiter // email + address
	limEmail   *Limiter
	limIP      *Limiter
	limMail    *Limiter // emails to one address, asked for by one visitor, of the whole project
	limMailIP  *Limiter
	limMailAll *Limiter
	limAI      *Limiter // questions to the AI provider, per person or address
	mailGate   sync.Mutex
}

func newLimits() *limits {
	return &limits{limPair: NewLimiter(8, 5*time.Minute), limEmail: NewLimiter(40, 15*time.Minute), limIP: NewLimiter(120, 5*time.Minute),
		limMail: NewLimiter(1, time.Minute), limMailIP: NewLimiter(defaultMails.PerIP, time.Hour), limMailAll: NewLimiter(defaultMails.Total, time.Hour), limAI: NewLimiter(60, time.Minute)}
}

func (l *limits) forget() {
	for _, x := range []*Limiter{l.limPair, l.limEmail, l.limIP, l.limMail, l.limMailIP, l.limMailAll, l.limAI} {
		x.forget()
	}
}

func (s *Server) project() *Project { return s.slot.meta.Load() }

type stats struct {
	mu  sync.Mutex
	min [60]struct{ at, n, err, ms int64 }
}

func (s *stats) add(status int, d time.Duration) {
	s.mu.Lock()
	defer s.mu.Unlock()
	m := time.Now().Unix() / 60
	b := &s.min[m%60]
	if b.at != m {
		b.at, b.n, b.err, b.ms = m, 0, 0, 0
	}
	b.n++
	b.ms += d.Milliseconds()
	if status >= 500 {
		b.err++
	}
}

func (s *stats) hour() (n, errs, avg int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	m := time.Now().Unix() / 60
	var ms int64
	for _, b := range s.min {
		if m-b.at < 60 {
			n += b.n
			errs += b.err
			ms += b.ms
		}
	}
	return n, errs, ms / max(n, 1)
}

// openServer connects to the database of the project, updates the system schema and starts the background work.
// ctx is only for opening; work that lives until the project closes has its own context.
func openServer(ctx context.Context, h *Hub, x *slot, p *Project) (*Server, error) {
	cfg := h.projectConfig(p)
	sg, err := NewSigner(cfg.Secret, cfg.URL+"/auth/v1")
	if err != nil {
		return nil, err
	}
	db, err := OpenDB(ctx, cfg)
	if err != nil {
		return nil, err
	}
	db.slots = h.apiSlots
	s := &Server{hub: h, slot: x, cfg: cfg, db: db, signer: sg, hashSlots: h.hashSlots, dummyHash: h.dummyHash, trash: make(chan struct{}, 1), limits: x.limits, mail: newMailer()}
	s.ctx, s.cancel = context.WithCancel(h.ctx)
	s.rt = newRealtime(s)
	s.hooks = &hookWorker{s: s, wake: make(chan struct{}, 1)}
	s.embed = &embedder{s: s, wake: make(chan struct{}, 1)}
	fail := func(err error) (*Server, error) { s.cancel(); db.Close(); return nil, err }
	c, err := h.loadSignIn(ctx, p)
	if err != nil {
		return fail(err)
	}
	s.signInCfg.Store(c)
	ai, err := h.loadAI(ctx, p.ID)
	if err != nil {
		return fail(err)
	}
	s.embed.cfg.Store(ai)
	if err := s.keys.load(ctx, db); err != nil {
		return fail(err)
	}
	if err := s.revoked.load(ctx, db); err != nil {
		return fail(err)
	}
	if err := db.Reload(ctx); err != nil {
		return fail(err)
	}
	if err := s.loadCron(ctx); err != nil {
		return fail(err)
	}
	s.api, s.admin = s.apiRoutes(), s.adminRoutes()
	first := true
	s.wg.Go(func() {
		db.Listen(s.ctx, cfg, func(ch string, b []byte) {
			switch ch {
			case "basehive_rt":
				s.rt.onEvent(s.ctx, b)
			case "basehive_hook":
				s.hooks.poke()
			case "basehive_embed":
				s.embed.poke()
			case "basehive_cron":
				if err := s.loadCron(s.ctx); err != nil && s.ctx.Err() == nil {
					slog.Warn("could not read the scheduled jobs", "project", p.Ref, "error", err)
				}
			}
		}, func() {
			if !first {
				s.rt.reset()
				s.hooks.poke()
				s.embed.poke()
			}
			first = false
		})
	})
	s.wg.Go(func() { s.rt.run(s.ctx) })
	s.wg.Go(func() { s.trashLoop(s.ctx) })
	s.wg.Go(func() { s.hooks.run(s.ctx) })
	s.wg.Go(func() { s.embed.run(s.ctx) })
	s.wg.Go(func() { s.mail.run(s.ctx, s) })
	s.wg.Go(func() { s.housekeeping(s.ctx) })
	return s, nil
}

// awake tells whether something prevents sleep: an open realtime connection or a pending webhook, email or vector.
func (s *Server) awake() bool {
	conns, _, _ := s.rt.counts()
	return conns > 0 || s.hooks.pending.Load() > 0 || s.mail.pending.Load() > 0 || s.embed.pending.Load() > 0
}

// close closes the connections and waits up to 10 seconds for running background work.
func (s *Server) close() {
	bg, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	s.keys.flush(bg, s.db)
	s.cancel()
	s.rt.closeAll()
	done := make(chan struct{})
	go func() { s.wg.Wait(); s.db.Close(); close(done) }()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		slog.Warn("project shutdown is taking long", "project", s.project().Ref)
	}
}

func (s *Server) apiRoutes() http.Handler {
	m := http.NewServeMux()
	m.HandleFunc("GET /rest/v1/{$}", s.describeAPI)
	m.HandleFunc("GET /llms.txt", s.describeAPI)
	m.HandleFunc("POST /functions/v1/{name}", s.functionHandler)
	m.HandleFunc("/rest/v1/{table}", s.restHandler)
	m.HandleFunc("/rest/v1/rpc/{fn}", s.restHandler)
	m.HandleFunc("/storage/v1/", s.storageHandler)
	m.HandleFunc("GET /realtime/v1/websocket", s.rt.serve)
	m.HandleFunc("POST /realtime/v1/api/broadcast", s.rt.httpBroadcast)
	m.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 404, map[string]string{"code": "not_found", "message": "Unknown path. Use /rest/v1, /auth/v1, /storage/v1, /realtime/v1 or /functions/v1"})
	})
	s.authRoutes(m)
	return m
}

func (s *Server) housekeeping(ctx context.Context) {
	t := time.NewTicker(time.Minute)
	defer t.Stop()
	for i := 0; ; i++ {
		if i%60 == 0 {
			for _, q := range []string{
				"delete from auth.sessions where revoked_at < now() - interval '1 day' or refreshed_at < now() - interval '60 days'",
				"delete from auth.refresh_tokens t where used_at < now() - interval '1 day' and exists (select 1 from auth.refresh_tokens c where c.parent_id = t.id and c.used_at is not null)",
				"delete from auth.one_time_tokens where expires_at < now() - interval '1 day'",
				"delete from auth.flow_codes where expires_at < now()",
				"delete from auth.mfa_challenges where expires_at < now() - interval '1 hour'",
				"delete from auth.mfa_factors where status = 'unverified' and created_at < now() - interval '1 day'",
				"delete from basehive.webhook_log where at < now() - interval '14 days'",
				"delete from basehive.memories where expires_at < now() - interval '1 day'",
				"delete from basehive.ai_usage where day < current_date - 400",
				"delete from cron.job_run_details d where start_time < now() - interval '30 days' or runid < (select max(runid) - 500 from cron.job_run_details x where x.jobid = d.jobid)",
			} {
				if _, err := s.db.Sys.Exec(ctx, q); err != nil && ctx.Err() == nil {
					slog.Warn("cleanup", "project", s.project().Ref, "error", err)
				}
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		s.keys.flush(ctx, s.db)
		s.revoked.sweep()
	}
}

func (s *Server) audit(ctx context.Context, actor, action, target string, detail any, failure error) {
	s.hub.auditAs(ctx, s.project(), actor, action, target, detail, failure)
}
