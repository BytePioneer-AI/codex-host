package relay

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	statsSchemaVersion = 1
	maxDailyBuckets    = 90
	defaultStatsDays   = 30
	bpsWindowSeconds   = 10
	maxDailyTopHosts   = 10
)

// StatsTotals holds lifetime node-level aggregate counters.
type StatsTotals struct {
	Bytes            int64 `json:"bytes"`
	Upload           int64 `json:"upload"`
	Download         int64 `json:"download"`
	CDNBytes         int64 `json:"cdnBytes"`
	OnlineMs         int64 `json:"onlineMs"`
	ClientMs         int64 `json:"clientMs"`
	Connections      int64 `json:"connections"`
	Reconnects       int64 `json:"reconnects"`
	QuotaCount       int64 `json:"quotaCount"`
	RateLimitedCount int64 `json:"rateLimitedCount"`
	PeakHosts        int64 `json:"peakHosts"`
	PeakConns        int64 `json:"peakConns"`
}

// DailyStats holds a single UTC day's node-level aggregate counters.
type DailyStats struct {
	Day              string `json:"day"`
	Bytes            int64  `json:"bytes"`
	Upload           int64  `json:"upload"`
	Download         int64  `json:"download"`
	CDNBytes         int64  `json:"cdnBytes"`
	OnlineMs         int64  `json:"onlineMs"`
	ClientMs         int64  `json:"clientMs"`
	Connections      int64  `json:"connections"`
	Reconnects       int64  `json:"reconnects"`
	QuotaCount       int64  `json:"quotaCount"`
	RateLimitedCount int64  `json:"rateLimitedCount,omitempty"`
	PeakHosts        int64  `json:"peakHosts"`
	PeakConns        int64  `json:"peakConns"`
}

// CurrentMonthStats summarizes the current UTC billing cycle against the monthly cap.
type CurrentMonthStats struct {
	Month            string `json:"month"`
	BillingDay       int    `json:"billingDay"`
	CycleStart       string `json:"cycleStart"`
	CycleEnd         string `json:"cycleEnd"`
	SoftThresholdPct int    `json:"softThresholdPct"`
	Bytes            int64  `json:"bytes"`
	Upload           int64  `json:"upload"`
	Download         int64  `json:"download"`
	CDNBytes         int64  `json:"cdnBytes"`
	QuotaBytes       int64  `json:"quotaBytes"`
	Draining         bool   `json:"draining"`
	Exceeded         bool   `json:"exceeded"`
}

// LiveStats reports instantaneous node runtime metrics.
type LiveStats struct {
	OnlineHosts   int   `json:"onlineHosts"`
	ActivePairs   int   `json:"activePairs"`
	StandbyConns  int   `json:"standbyConns"`
	ActiveConns   int64 `json:"activeConns"`
	MaxConns      int   `json:"maxConns"`
	QuotaDraining bool  `json:"quotaDraining,omitempty"`
	QuotaExceeded bool  `json:"quotaExceeded"`
	UploadBps     int64 `json:"uploadBps"`
	DownloadBps   int64 `json:"downloadBps"`
	TotalBps      int64 `json:"totalBps"`
}

// PolicySnapshot describes active traffic protection settings.
type PolicySnapshot struct {
	RateBytesPerSec        int64 `json:"rateBytesPerSec"`
	DailyQuotaBytes        int64 `json:"dailyQuotaBytes"`
	AccountDailyQuotaBytes int64 `json:"accountDailyQuotaBytes"`
	MonthlyQuotaBytes      int64 `json:"monthlyQuotaBytes"`
	BillingDay             int   `json:"billingDay"`
}

// AccountUserDailyStats holds a single UTC day's counters for one authenticated account (opt-in only).
type AccountUserDailyStats struct {
	Tier        string `json:"tier,omitempty"`
	Bytes       int64  `json:"bytes"`
	Upload      int64  `json:"upload"`
	Download    int64  `json:"download"`
	Connections int64  `json:"connections"`
	QuotaCount  int64  `json:"quotaCount"`
}

// AccountUserStatsSnapshot is the API representation of an authenticated account's daily metrics (opt-in only).
type AccountUserStatsSnapshot struct {
	UserID      string `json:"userId"`
	Tier        string `json:"tier,omitempty"`
	Bytes       int64  `json:"bytes"`
	Upload      int64  `json:"upload"`
	Download    int64  `json:"download"`
	Connections int64  `json:"connections"`
	QuotaCount  int64  `json:"quotaCount"`
}

// HostDailyStats holds a single UTC day's counters for one host (opt-in only).
type HostDailyStats struct {
	Bytes       int64 `json:"bytes"`
	Upload      int64 `json:"upload"`
	Download    int64 `json:"download"`
	Connections int64 `json:"connections"`
	OnlineMs    int64 `json:"onlineMs"`
	ClientMs    int64 `json:"clientMs"`
	QuotaCount  int64 `json:"quotaCount"`
}

// HostStatsSnapshot is the API representation of one host's operational metrics (opt-in only).
type HostStatsSnapshot struct {
	HostID            string `json:"hostId"`
	Online            bool   `json:"online"`
	AppVersion        string `json:"appVersion,omitempty"`
	ActiveClients     int    `json:"activeClients"`
	Disabled          bool   `json:"disabled"`
	DisabledReason    string `json:"disabledReason,omitempty"`
	Bytes             int64  `json:"bytes"`
	Upload            int64  `json:"upload"`
	Download          int64  `json:"download"`
	OnlineMs          int64  `json:"onlineMs"`
	ClientMs          int64  `json:"clientMs"`
	Connections       int64  `json:"connections"`
	Reconnects        int64  `json:"reconnects"`
	QuotaCount        int64  `json:"quotaCount"`
	TodayBytes        int64  `json:"todayBytes"`
	WindowBytes       int64  `json:"windowBytes"`
	WindowUpload      int64  `json:"windowUpload"`
	WindowDownload    int64  `json:"windowDownload"`
	WindowConnections int64  `json:"windowConnections"`
	WindowOnlineMs    int64  `json:"windowOnlineMs"`
	WindowClientMs    int64  `json:"windowClientMs"`
	LastOnlineAt      string `json:"lastOnlineAt,omitempty"`
	LastOfflineAt     string `json:"lastOfflineAt,omitempty"`
	LastClientAt      string `json:"lastClientAt,omitempty"`
	DisconnectReason  string `json:"disconnectReason,omitempty"`
}

// DayHostRankEntry is one ranked host row within a specific UTC day breakdown.
type DayHostRankEntry struct {
	HostID      string `json:"hostId"`
	Online      bool   `json:"online"`
	AppVersion  string `json:"appVersion,omitempty"`
	Disabled    bool   `json:"disabled"`
	Bytes       int64  `json:"bytes"`
	Upload      int64  `json:"upload"`
	Download    int64  `json:"download"`
	Connections int64  `json:"connections"`
	OnlineMs    int64  `json:"onlineMs"`
	ClientMs    int64  `json:"clientMs"`
	QuotaCount  int64  `json:"quotaCount"`
}

// DayHostBreakdown holds one UTC day's top hosts and total denominator (opt-in only).
type DayHostBreakdown struct {
	Day        string             `json:"day"`
	TotalBytes int64              `json:"totalBytes"`
	TotalHosts int                `json:"totalHosts"`
	TopHosts   []DayHostRankEntry `json:"topHosts"`
}

