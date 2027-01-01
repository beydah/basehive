package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/beydah/basehive/internal/rest"
)

// Automatic vectors: triggers put changed rows into basehive.embed_queue, this worker fills in the vectors.
// Memories without a vector are its second source of work.

type embedder struct {
	s        *Server
	wake     chan struct{}
	pending  atomic.Int64 // rows that wait for a provider that is switched on; keeps the project awake
	slow     atomic.Int64 // questions go without the provider until then (unix ms)
	cfg      atomic.Pointer[aiConfig]
	cache    vectorCache
	writing  sync.Mutex // vectors are written and the provider is changed one after the other, so that two models never mix
	changing sync.Mutex // the page and the worker must not queue everything twice

	mu    sync.Mutex
	err   string    // why it is not getting on
	until time.Time // and when it tries again
	fails int
}

var errDailyLimit = &aiError{msg: "The daily limit is used up"}

func (k *embedder) poke() {
	select {
	case k.wake <- struct{}{}:
	default:
	}
}

func (k *embedder) paused() (string, time.Time) {
	k.mu.Lock()
	defer k.mu.Unlock()
	return k.err, k.until
}

// result notes success or failure; after repeated failures the pauses grow up to an hour.
func (k *embedder) result(err error) {
	k.mu.Lock()
	defer k.mu.Unlock()
	if err == nil {
		k.err, k.until, k.fails = "", time.Time{}, 0
		return
	}
	wait := time.Minute
	var e *aiError
	if errors.As(err, &e) {
		wait = e.wait
	}
	if err == error(errDailyLimit) {
		now := time.Now().UTC()
		wait = time.Until(time.Date(now.Year(), now.Month(), now.Day()+1, 0, 0, 5, 0, time.UTC))
	} else {
		wait = min(wait<<min(k.fails, 6), max(wait, time.Hour))
		k.fails++
	}
	k.err, k.until = tail(err.Error(), 400), time.Now().Add(wait)
}

func (k *embedder) reload(ctx context.Context) error {
	c, err := k.s.hub.loadAI(ctx, k.s.project().ID)
	if err != nil {
		return err
	}
	k.writing.Lock()
	k.cfg.Store(c)
	k.writing.Unlock()
	k.result(nil)
	k.poke()
	return nil
}

