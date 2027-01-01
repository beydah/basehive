package app

import (
	"context"
	"crypto/subtle"
	"errors"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"golang.org/x/crypto/bcrypt"
)

// Permissions of a project. A person is owner, developer or viewer in a project; an agent key can do only what it was granted.
var allScopes = []string{"read", "data", "schema", "users", "keys", "storage", "settings", "backup", "memory"}

var roleScopes = map[string][]string{
	"owner":     allScopes,
	"developer": {"read", "data", "schema", "users", "keys", "storage", "backup", "memory"},
	"viewer":    {"read", "memory"},
}

// memory_review (seeing what the agents of others remember) is switched on for a person by an administrator. It is in no role and never given to an agent.

// Permissions above projects: projects (create, delete), server (access), members (team). The last two are never given to agents.
var globalScopes = []string{"projects", "server", "members"}

type principal struct {
	Name     string            `json:"name"`
	Kind     string            `json:"kind"` // root | member | agent
	Admin    bool              `json:"admin"`
	Scopes   []string          `json:"scopes"`
	MemberID string            `json:"-"`
	Email    string            `json:"email,omitempty"`
	projects map[string]string // project id -> role (members only)
	project  string            // an agent key bound to this project only
	hash     []byte
	exp      *time.Time // expiry of the agent key
	review   bool       // may see the memory of others
}

func (p *principal) can(scope string) bool { return scope == "" || slices.Contains(p.Scopes, scope) }

// in returns a copy that carries the permissions for the project; nil without access.
func (p *principal) in(id string) *principal {
	q := *p
	switch {
	case p.Admin:
		q.Scopes = allScopes
	case p.Kind == "agent":
		if p.project != "" && p.project != id {
			return nil
		}
		q.Scopes = slices.DeleteFunc(slices.Clone(p.Scopes), func(s string) bool { return slices.Contains(globalScopes, s) })
	default:
		q.Scopes = roleScopes[p.projects[id]]
		if q.Scopes == nil {
			return nil
		}
	}
	if p.review {
		q.Scopes = append(slices.Clone(q.Scopes), "memory_review")
	}
	return &q
}

type agentKey struct {
	id, name, project, member string
	scopes                    []string
	exp                       *time.Time
}

type agentRing struct {
	loading sync.Mutex
	mu      sync.RWMutex
	m       map[[32]byte]*agentKey
	used    map[string]time.Time
}

func (a *agentRing) loadFrom(db *pgxpool.Pool) func(context.Context) error {
	return func(ctx context.Context) error {
		a.loading.Lock()
		defer a.loading.Unlock()
		ctx, stop := settled(ctx)
		defer stop()
		rows, err := db.Query(ctx, "select hash, id::text, name, coalesce(project_id::text, ''), coalesce(member_id::text, ''), scopes, expires_at from agent_keys where revoked_at is null")
		if err != nil {
			return err
		}
		defer rows.Close()
		m := map[[32]byte]*agentKey{}
		for rows.Next() {
			var h []byte
			k := &agentKey{}
			if err := rows.Scan(&h, &k.id, &k.name, &k.project, &k.member, &k.scopes, &k.exp); err != nil {
				return err
			}
			m[[32]byte(h)] = k
		}
		if err := rows.Err(); err != nil {
			return err
		}
		a.mu.Lock()
		a.m = m
		a.mu.Unlock()
		return nil
	}
}

func (a *agentRing) find(tok string) *agentKey {
	if len(tok) > 100 {
		return nil
	}
	h := [32]byte(hashToken(tok))
	a.mu.Lock()
	defer a.mu.Unlock()
	k := a.m[h]
	if k == nil || k.exp != nil && time.Now().After(*k.exp) {
		return nil
	}
	if a.used == nil {
		a.used = map[string]time.Time{}
	}
	a.used[k.id] = time.Now()
	return k
}

func (a *agentRing) flush(ctx context.Context, db *pgxpool.Pool) {
	a.mu.Lock()
	u := a.used
	a.used = nil
	a.mu.Unlock()
	for id, t := range u {
		db.Exec(ctx, "update agent_keys set last_used_at = $2 where id = $1", id, t)
	}
}

