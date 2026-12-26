package relay

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/fstest"
	"time"

	"github.com/gorilla/websocket"
)

type testRelayEnv struct {
	srv      *Server
	httpSrv  *http.Server
	baseHTTP string
	baseWS   string
}

func startTestRelay(t *testing.T, cfg Config) *testRelayEnv {
	t.Helper()
	if cfg.DataDir == "" && !cfg.Open && cfg.AccessKey == "" {
		cfg.DataDir = t.TempDir()
	}
	srv, err := NewServer(cfg)
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	httpSrv := &http.Server{Handler: srv}
	go func() {
		_ = httpSrv.Serve(ln)
	}()

	addr := ln.Addr().String()
	env := &testRelayEnv{
		srv:      srv,
		httpSrv:  httpSrv,
		baseHTTP: "http://" + addr,
		baseWS:   "ws://" + addr,
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		srv.Drain(ctx)
		_ = httpSrv.Shutdown(ctx)
	})
	return env
}

type testHostIdentity struct {
	pub    ed25519.PublicKey
	priv   ed25519.PrivateKey
	hostID string
}

func newTestHostIdentity(t *testing.T) testHostIdentity {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("ed25519.GenerateKey: %v", err)
	}
	return testHostIdentity{
		pub:    pub,
		priv:   priv,
		hostID: DeriveHostID(pub),
	}
}

func dialWS(t *testing.T, rawURL string) *websocket.Conn {
	t.Helper()
	conn, resp, err := websocket.DefaultDialer.Dial(rawURL, nil)
	if err != nil {
		status := 0
		if resp != nil {
			status = resp.StatusCode
		}
		t.Fatalf("dial %s failed (status=%d): %v", rawURL, status, err)
	}
	return conn
}

func registerHost(t *testing.T, env *testRelayEnv, id testHostIdentity, accessKey string) (*websocket.Conn, RegisteredMessage) {
	t.Helper()
	return registerHostOptions(t, env, id, accessKey, false)
}

func registerHostOptions(t *testing.T, env *testRelayEnv, id testHostIdentity, accessKey string, requestClientIP bool) (*websocket.Conn, RegisteredMessage) {
	t.Helper()
	conn := dialWS(t, env.baseWS+"/v2/host")

	var challenge ChallengeMessage
	if err := conn.ReadJSON(&challenge); err != nil {
		_ = conn.Close()
		t.Fatalf("read challenge: %v", err)
	}
	if challenge.Type != "challenge" || len(challenge.Nonce) < 40 {
		_ = conn.Close()
		t.Fatalf("unexpected challenge: %+v", challenge)
	}

	sig := ed25519.Sign(id.priv, RegistrationSigningPayload(id.hostID, challenge.Nonce))
	reg := RegisterMessage{
		Type:             "register",
		HostID:           id.hostID,
		PublicKey:        base64.RawURLEncoding.EncodeToString(id.pub),
		Signature:        base64.RawURLEncoding.EncodeToString(sig),
		AccessKey:        accessKey,
		AppVersion:       "1.2.3",
		SupportsIPLookup: requestClientIP,
	}
	if err := conn.WriteJSON(reg); err != nil {
		_ = conn.Close()
		t.Fatalf("write register: %v", err)
	}

	var registered RegisteredMessage
	if err := conn.ReadJSON(&registered); err != nil {
		_ = conn.Close()
		t.Fatalf("read registered: %v", err)
	}
	if registered.Type != "registered" || registered.HostID != id.hostID {
		_ = conn.Close()
		t.Fatalf("unexpected registered message: %+v", registered)
	}
	return conn, registered
}

func expectCloseCode(t *testing.T, conn *websocket.Conn, want int) {
	t.Helper()
	_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	_, _, err := conn.ReadMessage()
	if err == nil {
		t.Fatalf("expected close code %d, but read succeeded", want)
	}
	var ce *websocket.CloseError
	if !errors.As(err, &ce) {
		t.Fatalf("expected CloseError(%d), got %T: %v", want, err, err)
	}
	if ce.Code != want {
		t.Fatalf("expected close code %d, got %d (%q)", want, ce.Code, ce.Text)
	}
}

func pairHostAndClient(t *testing.T, env *testRelayEnv, hostCtrl *websocket.Conn, hostID string) (clientConn, acceptConn *websocket.Conn) {
	t.Helper()
	clientConn = dialWS(t, env.baseWS+"/v2/connect/"+hostID)

	_ = hostCtrl.SetReadDeadline(time.Now().Add(3 * time.Second))
	var incoming IncomingMessage
	if err := hostCtrl.ReadJSON(&incoming); err != nil {
		_ = clientConn.Close()
		t.Fatalf("read incoming on host control: %v", err)
	}
	_ = hostCtrl.SetReadDeadline(time.Time{})
	if incoming.Type != "incoming" || incoming.PairToken == "" {
		_ = clientConn.Close()
		t.Fatalf("unexpected incoming: %+v", incoming)
	}

	acceptConn = dialWS(t, env.baseWS+"/v2/accept/"+hostID+"/"+incoming.PairToken)

	_ = clientConn.SetReadDeadline(time.Now().Add(3 * time.Second))
	var paired PairedMessage
	if err := clientConn.ReadJSON(&paired); err != nil {
		_ = clientConn.Close()
		_ = acceptConn.Close()
		t.Fatalf("read paired on client: %v", err)
	}
	_ = clientConn.SetReadDeadline(time.Time{})
	if paired.Type != "paired" {
		_ = clientConn.Close()
		_ = acceptConn.Close()
		t.Fatalf("unexpected paired: %+v", paired)
	}
	return clientConn, acceptConn
}

func TestHealthzInfoAndWebShell(t *testing.T) {
	webDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(webDir, "index.html"), []byte("<html>spa-index</html>"), 0o644); err != nil {
		t.Fatalf("write index: %v", err)
	}
	if err := os.WriteFile(filepath.Join(webDir, "app.js"), []byte("console.log('ok')"), 0o644); err != nil {
		t.Fatalf("write app.js: %v", err)
	}

	env := startTestRelay(t, Config{
		CDNBaseURL: "https://cdn.example.com",
		WebDir:     webDir,
	})

	// /healthz
	resp, err := http.Get(env.baseHTTP + "/healthz")
	if err != nil {
		t.Fatalf("GET /healthz: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || string(body) != "ok" {
		t.Fatalf("unexpected /healthz: status=%d body=%q", resp.StatusCode, string(body))
	}

	// /v2/info
	resp, err = http.Get(env.baseHTTP + "/v2/info")
	if err != nil {
		t.Fatalf("GET /v2/info: %v", err)
	}
	rawInfo, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("unexpected /v2/info status: %d", resp.StatusCode)
	}
	if resp.Header.Get("Access-Control-Allow-Origin") != "*" {
		t.Fatalf("expected CORS header on /v2/info")
	}
	if !strings.Contains(string(rawInfo), `"regions":[]`) {
		t.Fatalf("expected empty JSON array regions in /v2/info, got %s", string(rawInfo))
	}
	var info InfoResponse
	if err := json.Unmarshal(rawInfo, &info); err != nil {
		t.Fatalf("decode /v2/info: %v", err)
	}
	if info.Protocol != 2 || !info.AccessKeyRequired || info.CDNBaseURL != "https://cdn.example.com" {
		t.Fatalf("unexpected /v2/info payload: %+v", info)
	}

	// Static file + SPA fallback + unknown /v2/* 404.
	resp, err = http.Get(env.baseHTTP + "/app.js")
	if err != nil {
		t.Fatalf("GET /app.js: %v", err)
	}
	jsBody, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || string(jsBody) != "console.log('ok')" {
		t.Fatalf("unexpected /app.js: status=%d body=%q", resp.StatusCode, string(jsBody))
	}

	resp, err = http.Get(env.baseHTTP + "/some/spa/route")
	if err != nil {
		t.Fatalf("GET SPA route: %v", err)
	}
	spaBody, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || string(spaBody) != "<html>spa-index</html>" {
		t.Fatalf("unexpected SPA fallback: status=%d body=%q", resp.StatusCode, string(spaBody))
	}

	resp, err = http.Get(env.baseHTTP + "/v2/does-not-exist")
	if err != nil {
		t.Fatalf("GET /v2/does-not-exist: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 for unknown /v2 path, got %d", resp.StatusCode)
	}

	// Fallback HTML when WebDir is empty.
	openEnv := startTestRelay(t, Config{Open: true})
	resp, err = http.Get(openEnv.baseHTTP + "/")
	if err != nil {
		t.Fatalf("GET fallback /: %v", err)
	}
	htmlBody, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(htmlBody), "CodexHost Relay v2") {
		t.Fatalf("unexpected fallback HTML: status=%d body=%q", resp.StatusCode, string(htmlBody))
	}
}

type nonWalkableCountingFS struct {
	files map[string][]byte
	opens atomic.Int64
}

func (f *nonWalkableCountingFS) Open(name string) (fs.File, error) {
	f.opens.Add(1)
	data, ok := f.files[name]
	if !ok {
		return nil, fs.ErrNotExist
	}
	return fstest.MapFS{name: &fstest.MapFile{Data: data}}.Open(name)
}

func mustGunzip(t *testing.T, compressed []byte) []byte {
	t.Helper()
	r, err := gzip.NewReader(bytes.NewReader(compressed))
	if err != nil {
		t.Fatalf("gzip.NewReader: %v", err)
	}
	defer r.Close()
	out, err := io.ReadAll(r)
	if err != nil {
		t.Fatalf("gunzip read: %v", err)
	}
	return out
}

