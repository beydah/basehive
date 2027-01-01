package app

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
)

// The provider that turns text into vectors. All of them speak the same protocol (POST /embeddings of OpenAI), also Gemini and Ollama.
// It is off until somebody enters one: from then on texts leave this server.

type aiSettings struct {
	Provider   string `json:"provider"`
	URL        string `json:"url"`
	Model      string `json:"model"`
	Dimensions int    `json:"dimensions"`
	Daily      int64  `json:"daily_tokens"`
	AppMemory  bool   `json:"app_memory"` // signed-in users of the app may keep a memory
}

type aiConfig struct {
	aiSettings
	key    string
	hasKey bool // false although one was stored: BASEHIVE_SECRET has changed
}

type aiPreset struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	URL        string `json:"url"`
	Model      string `json:"model"`
	Dimensions int    `json:"dimensions"`
	Key        bool   `json:"key"`
}

var aiPresets = []aiPreset{
	{"gemini", "Google Gemini", "https://generativelanguage.googleapis.com/v1beta/openai", "gemini-embedding-001", 768, true},
	{"openai", "OpenAI", "https://api.openai.com/v1", "text-embedding-3-small", 768, true},
	{"ollama", "Ollama", "http://ollama:11434/v1", "embeddinggemma", 768, false},
	{"custom", "", "", "", 768, true},
}

const (
	aiMaxText  = 8000    // characters of one text; models read between 2,000 and 8,000 tokens
	aiMaxBatch = 32      // texts of one request
	aiMaxChars = 60_000  // and their characters together
	aiDaily    = 1000000 // tokens a day until somebody sets another limit
)

func (c *aiConfig) on() bool { return c != nil && c.Provider != "" }

// id names the kind of vector: only vectors with the same id can be compared.
func (c *aiConfig) id() string { return c.Model + "/" + strconv.Itoa(c.Dimensions) }

func (h *Hub) loadAI(ctx context.Context, projectID string) (*aiConfig, error) {
	c := &aiConfig{aiSettings: aiSettings{Dimensions: 768, Daily: aiDaily}}
	var b, sealed []byte
	err := h.db.QueryRow(ctx, "select settings, secret from project_ai where project_id = $1", projectID).Scan(&b, &sealed)
	if errors.Is(err, pgx.ErrNoRows) {
		return c, nil
	}
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal(b, &c.aiSettings); err != nil {
		return nil, err
	}
	if len(sealed) > 0 {
		if k, err := open(h.cfg.Secret, "ai:"+projectID, sealed); err == nil {
			c.key, c.hasKey = string(k), true
		}
	}
	return c, nil
}

func (h *Hub) saveAI(ctx context.Context, projectID string, c *aiConfig) error {
	b, _ := json.Marshal(c.aiSettings)
	var sealed []byte
	if c.key != "" {
		var err error
		if sealed, err = seal(h.cfg.Secret, "ai:"+projectID, []byte(c.key)); err != nil {
			return err
		}
	}
	_, err := h.db.Exec(ctx, `insert into project_ai(project_id, settings, secret) values ($1, $2, $3)
		on conflict (project_id) do update set settings = excluded.settings, secret = excluded.secret, updated_at = now()`, projectID, b, sealed)
	return err
}

// Addresses in the private network are closed to projects, except the ones the server allows (BASEHIVE_AI_HOSTS): a model on the same machine.
func privateAIHost(hosts []string, u *url.URL) bool {
	return slices.Contains(hosts, u.Hostname()) || slices.Contains(hosts, u.Host)
}

func (c *aiConfig) check(hosts []string) error {
	bad := func(s string) error { return &httpError{400, "bad_ai", s} }
	u, err := url.Parse(strings.TrimRight(strings.TrimSpace(c.URL), "/"))
	if err != nil || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Scheme != "https" && u.Scheme != "http" {
		return bad("The address must look like https://api.example.com/v1")
	}
	if u.Scheme == "http" && !privateAIHost(hosts, u) && !allowPrivate {
		return bad("Only https addresses are allowed, except for the hosts in BASEHIVE_AI_HOSTS")
	}
	c.URL = u.String()
	if c.Model = strings.TrimSpace(c.Model); c.Model == "" || len(c.Model) > 200 {
		return bad("Enter the name of the model")
	}
	if c.Dimensions < 1 || c.Dimensions > 4000 {
		return bad("The number of dimensions must be between 1 and 4000")
	}
	if strings.ContainsAny(c.key, "\r\n") || len(c.key) > 1000 {
		return bad("The key is not valid")
	}
	if c.Daily < 1 {
		return bad("The daily limit must be at least 1")
	}
	return nil
}

var (
	aiOutside = &http.Client{Timeout: 60 * time.Second, CheckRedirect: noRedirect, Transport: &http.Transport{Proxy: nil, MaxIdleConnsPerHost: 2, IdleConnTimeout: 60 * time.Second,
		TLSHandshakeTimeout: 5 * time.Second, DialContext: outsideDialer.DialContext, ForceAttemptHTTP2: true}}
	aiInside = &http.Client{Timeout: 120 * time.Second, CheckRedirect: noRedirect, Transport: &http.Transport{Proxy: nil, MaxIdleConnsPerHost: 2, IdleConnTimeout: 60 * time.Second,
		DialContext: (&net.Dialer{Timeout: 5 * time.Second}).DialContext}}
)

func noRedirect(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }

// aiError says what went wrong and how long to wait; input: this text was refused, others may pass.
type aiError struct {
	msg   string
	wait  time.Duration
	input bool
}

func (e *aiError) Error() string { return e.msg }

