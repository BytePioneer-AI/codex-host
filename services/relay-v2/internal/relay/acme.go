package relay

import (
	"crypto/tls"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/crypto/acme/autocert"
)

// DefaultACMEHTTPListen is the default HTTP-01 challenge and HTTPS redirect bind address
// when --tls-domain is enabled.
const DefaultACMEHTTPListen = ":80"

// TLSRuntime holds resolved TLS server settings and any optional ACME manager.
type TLSRuntime struct {
	Config      *tls.Config
	Pin         string
	ACMEManager *autocert.Manager
	ACMEDomain  string
}

// NormalizeTLSDomain validates and normalizes a hostname passed to --tls-domain.
// An empty input returns ("", nil).
func NormalizeTLSDomain(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", nil
	}
	lower := strings.ToLower(trimmed)
	lower = strings.TrimPrefix(lower, "https://")
	lower = strings.TrimPrefix(lower, "http://")
	lower = strings.TrimRight(lower, "/")
	if lower == "" {
		return "", fmt.Errorf("invalid --tls-domain %q: hostname is empty", raw)
	}
	if strings.ContainsAny(lower, " \t\r\n/:?#*") {
		return "", fmt.Errorf("invalid --tls-domain %q: must be a plain hostname without scheme, port, path, or wildcards", raw)
	}
	if net.ParseIP(lower) != nil {
		return "", fmt.Errorf("invalid --tls-domain %q: IP addresses are not supported for ACME; use --tls-self-signed instead", raw)
	}
	if len(lower) > 253 || strings.HasPrefix(lower, ".") || strings.HasSuffix(lower, ".") || strings.Contains(lower, "..") {
		return "", fmt.Errorf("invalid --tls-domain %q: malformed hostname", raw)
	}
	labels := strings.Split(lower, ".")
	if len(labels) < 2 {
		return "", fmt.Errorf("invalid --tls-domain %q: must be a fully qualified domain name", raw)
	}
	for _, label := range labels {
		if len(label) == 0 || len(label) > 63 || label[0] == '-' || label[len(label)-1] == '-' {
			return "", fmt.Errorf("invalid --tls-domain %q: malformed hostname label %q", raw, label)
		}
		for i := 0; i < len(label); i++ {
			ch := label[i]
			if !((ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch == '-') {
				return "", fmt.Errorf("invalid --tls-domain %q: invalid character in hostname", raw)
			}
		}
	}
	return lower, nil
}

// ValidateTLSConfig checks TLS flag combinations and ACME prerequisites.
func ValidateTLSConfig(cfg Config) error {
	hasCert := strings.TrimSpace(cfg.TLSCert) != "" || strings.TrimSpace(cfg.TLSKey) != ""
	hasSelfSigned := cfg.TLSSelfSigned
	hasDomain := strings.TrimSpace(cfg.TLSDomain) != ""

	enabledModes := 0
	if hasCert {
		enabledModes++
	}
	if hasSelfSigned {
		enabledModes++
	}
	if hasDomain {
		enabledModes++
	}
	if enabledModes > 1 {
		return fmt.Errorf("--tls-domain, --tls-self-signed, and --tls-cert/--tls-key are mutually exclusive")
	}

	if hasCert {
		if strings.TrimSpace(cfg.TLSCert) == "" || strings.TrimSpace(cfg.TLSKey) == "" {
			return fmt.Errorf("both --tls-cert and --tls-key must be provided")
		}
		return nil
	}

	if hasDomain {
		if _, err := NormalizeTLSDomain(cfg.TLSDomain); err != nil {
			return err
		}
		if strings.TrimSpace(cfg.DataDir) == "" {
			return fmt.Errorf("--data-dir is required when --tls-domain is set")
		}
		httpListen := strings.TrimSpace(cfg.ACMEHTTPListen)
		if httpListen == "" {
			httpListen = DefaultACMEHTTPListen
		}
		if _, _, err := net.SplitHostPort(httpListen); err != nil {
			return fmt.Errorf("invalid --acme-http-listen %q: %w", cfg.ACMEHTTPListen, err)
		}
		if strings.TrimSpace(cfg.Listen) != "" && strings.TrimSpace(cfg.Listen) == httpListen {
			return fmt.Errorf("--acme-http-listen (%s) must not match --listen (%s)", httpListen, cfg.Listen)
		}
	}
	return nil
}