func (k *embedder) run(ctx context.Context) {
	for {
		wait := time.Hour
		if !k.cfg.Load().on() {
			k.pending.Store(0)
		} else if _, until := k.paused(); time.Now().Before(until) {
			wait = time.Until(until)
			k.pending.Store(0) // the project may sleep while the provider is away; the next request goes on with it
		} else {
			n, next, err := k.batch(ctx)
			if ctx.Err() != nil {
				return
			}
			if err != nil {
				k.result(err)
				slog.Warn("automatic vectors", "project", k.s.project().Ref, "error", err)
				continue
			}
			if n > 0 {
				k.result(nil)
				continue
			}
			if next != nil {
				wait = max(time.Until(*next), time.Second)
			}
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

// ask embeds texts within the daily limit and counts the tokens.
func (k *embedder) ask(ctx context.Context, c *aiConfig, texts []string, query bool) ([][]float32, error) {
	var used int64
	if err := k.s.db.Sys.QueryRow(ctx, "select coalesce((select tokens from basehive.ai_usage where day = (now() at time zone 'utc')::date), 0)").Scan(&used); err != nil {
		return nil, err
	}
	if used >= c.Daily {
		return nil, errDailyLimit
	}
	v, tokens, err := c.embed(ctx, k.s.cfg.AIHosts, texts, query)
	if tokens > 0 && (err == nil || v != nil) {
		if _, err := k.s.db.Sys.Exec(context.WithoutCancel(ctx), `insert into basehive.ai_usage as u (day, tokens, requests) values ((now() at time zone 'utc')::date, $1, 1)
			on conflict (day) do update set tokens = u.tokens + excluded.tokens, requests = u.requests + 1`, tokens); err != nil {
			slog.Warn("usage could not be counted", "error", err)
		}
	}
	return v, err
}

const slowProvider = "The provider takes too long to answer"

// question embeds the text of a search. Without a provider, or while it is away, the search goes on with words only; why says the reason.
func (k *embedder) question(ctx context.Context, text string) (v []float32, why string) {
	c := k.cfg.Load()
	if !c.on() {
		return nil, "No provider is set; the search works by words only"
	}
	if msg, until := k.paused(); time.Now().Before(until) {
		return nil, msg
	}
	if time.Now().UnixMilli() < k.slow.Load() {
		return nil, slowProvider
	}
	text = strings.Join(strings.Fields(text), " ")
	key := c.URL + "\x00" + c.id() + "\x00" + text
	if v := k.cache.get(key); v != nil {
		return v, ""
	}
	t, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	vs, err := k.ask(t, c, []string{text}, true)
	if err != nil {
		var e *aiError
		switch {
		case ctx.Err() != nil: // whoever asked has left: that says nothing about the provider
		case t.Err() != nil: // a model that is being loaded, for example: questions wait a little, the work in the background goes on
			k.slow.Store(time.Now().Add(20 * time.Second).UnixMilli())
			return nil, slowProvider
		case errors.As(err, &e) && !e.input:
			k.result(err)
		}
		return nil, tail(err.Error(), 400)
	}
	k.result(nil)
	k.cache.put(key, vs[0])
	return vs[0], ""
}

type embedRow struct {
	key      json.RawMessage
	version  int
	attempts int
	text     *string // nil: the row is gone
	vector   []float32
	err      error
}

// batch works on the due rows of one table, or on memories; n is the number of rows that left the queue or were moved back in it.
func (k *embedder) batch(ctx context.Context) (n int, next *time.Time, err error) {
	c, sys := k.cfg.Load(), k.s.db.Sys
	if err := k.s.changeModel(ctx, c.id()); err != nil {
		return 0, nil, err
	}
	var left int64
	if err := sys.QueryRow(ctx, `select (select count(*) from basehive.embed_queue where next_at < 'infinity') + (select count(*) from basehive.memories where replaced_at is null and model is distinct from $1),
		(select min(next_at) from basehive.embed_queue where next_at < 'infinity')`, c.id()).Scan(&left, &next); err != nil {
		return 0, nil, err
	}
	k.pending.Store(left)
	if left == 0 {
		return 0, nil, nil
	}
	if n, err := k.memories(ctx, c); n > 0 || err != nil {
		return n, nil, err
	}
	rows, err := sys.Query(ctx, `select vectorizer_id::text, key, version, attempts from basehive.embed_queue where next_at <= now()
		and vectorizer_id = (select vectorizer_id from basehive.embed_queue where next_at <= now() order by next_at limit 1) order by next_at limit $1`, aiMaxBatch)
	if err != nil {
		return 0, nil, err
	}
	var id string
	work, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (x *embedRow, err error) {
		x = &embedRow{}
		err = r.Scan(&id, &x.key, &x.version, &x.attempts)
		return
	})
	if err != nil || len(work) == 0 {
		return 0, next, err
	}
	z, err := k.s.vectorizer(ctx, id)
	if err != nil { // the table or a column is gone
		_, err = sys.Exec(ctx, "update basehive.embed_queue set next_at = 'infinity', error = $2 where vectorizer_id = $1", id, tail(err.Error(), 300))
		return len(work), nil, err
	}
	if z.Dimensions != 0 && z.Dimensions != c.Dimensions { // only this table has to wait
		_, err = sys.Exec(ctx, "update basehive.embed_queue set next_at = 'infinity', error = $2 where vectorizer_id = $1", id,
			fmt.Sprintf("%s.%s holds %d dimensions, the provider is set to %d", z.Table, z.Target, z.Dimensions, c.Dimensions))
		return len(work), nil, err
	}
	if err := k.texts(ctx, z, work); err != nil {
		if pgCode(err) == "" {
			return 0, nil, err
		}
		for _, x := range work {
			x.err = err
		}
	}
	if err := k.fill(ctx, c, work); err != nil {
		return 0, nil, err
	}
	k.writing.Lock()
	defer k.writing.Unlock()
	if k.cfg.Load().id() != c.id() { // changed in the meantime: these rows are still in the queue
		return len(work), nil, nil
	}
	return len(work), nil, k.write(ctx, c, z, work)
}

// texts reads what is to be embedded as it is now: a row may have changed again since it was put into the queue.
func (k *embedder) texts(ctx context.Context, z *vectorizer, work []*embedRow) error {
	keys := make([]string, len(work))
	for i, x := range work {
		keys[i] = string(x.key)
	}
	var cols []string
	for _, c := range z.Columns {
		cols = append(cols, "nullif(btrim(t."+rest.Ident(c)+"::text), '')")
	}
	rows, err := k.s.db.Admin.Query(ctx, "select q.i, coalesce(concat_ws(E'\\n', "+strings.Join(cols, ", ")+"), '') from unnest($1::text[]) with ordinality q(k, i) join "+z.sql()+" t on "+z.match("q.k::jsonb"), keys)
	if err != nil {
		return err
	}
	var i int
	var text string
	_, err = pgx.ForEachRow(rows, []any{&i, &text}, func() error { t := text; work[i-1].text = &t; return nil })
	return err
}

// fill asks for the vectors. A request the provider refuses because of its content is cut in half until the text is found that causes it.
func (k *embedder) fill(ctx context.Context, c *aiConfig, work []*embedRow) error {
	var full []*embedRow
	for _, x := range work {
		if x.text != nil && *x.text != "" && x.err == nil {
			full = append(full, x)
		}
	}
	var ask func(part []*embedRow) error
	ask = func(part []*embedRow) error {
		texts, size := []string{}, 0
		for i, x := range part {
			if size += min(len(*x.text), aiMaxText*4); i > 0 && size > aiMaxChars {
				return errors.Join(ask(part[:i]), ask(part[i:]))
			}
			texts = append(texts, *x.text)
		}
		if len(part) == 0 {
			return nil
		}
		vs, err := k.ask(ctx, c, texts, false)
		var e *aiError
		if errors.As(err, &e) && e.input {
			if len(part) == 1 {
				part[0].err = err
				return nil
			}
			return errors.Join(ask(part[:len(part)/2]), ask(part[len(part)/2:]))
		}
		for i := range vs {
			part[i].vector = vs[i]
		}
		return err
	}
	return ask(full)
}

// store writes the vectors. When the table refuses some of them, with a check or a trigger, the others get through.
func (k *embedder) store(ctx context.Context, z *vectorizer, rows []*embedRow) error {
	if len(rows) == 0 {
		return nil
	}
	keys, vectors := make([]string, len(rows)), make([]*string, len(rows))
	for i, x := range rows {
		keys[i] = string(x.key)
		if x.vector != nil { // an empty text has no meaning
			v := vectorText(x.vector)
			vectors[i] = &v
		}
	}
	err := pgx.BeginFunc(ctx, k.s.db.Admin, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "select set_config('basehive.quiet', 'on', true)"); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, "update "+z.sql()+" t set "+rest.Ident(z.Target)+" = q.v::"+z.Type+" from unnest($1::text[], $2::text[]) q(k, v) where "+z.match("q.k::jsonb"), keys, vectors)
		return err
	})
	if pgCode(err) == "" {
		return err
	}
	if len(rows) == 1 {
		rows[0].err = err
		return nil
	}
	half := len(rows) / 2
	return errors.Join(k.store(ctx, z, rows[:half]), k.store(ctx, z, rows[half:]))
}

