package app

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"math/big"
	"net"
	"testing"
	"time"
)

// An administrator has to read what to do: renew the certificate, correct the name, or choose another server.
func TestCertificateProblem(t *testing.T) {
	day := 24 * time.Hour
	now := time.Now()
	for _, c := range []struct {
		name     string
		from, to time.Time
		trusted  bool
		want     string
	}{
		{"mail.example.com", now.Add(-90 * day), now.Add(-3 * day), true, "the certificate of mail.example.com ran out on " + now.Add(-3*day).UTC().Format(time.DateOnly)},
		{"mail.example.com", now.Add(5 * day), now.Add(90 * day), true, "the certificate of mail.example.com is not valid before " + now.Add(5*day).UTC().Format(time.DateOnly)},
		{"other.example.com", now.Add(-day), now.Add(day), true, "the certificate of mail.example.com was made for another name"},
		{"mail.example.com", now.Add(-day), now.Add(day), false, "the certificate of mail.example.com does not come from a known authority"},
		{"mail.example.com", now.Add(-day), now.Add(day), true, ""},
	} {
		key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		x := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: c.name}, DNSNames: []string{c.name}, NotBefore: c.from, NotAfter: c.to, IsCA: true, BasicConstraintsValid: true}
		raw, err := x509.CreateCertificate(rand.Reader, x, x, &key.PublicKey, key)
		if err != nil {
			t.Fatal(err)
		}
		known := x509.NewCertPool()
		if leaf, err := x509.ParseCertificate(raw); err != nil {
			t.Fatal(err)
		} else if c.trusted {
			known.AddCert(leaf)
		}
		l, err := tls.Listen("tcp", "127.0.0.1:0", &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{raw}, PrivateKey: key}}})
		if err != nil {
			t.Fatal(err)
		}
		go func() {
			if here, err := l.Accept(); err == nil {
				here.(*tls.Conn).Handshake()
				here.Close()
			}
		}()
		cfg := &signIn{}
		cfg.SMTP.Host = "mail.example.com"
		got := ""
		if there, err := tls.DialWithDialer(&net.Dialer{Timeout: 5 * time.Second}, "tcp", l.Addr().String(), &tls.Config{ServerName: "mail.example.com", RootCAs: known}); err != nil {
			got = mailProblem(cfg, err).Error()
		} else {
			there.Close()
		}
		l.Close()
		if got != c.want {
			t.Errorf("%q, want %q", got, c.want)
		}
	}
}
