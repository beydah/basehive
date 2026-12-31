package app

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"

	"github.com/beydah/basehive/internal/rest"
)

// Realtime: the table trigger sends only the kind of change and the primary key with NOTIFY.
// The row itself is read again with the identity of EVERY SUBSCRIBER; if row level security says no, the subscriber sees nothing.
// After a delete the row can no longer be read: only the primary key is sent (same as Supabase).

const (
	rtMaxConns    = 500
	rtMaxChannels = 100
	rtMaxSubs     = 50
	rtMaxMsg      = 256 << 10
	rtMaxQueue    = 8 << 20  // most bytes waiting to be sent on one connection
	rtMaxQueued   = 48 << 20 // total over all connections
)

type rtSub struct {
	ID     int64  `json:"id"`
	Event  string `json:"event"`
	Schema string `json:"schema"`
	Table  string `json:"table,omitempty"`
	Filter string `json:"filter,omitempty"`
}

type rtChannel struct {
	conn     *rtConn
	topic    string
	joinRef  *string
	id       Identity
	subs     []rtSub
	self     bool
	ack      bool
	presence string // key; empty: only for clients that are not signed in
	watch    bool   // wants to receive the presence of others
	ref      string
}

type rtConn struct {
	ws     *websocket.Conn
	hub    *Realtime
	qmu    sync.Mutex
	queue  []rtFrame
	size   int64 // bytes in the queue
	closed bool  // queue closed, no new messages
	wake   chan struct{}
	cancel context.CancelFunc
	v2     bool
	key    string
	chans  map[string]*rtChannel // guarded by hub.mu
}

type rtFrame struct {
	bin  bool
	data []byte
}

type rtEvent struct {
	T string          `json:"t"`
	S string          `json:"s"`
	N string          `json:"n"`
	K json.RawMessage `json:"k"`
	O json.RawMessage `json:"o"`
	C string          `json:"c"`
}

type Realtime struct {
	s        *Server
	mu       sync.Mutex
	conns    map[*rtConn]bool
	presence map[string]map[string][]map[string]any // topic -> key -> states
	events   chan rtEvent
	nextID   int64
	queued   *atomic.Int64 // bytes in the queues of all projects
	closed   bool
	slow     atomic.Int64 // connections closed because they were too slow
}

func newRealtime(s *Server) *Realtime {
	return &Realtime{s: s, queued: &s.hub.rtQueued, conns: map[*rtConn]bool{}, presence: map[string]map[string][]map[string]any{}, events: make(chan rtEvent, 8192)}
}

// onEvent waits when the queue is full: Postgres keeps notifications in its own queue, no event is lost.
func (h *Realtime) onEvent(ctx context.Context, b []byte) {
	var e rtEvent
	if json.Unmarshal(b, &e) != nil {
		return
	}
	select {
	case h.events <- e:
	case <-ctx.Done():
	}
}

// reset: if the notification connection dropped, events may be missing; subscribers are made to rejoin and refresh their data.
func (h *Realtime) reset() {
	h.mu.Lock()
	defer h.mu.Unlock()
	for c := range h.conns {
		for _, ch := range c.chans {
			if len(ch.subs) > 0 {
				h.closeChannel(ch, "phx_error")
			}
		}
	}
}

// closeAll cuts all connections when the project closes; clients reconnect on their own.
func (h *Realtime) closeAll() {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.closed = true
	for c := range h.conns {
		c.cancel()
	}
}

func (h *Realtime) dropSessions(ids []string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for c := range h.conns {
		for _, ch := range c.chans {
			if ch.id.Session != "" && slices.Contains(ids, ch.id.Session) {
				h.closeChannel(ch, "phx_close")
			}
		}
	}
}

func (h *Realtime) counts() (conns, chans int, slow int64) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for c := range h.conns {
		chans += len(c.chans)
	}
	return len(h.conns), chans, h.slow.Load()
}

// ---- message format ----

type rtMsg struct {
	JoinRef *string         `json:"join_ref"`
	Ref     *string         `json:"ref"`
	Topic   string          `json:"topic"`
	Event   string          `json:"event"`
	Payload json.RawMessage `json:"payload"`
}