func TestEmbeddedWebShellPrecompressedGzipAndETag304(t *testing.T) {
	indexHTML := []byte("<!doctype html><html><head><title>Relay Shell</title></head><body>" +
		strings.Repeat("<section class=\"shell-card\">CodexHost Relay v2 E2EE Boot Shell</section>\n", 80) +
		"</body></html>")
	swJS := []byte("// CodexHost Relay v2 Service Worker\n" +
		strings.Repeat("const cacheEntry = 'codexhost-v2-cas-v1-preload-entry';\n", 60))

	var expectedBestBuf bytes.Buffer
	gzBest, err := gzip.NewWriterLevel(&expectedBestBuf, gzip.BestCompression)
	if err != nil {
		t.Fatalf("gzip.NewWriterLevel: %v", err)
	}
	if _, err := gzBest.Write(indexHTML); err != nil {
		t.Fatalf("gzip write: %v", err)
	}
	if err := gzBest.Close(); err != nil {
		t.Fatalf("gzip close: %v", err)
	}
	expectedBest := expectedBestBuf.Bytes()

	shellFS := &nonWalkableCountingFS{
		files: map[string][]byte{
			"index.html": indexHTML,
			"sw.js":      swJS,
		},
	}
	env := startTestRelay(t, Config{
		Open:          true,
		EmbeddedWebFS: shellFS,
	})
	opensAfterStartup := shellFS.opens.Load()

	// Use DisableCompression so Go's Transport preserves raw Content-Encoding and body bytes.
	client := &http.Client{
		Transport: &http.Transport{DisableCompression: true},
	}
	t.Cleanup(client.CloseIdleConnections)

	doReq := func(method, reqPath string, headers map[string]string) (*http.Response, []byte) {
		t.Helper()
		req, err := http.NewRequest(method, env.baseHTTP+reqPath, nil)
		if err != nil {
			t.Fatalf("NewRequest(%s %s): %v", method, reqPath, err)
		}
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("%s %s: %v", method, reqPath, err)
		}
		body, err := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if err != nil {
			t.Fatalf("read body %s %s: %v", method, reqPath, err)
		}
		return resp, body
	}

	// 1. GET / serves startup-cached gzip.BestCompression bytes without re-reading EmbeddedWebFS.
	resp, gzBody := doReq(http.MethodGet, "/", map[string]string{"Accept-Encoding": "br, gzip"})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /: status=%d", resp.StatusCode)
	}
	if resp.Header.Get("Content-Encoding") != "gzip" {
		t.Fatalf("GET /: expected Content-Encoding=gzip, got %q", resp.Header.Get("Content-Encoding"))
	}
	if resp.Header.Get("Vary") != "Accept-Encoding" {
		t.Fatalf("GET /: expected Vary=Accept-Encoding, got %q", resp.Header.Get("Vary"))
	}
	if resp.Header.Get("Cache-Control") != "no-cache" {
		t.Fatalf("GET /: expected Cache-Control=no-cache, got %q", resp.Header.Get("Cache-Control"))
	}
	indexETag := resp.Header.Get("ETag")
	if !strings.HasPrefix(indexETag, `"`) || !strings.HasSuffix(indexETag, `"`) {
		t.Fatalf("GET /: unexpected ETag %q", indexETag)
	}
	if !bytes.Equal(gzBody, expectedBest) {
		t.Fatalf("GET /: expected pre-cached gzip.BestCompression bytes (%dB), got %dB", len(expectedBest), len(gzBody))
	}
	if !bytes.Equal(mustGunzip(t, gzBody), indexHTML) {
		t.Fatalf("GET /: decompressed body mismatch")
	}
	if got := shellFS.opens.Load(); got != opensAfterStartup {
		t.Fatalf("GET /: expected 0 FS opens after startup preload, got delta %d", got-opensAfterStartup)
	}

	// 2. Conditional GET / with matching ETag returns 304 Not Modified with empty body.
	resp304, body304 := doReq(http.MethodGet, "/", map[string]string{
		"Accept-Encoding": "gzip",
		"If-None-Match":   indexETag,
	})
	if resp304.StatusCode != http.StatusNotModified {
		t.Fatalf("GET / conditional: expected 304, got %d", resp304.StatusCode)
	}
	if resp304.Header.Get("ETag") != indexETag || resp304.Header.Get("Vary") != "Accept-Encoding" {
		t.Fatalf("GET / conditional: unexpected headers etag=%q vary=%q", resp304.Header.Get("ETag"), resp304.Header.Get("Vary"))
	}
	if len(body304) != 0 {
		t.Fatalf("GET / conditional: expected empty body, got %dB", len(body304))
	}

	// 3. HEAD / reports compressed Content-Length and no body.
	headResp, headBody := doReq(http.MethodHead, "/", map[string]string{"Accept-Encoding": "gzip"})
	if headResp.StatusCode != http.StatusOK || headResp.Header.Get("Content-Encoding") != "gzip" {
		t.Fatalf("HEAD /: unexpected status=%d encoding=%q", headResp.StatusCode, headResp.Header.Get("Content-Encoding"))
	}
	if headResp.Header.Get("Content-Length") != strconv.Itoa(len(expectedBest)) || len(headBody) != 0 {
		t.Fatalf("HEAD /: unexpected content-length=%q body=%dB", headResp.Header.Get("Content-Length"), len(headBody))
	}

	// 4. Identity / rejected gzip serves raw bytes with identical ETag and no Content-Encoding.
	rawResp, rawBody := doReq(http.MethodGet, "/", map[string]string{"Accept-Encoding": "gzip;q=0"})
	if rawResp.StatusCode != http.StatusOK || rawResp.Header.Get("Content-Encoding") != "" {
		t.Fatalf("GET / identity: status=%d encoding=%q", rawResp.StatusCode, rawResp.Header.Get("Content-Encoding"))
	}
	if rawResp.Header.Get("ETag") != indexETag || !bytes.Equal(rawBody, indexHTML) {
		t.Fatalf("GET / identity: etag or body mismatch")
	}

	// 5. GET /sw.js serves pre-compressed gzip and validates 304 Not Modified without FS opens.
	swResp, swGz := doReq(http.MethodGet, "/sw.js", map[string]string{"Accept-Encoding": "gzip"})
	if swResp.StatusCode != http.StatusOK || swResp.Header.Get("Content-Encoding") != "gzip" {
		t.Fatalf("GET /sw.js: status=%d encoding=%q", swResp.StatusCode, swResp.Header.Get("Content-Encoding"))
	}
	if swResp.Header.Get("Cache-Control") != "no-cache" || !bytes.Equal(mustGunzip(t, swGz), swJS) {
		t.Fatalf("GET /sw.js: unexpected cache-control or body")
	}
	swETag := swResp.Header.Get("ETag")
	if swETag == "" || swETag == indexETag {
		t.Fatalf("GET /sw.js: unexpected ETag %q", swETag)
	}
	sw304, sw304Body := doReq(http.MethodGet, "/sw.js", map[string]string{
		"Accept-Encoding": "gzip",
		"If-None-Match":   swETag,
	})
	if sw304.StatusCode != http.StatusNotModified || len(sw304Body) != 0 {
		t.Fatalf("GET /sw.js conditional: status=%d body=%dB", sw304.StatusCode, len(sw304Body))
	}
	if got := shellFS.opens.Load(); got != opensAfterStartup {
		t.Fatalf("GET /sw.js: expected 0 FS opens after startup preload, got delta %d", got-opensAfterStartup)
	}

	// 6. Unknown SPA routes fall back to cached index.html without racing across concurrent callers.
	var wg sync.WaitGroup
	errCh := make(chan error, 16)
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			target := "/pair/route-" + strconv.Itoa(idx)
			req, err := http.NewRequest(http.MethodGet, env.baseHTTP+target, nil)
			if err != nil {
				errCh <- err
				return
			}
			req.Header.Set("Accept-Encoding", "gzip")
			r, err := client.Do(req)
			if err != nil {
				errCh <- err
				return
			}
			b, err := io.ReadAll(r.Body)
			_ = r.Body.Close()
			if err != nil {
				errCh <- err
				return
			}
			if r.StatusCode != http.StatusOK || r.Header.Get("ETag") != indexETag || !bytes.Equal(b, expectedBest) {
				errCh <- errors.New("unexpected SPA fallback response")
			}
		}(i)
	}
	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatalf("concurrent SPA fallback failed: %v", err)
	}

	// 7. Walkable embedded FS (fstest.MapFS) preloads additional static assets with standard caching.
	walkableEnv := startTestRelay(t, Config{
		Open: true,
		EmbeddedWebFS: fstest.MapFS{
			"index.html": &fstest.MapFile{Data: indexHTML},
			"app.js":     &fstest.MapFile{Data: swJS},
		},
	})
	req, err := http.NewRequest(http.MethodGet, walkableEnv.baseHTTP+"/app.js", nil)
	if err != nil {
		t.Fatalf("NewRequest /app.js: %v", err)
	}
	req.Header.Set("Accept-Encoding", "gzip")
	appResp, err := client.Do(req)
	if err != nil {
		t.Fatalf("GET /app.js: %v", err)
	}
	appBody, _ := io.ReadAll(appResp.Body)
	_ = appResp.Body.Close()
	if appResp.StatusCode != http.StatusOK || appResp.Header.Get("Content-Encoding") != "gzip" {
		t.Fatalf("GET /app.js: status=%d encoding=%q", appResp.StatusCode, appResp.Header.Get("Content-Encoding"))
	}
	if appResp.Header.Get("Cache-Control") != "public, max-age=300, stale-while-revalidate=86400" {
		t.Fatalf("GET /app.js: unexpected Cache-Control %q", appResp.Header.Get("Cache-Control"))
	}
	if !bytes.Equal(mustGunzip(t, appBody), swJS) {
		t.Fatalf("GET /app.js: decompressed body mismatch")
	}
}

