package relay

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	apnsProductionBaseURL = "https://api.push.apple.com"
	apnsSandboxBaseURL    = "https://api.sandbox.push.apple.com"

	apnsMaxBodyBytes      = 4096
	apnsMaxPayloadBytes   = 3072
	apnsMinTokenHexLen    = 64
	apnsMaxTokenHexLen    = 256
	apnsMaxCollapseIDLen  = 64
	apnsJWTValidity       = 45 * time.Minute
	apnsUpstreamTimeout   = 10 * time.Second
	apnsMaxResponseBytes  = 4096
	apnsMaxBucketEntries  = 4096
	apnsBucketIdleTimeout = 10 * time.Minute

	apnsTokenBurst        = 10.0
	apnsTokenRatePerSec   = 30.0 / 60.0
	apnsIPBurst           = 30.0
	apnsIPRatePerSec      = 120.0 / 60.0
)

type apnsPushRequest struct {
	DeviceToken string          `json:"deviceToken"`
	Environment string          `json:"environment"`
	PushType    string          `json:"pushType"`
	CollapseID  string          `json:"collapseId,omitempty"`
	Priority    *int            `json:"priority,omitempty"`
	Payload     json.RawMessage `json:"payload"`
}

type apnsSuccessResponse struct {
	OK     bool   `json:"ok"`
	APNSID string `json:"apnsId,omitempty"`
}

type apnsErrorResponse struct {
	OK     bool   `json:"ok"`
	Gone   bool   `json:"gone,omitempty"`
	Reason string `json:"reason"`
}

type apnsAppleErrorBody struct {
	Reason string `json:"reason"`
}

type tokenBucketEntry struct {
	tokens   float64
	lastTick time.Time
}

type keyedRateLimiter struct {
	mu          sync.Mutex
	burst       float64
	ratePerSec  float64
	entries     map[string]*tokenBucketEntry
	lastCleanup time.Time
}

func newKeyedRateLimiter(burst, ratePerSec float64) *keyedRateLimiter {
	return &keyedRateLimiter{
		burst:      burst,
		ratePerSec: ratePerSec,
		entries:    make(map[string]*tokenBucketEntry),
	}
}

func (l *keyedRateLimiter) Allow(key string, now time.Time) bool {
	l.mu.Lock()
	defer l.mu.Unlock()

	if len(l.entries) >= apnsMaxBucketEntries || (!l.lastCleanup.IsZero() && now.Sub(l.lastCleanup) >= apnsBucketIdleTimeout) {
		for k, entry := range l.entries {
			if now.Sub(entry.lastTick) >= apnsBucketIdleTimeout {
				delete(l.entries, k)
			}
		}
		if len(l.entries) >= apnsMaxBucketEntries {
			clear(l.entries)
		}
		l.lastCleanup = now
	}
	if l.lastCleanup.IsZero() {
		l.lastCleanup = now
	}

	entry, ok := l.entries[key]
	if !ok {
		l.entries[key] = &tokenBucketEntry{
			tokens:   l.burst - 1,
			lastTick: now,
		}
		return true
	}

	elapsed := now.Sub(entry.lastTick).Seconds()
	if elapsed > 0 {
		entry.tokens += elapsed * l.ratePerSec
		if entry.tokens > l.burst {
			entry.tokens = l.burst
		}
		entry.lastTick = now
	}
	if entry.tokens < 1 {
		return false
	}
	entry.tokens -= 1
	return true
}

// APNSGateway forwards validated push requests to Apple Push Notification service over HTTP/2.
type APNSGateway struct {
	key               *ecdsa.PrivateKey
	keyID             string
	teamID            string
	topic             string
	allowSandbox      bool
	authToken         string
	productionBaseURL string
	sandboxBaseURL    string
	client            *http.Client
	now               func() time.Time

	jwtMu          sync.Mutex
	cachedJWT      string
	cachedJWTUntil time.Time

	ipLimiter    *keyedRateLimiter
	tokenLimiter *keyedRateLimiter
}

