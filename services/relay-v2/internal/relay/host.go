package relay

import (
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
)

const refreshAuthMaxPerSecond = 4

type hostSession struct {
	hostID      string
	publicKey   ed25519.PublicKey
	appVersion  string
	ipLookup    bool
	peerIPs     sync.Map // one-shot references scoped to this control connection
	region      string
	connectedAt time.Time
	conn        *wsConn
	standby     []*standbySlot
	done        chan struct{}
	closeDone   sync.Once

	nowFn       func() time.Time
	accountAuth *atomic.Pointer[AccountClaims]
	profile     atomic.Pointer[HostAccountProfile]

	// Owned exclusively by handleHost's control read loop.
	refreshWindowStart time.Time
	refreshWindowCount int

	reasonMu         sync.Mutex
	disconnectReason string
}

func (h *hostSession) now() time.Time {
	if h != nil && h.nowFn != nil {
		return h.nowFn()
	}
	return time.Now()
}

func (h *hostSession) allowRefreshAuth(now time.Time) bool {
	if h == nil {
		return false
	}
	if h.refreshWindowStart.IsZero() || now.Sub(h.refreshWindowStart) >= time.Second {
		h.refreshWindowStart = now
		h.refreshWindowCount = 1
		return true
	}
	if h.refreshWindowCount >= refreshAuthMaxPerSecond {
		return false
	}
	h.refreshWindowCount++
	return true
}

func (h *hostSession) setAccountAuth(claims *AccountClaims) {
	if h == nil || h.accountAuth == nil {
		return
	}
	if claims == nil || claims.UserID == "" {
		h.accountAuth.Store(nil)
		return
	}
	cp := *claims
	h.accountAuth.Store(&cp)
}

func (h *hostSession) getAccountAuth() (AccountClaims, bool) {
	if h == nil || h.accountAuth == nil {
		return AccountClaims{}, false
	}
	p := h.accountAuth.Load()
	if p == nil || p.UserID == "" {
		return AccountClaims{}, false
	}
	if p.isExpiredAt(h.now().UTC().Unix()) {
		return AccountClaims{}, false
	}
	return *p, true
}

func (h *hostSession) setDisconnectReason(reason string) {
	if reason == "" {
		return
	}
	h.reasonMu.Lock()
	if h.disconnectReason == "" {
		h.disconnectReason = reason
	}
	h.reasonMu.Unlock()
}

func (h *hostSession) getDisconnectReason() string {
	h.reasonMu.Lock()
	defer h.reasonMu.Unlock()
	return h.disconnectReason
}

func (h *hostSession) markDone() {
	h.closeDone.Do(func() {
		close(h.done)
	})
}

