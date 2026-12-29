package relay

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/netip"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
)

type pendingPair struct {
	hostID   string
	token    string
	client   *wsConn
	matched  chan *acceptHandoff
	offline  chan struct{}
	draining chan struct{}
	onceOff  sync.Once
	onceDrn  sync.Once
}

func (p *pendingPair) cancelOffline() {
	p.onceOff.Do(func() {
		close(p.offline)
	})
}

func (p *pendingPair) cancelDrain() {
	p.onceDrn.Do(func() {
		close(p.draining)
	})
}

type acceptHandoff struct {
	host *wsConn
	done chan struct{}
}

type activePair struct {
	hostID      string
	hostSession *hostSession
	clientAuth  *AccountClaims
	client      *wsConn
	host        *wsConn
	ctx         context.Context
	cancel      context.CancelFunc
}

const clientRelayTokenSubprotoPrefix = "codexhost-rt."

func extractClientRelayToken(r *http.Request) (token string, matchedSubproto string) {
	for _, sp := range websocket.Subprotocols(r) {
		if strings.HasPrefix(sp, clientRelayTokenSubprotoPrefix) {
			matchedSubproto = sp
			break
		}
	}
	auth := r.Header.Get("Authorization")
	const bearerPrefix = "Bearer "
	if len(auth) > len(bearerPrefix) && strings.EqualFold(auth[:len(bearerPrefix)], bearerPrefix) {
		if tok := strings.TrimSpace(auth[len(bearerPrefix):]); tok != "" {
			return tok, matchedSubproto
		}
	}
	if matchedSubproto != "" {
		return strings.TrimSpace(strings.TrimPrefix(matchedSubproto, clientRelayTokenSubprotoPrefix)), matchedSubproto
	}
	return "", ""
}

const (
	standbyStateClaimed   int32 = 0
	standbyStateCommitted int32 = 1
	standbyStateAborted   int32 = 2
)

type standbyPairHandoff struct {
	client          *wsConn
	pair            *activePair
	hostPumpDone    chan struct{}
	doneOnce        sync.Once
	firstFrameTimer *time.Timer
	keepalive       atomic.Pointer[pairKeepalive]
	gotFirstFrame   atomic.Bool
	timedOut        atomic.Bool
	state           atomic.Int32
}

func (h *standbyPairHandoff) markDone() {
	h.doneOnce.Do(func() {
		close(h.hostPumpDone)
	})
}

type standbySlot struct {
	hostID   string
	session  *hostSession
	conn     *wsConn
	handoff  atomic.Pointer[standbyPairHandoff]
	stopHB   chan struct{}
	stopOnce sync.Once
}

func (slot *standbySlot) stopHeartbeat() {
	slot.stopOnce.Do(func() {
		close(slot.stopHB)
	})
}

func removeStandbyLocked(session *hostSession, target *standbySlot) bool {
	for i, s := range session.standby {
		if s == target {
			session.standby = append(session.standby[:i], session.standby[i+1:]...)
			return true
		}
	}
	return false
}

