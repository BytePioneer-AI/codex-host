package relay

import (
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

const (
	accountPairTimeout           = 10 * time.Second
	maxAccountPairRequestBytes   = 16 * 1024
	maxPendingAccountPairsTotal  = 2048
	maxAccountProfileFieldBytes  = 256
	maxAccountDeviceNameBytes    = 120
	maxAccountPublicKeyBytes     = 256
	maxAccountCiphertextBytes    = 12 * 1024
	accountHostsNotifyMaxWorkers = 8
	accountHostsNotifyTimeout    = 2 * time.Second
)

// HostAccountProfile stores optional, non-sensitive host metadata advertised by a connected Host
// for same-account real-time presence and 1-RTT E2EE pairing.
type HostAccountProfile struct {
	DeviceID         string `json:"deviceId,omitempty"`
	Name             string `json:"name,omitempty"`
	Platform         string `json:"platform,omitempty"`
	PrimaryRelayURL  string `json:"primaryRelayUrl,omitempty"`
	ShareFingerprint string `json:"shareFingerprint,omitempty"`
	Shareable        bool   `json:"shareable,omitempty"`
	SupportsPair     bool   `json:"supportsAccountPair,omitempty"`
}

// AccountOnlineHostView is one online Host entry returned by GET /v2/account/hosts.
type AccountOnlineHostView struct {
	HostID              string `json:"hostId"`
	DeviceID            string `json:"deviceId,omitempty"`
	Name                string `json:"name,omitempty"`
	Platform            string `json:"platform,omitempty"`
	AppVersion          string `json:"appVersion,omitempty"`
	PrimaryRelayURL     string `json:"primaryRelayUrl,omitempty"`
	ShareFingerprint    string `json:"shareFingerprint,omitempty"`
	Shareable           bool   `json:"shareable"`
	SupportsAccountPair bool   `json:"supportsAccountPair"`
	Online              bool   `json:"online"`
	ConnectedAt         int64  `json:"connectedAt"`
}

// AccountHostsResponse is returned by GET /v2/account/hosts.
type AccountHostsResponse struct {
	Hosts []AccountOnlineHostView `json:"hosts"`
}

// AccountPairHTTPRequest is the client payload for POST /v2/account/pair/{hostId}.
type AccountPairHTTPRequest struct {
	RequestID     string `json:"requestId"`
	FromDeviceID  string `json:"fromDeviceId"`
	FromName      string `json:"fromName"`
	FromPlatform  string `json:"fromPlatform"`
	FromPublicKey string `json:"fromPublicKey"`
}

// AccountPairHTTPResponse is returned by POST /v2/account/pair/{hostId}.
type AccountPairHTTPResponse struct {
	OK             bool   `json:"ok"`
	Error          string `json:"error,omitempty"`
	Code           string `json:"code,omitempty"`
	ToDeviceID     string `json:"toDeviceId,omitempty"`
	ToPublicKey    string `json:"toPublicKey,omitempty"`
	BToACiphertext string `json:"bToACiphertext,omitempty"`
}

// AccountPairFinalizeHTTPRequest is the client payload for POST /v2/account/pair/{hostId}/finalize.
type AccountPairFinalizeHTTPRequest struct {
	RequestID      string `json:"requestId"`
	FromDeviceID   string `json:"fromDeviceId"`
	AToBCiphertext string `json:"aToBCiphertext"`
}

// AccountPairFinalizeHTTPResponse is returned by POST /v2/account/pair/{hostId}/finalize.
type AccountPairFinalizeHTTPResponse struct {
	OK    bool   `json:"ok"`
	Error string `json:"error,omitempty"`
	Code  string `json:"code,omitempty"`
}

type pendingAccountPair struct {
	hostID   string
	userID   string
	response chan AccountPairResponseMessage
	offline  chan struct{}
	onceOff  sync.Once
}

func (p *pendingAccountPair) cancelOffline() {
	p.onceOff.Do(func() {
		close(p.offline)
	})
}

type pendingAccountFinalize struct {
	hostID   string
	userID   string
	response chan AccountPairFinalizeAckMessage
	offline  chan struct{}
	onceOff  sync.Once
}

func (p *pendingAccountFinalize) cancelOffline() {
	p.onceOff.Do(func() {
		close(p.offline)
	})
}

func trimMax(raw string, max int) string {
	trimmed := strings.TrimSpace(raw)
	if max <= 0 {
		return ""
	}
	if len(trimmed) <= max {
		return trimmed
	}
	for max > 0 && !utf8.RuneStart(trimmed[max]) {
		max--
	}
	return trimmed[:max]
}

func sanitizePrimaryRelayURL(raw string) string {
	trimmed := trimMax(raw, maxAccountProfileFieldBytes)
	if trimmed == "" {
		return ""
	}
	u, err := url.Parse(trimmed)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" || u.User != nil {
		return ""
	}
	return strings.TrimRight(u.Scheme+"://"+u.Host+u.Path, "/")
}

