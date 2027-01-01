package app

import (
	"context"
	"encoding/json"
	"net/http"
	"strconv"

	"github.com/jackc/pgx/v5"
)

// Message queues live in the schemas pgmq and pgmq_public (migrations/0004_ai.sql); here are only the routes of the panel.

func (s *Server) queueRoutes(h func(pattern, scope string, fn adminFn)) {
	known := func(ctx context.Context, name string) error {
		var ok bool
		if err := s.db.Sys.QueryRow(ctx, "select exists (select from pgmq.queues where queue_name = $1)", name).Scan(&ok); err != nil {
			return err
		}
		if !ok {
			return errNotFound
		}
		return nil
	}
	h("GET /queues", "read", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		l, err := s.rowsJSON(ctx, `select q.queue_name as name, q.open_to_users, q.created_at, count(m.msg_id) filter (where m.archived_at is null and m.vt <= now()) as waiting,
			count(m.msg_id) filter (where m.archived_at is null and m.vt > now()) as in_progress, count(m.archived_at) as archived,
			extract(epoch from now() - min(m.enqueued_at) filter (where m.archived_at is null))::int as oldest_s
			from pgmq.queues q left join pgmq.messages m on m.queue_name = q.queue_name group by q.queue_name order by 1`)
		return map[string]any{"queues": l}, err
	})
	h("POST /queues", "schema", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		in, err := body[struct {
			Name string `json:"name"`
			Open bool   `json:"open_to_users"`
		}](w, r, 4<<10)
		if err != nil {
			return nil, err
		}
		_, err = s.db.Sys.Exec(ctx, "insert into pgmq.queues (queue_name, open_to_users) values ($1, $2)", in.Name, in.Open)
		switch pgCode(err) {
		case "23505":
			err = &httpError{409, "exists", "There is already a queue with this name"}
		case "23514":
			err = &httpError{400, "bad_name", "Use lowercase letters, digits and underscores; the first character is a letter (at most 40)"}
		}
		s.audit(ctx, p.Name, "queue.create", clipText(in.Name, 60), map[string]bool{"open_to_users": in.Open}, err)
		return map[string]string{"name": in.Name}, err
	})
	h("PATCH /queues/{name}", "schema", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		in, err := body[struct {
			Open bool `json:"open_to_users"`
		}](w, r, 4<<10)
		if err == nil {
			err = known(ctx, r.PathValue("name"))
		}
		if err != nil {
			return nil, err
		}
		_, err = s.db.Sys.Exec(ctx, "update pgmq.queues set open_to_users = $2 where queue_name = $1", r.PathValue("name"), in.Open)
		s.audit(ctx, p.Name, "queue.update", r.PathValue("name"), map[string]bool{"open_to_users": in.Open}, err)
		return map[string]bool{"ok": err == nil}, err
	})
	h("DELETE /queues/{name}", "schema", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		if err := known(ctx, r.PathValue("name")); err != nil {
			return nil, err
		}
		_, err := s.db.Sys.Exec(ctx, "select pgmq.drop_queue($1)", r.PathValue("name"))
		s.audit(ctx, p.Name, "queue.delete", r.PathValue("name"), nil, err)
		return map[string]bool{"ok": err == nil}, err
	})
	h("GET /queues/{name}/messages", "read", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		if err := known(ctx, r.PathValue("name")); err != nil {
			return nil, err
		}
		before, _ := strconv.ParseInt(r.URL.Query().Get("before"), 10, 64)
		l, err := s.rowsJSON(ctx, `select msg_id as id, message, read_ct as read_count, enqueued_at, vt as visible_at, archived_at from pgmq.messages
			where queue_name = $1 and (archived_at is not null) = $2 and ($3 = 0 or msg_id < $3) order by msg_id desc limit 50`, r.PathValue("name"), r.URL.Query().Get("state") == "archived", before)
		return map[string]any{"messages": l}, err
	})
	h("POST /queues/{name}/messages", "data", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		in, err := body[struct {
			Message json.RawMessage `json:"message"`
			Delay   int             `json:"delay_s"`
		}](w, r, 2<<20)
		if err != nil {
			return nil, err
		}
		if len(in.Message) == 0 {
			return nil, &httpError{400, "message_required", "Enter a message"}
		}
		var id int64
		err = s.db.Sys.QueryRow(ctx, "select pgmq.send($1, $2::text::jsonb, $3)", r.PathValue("name"), string(in.Message), in.Delay).Scan(&id)
		s.audit(ctx, p.Name, "queue.send", r.PathValue("name"), nil, err)
		return map[string]int64{"id": id}, err
	})
	h("DELETE /queues/{name}/messages/{id}", "data", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
		var gone int64
		err := s.db.Sys.QueryRow(ctx, "delete from pgmq.messages where queue_name = $1 and msg_id = $2 returning msg_id", r.PathValue("name"), id).Scan(&gone)
		if err == pgx.ErrNoRows {
			return nil, errNotFound
		}
		s.audit(ctx, p.Name, "queue.message_delete", r.PathValue("name"), map[string]int64{"id": id}, err)
		return map[string]bool{"ok": err == nil}, err
	})
	h("POST /queues/{name}/purge", "data", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		var n int64
		err := s.db.Sys.QueryRow(ctx, "select pgmq.purge_queue($1)", r.PathValue("name")).Scan(&n)
		s.audit(ctx, p.Name, "queue.purge", r.PathValue("name"), map[string]int64{"messages": n}, err)
		return map[string]int64{"deleted": n}, err
	})
}
