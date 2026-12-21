package relayv2

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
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
	for _, coveRef := range []string{
		"/cove-otter-day.webp",
		"/cove-otter-night.webp",
		`rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png"`,
		`rel="manifest" href="/manifest.webmanifest"`,
	} {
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
	for _, shellPath := range []string{
		"/cove-otter-day.webp",
		"/cove-otter-night.webp",
		"/apple-touch-icon.png",
		"/apple-touch-icon-precomposed.png",
		"/manifest.webmanifest",
		"/icon-192.png",
		"/icon-512.png",
		"/favicon.svg",
		"/favicon.ico",
	} {
		if !strings.Contains(sw, shellPath) {
			t.Fatalf("expected sw.js SHELL_PATHS to include %s", shellPath)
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

func assertValidPNG(t *testing.T, label string, data []byte, wantW, wantH uint32, wantOpaqueRGB bool) {
	t.Helper()
	pngSig := []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}
	if len(data) < 26 || !bytes.Equal(data[:8], pngSig) {
		t.Fatalf("%s: expected valid PNG signature, got %d bytes", label, len(data))
	}
	w := binary.BigEndian.Uint32(data[16:20])
	h := binary.BigEndian.Uint32(data[20:24])
	colorType := data[25]
	if w != wantW || h != wantH {
		t.Fatalf("%s: expected %dx%d PNG, got %dx%d", label, wantW, wantH, w, h)
	}
	if wantOpaqueRGB && colorType != 2 {
		t.Fatalf("%s: expected opaque RGB PNG (color_type=2) for iOS Home Screen, got %d", label, colorType)
	}
}

func TestRelayServerServesPWAIconsAndManifestDirectly(t *testing.T) {
	shellFS := WebShellFS()
	appleIcon, err := fs.ReadFile(shellFS, "apple-touch-icon.png")
	if err != nil {
		t.Fatalf("read embedded apple-touch-icon.png: %v", err)
	}
	icon192, err := fs.ReadFile(shellFS, "icon-192.png")
	if err != nil {
		t.Fatalf("read embedded icon-192.png: %v", err)
	}
	icon512, err := fs.ReadFile(shellFS, "icon-512.png")
	if err != nil {
		t.Fatalf("read embedded icon-512.png: %v", err)
	}
	manifestBytes, err := fs.ReadFile(shellFS, "manifest.webmanifest")
	if err != nil {
		t.Fatalf("read embedded manifest.webmanifest: %v", err)
	}

	t.Run("embedded-fs-protected-no-tunnel", func(t *testing.T) {
		// Even with AccessKey required and zero hosts connected, iOS native icon/manifest
		// fetches must succeed directly from the origin HTTP server.
		srv, err := relay.NewServer(relay.Config{
			AccessKey:     "chrv2_secret_test_key",
			EmbeddedWebFS: shellFS,
		})
		if err != nil {
			t.Fatalf("NewServer: %v", err)
		}
		ts := httptest.NewServer(srv)
		t.Cleanup(ts.Close)

		client := &http.Client{Transport: &http.Transport{DisableCompression: true}}
		t.Cleanup(client.CloseIdleConnections)

		for _, iconPath := range []string{
			"/apple-touch-icon.png",
			"/apple-touch-icon-precomposed.png",
			"/apple-touch-icon-180x180.png",
			"/apple-touch-icon-180x180-precomposed.png",
		} {
			req, _ := http.NewRequest(http.MethodGet, ts.URL+iconPath, nil)
			req.Header.Set("Accept-Encoding", "gzip")
			resp, err := client.Do(req)
			if err != nil {
				t.Fatalf("GET %s: %v", iconPath, err)
			}
			body, _ := io.ReadAll(resp.Body)
			_ = resp.Body.Close()

			if resp.StatusCode != http.StatusOK {
				t.Fatalf("GET %s: expected 200, got %d", iconPath, resp.StatusCode)
			}
			if ct := resp.Header.Get("Content-Type"); ct != "image/png" {
				t.Fatalf("GET %s: expected Content-Type image/png, got %q", iconPath, ct)
			}
			if ce := resp.Header.Get("Content-Encoding"); ce != "" {
				t.Fatalf("GET %s: expected uncompressed PNG, got Content-Encoding %q", iconPath, ce)
			}
			assertValidPNG(t, iconPath, body, 180, 180, true)
			if !bytes.Equal(body, appleIcon) {
				t.Fatalf("GET %s: body mismatch (%dB vs %dB)", iconPath, len(body), len(appleIcon))
			}
		}

		for _, tc := range []struct {
			path string
			want []byte
			size uint32
		}{
			{"/icon-192.png", icon192, 192},
			{"/icon-512.png", icon512, 512},
		} {
			resp, err := client.Get(ts.URL + tc.path)
			if err != nil {
				t.Fatalf("GET %s: %v", tc.path, err)
			}
			body, _ := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusOK || resp.Header.Get("Content-Type") != "image/png" {
				t.Fatalf("GET %s: status=%d ct=%q", tc.path, resp.StatusCode, resp.Header.Get("Content-Type"))
			}
			assertValidPNG(t, tc.path, body, tc.size, tc.size, false)
			if !bytes.Equal(body, tc.want) {
				t.Fatalf("GET %s: body mismatch", tc.path)
			}
		}

		// Manifest served with application/manifest+json and no-cache.
		resp, err := client.Get(ts.URL + "/manifest.webmanifest")
		if err != nil {
			t.Fatalf("GET /manifest.webmanifest: %v", err)
		}
		mBody, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET /manifest.webmanifest: expected 200, got %d", resp.StatusCode)
		}
		if ct := resp.Header.Get("Content-Type"); ct != "application/manifest+json; charset=utf-8" {
			t.Fatalf("GET /manifest.webmanifest: unexpected Content-Type %q", ct)
		}
		if cc := resp.Header.Get("Cache-Control"); cc != "no-cache" {
			t.Fatalf("GET /manifest.webmanifest: expected Cache-Control no-cache, got %q", cc)
		}
		var manifest struct {
			Name     string `json:"name"`
			StartURL string `json:"start_url"`
			Display  string `json:"display"`
			Icons    []struct {
				Src string `json:"src"`
			} `json:"icons"`
		}
		if err := json.Unmarshal(mBody, &manifest); err != nil {
			t.Fatalf("decode manifest.webmanifest: %v", err)
		}
		if manifest.Name != "CodexHost" || manifest.StartURL != "/" || manifest.Display != "standalone" || len(manifest.Icons) < 2 {
			t.Fatalf("unexpected manifest payload: %+v", manifest)
		}

		// SVG and ICO favicons.
		for _, svgPath := range []string{"/favicon.svg", "/favicon-dark.svg"} {
			r, err := client.Get(ts.URL + svgPath)
			if err != nil {
				t.Fatalf("GET %s: %v", svgPath, err)
			}
			b, _ := io.ReadAll(r.Body)
			_ = r.Body.Close()
			if r.StatusCode != http.StatusOK || r.Header.Get("Content-Type") != "image/svg+xml" || !bytes.Contains(b, []byte("<svg")) {
				t.Fatalf("GET %s: unexpected status=%d ct=%q len=%d", svgPath, r.StatusCode, r.Header.Get("Content-Type"), len(b))
			}
		}
		icoResp, err := client.Get(ts.URL + "/favicon.ico")
		if err != nil {
			t.Fatalf("GET /favicon.ico: %v", err)
		}
		icoBody, _ := io.ReadAll(icoResp.Body)
		_ = icoResp.Body.Close()
		if icoResp.StatusCode != http.StatusOK || icoResp.Header.Get("Content-Type") != "image/x-icon" {
			t.Fatalf("GET /favicon.ico: unexpected status=%d ct=%q", icoResp.StatusCode, icoResp.Header.Get("Content-Type"))
		}
		if len(icoBody) < 4 || !bytes.Equal(icoBody[:4], []byte{0, 0, 1, 0}) {
			t.Fatalf("GET /favicon.ico: expected ICO header, got %x", icoBody[:min(4, len(icoBody))])
		}
	})

	t.Run("web-dir-falls-back-to-embedded-pwa-assets", func(t *testing.T) {
		webDir := t.TempDir()
		if err := os.WriteFile(filepath.Join(webDir, "index.html"), []byte("<html>custom-index</html>"), 0o600); err != nil {
			t.Fatalf("write index.html: %v", err)
		}
		srv, err := relay.NewServer(relay.Config{
			Open:          true,
			WebDir:        webDir,
			EmbeddedWebFS: shellFS,
		})
		if err != nil {
			t.Fatalf("NewServer: %v", err)
		}
		ts := httptest.NewServer(srv)
		t.Cleanup(ts.Close)

		resp, err := http.Get(ts.URL + "/apple-touch-icon.png")
		if err != nil {
			t.Fatalf("GET /apple-touch-icon.png: %v", err)
		}
		body, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK || resp.Header.Get("Content-Type") != "image/png" {
			t.Fatalf("expected embedded PNG fallback, got status=%d ct=%q", resp.StatusCode, resp.Header.Get("Content-Type"))
		}
		assertValidPNG(t, "/apple-touch-icon.png", body, 180, 180, true)

		mResp, err := http.Get(ts.URL + "/manifest.webmanifest")
		if err != nil {
			t.Fatalf("GET /manifest.webmanifest: %v", err)
		}
		mBody, _ := io.ReadAll(mResp.Body)
		_ = mResp.Body.Close()
		if mResp.StatusCode != http.StatusOK || mResp.Header.Get("Content-Type") != "application/manifest+json; charset=utf-8" {
			t.Fatalf("expected embedded manifest fallback, got status=%d ct=%q", mResp.StatusCode, mResp.Header.Get("Content-Type"))
		}
		if !bytes.Equal(mBody, manifestBytes) {
			t.Fatalf("manifest fallback body mismatch")
		}
	})

	t.Run("web-dir-assets-subdir-aliases", func(t *testing.T) {
		webDir := t.TempDir()
		assetsDir := filepath.Join(webDir, "assets")
		if err := os.MkdirAll(assetsDir, 0o755); err != nil {
			t.Fatalf("mkdir assets: %v", err)
		}
		if err := os.WriteFile(filepath.Join(webDir, "index.html"), []byte("<html>dir-index</html>"), 0o600); err != nil {
			t.Fatalf("write index.html: %v", err)
		}
		if err := os.WriteFile(filepath.Join(assetsDir, "apple-touch-icon.png"), appleIcon, 0o600); err != nil {
			t.Fatalf("write apple-touch-icon.png: %v", err)
		}
		if err := os.WriteFile(filepath.Join(assetsDir, "manifest.webmanifest"), manifestBytes, 0o600); err != nil {
			t.Fatalf("write manifest.webmanifest: %v", err)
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

		resp, err := http.Get(ts.URL + "/apple-touch-icon-precomposed.png")
		if err != nil {
			t.Fatalf("GET /apple-touch-icon-precomposed.png: %v", err)
		}
		body, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK || resp.Header.Get("Content-Type") != "image/png" || !bytes.Equal(body, appleIcon) {
			t.Fatalf("unexpected precomposed web-dir response: status=%d ct=%q len=%d", resp.StatusCode, resp.Header.Get("Content-Type"), len(body))
		}

		mResp, err := http.Get(ts.URL + "/manifest.webmanifest")
		if err != nil {
			t.Fatalf("GET /manifest.webmanifest: %v", err)
		}
		mBody, _ := io.ReadAll(mResp.Body)
		_ = mResp.Body.Close()
		if mResp.StatusCode != http.StatusOK || mResp.Header.Get("Content-Type") != "application/manifest+json; charset=utf-8" || !bytes.Equal(mBody, manifestBytes) {
			t.Fatalf("unexpected web-dir manifest response: status=%d ct=%q", mResp.StatusCode, mResp.Header.Get("Content-Type"))
		}
	})
}
