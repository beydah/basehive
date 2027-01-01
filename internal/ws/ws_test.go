package ws

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"
)

// echo sends every message back, as the Autobahn suite expects it.
func echo(limit int) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := Accept(w, r, limit)
		if err != nil {
			return
		}
		defer c.Finish()
		for {
			bin, b, err := c.Read(10 * time.Second)
			if err != nil || c.Write(bin, b, 10*time.Second) != nil || c.Flush() != nil {
				return
			}
		}
	})
}

// TestAutobahn keeps an echo server open for the Autobahn suite: AUTOBAHN=:9001 go test -run Autobahn -timeout 0 ./internal/ws
func TestAutobahn(t *testing.T) {
	addr := os.Getenv("AUTOBAHN")
	if addr == "" {
		t.Skip("set AUTOBAHN to an address")
	}
	t.Fatal(http.ListenAndServe(addr, echo(32<<20)))
}

type client struct {
	t *testing.T
	net.Conn
	r *bufio.Reader
}

const handshake = "GET / HTTP/1.1\r\nHost: x\r\nConnection: keep-alive, Upgrade\r\nUpgrade: WebSocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n"

func dial(t *testing.T, h http.Handler) *client {
	t.Helper()
	s := httptest.NewServer(h)
	nc, err := net.Dial("tcp", s.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { nc.Close(); s.Close() })
	nc.SetDeadline(time.Now().Add(10 * time.Second))
	io.WriteString(nc, handshake)
	c := &client{t, nc, bufio.NewReader(nc)}
	res, err := http.ReadResponse(c.r, nil)
	if err != nil {
		t.Fatal(err)
	}
	// The key and its answer are the example in RFC 6455, section 1.3
	if res.StatusCode != 101 || res.Header.Get("Sec-Websocket-Accept") != "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=" {
		t.Fatalf("handshake: %d %v", res.StatusCode, res.Header)
	}
	return c
}

func frame(first byte, size int, payload []byte) []byte {
	b := []byte{first}
	switch {
	case size < 126:
		b = append(b, 0x80|byte(size))
	case size < 1<<16:
		b = binary.BigEndian.AppendUint16(append(b, 0x80|126), uint16(size))
	default:
		b = binary.BigEndian.AppendUint64(append(b, 0x80|127), uint64(size))
	}
	mask := [4]byte{1, 2, 3, 4}
	p := bytes.Clone(payload)
	unmask(p, mask)
	return append(append(b, mask[:]...), p...)
}

func (c *client) send(first byte, payload string) {
	c.Write(frame(first, len(payload), []byte(payload)))
}

func (c *client) next() (op byte, msg []byte) {
	c.t.Helper()
	var h [2]byte
	if _, err := io.ReadFull(c.r, h[:]); err != nil {
		c.t.Fatal(err)
	}
	n := uint64(h[1])
	switch h[1] {
	case 126:
		var b [2]byte
		io.ReadFull(c.r, b[:])
		n = uint64(binary.BigEndian.Uint16(b[:]))
	case 127:
		var b [8]byte
		io.ReadFull(c.r, b[:])
		n = binary.BigEndian.Uint64(b[:])
	}
	msg = make([]byte, n)
	if _, err := io.ReadFull(c.r, msg); err != nil {
		c.t.Fatal(err)
	}
	if h[0]&0x80 == 0 {
		c.t.Fatal("the server never splits messages")
	}
	return h[0] & 0x0f, msg
}

func (c *client) wantClose(code int) {
	c.t.Helper()
	op, b := c.next()
	if op != opClose {
		c.t.Fatalf("want close %d, got frame %d %q", code, op, b)
	}
	if got := int(binary.BigEndian.Uint16(b)); got != code {
		c.t.Fatalf("want close %d, got %d %s", code, got, b[2:])
	}
}

