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
		Features:          []string{"e2ee", "drain", "web-shell"},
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

func (s *Server) handleWebShell(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if s.cfg.WebDir != "" {
		clean := path.Clean("/" + r.URL.Path)
		rel := strings.TrimPrefix(clean, "/")
		absRoot, err := filepath.Abs(s.cfg.WebDir)
		if err == nil {
			target := filepath.Join(absRoot, filepath.FromSlash(rel))
			if isWithinDir(absRoot, target) {
				if info, err := os.Stat(target); err == nil && !info.IsDir() {
					http.ServeFile(w, r, target)
					return
				}
			}
			indexFile := filepath.Join(absRoot, "index.html")
			if info, err := os.Stat(indexFile); err == nil && !info.IsDir() {
				http.ServeFile(w, r, indexFile)
				return
			}
		}
	}

	if s.cfg.EmbeddedWebFS != nil {
		clean := path.Clean("/" + r.URL.Path)
		rel := strings.TrimPrefix(clean, "/")
		if rel == "" {
			rel = "index.html"
		}
		data, err := fs.ReadFile(s.cfg.EmbeddedWebFS, rel)
		if err != nil {
			rel = "index.html"
			data, err = fs.ReadFile(s.cfg.EmbeddedWebFS, rel)
		}
		if err == nil {
			serveStaticBytes(w, r, rel, data)
			return
		}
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

func serveStaticBytes(w http.ResponseWriter, r *http.Request, rel string, data []byte) {
	if ct := mime.TypeByExtension(path.Ext(rel)); ct != "" {
		w.Header().Set("Content-Type", ct)
	}
	sum := sha256.Sum256(data)
	etag := `"` + hex.EncodeToString(sum[:8]) + `"`
	w.Header().Set("ETag", etag)
	w.Header().Set("Vary", "Accept-Encoding")
	if rel == "sw.js" || rel == "index.html" {
		w.Header().Set("Cache-Control", "no-cache")
	} else {
		w.Header().Set("Cache-Control", "public, max-age=300, stale-while-revalidate=86400")
	}
	if match := r.Header.Get("If-None-Match"); match != "" && (match == "*" || strings.Contains(match, etag)) {
		w.WriteHeader(http.StatusNotModified)
		return
	}

	body := data
	if len(data) >= 512 && isCompressibleShellExt(path.Ext(rel)) && strings.Contains(strings.ToLower(r.Header.Get("Accept-Encoding")), "gzip") {
		var buf bytes.Buffer
		gz, err := gzip.NewWriterLevel(&buf, gzip.BestSpeed)
		if err == nil {
			if _, wErr := gz.Write(data); wErr == nil && gz.Close() == nil && buf.Len() < len(data) {
				w.Header().Set("Content-Encoding", "gzip")
				body = buf.Bytes()
			}
		}
	}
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