func (s *Server) handleHost(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	ok, _ := s.beginConn()
	if !ok {
		writeBusyRejection(w, http.StatusServiceUnavailable, "service unavailable")
		return
	}
	defer s.endConn()

	rawConn, err := s.upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	conn := newWSConn(rawConn, s.cfg.WriteTimeout)
	defer conn.CloseRaw()

	nonce, err := GenerateRandomToken(32)
	if err != nil {
		conn.CloseWithCode(websocket.CloseInternalServerErr, "nonce_error")
		return
	}
	if err := conn.WriteJSON(ChallengeMessage{
		Type:  "challenge",
		Nonce: nonce,
	}); err != nil {
		return
	}

	rawConn.SetReadLimit(MaxControlFrameBytes)
	_ = rawConn.SetReadDeadline(time.Now().Add(s.cfg.RegisterTimeout))
	msgType, payload, err := rawConn.ReadMessage()
	if err != nil {
		if isTimeoutError(err) {
			conn.CloseWithCode(CloseTimeout, "registration_timeout")
		}
		return
	}
	if msgType != websocket.TextMessage {
		conn.CloseWithCode(CloseBadRequest, "expected_text_register")
		return
	}

	var reg RegisterMessage
	if err := json.Unmarshal(payload, &reg); err != nil || reg.Type != "register" || reg.HostID == "" {
		conn.CloseWithCode(CloseBadRequest, "invalid_register_message")
		return
	}

	pubKey, err := DecodeBase64URL(reg.PublicKey)
	if err != nil {
		conn.CloseWithCode(CloseUnauthorized, "invalid_public_key")
		return
	}
	sig, err := DecodeBase64URL(reg.Signature)
	if err != nil {
		conn.CloseWithCode(CloseUnauthorized, "invalid_signature")
		return
	}
	if !VerifyRegisterSignature(reg.HostID, nonce, pubKey, sig) {
		conn.CloseWithCode(CloseUnauthorized, "invalid_signature")
		return
	}
	if s.accessKeyRequired && !ConstantTimeAccessKeyMatch(reg.AccessKey, s.accessKey) {
		conn.CloseWithCode(CloseUnauthorized, "invalid_access_key")
		return
	}
	if s.policy.IsHostDisabled(reg.HostID) {
		conn.CloseWithCode(CloseForbidden, "disabled")
		return
	}

	var nowFn func() time.Time
	if s.accountVerifier != nil {
		nowFn = s.accountVerifier.nowFn
	}
	session := &hostSession{
		hostID:      reg.HostID,
		publicKey:   ed25519.PublicKey(append([]byte(nil), pubKey...)),
		appVersion:  reg.AppVersion,
		ipLookup:    s.accessKeyRequired && reg.SupportsIPLookup,
		region:      reg.Region,
		connectedAt: time.Now(),
		conn:        conn,
		done:        make(chan struct{}),
		nowFn:       nowFn,
	}
	if nowFn != nil {
		session.connectedAt = nowFn()
	}
	session.setProfile(HostAccountProfile{
		DeviceID:         reg.DeviceID,
		Name:             reg.Name,
		Platform:         reg.Platform,
		PrimaryRelayURL:  reg.PrimaryRelayURL,
		ShareFingerprint: reg.ShareFingerprint,
		Shareable:        reg.Shareable,
		SupportsPair:     reg.SupportsAccountPair,
	})
	var initialClaims *AccountClaims
	if claims, ok := s.verifyHostRelayToken(reg.RelayToken); ok {
		cp := claims
		initialClaims = &cp
	}

	var replaced *hostSession
	var replacedStandby []*standbySlot
	var onlineCount int
	s.mu.Lock()
	if s.draining {
		s.mu.Unlock()
		conn.SendDrain(DrainRetryAfterMs)
		conn.CloseWithCode(websocket.CloseGoingAway, "draining")
		return
	}
	if s.policy.IsHostDisabled(reg.HostID) {
		s.mu.Unlock()
		conn.CloseWithCode(CloseForbidden, "disabled")
		return
	}
	if prev, exists := s.hosts[reg.HostID]; exists {
		// Reuse the shared atomic auth box so existing activePairs observe auth updates across reconnects.
		session.accountAuth = prev.accountAuth
		prev.setDisconnectReason("replaced")
		replaced = prev
		replacedStandby = prev.standby
		prev.standby = nil
	} else {
		session.accountAuth = &atomic.Pointer[AccountClaims]{}
	}
	session.setAccountAuth(initialClaims)
	s.hosts[reg.HostID] = session
	onlineCount = len(s.hosts)
	s.mu.Unlock()

	statsSID := s.stats.OnHostOnline(session.hostID, session.appVersion, replaced != nil, onlineCount)
	if initialClaims != nil && initialClaims.UserID != "" {
		s.notifyAccountHostsChanged(initialClaims.UserID, session.hostID)
	}

	if replaced != nil {
		replaced.conn.CloseWithCode(CloseReplaced, "replaced")
		for _, slot := range replacedStandby {
			slot.conn.CloseWithCode(CloseReplaced, "replaced")
		}
	}

	defer func() {
		session.markDone()
		var orphaned []*pendingPair
		var orphanedAccountPairs []*pendingAccountPair
		var orphanedAccountFinalizes []*pendingAccountFinalize
		var orphanedStandby []*standbySlot
		var remainingHosts int
		offlineClaims, hadOfflineClaims := session.getAccountAuth()
		wasCurrentHost := false
		s.mu.Lock()
		orphanedStandby = session.standby
		session.standby = nil
		if s.hosts[session.hostID] == session {
			wasCurrentHost = true
			delete(s.hosts, session.hostID)
			for token, p := range s.pendingPairs {
				if p.hostID == session.hostID {
					delete(s.pendingPairs, token)
					orphaned = append(orphaned, p)
				}
			}
			for reqID, p := range s.pendingAccountPairs {
				if p.hostID == session.hostID {
					delete(s.pendingAccountPairs, reqID)
					orphanedAccountPairs = append(orphanedAccountPairs, p)
				}
			}
			for reqID, p := range s.pendingAccountFinalizes {
				if p.hostID == session.hostID {
					delete(s.pendingAccountFinalizes, reqID)
					orphanedAccountFinalizes = append(orphanedAccountFinalizes, p)
				}
			}
		}
		remainingHosts = len(s.hosts)
		s.mu.Unlock()
		s.stats.OnHostOffline(statsSID, session.getDisconnectReason(), remainingHosts)
		for _, p := range orphaned {
			p.cancelOffline()
		}
		for _, p := range orphanedAccountPairs {
			p.cancelOffline()
		}
		for _, p := range orphanedAccountFinalizes {
			p.cancelOffline()
		}
		for _, slot := range orphanedStandby {
			slot.conn.CloseWithCode(websocket.CloseGoingAway, "host_offline")
		}
		if wasCurrentHost && hadOfflineClaims && offlineClaims.UserID != "" {
			s.notifyAccountHostsChanged(offlineClaims.UserID, session.hostID)
		}
	}()

	quotaExceeded := s.isMonthlyQuotaExceeded()
	quotaDraining := !quotaExceeded && s.isMonthlyQuotaDraining()
	if err := conn.WriteJSON(RegisteredMessage{
		Type:                "registered",
		HostID:              session.hostID,
		HeartbeatIntervalMs: s.cfg.HeartbeatInterval.Milliseconds(),
		StandbyPoolSize:     s.cfg.MaxStandbyPerHost,
		QuotaDraining:       quotaDraining,
		QuotaExceeded:       quotaExceeded,
	}); err != nil {
		return
	}
	if quotaExceeded {
		conn.SendQuotaWarning(SoftDrainRetryAfterMs, "monthly_quota_exceeded", time.Now().Add(s.cfg.WriteTimeout))
	} else if quotaDraining {
		conn.SendQuotaWarning(SoftDrainRetryAfterMs, "monthly_quota_draining", time.Now().Add(s.cfg.WriteTimeout))
	}

	_ = rawConn.SetReadDeadline(time.Time{})

	var awaitingPong atomic.Bool
	var missedPongs atomic.Int32
	rawConn.SetPongHandler(func(string) error {
		awaitingPong.Store(false)
		missedPongs.Store(0)
		return nil
	})

	hbDone := make(chan struct{})
	go func() {
		defer close(hbDone)
		ticker := time.NewTicker(s.cfg.HeartbeatInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				if awaitingPong.Load() {
					if int(missedPongs.Add(1)) > MaxMissedPongs {
						session.setDisconnectReason("heartbeat_timeout")
						conn.CloseWithCode(CloseTimeout, "heartbeat_timeout")
						return
					}
				}
				awaitingPong.Store(true)
				if err := conn.WritePing(); err != nil {
					session.setDisconnectReason("ping_failed")
					conn.CloseWithCode(CloseTimeout, "ping_failed")
					return
				}
			case <-session.done:
				return
			}
		}
	}()

	// Process control frames (e.g. refresh_auth) while gorilla invokes PongHandler and detects disconnect.
	for {
		mt, payload, err := rawConn.ReadMessage()
		if err != nil {
			var ce *websocket.CloseError
			if errors.As(err, &ce) {
				if ce.Text != "" {
					session.setDisconnectReason(ce.Text)
				} else {
					session.setDisconnectReason(fmt.Sprintf("close_%d", ce.Code))
				}
			} else {
				session.setDisconnectReason("closed")
			}
			break
		}
		if mt == websocket.TextMessage {
			s.handleHostControlFrame(session, payload)
		}
	}

	session.markDone()
	<-hbDone
}