func TestShellAssetsEnforceNoCacheWithETagAcrossEmbeddedAndWebDir(t *testing.T) {
	shellFiles := map[string][]byte{
		"index.html":          []byte("<!doctype html><html><body>shell</body></html>"),
		"boot.js":             []byte("console.log('boot');"),
		"mux.js":              []byte("console.log('mux');"),
		"native-transport.js": []byte("console.log('native');"),
		"sw.js":               []byte("self.addEventListener('fetch', () => {});"),
	}

	// 1. EmbeddedWebFS mode: all shell assets serve Cache-Control: no-cache + ETag and 304 on If-None-Match.
	fsMap := fstest.MapFS{}
	for name, data := range shellFiles {
		fsMap[name] = &fstest.MapFile{Data: data}
	}
	embeddedEnv := startTestRelay(t, Config{Open: true, EmbeddedWebFS: fsMap})

	for _, reqPath := range []string{"/", "/index.html", "/boot.js", "/mux.js", "/native-transport.js", "/sw.js"} {
		resp, err := http.Get(embeddedEnv.baseHTTP + reqPath)
		if err != nil {
			t.Fatalf("embedded GET %s: %v", reqPath, err)
		}
		_, _ = io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("embedded GET %s: status=%d", reqPath, resp.StatusCode)
		}
		if got := resp.Header.Get("Cache-Control"); got != "no-cache" {
			t.Fatalf("embedded GET %s: expected Cache-Control=no-cache, got %q", reqPath, got)
		}
		etag := resp.Header.Get("ETag")
		if etag == "" {
			t.Fatalf("embedded GET %s: missing ETag", reqPath)
		}

		condReq, err := http.NewRequest(http.MethodGet, embeddedEnv.baseHTTP+reqPath, nil)
		if err != nil {
			t.Fatalf("embedded NewRequest %s: %v", reqPath, err)
		}
		condReq.Header.Set("If-None-Match", etag)
		condResp, err := http.DefaultClient.Do(condReq)
		if err != nil {
			t.Fatalf("embedded conditional GET %s: %v", reqPath, err)
		}
		_ = condResp.Body.Close()
		if condResp.StatusCode != http.StatusNotModified {
			t.Fatalf("embedded conditional GET %s: expected 304, got %d", reqPath, condResp.StatusCode)
		}
		if got := condResp.Header.Get("Cache-Control"); got != "no-cache" {
			t.Fatalf("embedded conditional GET %s: expected Cache-Control=no-cache, got %q", reqPath, got)
		}
	}

	// 2. WebDir mode (including precompressed .gz variant): /, /boot.js, /mux.js, /native-transport.js, /sw.js
	//    all serve Cache-Control: no-cache + ETag and 304 on If-None-Match.
	webDir := t.TempDir()
	for name, data := range shellFiles {
		if err := os.WriteFile(filepath.Join(webDir, name), data, 0o644); err != nil {
			t.Fatalf("write %s: %v", name, err)
		}
	}
	var gzBuf bytes.Buffer
	gzw := gzip.NewWriter(&gzBuf)
	_, _ = gzw.Write(shellFiles["boot.js"])
	_ = gzw.Close()
	if err := os.WriteFile(filepath.Join(webDir, "boot.js.gz"), gzBuf.Bytes(), 0o644); err != nil {
		t.Fatalf("write boot.js.gz: %v", err)
	}

	webDirEnv := startTestRelay(t, Config{Open: true, WebDir: webDir})
	rawClient := &http.Client{
		Transport: &http.Transport{DisableCompression: true},
	}
	t.Cleanup(rawClient.CloseIdleConnections)

	for _, tc := range []struct {
		path           string
		acceptEncoding string
	}{
		{path: "/"},
		{path: "/index.html"},
		{path: "/boot.js"},
		{path: "/boot.js", acceptEncoding: "gzip"},
		{path: "/mux.js"},
		{path: "/native-transport.js"},
		{path: "/sw.js"},
	} {
		req, err := http.NewRequest(http.MethodGet, webDirEnv.baseHTTP+tc.path, nil)
		if err != nil {
			t.Fatalf("webDir NewRequest %s: %v", tc.path, err)
		}
		if tc.acceptEncoding != "" {
			req.Header.Set("Accept-Encoding", tc.acceptEncoding)
		}
		resp, err := rawClient.Do(req)
		if err != nil {
			t.Fatalf("webDir GET %s: %v", tc.path, err)
		}
		_, _ = io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("webDir GET %s: status=%d", tc.path, resp.StatusCode)
		}
		if got := resp.Header.Get("Cache-Control"); got != "no-cache" {
			t.Fatalf("webDir GET %s (ae=%q): expected Cache-Control=no-cache, got %q", tc.path, tc.acceptEncoding, got)
		}
		etag := resp.Header.Get("ETag")
		if etag == "" {
			t.Fatalf("webDir GET %s (ae=%q): missing ETag", tc.path, tc.acceptEncoding)
		}

		condReq, err := http.NewRequest(http.MethodGet, webDirEnv.baseHTTP+tc.path, nil)
		if err != nil {
			t.Fatalf("webDir conditional NewRequest %s: %v", tc.path, err)
		}
		if tc.acceptEncoding != "" {
			condReq.Header.Set("Accept-Encoding", tc.acceptEncoding)
		}
		condReq.Header.Set("If-None-Match", etag)
		condResp, err := rawClient.Do(condReq)
		if err != nil {
			t.Fatalf("webDir conditional GET %s: %v", tc.path, err)
		}
		_ = condResp.Body.Close()
		if condResp.StatusCode != http.StatusNotModified {
			t.Fatalf("webDir conditional GET %s: expected 304, got %d", tc.path, condResp.StatusCode)
		}
		if got := condResp.Header.Get("Cache-Control"); got != "no-cache" {
			t.Fatalf("webDir conditional GET %s: expected Cache-Control=no-cache, got %q", tc.path, got)
		}
	}
}

func TestHostRegisterAuthAndTimeout(t *testing.T) {
	env := startTestRelay(t, Config{
		AccessKey:       "chrv2_secret_test_key",
		RegisterTimeout: 150 * time.Millisecond,
	})
	id := newTestHostIdentity(t)

	t.Run("bad-signature-4401", func(t *testing.T) {
		conn := dialWS(t, env.baseWS+"/v2/host")
		defer conn.Close()
		var ch ChallengeMessage
		if err := conn.ReadJSON(&ch); err != nil {
			t.Fatalf("read challenge: %v", err)
		}
		badSig := make([]byte, ed25519.SignatureSize)
		_ = conn.WriteJSON(RegisterMessage{
			Type:      "register",
			HostID:    id.hostID,
			PublicKey: base64.RawURLEncoding.EncodeToString(id.pub),
			Signature: base64.RawURLEncoding.EncodeToString(badSig),
			AccessKey: "chrv2_secret_test_key",
		})
		expectCloseCode(t, conn, CloseUnauthorized)
	})

	t.Run("bad-access-key-4401", func(t *testing.T) {
		conn := dialWS(t, env.baseWS+"/v2/host")
		defer conn.Close()
		var ch ChallengeMessage
		if err := conn.ReadJSON(&ch); err != nil {
			t.Fatalf("read challenge: %v", err)
		}
		sig := ed25519.Sign(id.priv, RegistrationSigningPayload(id.hostID, ch.Nonce))
		_ = conn.WriteJSON(RegisterMessage{
			Type:      "register",
			HostID:    id.hostID,
			PublicKey: base64.RawURLEncoding.EncodeToString(id.pub),
			Signature: base64.RawURLEncoding.EncodeToString(sig),
			AccessKey: "chrv2_wrong_key",
		})
		expectCloseCode(t, conn, CloseUnauthorized)
	})

	t.Run("register-timeout-4408", func(t *testing.T) {
		conn := dialWS(t, env.baseWS+"/v2/host")
		defer conn.Close()
		var ch ChallengeMessage
		if err := conn.ReadJSON(&ch); err != nil {
			t.Fatalf("read challenge: %v", err)
		}
		expectCloseCode(t, conn, CloseTimeout)
	})
}

func TestPairingBinaryForwardingAndFrameLimits(t *testing.T) {
	env := startTestRelay(t, Config{Open: true})
	id := newTestHostIdentity(t)

	hostCtrl, _ := registerHost(t, env, id, "")
	defer hostCtrl.Close()

	clientConn, acceptConn := pairHostAndClient(t, env, hostCtrl, id.hostID)
	defer clientConn.Close()
	defer acceptConn.Close()

	// Test small, 64 KiB, and 200 KiB bidirectional binary frames.
	sizes := []int{64, 64 * 1024, 200 * 1024}
	for _, size := range sizes {
		c2h := make([]byte, size)
		_, _ = rand.Read(c2h)
		if err := clientConn.WriteMessage(websocket.BinaryMessage, c2h); err != nil {
			t.Fatalf("client write (%dB): %v", size, err)
		}
		mt, gotC2H, err := acceptConn.ReadMessage()
		if err != nil {
			t.Fatalf("host read (%dB): %v", size, err)
		}
		if mt != websocket.BinaryMessage || !bytes.Equal(gotC2H, c2h) {
			t.Fatalf("c2h payload mismatch for %dB (mt=%d)", size, mt)
		}

		h2c := make([]byte, size)
		_, _ = rand.Read(h2c)
		if err := acceptConn.WriteMessage(websocket.BinaryMessage, h2c); err != nil {
			t.Fatalf("host write (%dB): %v", size, err)
		}
		mt, gotH2C, err := clientConn.ReadMessage()
		if err != nil {
			t.Fatalf("client read (%dB): %v", size, err)
		}
		if mt != websocket.BinaryMessage || !bytes.Equal(gotH2C, h2c) {
			t.Fatalf("h2c payload mismatch for %dB (mt=%d)", size, mt)
		}
	}

	// Exceeding 256 KiB must reject and close both sides with 1009 (CloseMessageTooBig).
	oversized := make([]byte, MaxFrameBytes+1)
	if err := clientConn.WriteMessage(websocket.BinaryMessage, oversized); err != nil {
		t.Fatalf("client write oversized: %v", err)
	}
	expectCloseCode(t, clientConn, websocket.CloseMessageTooBig)
	expectCloseCode(t, acceptConn, websocket.CloseMessageTooBig)
}

