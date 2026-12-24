package relay

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestCompareSemVer(t *testing.T) {
	cases := []struct {
		a, b    string
		want    int
		wantErr bool
	}{
		{a: "0.53.0", b: "0.60.0", want: -1},
		{a: "0.60.0", b: "0.53.0", want: 1},
		{a: "v0.60.0", b: "0.60.0", want: 0},
		{a: "0.60.0+abc1234", b: "0.60.0+def5678", want: 0},
		{a: "v0.60.1+build.1", b: "0.60.0+build.9", want: 1},
		{a: "0.60.0", b: "0.60.0-rc.1", want: 1},
		{a: "0.60.0-beta.2", b: "0.60.0-beta.10", want: -1},
		{a: "1.0.0", b: "0.99.99", want: 1},
		{a: "not-a-version", b: "0.60.0", wantErr: true},
		{a: "0.60", b: "0.60.0", wantErr: true},
		{a: "01.2.3", b: "1.2.3", wantErr: true},
	}

	for _, tc := range cases {
		got, err := CompareSemVer(tc.a, tc.b)
		if tc.wantErr {
			if err == nil {
				t.Fatalf("CompareSemVer(%q, %q) expected error, got %d", tc.a, tc.b, got)
			}
			continue
		}
		if err != nil {
			t.Fatalf("CompareSemVer(%q, %q) unexpected error: %v", tc.a, tc.b, err)
		}
		if got != tc.want {
			t.Fatalf("CompareSemVer(%q, %q) = %d, want %d", tc.a, tc.b, got, tc.want)
		}
	}
}

func TestValidateDownloadURL(t *testing.T) {
	allowed := []string{
		"https://dl.chost.dev/relay-v2/latest.json",
		"https://github.com/BytePioneer-AI/codex-host/releases/latest/download/release-manifest.json",
		"https://objects.githubusercontent.com/github-production-release-asset/123",
		"https://release-assets.githubusercontent.com/github-production-release-asset/456",
	}
	for _, raw := range allowed {
		if _, err := ValidateDownloadURL(raw, nil, false); err != nil {
			t.Fatalf("ValidateDownloadURL(%q) unexpectedly failed: %v", raw, err)
		}
	}

	rejected := []string{
		"http://dl.chost.dev/relay-v2/latest.json",
		"https://evil.example.com/relay-v2/latest.json",
		"https://dl.chost.dev.evil.com/relay-v2/latest.json",
		"file:///etc/passwd",
		"https://cnb.cool/BytePioneer-AI/codex-host/-/releases/latest/download/release-manifest.json",
	}
	for _, raw := range rejected {
		if _, err := ValidateDownloadURL(raw, nil, false); err == nil {
			t.Fatalf("ValidateDownloadURL(%q) expected rejection, got nil", raw)
		}
	}
}

