package relay

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	policySchemaVersion = 1
	idleLimiterTTL      = 5 * time.Minute
)

// ParseByteSize parses a human-readable non-negative byte size string.
// Supported suffixes (case-insensitive): B, KB, MB, GB, TB (decimal 1000^n)
// and KiB, MiB, GiB, TiB (binary 1024^n). Plain integers represent bytes; "0" means unlimited.
func ParseByteSize(raw string) (int64, error) {
	s := strings.TrimSpace(raw)
	if s == "" || s == "0" {
		return 0, nil
	}
	if strings.HasPrefix(s, "-") {
		return 0, fmt.Errorf("byte size %q must be non-negative", raw)
	}

	// Split numeric prefix from unit suffix.
	numEnd := 0
	dotSeen := false
	for numEnd < len(s) {
		ch := s[numEnd]
		if ch >= '0' && ch <= '9' {
			numEnd++
			continue
		}
		if ch == '.' && !dotSeen {
			dotSeen = true
			numEnd++
			continue
		}
		break
	}
	if numEnd == 0 || (numEnd == 1 && s[0] == '.') {
		return 0, fmt.Errorf("invalid byte size %q", raw)
	}

	numPart := s[:numEnd]
	unitPart := strings.ToLower(strings.TrimSpace(s[numEnd:]))

	var mult int64
	switch unitPart {
	case "", "b":
		mult = 1
	case "kb":
		mult = 1_000
	case "mb":
		mult = 1_000_000
	case "gb":
		mult = 1_000_000_000
	case "tb":
		mult = 1_000_000_000_000
	case "kib":
		mult = 1024
	case "mib":
		mult = 1024 * 1024
	case "gib":
		mult = 1024 * 1024 * 1024
	case "tib":
		mult = 1024 * 1024 * 1024 * 1024
	default:
		return 0, fmt.Errorf("unknown byte size unit %q in %q", s[numEnd:], raw)
	}

	if !dotSeen {
		val, err := strconv.ParseInt(numPart, 10, 64)
		if err != nil {
			return 0, fmt.Errorf("invalid byte size %q: %w", raw, err)
		}
		if val < 0 {
			return 0, fmt.Errorf("byte size %q must be non-negative", raw)
		}
		if val > 0 && val > math.MaxInt64/mult {
			return 0, fmt.Errorf("byte size %q overflows int64", raw)
		}
		return val * mult, nil
	}

	f, err := strconv.ParseFloat(numPart, 64)
	if err != nil || math.IsNaN(f) || math.IsInf(f, 0) || f < 0 {
		return 0, fmt.Errorf("invalid byte size %q", raw)
	}
	scaled := math.Round(f * float64(mult))
	if scaled > float64(math.MaxInt64) {
		return 0, fmt.Errorf("byte size %q overflows int64", raw)
	}
	return int64(scaled), nil
}