func sanitizeHostAccountProfile(in HostAccountProfile) HostAccountProfile {
	return HostAccountProfile{
		DeviceID:         trimMax(in.DeviceID, 128),
		Name:             trimMax(in.Name, maxAccountDeviceNameBytes),
		Platform:         trimMax(in.Platform, 32),
		PrimaryRelayURL:  sanitizePrimaryRelayURL(in.PrimaryRelayURL),
		ShareFingerprint: trimMax(in.ShareFingerprint, 128),
		Shareable:        in.Shareable,
		SupportsPair:     in.SupportsPair,
	}
}

func (h *hostSession) setProfile(profile HostAccountProfile) {
	if h == nil {
		return
	}
	sanitized := sanitizeHostAccountProfile(profile)
	h.profile.Store(&sanitized)
}

func (h *hostSession) getProfile() HostAccountProfile {
	if h == nil {
		return HostAccountProfile{}
	}
	p := h.profile.Load()
	if p == nil {
		return HostAccountProfile{}
	}
	return *p
}

func isAllowedAccountCORSOrigin(origin string) bool {
	if origin == "" {
		return false
	}
	u, err := url.Parse(origin)
	if err != nil || u.Host == "" || u.User != nil {
		return false
	}
	if u.Scheme == "https" {
		return true
	}
	if u.Scheme == "http" {
		host := strings.ToLower(u.Hostname())
		return host == "localhost" || host == "127.0.0.1" || host == "::1"
	}
	return false
}

func setAccountBearerCORSHeaders(w http.ResponseWriter, r *http.Request) {
	origin := strings.TrimSpace(r.Header.Get("Origin"))
	if isAllowedAccountCORSOrigin(origin) {
		w.Header().Set("Access-Control-Allow-Origin", origin)
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type")
		w.Header().Set("Access-Control-Max-Age", "86400")
		w.Header().Add("Vary", "Origin")
	}
}

func (s *Server) authenticateAccountBearer(w http.ResponseWriter, r *http.Request) (AccountClaims, bool) {
	if s.accountVerifier == nil || !s.accountVerifier.HasKeys() {
		writeAccountJSONError(w, http.StatusServiceUnavailable, "account_unavailable", "Account presence is not configured on this relay")
		return AccountClaims{}, false
	}
	tok, _ := extractClientRelayToken(r)
	if tok == "" {
		writeAccountJSONError(w, http.StatusUnauthorized, "unauthorized", "Missing relay account token")
		return AccountClaims{}, false
	}
	claims, ok := s.accountVerifier.Verify(tok)
	if !ok || claims.UserID == "" {
		writeAccountJSONError(w, http.StatusUnauthorized, "unauthorized", "Invalid or expired relay account token")
		return AccountClaims{}, false
	}
	return claims, true
}

func writeAccountJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func writeAccountJSONError(w http.ResponseWriter, status int, code, message string) {
	writeAccountJSON(w, status, map[string]any{
		"ok":    false,
		"code":  code,
		"error": message,
	})
}

func (s *Server) notifyAccountHostsChanged(userID string, excludeHostID string) {
	if userID == "" {
		return
	}
	s.mu.Lock()
	if s.draining {
		s.mu.Unlock()
		return
	}
	var targets []*wsConn
	for hostID, h := range s.hosts {
		if hostID == excludeHostID {
			continue
		}
		if !h.getProfile().SupportsPair {
			continue
		}
		if claims, ok := h.getAccountAuth(); ok && claims.UserID == userID {
			targets = append(targets, h.conn)
		}
	}
	s.mu.Unlock()

	if len(targets) == 0 {
		return
	}
	go func(conns []*wsConn) {
		msg := AccountHostsChangedMessage{Type: "account_hosts_changed"}
		deadline := time.Now().Add(accountHostsNotifyTimeout)
		workers := accountHostsNotifyMaxWorkers
		if len(conns) < workers {
			workers = len(conns)
		}
		jobs := make(chan *wsConn, len(conns))
		for _, c := range conns {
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
					_ = c.WriteJSON(msg)
				}
			}()
		}
		wg.Wait()
	}(targets)
}

