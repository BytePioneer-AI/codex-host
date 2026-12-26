package relay

import (
	"context"
	"crypto/tls"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/url"
	"path"
	"strings"
	"time"
)

// Config holds runtime configuration for the Relay v2 server.
type Config struct {
	Listen            string
	DataDir           string
	AccessKey         string
	Open              bool
	PublicURL         string
	CDNBaseURL        string
	NodesFile         string
	WebDir            string
	EmbeddedWebFS     fs.FS
	TLSCert           string
	TLSKey            string
	TLSSelfSigned     bool
	TLSDomain         string
	ACMEHTTPListen    string
	ACMEEmail         string
	MaxConns          int
	MaxClientsPerHost int
	MaxStandbyPerHost int

	// Soft capacity thresholds for load-aware multi-node routing (0 = disabled).
	// Reaching a soft threshold marks GET /healthz JSON as accepting=false so new
	// admissions overflow to other nodes without disconnecting active sessions.
	SoftMaxConns     int
	SoftBandwidthBps int64

	// Traffic protection defaults (0 = unlimited).
	MonthlyQuotaBytes      int64
	DailyQuotaBytes        int64
	AccountDailyQuotaBytes int64
	RateBytesPerSec        int64
	BillingDay             int // UTC billing-cycle start day (1..28; 0 defaults to 1)

	// Offline Ed25519 verification for optional account relayTokens.
	AccountPubkeys string
	AccountIssuer  string

	// Protected admin API and aggregate-only status page options.
	AdminListen    string
	AdminToken     string
	AdminHostStats bool
	StatusPath     string
	StatusToken    string

	// APNs push gateway options. Enabled when APNSKeyPath, APNSKeyID, and APNSTeamID are all non-empty.
	APNSKeyPath      string
	APNSKeyID        string
	APNSTeamID       string
	APNSTopic        string
	APNSAllowSandbox bool
	APNSAuthToken    string

	// Optional APNs transport overrides for deterministic tests.
	APNSProductionBaseURL string
	APNSSandboxBaseURL    string
	APNSHTTPClient        *http.Client

	// Optional on-demand remote self-update via POST /v2/admin/self-update (disabled by default).
	RemoteSelfUpdate        bool
	RemoteSelfUpdateService string

	// Optional overrides for deterministic remote self-update tests.
	RemoteSelfUpdateCheck   func(ctx context.Context) (SelfUpdateResult, error)
	RemoteSelfUpdateTrigger func(ctx context.Context, exePath, serviceName string) error
	RemoteSelfUpdateExePath string

	// Timing parameters; zero values default to protocol specifications.
	RegisterTimeout    time.Duration
	HeartbeatInterval  time.Duration
	PairTimeout        time.Duration
	FirstFrameTimeout  time.Duration
	DrainGracePeriod   time.Duration
	WriteTimeout       time.Duration
	StatsFlushInterval time.Duration

	// Now overrides the wall clock for deterministic tests when non-nil.
	Now func() time.Time

	// ErrorWriter receives PII-free operational error logs (e.g. periodic stats save failures).
	ErrorWriter io.Writer
}

// DefaultConfig returns a Config populated with Relay v2 protocol defaults.
func DefaultConfig() Config {
	return Config{
		Listen:                  ":8080",
		DataDir:                 "./data",
		ACMEHTTPListen:          DefaultACMEHTTPListen,
		MaxConns:                DefaultMaxConns,
		MaxClientsPerHost:       DefaultMaxClientsHost,
		MaxStandbyPerHost:       DefaultMaxStandbyPerHost,
		BillingDay:              DefaultBillingDay,
		AccountIssuer:           DefaultAccountIssuer,
		APNSTopic:               DefaultAPNSTopic,
		APNSAllowSandbox:        true,
		RemoteSelfUpdateService: DefaultSelfUpdateServiceName,
		RegisterTimeout:         10 * time.Second,
		HeartbeatInterval:       25 * time.Second,
		PairTimeout:             10 * time.Second,
		FirstFrameTimeout:       15 * time.Second,
		DrainGracePeriod:        5 * time.Second,
		WriteTimeout:            10 * time.Second,
		StatsFlushInterval:      30 * time.Second,
	}
}

func (c *Config) normalize() {
	def := DefaultConfig()
	if c.Listen == "" {
		if strings.TrimSpace(c.TLSDomain) != "" {
			c.Listen = ":443"
		} else {
			c.Listen = def.Listen
		}
	}
	if c.ACMEHTTPListen == "" {
		c.ACMEHTTPListen = DefaultACMEHTTPListen
	}
	if c.MaxConns <= 0 {
		c.MaxConns = def.MaxConns
	}
	if c.MaxClientsPerHost <= 0 {
		c.MaxClientsPerHost = def.MaxClientsPerHost
	}
	if c.MaxStandbyPerHost <= 0 {
		c.MaxStandbyPerHost = def.MaxStandbyPerHost
	}
	if c.RegisterTimeout <= 0 {
		c.RegisterTimeout = def.RegisterTimeout
	}
	if c.HeartbeatInterval <= 0 {
		c.HeartbeatInterval = def.HeartbeatInterval
	}
	if c.PairTimeout <= 0 {
		c.PairTimeout = def.PairTimeout
	}
	if c.FirstFrameTimeout <= 0 {
		c.FirstFrameTimeout = def.FirstFrameTimeout
	}
	if c.DrainGracePeriod <= 0 {
		c.DrainGracePeriod = def.DrainGracePeriod
	}
	if c.WriteTimeout <= 0 {
		c.WriteTimeout = def.WriteTimeout
	}
	if c.StatsFlushInterval <= 0 {
		c.StatsFlushInterval = def.StatsFlushInterval
	}
	if c.BillingDay == 0 {
		c.BillingDay = DefaultBillingDay
	}
	if strings.TrimSpace(c.AccountIssuer) == "" {
		c.AccountIssuer = DefaultAccountIssuer
	}
	if strings.TrimSpace(c.APNSTopic) == "" {
		c.APNSTopic = DefaultAPNSTopic
	}
	if strings.TrimSpace(c.RemoteSelfUpdateService) == "" {
		c.RemoteSelfUpdateService = DefaultSelfUpdateServiceName
	}
}

