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

type hostSession struct {
	hostID     string
	publicKey  ed25519.PublicKey
	appVersion string
	region     string
	conn       *wsConn
	standby    []*standbySlot
	done       chan struct{}
	closeDone  sync.Once

	accountAuth atomic.Pointer[AccountClaims]

	reasonMu         sync.Mutex
	disconnectReason string
}

func (h *hostSession) setAccountAuth(claims *AccountClaims) {
	if h == nil {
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
	if h == nil {
		return AccountClaims{}, false
	}
	p := h.accountAuth.Load()
	if p == nil || p.UserID == "" {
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

	session := &hostSession{
		hostID:     reg.HostID,
		publicKey:  ed25519.PublicKey(append([]byte(nil), pubKey...)),
		appVersion: reg.AppVersion,
		region:     reg.Region,
		conn:       conn,
		done:       make(chan struct{}),
	}
	s.applyHostRelayToken(session, reg.RelayToken)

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
		prev.setDisconnectReason("replaced")
		replaced = prev
		replacedStandby = prev.standby
		prev.standby = nil
	}
	s.hosts[reg.HostID] = session
	onlineCount = len(s.hosts)
	s.mu.Unlock()

	statsSID := s.stats.OnHostOnline(session.hostID, session.appVersion, replaced != nil, onlineCount)

	if replaced != nil {
		replaced.conn.CloseWithCode(CloseReplaced, "replaced")
		for _, slot := range replacedStandby {
			slot.conn.CloseWithCode(CloseReplaced, "replaced")
		}
	}

	defer func() {
		session.markDone()
		var orphaned []*pendingPair
		var orphanedStandby []*standbySlot
		var remainingHosts int
		s.mu.Lock()
		orphanedStandby = session.standby
		session.standby = nil
		if s.hosts[session.hostID] == session {
			delete(s.hosts, session.hostID)
			for token, p := range s.pendingPairs {
				if p.hostID == session.hostID {
					delete(s.pendingPairs, token)
					orphaned = append(orphaned, p)
				}
			}
		}
		remainingHosts = len(s.hosts)
		s.mu.Unlock()
		s.stats.OnHostOffline(statsSID, session.getDisconnectReason(), remainingHosts)
		for _, p := range orphaned {
			p.cancelOffline()
		}
		for _, slot := range orphanedStandby {
			slot.conn.CloseWithCode(websocket.CloseGoingAway, "host_offline")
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

func (s *Server) applyHostRelayToken(session *hostSession, rawToken string) {
	tok := strings.TrimSpace(rawToken)
	if tok == "" {
		session.setAccountAuth(nil)
		return
	}
	if claims, ok := s.accountVerifier.Verify(tok); ok {
		session.setAccountAuth(&claims)
		return
	}
	session.setAccountAuth(nil)
}

func (s *Server) handleHostControlFrame(session *hostSession, payload []byte) {
	var msg RefreshAuthMessage
	if err := json.Unmarshal(payload, &msg); err != nil {
		return
	}
	if msg.Type != "refresh_auth" {
		return
	}
	s.applyHostRelayToken(session, msg.RelayToken)
	s.EnforceActiveQuotas()
}

func isTimeoutError(err error) bool {
	var netErr net.Error
	return errors.As(err, &netErr) && netErr.Timeout()
}
