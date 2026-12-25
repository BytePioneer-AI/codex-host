package relay

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

const (
	// DefaultR2ManifestURL is the primary ~400-byte latest release manifest hosted on Cloudflare R2.
	DefaultR2ManifestURL = "https://dl.chost.dev/relay-v2/latest.json"
	// DefaultGitHubManifestURL is the fallback release manifest hosted on GitHub Releases.
	DefaultGitHubManifestURL = "https://github.com/BytePioneer-AI/codex-host/releases/latest/download/release-manifest.json"
	// DefaultSelfUpdateServiceName is the systemd unit name managed by install.sh.
	DefaultSelfUpdateServiceName = "codexhost-relay-v2"

	defaultR2BaseURL     = "https://dl.chost.dev/relay-v2"
	defaultGitHubBaseURL = "https://github.com/BytePioneer-AI/codex-host/releases"

	defaultMinBinaryBytes    int64 = 1024 * 1024       // 1 MiB
	defaultMaxBinaryBytes    int64 = 128 * 1024 * 1024 // 128 MiB
	maxManifestBytes         int64 = 1024 * 1024       // 1 MiB
	defaultVerifyDelay             = 4 * time.Second
	defaultHTTPTimeout             = 2 * time.Minute
	defaultVersionTimeout          = 10 * time.Second
	remoteSelfUpdateCooldown       = 30 * time.Second
)

// DefaultSelfUpdateAllowedHosts restricts manifest and binary downloads (including redirects)
// strictly to official distribution hosts.
var DefaultSelfUpdateAllowedHosts = []string{
	"dl.chost.dev",
	"github.com",
	"objects.githubusercontent.com",
	"release-assets.githubusercontent.com",
}

// ReleaseManifest mirrors the JSON schema written to relay-v2/latest.json and release-manifest.json.
type ReleaseManifest struct {
	SchemaVersion int                    `json:"schemaVersion"`
	TagName       string                 `json:"tagName"`
	Version       string                 `json:"version"`
	Assets        []ReleaseManifestAsset `json:"assets"`
}

// ReleaseManifestAsset describes one platform binary entry in a ReleaseManifest.
type ReleaseManifestAsset struct {
	Name   string `json:"name"`
	Size   int64  `json:"size"`
	SHA256 string `json:"sha256"`
	URL    string `json:"url,omitempty"`
}

// SelfUpdateOptions configures a self-update run. Zero values use safe production defaults.
type SelfUpdateOptions struct {
	CurrentVersion string
	CheckOnly      bool
	NoRestart      bool
	ApplyDetached  bool
	ManifestURL    string
	ServiceName    string
	BinaryPath     string
	GOOS           string
	GOARCH         string
	Stdout         io.Writer
	Stderr         io.Writer

	// Optional overrides for deterministic testing.
	HTTPClient           *http.Client
	AllowedHosts         []string
	AllowInsecureHTTP    bool
	MinBinaryBytes       int64
	MaxBinaryBytes       int64
	VerifyDelay          time.Duration
	IsContainer          func() bool
	IsSystemdActive      func() bool
	RunSystemctl         func(ctx context.Context, args ...string) error
	RunSystemctlOutput   func(ctx context.Context, args ...string) (string, error)
	RunSystemdRun        func(ctx context.Context, args ...string) error
	VerifyBinaryVersion  func(ctx context.Context, binPath string) (string, error)
	FallbackManifestURLs []string
}

// SelfUpdateResult summarizes the outcome of RunSelfUpdate.
type SelfUpdateResult struct {
	Skipped        bool
	SkipReason     string
	Updated        bool
	UpdateAvail    bool
	Detached       bool
	CurrentVersion string
	LatestVersion  string
	ManifestSource string
	DownloadURL    string
	RolledBack     bool
}

type semVer struct {
	major int
	minor int
	patch int
	pre   []string
}

// ParseSemVer parses a SemVer 2.0.0 string (optional leading "v", ignoring "+build" metadata).
func ParseSemVer(raw string) (semVer, error) {
	s := strings.TrimSpace(raw)
	s = strings.TrimPrefix(s, "v")
	if idx := strings.IndexByte(s, '+'); idx >= 0 {
		s = s[:idx]
	}
	if s == "" {
		return semVer{}, fmt.Errorf("empty version string")
	}

	core := s
	var preParts []string
	if idx := strings.IndexByte(s, '-'); idx >= 0 {
		core = s[:idx]
		preStr := s[idx+1:]
		if preStr == "" {
			return semVer{}, fmt.Errorf("invalid semver %q: empty prerelease", raw)
		}
		preParts = strings.Split(preStr, ".")
		for _, p := range preParts {
			if p == "" {
				return semVer{}, fmt.Errorf("invalid semver %q: empty prerelease identifier", raw)
			}
		}
	}

	parts := strings.Split(core, ".")
	if len(parts) != 3 {
		return semVer{}, fmt.Errorf("invalid semver %q: expected MAJOR.MINOR.PATCH", raw)
	}

	nums := make([]int, 3)
	for i, part := range parts {
		if part == "" || (len(part) > 1 && part[0] == '0') {
			return semVer{}, fmt.Errorf("invalid semver %q: invalid numeric segment %q", raw, part)
		}
		for j := 0; j < len(part); j++ {
			if part[j] < '0' || part[j] > '9' {
				return semVer{}, fmt.Errorf("invalid semver %q: non-digit in %q", raw, part)
			}
		}
		n, err := strconv.Atoi(part)
		if err != nil || n < 0 {
			return semVer{}, fmt.Errorf("invalid semver %q: %w", raw, err)
		}
		nums[i] = n
	}

	return semVer{
		major: nums[0],
		minor: nums[1],
		patch: nums[2],
		pre:   preParts,
	}, nil
}