func TestHandshakeRefusals(t *testing.T) {
	s := httptest.NewServer(echo(100))
	defer s.Close()
	for _, x := range []struct {
		from, to string
		code     int
	}{
		{"Upgrade: WebSocket", "Upgrade: h2c", 426},
		{"Connection: keep-alive, Upgrade", "Connection: keep-alive", 426},
		{"Version: 13", "Version: 8", 400},
		{"dGhlIHNhbXBsZSBub25jZQ==", "short", 400},
		{"GET", "POST", 405},
	} {
		nc, err := net.Dial("tcp", s.Listener.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		io.WriteString(nc, strings.Replace(handshake, x.from, x.to, 1))
		res, err := http.ReadResponse(bufio.NewReader(nc), nil)
		if err != nil || res.StatusCode != x.code {
			t.Errorf("%s: %v %v", x.to, res, err)
		}
		nc.Close()
	}
}

func TestMessages(t *testing.T) {
	c := dial(t, echo(1<<20))
	for _, n := range []int{0, 1, 125, 126, 65535, 65536, 200_001} {
		msg := strings.Repeat("ş", n/2) + strings.Repeat("x", n%2)
		go c.send(0x80|opText, msg)
		if op, b := c.next(); op != opText || string(b) != msg {
			t.Fatalf("%d bytes came back as %d bytes in frame %d", n, len(b), op)
		}
	}
	// Fragments, with a ping between them that is answered first
	c.send(opBinary, "a")
	c.send(opContinue, "b")
	c.send(0x80|opPing, "still there?")
	c.send(0x80|opContinue, "c")
	if op, b := c.next(); op != opPong || string(b) != "still there?" {
		t.Fatal(op, string(b))
	}
	if op, b := c.next(); op != opBinary || string(b) != "abc" {
		t.Fatal(op, string(b))
	}
	c.send(0x80|opClose, "\x03\xe8bye")
	c.wantClose(1000)
	if _, err := c.r.ReadByte(); err != io.EOF {
		t.Fatal("the connection is still open:", err)
	}
}

func TestBrokenRules(t *testing.T) {
	for name, x := range map[string]struct {
		send []byte
		code int
	}{
		"reserved bit":         {frame(0xC1, 1, []byte("a")), ProtocolError},
		"unknown frame":        {frame(0x83, 1, []byte("a")), ProtocolError},
		"unknown control":      {frame(0x8B, 0, nil), ProtocolError},
		"no mask":              {[]byte{0x81, 1, 'a'}, ProtocolError},
		"split ping":           {frame(opPing, 0, nil), ProtocolError},
		"long ping":            {frame(0x80|opPing, 126, nil), ProtocolError},
		"nothing to continue":  {frame(0x80, 1, []byte("a")), ProtocolError},
		"message in a message": {append(frame(opText, 1, []byte("a")), frame(0x81, 1, []byte("b"))...), ProtocolError},
		"long form of 5":       {[]byte{0x81, 0x80 | 126, 0, 5, 0, 0, 0, 0}, ProtocolError},
		"huge length":          {[]byte{0x81, 0x80 | 127, 0x80, 0, 0, 0, 0, 0, 0, 0}, ProtocolError},
		"too big":              {frame(0x82, 1001, nil), TooBig},
		"too big in pieces":    {append(frame(opBinary, 600, make([]byte, 600)), frame(0x80, 600, nil)...), TooBig},
		"not UTF-8":            {frame(0x81, 2, []byte("\xc3\x28")), InvalidPayload},
		"half a close code":    {frame(0x88, 1, []byte("a")), ProtocolError},
		"close code 1005":      {frame(0x88, 2, []byte{0x03, 0xed}), ProtocolError},
		"close reason":         {frame(0x88, 4, []byte{0x03, 0xe8, 0xc3, 0x28}), InvalidPayload},
	} {
		t.Run(name, func(t *testing.T) {
			c := dial(t, echo(1000))
			c.Write(append(x.send, make([]byte, 5000)...)) // the close frame must arrive although data is waiting
			c.wantClose(x.code)
		})
	}
}

func TestEmptyClose(t *testing.T) {
	c := dial(t, echo(10))
	c.send(0x80|opClose, "")
	if op, b := c.next(); op != opClose || len(b) != 0 {
		t.Fatal(op, b)
	}
}

// Close must get through while a write waits for a client that does not read.
func TestCloseWhileStuck(t *testing.T) {
	done := make(chan time.Duration, 1)
	dial(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := Accept(w, r, 100)
		if err != nil {
			return
		}
		var wg sync.WaitGroup
		wg.Go(func() {
			for c.Write(true, make([]byte, 1<<20), time.Minute) == nil {
			}
		})
		time.Sleep(300 * time.Millisecond)
		begin := time.Now()
		c.Close(GoingAway, "")
		c.Read(time.Minute)
		c.Finish()
		wg.Wait()
		done <- time.Since(begin)
	}))
	if d := <-done; d > closeWait {
		t.Fatal("took", d)
	}
}

func FuzzRead(f *testing.F) {
	f.Add(frame(0x81, 5, []byte("hello")))
	f.Add(append(frame(opText, 1, []byte("a")), frame(0x80, 1, []byte("b"))...))
	f.Add(frame(0x88, 2, []byte{0x03, 0xe8}))
	f.Add([]byte{0x82, 0xff, 0, 0, 0, 0, 0, 1, 0, 0, 1, 2, 3, 4})
	f.Fuzz(func(t *testing.T, in []byte) {
		a, b := net.Pipe()
		go func() { b.Write(in); b.Close() }()
		go io.Copy(io.Discard, b)
		c := &Conn{nc: a, r: bufio.NewReader(a), w: bufio.NewWriter(a), limit: 1 << 10}
		defer c.Finish()
		for {
			_, msg, err := c.Read(time.Second)
			if err != nil {
				if e, ok := errors.AsType[net.Error](err); ok && e.Timeout() {
					t.Fatal("hangs")
				}
				return
			}
			if len(msg) > 1<<10 {
				t.Fatal("limit ignored")
			}
		}
	})
}

func BenchmarkUnmask(b *testing.B) {
	buf := make([]byte, 16<<10)
	b.SetBytes(int64(len(buf)))
	for b.Loop() {
		unmask(buf, [4]byte{1, 2, 3, 4})
	}
}