func (s *Server) handleAccountHosts(w http.ResponseWriter, r *http.Request) {
	setAccountBearerCORSHeaders(w, r)
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	claims, ok := s.authenticateAccountBearer(w, r)
	if !ok {
		return
	}

	s.mu.Lock()
	hosts := make([]AccountOnlineHostView, 0, 4)
	for _, h := range s.hosts {
		hClaims, authed := h.getAccountAuth()
		if !authed || hClaims.UserID != claims.UserID {
			continue
		}
		prof := h.getProfile()
		hosts = append(hosts, AccountOnlineHostView{
			HostID:              h.hostID,
			DeviceID:            prof.DeviceID,
			Name:                prof.Name,
			Platform:            prof.Platform,
			AppVersion:          h.appVersion,
			PrimaryRelayURL:     prof.PrimaryRelayURL,
			ShareFingerprint:    prof.ShareFingerprint,
			Shareable:           prof.Shareable,
			SupportsAccountPair: prof.SupportsPair,
			Online:              true,
			ConnectedAt:         h.connectedAt.UnixMilli(),
		})
	}
	s.mu.Unlock()

	sort.Slice(hosts, func(i, j int) bool {
		if hosts[i].ConnectedAt != hosts[j].ConnectedAt {
			return hosts[i].ConnectedAt > hosts[j].ConnectedAt
		}
		return hosts[i].HostID < hosts[j].HostID
	})

	writeAccountJSON(w, http.StatusOK, AccountHostsResponse{Hosts: hosts})
}

func (s *Server) handleAccountPairRoute(w http.ResponseWriter, r *http.Request, rest string) {
	setAccountBearerCORSHeaders(w, r)
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	parts := strings.Split(rest, "/")
	if len(parts) == 1 && parts[0] != "" {
		s.handleAccountPairStart(w, r, parts[0])
		return
	}
	if len(parts) == 2 && parts[0] != "" && parts[1] == "finalize" {
		s.handleAccountPairFinalize(w, r, parts[0])
		return
	}
	http.NotFound(w, r)
}

func (s *Server) handleAccountPairStart(w http.ResponseWriter, r *http.Request, hostID string) {
	claims, ok := s.authenticateAccountBearer(w, r)
	if !ok {
		return
	}

	bodyBytes, err := io.ReadAll(io.LimitReader(r.Body, maxAccountPairRequestBytes+1))
	if err != nil || len(bodyBytes) > maxAccountPairRequestBytes {
		writeAccountJSONError(w, http.StatusBadRequest, "bad_request", "Invalid or oversized pairing request body")
		return
	}
	var req AccountPairHTTPRequest
	if err := json.Unmarshal(bodyBytes, &req); err != nil {
		writeAccountJSONError(w, http.StatusBadRequest, "bad_request", "Invalid JSON payload")
		return
	}
	req.RequestID = trimMax(req.RequestID, 128)
	req.FromDeviceID = trimMax(req.FromDeviceID, 128)
	req.FromName = trimMax(req.FromName, maxAccountDeviceNameBytes)
	req.FromPlatform = trimMax(req.FromPlatform, 32)
	req.FromPublicKey = trimMax(req.FromPublicKey, maxAccountPublicKeyBytes)
	if req.RequestID == "" || req.FromDeviceID == "" || req.FromPublicKey == "" {
		writeAccountJSONError(w, http.StatusBadRequest, "bad_request", "Missing requestId, fromDeviceId, or fromPublicKey")
		return
	}

	pending := &pendingAccountPair{
		hostID:   hostID,
		userID:   claims.UserID,
		response: make(chan AccountPairResponseMessage, 1),
		offline:  make(chan struct{}),
	}

	s.mu.Lock()
	target, online := s.hosts[hostID]
	if !online {
		s.mu.Unlock()
		writeAccountJSONError(w, http.StatusNotFound, "host_offline", "Target host is offline")
		return
	}
	targetClaims, authed := target.getAccountAuth()
	if !authed || targetClaims.UserID != claims.UserID {
		s.mu.Unlock()
		writeAccountJSONError(w, http.StatusForbidden, "forbidden", "Target host does not belong to this account")
		return
	}
	if !target.getProfile().SupportsPair {
		s.mu.Unlock()
		writeAccountJSONError(w, http.StatusNotImplemented, "unsupported", "Target host does not support Relay v2 account pairing")
		return
	}
	if len(s.pendingAccountPairs) >= maxPendingAccountPairsTotal {
		s.mu.Unlock()
		writeAccountJSONError(w, http.StatusTooManyRequests, "too_many_requests", "Too many concurrent pairing requests")
		return
	}
	if _, duplicate := s.pendingAccountPairs[req.RequestID]; duplicate {
		s.mu.Unlock()
		writeAccountJSONError(w, http.StatusConflict, "duplicate_request", "Pairing requestId already in flight")
		return
	}
	s.pendingAccountPairs[req.RequestID] = pending
	targetConn := target.conn
	s.mu.Unlock()

	defer func() {
		s.mu.Lock()
		if s.pendingAccountPairs[req.RequestID] == pending {
			delete(s.pendingAccountPairs, req.RequestID)
		}
		s.mu.Unlock()
	}()

	if err := targetConn.WriteJSON(AccountPairRequestMessage{
		Type:          "account_pair_request",
		RequestID:     req.RequestID,
		FromDeviceID:  req.FromDeviceID,
		FromName:      req.FromName,
		FromPlatform:  req.FromPlatform,
		FromPublicKey: req.FromPublicKey,
	}); err != nil {
		writeAccountJSONError(w, http.StatusBadGateway, "host_unreachable", "Failed to deliver pairing request to target host")
		return
	}

	timer := time.NewTimer(accountPairTimeout)
	defer timer.Stop()

	select {
	case resp := <-pending.response:
		if !resp.OK {
			status := http.StatusConflict
			if resp.Code == "rejected" || resp.Code == "suppressed" {
				status = http.StatusForbidden
			}
			writeAccountJSON(w, status, AccountPairHTTPResponse{
				OK:    false,
				Code:  resp.Code,
				Error: resp.Error,
			})
			return
		}
		writeAccountJSON(w, http.StatusOK, AccountPairHTTPResponse{
			OK:             true,
			ToDeviceID:     resp.ToDeviceID,
			ToPublicKey:    resp.ToPublicKey,
			BToACiphertext: resp.BToACiphertext,
		})
	case <-pending.offline:
		writeAccountJSONError(w, http.StatusNotFound, "host_offline", "Target host went offline during pairing")
	case <-r.Context().Done():
		return
	case <-timer.C:
		writeAccountJSONError(w, http.StatusGatewayTimeout, "timeout", "Target host did not respond to pairing request in time")
	}
}

