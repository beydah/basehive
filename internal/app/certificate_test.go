package app

import (
	"crypto/tls"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

// The real protocol, against Pebble, the test server of Let's Encrypt (docs/development.md). It looks for ACME_TEST_DOMAIN on port 5002.
func TestCertificate(t *testing.T) {
	authority, domain := os.Getenv("ACME_TEST_URL"), os.Getenv("ACME_TEST_DOMAIN")
	if authority == "" {
		t.Skip("set ACME_TEST_URL and ACME_TEST_DOMAIN")
	}
	dir := t.TempDir()
	open := func() *Certificate {
		c, err := NewCertificate(domain, authority, dir)
		if err != nil {
			t.Fatal(err)
		}
		c.client.HTTPClient = &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}}} // Pebble signs its own address itself
		return c
	}
	c := open()
	if !c.renewAt().IsZero() {
		t.Fatal("there is no certificate yet")
	}
	s := &http.Server{Addr: ":5002", Handler: c.Port80()}
	go s.ListenAndServe()
	defer s.Close()
	time.Sleep(100 * time.Millisecond)
	if err := c.obtain(t.Context()); err != nil {
		t.Fatal(err)
	}
	first := c.current.Load().Leaf
	if left := time.Until(c.renewAt()); left < time.Hour || len(c.answers) != 0 {
		t.Fatal("renewal is due in", left, c.answers)
	}
	// The next start finds the certificate; a renewal replaces it
	c = open()
	if c.current.Load() == nil || !c.current.Load().Leaf.Equal(first) {
		t.Fatal("the certificate was not stored")
	}
	s.Handler = nil
	s.Close()
	s = &http.Server{Addr: ":5002", Handler: c.Port80()}
	go s.ListenAndServe()
	defer s.Close()
	time.Sleep(100 * time.Millisecond)
	if err := c.obtain(t.Context()); err != nil {
		t.Fatal(err)
	}
	if c.current.Load().Leaf.Equal(first) {
		t.Fatal("the certificate was not renewed")
	}
	// A browser sees this certificate under this name only
	web := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, r.Proto) }))
	web.Listener = tls.NewListener(web.Listener, c.TLS())
	web.Start()
	defer web.Close()
	for name, ok := range map[string]bool{domain: true, strings.ToUpper(domain): true, "other.test": false, "": false} {
		conn, err := tls.Dial("tcp", web.Listener.Addr().String(), &tls.Config{ServerName: name, InsecureSkipVerify: true})
		if (err == nil) != ok {
			t.Errorf("%q: %v", name, err)
		}
		if err == nil {
			conn.Close()
		}
	}
}

func TestPort80(t *testing.T) {
	c, err := NewCertificate("db.example.com", "https://ca.example/dir", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	get := func(host, path string) *http.Response {
		w := httptest.NewRecorder()
		r := httptest.NewRequest("GET", path, nil)
		r.Host = host
		c.Port80().ServeHTTP(w, r)
		return w.Result()
	}
	c.answers["/.well-known/acme-challenge/x"] = "x.y"
	if b, _ := io.ReadAll(get("db.example.com", "/.well-known/acme-challenge/x").Body); string(b) != "x.y" {
		t.Errorf("answer: %s", b)
	}
	if s := get("db.example.com", "/").StatusCode; s != 503 {
		t.Error("without a certificate:", s)
	}
	c.current.Store(&tls.Certificate{})
	if r := get("DB.example.com:80", "/a?b=c"); r.StatusCode != 308 || r.Header.Get("Location") != "https://db.example.com/a?b=c" {
		t.Error(r.StatusCode, r.Header)
	}
	if s := get("192.0.2.1", "/").StatusCode; s != 404 {
		t.Error("another name:", s)
	}
	if _, err := NewCertificate("db.example.com", "http://ca.example/dir", t.TempDir()); err == nil {
		t.Error("a certificate authority without https was accepted")
	}
}