// ParseBandwidthRate parses a non-negative throughput rate into bytes per second.
// Supports bit rates (bps, Kbps, Mbps, Gbps, b/s, Kb/s, Mb/s, Gb/s), byte rates
// (B/s, KB/s, MB/s, GB/s, KiB/s, MiB/s, GiB/s, Bps, KBps, MBps, GBps), and plain
// ParseByteSize byte-per-second values (e.g. "500KB", "0").
func ParseBandwidthRate(raw string) (int64, error) {
	s := strings.TrimSpace(raw)
	if s == "" || s == "0" {
		return 0, nil
	}
	if strings.HasPrefix(s, "-") {
		return 0, fmt.Errorf("bandwidth rate %q must be non-negative", raw)
	}

	numEnd := 0
	dotSeen := false
	for numEnd < len(s) {
		ch := s[numEnd]
		if ch >= '0' && ch <= '9' {
			numEnd++
			continue
		}
		if ch == '.' && !dotSeen {
			dotSeen = true
			numEnd++
			continue
		}
		break
	}
	if numEnd == 0 || (numEnd == 1 && s[0] == '.') {
		return 0, fmt.Errorf("invalid bandwidth rate %q", raw)
	}

	numPart := s[:numEnd]
	unitRaw := strings.TrimSpace(s[numEnd:])
	if unitRaw == "" {
		return ParseByteSize(s)
	}

	// Distinguish byte-per-second suffixes (e.g. KB/s, MB/s, MiB/s, MBps) from
	// bit-per-second suffixes (e.g. Mbps, Kbps, Mb/s).
	isBits := false
	var mult float64
	switch unitRaw {
	case "bps", "b/s", "bit/s", "bits/s":
		isBits, mult = true, 1
	case "kbps", "Kbps", "kb/s", "Kb/s", "kbit/s", "Kbit/s":
		isBits, mult = true, 1_000
	case "mbps", "Mbps", "mb/s", "Mb/s", "mbit/s", "Mbit/s":
		isBits, mult = true, 1_000_000
	case "gbps", "Gbps", "gb/s", "Gb/s", "gbit/s", "Gbit/s":
		isBits, mult = true, 1_000_000_000
	case "Bps", "B/s":
		mult = 1
	case "KBps", "KB/s":
		mult = 1_000
	case "MBps", "MB/s":
		mult = 1_000_000
	case "GBps", "GB/s":
		mult = 1_000_000_000
	case "KiBps", "KiB/s":
		mult = 1024
	case "MiBps", "MiB/s":
		mult = 1024 * 1024
	case "GiBps", "GiB/s":
		mult = 1024 * 1024 * 1024
	default:
		// Also accept case-insensitive byte/s forms like "kb/s" if not matched above,
		// and fallback to ParseByteSize for plain byte sizes like "500KB" or "2MB".
		lower := strings.ToLower(unitRaw)
		if strings.HasSuffix(lower, "/s") {
			trimmedUnit := strings.TrimSuffix(unitRaw, unitRaw[len(unitRaw)-2:])
			return ParseByteSize(numPart + trimmedUnit)
		}
		return ParseByteSize(s)
	}

	f, err := strconv.ParseFloat(numPart, 64)
	if err != nil || math.IsNaN(f) || math.IsInf(f, 0) || f < 0 {
		return 0, fmt.Errorf("invalid bandwidth rate %q", raw)
	}
	if f == 0 {
		return 0, nil
	}
	bytesPerSec := f * mult
	if isBits {
		bytesPerSec /= 8
	}
	scaled := math.Round(bytesPerSec)
	if scaled < 1 {
		scaled = 1
	}
	if scaled > float64(math.MaxInt64) {
		return 0, fmt.Errorf("bandwidth rate %q overflows int64", raw)
	}
	return int64(scaled), nil
}

// DisabledHostEntry records when and why a hostId was disabled via the admin API.
type DisabledHostEntry struct {
	Reason     string `json:"reason,omitempty"`
	DisabledAt string `json:"disabledAt"`
}

type persistedPolicyFile struct {
	SchemaVersion          int                          `json:"schemaVersion"`
	UpdatedAt              string                       `json:"updatedAt,omitempty"`
	RateBytesPerSec        *int64                       `json:"rateBytesPerSec,omitempty"`
	DailyQuotaBytes        *int64                       `json:"dailyQuotaBytes,omitempty"`
	AccountDailyQuotaBytes *int64                       `json:"accountDailyQuotaBytes,omitempty"`
	MonthlyQuotaBytes      *int64                       `json:"monthlyQuotaBytes,omitempty"`
	BillingDay             *int                         `json:"billingDay,omitempty"`
	DisabledHosts          map[string]DisabledHostEntry `json:"disabledHosts,omitempty"`
}

type hostTokenBucket struct {
	mu       sync.Mutex
	tokens   float64
	lastTime time.Time
	lastRate int64
}