func (s *Server) handleAccountPairFinalize(w http.ResponseWriter, r *http.Request, hostID string) {
	claims, ok := s.authenticateAccountBearer(w, r)
	if !ok {
		return
	}

	bodyBytes, err := io.ReadAll(io.LimitReader(r.Body, maxAccountPairRequestBytes+1))
	if err != nil || len(bodyBytes) > maxAccountPairRequestBytes {
		writeAccountJSONError(w, http.StatusBadRequest, "bad_request", "Invalid or oversized finalize body")
		return
	}
	var req AccountPairFinalizeHTTPRequest
	if err := json.Unmarshal(bodyBytes, &req); err != nil {
		writeAccountJSONError(w, http.StatusBadRequest, "bad_request", "Invalid JSON payload")
		return
	}
	req.RequestID = trimMax(req.RequestID, 128)
	req.FromDeviceID = trimMax(req.FromDeviceID, 128)
	req.AToBCiphertext = trimMax(req.AToBCiphertext, maxAccountCiphertextBytes)
	if req.RequestID == "" || req.FromDeviceID == "" || req.AToBCiphertext == "" {
		writeAccountJSONError(w, http.StatusBadRequest, "bad_request", "Missing requestId, fromDeviceId, or aToBCiphertext")
		return
	}

	pending := &pendingAccountFinalize{
		hostID:   hostID,
		userID:   claims.UserID,
		response: make(chan AccountPairFinalizeAckMessage, 1),
		offline:  make(chan struct{}),
	}

	s.mu.Lock()
	target, online := s.hosts[hostID]
	if !online {
		s.mu.Unlock()
		writeAccountJSONError(w, http.StatusNotFound, "host_offline", "Target host is offline")
		return
	}
	targetClaims, authed := target.getAccountAuth()
	if !authed || targetClaims.UserID != claims.UserID {
		s.mu.Unlock()
		writeAccountJSONError(w, http.StatusForbidden, "forbidden", "Target host does not belong to this account")
		return
	}
	if len(s.pendingAccountFinalizes) >= maxPendingAccountPairsTotal {
		s.mu.Unlock()
		writeAccountJSONError(w, http.StatusTooManyRequests, "too_many_requests", "Too many concurrent finalize requests")
		return
	}
	if _, duplicate := s.pendingAccountFinalizes[req.RequestID]; duplicate {
		s.mu.Unlock()
		writeAccountJSONError(w, http.StatusConflict, "duplicate_request", "Finalize requestId already in flight")
		return
	}
	s.pendingAccountFinalizes[req.RequestID] = pending
	targetConn := target.conn
	s.mu.Unlock()

	defer func() {
		s.mu.Lock()
		if s.pendingAccountFinalizes[req.RequestID] == pending {
			delete(s.pendingAccountFinalizes, req.RequestID)
		}
		s.mu.Unlock()
	}()

	if err := targetConn.WriteJSON(AccountPairFinalizeMessage{
		Type:           "account_pair_finalize",
		RequestID:      req.RequestID,
		FromDeviceID:   req.FromDeviceID,
		AToBCiphertext: req.AToBCiphertext,
	}); err != nil {
		writeAccountJSONError(w, http.StatusBadGateway, "host_unreachable", "Failed to deliver finalize message to target host")
		return
	}

	timer := time.NewTimer(accountPairTimeout)
	defer timer.Stop()

	select {
	case ack := <-pending.response:
		if !ack.OK {
			writeAccountJSON(w, http.StatusConflict, AccountPairFinalizeHTTPResponse{
				OK:    false,
				Code:  ack.Code,
				Error: ack.Error,
			})
			return
		}
		writeAccountJSON(w, http.StatusOK, AccountPairFinalizeHTTPResponse{OK: true})
	case <-pending.offline:
		writeAccountJSONError(w, http.StatusNotFound, "host_offline", "Target host went offline during finalize")
	case <-r.Context().Done():
		return
	case <-timer.C:
		writeAccountJSONError(w, http.StatusGatewayTimeout, "timeout", "Target host did not acknowledge finalize in time")
	}
}

