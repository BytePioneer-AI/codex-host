package relay

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"math"
	"mime"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
)

const fallbackShellHTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>CodexHost Relay v2</title>
<style>
body{margin:0;min-height:100vh;display:grid;place-items:center;font-family:ui-sans-serif,system-ui,-apple-system,sans-serif;background:#0f1115;color:#e6e8ec}
main{max-width:460px;padding:24px;border:1px solid #262b36;border-radius:12px;background:#161a22}
h1{margin:0 0 8px;font-size:18px}
p{margin:0;color:#9aa3b2;font-size:14px;line-height:1.5}
code{color:#d5dce6}
</style>
</head>
<body>
<main>
<h1>CodexHost Relay v2</h1>
<p>Stateless end-to-end encrypted relay is running. Inspect <code>/v2/info</code> or <code>/healthz</code> for status.</p>
</main>
</body>
</html>
`

// Server implements the stateless Relay v2 HTTP and WebSocket server.
type Server struct {
	cfg               Config
	accessKey         string
	accessKeyRequired bool
	upgrader          websocket.Upgrader

	mu                      sync.Mutex
	draining                bool
	hosts                   map[string]*hostSession
	hostPairCounts          map[string]int
	pendingPairs            map[string]*pendingPair
	pendingAccountPairs     map[string]*pendingAccountPair
	pendingAccountFinalizes map[string]*pendingAccountFinalize
	activePairs             map[*activePair]struct{}

	activeConns atomic.Int64
	wg          sync.WaitGroup

	stats           *StatsLedger
	policy          *PolicyManager
	accountVerifier *AccountTokenVerifier
	nodes           *NodeCatalog
	apns       *APNSGateway
	statusPath string
	stopFlush  chan struct{}
	flushDone  chan struct{}
	stopOnce   sync.Once

	softDrainMu          sync.Mutex
	softDrainBroadcasted atomic.Bool
	softDrainWG          sync.WaitGroup

	adminPolicyMu sync.Mutex

	selfUpdateMu          sync.Mutex
	selfUpdateInFlight    bool
	selfUpdateTriggeredAt time.Time

	embeddedMu    sync.RWMutex
	embeddedCache map[string]*cachedEmbeddedAsset
}

type countingResponseWriter struct {
	http.ResponseWriter
	n int64
}

func (c *countingResponseWriter) Write(p []byte) (int, error) {
	n, err := c.ResponseWriter.Write(p)
	c.n += int64(n)
	return n, err
}

func (c *countingResponseWriter) Unwrap() http.ResponseWriter {
	return c.ResponseWriter
}

type cachedEmbeddedAsset struct {
	contentType  string
	cacheControl string
	etag         string
	raw          []byte
	gzip         []byte
}

// NewServer creates a Relay v2 Server from cfg.
// If cfg.Open is false and cfg.AccessKey is empty, the key is loaded from or created in cfg.DataDir.
func NewServer(cfg Config) (*Server, error) {
	if cfg.SoftMaxConns < 0 {
		return nil, fmt.Errorf("soft max conns must be non-negative")
	}
	if cfg.SoftBandwidthBps < 0 {
		return nil, fmt.Errorf("soft bandwidth must be non-negative")
	}
	if cfg.AccountDailyQuotaBytes < 0 {
		return nil, fmt.Errorf("account daily quota must be non-negative")
	}
	cfg.normalize()
	if err := ValidateBillingDay(cfg.BillingDay); err != nil {
		return nil, err
	}
	accountVerifier, err := NewAccountTokenVerifier(cfg.AccountPubkeys, cfg.AccountIssuer, cfg.Now)
	if err != nil {
		return nil, err
	}
	statusPath, err := NormalizeStatusPath(cfg.StatusPath)
	if err != nil {
		return nil, err
	}
	accessKey, required, err := ResolveAccessKey(cfg)
	if err != nil {
		return nil, err
	}
	stats, err := NewStatsLedger(cfg.DataDir, cfg.AdminHostStats, cfg.Now)
	if err != nil {
		return nil, err
	}
	policy, err := NewPolicyManagerWithAccountQuota(cfg.DataDir, cfg.RateBytesPerSec, cfg.DailyQuotaBytes, cfg.AccountDailyQuotaBytes, cfg.MonthlyQuotaBytes, cfg.BillingDay, cfg.Now)
	if err != nil {
		return nil, err
	}
	stats.SetBillingDay(policy.BillingDay())

	s := &Server{
		cfg:               cfg,
		accessKey:         accessKey,
		accessKeyRequired: required,
		upgrader: websocket.Upgrader{
			ReadBufferSize:  65536,
			WriteBufferSize: 65536,
			WriteBufferPool: &sync.Pool{},
			CheckOrigin: func(*http.Request) bool {
				return true
			},
		},
		hosts:                   make(map[string]*hostSession),
		hostPairCounts:          make(map[string]int),
		pendingPairs:            make(map[string]*pendingPair),
		pendingAccountPairs:     make(map[string]*pendingAccountPair),
		pendingAccountFinalizes: make(map[string]*pendingAccountFinalize),
		activePairs:             make(map[*activePair]struct{}),
		stats:           stats,
		policy:          policy,
		accountVerifier: accountVerifier,
		statusPath:      statusPath,
		embeddedCache:   preloadEmbeddedAssets(cfg.EmbeddedWebFS),
	}

	nodesCatalog, err := NewNodeCatalog(cfg.NodesFile, cfg.Now, s.logOperationalError)
	if err != nil {
		return nil, err
	}
	s.nodes = nodesCatalog

	apnsGateway, err := NewAPNSGateway(cfg)
	if err != nil {
		return nil, err
	}
	s.apns = apnsGateway

	if cfg.DataDir != "" {
		s.stopFlush = make(chan struct{})
		s.flushDone = make(chan struct{})
		go s.runStatsFlusher()
	}

	return s, nil
}

func (s *Server) runStatsFlusher() {
	defer close(s.flushDone)
	ticker := time.NewTicker(s.cfg.StatsFlushInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ticker.C:
			if err := s.stats.Save(); err != nil {
				s.logOperationalError("periodic stats save failed", err)
			}
			s.policy.PruneIdleLimiters()
		case <-s.stopFlush:
			return
		}
	}
}

func (s *Server) logOperationalError(contextMsg string, err error) {
	if s.cfg.ErrorWriter == nil || err == nil {
		return
	}
	_, _ = fmt.Fprintf(s.cfg.ErrorWriter, "codexhost-relay-v2: %s: %v\n", contextMsg, err)
}

func (s *Server) stopBackgroundAndSave() error {
	s.stopOnce.Do(func() {
		if s.stopFlush != nil {
			close(s.stopFlush)
			<-s.flushDone
		}
	})
	s.softDrainWG.Wait()
	if err := s.stats.Save(); err != nil {
		s.logOperationalError("final stats save failed", err)
		return err
	}
	return nil
}

// SaveStats flushes and persists current metrics to disk immediately.
func (s *Server) SaveStats() error {
	return s.stats.Save()
}

// NodeID returns the stable random node identifier persisted in stats.json.
func (s *Server) NodeID() string {
	return s.stats.NodeID()
}

func (s *Server) isMonthlyQuotaExceeded() bool {
	quota := s.policy.MonthlyQuotaBytes()
	return quota > 0 && s.stats.CurrentMonthBytes() >= quota
}

func (s *Server) isMonthlyQuotaDraining() bool {
	quota := s.policy.MonthlyQuotaBytes()
	if quota <= 0 {
		if s.softDrainBroadcasted.Load() {
			s.softDrainMu.Lock()
			s.softDrainBroadcasted.Store(false)
			s.softDrainMu.Unlock()
		}
		return false
	}
	used := s.stats.CurrentMonthBytes()
	if used < SoftDrainThresholdBytes(quota) {
		if s.softDrainBroadcasted.Load() {
			s.softDrainMu.Lock()
			s.softDrainBroadcasted.Store(false)
			s.softDrainMu.Unlock()
		}
		return false
	}
	return used < quota
}

func (s *Server) syncSoftDrainState() {
	quota := s.policy.MonthlyQuotaBytes()
	if quota <= 0 {
		if s.softDrainBroadcasted.Load() {
			s.softDrainMu.Lock()
			s.softDrainBroadcasted.Store(false)
			s.softDrainMu.Unlock()
		}
		return
	}
	used := s.stats.CurrentMonthBytes()
	if used < SoftDrainThresholdBytes(quota) {
		if s.softDrainBroadcasted.Load() {
			s.softDrainMu.Lock()
			s.softDrainBroadcasted.Store(false)
			s.softDrainMu.Unlock()
		}
		return
	}
	if used >= quota {
		return
	}

	s.softDrainMu.Lock()
	if s.softDrainBroadcasted.Load() {
		s.softDrainMu.Unlock()
		return
	}
	s.softDrainBroadcasted.Store(true)
	s.softDrainMu.Unlock()

	s.broadcastSoftDrain()
}

const (
	softDrainBroadcastMaxWorkers = 16
	softDrainBroadcastTimeout    = 5 * time.Second
)

func (s *Server) broadcastSoftDrain() {
	s.mu.Lock()
	if s.draining {
		s.mu.Unlock()
		return
	}
	// Notify host control channels with a non-disconnecting quota_warning frame.
	// Active data tunnels and standby sockets stay untouched so existing clients
	// continue seamlessly until the 100% hard cap.
	sockets := make([]*wsConn, 0, len(s.hosts))
	for _, h := range s.hosts {
		sockets = append(sockets, h.conn)
	}
	s.mu.Unlock()

	if len(sockets) == 0 {
		return
	}

	s.softDrainWG.Add(1)
	go func(targets []*wsConn) {
		defer s.softDrainWG.Done()
		deadline := time.Now().Add(softDrainBroadcastTimeout)
		workers := softDrainBroadcastMaxWorkers
		if len(targets) < workers {
			workers = len(targets)
		}
		jobs := make(chan *wsConn, len(targets))
		for _, c := range targets {
			jobs <- c
		}
		close(jobs)

		var wg sync.WaitGroup
		wg.Add(workers)
		for range workers {
			go func() {
				defer wg.Done()
				for c := range jobs {
					if time.Now().After(deadline) {
						return
					}
					c.SendQuotaWarning(SoftDrainRetryAfterMs, "monthly_quota_draining", deadline)
				}
			}()
		}
		wg.Wait()
	}(sockets)
}

// SetAccountPubkeys hot-rotates the Ed25519 public keys used to verify relayTokens.
func (s *Server) SetAccountPubkeys(spec string) error {
	if s.accountVerifier == nil {
		return nil
	}
	return s.accountVerifier.SetPubkeys(spec)
}

func quotaSubjectForHost(hostID string) string {
	if hostID == "" {
		return ""
	}
	return "h:" + hostID
}

func quotaSubjectForUser(userID string) string {
	if userID == "" {
		return ""
	}
	return "u:" + userID
}

func (s *Server) accountNowUnix() int64 {
	if s != nil && s.accountVerifier != nil && s.accountVerifier.nowFn != nil {
		return s.accountVerifier.nowFn().UTC().Unix()
	}
	return time.Now().UTC().Unix()
}

func (s *Server) resolveQuotaTarget(hostID string, host *hostSession, clientAuth *AccountClaims) (subject string, dailyQuota int64, rateLimit int64, tier string) {
	nowUnix := s.accountNowUnix()
	if claims, ok := host.getAccountAuth(); ok && !claims.isExpiredAt(nowUnix) {
		daily := claims.DailyQuotaBytes
		if daily <= 0 {
			daily = s.policy.AccountDailyQuotaBytes()
		}
		rate := claims.RateBytesPerSec
		if rate <= 0 {
			rate = s.policy.RateBytesPerSec()
		}
		return quotaSubjectForUser(claims.UserID), daily, rate, claims.Tier
	}
	if clientAuth != nil && clientAuth.UserID != "" && !clientAuth.isExpiredAt(nowUnix) {
		daily := clientAuth.DailyQuotaBytes
		if daily <= 0 {
			daily = s.policy.AccountDailyQuotaBytes()
		}
		rate := clientAuth.RateBytesPerSec
		if rate <= 0 {
			rate = s.policy.RateBytesPerSec()
		}
		return quotaSubjectForUser(clientAuth.UserID), daily, rate, clientAuth.Tier
	}
	return quotaSubjectForHost(hostID), s.policy.DailyQuotaBytes(), s.policy.RateBytesPerSec(), ""
}

func (s *Server) resolvePairQuotaTarget(p *activePair) (subject string, dailyQuota int64, rateLimit int64, tier string) {
	if p == nil {
		return "", 0, 0, ""
	}
	return s.resolveQuotaTarget(p.hostID, p.hostSession, p.clientAuth)
}

func (s *Server) isSubjectDailyQuotaExceeded(subject string, dailyQuota int64) bool {
	return dailyQuota > 0 && subject != "" && s.stats.SubjectTodayBytes(subject) >= dailyQuota
}

func (s *Server) closeActivePairsForMonthlyQuota(exclude *activePair) {
	s.mu.Lock()
	var toClose []*activePair
	for p := range s.activePairs {
		if p == exclude {
			continue
		}
		toClose = append(toClose, p)
	}
	s.mu.Unlock()
	s.closeQuotaPairs(toClose, "monthly_quota_exceeded")
}

func (s *Server) closeActivePairsForDailyQuotaSubject(subject string, exclude *activePair) {
	if subject == "" {
		return
	}
	s.mu.Lock()
	var toClose []*activePair
	for p := range s.activePairs {
		if p == exclude {
			continue
		}
		pairSubj, _, _, _ := s.resolvePairQuotaTarget(p)
		if pairSubj == subject {
			toClose = append(toClose, p)
		}
	}
	s.mu.Unlock()
	s.closeQuotaPairsForSubject(toClose, subject, "daily_quota_exceeded")
}

func (s *Server) closeQuotaPairs(pairs []*activePair, reason string) {
	s.closeQuotaPairsForSubject(pairs, "", reason)
}

func (s *Server) closeQuotaPairsForSubject(pairs []*activePair, subject, reason string) {
	if len(pairs) == 0 {
		return
	}
	workers := softDrainBroadcastMaxWorkers
	if len(pairs) < workers {
		workers = len(pairs)
	}
	jobs := make(chan *activePair, len(pairs))
	for _, p := range pairs {
		subj := subject
		if subj == "" {
			subj, _, _, _ = s.resolvePairQuotaTarget(p)
		}
		s.stats.RecordSubjectQuotaRejected(p.hostID, subj)
		if p.cancel != nil {
			p.cancel()
		}
		jobs <- p
	}
	close(jobs)

	var wg sync.WaitGroup
	wg.Add(workers)
	for range workers {
		go func() {
			defer wg.Done()
			for p := range jobs {
				closePairWithCode(p.client, p.host, CloseTooMany, reason)
			}
		}()
	}
	wg.Wait()
}

func (s *Server) isHighLoad() bool {
	maxC := int64(s.cfg.MaxConns)
	if maxC <= 0 {
		return false
	}
	threshold := (maxC * 3) / 4
	if threshold < 1 {
		threshold = 1
	}
	return s.activeConns.Load() >= threshold
}

func writeBusyRejection(w http.ResponseWriter, status int, msg string) {
	w.Header().Set("Retry-After", "5")
	http.Error(w, msg, status)
}

func (s *Server) isHostDailyQuotaExceeded(hostID string) bool {
	quota := s.policy.DailyQuotaBytes()
	return quota > 0 && s.stats.HostTodayBytes(hostID) >= quota
}

func (s *Server) liveStats() LiveStats {
	s.mu.Lock()
	onlineHosts := len(s.hosts)
	activePairs := len(s.activePairs)
	standbyConns := 0
	for _, h := range s.hosts {
		standbyConns += len(h.standby)
	}
	s.mu.Unlock()

	return LiveStats{
		OnlineHosts:  onlineHosts,
		ActivePairs:  activePairs,
		StandbyConns: standbyConns,
		ActiveConns:  s.activeConns.Load(),
		MaxConns:     s.cfg.MaxConns,
	}
}

// StatsSnapshot returns a point-in-time node metrics snapshot.
// Per-host fields are included only when both cfg.AdminHostStats and includeHosts are true.
func (s *Server) StatsSnapshot(days int, day string, includeHosts bool) StatsSnapshot {
	opts := SnapshotOptions{
		Days:         days,
		Day:          day,
		Live:         s.liveStats(),
		Policy:       s.policy.Snapshot(),
		IncludeHosts: includeHosts && s.cfg.AdminHostStats,
	}
	if opts.IncludeHosts {
		opts.DisabledHosts = s.policy.DisabledHostsCopy()
	}
	return s.stats.Snapshot(opts)
}

// DisconnectHost closes all active control, standby, pending, and paired connections for hostID.
func (s *Server) DisconnectHost(hostID string, code int, reason string) {
	var sockets []*wsConn
	var pendingList []*pendingPair
	var pairs []*activePair

	s.mu.Lock()
	if h, ok := s.hosts[hostID]; ok {
		h.setDisconnectReason(reason)
		delete(s.hosts, hostID)
		sockets = append(sockets, h.conn)
		for _, slot := range h.standby {
			sockets = append(sockets, slot.conn)
		}
		h.standby = nil
	}
	for token, p := range s.pendingPairs {
		if p.hostID == hostID {
			delete(s.pendingPairs, token)
			pendingList = append(pendingList, p)
			sockets = append(sockets, p.client)
		}
	}
	for p := range s.activePairs {
		if p.hostID == hostID {
			pairs = append(pairs, p)
		}
	}
	s.mu.Unlock()

	for _, p := range pairs {
		if p.cancel != nil {
			p.cancel()
		}
		closePairWithCode(p.client, p.host, code, reason)
	}
	for _, c := range sockets {
		c.CloseWithCode(code, reason)
	}
	for _, p := range pendingList {
		p.cancelOffline()
	}
}

func (s *Server) enforceHostActiveQuotas(hostID string) {
	if hostID == "" {
		return
	}
	type pairClose struct {
		pair    *activePair
		subject string
		reason  string
	}
	var toClose []pairClose

	s.mu.Lock()
	for p := range s.activePairs {
		if p.hostID != hostID {
			continue
		}
		subj, dailyQuota, _, _ := s.resolvePairQuotaTarget(p)
		if dailyQuota > 0 && s.stats.SubjectTodayBytes(subj) >= dailyQuota {
			toClose = append(toClose, pairClose{pair: p, subject: subj, reason: "daily_quota_exceeded"})
		}
	}
	s.mu.Unlock()

	for _, item := range toClose {
		s.stats.RecordSubjectQuotaRejected(item.pair.hostID, item.subject)
		if item.pair.cancel != nil {
			item.pair.cancel()
		}
		closePairWithCode(item.pair.client, item.pair.host, CloseTooMany, item.reason)
	}
}

// EnforceActiveQuotas updates soft-drain state and closes any active data tunnels
// that violate newly lowered hard quota policies.
func (s *Server) EnforceActiveQuotas() {
	s.syncSoftDrainState()
	monthlyExceeded := s.isMonthlyQuotaExceeded()

	type pairClose struct {
		pair    *activePair
		subject string
		reason  string
	}
	var toClose []pairClose

	s.mu.Lock()
	for p := range s.activePairs {
		subj, dailyQuota, _, _ := s.resolvePairQuotaTarget(p)
		if monthlyExceeded {
			toClose = append(toClose, pairClose{pair: p, subject: subj, reason: "monthly_quota_exceeded"})
		} else if dailyQuota > 0 && s.stats.SubjectTodayBytes(subj) >= dailyQuota {
			toClose = append(toClose, pairClose{pair: p, subject: subj, reason: "daily_quota_exceeded"})
		}
	}
	s.mu.Unlock()

	for _, item := range toClose {
		s.stats.RecordSubjectQuotaRejected(item.pair.hostID, item.subject)
		if item.pair.cancel != nil {
			item.pair.cancel()
		}
		closePairWithCode(item.pair.client, item.pair.host, CloseTooMany, item.reason)
	}
}

// AccessKey returns the effective access key (empty in open mode).
func (s *Server) AccessKey() string {
	return s.accessKey
}

// AccessKeyRequired reports whether /v2/host requires a valid access key.
func (s *Server) AccessKeyRequired() bool {
	return s.accessKeyRequired
}

// ActiveConns returns the current number of active WebSocket connections.
func (s *Server) ActiveConns() int64 {
	return s.activeConns.Load()
}

// ServeHTTP dispatches HTTP and WebSocket endpoints.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if s.isDraining() {
		writeBusyRejection(w, http.StatusServiceUnavailable, "server draining")
		return
	}

	p := r.URL.Path
	switch {
	case p == "/healthz":
		s.handleHealthz(w, r)
		return
	case p == "/v2/info":
		s.handleInfo(w, r)
		return
	case p == "/v2/nodes.json":
		s.handleNodes(w, r)
		return
	case p == "/v2/push/apns":
		s.handleAPNSPush(w, r)
		return
	case p == "/v2/admin/self-update":
		s.handleRemoteSelfUpdate(w, r)
		return
	case p == "/v2/account/hosts":
		s.handleAccountHosts(w, r)
		return
	case strings.HasPrefix(p, "/v2/account/pair/"):
		s.handleAccountPairRoute(w, r, strings.TrimPrefix(p, "/v2/account/pair/"))
		return
	case p == "/v2/host":
		s.handleHost(w, r)
		return
	case strings.HasPrefix(p, "/v2/connect/"):
		hostID := strings.TrimPrefix(p, "/v2/connect/")
		if hostID == "" || strings.Contains(hostID, "/") {
			http.NotFound(w, r)
			return
		}
		s.handleConnect(w, r, hostID)
		return
	case strings.HasPrefix(p, "/v2/accept/"):
		rest := strings.TrimPrefix(p, "/v2/accept/")
		parts := strings.Split(rest, "/")
		if len(parts) != 2 || parts[0] == "" || parts[1] == "" {
			http.NotFound(w, r)
			return
		}
		s.handleAccept(w, r, parts[0], parts[1])
		return
	case strings.HasPrefix(p, "/v2/standby/"):
		hostID := strings.TrimPrefix(p, "/v2/standby/")
		if hostID == "" || strings.Contains(hostID, "/") {
			http.NotFound(w, r)
			return
		}
		s.handleStandby(w, r, hostID)
		return
	case p == "/v2" || strings.HasPrefix(p, "/v2/"):
		http.NotFound(w, r)
		return
	case s.statusPath != "" && (p == s.statusPath || strings.TrimSuffix(p, "/") == s.statusPath):
		s.handleStatusPage(w, r)
		return
	default:
		s.handleWebShell(w, r)
	}
}

func setCORSHeaders(w http.ResponseWriter) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
	w.Header().Set("Access-Control-Allow-Headers", "*")
}

func wantsJSONHealthz(r *http.Request) bool {
	if strings.EqualFold(strings.TrimSpace(r.URL.Query().Get("format")), "json") {
		return true
	}
	accept := r.Header.Get("Accept")
	if accept == "" {
		return false
	}
	for _, part := range strings.Split(accept, ",") {
		fields := strings.Split(part, ";")
		mediaType := strings.ToLower(strings.TrimSpace(fields[0]))
		if mediaType != "application/json" && !strings.HasSuffix(mediaType, "+json") {
			continue
		}
		rejected := false
		for _, param := range fields[1:] {
			kv := strings.SplitN(strings.TrimSpace(param), "=", 2)
			if len(kv) == 2 && strings.ToLower(strings.TrimSpace(kv[0])) == "q" {
				if q, err := strconv.ParseFloat(strings.TrimSpace(kv[1]), 64); err == nil && q <= 0 {
					rejected = true
				}
			}
		}
		if !rejected {
			return true
		}
	}
	return false
}

func (s *Server) effectiveSoftMaxConns() int64 {
	if s.cfg.SoftMaxConns > 0 {
		return int64(s.cfg.SoftMaxConns)
	}
	if s.cfg.MaxConns > 0 {
		return int64(math.Ceil(float64(s.cfg.MaxConns) * 0.85))
	}
	return 0
}

func (s *Server) healthStatus() HealthzResponse {
	activeConns := s.activeConns.Load()
	draining := s.isDraining()
	quotaDraining := s.isMonthlyQuotaDraining()
	quotaExceeded := s.isMonthlyQuotaExceeded()

	capacity := s.effectiveSoftMaxConns()
	var connsRatio float64
	if capacity > 0 {
		connsRatio = float64(activeConns) / float64(capacity)
	}

	var bwRatio float64
	var curBps int64
	if s.cfg.SoftBandwidthBps > 0 {
		curBps = s.stats.CurrentTotalBps()
		bwRatio = float64(curBps) / float64(s.cfg.SoftBandwidthBps)
	}

	load := connsRatio
	if bwRatio > load {
		load = bwRatio
	}
	if load < 0 {
		load = 0
	} else if load > 1 {
		load = 1
	}
	load = math.Round(load*1000) / 1000

	accepting := true
	reason := ""
	switch {
	case draining:
		accepting = false
		reason = "draining"
	case quotaExceeded:
		accepting = false
		reason = "quota_exceeded"
	case quotaDraining:
		accepting = false
		reason = "quota_draining"
	case s.cfg.MaxConns > 0 && activeConns >= int64(s.cfg.MaxConns):
		accepting = false
		reason = "soft_full"
	case capacity > 0 && activeConns >= capacity:
		accepting = false
		reason = "soft_full"
	case s.cfg.SoftBandwidthBps > 0 && curBps >= s.cfg.SoftBandwidthBps:
		accepting = false
		reason = "soft_full"
	}

	return HealthzResponse{
		OK:          true,
		Accepting:   accepting,
		Load:        load,
		ActiveConns: activeConns,
		Capacity:    capacity,
		Reason:      reason,
	}
}

func (s *Server) handleHealthz(w http.ResponseWriter, r *http.Request) {
	setCORSHeaders(w)
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if wantsJSONHealthz(r) {
		resp := s.healthStatus()
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Add("Vary", "Accept")
		w.WriteHeader(http.StatusOK)
		if r.Method == http.MethodGet {
			_ = json.NewEncoder(w).Encode(resp)
		}
		return
	}
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Add("Vary", "Accept")
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodGet {
		_, _ = w.Write([]byte("ok"))
	}
}

func (s *Server) handleInfo(w http.ResponseWriter, r *http.Request) {
	setCORSHeaders(w)
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	features := []string{"e2ee", "drain", "web-shell", "standby-pool", "compact-link", "multi-node"}
	if s.accountVerifier != nil && s.accountVerifier.HasKeys() {
		features = append(features, "account-presence")
	}
	resp := InfoResponse{
		Protocol:                  ProtocolVersion,
		Version:                   Version,
		Features:                  features,
		AccessKeyRequired:         s.accessKeyRequired,
		CDNBaseURL:                s.cfg.CDNBaseURL,
		Regions:                   s.nodes.Regions(),
		QuotaDraining:             s.isMonthlyQuotaDraining(),
		QuotaExceeded:             s.isMonthlyQuotaExceeded(),
		APNSPushSupported:         s.apns != nil,
		RemoteSelfUpdateSupported: s.canRemoteSelfUpdate(),
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodGet {
		_ = json.NewEncoder(w).Encode(resp)
	}
}

func (s *Server) handleNodes(w http.ResponseWriter, r *http.Request) {
	setCORSHeaders(w)
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	payload, etag, _ := s.nodes.Snapshot()
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "public, max-age=30")
	w.Header().Set("ETag", etag)
	if r.Header.Get("If-None-Match") == etag {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodGet {
		_, _ = w.Write(payload)
	}
}

func isReservedHostPath(cleanPath string) bool {
	if cleanPath == "/codexhost-settings.js" {
		return true
	}
	for _, prefix := range []string{
		"/api",
		"/plugins",
		"/assets",
		"/preview",
		"/cdn",
		"/role-avatars",
		"/group-avatars",
		"/harness-icons",
	} {
		if cleanPath == prefix || strings.HasPrefix(cleanPath, prefix+"/") {
			return true
		}
	}
	return false
}

func writeNotFoundText(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusNotFound)
	if r.Method == http.MethodGet {
		_, _ = w.Write([]byte("not found\n"))
	}
}

func isImmutableShellAsset(urlPath string) bool {
	clean := strings.TrimPrefix(urlPath, "/")
	return clean == "cove-otter-day.webp" || clean == "cove-otter-night.webp"
}

func shellAssetFileName(urlPath string) (string, bool) {
	switch strings.TrimPrefix(urlPath, "/") {
	case "cove-otter-day.webp":
		return "cove-otter-day.webp", true
	case "cove-otter-night.webp":
		return "cove-otter-night.webp", true
	case "apple-touch-icon.png",
		"apple-touch-icon-precomposed.png",
		"apple-touch-icon-180x180.png",
		"apple-touch-icon-180x180-precomposed.png":
		return "apple-touch-icon.png", true
	case "icon-192.png":
		return "icon-192.png", true
	case "icon-512.png":
		return "icon-512.png", true
	case "favicon.svg", "favicon-dark.svg":
		return "favicon.svg", true
	case "favicon.ico":
		return "favicon.ico", true
	case "manifest.webmanifest":
		return "manifest.webmanifest", true
	default:
		return "", false
	}
}

func shellContentType(ext string) string {
	switch strings.ToLower(ext) {
	case ".webp":
		return "image/webp"
	case ".png":
		return "image/png"
	case ".svg":
		return "image/svg+xml"
	case ".ico":
		return "image/x-icon"
	case ".webmanifest":
		return "application/manifest+json; charset=utf-8"
	case ".html":
		return "text/html; charset=utf-8"
	case ".js", ".mjs":
		return "text/javascript; charset=utf-8"
	case ".css":
		return "text/css; charset=utf-8"
	case ".json":
		return "application/json; charset=utf-8"
	default:
		return mime.TypeByExtension(ext)
	}
}

func isImmutableWebDirPath(urlPath string) bool {
	if isImmutableShellAsset(urlPath) {
		return true
	}
	if strings.HasPrefix(urlPath, "/assets/") || strings.HasPrefix(urlPath, "/preview/") {
		return true
	}
	if rest, ok := strings.CutPrefix(urlPath, "/cdn/"); ok {
		if slash := strings.IndexByte(rest, '/'); slash > 0 {
			sub := rest[slash:]
			return strings.HasPrefix(sub, "/assets/") || strings.HasPrefix(sub, "/preview/")
		}
	}
	return false
}

func isNoCacheShellPath(rawPath string) bool {
	clean := strings.TrimPrefix(path.Clean("/"+rawPath), "/")
	switch clean {
	case "", "index.html", "sw.js", "boot.js", "mux.js", "crypto.js", "native-transport.js", "qr.js", "styles.css", "manifest.webmanifest":
		return true
	default:
		return false
	}
}

func computeFileETag(filePath string) string {
	f, err := os.Open(filePath)
	if err != nil {
		return ""
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return ""
	}
	sum := h.Sum(nil)
	return `"` + hex.EncodeToString(sum[:8]) + `"`
}

func serveWebDirFile(w http.ResponseWriter, r *http.Request, target string, urlPath string) {
	w.Header().Add("Vary", "Accept-Encoding")
	if ct := shellContentType(filepath.Ext(target)); ct != "" {
		w.Header().Set("Content-Type", ct)
	}

	servedTarget := target
	ae := r.Header.Get("Accept-Encoding")
	if !strings.HasSuffix(target, ".br") && !strings.HasSuffix(target, ".gz") {
		if strings.Contains(ae, "br") {
			if info, err := os.Stat(target + ".br"); err == nil && !info.IsDir() {
				w.Header().Set("Content-Encoding", "br")
				servedTarget = target + ".br"
			}
		}
		if servedTarget == target && strings.Contains(ae, "gzip") {
			if info, err := os.Stat(target + ".gz"); err == nil && !info.IsDir() {
				w.Header().Set("Content-Encoding", "gzip")
				servedTarget = target + ".gz"
			}
		}
	}

	if isImmutableWebDirPath(urlPath) {
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	} else if isNoCacheShellPath(urlPath) {
		w.Header().Set("Cache-Control", "no-cache")
		if etag := computeFileETag(servedTarget); etag != "" {
			w.Header().Set("ETag", etag)
		}
	}
	http.ServeFile(w, r, servedTarget)
}

func (s *Server) handleWebShell(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	cw := &countingResponseWriter{ResponseWriter: w}
	defer func() {
		if cw.n > 0 {
			s.stats.RecordCDNBytes(cw.n)
		}
	}()
	w = cw
	clean := path.Clean("/" + r.URL.Path)
	rel := strings.TrimPrefix(clean, "/")
	if s.cfg.WebDir != "" {
		absRoot, err := filepath.Abs(s.cfg.WebDir)
		if err == nil {
			target := filepath.Join(absRoot, filepath.FromSlash(rel))
			if isWithinDir(absRoot, target) {
				if info, err := os.Stat(target); err == nil && !info.IsDir() {
					serveWebDirFile(w, r, target, clean)
					return
				}
			}
			if canonical, ok := shellAssetFileName(rel); ok {
				for _, candidate := range []string{
					filepath.Join(absRoot, filepath.FromSlash(canonical)),
					filepath.Join(absRoot, "assets", filepath.FromSlash(canonical)),
				} {
					if isWithinDir(absRoot, candidate) {
						if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
							serveWebDirFile(w, r, candidate, clean)
							return
						}
					}
				}
				if asset, ok := s.embeddedAsset(rel); ok {
					serveCachedAsset(w, r, asset)
					return
				}
			}
			if isReservedHostPath(clean) {
				writeNotFoundText(w, r)
				return
			}
			indexFile := filepath.Join(absRoot, "index.html")
			if info, err := os.Stat(indexFile); err == nil && !info.IsDir() {
				serveWebDirFile(w, r, indexFile, "/")
				return
			}
		}
	}

	if s.cfg.EmbeddedWebFS != nil {
		embeddedRel := rel
		if embeddedRel == "" {
			embeddedRel = "index.html"
		}
		asset, ok := s.embeddedAsset(embeddedRel)
		if !ok && isReservedHostPath(clean) {
			writeNotFoundText(w, r)
			return
		}
		if !ok && embeddedRel != "index.html" {
			asset, ok = s.embeddedAsset("index.html")
		}
		if ok {
			serveCachedAsset(w, r, asset)
			return
		}
	}

	if isReservedHostPath(clean) {
		writeNotFoundText(w, r)
		return
	}

	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodGet {
		_, _ = w.Write([]byte(fallbackShellHTML))
	}
}

func isCompressibleShellExt(ext string) bool {
	switch strings.ToLower(ext) {
	case ".html", ".js", ".mjs", ".css", ".json", ".svg", ".txt", ".webmanifest":
		return true
	default:
		return false
	}
}

func buildCachedEmbeddedAsset(rel string, data []byte) *cachedEmbeddedAsset {
	sum := sha256.Sum256(data)
	etag := `"` + hex.EncodeToString(sum[:8]) + `"`
	cacheControl := "public, max-age=300, stale-while-revalidate=86400"
	if isNoCacheShellPath(rel) {
		cacheControl = "no-cache"
	} else if isImmutableShellAsset(rel) {
		cacheControl = "public, max-age=31536000, immutable"
	}
	var gzBytes []byte
	if len(data) >= 512 && isCompressibleShellExt(path.Ext(rel)) {
		var buf bytes.Buffer
		if gz, err := gzip.NewWriterLevel(&buf, gzip.BestCompression); err == nil {
			if _, wErr := gz.Write(data); wErr == nil && gz.Close() == nil && buf.Len() < len(data) {
				gzBytes = buf.Bytes()
			}
		}
	}
	return &cachedEmbeddedAsset{
		contentType:  shellContentType(path.Ext(rel)),
		cacheControl: cacheControl,
		etag:         etag,
		raw:          data,
		gzip:         gzBytes,
	}
}

func preloadEmbeddedAssets(fsys fs.FS) map[string]*cachedEmbeddedAsset {
	if fsys == nil {
		return nil
	}
	cache := make(map[string]*cachedEmbeddedAsset)
	_ = fs.WalkDir(fsys, ".", func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || p == "." {
			return nil
		}
		if data, readErr := fs.ReadFile(fsys, p); readErr == nil {
			cache[p] = buildCachedEmbeddedAsset(p, data)
		}
		return nil
	})
	// Custom embedded FS wrappers (such as webShellFS) may expose known entrypoints
	// without supporting directory listing on ".".
	for _, rel := range []string{
		"index.html",
		"sw.js",
		"boot.js",
		"mux.js",
		"crypto.js",
		"native-transport.js",
		"qr.js",
		"styles.css",
		"cove-otter-day.webp",
		"cove-otter-night.webp",
		"apple-touch-icon.png",
		"apple-touch-icon-precomposed.png",
		"apple-touch-icon-180x180.png",
		"apple-touch-icon-180x180-precomposed.png",
		"icon-192.png",
		"icon-512.png",
		"favicon.svg",
		"favicon-dark.svg",
		"favicon.ico",
		"manifest.webmanifest",
	} {
		if _, exists := cache[rel]; exists {
			continue
		}
		if data, err := fs.ReadFile(fsys, rel); err == nil {
			cache[rel] = buildCachedEmbeddedAsset(rel, data)
		}
	}
	return cache
}

func (s *Server) embeddedAsset(rel string) (*cachedEmbeddedAsset, bool) {
	s.embeddedMu.RLock()
	asset, ok := s.embeddedCache[rel]
	s.embeddedMu.RUnlock()
	if ok {
		return asset, true
	}
	if s.cfg.EmbeddedWebFS == nil {
		return nil, false
	}
	data, err := fs.ReadFile(s.cfg.EmbeddedWebFS, rel)
	if err != nil {
		return nil, false
	}
	built := buildCachedEmbeddedAsset(rel, data)
	s.embeddedMu.Lock()
	if existing, exists := s.embeddedCache[rel]; exists {
		s.embeddedMu.Unlock()
		return existing, true
	}
	if s.embeddedCache == nil {
		s.embeddedCache = make(map[string]*cachedEmbeddedAsset)
	}
	s.embeddedCache[rel] = built
	s.embeddedMu.Unlock()
	return built, true
}

func acceptsGzip(header string) bool {
	for _, part := range strings.Split(header, ",") {
		fields := strings.Split(part, ";")
		if strings.ToLower(strings.TrimSpace(fields[0])) != "gzip" {
			continue
		}
		rejected := false
		for _, param := range fields[1:] {
			kv := strings.SplitN(strings.TrimSpace(param), "=", 2)
			if len(kv) == 2 && strings.ToLower(strings.TrimSpace(kv[0])) == "q" {
				if q, err := strconv.ParseFloat(strings.TrimSpace(kv[1]), 64); err == nil && q <= 0 {
					rejected = true
				}
			}
		}
		if !rejected {
			return true
		}
	}
	return false
}

func serveCachedAsset(w http.ResponseWriter, r *http.Request, asset *cachedEmbeddedAsset) {
	if asset.contentType != "" {
		w.Header().Set("Content-Type", asset.contentType)
	}
	w.Header().Set("ETag", asset.etag)
	w.Header().Set("Vary", "Accept-Encoding")
	w.Header().Set("Cache-Control", asset.cacheControl)
	if match := r.Header.Get("If-None-Match"); match != "" && (match == "*" || strings.Contains(match, asset.etag)) {
		w.WriteHeader(http.StatusNotModified)
		return
	}

	body := asset.raw
	if len(asset.gzip) > 0 && acceptsGzip(r.Header.Get("Accept-Encoding")) {
		w.Header().Set("Content-Encoding", "gzip")
		body = asset.gzip
	}
	w.Header().Set("Content-Length", strconv.Itoa(len(body)))
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodGet {
		_, _ = w.Write(body)
	}
}

func isWithinDir(root, target string) bool {
	rel, err := filepath.Rel(root, target)
	if err != nil {
		return false
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func (s *Server) isDraining() bool {
	s.mu.Lock()
	d := s.draining
	s.mu.Unlock()
	return d
}

// beginConn validates non-draining state, enforces maxConns, and registers the connection in wg.
func (s *Server) beginConn() (ok bool, draining bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.draining {
		return false, true
	}
	cur := s.activeConns.Load()
	if cur >= int64(s.cfg.MaxConns) {
		return false, false
	}
	next := s.activeConns.Add(1)
	s.wg.Add(1)
	s.stats.OnConnCount(next)
	return true, false
}

func (s *Server) endConn() {
	s.mu.Lock()
	next := s.activeConns.Add(-1)
	s.stats.OnConnCount(next)
	s.mu.Unlock()
	s.wg.Done()
}

// Drain transitions the server into draining mode, notifies all active host control
// sockets and paired/pending sockets with {"type":"drain","retryAfterMs":1000},
// waits up to the drain grace period (or ctx cancellation) for sockets to exit cleanly,
// closes any remaining sockets, and persists the final metrics snapshot.
func (s *Server) Drain(ctx context.Context) error {
	s.mu.Lock()
	s.draining = true

	var sockets []*wsConn
	var cancelPairs []context.CancelFunc
	for _, h := range s.hosts {
		h.setDisconnectReason("draining")
		sockets = append(sockets, h.conn)
		for _, slot := range h.standby {
			sockets = append(sockets, slot.conn)
		}
	}
	pendingList := make([]*pendingPair, 0, len(s.pendingPairs))
	for _, p := range s.pendingPairs {
		sockets = append(sockets, p.client)
		pendingList = append(pendingList, p)
	}
	for p := range s.activePairs {
		if p.cancel != nil {
			cancelPairs = append(cancelPairs, p.cancel)
		}
		sockets = append(sockets, p.client, p.host)
	}
	s.mu.Unlock()

	for _, cancel := range cancelPairs {
		cancel()
	}
	for _, c := range sockets {
		c.SendDrain(DrainRetryAfterMs)
	}
	// Unblock any clients still waiting in pending pairing.
	for _, p := range pendingList {
		p.cancelDrain()
	}

	done := make(chan struct{})
	go func() {
		s.wg.Wait()
		close(done)
	}()

	timer := time.NewTimer(s.cfg.DrainGracePeriod)
	defer timer.Stop()

	select {
	case <-done:
		return s.stopBackgroundAndSave()
	case <-timer.C:
	case <-ctx.Done():
	}

	// Grace window elapsed: close any sockets that are still open.
	s.mu.Lock()
	var remaining []*wsConn
	for _, h := range s.hosts {
		h.setDisconnectReason("draining")
		remaining = append(remaining, h.conn)
		for _, slot := range h.standby {
			remaining = append(remaining, slot.conn)
		}
	}
	for _, p := range s.pendingPairs {
		remaining = append(remaining, p.client)
	}
	for p := range s.activePairs {
		if p.cancel != nil {
			p.cancel()
		}
		remaining = append(remaining, p.client, p.host)
	}
	s.mu.Unlock()

	for _, c := range remaining {
		c.CloseWithCode(websocket.CloseGoingAway, "draining")
	}
	<-done
	return s.stopBackgroundAndSave()
}
