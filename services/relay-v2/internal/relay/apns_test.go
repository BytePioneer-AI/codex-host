package relay

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func writeTestAPNSKey(t *testing.T) (string, *ecdsa.PrivateKey) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	der, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatalf("MarshalPKCS8PrivateKey: %v", err)
	}
	pemBytes := pem.EncodeToMemory(&pem.Block{
		Type:  "PRIVATE KEY",
		Bytes: der,
	})
	keyPath := filepath.Join(t.TempDir(), "AuthKey_TEST123456.p8")
	if err := os.WriteFile(keyPath, pemBytes, 0o600); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}
	return keyPath, key
}

func verifyES256JWT(t *testing.T, authHeader string, pub *ecdsa.PublicKey, wantKid, wantIss string) int64 {
	t.Helper()
	if !strings.HasPrefix(authHeader, "bearer ") {
		t.Fatalf("expected bearer header, got %q", authHeader)
	}
	parts := strings.Split(strings.TrimPrefix(authHeader, "bearer "), ".")
	if len(parts) != 3 {
		t.Fatalf("expected 3 JWT segments, got %d", len(parts))
	}

	headerBytes, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		t.Fatalf("decode header: %v", err)
	}
	var hdr struct {
		Alg string `json:"alg"`
		Kid string `json:"kid"`
	}
	if err := json.Unmarshal(headerBytes, &hdr); err != nil {
		t.Fatalf("unmarshal header: %v", err)
	}
	if hdr.Alg != "ES256" || hdr.Kid != wantKid {
		t.Fatalf("unexpected JWT header: %+v", hdr)
	}

	claimsBytes, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		t.Fatalf("decode claims: %v", err)
	}
	var claims struct {
		Iss string `json:"iss"`
		Iat int64  `json:"iat"`
	}
	if err := json.Unmarshal(claimsBytes, &claims); err != nil {
		t.Fatalf("unmarshal claims: %v", err)
	}
	if claims.Iss != wantIss {
		t.Fatalf("unexpected JWT iss %q, want %q", claims.Iss, wantIss)
	}

	sigBytes, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil || len(sigBytes) != 64 {
		t.Fatalf("invalid signature bytes len=%d err=%v", len(sigBytes), err)
	}
	r := new(big.Int).SetBytes(sigBytes[:32])
	s := new(big.Int).SetBytes(sigBytes[32:])
	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	if !ecdsa.Verify(pub, digest[:], r, s) {
		t.Fatal("ES256 signature verification failed")
	}
	return claims.Iat
}