// NewAPNSGateway initializes the APNs gateway when key path, key ID, and team ID are all configured.
// Returns (nil, nil) when APNs is not configured.
func NewAPNSGateway(cfg Config) (*APNSGateway, error) {
	keyPath := strings.TrimSpace(cfg.APNSKeyPath)
	keyID := strings.TrimSpace(cfg.APNSKeyID)
	teamID := strings.TrimSpace(cfg.APNSTeamID)
	if keyPath == "" || keyID == "" || teamID == "" {
		return nil, nil
	}

	key, err := loadAPNSP8Key(keyPath)
	if err != nil {
		return nil, fmt.Errorf("load APNs key %q: %w", keyPath, err)
	}

	topic := strings.TrimSpace(cfg.APNSTopic)
	if topic == "" {
		topic = DefaultAPNSTopic
	}
	prodBase := strings.TrimRight(strings.TrimSpace(cfg.APNSProductionBaseURL), "/")
	if prodBase == "" {
		prodBase = apnsProductionBaseURL
	}
	sandboxBase := strings.TrimRight(strings.TrimSpace(cfg.APNSSandboxBaseURL), "/")
	if sandboxBase == "" {
		sandboxBase = apnsSandboxBaseURL
	}
	client := cfg.APNSHTTPClient
	if client == nil {
		client = &http.Client{
			Timeout: apnsUpstreamTimeout,
			Transport: &http.Transport{
				ForceAttemptHTTP2: true,
				MaxIdleConns:      32,
				IdleConnTimeout:   90 * time.Second,
			},
		}
	}
	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = time.Now
	}

	return &APNSGateway{
		key:               key,
		keyID:             keyID,
		teamID:            teamID,
		topic:             topic,
		allowSandbox:      cfg.APNSAllowSandbox,
		authToken:         strings.TrimSpace(cfg.APNSAuthToken),
		productionBaseURL: prodBase,
		sandboxBaseURL:    sandboxBase,
		client:            client,
		now:               nowFn,
		ipLimiter:         newKeyedRateLimiter(apnsIPBurst, apnsIPRatePerSec),
		tokenLimiter:      newKeyedRateLimiter(apnsTokenBurst, apnsTokenRatePerSec),
	}, nil
}

func loadAPNSP8Key(path string) (*ecdsa.PrivateKey, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	block, _ := pem.Decode(raw)
	if block == nil {
		return nil, errors.New("missing PEM block")
	}
	var parsed any
	if k, err := x509.ParsePKCS8PrivateKey(block.Bytes); err == nil {
		parsed = k
	} else if ecKey, ecErr := x509.ParseECPrivateKey(block.Bytes); ecErr == nil {
		parsed = ecKey
	} else {
		return nil, err
	}
	ecKey, ok := parsed.(*ecdsa.PrivateKey)
	if !ok {
		return nil, errors.New("private key is not ECDSA")
	}
	if ecKey.Curve != elliptic.P256() {
		return nil, errors.New("ECDSA key must use P-256 curve")
	}
	return ecKey, nil
}

func (g *APNSGateway) bearerJWT() (string, error) {
	now := g.now()
	g.jwtMu.Lock()
	defer g.jwtMu.Unlock()

	if g.cachedJWT != "" && now.Before(g.cachedJWTUntil) {
		return g.cachedJWT, nil
	}

	headerJSON, err := json.Marshal(struct {
		Alg string `json:"alg"`
		Kid string `json:"kid"`
	}{Alg: "ES256", Kid: g.keyID})
	if err != nil {
		return "", err
	}
	claimsJSON, err := json.Marshal(struct {
		Iss string `json:"iss"`
		Iat int64  `json:"iat"`
	}{Iss: g.teamID, Iat: now.Unix()})
	if err != nil {
		return "", err
	}

	signingInput := base64.RawURLEncoding.EncodeToString(headerJSON) + "." +
		base64.RawURLEncoding.EncodeToString(claimsJSON)
	digest := sha256.Sum256([]byte(signingInput))
	r, s, err := ecdsa.Sign(rand.Reader, g.key, digest[:])
	if err != nil {
		return "", err
	}
	var sig [64]byte
	r.FillBytes(sig[:32])
	s.FillBytes(sig[32:])

	token := signingInput + "." + base64.RawURLEncoding.EncodeToString(sig[:])
	g.cachedJWT = token
	g.cachedJWTUntil = now.Add(apnsJWTValidity)
	return token, nil
}

func writeAPNSJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func (s *Server) handleAPNSPush(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		writeAPNSJSON(w, http.StatusMethodNotAllowed, apnsErrorResponse{
			OK:     false,
			Reason: "method_not_allowed",
		})
		return
	}
	if s.apns == nil {
		writeAPNSJSON(w, http.StatusServiceUnavailable, apnsErrorResponse{
			OK:     false,
			Reason: "apns_not_configured",
		})
		return
	}
	s.apns.ServeHTTP(w, r)
}