const sessionTTL = 12 * time.Hour

func (h *Hub) cookieName(r *http.Request) string {
	if https(r) {
		return "__Host-basehive"
	}
	return "basehive"
}

func https(r *http.Request) bool {
	return r.TLS != nil || r.Header.Get("X-Forwarded-Proto") == "https"
}

// sameOrigin: a browser request may only come from our own address.
func sameOrigin(r *http.Request) bool {
	if f := r.Header.Get("Sec-Fetch-Site"); f != "" && f != "same-origin" && f != "none" {
		return false
	}
	o := r.Header.Get("Origin")
	if o == "" {
		return true
	}
	u, err := url.Parse(o)
	return err == nil && u.Host == r.Host
}

var errOrigin = &httpError{403, "bad_origin", "This request comes from another site"}

func (h *Hub) login(w http.ResponseWriter, r *http.Request) {
	if !sameOrigin(r) {
		adminFail(w, errOrigin)
		return
	}
	var in struct {
		User, Password, Code string
		Token                bool // for agents and scripts: return a token instead of a cookie
	}
	if readJSON(w, r, 8<<10, &in) != nil {
		adminFail(w, &httpError{400, "bad_json", "Could not read the request"})
		return
	}
	in.User = strings.TrimSpace(in.User)
	// The root account must not be locked out from outside, so its attempts count for each address. They have a count of their own:
	// that of the address starts again when a team member signs in from there.
	ipKey, userKey := "ip:"+visitorKey(r.Context()), "u:"+strings.ToLower(clipText(in.User, 200))
	if strings.EqualFold(in.User, h.cfg.RootUser) {
		userKey = "root " + ipKey
	}
	keys := []string{ipKey, userKey}
	member, name, err := h.checkLogin(r.Context(), in.User, in.Password, keys...)
	if err != nil {
		var he *httpError
		if !errors.As(err, &he) {
			adminFail(w, err)
			return
		}
		if he.status == 429 {
			w.Header().Set("Retry-After", strconv.Itoa(int(h.blocked(keys).Seconds())+1))
			adminFail(w, err)
			return
		}
		h.auditAs(r.Context(), nil, "unknown", "auth.login_failed", "", nil, err)
		adminFail(w, err)
		return
	}
	// The right password alone is not an attempt; wrong codes are counted for the account and the address
	codeKey := "2fa:" + member
	if err := h.tryCode(r.Context(), codeKey, member, in.Code, true); err != nil {
		if errors.Is(err, errWrongTOTP) {
			h.limAdmin.Hit(ipKey)
			h.auditAs(r.Context(), nil, name, "auth.login_failed", "second factor", nil, err)
		}
		adminFail(w, err)
		return
	}
	h.limAdmin.Reset(codeKey)
	h.limAdmin.Reset(ipKey)
	h.limAdmin.Reset(userKey)
	h.startSession(w, r, member, name, in.Token)
}

// blocked tells how long the longest of these limits still lasts.
func (h *Hub) blocked(keys []string) (d time.Duration) {
	for _, k := range keys {
		d = max(d, h.limAdmin.Blocked(k))
	}
	return d
}

