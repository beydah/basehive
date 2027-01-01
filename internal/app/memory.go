package app

import (
	"cmp"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"math"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

// The memory of agents. It belongs to a person: everything their agents remember is theirs to read, correct and delete.
//
//	member:<id>  somebody on the team, with all their agents        team  shared by the team; written by reviewers
//	root         the administrator account                          app   shared by the app; written with the secret key
//	user:<id>    a user of the app
//
// The tables are closed to the SQL editor and to every key. Looking at the memory of others needs its own permission and leaves a trace.

var memoryKinds = []string{"rule", "preference", "fact", "event", "summary"}

const (
	memoryMax     = 5000 // valid memories of a person; all of them are compared on every recall
	memoryMaxUser = 500  // of a user of the app, who may write without anybody watching
	memoryPairs   = 1500 // newest memories of a person that are compared with each other in the analysis
)

type memory struct {
	ID         string     `json:"id"`
	Person     string     `json:"person"`
	PersonName string     `json:"person_name"`
	Agent      string     `json:"agent"`
	Kind       string     `json:"kind"`
	Topic      string     `json:"topic"`
	Content    string     `json:"content"`
	SaidBy     string     `json:"said_by"`
	Source     string     `json:"source"`
	Importance int        `json:"importance"`
	Shared     bool       `json:"shared"`
	Confirmed  bool       `json:"confirmed"`
	CreatedAt  time.Time  `json:"created_at"`
	ReplacedAt *time.Time `json:"replaced_at"`
	ExpiresAt  *time.Time `json:"expires_at"`
	UsedAt     *time.Time `json:"used_at"`
	UseCount   int        `json:"use_count"`
	Versions   int        `json:"versions"`
	Score      float64    `json:"score,omitempty"`

	vector []byte
	words  []string
	sketch sketch
}

const memoryCols = `m.id::text, m.person, m.agent, m.kind, m.topic, m.content, m.said_by, m.source, m.importance, m.confirmed, m.created_at, m.replaced_at, m.expires_at, m.used_at, m.use_count,
	(with recursive v as (select m.id union all select o.id from basehive.memories o join v on o.replaced_by = v.id) select count(*) from v)::int`

func scanMemory(r pgx.CollectableRow) (*memory, error) {
	m := &memory{}
	err := r.Scan(&m.ID, &m.Person, &m.Agent, &m.Kind, &m.Topic, &m.Content, &m.SaidBy, &m.Source, &m.Importance, &m.Confirmed, &m.CreatedAt, &m.ReplacedAt, &m.ExpiresAt, &m.UsedAt, &m.UseCount, &m.Versions)
	m.Shared = m.Person == "team" || m.Person == "app"
	return m, err
}

// personOf: the agents of a member share the memory of that member.
func personOf(p *principal) string {
	if p.MemberID == "" {
		return "root"
	}
	return "member:" + p.MemberID
}

func (s *Server) memoryHash(person, text string) []byte {
	m := hmac.New(sha256.New, derive(s.cfg.Secret, "memory"))
	m.Write([]byte(person + "\x00" + strings.Trim(strings.Join(strings.Fields(strings.ToLower(text)), " "), ".!,; ")))
	return m.Sum(nil)
}

// ---- storing ----

type memoryIn struct {
	Content    string  `json:"content"`
	Kind       string  `json:"kind"`
	Topic      *string `json:"topic"`
	Importance int     `json:"importance"`
	Days       int     `json:"expires_in_days"`
	SaidBy     string  `json:"said_by"`
	Source     string  `json:"source"`
	Confirmed  *bool   `json:"confirmed"`
	Shared     *bool   `json:"shared"`
	// functions.invoke only
	User  string `json:"user"`
	Agent string `json:"agent"`
}

func (in *memoryIn) check() error {
	in.Content = strings.TrimSpace(strings.ReplaceAll(in.Content, "\x00", ""))
	if n := len([]rune(in.Content)); n == 0 || n > 4000 {
		return &httpError{400, "content_required", "Enter what to remember (at most 4000 characters)"}
	}
	if in.Kind = cmp.Or(in.Kind, "fact"); !slices.Contains(memoryKinds, in.Kind) {
		return &httpError{400, "bad_kind", "kind must be rule, preference, fact, event or summary"}
	}
	if in.Topic != nil {
		t := strings.ToLower(strings.Join(strings.Fields(*in.Topic), " "))
		if len([]rune(t)) > 80 {
			return &httpError{400, "bad_topic", "The topic can have at most 80 characters"}
		}
		in.Topic = &t
	}
	if in.Importance = cmp.Or(in.Importance, 3); in.Importance < 1 || in.Importance > 5 {
		return &httpError{400, "bad_importance", "The importance goes from 1 to 5"}
	}
	if in.Days < 0 || in.Days > 3650 {
		return &httpError{400, "bad_days", "A memory can expire in 1 to 3650 days"}
	}
	in.Source = clipText(strings.TrimSpace(in.Source), 300)
	if looksSecret(in.Content) {
		return &httpError{400, "looks_secret", "This looks like a password, a key or a card number. Agents see memories again and again, so secrets do not belong here."}
	}
	return nil
}

type remembered struct {
	ID      string    `json:"id,omitempty"`
	Status  string    `json:"status"` // stored | known | replaced; for agents also kept and forgotten
	Note    string    `json:"note,omitempty"`
	Similar []*memory `json:"similar"`
}

// remember stores a memory. A new one about the same topic takes the place of the old one, which stays as history.
// What an agent concluded or read somewhere never takes the place of something a person said.
func (s *Server) remember(ctx context.Context, person, agent string, in memoryIn) (out remembered, err error) {
	if err := in.check(); err != nil {
		return out, err
	}
	topic := ""
	if in.Topic != nil {
		topic = *in.Topic
	}
	limit := memoryMax
	if strings.HasPrefix(person, "user:") {
		limit = memoryMaxUser
	}
	out.Similar = []*memory{}
	hash := s.memoryHash(person, in.Content)
	var expires *time.Time
	if in.Days > 0 {
		t := time.Now().AddDate(0, 0, in.Days)
		expires = &t
	}
	err = pgx.BeginFunc(ctx, s.db.Sys, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "select pg_advisory_xact_lock(hashtextextended('memory:' || $1, 0))", person); err != nil { // two agents of one person at the same moment
			return err
		}
		var forgotten bool
		if err := tx.QueryRow(ctx, "select exists (select from basehive.memories_forgotten where person = $1 and hash = $2)", person, hash).Scan(&forgotten); err != nil {
			return err
		}
		if forgotten && in.SaidBy != "person" {
			out.Status, out.Note = "forgotten", "The person asked to forget this. It was not stored."
			return nil
		}
		rows, err := tx.Query(ctx, "select "+memoryCols+" from basehive.memories m where person = $1 and replaced_at is null and (expires_at is null or expires_at > now()) order by created_at desc", person)
		if err != nil {
			return err
		}
		have, err := pgx.CollectRows(rows, scanMemory)
		if err != nil {
			return err
		}
		if i := slices.IndexFunc(have, func(m *memory) bool { return hmac.Equal(s.memoryHash(person, m.Content), hash) }); i >= 0 {
			out.ID, out.Status = have[i].ID, "known"
			_, err := tx.Exec(ctx, "update basehive.memories set confirmed = confirmed or $2, importance = greatest(importance, $3) where id = $1", out.ID, in.SaidBy == "person", in.Importance)
			return err
		}
		var old []string
		if topic != "" {
			for _, m := range have {
				if m.Topic != topic || m.Kind != in.Kind {
					continue
				}
				if in.SaidBy != "person" && (m.SaidBy == "person" || m.Confirmed) {
					out.Status, out.Similar = "kept", []*memory{m}
					out.Note = "Not stored: a person said something else about this topic. Ask them, and store it with said_by \"person\" if it has changed."
					return nil
				}
				old = append(old, m.ID)
			}
		}
		if len(have)-len(old) >= limit {
			return &httpError{409, "memory_full", "The memory is full (" + strconv.Itoa(limit) + "). Delete what is no longer needed."}
		}
		if forgotten {
			if _, err := tx.Exec(ctx, "delete from basehive.memories_forgotten where person = $1 and hash = $2", person, hash); err != nil {
				return err
			}
		}
		// An expired copy would be in the way of the unique index
		if _, err := tx.Exec(ctx, "delete from basehive.memories where person = $1 and hash = $2 and replaced_at is null", person, hash); err != nil {
			return err
		}
		words := wordsOf(in.Content)
		for _, m := range have {
			if !slices.Contains(old, m.ID) && len(out.Similar) < 3 && overlap(words, wordsOf(m.Content)) >= 0.5 {
				out.Similar = append(out.Similar, m)
			}
		}
		if err := tx.QueryRow(ctx, `insert into basehive.memories (person, agent, kind, topic, content, hash, said_by, source, importance, confirmed, expires_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) returning id::text`,
			person, clipText(agent, 100), in.Kind, topic, in.Content, hash, in.SaidBy, in.Source, in.Importance, in.SaidBy == "person", expires).Scan(&out.ID); err != nil {
			return err
		}
		out.Status = "stored"
		if len(old) > 0 {
			out.Status = "replaced"
			_, err = tx.Exec(ctx, "update basehive.memories set replaced_by = $1, replaced_at = now() where id::text = any($2)", out.ID, old)
		}
		return err
	})
	if err == nil {
		s.embed.poke()
	}
	return out, err
}

