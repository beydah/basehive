package app

import (
	"net/url"
	"strings"
	"testing"
	"time"
)

func TestCodePause(t *testing.T) {
	for failed, want := range map[int]time.Duration{0: 0, 1: 0, 4: 0, 5: 15 * time.Minute, 6: 0, 9: 0, 10: 30 * time.Minute, 15: time.Hour, 25: 4 * time.Hour, 5000: 4 * time.Hour} {
		if got := codePause(failed); got != want {
			t.Errorf("after %d wrong codes: %s, want %s", failed, got, want)
		}
	}
}

func TestTotpURI(t *testing.T) {
	secret := strings.Repeat("A", 32)
	for _, x := range []struct{ issuer, who string }{{"My shop", "ada@example.com"}, {"Ünlü çiçekçi", strings.Repeat("ş", 120) + "@example.com"}, {"a&b?c#d/e", "x+y&z@example.com"}} {
		s := totpURI(x.issuer, x.who, secret)
		u, err := url.Parse(s)
		if err != nil || len(s) > qrMax {
			t.Fatalf("%s: %v, %d characters", s, err, len(s))
		}
		issuer, who, _ := strings.Cut(strings.TrimPrefix(u.Path, "/"), ":")
		if q := u.Query(); q.Get("secret") != secret || q.Get("issuer") != x.issuer || issuer != x.issuer {
			t.Errorf("%s says %q %q", s, issuer, q)
		}
		if short, cut := strings.CutSuffix(who, "…"); !strings.HasPrefix(x.who, short) || !cut && who != x.who {
			t.Errorf("%s names %q", s, who)
		}
		if _, err := qrMatrix(s); err != nil {
			t.Error(err)
		}
	}
	if _, err := qrMatrix(totpURI(strings.Repeat("ş", 50), "ada@example.com", secret)); err == nil {
		t.Error("an address that is too long must not become a broken picture")
	}
}