// CompareSemVer compares two SemVer 2.0.0 strings while ignoring "+build" metadata.
// Returns -1 if a < b, 0 if a == b, and 1 if a > b.
func CompareSemVer(a, b string) (int, error) {
	va, err := ParseSemVer(a)
	if err != nil {
		return 0, fmt.Errorf("parse left version: %w", err)
	}
	vb, err := ParseSemVer(b)
	if err != nil {
		return 0, fmt.Errorf("parse right version: %w", err)
	}

	if va.major != vb.major {
		return compareInt(va.major, vb.major), nil
	}
	if va.minor != vb.minor {
		return compareInt(va.minor, vb.minor), nil
	}
	if va.patch != vb.patch {
		return compareInt(va.patch, vb.patch), nil
	}

	if len(va.pre) == 0 && len(vb.pre) == 0 {
		return 0, nil
	}
	if len(va.pre) == 0 {
		return 1, nil
	}
	if len(vb.pre) == 0 {
		return -1, nil
	}

	limit := len(va.pre)
	if len(vb.pre) < limit {
		limit = len(vb.pre)
	}
	for i := 0; i < limit; i++ {
		if va.pre[i] == vb.pre[i] {
			continue
		}
		aNum, aIsNum := parseStrictUint(va.pre[i])
		bNum, bIsNum := parseStrictUint(vb.pre[i])
		switch {
		case aIsNum && bIsNum:
			return compareInt(aNum, bNum), nil
		case aIsNum:
			return -1, nil
		case bIsNum:
			return 1, nil
		case va.pre[i] < vb.pre[i]:
			return -1, nil
		default:
			return 1, nil
		}
	}
	return compareInt(len(va.pre), len(vb.pre)), nil
}

func compareInt(a, b int) int {
	if a < b {
		return -1
	}
	if a > b {
		return 1
	}
	return 0
}

func parseStrictUint(s string) (int, bool) {
	if s == "" {
		return 0, false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return 0, false
		}
	}
	n, err := strconv.Atoi(s)
	if err != nil {
		return 0, false
	}
	return n, true
}

// ValidateDownloadURL enforces HTTPS and an explicit host allowlist.
func ValidateDownloadURL(rawURL string, allowedHosts []string, allowInsecureHTTP bool) (*url.URL, error) {
	parsed, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return nil, fmt.Errorf("invalid URL %q: %w", rawURL, err)
	}
	if parsed.Scheme != "https" && !(allowInsecureHTTP && parsed.Scheme == "http") {
		return nil, fmt.Errorf("refusing non-HTTPS URL %q", rawURL)
	}
	host := strings.ToLower(strings.TrimSpace(parsed.Hostname()))
	if host == "" {
		return nil, fmt.Errorf("missing host in URL %q", rawURL)
	}
	if len(allowedHosts) == 0 {
		allowedHosts = DefaultSelfUpdateAllowedHosts
	}
	for _, allowed := range allowedHosts {
		if strings.EqualFold(host, strings.TrimSpace(allowed)) {
			return parsed, nil
		}
	}
	return nil, fmt.Errorf("host %q is not in the self-update allowlist", host)
}

// DetectContainerEnvironment reports whether the current process appears to run inside a container.
func DetectContainerEnvironment() bool {
	if strings.TrimSpace(os.Getenv("container")) != "" {
		return true
	}
	for _, marker := range []string{"/.dockerenv", "/.containerenv"} {
		if _, err := os.Stat(marker); err == nil {
			return true
		}
	}
	data, err := os.ReadFile("/proc/1/cgroup")
	if err == nil {
		lower := strings.ToLower(string(data))
		for _, token := range []string{"docker", "kubepods", "containerd", "podman", "lxc"} {
			if strings.Contains(lower, token) {
				return true
			}
		}
	}
	return false
}

// DetectSystemdActive reports whether systemd is running as PID 1 and systemctl is installed.
func DetectSystemdActive() bool {
	if _, err := os.Stat("/run/systemd/system"); err != nil {
		return false
	}
	_, err := exec.LookPath("systemctl")
	return err == nil
}