// correct writes a new version; importance, confirmation, sharing and spelling change a memory in place.
func (s *Server) correct(ctx context.Context, m *memory, in memoryIn, review bool) error {
	if in.Content == "" {
		in.Content = m.Content
	}
	in.Kind, in.Importance = cmp.Or(in.Kind, m.Kind), cmp.Or(in.Importance, m.Importance)
	if in.Topic == nil {
		in.Topic = &m.Topic
	}
	if err := in.check(); err != nil {
		return err
	}
	if m.ReplacedAt != nil {
		return &httpError{409, "old_version", "This is an old version and can only be deleted"}
	}
	person, confirmed := m.Person, m.Confirmed || in.Content != m.Content
	if in.Confirmed != nil {
		confirmed = *in.Confirmed
	}
	if in.Shared != nil && *in.Shared && !m.Shared && review {
		if person = "team"; strings.HasPrefix(m.Person, "user:") {
			person = "app"
		}
	}
	hash := s.memoryHash(person, in.Content)
	return pgx.BeginFunc(ctx, s.db.Sys, func(tx pgx.Tx) error {
		var twin bool
		if err := tx.QueryRow(ctx, "select exists (select from basehive.memories where person = $1 and hash = $2 and replaced_at is null and id <> $3)", person, hash, m.ID).Scan(&twin); err != nil {
			return err
		}
		if twin {
			return &httpError{409, "known", "This is already in the memory"}
		}
		if hmac.Equal(s.memoryHash(m.Person, in.Content), s.memoryHash(m.Person, m.Content)) { // the same words, at most written differently
			_, err := tx.Exec(ctx, `update basehive.memories set person = $2, kind = $3, topic = $4, importance = $5, confirmed = $6, hash = $7,
				said_by = case when content = $8 then said_by else 'person' end, content = $8 where id = $1`, m.ID, person, in.Kind, *in.Topic, in.Importance, confirmed, hash, in.Content)
			return err
		}
		var id string
		if err := tx.QueryRow(ctx, `insert into basehive.memories (person, agent, kind, topic, content, hash, said_by, source, importance, confirmed, expires_at)
			select $2, agent, $3, $4, $5, $6, 'person', source, $7, $8, expires_at from basehive.memories where id = $1 returning id::text`, m.ID, person, in.Kind, *in.Topic, in.Content, hash, in.Importance, confirmed).Scan(&id); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, "update basehive.memories set replaced_by = $2, replaced_at = now() where id = $1", m.ID, id)
		return err
	})
}