func (s *Server) handleStandby(w http.ResponseWriter, r *http.Request, hostID string) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if s.isHighLoad() {
		if s.activeConns.Load() >= int64(s.cfg.MaxConns) {
			writeBusyRejection(w, http.StatusServiceUnavailable, "service unavailable")
			return
		}
		s.mu.Lock()
		session, online := s.hosts[hostID]
		standbyFull := online && len(session.standby) >= s.cfg.MaxStandbyPerHost
		s.mu.Unlock()
		if standbyFull {
			writeBusyRejection(w, http.StatusTooManyRequests, "standby_pool_full")
			return
		}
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

	s.mu.Lock()
	if s.draining {
		s.mu.Unlock()
		conn.SendDrain(DrainRetryAfterMs)
		conn.CloseWithCode(websocket.CloseGoingAway, "draining")
		return
	}
	if s.policy.IsHostDisabled(hostID) {
		s.mu.Unlock()
		conn.CloseWithCode(CloseForbidden, "disabled")
		return
	}
	session, online := s.hosts[hostID]
	if !online {
		s.mu.Unlock()
		conn.CloseWithCode(CloseNotFound, "offline")
		return
	}
	if len(session.standby) >= s.cfg.MaxStandbyPerHost {
		s.mu.Unlock()
		conn.CloseWithCode(CloseTooMany, "standby_pool_full")
		return
	}
	pubKey := session.publicKey
	s.mu.Unlock()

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
			conn.CloseWithCode(CloseTimeout, "standby_auth_timeout")
		}
		return
	}
	if msgType != websocket.TextMessage {
		conn.CloseWithCode(CloseBadRequest, "expected_text_standby")
		return
	}

	var auth StandbyAuthMessage
	if err := json.Unmarshal(payload, &auth); err != nil || auth.Type != "standby" || auth.HostID != hostID {
		conn.CloseWithCode(CloseBadRequest, "invalid_standby_message")
		return
	}
	sig, err := DecodeBase64URL(auth.Signature)
	if err != nil || !VerifyStandbySignature(hostID, nonce, pubKey, sig) {
		conn.CloseWithCode(CloseUnauthorized, "invalid_signature")
		return
	}

	// Send standby_ready before adding to the pool so the host always sees standby_ready before paired.
	if err := conn.WriteJSON(StandbyReadyMessage{Type: "standby_ready"}); err != nil {
		return
	}

	rawConn.SetReadLimit(MaxFrameBytes)
	_ = rawConn.SetReadDeadline(time.Time{})

	slot := &standbySlot{
		hostID:  hostID,
		session: session,
		conn:    conn,
		stopHB:  make(chan struct{}),
	}

	s.mu.Lock()
	if s.draining {
		s.mu.Unlock()
		conn.SendDrain(DrainRetryAfterMs)
		conn.CloseWithCode(websocket.CloseGoingAway, "draining")
		return
	}
	if s.policy.IsHostDisabled(hostID) {
		s.mu.Unlock()
		conn.CloseWithCode(CloseForbidden, "disabled")
		return
	}
	if s.hosts[hostID] != session {
		s.mu.Unlock()
		conn.CloseWithCode(CloseNotFound, "offline")
		return
	}
	if len(session.standby) >= s.cfg.MaxStandbyPerHost {
		s.mu.Unlock()
		conn.CloseWithCode(CloseTooMany, "standby_pool_full")
		return
	}
	session.standby = append(session.standby, slot)
	s.mu.Unlock()

	hbDone := make(chan struct{})
	go func() {
		defer close(hbDone)
		interval := s.cfg.HeartbeatInterval
		if interval <= 0 {
			return
		}
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		tracker := newPingTracker(conn)
		for {
			select {
			case <-ticker.C:
				if slot.handoff.Load() != nil {
					return
				}
				if reason, ok := tracker.tick("standby_heartbeat_timeout", "standby_ping_failed"); !ok {
					if slot.handoff.Load() == nil {
						conn.CloseWithCode(CloseTimeout, reason)
					}
					return
				}
			case <-slot.stopHB:
				return
			case <-session.done:
				return
			}
		}
	}()

	defer func() {
		slot.stopHeartbeat()
		<-hbDone
		s.mu.Lock()
		removeStandbyLocked(session, slot)
		s.mu.Unlock()
		if h := slot.handoff.Load(); h != nil {
			h.firstFrameTimer.Stop()
			h.pair.cancel()
			h.markDone()
		}
	}()

	// Single reader loop: detects disconnects/pongs while idle, then becomes Host -> Client pump once claimed.
	for {
		mt, data, err := rawConn.ReadMessage()
		h := slot.handoff.Load()
		if h == nil {
			s.mu.Lock()
			h = slot.handoff.Load()
			if h == nil {
				removeStandbyLocked(session, slot)
				s.mu.Unlock()
				if err == nil {
					conn.CloseWithCode(CloseBadRequest, "unexpected_standby_frame")
				}
				return
			}
			s.mu.Unlock()
		}

		if err != nil {
			h.firstFrameTimer.Stop()
			if h.state.CompareAndSwap(standbyStateClaimed, standbyStateAborted) || h.state.Load() == standbyStateAborted {
				conn.CloseRaw()
			} else if !h.keepalive.Load().isTimedOut() && h.pair.ctx.Err() == nil && !(!h.gotFirstFrame.Load() && h.timedOut.Load()) {
				handleRelayReadError(err, conn, h.client)
			}
			h.pair.cancel()
			h.markDone()
			return
		}
		if mt != websocket.BinaryMessage {
			h.firstFrameTimer.Stop()
			if h.state.CompareAndSwap(standbyStateClaimed, standbyStateAborted) || h.state.Load() == standbyStateAborted {
				conn.CloseWithCode(CloseBadRequest, "binary_only")
			} else {
				conn.CloseWithCode(CloseBadRequest, "binary_only")
				h.client.CloseWithCode(CloseBadRequest, "binary_only")
			}
			h.pair.cancel()
			h.markDone()
			return
		}
		if !h.gotFirstFrame.Swap(true) {
			h.firstFrameTimer.Stop()
		}
		if !s.forwardPairFrame(h.pair, hostID, true, data, conn, h.client) {
			h.firstFrameTimer.Stop()
			h.markDone()
			return
		}
	}
}

