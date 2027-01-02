package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

// Hosting platforms and how they keep environment variables. Each one can list its apps, tell which variables an app has,
// write and remove some of them, and build the app again. Nothing else of an account is read or changed.

type platformApp struct {
	ID   string `json:"id"` // what the other calls need, for example team/project
	Name string `json:"name"`
	Note string `json:"note,omitempty"`
}

type envVar struct {
	Name, Value string
	Secret      bool // must not be readable over there, if the platform can do that
}

type platform interface {
	apps(ctx context.Context) ([]platformApp, error)
	names(ctx context.Context, app string) ([]string, error)
	write(ctx context.Context, app string, vars []envVar) error
	remove(ctx context.Context, app string, names []string) error
	deploy(ctx context.Context, app string) error
}

var platformNames = map[string]string{"vercel": "Vercel", "netlify": "Netlify", "coolify": "Coolify", "dokploy": "Dokploy"}

// platformTest replaces the public addresses with one local server in tests.
var platformTest = env("PLATFORM_TEST_URL", "")

func platformURL(name, real string) string {
	if platformTest != "" {
		return platformTest + "/" + name
	}
	return real
}

// newPlatform: address only counts for the platforms people host themselves.
func newPlatform(provider, address, token string) (platform, error) {
	bad := func(m string) error { return &httpError{400, "bad_connection", m} }
	token = strings.TrimSpace(token)
	if token == "" || len(token) > 4000 || strings.ContainsAny(token, "\r\n") {
		return nil, bad("Enter the access token")
	}
	if name := platformNames[provider]; name != "" && ownKey(token) {
		return nil, bad("This is a key of BaseHive. Here belongs the one you create in " + name)
	}
	c := platformClient{name: platformNames[provider], header: "Authorization", key: "Bearer " + token}
	switch provider {
	case "vercel":
		c.base = platformURL("vercel", "https://api.vercel.com")
		return &vercel{c}, nil
	case "netlify":
		c.base = platformURL("netlify", "https://api.netlify.com") + "/api/v1"
		return &netlify{c}, nil
	case "coolify", "dokploy":
		address, err := platformAddress(address)
		if err != nil {
			return nil, err
		}
		if provider == "coolify" {
			c.base = address + "/api/v1"
			return &coolify{c}, nil
		}
		c.base, c.header, c.key = address+"/api", "x-api-key", token
		return &dokploy{c}, nil
	}
	return nil, bad("This platform is not known: " + clipText(provider, 40))
}

// ownKey: a key of this kind must never be sent to somebody else.
func ownKey(s string) bool { return strings.HasPrefix(strings.TrimSpace(s), "bh_") }

func platformAddress(s string) (string, error) {
	s = strings.TrimRight(strings.TrimSpace(s), "/")
	u, err := url.Parse(s)
	if err != nil || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || len(s) > 300 || u.Scheme != "https" && (u.Scheme != "http" || !allowPrivate) {
		return "", &httpError{400, "bad_connection", "The address must look like https://coolify.example.com"}
	}
	return s, nil
}

// ---- requests ----

type platformClient struct{ name, base, header, key string }

// The address may come from a member of a project, so the private network stays closed (see outsideDialer).
var platformHTTP = &http.Client{Timeout: 30 * time.Second, CheckRedirect: noRedirect, Transport: &http.Transport{Proxy: nil, MaxIdleConnsPerHost: 2, IdleConnTimeout: 30 * time.Second,
	TLSHandshakeTimeout: 5 * time.Second, DialContext: outsideDialer.DialContext, ForceAttemptHTTP2: true}}

type platformError struct {
	status  int
	message string
}

func (e *platformError) Error() string { return e.message }

// platformMessage finds the sentence for people in an answer, whatever the field is called.
func platformMessage(b []byte) string {
	var v map[string]any
	if json.Unmarshal(b, &v) == nil {
		for _, k := range []string{"message", "error", "msg", "error_description"} {
			switch x := v[k].(type) {
			case string:
				if x != "" {
					return clipText(x, 200)
				}
			case map[string]any:
				if m, _ := x["message"].(string); m != "" {
					return clipText(m, 200)
				}
			}
		}
	}
	return "no explanation"
}