// forget deletes memories with their older versions for good and notes their keyed hash, so that no agent learns them again.
func (s *Server) forget(ctx context.Context, where string, args ...any) (n int64, err error) {
	err = pgx.BeginFunc(ctx, s.db.Sys, func(tx pgx.Tx) error {
		t, err := tx.Exec(ctx, `with recursive v as (select m.id, m.person, m.hash from basehive.memories m where `+where+` union select o.id, o.person, o.hash from basehive.memories o join v on o.replaced_by = v.id),
			noted as (insert into basehive.memories_forgotten (person, hash) select distinct person, hash from v on conflict do nothing)
			delete from basehive.memories d using v where d.id = v.id`, args...)
		n = t.RowsAffected()
		return err
	})
	return n, err
}

// ---- recalling ----

type recallIn struct {
	Query string   `json:"query"`
	Limit int      `json:"limit"`
	Kinds []string `json:"kinds"`
	Agent string   `json:"agent"`
	User  string   `json:"user"`
}

type recalled struct {
	Rules    []*memory `json:"rules"`
	Memories []*memory `json:"memories"`
	Mode     string    `json:"mode"`
	Note     string    `json:"note,omitempty"`
}

// recall finds what fits the question among the memories of the given persons. Rules always come along, separately.
func (s *Server) recall(ctx context.Context, persons []string, in recallIn, use bool) (out recalled, err error) {
	out = recalled{Rules: []*memory{}, Memories: []*memory{}, Mode: "words"}
	if in.Query = strings.TrimSpace(in.Query); len(in.Query) > 8000 {
		return out, &httpError{400, "query_required", "Enter a question (at most 8000 characters)"}
	}
	for _, k := range in.Kinds {
		if !slices.Contains(memoryKinds, k) {
			return out, &httpError{400, "bad_kind", "kind must be rule, preference, fact, event or summary"}
		}
	}
	if in.Limit == 0 {
		in.Limit = 8
	}
	in.Limit = min(max(in.Limit, 1), 50)
	var question []byte
	if in.Query != "" {
		v, note := s.embed.question(ctx, in.Query)
		if out.Note = note; v != nil {
			question, out.Mode = packVector(v), "both"
		}
	}
	rows, err := s.db.Sys.Query(ctx, "select "+strings.Replace(memoryCols, memoryCols[strings.Index(memoryCols, "(with"):], "1", 1)+`, case when m.model = $3 then m.vector end from basehive.memories m
		where person = any($1) and replaced_at is null and (expires_at is null or expires_at > now()) and ($2 = '' or agent = $2) order by created_at desc limit $4`, persons, in.Agent, s.embed.cfg.Load().id(), memoryMax*2)
	if err != nil {
		return out, err
	}
	all, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (*memory, error) {
		m := &memory{}
		err := r.Scan(&m.ID, &m.Person, &m.Agent, &m.Kind, &m.Topic, &m.Content, &m.SaidBy, &m.Source, &m.Importance, &m.Confirmed, &m.CreatedAt, &m.ReplacedAt, &m.ExpiresAt, &m.UsedAt, &m.UseCount, &m.Versions, &m.vector)
		m.Shared = m.Person == "team" || m.Person == "app"
		return m, err
	})
	if err != nil {
		return out, err
	}
	var rest []*memory
	for _, m := range all {
		switch {
		case m.Kind == "rule":
			out.Rules = append(out.Rules, m)
		case len(in.Kinds) == 0 || slices.Contains(in.Kinds, m.Kind):
			rest = append(rest, m)
		}
	}
	slices.SortStableFunc(out.Rules, func(a, b *memory) int { return b.Importance - a.Importance })
	out.Rules = out.Rules[:min(len(out.Rules), 30)]
	out.Memories = rank(rest, in.Query, question, time.Now())
	out.Memories = out.Memories[:min(len(out.Memories), in.Limit)]
	if use && len(out.Rules)+len(out.Memories) > 0 {
		var ids []string
		for _, m := range append(slices.Clone(out.Rules), out.Memories...) {
			ids = append(ids, m.ID)
		}
		if _, err := s.db.Sys.Exec(ctx, "update basehive.memories set used_at = now(), use_count = use_count + 1 where id::text = any($1)", ids); err != nil {
			return out, err
		}
	}
	return out, nil
}