// ValidateBillingDay verifies that day is within [1, 28].
func ValidateBillingDay(day int) error {
	if day < MinBillingDay || day > MaxBillingDay {
		return fmt.Errorf("billing day %d out of range (%d..%d)", day, MinBillingDay, MaxBillingDay)
	}
	return nil
}

// ValidateAdminListen ensures --admin-listen binds strictly to a loopback address.
// An empty address disables the admin listener and returns nil.
func ValidateAdminListen(addr string) error {
	trimmed := strings.TrimSpace(addr)
	if trimmed == "" {
		return nil
	}
	host, _, err := net.SplitHostPort(trimmed)
	if err != nil {
		return fmt.Errorf("invalid --admin-listen %q: %w", addr, err)
	}
	if host == "" {
		return fmt.Errorf("invalid --admin-listen %q: must bind to a loopback address (e.g. 127.0.0.1:8444 or [::1]:8444)", addr)
	}
	if strings.EqualFold(host, "localhost") {
		return nil
	}
	if ip := net.ParseIP(host); ip != nil && ip.IsLoopback() {
		return nil
	}
	return fmt.Errorf("invalid --admin-listen %q: must bind to a loopback address (e.g. 127.0.0.1:8444 or [::1]:8444)", addr)
}

// NormalizeStatusPath validates and normalizes --status-path.
// An empty input disables the public status page and returns ("", nil).
func NormalizeStatusPath(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", nil
	}
	if strings.ContainsAny(trimmed, " \t\r\n?#") {
		return "", fmt.Errorf("invalid status path %q: must not contain whitespace, query, or fragment", raw)
	}
	if strings.Contains(trimmed, "..") {
		return "", fmt.Errorf("invalid status path %q: must not contain '..'", raw)
	}
	cleaned := path.Clean("/" + trimmed)
	if cleaned == "/" {
		return "", fmt.Errorf("invalid status path %q: cannot collide with '/'", raw)
	}
	for _, reserved := range []string{"/healthz", "/v2", "/cdn"} {
		if cleaned == reserved || strings.HasPrefix(cleaned, reserved+"/") {
			return "", fmt.Errorf("invalid status path %q: collides with reserved prefix %s", raw, reserved)
		}
	}
	return cleaned, nil
}

// ResolveAccessKey returns the effective access key and whether access key enforcement is active.
func ResolveAccessKey(cfg Config) (key string, required bool, err error) {
	if cfg.Open {
		return "", false, nil
	}
	if strings.TrimSpace(cfg.AccessKey) != "" {
		return strings.TrimSpace(cfg.AccessKey), true, nil
	}
	key, err = LoadOrCreateAccessKey(cfg.DataDir)
	if err != nil {
		return "", false, err
	}
	return key, true, nil
}

// ResolveTLS loads explicit, self-signed, or ACME TLS credentials when enabled.
// Returns (nil, "", nil) when running in plain HTTP mode (e.g. behind a reverse proxy).
func ResolveTLS(cfg Config) (*tls.Config, string, error) {
	rt, err := ResolveTLSRuntime(cfg)
	if err != nil {
		return nil, "", err
	}
	return rt.Config, rt.Pin, nil
}

// ResolveBaseURL computes the public base URL used for pairing links.
func ResolveBaseURL(cfg Config) string {
	if strings.TrimSpace(cfg.PublicURL) != "" {
		return strings.TrimRight(strings.TrimSpace(cfg.PublicURL), "/")
	}
	if domain, err := NormalizeTLSDomain(cfg.TLSDomain); err == nil && domain != "" {
		if cfg.Listen != "" {
			if _, port, err := net.SplitHostPort(cfg.Listen); err == nil && port != "" && port != "443" {
				return "https://" + net.JoinHostPort(domain, port)
			}
		}
		return "https://" + domain
	}
	scheme := "http"
	if cfg.TLSSelfSigned || cfg.TLSCert != "" {
		scheme = "https"
	}
	listen := cfg.Listen
	if listen == "" {
		listen = ":8080"
	}
	host, port, err := net.SplitHostPort(listen)
	if err != nil {
		return scheme + "://" + listen
	}
	if host == "" || host == "0.0.0.0" {
		host = "127.0.0.1"
	} else if host == "::" {
		host = "::1"
	}
	hostPort := net.JoinHostPort(host, port)
	if (scheme == "http" && port == "80") || (scheme == "https" && port == "443") {
		if strings.Contains(host, ":") {
			hostPort = "[" + host + "]"
		} else {
			hostPort = host
		}
	}
	return scheme + "://" + hostPort
}

// FormatPairingLink builds the pairing URL with accessKey and optional pin placed strictly in the '#' fragment.
func FormatPairingLink(baseURL, accessKey, pin string) string {
	cleanBase := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if idx := strings.IndexByte(cleanBase, '#'); idx >= 0 {
		cleanBase = cleanBase[:idx]
	}

	var parts []string
	if accessKey != "" {
		parts = append(parts, "accessKey="+url.QueryEscape(accessKey))
	}
	if pin != "" {
		parts = append(parts, "pin="+url.QueryEscape(pin))
	}
	if len(parts) == 0 {
		return cleanBase
	}
	return cleanBase + "#" + strings.Join(parts, "&")
}