// StatsSnapshot is the full JSON payload returned by GET /api/stats.
// Per-host and per-account fields are strictly omitted unless --admin-host-stats is enabled and IncludeHosts is true.
type StatsSnapshot struct {
	SchemaVersion     int                                   `json:"schemaVersion"`
	NodeID            string                                `json:"nodeId"`
	Version           string                                `json:"version"`
	StartedAt         string                                `json:"startedAt"`
	UptimeSeconds     int64                                 `json:"uptimeSeconds"`
	Live              LiveStats                             `json:"live"`
	Policy            PolicySnapshot                        `json:"policy"`
	CurrentMonth      CurrentMonthStats                     `json:"currentMonth"`
	Totals            StatsTotals                           `json:"totals"`
	Daily             []DailyStats                          `json:"daily"`
	HostStatsEnabled  bool                                  `json:"hostStatsEnabled,omitempty"`
	Hosts             *[]HostStatsSnapshot                  `json:"hosts,omitempty"`
	DailyTopHosts     map[string][]DayHostRankEntry         `json:"dailyTopHosts,omitempty"`
	DayBreakdown      *DayHostBreakdown                     `json:"dayBreakdown,omitempty"`
	AccountUsersToday *[]AccountUserStatsSnapshot           `json:"accountUsersToday,omitempty"`
	DailyTopAccounts  map[string][]AccountUserStatsSnapshot `json:"dailyTopAccounts,omitempty"`
}

// SnapshotOptions configures a StatsLedger.Snapshot call.
type SnapshotOptions struct {
	Days          int
	Day           string
	Live          LiveStats
	Policy        PolicySnapshot
	DisabledHosts map[string]DisabledHostEntry
	IncludeHosts  bool
}

type persistedStatsFile struct {
	SchemaVersion int                    `json:"schemaVersion"`
	NodeID        string                 `json:"nodeId"`
	SavedAt       string                 `json:"savedAt"`
	Totals        StatsTotals            `json:"totals"`
	Daily         map[string]*DailyStats `json:"daily"`
}

type persistedHostRecord struct {
	HostID           string                     `json:"hostId"`
	AppVersion       string                     `json:"appVersion,omitempty"`
	Bytes            int64                      `json:"bytes"`
	Upload           int64                      `json:"upload"`
	Download         int64                      `json:"download"`
	OnlineMs         int64                      `json:"onlineMs"`
	ClientMs         int64                      `json:"clientMs"`
	Connections      int64                      `json:"connections"`
	Reconnects       int64                      `json:"reconnects"`
	QuotaCount       int64                      `json:"quotaCount"`
	LastOnlineAt     string                     `json:"lastOnlineAt,omitempty"`
	LastOfflineAt    string                     `json:"lastOfflineAt,omitempty"`
	LastClientAt     string                     `json:"lastClientAt,omitempty"`
	DisconnectReason string                     `json:"disconnectReason,omitempty"`
	Daily            map[string]*HostDailyStats `json:"daily,omitempty"`
}

type persistedAccountRecord struct {
	UserID string                            `json:"userId"`
	Tier   string                            `json:"tier,omitempty"`
	Daily  map[string]*AccountUserDailyStats `json:"daily,omitempty"`
}

type persistedHostStatsFile struct {
	SchemaVersion int                                `json:"schemaVersion"`
	SavedAt       string                             `json:"savedAt"`
	Hosts         map[string]*persistedHostRecord    `json:"hosts"`
	Accounts      map[string]*persistedAccountRecord `json:"accounts,omitempty"`
}

type hostRuntimeRecord struct {
	persistedHostRecord
	onlineSessions int
	activeClients  int
}

type activeDurationSession struct {
	hostID      string
	lastFlushed time.Time
}

type bpsSlot struct {
	sec      int64
	upload   int64
	download int64
}

// StatsLedger maintains restart-persistent node aggregate metrics and optional per-host metrics.
type StatsLedger struct {
	dataDir        string
	adminHostStats bool
	nowFn          func() time.Time
	startedAt      time.Time

	// Fast lock-free read path for current UTC month relay traffic.
	todayStartAtomic atomic.Int64
	todayEndAtomic   atomic.Int64
	monthBytesAtomic atomic.Int64

	saveMu sync.Mutex

	mu             sync.Mutex
	nodeID         string
	totals         StatsTotals
	daily          map[string]*DailyStats
	todayKey       string
	todayBucket    *DailyStats
	todayStartUnix int64
	todayEndUnix   int64

	billingDay    int
	monthKey      string
	cycleStart    string
	cycleEnd      string
	monthBytesVal int64
	monthUpload   int64
	monthDownload int64
	monthCDN      int64

	bpsRing [bpsWindowSeconds]bpsSlot

	nextSessionID  uint64
	activeHosts    map[uint64]*activeDurationSession
	activePairs    map[uint64]*activeDurationSession
	curOnlineHosts int64
	curActiveConns int64

	// Strictly opt-in per-host & per-account metrics (only non-nil when adminHostStats == true).
	hosts    map[string]*hostRuntimeRecord
	accounts map[string]*persistedAccountRecord

	// Ephemeral in-memory UTC daily counter keyed by quotaSubject ("u:<userId>" or "h:<hostId>");
	// never persisted to stats.json or exposed publicly.
	ephemeralDailySubjectBytes map[string]int64

	// In-flight quota reservations preventing concurrent pumps from overshooting
	// monthly or daily hard caps with multiple simultaneous boundary-crossing frames.
	reservedCycleStart        string
	reservedMonthBytes        int64
	reservedDayKey            string
	reservedSubjectDailyBytes map[string]int64

	dirty      bool
	hostsDirty bool
	everSaved  bool
}

// NewStatsLedger creates and loads a StatsLedger from dataDir (if non-empty).
func NewStatsLedger(dataDir string, adminHostStats bool, nowFn func() time.Time) (*StatsLedger, error) {
	if nowFn == nil {
		nowFn = time.Now
	}
	now := nowFn().UTC()

	l := &StatsLedger{
		dataDir:                    dataDir,
		adminHostStats:             adminHostStats,
		nowFn:                      nowFn,
		startedAt:                  now,
		billingDay:                 DefaultBillingDay,
		daily:                      make(map[string]*DailyStats),
		activeHosts:                make(map[uint64]*activeDurationSession),
		activePairs:                make(map[uint64]*activeDurationSession),
		ephemeralDailySubjectBytes: make(map[string]int64),
		reservedSubjectDailyBytes:  make(map[string]int64),
	}
	if adminHostStats {
		l.hosts = make(map[string]*hostRuntimeRecord)
		l.accounts = make(map[string]*persistedAccountRecord)
	}

	if dataDir != "" {
		if err := l.loadFromDisk(); err != nil {
			return nil, err
		}
	}
	if l.nodeID == "" {
		tok, err := GenerateRandomToken(16)
		if err != nil {
			return nil, fmt.Errorf("generate nodeId: %w", err)
		}
		l.nodeID = "node_" + tok
		l.dirty = true
	}

	l.ensureDayLocked(now)
	if adminHostStats {
		l.seedTodaySubjectsFromOptInLocked()
	}
	l.recomputeMonthLocked(now)
	l.pruneDailyLocked(now)
	return l, nil
}