// call sends one request; out may be nil.
func (c platformClient) call(ctx context.Context, method, path string, in, out any) error {
	var body io.Reader
	if in != nil {
		b, err := json.Marshal(in)
		if err != nil {
			return err
		}
		body = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.base+path, body)
	if err != nil {
		return &platformError{0, "The address is not valid"}
	}
	req.Header.Set(c.header, c.key)
	req.Header.Set("User-Agent", "basehive")
	req.Header.Set("Accept", "application/json")
	if in != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := platformHTTP.Do(req)
	if err != nil {
		var ue *url.Error
		if errors.As(err, &ue) {
			err = ue.Err
		}
		return &platformError{0, c.name + " cannot be reached: " + tail(err.Error(), 200)}
	}
	defer res.Body.Close()
	b, err := io.ReadAll(io.LimitReader(res.Body, 32<<20))
	if err != nil {
		return &platformError{0, "The answer of " + c.name + " broke off"}
	}
	if res.StatusCode < 200 || res.StatusCode > 299 {
		return &platformError{res.StatusCode, fmt.Sprintf("%s answered %d: %s", c.name, res.StatusCode, platformMessage(b))}
	}
	if out == nil || len(b) == 0 {
		return nil
	}
	if err := json.Unmarshal(b, out); err != nil {
		return &platformError{res.StatusCode, c.name + " sent an answer that could not be read"}
	}
	return nil
}

var platformID = regexp.MustCompile(`^[A-Za-z0-9_.-]{1,100}$`)

// splitApp takes an id of ours apart ("team/project"); both parts end up in addresses, so they are checked.
func splitApp(id string) (a, b string, err error) {
	a, b, _ = strings.Cut(id, "/")
	if !platformID.MatchString(a) || !platformID.MatchString(b) || a == ".." || b == ".." || a == "." || b == "." {
		return "", "", &httpError{400, "bad_connection", "Pick an app from the list"}
	}
	return a, b, nil
}

// ---- Vercel ----

type vercel struct{ platformClient }

// team adds the team of the app to an address; "me" stands for the personal account.
func (vercel) team(path, team string) string {
	if team == "me" {
		return path
	}
	sep := "?"
	if strings.Contains(path, "?") {
		sep = "&"
	}
	return path + sep + "teamId=" + url.QueryEscape(team)
}

func (v *vercel) apps(ctx context.Context) ([]platformApp, error) {
	var t struct {
		Teams []struct{ ID, Name string }
	}
	first := v.call(ctx, "GET", "/v2/teams?limit=50", nil, &t) // a token for one account only may not list teams
	type place struct{ id, name string }
	places := []place{{"me", ""}}
	for _, x := range t.Teams {
		places = append(places, place{x.ID, x.Name})
	}
	seen, out, worked := map[string]bool{}, []platformApp{}, false
	for i := len(places) - 1; i >= 0; i-- { // teams first: a new personal account is a team as well, and its id is the better one
		for from, page := "", 0; page < 5; page++ {
			var l struct {
				Projects []struct {
					ID, Name  string
					Framework *string
				}
				Pagination struct{ Next json.RawMessage }
			}
			err := v.call(ctx, "GET", v.team("/v10/projects?limit=100"+from, places[i].id), nil, &l)
			if err != nil {
				if first == nil {
					first = err
				}
				break
			}
			worked = true
			for _, x := range l.Projects {
				if !seen[x.ID] {
					seen[x.ID] = true
					out = append(out, platformApp{places[i].id + "/" + x.ID, x.Name, places[i].name})
				}
			}
			next := strings.Trim(string(l.Pagination.Next), `"`)
			if next == "" || next == "null" {
				break
			}
			from = "&from=" + url.QueryEscape(next)
		}
	}
	if !worked {
		return nil, first
	}
	return out, nil
}

type vercelEnv struct{ ID, Key string }

func (v *vercel) list(ctx context.Context, app string) (team, project string, l []vercelEnv, err error) {
	if team, project, err = splitApp(app); err != nil {
		return
	}
	var out struct{ Envs []vercelEnv }
	err = v.call(ctx, "GET", v.team("/v10/projects/"+project+"/env", team), nil, &out)
	return team, project, out.Envs, err
}

func (v *vercel) names(ctx context.Context, app string) ([]string, error) {
	_, _, l, err := v.list(ctx, app)
	out := []string{}
	for _, x := range l {
		out = append(out, x.Key)
	}
	return out, err
}