// Use the connecting socket's peer only. A client can supply arbitrary forwarding headers.
func (h *hostSession) clientIPRef(remoteAddr string) string {
	if !h.ipLookup {
		return ""
	}
	peer, err := netip.ParseAddrPort(remoteAddr)
	if err != nil {
		return ""
	}
	ref, err := GenerateRandomToken(16)
	if err != nil {
		return ""
	}
	h.peerIPs.Store(ref, peer.Addr().Unmap().WithZone("").String())
	return ref
}

func (s *Server) handleConnect(w http.ResponseWriter, r *http.Request, hostID string) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	rawToken, matchedSubproto := extractClientRelayToken(r)
	var clientAuth *AccountClaims
	if claims, ok := s.accountVerifier.Verify(rawToken); ok {
		clientAuth = &claims
	}
	if s.isHighLoad() {
		if s.activeConns.Load() >= int64(s.cfg.MaxConns) {
			writeBusyRejection(w, http.StatusServiceUnavailable, "service unavailable")
			return
		}
		if s.isMonthlyQuotaExceeded() {
			s.stats.RecordQuotaRejected(hostID)
			writeBusyRejection(w, http.StatusTooManyRequests, "monthly_quota_exceeded")
			return
		}
		if s.isMonthlyQuotaDraining() {
			s.stats.RecordQuotaRejected(hostID)
			writeBusyRejection(w, http.StatusServiceUnavailable, "monthly_quota_draining")
			return
		}
		s.mu.Lock()
		hostSess := s.hosts[hostID]
		overHostLimit := s.hostPairCounts[hostID] >= s.cfg.MaxClientsPerHost
		s.mu.Unlock()
		subj, dailyQuota, _, _ := s.resolveQuotaTarget(hostID, hostSess, clientAuth)
		if s.isSubjectDailyQuotaExceeded(subj, dailyQuota) {
			s.stats.RecordSubjectQuotaRejected(hostID, subj)
			writeBusyRejection(w, http.StatusTooManyRequests, "daily_quota_exceeded")
			return
		}
		if overHostLimit {
			writeBusyRejection(w, http.StatusTooManyRequests, "too_many")
			return
		}
	}
	ok, _ := s.beginConn()
	if !ok {
		writeBusyRejection(w, http.StatusServiceUnavailable, "service unavailable")
		return
	}
	defer s.endConn()

	var respHeader http.Header
	if matchedSubproto != "" {
		respHeader = http.Header{
			"Sec-WebSocket-Protocol": []string{matchedSubproto},
		}
	}
	rawConn, err := s.upgrader.Upgrade(w, r, respHeader)
	if err != nil {
		return
	}
	client := newWSConn(rawConn, s.cfg.WriteTimeout)
	defer client.CloseRaw()

	s.mu.Lock()
	if s.draining {
		s.mu.Unlock()
		client.SendDrain(DrainRetryAfterMs)
		client.CloseWithCode(websocket.CloseGoingAway, "draining")
		return
	}
	if s.policy.IsHostDisabled(hostID) {
		s.mu.Unlock()
		client.CloseWithCode(CloseForbidden, "disabled")
		return
	}
	if s.isMonthlyQuotaExceeded() {
		s.mu.Unlock()
		s.stats.RecordQuotaRejected(hostID)
		client.CloseWithCode(CloseTooMany, "monthly_quota_exceeded")
		return
	}
	if s.isMonthlyQuotaDraining() {
		s.mu.Unlock()
		s.stats.RecordQuotaRejected(hostID)
		client.CloseWithCode(CloseTooMany, "monthly_quota_draining")
		return
	}
	host, online := s.hosts[hostID]
	subj, dailyQuota, _, _ := s.resolveQuotaTarget(hostID, host, clientAuth)
	if s.isSubjectDailyQuotaExceeded(subj, dailyQuota) {
		s.mu.Unlock()
		s.stats.RecordSubjectQuotaRejected(hostID, subj)
		client.CloseWithCode(CloseTooMany, "daily_quota_exceeded")
		return
	}
	if !online {
		s.mu.Unlock()
		client.CloseWithCode(CloseNotFound, "offline")
		return
	}
	if s.hostPairCounts[hostID] >= s.cfg.MaxClientsPerHost {
		s.mu.Unlock()
		client.CloseWithCode(CloseTooMany, "too_many")
		return
	}
	s.hostPairCounts[hostID]++
	s.mu.Unlock()

	var pendingToken string
	defer func() {
		s.mu.Lock()
		if pendingToken != "" {
			delete(s.pendingPairs, pendingToken)
		}
		s.hostPairCounts[hostID]--
		if s.hostPairCounts[hostID] <= 0 {
			delete(s.hostPairCounts, hostID)
		}
		s.mu.Unlock()
	}()

	// Fast path: try popping an alive pre-warmed standby host socket in 0 ms memory time.
	for {
		s.mu.Lock()
		if s.draining {
			s.mu.Unlock()
			client.SendDrain(DrainRetryAfterMs)
			client.CloseWithCode(websocket.CloseGoingAway, "draining")
			return
		}
		host, online = s.hosts[hostID]
		if !online {
			s.mu.Unlock()
			client.CloseWithCode(CloseNotFound, "offline")
			return
		}
		if len(host.standby) == 0 {
			s.mu.Unlock()
			break
		}

		slot := host.standby[0]
		host.standby = host.standby[1:]
		remaining := len(host.standby)
		ctrlConn := host.conn

		pairCtx, pairCancel := context.WithCancel(context.Background())
		pair := &activePair{
			hostID:      hostID,
			hostSession: host,
			clientAuth:  clientAuth,
			client:      client,
			host:        slot.conn,
			ctx:         pairCtx,
			cancel:      pairCancel,
		}
		handoff := &standbyPairHandoff{
			client:       client,
			pair:         pair,
			hostPumpDone: make(chan struct{}),
		}
		handoff.firstFrameTimer = time.AfterFunc(s.cfg.FirstFrameTimeout, func() {
			if !handoff.gotFirstFrame.Load() {
				handoff.timedOut.Store(true)
				slot.conn.CloseWithCode(CloseTimeout, "first_frame_timeout")
				if handoff.state.Load() == standbyStateCommitted {
					client.CloseWithCode(CloseTimeout, "first_frame_timeout")
					pair.cancel()
				}
			}
		})
		slot.handoff.Store(handoff)
		slot.stopHeartbeat()
		s.activePairs[pair] = struct{}{}
		s.mu.Unlock()

		// Notify host control channel asynchronously to replenish the standby pool.
		go func(ctrl *wsConn, avail, target int) {
			_ = ctrl.WriteJSON(ReplenishStandbyMessage{
				Type:      "replenish_standby",
				Available: avail,
				Target:    target,
			})
		}(ctrlConn, remaining, s.cfg.MaxStandbyPerHost)

		// Notify standby host socket first; if it silently died before pairing, try the next slot.
		ref := host.clientIPRef(r.RemoteAddr)
		if err := slot.conn.WriteJSON(PairedMessage{Type: "paired", ClientIPRef: ref}); err != nil {
			host.peerIPs.Delete(ref)
			handoff.state.CompareAndSwap(standbyStateClaimed, standbyStateAborted)
			handoff.firstFrameTimer.Stop()
			pair.cancel()
			slot.conn.CloseRaw()
			<-handoff.hostPumpDone
			s.mu.Lock()
			delete(s.activePairs, pair)
			s.mu.Unlock()
			continue
		}

		if !handoff.state.CompareAndSwap(standbyStateClaimed, standbyStateCommitted) {
			host.peerIPs.Delete(ref)
			handoff.firstFrameTimer.Stop()
			pair.cancel()
			slot.conn.CloseRaw()
			<-handoff.hostPumpDone
			s.mu.Lock()
			delete(s.activePairs, pair)
			s.mu.Unlock()
			continue
		}

		defer host.peerIPs.Delete(ref)
		s.relayStandbyPair(client, slot.conn, pair, handoff)
		return
	}

	// Fallback path when standby pool is empty: legacy incoming + /v2/accept/{hostId}/{pairToken}.
	token, err := GenerateRandomToken(32)
	if err != nil {
		client.CloseWithCode(websocket.CloseInternalServerErr, "token_error")
		return
	}
	pending := &pendingPair{
		hostID:   hostID,
		token:    token,
		client:   client,
		matched:  make(chan *acceptHandoff, 1),
		offline:  make(chan struct{}),
		draining: make(chan struct{}),
	}

	s.mu.Lock()
	if s.draining {
		s.mu.Unlock()
		client.SendDrain(DrainRetryAfterMs)
		client.CloseWithCode(websocket.CloseGoingAway, "draining")
		return
	}
	host, online = s.hosts[hostID]
	if !online {
		s.mu.Unlock()
		client.CloseWithCode(CloseNotFound, "offline")
		return
	}
	pendingToken = token
	s.pendingPairs[token] = pending
	s.mu.Unlock()

	ref := host.clientIPRef(r.RemoteAddr)
	defer host.peerIPs.Delete(ref)
	if err := host.conn.WriteJSON(IncomingMessage{
		Type:        "incoming",
		PairToken:   token,
		ClientIPRef: ref,
	}); err != nil {
		client.CloseWithCode(CloseNotFound, "offline")
		return
	}

	timer := time.NewTimer(s.cfg.PairTimeout)
	defer timer.Stop()

	var handoff *acceptHandoff
	select {
	case handoff = <-pending.matched:
	case <-pending.offline:
		client.CloseWithCode(CloseNotFound, "offline")
		return
	case <-pending.draining:
		client.CloseWithCode(websocket.CloseGoingAway, "draining")
		return
	case <-timer.C:
		// Remove pending atomically; handle race where accept or host disconnect won.
		s.mu.Lock()
		_, stillPending := s.pendingPairs[token]
		if stillPending {
			delete(s.pendingPairs, token)
		}
		s.mu.Unlock()
		if stillPending {
			client.CloseWithCode(CloseTimeout, "pair_timeout")
			return
		}
		select {
		case handoff = <-pending.matched:
		case <-pending.offline:
			client.CloseWithCode(CloseNotFound, "offline")
			return
		case <-pending.draining:
			client.CloseWithCode(websocket.CloseGoingAway, "draining")
			return
		}
	}

	defer close(handoff.done)
	s.relayPair(hostID, client, handoff.host, clientAuth)
}