func (c *rtConn) decode(t websocket.MessageType, b []byte) (*rtMsg, error) {
	bad := errors.New("unreadable message")
	if t == websocket.MessageBinary { // supabase-js 2.0.0 format: user broadcasts arrive in binary frames
		if len(b) < 7 || b[0] != 3 {
			return nil, bad
		}
		sz, enc := b[1:6], b[6]
		p, parts := 7, [5]string{}
		for i, n := range sz {
			if p+int(n) > len(b) {
				return nil, bad
			}
			parts[i] = string(b[p : p+int(n)])
			p += int(n)
		}
		if enc != 1 || !json.Valid(b[p:]) {
			return nil, bad // binary payloads are not supported
		}
		pl, _ := json.Marshal(map[string]any{"type": "broadcast", "event": parts[3], "payload": json.RawMessage(b[p:])})
		return &rtMsg{JoinRef: &parts[0], Ref: &parts[1], Topic: parts[2], Event: "broadcast", Payload: pl}, nil
	}
	m := &rtMsg{}
	if c.v2 {
		var a []json.RawMessage
		if json.Unmarshal(b, &a) != nil || len(a) != 5 {
			return nil, bad
		}
		if json.Unmarshal(a[0], &m.JoinRef) != nil || json.Unmarshal(a[1], &m.Ref) != nil || json.Unmarshal(a[2], &m.Topic) != nil || json.Unmarshal(a[3], &m.Event) != nil {
			return nil, bad
		}
		m.Payload = a[4]
		return m, nil
	}
	if json.Unmarshal(b, m) != nil {
		return nil, bad
	}
	return m, nil
}

func (c *rtConn) send(join, ref *string, topic, event string, payload any) {
	var b []byte
	var err error
	if c.v2 {
		b, err = json.Marshal([]any{join, ref, topic, event, payload})
	} else {
		b, err = json.Marshal(map[string]any{"join_ref": join, "ref": ref, "topic": topic, "event": event, "payload": payload})
	}
	if err == nil {
		c.push(rtFrame{data: b})
	}
}

// push queues a message without waiting. The limit is in bytes, not messages: a bulk write produces thousands of small events at once.
func (c *rtConn) push(f rtFrame) {
	n := int64(len(f.data))
	c.qmu.Lock()
	defer c.qmu.Unlock()
	if c.closed {
		return
	}
	if c.size+n > rtMaxQueue || c.hub.queued.Load()+n > rtMaxQueued {
		c.closed = true
		c.hub.slow.Add(1)
		c.cancel() // slow client: the connection is closed, the client reconnects and refreshes its data
		return
	}
	c.queue = append(c.queue, f)
	c.size += n
	c.hub.queued.Add(n)
	select {
	case c.wake <- struct{}{}:
	default:
	}
}

// sent removes bytes that were sent (or given up) from the queue.
func (c *rtConn) sent(n int64) {
	c.qmu.Lock()
	c.size -= n
	c.qmu.Unlock()
	c.hub.queued.Add(-n)
}

// writeLoop sends what is queued; when the connection closes it empties the rest.
func (c *rtConn) writeLoop(ctx context.Context) {
	defer func() {
		c.qmu.Lock()
		c.closed, c.queue = true, nil
		n := c.size
		c.size = 0
		c.qmu.Unlock()
		c.hub.queued.Add(-n)
	}()
	for {
		select {
		case <-ctx.Done():
			c.ws.Close(websocket.StatusGoingAway, "")
			return
		case <-c.wake:
		}
		c.qmu.Lock()
		q := c.queue
		c.queue = nil
		c.qmu.Unlock()
		for i, f := range q {
			t := websocket.MessageText
			if f.bin {
				t = websocket.MessageBinary
			}
			wc, done := context.WithTimeout(ctx, 10*time.Second)
			err := c.ws.Write(wc, t, f.data)
			done()
			if err != nil {
				c.cancel()
				return
			}
			c.sent(int64(len(f.data)))
			q[i].data = nil
		}
	}
}

