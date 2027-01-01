package app

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/crypto/acme"
)

// Certificate gets and renews the certificate of one domain from Let's Encrypt (RFC 8555, http-01).
// golang.org/x/crypto/acme/autocert would do the same, at the price of one more module.
type Certificate struct {
	domain, dir string
	client      *acme.Client
	current     atomic.Pointer[tls.Certificate]
	mu          sync.Mutex
	answers     map[string]string // path -> what the certificate authority expects there
}

// NewCertificate uses the files of an earlier run if there are any. Turning HTTPS on accepts the terms of the certificate authority.
func NewCertificate(domain, authority, dataDir string) (*Certificate, error) {
	u, err := url.Parse(authority)
	if err != nil || u.Scheme != "https" || u.Host == "" {
		return nil, errors.New("BASEHIVE_ACME_URL must be an https address")
	}
	// One folder per authority: a certificate from a test server is not taken for a real one
	c := &Certificate{domain: domain, dir: filepath.Join(dataDir, "certificates", strings.ReplaceAll(u.Host, ":", "_")), answers: map[string]string{}}
	if err := os.MkdirAll(c.dir, 0o700); err != nil {
		return nil, err
	}
	key, err := c.accountKey()
	if err != nil {
		return nil, err
	}
	c.client = &acme.Client{Key: key, DirectoryURL: authority, UserAgent: "basehive"}
	if b, err := os.ReadFile(c.file()); err == nil {
		x, err := tls.X509KeyPair(b, b)
		if err == nil {
			c.current.Store(&x)
		} else {
			slog.Warn("the stored certificate cannot be used, asking for a new one", "error", err)
		}
	}
	return c, nil
}

func (c *Certificate) file() string { return filepath.Join(c.dir, c.domain+".pem") }

func (c *Certificate) accountKey() (*ecdsa.PrivateKey, error) {
	name := filepath.Join(c.dir, "account.pem")
	if b, err := os.ReadFile(name); err == nil {
		p, _ := pem.Decode(b)
		if p == nil {
			return nil, errors.New(name + " is not a key")
		}
		return x509.ParseECPrivateKey(p.Bytes)
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	b, err := keyPEM(key)
	if err != nil {
		return nil, err
	}
	return key, writeWhole(name, b)
}

func keyPEM(k *ecdsa.PrivateKey) ([]byte, error) {
	b, err := x509.MarshalECPrivateKey(k)
	return pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: b}), err
}

// writeWhole leaves either the old file or the new one, never half of it.
func writeWhole(name string, b []byte) error {
	if err := os.WriteFile(name+".new", b, 0o600); err != nil {
		return err
	}
	return os.Rename(name+".new", name)
}

// TLS is the setting of the HTTPS server. Only the one domain is answered.
func (c *Certificate) TLS() *tls.Config {
	return &tls.Config{MinVersion: tls.VersionTLS12, NextProtos: []string{"h2", "http/1.1"},
		GetCertificate: func(i *tls.ClientHelloInfo) (*tls.Certificate, error) {
			if x := c.current.Load(); x != nil && strings.EqualFold(strings.TrimSuffix(i.ServerName, "."), c.domain) {
				return x, nil
			}
			return nil, errors.New("no certificate for this name")
		}}
}

// Port80 answers the certificate authority and sends everybody else to HTTPS.
func (c *Certificate) Port80() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c.mu.Lock()
		answer := c.answers[r.URL.Path]
		c.mu.Unlock()
		host, _, _ := strings.Cut(r.Host, ":")
		switch {
		case answer != "":
			w.Header().Set("Content-Type", "text/plain")
			fmt.Fprint(w, answer)
		case !strings.EqualFold(host, c.domain):
			http.NotFound(w, r)
		case c.current.Load() == nil:
			w.Header().Set("Retry-After", "15")
			http.Error(w, "The certificate for this address is not ready yet. Try again in a moment.", http.StatusServiceUnavailable)
		default:
			w.Header().Set("Connection", "close")
			http.Redirect(w, r, "https://"+c.domain+r.URL.RequestURI(), http.StatusPermanentRedirect)
		}
	})
}