func (s *Server) relayStandbyPair(client, host *wsConn, pair *activePair, handoff *standbyPairHandoff) {
	subj, _, _, tier := s.resolvePairQuotaTarget(pair)
	statsPID := s.stats.OnPairStartForSubject(pair.hostID, subj, tier)
	var ka *pairKeepalive
	defer func() {
		pair.cancel()
		handoff.firstFrameTimer.Stop()
		if ka.isTimedOut() {
			ka.wait()
		} else {
			ka.stop()
		}
		s.mu.Lock()
		delete(s.activePairs, pair)
		s.mu.Unlock()
		client.CloseRaw()
		host.CloseRaw()
		ka.wait()
		<-handoff.hostPumpDone
		s.stats.OnPairEnd(statsPID)
	}()

	if err := client.WriteJSON(PairedMessage{
		Type:       "paired",
		CDNBaseURL: s.cfg.CDNBaseURL,
	}); err != nil {
		host.CloseWithCode(websocket.CloseGoingAway, "client_closed")
		return
	}

	client.conn.SetReadLimit(MaxFrameBytes)
	ka = s.startPairKeepalive(client, host, handoff)

	// Client -> Host pump (Host -> Client pump runs on handleStandby's reader goroutine).
	for {
		msgType, data, err := client.conn.ReadMessage()
		if err != nil {
			if !ka.isTimedOut() && pair.ctx.Err() == nil {
				handleRelayReadError(err, client, host)
			}
			return
		}
		if msgType != websocket.BinaryMessage {
			client.CloseWithCode(CloseBadRequest, "binary_only")
			host.CloseWithCode(CloseBadRequest, "binary_only")
			return
		}
		if !s.forwardPairFrame(pair, pair.hostID, false, data, client, host) {
			return
		}
	}
}

