package relay

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io/fs"
	"mime"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
)

const fallbackShellHTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>CodexHost Relay v2</title>
<style>
body{margin:0;min-height:100vh;display:grid;place-items:center;font-family:ui-sans-serif,system-ui,-apple-system,sans-serif;background:#0f1115;color:#e6e8ec}
main{max-width:460px;padding:24px;border:1px solid #262b36;border-radius:12px;background:#161a22}
h1{margin:0 0 8px;font-size:18px}
p{margin:0;color:#9aa3b2;font-size:14px;line-height:1.5}
code{color:#d5dce6}
</style>
</head>
<body>
<main>
<h1>CodexHost Relay v2</h1>
<p>Stateless end-to-end encrypted relay is running. Inspect <code>/v2/info</code> or <code>/healthz</code> for status.</p>
</main>
</body>
</html>
`

// Server implements the stateless Relay v2 HTTP and WebSocket server.
type Server struct {
	cfg               Config
	accessKey         string
	accessKeyRequired bool
	upgrader          websocket.Upgrader

	mu             sync.Mutex
	draining       bool
	hosts          map[string]*hostSession
	hostPairCounts map[string]int
	pendingPairs   map[string]*pendingPair
	activePairs    map[*activePair]struct{}

	activeConns atomic.Int64
	wg          sync.WaitGroup

	embeddedMu    sync.RWMutex
	embeddedCache map[string]*cachedEmbeddedAsset
}

type cachedEmbeddedAsset struct {
	contentType  string
	cacheControl string
	etag         string
	raw          []byte
	gzip         []byte
}

// NewServer creates a Relay v2 Server from cfg.
// If cfg.Open is false and cfg.AccessKey is empty, the key is loaded from or created in cfg.DataDir.
func NewServer(cfg Config) (*Server, error) {
	cfg.normalize()
	accessKey, required, err := ResolveAccessKey(cfg)
	if err != nil {
		return nil, err
	}
	return &Server{
		cfg:               cfg,
		accessKey:         accessKey,
		accessKeyRequired: required,
		upgrader: websocket.Upgrader{
			ReadBufferSize:  65536,
			WriteBufferSize: 65536,
			WriteBufferPool: &sync.Pool{},
			CheckOrigin: func(*http.Request) bool {
				return true
			},
		},
		hosts:          make(map[string]*hostSession),
		hostPairCounts: make(map[string]int),
		pendingPairs:   make(map[string]*pendingPair),
		activePairs:    make(map[*activePair]struct{}),
		embeddedCache:  preloadEmbeddedAssets(cfg.EmbeddedWebFS),
	}, nil
}

// AccessKey returns the effective access key (empty in open mode).
func (s *Server) AccessKey() string {
	return s.accessKey
}

// AccessKeyRequired reports whether /v2/host requires a valid access key.
func (s *Server) AccessKeyRequired() bool {
	return s.accessKeyRequired
}

// ActiveConns returns the current number of active WebSocket connections.
func (s *Server) ActiveConns() int64 {
	return s.activeConns.Load()
}

// ServeHTTP dispatches HTTP and WebSocket endpoints.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if s.isDraining() {
		http.Error(w, "server draining", http.StatusServiceUnavailable)
		return
	}

	p := r.URL.Path
	switch {
	case p == "/healthz":
		s.handleHealthz(w, r)
		return
	case p == "/v2/info":
		s.handleInfo(w, r)
		return
	case p == "/v2/host":
		s.handleHost(w, r)
		return
	case strings.HasPrefix(p, "/v2/connect/"):
		hostID := strings.TrimPrefix(p, "/v2/connect/")
		if hostID == "" || strings.Contains(hostID, "/") {
			http.NotFound(w, r)
			return
		}
		s.handleConnect(w, r, hostID)
		return
	case strings.HasPrefix(p, "/v2/accept/"):
		rest := strings.TrimPrefix(p, "/v2/accept/")
		parts := strings.Split(rest, "/")
		if len(parts) != 2 || parts[0] == "" || parts[1] == "" {
			http.NotFound(w, r)
			return
		}
		s.handleAccept(w, r, parts[0], parts[1])
		return
	case strings.HasPrefix(p, "/v2/standby/"):
		hostID := strings.TrimPrefix(p, "/v2/standby/")
		if hostID == "" || strings.Contains(hostID, "/") {
			http.NotFound(w, r)
			return
		}
		s.handleStandby(w, r, hostID)
		return
	case p == "/v2" || strings.HasPrefix(p, "/v2/"):
		http.NotFound(w, r)
		return
	default:
		s.handleWebShell(w, r)
	}
}

func setCORSHeaders(w http.ResponseWriter) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
	w.Header().Set("Access-Control-Allow-Headers", "*")
}

func (s *Server) handleHealthz(w http.ResponseWriter, r *http.Request) {
	setCORSHeaders(w)
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodGet {
		_, _ = w.Write([]byte("ok"))
	}
}

func (s *Server) handleInfo(w http.ResponseWriter, r *http.Request) {
	setCORSHeaders(w)
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	resp := InfoResponse{
		Protocol:          ProtocolVersion,
		Version:           Version,
		Features:          []string{"e2ee", "drain", "web-shell", "standby-pool", "compact-link"},
		AccessKeyRequired: s.accessKeyRequired,
		CDNBaseURL:        s.cfg.CDNBaseURL,
		Regions:           []string{},
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodGet {
		_ = json.NewEncoder(w).Encode(resp)
	}
}

func isReservedHostPath(cleanPath string) bool {
	if cleanPath == "/codexhost-settings.js" {
		return true
	}
	for _, prefix := range []string{
		"/api",
		"/plugins",
		"/assets",
		"/preview",
		"/cdn",
		"/role-avatars",
		"/harness-icons",
	} {
		if cleanPath == prefix || strings.HasPrefix(cleanPath, prefix+"/") {
			return true
		}
	}
	return false
}

func writeNotFoundText(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusNotFound)
	if r.Method == http.MethodGet {
		_, _ = w.Write([]byte("not found\n"))
	}
}

func isImmutableShellAsset(urlPath string) bool {
	clean := strings.TrimPrefix(urlPath, "/")
	return clean == "cove-otter-day.webp" || clean == "cove-otter-night.webp"
}

func shellAssetFileName(urlPath string) (string, bool) {
	switch strings.TrimPrefix(urlPath, "/") {
	case "cove-otter-day.webp":
		return "cove-otter-day.webp", true
	case "cove-otter-night.webp":
		return "cove-otter-night.webp", true
	case "apple-touch-icon.png",
		"apple-touch-icon-precomposed.png",
		"apple-touch-icon-180x180.png",
		"apple-touch-icon-180x180-precomposed.png":
		return "apple-touch-icon.png", true
	case "icon-192.png":
		return "icon-192.png", true
	case "icon-512.png":
		return "icon-512.png", true
	case "favicon.svg", "favicon-dark.svg":
		return "favicon.svg", true
	case "favicon.ico":
		return "favicon.ico", true
	case "manifest.webmanifest":
		return "manifest.webmanifest", true
	default:
		return "", false
	}
}

func shellContentType(ext string) string {
	switch strings.ToLower(ext) {
	case ".webp":
		return "image/webp"
	case ".png":
		return "image/png"
	case ".svg":
		return "image/svg+xml"
	case ".ico":
		return "image/x-icon"
	case ".webmanifest":
		return "application/manifest+json; charset=utf-8"
	case ".html":
		return "text/html; charset=utf-8"
	case ".js", ".mjs":
		return "text/javascript; charset=utf-8"
	case ".css":
		return "text/css; charset=utf-8"
	case ".json":
		return "application/json; charset=utf-8"
	default:
		return mime.TypeByExtension(ext)
	}
}

func isImmutableWebDirPath(urlPath string) bool {
	if isImmutableShellAsset(urlPath) {
		return true
	}
	if strings.HasPrefix(urlPath, "/assets/") || strings.HasPrefix(urlPath, "/preview/") {
		return true
	}
	if rest, ok := strings.CutPrefix(urlPath, "/cdn/"); ok {
		if slash := strings.IndexByte(rest, '/'); slash > 0 {
			sub := rest[slash:]
			return strings.HasPrefix(sub, "/assets/") || strings.HasPrefix(sub, "/preview/")
		}
	}
	return false
}

func serveWebDirFile(w http.ResponseWriter, r *http.Request, target string, urlPath string) {
	w.Header().Add("Vary", "Accept-Encoding")
	if isImmutableWebDirPath(urlPath) {
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	}
	ae := r.Header.Get("Accept-Encoding")
	if !strings.HasSuffix(target, ".br") && !strings.HasSuffix(target, ".gz") {
		if strings.Contains(ae, "br") {
			if info, err := os.Stat(target + ".br"); err == nil && !info.IsDir() {
				if ct := shellContentType(filepath.Ext(target)); ct != "" {
					w.Header().Set("Content-Type", ct)
				}
				w.Header().Set("Content-Encoding", "br")
				http.ServeFile(w, r, target+".br")
				return
			}
		}
		if strings.Contains(ae, "gzip") {
			if info, err := os.Stat(target + ".gz"); err == nil && !info.IsDir() {
				if ct := shellContentType(filepath.Ext(target)); ct != "" {
					w.Header().Set("Content-Type", ct)
				}
				w.Header().Set("Content-Encoding", "gzip")
				http.ServeFile(w, r, target+".gz")
				return
			}
		}
	}
	if ct := shellContentType(filepath.Ext(target)); ct != "" {
		w.Header().Set("Content-Type", ct)
	}
	if urlPath == "/manifest.webmanifest" {
		w.Header().Set("Cache-Control", "no-cache")
	}
	http.ServeFile(w, r, target)
}

func (s *Server) handleWebShell(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	clean := path.Clean("/" + r.URL.Path)
	rel := strings.TrimPrefix(clean, "/")
	if s.cfg.WebDir != "" {
		absRoot, err := filepath.Abs(s.cfg.WebDir)
		if err == nil {
			target := filepath.Join(absRoot, filepath.FromSlash(rel))
			if isWithinDir(absRoot, target) {
				if info, err := os.Stat(target); err == nil && !info.IsDir() {
					serveWebDirFile(w, r, target, clean)
					return
				}
			}
			if canonical, ok := shellAssetFileName(rel); ok {
				for _, candidate := range []string{
					filepath.Join(absRoot, filepath.FromSlash(canonical)),
					filepath.Join(absRoot, "assets", filepath.FromSlash(canonical)),
				} {
					if isWithinDir(absRoot, candidate) {
						if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
							serveWebDirFile(w, r, candidate, clean)
							return
						}
					}
				}
				if asset, ok := s.embeddedAsset(rel); ok {
					serveCachedAsset(w, r, asset)
					return
				}
			}
			if isReservedHostPath(clean) {
				writeNotFoundText(w, r)
				return
			}
			indexFile := filepath.Join(absRoot, "index.html")
			if info, err := os.Stat(indexFile); err == nil && !info.IsDir() {
				serveWebDirFile(w, r, indexFile, "/")
				return
			}
		}
	}

	if s.cfg.EmbeddedWebFS != nil {
		embeddedRel := rel
		if embeddedRel == "" {
			embeddedRel = "index.html"
		}
		asset, ok := s.embeddedAsset(embeddedRel)
		if !ok && isReservedHostPath(clean) {
			writeNotFoundText(w, r)
			return
		}
		if !ok && embeddedRel != "index.html" {
			asset, ok = s.embeddedAsset("index.html")
		}
		if ok {
			serveCachedAsset(w, r, asset)
			return
		}
	}

	if isReservedHostPath(clean) {
		writeNotFoundText(w, r)
		return
	}

	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodGet {
		_, _ = w.Write([]byte(fallbackShellHTML))
	}
}

func isCompressibleShellExt(ext string) bool {
	switch strings.ToLower(ext) {
	case ".html", ".js", ".mjs", ".css", ".json", ".svg", ".txt", ".webmanifest":
		return true
	default:
		return false
	}
}

func buildCachedEmbeddedAsset(rel string, data []byte) *cachedEmbeddedAsset {
	sum := sha256.Sum256(data)
	etag := `"` + hex.EncodeToString(sum[:8]) + `"`
	cacheControl := "public, max-age=300, stale-while-revalidate=86400"
	if rel == "sw.js" || rel == "index.html" || rel == "manifest.webmanifest" {
		cacheControl = "no-cache"
	} else if isImmutableShellAsset(rel) {
		cacheControl = "public, max-age=31536000, immutable"
	}
	var gzBytes []byte
	if len(data) >= 512 && isCompressibleShellExt(path.Ext(rel)) {
		var buf bytes.Buffer
		if gz, err := gzip.NewWriterLevel(&buf, gzip.BestCompression); err == nil {
			if _, wErr := gz.Write(data); wErr == nil && gz.Close() == nil && buf.Len() < len(data) {
				gzBytes = buf.Bytes()
			}
		}
	}
	return &cachedEmbeddedAsset{
		contentType:  shellContentType(path.Ext(rel)),
		cacheControl: cacheControl,
		etag:         etag,
		raw:          data,
		gzip:         gzBytes,
	}
}

func preloadEmbeddedAssets(fsys fs.FS) map[string]*cachedEmbeddedAsset {
	if fsys == nil {
		return nil
	}
	cache := make(map[string]*cachedEmbeddedAsset)
	_ = fs.WalkDir(fsys, ".", func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || p == "." {
			return nil
		}
		if data, readErr := fs.ReadFile(fsys, p); readErr == nil {
			cache[p] = buildCachedEmbeddedAsset(p, data)
		}
		return nil
	})
	// Custom embedded FS wrappers (such as webShellFS) may expose known entrypoints
	// without supporting directory listing on ".".
	for _, rel := range []string{
		"index.html",
		"sw.js",
		"cove-otter-day.webp",
		"cove-otter-night.webp",
		"apple-touch-icon.png",
		"apple-touch-icon-precomposed.png",
		"apple-touch-icon-180x180.png",
		"apple-touch-icon-180x180-precomposed.png",
		"icon-192.png",
		"icon-512.png",
		"favicon.svg",
		"favicon-dark.svg",
		"favicon.ico",
		"manifest.webmanifest",
	} {
		if _, exists := cache[rel]; exists {
			continue
		}
		if data, err := fs.ReadFile(fsys, rel); err == nil {
			cache[rel] = buildCachedEmbeddedAsset(rel, data)
		}
	}
	return cache
}

func (s *Server) embeddedAsset(rel string) (*cachedEmbeddedAsset, bool) {
	s.embeddedMu.RLock()
	asset, ok := s.embeddedCache[rel]
	s.embeddedMu.RUnlock()
	if ok {
		return asset, true
	}
	if s.cfg.EmbeddedWebFS == nil {
		return nil, false
	}
	data, err := fs.ReadFile(s.cfg.EmbeddedWebFS, rel)
	if err != nil {
		return nil, false
	}
	built := buildCachedEmbeddedAsset(rel, data)
	s.embeddedMu.Lock()
	if existing, exists := s.embeddedCache[rel]; exists {
		s.embeddedMu.Unlock()
		return existing, true
	}
	if s.embeddedCache == nil {
		s.embeddedCache = make(map[string]*cachedEmbeddedAsset)
	}
	s.embeddedCache[rel] = built
	s.embeddedMu.Unlock()
	return built, true
}

func acceptsGzip(header string) bool {
	for _, part := range strings.Split(header, ",") {
		fields := strings.Split(part, ";")
		if strings.ToLower(strings.TrimSpace(fields[0])) != "gzip" {
			continue
		}
		rejected := false
		for _, param := range fields[1:] {
			kv := strings.SplitN(strings.TrimSpace(param), "=", 2)
			if len(kv) == 2 && strings.ToLower(strings.TrimSpace(kv[0])) == "q" {
				if q, err := strconv.ParseFloat(strings.TrimSpace(kv[1]), 64); err == nil && q <= 0 {
					rejected = true
				}
			}
		}
		if !rejected {
			return true
		}
	}
	return false
}

func serveCachedAsset(w http.ResponseWriter, r *http.Request, asset *cachedEmbeddedAsset) {
	if asset.contentType != "" {
		w.Header().Set("Content-Type", asset.contentType)
	}
	w.Header().Set("ETag", asset.etag)
	w.Header().Set("Vary", "Accept-Encoding")
	w.Header().Set("Cache-Control", asset.cacheControl)
	if match := r.Header.Get("If-None-Match"); match != "" && (match == "*" || strings.Contains(match, asset.etag)) {
		w.WriteHeader(http.StatusNotModified)
		return
	}

	body := asset.raw
	if len(asset.gzip) > 0 && acceptsGzip(r.Header.Get("Accept-Encoding")) {
		w.Header().Set("Content-Encoding", "gzip")
		body = asset.gzip
	}
	w.Header().Set("Content-Length", strconv.Itoa(len(body)))
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodGet {
		_, _ = w.Write(body)
	}
}

func isWithinDir(root, target string) bool {
	rel, err := filepath.Rel(root, target)
	if err != nil {
		return false
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func (s *Server) isDraining() bool {
	s.mu.Lock()
	d := s.draining
	s.mu.Unlock()
	return d
}

// beginConn validates non-draining state, enforces maxConns, and registers the connection in wg.
func (s *Server) beginConn() (ok bool, draining bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.draining {
		return false, true
	}
	for {
		cur := s.activeConns.Load()
		if cur >= int64(s.cfg.MaxConns) {
			return false, false
		}
		if s.activeConns.CompareAndSwap(cur, cur+1) {
			s.wg.Add(1)
			return true, false
		}
	}
}

func (s *Server) endConn() {
	s.activeConns.Add(-1)
	s.wg.Done()
}

// Drain transitions the server into draining mode, notifies all active host control
// sockets and paired/pending sockets with {"type":"drain","retryAfterMs":1000},
// waits up to the drain grace period (or ctx cancellation) for sockets to exit cleanly,
// and closes any remaining sockets before returning.
func (s *Server) Drain(ctx context.Context) {
	s.mu.Lock()
	s.draining = true

	var sockets []*wsConn
	for _, h := range s.hosts {
		sockets = append(sockets, h.conn)
		for _, slot := range h.standby {
			sockets = append(sockets, slot.conn)
		}
	}
	pendingList := make([]*pendingPair, 0, len(s.pendingPairs))
	for _, p := range s.pendingPairs {
		sockets = append(sockets, p.client)
		pendingList = append(pendingList, p)
	}
	for p := range s.activePairs {
		sockets = append(sockets, p.client, p.host)
	}
	s.mu.Unlock()

	for _, c := range sockets {
		c.SendDrain(DrainRetryAfterMs)
	}
	// Unblock any clients still waiting in pending pairing.
	for _, p := range pendingList {
		p.cancelDrain()
	}

	done := make(chan struct{})
	go func() {
		s.wg.Wait()
		close(done)
	}()

	timer := time.NewTimer(s.cfg.DrainGracePeriod)
	defer timer.Stop()

	select {
	case <-done:
		return
	case <-timer.C:
	case <-ctx.Done():
	}

	// Grace window elapsed: close any sockets that are still open.
	s.mu.Lock()
	var remaining []*wsConn
	for _, h := range s.hosts {
		remaining = append(remaining, h.conn)
		for _, slot := range h.standby {
			remaining = append(remaining, slot.conn)
		}
	}
	for _, p := range s.pendingPairs {
		remaining = append(remaining, p.client)
	}
	for p := range s.activePairs {
		remaining = append(remaining, p.client, p.host)
	}
	s.mu.Unlock()

	for _, c := range remaining {
		c.CloseWithCode(websocket.CloseGoingAway, "draining")
	}
	<-done
}