func sha256HexBytes(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func makeFakeRelayScript(version string) []byte {
	return []byte(fmt.Sprintf("#!/bin/sh\necho %s\n", version))
}

func TestSelfUpdateSkipsContainerAndNonSystemd(t *testing.T) {
	var hits int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits++
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	var stdout bytes.Buffer
	res, err := RunSelfUpdate(context.Background(), SelfUpdateOptions{
		CurrentVersion:    "0.53.0",
		ManifestURL:       srv.URL + "/latest.json",
		AllowedHosts:      []string{"127.0.0.1"},
		AllowInsecureHTTP: true,
		GOOS:              "linux",
		GOARCH:            "amd64",
		Stdout:            &stdout,
		IsContainer:       func() bool { return true },
		IsSystemdActive:   func() bool { return true },
	})
	if err != nil {
		t.Fatalf("container skip returned error: %v", err)
	}
	if !res.Skipped || res.SkipReason != "container" || hits != 0 {
		t.Fatalf("expected zero-traffic container skip, got %+v (hits=%d)", res, hits)
	}

	stdout.Reset()
	res, err = RunSelfUpdate(context.Background(), SelfUpdateOptions{
		CurrentVersion:    "0.53.0",
		ManifestURL:       srv.URL + "/latest.json",
		AllowedHosts:      []string{"127.0.0.1"},
		AllowInsecureHTTP: true,
		GOOS:              "linux",
		GOARCH:            "amd64",
		Stdout:            &stdout,
		IsContainer:       func() bool { return false },
		IsSystemdActive:   func() bool { return false },
	})
	if err != nil {
		t.Fatalf("non-systemd skip returned error: %v", err)
	}
	if !res.Skipped || res.SkipReason != "non-systemd" || hits != 0 {
		t.Fatalf("expected zero-traffic non-systemd skip, got %+v (hits=%d)", res, hits)
	}
}

func TestSelfUpdateSkipsWhenUpToDate(t *testing.T) {
	var binaryDownloads int
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/latest.json" {
			_ = json.NewEncoder(w).Encode(ReleaseManifest{
				SchemaVersion: 1,
				TagName:       "v0.60.0",
				Version:       "0.60.0",
				Assets: []ReleaseManifestAsset{
					{
						Name:   "codexhost-relay-v2-linux-amd64",
						Size:   100,
						SHA256: strings.Repeat("a", 64),
						URL:    srv.URL + "/v0.60.0/codexhost-relay-v2-linux-amd64",
					},
				},
			})
			return
		}
		binaryDownloads++
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	parsed, _ := url.Parse(srv.URL)
	var systemctlCalls int
	res, err := RunSelfUpdate(context.Background(), SelfUpdateOptions{
		CurrentVersion:    "0.60.0+deadbeef",
		ManifestURL:       srv.URL + "/latest.json",
		AllowedHosts:      []string{parsed.Hostname()},
		AllowInsecureHTTP: true,
		GOOS:              "linux",
		GOARCH:            "amd64",
		IsContainer:       func() bool { return false },
		IsSystemdActive:   func() bool { return true },
		RunSystemctl: func(ctx context.Context, args ...string) error {
			systemctlCalls++
			return nil
		},
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if res.Updated || res.UpdateAvail || binaryDownloads != 0 || systemctlCalls != 0 {
		t.Fatalf("expected zero-download no-op, got res=%+v downloads=%d systemctl=%d", res, binaryDownloads, systemctlCalls)
	}
}

func TestSelfUpdateRejectsSHA256MismatchAndPreservesBinary(t *testing.T) {
	tmpDir := t.TempDir()
	binPath := filepath.Join(tmpDir, "codexhost-relay-v2")
	origContent := makeFakeRelayScript("0.53.0")
	if err := os.WriteFile(binPath, origContent, 0o755); err != nil {
		t.Fatal(err)
	}

	newPayload := makeFakeRelayScript("0.60.0")
	wrongSHA := sha256HexBytes([]byte("completely-different-bytes"))

	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/latest.json":
			_ = json.NewEncoder(w).Encode(ReleaseManifest{
				SchemaVersion: 1,
				TagName:       "v0.60.0",
				Version:       "0.60.0",
				Assets: []ReleaseManifestAsset{
					{
						Name:   "codexhost-relay-v2-linux-amd64",
						Size:   int64(len(newPayload)),
						SHA256: wrongSHA,
						URL:    srv.URL + "/v0.60.0/codexhost-relay-v2-linux-amd64",
					},
				},
			})
		case "/v0.60.0/codexhost-relay-v2-linux-amd64":
			_, _ = w.Write(newPayload)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	parsed, _ := url.Parse(srv.URL)
	var systemctlCalled bool
	_, err := RunSelfUpdate(context.Background(), SelfUpdateOptions{
		CurrentVersion:    "0.53.0",
		ManifestURL:       srv.URL + "/latest.json",
		BinaryPath:        binPath,
		AllowedHosts:      []string{parsed.Hostname()},
		AllowInsecureHTTP: true,
		MinBinaryBytes:    1,
		GOOS:              "linux",
		GOARCH:            "amd64",
		IsContainer:       func() bool { return false },
		IsSystemdActive:   func() bool { return true },
		RunSystemctl: func(ctx context.Context, args ...string) error {
			systemctlCalled = true
			return nil
		},
	})
	if err == nil || !strings.Contains(err.Error(), "sha256 mismatch") {
		t.Fatalf("expected sha256 mismatch error, got: %v", err)
	}
	if systemctlCalled {
		t.Fatalf("systemctl must not be called when sha256 fails")
	}
	got, err := os.ReadFile(binPath)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, origContent) {
		t.Fatalf("original binary was modified on sha256 mismatch")
	}
}

func TestSelfUpdateRejectsNonAllowlistedRedirectAndAssetDomain(t *testing.T) {
	evilSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write(makeFakeRelayScript("0.60.0"))
	}))
	defer evilSrv.Close()

	payload := makeFakeRelayScript("0.60.0")
	// Case 1: asset URL points to an unapproved domain
	var manifestSrv *httptest.Server
	manifestSrv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(ReleaseManifest{
			SchemaVersion: 1,
			TagName:       "v0.60.0",
			Version:       "0.60.0",
			Assets: []ReleaseManifestAsset{
				{
					Name:   "codexhost-relay-v2-linux-amd64",
					Size:   int64(len(payload)),
					SHA256: sha256HexBytes(payload),
					URL:    "https://evil.example.net/codexhost-relay-v2-linux-amd64",
				},
			},
		})
	}))
	defer manifestSrv.Close()

	parsed, _ := url.Parse(manifestSrv.URL)
	tmpBin := filepath.Join(t.TempDir(), "codexhost-relay-v2")
	_ = os.WriteFile(tmpBin, makeFakeRelayScript("0.53.0"), 0o755)

	_, err := RunSelfUpdate(context.Background(), SelfUpdateOptions{
		CurrentVersion:    "0.53.0",
		ManifestURL:       manifestSrv.URL + "/latest.json",
		BinaryPath:        tmpBin,
		AllowedHosts:      []string{parsed.Hostname()},
		AllowInsecureHTTP: true,
		MinBinaryBytes:    1,
		GOOS:              "linux",
		GOARCH:            "amd64",
		IsContainer:       func() bool { return false },
		IsSystemdActive:   func() bool { return true },
	})
	if err == nil || !strings.Contains(err.Error(), "allowlist") {
		t.Fatalf("expected allowlist error for untrusted asset domain, got: %v", err)
	}

	// Case 2: redirect to unapproved domain
	var redirectSrv *httptest.Server
	redirectSrv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/latest.json" {
			_ = json.NewEncoder(w).Encode(ReleaseManifest{
				SchemaVersion: 1,
				TagName:       "v0.60.0",
				Version:       "0.60.0",
				Assets: []ReleaseManifestAsset{
					{
						Name:   "codexhost-relay-v2-linux-amd64",
						Size:   int64(len(payload)),
						SHA256: sha256HexBytes(payload),
						URL:    redirectSrv.URL + "/download",
					},
				},
			})
			return
		}
		http.Redirect(w, r, "https://evil.example.net/payload", http.StatusFound)
	}))
	defer redirectSrv.Close()

	parsedRedir, _ := url.Parse(redirectSrv.URL)
	_, err = RunSelfUpdate(context.Background(), SelfUpdateOptions{
		CurrentVersion:    "0.53.0",
		ManifestURL:       redirectSrv.URL + "/latest.json",
		BinaryPath:        tmpBin,
		AllowedHosts:      []string{parsedRedir.Hostname()},
		AllowInsecureHTTP: true,
		MinBinaryBytes:    1,
		GOOS:              "linux",
		GOARCH:            "amd64",
		IsContainer:       func() bool { return false },
		IsSystemdActive:   func() bool { return true },
	})
	if err == nil || !strings.Contains(err.Error(), "redirect blocked") {
		t.Fatalf("expected redirect blocked error, got: %v", err)
	}
}