// PolicyManager enforces node/host traffic limits, per-host rate pacing, and host disable state.
// CLI flags provide defaults; overrides written via admin API are persisted in <data-dir>/admin-policy.json
// and take precedence across restarts.
type PolicyManager struct {
	dataDir string
	nowFn   func() time.Time

	defaultRate              int64
	defaultDailyQuota        int64
	defaultAccountDailyQuota int64
	defaultMonthlyQuota      int64
	defaultBillingDay        int

	rateAtomic              atomic.Int64
	dailyQuotaAtomic        atomic.Int64
	accountDailyQuotaAtomic atomic.Int64
	monthlyQuotaAtomic      atomic.Int64
	billingDayAtomic        atomic.Int64

	saveMu sync.Mutex

	mu                        sync.RWMutex
	overrideRate              *int64
	overrideDailyQuota        *int64
	overrideAccountDailyQuota *int64
	overrideMonthlyQuota      *int64
	overrideBillingDay        *int
	disabledHosts             map[string]DisabledHostEntry

	rlMu     sync.Mutex
	limiters map[string]*hostTokenBucket
}

// NewPolicyManager initializes a PolicyManager with CLI defaults and loads persisted overrides if present.
func NewPolicyManager(dataDir string, defaultRate, defaultDailyQuota, defaultMonthlyQuota int64, defaultBillingDay int, nowFn func() time.Time) (*PolicyManager, error) {
	return NewPolicyManagerWithAccountQuota(dataDir, defaultRate, defaultDailyQuota, 0, defaultMonthlyQuota, defaultBillingDay, nowFn)
}

// NewPolicyManagerWithAccountQuota initializes a PolicyManager including the per-account daily quota default.
func NewPolicyManagerWithAccountQuota(dataDir string, defaultRate, defaultDailyQuota, defaultAccountDailyQuota, defaultMonthlyQuota int64, defaultBillingDay int, nowFn func() time.Time) (*PolicyManager, error) {
	if defaultRate < 0 || defaultDailyQuota < 0 || defaultAccountDailyQuota < 0 || defaultMonthlyQuota < 0 {
		return nil, errors.New("policy limits must be non-negative")
	}
	if defaultBillingDay == 0 {
		defaultBillingDay = DefaultBillingDay
	}
	if err := ValidateBillingDay(defaultBillingDay); err != nil {
		return nil, err
	}
	if nowFn == nil {
		nowFn = time.Now
	}
	pm := &PolicyManager{
		dataDir:                  dataDir,
		nowFn:                    nowFn,
		defaultRate:              defaultRate,
		defaultDailyQuota:        defaultDailyQuota,
		defaultAccountDailyQuota: defaultAccountDailyQuota,
		defaultMonthlyQuota:      defaultMonthlyQuota,
		defaultBillingDay:        defaultBillingDay,
		disabledHosts:            make(map[string]DisabledHostEntry),
		limiters:                 make(map[string]*hostTokenBucket),
	}

	if dataDir != "" {
		if err := pm.loadFromDisk(); err != nil {
			return nil, err
		}
	}
	pm.syncAtomicsLocked()
	return pm, nil
}

func (p *PolicyManager) syncAtomicsLocked() {
	rate := p.defaultRate
	if p.overrideRate != nil {
		rate = *p.overrideRate
	}
	daily := p.defaultDailyQuota
	if p.overrideDailyQuota != nil {
		daily = *p.overrideDailyQuota
	}
	accountDaily := p.defaultAccountDailyQuota
	if p.overrideAccountDailyQuota != nil {
		accountDaily = *p.overrideAccountDailyQuota
	}
	monthly := p.defaultMonthlyQuota
	if p.overrideMonthlyQuota != nil {
		monthly = *p.overrideMonthlyQuota
	}
	billingDay := p.defaultBillingDay
	if p.overrideBillingDay != nil {
		billingDay = *p.overrideBillingDay
	}
	p.rateAtomic.Store(rate)
	p.dailyQuotaAtomic.Store(daily)
	p.accountDailyQuotaAtomic.Store(accountDaily)
	p.monthlyQuotaAtomic.Store(monthly)
	p.billingDayAtomic.Store(int64(billingDay))
}

// BillingDay returns the active UTC billing-cycle start day (1..28).
func (p *PolicyManager) BillingDay() int {
	return int(p.billingDayAtomic.Load())
}