// NewACMEManager constructs an autocert.Manager for cfg.TLSDomain with certificate
// storage persisted in <DataDir>/autocert (mode 0700).
func NewACMEManager(cfg Config) (*autocert.Manager, string, error) {
	domain, err := NormalizeTLSDomain(cfg.TLSDomain)
	if err != nil {
		return nil, "", err
	}
	if domain == "" {
		return nil, "", fmt.Errorf("--tls-domain is required")
	}
	if strings.TrimSpace(cfg.DataDir) == "" {
		return nil, "", fmt.Errorf("--data-dir is required when --tls-domain is set")
	}
	cacheDir := filepath.Join(cfg.DataDir, "autocert")
	if err := os.MkdirAll(cacheDir, 0o700); err != nil {
		return nil, "", fmt.Errorf("create autocert cache dir: %w", err)
	}
	if err := os.Chmod(cacheDir, 0o700); err != nil {
		return nil, "", fmt.Errorf("chmod autocert cache dir: %w", err)
	}

	mgr := &autocert.Manager{
		Prompt:     autocert.AcceptTOS,
		HostPolicy: autocert.HostWhitelist(domain),
		Cache:      autocert.DirCache(cacheDir),
		Email:      strings.TrimSpace(cfg.ACMEEmail),
	}
	return mgr, domain, nil
}

// NewACMEHTTPHandler serves HTTP-01 ACME challenges and redirects all other GET/HEAD
// traffic to the configured HTTPS domain.
func NewACMEHTTPHandler(mgr *autocert.Manager, domain, httpsListen string) http.Handler {
	targetHost := domain
	if _, port, err := net.SplitHostPort(httpsListen); err == nil && port != "" && port != "443" {
		targetHost = net.JoinHostPort(domain, port)
	}
	fallback := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			http.Error(w, "HTTPS required", http.StatusBadRequest)
			return
		}
		target := "https://" + targetHost + r.URL.RequestURI()
		http.Redirect(w, r, target, http.StatusMovedPermanently)
	})
	return mgr.HTTPHandler(fallback)
}

// ResolveTLSRuntime validates and prepares manual, self-signed, or ACME TLS settings.
func ResolveTLSRuntime(cfg Config) (*TLSRuntime, error) {
	if err := ValidateTLSConfig(cfg); err != nil {
		return nil, err
	}
	if strings.TrimSpace(cfg.TLSCert) != "" {
		cert, err := tls.LoadX509KeyPair(cfg.TLSCert, cfg.TLSKey)
		if err != nil {
			return nil, fmt.Errorf("load TLS keypair: %w", err)
		}
		return &TLSRuntime{
			Config: &tls.Config{
				MinVersion:   tls.VersionTLS12,
				Certificates: []tls.Certificate{cert},
			},
		}, nil
	}
	if cfg.TLSSelfSigned {
		cert, pin, err := LoadOrCreateSelfSignedTLS(cfg.DataDir, cfg.Listen, cfg.PublicURL)
		if err != nil {
			return nil, err
		}
		return &TLSRuntime{
			Config: &tls.Config{
				MinVersion:   tls.VersionTLS12,
				Certificates: []tls.Certificate{cert},
			},
			Pin: pin,
		}, nil
	}
	if strings.TrimSpace(cfg.TLSDomain) != "" {
		mgr, domain, err := NewACMEManager(cfg)
		if err != nil {
			return nil, err
		}
		tlsCfg := mgr.TLSConfig()
		tlsCfg.MinVersion = tls.VersionTLS12
		return &TLSRuntime{
			Config:      tlsCfg,
			ACMEManager: mgr,
			ACMEDomain:  domain,
		}, nil
	}
	return &TLSRuntime{}, nil
}