// checkLogin checks the root administrator against the environment and a team member against the database. Empty member: root.
// A wrong password counts for each of the keys.
func (h *Hub) checkLogin(ctx context.Context, user, pass string, keys ...string) (member, name string, err error) {
	tooMany := func(d time.Duration) error {
		return &httpError{429, "too_many_attempts", "Too many failed attempts. Try again in " + strconv.Itoa(int(d.Minutes())+1) + " minutes."}
	}
	if d := h.blocked(keys); d > 0 {
		return "", "", tooMany(d)
	}
	bad := &httpError{401, "invalid_login", "Wrong username or password"}
	// Both sides are hashed and compared in constant time so that neither length nor content leaks
	eq := func(a, b string) int {
		return subtle.ConstantTimeCompare(derive(h.cfg.Master, "cmp:"+a), derive(h.cfg.Master, "cmp:"+b))
	}
	root := eq(user, h.cfg.RootUser)&eq(pass, h.cfg.RootPassword) == 1 && h.cfg.RootUser != "" // without a root account, two empty fields must not match
	hash := h.dummyHash
	if !root && strings.Contains(user, "@") {
		var ph *string
		var disabled bool
		err := h.db.QueryRow(ctx, "select id::text, name, password_hash, disabled from members where lower(email) = lower($1)", user).Scan(&member, &name, &ph, &disabled)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return "", "", err
		}
		if err == nil && ph != nil && !disabled {
			hash = []byte(*ph)
		} else {
			member = ""
		}
	}
	select { // the same work on every attempt: timing must not reveal whether an account exists
	case h.hashSlots <- struct{}{}:
	case <-ctx.Done():
		return "", "", ctx.Err()
	}
	// Checked again and counted while no more than two passwords are compared: many sent at the same time must not get past the limit
	wait := h.blocked(keys)
	ok := false
	if wait == 0 {
		ok = bcrypt.CompareHashAndPassword(hash, bcryptInput(pass)) == nil && member != "" || root
		if !ok {
			for _, k := range keys {
				h.limAdmin.Hit(k)
			}
		}
	}
	<-h.hashSlots
	if wait > 0 {
		return "", "", tooMany(wait)
	}
	if root {
		return "", "admin", nil
	}
	if !ok {
		time.Sleep(200 * time.Millisecond)
		return "", "", bad
	}
	return member, name, nil
}

func bcryptInput(p string) []byte { return []byte(p[:min(len(p), 72)]) }

func (h *Hub) startSession(w http.ResponseWriter, r *http.Request, member, name string, token bool) {
	tok, kind, exp := "bh_session_"+randToken(32), "panel", time.Now().Add(sessionTTL)
	if token {
		kind = "api"
	}
	if _, err := h.db.Exec(r.Context(), "insert into sessions(hash, member_id, ip, user_agent, expires_at, kind) values ($1, nullif($2, '')::uuid, $3, left($4, 300), $5, $6)",
		hashToken(tok), member, clientFrom(r.Context()).IP.String(), r.UserAgent(), exp, kind); err != nil {
		adminFail(w, err)
		return
	}
	if member != "" {
		h.db.Exec(r.Context(), "update members set last_login_at = now() where id = $1", member)
	}
	h.auditAs(r.Context(), nil, name, "auth.login", kind, nil, nil)
	w.Header().Set("Cache-Control", "no-store")
	if token {
		writeJSON(w, 200, map[string]any{"token": tok, "expires_at": exp})
		return
	}
	http.SetCookie(w, &http.Cookie{Name: h.cookieName(r), Value: tok, Path: "/", HttpOnly: true, Secure: https(r), SameSite: http.SameSiteStrictMode, MaxAge: int(sessionTTL.Seconds())})
	writeJSON(w, 200, map[string]any{"ok": true, "expires_at": exp})
}