// RateBytesPerSec returns the active per-host bidirectional rate limit in bytes/sec (0 = unlimited).
func (p *PolicyManager) RateBytesPerSec() int64 {
	return p.rateAtomic.Load()
}

// DailyQuotaBytes returns the active per-host UTC daily traffic cap in bytes (0 = unlimited).
func (p *PolicyManager) DailyQuotaBytes() int64 {
	return p.dailyQuotaAtomic.Load()
}

// AccountDailyQuotaBytes returns the active per-account UTC daily traffic cap in bytes (0 = unlimited).
func (p *PolicyManager) AccountDailyQuotaBytes() int64 {
	return p.accountDailyQuotaAtomic.Load()
}

// MonthlyQuotaBytes returns the active node-wide UTC monthly traffic cap in bytes (0 = unlimited).
func (p *PolicyManager) MonthlyQuotaBytes() int64 {
	return p.monthlyQuotaAtomic.Load()
}

// Snapshot returns the currently active traffic protection limits.
func (p *PolicyManager) Snapshot() PolicySnapshot {
	return PolicySnapshot{
		RateBytesPerSec:        p.RateBytesPerSec(),
		DailyQuotaBytes:        p.DailyQuotaBytes(),
		AccountDailyQuotaBytes: p.AccountDailyQuotaBytes(),
		MonthlyQuotaBytes:      p.MonthlyQuotaBytes(),
		BillingDay:             p.BillingDay(),
	}
}

// UpdateLimits applies and persists runtime policy overrides for any non-nil fields.
// A nil or 0 billingDay keeps the existing billing day.
func (p *PolicyManager) UpdateLimits(rate, dailyQuota, monthlyQuota *int64, billingDay *int) (PolicySnapshot, error) {
	return p.UpdateLimitsAndRun(rate, dailyQuota, monthlyQuota, billingDay, nil)
}

// UpdateLimitsAndRun persists candidate policy overrides to disk before publishing them in memory.
// If persistence fails, in-memory state remains untouched. When non-nil, onCommitted runs while
// policy commits are serialized so dependent components observe the exact commit order.
func (p *PolicyManager) UpdateLimitsAndRun(rate, dailyQuota, monthlyQuota *int64, billingDay *int, onCommitted func(PolicySnapshot)) (PolicySnapshot, error) {
	return p.UpdateLimitsWithAccountAndRun(rate, dailyQuota, nil, monthlyQuota, billingDay, onCommitted)
}

// UpdateLimitsWithAccountAndRun persists candidate policy overrides (including accountDailyQuota)
// to disk before publishing them in memory.
func (p *PolicyManager) UpdateLimitsWithAccountAndRun(rate, dailyQuota, accountDailyQuota, monthlyQuota *int64, billingDay *int, onCommitted func(PolicySnapshot)) (PolicySnapshot, error) {
	if rate != nil && *rate < 0 {
		return PolicySnapshot{}, errors.New("rateBytesPerSec must be >= 0")
	}
	if dailyQuota != nil && *dailyQuota < 0 {
		return PolicySnapshot{}, errors.New("dailyQuotaBytes must be >= 0")
	}
	if accountDailyQuota != nil && *accountDailyQuota < 0 {
		return PolicySnapshot{}, errors.New("accountDailyQuotaBytes must be >= 0")
	}
	if monthlyQuota != nil && *monthlyQuota < 0 {
		return PolicySnapshot{}, errors.New("monthlyQuotaBytes must be >= 0")
	}
	if billingDay != nil && *billingDay != 0 {
		if err := ValidateBillingDay(*billingDay); err != nil {
			return PolicySnapshot{}, err
		}
	}

	p.saveMu.Lock()
	defer p.saveMu.Unlock()

	p.mu.RLock()
	nextRate := cloneInt64Ptr(p.overrideRate)
	nextDaily := cloneInt64Ptr(p.overrideDailyQuota)
	nextAccountDaily := cloneInt64Ptr(p.overrideAccountDailyQuota)
	nextMonthly := cloneInt64Ptr(p.overrideMonthlyQuota)
	nextBillingDay := cloneIntPtr(p.overrideBillingDay)
	if rate != nil {
		v := *rate
		nextRate = &v
	}
	if dailyQuota != nil {
		v := *dailyQuota
		nextDaily = &v
	}
	if accountDailyQuota != nil {
		v := *accountDailyQuota
		nextAccountDaily = &v
	}
	if monthlyQuota != nil {
		v := *monthlyQuota
		nextMonthly = &v
	}
	if billingDay != nil && *billingDay != 0 {
		v := *billingDay
		nextBillingDay = &v
	}
	candidate := p.buildPersistedFileLocked(nextRate, nextDaily, nextAccountDaily, nextMonthly, nextBillingDay, p.disabledHosts)
	p.mu.RUnlock()

	if err := p.writePolicyFile(candidate); err != nil {
		return PolicySnapshot{}, err
	}

	p.mu.Lock()
	p.overrideRate = nextRate
	p.overrideDailyQuota = nextDaily
	p.overrideAccountDailyQuota = nextAccountDaily
	p.overrideMonthlyQuota = nextMonthly
	p.overrideBillingDay = nextBillingDay
	p.syncAtomicsLocked()
	snap := p.Snapshot()
	p.mu.Unlock()

	if onCommitted != nil {
		onCommitted(snap)
	}
	return snap, nil
}