func (l *StatsLedger) now() time.Time {
	return l.nowFn().UTC()
}

// NodeID returns the stable random node identifier persisted in stats.json.
func (l *StatsLedger) NodeID() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.nodeID
}

// BillingCycleBounds computes the inclusive UTC [cycleStart, cycleEnd] dates (YYYY-MM-DD)
// containing now for a monthly billing cycle starting on billingDay (1..28).
func BillingCycleBounds(now time.Time, billingDay int) (cycleStart, cycleEnd string) {
	if billingDay < MinBillingDay || billingDay > MaxBillingDay {
		billingDay = DefaultBillingDay
	}
	u := now.UTC()
	y, m, d := u.Date()
	var start, nextStart time.Time
	if d >= billingDay {
		start = time.Date(y, m, billingDay, 0, 0, 0, 0, time.UTC)
		nextStart = time.Date(y, m+1, billingDay, 0, 0, 0, 0, time.UTC)
	} else {
		start = time.Date(y, m-1, billingDay, 0, 0, 0, 0, time.UTC)
		nextStart = time.Date(y, m, billingDay, 0, 0, 0, 0, time.UTC)
	}
	end := nextStart.AddDate(0, 0, -1)
	return start.Format("2006-01-02"), end.Format("2006-01-02")
}

// SetBillingDay updates the UTC billing-cycle start day (1..28) and recomputes current cycle totals.
func (l *StatsLedger) SetBillingDay(day int) {
	if day < MinBillingDay || day > MaxBillingDay {
		return
	}
	now := l.now()
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.billingDay == day && l.cycleStart != "" {
		return
	}
	l.billingDay = day
	l.ensureDayLocked(now)
	l.recomputeMonthLocked(now)
}

func utcDayBounds(t time.Time) (key string, startUnix, endUnix int64) {
	u := t.UTC()
	start := time.Date(u.Year(), u.Month(), u.Day(), 0, 0, 0, 0, time.UTC)
	return start.Format("2006-01-02"), start.Unix(), start.Add(24 * time.Hour).Unix()
}

func (l *StatsLedger) ensureDayLocked(now time.Time) {
	nowSec := now.Unix()
	if l.todayBucket != nil && nowSec >= l.todayStartUnix && nowSec < l.todayEndUnix {
		return
	}
	dayKey, startUnix, endUnix := utcDayBounds(now)
	oldCycleStart := l.cycleStart
	newCycleStart, _ := BillingCycleBounds(now, l.billingDay)

	if l.todayKey != "" && l.todayKey != dayKey {
		// Day rolled over: clear ephemeral per-subject daily quota counters and prune old buckets.
		clear(l.ephemeralDailySubjectBytes)
		clear(l.reservedSubjectDailyBytes)
		l.reservedDayKey = dayKey
		l.pruneDailyLocked(now)
	} else if l.reservedDayKey == "" {
		l.reservedDayKey = dayKey
	}

	b, ok := l.daily[dayKey]
	if !ok {
		b = &DailyStats{Day: dayKey}
		l.daily[dayKey] = b
	}
	if l.curOnlineHosts > b.PeakHosts {
		b.PeakHosts = l.curOnlineHosts
	}
	if l.curActiveConns > b.PeakConns {
		b.PeakConns = l.curActiveConns
	}

	l.todayKey = dayKey
	l.todayBucket = b
	l.todayStartUnix = startUnix
	l.todayEndUnix = endUnix
	l.todayStartAtomic.Store(startUnix)
	l.todayEndAtomic.Store(endUnix)

	if oldCycleStart != newCycleStart {
		l.recomputeMonthLocked(now)
	}
}

func (l *StatsLedger) recomputeMonthLocked(now time.Time) {
	cycleStart, cycleEnd := BillingCycleBounds(now, l.billingDay)
	var totalBytes, up, down, cdn int64
	for dayKey, b := range l.daily {
		if dayKey >= cycleStart && dayKey <= cycleEnd {
			totalBytes += b.Bytes
			up += b.Upload
			down += b.Download
			cdn += b.CDNBytes
		}
	}
	l.monthKey = now.UTC().Format("2006-01")
	l.cycleStart = cycleStart
	l.cycleEnd = cycleEnd
	if l.reservedCycleStart != cycleStart {
		l.reservedCycleStart = cycleStart
		l.reservedMonthBytes = 0
	}
	l.monthBytesVal = totalBytes
	l.monthUpload = up
	l.monthDownload = down
	l.monthCDN = cdn
	l.monthBytesAtomic.Store(totalBytes)
}

func (l *StatsLedger) pruneDailyLocked(now time.Time) {
	cutoff := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC).
		AddDate(0, 0, -(maxDailyBuckets - 1)).
		Format("2006-01-02")
	for dayKey := range l.daily {
		if dayKey < cutoff {
			delete(l.daily, dayKey)
		}
	}
	if l.adminHostStats {
		for _, h := range l.hosts {
			for dayKey := range h.Daily {
				if dayKey < cutoff {
					delete(h.Daily, dayKey)
				}
			}
		}
		for _, a := range l.accounts {
			for dayKey := range a.Daily {
				if dayKey < cutoff {
					delete(a.Daily, dayKey)
				}
			}
		}
	}
}

func (l *StatsLedger) seedTodaySubjectsFromOptInLocked() {
	for userID, a := range l.accounts {
		if d, ok := a.Daily[l.todayKey]; ok && d.Bytes > 0 {
			l.ephemeralDailySubjectBytes["u:"+userID] = d.Bytes
		}
	}
	for hostID, h := range l.hosts {
		if d, ok := h.Daily[l.todayKey]; ok && d.Bytes > 0 {
			l.ephemeralDailySubjectBytes["h:"+hostID] = d.Bytes
		}
	}
}

func (l *StatsLedger) ensureAccountLocked(userID, tier string) *persistedAccountRecord {
	a, existed := l.accounts[userID]
	if !existed {
		a = &persistedAccountRecord{
			UserID: userID,
			Tier:   tier,
			Daily:  make(map[string]*AccountUserDailyStats),
		}
		l.accounts[userID] = a
	}
	if tier != "" {
		a.Tier = tier
	}
	if a.Daily == nil {
		a.Daily = make(map[string]*AccountUserDailyStats)
	}
	return a
}

func ensureAccountDaily(a *persistedAccountRecord, dayKey, tier string) *AccountUserDailyStats {
	d, ok := a.Daily[dayKey]
	if !ok {
		d = &AccountUserDailyStats{Tier: tier}
		a.Daily[dayKey] = d
	} else if tier != "" {
		d.Tier = tier
	}
	return d
}

func (l *StatsLedger) ensureHostLocked(hostID string) (*hostRuntimeRecord, bool) {
	h, existed := l.hosts[hostID]
	if !existed {
		h = &hostRuntimeRecord{
			persistedHostRecord: persistedHostRecord{
				HostID: hostID,
				Daily:  make(map[string]*HostDailyStats),
			},
		}
		l.hosts[hostID] = h
	}
	if h.Daily == nil {
		h.Daily = make(map[string]*HostDailyStats)
	}
	return h, existed
}