func (s *Server) handleAccept(w http.ResponseWriter, r *http.Request, hostID, pairToken string) {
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
	hostConn := newWSConn(rawConn, s.cfg.WriteTimeout)
	defer hostConn.CloseRaw()

	s.mu.Lock()
	if s.policy.IsHostDisabled(hostID) {
		s.mu.Unlock()
		hostConn.CloseWithCode(CloseForbidden, "disabled")
		return
	}
	pending, exists := s.pendingPairs[pairToken]
	if !exists || pending.hostID != hostID {
		s.mu.Unlock()
		hostConn.CloseWithCode(CloseNotFound, "pair_not_found")
		return
	}
	delete(s.pendingPairs, pairToken)
	s.mu.Unlock()

	handoff := &acceptHandoff{
		host: hostConn,
		done: make(chan struct{}),
	}
	pending.matched <- handoff
	<-handoff.done
}

func (s *Server) relayPair(hostID string, client, host *wsConn, clientAuth *AccountClaims) {
	pairCtx, pairCancel := context.WithCancel(context.Background())
	pair := &activePair{
		hostID:     hostID,
		clientAuth: clientAuth,
		client:     client,
		host:       host,
		ctx:        pairCtx,
		cancel:     pairCancel,
	}

	s.mu.Lock()
	if s.draining {
		s.mu.Unlock()
		pair.cancel()
		client.SendDrain(DrainRetryAfterMs)
		host.SendDrain(DrainRetryAfterMs)
		client.CloseWithCode(websocket.CloseGoingAway, "draining")
		host.CloseWithCode(websocket.CloseGoingAway, "draining")
		return
	}
	if s.policy.IsHostDisabled(hostID) {
		s.mu.Unlock()
		pair.cancel()
		closePairWithCode(client, host, CloseForbidden, "disabled")
		return
	}
	pair.hostSession = s.hosts[hostID]
	s.activePairs[pair] = struct{}{}
	s.mu.Unlock()

	subj, _, _, tier := s.resolvePairQuotaTarget(pair)
	statsPID := s.stats.OnPairStartForSubject(hostID, subj, tier)
	var ka *pairKeepalive
	defer func() {
		pair.cancel()
		if ka.isTimedOut() {
			ka.wait()
		} else {
			ka.stop()
		}
		s.mu.Lock()
		delete(s.activePairs, pair)
		s.mu.Unlock()
		client.CloseRaw()
		host.CloseRaw()
		ka.wait()
		s.stats.OnPairEnd(statsPID)
	}()

	if err := client.WriteJSON(PairedMessage{
		Type:       "paired",
		CDNBaseURL: s.cfg.CDNBaseURL,
	}); err != nil {
		host.CloseWithCode(websocket.CloseGoingAway, "client_closed")
		return
	}

	client.conn.SetReadLimit(MaxFrameBytes)
	host.conn.SetReadLimit(MaxFrameBytes)
	ka = s.startPairKeepalive(client, host, nil)

	var wg sync.WaitGroup
	wg.Add(2)

	// Host -> Client pump (enforces FirstFrameTimeout until first host binary frame arrives).
	go func() {
		defer wg.Done()
		defer pair.cancel()
		receivedFirst := false
		_ = host.conn.SetReadDeadline(time.Now().Add(s.cfg.FirstFrameTimeout))
		for {
			msgType, data, err := host.conn.ReadMessage()
			if err != nil {
				if ka.isTimedOut() || pair.ctx.Err() != nil {
					return
				}
				if !receivedFirst && isTimeoutError(err) {
					host.CloseWithCode(CloseTimeout, "first_frame_timeout")
					client.CloseWithCode(CloseTimeout, "first_frame_timeout")
					return
				}
				handleRelayReadError(err, host, client)
				return
			}
			if msgType != websocket.BinaryMessage {
				host.CloseWithCode(CloseBadRequest, "binary_only")
				client.CloseWithCode(CloseBadRequest, "binary_only")
				return
			}
			if !receivedFirst {
				receivedFirst = true
				_ = host.conn.SetReadDeadline(time.Time{})
			}
			if !s.forwardPairFrame(pair, hostID, true, data, host, client) {
				return
			}
		}
	}()

	// Client -> Host pump.
	go func() {
		defer wg.Done()
		defer pair.cancel()
		for {
			msgType, data, err := client.conn.ReadMessage()
			if err != nil {
				if !ka.isTimedOut() && pair.ctx.Err() == nil {
					handleRelayReadError(err, client, host)
				}
				return
			}
			if msgType != websocket.BinaryMessage {
				client.CloseWithCode(CloseBadRequest, "binary_only")
				host.CloseWithCode(CloseBadRequest, "binary_only")
				return
			}
			if !s.forwardPairFrame(pair, hostID, false, data, client, host) {
				return
			}
		}
	}()

	wg.Wait()
}

