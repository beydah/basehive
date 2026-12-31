package app

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"io/fs"
	"mime"
	"net/http"
	"os"
	"path"
	"strings"
	"sync"
)

//go:embed panel
var panelFS embed.FS

const panelCSP = "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"

// panelFiles serves the panel below an address that contains the hash of its content: /assets/<hash>/shell.js. Browsers
// keep such files forever and never ask again; a new version has new addresses. Modules import each other with
// relative paths, so nothing has to be built. During development (BASEHIVE_PANEL_DIR) files are read from disk every time.
type panelFiles struct {
	fsys fs.FS
	live bool
	hash string
	page []byte
	gz   sync.Map // name -> compressed content, filled on first use
}

func newPanelFiles() *panelFiles {
	sub, _ := fs.Sub(panelFS, "panel")
	p := &panelFiles{fsys: sub, hash: "dev"}
	if d := env("PANEL_DIR", ""); d != "" {
		p.fsys, p.live = os.DirFS(d), true
		return p
	}
	sum := sha256.New()
	fs.WalkDir(sub, ".", func(name string, d fs.DirEntry, err error) error {
		if err == nil && !d.IsDir() {
			b, _ := fs.ReadFile(sub, name)
			sum.Write([]byte(name))
			sum.Write(b)
		}
		return err
	})
	p.hash = hex.EncodeToString(sum.Sum(nil))[:12]
	p.page = p.index()
	return p
}

func (p *panelFiles) index() []byte {
	b, _ := fs.ReadFile(p.fsys, "index.html")
	return bytes.ReplaceAll(b, []byte(`"assets/`), []byte(`"assets/`+p.hash+`/`))
}

func (p *panelFiles) compressed(name string, b []byte) []byte {
	if v, ok := p.gz.Load(name); ok {
		return v.([]byte)
	}
	var out bytes.Buffer
	z, _ := gzip.NewWriterLevel(&out, gzip.BestCompression)
	z.Write(b)
	z.Close()
	p.gz.Store(name, out.Bytes())
	return out.Bytes()
}

func (p *panelFiles) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		h.Set("Allow", "GET, HEAD")
		w.WriteHeader(405)
		return
	}
	h.Set("Content-Security-Policy", panelCSP)
	h.Set("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
	h.Set("X-Robots-Tag", "noindex, nofollow")
	h.Set("Cache-Control", "no-cache")
	switch r.URL.Path {
	case "/":
		h.Set("Content-Type", "text/html; charset=utf-8")
		if p.live {
			w.Write(p.index())
			return
		}
		h.Set("ETag", `"`+p.hash+`"`)
		if r.Header.Get("If-None-Match") == `"`+p.hash+`"` {
			w.WriteHeader(304)
			return
		}
		w.Write(p.page)
		return
	case "/robots.txt":
		w.Write([]byte("User-agent: *\nDisallow: /\n"))
		return
	}
	name, ok := strings.CutPrefix(r.URL.Path, "/assets/"+p.hash+"/")
	if !ok || !fs.ValidPath(name) {
		h.Set("Cache-Control", "no-store") // an open page of an older version: it notices the 404 and reloads
		http.Error(w, "not found", 404)
		return
	}
	b, err := fs.ReadFile(p.fsys, "assets/"+name)
	if err != nil {
		h.Set("Cache-Control", "no-store")
		http.Error(w, "not found", 404)
		return
	}
	if !p.live {
		h.Set("Cache-Control", "public, max-age=31536000, immutable")
	}
	ext := path.Ext(name)
	t := map[string]string{".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml", ".sql": "text/plain; charset=utf-8", ".woff2": "font/woff2"}[ext]
	if t == "" {
		t = mime.TypeByExtension(ext)
	}
	h.Set("Content-Type", t)
	if ext != ".woff2" && !p.live {
		h.Set("Vary", "Accept-Encoding")
		if strings.Contains(r.Header.Get("Accept-Encoding"), "gzip") {
			h.Set("Content-Encoding", "gzip")
			b = p.compressed(name, b)
		}
	}
	w.Write(b)
}

func panelRoutes(m *http.ServeMux) { m.Handle("/", newPanelFiles()) }