func (g *APNSGateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if g.authToken != "" && !bearerTokenMatches(r.Header.Get("Authorization"), g.authToken) {
		writeAPNSJSON(w, http.StatusUnauthorized, apnsErrorResponse{
			OK:     false,
			Reason: "unauthorized",
		})
		return
	}

	now := g.now()
	clientIP := remoteIPKey(r.RemoteAddr)
	if !g.ipLimiter.Allow(clientIP, now) {
		writeAPNSJSON(w, http.StatusTooManyRequests, apnsErrorResponse{
			OK:     false,
			Reason: "rate_limited",
		})
		return
	}

	body, err := io.ReadAll(io.LimitReader(r.Body, apnsMaxBodyBytes+1))
	if err != nil {
		writeAPNSJSON(w, http.StatusBadRequest, apnsErrorResponse{
			OK:     false,
			Reason: "invalid_body",
		})
		return
	}
	if len(body) > apnsMaxBodyBytes {
		writeAPNSJSON(w, http.StatusRequestEntityTooLarge, apnsErrorResponse{
			OK:     false,
			Reason: "body_too_large",
		})
		return
	}

	var req apnsPushRequest
	dec := json.NewDecoder(bytes.NewReader(body))
	if err := dec.Decode(&req); err != nil {
		writeAPNSJSON(w, http.StatusBadRequest, apnsErrorResponse{
			OK:     false,
			Reason: "invalid_json",
		})
		return
	}
	var trailing any
	if err := dec.Decode(&trailing); err != io.EOF {
		writeAPNSJSON(w, http.StatusBadRequest, apnsErrorResponse{
			OK:     false,
			Reason: "invalid_json",
		})
		return
	}

	if !isValidAPNSHexToken(req.DeviceToken) {
		writeAPNSJSON(w, http.StatusBadRequest, apnsErrorResponse{
			OK:     false,
			Reason: "invalid_device_token",
		})
		return
	}

	normalizedToken := strings.ToLower(req.DeviceToken)
	if !g.tokenLimiter.Allow(normalizedToken, now) {
		writeAPNSJSON(w, http.StatusTooManyRequests, apnsErrorResponse{
			OK:     false,
			Reason: "rate_limited",
		})
		return
	}

	var baseURL string
	switch req.Environment {
	case "production":
		baseURL = g.productionBaseURL
	case "sandbox":
		if !g.allowSandbox {
			writeAPNSJSON(w, http.StatusForbidden, apnsErrorResponse{
				OK:     false,
				Reason: "sandbox_disabled",
			})
			return
		}
		baseURL = g.sandboxBaseURL
	default:
		writeAPNSJSON(w, http.StatusBadRequest, apnsErrorResponse{
			OK:     false,
			Reason: "invalid_environment",
		})
		return
	}

	var topic string
	switch req.PushType {
	case "alert":
		topic = g.topic
	case "liveactivity":
		topic = g.topic + ".push-type.liveactivity"
	default:
		writeAPNSJSON(w, http.StatusBadRequest, apnsErrorResponse{
			OK:     false,
			Reason: "invalid_push_type",
		})
		return
	}

	if !isValidAPNSCollapseID(req.CollapseID) {
		writeAPNSJSON(w, http.StatusBadRequest, apnsErrorResponse{
			OK:     false,
			Reason: "invalid_collapse_id",
		})
		return
	}

	priority := 10
	if req.Priority != nil {
		if *req.Priority != 1 && *req.Priority != 5 && *req.Priority != 10 {
			writeAPNSJSON(w, http.StatusBadRequest, apnsErrorResponse{
				OK:     false,
				Reason: "invalid_priority",
			})
			return
		}
		priority = *req.Priority
	}

	compactedPayload, reason := validateAndCompactAPNSPayload(req.Payload)
	if reason != "" {
		writeAPNSJSON(w, http.StatusBadRequest, apnsErrorResponse{
			OK:     false,
			Reason: reason,
		})
		return
	}

	jwtToken, err := g.bearerJWT()
	if err != nil {
		writeAPNSJSON(w, http.StatusBadGateway, apnsErrorResponse{
			OK:     false,
			Reason: "jwt_sign_failed",
		})
		return
	}

	upstreamURL := baseURL + "/3/device/" + normalizedToken
	upstreamReq, err := http.NewRequestWithContext(r.Context(), http.MethodPost, upstreamURL, bytes.NewReader(compactedPayload))
	if err != nil {
		writeAPNSJSON(w, http.StatusBadGateway, apnsErrorResponse{
			OK:     false,
			Reason: "upstream_request_failed",
		})
		return
	}
	upstreamReq.Header.Set("authorization", "bearer "+jwtToken)
	upstreamReq.Header.Set("apns-push-type", req.PushType)
	upstreamReq.Header.Set("apns-topic", topic)
	upstreamReq.Header.Set("apns-priority", strconv.Itoa(priority))
	if req.CollapseID != "" {
		upstreamReq.Header.Set("apns-collapse-id", req.CollapseID)
	}
	upstreamReq.Header.Set("content-type", "application/json")

	resp, err := g.client.Do(upstreamReq)
	if err != nil {
		writeAPNSJSON(w, http.StatusBadGateway, apnsErrorResponse{
			OK:     false,
			Reason: "upstream_error",
		})
		return
	}
	defer resp.Body.Close()

	respBody, _ := io.ReadAll(io.LimitReader(resp.Body, apnsMaxResponseBytes))
	if resp.StatusCode == http.StatusOK {
		writeAPNSJSON(w, http.StatusOK, apnsSuccessResponse{
			OK:     true,
			APNSID: strings.TrimSpace(resp.Header.Get("apns-id")),
		})
		return
	}

	var appleErr apnsAppleErrorBody
	_ = json.Unmarshal(respBody, &appleErr)
	errReason := strings.TrimSpace(appleErr.Reason)
	if isAPNSGone(resp.StatusCode, errReason) {
		if errReason == "" {
			errReason = "Unregistered"
		}
		writeAPNSJSON(w, http.StatusGone, apnsErrorResponse{
			OK:     false,
			Gone:   true,
			Reason: errReason,
		})
		return
	}

	if errReason == "" {
		errReason = fmt.Sprintf("apns_status_%d", resp.StatusCode)
	}
	writeAPNSJSON(w, http.StatusBadGateway, apnsErrorResponse{
		OK:     false,
		Reason: errReason,
	})
}

