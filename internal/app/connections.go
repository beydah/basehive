package app

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
)

// Connected apps: BaseHive writes its address and keys into the environment variables of an app on Vercel, Netlify, Coolify
// or Dokploy, and builds the app again if that is wanted. Every connection has keys of its own, so that ending one does not
// touch the others. The keys and the access token are kept encrypted: both are needed when the address changes.

type connectionNames struct {
	URL         []string `json:"url"`
	Publishable []string `json:"publishable"`
	Secret      []string `json:"secret"` // empty: the app gets no secret key
}

func (n connectionNames) all() []string { return slices.Concat(n.URL, n.Publishable, n.Secret) }

type connectionSettings struct {
	URL       string          `json:"url"` // address of the platform (Coolify, Dokploy)
	Names     connectionNames `json:"names"`
	Deploy    bool            `json:"deploy"`
	Address   string          `json:"address"` // address of the project at the last transfer
	PublicKey string          `json:"publishable_key,omitempty"`
	SecretKey string          `json:"secret_key,omitempty"`
	Retired   []string        `json:"retired,omitempty"` // replaced keys that work for one more day
}

type connectionSecret struct{ Token, Publishable, Secret string }

type connection struct {
	ID       string
	Project  string
	Provider string
	Target   string
	Name     string
	connectionSettings
	connectionSecret
}