func (v *vercel) write(ctx context.Context, app string, vars []envVar) error {
	team, project, err := splitApp(app)
	if err != nil {
		return err
	}
	in := []map[string]any{}
	for _, x := range vars {
		kind, target := "encrypted", []string{"production", "preview", "development"}
		if x.Secret { // cannot be read again in the dashboard; Vercel does not offer that for development
			kind, target = "sensitive", []string{"production", "preview"}
		}
		in = append(in, map[string]any{"key": x.Name, "value": x.Value, "type": kind, "target": target, "comment": "Written by BaseHive"})
	}
	var out struct {
		Failed []struct {
			Error struct{ Message string }
		}
	}
	if err := v.call(ctx, "POST", v.team("/v10/projects/"+project+"/env?upsert=true", team), in, &out); err != nil {
		return err
	}
	if len(out.Failed) > 0 {
		return &platformError{400, "Vercel did not accept a variable: " + clipText(out.Failed[0].Error.Message, 200)}
	}
	return nil
}

func (v *vercel) remove(ctx context.Context, app string, names []string) error {
	team, project, l, err := v.list(ctx, app)
	if err != nil {
		return err
	}
	for _, x := range l {
		if slices.Contains(names, x.Key) && platformID.MatchString(x.ID) {
			if err := gone(v.call(ctx, "DELETE", v.team("/v9/projects/"+project+"/env/"+x.ID, team), nil, nil)); err != nil {
				return err
			}
		}
	}
	return nil
}

// deploy builds the production branch again. To deploy an old deployment once more would also bring back its old variables.
func (v *vercel) deploy(ctx context.Context, app string) error {
	team, project, err := splitApp(app)
	if err != nil {
		return err
	}
	var p struct {
		Name string
		Link *struct {
			Type, ProductionBranch        string
			RepoID, ProjectID             json.RawMessage
			RepoUUID, WorkspaceUUID, UUID string
		}
	}
	if err := v.call(ctx, "GET", v.team("/v9/projects/"+project, team), nil, &p); err != nil {
		return err
	}
	if p.Link == nil || p.Link.ProductionBranch == "" {
		return &platformError{400, "This Vercel project has no Git repository. Deploy it again yourself, so that it gets the new values."}
	}
	src := map[string]any{"type": p.Link.Type, "ref": p.Link.ProductionBranch}
	switch p.Link.Type {
	case "gitlab":
		src["projectId"] = p.Link.ProjectID
	case "bitbucket":
		src["workspaceUuid"], src["repoUuid"] = p.Link.WorkspaceUUID, p.Link.UUID
	default:
		src["repoId"] = p.Link.RepoID
	}
	return v.call(ctx, "POST", v.team("/v13/deployments?forceNew=1", team), map[string]any{"name": p.Name, "project": project, "target": "production", "gitSource": src}, nil)
}

// gone: something that is not there any more does not need to be deleted.
func gone(err error) error {
	var pe *platformError
	if errors.As(err, &pe) && pe.status == 404 {
		return nil
	}
	return err
}

// ---- Netlify ----

type netlify struct{ platformClient }

func (n *netlify) apps(ctx context.Context) ([]platformApp, error) {
	out := []platformApp{}
	for page := 1; page <= 5; page++ {
		var l []struct {
			ID, Name string
			Account  string `json:"account_slug"`
			Team     string `json:"account_name"`
		}
		if err := n.call(ctx, "GET", "/sites?filter=all&per_page=100&page="+strconv.Itoa(page), nil, &l); err != nil {
			return nil, err
		}
		for _, x := range l {
			out = append(out, platformApp{x.Account + "/" + x.ID, x.Name, x.Team})
		}
		if len(l) < 100 {
			break
		}
	}
	return out, nil
}

func (n *netlify) names(ctx context.Context, app string) ([]string, error) {
	account, site, err := splitApp(app)
	if err != nil {
		return nil, err
	}
	var l []struct{ Key string }
	if err := n.call(ctx, "GET", "/accounts/"+account+"/env?site_id="+site, nil, &l); err != nil {
		return nil, err
	}
	out := []string{}
	for _, x := range l {
		out = append(out, x.Key)
	}
	return out, nil
}

