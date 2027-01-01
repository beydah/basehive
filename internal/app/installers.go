package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptrace"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync/atomic"
	"time"
)

// Whoever runs the containers installs the new version. Coolify, Dokploy and Hostinger have a call for it, other tools a
// plain address (Portainer), and on a server with nothing but Docker a small helper of the host asks every minute.

const (
	updateRequest = "update-request" // the version the helper should install
	updateHelper  = "update-helper"  // its time says when the helper asked last
	updateFailed  = "update-failed"  // what the helper says went wrong
	updateDone    = "update-done"    // the helper is through with it
)

var targetForm = map[string]*regexp.Regexp{
	"coolify":   regexp.MustCompile(`^[A-Za-z0-9_-]{5,64}$`),
	"dokploy":   regexp.MustCompile(`^[A-Za-z0-9_-]{5,64}$`),
	"hostinger": regexp.MustCompile(`^\d{1,12}/[A-Za-z0-9_-]{1,64}$`),
}

// hostingerURL can point somewhere else in tests, see platformURL.
func hostingerURL() string { return platformURL("hostinger", "https://developers.hostinger.com") }

func (u *updateSettings) check() error {
	bad := func(m string) error { return &httpError{400, "bad_updates", m} }
	if u.Auto != "off" && u.Auto != "fixes" && u.Auto != "all" {
		return bad("Automatic updates must be off, fixes or all")
	}
	u.URL, u.Target = strings.TrimRight(strings.TrimSpace(u.URL), "/"), strings.TrimSpace(u.Target)
	if strings.ContainsAny(u.token, "\r\n") || len(u.token) > 4000 {
		return bad("The key is not valid")
	}
	address := func(query bool) error {
		if x, err := url.Parse(u.URL); err != nil || x.Host == "" || x.Scheme != "https" && x.Scheme != "http" || x.User != nil || !query && x.RawQuery != "" || len(u.URL) > 2000 {
			return bad("The address must look like https://coolify.example.com")
		}
		return nil
	}
	switch u.Kind {
	case "", "helper":
		u.URL, u.Target, u.token = "", "", ""
		if u.Kind == "" && u.Auto != "off" {
			return bad("Choose first how this server is updated")
		}
		return nil
	case "webhook":
		u.Target = ""
		return address(true)
	case "hostinger":
		u.URL = ""
	case "coolify", "dokploy":
		if err := address(false); err != nil {
			return err
		}
	default:
		return bad("This way to update is not known: " + clipText(u.Kind, 40))
	}
	if !targetForm[u.Kind].MatchString(u.Target) {
		return bad("The id of the service is not valid")
	}
	if u.token == "" {
		return bad("Enter the key")
	}
	return nil
}

// The address was entered by an administrator of this server and may be in the private network, where Coolify often lives.
var installerClient = &http.Client{Timeout: 60 * time.Second, CheckRedirect: noRedirect}

func (h *Hub) callInstaller(ctx context.Context, u *updateSettings, to string) error {
	header, body, address := "Authorization", "", ""
	key := "Bearer " + u.token
	switch u.Kind {
	case "helper":
		os.Remove(filepath.Join(h.cfg.DataDir, updateFailed))
		os.Remove(filepath.Join(h.cfg.DataDir, updateDone))
		return os.WriteFile(filepath.Join(h.cfg.DataDir, updateRequest), []byte(to+"\n"), 0o600)
	case "coolify":
		address = u.URL + "/api/v1/deploy?uuid=" + url.QueryEscape(u.Target)
	case "dokploy":
		b, _ := json.Marshal(map[string]string{"composeId": u.Target, "title": "BaseHive " + to})
		address, body, header, key = u.URL+"/api/compose.deploy", string(b), "x-api-key", u.token
	case "hostinger":
		vm, project, _ := strings.Cut(u.Target, "/")
		address = hostingerURL() + "/api/vps/v1/virtual-machines/" + vm + "/docker/" + url.PathEscape(project) + "/update"
	case "webhook":
		address = u.URL
	default:
		return errors.New("Choose first how this server is updated")
	}
	var sent atomic.Bool
	ctx = httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{WroteRequest: func(i httptrace.WroteRequestInfo) { sent.Store(i.Err == nil) }})
	req, err := http.NewRequestWithContext(ctx, "POST", address, bytes.NewReader([]byte(body)))
	if err != nil {
		return errors.New("The address is not valid")
	}
	req.Header.Set("User-Agent", "basehive")
	req.Header.Set("Accept", "application/json")
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	if u.token != "" {
		req.Header.Set(header, key)
	}
	res, err := installerClient.Do(req)
	if err != nil {
		var ue *url.Error
		if errors.As(err, &ue) {
			if ue.Timeout() && sent.Load() { // it has the order and answers when it is done
				return nil
			}
			err = ue.Err // without the address: it may hold a secret
		}
		return fmt.Errorf("The installer cannot be reached: %s", tail(err.Error(), 200))
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(res.Body, 64<<10))
	said := platformMessage(b)
	switch {
	case res.StatusCode == 401 || res.StatusCode == 403:
		return fmt.Errorf("The installer refused the key (%d): %s", res.StatusCode, said)
	case res.StatusCode < 200 || res.StatusCode > 299:
		return fmt.Errorf("The installer answered %d: %s", res.StatusCode, said)
	}
	if u.Kind == "coolify" { // says 200 also for a key that may not deploy this service
		var out struct {
			Deployments []struct{ Message string }
		}
		json.Unmarshal(b, &out)
		for _, d := range out.Deployments {
			if m := strings.ToLower(d.Message); strings.Contains(m, "unauthorized") || strings.Contains(m, "not found") {
				return errors.New("The installer refused the key: " + clipText(d.Message, 200))
			}
		}
	}
	return nil
}

// UpdateWanted is the question of the helper on the host ("basehive update-wanted"): prints the version to install, or nothing.
// The order is gone once it was read, so a version that does not install is not tried again every minute.
func UpdateWanted(w io.Writer) error {
	dir := env("DATA_DIR", "/data")
	if err := os.WriteFile(filepath.Join(dir, updateHelper), nil, 0o600); err != nil {
		return err
	}
	b, err := os.ReadFile(filepath.Join(dir, updateRequest))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if err := os.Remove(filepath.Join(dir, updateRequest)); err != nil {
		return err
	}
	if v, ok := parseVersion(strings.TrimSpace(string(b))); ok {
		fmt.Fprintln(w, v)
	}
	return nil
}

// UpdateFailed takes the last words of an installation that did not work ("basehive update-failed").
func UpdateFailed(r io.Reader) error {
	b, err := io.ReadAll(io.LimitReader(r, 64<<10))
	if err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(env("DATA_DIR", "/data"), updateFailed), b, 0o600)
}

// UpdateDone is called after an installation that worked ("basehive update-done").
func UpdateDone() error {
	return os.WriteFile(filepath.Join(env("DATA_DIR", "/data"), updateDone), nil, 0o600)
}

// helperSeen is the last time the helper asked; nil: never.
func helperSeen(dir string) *time.Time {
	st, err := os.Stat(filepath.Join(dir, updateHelper))
	if err != nil {
		return nil
	}
	t := st.ModTime().UTC()
	return &t
}

// suggestedInstaller fills in what the surroundings give away: Coolify tells every container the id of its service.
func suggestedInstaller() map[string]string {
	if id := os.Getenv("COOLIFY_RESOURCE_UUID"); targetForm["coolify"].MatchString(id) {
		return map[string]string{"installer": "coolify", "target": id}
	}
	return nil
}
