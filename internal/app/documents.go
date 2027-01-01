package app

import (
	"context"
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/beydah/basehive/internal/rest"
)

// Documents & search: fills and searches the tables of the template "rag". They are ordinary tables that belong to the project;
// everything here runs as the person who asks, so the policies of the project decide.

var errNoDocuments = &httpError{404, "no_documents", "The tables for documents are missing. Add the template \"Documents & search\" first."}

func (s *Server) hasDocuments() bool {
	c := s.db.Cache()
	if c == nil {
		return false
	}
	d, p := c.Table("public", "documents"), c.Table("public", "chunks")
	for _, x := range []string{"id", "title", "source", "metadata", "characters", "updated_at"} {
		if d == nil || d.Col(x) == nil {
			return false
		}
	}
	for _, x := range []string{"id", "document_id", "position", "heading", "content", "embedding"} {
		if p == nil || p.Col(x) == nil {
			return false
		}
	}
	return len(c.Overloads("public", "search_documents")) > 0
}

// as runs fn in one transaction with the role and the claims of the identity.
func (d *DB) as(ctx context.Context, id Identity, fn func(pgx.Tx) error) error {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	select {
	case d.slots <- struct{}{}:
		defer func() { <-d.slots }()
	case <-ctx.Done():
		return ctx.Err()
	}
	return pgx.BeginFunc(ctx, d.API, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "select set_config('role', $1, true), set_config('request.jwt.claims', $2, true)", id.Role, id.Claims); err != nil {
			return err
		}
		return fn(tx)
	})
}

var serviceIdentity = Identity{Role: "service_role", Claims: serviceClaims}

type documentIn struct {
	Title    string          `json:"title"`
	Text     string          `json:"text"`
	Source   string          `json:"source"`
	Metadata json.RawMessage `json:"metadata"`
}

type documentOut struct {
	ID       string `json:"id"`
	Chunks   int    `json:"chunks"`
	Reused   int    `json:"reused"`
	Replaced bool   `json:"replaced"`
}

const maxDocument = 2 << 20

// putDocument adds a document or replaces the one with the same source. Parts that did not change keep their row and with it their vector.
func (s *Server) putDocument(ctx context.Context, id Identity, in documentIn) (out documentOut, err error) {
	if !s.hasDocuments() {
		return out, errNoDocuments
	}
	if in.Title, err = labelOf(in.Title, 300); err != nil {
		return out, &httpError{400, "title_required", "Enter a title (at most 300 characters)"}
	}
	if len(in.Text) > maxDocument {
		return out, &httpError{413, "too_large", "A document can have at most 2 MB of text"}
	}
	if len(in.Source) > 2000 {
		return out, &httpError{400, "bad_source", "The source can have at most 2000 characters"}
	}
	meta := "{}"
	if len(in.Metadata) > 0 && string(in.Metadata) != "null" {
		var m map[string]any
		if json.Unmarshal(in.Metadata, &m) != nil || len(in.Metadata) > 64<<10 {
			return out, &httpError{400, "bad_metadata", "metadata must be a JSON object of at most 64 KB"}
		}
		meta = string(in.Metadata)
	}
	parts := chunkText(in.Title, in.Text)
	if len(parts) == 0 {
		return out, &httpError{400, "no_text", "The document has no text"}
	}
	out.Chunks = len(parts)
	err = s.db.as(ctx, id, func(tx pgx.Tx) error {
		if in.Source != "" {
			err := tx.QueryRow(ctx, "update public.documents set title = $2, metadata = $3::jsonb, characters = $4, updated_at = now() where source = $1 returning id::text",
				in.Source, in.Title, meta, len([]rune(in.Text))).Scan(&out.ID)
			if err != nil && err != pgx.ErrNoRows {
				return err
			}
			out.Replaced = err == nil
		}
		if out.ID == "" {
			if err := tx.QueryRow(ctx, "insert into public.documents (title, source, metadata, characters) values ($1, nullif($2, ''), $3::jsonb, $4) returning id::text",
				in.Title, in.Source, meta, len([]rune(in.Text))).Scan(&out.ID); err != nil {
				return err
			}
		}
		old := map[chunk][]int64{}
		if out.Replaced {
			rows, err := tx.Query(ctx, "select id, heading, content from public.chunks where document_id = $1 order by position", out.ID)
			if err != nil {
				return err
			}
			var n int64
			var c chunk
			if _, err := pgx.ForEachRow(rows, []any{&n, &c.Heading, &c.Content}, func() error { old[c] = append(old[c], n); return nil }); err != nil {
				return err
			}
		}
		var keep []int64
		var keepAt, newAt []int
		var heads, texts []string
		for i, c := range parts {
			if l := old[c]; len(l) > 0 {
				keep, keepAt, old[c] = append(keep, l[0]), append(keepAt, i+1), l[1:]
			} else {
				newAt, heads, texts = append(newAt, i+1), append(heads, c.Heading), append(texts, c.Content)
			}
		}
		out.Reused = len(keep)
		if out.Replaced {
			if _, err := tx.Exec(ctx, "delete from public.chunks where document_id = $1 and not id = any($2)", out.ID, keep); err != nil {
				return err
			}
			for _, q := range []string{"-k.p", "k.p"} { // (document_id, position) is unique at every step
				if _, err := tx.Exec(ctx, "update public.chunks c set position = "+q+" from unnest($1::bigint[], $2::int[]) k(id, p) where c.id = k.id", keep, keepAt); err != nil {
					return err
				}
			}
		}
		_, err := tx.Exec(ctx, "insert into public.chunks (document_id, position, heading, content) select $1, p, h, t from unnest($2::int[], $3::text[], $4::text[]) x(p, h, t)", out.ID, newAt, heads, texts)
		return err
	})
	return out, err
}