func TestSelfUpdateSuccessAndRollbackOnUnhealthyRestart(t *testing.T) {
	newPayload := makeFakeRelayScript("0.60.0")
	newSHA := sha256HexBytes(newPayload)

	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/latest.json":
			_ = json.NewEncoder(w).Encode(ReleaseManifest{
				SchemaVersion: 1,
				TagName:       "v0.60.0",
				Version:       "0.60.0",
				Assets: []ReleaseManifestAsset{
					{
						Name:   "codexhost-relay-v2-linux-arm64",
						Size:   int64(len(newPayload)),
						SHA256: newSHA,
						URL:    srv.URL + "/v0.60.0/codexhost-relay-v2-linux-arm64",
					},
				},
			})
		case "/v0.60.0/codexhost-relay-v2-linux-arm64":
			_, _ = w.Write(newPayload)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()
	parsed, _ := url.Parse(srv.URL)

	t.Run("replaces binary and restarts service cleanly", func(t *testing.T) {
		tmpDir := t.TempDir()
		binPath := filepath.Join(tmpDir, "codexhost-relay-v2")
		origPayload := makeFakeRelayScript("0.53.0")
		if err := os.WriteFile(binPath, origPayload, 0o755); err != nil {
			t.Fatal(err)
		}

		var commands []string
		res, err := RunSelfUpdate(context.Background(), SelfUpdateOptions{
			CurrentVersion:    "0.53.0",
			ManifestURL:       srv.URL + "/latest.json",
			BinaryPath:        binPath,
			ServiceName:       "codexhost-relay-v2",
			AllowedHosts:      []string{parsed.Hostname()},
			AllowInsecureHTTP: true,
			MinBinaryBytes:    1,
			VerifyDelay:       10 * time.Millisecond,
			GOOS:              "linux",
			GOARCH:            "arm64",
			IsContainer:       func() bool { return false },
			IsSystemdActive:   func() bool { return true },
			RunSystemctl: func(ctx context.Context, args ...string) error {
				commands = append(commands, strings.Join(args, " "))
				return nil
			},
		})
		if err != nil {
			t.Fatalf("expected successful update, got: %v", err)
		}
		if !res.Updated || res.RolledBack || res.LatestVersion != "0.60.0" {
			t.Fatalf("unexpected result: %+v", res)
		}
		gotBin, err := os.ReadFile(binPath)
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(gotBin, newPayload) {
			t.Fatalf("binary was not replaced with new payload")
		}
		gotBak, err := os.ReadFile(binPath + ".bak")
		if err != nil {
			t.Fatalf("expected .bak backup file to exist: %v", err)
		}
		if !bytes.Equal(gotBak, origPayload) {
			t.Fatalf(".bak backup content mismatch")
		}
		wantCmds := []string{
			"restart codexhost-relay-v2.service",
			"is-active --quiet codexhost-relay-v2.service",
		}
		if strings.Join(commands, "|") != strings.Join(wantCmds, "|") {
			t.Fatalf("systemctl calls = %v, want %v", commands, wantCmds)
		}
	})

	t.Run("rolls back from .bak and restarts when is-active check fails", func(t *testing.T) {
		tmpDir := t.TempDir()
		binPath := filepath.Join(tmpDir, "codexhost-relay-v2")
		origPayload := makeFakeRelayScript("0.53.0")
		if err := os.WriteFile(binPath, origPayload, 0o755); err != nil {
			t.Fatal(err)
		}

		var commands []string
		res, err := RunSelfUpdate(context.Background(), SelfUpdateOptions{
			CurrentVersion:    "0.53.0",
			ManifestURL:       srv.URL + "/latest.json",
			BinaryPath:        binPath,
			ServiceName:       "codexhost-relay-v2",
			AllowedHosts:      []string{parsed.Hostname()},
			AllowInsecureHTTP: true,
			MinBinaryBytes:    1,
			VerifyDelay:       10 * time.Millisecond,
			GOOS:              "linux",
			GOARCH:            "arm64",
			IsContainer:       func() bool { return false },
			IsSystemdActive:   func() bool { return true },
			RunSystemctl: func(ctx context.Context, args ...string) error {
				cmd := strings.Join(args, " ")
				commands = append(commands, cmd)
				if args[0] == "is-active" {
					return errors.New("inactive")
				}
				return nil
			},
		})
		if err == nil || !strings.Contains(err.Error(), "rolled back") {
			t.Fatalf("expected rollback error, got: %v", err)
		}
		if res.Updated || !res.RolledBack {
			t.Fatalf("expected RolledBack=true and Updated=false, got: %+v", res)
		}
		gotBin, err := os.ReadFile(binPath)
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(gotBin, origPayload) {
			t.Fatalf("binary was not restored from .bak on rollback")
		}
		if _, err := os.Stat(binPath + ".bak"); !os.IsNotExist(err) {
			t.Fatalf("expected .bak to be atomically renamed back to %s", binPath)
		}
		wantCmds := []string{
			"restart codexhost-relay-v2.service",
			"is-active --quiet codexhost-relay-v2.service",
			"restart codexhost-relay-v2.service",
		}
		if strings.Join(commands, "|") != strings.Join(wantCmds, "|") {
			t.Fatalf("systemctl calls = %v, want %v", commands, wantCmds)
		}
	})

	t.Run("rolls back when Restart=always crash-loops and NRestarts increases while is-active stays active", func(t *testing.T) {
		tmpDir := t.TempDir()
		binPath := filepath.Join(tmpDir, "codexhost-relay-v2")
		origPayload := makeFakeRelayScript("0.53.0")
		if err := os.WriteFile(binPath, origPayload, 0o755); err != nil {
			t.Fatal(err)
		}

		nRestartSeq := []string{"4", "0", "2"}
		showIdx := 0
		var commands []string
		res, err := RunSelfUpdate(context.Background(), SelfUpdateOptions{
			CurrentVersion:    "0.53.0",
			ManifestURL:       srv.URL + "/latest.json",
			BinaryPath:        binPath,
			ServiceName:       "codexhost-relay-v2",
			AllowedHosts:      []string{parsed.Hostname()},
			AllowInsecureHTTP: true,
			MinBinaryBytes:    1,
			VerifyDelay:       10 * time.Millisecond,
			GOOS:              "linux",
			GOARCH:            "arm64",
			IsContainer:       func() bool { return false },
			IsSystemdActive:   func() bool { return true },
			RunSystemctl: func(ctx context.Context, args ...string) error {
				commands = append(commands, strings.Join(args, " "))
				return nil
			},
			RunSystemctlOutput: func(ctx context.Context, args ...string) (string, error) {
				commands = append(commands, strings.Join(args, " "))
				if showIdx >= len(nRestartSeq) {
					return nRestartSeq[len(nRestartSeq)-1], nil
				}
				val := nRestartSeq[showIdx]
				showIdx++
				return val, nil
			},
		})
		if err == nil || !strings.Contains(err.Error(), "NRestarts") || !strings.Contains(err.Error(), "rolled back") {
			t.Fatalf("expected NRestarts rollback error, got: %v", err)
		}
		if res.Updated || !res.RolledBack {
			t.Fatalf("expected RolledBack=true and Updated=false, got: %+v", res)
		}
		gotBin, err := os.ReadFile(binPath)
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(gotBin, origPayload) {
			t.Fatalf("binary was not restored from .bak on NRestarts rollback")
		}
		wantCmds := []string{
			"show -p NRestarts --value codexhost-relay-v2.service",
			"restart codexhost-relay-v2.service",
			"show -p NRestarts --value codexhost-relay-v2.service",
			"is-active --quiet codexhost-relay-v2.service",
			"show -p NRestarts --value codexhost-relay-v2.service",
			"restart codexhost-relay-v2.service",
		}
		if strings.Join(commands, "|") != strings.Join(wantCmds, "|") {
			t.Fatalf("systemctl calls = %v, want %v", commands, wantCmds)
		}
	})

	t.Run("rolls back immediately when NRestarts grows during systemctl restart", func(t *testing.T) {
		tmpDir := t.TempDir()
		binPath := filepath.Join(tmpDir, "codexhost-relay-v2")
		origPayload := makeFakeRelayScript("0.53.0")
		if err := os.WriteFile(binPath, origPayload, 0o755); err != nil {
			t.Fatal(err)
		}

		nRestartSeq := []string{"0", "1"}
		showIdx := 0
		res, err := RunSelfUpdate(context.Background(), SelfUpdateOptions{
			CurrentVersion:    "0.53.0",
			ManifestURL:       srv.URL + "/latest.json",
			BinaryPath:        binPath,
			ServiceName:       "codexhost-relay-v2",
			AllowedHosts:      []string{parsed.Hostname()},
			AllowInsecureHTTP: true,
			MinBinaryBytes:    1,
			VerifyDelay:       10 * time.Millisecond,
			GOOS:              "linux",
			GOARCH:            "arm64",
			IsContainer:       func() bool { return false },
			IsSystemdActive:   func() bool { return true },
			RunSystemctl: func(ctx context.Context, args ...string) error {
				return nil
			},
			RunSystemctlOutput: func(ctx context.Context, args ...string) (string, error) {
				val := nRestartSeq[showIdx]
				if showIdx < len(nRestartSeq)-1 {
					showIdx++
				}
				return val, nil
			},
		})
		if err == nil || !strings.Contains(err.Error(), "restarted during restart") || !strings.Contains(err.Error(), "rolled back") {
			t.Fatalf("expected immediate restart rollback error, got: %v", err)
		}
		if res.Updated || !res.RolledBack {
			t.Fatalf("expected RolledBack=true and Updated=false, got: %+v", res)
		}
	})
}