func (c *rtConn) reply(m *rtMsg, status string, resp any) {
	c.send(m.JoinRef, m.Ref, m.Topic, "phx_reply", map[string]any{"status": status, "response": resp})
}

func broadcastFrame(topic, event string, payload json.RawMessage) []byte {
	b := []byte{4, byte(len(topic)), byte(len(event)), 0, 1}
	b = append(b, topic...)
	b = append(b, event...)
	return append(b, payload...)
}

// ---- connection ----

func (h *Realtime) serve(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	key := q.Get("apikey")
	if key == "" {
		key = r.Header.Get("Apikey")
	}
	if _, e := h.s.identify(r, key, ""); e != nil || key == "" {
		writeJSON(w, 401, map[string]string{"message": "Invalid API key"})
		return
	}
	if o := r.Header.Get("Origin"); o != "" && !originOK(h.s.cfg.Origins, o) {
		writeJSON(w, 403, map[string]string{"message": "Origin not allowed"})
		return
	}
	h.mu.Lock()
	full := len(h.conns) >= rtMaxConns
	h.mu.Unlock()
	if full {
		writeJSON(w, 503, map[string]string{"message": "Too many connections"})
		return
	}
	// Origins were checked above; no cookies are used, so a connection from another site carries no rights
	ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true, CompressionMode: websocket.CompressionDisabled})
	if err != nil {
		return
	}
	ws.SetReadLimit(rtMaxMsg)
	ctx, cancel := context.WithCancel(context.WithoutCancel(r.Context()))
	c := &rtConn{ws: ws, hub: h, wake: make(chan struct{}, 1), cancel: cancel, v2: q.Get("vsn") == "2.0.0", key: key, chans: map[string]*rtChannel{}}
	h.mu.Lock()
	h.conns[c] = true
	if h.closed { // the project closed in the meantime: the client reconnects
		cancel()
	}
	h.mu.Unlock()
	defer func() {
		cancel()
		h.mu.Lock()
		delete(h.conns, c)
		for _, ch := range c.chans {
			h.untrack(ch)
		}
		h.mu.Unlock()
		ws.CloseNow()
	}()
	go c.writeLoop(ctx)
	tokens, last := 100.0, time.Now() // 50 messages per second, bursts up to 100
	for {
		rc, done := context.WithTimeout(ctx, 90*time.Second) // clients send a heartbeat every 25 s
		t, b, err := ws.Read(rc)
		done()
		if err != nil {
			return
		}
		now := time.Now()
		tokens = min(100, tokens+now.Sub(last).Seconds()*50)
		last = now
		if tokens--; tokens < 0 {
			ws.Close(websocket.StatusPolicyViolation, "rate limit")
			return
		}
		m, err := c.decode(t, b)
		if err != nil {
			continue
		}
		h.handle(ctx, r, c, m)
	}
}

