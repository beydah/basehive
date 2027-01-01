package app

import (
	"context"
	"net/http/httptest"
	"testing"
)

func TestVisitorHeader(t *testing.T) {
	for sent, want := range map[string]string{"203.0.113.7": "203.0.113.7", "203.0.113.7, 203.0.113.8": "203.0.113.8", "::ffff:203.0.113.7": "203.0.113.7",
		"2001:db8::1": "2001:db8::1", "fe80::1%anything": "fe80::1", "": "198.51.100.1", "unknown": "198.51.100.1", "203.0.113.7:80": "198.51.100.1", "203.0.113.7, x": "198.51.100.1"} {
		r := httptest.NewRequest("POST", "/", nil)
		r = r.WithContext(context.WithValue(r.Context(), clientKey, client{IP: mustAddr("198.51.100.1"), Via: viaProxy}))
		r.Header.Set("Sb-Forwarded-For", sent)
		if c := clientFrom(forVisitor(r).Context()); c.IP.String() != want || c.Via != viaProxy {
			t.Errorf("%q: %s, want %s", sent, c.IP, want)
		}
	}
}

func TestFullMailQueue(t *testing.T) {
	m := newMailer()
	for range cap(m.queue) {
		m.add(message{})
	}
	if m.lastError() != "" {
		t.Error("an error although every email fits")
	}
	m.add(message{})
	if m.lastError() == "" || int(m.pending.Load()) != cap(m.queue) {
		t.Error("an email was dropped without a word")
	}
}