// rank orders memories by words and by meaning, merges both by rank and then weighs importance, age and who said it.
// Without a question the most important and newest come first.
func rank(ms []*memory, query string, question []byte, now time.Time) []*memory {
	q := wordsOf(query)
	score := map[*memory]float64{}
	if len(q) == 0 && question == nil {
		for _, m := range ms {
			score[m] = 1
		}
	}
	add := func(l []*memory, of map[*memory]float64) {
		slices.SortStableFunc(l, func(a, b *memory) int { return cmp.Compare(of[b], of[a]) })
		for i, m := range l[:min(len(l), 40)] {
			score[m] += 1 / float64(60+i+1)
		}
	}
	if len(q) > 0 {
		in := map[string]int{} // how many memories have the word: rare words say more
		for _, m := range ms {
			m.words = wordsOf(m.Topic + " " + m.Content)
			for _, w := range q {
				if hasWord(m.words, w) {
					in[w]++
				}
			}
		}
		of, hit := map[*memory]float64{}, []*memory{}
		for _, m := range ms {
			for _, w := range q {
				if in[w] > 0 && hasWord(m.words, w) {
					of[m] += math.Log(1 + float64(len(ms))/float64(in[w]))
				}
			}
			if of[m] > 0 {
				of[m] /= math.Sqrt(float64(len(m.words)) + 8)
				hit = append(hit, m)
			}
		}
		add(hit, of)
	}
	if question != nil {
		of, hit, best := map[*memory]float64{}, []*memory{}, 0.0
		for _, m := range ms {
			if of[m] = cosine(question, m.vector); of[m] > 0 {
				best = max(best, of[m])
				hit = append(hit, m)
			}
		}
		// The nearest ones are always found, also if nothing fits: those far behind the best are left out
		add(slices.DeleteFunc(hit, func(m *memory) bool { return of[m] < best-0.2 }), of)
	}
	out := []*memory{}
	for _, m := range ms {
		x := score[m]
		if x == 0 {
			continue
		}
		x *= 1 + 0.1*float64(m.Importance-3)
		if m.SaidBy != "person" && !m.Confirmed {
			x *= 0.9
		}
		age := now.Sub(m.CreatedAt).Hours() / 24
		if m.Kind == "event" { // what happened gets less important, what is true does not
			x *= 0.5 + 0.5*math.Exp2(-age/60)
		} else {
			x *= 0.9 + 0.1*math.Exp2(-age/180)
		}
		m.Score = math.Round(x*1e5) / 1e5
		out = append(out, m)
	}
	slices.SortStableFunc(out, func(a, b *memory) int { return cmp.Compare(b.Score, a.Score) })
	return out
}