func ensureHostDaily(h *hostRuntimeRecord, dayKey string) *HostDailyStats {
	d, ok := h.Daily[dayKey]
	if !ok {
		d = &HostDailyStats{}
		h.Daily[dayKey] = d
	}
	return d
}

// CurrentMonthBytes returns the node's current UTC month relay traffic in bytes.
func (l *StatsLedger) CurrentMonthBytes() int64 {
	now := l.now()
	nowSec := now.Unix()
	if nowSec >= l.todayStartAtomic.Load() && nowSec < l.todayEndAtomic.Load() {
		return l.monthBytesAtomic.Load()
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	l.ensureDayLocked(now)
	return l.monthBytesVal
}

func (l *StatsLedger) hostTodayLocked(hostID string) int64 {
	if hostID == "" {
		return 0
	}
	if l.adminHostStats {
		h, ok := l.hosts[hostID]
		if !ok {
			return 0
		}
		if d, ok := h.Daily[l.todayKey]; ok {
			return d.Bytes
		}
		return 0
	}
	return l.ephemeralDailySubjectBytes["h:"+hostID]
}

// HostTodayBytes returns a host's current UTC day relay traffic in bytes.
func (l *StatsLedger) HostTodayBytes(hostID string) int64 {
	if hostID == "" {
		return 0
	}
	now := l.now()
	l.mu.Lock()
	defer l.mu.Unlock()
	l.ensureDayLocked(now)
	return l.hostTodayLocked(hostID)
}

// SubjectTodayBytes returns a quotaSubject's ("u:<userId>" or "h:<hostId>") current UTC day relay traffic in bytes.
func (l *StatsLedger) SubjectTodayBytes(subject string) int64 {
	if subject == "" {
		return 0
	}
	now := l.now()
	l.mu.Lock()
	defer l.mu.Unlock()
	l.ensureDayLocked(now)
	return l.ephemeralDailySubjectBytes[subject]
}

// QuotaReservation holds an in-flight monthly/daily quota reservation for a single binary frame.
type QuotaReservation struct {
	active     bool
	hostID     string
	subject    string
	bytes      int64
	cycleStart string
	dayKey     string
	trackMonth bool
	trackDaily bool
}

// ReserveRelayQuota atomically checks monthly and per-host daily hard caps and reserves n bytes.
func (l *StatsLedger) ReserveRelayQuota(hostID string, n, monthlyQuota, dailyQuota int64) (QuotaReservation, string) {
	return l.ReserveRelayQuotaForSubject(hostID, quotaSubjectForHost(hostID), n, monthlyQuota, dailyQuota)
}

// ReserveRelayQuotaForSubject atomically checks monthly and quotaSubject daily hard caps (including in-flight
// reservations) and reserves n bytes for one frame. Returns ("", ok) or a non-empty rejection reason.
func (l *StatsLedger) ReserveRelayQuotaForSubject(hostID, subject string, n, monthlyQuota, dailyQuota int64) (QuotaReservation, string) {
	if subject == "" && hostID != "" {
		subject = quotaSubjectForHost(hostID)
	}
	if n <= 0 || (monthlyQuota <= 0 && dailyQuota <= 0) {
		return QuotaReservation{
			hostID:     hostID,
			subject:    subject,
			bytes:      n,
			trackDaily: dailyQuota > 0 || strings.HasPrefix(subject, "u:"),
		}, ""
	}
	now := l.now()
	l.mu.Lock()
	defer l.mu.Unlock()
	l.ensureDayLocked(now)

	if monthlyQuota > 0 && (l.monthBytesVal+l.reservedMonthBytes) >= monthlyQuota {
		return QuotaReservation{}, "monthly_quota_exceeded"
	}
	if dailyQuota > 0 && subject != "" && (l.ephemeralDailySubjectBytes[subject]+l.reservedSubjectDailyBytes[subject]) >= dailyQuota {
		return QuotaReservation{}, "daily_quota_exceeded"
	}

	trackMonth := monthlyQuota > 0
	if trackMonth {
		l.reservedMonthBytes += n
	}
	trackDaily := (dailyQuota > 0 || strings.HasPrefix(subject, "u:")) && subject != ""
	if dailyQuota > 0 && subject != "" {
		l.reservedSubjectDailyBytes[subject] += n
	}
	return QuotaReservation{
		active:     true,
		hostID:     hostID,
		subject:    subject,
		bytes:      n,
		cycleStart: l.cycleStart,
		dayKey:     l.todayKey,
		trackMonth: trackMonth,
		trackDaily: trackDaily,
	}, ""
}

func (l *StatsLedger) releaseReservationLocked(res QuotaReservation) {
	if !res.active || res.bytes <= 0 {
		return
	}
	if res.trackMonth && res.cycleStart == l.reservedCycleStart && l.reservedMonthBytes > 0 {
		l.reservedMonthBytes -= res.bytes
		if l.reservedMonthBytes < 0 {
			l.reservedMonthBytes = 0
		}
	}
	if res.dayKey == l.reservedDayKey && res.subject != "" && l.reservedSubjectDailyBytes[res.subject] > 0 {
		rem := l.reservedSubjectDailyBytes[res.subject] - res.bytes
		if rem <= 0 {
			delete(l.reservedSubjectDailyBytes, res.subject)
		} else {
			l.reservedSubjectDailyBytes[res.subject] = rem
		}
	}
}

// ReleaseRelayQuota cancels an uncommitted quota reservation (for example on peer write failure).
func (l *StatsLedger) ReleaseRelayQuota(res QuotaReservation) {
	if !res.active {
		return
	}
	l.mu.Lock()
	l.releaseReservationLocked(res)
	l.mu.Unlock()
}

// CommitRelayQuota releases res and atomically records the successfully forwarded bytes.
func (l *StatsLedger) CommitRelayQuota(res QuotaReservation, upload, download int64) (int64, int64) {
	return l.CommitRelayQuotaWithTier(res, upload, download, "")
}

// CommitRelayQuotaWithTier releases res, records bytes for host and quotaSubject, and returns (monthBytes, subjectTodayBytes).
func (l *StatsLedger) CommitRelayQuotaWithTier(res QuotaReservation, upload, download int64, tier string) (int64, int64) {
	total := upload + download
	if total <= 0 {
		if res.active {
			l.ReleaseRelayQuota(res)
		}
		return l.CurrentMonthBytes(), 0
	}
	now := l.now()
	nowSec := now.Unix()

	l.mu.Lock()
	l.ensureDayLocked(now)
	l.releaseReservationLocked(res)
	monthTotal, subjectToday := l.recordRelayBytesLocked(nowSec, res.hostID, res.subject, tier, upload, download, res.trackDaily)
	l.mu.Unlock()
	return monthTotal, subjectToday
}

// RecordRelayBytes records forwarded binary frame bytes (upload = host->client, download = client->host).
// Returns updated (currentMonthBytes, hostTodayBytes).
func (l *StatsLedger) RecordRelayBytes(hostID string, upload, download int64, trackEphemeralDaily bool) (int64, int64) {
	total := upload + download
	if total <= 0 {
		return l.CurrentMonthBytes(), 0
	}
	now := l.now()
	nowSec := now.Unix()

	l.mu.Lock()
	l.ensureDayLocked(now)
	monthTotal, hostToday := l.recordRelayBytesLocked(nowSec, hostID, quotaSubjectForHost(hostID), "", upload, download, trackEphemeralDaily)
	l.mu.Unlock()
	return monthTotal, hostToday
}

func (l *StatsLedger) recordRelayBytesLocked(nowSec int64, hostID, subject, tier string, upload, download int64, trackSubjectDaily bool) (int64, int64) {
	total := upload + download

	l.totals.Upload += upload
	l.totals.Download += download
	l.totals.Bytes += total

	l.todayBucket.Upload += upload
	l.todayBucket.Download += download
	l.todayBucket.Bytes += total

	l.monthUpload += upload
	l.monthDownload += download
	l.monthBytesVal += total
	l.monthBytesAtomic.Store(l.monthBytesVal)

	idx := nowSec % bpsWindowSeconds
	if idx < 0 {
		idx += bpsWindowSeconds
	}
	slot := &l.bpsRing[idx]
	if slot.sec != nowSec {
		slot.sec = nowSec
		slot.upload = upload
		slot.download = download
	} else {
		slot.upload += upload
		slot.download += download
	}

	var subjectToday int64
	if l.adminHostStats && hostID != "" {
		h, _ := l.ensureHostLocked(hostID)
		h.Upload += upload
		h.Download += download
		h.Bytes += total
		hd := ensureHostDaily(h, l.todayKey)
		hd.Upload += upload
		hd.Download += download
		hd.Bytes += total
		if subject == "" || subject == "h:"+hostID {
			subjectToday = hd.Bytes
		}
		l.hostsDirty = true
	}
	if l.adminHostStats && strings.HasPrefix(subject, "u:") {
		userID := strings.TrimPrefix(subject, "u:")
		if userID != "" {
			a := l.ensureAccountLocked(userID, tier)
			ad := ensureAccountDaily(a, l.todayKey, tier)
			ad.Upload += upload
			ad.Download += download
			ad.Bytes += total
			l.hostsDirty = true
		}
	}
	if subject != "" && (trackSubjectDaily || strings.HasPrefix(subject, "u:") || strings.HasPrefix(subject, "h:")) {
		l.ephemeralDailySubjectBytes[subject] += total
		subjectToday = l.ephemeralDailySubjectBytes[subject]
	}

	l.dirty = true
	return l.monthBytesVal, subjectToday
}

// RecordCDNBytes records HTTP static/CDN response bytes served on the main listener.
func (l *StatsLedger) RecordCDNBytes(n int64) {
	if n <= 0 {
		return
	}
	now := l.now()
	l.mu.Lock()
	l.ensureDayLocked(now)
	l.totals.CDNBytes += n
	l.todayBucket.CDNBytes += n
	l.monthCDN += n
	l.dirty = true
	l.mu.Unlock()
}

// RecordQuotaRejected increments monthly/daily quota rejection counters.
func (l *StatsLedger) RecordQuotaRejected(hostID string) {
	l.RecordSubjectQuotaRejected(hostID, "")
}

// RecordSubjectQuotaRejected increments monthly/daily quota rejection counters for both host and account subject.
func (l *StatsLedger) RecordSubjectQuotaRejected(hostID, subject string) {
	now := l.now()
	l.mu.Lock()
	l.ensureDayLocked(now)
	l.totals.QuotaCount++
	l.todayBucket.QuotaCount++
	if l.adminHostStats && hostID != "" {
		h, _ := l.ensureHostLocked(hostID)
		h.QuotaCount++
		hd := ensureHostDaily(h, l.todayKey)
		hd.QuotaCount++
		l.hostsDirty = true
	}
	if l.adminHostStats && strings.HasPrefix(subject, "u:") {
		userID := strings.TrimPrefix(subject, "u:")
		if userID != "" {
			a := l.ensureAccountLocked(userID, "")
			ad := ensureAccountDaily(a, l.todayKey, "")
			ad.QuotaCount++
			l.hostsDirty = true
		}
	}
	l.dirty = true
	l.mu.Unlock()
}

// RecordRateLimited increments the rate-limiting counter when a frame is paced.
func (l *StatsLedger) RecordRateLimited() {
	now := l.now()
	l.mu.Lock()
	l.ensureDayLocked(now)
	l.totals.RateLimitedCount++
	l.todayBucket.RateLimitedCount++
	l.dirty = true
	l.mu.Unlock()
}

// OnConnCount updates current and peak active WebSocket connection counts.
func (l *StatsLedger) OnConnCount(cur int64) {
	now := l.now()
	l.mu.Lock()
	l.ensureDayLocked(now)
	l.curActiveConns = cur
	if cur > l.totals.PeakConns {
		l.totals.PeakConns = cur
		l.dirty = true
	}
	if cur > l.todayBucket.PeakConns {
		l.todayBucket.PeakConns = cur
		l.dirty = true
	}
	l.mu.Unlock()
}

// OnHostOnline records a host control registration and returns a session tracking ID.
func (l *StatsLedger) OnHostOnline(hostID, appVersion string, replaced bool, onlineHostsCount int) uint64 {
	now := l.now()
	l.mu.Lock()
	defer l.mu.Unlock()

	l.ensureDayLocked(now)
	l.nextSessionID++
	sid := l.nextSessionID
	l.activeHosts[sid] = &activeDurationSession{
		hostID:      hostID,
		lastFlushed: now,
	}

	l.curOnlineHosts = int64(onlineHostsCount)
	if l.curOnlineHosts > l.totals.PeakHosts {
		l.totals.PeakHosts = l.curOnlineHosts
		l.dirty = true
	}
	if l.curOnlineHosts > l.todayBucket.PeakHosts {
		l.todayBucket.PeakHosts = l.curOnlineHosts
		l.dirty = true
	}

	isReconnect := replaced
	if l.adminHostStats && hostID != "" {
		h, existed := l.ensureHostLocked(hostID)
		if existed {
			isReconnect = true
		}
		h.onlineSessions++
		if appVersion != "" {
			h.AppVersion = appVersion
		}
		h.LastOnlineAt = now.Format(time.RFC3339)
		h.DisconnectReason = ""
		if isReconnect {
			h.Reconnects++
		}
		l.hostsDirty = true
	}

	if isReconnect {
		l.totals.Reconnects++
		l.todayBucket.Reconnects++
		l.dirty = true
	}
	return sid
}

// OnHostOffline flushes remaining online duration for a host control session.
func (l *StatsLedger) OnHostOffline(sid uint64, reason string, onlineHostsCount int) {
	if sid == 0 {
		return
	}
	now := l.now()
	l.mu.Lock()
	defer l.mu.Unlock()

	l.ensureDayLocked(now)
	l.curOnlineHosts = int64(onlineHostsCount)

	sess, ok := l.activeHosts[sid]
	if !ok {
		return
	}
	delete(l.activeHosts, sid)

	l.creditDurationLocked(sess.lastFlushed, now, sess.hostID, true)

	if l.adminHostStats && sess.hostID != "" {
		if h, ok := l.hosts[sess.hostID]; ok {
			if h.onlineSessions > 0 {
				h.onlineSessions--
			}
			if h.onlineSessions == 0 {
				h.LastOfflineAt = now.Format(time.RFC3339)
				if reason != "" {
					h.DisconnectReason = reason
				}
			}
			l.hostsDirty = true
		}
	}
}

// OnPairStart records the start of a paired data tunnel and returns a pair tracking ID.
func (l *StatsLedger) OnPairStart(hostID string) uint64 {
	return l.OnPairStartForSubject(hostID, "", "")
}

// OnPairStartForSubject records the start of a paired data tunnel for hostID and optional account subject.
func (l *StatsLedger) OnPairStartForSubject(hostID, subject, tier string) uint64 {
	now := l.now()
	l.mu.Lock()
	defer l.mu.Unlock()

	l.ensureDayLocked(now)
	l.nextSessionID++
	pid := l.nextSessionID
	l.activePairs[pid] = &activeDurationSession{
		hostID:      hostID,
		lastFlushed: now,
	}

	l.totals.Connections++
	l.todayBucket.Connections++
	l.dirty = true

	if l.adminHostStats && hostID != "" {
		h, _ := l.ensureHostLocked(hostID)
		h.Connections++
		h.activeClients++
		h.LastClientAt = now.Format(time.RFC3339)
		hd := ensureHostDaily(h, l.todayKey)
		hd.Connections++
		l.hostsDirty = true
	}
	if l.adminHostStats && strings.HasPrefix(subject, "u:") {
		userID := strings.TrimPrefix(subject, "u:")
		if userID != "" {
			a := l.ensureAccountLocked(userID, tier)
			ad := ensureAccountDaily(a, l.todayKey, tier)
			ad.Connections++
			l.hostsDirty = true
		}
	}
	return pid
}

// OnPairEnd flushes remaining client tunnel duration for a paired data tunnel.
func (l *StatsLedger) OnPairEnd(pid uint64) {
	if pid == 0 {
		return
	}
	now := l.now()
	l.mu.Lock()
	defer l.mu.Unlock()

	l.ensureDayLocked(now)
	sess, ok := l.activePairs[pid]
	if !ok {
		return
	}
	delete(l.activePairs, pid)

	l.creditDurationLocked(sess.lastFlushed, now, sess.hostID, false)

	if l.adminHostStats && sess.hostID != "" {
		if h, ok := l.hosts[sess.hostID]; ok {
			if h.activeClients > 0 {
				h.activeClients--
			}
			l.hostsDirty = true
		}
	}
}

// creditDurationLocked credits elapsed milliseconds between start and end, splitting cleanly across UTC midnight.
// Returns true if at least 1 ms was credited.
func (l *StatsLedger) creditDurationLocked(start, end time.Time, hostID string, isHostOnline bool) bool {
	if !end.After(start) {
		return false
	}
	totalMs := end.Sub(start).Milliseconds()
	if totalMs <= 0 {
		return false
	}

	cur := start.UTC()
	endUTC := end.UTC()
	var credited int64
	for cur.Before(endUTC) {
		dayStart := time.Date(cur.Year(), cur.Month(), cur.Day(), 0, 0, 0, 0, time.UTC)
		nextDay := dayStart.Add(24 * time.Hour)
		segEnd := endUTC
		if nextDay.Before(segEnd) {
			segEnd = nextDay
		}
		segMs := segEnd.Sub(cur).Milliseconds()
		if segMs > 0 {
			dayKey := dayStart.Format("2006-01-02")
			b, ok := l.daily[dayKey]
			if !ok {
				b = &DailyStats{Day: dayKey}
				l.daily[dayKey] = b
			}
			if isHostOnline {
				b.OnlineMs += segMs
				l.totals.OnlineMs += segMs
			} else {
				b.ClientMs += segMs
				l.totals.ClientMs += segMs
			}
			if l.adminHostStats && hostID != "" {
				h, _ := l.ensureHostLocked(hostID)
				hd := ensureHostDaily(h, dayKey)
				if isHostOnline {
					h.OnlineMs += segMs
					hd.OnlineMs += segMs
				} else {
					h.ClientMs += segMs
					hd.ClientMs += segMs
				}
				l.hostsDirty = true
			}
			credited += segMs
		}
		cur = segEnd
	}
	if credited > 0 {
		l.dirty = true
		return true
	}
	return false
}

func (l *StatsLedger) flushDurationsLocked(now time.Time) {
	for _, sess := range l.activeHosts {
		if l.creditDurationLocked(sess.lastFlushed, now, sess.hostID, true) {
			sess.lastFlushed = now
		}
	}
	for _, sess := range l.activePairs {
		if l.creditDurationLocked(sess.lastFlushed, now, sess.hostID, false) {
			sess.lastFlushed = now
		}
	}
}

func (l *StatsLedger) liveBpsLocked(now time.Time) (uploadBps, downloadBps, totalBps int64) {
	nowSec := now.Unix()
	var up, down int64
	for i := range l.bpsRing {
		slot := l.bpsRing[i]
		age := nowSec - slot.sec
		if slot.sec > 0 && age >= 0 && age < bpsWindowSeconds {
			up += slot.upload
			down += slot.download
		}
	}
	window := int64(bpsWindowSeconds)
	uptime := int64(now.Sub(l.startedAt).Seconds())
	if uptime < 1 {
		uptime = 1
	}
	if uptime < window {
		window = uptime
	}
	uploadBps = up / window
	downloadBps = down / window
	totalBps = (up + down) / window
	return uploadBps, downloadBps, totalBps
}

// CurrentTotalBps returns the current rolling-window bidirectional throughput in bytes/sec.
func (l *StatsLedger) CurrentTotalBps() int64 {
	now := l.now()
	l.mu.Lock()
	_, _, totalBps := l.liveBpsLocked(now)
	l.mu.Unlock()
	return totalBps
}

// Snapshot builds a consistent stats snapshot for /api/stats or the aggregate-only status page.
func (l *StatsLedger) Snapshot(opts SnapshotOptions) StatsSnapshot {
	days := opts.Days
	if days <= 0 {
		days = defaultStatsDays
	}
	if days > maxDailyBuckets {
		days = maxDailyBuckets
	}

	now := l.now()
	l.mu.Lock()
	defer l.mu.Unlock()

	l.ensureDayLocked(now)
	l.flushDurationsLocked(now)
	l.pruneDailyLocked(now)

	uptimeSec := int64(now.Sub(l.startedAt).Seconds())
	if uptimeSec < 0 {
		uptimeSec = 0
	}

	upBps, downBps, totalBps := l.liveBpsLocked(now)
	live := opts.Live
	live.UploadBps = upBps
	live.DownloadBps = downBps
	live.TotalBps = totalBps
	quotaBytes := opts.Policy.MonthlyQuotaBytes
	quotaExceeded := quotaBytes > 0 && l.monthBytesVal >= quotaBytes
	softThreshold := SoftDrainThresholdBytes(quotaBytes)
	quotaDraining := quotaBytes > 0 && !quotaExceeded && l.monthBytesVal >= softThreshold
	live.QuotaDraining = quotaDraining
	live.QuotaExceeded = quotaExceeded

	curMonth := CurrentMonthStats{
		Month:            l.monthKey,
		BillingDay:       l.billingDay,
		CycleStart:       l.cycleStart,
		CycleEnd:         l.cycleEnd,
		SoftThresholdPct: SoftDrainThresholdPct,
		Bytes:            l.monthBytesVal,
		Upload:           l.monthUpload,
		Download:         l.monthDownload,
		CDNBytes:         l.monthCDN,
		QuotaBytes:       quotaBytes,
		Draining:         quotaDraining,
		Exceeded:         quotaExceeded,
	}

	todayUTC := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC)
	dailySlice := make([]DailyStats, 0, days)
	windowDayKeys := make([]string, 0, days)
	for i := days - 1; i >= 0; i-- {
		dayKey := todayUTC.AddDate(0, 0, -i).Format("2006-01-02")
		windowDayKeys = append(windowDayKeys, dayKey)
		if b, ok := l.daily[dayKey]; ok {
			cp := *b
			cp.Day = dayKey
			dailySlice = append(dailySlice, cp)
		} else {
			dailySlice = append(dailySlice, DailyStats{Day: dayKey})
		}
	}

	snap := StatsSnapshot{
		SchemaVersion: statsSchemaVersion,
		NodeID:        l.nodeID,
		Version:       Version,
		StartedAt:     l.startedAt.UTC().Format(time.RFC3339),
		UptimeSeconds: uptimeSec,
		Live:          live,
		Policy:        opts.Policy,
		CurrentMonth:  curMonth,
		Totals:        l.totals,
		Daily:         dailySlice,
	}

	if l.adminHostStats && opts.IncludeHosts {
		snap.HostStatsEnabled = true
		hosts := l.buildHostSnapshotsLocked(windowDayKeys, opts.DisabledHosts)
		snap.Hosts = &hosts
		snap.DailyTopHosts = l.buildDailyTopHostsLocked(windowDayKeys, opts.DisabledHosts)
		if opts.Day != "" {
			bd := l.buildDayBreakdownLocked(opts.Day, opts.DisabledHosts)
			snap.DayBreakdown = &bd
		}
		todayAccounts := l.buildAccountDaySnapshotsLocked(l.todayKey, 0)
		snap.AccountUsersToday = &todayAccounts
		snap.DailyTopAccounts = l.buildDailyTopAccountsLocked(windowDayKeys)
	}

	return snap
}