func (s *Server) verifyHostRelayToken(rawToken string) (AccountClaims, bool) {
	tok := strings.TrimSpace(rawToken)
	if tok == "" {
		return AccountClaims{}, false
	}
	return s.accountVerifier.Verify(tok)
}

func (s *Server) handleHostControlFrame(session *hostSession, payload []byte) {
	var envelope struct {
		Type string `json:"type"`
	}
	if err := json.Unmarshal(payload, &envelope); err != nil {
		return
	}
	switch envelope.Type {
	case "get_client_ip":
		var msg ClientIPMessage
		if !session.ipLookup || json.Unmarshal(payload, &msg) != nil || len(msg.Ref) != 22 {
			return
		}
		if ip, ok := session.peerIPs.LoadAndDelete(msg.Ref); ok {
			_ = session.conn.WriteJSON(ClientIPMessage{Type: "client_ip", Ref: msg.Ref, ClientIP: ip.(string)})
		}
		return
	case "update_profile":
		s.handleHostUpdateProfile(session, payload)
		return
	case "account_pair_response":
		s.handleHostAccountPairResponse(session, payload)
		return
	case "account_pair_finalize_ack":
		s.handleHostAccountPairFinalizeAck(session, payload)
		return
	case "refresh_auth":
		// handled below
	default:
		return
	}
	var msg RefreshAuthMessage
	if err := json.Unmarshal(payload, &msg); err != nil {
		return
	}
	if !session.allowRefreshAuth(session.now()) {
		return
	}

	nextClaims, hasNext := s.verifyHostRelayToken(msg.RelayToken)

	s.mu.Lock()
	if s.hosts[session.hostID] != session {
		s.mu.Unlock()
		return
	}
	prevClaims, hadPrev := session.getAccountAuth()
	if hasNext {
		session.setAccountAuth(&nextClaims)
	} else {
		session.setAccountAuth(nil)
	}
	if hadPrev && (!hasNext || prevClaims.UserID != nextClaims.UserID) {
		for reqID, p := range s.pendingAccountPairs {
			if p.hostID == session.hostID {
				delete(s.pendingAccountPairs, reqID)
				p.cancelOffline()
			}
		}
		for reqID, p := range s.pendingAccountFinalizes {
			if p.hostID == session.hostID {
				delete(s.pendingAccountFinalizes, reqID)
				p.cancelOffline()
			}
		}
	}
	s.mu.Unlock()

	subjectOrQuotaChanged := hadPrev != hasNext ||
		prevClaims.UserID != nextClaims.UserID ||
		prevClaims.DailyQuotaBytes != nextClaims.DailyQuotaBytes
	if subjectOrQuotaChanged {
		s.enforceHostActiveQuotas(session.hostID)
	}
	if hadPrev != hasNext || prevClaims.UserID != nextClaims.UserID {
		if hadPrev && prevClaims.UserID != "" {
			s.notifyAccountHostsChanged(prevClaims.UserID, session.hostID)
		}
		if hasNext && nextClaims.UserID != "" {
			s.notifyAccountHostsChanged(nextClaims.UserID, session.hostID)
		}
	}
}

func isTimeoutError(err error) bool {
	var netErr net.Error
	return errors.As(err, &netErr) && netErr.Timeout()
}
