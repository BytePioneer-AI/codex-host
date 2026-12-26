package relay

import (
	"bytes"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func registerHostWithProfile(t *testing.T, env *testRelayEnv, id testHostIdentity, relayToken string, prof HostAccountProfile) *websocket.Conn {
	t.Helper()
	conn := dialWS(t, env.baseWS+"/v2/host")
	var ch ChallengeMessage
	if err := conn.ReadJSON(&ch); err != nil {
		t.Fatalf("read challenge: %v", err)
	}
	sig := ed25519.Sign(id.priv, RegistrationSigningPayload(id.hostID, ch.Nonce))
	reg := RegisterMessage{
		Type:                "register",
		HostID:              id.hostID,
		PublicKey:           base64.RawURLEncoding.EncodeToString(id.pub),
		Signature:           base64.RawURLEncoding.EncodeToString(sig),
		AppVersion:          "0.62.0",
		RelayToken:          relayToken,
		DeviceID:            prof.DeviceID,
		Name:                prof.Name,
		Platform:            prof.Platform,
		PrimaryRelayURL:     prof.PrimaryRelayURL,
		ShareFingerprint:    prof.ShareFingerprint,
		Shareable:           prof.Shareable,
		SupportsAccountPair: prof.SupportsPair,
	}
	if err := conn.WriteJSON(reg); err != nil {
		t.Fatalf("write register: %v", err)
	}
	var ack RegisteredMessage
	if err := conn.ReadJSON(&ack); err != nil {
		t.Fatalf("read registered: %v", err)
	}
	return conn
}

func TestAccountPresenceHostsAndProfileUpdate(t *testing.T) {
	now := time.Date(2026, 12, 25, 13, 0, 0, 0, time.UTC)
	k1 := newTestAccountKeypair(t, "k1")

	env := startTestRelay(t, Config{
		Open:           true,
		AccountPubkeys: k1.spec(),
		Now:            func() time.Time { return now },
	})

	// /v2/info advertises account-presence when AccountPubkeys are configured.
	infoResp, err := http.Get(env.baseHTTP + "/v2/info")
	if err != nil {
		t.Fatalf("GET /v2/info: %v", err)
	}
	defer infoResp.Body.Close()
	var info InfoResponse
	if err := json.NewDecoder(infoResp.Body).Decode(&info); err != nil {
		t.Fatalf("decode info: %v", err)
	}
	hasFeature := false
	for _, f := range info.Features {
		if f == "account-presence" {
			hasFeature = true
			break
		}
	}
	if !hasFeature {
		t.Fatalf("expected account-presence in /v2/info features, got %v", info.Features)
	}

	hdr := map[string]any{"alg": "EdDSA", "typ": "JWT", "kid": k1.kid}
	tokU1 := signTestRelayToken(t, k1.priv, hdr, map[string]any{
		"iss": DefaultAccountIssuer,
		"aud": DefaultAccountAudience,
		"sub": "usr_alice",
		"exp": now.Add(time.Hour).Unix(),
	})
	tokU2 := signTestRelayToken(t, k1.priv, hdr, map[string]any{
		"iss": DefaultAccountIssuer,
		"aud": DefaultAccountAudience,
		"sub": "usr_bob",
		"exp": now.Add(time.Hour).Unix(),
	})

	hostA := newTestHostIdentity(t)
	hostB := newTestHostIdentity(t)
	hostBob := newTestHostIdentity(t)

	connA := registerHostWithProfile(t, env, hostA, tokU1, HostAccountProfile{
		DeviceID:         "dev-a",
		Name:             "MacBook-Pro",
		Platform:         "darwin",
		PrimaryRelayURL:  "https://hk-1.n.chost.dev",
		ShareFingerprint: "fp-a",
		Shareable:        true,
		SupportsPair:     true,
	})
	defer connA.Close()

	// Registering sibling hostB notifies hostA with account_hosts_changed.
	connB := registerHostWithProfile(t, env, hostB, tokU1, HostAccountProfile{
		DeviceID:         "dev-b",
		Name:             "公",
		Platform:         "darwin",
		PrimaryRelayURL:  "https://ws.chost.dev",
		ShareFingerprint: "fp-b",
		Shareable:        true,
		SupportsPair:     true,
	})
	defer connB.Close()

	_ = connA.SetReadDeadline(time.Now().Add(2 * time.Second))
	var changedMsg AccountHostsChangedMessage
	if err := connA.ReadJSON(&changedMsg); err != nil || changedMsg.Type != "account_hosts_changed" {
		t.Fatalf("expected account_hosts_changed on hostA, got %+v err=%v", changedMsg, err)
	}
	_ = connA.SetReadDeadline(time.Time{})

	connBob := registerHostWithProfile(t, env, hostBob, tokU2, HostAccountProfile{
		DeviceID:     "dev-bob",
		Name:         "Bob-Box",
		Platform:     "linux",
		Shareable:    true,
		SupportsPair: true,
	})
	defer connBob.Close()

	// Unauthenticated request returns 401.
	reqUnauth, _ := http.NewRequest(http.MethodGet, env.baseHTTP+"/v2/account/hosts", nil)
	resUnauth, err := http.DefaultClient.Do(reqUnauth)
	if err != nil {
		t.Fatalf("unauth GET /v2/account/hosts: %v", err)
	}
	resUnauth.Body.Close()
	if resUnauth.StatusCode != http.StatusUnauthorized {
		t.Fatalf("want 401, got %d", resUnauth.StatusCode)
	}

	// Authenticated request for usr_alice sees only hostA and hostB (not Bob) + Bearer CORS header.
	req, _ := http.NewRequest(http.MethodGet, env.baseHTTP+"/v2/account/hosts", nil)
	req.Header.Set("Authorization", "Bearer "+tokU1)
	req.Header.Set("Origin", "https://app.chost.dev")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("GET /v2/account/hosts: %v", err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("want 200, got %d", res.StatusCode)
	}
	if gotOrigin := res.Header.Get("Access-Control-Allow-Origin"); gotOrigin != "https://app.chost.dev" {
		t.Fatalf("unexpected CORS origin: %q", gotOrigin)
	}
	var listed AccountHostsResponse
	if err := json.NewDecoder(res.Body).Decode(&listed); err != nil {
		t.Fatalf("decode hosts: %v", err)
	}
	if len(listed.Hosts) != 2 {
		t.Fatalf("expected 2 hosts for usr_alice, got %d: %+v", len(listed.Hosts), listed.Hosts)
	}

	// HostB live-renames itself via update_profile without reconnecting.
	if err := connB.WriteJSON(UpdateProfileMessage{
		Type:                "update_profile",
		DeviceID:            "dev-b",
		Name:                "公司Mac",
		Platform:            "darwin",
		PrimaryRelayURL:     "https://jp-1.n.chost.dev",
		ShareFingerprint:    "fp-b2",
		Shareable:           true,
		SupportsAccountPair: true,
	}); err != nil {
		t.Fatalf("write update_profile: %v", err)
	}
	_ = connA.SetReadDeadline(time.Now().Add(2 * time.Second))
	if err := connA.ReadJSON(&changedMsg); err != nil || changedMsg.Type != "account_hosts_changed" {
		t.Fatalf("expected account_hosts_changed after update_profile, got %+v err=%v", changedMsg, err)
	}
	_ = connA.SetReadDeadline(time.Time{})

	req2, _ := http.NewRequest(http.MethodGet, env.baseHTTP+"/v2/account/hosts", nil)
	req2.Header.Set("Authorization", "Bearer "+tokU1)
	res2, err := http.DefaultClient.Do(req2)
	if err != nil {
		t.Fatalf("GET /v2/account/hosts after update: %v", err)
	}
	defer res2.Body.Close()
	var listed2 AccountHostsResponse
	if err := json.NewDecoder(res2.Body).Decode(&listed2); err != nil {
		t.Fatalf("decode hosts 2: %v", err)
	}
	foundUpdated := false
	for _, h := range listed2.Hosts {
		if h.HostID == hostB.hostID && h.Name == "公司Mac" && h.PrimaryRelayURL == "https://jp-1.n.chost.dev" && h.ShareFingerprint == "fp-b2" {
			foundUpdated = true
		}
	}
	if !foundUpdated {
		t.Fatalf("expected updated profile for hostB, got %+v", listed2.Hosts)
	}
}

func TestAccountPair1RTTAndBidirectionalFinalize(t *testing.T) {
	now := time.Date(2026, 12, 25, 13, 0, 0, 0, time.UTC)
	k1 := newTestAccountKeypair(t, "k1")

	env := startTestRelay(t, Config{
		Open:           true,
		AccountPubkeys: k1.spec(),
		Now:            func() time.Time { return now },
	})

	hdr := map[string]any{"alg": "EdDSA", "typ": "JWT", "kid": k1.kid}
	tokAlice := signTestRelayToken(t, k1.priv, hdr, map[string]any{
		"iss": DefaultAccountIssuer,
		"aud": DefaultAccountAudience,
		"sub": "usr_alice",
		"exp": now.Add(time.Hour).Unix(),
	})
	tokBob := signTestRelayToken(t, k1.priv, hdr, map[string]any{
		"iss": DefaultAccountIssuer,
		"aud": DefaultAccountAudience,
		"sub": "usr_bob",
		"exp": now.Add(time.Hour).Unix(),
	})

	hostB := newTestHostIdentity(t)
	connB := registerHostWithProfile(t, env, hostB, tokAlice, HostAccountProfile{
		DeviceID:     "dev-b",
		Name:         "公",
		Platform:     "darwin",
		Shareable:    true,
		SupportsPair: true,
	})
	defer connB.Close()

	// Cross-user pairing attempt is rejected with 403.
	badBody, _ := json.Marshal(AccountPairHTTPRequest{
		RequestID:     "req-cross",
		FromDeviceID:  "dev-bob",
		FromName:      "Bob",
		FromPlatform:  "ios",
		FromPublicKey: "pub-bob",
	})
	badReq, _ := http.NewRequest(http.MethodPost, env.baseHTTP+"/v2/account/pair/"+hostB.hostID, bytes.NewReader(badBody))
	badReq.Header.Set("Authorization", "Bearer "+tokBob)
	badRes, err := http.DefaultClient.Do(badReq)
	if err != nil {
		t.Fatalf("cross-user pair: %v", err)
	}
	badRes.Body.Close()
	if badRes.StatusCode != http.StatusForbidden {
		t.Fatalf("want 403 for cross-user pair, got %d", badRes.StatusCode)
	}

	// Host B responder loop handles account_pair_request and account_pair_finalize.
	doneB := make(chan error, 1)
	go func() {
		var pairReq AccountPairRequestMessage
		if err := connB.ReadJSON(&pairReq); err != nil {
			doneB <- err
			return
		}
		if pairReq.Type != "account_pair_request" || pairReq.RequestID != "req-1" || pairReq.FromPublicKey != "pub-a" {
			doneB <- errInvalidToken
			return
		}
		if err := connB.WriteJSON(AccountPairResponseMessage{
			Type:           "account_pair_response",
			RequestID:      pairReq.RequestID,
			OK:             true,
			ToDeviceID:     "dev-b",
			ToPublicKey:    "pub-b",
			BToACiphertext: "cipher-b-to-a",
		}); err != nil {
			doneB <- err
			return
		}

		var finReq AccountPairFinalizeMessage
		if err := connB.ReadJSON(&finReq); err != nil {
			doneB <- err
			return
		}
		if finReq.Type != "account_pair_finalize" || finReq.RequestID != "req-1" || finReq.AToBCiphertext != "cipher-a-to-b" {
			doneB <- errInvalidToken
			return
		}
		doneB <- connB.WriteJSON(AccountPairFinalizeAckMessage{
			Type:      "account_pair_finalize_ack",
			RequestID: finReq.RequestID,
			OK:        true,
		})
	}()

	// Step 1: 1-RTT POST /v2/account/pair/{hostId}
	pairBody, _ := json.Marshal(AccountPairHTTPRequest{
		RequestID:     "req-1",
		FromDeviceID:  "dev-a",
		FromName:      "MacBook-Pro",
		FromPlatform:  "darwin",
		FromPublicKey: "pub-a",
	})
	pairReq, _ := http.NewRequest(http.MethodPost, env.baseHTTP+"/v2/account/pair/"+hostB.hostID, bytes.NewReader(pairBody))
	pairReq.Header.Set("Authorization", "Bearer "+tokAlice)
	pairRes, err := http.DefaultClient.Do(pairReq)
	if err != nil {
		t.Fatalf("POST /v2/account/pair: %v", err)
	}
	defer pairRes.Body.Close()
	if pairRes.StatusCode != http.StatusOK {
		t.Fatalf("want 200, got %d", pairRes.StatusCode)
	}
	var pairOut AccountPairHTTPResponse
	if err := json.NewDecoder(pairRes.Body).Decode(&pairOut); err != nil {
		t.Fatalf("decode pair response: %v", err)
	}
	if !pairOut.OK || pairOut.ToDeviceID != "dev-b" || pairOut.ToPublicKey != "pub-b" || pairOut.BToACiphertext != "cipher-b-to-a" {
		t.Fatalf("unexpected pair output: %+v", pairOut)
	}

	// Step 2: Bidirectional POST /v2/account/pair/{hostId}/finalize
	finBody, _ := json.Marshal(AccountPairFinalizeHTTPRequest{
		RequestID:      "req-1",
		FromDeviceID:   "dev-a",
		AToBCiphertext: "cipher-a-to-b",
	})
	finReq, _ := http.NewRequest(http.MethodPost, env.baseHTTP+"/v2/account/pair/"+hostB.hostID+"/finalize", bytes.NewReader(finBody))
	finReq.Header.Set("Authorization", "Bearer "+tokAlice)
	finRes, err := http.DefaultClient.Do(finReq)
	if err != nil {
		t.Fatalf("POST /v2/account/pair/finalize: %v", err)
	}
	defer finRes.Body.Close()
	if finRes.StatusCode != http.StatusOK {
		t.Fatalf("want 200 finalize, got %d", finRes.StatusCode)
	}
	if err := <-doneB; err != nil {
		t.Fatalf("hostB responder error: %v", err)
	}
}

func TestAccountPairCanceledOnAccountChange(t *testing.T) {
	now := time.Unix(1_766_600_000, 0)
	k1 := newTestAccountKeypair(t, "k1")
	env := startTestRelay(t, Config{
		Open:           true,
		AccountPubkeys: k1.spec(),
		Now:            func() time.Time { return now },
	})
	hdr := map[string]any{"alg": "EdDSA", "typ": "JWT", "kid": k1.kid}
	tokAlice := signTestRelayToken(t, k1.priv, hdr, map[string]any{
		"iss": DefaultAccountIssuer,
		"aud": DefaultAccountAudience,
		"sub": "usr_alice",
		"exp": now.Add(time.Hour).Unix(),
	})

	hostB := newTestHostIdentity(t)
	connB := registerHostWithProfile(t, env, hostB, tokAlice, HostAccountProfile{
		DeviceID:     "dev-b",
		Name:         "Office Mac",
		Platform:     "darwin",
		Shareable:    true,
		SupportsPair: true,
	})
	defer connB.Close()

	reqReceived := make(chan struct{}, 1)
	go func() {
		_, raw, err := connB.ReadMessage()
		if err != nil {
			return
		}
		var envMsg struct {
			Type string `json:"type"`
		}
		if json.Unmarshal(raw, &envMsg) == nil && envMsg.Type == "account_pair_request" {
			reqReceived <- struct{}{}
			// Host signs out mid-flight via refresh_auth; pending request must cancel immediately.
			_ = connB.WriteJSON(RefreshAuthMessage{Type: "refresh_auth", RelayToken: ""})
		}
	}()

	pairBody, _ := json.Marshal(AccountPairHTTPRequest{
		RequestID:     "req-cancel-on-logout",
		FromDeviceID:  "dev-a",
		FromName:      "Phone",
		FromPlatform:  "ios",
		FromPublicKey: "pub-a",
	})
	pairReq, _ := http.NewRequest(http.MethodPost, env.baseHTTP+"/v2/account/pair/"+hostB.hostID, bytes.NewReader(pairBody))
	pairReq.Header.Set("Authorization", "Bearer "+tokAlice)

	res, err := http.DefaultClient.Do(pairReq)
	if err != nil {
		t.Fatalf("POST /v2/account/pair: %v", err)
	}
	defer res.Body.Close()

	select {
	case <-reqReceived:
	case <-time.After(2 * time.Second):
		t.Fatalf("hostB never received account_pair_request")
	}

	if res.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 host_offline on account logout mid-pair, got %d", res.StatusCode)
	}
}

func TestTrimMaxUTF8Boundary(t *testing.T) {
	// "公司Mac" is 3+3+3 = 9 bytes; truncating at byte 4 or 5 must fall back to byte 3 ("公").
	got := trimMax("公司Mac", 4)
	if got != "公" {
		t.Fatalf("trimMax(公司Mac, 4) = %q, want %q", got, "公")
	}
	got2 := trimMax("公司Mac", 5)
	if got2 != "公" {
		t.Fatalf("trimMax(公司Mac, 5) = %q, want %q", got2, "公")
	}
	if got3 := trimMax("公司", 2); got3 != "" {
		t.Fatalf("trimMax(公司, 2) = %q, want empty", got3)
	}
	if got4 := trimMax("公司", 0); got4 != "" {
		t.Fatalf("trimMax(公司, 0) = %q, want empty", got4)
	}
	if got5 := trimMax("公司Mac", 6); got5 != "公司" {
		t.Fatalf("trimMax(公司Mac, 6) = %q, want %q", got5, "公司")
	}
}