func (l *StatsLedger) buildAccountDaySnapshotsLocked(dayKey string, limit int) []AccountUserStatsSnapshot {
	out := make([]AccountUserStatsSnapshot, 0)
	for userID, a := range l.accounts {
		ad, ok := a.Daily[dayKey]
		if !ok {
			continue
		}
		if ad.Bytes == 0 && ad.Connections == 0 && ad.QuotaCount == 0 {
			continue
		}
		tier := ad.Tier
		if tier == "" {
			tier = a.Tier
		}
		out = append(out, AccountUserStatsSnapshot{
			UserID:      userID,
			Tier:        tier,
			Bytes:       ad.Bytes,
			Upload:      ad.Upload,
			Download:    ad.Download,
			Connections: ad.Connections,
			QuotaCount:  ad.QuotaCount,
		})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Bytes != out[j].Bytes {
			return out[i].Bytes > out[j].Bytes
		}
		if out[i].Connections != out[j].Connections {
			return out[i].Connections > out[j].Connections
		}
		return out[i].UserID < out[j].UserID
	})
	if limit > 0 && len(out) > limit {
		out = out[:limit]
	}
	return out
}

func (l *StatsLedger) buildDailyTopAccountsLocked(windowDayKeys []string) map[string][]AccountUserStatsSnapshot {
	result := make(map[string][]AccountUserStatsSnapshot)
	for _, dayKey := range windowDayKeys {
		entries := l.buildAccountDaySnapshotsLocked(dayKey, maxDailyTopHosts)
		if len(entries) > 0 {
			result[dayKey] = entries
		}
	}
	return result
}