// IsHostDisabled reports whether hostID is currently disabled.
func (p *PolicyManager) IsHostDisabled(hostID string) bool {
	if hostID == "" {
		return false
	}
	p.mu.RLock()
	_, ok := p.disabledHosts[hostID]
	p.mu.RUnlock()
	return ok
}

// DisabledHostsCopy returns a shallow copy of the disabled hosts map.
func (p *PolicyManager) DisabledHostsCopy() map[string]DisabledHostEntry {
	p.mu.RLock()
	defer p.mu.RUnlock()
	out := make(map[string]DisabledHostEntry, len(p.disabledHosts))
	for k, v := range p.disabledHosts {
		out[k] = v
	}
	return out
}

// DisableHost persists hostID as disabled before publishing the change in memory.
func (p *PolicyManager) DisableHost(hostID, reason string) (DisabledHostEntry, error) {
	if strings.TrimSpace(hostID) == "" {
		return DisabledHostEntry{}, errors.New("hostId is required")
	}
	entry := DisabledHostEntry{
		Reason:     strings.TrimSpace(reason),
		DisabledAt: p.nowFn().UTC().Format(time.RFC3339),
	}

	p.saveMu.Lock()
	defer p.saveMu.Unlock()

	p.mu.RLock()
	nextDisabled := make(map[string]DisabledHostEntry, len(p.disabledHosts)+1)
	for k, v := range p.disabledHosts {
		nextDisabled[k] = v
	}
	nextDisabled[hostID] = entry
	candidate := p.buildPersistedFileLocked(p.overrideRate, p.overrideDailyQuota, p.overrideAccountDailyQuota, p.overrideMonthlyQuota, p.overrideBillingDay, nextDisabled)
	p.mu.RUnlock()

	if err := p.writePolicyFile(candidate); err != nil {
		return DisabledHostEntry{}, err
	}

	p.mu.Lock()
	p.disabledHosts[hostID] = entry
	p.mu.Unlock()
	return entry, nil
}

// EnableHost persists removal of hostID from disabled hosts before publishing the change in memory.
func (p *PolicyManager) EnableHost(hostID string) error {
	if strings.TrimSpace(hostID) == "" {
		return errors.New("hostId is required")
	}

	p.saveMu.Lock()
	defer p.saveMu.Unlock()

	p.mu.RLock()
	nextDisabled := make(map[string]DisabledHostEntry, len(p.disabledHosts))
	for k, v := range p.disabledHosts {
		if k != hostID {
			nextDisabled[k] = v
		}
	}
	candidate := p.buildPersistedFileLocked(p.overrideRate, p.overrideDailyQuota, p.overrideAccountDailyQuota, p.overrideMonthlyQuota, p.overrideBillingDay, nextDisabled)
	p.mu.RUnlock()

	if err := p.writePolicyFile(candidate); err != nil {
		return err
	}

	p.mu.Lock()
	delete(p.disabledHosts, hostID)
	p.mu.Unlock()
	return nil
}

