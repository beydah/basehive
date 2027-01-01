// Package ws is the server side of WebSocket (RFC 6455): what realtime needs and nothing more.
// No extensions, no compression, no subprotocols, no client. Checked with the Autobahn test suite (docs/development.md).
package ws

import (
	"bufio"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"
)

const (
	opContinue = 0x0
	opText     = 0x1
	opBinary   = 0x2
	opClose    = 0x8
	opPing     = 0x9
	opPong     = 0xA
)

// Close codes
const (
	GoingAway       = 1001
	ProtocolError   = 1002
	noStatus        = 1005
	InvalidPayload  = 1007
	PolicyViolation = 1008
	TooBig          = 1009
)

const (
	closeWait = 2 * time.Second // how long the other side may take to answer a close frame
	readStep  = 32 << 10        // memory is taken as data arrives, not because a header announces it
)

// CloseError is the end of a connection: the code the client sent, or the one it got for breaking a rule.
type CloseError struct {
	Code   int
	Reason string
}

func (e *CloseError) Error() string { return fmt.Sprintf("websocket closed: %d %s", e.Code, e.Reason) }

var errClosing = errors.New("the websocket is closing")

// Conn may be read by one goroutine and written by another at the same time.
type Conn struct {
	nc      net.Conn
	r       *bufio.Reader
	limit   int
	closing atomic.Bool // a close frame was sent or is about to be
	gotEnd  bool        // the client has sent its close frame; used by the reader only

	mu   sync.Mutex // guards what follows
	w    *bufio.Writer
	sent bool // our close frame is out: nothing may follow it
}

func hasToken(h http.Header, name, token string) bool {
	for _, v := range h.Values(name) {
		for part := range strings.SplitSeq(v, ",") {
			if strings.EqualFold(strings.TrimSpace(part), token) {
				return true
			}
		}
	}
	return false
}