func (k *embedder) write(ctx context.Context, c *aiConfig, z *vectorizer, work []*embedRow) error {
	var full []*embedRow
	for _, x := range work {
		if x.err == nil && x.text != nil {
			full = append(full, x)
		}
	}
	if err := k.store(ctx, z, full); err != nil {
		return err
	}
	var done []string
	var versions []int
	for _, x := range work {
		if x.err != nil { // five tries over about a day, then it waits for somebody to press retry
			_, err := k.s.db.Sys.Exec(ctx, `update basehive.embed_queue set attempts = attempts + 1, error = $3,
				next_at = case when attempts >= 4 then 'infinity' else now() + interval '5 minutes' * 4 ^ attempts end where vectorizer_id = $1 and key = $2`, z.ID, x.key, tail(x.err.Error(), 300))
			if err != nil {
				return err
			}
			continue
		}
		done, versions = append(done, string(x.key)), append(versions, x.version)
	}
	if _, err := k.s.db.Sys.Exec(ctx, "update basehive.vectorizers set model = $2 where id = $1 and model is null", z.ID, c.id()); err != nil {
		return err
	}
	_, err := k.s.db.Sys.Exec(ctx, "delete from basehive.embed_queue d using unnest($2::text[], $3::int[]) q(k, v) where d.vectorizer_id = $1 and d.key = q.k::jsonb and d.version = q.v", z.ID, done, versions)
	return err
}

// ---- tables that are filled automatically ----

type vectorizer struct {
	ID         string
	Table      string
	Columns    []string
	Target     string
	Type       string // as it is written in SQL
	Dimensions int
	pk, types  []string
}