func TestAPNSNotConfigured(t *testing.T) {
	env := startTestRelay(t, Config{Open: true})

	resp, err := http.Get(env.baseHTTP + "/v2/info")
	if err != nil {
		t.Fatalf("GET /v2/info: %v", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if strings.Contains(string(body), "apnsPushSupported") {
		t.Fatalf("expected apnsPushSupported omitted when unconfigured, got %s", string(body))
	}

	pushResp, err := http.Post(env.baseHTTP+"/v2/push/apns", "application/json", strings.NewReader(`{}`))
	if err != nil {
		t.Fatalf("POST /v2/push/apns: %v", err)
	}
	defer pushResp.Body.Close()
	if pushResp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("status=%d, want 503", pushResp.StatusCode)
	}
	var parsed apnsErrorResponse
	if err := json.NewDecoder(pushResp.Body).Decode(&parsed); err != nil {
		t.Fatalf("decode error response: %v", err)
	}
	if parsed.OK || parsed.Reason != "apns_not_configured" {
		t.Fatalf("unexpected response: %+v", parsed)
	}
}

func TestAPNSGatewayDeliveryAndJWTCaching(t *testing.T) {
	keyPath, priv := writeTestAPNSKey(t)

	var mu sync.Mutex
	var captured []struct {
		path    string
		headers http.Header
		body    string
	}
	appleProd := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		mu.Lock()
		captured = append(captured, struct {
			path    string
			headers http.Header
			body    string
		}{path: r.URL.Path, headers: r.Header.Clone(), body: string(raw)})
		mu.Unlock()
		w.Header().Set("apns-id", "apple-uuid-001")
		w.WriteHeader(http.StatusOK)
	}))
	defer appleProd.Close()

	appleSandbox := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		mu.Lock()
		captured = append(captured, struct {
			path    string
			headers http.Header
			body    string
		}{path: r.URL.Path, headers: r.Header.Clone(), body: string(raw)})
		mu.Unlock()
		w.Header().Set("apns-id", "apple-sandbox-002")
		w.WriteHeader(http.StatusOK)
	}))
	defer appleSandbox.Close()

	clock := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	cfg := DefaultConfig()
	cfg.Open = true
	cfg.DataDir = t.TempDir()
	cfg.APNSKeyPath = keyPath
	cfg.APNSKeyID = "KEY1234567"
	cfg.APNSTeamID = "TEAM987654"
	cfg.APNSAuthToken = "secret-apns-token"
	cfg.APNSProductionBaseURL = appleProd.URL
	cfg.APNSSandboxBaseURL = appleSandbox.URL
	cfg.APNSHTTPClient = appleProd.Client()
	cfg.Now = func() time.Time { return clock }

	env := startTestRelay(t, cfg)

	// /v2/info advertises apnsPushSupported: true
	infoResp, err := http.Get(env.baseHTTP + "/v2/info")
	if err != nil {
		t.Fatalf("GET /v2/info: %v", err)
	}
	var info InfoResponse
	if err := json.NewDecoder(infoResp.Body).Decode(&info); err != nil {
		t.Fatalf("decode info: %v", err)
	}
	infoResp.Body.Close()
	if !info.APNSPushSupported {
		t.Fatal("expected apnsPushSupported=true")
	}

	tokenHex := strings.Repeat("a1", 32)
	sendReq := func(authHeader string, body string) *http.Response {
		req, err := http.NewRequest(http.MethodPost, env.baseHTTP+"/v2/push/apns", strings.NewReader(body))
		if err != nil {
			t.Fatalf("NewRequest: %v", err)
		}
		req.Header.Set("Content-Type", "application/json")
		if authHeader != "" {
			req.Header.Set("Authorization", authHeader)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("Do: %v", err)
		}
		return resp
	}

	// Missing auth token rejected
	unauth := sendReq("", `{"deviceToken":"`+tokenHex+`","environment":"production","pushType":"alert","payload":{"aps":{"alert":"hi"}}}`)
	unauth.Body.Close()
	if unauth.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauth status=%d, want 401", unauth.StatusCode)
	}

	// 1. Production alert push
	resp1 := sendReq("Bearer secret-apns-token", `{
		"deviceToken":"`+strings.ToUpper(tokenHex)+`",
		"environment":"production",
		"pushType":"alert",
		"collapseId":"session-1",
		"priority":10,
		"payload":{"aps":{"alert":{"title":"Done","body":"已回复"}},"codexhost":{"kind":"turn"}}
	}`)
	var ok1 apnsSuccessResponse
	if err := json.NewDecoder(resp1.Body).Decode(&ok1); err != nil {
		t.Fatalf("decode ok1: %v", err)
	}
	resp1.Body.Close()
	if resp1.StatusCode != http.StatusOK || !ok1.OK || ok1.APNSID != "apple-uuid-001" {
		t.Fatalf("unexpected resp1 status=%d body=%+v", resp1.StatusCode, ok1)
	}

	// 2. Sandbox liveactivity push 10 min later -> reuses cached JWT
	clock = clock.Add(10 * time.Minute)
	resp2 := sendReq("Bearer secret-apns-token", `{
		"deviceToken":"`+tokenHex+`",
		"environment":"sandbox",
		"pushType":"liveactivity",
		"payload":{"aps":{"timestamp":1798030000,"event":"update","content-state":{"phase":"running"}}}
	}`)
	var ok2 apnsSuccessResponse
	_ = json.NewDecoder(resp2.Body).Decode(&ok2)
	resp2.Body.Close()
	if resp2.StatusCode != http.StatusOK || !ok2.OK || ok2.APNSID != "apple-sandbox-002" {
		t.Fatalf("unexpected resp2 status=%d body=%+v", resp2.StatusCode, ok2)
	}

	// 3. Production push 46 min after initial -> JWT refreshed
	clock = clock.Add(36 * time.Minute)
	resp3 := sendReq("Bearer secret-apns-token", `{
		"deviceToken":"`+tokenHex+`",
		"environment":"production",
		"pushType":"alert",
		"payload":{"aps":{"alert":{"title":"Done 2","body":"已回复"}}}
	}`)
	resp3.Body.Close()
	if resp3.StatusCode != http.StatusOK {
		t.Fatalf("resp3 status=%d, want 200", resp3.StatusCode)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(captured) != 3 {
		t.Fatalf("captured=%d, want 3", len(captured))
	}
	if captured[0].path != "/3/device/"+tokenHex {
		t.Fatalf("path0=%q", captured[0].path)
	}
	if captured[0].headers.Get("apns-topic") != DefaultAPNSTopic {
		t.Fatalf("topic0=%q", captured[0].headers.Get("apns-topic"))
	}
	if captured[0].headers.Get("apns-push-type") != "alert" || captured[0].headers.Get("apns-collapse-id") != "session-1" {
		t.Fatalf("unexpected headers0: %+v", captured[0].headers)
	}
	if captured[1].headers.Get("apns-topic") != DefaultAPNSTopic+".push-type.liveactivity" {
		t.Fatalf("topic1=%q", captured[1].headers.Get("apns-topic"))
	}
	if captured[1].headers.Get("apns-push-type") != "liveactivity" {
		t.Fatalf("pushType1=%q", captured[1].headers.Get("apns-push-type"))
	}

	jwt0 := captured[0].headers.Get("authorization")
	jwt1 := captured[1].headers.Get("authorization")
	jwt2 := captured[2].headers.Get("authorization")
	if jwt0 != jwt1 {
		t.Fatal("expected cached JWT to be reused within 45 minutes")
	}
	if jwt2 == jwt0 {
		t.Fatal("expected JWT to refresh after 45 minutes")
	}
	iat0 := verifyES256JWT(t, jwt0, &priv.PublicKey, "KEY1234567", "TEAM987654")
	iat2 := verifyES256JWT(t, jwt2, &priv.PublicKey, "KEY1234567", "TEAM987654")
	if iat2 <= iat0 {
		t.Fatalf("expected refreshed iat %d > %d", iat2, iat0)
	}
}