// prefixes that some open models were trained with; without them their results are noticeably worse.
func aiPrefix(model string, query bool) string {
	m := strings.ToLower(model[strings.LastIndexByte(model, '/')+1:])
	one := func(q, t string) string {
		if query {
			return q
		}
		return t
	}
	switch {
	case strings.HasPrefix(m, "embeddinggemma"):
		return one("task: search result | query: ", "title: none | text: ")
	case strings.HasPrefix(m, "nomic-embed"):
		return one("search_query: ", "search_document: ")
	case strings.Contains(m, "e5-") && !strings.Contains(m, "instruct"):
		return one("query: ", "passage: ")
	}
	return ""
}

// embed asks the provider for one vector per text.
func (c *aiConfig) embed(ctx context.Context, hosts, texts []string, query bool) (vectors [][]float32, tokens int64, err error) {
	prefix := aiPrefix(c.Model, query)
	in := make([]string, len(texts))
	for i, t := range texts {
		in[i] = prefix + clipText(t, aiMaxText)
		tokens += int64(len(in[i])/4) + 1
	}
	b, _ := json.Marshal(map[string]any{"model": c.Model, "input": in, "dimensions": c.Dimensions, "encoding_format": "float"})
	req, err := http.NewRequestWithContext(ctx, "POST", c.URL+"/embeddings", bytes.NewReader(b))
	if err != nil {
		return nil, 0, &aiError{msg: "The address is not valid", wait: time.Hour}
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "basehive")
	if c.key != "" {
		req.Header.Set("Authorization", "Bearer "+c.key)
	}
	client := aiOutside
	if privateAIHost(hosts, req.URL) {
		client = aiInside
	}
	res, err := client.Do(req)
	if err != nil {
		var ue *url.Error
		if errors.As(err, &ue) {
			err = ue.Err
		}
		return nil, 0, &aiError{msg: "The provider cannot be reached: " + tail(err.Error(), 200), wait: 30 * time.Second}
	}
	defer res.Body.Close()
	body, err := io.ReadAll(io.LimitReader(res.Body, 64<<20))
	if err != nil {
		return nil, 0, &aiError{msg: "The answer of the provider broke off", wait: 30 * time.Second}
	}
	if res.StatusCode != 200 {
		e := &aiError{msg: fmt.Sprintf("The provider answered %d: %s", res.StatusCode, aiMessage(body)), wait: time.Minute}
		switch {
		case res.StatusCode == 400 || res.StatusCode == 413 || res.StatusCode == 422:
			e.input = true
		case res.StatusCode == 429:
			if n, err := strconv.Atoi(res.Header.Get("Retry-After")); err == nil && n > 0 {
				e.wait = min(time.Duration(n)*time.Second, time.Hour)
			}
		case res.StatusCode < 500: // a wrong key, model or address does not repair itself
			e.wait = 10 * time.Minute
		}
		return nil, 0, e
	}
	var out struct {
		Data []struct {
			Index     int
			Embedding []float32
		}
		Usage struct {
			Prompt int64 `json:"prompt_tokens"`
			Total  int64 `json:"total_tokens"`
		}
	}
	if json.Unmarshal(body, &out) != nil || len(out.Data) != len(texts) {
		return nil, 0, &aiError{msg: "The provider did not answer with vectors. Is the address right? It usually ends with /v1", wait: 10 * time.Minute}
	}
	if n := cmp.Or(out.Usage.Total, out.Usage.Prompt); n > 0 {
		tokens = n
	}
	vectors = make([][]float32, len(texts))
	for i, d := range out.Data {
		if len(out.Data) > 1 {
			i = d.Index
		}
		if i < 0 || i >= len(vectors) || vectors[i] != nil {
			return nil, tokens, &aiError{msg: "The provider mixed up the order of the vectors", wait: 10 * time.Minute}
		}
		if len(d.Embedding) != c.Dimensions {
			return nil, tokens, &aiError{msg: fmt.Sprintf("The model answers with %d dimensions instead of %d", len(d.Embedding), c.Dimensions), wait: time.Hour}
		}
		vectors[i] = d.Embedding
	}
	return vectors, tokens, nil
}

// aiMessage finds the sentence in an error answer: {"error": {"message"}}, {"error": "..."} or [{"error": ...}] (Gemini).
func aiMessage(b []byte) string {
	b = bytes.TrimSpace(b)
	var l []json.RawMessage
	if json.Unmarshal(b, &l) == nil && len(l) > 0 {
		b = l[0]
	}
	var a struct{ Error struct{ Message string } }
	var s struct{ Error, Message string }
	if json.Unmarshal(b, &a) == nil && a.Error.Message != "" {
		return clipText(a.Error.Message, 300)
	}
	if json.Unmarshal(b, &s) == nil && s.Error+s.Message != "" {
		return clipText(s.Error+s.Message, 300)
	}
	return clipText(strings.Join(strings.Fields(string(b)), " "), 200)
}

func vectorText(v []float32) string {
	b := append(make([]byte, 0, len(v)*12), '[')
	for i, x := range v {
		if i > 0 {
			b = append(b, ',')
		}
		b = strconv.AppendFloat(b, float64(x), 'g', -1, 32)
	}
	return string(append(b, ']'))
}

// ---- cache for questions: the same ones come back again and again ----

type vectorCache struct {
	mu   sync.Mutex
	m    map[string][]float32
	keys [vectorCacheSize]string // the oldest makes room for the newest
	next int
}

const vectorCacheSize = 300 // about 1 MB with 768 dimensions

func (c *vectorCache) get(k string) []float32 {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.m[k]
}

func (c *vectorCache) put(k string, v []float32) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.m == nil {
		c.m = map[string][]float32{}
	}
	if c.m[k] == nil {
		delete(c.m, c.keys[c.next])
		c.keys[c.next] = k
		c.next = (c.next + 1) % vectorCacheSize
	}
	c.m[k] = v
}