// hasWord: words of four letters and more also meet those with one or two letters more or less at the end.
func hasWord(sorted []string, w string) bool {
	i, ok := slices.BinarySearch(sorted, w)
	if ok || len(w) >= 4 && i < len(sorted) && strings.HasPrefix(sorted[i], w) {
		return true
	}
	for n := len(w) - 1; n >= max(4, len(w)-2); n-- {
		if _, ok := slices.BinarySearch(sorted, w[:n]); ok {
			return true
		}
	}
	return false
}

// memories gives vectors to memories that have none from the current model.
func (k *embedder) memories(ctx context.Context, c *aiConfig) (int, error) {
	rows, err := k.s.db.Sys.Query(ctx, "select id::text, btrim(topic || E'\\n' || content) from basehive.memories where replaced_at is null and model is distinct from $1 order by created_at desc limit $2", c.id(), aiMaxBatch)
	if err != nil {
		return 0, err
	}
	var ids []string
	work, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (*embedRow, error) {
		var id, text string
		err := r.Scan(&id, &text)
		ids = append(ids, id)
		return &embedRow{text: &text}, err
	})
	if err != nil || len(work) == 0 {
		return 0, err
	}
	if err := k.fill(ctx, c, work); err != nil {
		return 0, err
	}
	vectors := make([][]byte, len(work))
	for i, x := range work {
		if x.vector != nil { // a refused text stays without a vector and is found by its words
			vectors[i] = packVector(x.vector)
		}
	}
	_, err = k.s.db.Sys.Exec(ctx, "update basehive.memories m set vector = x.v, model = $3 from unnest($1::text[], $2::bytea[]) x(id, v) where m.id = x.id::uuid", ids, vectors, c.id())
	return len(work), err
}

// ---- the three functions for apps ----

