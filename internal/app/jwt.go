package app

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math/big"
	"strings"
	"sync"
	"time"
)

var b64 = base64.RawURLEncoding

// Signer signs with ES256 (P-256). The key is derived from BASEHIVE_SECRET; changing the secret invalidates old sessions.
type Signer struct {
	key  *ecdsa.PrivateKey
	kid  string
	iss  string
	mu   sync.RWMutex
	seen map[[32]byte]verified // hash of a token whose signature was right
}

type verified struct {
	c    *Claims // shared: never changed after it was read
	body []byte
}

const maxSeen = 512

func NewSigner(secret, issuer string) (*Signer, error) {
	for i := 0; i < 16; i++ { // the chance of a value out of range is 2^-32; still, try again with a new label
		k, err := ecdsa.ParseRawPrivateKey(elliptic.P256(), derive(secret, "jwt:es256:"+string(rune('a'+i))))
		if err != nil {
			continue
		}
		pub, err := k.PublicKey.Bytes()
		if err != nil {
			return nil, err
		}
		h := sha256.Sum256(pub)
		return &Signer{key: k, kid: hex.EncodeToString(h[:8]), iss: issuer}, nil
	}
	return nil, errors.New("could not derive the signing key")
}

func (s *Signer) JWKS() map[string]any {
	pub, _ := s.key.PublicKey.Bytes() // 0x04 || X || Y
	return map[string]any{"keys": []any{map[string]any{
		"kty": "EC", "crv": "P-256", "alg": "ES256", "use": "sig", "key_ops": []string{"verify"}, "kid": s.kid, "ext": true,
		"x": b64.EncodeToString(pub[1:33]), "y": b64.EncodeToString(pub[33:65]),
	}}}
}

type Claims struct {
	Iss       string          `json:"iss"`
	Sub       string          `json:"sub"`
	Aud       string          `json:"aud"`
	Exp       int64           `json:"exp"`
	Iat       int64           `json:"iat"`
	Email     string          `json:"email"`
	Phone     string          `json:"phone"`
	AppMeta   json.RawMessage `json:"app_metadata"`
	UserMeta  json.RawMessage `json:"user_metadata"`
	Role      string          `json:"role"`
	AAL       string          `json:"aal"`
	AMR       []amr           `json:"amr"`
	SessionID string          `json:"session_id"`
	Anonymous bool            `json:"is_anonymous"`
}

type amr struct {
	Method    string `json:"method"`
	Timestamp int64  `json:"timestamp"`
}

func (s *Signer) Sign(c Claims) (string, error) {
	c.Iss = s.iss
	body, err := json.Marshal(c)
	if err != nil {
		return "", err
	}
	head := b64.EncodeToString([]byte(`{"alg":"ES256","kid":"` + s.kid + `","typ":"JWT"}`))
	in := head + "." + b64.EncodeToString(body)
	h := sha256.Sum256([]byte(in))
	r, v, err := ecdsa.Sign(rand.Reader, s.key, h[:])
	if err != nil {
		return "", err
	}
	sig := make([]byte, 64)
	r.FillBytes(sig[:32])
	v.FillBytes(sig[32:])
	return in + "." + b64.EncodeToString(sig), nil
}

var (
	errToken   = errors.New("invalid token")
	errExpired = errors.New("JWT expired")
)

// Verify accepts only ES256 tokens signed with our own key (the client never gets to choose the algorithm). An app sends
// the same token with every request until it expires, and the signature is most of the work, so good tokens are remembered.
// Expiry is checked every time; whether the session was closed is a question for the caller.
func (s *Signer) Verify(tok string) (*Claims, []byte, error) {
	if len(tok) > 16<<10 {
		return nil, nil, errToken
	}
	k := sha256.Sum256([]byte(tok))
	s.mu.RLock()
	v, ok := s.seen[k]
	s.mu.RUnlock()
	if !ok {
		c, body, err := s.verify(tok)
		if err != nil {
			return nil, nil, err
		}
		v = verified{c, body}
	}
	if time.Now().Unix() >= v.c.Exp {
		return nil, nil, errExpired
	}
	if !ok {
		s.remember(k, v)
	}
	return v.c, v.body, nil
}

func (s *Signer) remember(k [32]byte, v verified) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.seen == nil {
		s.seen = map[[32]byte]verified{}
	}
	if len(s.seen) >= maxSeen { // first the expired ones, then any: the order of a map is random
		now := time.Now().Unix()
		for x, y := range s.seen {
			if now >= y.c.Exp {
				delete(s.seen, x)
			}
		}
		for x := range s.seen {
			if len(s.seen) < maxSeen/2 {
				break
			}
			delete(s.seen, x)
		}
	}
	s.seen[k] = v
}

func (s *Signer) verify(tok string) (*Claims, []byte, error) {
	p := strings.Split(tok, ".")
	if len(p) != 3 {
		return nil, nil, errToken
	}
	var h struct{ Alg, Kid string }
	hb, err := b64.DecodeString(p[0])
	if err != nil || json.Unmarshal(hb, &h) != nil || h.Alg != "ES256" || h.Kid != s.kid {
		return nil, nil, errToken
	}
	sig, err := b64.DecodeString(p[2])
	if err != nil || len(sig) != 64 {
		return nil, nil, errToken
	}
	d := sha256.Sum256([]byte(p[0] + "." + p[1]))
	if !ecdsa.Verify(&s.key.PublicKey, d[:], new(big.Int).SetBytes(sig[:32]), new(big.Int).SetBytes(sig[32:])) {
		return nil, nil, errToken
	}
	body, err := b64.DecodeString(p[1])
	if err != nil {
		return nil, nil, errToken
	}
	var c Claims
	if json.Unmarshal(body, &c) != nil || c.Iss != s.iss || c.Aud != "authenticated" || c.Role != "authenticated" || !isUUID(c.Sub) || !isUUID(c.SessionID) {
		return nil, nil, errToken
	}
	return &c, body, nil
}

func isUUID(s string) bool {
	if len(s) != 36 {
		return false
	}
	for i, c := range s {
		if i == 8 || i == 13 || i == 18 || i == 23 {
			if c != '-' {
				return false
			}
		} else if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f' || c >= 'A' && c <= 'F') {
			return false
		}
	}
	return true
}

func randToken(n int) string {
	b := make([]byte, n)
	rand.Read(b)
	return b64.EncodeToString(b)
}

func newUUID() string {
	b := make([]byte, 16)
	rand.Read(b)
	b[6], b[8] = b[6]&0x0f|0x40, b[8]&0x3f|0x80
	h := hex.EncodeToString(b)
	return h[:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:]
}

func hashToken(t string) []byte { h := sha256.Sum256([]byte(t)); return h[:] }

// seal/open: AES-256-GCM for secrets kept in the database (for example the keys of the backup bucket).
func seal(secret, label string, plain []byte) ([]byte, error) {
	b, err := aes.NewCipher(derive(secret, "enc:"+label))
	if err != nil {
		return nil, err
	}
	g, err := cipher.NewGCMWithRandomNonce(b)
	if err != nil {
		return nil, err
	}
	return g.Seal(nil, nil, plain, []byte(label)), nil
}

func open(secret, label string, sealed []byte) ([]byte, error) {
	b, err := aes.NewCipher(derive(secret, "enc:"+label))
	if err != nil {
		return nil, err
	}
	g, err := cipher.NewGCMWithRandomNonce(b)
	if err != nil {
		return nil, err
	}
	return g.Open(nil, nil, bytes.Clone(sealed), []byte(label))
}