func (h *Hub) who(r *http.Request) (*principal, error) {
	tok, cookie := bearer(r), false
	if tok == "" {
		if c, err := r.Cookie(h.cookieName(r)); err == nil {
			tok, cookie = c.Value, true
		}
	}
	unauth := &httpError{401, "unauthorized", "Sign in or use a valid agent key"}
	if strings.HasPrefix(tok, "bh_agent_") && !cookie {
		k := h.agents.find(tok)
		if k == nil {
			return nil, unauth
		}
		return &principal{Name: "agent: " + k.name, Kind: "agent", Scopes: k.scopes, project: k.project, MemberID: k.member, exp: k.exp}, nil
	}
	if !strings.HasPrefix(tok, "bh_session_") || len(tok) > 100 {
		return nil, unauth
	}
	p := &principal{hash: hashToken(tok), projects: map[string]string{}}
	var kind string
	var name, email *string
	var admin *bool
	var ids, roles []string
	err := h.db.QueryRow(r.Context(), `select s.kind, coalesce(s.member_id::text, ''), m.name, m.email, m.admin, coalesce(m.memory_review, false),
		array(select project_id::text from member_projects where member_id = s.member_id order by project_id), array(select role from member_projects where member_id = s.member_id order by project_id)
		from sessions s left join members m on m.id = s.member_id where s.hash = $1 and s.expires_at > now() and (s.member_id is null or not m.disabled)`, p.hash).
		Scan(&kind, &p.MemberID, &name, &email, &admin, &p.review, &ids, &roles)
	if errors.Is(err, pgx.ErrNoRows) || err == nil && cookie != (kind == "panel") {
		return nil, unauth
	}
	if err != nil {
		return nil, err
	}
	if cookie && r.Method != http.MethodGet && r.Method != http.MethodHead && (r.Header.Get("X-Basehive") == "" || !sameOrigin(r)) {
		return nil, &httpError{403, "bad_origin", "The request does not come from the panel"}
	}
	if p.MemberID == "" {
		p.Kind, p.Name, p.Admin, p.review = "root", "admin", true, true
	} else {
		p.Kind, p.Name, p.Email, p.Admin = "member", *name, *email, *admin
		for i := range ids {
			p.projects[ids[i]] = roles[i]
		}
	}
	if !cookie {
		p.Name += " (API)"
	}
	if p.Admin {
		p.Scopes = append(slices.Clone(allScopes), globalScopes...)
	}
	return p, nil
}

// ---- team ----

func inviteToken() (tok string, hash []byte, exp time.Time) {
	tok = randToken(32)
	return tok, hashToken(tok), time.Now().Add(72 * time.Hour)
}

func (h *Hub) inviteURL(tok string) string { return h.cfg.URL + "/#/invite/" + tok }

func labelOf(s string, max int) (string, error) {
	s = strings.TrimSpace(s)
	if s == "" || len([]rune(s)) > max {
		return "", &httpError{400, "name_required", "Enter a name (at most " + strconv.Itoa(max) + " characters)"}
	}
	return s, nil
}

type memberIn struct {
	Email, Name string
	Admin       *bool
	Disabled    *bool
	Review      *bool             `json:"memory_review"`
	Projects    map[string]string // project -> role
}

// setMemberProjects writes the projects and roles of a member; agent keys of a member in a project they lost are revoked.
func (h *Hub) setMemberProjects(ctx context.Context, tx pgx.Tx, member string, projects map[string]string) error {
	if _, err := tx.Exec(ctx, "delete from member_projects where member_id = $1", member); err != nil {
		return err
	}
	for ref, role := range projects {
		x := h.slot(ref)
		if x == nil {
			return errNoProject
		}
		if roleScopes[role] == nil {
			return &httpError{400, "unknown_role", "The role must be owner, developer or viewer"}
		}
		if _, err := tx.Exec(ctx, "insert into member_projects(member_id, project_id, role) values ($1, $2, $3)", member, x.meta.Load().ID, role); err != nil {
			return err
		}
	}
	return h.trimAgentKeys(ctx, tx, member)
}

// trimAgentKeys: agent keys of a member cannot exceed the member's own permissions; the ones that do are revoked.
func (h *Hub) trimAgentKeys(ctx context.Context, tx pgx.Tx, member string) error {
	rows, err := tx.Query(ctx, `select k.id::text, k.scopes, coalesce(mp.role, ''), m.admin, m.disabled from agent_keys k join members m on m.id = k.member_id
		left join member_projects mp on mp.member_id = k.member_id and mp.project_id = k.project_id where k.member_id = $1 and k.revoked_at is null`, member)
	if err != nil {
		return err
	}
	var drop []string
	for rows.Next() {
		var id, role string
		var scopes []string
		var admin, disabled bool
		if err := rows.Scan(&id, &scopes, &role, &admin, &disabled); err != nil {
			rows.Close()
			return err
		}
		if disabled || !admin && slices.ContainsFunc(scopes, func(s string) bool { return !slices.Contains(roleScopes[role], s) }) {
			drop = append(drop, id)
		}
	}
	if rows.Err() != nil || len(drop) == 0 {
		return rows.Err()
	}
	_, err = tx.Exec(ctx, "update agent_keys set revoked_at = now() where id::text = any($1)", drop)
	return err
}

