package relay

import (
	"errors"
	"net/http"
	"sync"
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
	s.pendingPairs[token] = pending
	s.mu.Unlock()

	defer func() {
		s.mu.Lock()
		delete(s.pendingPairs, token)
		s.hostPairCounts[hostID]--
		if s.hostPairCounts[hostID] <= 0 {
			delete(s.hostPairCounts, hostID)
		}
		s.mu.Unlock()
	}()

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

	defer func() {
		s.mu.Lock()
		delete(s.activePairs, pair)
		s.mu.Unlock()
		client.CloseRaw()
		host.CloseRaw()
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
				handleRelayReadError(err, client, host)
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