func (n *netlify) write(ctx context.Context, app string, vars []envVar) error {
	account, site, err := splitApp(app)
	if err != nil {
		return err
	}
	have, err := n.names(ctx, app)
	if err != nil {
		return err
	}
	create := []map[string]any{}
	for _, x := range vars {
		// The same form as "netlify env:set"; a secret has no value for "netlify dev" and is not offered to snippets
		v := map[string]any{"key": x.Name, "is_secret": x.Secret, "scopes": []string{"builds", "functions", "runtime", "post_processing"}, "values": []map[string]string{{"context": "all", "value": x.Value}}}
		if x.Secret {
			v["scopes"] = []string{"builds", "functions", "runtime"}
			v["values"] = []map[string]string{{"context": "production", "value": x.Value}, {"context": "deploy-preview", "value": x.Value}, {"context": "branch-deploy", "value": x.Value}}
		}
		if !slices.Contains(have, x.Name) {
			create = append(create, v)
		} else if err := n.call(ctx, "PUT", "/accounts/"+account+"/env/"+x.Name+"?site_id="+site, v, nil); err != nil {
			return err
		}
	}
	if len(create) == 0 {
		return nil
	}
	return n.call(ctx, "POST", "/accounts/"+account+"/env?site_id="+site, create, nil)
}

func (n *netlify) remove(ctx context.Context, app string, names []string) error {
	account, site, err := splitApp(app)
	if err != nil {
		return err
	}
	for _, x := range names {
		if err := gone(n.call(ctx, "DELETE", "/accounts/"+account+"/env/"+x+"?site_id="+site, nil, nil)); err != nil {
			return err
		}
	}
	return nil
}

func (n *netlify) deploy(ctx context.Context, app string) error {
	_, site, err := splitApp(app)
	if err != nil {
		return err
	}
	return n.call(ctx, "POST", "/sites/"+site+"/builds", map[string]any{}, nil)
}

// ---- Coolify ----

type coolify struct{ platformClient }

func (c *coolify) apps(ctx context.Context) ([]platformApp, error) {
	out := []platformApp{}
	for _, kind := range []string{"applications", "services"} {
		var l []struct{ UUID, Name, FQDN string }
		if err := c.call(ctx, "GET", "/"+kind, nil, &l); err != nil {
			return nil, err
		}
		for _, x := range l {
			out = append(out, platformApp{kind + "/" + x.UUID, x.Name, x.FQDN})
		}
	}
	return out, nil
}

// app checks an id of ours: kind and uuid, in the order of the address.
func (c *coolify) app(id string) (string, error) {
	kind, uuid, err := splitApp(id)
	if err == nil && kind != "applications" && kind != "services" {
		err = &httpError{400, "bad_connection", "Pick an app from the list"}
	}
	return "/" + kind + "/" + uuid, err
}

type coolifyEnv struct{ UUID, Key string }

func (c *coolify) names(ctx context.Context, app string) ([]string, error) {
	path, err := c.app(app)
	if err != nil {
		return nil, err
	}
	var l []coolifyEnv
	if err := c.call(ctx, "GET", path+"/envs", nil, &l); err != nil {
		return nil, err
	}
	out := []string{}
	for _, x := range l {
		out = append(out, x.Key)
	}
	return out, nil
}

func (c *coolify) write(ctx context.Context, app string, vars []envVar) error {
	path, err := c.app(app)
	if err != nil {
		return err
	}
	data := []map[string]any{}
	for _, x := range vars {
		data = append(data, map[string]any{"key": x.Name, "value": x.Value, "is_literal": true})
	}
	return c.call(ctx, "PATCH", path+"/envs/bulk", map[string]any{"data": data}, nil)
}

func (c *coolify) remove(ctx context.Context, app string, names []string) error {
	path, err := c.app(app)
	if err != nil {
		return err
	}
	var l []coolifyEnv
	if err := c.call(ctx, "GET", path+"/envs", nil, &l); err != nil {
		return err
	}
	for _, x := range l {
		if slices.Contains(names, x.Key) && platformID.MatchString(x.UUID) {
			if err := gone(c.call(ctx, "DELETE", path+"/envs/"+x.UUID, nil, nil)); err != nil {
				return err
			}
		}
	}
	return nil
}

func (c *coolify) deploy(ctx context.Context, app string) error {
	_, uuid, err := splitApp(app)
	if err != nil {
		return err
	}
	return c.call(ctx, "POST", "/deploy?uuid="+uuid, nil, nil)
}

// ---- Dokploy ----

type dokploy struct{ platformClient }