func TestAPNSValidationErrorsAndAppleStatusMapping(t *testing.T) {
	keyPath, _ := writeTestAPNSKey(t)

	var nextStatus int
	var nextBody string
	apple := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(nextStatus)
		_, _ = io.WriteString(w, nextBody)
	}))
	defer apple.Close()

	cfg := DefaultConfig()
	cfg.Open = true
	cfg.DataDir = t.TempDir()
	cfg.APNSKeyPath = keyPath
	cfg.APNSKeyID = "KEY1234567"
	cfg.APNSTeamID = "TEAM987654"
	cfg.APNSAllowSandbox = false
	cfg.APNSProductionBaseURL = apple.URL
	cfg.APNSSandboxBaseURL = apple.URL
	cfg.APNSHTTPClient = apple.Client()

	env := startTestRelay(t, cfg)
	validToken := strings.Repeat("b2", 32)

	post := func(body string) (int, apnsErrorResponse) {
		resp, err := http.Post(env.baseHTTP+"/v2/push/apns", "application/json", strings.NewReader(body))
		if err != nil {
			t.Fatalf("POST: %v", err)
		}
		defer resp.Body.Close()
		var out apnsErrorResponse
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return resp.StatusCode, out
	}

	// Invalid token
	if code, out := post(`{"deviceToken":"not-hex","environment":"production","pushType":"alert","payload":{"aps":{"alert":"x"}}}`); code != 400 || out.Reason != "invalid_device_token" {
		t.Fatalf("invalid token: code=%d out=%+v", code, out)
	}
	// Oversized token (> 512 hex chars)
	if code, out := post(`{"deviceToken":"` + strings.Repeat("c", 514) + `","environment":"production","pushType":"liveactivity","payload":{"aps":{"event":"start"}}}`); code != 400 || out.Reason != "invalid_device_token" {
		t.Fatalf("oversized token: code=%d out=%+v", code, out)
	}
	// Long ActivityKit token (320 hex chars) is accepted
	nextStatus = http.StatusOK
	nextBody = `{}`
	if code, _ := post(`{"deviceToken":"` + strings.Repeat("c", 320) + `","environment":"production","pushType":"liveactivity","payload":{"aps":{"event":"start"}}}`); code != 200 {
		t.Fatalf("long liveactivity token: expected 200, got %d", code)
	}
	// Sandbox disabled
	if code, out := post(`{"deviceToken":"` + validToken + `","environment":"sandbox","pushType":"alert","payload":{"aps":{"alert":"x"}}}`); code != 403 || out.Reason != "sandbox_disabled" {
		t.Fatalf("sandbox disabled: code=%d out=%+v", code, out)
	}
	// Invalid pushType
	if code, out := post(`{"deviceToken":"` + validToken + `","environment":"production","pushType":"background","payload":{"aps":{"alert":"x"}}}`); code != 400 || out.Reason != "invalid_push_type" {
		t.Fatalf("invalid pushType: code=%d out=%+v", code, out)
	}
	// Empty aps
	if code, out := post(`{"deviceToken":"` + validToken + `","environment":"production","pushType":"alert","payload":{"aps":{}}}`); code != 400 || out.Reason != "invalid_aps" {
		t.Fatalf("empty aps: code=%d out=%+v", code, out)
	}
	// Payload > 3072 bytes
	bigPayload := `{"deviceToken":"` + validToken + `","environment":"production","pushType":"alert","payload":{"aps":{"alert":"` + strings.Repeat("x", 3100) + `"}}}`
	if code, out := post(bigPayload); code != 400 || out.Reason != "payload_too_large" {
		t.Fatalf("payload too large: code=%d out=%+v", code, out)
	}
	// Body > 4096 bytes
	hugeBody := bytes.Repeat([]byte("a"), 4100)
	resp, err := http.Post(env.baseHTTP+"/v2/push/apns", "application/json", bytes.NewReader(hugeBody))
	if err != nil {
		t.Fatalf("POST huge: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("huge body status=%d, want 413", resp.StatusCode)
	}

	// Apple 400 BadDeviceToken -> 502 (may be environment mismatch; keep token)
	nextStatus = http.StatusBadRequest
	nextBody = `{"reason":"BadDeviceToken"}`
	if code, out := post(`{"deviceToken":"` + validToken + `","environment":"production","pushType":"alert","payload":{"aps":{"alert":"x"}}}`); code != 502 || out.Gone || out.Reason != "BadDeviceToken" {
		t.Fatalf("BadDeviceToken: code=%d out=%+v", code, out)
	}

	// Apple 410 Unregistered -> 410 gone:true
	nextStatus = http.StatusGone
	nextBody = `{"reason":"Unregistered"}`
	if code, out := post(`{"deviceToken":"` + validToken + `","environment":"production","pushType":"alert","payload":{"aps":{"alert":"x"}}}`); code != 410 || !out.Gone || out.Reason != "Unregistered" {
		t.Fatalf("Unregistered: code=%d out=%+v", code, out)
	}

	// Apple 400 DeviceTokenNotForTopic -> 502 (topic mismatch; keep token)
	nextStatus = http.StatusBadRequest
	nextBody = `{"reason":"DeviceTokenNotForTopic"}`
	if code, out := post(`{"deviceToken":"` + validToken + `","environment":"production","pushType":"alert","payload":{"aps":{"alert":"x"}}}`); code != 502 || out.Gone || out.Reason != "DeviceTokenNotForTopic" {
		t.Fatalf("DeviceTokenNotForTopic: code=%d out=%+v", code, out)
	}

	// Apple 500 InternalServerError -> 502
	nextStatus = http.StatusInternalServerError
	nextBody = `{"reason":"InternalServerError"}`
	if code, out := post(`{"deviceToken":"` + validToken + `","environment":"production","pushType":"alert","payload":{"aps":{"alert":"x"}}}`); code != 502 || out.Gone || out.Reason != "InternalServerError" {
		t.Fatalf("InternalServerError: code=%d out=%+v", code, out)
	}
}