func (z *vectorizer) sql() string { return "public." + rest.Ident(z.Table) }

func (z *vectorizer) match(k string) string {
	var w []string
	for i, c := range z.pk {
		w = append(w, "t."+rest.Ident(c)+" = ("+k+" ->> "+quote(c)+")::"+z.types[i])
	}
	return strings.Join(w, " and ")
}

// describe completes a vectorizer from the catalog and checks it on the way.
func (s *Server) describe(ctx context.Context, z *vectorizer) error {
	bad := func(f string, a ...any) error { return &httpError{400, "bad_vectorizer", fmt.Sprintf(f, a...)} }
	rows, err := s.db.Sys.Query(ctx, `select a.attname::text, quote_ident(n.nspname) || '.' || quote_ident(y.typname), y.typname::text, a.atttypmod, a.attgenerated <> '',
			coalesce((select array_position(i.indkey::int2[], a.attnum) from pg_index i where i.indrelid = a.attrelid and i.indisprimary), -1)
		from pg_attribute a join pg_type y on y.oid = a.atttypid join pg_namespace n on n.oid = y.typnamespace
		where a.attrelid = to_regclass($1) and a.attnum > 0 and not a.attisdropped order by a.attnum`, z.sql())
	if err != nil {
		return err
	}
	type col struct {
		name, typ, short string
		mod              int
		generated        bool
		key              int
	}
	cols, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (c col, err error) {
		err = r.Scan(&c.name, &c.typ, &c.short, &c.mod, &c.generated, &c.key)
		return
	})
	if err != nil {
		return err
	}
	if len(cols) == 0 {
		return bad("There is no table %s", z.Table)
	}
	var keys []col
	for _, c := range cols {
		if c.key >= 0 {
			keys = append(keys, c)
		}
		if c.name == z.Target {
			if c.short != "vector" && c.short != "halfvec" || c.generated {
				return bad("The column %s must be of type vector", z.Target)
			}
			if z.Type = c.typ; c.mod > 0 {
				z.Type += fmt.Sprintf("(%d)", c.mod)
				z.Dimensions = c.mod
			}
		}
	}
	if z.Type == "" {
		return bad("There is no column %s", z.Target)
	}
	if len(keys) == 0 {
		return bad("The table %s needs a primary key", z.Table)
	}
	slices.SortFunc(keys, func(a, b col) int { return a.key - b.key })
	for _, c := range keys {
		z.pk, z.types = append(z.pk, c.name), append(z.types, c.typ)
	}
	for _, x := range z.Columns {
		if !slices.ContainsFunc(cols, func(c col) bool { return c.name == x }) {
			return bad("There is no column %s", x)
		}
	}
	return nil
}

func (s *Server) vectorizer(ctx context.Context, id string) (*vectorizer, error) {
	z := &vectorizer{ID: id}
	if err := s.db.Sys.QueryRow(ctx, "select table_name, columns, target from basehive.vectorizers where id = $1", id).Scan(&z.Table, &z.Columns, &z.Target); err != nil {
		return nil, err
	}
	return z, s.describe(ctx, z)
}

// changeModel puts everything that is from another model into the queue: old and new vectors cannot be compared.
// A table counts as changed over only once its rows are in the queue; until then the worker tries again.
func (s *Server) changeModel(ctx context.Context, model string) error {
	s.embed.changing.Lock()
	defer s.embed.changing.Unlock()
	rows, err := s.db.Sys.Query(ctx, "select id::text from basehive.vectorizers where model is not null and model <> $1", model)
	if err != nil {
		return err
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return err
	}
	for _, id := range ids {
		err := s.embedAgain(ctx, id)
		if err == nil {
			_, err = s.db.Sys.Exec(ctx, "update basehive.vectorizers set model = $2 where id = $1", id, model)
		}
		if c := pgCode(err); err != nil && c != "22023" && c != "42P01" && c != "42703" { // a table or column that is gone is shown with its error on the page
			return err
		}
	}
	return nil
}

// embedAgain queues all rows of a table. It reads the table, so it runs with the rights of the project.
func (s *Server) embedAgain(ctx context.Context, id string) error {
	return pgx.BeginFunc(ctx, s.db.Admin, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, "set local statement_timeout = '10min'; select basehive.embed_again('"+id+"', false)")
		return err
	})
}

// ---- management API ----

