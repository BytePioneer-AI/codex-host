package relay

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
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
	hostID string
	client *wsConn
	host   *wsConn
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
	ok, _ := s.beginConn()
	if !ok {
		http.Error(w, "service unavailable", http.StatusServiceUnavailable)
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
			} else if !h.keepalive.Load().isTimedOut() && !(!h.gotFirstFrame.Load() && h.timedOut.Load()) {
				handleRelayReadError(err, conn, h.client)
			}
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
			h.markDone()
			return
		}
		if !h.gotFirstFrame.Swap(true) {
			h.firstFrameTimer.Stop()
		}
		if err := h.client.WriteBinary(data); err != nil {
			h.firstFrameTimer.Stop()
			conn.CloseWithCode(websocket.CloseGoingAway, "peer_write_error")
			h.markDone()
			return
		}
	}
}

func (s *Server) handleConnect(w http.ResponseWriter, r *http.Request, hostID string) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	ok, _ := s.beginConn()
	if !ok {
		http.Error(w, "service unavailable", http.StatusServiceUnavailable)
		return
	}
	defer s.endConn()

	rawConn, err := s.upgrader.Upgrade(w, r, nil)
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
	host, online := s.hosts[hostID]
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

		pair := &activePair{
			hostID: hostID,
			client: client,
			host:   slot.conn,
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
		if err := slot.conn.WriteJSON(PairedMessage{Type: "paired"}); err != nil {
			handoff.state.CompareAndSwap(standbyStateClaimed, standbyStateAborted)
			handoff.firstFrameTimer.Stop()
			slot.conn.CloseRaw()
			<-handoff.hostPumpDone
			s.mu.Lock()
			delete(s.activePairs, pair)
			s.mu.Unlock()
			continue
		}

		if !handoff.state.CompareAndSwap(standbyStateClaimed, standbyStateCommitted) {
			handoff.firstFrameTimer.Stop()
			slot.conn.CloseRaw()
			<-handoff.hostPumpDone
			s.mu.Lock()
			delete(s.activePairs, pair)
			s.mu.Unlock()
			continue
		}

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

	if err := host.conn.WriteJSON(IncomingMessage{
		Type:      "incoming",
		PairToken: token,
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
	s.relayPair(hostID, client, handoff.host)
}

func (s *Server) relayStandbyPair(client, host *wsConn, pair *activePair, handoff *standbyPairHandoff) {
	var ka *pairKeepalive
	defer func() {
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
			if !ka.isTimedOut() {
				handleRelayReadError(err, client, host)
			}
			return
		}
		if msgType != websocket.BinaryMessage {
			client.CloseWithCode(CloseBadRequest, "binary_only")
			host.CloseWithCode(CloseBadRequest, "binary_only")
			return
		}
		if err := host.WriteBinary(data); err != nil {
			client.CloseWithCode(websocket.CloseGoingAway, "peer_write_error")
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
		http.Error(w, "service unavailable", http.StatusServiceUnavailable)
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

func (s *Server) relayPair(hostID string, client, host *wsConn) {
	pair := &activePair{
		hostID: hostID,
		client: client,
		host:   host,
	}

	s.mu.Lock()
	if s.draining {
		s.mu.Unlock()
		client.SendDrain(DrainRetryAfterMs)
		host.SendDrain(DrainRetryAfterMs)
		client.CloseWithCode(websocket.CloseGoingAway, "draining")
		host.CloseWithCode(websocket.CloseGoingAway, "draining")
		return
	}
	s.activePairs[pair] = struct{}{}
	s.mu.Unlock()

	var ka *pairKeepalive
	defer func() {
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
		receivedFirst := false
		_ = host.conn.SetReadDeadline(time.Now().Add(s.cfg.FirstFrameTimeout))
		for {
			msgType, data, err := host.conn.ReadMessage()
			if err != nil {
				if ka.isTimedOut() {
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
			if err := client.WriteBinary(data); err != nil {
				host.CloseWithCode(websocket.CloseGoingAway, "peer_write_error")
				return
			}
		}
	}()

	// Client -> Host pump.
	go func() {
		defer wg.Done()
		for {
			msgType, data, err := client.conn.ReadMessage()
			if err != nil {
				if !ka.isTimedOut() {
					handleRelayReadError(err, client, host)
				}
				return
			}
			if msgType != websocket.BinaryMessage {
				client.CloseWithCode(CloseBadRequest, "binary_only")
				host.CloseWithCode(CloseBadRequest, "binary_only")
				return
			}
			if err := host.WriteBinary(data); err != nil {
				client.CloseWithCode(websocket.CloseGoingAway, "peer_write_error")
				return
			}
		}
	}()

	wg.Wait()
}

type pingTracker struct {
	conn          *wsConn
	awaitingPong  bool
	lastPongCount uint64
	missedPongs   int
}

func newPingTracker(conn *wsConn) pingTracker {
	return pingTracker{
		conn:          conn,
		lastPongCount: conn.PongCount(),
	}
}

func (p *pingTracker) tick(timeoutReason, failReason string) (string, bool) {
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
