package relay

import (
	"context"
	"crypto/tls"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestNormalizeTLSDomain(t *testing.T) {
	validCases := []struct {
		in   string
		want string
	}{
		{"", ""},
		{"   ", ""},
		{"relay.example.com", "relay.example.com"},
		{"  Relay.Example.COM  ", "relay.example.com"},
		{"https://relay.example.com/", "relay.example.com"},
		{"http://sub-1.relay.example.co.uk", "sub-1.relay.example.co.uk"},
	}
	for _, tc := range validCases {
		got, err := NormalizeTLSDomain(tc.in)
		if err != nil {
			t.Fatalf("NormalizeTLSDomain(%q) unexpected error: %v", tc.in, err)
		}
		if got != tc.want {
			t.Fatalf("NormalizeTLSDomain(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}

	invalidCases := []string{
		"127.0.0.1",
		"198.51.100.10",
		"::1",
		"localhost",
		"*.example.com",
		"relay.example.com:443",
		"https://relay.example.com/path",
		"-bad.example.com",
		"bad-.example.com",
		"bad..example.com",
		".example.com",
		"example.com.",
		"has space.example.com",
	}
	for _, in := range invalidCases {
		if got, err := NormalizeTLSDomain(in); err == nil {
			t.Fatalf("NormalizeTLSDomain(%q) = %q, expected error", in, got)
		}
	}
}

func TestValidateTLSConfig(t *testing.T) {
	dir := t.TempDir()

	valid := []Config{
		{DataDir: dir, Listen: ":8080"},
		{DataDir: dir, Listen: ":18443", TLSSelfSigned: true},
		{DataDir: dir, Listen: ":443", TLSCert: "/tmp/cert.pem", TLSKey: "/tmp/key.pem"},
		{DataDir: dir, Listen: ":443", TLSDomain: "relay.example.com", ACMEHTTPListen: ":80"},
		{DataDir: dir, Listen: ":8443", TLSDomain: "relay.example.com", ACMEHTTPListen: ":8080"},
	}
	for i, cfg := range valid {
		if err := ValidateTLSConfig(cfg); err != nil {
			t.Fatalf("valid case %d (%+v) failed: %v", i, cfg, err)
		}
	}

	invalid := []Config{
		{DataDir: dir, Listen: ":443", TLSCert: "/tmp/cert.pem"},
		{DataDir: dir, Listen: ":443", TLSKey: "/tmp/key.pem"},
		{DataDir: dir, Listen: ":443", TLSDomain: "relay.example.com", TLSSelfSigned: true},
		{DataDir: dir, Listen: ":443", TLSDomain: "relay.example.com", TLSCert: "/tmp/c", TLSKey: "/tmp/k"},
		{DataDir: dir, Listen: ":443", TLSSelfSigned: true, TLSCert: "/tmp/c", TLSKey: "/tmp/k"},
		{DataDir: "", Listen: ":443", TLSDomain: "relay.example.com", ACMEHTTPListen: ":80"},
		{DataDir: dir, Listen: ":443", TLSDomain: "198.51.100.10", ACMEHTTPListen: ":80"},
		{DataDir: dir, Listen: ":443", TLSDomain: "relay.example.com", ACMEHTTPListen: "not-a-host-port"},
		{DataDir: dir, Listen: ":80", TLSDomain: "relay.example.com", ACMEHTTPListen: ":80"},
	}
	for i, cfg := range invalid {
		if err := ValidateTLSConfig(cfg); err == nil {
			t.Fatalf("invalid case %d (%+v) expected error, got nil", i, cfg)
		}
	}
}

func TestResolveTLSRuntimeACMEWiring(t *testing.T) {
	dir := t.TempDir()
	cfg := Config{
		Listen:         ":443",
		DataDir:        dir,
		TLSDomain:      "Relay.Example.COM",
		ACMEHTTPListen: ":80",
		ACMEEmail:      "ops@example.com",
	}

	rt, err := ResolveTLSRuntime(cfg)
	if err != nil {
		t.Fatalf("ResolveTLSRuntime: %v", err)
	}
	if rt.Config == nil {
		t.Fatalf("expected non-nil tls.Config")
	}
	if rt.Config.MinVersion != tls.VersionTLS12 {
		t.Fatalf("MinVersion = %v, want TLS 1.2", rt.Config.MinVersion)
	}
	if rt.Config.GetCertificate == nil {
		t.Fatalf("expected non-nil GetCertificate")
	}
	if rt.Pin != "" {
		t.Fatalf("expected empty pin for ACME cert, got %q", rt.Pin)
	}
	if rt.ACMEManager == nil {
		t.Fatalf("expected non-nil ACMEManager")
	}
	if rt.ACMEDomain != "relay.example.com" {
		t.Fatalf("ACMEDomain = %q, want %q", rt.ACMEDomain, "relay.example.com")
	}
	if rt.ACMEManager.Email != "ops@example.com" {
		t.Fatalf("ACME Email = %q, want %q", rt.ACMEManager.Email, "ops@example.com")
	}

	// HostPolicy must whitelist the configured domain and reject unrelated domains without live ACME calls.
	if err := rt.ACMEManager.HostPolicy(context.Background(), "relay.example.com"); err != nil {
		t.Fatalf("expected HostPolicy to allow relay.example.com: %v", err)
	}
	if err := rt.ACMEManager.HostPolicy(context.Background(), "other.example.com"); err == nil {
		t.Fatalf("expected HostPolicy to reject other.example.com")
	}

	cacheDir := filepath.Join(dir, "autocert")
	info, err := os.Stat(cacheDir)
	if err != nil {
		t.Fatalf("expected autocert cache dir %s: %v", cacheDir, err)
	}
	if !info.IsDir() {
		t.Fatalf("expected %s to be a directory", cacheDir)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0o700 {
		t.Fatalf("autocert cache dir mode = %o, want 0700", info.Mode().Perm())
	}
}

func TestACMEHTTPHandler(t *testing.T) {
	dir := t.TempDir()
	mgr, domain, err := NewACMEManager(Config{
		DataDir:   dir,
		TLSDomain: "relay.example.com",
	})
	if err != nil {
		t.Fatalf("NewACMEManager: %v", err)
	}

	// Default :443 redirect uses configured domain (ignores untrusted Host header).
	handler := NewACMEHTTPHandler(mgr, domain, ":443")
	req := httptest.NewRequest(http.MethodGet, "http://evil.example/v2/info?x=1", nil)
	req.Host = "evil.example"
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusMovedPermanently {
		t.Fatalf("GET redirect status = %d, want 301", rec.Code)
	}
	if got := rec.Header().Get("Location"); got != "https://relay.example.com/v2/info?x=1" {
		t.Fatalf("Location = %q, want %q", got, "https://relay.example.com/v2/info?x=1")
	}

	// Custom HTTPS port is preserved in redirect target.
	customHandler := NewACMEHTTPHandler(mgr, domain, ":8443")
	recCustom := httptest.NewRecorder()
	customHandler.ServeHTTP(recCustom, httptest.NewRequest(http.MethodHead, "http://relay.example.com/healthz", nil))
	if recCustom.Code != http.StatusMovedPermanently {
		t.Fatalf("HEAD redirect status = %d, want 301", recCustom.Code)
	}
	if got := recCustom.Header().Get("Location"); got != "https://relay.example.com:8443/healthz" {
		t.Fatalf("Location = %q, want %q", got, "https://relay.example.com:8443/healthz")
	}

	// Non-GET/HEAD requests are rejected with 400.
	recPost := httptest.NewRecorder()
	handler.ServeHTTP(recPost, httptest.NewRequest(http.MethodPost, "http://relay.example.com/", nil))
	if recPost.Code != http.StatusBadRequest {
		t.Fatalf("POST status = %d, want 400", recPost.Code)
	}

	// HTTP-01 challenge path is handled by autocert (not redirected to HTTPS).
	recChallenge := httptest.NewRecorder()
	reqChallenge := httptest.NewRequest(http.MethodGet, "http://relay.example.com/.well-known/acme-challenge/nonexistent-token", nil)
	reqChallenge.Host = "relay.example.com"
	handler.ServeHTTP(recChallenge, reqChallenge)
	if recChallenge.Code == http.StatusMovedPermanently || recChallenge.Code == http.StatusFound {
		t.Fatalf("ACME challenge path should not redirect, got status %d", recChallenge.Code)
	}
}

func TestResolveBaseURLWithTLSDomain(t *testing.T) {
	if got := ResolveBaseURL(Config{TLSDomain: "Relay.Example.COM", Listen: ":443"}); got != "https://relay.example.com" {
		t.Fatalf("got %q, want https://relay.example.com", got)
	}
	if got := ResolveBaseURL(Config{TLSDomain: "relay.example.com", Listen: ":8443"}); got != "https://relay.example.com:8443" {
		t.Fatalf("got %q, want https://relay.example.com:8443", got)
	}
	if got := ResolveBaseURL(Config{TLSDomain: "relay.example.com", PublicURL: "https://custom.example.com/"}); got != "https://custom.example.com" {
		t.Fatalf("got %q, want https://custom.example.com", got)
	}
}
