package relayv2

import (
	"bytes"
	"io"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/BytePioneer-AI/codex-host/services/relay-v2/internal/relay"
)

func TestWebShellFSServesSingleDocumentAndStandaloneSW(t *testing.T) {
	shellFS := WebShellFS()

	indexBytes, err := fs.ReadFile(shellFS, "index.html")
	if err != nil {
		t.Fatalf("read embedded index.html: %v", err)
	}
	html := string(indexBytes)
	if !strings.Contains(html, `<style id="shell-styles">`) {
		t.Fatalf("expected inlined #shell-styles block in embedded index.html")
	}
	if !strings.Contains(html, `<script type="module">`) {
		t.Fatalf("expected inlined module script in embedded index.html")
	}
	for _, externalRef := range []string{`href="./styles.css"`, `src="./boot.js"`, `href="./mux.js"`, `href="./crypto.js"`} {
		if strings.Contains(html, externalRef) {
			t.Fatalf("embedded index.html should not reference external %s", externalRef)
		}
	}
	if strings.Contains(html, "data:image/webp;base64") {
		t.Fatalf("embedded index.html must not base64-inline cove webp hero assets")
	}
	for _, coveRef := range []string{"/cove-otter-day.webp", "/cove-otter-night.webp"} {
		if !strings.Contains(html, coveRef) {
			t.Fatalf("expected embedded index.html to reference %s", coveRef)
		}
	}

	swBytes, err := fs.ReadFile(shellFS, "sw.js")
	if err != nil {
		t.Fatalf("read embedded sw.js: %v", err)
	}
	sw := string(swBytes)
	if !strings.Contains(sw, "codexhost-v2-cas-v1") {
		t.Fatalf("expected embedded sw.js to contain CAS cache name")
	}
	for _, covePath := range []string{"/cove-otter-day.webp", "/cove-otter-night.webp"} {
		if !strings.Contains(sw, covePath) {
			t.Fatalf("expected sw.js SHELL_PATHS to include %s", covePath)
		}
	}

	for _, name := range []string{"cove-otter-day.webp", "cove-otter-night.webp"} {
		data, err := fs.ReadFile(shellFS, name)
		if err != nil {
			t.Fatalf("read embedded %s: %v", name, err)
		}
		if len(data) < 12 || !bytes.Equal(data[0:4], []byte("RIFF")) || !bytes.Equal(data[8:12], []byte("WEBP")) {
			t.Fatalf("expected %s to be a valid WebP image, got %d bytes", name, len(data))
		}
	}
}