func (l *StatsLedger) buildHostSnapshotsLocked(windowDayKeys []string, disabled map[string]DisabledHostEntry) []HostStatsSnapshot {
	// Include any disabled hosts that may not have connected yet so ops can see and re-enable them.
	seen := make(map[string]struct{}, len(l.hosts)+len(disabled))
	out := make([]HostStatsSnapshot, 0, len(l.hosts)+len(disabled))

	for hostID, h := range l.hosts {
		seen[hostID] = struct{}{}
		entry := HostStatsSnapshot{
			HostID:           h.HostID,
			Online:           h.onlineSessions > 0,
			AppVersion:       h.AppVersion,
			ActiveClients:    h.activeClients,
			Bytes:            h.Bytes,
			Upload:           h.Upload,
			Download:         h.Download,
			OnlineMs:         h.OnlineMs,
			ClientMs:         h.ClientMs,
			Connections:      h.Connections,
			Reconnects:       h.Reconnects,
			QuotaCount:       h.QuotaCount,
			LastOnlineAt:     h.LastOnlineAt,
			LastOfflineAt:    h.LastOfflineAt,
			LastClientAt:     h.LastClientAt,
			DisconnectReason: h.DisconnectReason,
		}
		if d, ok := disabled[hostID]; ok {
			entry.Disabled = true
			entry.DisabledReason = d.Reason
		}
		if td, ok := h.Daily[l.todayKey]; ok {
			entry.TodayBytes = td.Bytes
		}
		for _, dayKey := range windowDayKeys {
			if dd, ok := h.Daily[dayKey]; ok {
				entry.WindowBytes += dd.Bytes
				entry.WindowUpload += dd.Upload
				entry.WindowDownload += dd.Download
				entry.WindowConnections += dd.Connections
				entry.WindowOnlineMs += dd.OnlineMs
				entry.WindowClientMs += dd.ClientMs
			}
		}
		out = append(out, entry)
	}

	for hostID, d := range disabled {
		if _, ok := seen[hostID]; ok {
			continue
		}
		out = append(out, HostStatsSnapshot{
			HostID:         hostID,
			Disabled:       true,
			DisabledReason: d.Reason,
		})
	}

	sort.Slice(out, func(i, j int) bool {
		if out[i].Online != out[j].Online {
			return out[i].Online
		}
		if out[i].Bytes != out[j].Bytes {
			return out[i].Bytes > out[j].Bytes
		}
		return out[i].HostID < out[j].HostID
	})
	return out
}