// WaitRate paces n bytes for hostID according to the active per-host token bucket.
// It returns (true, nil) if the caller had to wait due to rate limiting, or (false, ctx.Err()) on cancellation.
func (p *PolicyManager) WaitRate(ctx context.Context, hostID string, n int64) (bool, error) {
	return p.WaitRateWithLimit(ctx, hostID, p.RateBytesPerSec(), n)
}

// WaitRateWithLimit paces n bytes for subject according to an explicit rate limit in bytes/sec.
// When rate <= 0, no rate limiting is applied.
func (p *PolicyManager) WaitRateWithLimit(ctx context.Context, subject string, rate, n int64) (bool, error) {
	if rate <= 0 || n <= 0 || subject == "" {
		return false, nil
	}

	b := p.getOrCreateLimiter(subject, rate)

	b.mu.Lock()
	now := p.nowFn()
	maxBurst := tokenBucketBurst(rate)
	if b.lastTime.IsZero() {
		b.tokens = maxBurst
		b.lastTime = now
		b.lastRate = rate
	} else {
		if b.lastRate != rate {
			if b.tokens > maxBurst {
				b.tokens = maxBurst
			}
			b.lastRate = rate
		}
		if elapsed := now.Sub(b.lastTime); elapsed > 0 {
			b.tokens += elapsed.Seconds() * float64(rate)
			if b.tokens > maxBurst {
				b.tokens = maxBurst
			}
			b.lastTime = now
		}
	}

	b.tokens -= float64(n)
	if b.tokens >= 0 {
		b.mu.Unlock()
		return false, nil
	}

	waitSec := -b.tokens / float64(rate)
	waitDur := time.Duration(waitSec * float64(time.Second))
	if waitDur < time.Millisecond {
		waitDur = time.Millisecond
	}
	b.mu.Unlock()

	timer := time.NewTimer(waitDur)
	defer timer.Stop()
	select {
	case <-timer.C:
		return true, nil
	case <-ctx.Done():
		// Refund this cancelled frame's reservation so unsent bytes do not penalize subsequent traffic.
		b.mu.Lock()
		cancelNow := p.nowFn()
		curRate := rate
		if curRate <= 0 {
			curRate = b.lastRate
		}
		if curRate > 0 {
			curBurst := tokenBucketBurst(curRate)
			if elapsed := cancelNow.Sub(b.lastTime); elapsed > 0 {
				b.tokens += elapsed.Seconds() * float64(curRate)
				b.lastTime = cancelNow
			}
			b.tokens += float64(n)
			if b.tokens > curBurst {
				b.tokens = curBurst
			}
			b.lastRate = curRate
		}
		b.mu.Unlock()
		return false, ctx.Err()
	}
}

func tokenBucketBurst(rate int64) float64 {
	// Allow a 250ms burst capped at MaxFrameBytes so normal traffic stays jitter-free
	// while sustained streams are smoothly paced to the configured rate.
	burst := float64(rate) / 4.0
	if burst < 1 {
		burst = 1
	}
	if burst > float64(MaxFrameBytes) {
		burst = float64(MaxFrameBytes)
	}
	return burst
}

func (p *PolicyManager) getOrCreateLimiter(hostID string, rate int64) *hostTokenBucket {
	p.rlMu.Lock()
	defer p.rlMu.Unlock()
	b, ok := p.limiters[hostID]
	if !ok {
		b = &hostTokenBucket{
			tokens:   tokenBucketBurst(rate),
			lastTime: p.nowFn(),
			lastRate: rate,
		}
		p.limiters[hostID] = b
	}
	return b
}

