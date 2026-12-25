package main

import (
	"bytes"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/BytePioneer-AI/codex-host/services/relay-v2/internal/relay"
)

func TestLinkSubcommand(t *testing.T) {
	dir := t.TempDir()

	// Domain / reverse-proxy mode: generates and persists accessKey in # fragment.
	var stdout, stderr bytes.Buffer
	err := run([]string{
		"link",
		"--data-dir", dir,
		"--public-url", "https://relay.example.com/prefix",
	}, &stdout, &stderr)
	if err != nil {
		t.Fatalf("run link (domain): %v (stderr=%s)", err, stderr.String())
	}
	link1 := strings.TrimSpace(stdout.String())
	u1, err := url.Parse(link1)
	if err != nil {
		t.Fatalf("parse link1: %v", err)
	}
	if u1.Scheme != "https" || u1.Host != "relay.example.com" || u1.Path != "/prefix" {
		t.Fatalf("unexpected base URL in link1: %q", link1)
	}
	if u1.RawQuery != "" {
		t.Fatalf("expected no query params, got %q", u1.RawQuery)
	}
	frag1, err := url.ParseQuery(u1.Fragment)
	if err != nil {
		t.Fatalf("parse fragment1: %v", err)
	}
	key1 := frag1.Get("accessKey")
	if !strings.HasPrefix(key1, relay.AccessKeyPrefix) || len(key1) != len(relay.AccessKeyPrefix)+43 {
		t.Fatalf("unexpected accessKey in fragment: %q", key1)
	}
	if frag1.Get("pin") != "" {
		t.Fatalf("did not expect pin without --tls-self-signed, got %q", frag1.Get("pin"))
	}

	// Self-signed IP mode: reuses persisted accessKey and includes 43-char SPKI pin.
	stdout.Reset()
	stderr.Reset()
	err = run([]string{
		"link",
		"--data-dir", dir,
		"--public-url", "https://198.51.100.10:8443",
		"--tls-self-signed",
	}, &stdout, &stderr)
	if err != nil {
		t.Fatalf("run link (self-signed): %v (stderr=%s)", err, stderr.String())
	}
	link2 := strings.TrimSpace(stdout.String())
	u2, err := url.Parse(link2)
	if err != nil {
		t.Fatalf("parse link2: %v", err)
	}
	frag2, err := url.ParseQuery(u2.Fragment)
	if err != nil {
		t.Fatalf("parse fragment2: %v", err)
	}
	if frag2.Get("accessKey") != key1 {
		t.Fatalf("expected persisted accessKey %q, got %q", key1, frag2.Get("accessKey"))
	}
	pin := frag2.Get("pin")
	if len(pin) != 43 {
		t.Fatalf("expected 43-char SPKI pin, got %d (%q)", len(pin), pin)
	}
	if _, err := os.Stat(filepath.Join(dir, "tls-cert.pem")); err != nil {
		t.Fatalf("expected persisted tls-cert.pem: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, "tls-key.pem")); err != nil {
		t.Fatalf("expected persisted tls-key.pem: %v", err)
	}

	// ACME --tls-domain mode: defaults to https://<domain> with no pin and no self-signed cert creation.
	acmeDir := t.TempDir()
	stdout.Reset()
	stderr.Reset()
	err = run([]string{
		"link",
		"--data-dir", acmeDir,
		"--tls-domain", "Relay.Example.COM",
	}, &stdout, &stderr)
	if err != nil {
		t.Fatalf("run link (--tls-domain): %v (stderr=%s)", err, stderr.String())
	}
	link3 := strings.TrimSpace(stdout.String())
	u3, err := url.Parse(link3)
	if err != nil {
		t.Fatalf("parse link3: %v", err)
	}
	if u3.Scheme != "https" || u3.Host != "relay.example.com" || u3.Path != "" {
		t.Fatalf("unexpected base URL in link3: %q", link3)
	}
	frag3, err := url.ParseQuery(u3.Fragment)
	if err != nil {
		t.Fatalf("parse fragment3: %v", err)
	}
	if !strings.HasPrefix(frag3.Get("accessKey"), relay.AccessKeyPrefix) {
		t.Fatalf("expected accessKey in fragment3, got %q", u3.Fragment)
	}
	if frag3.Get("pin") != "" {
		t.Fatalf("did not expect pin with --tls-domain, got %q", frag3.Get("pin"))
	}
	if _, err := os.Stat(filepath.Join(acmeDir, "tls-cert.pem")); !os.IsNotExist(err) {
		t.Fatalf("did not expect self-signed tls-cert.pem in --tls-domain mode")
	}

	// ACME --tls-domain mode with non-443 --listen preserves custom port.
	stdout.Reset()
	stderr.Reset()
	err = run([]string{
		"link",
		"--data-dir", acmeDir,
		"--tls-domain", "relay.example.com",
		"--listen", ":8443",
	}, &stdout, &stderr)
	if err != nil {
		t.Fatalf("run link (--tls-domain custom port): %v (stderr=%s)", err, stderr.String())
	}
	link4 := strings.TrimSpace(stdout.String())
	if !strings.HasPrefix(link4, "https://relay.example.com:8443#accessKey=") {
		t.Fatalf("unexpected link4: %q", link4)
	}

	// Mutually exclusive TLS flags rejected in link subcommand.
	stdout.Reset()
	stderr.Reset()
	if err := run([]string{
		"link",
		"--data-dir", acmeDir,
		"--tls-domain", "relay.example.com",
		"--tls-self-signed",
	}, &stdout, &stderr); err == nil {
		t.Fatalf("expected error for mutually exclusive --tls-domain and --tls-self-signed in link")
	}
}

func TestServeFlagValidation(t *testing.T) {
	cases := [][]string{
		{"--monthly-quota", "-10GB"},
		{"--daily-quota", "10XB"},
		{"--rate", "bad"},
		{"--soft-max-conns", "-1"},
		{"--soft-bandwidth", "-3Mbps"},
		{"--soft-bandwidth", "not-a-rate"},
		{"--billing-day", "0"},
		{"--billing-day", "29"},
		{"--open", "--data-dir", t.TempDir(), "--status-path", "/v2/status"},
		{"--open", "--data-dir", t.TempDir(), "--status-path", "/healthz"},
		{"--open", "--data-dir", t.TempDir(), "--admin-listen", ":8444"},
		{"--open", "--data-dir", t.TempDir(), "--admin-listen", "0.0.0.0:8444"},
		{"--open", "--data-dir", t.TempDir(), "--admin-listen", "[::]:8444"},
		{"--open", "--data-dir", t.TempDir(), "--admin-listen", "10.0.0.5:8444"},
		{"--open", "--data-dir", t.TempDir(), "--admin-listen", "admin.example.com:8444"},
		{"--open", "--data-dir", t.TempDir(), "--tls-domain", "relay.example.com", "--tls-self-signed"},
		{"--open", "--data-dir", t.TempDir(), "--tls-domain", "relay.example.com", "--tls-cert", "/tmp/c", "--tls-key", "/tmp/k"},
		{"--open", "--data-dir", t.TempDir(), "--tls-self-signed", "--tls-cert", "/tmp/c", "--tls-key", "/tmp/k"},
		{"--open", "--data-dir", t.TempDir(), "--tls-domain", "198.51.100.10"},
		{"--open", "--data-dir", t.TempDir(), "--tls-domain", "relay.example.com", "--acme-http-listen", "bad-addr"},
		{"--open", "--data-dir", t.TempDir(), "--tls-domain", "relay.example.com", "--listen", ":80", "--acme-http-listen", ":80"},
	}
	for _, args := range cases {
		var stdout, stderr bytes.Buffer
		if err := run(args, &stdout, &stderr); err == nil {
			t.Fatalf("expected error for args %v, got nil", args)
		}
	}
}

func TestSelfUpdateHelpReturnsNil(t *testing.T) {
	var stdout, stderr bytes.Buffer
	if err := run([]string{"self-update", "--help"}, &stdout, &stderr); err != nil {
		t.Fatalf("self-update --help returned error: %v (stderr=%s)", err, stderr.String())
	}
	if !strings.Contains(stderr.String(), "Usage of codexhost-relay-v2 self-update:") {
		t.Fatalf("expected usage output on stderr, got %q", stderr.String())
	}
}
