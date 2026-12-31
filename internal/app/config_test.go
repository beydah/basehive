package app

import (
	"net/netip"
	"testing"
)

var mustAddr = netip.MustParseAddr

func TestFirstAccess(t *testing.T) {
	proxy := func(ip string) client { return client{IP: mustAddr(ip), Via: viaProxy} }
	for _, x := range []struct {
		v, ip string
		ok    bool
	}{{"", "198.51.100.9", true}, {"all", "198.51.100.9", true}, {"internal", "198.51.100.9", false}, {"203.0.113.7, 10.0.0.0/8", "203.0.113.7", true}, {"203.0.113.7", "198.51.100.9", false}} {
		r := firstAccess(x.v)
		if err := r.compile(); err != nil {
			t.Fatal(x.v, err)
		}
		if r.Allows(proxy(x.ip)) != x.ok {
			t.Errorf("%q for %s: want %v", x.v, x.ip, x.ok)
		}
	}
	r := firstAccess("broken")
	if r.compile() == nil {
		t.Error("a broken list was accepted")
	}
}