// memoryFunction: signed-in users reach their own memory if the project allows it; the secret key speaks for one user ("user") or for the app itself.
func (s *Server) memoryFunction(w http.ResponseWriter, r *http.Request, id Identity) (any, error) {
	in, err := body[struct {
		memoryIn
		Query string   `json:"query"`
		Limit int      `json:"limit"`
		Kinds []string `json:"kinds"`
		ID    string   `json:"id"`
		All   bool     `json:"all"`
	}](w, r, 64<<10)
	if err != nil {
		return nil, err
	}
	person, persons := "app", []string{"app"}
	switch {
	case id.Role == "anon":
		return nil, errSignIn
	case id.Role == "authenticated":
		if !s.embed.cfg.Load().AppMemory {
			return nil, &httpError{403, "memory_off", "The memory for users of the app is turned off. Turn it on in Project settings > AI or call it from your server with the secret key."}
		}
		person = "user:" + id.Sub
		persons = []string{person}
	case in.User != "":
		if !isUUID(in.User) {
			return nil, &httpError{400, "bad_user", "user must be a user id"}
		}
		var there bool
		if err := s.db.Sys.QueryRow(r.Context(), "select exists (select from auth.users where id = $1)", in.User).Scan(&there); err != nil || !there {
			return nil, cmp.Or[error](err, &httpError{404, "user_not_found", "There is no such user"})
		}
		person = "user:" + strings.ToLower(in.User)
		persons = []string{person, "app"}
	}
	switch r.PathValue("name") {
	case "remember":
		if in.SaidBy != "person" && in.SaidBy != "document" {
			in.SaidBy = "agent"
		}
		return s.remember(r.Context(), person, cmp.Or(strings.TrimSpace(in.Agent), "app"), in.memoryIn)
	case "recall":
		out, err := s.recall(r.Context(), persons, recallIn{Query: in.Query, Limit: in.Limit, Kinds: in.Kinds, Agent: in.Agent}, true)
		out.Note = noteFor(id, out.Note)
		return out, err
	}
	return s.forgetIn(r.Context(), person, in.ID, in.All)
}

func (s *Server) forgetIn(ctx context.Context, person, id string, all bool) (any, error) {
	if !all && !isUUID(id) {
		return nil, &httpError{400, "id_required", "Give the id of a memory, or all: true"}
	}
	n, err := s.forget(ctx, "m.person = $1 and ($3 or m.id::text = $2)", person, strings.ToLower(id), all)
	if err == nil && n == 0 && !all {
		err = errNotFound
	}
	return map[string]int64{"deleted": n}, err
}

// ---- management API: own memory ----

func (s *Server) listMemory(ctx context.Context, where string, limit int, args ...any) ([]*memory, error) {
	rows, err := s.db.Sys.Query(ctx, "select "+memoryCols+" from basehive.memories m where "+where+" order by m.created_at desc, m.id limit "+strconv.Itoa(limit), args...)
	if err != nil {
		return nil, err
	}
	out, err := pgx.CollectRows(rows, scanMemory)
	if err != nil {
		return nil, err
	}
	return out, s.namePersons(ctx, out)
}