func TestPairedCarriesCDNBaseURL(t *testing.T) {
	t.Run("configured", func(t *testing.T) {
		const cdnURL = "https://cdn.example.com/static"
		env := startTestRelay(t, Config{
			Open:       true,
			CDNBaseURL: cdnURL,
		})
		if env.srv.upgrader.ReadBufferSize != 65536 || env.srv.upgrader.WriteBufferSize != 65536 {
			t.Fatalf("expected 65536 WS buffers, got read=%d write=%d",
				env.srv.upgrader.ReadBufferSize, env.srv.upgrader.WriteBufferSize)
		}
		id := newTestHostIdentity(t)
		hostCtrl, _ := registerHost(t, env, id, "")
		defer hostCtrl.Close()

		clientConn := dialWS(t, env.baseWS+"/v2/connect/"+id.hostID)
		defer clientConn.Close()

		var incoming IncomingMessage
		if err := hostCtrl.ReadJSON(&incoming); err != nil {
			t.Fatalf("read incoming: %v", err)
		}
		acceptConn := dialWS(t, env.baseWS+"/v2/accept/"+id.hostID+"/"+incoming.PairToken)
		defer acceptConn.Close()

		mt, raw, err := clientConn.ReadMessage()
		if err != nil {
			t.Fatalf("read paired: %v", err)
		}
		if mt != websocket.TextMessage {
			t.Fatalf("expected text paired frame, got %d", mt)
		}
		var paired PairedMessage
		if err := json.Unmarshal(raw, &paired); err != nil {
			t.Fatalf("unmarshal paired: %v (%q)", err, string(raw))
		}
		if paired.Type != "paired" || paired.CDNBaseURL != cdnURL {
			t.Fatalf("unexpected paired message: %+v (raw=%s)", paired, string(raw))
		}
	})

	t.Run("omitted-when-empty", func(t *testing.T) {
		env := startTestRelay(t, Config{Open: true})
		id := newTestHostIdentity(t)
		hostCtrl, _ := registerHost(t, env, id, "")
		defer hostCtrl.Close()

		clientConn := dialWS(t, env.baseWS+"/v2/connect/"+id.hostID)
		defer clientConn.Close()

		var incoming IncomingMessage
		if err := hostCtrl.ReadJSON(&incoming); err != nil {
			t.Fatalf("read incoming: %v", err)
		}
		acceptConn := dialWS(t, env.baseWS+"/v2/accept/"+id.hostID+"/"+incoming.PairToken)
		defer acceptConn.Close()

		_, raw, err := clientConn.ReadMessage()
		if err != nil {
			t.Fatalf("read paired: %v", err)
		}
		if strings.Contains(string(raw), "cdnBaseUrl") {
			t.Fatalf("expected cdnBaseUrl to be omitted when empty, got %s", string(raw))
		}
	})
}

func TestHostCustomCloseCodePropagation4401(t *testing.T) {
	env := startTestRelay(t, Config{Open: true})
	id := newTestHostIdentity(t)

	hostCtrl, _ := registerHost(t, env, id, "")
	defer hostCtrl.Close()

	clientConn, acceptConn := pairHostAndClient(t, env, hostCtrl, id.hostID)
	defer clientConn.Close()
	defer acceptConn.Close()

	// Simulate host rejecting an invalid E2EE ClientHello with close code 4401.
	_ = acceptConn.WriteControl(
		websocket.CloseMessage,
		websocket.FormatCloseMessage(CloseUnauthorized, "invalid_psk_proof"),
		time.Now().Add(time.Second),
	)
	_ = acceptConn.Close()

	expectCloseCode(t, clientConn, CloseUnauthorized)
}

func TestOfflineHostAndUnknownPairToken4404(t *testing.T) {
	env := startTestRelay(t, Config{Open: true})

	clientConn := dialWS(t, env.baseWS+"/v2/connect/offlinehost000000000000000")
	defer clientConn.Close()
	expectCloseCode(t, clientConn, CloseNotFound)

	acceptConn := dialWS(t, env.baseWS+"/v2/accept/offlinehost000000000000000/nonexistenttoken")
	defer acceptConn.Close()
	expectCloseCode(t, acceptConn, CloseNotFound)
}

func TestDuplicateHostReplacement4409(t *testing.T) {
	env := startTestRelay(t, Config{Open: true})
	id := newTestHostIdentity(t)

	hostA, _ := registerHost(t, env, id, "")
	defer hostA.Close()

	hostB, _ := registerHost(t, env, id, "")
	defer hostB.Close()

	expectCloseCode(t, hostA, CloseReplaced)

	// New client must route to hostB.
	clientConn, acceptConn := pairHostAndClient(t, env, hostB, id.hostID)
	defer clientConn.Close()
	defer acceptConn.Close()

	if err := acceptConn.WriteMessage(websocket.BinaryMessage, []byte("hello-from-B")); err != nil {
		t.Fatalf("hostB write: %v", err)
	}
	mt, data, err := clientConn.ReadMessage()
	if err != nil || mt != websocket.BinaryMessage || string(data) != "hello-from-B" {
		t.Fatalf("client read failed: mt=%d data=%q err=%v", mt, string(data), err)
	}
}

func TestMaxClientsPerHost4429(t *testing.T) {
	env := startTestRelay(t, Config{
		Open:              true,
		MaxClientsPerHost: 2,
	})
	id := newTestHostIdentity(t)

	hostCtrl, _ := registerHost(t, env, id, "")
	defer hostCtrl.Close()

	c1, a1 := pairHostAndClient(t, env, hostCtrl, id.hostID)
	c2, a2 := pairHostAndClient(t, env, hostCtrl, id.hostID)
	defer c2.Close()
	defer a2.Close()

	// 3rd client hits per-host cap -> 4429.
	c3 := dialWS(t, env.baseWS+"/v2/connect/"+id.hostID)
	defer c3.Close()
	expectCloseCode(t, c3, CloseTooMany)

	// Close 1st pair; slot frees up and 4th client succeeds.
	_ = c1.Close()
	_ = a1.Close()

	deadline := time.Now().Add(2 * time.Second)
	for {
		env.srv.mu.Lock()
		count := env.srv.hostPairCounts[id.hostID]
		env.srv.mu.Unlock()
		if count < 2 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("hostPairCounts did not release slot in time (count=%d)", count)
		}
		time.Sleep(10 * time.Millisecond)
	}

	c4, a4 := pairHostAndClient(t, env, hostCtrl, id.hostID)
	defer c4.Close()
	defer a4.Close()
}

func TestAcceptTimeoutAndFirstFrameTimeout(t *testing.T) {
	env := startTestRelay(t, Config{
		Open:              true,
		PairTimeout:       150 * time.Millisecond,
		FirstFrameTimeout: 150 * time.Millisecond,
	})
	id := newTestHostIdentity(t)

	hostCtrl, _ := registerHost(t, env, id, "")
	defer hostCtrl.Close()

	t.Run("accept-timeout-4408-and-late-accept-4404", func(t *testing.T) {
		clientConn := dialWS(t, env.baseWS+"/v2/connect/"+id.hostID)
		defer clientConn.Close()

		var incoming IncomingMessage
		if err := hostCtrl.ReadJSON(&incoming); err != nil {
			t.Fatalf("read incoming: %v", err)
		}
		// Host ignores incoming; client times out with 4408.
		expectCloseCode(t, clientConn, CloseTimeout)

		// Late host accept with expired token gets 4404.
		lateAccept := dialWS(t, env.baseWS+"/v2/accept/"+id.hostID+"/"+incoming.PairToken)
		defer lateAccept.Close()
		expectCloseCode(t, lateAccept, CloseNotFound)
	})

	t.Run("first-frame-timeout-4408", func(t *testing.T) {
		clientConn, acceptConn := pairHostAndClient(t, env, hostCtrl, id.hostID)
		defer clientConn.Close()
		defer acceptConn.Close()

		// Neither side sends a host binary frame; both close with 4408.
		expectCloseCode(t, clientConn, CloseTimeout)
		expectCloseCode(t, acceptConn, CloseTimeout)
	})
}

func TestIllegalTextFrameClosesBoth4400(t *testing.T) {
	env := startTestRelay(t, Config{Open: true})
	id := newTestHostIdentity(t)

	hostCtrl, _ := registerHost(t, env, id, "")
	defer hostCtrl.Close()

	t.Run("client-sends-text", func(t *testing.T) {
		clientConn, acceptConn := pairHostAndClient(t, env, hostCtrl, id.hostID)
		defer clientConn.Close()
		defer acceptConn.Close()

		if err := clientConn.WriteMessage(websocket.TextMessage, []byte("not-allowed")); err != nil {
			t.Fatalf("write text: %v", err)
		}
		expectCloseCode(t, clientConn, CloseBadRequest)
		expectCloseCode(t, acceptConn, CloseBadRequest)
	})

	t.Run("host-sends-text", func(t *testing.T) {
		clientConn, acceptConn := pairHostAndClient(t, env, hostCtrl, id.hostID)
		defer clientConn.Close()
		defer acceptConn.Close()

		if err := acceptConn.WriteMessage(websocket.TextMessage, []byte("not-allowed")); err != nil {
			t.Fatalf("write text: %v", err)
		}
		expectCloseCode(t, clientConn, CloseBadRequest)
		expectCloseCode(t, acceptConn, CloseBadRequest)
	})
}

func TestHeartbeatTwoMissedPongsToleratedThirdCloses(t *testing.T) {
	env := startTestRelay(t, Config{
		Open:              true,
		HeartbeatInterval: 45 * time.Millisecond,
	})
	id := newTestHostIdentity(t)

	hostCtrl, reg := registerHost(t, env, id, "")
	defer hostCtrl.Close()
	if reg.HeartbeatIntervalMs != 45 {
		t.Fatalf("expected heartbeatIntervalMs=45, got %d", reg.HeartbeatIntervalMs)
	}

	// Drop pings #1 and #2, reply to ping #3 (proving 2 missed pongs are tolerated),
	// then stop replying to pings #4, #5, #6 -> server must disconnect on 3rd miss.
	pingsSeen := 0
	var mu sync.Mutex
	hostCtrl.SetPingHandler(func(appData string) error {
		mu.Lock()
		pingsSeen++
		n := pingsSeen
		mu.Unlock()
		if n == 3 {
			return hostCtrl.WriteControl(websocket.PongMessage, []byte(appData), time.Now().Add(time.Second))
		}
		return nil // intentionally drop pong
	})

	expectCloseCode(t, hostCtrl, CloseTimeout)

	mu.Lock()
	totalPings := pingsSeen
	mu.Unlock()
	if totalPings < 6 {
		t.Fatalf("expected at least 6 pings (2 missed + 1 answered + 3 missed), got %d", totalPings)
	}
}

