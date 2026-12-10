package relay

import (
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base32"
	"encoding/base64"
	"encoding/pem"
	"errors"
	"fmt"
	"math/big"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

var base32LowerNoPad = base32.NewEncoding("abcdefghijklmnopqrstuvwxyz234567").WithPadding(base32.NoPadding)

// DeriveHostID derives the 26-character lowercase RFC 4648 base32 host identifier
// from the first 16 bytes of SHA-256(publicKey), matching v1 deriveId byte-for-byte.
func DeriveHostID(publicKey []byte) string {
	sum := sha256.Sum256(publicKey)
	return base32LowerNoPad.EncodeToString(sum[:16])
}

// RegistrationSigningPayload builds the exact byte sequence signed by a host on /v2/host.
func RegistrationSigningPayload(hostID, nonce string) []byte {
	return []byte("codexhost-relay-v2\nregister\n" + hostID + "\n" + nonce)
}

// VerifyRegisterSignature verifies the hostId derivation and Ed25519 signature over the register payload.
func VerifyRegisterSignature(hostID, nonce string, publicKey, signature []byte) bool {
	if len(publicKey) != ed25519.PublicKeySize || len(signature) != ed25519.SignatureSize {
		return false
	}
	if DeriveHostID(publicKey) != hostID {
		return false
	}
	return ed25519.Verify(ed25519.PublicKey(publicKey), RegistrationSigningPayload(hostID, nonce), signature)
}

// StandbySigningPayload builds the exact byte sequence signed by a host on /v2/standby/{hostId}.
func StandbySigningPayload(hostID, nonce string) []byte {
	return []byte("codexhost-relay-v2\nstandby\n" + hostID + "\n" + nonce)
}

// VerifyStandbySignature verifies an Ed25519 standby challenge signature against the host's registered key.
func VerifyStandbySignature(hostID, nonce string, publicKey, signature []byte) bool {
	if len(publicKey) != ed25519.PublicKeySize || len(signature) != ed25519.SignatureSize {
		return false
	}
	return ed25519.Verify(ed25519.PublicKey(publicKey), StandbySigningPayload(hostID, nonce), signature)
}

// ConstantTimeAccessKeyMatch checks provided against expected in constant time.
func ConstantTimeAccessKeyMatch(provided, expected string) bool {
	if len(expected) == 0 {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(provided), []byte(expected)) == 1
}

// GenerateRandomToken returns n random bytes encoded as unpadded base64url.
func GenerateRandomToken(n int) (string, error) {
	buf := make([]byte, n)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(buf), nil
}

// GenerateAccessKey creates a new chrv2_<43-char-base64url> access key.
func GenerateAccessKey() (string, error) {
	token, err := GenerateRandomToken(32)
	if err != nil {
		return "", err
	}
	return AccessKeyPrefix + token, nil
}

// DecodeBase64URL decodes base64url input with or without trailing '=' padding.
func DecodeBase64URL(s string) ([]byte, error) {
	trimmed := strings.TrimRight(s, "=")
	return base64.RawURLEncoding.DecodeString(trimmed)
}

// LoadOrCreateAccessKey loads the persisted access key from <dataDir>/access-key,
// or generates and writes a new 0600 key file if none exists.
func LoadOrCreateAccessKey(dataDir string) (string, error) {
	if dataDir == "" {
		return "", errors.New("data-dir is required to persist access key")
	}
	keyPath := filepath.Join(dataDir, "access-key")
	if raw, err := os.ReadFile(keyPath); err == nil {
		key := strings.TrimSpace(string(raw))
		if key != "" {
			return key, nil
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", fmt.Errorf("read access key: %w", err)
	}

	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return "", fmt.Errorf("create data dir: %w", err)
	}
	key, err := GenerateAccessKey()
	if err != nil {
		return "", fmt.Errorf("generate access key: %w", err)
	}
	tmpPath := keyPath + ".tmp"
	if err := os.WriteFile(tmpPath, []byte(key+"\n"), 0o600); err != nil {
		return "", fmt.Errorf("write access key: %w", err)
	}
	if err := os.Chmod(tmpPath, 0o600); err != nil {
		_ = os.Remove(tmpPath)
		return "", fmt.Errorf("chmod access key: %w", err)
	}
	if err := os.Rename(tmpPath, keyPath); err != nil {
		_ = os.Remove(tmpPath)
		return "", fmt.Errorf("persist access key: %w", err)
	}
	return key, nil
}

// CertSPKIPin returns the 43-character unpadded base64url SHA-256 hash of a certificate's SPKI.
func CertSPKIPin(cert *x509.Certificate) string {
	sum := sha256.Sum256(cert.RawSubjectPublicKeyInfo)
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

// LoadOrCreateSelfSignedTLS loads or generates a persistent ECDSA P-256 self-signed certificate
// in dataDir and returns both the tls.Certificate and its 43-char SPKI SHA-256 pin.
func LoadOrCreateSelfSignedTLS(dataDir, listenAddr, publicURL string) (tls.Certificate, string, error) {
	if dataDir == "" {
		return tls.Certificate{}, "", errors.New("data-dir is required for self-signed TLS")
	}
	certPath := filepath.Join(dataDir, "tls-cert.pem")
	keyPath := filepath.Join(dataDir, "tls-key.pem")

	if pair, err := tls.LoadX509KeyPair(certPath, keyPath); err == nil {
		leaf, err := x509.ParseCertificate(pair.Certificate[0])
		if err == nil {
			pair.Leaf = leaf
			return pair, CertSPKIPin(leaf), nil
		}
	}

	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return tls.Certificate{}, "", fmt.Errorf("create data dir: %w", err)
	}

	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return tls.Certificate{}, "", fmt.Errorf("generate ECDSA key: %w", err)
	}

	serialLimit := new(big.Int).Lsh(big.NewInt(1), 128)
	serial, err := rand.Int(rand.Reader, serialLimit)
	if err != nil {
		return tls.Certificate{}, "", fmt.Errorf("generate serial: %w", err)
	}

	dnsNames, ipAddrs := collectCertSANs(listenAddr, publicURL)
	now := time.Now().UTC()
	tmpl := &x509.Certificate{
		SerialNumber: serial,
		Subject: pkix.Name{
			CommonName: "codexhost-relay-v2",
		},
		NotBefore:             now.Add(-5 * time.Minute),
		NotAfter:              now.Add(10 * 365 * 24 * time.Hour),
		KeyUsage:              x509.KeyUsageDigitalSignature | x509.KeyUsageKeyEncipherment,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
		DNSNames:              dnsNames,
		IPAddresses:           ipAddrs,
	}

	derBytes, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &priv.PublicKey, priv)
	if err != nil {
		return tls.Certificate{}, "", fmt.Errorf("create certificate: %w", err)
	}
	leaf, err := x509.ParseCertificate(derBytes)
	if err != nil {
		return tls.Certificate{}, "", fmt.Errorf("parse certificate: %w", err)
	}

	keyDER, err := x509.MarshalECPrivateKey(priv)
	if err != nil {
		return tls.Certificate{}, "", fmt.Errorf("marshal EC key: %w", err)
	}

	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: derBytes})
	keyPEM := pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER})

	if err := os.WriteFile(certPath, certPEM, 0o644); err != nil {
		return tls.Certificate{}, "", fmt.Errorf("write cert: %w", err)
	}
	if err := os.WriteFile(keyPath, keyPEM, 0o600); err != nil {
		return tls.Certificate{}, "", fmt.Errorf("write key: %w", err)
	}

	pair, err := tls.X509KeyPair(certPEM, keyPEM)
	if err != nil {
		return tls.Certificate{}, "", fmt.Errorf("load generated keypair: %w", err)
	}
	pair.Leaf = leaf
	return pair, CertSPKIPin(leaf), nil
}

func collectCertSANs(listenAddr, publicURL string) ([]string, []net.IP) {
	dnsSet := map[string]struct{}{"localhost": {}}
	ipSet := map[string]net.IP{
		"127.0.0.1": net.ParseIP("127.0.0.1"),
		"::1":       net.ParseIP("::1"),
	}

	addHost := func(h string) {
		h = strings.TrimSpace(h)
		if h == "" || h == "0.0.0.0" || h == "::" {
			return
		}
		if ip := net.ParseIP(h); ip != nil {
			ipSet[ip.String()] = ip
		} else {
			dnsSet[h] = struct{}{}
		}
	}

	if listenAddr != "" {
		if host, _, err := net.SplitHostPort(listenAddr); err == nil {
			addHost(host)
		}
	}
	if publicURL != "" {
		if u, err := url.Parse(publicURL); err == nil {
			addHost(u.Hostname())
		}
	}

	dnsNames := make([]string, 0, len(dnsSet))
	for name := range dnsSet {
		dnsNames = append(dnsNames, name)
	}
	ips := make([]net.IP, 0, len(ipSet))
	for _, ip := range ipSet {
		ips = append(ips, ip)
	}
	return dnsNames, ips
}