func (h *Realtime) handle(ctx context.Context, r *http.Request, c *rtConn, m *rtMsg) {
	if m.Topic == "phoenix" {
		if m.Event == "heartbeat" {
			c.reply(m, "ok", map[string]any{})
		}
		return
	}
	if len(m.Topic) > 255 || !strings.HasPrefix(m.Topic, "realtime:") {
		c.reply(m, "error", map[string]string{"reason": "unknown topic"})
		return
	}
	if m.Event == "phx_join" {
		h.join(ctx, r, c, m)
		return
	}
	h.mu.Lock()
	ch := c.chans[m.Topic]
	h.mu.Unlock()
	if ch == nil {
		if m.Event == "phx_leave" {
			c.reply(m, "ok", map[string]any{})
		} else if m.Ref != nil {
			c.reply(m, "error", map[string]string{"reason": "unmatched topic"})
		}
		return
	}
	switch m.Event {
	case "phx_leave":
		h.mu.Lock()
		h.untrack(ch)
		delete(c.chans, m.Topic)
		h.mu.Unlock()
		c.reply(m, "ok", map[string]any{})
		c.send(m.JoinRef, nil, m.Topic, "phx_close", map[string]any{})
	case "access_token":
		var p struct {
			AccessToken *string `json:"access_token"`
		}
		if json.Unmarshal(m.Payload, &p) != nil || p.AccessToken == nil || *p.AccessToken == "" {
			return
		}
		id, e := h.s.identify(r, c.key, *p.AccessToken)
		h.mu.Lock()
		defer h.mu.Unlock()
		if e != nil || ch.id.Sub != "" && id.Sub != ch.id.Sub { // a channel cannot be handed to another user
			h.closeChannel(ch, "phx_error")
			return
		}
		ch.id = id
	case "broadcast":
		if ch.id.Role == "anon" {
			c.reply(m, "error", map[string]string{"reason": "broadcast requires a signed-in user"})
			return
		}
		var p struct {
			Event   string          `json:"event"`
			Payload json.RawMessage `json:"payload"`
		}
		if json.Unmarshal(m.Payload, &p) != nil || len(p.Event) > 255 {
			return
		}
		h.broadcast(m.Topic, p.Event, rawOr(p.Payload, "{}"), c, ch.self)
		if ch.ack && m.Ref != nil {
			c.reply(m, "ok", map[string]any{})
		}
	case "presence":
		if ch.id.Role == "anon" || ch.presence == "" {
			c.reply(m, "error", map[string]string{"reason": "presence requires a signed-in user"})
			return
		}
		var p struct {
			Event   string         `json:"event"`
			Payload map[string]any `json:"payload"`
		}
		if json.Unmarshal(m.Payload, &p) != nil || len(m.Payload) > 4096 {
			return
		}
		h.mu.Lock()
		h.untrack(ch)
		if strings.EqualFold(p.Event, "track") {
			h.track(ch, p.Payload)
		}
		h.mu.Unlock()
		c.reply(m, "ok", map[string]any{})
	}
}

func (h *Realtime) join(ctx context.Context, r *http.Request, c *rtConn, m *rtMsg) {
	var p struct {
		Config struct {
			Broadcast struct{ Self, Ack bool }
			Presence  struct {
				Key     string
				Enabled *bool
			}
			Changes []rtSub `json:"postgres_changes"`
			Private bool
		}
		AccessToken string `json:"access_token"`
	}
	fail := func(reason string) { c.reply(m, "error", map[string]string{"reason": reason}) }
	if json.Unmarshal(m.Payload, &p) != nil {
		fail("invalid join payload")
		return
	}
	id, e := h.s.identify(r, c.key, p.AccessToken)
	if e != nil {
		fail(e.Message)
		return
	}
	if p.Config.Private {
		fail("Private channels are not supported on BaseHive")
		return
	}
	if len(p.Config.Changes) > rtMaxSubs {
		fail("too many postgres_changes bindings")
		return
	}
	cache := h.s.db.Cache()
	for i := range p.Config.Changes {
		x := &p.Config.Changes[i]
		x.Event = strings.ToUpper(x.Event)
		if x.Event != "*" && x.Event != "INSERT" && x.Event != "UPDATE" && x.Event != "DELETE" {
			fail("invalid postgres_changes event")
			return
		}
		if x.Schema != "public" && x.Schema != "*" {
			fail("schema is not exposed")
			return
		}
		if x.Table == "" || x.Table == "*" {
			if x.Filter != "" {
				fail("filter needs a table")
				return
			}
			continue
		}
		t := cache.Table("public", x.Table)
		if t == nil {
			fail("Unable to subscribe to changes with given parameters. Please check Realtime is enabled for the given connect parameters: table public." + x.Table)
			return
		}
		if x.Filter != "" {
			if _, _, e := cache.FilterSQL(t, "t", x.Filter, nil); e != nil {
				fail(e.Message)
				return
			}
		}
	}
	ch := &rtChannel{conn: c, ref: randToken(9), topic: m.Topic, joinRef: m.JoinRef, id: id, subs: p.Config.Changes, self: p.Config.Broadcast.Self, ack: p.Config.Broadcast.Ack}
	if id.Role != "anon" { // "enabled" only controls receiving; publishing your own state is always allowed
		ch.watch = p.Config.Presence.Enabled == nil || *p.Config.Presence.Enabled
		if ch.presence = p.Config.Presence.Key; ch.presence == "" {
			ch.presence = newUUID()
		}
		if len(ch.presence) > 200 {
			fail("presence key is too long")
			return
		}
	}
	h.mu.Lock()
	if old := c.chans[m.Topic]; old != nil {
		h.untrack(old)
		delete(c.chans, m.Topic)
	}
	if len(c.chans) >= rtMaxChannels {
		h.mu.Unlock()
		fail("too many channels")
		return
	}
	for i := range ch.subs {
		h.nextID++
		ch.subs[i].ID = h.nextID
	}
	c.chans[m.Topic] = ch
	state := h.state(m.Topic)
	h.mu.Unlock()
	subs := ch.subs
	if subs == nil {
		subs = []rtSub{}
	}
	c.reply(m, "ok", map[string]any{"postgres_changes": subs})
	if ch.watch {
		c.send(nil, nil, m.Topic, "presence_state", state)
	}
	if len(subs) > 0 {
		c.send(nil, nil, m.Topic, "system", map[string]string{"extension": "postgres_changes", "status": "ok", "message": "Subscribed to PostgreSQL", "channel": strings.TrimPrefix(m.Topic, "realtime:")})
	}
}

