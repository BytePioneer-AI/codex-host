package main

import (
	"context"
	"crypto/tls"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	relayv2 "github.com/BytePioneer-AI/codex-host/services/relay-v2"
	"github.com/BytePioneer-AI/codex-host/services/relay-v2/internal/relay"
)

func main() {
	if err := run(os.Args[1:], os.Stdout, os.Stderr); err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		os.Exit(1)
	}
}

func run(args []string, stdout, stderr io.Writer) error {
	if len(args) > 0 {
		switch args[0] {
		case "link":
			return runLink(args[1:], stdout, stderr)
		case "self-update":
			return runSelfUpdate(args[1:], stdout, stderr)
		}
	}
	return runServe(args, stdout, stderr)
}

func runSelfUpdate(args []string, stdout, stderr io.Writer) error {
	opts := relay.SelfUpdateOptions{
		ServiceName: relay.DefaultSelfUpdateServiceName,
		Stdout:      stdout,
		Stderr:      stderr,
	}
	fs := flag.NewFlagSet("codexhost-relay-v2 self-update", flag.ContinueOnError)
	fs.SetOutput(stderr)
	fs.BoolVar(&opts.CheckOnly, "check-only", false, "check whether a newer official release is available without downloading or restarting")
	fs.StringVar(&opts.ManifestURL, "manifest-url", "", "override primary release manifest URL (must be an allowlisted HTTPS host)")
	fs.StringVar(&opts.ServiceName, "service-name", opts.ServiceName, "systemd service name to restart after updating")
	fs.StringVar(&opts.BinaryPath, "binary-path", "", "override target binary path (defaults to current executable)")
	fs.BoolVar(&opts.NoRestart, "no-restart", false, "replace binary without restarting the systemd service")
	fs.BoolVar(&opts.ApplyDetached, "apply-detached", false, "launch self-update inside a detached transient systemd unit via systemd-run")
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	_, err := relay.RunSelfUpdate(context.Background(), opts)
	return err
}

func bindCommonFlags(fs *flag.FlagSet, cfg *relay.Config) {
	fs.StringVar(&cfg.Listen, "listen", cfg.Listen, "address to listen on (e.g. :8080 or 127.0.0.1:8080; defaults to :443 when --tls-domain is set)")
	fs.StringVar(&cfg.DataDir, "data-dir", cfg.DataDir, "directory for persisted access key and TLS files")
	fs.StringVar(&cfg.AccessKey, "access-key", "", "explicit access key (overrides persisted key)")
	fs.BoolVar(&cfg.Open, "open", false, "disable access key requirement on /v2/host")
	fs.StringVar(&cfg.PublicURL, "public-url", "", "public relay URL for pairing links (e.g. https://relay.example.com)")
	fs.StringVar(&cfg.TLSCert, "tls-cert", "", "path to TLS certificate PEM file")
	fs.StringVar(&cfg.TLSKey, "tls-key", "", "path to TLS private key PEM file")
	fs.BoolVar(&cfg.TLSSelfSigned, "tls-self-signed", false, "generate and persist a self-signed ECDSA P-256 certificate")
	fs.StringVar(&cfg.TLSDomain, "tls-domain", "", "domain name for automatic HTTPS via ACME (Let's Encrypt)")
}

func flagWasSet(fs *flag.FlagSet, name string) bool {
	found := false
	fs.Visit(func(f *flag.Flag) {
		if f.Name == name {
			found = true
		}
	})
	return found
}

func runLink(args []string, stdout, stderr io.Writer) error {
	cfg := relay.DefaultConfig()
	fs := flag.NewFlagSet("codexhost-relay-v2 link", flag.ContinueOnError)
	fs.SetOutput(stderr)
	bindCommonFlags(fs, &cfg)
	if err := fs.Parse(args); err != nil {
		return err
	}
	if !flagWasSet(fs, "listen") && strings.TrimSpace(cfg.TLSDomain) != "" {
		cfg.Listen = ":443"
	}
	if err := relay.ValidateTLSConfig(cfg); err != nil {
		return err
	}

	accessKey, _, err := relay.ResolveAccessKey(cfg)
	if err != nil {
		return err
	}

	var pin string
	if cfg.TLSSelfSigned {
		_, pin, err = relay.LoadOrCreateSelfSignedTLS(cfg.DataDir, cfg.Listen, cfg.PublicURL)
		if err != nil {
			return err
		}
	}

	baseURL := relay.ResolveBaseURL(cfg)
	link := relay.FormatPairingLink(baseURL, accessKey, pin)
	_, err = fmt.Fprintln(stdout, link)
	return err
}