type dokployApps struct {
	Applications []struct {
		ID   string `json:"applicationId"`
		Name string
	}
	Compose []struct {
		ID   string `json:"composeId"`
		Name string
	}
}

func (d *dokploy) apps(ctx context.Context) ([]platformApp, error) {
	var l []struct {
		Name string
		dokployApps
		Environments []struct {
			Name string
			dokployApps
		}
	}
	if err := d.call(ctx, "GET", "/project.all", nil, &l); err != nil {
		return nil, err
	}
	out := []platformApp{}
	add := func(a dokployApps, note string) {
		for _, x := range a.Applications {
			out = append(out, platformApp{"application/" + x.ID, x.Name, note})
		}
		for _, x := range a.Compose {
			out = append(out, platformApp{"compose/" + x.ID, x.Name, note})
		}
	}
	for _, p := range l {
		add(p.dokployApps, p.Name) // before version 0.25 a project had no environments
		for _, e := range p.Environments {
			add(e.dokployApps, p.Name+" / "+e.Name)
		}
	}
	return out, nil
}

// Dokploy keeps all variables of an app in one text and replaces it as a whole. Everything that is not ours goes back unchanged.
func (d *dokploy) one(ctx context.Context, app string) (kind, id string, all map[string]json.RawMessage, text string, err error) {
	if kind, id, err = splitApp(app); err != nil {
		return
	}
	if kind != "application" && kind != "compose" {
		err = &httpError{400, "bad_connection", "Pick an app from the list"}
		return
	}
	if err = d.call(ctx, "GET", "/"+kind+".one?"+kind+"Id="+id, nil, &all); err != nil {
		return
	}
	var t *string
	if json.Unmarshal(all["env"], &t) == nil && t != nil {
		text = *t
	}
	return
}

var envLine = regexp.MustCompile(`^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=`)

func (d *dokploy) save(ctx context.Context, kind, id string, all map[string]json.RawMessage, text string) error {
	in := map[string]any{kind + "Id": id, "env": text}
	for _, k := range []string{"buildArgs", "buildSecrets", "createEnvFile"} {
		if v, ok := all[k]; ok {
			in[k] = v
		}
	}
	return d.call(ctx, "POST", "/"+kind+".saveEnvironment", in, nil)
}

func (d *dokploy) names(ctx context.Context, app string) ([]string, error) {
	_, _, _, text, err := d.one(ctx, app)
	out := []string{}
	for l := range strings.Lines(text) {
		if m := envLine.FindStringSubmatch(l); m != nil {
			out = append(out, m[1])
		}
	}
	return out, err
}

// mergeEnv replaces or drops lines and appends what is new. A variable with an empty value in set is written, one in drop disappears.
func mergeEnv(text string, set map[string]string, drop []string) string {
	out, done := []string{}, map[string]bool{}
	for _, l := range strings.Split(strings.TrimRight(text, "\r\n"), "\n") {
		if m := envLine.FindStringSubmatch(l); m != nil {
			if slices.Contains(drop, m[1]) {
				continue
			}
			if v, ok := set[m[1]]; ok {
				if !done[m[1]] {
					out = append(out, m[1]+"="+v)
				}
				done[m[1]] = true
				continue
			}
		}
		out = append(out, l)
	}
	if len(out) == 1 && out[0] == "" {
		out = nil
	}
	for _, k := range slices.Sorted(maps.Keys(set)) {
		if !done[k] {
			out = append(out, k+"="+set[k])
		}
	}
	return strings.Join(out, "\n")
}

func (d *dokploy) write(ctx context.Context, app string, vars []envVar) error {
	kind, id, all, text, err := d.one(ctx, app)
	if err != nil {
		return err
	}
	set := map[string]string{}
	for _, x := range vars {
		set[x.Name] = x.Value
	}
	return d.save(ctx, kind, id, all, mergeEnv(text, set, nil))
}

func (d *dokploy) remove(ctx context.Context, app string, names []string) error {
	kind, id, all, text, err := d.one(ctx, app)
	if err != nil {
		return err
	}
	return d.save(ctx, kind, id, all, mergeEnv(text, nil, names))
}

func (d *dokploy) deploy(ctx context.Context, app string) error {
	kind, id, err := splitApp(app)
	if err != nil {
		return err
	}
	return d.call(ctx, "POST", "/"+kind+".deploy", map[string]string{kind + "Id": id}, nil)
}