// renewAt is when two thirds of the lifetime are over: 60 days for 90, and it still fits when lifetimes get shorter.
func (c *Certificate) renewAt() time.Time {
	x := c.current.Load()
	if x == nil || x.Leaf == nil || x.Leaf.VerifyHostname(c.domain) != nil {
		return time.Time{}
	}
	return x.Leaf.NotBefore.Add(x.Leaf.NotAfter.Sub(x.Leaf.NotBefore) * 2 / 3)
}

// Run keeps the certificate fresh until ctx ends. Let's Encrypt allows five failures an hour, the pauses stay below that.
func (c *Certificate) Run(ctx context.Context) {
	for pause := time.Minute; ; {
		wait := min(time.Until(c.renewAt()), 6*time.Hour) // not longer: the clock of a sleeping machine stands still
		if wait <= 0 {
			if err := c.obtain(ctx); err == nil {
				slog.Info("certificate received", "domain", c.domain, "expires", c.current.Load().Leaf.NotAfter.Format(time.DateOnly))
				pause = time.Minute
				continue
			} else if ctx.Err() == nil {
				slog.Warn("no certificate yet: the domain must point to this server and port 80 must be open to the internet", "domain", c.domain, "error", err, "next_try", pause.String())
			}
			wait, pause = pause, min(pause*4, 6*time.Hour)
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
	}
}

func (c *Certificate) obtain(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	if _, err := c.client.Register(ctx, &acme.Account{}, acme.AcceptTOS); err != nil && !errors.Is(err, acme.ErrAccountAlreadyExists) {
		return fmt.Errorf("account: %w", err)
	}
	order, err := c.client.AuthorizeOrder(ctx, acme.DomainIDs(c.domain))
	if err != nil {
		return fmt.Errorf("order: %w", err)
	}
	for _, u := range order.AuthzURLs {
		if err := c.prove(ctx, u); err != nil {
			return err
		}
	}
	address := order.URI
	if order, err = c.client.WaitOrder(ctx, address); err != nil {
		return fmt.Errorf("order: %w", err)
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return err
	}
	request, err := x509.CreateCertificateRequest(rand.Reader, &x509.CertificateRequest{DNSNames: []string{c.domain}}, key)
	if err != nil {
		return err
	}
	chain, _, err := c.client.CreateOrderCert(ctx, order.FinalizeURL, request, true)
	if err != nil { // an authority may need a moment and not repeat where the order is; the client gives up then, we know the address
		if done, e := c.client.WaitOrder(ctx, address); e == nil && done.CertURL != "" {
			chain, err = c.client.FetchCert(ctx, done.CertURL, true)
		}
	}
	if err != nil {
		return fmt.Errorf("certificate: %w", err)
	}
	b, err := keyPEM(key)
	if err != nil {
		return err
	}
	for _, x := range chain {
		b = append(b, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: x})...)
	}
	x, err := tls.X509KeyPair(b, b) // also checks that the certificate belongs to the key
	if err != nil {
		return err
	}
	if err := x.Leaf.VerifyHostname(c.domain); err != nil {
		return err
	}
	if !time.Now().Before(x.Leaf.NotAfter) {
		return errors.New("the certificate has already expired: is the clock of this server right?")
	}
	if err := writeWhole(c.file(), b); err != nil {
		slog.Warn("the certificate could not be stored", "error", err) // it works until the next start
	}
	c.current.Store(&x)
	return nil
}

// prove shows that the domain leads here: the authority fetches an answer over port 80.
func (c *Certificate) prove(ctx context.Context, u string) error {
	a, err := c.client.GetAuthorization(ctx, u)
	if err != nil || a.Status == acme.StatusValid {
		return err
	}
	for _, x := range a.Challenges {
		if x.Type != "http-01" {
			continue
		}
		answer, err := c.client.HTTP01ChallengeResponse(x.Token)
		if err != nil {
			return err
		}
		path := c.client.HTTP01ChallengePath(x.Token)
		c.mu.Lock()
		c.answers[path] = answer
		c.mu.Unlock()
		defer func() { c.mu.Lock(); delete(c.answers, path); c.mu.Unlock() }()
		if _, err := c.client.Accept(ctx, x); err != nil {
			return fmt.Errorf("proof: %w", err)
		}
		if _, err := c.client.WaitAuthorization(ctx, a.URI); err != nil {
			return fmt.Errorf("proof: %w", err)
		}
		return nil
	}
	return errors.New("the certificate authority does not offer http-01")
}