func (h *Hub) memberRoutes(on func(pattern, scope string, fn adminFn)) {
	const sel = `select m.id, m.email, m.name, m.admin, m.disabled, m.memory_review, m.password_hash is not null as joined, m.invite_expires, m.created_at, m.last_login_at,
		(select coalesce(json_object_agg(p.ref, mp.role), '{}') from member_projects mp join projects p on p.id = mp.project_id where mp.member_id = m.id) as projects from members m`
	on("GET /members", "members", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		return h.rowsJSON(ctx, sel+" order by m.name")
	})
	on("POST /members", "members", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		in, err := body[memberIn](w, r, 64<<10)
		if err != nil {
			return nil, err
		}
		email, ae := cleanEmail(in.Email)
		if ae != nil {
			return nil, &httpError{400, "bad_email", "Enter a valid email address"}
		}
		name, err := labelOf(in.Name, 80)
		if err != nil {
			return nil, err
		}
		tok, hash, exp := inviteToken()
		var id string
		err = pgx.BeginFunc(ctx, h.db, func(tx pgx.Tx) error {
			if err := tx.QueryRow(ctx, "insert into members(email, name, admin, invite_hash, invite_expires) values ($1, $2, $3, $4, $5) returning id::text", email, name, in.Admin != nil && *in.Admin, hash, exp).Scan(&id); err != nil {
				return err
			}
			return h.setMemberProjects(ctx, tx, id, in.Projects)
		})
		if isUnique(err) {
			err = &httpError{409, "email_exists", "This email is already on the team"}
		}
		h.auditAs(ctx, nil, p.Name, "member.add", email, map[string]any{"admin": in.Admin != nil && *in.Admin, "projects": in.Projects}, err)
		if err != nil {
			return nil, err
		}
		return map[string]any{"id": id, "invite_url": h.inviteURL(tok), "expires_at": exp}, nil
	})
	on("PATCH /members/{id}", "members", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		id := r.PathValue("id")
		if !isUUID(id) {
			return nil, errNotFound
		}
		in, err := body[memberIn](w, r, 64<<10)
		if err != nil {
			return nil, err
		}
		if id == p.MemberID && (in.Admin != nil && !*in.Admin || in.Disabled != nil && *in.Disabled) {
			return nil, &httpError{409, "self_lockout", "You cannot remove your own administrator role or block yourself"}
		}
		var email string
		err = pgx.BeginFunc(ctx, h.db, func(tx pgx.Tx) error {
			if err := tx.QueryRow(ctx, "update members set name = coalesce(nullif($2, ''), name), admin = coalesce($3, admin), disabled = coalesce($4, disabled), memory_review = coalesce($5, memory_review) where id = $1 returning email", id, clipText(strings.TrimSpace(in.Name), 80), in.Admin, in.Disabled, in.Review).Scan(&email); err != nil {
				return err
			}
			if in.Disabled != nil && *in.Disabled {
				if _, err := tx.Exec(ctx, "delete from sessions where member_id = $1", id); err != nil {
					return err
				}
			}
			if in.Projects != nil {
				return h.setMemberProjects(ctx, tx, id, in.Projects)
			}
			return h.trimAgentKeys(ctx, tx, id)
		})
		h.auditAs(ctx, nil, p.Name, "member.update", email, in, err)
		return map[string]bool{"ok": err == nil}, errors.Join(err, h.agents.loadFrom(h.db)(ctx))
	})
	on("DELETE /members/{id}", "members", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		id := r.PathValue("id")
		if !isUUID(id) {
			return nil, errNotFound
		}
		if id == p.MemberID {
			return nil, &httpError{409, "self_lockout", "You cannot remove yourself"}
		}
		var email string
		err := h.db.QueryRow(ctx, "delete from members where id = $1 returning email", id).Scan(&email)
		h.auditAs(ctx, nil, p.Name, "member.remove", email, nil, err)
		return map[string]bool{"ok": err == nil}, errors.Join(err, h.agents.loadFrom(h.db)(ctx))
	})
	on("POST /members/{id}/invite", "members", func(ctx context.Context, p *principal, r *http.Request, w http.ResponseWriter) (any, error) {
		if !isUUID(r.PathValue("id")) {
			return nil, errNotFound
		}
		tok, hash, exp := inviteToken()
		var email string
		err := h.db.QueryRow(ctx, "update members set invite_hash = $2, invite_expires = $3 where id = $1 returning email", r.PathValue("id"), hash, exp).Scan(&email)
		h.auditAs(ctx, nil, p.Name, "member.invite", email, nil, err)
		if err != nil {
			return nil, err
		}
		return map[string]any{"invite_url": h.inviteURL(tok), "expires_at": exp}, nil
	})
}