func TestRelayServerServesCoveWebPAssetsInEmbeddedAndWebDirModes(t *testing.T) {
	shellFS := WebShellFS()
	dayBytes, err := fs.ReadFile(shellFS, "cove-otter-day.webp")
	if err != nil {
		t.Fatalf("read day webp: %v", err)
	}
	nightBytes, err := fs.ReadFile(shellFS, "cove-otter-night.webp")
	if err != nil {
		t.Fatalf("read night webp: %v", err)
	}

	wantCacheControl := "public, max-age=31536000, immutable"

	t.Run("embedded-fs-mode", func(t *testing.T) {
		srv, err := relay.NewServer(relay.Config{
			Open:          true,
			EmbeddedWebFS: shellFS,
		})
		if err != nil {
			t.Fatalf("NewServer: %v", err)
		}
		ts := httptest.NewServer(srv)
		t.Cleanup(ts.Close)

		client := &http.Client{
			Transport: &http.Transport{DisableCompression: true},
		}
		t.Cleanup(client.CloseIdleConnections)

		for _, tc := range []struct {
			path string
			want []byte
		}{
			{"/cove-otter-day.webp", dayBytes},
			{"/cove-otter-night.webp", nightBytes},
		} {
			req, err := http.NewRequest(http.MethodGet, ts.URL+tc.path, nil)
			if err != nil {
				t.Fatalf("NewRequest %s: %v", tc.path, err)
			}
			req.Header.Set("Accept-Encoding", "gzip")
			resp, err := client.Do(req)
			if err != nil {
				t.Fatalf("GET %s: %v", tc.path, err)
			}
			body, _ := io.ReadAll(resp.Body)
			_ = resp.Body.Close()

			if resp.StatusCode != http.StatusOK {
				t.Fatalf("GET %s: expected 200, got %d", tc.path, resp.StatusCode)
			}
			if ct := resp.Header.Get("Content-Type"); ct != "image/webp" {
				t.Fatalf("GET %s: expected Content-Type image/webp, got %q", tc.path, ct)
			}
			if cc := resp.Header.Get("Cache-Control"); cc != wantCacheControl {
				t.Fatalf("GET %s: expected Cache-Control %q, got %q", tc.path, wantCacheControl, cc)
			}
			if ce := resp.Header.Get("Content-Encoding"); ce != "" {
				t.Fatalf("GET %s: expected uncompressed webp, got Content-Encoding %q", tc.path, ce)
			}
			if !bytes.Equal(body, tc.want) {
				t.Fatalf("GET %s: body mismatch (%dB vs %dB)", tc.path, len(body), len(tc.want))
			}

			// Conditional 304 check
			etag := resp.Header.Get("ETag")
			if etag == "" {
				t.Fatalf("GET %s: expected non-empty ETag", tc.path)
			}
			req304, _ := http.NewRequest(http.MethodGet, ts.URL+tc.path, nil)
			req304.Header.Set("If-None-Match", etag)
			resp304, err := client.Do(req304)
			if err != nil {
				t.Fatalf("conditional GET %s: %v", tc.path, err)
			}
			_ = resp304.Body.Close()
			if resp304.StatusCode != http.StatusNotModified {
				t.Fatalf("conditional GET %s: expected 304, got %d", tc.path, resp304.StatusCode)
			}
		}
	})

	t.Run("web-dir-mode", func(t *testing.T) {
		for _, layout := range []struct {
			name   string
			subdir string
		}{
			{"root-files", ""},
			{"assets-subdir", "assets"},
		} {
			t.Run(layout.name, func(t *testing.T) {
				webDir := t.TempDir()
				if err := os.WriteFile(filepath.Join(webDir, "index.html"), []byte("<html>ok</html>"), 0o600); err != nil {
					t.Fatalf("write index.html: %v", err)
				}
				destDir := webDir
				if layout.subdir != "" {
					destDir = filepath.Join(webDir, layout.subdir)
					if err := os.MkdirAll(destDir, 0o755); err != nil {
						t.Fatalf("mkdir %s: %v", destDir, err)
					}
				}
				if err := os.WriteFile(filepath.Join(destDir, "cove-otter-day.webp"), dayBytes, 0o600); err != nil {
					t.Fatalf("write day webp: %v", err)
				}
				if err := os.WriteFile(filepath.Join(destDir, "cove-otter-night.webp"), nightBytes, 0o600); err != nil {
					t.Fatalf("write night webp: %v", err)
				}

				srv, err := relay.NewServer(relay.Config{
					Open:   true,
					WebDir: webDir,
				})
				if err != nil {
					t.Fatalf("NewServer: %v", err)
				}
				ts := httptest.NewServer(srv)
				t.Cleanup(ts.Close)

				for _, tc := range []struct {
					path string
					want []byte
				}{
					{"/cove-otter-day.webp", dayBytes},
					{"/cove-otter-night.webp", nightBytes},
				} {
					resp, err := http.Get(ts.URL + tc.path)
					if err != nil {
						t.Fatalf("GET %s: %v", tc.path, err)
					}
					body, _ := io.ReadAll(resp.Body)
					_ = resp.Body.Close()

					if resp.StatusCode != http.StatusOK {
						t.Fatalf("GET %s: expected 200, got %d", tc.path, resp.StatusCode)
					}
					if ct := resp.Header.Get("Content-Type"); ct != "image/webp" {
						t.Fatalf("GET %s: expected Content-Type image/webp, got %q", tc.path, ct)
					}
					if cc := resp.Header.Get("Cache-Control"); cc != wantCacheControl {
						t.Fatalf("GET %s: expected Cache-Control %q, got %q", tc.path, wantCacheControl, cc)
					}
					if !bytes.Equal(body, tc.want) {
						t.Fatalf("GET %s: body mismatch (%dB vs %dB)", tc.path, len(body), len(tc.want))
					}
				}
			})
		}
	})
}
