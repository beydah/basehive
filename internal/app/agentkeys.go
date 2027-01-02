package app

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

type keyIn struct {
	Name, Kind string
	Scopes     []string
	Project    string // only for POST /agents: empty means the key works in every project
	Days       int    `json:"expires_in_days"`
}

func (in keyIn) expires() *time.Time {
	if in.Days <= 0 {
		return nil
	}
	t := time.Now().AddDate(0, 0, min(in.Days, 3650))
	return &t
}

const keyNote = "This key will not be shown again."

// createAgentKey: an empty project makes the key valid in all projects. Nobody can grant a permission they do not have.
func (h *Hub) createAgentKey(ctx context.Context, p *principal, x *slot, in keyIn) (any, error) {
	name, err := labelOf(in.Name, 100)
	if err != nil {
		return nil, err
	}
	allowed := allScopes
	if x == nil {
		allowed = append(slices.Clone(allScopes), "projects")
	}
	if len(in.Scopes) == 0 {
		return nil, &httpError{400, "scopes_required", "Pick at least one permission for the agent key: " + strings.Join(allowed, ", ")}
	}
	if l := slices.DeleteFunc(slices.Clone(in.Scopes), func(s string) bool { return slices.Contains(allowed, s) }); len(l) > 0 {
		return nil, &httpError{400, "unknown_scope", "An agent key cannot have these permissions: " + clipText(strings.Join(l, ", "), 200)}
	}
	for _, s := range in.Scopes {
		if !p.can(s) {
			return nil, &httpError{403, "missing_scope", "You cannot grant a permission you do not have: " + s}
		}
	}
	var project *string
	var meta *Project
	if x != nil {
		meta = x.meta.Load()
		project = &meta.ID
	}
	var member *string
	if p.MemberID != "" { // a key created by an agent stays within the limits of the member who owns that agent
		member = &p.MemberID
	}
	tok, hint := newKey("agent")
	k := &Key{Name: name, Kind: "agent", Hint: hint, Scopes: in.Scopes, CreatedBy: p.Name, ExpiresAt: in.expires()}
	if p.exp != nil && (k.ExpiresAt == nil || k.ExpiresAt.After(*p.exp)) { // an agent cannot create an agent key that outlives its own
		k.ExpiresAt = p.exp
	}
	err = h.db.QueryRow(ctx, "insert into agent_keys(name, hint, hash, scopes, project_id, member_id, created_by, expires_at) values ($1, $2, $3, $4, $5, $6, $7, $8) returning id::text, created_at",
		name, hint, hashToken(tok), in.Scopes, project, member, p.Name, k.ExpiresAt).Scan(&k.ID, &k.CreatedAt)
	h.auditAs(ctx, meta, p.Name, "key.create", name, map[string]any{"kind": "agent", "scopes": in.Scopes, "days": in.Days}, err)
	if err != nil {
		return nil, err
	}
	return map[string]any{"key": tok, "info": k, "note": keyNote, "mcp_url": h.mcpURL(meta)}, h.agents.loadFrom(h.db)(ctx)
}

func (h *Hub) revokeAgentKey(ctx context.Context, project, id string) (string, error) {
	if !isUUID(id) {
		return "", errNotFound
	}
	ctx, stop := settled(ctx)
	defer stop()
	var name string
	err := h.db.QueryRow(ctx, "update agent_keys set revoked_at = now() where id = $1 and revoked_at is null and ($2 = '' or project_id::text = $2) returning name", id, project).Scan(&name)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", errNotFound
	}
	if err != nil {
		return "", err
	}
	return name, h.agents.loadFrom(h.db)(ctx)
}