// closeChannel is called while hub.mu is held.
func (h *Realtime) closeChannel(ch *rtChannel, event string) {
	h.untrack(ch)
	delete(ch.conn.chans, ch.topic)
	ch.conn.send(ch.joinRef, nil, ch.topic, event, map[string]any{})
}

func (h *Realtime) broadcast(topic, event string, payload json.RawMessage, from *rtConn, self bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for c := range h.conns {
		ch := c.chans[topic]
		if ch == nil || ch.id.Role == "anon" || c == from && !self {
			continue
		}
		if c.v2 && len(topic) < 256 {
			c.push(rtFrame{bin: true, data: broadcastFrame(topic, event, payload)})
		} else {
			c.send(nil, nil, topic, "broadcast", map[string]any{"type": "broadcast", "event": event, "payload": payload})
		}
	}
}

// ---- presence (while hub.mu is held) ----

func (h *Realtime) state(topic string) map[string]any {
	out := map[string]any{}
	for k, v := range h.presence[topic] {
		out[k] = map[string]any{"metas": v}
	}
	return out
}

func (h *Realtime) diff(topic string, joins, leaves map[string]any) {
	for c := range h.conns {
		if ch := c.chans[topic]; ch != nil && ch.watch {
			c.send(nil, nil, topic, "presence_diff", map[string]any{"joins": joins, "leaves": leaves})
		}
	}
}

func (h *Realtime) track(ch *rtChannel, p map[string]any) {
	meta := map[string]any{}
	for k, v := range p {
		meta[k] = v
	}
	meta["phx_ref"] = ch.ref
	if h.presence[ch.topic] == nil {
		h.presence[ch.topic] = map[string][]map[string]any{}
	}
	h.presence[ch.topic][ch.presence] = append(h.presence[ch.topic][ch.presence], meta)
	h.diff(ch.topic, map[string]any{ch.presence: map[string]any{"metas": []any{meta}}}, map[string]any{})
}

func (h *Realtime) untrack(ch *rtChannel) {
	if ch.presence == "" || h.presence[ch.topic] == nil {
		return
	}
	list := h.presence[ch.topic][ch.presence]
	for i, m := range list {
		if m["phx_ref"] == ch.ref {
			list = append(append([]map[string]any{}, list[:i]...), list[i+1:]...)
			if len(list) == 0 {
				delete(h.presence[ch.topic], ch.presence)
			} else {
				h.presence[ch.topic][ch.presence] = list
			}
			if len(h.presence[ch.topic]) == 0 {
				delete(h.presence, ch.topic)
			}
			h.diff(ch.topic, map[string]any{}, map[string]any{ch.presence: map[string]any{"metas": []any{m}}})
			return
		}
	}
}

// ---- database events ----

type rtTarget struct {
	ch  *rtChannel
	id  Identity
	sub rtSub
}

