package app

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

// Looking at what the agents of other people remember. Needs the permission memory_review, which a person gets from an administrator
// and an agent never gets. Every look is written to the activity log, and the person it was about sees it on their own page.

type finding struct {
	Reason string    `json:"reason"`
	Items  []*memory `json:"items"`
}

const maxFindings = 100

// findings sorts the valid memories into what a reviewer can act on.
func findings(ms []*memory, now time.Time) map[string][]finding {
	out := map[string][]finding{"duplicates": {}, "conflicts": {}, "sensitive": {}, "unused": {}, "unconfirmed": {}}
	people := map[string][]*memory{}
	for _, m := range ms {
		people[m.Person] = append(people[m.Person], m)
		if r := sensitive(m.Content); r != "" {
			out["sensitive"] = append(out["sensitive"], finding{r, []*memory{m}})
		}
		if m.UseCount == 0 && m.Kind != "rule" && now.Sub(m.CreatedAt) > 30*24*time.Hour {
			out["unused"] = append(out["unused"], finding{"No agent has asked for it in 30 days", []*memory{m}})
		}
		if m.SaidBy == "agent" && !m.Confirmed {
			out["unconfirmed"] = append(out["unconfirmed"], finding{"An agent concluded this; nobody has confirmed it", []*memory{m}})
		}
	}
	for _, l := range people {
		for _, m := range l {
			m.words = wordsOf(m.Content)
			m.sketch = sketchOf(m.words)
		}
		l = l[:min(len(l), memoryPairs)]
		used := map[*memory]bool{}
		for i, a := range l {
			if used[a] {
				continue
			}
			var same, against []*memory
			for _, b := range l[i+1:] {
				if used[b] {
					continue
				}
				words := 0.0
				if a.sketch.near(b.sketch) >= 0.3 {
					words = overlap(a.words, b.words)
				}
				meaning := cosine(a.vector, b.vector)
				topic := a.Topic != "" && a.Topic == b.Topic
				switch {
				case (words >= 0.5 || meaning >= 0.88) && contradict(a.Content, b.Content):
					against = append(against, b)
				case words >= 0.75 || meaning >= 0.94:
					same = append(same, b)
				case topic && a.Kind != "event" && b.Kind != "event" && contradict(a.Content, b.Content):
					against = append(against, b)
				}
			}
			for _, g := range []struct {
				kind, reason string
				l            []*memory
			}{{"duplicates", "These say nearly the same", same}, {"conflicts", "These may contradict each other", against}} {
				if len(g.l) > 0 {
					out[g.kind] = append(out[g.kind], finding{g.reason, append([]*memory{a}, g.l...)})
					for _, b := range g.l {
						used[b] = true
					}
				}
			}
		}
	}
	return out
}

// allMemories reads the newest valid memories of everybody, with vectors of the current model.
func (s *Server) allMemories(ctx context.Context) ([]*memory, error) {
	rows, err := s.db.Sys.Query(ctx, `select m.id::text, m.person, m.agent, m.kind, m.topic, m.content, m.said_by, m.source, m.importance, m.confirmed, m.created_at, m.expires_at, m.used_at, m.use_count, case when m.model = $1 then m.vector end
		from basehive.memories m where replaced_at is null and (expires_at is null or expires_at > now()) order by created_at desc limit 20000`, s.embed.cfg.Load().id())
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (*memory, error) {
		m := &memory{Versions: 1}
		err := r.Scan(&m.ID, &m.Person, &m.Agent, &m.Kind, &m.Topic, &m.Content, &m.SaidBy, &m.Source, &m.Importance, &m.Confirmed, &m.CreatedAt, &m.ExpiresAt, &m.UsedAt, &m.UseCount, &m.vector)
		m.Shared = m.Person == "team" || m.Person == "app"
		return m, err
	})
}

func (s *Server) memoryOverview(ctx context.Context, days int) (any, error) {
	all, err := s.allMemories(ctx)
	if err != nil {
		return nil, err
	}
	count := map[string]int{}
	for k, l := range findings(all, time.Now()) {
		count[k] = len(l)
	}
	var b []byte
	if err := s.db.Sys.QueryRow(ctx, `with v as (select * from basehive.memories where replaced_at is null and (expires_at is null or expires_at > now()))
		select json_build_object(
			'totals', (select json_build_object('items', count(*), 'people', count(distinct person) filter (where person not in ('team', 'app')), 'agents', count(distinct agent) filter (where agent <> ''), 'rules', count(*) filter (where kind = 'rule'),
				'by_agent', count(*) filter (where said_by = 'agent'), 'never_used', count(*) filter (where use_count = 0), 'replaced', (select count(*) from basehive.memories where replaced_at is not null), 'expiring', count(*) filter (where expires_at < now() + interval '7 days')) from v),
			'by_day', (select json_agg(json_build_object('day', d::date, 'n', (select count(*) from basehive.memories m where m.created_at >= d and m.created_at < d + interval '1 day')) order by d) from generate_series(date_trunc('day', now()) - ($1 - 1) * interval '1 day', now(), interval '1 day') d),
			'by_kind', (select coalesce(json_agg(x), '[]') from (select kind, count(*) n from v group by 1 order by 2 desc) x),
			'people', (select coalesce(json_agg(x), '[]') from (select person, split_part(person, ':', 1) as kind, count(*) items, count(distinct agent) filter (where agent <> '') agents, max(created_at) last_at from v group by 1 order by 3 desc, 1 limit 200) x),
			'agents', (select coalesce(json_agg(x), '[]') from (select agent, count(*) items, count(*) filter (where said_by = 'agent') by_agent, max(created_at) last_at from v where agent <> '' group by 1 order by 2 desc, 1 limit 200) x),
			'topics', (select coalesce(json_agg(x), '[]') from (select topic, count(*) n, count(distinct person) people from v where topic <> '' group by 1 order by 2 desc, 1 limit 50) x))`, days).Scan(&b); err != nil {
		return nil, err
	}
	var out map[string]any
	if err := json.Unmarshal(b, &out); err != nil {
		return nil, err
	}
	people, _ := out["people"].([]any)
	var keys []string
	for _, x := range people {
		keys = append(keys, x.(map[string]any)["person"].(string))
	}
	names, err := s.personNames(ctx, keys)
	for _, x := range people {
		x.(map[string]any)["name"] = names[x.(map[string]any)["person"].(string)]
	}
	out["findings"] = count
	return out, err
}