type searchIn struct {
	Query  string          `json:"query"`
	Limit  int             `json:"limit"`
	Filter json.RawMessage `json:"filter"`
	As     string          `json:"as"`
}

type searchHit struct {
	ID          int64    `json:"id"`
	DocumentID  string   `json:"document_id"`
	Title       string   `json:"title"`
	Heading     string   `json:"heading"`
	Content     string   `json:"content"`
	Source      *string  `json:"source"`
	Score       float64  `json:"score"`
	WordRank    *int     `json:"word_rank"`
	MeaningRank *int     `json:"meaning_rank"`
	Similarity  *float64 `json:"similarity"`
}

func (s *Server) searchDocuments(ctx context.Context, id Identity, in searchIn) (map[string]any, error) {
	if !s.hasDocuments() {
		return nil, errNoDocuments
	}
	in.Query = strings.TrimSpace(in.Query)
	if in.Query == "" || len(in.Query) > 8000 {
		return nil, &httpError{400, "query_required", "Enter a question (at most 8000 characters)"}
	}
	if in.Limit == 0 {
		in.Limit = 8
	}
	in.Limit = min(max(in.Limit, 1), 50)
	filter := "{}"
	if len(in.Filter) > 0 && string(in.Filter) != "null" {
		var m map[string]any
		if json.Unmarshal(in.Filter, &m) != nil {
			return nil, &httpError{400, "bad_filter", "filter must be a JSON object"}
		}
		filter = string(in.Filter)
	}
	start := time.Now()
	vector, note := s.embed.question(ctx, in.Query)
	var v *string
	if vector != nil {
		t := vectorText(vector)
		v = &t
	}
	hits := []searchHit{}
	find := func() error {
		return s.db.as(ctx, id, func(tx pgx.Tx) error {
			if v != nil { // goes on until enough rows pass the policies and the filter
				if _, err := tx.Exec(ctx, "select set_config('hnsw.iterative_scan', 'strict_order', true)"); err != nil {
					return err
				}
			}
			rows, err := tx.Query(ctx, `select id, document_id::text, title, heading, content, source, score, word_rank, meaning_rank, similarity
				from public.search_documents(query_text => $1, query_embedding => $2::text::vector, match_count => $3, filter => $4::text::jsonb)`, in.Query, v, in.Limit, filter)
			if err != nil {
				return err
			}
			hits, err = pgx.CollectRows(rows, pgx.RowToStructByPos[searchHit])
			return err
		})
	}
	err := find()
	if pgCode(err) == "22000" && v != nil { // the column holds vectors of another length than the model
		v, note = nil, err.Error()
		err = find()
	}
	if err != nil {
		return nil, err
	}
	out := map[string]any{"ms": time.Since(start).Milliseconds(), "mode": "both", "results": hits}
	if v == nil {
		out["mode"], out["note"] = "words", note
	}
	return out, nil
}

// noteFor hides from the users of an app what the provider or the database said; the owner sees it with the secret key and in the panel.
func noteFor(id Identity, note string) string {
	if note == "" || id.Role == "service_role" {
		return note
	}
	return "Searched by words only"
}