// RunSelfUpdate checks for a newer official codexhost-relay-v2 release and atomically updates
// the installed binary with SHA-256 + --version verification and automatic rollback on failure.
func RunSelfUpdate(ctx context.Context, opts SelfUpdateOptions) (SelfUpdateResult, error) {
	stdout := opts.Stdout
	if stdout == nil {
		stdout = io.Discard
	}
	stderr := opts.Stderr
	if stderr == nil {
		stderr = io.Discard
	}

	currentVer := strings.TrimSpace(opts.CurrentVersion)
	if currentVer == "" {
		currentVer = Version
	}
	res := SelfUpdateResult{CurrentVersion: currentVer}

	if opts.ApplyDetached && opts.CheckOnly {
		return res, errors.New("--apply-detached cannot be used with --check-only")
	}

	isContainer := opts.IsContainer
	if isContainer == nil {
		isContainer = DetectContainerEnvironment
	}
	if isContainer() {
		res.Skipped = true
		res.SkipReason = "container"
		fmt.Fprintln(stdout, "self-update skipped: running inside a container")
		return res, nil
	}

	isSystemd := opts.IsSystemdActive
	if isSystemd == nil {
		isSystemd = DetectSystemdActive
	}
	if !opts.CheckOnly && !opts.NoRestart && !isSystemd() {
		res.Skipped = true
		res.SkipReason = "non-systemd"
		fmt.Fprintln(stdout, "self-update skipped: systemd is not active on this host")
		return res, nil
	}

	if opts.ApplyDetached {
		binPath, err := resolveTargetBinaryPath(opts.BinaryPath)
		if err != nil {
			return res, err
		}
		cleanService := cleanServiceUnitName(opts.ServiceName)
		unitName := cleanService + "-self-update"
		runSystemdRun := opts.RunSystemdRun
		if runSystemdRun == nil {
			runSystemdRun = defaultRunSystemdRun
		}
		args := []string{
			"--no-block",
			"--collect",
			"--unit=" + unitName,
			"--description=CodexHost Relay v2 Self-Update",
			binPath,
			"self-update",
			"--service-name",
			cleanService,
		}
		if opts.NoRestart {
			args = append(args, "--no-restart")
		}
		if manifestURL := strings.TrimSpace(opts.ManifestURL); manifestURL != "" {
			args = append(args, "--manifest-url", manifestURL)
		}
		if err := runSystemdRun(ctx, args...); err != nil {
			return res, fmt.Errorf("launch detached self-update unit %s: %w", unitName, err)
		}
		res.Detached = true
		fmt.Fprintf(stdout, "scheduled detached self-update unit %s\n", unitName)
		return res, nil
	}

	goos := opts.GOOS
	if goos == "" {
		goos = runtime.GOOS
	}
	goarch := opts.GOARCH
	if goarch == "" {
		goarch = runtime.GOARCH
	}
	assetName, err := expectedAssetName(goos, goarch)
	if err != nil {
		return res, err
	}

	explicitBinaryPath := strings.TrimSpace(opts.BinaryPath) != ""
	var binPath string
	if !opts.CheckOnly || explicitBinaryPath {
		binPath, err = resolveTargetBinaryPath(opts.BinaryPath)
		if err != nil {
			return res, err
		}
	}

	if !opts.CheckOnly {
		unlock, err := acquireSelfUpdateLock(binPath + ".update.lock")
		if err != nil {
			return res, err
		}
		defer unlock()
	}

	verifyVersion := opts.VerifyBinaryVersion
	if verifyVersion == nil {
		verifyVersion = defaultVerifyBinaryVersion
	}

	if strings.TrimSpace(opts.CurrentVersion) == "" && explicitBinaryPath {
		targetVer, err := verifyVersion(ctx, binPath)
		if err != nil {
			return res, fmt.Errorf("read target binary version from %s: %w", binPath, err)
		}
		currentVer = strings.TrimSpace(targetVer)
		res.CurrentVersion = currentVer
	}

	allowedHosts := opts.AllowedHosts
	if len(allowedHosts) == 0 {
		allowedHosts = DefaultSelfUpdateAllowedHosts
	}
	httpClient := newRestrictedHTTPClient(opts.HTTPClient, allowedHosts, opts.AllowInsecureHTTP)

	manifestURLs := resolveManifestURLs(opts.ManifestURL, opts.FallbackManifestURLs)
	manifest, manifestSource, err := fetchFirstValidManifest(ctx, httpClient, manifestURLs, allowedHosts, opts.AllowInsecureHTTP)
	if err != nil {
		return res, fmt.Errorf("fetch release manifest: %w", err)
	}

	remoteVer := strings.TrimPrefix(strings.TrimSpace(manifest.Version), "v")
	if remoteVer == "" {
		remoteVer = strings.TrimPrefix(strings.TrimSpace(manifest.TagName), "v")
	}
	res.LatestVersion = remoteVer
	res.ManifestSource = manifestSource

	cmp, err := CompareSemVer(remoteVer, currentVer)
	if err != nil {
		return res, fmt.Errorf("compare versions (%q vs %q): %w", remoteVer, currentVer, err)
	}
	if cmp <= 0 {
		fmt.Fprintf(stdout, "codexhost-relay-v2 %s is up to date (latest: %s)\n", currentVer, remoteVer)
		return res, nil
	}

	res.UpdateAvail = true
	if opts.CheckOnly {
		fmt.Fprintf(stdout, "update available: %s -> %s (%s)\n", currentVer, remoteVer, manifestSource)
		return res, nil
	}

	asset, ok := findManifestAsset(manifest, assetName)
	if !ok {
		return res, fmt.Errorf("manifest %s does not contain asset %q", remoteVer, assetName)
	}
	expectedSHA := strings.ToLower(strings.TrimSpace(asset.SHA256))
	if !isValidSHA256Hex(expectedSHA) {
		return res, fmt.Errorf("manifest asset %q has missing or invalid sha256", assetName)
	}

	minBytes := opts.MinBinaryBytes
	if minBytes <= 0 {
		minBytes = defaultMinBinaryBytes
	}
	maxBytes := opts.MaxBinaryBytes
	if maxBytes <= 0 {
		maxBytes = defaultMaxBinaryBytes
	}
	if asset.Size > 0 && (asset.Size < minBytes || asset.Size > maxBytes) {
		return res, fmt.Errorf("manifest asset %q size %d is outside allowed bounds [%d, %d]", assetName, asset.Size, minBytes, maxBytes)
	}

	downloadURLs, err := buildAssetDownloadURLs(manifest, asset, manifestSource, allowedHosts, opts.AllowInsecureHTTP)
	if err != nil {
		return res, err
	}

	tmpPath, usedURL, err := downloadAndVerifyBinary(ctx, httpClient, downloadURLs, binPath, expectedSHA, asset.Size, minBytes, maxBytes, allowedHosts, opts.AllowInsecureHTTP)
	if err != nil {
		return res, err
	}
	defer func() {
		if tmpPath != "" {
			_ = os.Remove(tmpPath)
		}
	}()
	res.DownloadURL = usedURL

	reportedVer, err := verifyVersion(ctx, tmpPath)
	if err != nil {
		return res, fmt.Errorf("downloaded binary --version self-check failed: %w", err)
	}
	verCmp, err := CompareSemVer(reportedVer, remoteVer)
	if err != nil || verCmp != 0 {
		return res, fmt.Errorf("downloaded binary reported version %q, expected %q", reportedVer, remoteVer)
	}

	bakPath := binPath + ".bak"
	if err := copyFileAtomic(binPath, bakPath, 0o755); err != nil {
		return res, fmt.Errorf("backup existing binary to %s: %w", bakPath, err)
	}

	if err := os.Rename(tmpPath, binPath); err != nil {
		_ = os.Remove(bakPath)
		return res, fmt.Errorf("replace binary %s: %w", binPath, err)
	}
	tmpPath = "" // moved into place; do not remove in defer

	if opts.NoRestart {
		res.Updated = true
		fmt.Fprintf(stdout, "updated codexhost-relay-v2 %s -> %s (restart skipped)\n", currentVer, remoteVer)
		return res, nil
	}

	serviceName := normalizeServiceUnitName(opts.ServiceName)
	runSystemctl := opts.RunSystemctl
	runSystemctlOutput := opts.RunSystemctlOutput
	if runSystemctl == nil {
		runSystemctl = defaultRunSystemctl
		if runSystemctlOutput == nil {
			runSystemctlOutput = defaultRunSystemctlOutput
		}
	}
	verifyDelay := opts.VerifyDelay
	if verifyDelay <= 0 {
		verifyDelay = defaultVerifyDelay
	}

	beforeRestarts, hasBeforeRestarts := readServiceRestartCount(ctx, runSystemctlOutput, serviceName)
	restartErr := runSystemctl(ctx, "restart", serviceName)
	activeErr := error(nil)
	if restartErr == nil {
		activeErr = waitAndCheckServiceActive(
			ctx,
			verifyDelay,
			runSystemctl,
			runSystemctlOutput,
			serviceName,
			beforeRestarts,
			hasBeforeRestarts,
		)
	}

	if restartErr != nil || activeErr != nil {
		cause := restartErr
		if cause == nil {
			cause = activeErr
		}
		fmt.Fprintf(stderr, "new binary failed health check (%v); rolling back to %s\n", cause, bakPath)
		if rbErr := rollbackBinary(ctx, binPath, bakPath, serviceName, runSystemctl); rbErr != nil {
			return res, fmt.Errorf("service restart failed (%v) and rollback failed (%w)", cause, rbErr)
		}
		res.RolledBack = true
		return res, fmt.Errorf("service restart failed (%w); rolled back to previous version %s", cause, currentVer)
	}

	res.Updated = true
	fmt.Fprintf(stdout, "updated codexhost-relay-v2 %s -> %s and restarted %s\n", currentVer, remoteVer, serviceName)
	return res, nil
}