func (l *StatsLedger) buildDayBreakdownLocked(dayKey string, disabled map[string]DisabledHostEntry) DayHostBreakdown {
	var entries []DayHostRankEntry
	var totalBytes int64
	for hostID, h := range l.hosts {
		dd, ok := h.Daily[dayKey]
		if !ok {
			continue
		}
		if dd.Bytes == 0 && dd.Connections == 0 && dd.OnlineMs == 0 && dd.ClientMs == 0 && dd.QuotaCount == 0 {
			continue
		}
		totalBytes += dd.Bytes
		_, isDisabled := disabled[hostID]
		entries = append(entries, DayHostRankEntry{
			HostID:      hostID,
			Online:      h.onlineSessions > 0,
			AppVersion:  h.AppVersion,
			Disabled:    isDisabled,
			Bytes:       dd.Bytes,
			Upload:      dd.Upload,
			Download:    dd.Download,
			Connections: dd.Connections,
			OnlineMs:    dd.OnlineMs,
			ClientMs:    dd.ClientMs,
			QuotaCount:  dd.QuotaCount,
		})
	}
	sort.Slice(entries, func(i, j int) bool {
		if entries[i].Bytes != entries[j].Bytes {
			return entries[i].Bytes > entries[j].Bytes
		}
		if entries[i].Connections != entries[j].Connections {
			return entries[i].Connections > entries[j].Connections
		}
		return entries[i].HostID < entries[j].HostID
	})
	totalHosts := len(entries)
	if len(entries) > maxDailyTopHosts {
		entries = entries[:maxDailyTopHosts]
	}
	if entries == nil {
		entries = []DayHostRankEntry{}
	}
	return DayHostBreakdown{
		Day:        dayKey,
		TotalBytes: totalBytes,
		TotalHosts: totalHosts,
		TopHosts:   entries,
	}
}