func isAPNSGone(status int, reason string) bool {
	if status == http.StatusGone {
		return true
	}
	switch reason {
	case "Unregistered", "BadDeviceToken", "DeviceTokenNotForTopic":
		return true
	default:
		return false
	}
}

func bearerTokenMatches(authHeader, expected string) bool {
	const prefix = "Bearer "
	if len(authHeader) <= len(prefix) || !strings.EqualFold(authHeader[:len(prefix)], prefix) {
		return false
	}
	got := authHeader[len(prefix):]
	return subtle.ConstantTimeCompare([]byte(got), []byte(expected)) == 1
}

func remoteIPKey(remoteAddr string) string {
	host, _, err := net.SplitHostPort(strings.TrimSpace(remoteAddr))
	if err == nil && host != "" {
		return host
	}
	trimmed := strings.TrimSpace(remoteAddr)
	if trimmed == "" {
		return "unknown"
	}
	return trimmed
}

func isValidAPNSHexToken(token string) bool {
	if len(token) < apnsMinTokenHexLen || len(token) > apnsMaxTokenHexLen {
		return false
	}
	for i := 0; i < len(token); i++ {
		c := token[i]
		isHex := (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')
		if !isHex {
			return false
		}
	}
	return true
}

func isValidAPNSCollapseID(id string) bool {
	if len(id) > apnsMaxCollapseIDLen {
		return false
	}
	for i := 0; i < len(id); i++ {
		if id[i] < 0x20 || id[i] == 0x7f {
			return false
		}
	}
	return true
}

func validateAndCompactAPNSPayload(raw json.RawMessage) ([]byte, string) {
	if len(raw) == 0 {
		return nil, "invalid_payload"
	}
	var root map[string]json.RawMessage
	if err := json.Unmarshal(raw, &root); err != nil || root == nil {
		return nil, "invalid_payload"
	}
	apsRaw, ok := root["aps"]
	if !ok || len(apsRaw) == 0 {
		return nil, "missing_aps"
	}
	var apsObj map[string]json.RawMessage
	if err := json.Unmarshal(apsRaw, &apsObj); err != nil || len(apsObj) == 0 {
		return nil, "invalid_aps"
	}
	var compacted bytes.Buffer
	if err := json.Compact(&compacted, raw); err != nil {
		return nil, "invalid_payload"
	}
	if compacted.Len() > apnsMaxPayloadBytes {
		return nil, "payload_too_large"
	}
	return compacted.Bytes(), ""
}