func expectedAssetName(goos, goarch string) (string, error) {
	if goos != "linux" {
		return "", fmt.Errorf("self-update is only supported on linux (current OS: %s)", goos)
	}
	switch goarch {
	case "amd64", "arm64":
		return fmt.Sprintf("codexhost-relay-v2-%s-%s", goos, goarch), nil
	default:
		return "", fmt.Errorf("unsupported CPU architecture for self-update: %s", goarch)
	}
}

func resolveManifestURLs(primary string, fallbacks []string) []string {
	trimmed := strings.TrimSpace(primary)
	if trimmed != "" {
		urls := []string{trimmed}
		for _, fb := range fallbacks {
			if f := strings.TrimSpace(fb); f != "" {
				urls = append(urls, f)
			}
		}
		return urls
	}
	if len(fallbacks) > 0 {
		return append([]string{DefaultR2ManifestURL}, fallbacks...)
	}
	return []string{DefaultR2ManifestURL, DefaultGitHubManifestURL}
}

func newRestrictedHTTPClient(base *http.Client, allowedHosts []string, allowInsecureHTTP bool) *http.Client {
	var cloned http.Client
	if base != nil {
		cloned = *base
	} else {
		cloned = http.Client{Timeout: defaultHTTPTimeout}
	}
	cloned.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		if len(via) >= 5 {
			return errors.New("stopped after 5 redirects")
		}
		if _, err := ValidateDownloadURL(req.URL.String(), allowedHosts, allowInsecureHTTP); err != nil {
			return fmt.Errorf("redirect blocked: %w", err)
		}
		return nil
	}
	return &cloned
}

