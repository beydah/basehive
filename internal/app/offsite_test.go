package app

import (
	"bytes"
	"errors"
	"io"
	"strings"
	"testing"
	"time"
)

func TestSealStream(t *testing.T) {
	for _, n := range []int{0, 1, sealBlock - 1, sealBlock, sealBlock + 1, 3 * sealBlock, 3*sealBlock + 7} {
		plain := bytes.Repeat([]byte("0123456789abcdef"), n/16+1)[:n]
		var enc, dec bytes.Buffer
		if err := sealStream(&enc, bytes.NewReader(plain), "secret"); err != nil {
			t.Fatal(n, err)
		}
		if err := openStream(&dec, bytes.NewReader(enc.Bytes()), "secret"); err != nil || !bytes.Equal(dec.Bytes(), plain) {
			t.Fatalf("%d bytes did not survive: %v", n, err)
		}
		if err := openStream(io.Discard, bytes.NewReader(enc.Bytes()), "other"); err == nil {
			t.Fatal("opened with another secret")
		}
		if n > sealBlock { // without the last block, with a flipped byte
			first := len(sealMagic) + 16 + 4 + sealBlock + 16
			if err := openStream(io.Discard, bytes.NewReader(enc.Bytes()[:first]), "secret"); err == nil {
				t.Fatal("a cut copy was accepted")
			}
		}
		b := bytes.Clone(enc.Bytes())
		b[len(b)-1] ^= 1
		if err := openStream(io.Discard, bytes.NewReader(b), "secret"); err == nil {
			t.Fatal("a changed copy was accepted")
		}
	}
}

// Test vectors of RFC 6238 (SHA-1), last 6 digits
func TestTOTP(t *testing.T) {
	key := []byte("12345678901234567890")
	for at, want := range map[int64]string{59: "287082", 1111111109: "081804", 1111111111: "050471", 1234567890: "005924", 2000000000: "279037", 20000000000: "353130"} {
		if got := totpCode(key, at/30); got != want {
			t.Errorf("%d: want %s, got %s", at, want, got)
		}
		if _, ok := totpStep(key, want, time.Unix(at+29, 0)); !ok {
			t.Errorf("%d: a clock 29 seconds off was refused", at)
		}
		if _, ok := totpStep(key, want, time.Unix(at+90, 0)); ok {
			t.Errorf("%d: an old code was accepted", at)
		}
	}
}

func TestReturnURL(t *testing.T) {
	c := &signIn{signInSettings: signInSettings{SiteURL: "https://app.example.com", Redirects: []string{"https://*.preview.example.com/**", "https://docs.example.com/a/*", "myapp://callback", "http://localhost:3000/**"}}}
	for want, ok := range map[string]bool{"https://app.example.com/x?y=1": true, "https://a.preview.example.com/x/y": true, "https://docs.example.com/a/b": true, "https://docs.example.com/a/b/c": false,
		"myapp://callback": true, "myapp://callback2": false, "http://localhost:3000/": true, "http://localhost:3001/": false, "https://evil.com/.preview.example.com/": false, "https://app.example.com@evil.com/": false,
		"https://app.example.com.evil.com/": false, "http://app.example.com/": false, "javascript:alert(1)": false, "//evil.com": false, "https://evil.com\\@a.preview.example.com/": false, "https://evil.com#.preview.example.com/": false} {
		if got := c.returnURL(want) == want; got != ok {
			t.Errorf("%s: want %v", want, ok)
		}
	}
	for _, p := range []string{"*", "https://**", "https://*", "https://*.com/**", "https://exam*ple.com/", "javascript://x", "https://a.com**", "https://user@a.com/", "ftp"} {
		if checkReturnPattern(p) == nil {
			t.Errorf("%s was accepted", p)
		}
	}
}

func TestMail(t *testing.T) {
	c := &signIn{signInSettings: signInSettings{SenderName: "Böoks, Inc.", SenderEmail: "a@example.com"}}
	b := string(message{to: "b@example.com", subject: "Grüße\r\nBcc: x@example.com", text: "t", html: "<p>é</p>"}.bytes(c))
	head, _, _ := strings.Cut(b, "\r\n\r\n")
	if strings.Contains(head, "\r\nBcc:") || !strings.Contains(head, "To: <b@example.com>") {
		t.Error("header injection:\n" + head)
	}
}

type failingReader struct{ left int }

func (r *failingReader) Read(p []byte) (int, error) {
	if r.left == 0 {
		return 0, errors.New("disk error")
	}
	n := min(len(p), r.left)
	r.left -= n
	return n, nil
}

// A read error must never look like the end of the file, wherever it happens.
func TestSealReadError(t *testing.T) {
	for _, n := range []int{0, 10, sealBlock - 1, sealBlock, sealBlock + 1, 2 * sealBlock} {
		if err := sealStream(io.Discard, &failingReader{n}, "secret"); err == nil {
			t.Errorf("a read error after %d bytes was not reported", n)
		}
	}
}