func (s *Server) memoryRoutes(h func(pattern, scope string, fn adminFn)) {
	one := func(ctx context.Context, where string, args ...any) (*memory, error) {
		if !isUUID(args[0].(string)) {
			return nil, errNotFound
		}
		l, err := s.listMemory(ctx, where, 1, args...)
		if err != nil || len(l) == 0 {
			return nil, cmp.Or[error](err, errNotFound)
		}
		return l[0], nil
	}
	const filter = " and ($2 = '' or strpos(lower(m.content || ' ' || m.topic), lower($2)) > 0) and ($3 = '' or m.kind = $3) and ($4 or m.replaced_at is null) and (m.expires_at is null or m.expires_at > now())"
	h("GET /memory", "memory", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		q, me := r.URL.Query(), personOf(p)
		items, err := s.listMemory(ctx, "m.person = $1"+filter, 500, me, strings.TrimSpace(q.Get("q")), q.Get("kind"), q.Get("old") == "1")
		if err != nil {
			return nil, err
		}
		var total int64
		if err := s.db.Sys.QueryRow(ctx, "select count(*) from basehive.memories where person = $1 and replaced_at is null and (expires_at is null or expires_at > now())", me).Scan(&total); err != nil {
			return nil, err
		}
		reviews, err := s.hub.rowsJSON(ctx, "select at, actor as by from audit where project_id = $1 and action like 'memory.review%' and ok and (detail->>'person' is null or detail->>'person' = $2) order by id desc limit 20", s.project().ID, me)
		return map[string]any{"items": items, "total": total, "reviews": reviews}, err
	})
	h("POST /memory", "memory", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		in, err := body[memoryIn](w, r, 64<<10)
		if err != nil {
			return nil, err
		}
		agent := ""
		if p.Kind == "agent" {
			agent = strings.TrimPrefix(p.Name, "agent: ")
			if in.SaidBy != "person" && in.SaidBy != "document" {
				in.SaidBy = "agent"
			}
		} else {
			in.SaidBy = "person"
		}
		return s.remember(ctx, personOf(p), agent, in)
	})
	h("PATCH /memory/{id}", "memory", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		in, err := body[memoryIn](w, r, 64<<10)
		if err != nil {
			return nil, err
		}
		m, err := one(ctx, "m.id::text = $1 and m.person = $2", r.PathValue("id"), personOf(p))
		if err != nil {
			return nil, err
		}
		if p.Kind == "agent" {
			return nil, &httpError{403, "person_only", "Only a person can correct a memory. Use remember with the same topic instead."}
		}
		err = s.correct(ctx, m, in, false)
		s.embed.poke()
		return map[string]bool{"ok": err == nil}, err
	})
	h("DELETE /memory/{id}", "memory", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		return s.forgetIn(ctx, personOf(p), r.PathValue("id"), false)
	})
	h("POST /memory/forget", "memory", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		in, err := body[struct{ All bool }](w, r, 1<<10)
		if err != nil {
			return nil, err
		}
		if p.Kind == "agent" {
			return nil, &httpError{403, "person_only", "Only a person can delete the whole memory"}
		}
		out, err := s.forgetIn(ctx, personOf(p), "", in.All)
		s.audit(ctx, p.Name, "memory.forget_all", "", nil, err)
		return out, err
	})
	h("POST /memory/recall", "memory", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		in, err := body[recallIn](w, r, 64<<10)
		if err != nil {
			return nil, err
		}
		return s.recall(ctx, []string{personOf(p), "team"}, in, p.Kind == "agent")
	})
	s.reviewRoutes(h, one, filter)
}

// namePersons adds readable names.
func (s *Server) namePersons(ctx context.Context, ms []*memory) error {
	var keys []string
	for _, m := range ms {
		keys = append(keys, m.Person)
	}
	names, err := s.personNames(ctx, keys)
	for _, m := range ms {
		m.PersonName = names[m.Person]
	}
	return err
}

func (s *Server) personNames(ctx context.Context, persons []string) (map[string]string, error) {
	out := map[string]string{"root": "admin", "team": "", "app": ""} // the panel has its own words for the shared ones
	var members, users []string
	for _, p := range persons {
		kind, id, _ := strings.Cut(p, ":")
		if _, ok := out[p]; ok || id == "" {
			continue
		}
		out[p] = id
		if kind == "member" {
			members = append(members, id)
		} else {
			users = append(users, id)
		}
	}
	for _, x := range []struct {
		kind, q string
		ids     []string
		db      interface {
			Query(context.Context, string, ...any) (pgx.Rows, error)
		}
	}{{"member:", "select id::text, name from members where id::text = any($1)", members, s.hub.db}, {"user:", "select id::text, coalesce(nullif(email, ''), nullif(phone, ''), id::text) from auth.users where id::text = any($1)", users, s.db.Sys}} {
		if len(x.ids) == 0 {
			continue
		}
		rows, err := x.db.Query(ctx, x.q, x.ids)
		if err != nil {
			return out, err
		}
		var id, name string
		if _, err := pgx.ForEachRow(rows, []any{&id, &name}, func() error { out[x.kind+id] = name; return nil }); err != nil {
			return out, err
		}
	}
	return out, nil
}