func runServe(args []string, stdout, stderr io.Writer) error {
	cfg := relay.DefaultConfig()
	cfg.EmbeddedWebFS = relayv2.WebShellFS()
	cfg.ErrorWriter = stderr
	var showVersion bool

	fs := flag.NewFlagSet("codexhost-relay-v2", flag.ContinueOnError)
	fs.SetOutput(stderr)
	bindCommonFlags(fs, &cfg)
	fs.StringVar(&cfg.ACMEHTTPListen, "acme-http-listen", cfg.ACMEHTTPListen, "HTTP-01 challenge and HTTPS redirect listen address when --tls-domain is set")
	fs.StringVar(&cfg.ACMEEmail, "acme-email", "", "optional contact email for ACME certificate registration")
	fs.StringVar(&cfg.CDNBaseURL, "cdn-base-url", "", "optional versioned web-ui CDN base URL advertised in /v2/info")
	fs.StringVar(&cfg.NodesFile, "nodes-file", "", "optional JSON node catalog file served at GET /v2/nodes.json")
	fs.StringVar(&cfg.WebDir, "web-dir", "", "optional directory containing static web-shell assets")
	fs.IntVar(&cfg.MaxConns, "max-conns", cfg.MaxConns, "maximum concurrent WebSocket connections")
	fs.IntVar(&cfg.MaxClientsPerHost, "max-clients-per-host", cfg.MaxClientsPerHost, "maximum concurrent paired/pending clients per host")
	fs.IntVar(&cfg.SoftMaxConns, "soft-max-conns", cfg.SoftMaxConns, "soft concurrent connection cap for load-aware multi-node routing (0 = disabled)")
	var softBandwidthStr string
	fs.StringVar(&softBandwidthStr, "soft-bandwidth", "0", "soft throughput watermark for load-aware multi-node routing (e.g. 3Mbps, 500KB/s, 0 = disabled)")
	var monthlyQuotaStr, dailyQuotaStr, accountDailyQuotaStr, rateStr string
	fs.StringVar(&monthlyQuotaStr, "monthly-quota", "0", "node-wide UTC monthly relay traffic cap (e.g. 850GB, 0 = unlimited)")
	fs.IntVar(&cfg.BillingDay, "billing-day", cfg.BillingDay, "UTC billing-cycle start day of month (1..28, default 1)")
	fs.StringVar(&dailyQuotaStr, "daily-quota", "0", "per-host UTC daily relay traffic cap (e.g. 10GB, 0 = unlimited)")
	fs.StringVar(&accountDailyQuotaStr, "account-daily-quota", "0", "per-account UTC daily relay traffic cap (e.g. 50GB, 0 = unlimited)")
	fs.StringVar(&rateStr, "rate", "0", "per-host bidirectional throughput cap in bytes/sec (e.g. 10MB, 0 = unlimited)")
	fs.StringVar(&cfg.AccountPubkeys, "account-pubkeys", "", "comma-separated Ed25519 account public keys (kid:<base64url> or <base64url>)")
	fs.StringVar(&cfg.AccountIssuer, "account-issuer", cfg.AccountIssuer, "expected iss claim for Ed25519 account relayTokens")
	fs.StringVar(&cfg.AdminListen, "admin-listen", "", "optional loopback-only HTTP listen address for admin API and /status (e.g. 127.0.0.1:8444)")
	fs.StringVar(&cfg.AdminToken, "admin-token", "", "optional bearer token protecting /api/* endpoints on --admin-listen")
	fs.BoolVar(&cfg.AdminHostStats, "admin-host-stats", false, "opt-in per-host operational metrics and disable/enable controls on --admin-listen only")
	fs.StringVar(&cfg.StatusPath, "status-path", "", "optional path on main listener for aggregate-only HTML status page (e.g. /status-secret)")
	fs.StringVar(&cfg.StatusToken, "status-token", "", "optional token protecting the status page via HTTP Basic Auth or ?token= cookie")
	fs.StringVar(&cfg.APNSKeyPath, "apns-key-path", "", "path to Apple APNs ECDSA P-256 .p8 private key file")
	fs.StringVar(&cfg.APNSKeyID, "apns-key-id", "", "10-character Apple APNs Key ID")
	fs.StringVar(&cfg.APNSTeamID, "apns-team-id", "", "10-character Apple Developer Team ID")
	fs.StringVar(&cfg.APNSTopic, "apns-topic", cfg.APNSTopic, "APNs bundle identifier topic")
	fs.BoolVar(&cfg.APNSAllowSandbox, "apns-allow-sandbox", cfg.APNSAllowSandbox, "allow APNs sandbox environment requests")
	fs.StringVar(&cfg.APNSAuthToken, "apns-auth-token", "", "optional bearer token protecting POST /v2/push/apns")
	fs.BoolVar(&cfg.RemoteSelfUpdate, "remote-self-update", false, "enable authenticated POST /v2/admin/self-update for 1-click UI updates (requires access key and sudoers rule)")
	fs.StringVar(&cfg.RemoteSelfUpdateService, "remote-self-update-service", cfg.RemoteSelfUpdateService, "systemd service name used by --remote-self-update")
	fs.BoolVar(&showVersion, "version", false, "print version and exit")

	if err := fs.Parse(args); err != nil {
		return err
	}
	if showVersion {
		_, err := fmt.Fprintln(stdout, relay.Version)
		return err
	}
	if !flagWasSet(fs, "listen") && strings.TrimSpace(cfg.TLSDomain) != "" {
		cfg.Listen = ":443"
	}

	var err error
	if err := relay.ValidateTLSConfig(cfg); err != nil {
		return err
	}
	if cfg.MonthlyQuotaBytes, err = relay.ParseByteSize(monthlyQuotaStr); err != nil {
		return fmt.Errorf("invalid --monthly-quota: %w", err)
	}
	if cfg.DailyQuotaBytes, err = relay.ParseByteSize(dailyQuotaStr); err != nil {
		return fmt.Errorf("invalid --daily-quota: %w", err)
	}
	if cfg.AccountDailyQuotaBytes, err = relay.ParseByteSize(accountDailyQuotaStr); err != nil {
		return fmt.Errorf("invalid --account-daily-quota: %w", err)
	}
	if cfg.RateBytesPerSec, err = relay.ParseByteSize(rateStr); err != nil {
		return fmt.Errorf("invalid --rate: %w", err)
	}
	if cfg.SoftMaxConns < 0 {
		return fmt.Errorf("invalid --soft-max-conns: must be non-negative")
	}
	if cfg.SoftBandwidthBps, err = relay.ParseBandwidthRate(softBandwidthStr); err != nil {
		return fmt.Errorf("invalid --soft-bandwidth: %w", err)
	}
	if err := relay.ValidateBillingDay(cfg.BillingDay); err != nil {
		return fmt.Errorf("invalid --billing-day: %w", err)
	}
	if err := relay.ValidateAdminListen(cfg.AdminListen); err != nil {
		return err
	}

	srv, err := relay.NewServer(cfg)
	if err != nil {
		return err
	}

	tlsRuntime, err := relay.ResolveTLSRuntime(cfg)
	if err != nil {
		return err
	}
	tlsCfg := tlsRuntime.Config
	pin := tlsRuntime.Pin

	ln, err := net.Listen("tcp", cfg.Listen)
	if err != nil {
		return fmt.Errorf("listen %s: %w", cfg.Listen, err)
	}
	if tlsCfg != nil {
		ln = tls.NewListener(ln, tlsCfg)
	}

	// Silence net/http's default error log because it embeds remote client IP addresses.
	discardErrLog := log.New(io.Discard, "", 0)

	httpServer := &http.Server{
		Handler:           srv,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       120 * time.Second,
		ErrorLog:          discardErrLog,
	}

	var acmeServer *http.Server
	var acmeLn net.Listener
	if tlsRuntime.ACMEManager != nil {
		acmeAddr := strings.TrimSpace(cfg.ACMEHTTPListen)
		if acmeAddr == "" {
			acmeAddr = relay.DefaultACMEHTTPListen
		}
		acmeLn, err = net.Listen("tcp", acmeAddr)
		if err != nil {
			_ = ln.Close()
			return fmt.Errorf("listen ACME HTTP %s: %w", acmeAddr, err)
		}
		acmeServer = &http.Server{
			Handler:           relay.NewACMEHTTPHandler(tlsRuntime.ACMEManager, tlsRuntime.ACMEDomain, cfg.Listen),
			ReadHeaderTimeout: 10 * time.Second,
			IdleTimeout:       60 * time.Second,
			ErrorLog:          discardErrLog,
		}
	}

	var adminServer *http.Server
	var adminLn net.Listener
	if cfg.AdminListen != "" {
		adminLn, err = net.Listen("tcp", cfg.AdminListen)
		if err != nil {
			_ = ln.Close()
			if acmeLn != nil {
				_ = acmeLn.Close()
			}
			return fmt.Errorf("listen admin %s: %w", cfg.AdminListen, err)
		}
		adminServer = &http.Server{
			Handler:           srv.AdminHandler(),
			ReadHeaderTimeout: 10 * time.Second,
			IdleTimeout:       60 * time.Second,
			ErrorLog:          discardErrLog,
		}
	}

	mode := "protected"
	if !srv.AccessKeyRequired() {
		mode = "open"
	}
	proto := "http"
	if tlsCfg != nil {
		proto = "https"
	}
	fmt.Fprintf(stderr, "codexhost-relay-v2 %s listening on %s (%s, auth=%s)\n", relay.Version, ln.Addr().String(), proto, mode)
	if pin != "" {
		fmt.Fprintf(stderr, "self-signed TLS SPKI pin: %s\n", pin)
	}
	if acmeLn != nil {
		fmt.Fprintf(stderr, "ACME automatic HTTPS enabled for %s (HTTP-01 on %s)\n", tlsRuntime.ACMEDomain, acmeLn.Addr().String())
	}
	if adminLn != nil {
		fmt.Fprintf(stderr, "admin API listening on http://%s (hostStats=%v)\n", adminLn.Addr().String(), cfg.AdminHostStats)
	}

	sigCtx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()

	serveErrCh := make(chan error, 3)
	go func() {
		if err := httpServer.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			serveErrCh <- err
		}
	}()
	if acmeServer != nil {
		go func() {
			if err := acmeServer.Serve(acmeLn); err != nil && !errors.Is(err, http.ErrServerClosed) {
				serveErrCh <- err
			}
		}()
	}
	if adminServer != nil {
		go func() {
			if err := adminServer.Serve(adminLn); err != nil && !errors.Is(err, http.ErrServerClosed) {
				serveErrCh <- err
			}
		}()
	}

	select {
	case err := <-serveErrCh:
		shutdownCtx, cancelShutdown := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancelShutdown()
		_ = httpServer.Shutdown(shutdownCtx)
		if acmeServer != nil {
			_ = acmeServer.Shutdown(shutdownCtx)
		}
		if adminServer != nil {
			_ = adminServer.Shutdown(shutdownCtx)
		}
		if drainErr := srv.Drain(shutdownCtx); drainErr != nil {
			return errors.Join(err, drainErr)
		}
		return err
	case <-sigCtx.Done():
		fmt.Fprintln(stderr, "received shutdown signal, draining active connections...")
		drainCtx, cancelDrain := context.WithTimeout(context.Background(), cfg.DrainGracePeriod+time.Second)
		defer cancelDrain()
		drainErr := srv.Drain(drainCtx)

		shutdownCtx, cancelShutdown := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancelShutdown()
		_ = httpServer.Shutdown(shutdownCtx)
		if acmeServer != nil {
			_ = acmeServer.Shutdown(shutdownCtx)
		}
		if adminServer != nil {
			_ = adminServer.Shutdown(shutdownCtx)
		}
		return drainErr
	}
}