func TestAPNSRateLimitByDeviceToken(t *testing.T) {
	keyPath, _ := writeTestAPNSKey(t)
	apple := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("apns-id", "ok")
		w.WriteHeader(http.StatusOK)
	}))
	defer apple.Close()

	fixedNow := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	cfg := DefaultConfig()
	cfg.Open = true
	cfg.DataDir = t.TempDir()
	cfg.APNSKeyPath = keyPath
	cfg.APNSKeyID = "KEY1234567"
	cfg.APNSTeamID = "TEAM987654"
	cfg.APNSProductionBaseURL = apple.URL
	cfg.APNSHTTPClient = apple.Client()
	cfg.Now = func() time.Time { return fixedNow }

	env := startTestRelay(t, cfg)
	token := strings.Repeat("c3", 32)
	body := `{"deviceToken":"` + token + `","environment":"production","pushType":"alert","payload":{"aps":{"alert":"x"}}}`

	for i := 0; i < int(apnsTokenBurst); i++ {
		resp, err := http.Post(env.baseHTTP+"/v2/push/apns", "application/json", strings.NewReader(body))
		if err != nil {
			t.Fatalf("req %d: %v", i, err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("req %d status=%d, want 200", i, resp.StatusCode)
		}
	}

	resp, err := http.Post(env.baseHTTP+"/v2/push/apns", "application/json", strings.NewReader(body))
	if err != nil {
		t.Fatalf("rate-limited req: %v", err)
	}
	var out apnsErrorResponse
	_ = json.NewDecoder(resp.Body).Decode(&out)
	resp.Body.Close()
	if resp.StatusCode != http.StatusTooManyRequests || out.Reason != "rate_limited" {
		t.Fatalf("expected 429 rate_limited, got status=%d out=%+v", resp.StatusCode, out)
	}
}