func (s *Server) reviewRoutes(h func(pattern, scope string, fn adminFn), one func(ctx context.Context, where string, args ...any) (*memory, error), filter string) {
	const scope = "memory_review"
	h("GET /memory/review/overview", scope, func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		days := 30
		fmt.Sscan(r.URL.Query().Get("days"), &days)
		out, err := s.memoryOverview(ctx, min(max(days, 7), 365))
		s.audit(ctx, p.Name, "memory.overview", "", nil, err)
		return out, err
	})
	h("GET /memory/review/findings", scope, func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		kind := r.URL.Query().Get("type")
		all, err := s.allMemories(ctx)
		if err != nil {
			return nil, err
		}
		l, ok := findings(all, time.Now())[kind]
		if !ok {
			return nil, &httpError{400, "bad_type", "type must be duplicates, conflicts, sensitive, unused or unconfirmed"}
		}
		l = l[:min(len(l), maxFindings)]
		var shown []*memory
		for _, f := range l {
			shown = append(shown, f.Items...)
		}
		err = s.namePersons(ctx, shown)
		s.audit(ctx, p.Name, "memory.review", kind, map[string]any{"records": len(shown)}, err)
		return map[string]any{"groups": l}, err
	})
	h("GET /memory/review", scope, func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		q := r.URL.Query()
		before := time.Now().Add(time.Hour)
		if b := q.Get("before"); b != "" {
			t, err := time.Parse(time.RFC3339Nano, b)
			if err != nil {
				return nil, &httpError{400, "bad_before", "before must be the value of \"next\""}
			}
			before = t
		}
		where := "($1 = '' or m.person = $1)" + filter + " and ($5 = '' or m.agent = $5)"
		args := []any{q.Get("person"), strings.TrimSpace(q.Get("q")), q.Get("kind"), q.Get("old") == "1", q.Get("agent")}
		var total int64
		if err := s.db.Sys.QueryRow(ctx, "select count(*) from basehive.memories m where "+where, args...).Scan(&total); err != nil {
			return nil, err
		}
		items, err := s.listMemory(ctx, where+" and m.created_at < $6", 50, append(args, before)...)
		if err != nil {
			return nil, err
		}
		next := ""
		if len(items) == 50 {
			next = items[49].CreatedAt.Format(time.RFC3339Nano)
		}
		detail := map[string]any{"records": len(items)}
		for _, k := range []string{"person", "agent", "kind"} {
			if v := q.Get(k); v != "" {
				detail[k] = v
			}
		}
		names, err := s.personNames(ctx, []string{q.Get("person")})
		s.audit(ctx, p.Name, "memory.review", cmp.Or(names[q.Get("person")], q.Get("person")), detail, err)
		return map[string]any{"items": items, "total": total, "next": next}, err
	})
	h("POST /memory/review", scope, func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		in, err := body[memoryIn](w, r, 64<<10)
		if err != nil {
			return nil, err
		}
		in.SaidBy = "person"
		out, err := s.remember(ctx, "team", "", in)
		s.audit(ctx, p.Name, "memory.team_add", out.ID, nil, err)
		return out, err
	})
	h("PATCH /memory/review/{id}", scope, func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		in, err := body[memoryIn](w, r, 64<<10)
		if err != nil {
			return nil, err
		}
		m, err := one(ctx, "m.id::text = $1", r.PathValue("id"))
		if err != nil {
			return nil, err
		}
		err = s.correct(ctx, m, in, true)
		s.audit(ctx, p.Name, "memory.review_change", m.PersonName, map[string]any{"person": m.Person, "id": m.ID}, err)
		s.embed.poke()
		return map[string]bool{"ok": err == nil}, err
	})
	h("DELETE /memory/review/{id}", scope, func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		m, err := one(ctx, "m.id::text = $1", r.PathValue("id"))
		if err != nil {
			return nil, err
		}
		_, err = s.forget(ctx, "m.id::text = $1", m.ID)
		s.audit(ctx, p.Name, "memory.review_delete", m.PersonName, map[string]any{"person": m.Person, "id": m.ID}, err)
		return map[string]bool{"ok": err == nil}, err
	})
}

// mayReview tells whether the principal sees the memory of others in this project.
func (p *principal) mayReview() bool { return slices.Contains(p.Scopes, "memory_review") }