func (l *StatsLedger) buildDailyTopHostsLocked(windowDayKeys []string, disabled map[string]DisabledHostEntry) map[string][]DayHostRankEntry {
	result := make(map[string][]DayHostRankEntry)
	for _, dayKey := range windowDayKeys {
		bd := l.buildDayBreakdownLocked(dayKey, disabled)
		if len(bd.TopHosts) > 0 {
			result[dayKey] = bd.TopHosts
		}
	}
	return result
}

// Save atomically persists dirty stats to <dataDir>/stats.json (and host-stats.json when opt-in enabled).
func (l *StatsLedger) Save() error {
	if l.dataDir == "" {
		return nil
	}

	l.saveMu.Lock()
	defer l.saveMu.Unlock()

	now := l.now()
	l.mu.Lock()
	l.ensureDayLocked(now)
	l.flushDurationsLocked(now)
	l.pruneDailyLocked(now)

	needStats := l.dirty || !l.everSaved
	needHosts := l.adminHostStats && l.hostsDirty

	var statsPayload []byte
	var hostsPayload []byte
	var marshalErr error

	if needStats {
		dailyCopy := make(map[string]*DailyStats, len(l.daily))
		for k, v := range l.daily {
			cp := *v
			cp.Day = k
			dailyCopy[k] = &cp
		}
		fileObj := persistedStatsFile{
			SchemaVersion: statsSchemaVersion,
			NodeID:        l.nodeID,
			SavedAt:       now.Format(time.RFC3339),
			Totals:        l.totals,
			Daily:         dailyCopy,
		}
		statsPayload, marshalErr = json.MarshalIndent(fileObj, "", "  ")
		if marshalErr == nil {
			statsPayload = append(statsPayload, '\n')
			l.dirty = false
		}
	}

	if marshalErr == nil && needHosts {
		hostsCopy := make(map[string]*persistedHostRecord, len(l.hosts))
		for k, h := range l.hosts {
			rec := h.persistedHostRecord
			rec.Daily = make(map[string]*HostDailyStats, len(h.Daily))
			for dk, dv := range h.Daily {
				dcp := *dv
				rec.Daily[dk] = &dcp
			}
			hostsCopy[k] = &rec
		}
		var accountsCopy map[string]*persistedAccountRecord
		if len(l.accounts) > 0 {
			accountsCopy = make(map[string]*persistedAccountRecord, len(l.accounts))
			for uid, a := range l.accounts {
				arec := *a
				arec.Daily = make(map[string]*AccountUserDailyStats, len(a.Daily))
				for dk, dv := range a.Daily {
					dcp := *dv
					arec.Daily[dk] = &dcp
				}
				accountsCopy[uid] = &arec
			}
		}
		hFile := persistedHostStatsFile{
			SchemaVersion: statsSchemaVersion,
			SavedAt:       now.Format(time.RFC3339),
			Hosts:         hostsCopy,
			Accounts:      accountsCopy,
		}
		hostsPayload, marshalErr = json.MarshalIndent(hFile, "", "  ")
		if marshalErr == nil {
			hostsPayload = append(hostsPayload, '\n')
			l.hostsDirty = false
		}
	}
	l.mu.Unlock()

	if marshalErr != nil {
		return fmt.Errorf("marshal stats: %w", marshalErr)
	}

	if len(statsPayload) > 0 {
		if err := writeFileAtomic(filepath.Join(l.dataDir, "stats.json"), statsPayload, 0o600); err != nil {
			l.mu.Lock()
			l.dirty = true
			if len(hostsPayload) > 0 {
				l.hostsDirty = true
			}
			l.mu.Unlock()
			return fmt.Errorf("persist stats.json: %w", err)
		}
		l.mu.Lock()
		l.everSaved = true
		l.mu.Unlock()
	}

	if len(hostsPayload) > 0 {
		if err := writeFileAtomic(filepath.Join(l.dataDir, "host-stats.json"), hostsPayload, 0o600); err != nil {
			l.mu.Lock()
			l.hostsDirty = true
			l.mu.Unlock()
			return fmt.Errorf("persist host-stats.json: %w", err)
		}
	}

	return nil
}

func (l *StatsLedger) loadFromDisk() error {
	statsPath := filepath.Join(l.dataDir, "stats.json")
	if raw, err := os.ReadFile(statsPath); err == nil {
		var f persistedStatsFile
		if err := json.Unmarshal(raw, &f); err != nil {
			return fmt.Errorf("parse %s: %w", statsPath, err)
		}
		l.nodeID = strings.TrimSpace(f.NodeID)
		l.totals = f.Totals
		if f.Daily != nil {
			for k, v := range f.Daily {
				if v == nil || len(k) != 10 {
					continue
				}
				cp := *v
				cp.Day = k
				l.daily[k] = &cp
			}
		}
		l.everSaved = true
	} else if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("read %s: %w", statsPath, err)
	}

	if !l.adminHostStats {
		return nil
	}

	hostsPath := filepath.Join(l.dataDir, "host-stats.json")
	if raw, err := os.ReadFile(hostsPath); err == nil {
		var f persistedHostStatsFile
		if err := json.Unmarshal(raw, &f); err != nil {
			return fmt.Errorf("parse %s: %w", hostsPath, err)
		}
		for hostID, rec := range f.Hosts {
			if rec == nil || hostID == "" {
				continue
			}
			cp := *rec
			cp.HostID = hostID
			if cp.Daily == nil {
				cp.Daily = make(map[string]*HostDailyStats)
			}
			l.hosts[hostID] = &hostRuntimeRecord{
				persistedHostRecord: cp,
			}
		}
		for userID, arec := range f.Accounts {
			if arec == nil || userID == "" {
				continue
			}
			cp := *arec
			cp.UserID = userID
			if cp.Daily == nil {
				cp.Daily = make(map[string]*AccountUserDailyStats)
			}
			l.accounts[userID] = &cp
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("read %s: %w", hostsPath, err)
	}

	return nil
}

// writeFileAtomic writes data to a temporary file in the target directory, syncs, chmods, closes, and renames it.
func writeFileAtomic(targetPath string, data []byte, perm os.FileMode) error {
	dir := filepath.Dir(targetPath)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, "."+filepath.Base(targetPath)+".tmp-*")
	if err != nil {
		return err
	}
	tmpPath := f.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()

	if err := f.Chmod(perm); err != nil {
		_ = f.Close()
		return err
	}
	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, targetPath); err != nil {
		return err
	}
	cleanup = false
	return nil
}