func (h *Realtime) run(ctx context.Context) {
	exp := time.NewTicker(30 * time.Second)
	defer exp.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-exp.C:
			h.expire()
		case e := <-h.events:
			batch := []rtEvent{e}
			t := time.NewTimer(30 * time.Millisecond) // events close together are read in one go
		collect:
			for len(batch) < 500 {
				select {
				case e := <-h.events:
					batch = append(batch, e)
				case <-t.C:
					break collect
				}
			}
			t.Stop()
			h.dispatch(ctx, batch)
		}
	}
}

func (h *Realtime) expire() {
	h.mu.Lock()
	defer h.mu.Unlock()
	now := time.Now().Unix()
	for c := range h.conns {
		for _, ch := range c.chans {
			if ch.id.Exp > 0 && ch.id.Exp <= now {
				h.closeChannel(ch, "phx_error") // the client joins again with a fresh token
			}
		}
	}
}

func (h *Realtime) dispatch(ctx context.Context, batch []rtEvent) {
	tables := map[string][]rtEvent{}
	order := []string{}
	for _, e := range batch {
		k := e.S + "." + e.N
		if tables[k] == nil {
			order = append(order, k)
		}
		tables[k] = append(tables[k], e)
	}
	now := time.Now().Unix()
	for _, k := range order {
		evs := tables[k]
		var targets []rtTarget
		h.mu.Lock()
		for c := range h.conns {
			for _, ch := range c.chans {
				if ch.id.Exp > 0 && ch.id.Exp <= now {
					continue
				}
				for _, s := range ch.subs {
					if s.Table == "" || s.Table == "*" || s.Table == evs[0].N {
						targets = append(targets, rtTarget{ch, ch.id, s})
					}
				}
			}
		}
		h.mu.Unlock()
		if len(targets) == 0 {
			continue
		}
		cache := h.s.db.Cache()
		t := cache.Table(evs[0].S, evs[0].N)
		if t == nil || len(t.PK) == 0 {
			continue
		}
		groups := map[string][]rtTarget{} // one query per identity
		for _, x := range targets {
			g := x.id.Role + "\x00" + x.id.Claims
			groups[g] = append(groups[g], x)
		}
		sem, wg := make(chan struct{}, 4), sync.WaitGroup{}
		for _, g := range groups {
			wg.Add(1)
			sem <- struct{}{}
			go func() {
				defer func() { <-sem; wg.Done() }()
				h.deliver(ctx, cache, t, evs, g)
			}()
		}
		wg.Wait()
	}
}

func rtMatch(sub, ev string) bool { return sub == "*" || sub == ev }

