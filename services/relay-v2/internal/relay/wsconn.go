package relay

import (
	"encoding/json"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
)

// wsConn serializes writes and close frames on a gorilla/websocket connection.
type wsConn struct {
	conn         *websocket.Conn
	writeTimeout time.Duration
	writeMu      sync.Mutex
	closeOnce    sync.Once
	pongCount    atomic.Uint64
	pacing       atomic.Int32
	pacingEpoch  atomic.Uint64
}

func newWSConn(conn *websocket.Conn, writeTimeout time.Duration) *wsConn {
	if writeTimeout <= 0 {
		writeTimeout = 10 * time.Second
	}
	w := &wsConn{
		conn:         conn,
		writeTimeout: writeTimeout,
	}
	// Override the default ping handler so pong writes serialize on writeMu.
	conn.SetPingHandler(func(appData string) error {
		w.writeMu.Lock()
		defer w.writeMu.Unlock()
		return conn.WriteControl(websocket.PongMessage, []byte(appData), time.Now().Add(5*time.Second))
	})
	conn.SetPongHandler(func(string) error {
		w.pongCount.Add(1)
		return nil
	})
	return w
}

// PongCount returns the total number of WebSocket Pong control frames received on this connection.
func (w *wsConn) PongCount() uint64 {
	return w.pongCount.Load()
}

// BeginPacing marks this connection's reader goroutine as intentionally paused for rate limiting.
func (w *wsConn) BeginPacing() {
	w.pacing.Add(1)
	w.pacingEpoch.Add(1)
}

// EndPacing clears the intentional rate-limiting pause mark on this connection.
func (w *wsConn) EndPacing() {
	w.pacingEpoch.Add(1)
	w.pacing.Add(-1)
}

// IsPacing reports whether this connection's reader goroutine is currently paused for rate limiting.
func (w *wsConn) IsPacing() bool {
	return w.pacing.Load() > 0
}

// PacingEpoch monotonically changes on every pacing enter/exit so keepalive can tolerate
// ticks that straddle intentional rate-limit pauses.
func (w *wsConn) PacingEpoch() uint64 {
	return w.pacingEpoch.Load()
}

func (w *wsConn) WriteJSON(v any) error {
	payload, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return w.WriteText(payload)
}

func (w *wsConn) WriteText(data []byte) error {
	w.writeMu.Lock()
	defer w.writeMu.Unlock()
	_ = w.conn.SetWriteDeadline(time.Now().Add(w.writeTimeout))
	return w.conn.WriteMessage(websocket.TextMessage, data)
}

func (w *wsConn) WriteBinary(data []byte) error {
	w.writeMu.Lock()
	defer w.writeMu.Unlock()
	_ = w.conn.SetWriteDeadline(time.Now().Add(w.writeTimeout))
	return w.conn.WriteMessage(websocket.BinaryMessage, data)
}

func (w *wsConn) WritePing() error {
	w.writeMu.Lock()
	defer w.writeMu.Unlock()
	return w.conn.WriteControl(websocket.PingMessage, nil, time.Now().Add(5*time.Second))
}

func (w *wsConn) SendDrain(retryAfterMs int) {
	w.SendDrainWithReason(retryAfterMs, "")
}

func (w *wsConn) SendDrainWithReason(retryAfterMs int, reason string) {
	payload, err := json.Marshal(DrainMessage{
		Type:         "drain",
		RetryAfterMs: retryAfterMs,
		Reason:       reason,
	})
	if err != nil {
		return
	}
	w.writeMu.Lock()
	defer w.writeMu.Unlock()
	_ = w.conn.SetWriteDeadline(time.Now().Add(2 * time.Second))
	_ = w.conn.WriteMessage(websocket.TextMessage, payload)
}

// SendQuotaWarning sends a non-disconnecting quota soft-drain notice bounded by deadline.
func (w *wsConn) SendQuotaWarning(retryAfterMs int, reason string, deadline time.Time) {
	if time.Now().After(deadline) {
		return
	}
	payload, err := json.Marshal(QuotaWarningMessage{
		Type:         "quota_warning",
		RetryAfterMs: retryAfterMs,
		Reason:       reason,
	})
	if err != nil {
		return
	}
	w.writeMu.Lock()
	defer w.writeMu.Unlock()
	if time.Now().After(deadline) {
		return
	}
	writeDeadline := time.Now().Add(2 * time.Second)
	if deadline.Before(writeDeadline) {
		writeDeadline = deadline
	}
	_ = w.conn.SetWriteDeadline(writeDeadline)
	_ = w.conn.WriteMessage(websocket.TextMessage, payload)
}

func (w *wsConn) CloseWithCode(code int, reason string) {
	w.closeOnce.Do(func() {
		w.writeMu.Lock()
		_ = w.conn.WriteControl(
			websocket.CloseMessage,
			websocket.FormatCloseMessage(code, reason),
			time.Now().Add(2*time.Second),
		)
		w.writeMu.Unlock()
		_ = w.conn.Close()
	})
}

func (w *wsConn) CloseRaw() {
	w.closeOnce.Do(func() {
		_ = w.conn.Close()
	})
}

func isForwardableCloseCode(code int) bool {
	if code >= 3000 && code <= 4999 {
		return true
	}
	switch code {
	case websocket.CloseNormalClosure,
		websocket.CloseGoingAway,
		websocket.CloseProtocolError,
		websocket.CloseUnsupportedData,
		websocket.CloseInvalidFramePayloadData,
		websocket.ClosePolicyViolation,
		websocket.CloseMessageTooBig,
		websocket.CloseMandatoryExtension,
		websocket.CloseInternalServerErr:
		return true
	default:
		return false
	}
}