func (s *Server) forwardPairFrame(pair *activePair, hostID string, isUpload bool, data []byte, src, dst *wsConn) bool {
	subj, dailyQuota, rateLimit, tier := s.resolvePairQuotaTarget(pair)
	if s.isMonthlyQuotaExceeded() {
		s.stats.RecordSubjectQuotaRejected(hostID, subj)
		pair.cancel()
		closePairWithCode(src, dst, CloseTooMany, "monthly_quota_exceeded")
		return false
	}
	if s.isSubjectDailyQuotaExceeded(subj, dailyQuota) {
		s.stats.RecordSubjectQuotaRejected(hostID, subj)
		pair.cancel()
		closePairWithCode(src, dst, CloseTooMany, "daily_quota_exceeded")
		return false
	}

	n := int64(len(data))
	src.BeginPacing()
	throttled, waitErr := s.policy.WaitRateWithLimit(pair.ctx, subj, rateLimit, n)
	src.EndPacing()
	if waitErr != nil {
		return false
	}
	if throttled {
		s.stats.RecordRateLimited()
	}

	monthlyQuota := s.policy.MonthlyQuotaBytes()
	res, rejectReason := s.stats.ReserveRelayQuotaForSubject(hostID, subj, n, monthlyQuota, dailyQuota)
	if rejectReason != "" {
		s.stats.RecordSubjectQuotaRejected(hostID, subj)
		pair.cancel()
		closePairWithCode(src, dst, CloseTooMany, rejectReason)
		return false
	}

	if err := dst.WriteBinary(data); err != nil {
		s.stats.ReleaseRelayQuota(res)
		src.CloseWithCode(websocket.CloseGoingAway, "peer_write_error")
		return false
	}

	var up, down int64
	if isUpload {
		up = n
	} else {
		down = n
	}
	monthBytes, subjectTodayBytes := s.stats.CommitRelayQuotaWithTier(res, up, down, tier)

	if monthlyQuota := s.policy.MonthlyQuotaBytes(); monthlyQuota > 0 {
		if monthBytes >= monthlyQuota {
			s.stats.RecordSubjectQuotaRejected(hostID, subj)
			pair.cancel()
			closePairWithCode(src, dst, CloseTooMany, "monthly_quota_exceeded")
			s.closeActivePairsForMonthlyQuota(pair)
			return false
		}
		if monthBytes >= SoftDrainThresholdBytes(monthlyQuota) {
			s.syncSoftDrainState()
		}
	}
	if dailyQuota > 0 && subjectTodayBytes >= dailyQuota {
		s.stats.RecordSubjectQuotaRejected(hostID, subj)
		pair.cancel()
		closePairWithCode(src, dst, CloseTooMany, "daily_quota_exceeded")
		s.closeActivePairsForDailyQuotaSubject(subj, pair)
		return false
	}
	return true
}