func (s *Server) aiState(ctx context.Context) (map[string]any, error) {
	c := s.embed.cfg.Load()
	usage, err := s.rowsJSON(ctx, "select day, tokens, requests from basehive.ai_usage where day > (now() at time zone 'utc')::date - 14 order by day")
	if err != nil {
		return nil, err
	}
	rows, err := s.db.Sys.Query(ctx, `select v.id::text, v.table_name, v.columns, v.target, (select count(*) from basehive.embed_queue q where q.vectorizer_id = v.id and q.next_at < 'infinity'),
		(select count(*) from basehive.embed_queue q where q.vectorizer_id = v.id and q.next_at = 'infinity') from basehive.vectorizers v order by v.table_name, v.target`)
	if err != nil {
		return nil, err
	}
	type table struct {
		ID      string   `json:"id"`
		Table   string   `json:"table"`
		Columns []string `json:"columns"`
		Target  string   `json:"target"`
		Type    string   `json:"type"`
		Rows    int64    `json:"rows"`
		Done    int64    `json:"done"`
		Waiting int64    `json:"waiting"`
		Failed  int64    `json:"failed"`
		Error   string   `json:"error,omitempty"`
	}
	tables, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (t table, err error) {
		err = r.Scan(&t.ID, &t.Table, &t.Columns, &t.Target, &t.Waiting, &t.Failed)
		return
	})
	if err != nil {
		return nil, err
	}
	var waiting, failed int64
	for i := range tables {
		t := &tables[i]
		waiting, failed = waiting+t.Waiting, failed+t.Failed
		z, err := s.vectorizer(ctx, t.ID)
		if err != nil {
			t.Error = err.Error()
			continue
		}
		t.Type = shortType(z.Type)
		if err := s.db.Admin.QueryRow(ctx, "select count(*), count("+rest.Ident(z.Target)+") from "+z.sql()).Scan(&t.Rows, &t.Done); err != nil {
			t.Error = err.Error()
		}
	}
	// Vector columns that nobody fills yet, with the text columns next to them
	candidates, err := s.rowsJSON(ctx, `select c.relname as table, a.attname as target, replace(format_type(a.atttypid, a.atttypmod), 'extensions.', '') as type,
			(select coalesce(json_agg(b.attname order by b.attnum), '[]') from pg_attribute b where b.attrelid = c.oid and b.attnum > 0 and not b.attisdropped and b.atttypid in ('text'::regtype, 'varchar'::regtype, 'bpchar'::regtype)) as columns
		from pg_class c join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped and a.attgenerated = '' join pg_type y on y.oid = a.atttypid and y.typname in ('vector', 'halfvec')
		where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p') and not c.relispartition and exists (select 1 from pg_index i where i.indrelid = c.oid and i.indisprimary)
			and not exists (select 1 from basehive.vectorizers v where v.table_name = c.relname and v.target = a.attname) order by 1, 2`)
	if err != nil {
		return nil, err
	}
	msg, until := s.embed.paused()
	status := map[string]any{"waiting": waiting, "failed": failed, "error": msg, "retry_at": nil}
	if time.Now().Before(until) {
		status["retry_at"] = until
	}
	return map[string]any{"provider": c.Provider, "url": c.URL, "model": c.Model, "dimensions": c.Dimensions, "has_key": c.hasKey, "app_memory": c.AppMemory, "daily_tokens": c.Daily, "presets": aiPresets,
		"private_hosts": append([]string{}, s.cfg.AIHosts...), "usage": usage, "status": status, "tables": tables, "candidates": candidates}, nil
}