// memberPassword checks a new password and returns what is stored of it.
func (h *Hub) memberPassword(p string) (string, error) {
	if len([]rune(p)) < 12 || len(p) > 72 {
		return "", &httpError{400, "weak_password", "The password must have at least 12 characters"}
	}
	h.hashSlots <- struct{}{}
	defer func() { <-h.hashSlots }()
	b, err := bcrypt.GenerateFromPassword([]byte(p), 11)
	return string(b), err
}

// acceptInvite handles an invitation link: without a password it only tells whom it belongs to, with one it stores it and signs in.
func (h *Hub) acceptInvite(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	k := limitKey(clientFrom(r.Context()).IP)
	if !sameOrigin(r) {
		adminFail(w, errOrigin)
		return
	}
	if h.limInvite.Blocked(k) > 0 {
		adminFail(w, &httpError{429, "too_many_attempts", "Too many attempts. Try again later."})
		return
	}
	var in struct{ Token, Password string }
	if readJSON(w, r, 8<<10, &in) != nil || len(in.Token) > 100 {
		adminFail(w, &httpError{400, "bad_json", "Could not read the request"})
		return
	}
	var id, name, email string
	err := h.db.QueryRow(r.Context(), "select id::text, name, email from members where invite_hash = $1 and invite_expires > now() and not disabled", hashToken(in.Token)).Scan(&id, &name, &email)
	if err != nil {
		h.limInvite.Hit(k)
		if errors.Is(err, pgx.ErrNoRows) {
			err = &httpError{404, "invite_invalid", "The invitation link is not valid or has expired. Ask an administrator for a new one."}
		}
		adminFail(w, err)
		return
	}
	if in.Password == "" {
		writeJSON(w, 200, map[string]string{"name": name, "email": email})
		return
	}
	ph, err := h.memberPassword(in.Password)
	if err != nil {
		adminFail(w, err)
		return
	}
	err = pgx.BeginFunc(r.Context(), h.db, func(tx pgx.Tx) error {
		t, err := tx.Exec(r.Context(), "update members set password_hash = $2, invite_hash = null, invite_expires = null where id = $1 and invite_hash = $3", id, ph, hashToken(in.Token))
		if err == nil && t.RowsAffected() == 0 { // the same invitation was used twice at the same moment
			err = &httpError{404, "invite_invalid", "This invitation link has already been used"}
		}
		if err == nil {
			_, err = tx.Exec(r.Context(), "delete from sessions where member_id = $1", id)
		}
		return err
	})
	h.auditAs(r.Context(), nil, name, "member.password", email, nil, err)
	if err != nil {
		adminFail(w, err)
		return
	}
	if on, err := h.secondFactorOn(r.Context(), id); err != nil || on { // a new password does not replace the second step
		if err != nil {
			adminFail(w, err)
			return
		}
		writeJSON(w, 200, map[string]bool{"sign_in": true})
		return
	}
	h.startSession(w, r, id, name, false)
}