type pingTracker struct {
	conn            *wsConn
	awaitingPong    bool
	lastPongCount   uint64
	lastPacingEpoch uint64
	missedPongs     int
}

func newPingTracker(conn *wsConn) pingTracker {
	return pingTracker{
		conn:            conn,
		lastPongCount:   conn.PongCount(),
		lastPacingEpoch: conn.PacingEpoch(),
	}
}

func (p *pingTracker) tick(timeoutReason, failReason string) (string, bool) {
	pacing := p.conn.IsPacing()
	epoch := p.conn.PacingEpoch()
	if pacing || epoch != p.lastPacingEpoch {
		// While the reader goroutine is intentionally paused in WaitRate (or just exited it),
		// incoming pongs wait in the socket buffer. Keep sending pings to detect write errors,
		// without counting missed pongs against a healthy paced tunnel.
		p.missedPongs = 0
		p.lastPongCount = p.conn.PongCount()
		p.lastPacingEpoch = epoch
		p.awaitingPong = !pacing
		if err := p.conn.WritePing(); err != nil {
			return failReason, false
		}
		return "", true
	}
	if p.awaitingPong {
		cur := p.conn.PongCount()
		if cur != p.lastPongCount {
			p.missedPongs = 0
			p.lastPongCount = cur
		} else {
			p.missedPongs++
			if p.missedPongs > MaxMissedPongs {
				return timeoutReason, false
			}
		}
	} else {
		p.lastPongCount = p.conn.PongCount()
	}
	p.awaitingPong = true
	if err := p.conn.WritePing(); err != nil {
		return failReason, false
	}
	return "", true
}