func fetchFirstValidManifest(
	ctx context.Context,
	client *http.Client,
	urls []string,
	allowedHosts []string,
	allowInsecureHTTP bool,
) (ReleaseManifest, string, error) {
	var errs []error
	for _, rawURL := range urls {
		if _, err := ValidateDownloadURL(rawURL, allowedHosts, allowInsecureHTTP); err != nil {
			errs = append(errs, fmt.Errorf("%s: %w", rawURL, err))
			continue
		}
		manifest, err := fetchManifest(ctx, client, rawURL)
		if err != nil {
			errs = append(errs, fmt.Errorf("%s: %w", rawURL, err))
			continue
		}
		return manifest, rawURL, nil
	}
	return ReleaseManifest{}, "", errors.Join(errs...)
}

func fetchManifest(ctx context.Context, client *http.Client, rawURL string) (ReleaseManifest, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return ReleaseManifest{}, err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "codexhost-relay-v2/"+Version)

	resp, err := client.Do(req)
	if err != nil {
		return ReleaseManifest{}, err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return ReleaseManifest{}, fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxManifestBytes+1))
	if err != nil {
		return ReleaseManifest{}, err
	}
	if int64(len(body)) > maxManifestBytes {
		return ReleaseManifest{}, fmt.Errorf("manifest exceeds %d bytes", maxManifestBytes)
	}

	var manifest ReleaseManifest
	if err := json.Unmarshal(body, &manifest); err != nil {
		return ReleaseManifest{}, fmt.Errorf("decode manifest JSON: %w", err)
	}
	ver := strings.TrimPrefix(strings.TrimSpace(manifest.Version), "v")
	if ver == "" {
		ver = strings.TrimPrefix(strings.TrimSpace(manifest.TagName), "v")
	}
	if _, err := ParseSemVer(ver); err != nil {
		return ReleaseManifest{}, fmt.Errorf("invalid manifest version %q: %w", ver, err)
	}
	manifest.Version = ver
	if strings.TrimSpace(manifest.TagName) == "" {
		manifest.TagName = "v" + ver
	}
	return manifest, nil
}

func findManifestAsset(manifest ReleaseManifest, name string) (ReleaseManifestAsset, bool) {
	for _, asset := range manifest.Assets {
		if asset.Name == name {
			return asset, true
		}
	}
	return ReleaseManifestAsset{}, false
}

func isValidSHA256Hex(s string) bool {
	if len(s) != 64 {
		return false
	}
	_, err := hex.DecodeString(s)
	return err == nil
}