func TestGracefulDrainNotifiesAndRejectsWith503(t *testing.T) {
	env := startTestRelay(t, Config{
		Open:             true,
		DrainGracePeriod: 500 * time.Millisecond,
	})
	id := newTestHostIdentity(t)

	hostCtrl, _ := registerHost(t, env, id, "")
	defer hostCtrl.Close()

	clientConn, acceptConn := pairHostAndClient(t, env, hostCtrl, id.hostID)
	defer clientConn.Close()
	defer acceptConn.Close()

	// Complete first binary frame so pair is in steady state.
	if err := acceptConn.WriteMessage(websocket.BinaryMessage, []byte{0x02, 0x01}); err != nil {
		t.Fatalf("write initial binary: %v", err)
	}
	if _, _, err := clientConn.ReadMessage(); err != nil {
		t.Fatalf("read initial binary: %v", err)
	}

	drainDone := make(chan struct{})
	go func() {
		defer close(drainDone)
		env.srv.Drain(context.Background())
	}()

	// Verify all three sockets receive {"type":"drain","retryAfterMs":1000}.
	checkDrain := func(name string, conn *websocket.Conn) {
		t.Helper()
		_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
		mt, data, err := conn.ReadMessage()
		if err != nil {
			t.Fatalf("%s read drain: %v", name, err)
		}
		if mt != websocket.TextMessage {
			t.Fatalf("%s expected text drain frame, got %d", name, mt)
		}
		var dm DrainMessage
		if err := json.Unmarshal(data, &dm); err != nil {
			t.Fatalf("%s unmarshal drain: %v (%q)", name, err, string(data))
		}
		if dm.Type != "drain" || dm.RetryAfterMs != DrainRetryAfterMs {
			t.Fatalf("%s unexpected drain message: %+v", name, dm)
		}
	}

	checkDrain("hostCtrl", hostCtrl)
	checkDrain("clientConn", clientConn)
	checkDrain("acceptConn", acceptConn)

	// New HTTP and WS endpoints must return 503 while draining.
	for _, endpoint := range []string{"/healthz", "/v2/info", "/v2/host", "/v2/connect/" + id.hostID} {
		resp, err := http.Get(env.baseHTTP + endpoint)
		if err != nil {
			t.Fatalf("GET %s while draining: %v", endpoint, err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusServiceUnavailable {
			t.Fatalf("expected 503 for %s while draining, got %d", endpoint, resp.StatusCode)
		}
	}

	// Wait for drain to finish cleanly after grace window.
	select {
	case <-drainDone:
	case <-time.After(3 * time.Second):
		t.Fatal("Drain did not complete within expected window")
	}

	if got := env.srv.ActiveConns(); got != 0 {
		t.Fatalf("expected 0 active conns after drain, got %d", got)
	}
}

func TestConcurrent100PairsNoRaceNoLeak(t *testing.T) {
	const numPairs = 100

	env := startTestRelay(t, Config{
		Open:              true,
		MaxConns:          512,
		MaxClientsPerHost: 128,
	})
	id := newTestHostIdentity(t)

	hostCtrl, _ := registerHost(t, env, id, "")
	defer hostCtrl.Close()

	// Settle runtime goroutines before measuring baseline.
	runtime.GC()
	time.Sleep(50 * time.Millisecond)
	baseGoroutines := runtime.NumGoroutine()

	// Dispatch incoming pair tokens to accept goroutines on the host side.
	var acceptWG sync.WaitGroup
	ctrlStop := make(chan struct{})
	go func() {
		defer close(ctrlStop)
		for {
			var inc IncomingMessage
			if err := hostCtrl.ReadJSON(&inc); err != nil {
				return
			}
			if inc.Type != "incoming" {
				continue
			}
			acceptWG.Add(1)
			go func(token string) {
				defer acceptWG.Done()
				conn, _, err := websocket.DefaultDialer.Dial(env.baseWS+"/v2/accept/"+id.hostID+"/"+token, nil)
				if err != nil {
					return
				}
				defer conn.Close()
				// Echo one binary message back to client.
				mt, data, err := conn.ReadMessage()
				if err != nil || mt != websocket.BinaryMessage {
					return
				}
				_ = conn.WriteMessage(websocket.BinaryMessage, data)
				_ = conn.WriteControl(
					websocket.CloseMessage,
					websocket.FormatCloseMessage(websocket.CloseNormalClosure, "done"),
					time.Now().Add(time.Second),
				)
			}(inc.PairToken)
		}
	}()

	errCh := make(chan error, numPairs)
	var clientWG sync.WaitGroup
	for i := 0; i < numPairs; i++ {
		clientWG.Add(1)
		go func(idx int) {
			defer clientWG.Done()
			conn, _, err := websocket.DefaultDialer.Dial(env.baseWS+"/v2/connect/"+id.hostID, nil)
			if err != nil {
				errCh <- err
				return
			}
			defer conn.Close()

			var paired PairedMessage
			if err := conn.ReadJSON(&paired); err != nil {
				errCh <- err
				return
			}
			if paired.Type != "paired" {
				errCh <- errors.New("expected paired message")
				return
			}

			payload := make([]byte, 4096)
			_, _ = rand.Read(payload)
			if err := conn.WriteMessage(websocket.BinaryMessage, payload); err != nil {
				errCh <- err
				return
			}
			mt, echoed, err := conn.ReadMessage()
			if err != nil {
				errCh <- err
				return
			}
			if mt != websocket.BinaryMessage || !bytes.Equal(echoed, payload) {
				errCh <- errors.New("echo payload mismatch")
				return
			}
			_ = conn.WriteControl(
				websocket.CloseMessage,
				websocket.FormatCloseMessage(websocket.CloseNormalClosure, "done"),
				time.Now().Add(time.Second),
			)
		}(i)
	}

	clientWG.Wait()
	acceptWG.Wait()
	close(errCh)

	for err := range errCh {
		t.Fatalf("concurrent pair error: %v", err)
	}

	// Wait for pair sockets to finish cleanup (hostCtrl still accounts for 1 active conn).
	deadline := time.Now().Add(3 * time.Second)
	for env.srv.ActiveConns() != 1 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if got := env.srv.ActiveConns(); got != 1 {
		t.Fatalf("expected only host control conn (1) remaining, got %d", got)
	}

	_ = hostCtrl.Close()
	<-ctrlStop

	deadline = time.Now().Add(3 * time.Second)
	for env.srv.ActiveConns() != 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if got := env.srv.ActiveConns(); got != 0 {
		t.Fatalf("expected 0 active conns after host close, got %d", got)
	}

	// Verify no goroutine leak after 100 concurrent pairs.
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		runtime.GC()
		if runtime.NumGoroutine() <= baseGoroutines+10 {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("possible goroutine leak: baseline=%d final=%d", baseGoroutines, runtime.NumGoroutine())
}

func openStandbySocket(t *testing.T, env *testRelayEnv, id testHostIdentity) *websocket.Conn {
	t.Helper()
	conn := dialWS(t, env.baseWS+"/v2/standby/"+id.hostID)

	_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	var ch ChallengeMessage
	if err := conn.ReadJSON(&ch); err != nil {
		_ = conn.Close()
		t.Fatalf("read standby challenge: %v", err)
	}
	if ch.Type != "challenge" || len(ch.Nonce) < 40 {
		_ = conn.Close()
		t.Fatalf("unexpected standby challenge: %+v", ch)
	}

	sig := ed25519.Sign(id.priv, StandbySigningPayload(id.hostID, ch.Nonce))
	if err := conn.WriteJSON(StandbyAuthMessage{
		Type:      "standby",
		HostID:    id.hostID,
		Signature: base64.RawURLEncoding.EncodeToString(sig),
	}); err != nil {
		_ = conn.Close()
		t.Fatalf("write standby auth: %v", err)
	}

	var ready StandbyReadyMessage
	if err := conn.ReadJSON(&ready); err != nil {
		_ = conn.Close()
		t.Fatalf("read standby_ready: %v", err)
	}
	_ = conn.SetReadDeadline(time.Time{})
	if ready.Type != "standby_ready" {
		_ = conn.Close()
		t.Fatalf("unexpected standby_ready: %+v", ready)
	}
	return conn
}

func TestIncomingClientIP(t *testing.T) {
	for _, tt := range []struct {
		name    string
		key     string
		request bool
		want    string
	}{
		{"private", "test-key", true, "127.0.0.1"},
		{"legacy host", "test-key", false, ""},
		{"open relay", "", true, ""},
	} {
		t.Run(tt.name, func(t *testing.T) {
			env := startTestRelay(t, Config{Open: tt.key == "", AccessKey: tt.key})
			id := newTestHostIdentity(t)
			ctrl, _ := registerHostOptions(t, env, id, tt.key, tt.request)
			defer ctrl.Close()
			headers := http.Header{"X-Forwarded-For": {"203.0.113.1"}, "X-Real-Ip": {"203.0.113.2"}}
			client, _, err := websocket.DefaultDialer.Dial(env.baseWS+"/v2/connect/"+id.hostID, headers)
			if err != nil {
				t.Fatal(err)
			}
			defer client.Close()
			var incoming IncomingMessage
			if err := ctrl.ReadJSON(&incoming); err != nil {
				t.Fatal(err)
			}
			if (incoming.ClientIPRef != "") != (tt.want != "") {
				t.Fatal("unexpected address lookup availability")
			}
			if tt.want != "" {
				checkIPLookup(t, ctrl, incoming.ClientIPRef, tt.want)
			}
		})
	}
}

func checkIPLookup(t *testing.T, ctrl *websocket.Conn, ref, want string) {
	t.Helper()
	_ = ctrl.SetReadDeadline(time.Now().Add(2 * time.Second))
	defer ctrl.SetReadDeadline(time.Time{})
	if err := ctrl.WriteJSON(ClientIPMessage{Type: "get_client_ip", Ref: ref}); err != nil {
		t.Fatal(err)
	}
	var reply ClientIPMessage
	if err := ctrl.ReadJSON(&reply); err != nil {
		t.Fatal(err)
	}
	if reply.Type != "client_ip" || reply.Ref != ref || reply.ClientIP != want {
		t.Fatal("authenticated address lookup did not match the connection")
	}
}

func TestStandbyPoolInstantPairingReplenishAndFallback(t *testing.T) {
	env := startTestRelay(t, Config{
		AccessKey:         "test-key",
		CDNBaseURL:        "https://cdn.example.com",
		MaxStandbyPerHost: 2,
	})

	// /v2/info must advertise "standby-pool".
	resp, err := http.Get(env.baseHTTP + "/v2/info")
	if err != nil {
		t.Fatalf("GET /v2/info: %v", err)
	}
	var info InfoResponse
	if err := json.NewDecoder(resp.Body).Decode(&info); err != nil {
		_ = resp.Body.Close()
		t.Fatalf("decode /v2/info: %v", err)
	}
	_ = resp.Body.Close()
	hasStandbyFeature := false
	hasCompactLinkFeature := false
	for _, f := range info.Features {
		if f == "standby-pool" {
			hasStandbyFeature = true
		}
		if f == "compact-link" {
			hasCompactLinkFeature = true
		}
	}
	if !hasStandbyFeature {
		t.Fatalf("expected standby-pool in /v2/info features, got %v", info.Features)
	}
	if !hasCompactLinkFeature {
		t.Fatalf("expected compact-link in /v2/info features, got %v", info.Features)
	}

	id := newTestHostIdentity(t)

	// Standby for offline host -> 4404.
	offlineStandby := dialWS(t, env.baseWS+"/v2/standby/"+id.hostID)
	defer offlineStandby.Close()
	expectCloseCode(t, offlineStandby, CloseNotFound)

	hostCtrl, reg := registerHostOptions(t, env, id, "test-key", true)
	defer hostCtrl.Close()
	if reg.StandbyPoolSize != 2 {
		t.Fatalf("expected standbyPoolSize=2 in registered message, got %d", reg.StandbyPoolSize)
	}

	// Bad standby signature -> 4401.
	badStandby := dialWS(t, env.baseWS+"/v2/standby/"+id.hostID)
	defer badStandby.Close()
	var ch ChallengeMessage
	if err := badStandby.ReadJSON(&ch); err != nil {
		t.Fatalf("read challenge: %v", err)
	}
	_ = badStandby.WriteJSON(StandbyAuthMessage{
		Type:      "standby",
		HostID:    id.hostID,
		Signature: base64.RawURLEncoding.EncodeToString(make([]byte, ed25519.SignatureSize)),
	})
	expectCloseCode(t, badStandby, CloseUnauthorized)

	// Pre-warm 2 standby sockets.
	sb1 := openStandbySocket(t, env, id)
	defer sb1.Close()
	sb2 := openStandbySocket(t, env, id)
	defer sb2.Close()

	// 3rd standby socket exceeds cap -> 4429.
	sb3 := dialWS(t, env.baseWS+"/v2/standby/"+id.hostID)
	defer sb3.Close()
	expectCloseCode(t, sb3, CloseTooMany)

	// Incoming client pairs immediately with sb1 without waiting for /v2/accept.
	pairStart := time.Now()
	c1 := dialWS(t, env.baseWS+"/v2/connect/"+id.hostID)
	defer c1.Close()

	_ = c1.SetReadDeadline(time.Now().Add(2 * time.Second))
	var clientPaired PairedMessage
	if err := c1.ReadJSON(&clientPaired); err != nil {
		t.Fatalf("read paired on client: %v", err)
	}
	pairLatency := time.Since(pairStart)
	_ = c1.SetReadDeadline(time.Time{})
	if clientPaired.Type != "paired" || clientPaired.CDNBaseURL != "https://cdn.example.com" || clientPaired.ClientIPRef != "" {
		t.Fatalf("unexpected client paired: %+v", clientPaired)
	}

	_ = sb1.SetReadDeadline(time.Now().Add(2 * time.Second))
	var hostPaired PairedMessage
	if err := sb1.ReadJSON(&hostPaired); err != nil {
		t.Fatalf("read paired on standby host: %v", err)
	}
	_ = sb1.SetReadDeadline(time.Time{})
	if hostPaired.Type != "paired" || hostPaired.ClientIPRef == "" {
		t.Fatalf("unexpected standby host paired: %+v", hostPaired)
	}
	t.Logf("standby in-memory pair latency: %v", pairLatency)

	// Host control channel receives asynchronous replenish_standby (NOT incoming).
	_ = hostCtrl.SetReadDeadline(time.Now().Add(2 * time.Second))
	var replenish ReplenishStandbyMessage
	if err := hostCtrl.ReadJSON(&replenish); err != nil {
		t.Fatalf("read replenish_standby: %v", err)
	}
	_ = hostCtrl.SetReadDeadline(time.Time{})
	if replenish.Type != "replenish_standby" || replenish.Available != 1 || replenish.Target != 2 {
		t.Fatalf("unexpected replenish_standby: %+v", replenish)
	}

	checkIPLookup(t, hostCtrl, hostPaired.ClientIPRef, "127.0.0.1")
	// Bidirectional encrypted binary frames flow seamlessly across standby pair.
	msgC2H := []byte{0x04, 0xaa, 0xbb, 0xcc}
	if err := c1.WriteMessage(websocket.BinaryMessage, msgC2H); err != nil {
		t.Fatalf("c1 write: %v", err)
	}
	mt, gotC2H, err := sb1.ReadMessage()
	if err != nil || mt != websocket.BinaryMessage || !bytes.Equal(gotC2H, msgC2H) {
		t.Fatalf("sb1 read mismatch: mt=%d data=%x err=%v", mt, gotC2H, err)
	}
	msgH2C := []byte{0x05, 0xdd, 0xee, 0xff}
	if err := sb1.WriteMessage(websocket.BinaryMessage, msgH2C); err != nil {
		t.Fatalf("sb1 write: %v", err)
	}
	mt, gotH2C, err := c1.ReadMessage()
	if err != nil || mt != websocket.BinaryMessage || !bytes.Equal(gotH2C, msgH2C) {
		t.Fatalf("c1 read mismatch: mt=%d data=%x err=%v", mt, gotH2C, err)
	}

	// Consume 2nd standby socket (sb2).
	c2 := dialWS(t, env.baseWS+"/v2/connect/"+id.hostID)
	defer c2.Close()
	if err := c2.ReadJSON(&clientPaired); err != nil {
		t.Fatalf("c2 read paired: %v", err)
	}
	if err := sb2.ReadJSON(&hostPaired); err != nil {
		t.Fatalf("sb2 read paired: %v", err)
	}
	var replenish2 ReplenishStandbyMessage
	if err := hostCtrl.ReadJSON(&replenish2); err != nil {
		t.Fatalf("read 2nd replenish_standby: %v", err)
	}
	if replenish2.Type != "replenish_standby" || replenish2.Available != 0 {
		t.Fatalf("unexpected 2nd replenish_standby: %+v", replenish2)
	}

	// Pool is now empty: 3rd client transparently falls back to incoming + /v2/accept.
	c3, a3 := pairHostAndClient(t, env, hostCtrl, id.hostID)
	defer c3.Close()
	defer a3.Close()
	if err := a3.WriteMessage(websocket.BinaryMessage, []byte("fallback-ok")); err != nil {
		t.Fatalf("a3 write: %v", err)
	}
	mt, data, err := c3.ReadMessage()
	if err != nil || mt != websocket.BinaryMessage || string(data) != "fallback-ok" {
		t.Fatalf("fallback pair mismatch: mt=%d data=%q err=%v", mt, string(data), err)
	}
}

func TestStandbyPoolCleanupOnDisconnectReplaceDrainAndHeartbeat(t *testing.T) {
	t.Run("disconnect-and-replace-cleanup", func(t *testing.T) {
		env := startTestRelay(t, Config{Open: true})
		id := newTestHostIdentity(t)

		hostA, _ := registerHost(t, env, id, "")
		defer hostA.Close()
		sbA := openStandbySocket(t, env, id)
		defer sbA.Close()

		// Replacing hostA with hostB must close hostA's idle standby socket with 4409.
		hostB, _ := registerHost(t, env, id, "")
		defer hostB.Close()
		expectCloseCode(t, hostA, CloseReplaced)
		expectCloseCode(t, sbA, CloseReplaced)

		// Opening standby on hostB then closing hostB must close hostB's standby cleanly.
		sbB := openStandbySocket(t, env, id)
		defer sbB.Close()
		_ = hostB.Close()
		expectCloseCode(t, sbB, websocket.CloseGoingAway)

		deadline := time.Now().Add(2 * time.Second)
		for env.srv.ActiveConns() != 0 && time.Now().Before(deadline) {
			time.Sleep(10 * time.Millisecond)
		}
		if got := env.srv.ActiveConns(); got != 0 {
			t.Fatalf("expected 0 active conns after host disconnect, got %d", got)
		}
	})

	t.Run("drain-notifies-and-closes-idle-standby", func(t *testing.T) {
		env := startTestRelay(t, Config{
			Open:             true,
			DrainGracePeriod: 300 * time.Millisecond,
		})
		id := newTestHostIdentity(t)

		hostCtrl, _ := registerHost(t, env, id, "")
		defer hostCtrl.Close()
		sb := openStandbySocket(t, env, id)
		defer sb.Close()

		drainDone := make(chan struct{})
		go func() {
			defer close(drainDone)
			env.srv.Drain(context.Background())
		}()

		_ = sb.SetReadDeadline(time.Now().Add(2 * time.Second))
		var dm DrainMessage
		if err := sb.ReadJSON(&dm); err != nil {
			t.Fatalf("standby read drain: %v", err)
		}
		if dm.Type != "drain" || dm.RetryAfterMs != DrainRetryAfterMs {
			t.Fatalf("unexpected standby drain message: %+v", dm)
		}
		_ = sb.Close()
		_ = hostCtrl.Close()

		select {
		case <-drainDone:
		case <-time.After(2 * time.Second):
			t.Fatal("Drain did not complete with idle standby sockets")
		}
		if got := env.srv.ActiveConns(); got != 0 {
			t.Fatalf("expected 0 active conns after drain, got %d", got)
		}
	})

	t.Run("idle-standby-heartbeat-eviction", func(t *testing.T) {
		env := startTestRelay(t, Config{
			Open:              true,
			HeartbeatInterval: 40 * time.Millisecond,
			MaxStandbyPerHost: 1,
		})
		id := newTestHostIdentity(t)

		hostCtrl, _ := registerHost(t, env, id, "")
		defer hostCtrl.Close()
		// Keep hostCtrl alive by draining control frames (pong handled automatically).
		go func() {
			for {
				if _, _, err := hostCtrl.ReadMessage(); err != nil {
					return
				}
			}
		}()

		sb := openStandbySocket(t, env, id)
		defer sb.Close()
		// Drop all pings on standby socket -> server must evict it after 3 missed pongs.
		sb.SetPingHandler(func(string) error { return nil })
		expectCloseCode(t, sb, CloseTimeout)

		// Slot must now be free so a replacement standby socket succeeds.
		sb2 := openStandbySocket(t, env, id)
		defer sb2.Close()
	})

	t.Run("standby-first-frame-timeout", func(t *testing.T) {
		env := startTestRelay(t, Config{
			Open:              true,
			FirstFrameTimeout: 120 * time.Millisecond,
		})
		id := newTestHostIdentity(t)

		hostCtrl, _ := registerHost(t, env, id, "")
		defer hostCtrl.Close()
		sb := openStandbySocket(t, env, id)
		defer sb.Close()

		c := dialWS(t, env.baseWS+"/v2/connect/"+id.hostID)
		defer c.Close()

		var p PairedMessage
		if err := c.ReadJSON(&p); err != nil {
			t.Fatalf("client read paired: %v", err)
		}
		if err := sb.ReadJSON(&p); err != nil {
			t.Fatalf("standby read paired: %v", err)
		}
		// Neither side sends a host binary frame -> both close with 4408.
		expectCloseCode(t, c, CloseTimeout)
		expectCloseCode(t, sb, CloseTimeout)
	})
}

func TestWebShellReservedPrefixesReturn404(t *testing.T) {
	webDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(webDir, "index.html"), []byte("<html>spa-index</html>"), 0o644); err != nil {
		t.Fatalf("write index.html: %v", err)
	}
	if err := os.MkdirAll(filepath.Join(webDir, "assets"), 0o755); err != nil {
		t.Fatalf("mkdir assets: %v", err)
	}
	if err := os.WriteFile(filepath.Join(webDir, "assets", "real.js"), []byte("console.log('asset')"), 0o644); err != nil {
		t.Fatalf("write assets/real.js: %v", err)
	}
	if err := os.MkdirAll(filepath.Join(webDir, "preview"), 0o755); err != nil {
		t.Fatalf("mkdir preview: %v", err)
	}
	if err := os.WriteFile(filepath.Join(webDir, "preview", "worker-123.js"), []byte("self.onmessage=()=>{}"), 0o644); err != nil {
		t.Fatalf("write preview/worker-123.js: %v", err)
	}
	if err := os.MkdirAll(filepath.Join(webDir, "cdn", "v1", "assets"), 0o755); err != nil {
		t.Fatalf("mkdir cdn assets: %v", err)
	}
	if err := os.WriteFile(filepath.Join(webDir, "cdn", "v1", "assets", "bundle.js"), []byte("export {};"), 0o644); err != nil {
		t.Fatalf("write cdn bundle: %v", err)
	}
	if err := os.MkdirAll(filepath.Join(webDir, "cdn", "0.42.0", "assets"), 0o755); err != nil {
		t.Fatalf("mkdir cdn 0.42.0 assets: %v", err)
	}
	if err := os.WriteFile(filepath.Join(webDir, "cdn", "0.42.0", "assets", "app.js"), []byte("console.log('cdn-app');"), 0o644); err != nil {
		t.Fatalf("write cdn app.js: %v", err)
	}
	if err := os.WriteFile(filepath.Join(webDir, "cdn", "0.42.0", "assets", "app.js.br"), []byte("fake-br-payload"), 0o644); err != nil {
		t.Fatalf("write cdn app.js.br: %v", err)
	}
	var cdnAppGz bytes.Buffer
	gzw := gzip.NewWriter(&cdnAppGz)
	if _, err := gzw.Write([]byte("console.log('cdn-app');")); err != nil {
		t.Fatalf("gzip cdn app.js: %v", err)
	}
	if err := gzw.Close(); err != nil {
		t.Fatalf("close gzip cdn app.js: %v", err)
	}
	if err := os.WriteFile(filepath.Join(webDir, "cdn", "0.42.0", "assets", "app.js.gz"), cdnAppGz.Bytes(), 0o644); err != nil {
		t.Fatalf("write cdn app.js.gz: %v", err)
	}
	if err := os.MkdirAll(filepath.Join(webDir, "cdn", "0.42.0", "preview"), 0o755); err != nil {
		t.Fatalf("mkdir cdn 0.42.0 preview: %v", err)
	}
	if err := os.WriteFile(filepath.Join(webDir, "cdn", "0.42.0", "preview", "worker.js"), []byte("self.onmessage=()=>{};"), 0o644); err != nil {
		t.Fatalf("write cdn preview worker.js: %v", err)
	}

	reservedMissing := []string{
		"/api/workspace-file/download?ticket=abc",
		"/api/",
		"/plugins/demo/index.js",
		"/assets/missing.js",
		"/preview/missing-worker.js",
		"/cdn",
		"/cdn/",
		"/cdn/0.99.0/assets/missing.js",
		"/cdn/0.99.0/preview/missing.js",
		"/role-avatars/custom/a.png",
		"/harness-icons/codex",
		"/codexhost-settings.js",
	}

	checkReserved404 := func(t *testing.T, baseURL string) {
		t.Helper()
		for _, p := range reservedMissing {
			for _, method := range []string{http.MethodGet, http.MethodHead} {
				req, err := http.NewRequest(method, baseURL+p, nil)
				if err != nil {
					t.Fatalf("NewRequest %s %s: %v", method, p, err)
				}
				resp, err := http.DefaultClient.Do(req)
				if err != nil {
					t.Fatalf("%s %s: %v", method, p, err)
				}
				body, _ := io.ReadAll(resp.Body)
				_ = resp.Body.Close()
				if resp.StatusCode != http.StatusNotFound {
					t.Fatalf("%s %s: expected 404, got %d (body=%q)", method, p, resp.StatusCode, string(body))
				}
				if ct := resp.Header.Get("Content-Type"); ct != "text/plain; charset=utf-8" {
					t.Fatalf("%s %s: expected text/plain; charset=utf-8, got %q", method, p, ct)
				}
				if cc := resp.Header.Get("Cache-Control"); cc != "no-store" {
					t.Fatalf("%s %s: expected Cache-Control no-store, got %q", method, p, cc)
				}
				if method == http.MethodHead && len(body) != 0 {
					t.Fatalf("HEAD %s: expected empty body, got %dB", p, len(body))
				}
			}
		}
	}

	t.Run("web-dir-mode", func(t *testing.T) {
		env := startTestRelay(t, Config{Open: true, WebDir: webDir})
		checkReserved404(t, env.baseHTTP)

		// Real files on disk under --web-dir still serve 200 (including /assets/, /preview/, /cdn/).
		for _, tc := range []struct {
			path            string
			wantBody        string
			expectImmutable bool
		}{
			{"/assets/real.js", "console.log('asset')", true},
			{"/preview/worker-123.js", "self.onmessage=()=>{}", true},
			{"/cdn/v1/assets/bundle.js", "export {};", true},
			{"/cdn/0.42.0/assets/app.js", "console.log('cdn-app');", true},
			{"/cdn/0.42.0/preview/worker.js", "self.onmessage=()=>{};", true},
		} {
			resp, err := http.Get(env.baseHTTP + tc.path)
			if err != nil {
				t.Fatalf("GET %s: %v", tc.path, err)
			}
			body, _ := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusOK || string(body) != tc.wantBody {
				t.Fatalf("GET %s: status=%d body=%q", tc.path, resp.StatusCode, string(body))
			}
			if tc.expectImmutable && resp.Header.Get("Cache-Control") != "public, max-age=31536000, immutable" {
				t.Fatalf("GET %s: unexpected Cache-Control %q", tc.path, resp.Header.Get("Cache-Control"))
			}
		}

		// Negotiate .br and .gz cleanly for existing /cdn/<version>/assets/* files.
		rawClient := &http.Client{Transport: &http.Transport{DisableCompression: true}}
		t.Cleanup(rawClient.CloseIdleConnections)
		for _, enc := range []struct {
			accept   string
			wantEnc  string
			wantBody []byte
		}{
			{"br, gzip", "br", []byte("fake-br-payload")},
			{"gzip", "gzip", cdnAppGz.Bytes()},
		} {
			req, err := http.NewRequest(http.MethodGet, env.baseHTTP+"/cdn/0.42.0/assets/app.js", nil)
			if err != nil {
				t.Fatalf("NewRequest cdn encoding %s: %v", enc.wantEnc, err)
			}
			req.Header.Set("Accept-Encoding", enc.accept)
			resp, err := rawClient.Do(req)
			if err != nil {
				t.Fatalf("GET /cdn/0.42.0/assets/app.js (%s): %v", enc.wantEnc, err)
			}
			body, _ := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusOK || resp.Header.Get("Content-Encoding") != enc.wantEnc || !bytes.Equal(body, enc.wantBody) {
				t.Fatalf("GET cdn (%s): status=%d ce=%q bodyLen=%d", enc.wantEnc, resp.StatusCode, resp.Header.Get("Content-Encoding"), len(body))
			}
			if cc := resp.Header.Get("Cache-Control"); cc != "public, max-age=31536000, immutable" {
				t.Fatalf("GET cdn (%s): unexpected Cache-Control %q", enc.wantEnc, cc)
			}
		}

		// Root and SPA routes still return index.html.
		for _, spaPath := range []string{"/", "/thread/abc", "/api-docs"} {
			resp, err := http.Get(env.baseHTTP + spaPath)
			if err != nil {
				t.Fatalf("GET %s: %v", spaPath, err)
			}
			body, _ := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusOK || string(body) != "<html>spa-index</html>" {
				t.Fatalf("GET %s: expected 200 index.html, got status=%d body=%q", spaPath, resp.StatusCode, string(body))
			}
		}
	})

	t.Run("embedded-fs-mode", func(t *testing.T) {
		env := startTestRelay(t, Config{
			Open: true,
			EmbeddedWebFS: fstest.MapFS{
				"index.html": &fstest.MapFile{Data: []byte("<html>embedded-index</html>")},
				"sw.js":      &fstest.MapFile{Data: []byte("self.skipWaiting();")},
			},
		})
		checkReserved404(t, env.baseHTTP)

		for _, spaPath := range []string{"/", "/workspace/demo"} {
			resp, err := http.Get(env.baseHTTP + spaPath)
			if err != nil {
				t.Fatalf("GET %s: %v", spaPath, err)
			}
			body, _ := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusOK || string(body) != "<html>embedded-index</html>" {
				t.Fatalf("GET %s: expected 200 embedded index, got status=%d body=%q", spaPath, resp.StatusCode, string(body))
			}
		}
	})

	t.Run("fallback-html-mode", func(t *testing.T) {
		env := startTestRelay(t, Config{Open: true})
		checkReserved404(t, env.baseHTTP)

		resp, err := http.Get(env.baseHTTP + "/")
		if err != nil {
			t.Fatalf("GET /: %v", err)
		}
		body, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), "CodexHost Relay v2") {
			t.Fatalf("GET /: expected fallback HTML, got status=%d", resp.StatusCode)
		}
	})
}