func (s *Server) handleHostUpdateProfile(session *hostSession, payload []byte) {
	if !session.allowRefreshAuth(session.now()) {
		return
	}
	var msg UpdateProfileMessage
	if err := json.Unmarshal(payload, &msg); err != nil {
		return
	}
	next := sanitizeHostAccountProfile(HostAccountProfile{
		DeviceID:         msg.DeviceID,
		Name:             msg.Name,
		Platform:         msg.Platform,
		PrimaryRelayURL:  msg.PrimaryRelayURL,
		ShareFingerprint: msg.ShareFingerprint,
		Shareable:        msg.Shareable,
		SupportsPair:     msg.SupportsAccountPair,
	})
	prev := session.getProfile()
	session.setProfile(next)
	if prev != next {
		if claims, ok := session.getAccountAuth(); ok {
			s.notifyAccountHostsChanged(claims.UserID, session.hostID)
		}
	}
}

func (s *Server) handleHostAccountPairResponse(session *hostSession, payload []byte) {
	var msg AccountPairResponseMessage
	if err := json.Unmarshal(payload, &msg); err != nil {
		return
	}
	msg.RequestID = trimMax(msg.RequestID, 128)
	if msg.RequestID == "" {
		return
	}
	msg.ToDeviceID = trimMax(msg.ToDeviceID, 128)
	msg.ToPublicKey = trimMax(msg.ToPublicKey, maxAccountPublicKeyBytes)
	msg.BToACiphertext = trimMax(msg.BToACiphertext, maxAccountCiphertextBytes)
	msg.Code = trimMax(msg.Code, 64)
	msg.Error = trimMax(msg.Error, 256)

	s.mu.Lock()
	pending, exists := s.pendingAccountPairs[msg.RequestID]
	sessionClaims, authed := session.getAccountAuth()
	if exists && pending.hostID == session.hostID && authed && sessionClaims.UserID == pending.userID {
		delete(s.pendingAccountPairs, msg.RequestID)
	} else {
		pending = nil
	}
	s.mu.Unlock()

	if pending != nil {
		select {
		case pending.response <- msg:
		default:
		}
	}
}

func (s *Server) handleHostAccountPairFinalizeAck(session *hostSession, payload []byte) {
	var msg AccountPairFinalizeAckMessage
	if err := json.Unmarshal(payload, &msg); err != nil {
		return
	}
	msg.RequestID = trimMax(msg.RequestID, 128)
	if msg.RequestID == "" {
		return
	}
	msg.Code = trimMax(msg.Code, 64)
	msg.Error = trimMax(msg.Error, 256)

	s.mu.Lock()
	pending, exists := s.pendingAccountFinalizes[msg.RequestID]
	sessionClaims, authed := session.getAccountAuth()
	if exists && pending.hostID == session.hostID && authed && sessionClaims.UserID == pending.userID {
		delete(s.pendingAccountFinalizes, msg.RequestID)
	} else {
		pending = nil
	}
	s.mu.Unlock()

	if pending != nil {
		select {
		case pending.response <- msg:
		default:
		}
	}
}
