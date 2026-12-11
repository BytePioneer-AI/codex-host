package relay

import (
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestDeriveHostIDCrossLanguageVectors(t *testing.T) {
	// Test vectors verified directly against packages/remote-relay/src/protocol.ts deriveId().
	// Vector 2 specifically exercises the 16-byte SHA-256 truncation boundary (digest[16] == 0xe8).
	vectors := []struct {
		name     string
		pubHex   string
		expected string
	}{
		{
			name:     "rfc8032-vector-1",
			pubHex:   "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
			expected: "eh7ddx5bksrgcytl7bkai36se4",
		},
		{
			name:     "truncation-boundary-0x42",
			pubHex:   strings.Repeat("42", 32),
			expected: "ijpnjzfdnmyouinzbyq4oewgje",
		},
	}

	for _, tc := range vectors {
		t.Run(tc.name, func(t *testing.T) {
			pub, err := hex.DecodeString(tc.pubHex)
			if err != nil {
				t.Fatalf("decode pubHex: %v", err)
			}
			got := DeriveHostID(pub)
			if len(got) != 26 {
				t.Fatalf("expected 26-char hostId, got %d (%q)", len(got), got)
			}
			if got != tc.expected {
				t.Fatalf("DeriveHostID mismatch: got %q, want %q", got, tc.expected)
			}
		})
	}
}

func TestVerifyRegisterSignature(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatalf("generate key: %v", err)
	}
	hostID := DeriveHostID(pub)
	nonce := "test-nonce-value"
	sig := ed25519.Sign(priv, RegistrationSigningPayload(hostID, nonce))

	if !VerifyRegisterSignature(hostID, nonce, pub, sig) {
		t.Fatal("expected valid signature to verify")
	}
	if VerifyRegisterSignature(hostID, "wrong-nonce", pub, sig) {
		t.Fatal("expected wrong nonce to fail verification")
	}
	if VerifyRegisterSignature("wronghostid000000000000000", nonce, pub, sig) {
		t.Fatal("expected wrong hostId to fail verification")
	}
	badSig := append([]byte(nil), sig...)
	badSig[0] ^= 0xff
	if VerifyRegisterSignature(hostID, nonce, pub, badSig) {
		t.Fatal("expected corrupted signature to fail verification")
	}
}

func TestVerifyStandbySignature(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatalf("generate key: %v", err)
	}
	hostID := DeriveHostID(pub)
	nonce := "standby-nonce-value"
	sig := ed25519.Sign(priv, StandbySigningPayload(hostID, nonce))

	if !VerifyStandbySignature(hostID, nonce, pub, sig) {
		t.Fatal("expected valid standby signature to verify")
	}
	if VerifyStandbySignature(hostID, "wrong-nonce", pub, sig) {
		t.Fatal("expected wrong nonce to fail standby verification")
	}
	// Register signature must NOT be accepted for standby (domain separation).
	regSig := ed25519.Sign(priv, RegistrationSigningPayload(hostID, nonce))
	if VerifyStandbySignature(hostID, nonce, pub, regSig) {
		t.Fatal("expected register signature to fail standby domain separation")
	}
}

func TestAccessKeyPersistenceAndPermissions(t *testing.T) {
	dir := t.TempDir()
	key1, err := LoadOrCreateAccessKey(dir)
	if err != nil {
		t.Fatalf("LoadOrCreateAccessKey: %v", err)
	}
	if !strings.HasPrefix(key1, AccessKeyPrefix) {
		t.Fatalf("expected prefix %q, got %q", AccessKeyPrefix, key1)
	}
	if len(key1) != len(AccessKeyPrefix)+43 {
		t.Fatalf("expected length %d, got %d (%q)", len(AccessKeyPrefix)+43, len(key1), key1)
	}

	info, err := os.Stat(filepath.Join(dir, "access-key"))
	if err != nil {
		t.Fatalf("stat access-key: %v", err)
	}
	if perm := info.Mode().Perm(); perm != 0o600 {
		t.Fatalf("expected access-key mode 0600, got %o", perm)
	}

	key2, err := LoadOrCreateAccessKey(dir)
	if err != nil {
		t.Fatalf("second LoadOrCreateAccessKey: %v", err)
	}
	if key1 != key2 {
		t.Fatalf("expected persisted key to reload identically: %q vs %q", key1, key2)
	}
}

func TestSelfSignedTLSAndSPKIPin(t *testing.T) {
	dir := t.TempDir()
	cert1, pin1, err := LoadOrCreateSelfSignedTLS(dir, "127.0.0.1:8443", "https://127.0.0.1:8443")
	if err != nil {
		t.Fatalf("LoadOrCreateSelfSignedTLS: %v", err)
	}
	if len(pin1) != 43 {
		t.Fatalf("expected 43-char base64url SPKI pin, got %d (%q)", len(pin1), pin1)
	}

	cert2, pin2, err := LoadOrCreateSelfSignedTLS(dir, "127.0.0.1:8443", "https://127.0.0.1:8443")
	if err != nil {
		t.Fatalf("reload LoadOrCreateSelfSignedTLS: %v", err)
	}
	if pin1 != pin2 {
		t.Fatalf("expected stable pin across reload: %q vs %q", pin1, pin2)
	}
	if cert2.Leaf == nil {
		t.Fatal("expected parsed Leaf certificate")
	}

	// Serve with generated self-signed cert and verify live TLS peer certificate pin.
	ts := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("ok"))
	}))
	ts.TLS = &tls.Config{
		MinVersion:   tls.VersionTLS12,
		Certificates: []tls.Certificate{cert1},
	}
	ts.StartTLS()
	defer ts.Close()

	var verifiedPin string
	client := &http.Client{
		Transport: &http.Transport{
			TLSClientConfig: &tls.Config{
				InsecureSkipVerify: true,
				VerifyPeerCertificate: func(rawCerts [][]byte, _ [][]*x509.Certificate) error {
					leaf, err := x509.ParseCertificate(rawCerts[0])
					if err != nil {
						return err
					}
					sum := sha256.Sum256(leaf.RawSubjectPublicKeyInfo)
					verifiedPin = base64.RawURLEncoding.EncodeToString(sum[:])
					return nil
				},
			},
		},
	}
	resp, err := client.Get(ts.URL)
	if err != nil {
		t.Fatalf("TLS GET failed: %v", err)
	}
	_ = resp.Body.Close()
	if verifiedPin != pin1 {
		t.Fatalf("peer SPKI pin mismatch: got %q, want %q", verifiedPin, pin1)
	}
}

func TestFormatPairingLink(t *testing.T) {
	link := FormatPairingLink("https://relay.example.com/r/", "chrv2_abc123", "")
	if link != "https://relay.example.com/r#accessKey=chrv2_abc123" {
		t.Fatalf("unexpected domain link: %q", link)
	}

	pinLink := FormatPairingLink("https://198.51.100.10:8443", "chrv2_abc123", "pinvalue123")
	if pinLink != "https://198.51.100.10:8443#accessKey=chrv2_abc123&pin=pinvalue123" {
		t.Fatalf("unexpected pin link: %q", pinLink)
	}

	u, err := url.Parse(pinLink)
	if err != nil {
		t.Fatalf("parse link: %v", err)
	}
	if u.RawQuery != "" {
		t.Fatalf("secrets must never appear in query string, got %q", u.RawQuery)
	}
	if u.Fragment != "accessKey=chrv2_abc123&pin=pinvalue123" {
		t.Fatalf("unexpected fragment: %q", u.Fragment)
	}
}