func buildAssetDownloadURLs(
	manifest ReleaseManifest,
	asset ReleaseManifestAsset,
	manifestSource string,
	allowedHosts []string,
	allowInsecureHTTP bool,
) ([]string, error) {
	tag := strings.TrimSpace(manifest.TagName)
	if tag == "" {
		tag = "v" + strings.TrimPrefix(strings.TrimSpace(manifest.Version), "v")
	}
	if strings.Contains(tag, "/") || strings.Contains(tag, "..") {
		return nil, fmt.Errorf("invalid release tag %q", tag)
	}

	var candidates []string
	if strings.TrimSpace(asset.URL) != "" {
		candidates = append(candidates, strings.TrimSpace(asset.URL))
	} else {
		parsedSrc, err := url.Parse(manifestSource)
		if err == nil {
			host := strings.ToLower(parsedSrc.Hostname())
			switch host {
			case "dl.chost.dev":
				candidates = append(
					candidates,
					fmt.Sprintf("%s/%s/%s", defaultR2BaseURL, tag, asset.Name),
					fmt.Sprintf("%s/download/%s/%s", defaultGitHubBaseURL, tag, asset.Name),
				)
			case "github.com":
				candidates = append(
					candidates,
					fmt.Sprintf("%s/download/%s/%s", defaultGitHubBaseURL, tag, asset.Name),
					fmt.Sprintf("%s/%s/%s", defaultR2BaseURL, tag, asset.Name),
				)
			default:
				dir := path.Dir(parsedSrc.Path)
				if dir == "." || dir == "/" {
					dir = ""
				}
				derived := *parsedSrc
				derived.Path = path.Join("/", dir, tag, asset.Name)
				derived.RawQuery = ""
				derived.Fragment = ""
				candidates = append(candidates, derived.String())
			}
		}
	}

	if len(candidates) == 0 {
		return nil, fmt.Errorf("no download URL candidates resolved for %s", asset.Name)
	}

	var valid []string
	var firstErr error
	for _, raw := range candidates {
		if _, err := ValidateDownloadURL(raw, allowedHosts, allowInsecureHTTP); err != nil {
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		valid = append(valid, raw)
	}
	if len(valid) == 0 {
		return nil, fmt.Errorf("no allowed download URLs: %w", firstErr)
	}
	return valid, nil
}

func downloadAndVerifyBinary(
	ctx context.Context,
	client *http.Client,
	urls []string,
	binPath string,
	expectedSHA string,
	expectedSize int64,
	minBytes int64,
	maxBytes int64,
	allowedHosts []string,
	allowInsecureHTTP bool,
) (string, string, error) {
	dir := filepath.Dir(binPath)
	var errs []error

	for _, rawURL := range urls {
		if _, err := ValidateDownloadURL(rawURL, allowedHosts, allowInsecureHTTP); err != nil {
			errs = append(errs, err)
			continue
		}
		tmpPath, err := downloadSingleBinary(ctx, client, rawURL, dir, expectedSHA, expectedSize, minBytes, maxBytes)
		if err != nil {
			errs = append(errs, fmt.Errorf("%s: %w", rawURL, err))
			continue
		}
		return tmpPath, rawURL, nil
	}
	return "", "", fmt.Errorf("download binary failed: %w", errors.Join(errs...))
}

func downloadSingleBinary(
	ctx context.Context,
	client *http.Client,
	rawURL string,
	dir string,
	expectedSHA string,
	expectedSize int64,
	minBytes int64,
	maxBytes int64,
) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("User-Agent", "codexhost-relay-v2/"+Version)

	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("HTTP %d", resp.StatusCode)
	}

	tmpFile, err := os.CreateTemp(dir, ".codexhost-relay-v2.update.*")
	if err != nil {
		return "", fmt.Errorf("create temp file in %s: %w", dir, err)
	}
	tmpPath := tmpFile.Name()
	cleanup := func() {
		_ = tmpFile.Close()
		_ = os.Remove(tmpPath)
	}

	hasher := sha256.New()
	written, err := io.Copy(io.MultiWriter(tmpFile, hasher), io.LimitReader(resp.Body, maxBytes+1))
	if err != nil {
		cleanup()
		return "", fmt.Errorf("stream download: %w", err)
	}
	if written > maxBytes {
		cleanup()
		return "", fmt.Errorf("downloaded file exceeds maximum size (%d bytes)", maxBytes)
	}
	if written < minBytes {
		cleanup()
		return "", fmt.Errorf("downloaded file too small (%d bytes, minimum %d)", written, minBytes)
	}
	if expectedSize > 0 && written != expectedSize {
		cleanup()
		return "", fmt.Errorf("size mismatch: got %d bytes, manifest expected %d", written, expectedSize)
	}

	actualSHA := hex.EncodeToString(hasher.Sum(nil))
	if actualSHA != expectedSHA {
		cleanup()
		return "", fmt.Errorf("sha256 mismatch: got %s, expected %s", actualSHA, expectedSHA)
	}

	if err := tmpFile.Sync(); err != nil {
		cleanup()
		return "", fmt.Errorf("sync temp binary: %w", err)
	}
	if err := tmpFile.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return "", fmt.Errorf("close temp binary: %w", err)
	}
	if err := os.Chmod(tmpPath, 0o755); err != nil {
		_ = os.Remove(tmpPath)
		return "", fmt.Errorf("chmod temp binary: %w", err)
	}
	return tmpPath, nil
}

func resolveTargetBinaryPath(override string) (string, error) {
	target := strings.TrimSpace(override)
	if target == "" {
		exe, err := os.Executable()
		if err != nil {
			return "", fmt.Errorf("resolve current executable path: %w", err)
		}
		target = exe
	}
	resolved, err := filepath.EvalSymlinks(target)
	if err == nil {
		target = resolved
	}
	if !filepath.IsAbs(target) {
		abs, err := filepath.Abs(target)
		if err != nil {
			return "", fmt.Errorf("resolve absolute binary path: %w", err)
		}
		target = abs
	}
	return target, nil
}

func defaultVerifyBinaryVersion(ctx context.Context, binPath string) (string, error) {
	runCtx, cancel := context.WithTimeout(ctx, defaultVersionTimeout)
	defer cancel()
	cmd := exec.CommandContext(runCtx, binPath, "--version")
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return "", fmt.Errorf("execute %s --version: %w (%s)", binPath, err, strings.TrimSpace(stderr.String()))
	}
	return strings.TrimSpace(stdout.String()), nil
}