// keyRoutes covers the app keys of a project (stored in its database) and the agent keys limited to it (stored in the hub).
func (s *Server) keyRoutes(h func(pattern, scope string, fn adminFn)) {
	// Everybody on the team may connect their own agents, within their own permissions. All other keys need the permission "keys".
	own := func(p *principal) error {
		if p.can("keys") || p.Kind != "agent" && p.MemberID != "" {
			return nil
		}
		return &httpError{403, "missing_scope", "This action needs the \"keys\" permission"}
	}
	h("GET /keys", "", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		if err := own(p); err != nil {
			return nil, err
		}
		s.keys.flush(ctx, s.db)
		s.hub.agents.flush(ctx, s.hub.db)
		app, mine := json.RawMessage("[]"), p.MemberID
		var err error
		if p.can("keys") {
			mine = ""
			app, err = s.rowsJSON(ctx, "select id, name, kind, hint, scopes, created_by, created_at, expires_at, revoked_at, last_used_at from basehive.api_keys where kind <> 'agent' order by revoked_at is not null, created_at desc limit 300")
		}
		if err != nil {
			return nil, err
		}
		ag, err := s.hub.rowsJSON(ctx, "select id, name, 'agent' as kind, hint, scopes, created_by, created_at, expires_at, revoked_at, last_used_at from agent_keys where project_id = $1 and ($2 = '' or member_id::text = $2) order by revoked_at is not null, created_at desc limit 300", s.project().ID, mine)
		return map[string]any{"app": app, "agents": ag, "mcp_url": s.hub.mcpURL(s.project())}, err
	})
	h("POST /keys", "", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		in, err := body[keyIn](w, r, 16<<10)
		if err != nil {
			return nil, err
		}
		if err := own(p); err != nil || in.Kind != "agent" && !p.can("keys") {
			return nil, cmp.Or[error](err, &httpError{403, "missing_scope", "This action needs the \"keys\" permission"})
		}
		switch in.Kind {
		case "agent":
			return s.hub.createAgentKey(ctx, p, s.slot, in)
		case "publishable":
		case "secret":
			if !p.can("data") || !p.can("users") || !p.can("storage") {
				return nil, &httpError{403, "missing_scope", "Creating a secret key needs the data, users and storage permissions"}
			}
		default:
			return nil, &httpError{400, "unknown_kind", "The kind must be publishable, secret or agent"}
		}
		name, err := labelOf(in.Name, 100)
		if err != nil {
			return nil, err
		}
		tok, k, err := s.createKey(ctx, name, in.Kind, []string{}, p.Name, in.expires())
		s.audit(ctx, p.Name, "key.create", name, map[string]any{"kind": in.Kind, "days": in.Days}, err)
		if err != nil {
			return nil, err
		}
		return map[string]any{"key": tok, "info": k, "note": keyNote}, nil
	})
	h("DELETE /keys/{id}", "", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		id := r.PathValue("id")
		if !isUUID(id) {
			return nil, errNotFound
		}
		if err := own(p); err != nil {
			return nil, err
		}
		if !p.can("keys") {
			var mine bool
			if err := s.hub.db.QueryRow(ctx, "select exists (select from agent_keys where id = $1 and project_id = $2 and member_id::text = $3)", id, s.project().ID, p.MemberID).Scan(&mine); err != nil || !mine {
				return nil, cmp.Or[error](err, errNotFound)
			}
		}
		// Nobody can revoke a key with more permissions than their own
		var kind string
		var sc []string
		err := s.db.Sys.QueryRow(ctx, "select kind, scopes from basehive.api_keys where id = $1 and kind <> 'agent'", id).Scan(&kind, &sc)
		agent := errors.Is(err, pgx.ErrNoRows)
		if agent {
			err = s.hub.db.QueryRow(ctx, "select scopes from agent_keys where id = $1 and project_id = $2", id, s.project().ID).Scan(&sc)
		} else if kind == "secret" {
			sc = []string{"data", "users", "storage"}
		}
		if err != nil {
			return nil, err
		}
		for _, x := range sc {
			if !p.can(x) {
				return nil, &httpError{403, "missing_scope", "You cannot revoke a key that has more permissions than you"}
			}
		}
		var name string
		if agent {
			name, err = s.hub.revokeAgentKey(ctx, s.project().ID, id)
		} else {
			name, err = s.revokeKey(ctx, id)
		}
		s.audit(ctx, p.Name, "key.revoke", name, nil, err)
		return map[string]bool{"ok": err == nil}, err
	})
}