func (s *Server) aiRoutes(h func(pattern, scope string, fn adminFn)) {
	h("GET /ai", "read", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		return s.aiState(ctx)
	})
	h("PUT /ai", "settings", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		in, err := body[struct {
			aiSettings
			Key *string `json:"key"`
		}](w, r, 16<<10)
		if err != nil {
			return nil, err
		}
		s.aiEdit.Lock()
		defer s.aiEdit.Unlock()
		old := s.embed.cfg.Load()
		c := &aiConfig{aiSettings: in.aiSettings, key: old.key}
		if in.Key != nil {
			c.key = strings.TrimSpace(*in.Key)
		} else if old.Provider != in.Provider { // a key is never sent to another provider than the one it was entered for
			c.key = ""
		}
		if c.Daily == 0 {
			c.Daily = old.Daily
		}
		queued := int64(-1)
		if c.on() {
			if !slices.ContainsFunc(aiPresets, func(x aiPreset) bool { return x.ID == c.Provider }) {
				return nil, &httpError{400, "bad_ai", "Unknown provider"}
			}
			if err := c.check(s.cfg.AIHosts); err != nil {
				return nil, err
			}
			if in.Key == nil && old.URL != c.URL && old.key != "" {
				return nil, &httpError{400, "key_needed", "Enter the key again: the address has changed"}
			}
			t, cancel := context.WithTimeout(ctx, 20*time.Second)
			defer cancel()
			if _, _, err := c.embed(t, s.cfg.AIHosts, []string{"BaseHive"}, true); err != nil {
				return nil, &httpError{400, "ai_failed", err.Error()}
			}
		} else {
			c = &aiConfig{aiSettings: aiSettings{Dimensions: 768, Daily: c.Daily, AppMemory: c.AppMemory}}
		}
		err = s.hub.saveAI(ctx, s.project().ID, c)
		s.audit(ctx, p.Name, "ai.settings", c.Provider, map[string]any{"model": c.Model, "address": c.URL}, err)
		if err != nil {
			return nil, err
		}
		if err := s.embed.reload(ctx); err != nil {
			return nil, err
		}
		if c.on() && old.id() != c.id() {
			if err := s.changeModel(ctx, c.id()); err != nil {
				return nil, err
			}
			// Tables that waited because the number of dimensions did not fit may fit now
			if _, err := s.db.Sys.Exec(ctx, "update basehive.embed_queue set next_at = now(), attempts = 0, error = null where next_at = 'infinity' and error like '% dimensions, the provider is set to %'"); err != nil {
				return nil, err
			}
			if err := s.db.Sys.QueryRow(ctx, "select (select count(*) from basehive.embed_queue where next_at < 'infinity') + (select count(*) from basehive.memories where replaced_at is null and model is distinct from $1)", c.id()).Scan(&queued); err != nil {
				return nil, err
			}
		}
		out, err := s.aiState(ctx)
		if err == nil && queued >= 0 {
			out["queued"] = queued
		}
		return out, err
	})
	h("POST /ai/tables", "schema", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		in, err := body[struct {
			Table, Target string
			Columns       []string
		}](w, r, 16<<10)
		if err != nil {
			return nil, err
		}
		var id string
		err = s.db.Admin.QueryRow(ctx, "select basehive.embed_table($1, $2, $3)::text", in.Table, in.Columns, in.Target).Scan(&id)
		s.audit(ctx, p.Name, "ai.table_add", in.Table, map[string]any{"columns": in.Columns, "target": in.Target}, err)
		return map[string]string{"id": id}, err
	})
	h("DELETE /ai/tables/{id}", "schema", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		id := r.PathValue("id")
		if !isUUID(id) {
			return nil, errNotFound
		}
		z := &vectorizer{ID: id}
		err := pgx.BeginFunc(ctx, s.db.Sys, func(tx pgx.Tx) error {
			if err := tx.QueryRow(ctx, "delete from basehive.vectorizers where id = $1 returning table_name", id).Scan(&z.Table); err != nil {
				return err
			}
			var there bool
			if err := tx.QueryRow(ctx, "select to_regclass($1) is not null", z.sql()).Scan(&there); err != nil || !there {
				return err
			}
			_, err := tx.Exec(ctx, "drop trigger if exists basehive_embed_"+id[:8]+" on "+z.sql())
			return err
		})
		s.audit(ctx, p.Name, "ai.table_remove", z.Table, nil, err)
		return map[string]bool{"ok": err == nil}, err
	})
	h("POST /ai/tables/{id}/rebuild", "schema", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		if !isUUID(r.PathValue("id")) {
			return nil, errNotFound
		}
		z, err := s.vectorizer(ctx, r.PathValue("id"))
		if err != nil {
			return nil, err
		}
		err = s.embedAgain(ctx, z.ID)
		s.audit(ctx, p.Name, "ai.table_rebuild", z.Table, nil, err)
		return map[string]bool{"ok": err == nil}, err
	})
	h("POST /ai/retry", "schema", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		t, err := s.db.Sys.Exec(ctx, "update basehive.embed_queue set next_at = now(), attempts = 0, error = null where next_at > now()")
		if err != nil {
			return nil, err
		}
		s.embed.result(nil)
		s.embed.poke()
		return map[string]int64{"queued": t.RowsAffected()}, nil
	})
}