type pairKeepalive struct {
	cancel   context.CancelFunc
	done     chan struct{}
	timedOut atomic.Bool
}

func (k *pairKeepalive) stop() {
	if k == nil {
		return
	}
	k.cancel()
}

func (k *pairKeepalive) wait() {
	if k == nil {
		return
	}
	<-k.done
}

func (k *pairKeepalive) isTimedOut() bool {
	return k != nil && k.timedOut.Load()
}

func closePairWithCode(a, b *wsConn, code int, reason string) {
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		a.CloseWithCode(code, reason)
	}()
	go func() {
		defer wg.Done()
		b.CloseWithCode(code, reason)
	}()
	wg.Wait()
}

func (s *Server) startPairKeepalive(client, host *wsConn, handoff *standbyPairHandoff) *pairKeepalive {
	interval := s.cfg.HeartbeatInterval
	if interval <= 0 {
		return nil
	}
	ctx, cancel := context.WithCancel(context.Background())
	ka := &pairKeepalive{
		cancel: cancel,
		done:   make(chan struct{}),
	}
	if handoff != nil {
		handoff.keepalive.Store(ka)
	}
	go func() {
		defer close(ka.done)
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		hostTracker := newPingTracker(host)
		clientTracker := newPingTracker(client)
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				if reason, ok := hostTracker.tick("pair_heartbeat_timeout", "pair_ping_failed"); !ok {
					if ctx.Err() == nil {
						ka.timedOut.Store(true)
						cancel()
						closePairWithCode(host, client, CloseTimeout, reason)
					}
					return
				}
				if ctx.Err() != nil {
					return
				}
				if reason, ok := clientTracker.tick("pair_heartbeat_timeout", "pair_ping_failed"); !ok {
					if ctx.Err() == nil {
						ka.timedOut.Store(true)
						cancel()
						closePairWithCode(client, host, CloseTimeout, reason)
					}
					return
				}
			}
		}
	}()
	return ka
}

func handleRelayReadError(err error, src, dst *wsConn) {
	if errors.Is(err, websocket.ErrReadLimit) {
		src.CloseWithCode(websocket.CloseMessageTooBig, "frame_too_large")
		dst.CloseWithCode(websocket.CloseMessageTooBig, "frame_too_large")
		return
	}
	var ce *websocket.CloseError
	if errors.As(err, &ce) && isForwardableCloseCode(ce.Code) {
		dst.CloseWithCode(ce.Code, ce.Text)
		src.CloseRaw()
		return
	}
	dst.CloseWithCode(websocket.CloseNormalClosure, "")
	src.CloseRaw()
}