// PruneIdleLimiters removes per-host rate limiters that have been idle longer than idleLimiterTTL.
func (p *PolicyManager) PruneIdleLimiters() {
	now := p.nowFn()
	p.rlMu.Lock()
	defer p.rlMu.Unlock()
	for hostID, b := range p.limiters {
		b.mu.Lock()
		idle := !b.lastTime.IsZero() && now.Sub(b.lastTime) > idleLimiterTTL
		b.mu.Unlock()
		if idle {
			delete(p.limiters, hostID)
		}
	}
}

func (p *PolicyManager) loadFromDisk() error {
	policyPath := filepath.Join(p.dataDir, "admin-policy.json")
	raw, err := os.ReadFile(policyPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("read %s: %w", policyPath, err)
	}
	var f persistedPolicyFile
	if err := json.Unmarshal(raw, &f); err != nil {
		return fmt.Errorf("parse %s: %w", policyPath, err)
	}
	if f.RateBytesPerSec != nil && *f.RateBytesPerSec >= 0 {
		v := *f.RateBytesPerSec
		p.overrideRate = &v
	}
	if f.DailyQuotaBytes != nil && *f.DailyQuotaBytes >= 0 {
		v := *f.DailyQuotaBytes
		p.overrideDailyQuota = &v
	}
	if f.AccountDailyQuotaBytes != nil && *f.AccountDailyQuotaBytes >= 0 {
		v := *f.AccountDailyQuotaBytes
		p.overrideAccountDailyQuota = &v
	}
	if f.MonthlyQuotaBytes != nil && *f.MonthlyQuotaBytes >= 0 {
		v := *f.MonthlyQuotaBytes
		p.overrideMonthlyQuota = &v
	}
	if f.BillingDay != nil && ValidateBillingDay(*f.BillingDay) == nil {
		v := *f.BillingDay
		p.overrideBillingDay = &v
	}
	for hostID, entry := range f.DisabledHosts {
		if hostID != "" {
			p.disabledHosts[hostID] = entry
		}
	}
	return nil
}

func (p *PolicyManager) buildPersistedFileLocked(rate, daily, accountDaily, monthly *int64, billingDay *int, disabled map[string]DisabledHostEntry) persistedPolicyFile {
	f := persistedPolicyFile{
		SchemaVersion:          policySchemaVersion,
		UpdatedAt:              p.nowFn().UTC().Format(time.RFC3339),
		RateBytesPerSec:        cloneInt64Ptr(rate),
		DailyQuotaBytes:        cloneInt64Ptr(daily),
		AccountDailyQuotaBytes: cloneInt64Ptr(accountDaily),
		MonthlyQuotaBytes:      cloneInt64Ptr(monthly),
		BillingDay:             cloneIntPtr(billingDay),
	}
	if len(disabled) > 0 {
		f.DisabledHosts = make(map[string]DisabledHostEntry, len(disabled))
		for k, v := range disabled {
			f.DisabledHosts[k] = v
		}
	}
	return f
}

func (p *PolicyManager) writePolicyFile(f persistedPolicyFile) error {
	if p.dataDir == "" {
		return nil
	}
	data, err := json.MarshalIndent(f, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal admin-policy.json: %w", err)
	}
	data = append(data, '\n')
	if err := writeFileAtomic(filepath.Join(p.dataDir, "admin-policy.json"), data, 0o600); err != nil {
		return fmt.Errorf("persist admin-policy.json: %w", err)
	}
	return nil
}

func cloneInt64Ptr(v *int64) *int64 {
	if v == nil {
		return nil
	}
	cp := *v
	return &cp
}

func cloneIntPtr(v *int) *int {
	if v == nil {
		return nil
	}
	cp := *v
	return &cp
}

// SoftDrainThresholdBytes returns the 90% soft-drain byte threshold for a monthly quota cap.
// Returns 0 when quotaBytes <= 0 (unlimited).
func SoftDrainThresholdBytes(quotaBytes int64) int64 {
	if quotaBytes <= 0 {
		return 0
	}
	t := (quotaBytes/100)*SoftDrainThresholdPct + ((quotaBytes%100)*SoftDrainThresholdPct)/100
	if t < 1 {
		t = 1
	}
	return t
}