// Accept answers the handshake and takes over the connection. Messages above limit bytes end it.
// It does not look at Origin: the caller decides who may connect.
func Accept(w http.ResponseWriter, r *http.Request, limit int) (*Conn, error) {
	fail := func(code int, text string) (*Conn, error) {
		http.Error(w, text, code)
		return nil, errors.New(text)
	}
	if !hasToken(r.Header, "Connection", "upgrade") || !hasToken(r.Header, "Upgrade", "websocket") {
		w.Header().Set("Connection", "Upgrade")
		w.Header().Set("Upgrade", "websocket")
		return fail(http.StatusUpgradeRequired, "this address expects a websocket")
	}
	if r.Method != http.MethodGet || !r.ProtoAtLeast(1, 1) {
		return fail(http.StatusMethodNotAllowed, "a websocket starts with GET over HTTP/1.1")
	}
	if r.Header.Get("Sec-Websocket-Version") != "13" {
		w.Header().Set("Sec-WebSocket-Version", "13")
		return fail(http.StatusBadRequest, "only websocket version 13 is supported")
	}
	key := strings.TrimSpace(r.Header.Get("Sec-Websocket-Key"))
	if b, err := base64.StdEncoding.DecodeString(key); err != nil || len(b) != 16 || len(r.Header.Values("Sec-Websocket-Key")) != 1 {
		return fail(http.StatusBadRequest, "the Sec-WebSocket-Key header is not valid")
	}
	nc, buf, err := http.NewResponseController(w).Hijack()
	if err != nil {
		return fail(http.StatusInternalServerError, "the connection cannot be taken over")
	}
	sum := sha1.Sum([]byte(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))
	nc.SetDeadline(time.Now().Add(10 * time.Second))
	fmt.Fprintf(buf.Writer, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n", base64.StdEncoding.EncodeToString(sum[:]))
	if err := buf.Flush(); err != nil {
		nc.Close()
		return nil, err
	}
	nc.SetDeadline(time.Time{})
	return &Conn{nc: nc, r: buf.Reader, w: buf.Writer, limit: limit}, nil
}

// Read returns the next message; it answers pings and close frames on the way. The whole message has to arrive within wait.
// After an error the connection is over: call Finish.
func (c *Conn) Read(wait time.Duration) (binary bool, msg []byte, err error) {
	c.nc.SetReadDeadline(time.Now().Add(wait))
	if c.closing.Load() {
		c.nc.SetReadDeadline(time.Now().Add(closeWait))
	}
	var kind byte // of the message whose fragments are being read, 0: none
	for {
		fin, op, size, mask, err := c.header()
		if err != nil {
			return false, nil, c.broken(err)
		}
		if op >= opClose {
			if err := c.control(op, size, mask); err != nil {
				return false, nil, c.broken(err)
			}
			continue
		}
		switch {
		case op == opContinue && kind == 0:
			return false, nil, c.broken(&CloseError{ProtocolError, "nothing to continue"})
		case op != opContinue && kind != 0:
			return false, nil, c.broken(&CloseError{ProtocolError, "the last message is not complete"})
		case op != opContinue:
			kind = op
		}
		if size > uint64(c.limit-len(msg)) {
			return false, nil, c.broken(&CloseError{TooBig, fmt.Sprintf("a message may have at most %d bytes", c.limit)})
		}
		if msg, err = c.payload(msg, int(size), mask); err != nil {
			return false, nil, c.broken(err)
		}
		if !fin {
			continue
		}
		if c.closing.Load() { // too late: only the answer to our close frame is still of interest
			msg, kind = nil, 0
			continue
		}
		if kind == opText && !utf8.Valid(msg) {
			return false, nil, c.broken(&CloseError{InvalidPayload, "the text is not UTF-8"})
		}
		return kind == opBinary, msg, nil
	}
}

func (c *Conn) header() (fin bool, op byte, size uint64, mask [4]byte, err error) {
	var b [8]byte
	if _, err = io.ReadFull(c.r, b[:2]); err != nil {
		return
	}
	fin, op, size = b[0]&0x80 != 0, b[0]&0x0f, uint64(b[1]&0x7f)
	bad := func(reason string) { err = &CloseError{ProtocolError, reason} }
	switch {
	case b[0]&0x70 != 0:
		bad("reserved bits are set")
	case op > opBinary && op < opClose || op > opPong:
		bad("unknown kind of frame")
	case b[1]&0x80 == 0:
		bad("frames from a client must be masked")
	case op >= opClose && (!fin || size > 125):
		bad("control frames are short and come in one piece")
	}
	if err != nil {
		return
	}
	switch size {
	case 126:
		if _, err = io.ReadFull(c.r, b[:2]); err != nil {
			return
		}
		if size = uint64(binary.BigEndian.Uint16(b[:2])); size < 126 {
			bad("the length is not written in its short form")
			return
		}
	case 127:
		if _, err = io.ReadFull(c.r, b[:8]); err != nil {
			return
		}
		if size = binary.BigEndian.Uint64(b[:8]); size < 1<<16 || size >= 1<<63 {
			bad("the length is not valid")
			return
		}
	}
	_, err = io.ReadFull(c.r, mask[:])
	return
}

func (c *Conn) payload(msg []byte, size int, mask [4]byte) ([]byte, error) {
	for done := 0; done < size; {
		n, at := min(size-done, readStep), len(msg)
		msg = slices.Grow(msg, n)[:at+n]
		if _, err := io.ReadFull(c.r, msg[at:]); err != nil {
			return nil, err
		}
		unmask(msg[at:], mask)
		done += n // readStep is a multiple of four: the mask starts at its first byte again
	}
	return msg, nil
}

func unmask(b []byte, mask [4]byte) {
	m := uint64(binary.LittleEndian.Uint32(mask[:]))
	m |= m << 32
	for ; len(b) >= 8; b = b[8:] {
		binary.LittleEndian.PutUint64(b, binary.LittleEndian.Uint64(b)^m)
	}
	for i := range b {
		b[i] ^= mask[i&3]
	}
}

func (c *Conn) control(op byte, size uint64, mask [4]byte) error {
	b, err := c.payload(nil, int(size), mask)
	if err != nil {
		return err
	}
	switch op {
	case opPing:
		c.nc.SetWriteDeadline(time.Now().Add(10 * time.Second))
		c.mu.Lock()
		defer c.mu.Unlock()
		if c.sent {
			return nil
		}
		return errors.Join(c.frame(opPong, b), c.w.Flush())
	case opClose:
		c.gotEnd = true
		end := &CloseError{Code: noStatus}
		if len(b) > 0 {
			if len(b) == 1 {
				return &CloseError{ProtocolError, "half a close code"}
			}
			end.Code, end.Reason = int(binary.BigEndian.Uint16(b)), string(b[2:])
			if k := end.Code; k < 1000 || k == 1004 || k == 1005 || k == 1006 || k > 1014 && k < 3000 || k > 4999 {
				return &CloseError{ProtocolError, "unknown close code"}
			}
			if !utf8.ValidString(end.Reason) {
				return &CloseError{InvalidPayload, "the reason is not UTF-8"}
			}
		}
		return end
	}
	return nil // a pong needs no answer
}

// broken answers a close frame, or tells the client which rule it broke.
func (c *Conn) broken(err error) error {
	if e, ok := errors.AsType[*CloseError](err); ok {
		reason := e.Reason
		if c.gotEnd && e.Code != ProtocolError && e.Code != InvalidPayload {
			reason = "" // an answer repeats the code only
		}
		c.Close(e.Code, reason)
	}
	return err
}

// Write puts a message into the buffer; Flush sends what is left there.
func (c *Conn) Write(binary bool, msg []byte, wait time.Duration) error {
	c.nc.SetWriteDeadline(time.Now().Add(wait))
	if c.closing.Load() { // checked after setting the deadline: Close shortens it for a write that is stuck
		return errClosing
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.sent {
		return errClosing
	}
	op := byte(opText)
	if binary {
		op = opBinary
	}
	return c.frame(op, msg)
}

func (c *Conn) Flush() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.w.Flush()
}

// frame writes one unmasked frame; the lock is held. bufio keeps the first error and repeats it.
func (c *Conn) frame(op byte, msg []byte) error {
	b := append(make([]byte, 0, 10), 0x80|op)
	switch n := len(msg); {
	case n < 126:
		b = append(b, byte(n))
	case n < 1<<16:
		b = binary.BigEndian.AppendUint16(append(b, 126), uint16(n))
	default:
		b = binary.BigEndian.AppendUint64(append(b, 127), uint64(n))
	}
	c.w.Write(b)
	_, err := c.w.Write(msg)
	return err
}

// Close sends a close frame, also while a write is stuck. Reading goes on for a moment until the client has answered.
func (c *Conn) Close(code int, reason string) {
	c.closing.Store(true)
	c.nc.SetWriteDeadline(time.Now().Add(closeWait / 2))
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.sent {
		return
	}
	c.sent = true
	var b []byte
	if code != noStatus {
		b = append(binary.BigEndian.AppendUint16(nil, uint16(code)), reason[:min(len(reason), 123)]...)
	}
	c.frame(opClose, b)
	if c.w.Flush() != nil { // the client does not read: there is no answer to wait for
		c.nc.Close()
		return
	}
	c.nc.SetReadDeadline(time.Now().Add(closeWait))
}

// Finish ends the TCP connection; the reader calls it when it is done. If the client has not answered our close frame yet
// it gets a moment: hanging up with unread data would throw the frame away before it arrives.
func (c *Conn) Finish() {
	defer c.nc.Close()
	c.mu.Lock()
	sent := c.sent
	c.mu.Unlock()
	if !sent || c.gotEnd {
		return
	}
	if half, ok := c.nc.(interface{ CloseWrite() error }); ok {
		half.CloseWrite()
	}
	c.nc.SetReadDeadline(time.Now().Add(closeWait / 2))
	io.CopyN(io.Discard, c.nc, 1<<20)
}