func copyFileAtomic(src, dst string, mode os.FileMode) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()

	tmp, err := os.CreateTemp(filepath.Dir(dst), ".codexhost-relay-v2.bak.*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := func() {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
	}

	if _, err := io.Copy(tmp, in); err != nil {
		cleanup()
		return err
	}
	if err := tmp.Sync(); err != nil {
		cleanup()
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	if err := os.Chmod(tmpPath, mode); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	if err := os.Rename(tmpPath, dst); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return nil
}

func cleanServiceUnitName(name string) string {
	trimmed := strings.TrimSpace(name)
	trimmed = strings.TrimSuffix(trimmed, ".service")
	if trimmed == "" {
		return DefaultSelfUpdateServiceName
	}
	return trimmed
}

func normalizeServiceUnitName(name string) string {
	return cleanServiceUnitName(name) + ".service"
}

func defaultRunSystemdRun(ctx context.Context, args ...string) error {
	cmd := exec.CommandContext(ctx, "systemd-run", args...)
	var out bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &out
	if err := cmd.Run(); err != nil {
		detail := strings.TrimSpace(out.String())
		if detail != "" {
			return fmt.Errorf("systemd-run %s: %w (%s)", strings.Join(args, " "), err, detail)
		}
		return fmt.Errorf("systemd-run %s: %w", strings.Join(args, " "), err)
	}
	return nil
}

func defaultTriggerRemoteSelfUpdate(ctx context.Context, exePath, serviceName string) error {
	cleanService := cleanServiceUnitName(serviceName)
	cmd := exec.CommandContext(
		ctx,
		"sudo",
		"-n",
		exePath,
		"self-update",
		"--service-name",
		cleanService,
		"--apply-detached",
	)
	var out bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &out
	if err := cmd.Run(); err != nil {
		detail := strings.TrimSpace(out.String())
		if detail != "" {
			return fmt.Errorf("sudo self-update: %w (%s)", err, detail)
		}
		return fmt.Errorf("sudo self-update: %w", err)
	}
	return nil
}

func (s *Server) canRemoteSelfUpdate() bool {
	return s.cfg.RemoteSelfUpdate && s.accessKeyRequired
}

func (s *Server) currentTime() time.Time {
	if s.cfg.Now != nil {
		return s.cfg.Now()
	}
	return time.Now()
}

func parseBearerToken(header string) (string, bool) {
	parts := strings.SplitN(strings.TrimSpace(header), " ", 2)
	if len(parts) != 2 || !strings.EqualFold(parts[0], "bearer") {
		return "", false
	}
	token := strings.TrimSpace(parts[1])
	if token == "" {
		return "", false
	}
	return token, true
}

func writeSelfUpdateJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func (s *Server) handleRemoteSelfUpdate(w http.ResponseWriter, r *http.Request) {
	if !s.canRemoteSelfUpdate() {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Access-Control-Allow-Methods", "POST, OPTIONS")
	w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type")
	w.Header().Set("Cache-Control", "no-store")
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", "POST, OPTIONS")
		writeSelfUpdateJSON(w, http.StatusMethodNotAllowed, map[string]string{
			"error": "method not allowed",
		})
		return
	}

	token, ok := parseBearerToken(r.Header.Get("Authorization"))
	if !ok || !ConstantTimeAccessKeyMatch(token, s.accessKey) {
		writeSelfUpdateJSON(w, http.StatusUnauthorized, map[string]string{
			"error": "unauthorized",
		})
		return
	}

	now := s.currentTime()
	s.selfUpdateMu.Lock()
	if s.selfUpdateInFlight || (!s.selfUpdateTriggeredAt.IsZero() && now.Sub(s.selfUpdateTriggeredAt) < remoteSelfUpdateCooldown) {
		s.selfUpdateMu.Unlock()
		writeSelfUpdateJSON(w, http.StatusConflict, map[string]string{
			"error": "update already in progress",
		})
		return
	}
	s.selfUpdateInFlight = true
	s.selfUpdateMu.Unlock()

	triggered := false
	defer func() {
		s.selfUpdateMu.Lock()
		s.selfUpdateInFlight = false
		if triggered {
			s.selfUpdateTriggeredAt = s.currentTime()
		}
		s.selfUpdateMu.Unlock()
	}()

	checkFn := s.cfg.RemoteSelfUpdateCheck
	if checkFn == nil {
		checkFn = func(ctx context.Context) (SelfUpdateResult, error) {
			return RunSelfUpdate(ctx, SelfUpdateOptions{CheckOnly: true})
		}
	}
	res, err := checkFn(r.Context())
	if err != nil {
		writeSelfUpdateJSON(w, http.StatusInternalServerError, map[string]string{
			"error": fmt.Sprintf("check for updates failed: %v", err),
		})
		return
	}
	if res.Skipped {
		writeSelfUpdateJSON(w, http.StatusInternalServerError, map[string]string{
			"error": fmt.Sprintf("self-update unavailable: %s", res.SkipReason),
		})
		return
	}

	currentVer := strings.TrimPrefix(strings.TrimSpace(res.CurrentVersion), "v")
	if currentVer == "" {
		currentVer = strings.TrimPrefix(strings.TrimSpace(Version), "v")
	}
	targetVer := strings.TrimPrefix(strings.TrimSpace(res.LatestVersion), "v")

	if !res.UpdateAvail {
		writeSelfUpdateJSON(w, http.StatusOK, RemoteSelfUpdateResponse{
			Status:         "up-to-date",
			CurrentVersion: currentVer,
			TargetVersion:  targetVer,
		})
		return
	}

	exePath, err := resolveTargetBinaryPath(s.cfg.RemoteSelfUpdateExePath)
	if err != nil {
		writeSelfUpdateJSON(w, http.StatusInternalServerError, map[string]string{
			"error": fmt.Sprintf("resolve relay binary path failed: %v", err),
		})
		return
	}
	serviceName := cleanServiceUnitName(s.cfg.RemoteSelfUpdateService)
	triggerFn := s.cfg.RemoteSelfUpdateTrigger
	if triggerFn == nil {
		triggerFn = defaultTriggerRemoteSelfUpdate
	}
	if err := triggerFn(r.Context(), exePath, serviceName); err != nil {
		writeSelfUpdateJSON(w, http.StatusInternalServerError, map[string]string{
			"error": fmt.Sprintf("start self-update failed: %v", err),
		})
		return
	}

	triggered = true
	writeSelfUpdateJSON(w, http.StatusOK, RemoteSelfUpdateResponse{
		Status:         "updating",
		CurrentVersion: currentVer,
		TargetVersion:  targetVer,
	})
}

