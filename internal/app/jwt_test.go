package app

import (
	"strings"
	"testing"
	"time"
)

func TestVerify(t *testing.T) {
	a, _ := NewSigner("one secret", "https://a.example.com")
	b, _ := NewSigner("another secret", "https://a.example.com")
	claims := func(exp time.Duration) Claims {
		return Claims{Sub: newUUID(), SessionID: newUUID(), Aud: "authenticated", Role: "authenticated", Exp: time.Now().Add(exp).Unix()}
	}
	good, _ := a.Sign(claims(time.Hour))
	for range 2 { // the second time from memory
		c, body, err := a.Verify(good)
		if err != nil || c.Role != "authenticated" || !strings.Contains(string(body), c.Sub) {
			t.Fatal("a good token was refused:", err)
		}
	}
	p := strings.Split(good, ".")
	other, _ := a.Sign(claims(time.Hour))
	foreign, _ := b.Sign(claims(time.Hour))
	for name, tok := range map[string]string{
		"payload of another token": p[0] + "." + strings.Split(other, ".")[1] + "." + p[2],
		"no signature":             p[0] + "." + p[1] + ".",
		"algorithm none":           b64.EncodeToString([]byte(`{"alg":"none"}`)) + "." + p[1] + ".",
		"signed with another key":  foreign,
		"nothing":                  "",
		"one character changed":    good[:len(good)-3] + "AAA",
	} {
		if _, _, err := a.Verify(tok); err != errToken {
			t.Errorf("%s: %v", name, err)
		}
	}
	short, _ := a.Sign(claims(time.Second))
	if _, _, err := a.Verify(short); err != nil {
		t.Fatal(err)
	}
	time.Sleep(1100 * time.Millisecond)
	if _, _, err := a.Verify(short); err != errExpired {
		t.Error("an expired token was accepted from memory:", err)
	}
	for range maxSeen * 2 {
		tok, _ := a.Sign(claims(time.Hour))
		a.Verify(tok)
	}
	if len(a.seen) > maxSeen {
		t.Error("the memory grows without limit:", len(a.seen))
	}
}