func TestSelfUpdateManifestFallbackAndVersionSelfCheckMismatch(t *testing.T) {
	payload := makeFakeRelayScript("0.59.0") // intentionally does NOT match manifest 0.60.0
	var fallbackSrv *httptest.Server
	fallbackSrv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/release-manifest.json":
			_ = json.NewEncoder(w).Encode(ReleaseManifest{
				SchemaVersion: 1,
				TagName:       "v0.60.0",
				Version:       "0.60.0",
				Assets: []ReleaseManifestAsset{
					{
						Name:   "codexhost-relay-v2-linux-amd64",
						Size:   int64(len(payload)),
						SHA256: sha256HexBytes(payload),
						URL:    fallbackSrv.URL + "/v0.60.0/codexhost-relay-v2-linux-amd64",
					},
				},
			})
		case "/v0.60.0/codexhost-relay-v2-linux-amd64":
			_, _ = w.Write(payload)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer fallbackSrv.Close()

	failingPrimary := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer failingPrimary.Close()

	parsedPrimary, _ := url.Parse(failingPrimary.URL)
	parsedFallback, _ := url.Parse(fallbackSrv.URL)

	tmpDir := t.TempDir()
	binPath := filepath.Join(tmpDir, "codexhost-relay-v2")
	orig := makeFakeRelayScript("0.53.0")
	if err := os.WriteFile(binPath, orig, 0o755); err != nil {
		t.Fatal(err)
	}

	res, err := RunSelfUpdate(context.Background(), SelfUpdateOptions{
		CurrentVersion:       "0.53.0",
		ManifestURL:          failingPrimary.URL + "/latest.json",
		FallbackManifestURLs: []string{fallbackSrv.URL + "/release-manifest.json"},
		BinaryPath:           binPath,
		AllowedHosts:         []string{parsedPrimary.Hostname(), parsedFallback.Hostname()},
		AllowInsecureHTTP:    true,
		MinBinaryBytes:       1,
		GOOS:                 "linux",
		GOARCH:               "amd64",
		IsContainer:          func() bool { return false },
		IsSystemdActive:      func() bool { return true },
	})
	if err == nil || !strings.Contains(err.Error(), "reported version") {
		t.Fatalf("expected --version mismatch error after fallback manifest, got: %v", err)
	}
	if res.ManifestSource != fallbackSrv.URL+"/release-manifest.json" {
		t.Fatalf("expected fallback manifest source, got %q", res.ManifestSource)
	}
	got, _ := os.ReadFile(binPath)
	if !bytes.Equal(got, orig) {
		t.Fatalf("original binary must remain untouched when --version self-check fails")
	}
}