func defaultRunSystemctl(ctx context.Context, args ...string) error {
	cmd := exec.CommandContext(ctx, "systemctl", args...)
	var out bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &out
	if err := cmd.Run(); err != nil {
		detail := strings.TrimSpace(out.String())
		if detail != "" {
			return fmt.Errorf("systemctl %s: %w (%s)", strings.Join(args, " "), err, detail)
		}
		return fmt.Errorf("systemctl %s: %w", strings.Join(args, " "), err)
	}
	return nil
}

func defaultRunSystemctlOutput(ctx context.Context, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, "systemctl", args...)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		detail := strings.TrimSpace(stderr.String())
		if detail == "" {
			detail = strings.TrimSpace(stdout.String())
		}
		if detail != "" {
			return "", fmt.Errorf("systemctl %s: %w (%s)", strings.Join(args, " "), err, detail)
		}
		return "", fmt.Errorf("systemctl %s: %w", strings.Join(args, " "), err)
	}
	return strings.TrimSpace(stdout.String()), nil
}

func readServiceRestartCount(
	ctx context.Context,
	runSystemctlOutput func(ctx context.Context, args ...string) (string, error),
	serviceName string,
) (int, bool) {
	if runSystemctlOutput == nil {
		return 0, false
	}
	out, err := runSystemctlOutput(ctx, "show", "-p", "NRestarts", "--value", serviceName)
	if err != nil {
		return 0, false
	}
	count, err := strconv.Atoi(strings.TrimSpace(out))
	if err != nil || count < 0 {
		return 0, false
	}
	return count, true
}

func waitAndCheckServiceActive(
	ctx context.Context,
	delay time.Duration,
	runSystemctl func(ctx context.Context, args ...string) error,
	runSystemctlOutput func(ctx context.Context, args ...string) (string, error),
	serviceName string,
	beforeRestarts int,
	hasBeforeRestarts bool,
) error {
	baselineRestarts, hasBaselineRestarts := readServiceRestartCount(ctx, runSystemctlOutput, serviceName)
	if hasBeforeRestarts && hasBaselineRestarts && baselineRestarts > beforeRestarts {
		return fmt.Errorf(
			"service %s restarted during restart (%d -> %d)",
			serviceName,
			beforeRestarts,
			baselineRestarts,
		)
	}
	refRestarts := beforeRestarts
	hasRefRestarts := hasBeforeRestarts
	if hasBaselineRestarts {
		refRestarts = baselineRestarts
		hasRefRestarts = true
	}

	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
	}
	if err := runSystemctl(ctx, "is-active", "--quiet", serviceName); err != nil {
		return err
	}
	if hasRefRestarts {
		if afterRestarts, ok := readServiceRestartCount(ctx, runSystemctlOutput, serviceName); ok && afterRestarts > refRestarts {
			return fmt.Errorf(
				"service %s restarted during verification window (NRestarts: %d -> %d)",
				serviceName,
				refRestarts,
				afterRestarts,
			)
		}
	}
	return nil
}

func rollbackBinary(
	ctx context.Context,
	binPath string,
	bakPath string,
	serviceName string,
	runSystemctl func(ctx context.Context, args ...string) error,
) error {
	if err := os.Rename(bakPath, binPath); err != nil {
		return fmt.Errorf("restore %s from %s: %w", binPath, bakPath, err)
	}
	if err := runSystemctl(ctx, "restart", serviceName); err != nil {
		return fmt.Errorf("restart %s after rollback: %w", serviceName, err)
	}
	return nil
}