func (h *Realtime) deliver(ctx context.Context, cache *rest.Cache, t *rest.Table, evs []rtEvent, g []rtTarget) {
	cols := make([]map[string]string, len(t.Columns))
	for i, c := range t.Columns {
		cols[i] = map[string]string{"name": c.Name, "type": c.Type}
	}
	// rows to read
	type row struct {
		I int             `json:"i"`
		R json.RawMessage `json:"r"`
		F []bool          `json:"f"`
	}
	var keys []json.RawMessage
	idx := map[int]int{}
	for i, e := range evs {
		if e.T != "DELETE" && slices.ContainsFunc(g, func(x rtTarget) bool { return rtMatch(x.sub.Event, e.T) }) {
			idx[i] = len(keys)
			keys = append(keys, json.RawMessage(`{"_i":`+strconv.Itoa(len(keys))+`,"_k":`+string(e.K)+`}`))
		}
	}
	filters, fi := []string{}, map[string]int{}
	for _, x := range g {
		if _, ok := fi[x.sub.Filter]; !ok && x.sub.Filter != "" {
			fi[x.sub.Filter] = len(filters)
			filters = append(filters, x.sub.Filter)
		}
	}
	rows := map[int]row{}
	if len(keys) > 0 {
		js, _ := json.Marshal(keys)
		args := [][]byte{js}
		var fs, on, def []string
		for _, f := range filters {
			x, a, e := cache.FilterSQL(t, "t", f, args)
			if e != nil {
				x, a = "false", args
			}
			args = a
			fs = append(fs, "coalesce("+x+", false)")
		}
		for _, k := range t.PK {
			def = append(def, rest.Ident(k)+" "+t.Col(k).Type)
			on = append(on, "t."+rest.Ident(k)+" = p."+rest.Ident(k))
		}
		sql := "select coalesce(json_agg(json_build_object('i', k._i, 'r', row_to_json(t), 'f', array[" + strings.Join(fs, ", ") + "]::bool[])), '[]')::text, count(*)::text, null::text" +
			" from json_to_recordset($1::json) as k(_i int, _k json), lateral json_to_record(k._k) as p(" + strings.Join(def, ", ") + ") join " + t.SQL() + " as t on " + strings.Join(on, " and ")
		c, cancel := context.WithTimeout(ctx, 15*time.Second)
		res, err := h.s.db.Exec(c, g[0].id, &rest.Stmt{SQL: sql, Args: args}, "REALTIME", "", nil)
		cancel()
		if err != nil {
			if code := pgCode(err); code != "42501" { // a role without permission is skipped silently
				slog.Warn("realtime rows could not be read", "table", t.Name, "code", code)
			}
		} else {
			var rs []row
			if json.Unmarshal(res.Body, &rs) == nil {
				for _, r := range rs {
					rows[r.I] = r
				}
			}
		}
	}
	for i, e := range evs {
		data := map[string]any{"schema": e.S, "table": e.N, "commit_timestamp": e.C, "type": e.T, "columns": cols, "errors": nil}
		var r row
		if e.T == "DELETE" {
			data["old_record"] = e.O
		} else {
			j, asked := idx[i]
			var ok bool
			if r, ok = rows[j]; !asked || !ok {
				continue
			}
			data["record"] = r.R
			if e.T == "UPDATE" {
				data["old_record"] = e.O
			}
		}
		hits := map[*rtChannel][]int64{}
		for _, x := range g {
			if !rtMatch(x.sub.Event, e.T) {
				continue
			}
			if x.sub.Filter != "" {
				if e.T == "DELETE" {
					if !pkMatches(x.sub.Filter, e.O) {
						continue
					}
				} else if !r.F[fi[x.sub.Filter]] {
					continue
				}
			}
			hits[x.ch] = append(hits[x.ch], x.sub.ID)
		}
		for ch, ids := range hits {
			ch.conn.send(nil, nil, ch.topic, "postgres_changes", map[string]any{"ids": ids, "data": data})
		}
	}
}

// pkMatches: only the key of a deleted row is known; a filter on another column never matches a delete.
func pkMatches(filter string, old json.RawMessage) bool {
	col, vals, ok := rest.FilterEq(filter)
	var o map[string]any
	d := json.NewDecoder(strings.NewReader(string(old)))
	d.UseNumber()
	if !ok || d.Decode(&o) != nil || o[col] == nil {
		return false
	}
	v := ""
	switch x := o[col].(type) {
	case string:
		v = x
	case json.Number:
		v = x.String()
	case bool:
		v = strconv.FormatBool(x)
	}
	return slices.Contains(vals, v)
}

// httpBroadcast broadcasts without joining the channel (channel.httpSend).
func (h *Realtime) httpBroadcast(w http.ResponseWriter, r *http.Request) {
	id, e := h.s.requestIdentity(r)
	if e != nil || id.Role == "anon" {
		writeJSON(w, 403, map[string]string{"message": "Broadcast requires a signed-in user or a secret key"})
		return
	}
	var in struct {
		Messages []struct {
			Topic, Event string
			Payload      json.RawMessage
			Private      bool
		}
	}
	if readJSON(w, r, rtMaxMsg, &in) != nil || len(in.Messages) > 100 {
		writeJSON(w, 422, map[string]string{"message": "Invalid body"})
		return
	}
	for _, m := range in.Messages {
		if m.Private || len(m.Topic) > 240 || len(m.Event) > 255 {
			writeJSON(w, 422, map[string]string{"message": "Invalid message"})
			return
		}
	}
	for _, m := range in.Messages {
		h.broadcast("realtime:"+strings.TrimPrefix(m.Topic, "realtime:"), m.Event, rawOr(m.Payload, "{}"), nil, true)
	}
	w.WriteHeader(202)
}