func TestPairedTunnelPeriodicPingKeepalive(t *testing.T) {
	runKeepaliveForwardingCase := func(t *testing.T, useStandby bool) {
		t.Helper()
		runtime.GC()
		time.Sleep(30 * time.Millisecond)
		baseGoroutines := runtime.NumGoroutine()

		env := startTestRelay(t, Config{
			Open:              true,
			HeartbeatInterval: 40 * time.Millisecond,
			MaxStandbyPerHost: 1,
		})
		id := newTestHostIdentity(t)

		hostCtrl, _ := registerHost(t, env, id, "")
		defer hostCtrl.Close()

		var clientConn, hostDataConn *websocket.Conn
		if useStandby {
			sb := openStandbySocket(t, env, id)
			clientConn = dialWS(t, env.baseWS+"/v2/connect/"+id.hostID)

			var p PairedMessage
			if err := clientConn.ReadJSON(&p); err != nil {
				t.Fatalf("client read paired: %v", err)
			}
			if err := sb.ReadJSON(&p); err != nil {
				t.Fatalf("standby read paired: %v", err)
			}
			hostDataConn = sb
		} else {
			clientConn, hostDataConn = pairHostAndClient(t, env, hostCtrl, id.hostID)
		}
		defer clientConn.Close()
		defer hostDataConn.Close()

		// Keep host control socket draining control frames so its own heartbeat stays healthy.
		ctrlDone := make(chan struct{})
		go func() {
			defer close(ctrlDone)
			for {
				if _, _, err := hostCtrl.ReadMessage(); err != nil {
					return
				}
			}
		}()

		var clientPings, hostPings atomic.Int32
		var clientWriteMu, hostWriteMu sync.Mutex
		clientConn.SetPingHandler(func(appData string) error {
			clientPings.Add(1)
			clientWriteMu.Lock()
			defer clientWriteMu.Unlock()
			return clientConn.WriteControl(websocket.PongMessage, []byte(appData), time.Now().Add(time.Second))
		})
		hostDataConn.SetPingHandler(func(appData string) error {
			hostPings.Add(1)
			hostWriteMu.Lock()
			defer hostWriteMu.Unlock()
			return hostDataConn.WriteControl(websocket.PongMessage, []byte(appData), time.Now().Add(time.Second))
		})

		clientRecv := make(chan []byte, 16)
		hostRecv := make(chan []byte, 16)
		clientReadDone := make(chan struct{})
		hostReadDone := make(chan struct{})

		go func() {
			defer close(clientReadDone)
			for {
				mt, data, err := clientConn.ReadMessage()
				if err != nil {
					return
				}
				if mt == websocket.BinaryMessage {
					clientRecv <- data
				}
			}
		}()
		go func() {
			defer close(hostReadDone)
			for {
				mt, data, err := hostDataConn.ReadMessage()
				if err != nil {
					return
				}
				if mt == websocket.BinaryMessage {
					hostRecv <- data
				}
			}
		}()

		// Exchange bidirectional binary frames across multiple 40ms ping intervals.
		for i := 0; i < 6; i++ {
			h2c := []byte("host-to-client-" + strconv.Itoa(i))
			hostWriteMu.Lock()
			err := hostDataConn.WriteMessage(websocket.BinaryMessage, h2c)
			hostWriteMu.Unlock()
			if err != nil {
				t.Fatalf("host write #%d: %v", i, err)
			}
			select {
			case got := <-clientRecv:
				if !bytes.Equal(got, h2c) {
					t.Fatalf("client recv #%d mismatch: got %q want %q", i, got, h2c)
				}
			case <-time.After(2 * time.Second):
				t.Fatalf("timed out waiting for client recv #%d", i)
			}

			c2h := []byte("client-to-host-" + strconv.Itoa(i))
			clientWriteMu.Lock()
			err = clientConn.WriteMessage(websocket.BinaryMessage, c2h)
			clientWriteMu.Unlock()
			if err != nil {
				t.Fatalf("client write #%d: %v", i, err)
			}
			select {
			case got := <-hostRecv:
				if !bytes.Equal(got, c2h) {
					t.Fatalf("host recv #%d mismatch: got %q want %q", i, got, c2h)
				}
			case <-time.After(2 * time.Second):
				t.Fatalf("timed out waiting for host recv #%d", i)
			}

			time.Sleep(35 * time.Millisecond)
		}

		deadline := time.Now().Add(2 * time.Second)
		for (clientPings.Load() < 3 || hostPings.Load() < 3) && time.Now().Before(deadline) {
			time.Sleep(15 * time.Millisecond)
		}
		if clientPings.Load() < 3 || hostPings.Load() < 3 {
			t.Fatalf("expected >=3 server pings on both sides, got client=%d host=%d",
				clientPings.Load(), hostPings.Load())
		}

		// Close tunnel cleanly and verify all connections & goroutines tear down without leaks.
		clientWriteMu.Lock()
		_ = clientConn.WriteControl(
			websocket.CloseMessage,
			websocket.FormatCloseMessage(websocket.CloseNormalClosure, "done"),
			time.Now().Add(time.Second),
		)
		clientWriteMu.Unlock()
		_ = clientConn.Close()

		<-clientReadDone
		<-hostReadDone
		_ = hostCtrl.Close()
		<-ctrlDone

		deadline = time.Now().Add(2 * time.Second)
		for env.srv.ActiveConns() != 0 && time.Now().Before(deadline) {
			time.Sleep(10 * time.Millisecond)
		}
		if got := env.srv.ActiveConns(); got != 0 {
			t.Fatalf("expected 0 active conns after close, got %d", got)
		}

		deadline = time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			runtime.GC()
			if runtime.NumGoroutine() <= baseGoroutines+10 {
				return
			}
			time.Sleep(25 * time.Millisecond)
		}
		t.Fatalf("possible goroutine leak: baseline=%d final=%d", baseGoroutines, runtime.NumGoroutine())
	}

	t.Run("standby-paired-keepalive-and-forwarding", func(t *testing.T) {
		runKeepaliveForwardingCase(t, true)
	})

	t.Run("accept-paired-keepalive-and-forwarding", func(t *testing.T) {
		runKeepaliveForwardingCase(t, false)
	})

	t.Run("unresponsive-peer-closes-both-sides-4408", func(t *testing.T) {
		env := startTestRelay(t, Config{
			Open:              true,
			HeartbeatInterval: 40 * time.Millisecond,
			FirstFrameTimeout: 5 * time.Second,
			MaxStandbyPerHost: 1,
		})
		id := newTestHostIdentity(t)

		hostCtrl, _ := registerHost(t, env, id, "")
		defer hostCtrl.Close()
		sb := openStandbySocket(t, env, id)
		defer sb.Close()

		clientConn := dialWS(t, env.baseWS+"/v2/connect/"+id.hostID)
		defer clientConn.Close()

		var p PairedMessage
		if err := clientConn.ReadJSON(&p); err != nil {
			t.Fatalf("client read paired: %v", err)
		}
		if err := sb.ReadJSON(&p); err != nil {
			t.Fatalf("standby read paired: %v", err)
		}

		go func() {
			for {
				if _, _, err := hostCtrl.ReadMessage(); err != nil {
					return
				}
			}
		}()

		// Complete first binary frame so FirstFrameTimeout cannot explain the close.
		if err := sb.WriteMessage(websocket.BinaryMessage, []byte{0x02, 0x01}); err != nil {
			t.Fatalf("write initial binary: %v", err)
		}
		if _, _, err := clientConn.ReadMessage(); err != nil {
			t.Fatalf("read initial binary: %v", err)
		}

		// Drop all Pings on clientConn while standby host replies normally -> both sides close with 4408.
		var clientPings atomic.Int32
		clientConn.SetPingHandler(func(string) error {
			clientPings.Add(1)
			return nil
		})

		readCloseCode := func(conn *websocket.Conn) (int, error) {
			_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
			_, _, err := conn.ReadMessage()
			if err == nil {
				return 0, errors.New("expected close error, got message")
			}
			var ce *websocket.CloseError
			if !errors.As(err, &ce) {
				return 0, err
			}
			return ce.Code, nil
		}

		type closeRes struct {
			code int
			err  error
		}
		sbResCh := make(chan closeRes, 1)
		go func() {
			code, err := readCloseCode(sb)
			sbResCh <- closeRes{code: code, err: err}
		}()

		clientCode, clientErr := readCloseCode(clientConn)
		sbRes := <-sbResCh
		if clientErr != nil || clientCode != CloseTimeout {
			t.Fatalf("client close: expected %d, got code=%d err=%v", CloseTimeout, clientCode, clientErr)
		}
		if sbRes.err != nil || sbRes.code != CloseTimeout {
			t.Fatalf("host close: expected %d, got code=%d err=%v", CloseTimeout, sbRes.code, sbRes.err)
		}
		if clientPings.Load() < 3 {
			t.Fatalf("expected >=3 pings before timeout, got %d", clientPings.Load())
		}

		deadline := time.Now().Add(2 * time.Second)
		for env.srv.ActiveConns() != 1 && time.Now().Before(deadline) {
			time.Sleep(10 * time.Millisecond)
		}
		if got := env.srv.ActiveConns(); got != 1 {
			t.Fatalf("expected only hostCtrl (1) remaining, got %d", got)
		}
	})
}