var (
	varName = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,99}$`)
	// Build tools copy variables with these names into the code that every visitor downloads
	varPublic = regexp.MustCompile(`(?i)^(NEXT_PUBLIC|VITE|NUXT_PUBLIC|PUBLIC|REACT_APP|EXPO_PUBLIC|GATSBY|VUE_APP)_`)
)

func (n connectionNames) check() error {
	bad := func(m string) error { return &httpError{400, "bad_names", m} }
	if len(n.URL) == 0 || len(n.Publishable) == 0 && len(n.Secret) == 0 {
		return bad("The app needs the address and at least one key")
	}
	l := n.all()
	if len(l) > 20 {
		return bad("Those are too many variables")
	}
	for i, x := range l {
		if !varName.MatchString(x) {
			return bad("This is not a valid name for a variable: " + clipText(x, 60))
		}
		if slices.Contains(l[:i], x) {
			return bad("This name is used twice: " + x)
		}
	}
	for _, x := range n.Secret {
		if varPublic.MatchString(x) {
			return bad("A variable with this name ends up in the browser of every visitor, so it must not hold the secret key: " + x)
		}
	}
	return nil
}

// ownService tells the service BaseHive itself runs in, as far as it is known: nobody means that one.
func (h *Hub) ownService(ctx context.Context, provider string) func(app string) bool {
	var ids []string
	if provider == "coolify" {
		ids = append(ids, suggestedInstaller()["target"])
	}
	if u, err := h.loadUpdates(ctx); err == nil && u.Kind == provider {
		ids = append(ids, u.Target)
	}
	return func(app string) bool {
		_, id, _ := strings.Cut(app, "/")
		return id != "" && slices.Contains(ids, id)
	}
}

// serverVars are names that only a BaseHive server has among its variables.
var serverVars = []string{"BASEHIVE_ROOT_USER", "BASEHIVE_ROOT_PASSWORD", "BASEHIVE_ACCESS_RESET"}

func (c *connection) vars() []envVar {
	out := []envVar{}
	for _, x := range c.Names.URL {
		out = append(out, envVar{x, c.Address, false})
	}
	for _, x := range c.Names.Publishable {
		out = append(out, envVar{x, c.Publishable, false})
	}
	for _, x := range c.Names.Secret {
		out = append(out, envVar{x, c.Secret, true})
	}
	return out
}

// saveConnection stores a new connection if it says who made it (by), otherwise what has changed.
func (h *Hub) saveConnection(ctx context.Context, c *connection, by string) error {
	set, _ := json.Marshal(c.connectionSettings)
	b, _ := json.Marshal(c.connectionSecret)
	sealed, err := seal(h.cfg.Secret, "connection:"+c.ID, b)
	if err != nil {
		return err
	}
	if by != "" {
		_, err = h.db.Exec(ctx, "insert into connections(id, project_id, provider, target, name, settings, secret, created_by) values ($1, $2, $3, $4, $5, $6, $7, $8)", c.ID, c.Project, c.Provider, c.Target, c.Name, set, sealed, by)
	} else { // not if the project has traded its address in the meantime: then connectionLoop takes care of it
		_, err = h.db.Exec(ctx, "update connections set settings = $3, secret = $4 where id = $1 and project_id = $2", c.ID, c.Project, set, sealed)
	}
	return err
}

// holdConnection keeps others from working on the same connection: a platform can take half a minute to answer.
func (h *Hub) holdConnection(id string) (leave func()) {
	m, _ := h.connecting.LoadOrStore(id, &sync.Mutex{})
	m.(*sync.Mutex).Lock()
	return m.(*sync.Mutex).Unlock
}

func (h *Hub) loadConnection(ctx context.Context, project, id string) (*connection, error) {
	if !isUUID(id) {
		return nil, errNotFound
	}
	c := &connection{ID: id, Project: project}
	var set, sealed []byte
	err := h.db.QueryRow(ctx, "select provider, target, name, settings, secret from connections where id = $1 and project_id = $2", id, project).Scan(&c.Provider, &c.Target, &c.Name, &set, &sealed)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, errNotFound
	}
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal(set, &c.connectionSettings); err != nil {
		return nil, err
	}
	b, err := open(h.cfg.Secret, "connection:"+id, sealed)
	if err != nil {
		return c, &httpError{409, "secret_changed", "The stored access token cannot be read, because BASEHIVE_SECRET has changed. Remove this connection and create it again."}
	}
	return c, json.Unmarshal(b, &c.connectionSecret)
}

// transfer writes the variables and builds the app again. An error means that the values did not arrive; a build that did
// not start is only shown next to the connection.
func (h *Hub) transfer(ctx context.Context, c *connection) error {
	p, err := newPlatform(c.Provider, c.URL, c.Token)
	if err == nil {
		err = p.write(ctx, c.Target, c.vars())
	}
	h.markConnection(ctx, c.ID, err)
	if err == nil {
		h.rebuild(ctx, p, c)
	}
	return err
}

func (h *Hub) rebuild(ctx context.Context, p platform, c *connection) {
	if !c.Deploy {
		return
	}
	if err := p.deploy(ctx, c.Target); err != nil {
		h.markConnection(ctx, c.ID, &platformError{0, "The values are in place, but the app was not built again. " + err.Error()})
	}
}

func (h *Hub) markConnection(ctx context.Context, id string, failure error) {
	ctx, stop := settled(ctx)
	defer stop()
	st, msg := "ok", ""
	if failure != nil {
		st, msg = "fail", clipText(publicError(failure), 500)
	}
	h.db.Exec(ctx, "update connections set status = $2, error = nullif($3, ''), synced_at = case when $2 = 'ok' then now() else synced_at end where id = $1", id, st, msg)
}

// connectionLoop brings apps up to date after the address of this server has changed, or after two projects traded theirs.
func (h *Hub) connectionLoop(ctx context.Context) {
	for wait := 30 * time.Second; ; wait = time.Hour {
		select {
		case <-ctx.Done():
			return
		case <-h.connectionWake:
		case <-time.After(wait):
		}
		rows, err := h.db.Query(ctx, "select id::text, project_id::text, coalesce(settings ->> 'address', '') from connections")
		if err != nil {
			continue
		}
		type item struct{ ID, Project, Address string }
		l, err := pgx.CollectRows(rows, pgx.RowToStructByPos[item])
		if err != nil {
			continue
		}
		for _, x := range l {
			s := h.slotByID(x.Project)
			if s == nil || s.meta.Load().Status != "active" || h.projectConfig(s.meta.Load()).URL == x.Address {
				continue // a project in the trash must not write into an app that may belong to another one by now
			}
			leave := h.holdConnection(x.ID)
			c, err := h.loadConnection(ctx, x.Project, x.ID)
			if err == nil {
				err = h.follow(ctx, s, c)
			}
			leave()
			if errors.Is(err, errNotFound) {
				continue
			}
			h.auditAs(ctx, s.meta.Load(), "scheduler", "connection.sync", c.label(), nil, err)
			if err != nil {
				slog.Warn("a connected app could not be updated", "project", s.meta.Load().Ref, "error", err)
			}
		}
	}
}

// follow sends an app the address of its project.
func (h *Hub) follow(ctx context.Context, x *slot, c *connection) error {
	if c.Address == "" {
		s, leave, err := h.enter(ctx, x)
		if err != nil {
			return err
		}
		err = s.ownKeys(ctx, c)
		leave()
		if err != nil {
			return err
		}
	}
	c.Address = h.projectConfig(x.meta.Load()).URL
	if err := h.transfer(ctx, c); err != nil {
		return err
	}
	return h.saveConnection(ctx, c, "")
}

// ownKeys is for a connection without a known address: after two projects have traded theirs, another database answers
// there, for example one restored from a backup. If it does not know the keys of the app, the app gets new ones.
func (s *Server) ownKeys(ctx context.Context, c *connection) error {
	var known int
	if err := s.db.Sys.QueryRow(ctx, "select count(*) from basehive.api_keys where hash = any($1) and revoked_at is null and (expires_at is null or expires_at > now())",
		[][]byte{hashToken(c.Publishable), hashToken(c.Secret)}).Scan(&known); err != nil {
		return err
	}
	if known >= min(len(c.Names.Publishable), 1)+min(len(c.Names.Secret), 1) {
		return nil
	}
	if err := s.makeKeys(ctx, c, "scheduler"); err != nil {
		return err
	}
	return s.hub.saveConnection(ctx, c, "") // before they are sent, so that a second try finds them
}

func (c *connection) label() string {
	if c == nil {
		return ""
	}
	return platformNames[c.Provider] + ": " + c.Name
}

// platformFail makes a failure on the other side a normal answer: it is not an error of this server.
func platformFail(err error) error {
	var pe *platformError
	if errors.As(err, &pe) {
		return &httpError{422, "platform", pe.message}
	}
	return err
}

// makeKeys creates the keys of a connection in the project.
func (s *Server) makeKeys(ctx context.Context, c *connection, by string) (err error) {
	name := clipText(c.label(), 90)
	c.Publishable, c.PublicKey, c.Secret, c.SecretKey = "", "", "", ""
	var k *Key
	if len(c.Names.Publishable) > 0 {
		if c.Publishable, k, err = s.createKey(ctx, name, "publishable", []string{}, by, nil); err != nil {
			return err
		}
		c.PublicKey = k.ID
	}
	if len(c.Names.Secret) > 0 {
		if c.Secret, k, err = s.createKey(ctx, name, "secret", []string{}, by, nil); err != nil {
			s.dropKeys(ctx, c.PublicKey)
			return err
		}
		c.SecretKey = k.ID
	}
	return nil
}

func (s *Server) dropKeys(ctx context.Context, ids ...string) {
	for _, id := range ids {
		if id != "" {
			s.revokeKey(ctx, id)
		}
	}
}

func (s *Server) connectionRoutes(h func(pattern, scope string, fn adminFn)) {
	// Connecting hands out keys and uses the account of a person, so it is nothing for an agent
	on := func(pattern string, fn adminFn) {
		h(pattern, "keys", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
			if p.Kind == "agent" {
				return nil, &httpError{403, "human_only", "Only a person can connect apps"}
			}
			return fn(ctx, p, r, w)
		})
	}
	list := func(ctx context.Context) (any, error) {
		return s.hub.rowsJSON(ctx, "select id, provider, target, name, settings - 'publishable_key' - 'secret_key' - 'retired' as settings, status, error, created_by, created_at, synced_at from connections where project_id = $1 order by created_at", s.project().ID)
	}
	on("GET /connections", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		return list(ctx)
	})
	type account struct{ Provider, URL, Token string }
	on("POST /connections/apps", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		in, err := body[account](w, r, 8<<10)
		if err != nil {
			return nil, err
		}
		x, err := newPlatform(in.Provider, in.URL, in.Token)
		if err != nil {
			return nil, err
		}
		l, err := x.apps(ctx)
		if err != nil {
			return nil, platformFail(err)
		}
		own := s.hub.ownService(ctx, in.Provider)
		l = slices.DeleteFunc(l, func(a platformApp) bool { return own(a.ID) })
		slices.SortFunc(l, func(a, b platformApp) int { return strings.Compare(strings.ToLower(a.Name), strings.ToLower(b.Name)) })
		return l, nil
	})
	on("POST /connections", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		in, err := body[struct {
			account
			Target, Name    string
			Names           connectionNames
			Deploy, Replace bool
		}](w, r, 16<<10)
		if err != nil {
			return nil, err
		}
		if err := in.Names.check(); err != nil {
			return nil, err
		}
		if len(in.Names.Secret) > 0 && (!p.can("data") || !p.can("users") || !p.can("storage")) {
			return nil, &httpError{403, "missing_scope", "Creating a secret key needs the data, users and storage permissions"}
		}
		x, err := newPlatform(in.Provider, in.URL, in.Token)
		if err != nil {
			return nil, err
		}
		name, err := labelOf(in.Name, 200)
		if err != nil {
			return nil, err
		}
		c := &connection{ID: newUUID(), Project: s.project().ID, Provider: in.Provider, Target: in.Target, Name: name}
		c.Names, c.Deploy, c.Address, c.Token = in.Names, in.Deploy, s.cfg.URL, strings.TrimSpace(in.Token)
		if in.Provider == "coolify" || in.Provider == "dokploy" {
			c.URL, _ = platformAddress(in.URL)
		}
		have, err := x.names(ctx, c.Target)
		if err != nil {
			return nil, platformFail(err)
		}
		if s.hub.ownService(ctx, c.Provider)(c.Target) || slices.ContainsFunc(have, func(n string) bool { return slices.Contains(serverVars, n) }) {
			return nil, &httpError{400, "own_server", "This is a BaseHive server and not an app. Pick the app that should use it"}
		}
		var exists bool
		if err := s.hub.db.QueryRow(ctx, "select exists (select from connections where project_id = $1 and provider = $2 and target = $3)", c.Project, c.Provider, c.Target).Scan(&exists); err != nil {
			return nil, err
		}
		if exists {
			return nil, &httpError{409, "connected", "This app is already connected to the project"}
		}
		if !in.Replace { // values somebody else entered are never overwritten without asking
			var taken []string
			for _, n := range c.Names.all() {
				if slices.Contains(have, n) {
					taken = append(taken, n)
				}
			}
			if len(taken) > 0 {
				return nil, &httpError{409, "names_taken", strings.Join(taken, ", ")}
			}
		}
		if err := s.makeKeys(ctx, c, p.Name); err != nil {
			return nil, err
		}
		err = s.hub.saveConnection(ctx, c, p.Name)
		if err == nil {
			if err = x.write(ctx, c.Target, c.vars()); err != nil { // nothing half done stays behind
				bg, stop := settled(ctx)
				if !in.Replace {
					x.remove(bg, c.Target, c.Names.all())
				}
				s.hub.db.Exec(bg, "delete from connections where id = $1", c.ID)
				stop()
			}
		}
		s.audit(ctx, p.Name, "connection.create", c.label(), map[string]any{"variables": c.Names.all()}, err)
		if err != nil {
			s.dropKeys(ctx, c.PublicKey, c.SecretKey)
			return nil, platformFail(err)
		}
		s.hub.rebuild(ctx, x, c)
		return list(ctx)
	})
	on("POST /connections/{id}/sync", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		in, err := body[struct {
			Deploy  *bool
			NewKeys bool `json:"new_keys"`
		}](w, r, 1<<10)
		if err != nil {
			return nil, err
		}
		defer s.hub.holdConnection(r.PathValue("id"))()
		c, err := s.hub.loadConnection(ctx, s.project().ID, r.PathValue("id"))
		if err != nil {
			return nil, err
		}
		if in.Deploy != nil {
			c.Deploy = *in.Deploy
		}
		if c.Address == "" && !in.NewKeys {
			if err := s.ownKeys(ctx, c); err != nil {
				return nil, err
			}
		}
		c.Address = s.cfg.URL
		before := *c
		if in.NewKeys {
			if err := s.makeKeys(ctx, c, p.Name); err != nil {
				return nil, err
			}
			c.Retired = append([]string{before.PublicKey, before.SecretKey}, before.Retired...)
			c.Retired = c.Retired[:min(len(c.Retired), 40)]
		}
		if err = s.hub.transfer(ctx, c); err != nil && in.NewKeys {
			// The app goes on with the old ones. Netlify takes one variable after the other, so the first may have changed already
			if x, err := newPlatform(c.Provider, c.URL, c.Token); err == nil {
				x.write(ctx, c.Target, before.vars())
			}
			s.dropKeys(ctx, c.PublicKey, c.SecretKey)
			s.audit(ctx, p.Name, "connection.sync", c.label(), nil, err)
			return nil, platformFail(err)
		}
		if err == nil {
			err = s.hub.saveConnection(ctx, c, "")
			if err == nil && in.NewKeys { // the version that is online now still uses them until the new build is ready
				for _, id := range []string{before.PublicKey, before.SecretKey} {
					if id != "" {
						s.db.Sys.Exec(ctx, "update basehive.api_keys set expires_at = now() + interval '1 day' where id = $1 and revoked_at is null", id)
					}
				}
				err = s.keys.load(ctx, s.db)
			}
		}
		s.audit(ctx, p.Name, "connection.sync", c.label(), map[string]any{"new_keys": in.NewKeys}, err)
		if err != nil {
			return nil, platformFail(err)
		}
		return list(ctx)
	})
	// force=1: the platform is gone or the token does not work any more; only our side is cleaned up
	on("DELETE /connections/{id}", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		defer s.hub.holdConnection(r.PathValue("id"))()
		c, err := s.hub.loadConnection(ctx, s.project().ID, r.PathValue("id"))
		force := r.URL.Query().Get("force") == "1"
		if err != nil && (c == nil || !force) {
			return nil, err
		}
		if !force {
			x, err := newPlatform(c.Provider, c.URL, c.Token)
			if err == nil {
				err = gone(x.remove(ctx, c.Target, c.Names.all()))
			}
			if err != nil {
				s.audit(ctx, p.Name, "connection.delete", c.label(), nil, err)
				return nil, platformFail(err)
			}
		}
		s.dropKeys(ctx, append(c.Retired, c.PublicKey, c.SecretKey)...)
		_, err = s.hub.db.Exec(ctx, "delete from connections where id = $1", c.ID)
		s.audit(ctx, p.Name, "connection.delete", c.label(), map[string]any{"force": force}, err)
		if err != nil {
			return nil, err
		}
		return list(ctx)
	})
}