func (s *Server) documentRoutes(h func(pattern, scope string, fn adminFn)) {
	h("GET /documents", "read", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		if !s.hasDocuments() {
			return map[string]any{"installed": false, "total": 0, "documents": []any{}}, nil
		}
		var total int64
		var docs json.RawMessage
		err := s.db.Reader.QueryRow(ctx, `select (select count(*) from public.documents), (select coalesce(json_agg(x), '[]') from (
			select d.id, d.title, d.source, d.characters, d.created_at, d.updated_at, c.n as chunks, c.e as embedded from public.documents d
			cross join lateral (select count(*) n, count(embedding) e from public.chunks c where c.document_id = d.id) c
			where $1 = '' or strpos(lower(d.title || ' ' || coalesce(d.source, '')), lower($1)) > 0 order by d.updated_at desc, d.id limit 200) x)`, strings.TrimSpace(r.URL.Query().Get("q"))).Scan(&total, &docs)
		return map[string]any{"installed": true, "total": total, "documents": docs}, err
	})
	h("GET /documents/{id}", "read", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		if !s.hasDocuments() || !isUUID(r.PathValue("id")) {
			return nil, errNotFound
		}
		var doc json.RawMessage
		err := s.db.Reader.QueryRow(ctx, `select json_build_object('id', d.id, 'title', d.title, 'source', d.source, 'metadata', d.metadata, 'characters', d.characters, 'created_at', d.created_at, 'updated_at', d.updated_at,
			'chunks', (select count(*) from public.chunks c where c.document_id = d.id), 'embedded', (select count(embedding) from public.chunks c where c.document_id = d.id),
			'parts', (select coalesce(json_agg(json_build_object('id', c.id, 'position', c.position, 'heading', c.heading, 'content', c.content, 'embedded', c.embedding is not null) order by c.position), '[]') from public.chunks c where c.document_id = d.id))
			from public.documents d where d.id = $1`, r.PathValue("id")).Scan(&doc)
		return doc, err
	})
	h("POST /documents", "data", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		in, err := body[documentIn](w, r, 2*maxDocument+128<<10)
		if err != nil {
			return nil, err
		}
		out, err := s.putDocument(ctx, serviceIdentity, in)
		s.audit(ctx, p.Name, "document.add", clipText(in.Title, 200), map[string]any{"parts": out.Chunks, "replaced": out.Replaced}, err)
		return out, err
	})
	h("DELETE /documents/{id}", "data", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		if !s.hasDocuments() || !isUUID(r.PathValue("id")) {
			return nil, errNotFound
		}
		var title string
		err := s.db.as(ctx, serviceIdentity, func(tx pgx.Tx) error {
			return tx.QueryRow(ctx, "delete from public.documents where id = $1 returning title", r.PathValue("id")).Scan(&title)
		})
		s.audit(ctx, p.Name, "document.remove", title, nil, err)
		return map[string]bool{"ok": err == nil}, err
	})
	h("POST /documents/search", "read", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		in, err := body[searchIn](w, r, 64<<10)
		if err != nil {
			return nil, err
		}
		id := serviceIdentity
		if in.As != "" {
			if id, err = s.impersonate(ctx, in.As); err != nil {
				return nil, err
			}
		}
		return s.searchDocuments(ctx, id, in)
	})
}

// ---- functions.invoke of supabase-js: search, add-document, remember, recall, forget ----

func (s *Server) functionHandler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	id, e := s.requestIdentity(r)
	if e != nil {
		restErr(w, e)
		return
	}
	out, err := s.invoke(w, r, id)
	if err != nil {
		if pgCode(err) != "" {
			restErr(w, dbError(err, id.Role == "anon"))
			return
		}
		adminFail(w, err)
		return
	}
	writeJSON(w, 200, out)
}

var errSignIn = &httpError{401, "sign_in", "Sign in first"}

func (s *Server) invoke(w http.ResponseWriter, r *http.Request, id Identity) (any, error) {
	// One counter per person, or per address for visitors: questions cost money at the provider
	k := "user " + id.Sub
	if id.Role == "anon" {
		k = limitKey(clientFrom(r.Context()).IP)
	}
	if id.Role != "service_role" {
		d := s.limAI.Blocked(k)
		s.limAI.Hit(k)
		if d > 0 {
			w.Header().Set("Retry-After", strconv.Itoa(int(d.Seconds())+1))
			return nil, &httpError{429, "too_many_requests", "Too many requests. Try again in a minute."}
		}
	}
	ctx := r.Context()
	switch r.PathValue("name") {
	case "search":
		in, err := body[searchIn](w, r, 64<<10)
		if err != nil {
			return nil, err
		}
		if id.Role == "anon" && s.hasDocuments() && !s.anonReads("chunks") { // nothing would be found: no reason to pay for the question
			return nil, errSignIn
		}
		out, err := s.searchDocuments(ctx, id, in)
		if out != nil && out["note"] != nil {
			out["note"] = noteFor(id, out["note"].(string))
		}
		return out, err
	case "add-document":
		if id.Role == "anon" {
			return nil, errSignIn
		}
		in, err := body[documentIn](w, r, 2*maxDocument+128<<10)
		if err != nil {
			return nil, err
		}
		return s.putDocument(ctx, id, in)
	case "remember", "recall", "forget":
		return s.memoryFunction(w, r, id)
	}
	return nil, &httpError{404, "function_not_found", "There are five functions: search, add-document, remember, recall, forget"}
}

// anonReads tells whether visitors can see any row of a table at all.
func (s *Server) anonReads(table string) bool {
	var ok bool
	err := s.db.Sys.QueryRow(s.ctx, `select has_table_privilege('anon', c.oid, 'select') and (not c.relrowsecurity or exists (select 1 from pg_policy p
		where p.polrelid = c.oid and p.polcmd in ('r', '*') and (p.polroles = '{0}' or 'anon'::regrole = any(p.polroles)))) from pg_class c where c.oid = to_regclass($1)`, "public."+rest.Ident(table)).Scan(&ok)
	return err == nil && ok
}