func TestSelfUpdateReadsExplicitTargetBinaryVersion(t *testing.T) {
	newPayload := makeFakeRelayScript("0.60.0")
	var downloads int
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/latest.json":
			_ = json.NewEncoder(w).Encode(ReleaseManifest{
				SchemaVersion: 1,
				TagName:       "v0.60.0",
				Version:       "0.60.0",
				Assets: []ReleaseManifestAsset{
					{
						Name:   "codexhost-relay-v2-linux-amd64",
						Size:   int64(len(newPayload)),
						SHA256: sha256HexBytes(newPayload),
						URL:    srv.URL + "/v0.60.0/codexhost-relay-v2-linux-amd64",
					},
				},
			})
		case "/v0.60.0/codexhost-relay-v2-linux-amd64":
			downloads++
			_, _ = w.Write(newPayload)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()
	parsed, _ := url.Parse(srv.URL)

	tmpDir := t.TempDir()
	binPath := filepath.Join(tmpDir, "codexhost-relay-v2")
	if err := os.WriteFile(binPath, makeFakeRelayScript("0.60.0"), 0o755); err != nil {
		t.Fatal(err)
	}

	origVersion := Version
	Version = "0.53.0"
	defer func() { Version = origVersion }()

	res, err := RunSelfUpdate(context.Background(), SelfUpdateOptions{
		ManifestURL:       srv.URL + "/latest.json",
		BinaryPath:        binPath,
		CheckOnly:         true,
		AllowedHosts:      []string{parsed.Hostname()},
		AllowInsecureHTTP: true,
		GOOS:              "linux",
		GOARCH:            "amd64",
		IsContainer:       func() bool { return false },
		IsSystemdActive:   func() bool { return true },
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if res.CurrentVersion != "0.60.0" || res.UpdateAvail || downloads != 0 {
		t.Fatalf("expected target binary version 0.60.0 with no update, got res=%+v downloads=%d", res, downloads)
	}

	if err := os.WriteFile(binPath, makeFakeRelayScript("0.50.0"), 0o755); err != nil {
		t.Fatal(err)
	}
	Version = "0.99.0"

	res, err = RunSelfUpdate(context.Background(), SelfUpdateOptions{
		ManifestURL:       srv.URL + "/latest.json",
		BinaryPath:        binPath,
		NoRestart:         true,
		AllowedHosts:      []string{parsed.Hostname()},
		AllowInsecureHTTP: true,
		MinBinaryBytes:    1,
		GOOS:              "linux",
		GOARCH:            "amd64",
		IsContainer:       func() bool { return false },
		IsSystemdActive:   func() bool { return true },
	})
	if err != nil {
		t.Fatalf("expected upgrade of older explicit target binary, got: %v", err)
	}
	if !res.Updated || res.CurrentVersion != "0.50.0" || downloads != 1 {
		t.Fatalf("expected updated=true from 0.50.0 with 1 download, got res=%+v downloads=%d", res, downloads)
	}
}

func TestSelfUpdateRejectsConcurrentRunWithLock(t *testing.T) {
	tmpDir := t.TempDir()
	binPath := filepath.Join(tmpDir, "codexhost-relay-v2")
	orig := makeFakeRelayScript("0.53.0")
	if err := os.WriteFile(binPath, orig, 0o755); err != nil {
		t.Fatal(err)
	}

	var hits int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits++
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer srv.Close()
	parsed, _ := url.Parse(srv.URL)

	resolved, err := resolveTargetBinaryPath(binPath)
	if err != nil {
		t.Fatal(err)
	}
	unlock, err := acquireSelfUpdateLock(resolved + ".update.lock")
	if err != nil {
		t.Fatalf("failed to acquire test lock: %v", err)
	}
	defer unlock()

	_, err = RunSelfUpdate(context.Background(), SelfUpdateOptions{
		CurrentVersion:    "0.53.0",
		ManifestURL:       srv.URL + "/latest.json",
		BinaryPath:        binPath,
		NoRestart:         true,
		AllowedHosts:      []string{parsed.Hostname()},
		AllowInsecureHTTP: true,
		GOOS:              "linux",
		GOARCH:            "amd64",
		IsContainer:       func() bool { return false },
		IsSystemdActive:   func() bool { return true },
	})
	if err == nil || !strings.Contains(err.Error(), "already in progress") {
		t.Fatalf("expected lock contention error, got: %v", err)
	}
	if hits != 0 {
		t.Fatalf("locked self-update must not hit network (hits=%d)", hits)
	}
	got, err := os.ReadFile(binPath)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, orig) {
		t.Fatalf("original binary must remain untouched when lock is held")
	}
}

func TestSelfUpdateApplyDetachedInvokesSystemdRun(t *testing.T) {
	tmpDir := t.TempDir()
	binPath := filepath.Join(tmpDir, "codexhost-relay-v2")
	if err := os.WriteFile(binPath, makeFakeRelayScript("0.59.0"), 0o755); err != nil {
		t.Fatal(err)
	}
	resolvedBinPath, err := filepath.EvalSymlinks(binPath)
	if err != nil {
		resolvedBinPath = binPath
	}

	var gotArgs []string
	var stdout bytes.Buffer
	res, err := RunSelfUpdate(context.Background(), SelfUpdateOptions{
		CurrentVersion:  "0.59.0",
		ApplyDetached:   true,
		ServiceName:     "codexhost-relay-v2.service",
		BinaryPath:      binPath,
		Stdout:          &stdout,
		IsContainer:     func() bool { return false },
		IsSystemdActive: func() bool { return true },
		RunSystemdRun: func(_ context.Context, args ...string) error {
			gotArgs = append([]string(nil), args...)
			return nil
		},
	})
	if err != nil {
		t.Fatalf("ApplyDetached returned error: %v", err)
	}
	if !res.Detached {
		t.Fatalf("expected Detached=true, got %+v", res)
	}
	wantArgs := []string{
		"--no-block",
		"--collect",
		"--unit=codexhost-relay-v2-self-update",
		"--description=CodexHost Relay v2 Self-Update",
		resolvedBinPath,
		"self-update",
		"--service-name",
		"codexhost-relay-v2",
	}
	if len(gotArgs) != len(wantArgs) {
		t.Fatalf("systemd-run args = %v, want %v", gotArgs, wantArgs)
	}
	for i := range wantArgs {
		if gotArgs[i] != wantArgs[i] {
			t.Fatalf("systemd-run arg[%d] = %q, want %q (all=%v)", i, gotArgs[i], wantArgs[i], gotArgs)
		}
	}

	// Forwarding --no-restart and --manifest-url to the detached child unit.
	gotArgs = nil
	res, err = RunSelfUpdate(context.Background(), SelfUpdateOptions{
		CurrentVersion:  "0.59.0",
		ApplyDetached:   true,
		NoRestart:       true,
		ManifestURL:     "https://dl.chost.dev/relay-v2/latest.json",
		ServiceName:     "codexhost-relay-v2",
		BinaryPath:      binPath,
		Stdout:          &stdout,
		IsContainer:     func() bool { return false },
		IsSystemdActive: func() bool { return false },
		RunSystemdRun: func(_ context.Context, args ...string) error {
			gotArgs = append([]string(nil), args...)
			return nil
		},
	})
	if err != nil {
		t.Fatalf("ApplyDetached with forwarded flags returned error: %v", err)
	}
	if !res.Detached {
		t.Fatalf("expected Detached=true, got %+v", res)
	}
	wantForwardedArgs := append(append([]string(nil), wantArgs...), "--no-restart", "--manifest-url", "https://dl.chost.dev/relay-v2/latest.json")
	if len(gotArgs) != len(wantForwardedArgs) {
		t.Fatalf("forwarded systemd-run args = %v, want %v", gotArgs, wantForwardedArgs)
	}
	for i := range wantForwardedArgs {
		if gotArgs[i] != wantForwardedArgs[i] {
			t.Fatalf("forwarded systemd-run arg[%d] = %q, want %q (all=%v)", i, gotArgs[i], wantForwardedArgs[i], gotArgs)
		}
	}

	// Rejecting conflicting --apply-detached + --check-only without calling systemd-run.
	calledSystemdRun := false
	_, err = RunSelfUpdate(context.Background(), SelfUpdateOptions{
		CurrentVersion:  "0.59.0",
		ApplyDetached:   true,
		CheckOnly:       true,
		ServiceName:     "codexhost-relay-v2",
		BinaryPath:      binPath,
		Stdout:          &stdout,
		IsContainer:     func() bool { return false },
		IsSystemdActive: func() bool { return true },
		RunSystemdRun: func(_ context.Context, args ...string) error {
			calledSystemdRun = true
			return nil
		},
	})
	if err == nil || !strings.Contains(err.Error(), "--check-only") {
		t.Fatalf("expected conflict error for --apply-detached + --check-only, got: %v", err)
	}
	if calledSystemdRun {
		t.Fatalf("systemd-run must not be called when --apply-detached and --check-only conflict")
	}
}

func TestRemoteSelfUpdateEndpointAndInfo(t *testing.T) {
	newTestServer := func(t *testing.T, mutate func(cfg *Config)) *Server {
		t.Helper()
		cfg := DefaultConfig()
		cfg.DataDir = t.TempDir()
		cfg.AccessKey = "chrv2_test_secret_key"
		if mutate != nil {
			mutate(&cfg)
		}
		srv, err := NewServer(cfg)
		if err != nil {
			t.Fatalf("NewServer: %v", err)
		}
		t.Cleanup(func() {
			_ = srv.stopBackgroundAndSave()
		})
		return srv
	}

	fetchInfo := func(t *testing.T, srv *Server) InfoResponse {
		t.Helper()
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, "/v2/info", nil)
		srv.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("GET /v2/info status = %d, want 200", rec.Code)
		}
		var info InfoResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &info); err != nil {
			t.Fatalf("decode /v2/info: %v", err)
		}
		return info
	}

	t.Run("disabled by default and in open mode", func(t *testing.T) {
		disabledSrv := newTestServer(t, nil)
		if info := fetchInfo(t, disabledSrv); info.RemoteSelfUpdateSupported {
			t.Fatalf("expected remoteSelfUpdateSupported=false when flag is off")
		}
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/v2/admin/self-update", nil)
		req.Header.Set("Authorization", "Bearer chrv2_test_secret_key")
		disabledSrv.ServeHTTP(rec, req)
		if rec.Code != http.StatusNotFound {
			t.Fatalf("disabled POST /v2/admin/self-update status = %d, want 404", rec.Code)
		}

		openSrv := newTestServer(t, func(cfg *Config) {
			cfg.Open = true
			cfg.AccessKey = ""
			cfg.RemoteSelfUpdate = true
		})
		if info := fetchInfo(t, openSrv); info.RemoteSelfUpdateSupported {
			t.Fatalf("expected remoteSelfUpdateSupported=false in --open mode")
		}
		recOpen := httptest.NewRecorder()
		reqOpen := httptest.NewRequest(http.MethodPost, "/v2/admin/self-update", nil)
		openSrv.ServeHTTP(recOpen, reqOpen)
		if recOpen.Code != http.StatusNotFound {
			t.Fatalf("open mode POST /v2/admin/self-update status = %d, want 404", recOpen.Code)
		}
	})

	t.Run("auth, method check, up-to-date, updating, trigger failure, and 409 single-flight/cooldown", func(t *testing.T) {
		now := time.Date(2026, 12, 24, 10, 0, 0, 0, time.UTC)
		checkRes := SelfUpdateResult{
			CurrentVersion: "0.53.0",
			LatestVersion:  "0.53.0",
			UpdateAvail:    false,
		}
		var checkBlock chan struct{}
		var triggerErr error
		var triggerCalls int
		var gotExe, gotService string

		srv := newTestServer(t, func(cfg *Config) {
			cfg.RemoteSelfUpdate = true
			cfg.RemoteSelfUpdateService = "codexhost-relay-v2"
			cfg.RemoteSelfUpdateExePath = "/usr/local/bin/codexhost-relay-v2"
			cfg.Now = func() time.Time { return now }
			cfg.RemoteSelfUpdateCheck = func(ctx context.Context) (SelfUpdateResult, error) {
				if checkBlock != nil {
					<-checkBlock
				}
				return checkRes, nil
			}
			cfg.RemoteSelfUpdateTrigger = func(_ context.Context, exePath, serviceName string) error {
				triggerCalls++
				gotExe = exePath
				gotService = serviceName
				return triggerErr
			}
		})

		if info := fetchInfo(t, srv); !info.RemoteSelfUpdateSupported {
			t.Fatalf("expected remoteSelfUpdateSupported=true when enabled with access key")
		}

		// Method check
		recGet := httptest.NewRecorder()
		srv.ServeHTTP(recGet, httptest.NewRequest(http.MethodGet, "/v2/admin/self-update", nil))
		if recGet.Code != http.StatusMethodNotAllowed {
			t.Fatalf("GET status = %d, want 405", recGet.Code)
		}

		// Missing and wrong Bearer auth
		for _, authHeader := range []string{"", "Basic abc", "Bearer wrong_key"} {
			recAuth := httptest.NewRecorder()
			reqAuth := httptest.NewRequest(http.MethodPost, "/v2/admin/self-update", nil)
			if authHeader != "" {
				reqAuth.Header.Set("Authorization", authHeader)
			}
			srv.ServeHTTP(recAuth, reqAuth)
			if recAuth.Code != http.StatusUnauthorized {
				t.Fatalf("Authorization=%q status = %d, want 401", authHeader, recAuth.Code)
			}
		}

		// Up-to-date returns 200 without invoking trigger
		recUpToDate := httptest.NewRecorder()
		reqUpToDate := httptest.NewRequest(http.MethodPost, "/v2/admin/self-update", nil)
		reqUpToDate.Header.Set("Authorization", "Bearer chrv2_test_secret_key")
		srv.ServeHTTP(recUpToDate, reqUpToDate)
		if recUpToDate.Code != http.StatusOK {
			t.Fatalf("up-to-date status = %d, want 200 (%s)", recUpToDate.Code, recUpToDate.Body.String())
		}
		var upToDateResp RemoteSelfUpdateResponse
		if err := json.Unmarshal(recUpToDate.Body.Bytes(), &upToDateResp); err != nil {
			t.Fatalf("decode up-to-date: %v", err)
		}
		if upToDateResp.Status != "up-to-date" || upToDateResp.CurrentVersion != "0.53.0" || upToDateResp.TargetVersion != "0.53.0" || triggerCalls != 0 {
			t.Fatalf("unexpected up-to-date response: %+v (triggerCalls=%d)", upToDateResp, triggerCalls)
		}

		// Trigger failure returns 500 and does NOT lock cooldown
		checkRes = SelfUpdateResult{
			CurrentVersion: "0.53.0",
			LatestVersion:  "0.60.0",
			UpdateAvail:    true,
		}
		triggerErr = errors.New("sudo: a password is required")
		recFail := httptest.NewRecorder()
		reqFail := httptest.NewRequest(http.MethodPost, "/v2/admin/self-update", nil)
		reqFail.Header.Set("Authorization", "Bearer chrv2_test_secret_key")
		srv.ServeHTTP(recFail, reqFail)
		if recFail.Code != http.StatusInternalServerError {
			t.Fatalf("trigger failure status = %d, want 500", recFail.Code)
		}
		triggerErr = nil

		// Concurrent in-flight request gets 409 Conflict
		checkBlock = make(chan struct{})
		doneFirst := make(chan *httptest.ResponseRecorder, 1)
		go func() {
			rec := httptest.NewRecorder()
			req := httptest.NewRequest(http.MethodPost, "/v2/admin/self-update", nil)
			req.Header.Set("Authorization", "Bearer chrv2_test_secret_key")
			srv.ServeHTTP(rec, req)
			doneFirst <- rec
		}()
		// Wait until first request holds selfUpdateInFlight
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			srv.selfUpdateMu.Lock()
			inFlight := srv.selfUpdateInFlight
			srv.selfUpdateMu.Unlock()
			if inFlight {
				break
			}
			time.Sleep(5 * time.Millisecond)
		}
		recConflict := httptest.NewRecorder()
		reqConflict := httptest.NewRequest(http.MethodPost, "/v2/admin/self-update", nil)
		reqConflict.Header.Set("Authorization", "Bearer chrv2_test_secret_key")
		srv.ServeHTTP(recConflict, reqConflict)
		if recConflict.Code != http.StatusConflict {
			t.Fatalf("concurrent request status = %d, want 409", recConflict.Code)
		}
		close(checkBlock)
		checkBlock = nil

		recUpdating := <-doneFirst
		if recUpdating.Code != http.StatusOK {
			t.Fatalf("updating status = %d, want 200 (%s)", recUpdating.Code, recUpdating.Body.String())
		}
		var updatingResp RemoteSelfUpdateResponse
		if err := json.Unmarshal(recUpdating.Body.Bytes(), &updatingResp); err != nil {
			t.Fatalf("decode updating: %v", err)
		}
		if updatingResp.Status != "updating" || updatingResp.CurrentVersion != "0.53.0" || updatingResp.TargetVersion != "0.60.0" {
			t.Fatalf("unexpected updating response: %+v", updatingResp)
		}
		if gotExe != "/usr/local/bin/codexhost-relay-v2" || gotService != "codexhost-relay-v2" {
			t.Fatalf("trigger called with (%q, %q)", gotExe, gotService)
		}

		// Subsequent request within 30s cooldown also returns 409 Conflict
		now = now.Add(10 * time.Second)
		recCooldown := httptest.NewRecorder()
		reqCooldown := httptest.NewRequest(http.MethodPost, "/v2/admin/self-update", nil)
		reqCooldown.Header.Set("Authorization", "Bearer chrv2_test_secret_key")
		srv.ServeHTTP(recCooldown, reqCooldown)
		if recCooldown.Code != http.StatusConflict {
			t.Fatalf("cooldown request status = %d, want 409", recCooldown.Code)
		}
	})
}
