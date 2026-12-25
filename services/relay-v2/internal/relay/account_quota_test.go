package relay

import (
	"bytes"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func registerHostWithToken(t *testing.T, env *testRelayEnv, id testHostIdentity, accessKey, relayToken string) *websocket.Conn {
	t.Helper()
	conn := dialWS(t, env.baseWS+"/v2/host")
	var ch ChallengeMessage
	if err := conn.ReadJSON(&ch); err != nil {
		t.Fatalf("read challenge: %v", err)
	}
	sig := ed25519.Sign(id.priv, RegistrationSigningPayload(id.hostID, ch.Nonce))
	reg := RegisterMessage{
		Type:       "register",
		HostID:     id.hostID,
		PublicKey:  base64.RawURLEncoding.EncodeToString(id.pub),
		Signature:  base64.RawURLEncoding.EncodeToString(sig),
		AccessKey:  accessKey,
		AppVersion: "1.2.3",
		RelayToken: relayToken,
	}
	if err := conn.WriteJSON(reg); err != nil {
		t.Fatalf("write register: %v", err)
	}
	var regAck RegisteredMessage
	if err := conn.ReadJSON(&regAck); err != nil {
		t.Fatalf("read registered: %v", err)
	}
	if regAck.Type != "registered" || regAck.HostID != id.hostID {
		t.Fatalf("unexpected registered ack: %+v", regAck)
	}
	return conn
}

func pairHostAndClientWithDial(t *testing.T, env *testRelayEnv, hostCtrl *websocket.Conn, hostID string, headers http.Header, subprotocols []string) (*websocket.Conn, *websocket.Conn, *http.Response) {
	t.Helper()
	dialer := websocket.Dialer{
		Subprotocols: subprotocols,
	}
	clientConn, resp, err := dialer.Dial(env.baseWS+"/v2/connect/"+hostID, headers)
	if err != nil {
		t.Fatalf("dial client %s: %v", hostID, err)
	}

	_ = hostCtrl.SetReadDeadline(time.Now().Add(3 * time.Second))
	var inc IncomingMessage
	if err := hostCtrl.ReadJSON(&inc); err != nil {
		t.Fatalf("read incoming: %v", err)
	}
	_ = hostCtrl.SetReadDeadline(time.Time{})

	acceptConn := dialWS(t, env.baseWS+"/v2/accept/"+hostID+"/"+inc.PairToken)

	_ = clientConn.SetReadDeadline(time.Now().Add(3 * time.Second))
	var paired PairedMessage
	if err := clientConn.ReadJSON(&paired); err != nil {
		t.Fatalf("read paired: %v", err)
	}
	_ = clientConn.SetReadDeadline(time.Time{})
	return clientConn, acceptConn, resp
}

func TestDualTrackAccountVsAnonymousDailyQuota(t *testing.T) {
	now := time.Date(2026, 12, 25, 10, 0, 0, 0, time.UTC)
	k1 := newTestAccountKeypair(t, "k1")

	env := startTestRelay(t, Config{
		Open:                   true,
		DailyQuotaBytes:        500,
		AccountDailyQuotaBytes: 1500,
		AccountPubkeys:         k1.spec(),
		Now:                    func() time.Time { return now },
	})

	tokUser1 := signTestRelayToken(t, k1.priv,
		map[string]any{"alg": "EdDSA", "typ": "JWT", "kid": "k1"},
		map[string]any{
			"iss":  DefaultAccountIssuer,
			"aud":  DefaultAccountAudience,
			"sub":  "user_alpha",
			"tier": "free",
			"exp":  now.Add(time.Hour).Unix(),
		},
	)

	idHostAuth := newTestHostIdentity(t)
	idHostAnon := newTestHostIdentity(t)
	ctrlAuth := registerHostWithToken(t, env, idHostAuth, "", tokUser1)
	defer func() { _ = ctrlAuth.Close() }()
	ctrlAnon := registerHostWithToken(t, env, idHostAnon, "", "")
	defer func() { _ = ctrlAnon.Close() }()

	// Anonymous host obeys DailyQuotaBytes=500.
	cAnon, aAnon := pairHostAndClient(t, env, ctrlAnon, idHostAnon.hostID)
	if err := aAnon.WriteMessage(websocket.BinaryMessage, bytes.Repeat([]byte("A"), 600)); err != nil {
		t.Fatalf("write anon: %v", err)
	}
	_, _, _ = cAnon.ReadMessage()
	expectCloseCode(t, cAnon, CloseTooMany)
	expectCloseCode(t, aAnon, CloseTooMany)

	// Authenticated host obeys AccountDailyQuotaBytes=1500 (> 500 host limit).
	cAuth, aAuth := pairHostAndClient(t, env, ctrlAuth, idHostAuth.hostID)
	if err := aAuth.WriteMessage(websocket.BinaryMessage, bytes.Repeat([]byte("U"), 1000)); err != nil {
		t.Fatalf("write auth 1000B: %v", err)
	}
	if _, got, err := cAuth.ReadMessage(); err != nil || len(got) != 1000 {
		t.Fatalf("expected 1000B for authenticated host, got len=%d err=%v", len(got), err)
	}

	// Cross 1500 account limit -> closed with 4429 daily_quota_exceeded.
	if err := aAuth.WriteMessage(websocket.BinaryMessage, bytes.Repeat([]byte("U"), 600)); err != nil {
		t.Fatalf("write auth 600B: %v", err)
	}
	_, _, _ = cAuth.ReadMessage()
	expectCloseCode(t, cAuth, CloseTooMany)
	expectCloseCode(t, aAuth, CloseTooMany)

	// Another host logged into the SAME user_alpha is also blocked at 1500.
	idHostAuth2 := newTestHostIdentity(t)
	ctrlAuth2 := registerHostWithToken(t, env, idHostAuth2, "", tokUser1)
	defer func() { _ = ctrlAuth2.Close() }()
	rej := dialWS(t, env.baseWS+"/v2/connect/"+idHostAuth2.hostID)
	expectCloseCode(t, rej, CloseTooMany)
	_ = rej.Close()
}

func TestSharedAccountClosesAllActiveHostTunnelsAndPriority(t *testing.T) {
	now := time.Date(2026, 12, 25, 10, 0, 0, 0, time.UTC)
	k1 := newTestAccountKeypair(t, "k1")

	env := startTestRelay(t, Config{
		Open:                   true,
		DailyQuotaBytes:        400,
		AccountDailyQuotaBytes: 1000,
		AccountPubkeys:         k1.spec(),
		Now:                    func() time.Time { return now },
	})

	tokUser1 := signTestRelayToken(t, k1.priv,
		map[string]any{"alg": "EdDSA", "kid": "k1"},
		map[string]any{"iss": DefaultAccountIssuer, "aud": DefaultAccountAudience, "sub": "user_shared", "exp": now.Add(time.Hour).Unix()},
	)
	tokUser2 := signTestRelayToken(t, k1.priv,
		map[string]any{"alg": "EdDSA", "kid": "k1"},
		map[string]any{"iss": DefaultAccountIssuer, "aud": DefaultAccountAudience, "sub": "user_other", "exp": now.Add(time.Hour).Unix()},
	)

	// Two hosts logged in as user_shared: Host 1 sends 600B, Host 2 sends 500B -> total 1100 >= 1000 -> BOTH close.
	id1 := newTestHostIdentity(t)
	id2 := newTestHostIdentity(t)
	ctrl1 := registerHostWithToken(t, env, id1, "", tokUser1)
	defer func() { _ = ctrl1.Close() }()
	ctrl2 := registerHostWithToken(t, env, id2, "", tokUser1)
	defer func() { _ = ctrl2.Close() }()

	// Client connects to Host 1 with user2's token, but Host priority wins -> billed to u:user_shared!
	c1, a1, _ := pairHostAndClientWithDial(t, env, ctrl1, id1.hostID, http.Header{
		"Authorization": []string{"Bearer " + tokUser2},
	}, nil)
	c2, a2 := pairHostAndClient(t, env, ctrl2, id2.hostID)

	if err := a1.WriteMessage(websocket.BinaryMessage, bytes.Repeat([]byte("1"), 600)); err != nil {
		t.Fatalf("write h1: %v", err)
	}
	if _, got, err := c1.ReadMessage(); err != nil || len(got) != 600 {
		t.Fatalf("read h1: len=%d err=%v", len(got), err)
	}

	if err := a2.WriteMessage(websocket.BinaryMessage, bytes.Repeat([]byte("2"), 500)); err != nil {
		t.Fatalf("write h2: %v", err)
	}
	_, _, _ = c2.ReadMessage()
	expectCloseCode(t, c2, CloseTooMany)
	expectCloseCode(t, a2, CloseTooMany)
	expectCloseCode(t, c1, CloseTooMany)
	expectCloseCode(t, a1, CloseTooMany)

	// Verify user_other was NOT charged because Host auth (user_shared) took priority.
	if got := env.srv.stats.SubjectTodayBytes("u:user_other"); got != 0 {
		t.Fatalf("expected u:user_other bytes == 0 when host authenticated, got %d", got)
	}
}

func TestClientTokenHeaderAndSubprotocolCompatibility(t *testing.T) {
	now := time.Date(2026, 12, 25, 10, 0, 0, 0, time.UTC)
	k1 := newTestAccountKeypair(t, "k1")

	env := startTestRelay(t, Config{
		Open:                   true,
		DailyQuotaBytes:        400,
		AccountDailyQuotaBytes: 1200,
		AccountPubkeys:         k1.spec(),
		Now:                    func() time.Time { return now },
	})

	tokClient1 := signTestRelayToken(t, k1.priv,
		map[string]any{"alg": "EdDSA", "kid": "k1"},
		map[string]any{"iss": DefaultAccountIssuer, "aud": DefaultAccountAudience, "sub": "cli_bearer", "exp": now.Add(time.Hour).Unix()},
	)
	tokClient2 := signTestRelayToken(t, k1.priv,
		map[string]any{"alg": "EdDSA", "kid": "k1"},
		map[string]any{"iss": DefaultAccountIssuer, "aud": DefaultAccountAudience, "sub": "cli_subproto", "exp": now.Add(time.Hour).Unix()},
	)
	tokExpired := signTestRelayToken(t, k1.priv,
		map[string]any{"alg": "EdDSA", "kid": "k1"},
		map[string]any{"iss": DefaultAccountIssuer, "aud": DefaultAccountAudience, "sub": "cli_exp", "exp": now.Add(-5 * time.Minute).Unix()},
	)

	// Anonymous host.
	id := newTestHostIdentity(t)
	ctrl := registerHostWithToken(t, env, id, "", "")
	defer func() { _ = ctrl.Close() }()

	// 1. Legacy client without subprotocol -> NO Sec-WebSocket-Protocol echoed.
	cLegacy, aLegacy, respLegacy := pairHostAndClientWithDial(t, env, ctrl, id.hostID, nil, nil)
	if got := respLegacy.Header.Get("Sec-WebSocket-Protocol"); got != "" {
		t.Fatalf("legacy client should not receive Sec-WebSocket-Protocol, got %q", got)
	}
	if err := aLegacy.WriteMessage(websocket.BinaryMessage, bytes.Repeat([]byte("L"), 200)); err != nil {
		t.Fatalf("write legacy: %v", err)
	}
	_, _, _ = cLegacy.ReadMessage()
	_ = cLegacy.Close()
	_ = aLegacy.Close()

	// 2. Client with Authorization: Bearer <jwt> gets account quota (700B > 400B host cap).
	cBearer, aBearer, respBearer := pairHostAndClientWithDial(t, env, ctrl, id.hostID, http.Header{
		"Authorization": []string{"Bearer " + tokClient1},
	}, nil)
	if got := respBearer.Header.Get("Sec-WebSocket-Protocol"); got != "" {
		t.Fatalf("bearer client without subprotocol should not receive Sec-WebSocket-Protocol, got %q", got)
	}
	if err := aBearer.WriteMessage(websocket.BinaryMessage, bytes.Repeat([]byte("B"), 700)); err != nil {
		t.Fatalf("write bearer: %v", err)
	}
	if _, got, err := cBearer.ReadMessage(); err != nil || len(got) != 700 {
		t.Fatalf("expected 700B for bearer client, got len=%d err=%v", len(got), err)
	}
	_ = cBearer.Close()
	_ = aBearer.Close()

	// 3. Client with Sec-WebSocket-Protocol: codexhost-rt.<jwt> echoes matching subprotocol and uses u:cli_subproto.
	wantSubproto := clientRelayTokenSubprotoPrefix + tokClient2
	cSub, aSub, respSub := pairHostAndClientWithDial(t, env, ctrl, id.hostID, nil, []string{wantSubproto})
	if got := respSub.Header.Get("Sec-WebSocket-Protocol"); got != wantSubproto {
		t.Fatalf("expected echoed Sec-WebSocket-Protocol=%q, got %q", wantSubproto, got)
	}
	if err := aSub.WriteMessage(websocket.BinaryMessage, bytes.Repeat([]byte("S"), 700)); err != nil {
		t.Fatalf("write subproto: %v", err)
	}
	if _, got, err := cSub.ReadMessage(); err != nil || len(got) != 700 {
		t.Fatalf("expected 700B for subprotocol client, got len=%d err=%v", len(got), err)
	}
	_ = cSub.Close()
	_ = aSub.Close()

	// 4. Expired subprotocol token still echoes subprotocol (never blocks WS handshake) and falls back to h:<hostId>.
	expiredSubproto := clientRelayTokenSubprotoPrefix + tokExpired
	cExp, aExp, respExp := pairHostAndClientWithDial(t, env, ctrl, id.hostID, nil, []string{expiredSubproto})
	if got := respExp.Header.Get("Sec-WebSocket-Protocol"); got != expiredSubproto {
		t.Fatalf("expected expired subprotocol echoed to avoid handshake block, got %q", got)
	}
	// Legacy host had 200B already; sending 250B crosses 400B host limit under fallback h:<hostId>.
	if err := aExp.WriteMessage(websocket.BinaryMessage, bytes.Repeat([]byte("E"), 250)); err != nil {
		t.Fatalf("write expired fallback: %v", err)
	}
	_, _, _ = cExp.ReadMessage()
	expectCloseCode(t, cExp, CloseTooMany)
	expectCloseCode(t, aExp, CloseTooMany)
}

func TestRefreshAuthOnlineAndNeverBlockUnconfiguredPubkeys(t *testing.T) {
	now := time.Date(2026, 12, 25, 10, 0, 0, 0, time.UTC)
	k1 := newTestAccountKeypair(t, "k1")

	// 1. Unconfigured pubkeys never block connections and fall back to h:<hostId>.
	envNoKeys := startTestRelay(t, Config{
		Open:                   true,
		DailyQuotaBytes:        500,
		AccountDailyQuotaBytes: 5000,
	})
	idNoKey := newTestHostIdentity(t)
	tok := signTestRelayToken(t, k1.priv,
		map[string]any{"alg": "EdDSA", "kid": "k1"},
		map[string]any{"iss": DefaultAccountIssuer, "aud": DefaultAccountAudience, "sub": "user_nokey", "exp": now.Add(time.Hour).Unix()},
	)
	ctrlNoKey := registerHostWithToken(t, envNoKeys, idNoKey, "", tok)
	defer func() { _ = ctrlNoKey.Close() }()
	cNK, aNK := pairHostAndClient(t, envNoKeys, ctrlNoKey, idNoKey.hostID)
	if err := aNK.WriteMessage(websocket.BinaryMessage, bytes.Repeat([]byte("N"), 600)); err != nil {
		t.Fatalf("write no-key: %v", err)
	}
	_, _, _ = cNK.ReadMessage()
	expectCloseCode(t, cNK, CloseTooMany)
	expectCloseCode(t, aNK, CloseTooMany)

	// 2. Configured pubkeys + refresh_auth online transition (anonymous -> logged in -> logged out).
	env := startTestRelay(t, Config{
		Open:                   true,
		DailyQuotaBytes:        500,
		AccountDailyQuotaBytes: 2000,
		AccountPubkeys:         k1.spec(),
		Now:                    func() time.Time { return now },
	})
	id := newTestHostIdentity(t)
	ctrl := registerHostWithToken(t, env, id, "", "")
	defer func() { _ = ctrl.Close() }()

	c, a := pairHostAndClient(t, env, ctrl, id.hostID)
	defer func() { _ = c.Close(); _ = a.Close() }()

	// Upgrade host session online via refresh_auth without reconnecting!
	if err := ctrl.WriteJSON(RefreshAuthMessage{Type: "refresh_auth", RelayToken: tok}); err != nil {
		t.Fatalf("write refresh_auth login: %v", err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		env.srv.mu.Lock()
		sess := env.srv.hosts[id.hostID]
		env.srv.mu.Unlock()
		if claims, ok := sess.getAccountAuth(); ok && claims.UserID == "user_nokey" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	// Now 800B succeeds (> 500B anonymous host limit) on the same live tunnel.
	if err := a.WriteMessage(websocket.BinaryMessage, bytes.Repeat([]byte("R"), 800)); err != nil {
		t.Fatalf("write after refresh_auth: %v", err)
	}
	if _, got, err := c.ReadMessage(); err != nil || len(got) != 800 {
		t.Fatalf("read after refresh_auth: len=%d err=%v", len(got), err)
	}

	// Clear back to anonymous via empty relayToken.
	if err := ctrl.WriteJSON(RefreshAuthMessage{Type: "refresh_auth", RelayToken: ""}); err != nil {
		t.Fatalf("write refresh_auth logout: %v", err)
	}
	deadline = time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		env.srv.mu.Lock()
		sess := env.srv.hosts[id.hostID]
		env.srv.mu.Unlock()
		if _, ok := sess.getAccountAuth(); !ok {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	// Next 600B hits the 500B anonymous host limit.
	if err := a.WriteMessage(websocket.BinaryMessage, bytes.Repeat([]byte("X"), 600)); err != nil {
		t.Fatalf("write after logout: %v", err)
	}
	_, _, _ = c.ReadMessage()
	expectCloseCode(t, c, CloseTooMany)
	expectCloseCode(t, a, CloseTooMany)
}

func TestAccountClaimsOverridesAdminPolicyAndStatsPrivacy(t *testing.T) {
	now := time.Date(2026, 12, 25, 10, 0, 0, 0, time.UTC)
	k1 := newTestAccountKeypair(t, "k1")
	k2 := newTestAccountKeypair(t, "k2")

	// A) AdminHostStats=false: /api/stats, /status, stats.json must NEVER leak userId or accountUsersToday/dailyTopAccounts.
	privDir := t.TempDir()
	envPriv := startTestRelay(t, Config{
		Open:                   true,
		DataDir:                privDir,
		AccountDailyQuotaBytes: 5000,
		AccountPubkeys:         k1.spec(),
		AdminHostStats:         false,
		StatusPath:             "/status-priv",
		Now:                    func() time.Time { return now },
	})
	adminPriv := httptest.NewServer(envPriv.srv.AdminHandler())
	defer adminPriv.Close()

	tokPriv := signTestRelayToken(t, k1.priv,
		map[string]any{"alg": "EdDSA", "kid": "k1"},
		map[string]any{"iss": DefaultAccountIssuer, "aud": DefaultAccountAudience, "sub": "secret_user_id_999", "tier": "pro", "exp": now.Add(time.Hour).Unix()},
	)
	idPriv := newTestHostIdentity(t)
	ctrlPriv := registerHostWithToken(t, envPriv, idPriv, "", tokPriv)
	cP, aP := pairHostAndClient(t, envPriv, ctrlPriv, idPriv.hostID)
	_ = aP.WriteMessage(websocket.BinaryMessage, bytes.Repeat([]byte("P"), 256))
	_, _, _ = cP.ReadMessage()
	_ = cP.Close()
	_ = aP.Close()
	_ = ctrlPriv.Close()
	if err := envPriv.srv.SaveStats(); err != nil {
		t.Fatalf("SaveStats priv: %v", err)
	}

	rawStatsDisk, _ := os.ReadFile(filepath.Join(privDir, "stats.json"))
	if strings.Contains(string(rawStatsDisk), "secret_user_id_999") || strings.Contains(string(rawStatsDisk), idPriv.hostID) {
		t.Fatalf("privacy violation in stats.json: %s", string(rawStatsDisk))
	}
	apiRes, err := http.Get(adminPriv.URL + "/api/stats")
	if err != nil {
		t.Fatalf("GET /api/stats priv: %v", err)
	}
	apiBytes, _ := io.ReadAll(apiRes.Body)
	_ = apiRes.Body.Close()
	for _, forbidden := range []string{"secret_user_id_999", idPriv.hostID, `"accountUsersToday"`, `"dailyTopAccounts"`} {
		if strings.Contains(string(apiBytes), forbidden) {
			t.Fatalf("privacy violation in /api/stats when AdminHostStats=false (%s): %s", forbidden, string(apiBytes))
		}
	}

	// B) AdminHostStats=true: claim overrides, POST /api/policy accountDailyQuotaBytes, /api/stats account fields,
	//    public /status remains PII-free, and hot pubkey rotation works.
	dataDir := t.TempDir()
	env := startTestRelay(t, Config{
		Open:                   true,
		DataDir:                dataDir,
		DailyQuotaBytes:        300,
		AccountDailyQuotaBytes: 500,
		AccountPubkeys:         k1.spec(),
		AdminHostStats:         true,
		StatusPath:             "/pub-status",
		Now:                    func() time.Time { return now },
	})
	adminTS := httptest.NewServer(env.srv.AdminHandler())
	defer adminTS.Close()

	// Token with claim dailyQuotaBytes=2000 overrides policy AccountDailyQuotaBytes=500.
	tokOverride := signTestRelayToken(t, k1.priv,
		map[string]any{"alg": "EdDSA", "kid": "k1"},
		map[string]any{
			"iss":             DefaultAccountIssuer,
			"aud":             DefaultAccountAudience,
			"sub":             "user_vip",
			"tier":            "pro",
			"dailyQuotaBytes": 2000,
			"exp":             now.Add(time.Hour).Unix(),
		},
	)
	idVIP := newTestHostIdentity(t)
	ctrlVIP := registerHostWithToken(t, env, idVIP, "", tokOverride)
	defer func() { _ = ctrlVIP.Close() }()

	cV, aV := pairHostAndClient(t, env, ctrlVIP, idVIP.hostID)
	defer func() { _ = cV.Close(); _ = aV.Close() }()
	if err := aV.WriteMessage(websocket.BinaryMessage, bytes.Repeat([]byte("V"), 900)); err != nil {
		t.Fatalf("write VIP 900B: %v", err)
	}
	if _, got, err := cV.ReadMessage(); err != nil || len(got) != 900 {
		t.Fatalf("expected VIP 900B (> 500B default account cap), got len=%d err=%v", len(got), err)
	}

	// Regular user without claim override uses policy AccountDailyQuotaBytes=500, then POST /api/policy raises it to 1200.
	tokStd := signTestRelayToken(t, k1.priv,
		map[string]any{"alg": "EdDSA", "kid": "k1"},
		map[string]any{"iss": DefaultAccountIssuer, "aud": DefaultAccountAudience, "sub": "user_std", "tier": "free", "exp": now.Add(time.Hour).Unix()},
	)
	idStd := newTestHostIdentity(t)
	ctrlStd := registerHostWithToken(t, env, idStd, "", tokStd)
	defer func() { _ = ctrlStd.Close() }()
	cS, aS := pairHostAndClient(t, env, ctrlStd, idStd.hostID)
	defer func() { _ = cS.Close(); _ = aS.Close() }()

	if err := aS.WriteMessage(websocket.BinaryMessage, bytes.Repeat([]byte("S"), 450)); err != nil {
		t.Fatalf("write std 450B: %v", err)
	}
	_, _, _ = cS.ReadMessage()

	// POST /api/policy sets accountDailyQuotaBytes=1200; verify persistence & snapshot.
	polRes, err := http.Post(adminTS.URL+"/api/policy", "application/json", strings.NewReader(`{"accountDailyQuotaBytes":1200}`))
	if err != nil {
		t.Fatalf("POST /api/policy: %v", err)
	}
	var updatedPol PolicySnapshot
	_ = json.NewDecoder(polRes.Body).Decode(&updatedPol)
	_ = polRes.Body.Close()
	if polRes.StatusCode != http.StatusOK || updatedPol.AccountDailyQuotaBytes != 1200 || updatedPol.DailyQuotaBytes != 300 {
		t.Fatalf("unexpected /api/policy response: status=%d pol=%+v", polRes.StatusCode, updatedPol)
	}

	// Now std user can send another 300B (total 750B > old 500B cap, < 1200B new cap).
	if err := aS.WriteMessage(websocket.BinaryMessage, bytes.Repeat([]byte("S"), 300)); err != nil {
		t.Fatalf("write std 300B: %v", err)
	}
	if _, got, err := cS.ReadMessage(); err != nil || len(got) != 300 {
		t.Fatalf("read std 300B: len=%d err=%v", len(got), err)
	}

	// Lowering accountDailyQuotaBytes below 750 immediately closes user_std's active tunnel via EnforceActiveQuotas!
	polLow, err := http.Post(adminTS.URL+"/api/policy", "application/json", strings.NewReader(`{"accountDailyQuotaBytes":700}`))
	if err != nil {
		t.Fatalf("POST /api/policy lower: %v", err)
	}
	_ = polLow.Body.Close()
	expectCloseCode(t, cS, CloseTooMany)
	expectCloseCode(t, aS, CloseTooMany)

	// GET /api/stats (AdminHostStats=true) includes hosts + accountUsersToday + dailyTopAccounts.
	stRes, err := http.Get(adminTS.URL + "/api/stats?days=7")
	if err != nil {
		t.Fatalf("GET /api/stats: %v", err)
	}
	var snap StatsSnapshot
	if err := json.NewDecoder(stRes.Body).Decode(&snap); err != nil {
		t.Fatalf("decode /api/stats: %v", err)
	}
	_ = stRes.Body.Close()
	if snap.AccountUsersToday == nil || len(*snap.AccountUsersToday) != 2 {
		t.Fatalf("expected 2 accountUsersToday entries, got %+v", snap.AccountUsersToday)
	}
	if (*snap.AccountUsersToday)[0].UserID != "user_vip" || (*snap.AccountUsersToday)[0].Bytes != 900 || (*snap.AccountUsersToday)[0].Tier != "pro" {
		t.Fatalf("unexpected top account today: %+v", (*snap.AccountUsersToday)[0])
	}
	if (*snap.AccountUsersToday)[1].UserID != "user_std" || (*snap.AccountUsersToday)[1].Bytes != 750 || (*snap.AccountUsersToday)[1].QuotaCount == 0 {
		t.Fatalf("unexpected second account today: %+v", (*snap.AccountUsersToday)[1])
	}
	todayKey := now.Format("2006-01-02")
	if len(snap.DailyTopAccounts[todayKey]) != 2 {
		t.Fatalf("expected dailyTopAccounts[%s] to have 2 entries, got %+v", todayKey, snap.DailyTopAccounts)
	}

	// CRITICAL PRIVACY RULE: Public /status NEVER leaks userId or hostId even when AdminHostStats=true!
	pubRes, err := http.Get(env.baseHTTP + "/pub-status")
	if err != nil {
		t.Fatalf("GET /pub-status: %v", err)
	}
	pubHTML, _ := io.ReadAll(pubRes.Body)
	_ = pubRes.Body.Close()
	for _, secret := range []string{"user_vip", "user_std", idVIP.hostID, idStd.hostID} {
		if strings.Contains(string(pubHTML), secret) {
			t.Fatalf("privacy violation: /pub-status leaked %q", secret)
		}
	}

	// Hot-rotate pubkeys on live server to k2 only.
	if err := env.srv.SetAccountPubkeys(k2.spec()); err != nil {
		t.Fatalf("SetAccountPubkeys: %v", err)
	}
	tokK2 := signTestRelayToken(t, k2.priv,
		map[string]any{"alg": "EdDSA", "kid": "k2"},
		map[string]any{"iss": DefaultAccountIssuer, "aud": DefaultAccountAudience, "sub": "user_k2", "exp": now.Add(time.Hour).Unix()},
	)
	idK2 := newTestHostIdentity(t)
	ctrlK2 := registerHostWithToken(t, env, idK2, "", tokK2)
	defer func() { _ = ctrlK2.Close() }()
	env.srv.mu.Lock()
	sessK2 := env.srv.hosts[idK2.hostID]
	env.srv.mu.Unlock()
	if claims, ok := sessK2.getAccountAuth(); !ok || claims.UserID != "user_k2" {
		t.Fatalf("expected rotated k2 token to authenticate user_k2, ok=%v claims=%+v", ok, claims)
	}
}

func TestAccountTokenExpiryFallsBackToAnonymous(t *testing.T) {
	base := time.Date(2026, 12, 25, 10, 0, 0, 0, time.UTC)
	var nowUnix atomic.Int64
	nowUnix.Store(base.Unix())
	nowFn := func() time.Time { return time.Unix(nowUnix.Load(), 0).UTC() }

	k1 := newTestAccountKeypair(t, "k1")
	env := startTestRelay(t, Config{
		Open:                   true,
		DailyQuotaBytes:        500,
		AccountDailyQuotaBytes: 2000,
		AccountPubkeys:         k1.spec(),
		Now:                    nowFn,
	})

	exp := base.Add(10 * time.Minute).Unix()
	tok := signTestRelayToken(t, k1.priv,
		map[string]any{"alg": "EdDSA", "kid": "k1"},
		map[string]any{
			"iss": DefaultAccountIssuer,
			"aud": DefaultAccountAudience,
			"sub": "user_expiring",
			"exp": exp,
		},
	)

	id := newTestHostIdentity(t)
	ctrl := registerHostWithToken(t, env, id, "", tok)
	defer func() { _ = ctrl.Close() }()

	env.srv.mu.Lock()
	sess := env.srv.hosts[id.hostID]
	env.srv.mu.Unlock()

	claims, ok := sess.getAccountAuth()
	if !ok || claims.ExpiresAt != exp {
		t.Fatalf("expected valid claims with ExpiresAt=%d, got ok=%v claims=%+v", exp, ok, claims)
	}

	c, a := pairHostAndClient(t, env, ctrl, id.hostID)
	defer func() { _ = c.Close(); _ = a.Close() }()

	// Before expiry: account quota allows 800B (> 500B anonymous cap).
	if err := a.WriteMessage(websocket.BinaryMessage, bytes.Repeat([]byte("A"), 800)); err != nil {
		t.Fatalf("write before expiry: %v", err)
	}
	if _, got, err := c.ReadMessage(); err != nil || len(got) != 800 {
		t.Fatalf("expected 800B before expiry, got len=%d err=%v", len(got), err)
	}

	// Advance past exp + 60s skew -> getAccountAuth and resolveQuotaTarget fall back to anonymous h:<hostId>.
	nowUnix.Store(exp + accountTokenClockSkewSeconds + 1)
	if _, ok := sess.getAccountAuth(); ok {
		t.Fatalf("expected expired host token to return ok=false")
	}
	clientExp := &AccountClaims{UserID: "cli_exp", ExpiresAt: exp}
	if subj, daily, _, _ := env.srv.resolveQuotaTarget(id.hostID, sess, clientExp); subj != "h:"+id.hostID || daily != 500 {
		t.Fatalf("expected fallback to h:%s (daily=500), got subj=%q daily=%d", id.hostID, subj, daily)
	}

	// On the same live tunnel, 600B now trips the 500B anonymous host quota.
	if err := a.WriteMessage(websocket.BinaryMessage, bytes.Repeat([]byte("B"), 600)); err != nil {
		t.Fatalf("write after expiry: %v", err)
	}
	_, _, _ = c.ReadMessage()
	expectCloseCode(t, c, CloseTooMany)
	expectCloseCode(t, a, CloseTooMany)
}

func TestHostReconnectHotSwitchesExistingPairAuth(t *testing.T) {
	now := time.Date(2026, 12, 25, 10, 0, 0, 0, time.UTC)
	k1 := newTestAccountKeypair(t, "k1")
	env := startTestRelay(t, Config{
		Open:                   true,
		DailyQuotaBytes:        500,
		AccountDailyQuotaBytes: 2000,
		AccountPubkeys:         k1.spec(),
		Now:                    func() time.Time { return now },
	})

	tokUser := signTestRelayToken(t, k1.priv,
		map[string]any{"alg": "EdDSA", "kid": "k1"},
		map[string]any{
			"iss": DefaultAccountIssuer,
			"aud": DefaultAccountAudience,
			"sub": "user_hot",
			"exp": now.Add(time.Hour).Unix(),
		},
	)

	id := newTestHostIdentity(t)
	ctrl1 := registerHostWithToken(t, env, id, "", "")
	defer func() { _ = ctrl1.Close() }()

	// Existing tunnel opened while host was anonymous.
	c, a := pairHostAndClient(t, env, ctrl1, id.hostID)
	defer func() { _ = c.Close(); _ = a.Close() }()

	// Reconnect control channel with authenticated relayToken, replacing ctrl1.
	ctrl2 := registerHostWithToken(t, env, id, "", tokUser)
	defer func() { _ = ctrl2.Close() }()

	// Stale refresh_auth on replaced ctrl1 must NOT overwrite ctrl2's auth.
	env.srv.mu.Lock()
	var oldSess *hostSession
	for p := range env.srv.activePairs {
		if p.hostID == id.hostID {
			oldSess = p.hostSession
			break
		}
	}
	env.srv.mu.Unlock()
	if oldSess == nil {
		t.Fatalf("expected active pair for host %s", id.hostID)
	}
	stalePayload, _ := json.Marshal(RefreshAuthMessage{Type: "refresh_auth", RelayToken: ""})
	env.srv.handleHostControlFrame(oldSess, stalePayload)
	if claims, ok := oldSess.getAccountAuth(); !ok || claims.UserID != "user_hot" {
		t.Fatalf("expected existing pair session to reflect user_hot and ignore stale ctrl1 frame, got ok=%v claims=%+v", ok, claims)
	}

	// Existing tunnel now enjoys account quota (800B > 500B anonymous cap).
	if err := a.WriteMessage(websocket.BinaryMessage, bytes.Repeat([]byte("H"), 800)); err != nil {
		t.Fatalf("write after reconnect login: %v", err)
	}
	if _, got, err := c.ReadMessage(); err != nil || len(got) != 800 {
		t.Fatalf("expected 800B after reconnect login, got len=%d err=%v", len(got), err)
	}

	// Logout on ctrl2 hot-switches the existing tunnel back to anonymous h:<hostId>.
	if err := ctrl2.WriteJSON(RefreshAuthMessage{Type: "refresh_auth", RelayToken: ""}); err != nil {
		t.Fatalf("write refresh_auth logout on ctrl2: %v", err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if _, ok := oldSess.getAccountAuth(); !ok {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if err := a.WriteMessage(websocket.BinaryMessage, bytes.Repeat([]byte("X"), 600)); err != nil {
		t.Fatalf("write after reconnect logout: %v", err)
	}
	_, _, _ = c.ReadMessage()
	expectCloseCode(t, c, CloseTooMany)
	expectCloseCode(t, a, CloseTooMany)
}

func TestRefreshAuthScopedAndThrottled(t *testing.T) {
	now := time.Date(2026, 12, 25, 10, 0, 0, 0, time.UTC)
	k1 := newTestAccountKeypair(t, "k1")
	env := startTestRelay(t, Config{
		Open:                   true,
		DailyQuotaBytes:        500,
		AccountDailyQuotaBytes: 2000,
		AccountPubkeys:         k1.spec(),
		Now:                    func() time.Time { return now },
	})

	sess := &hostSession{}
	for i := 0; i < refreshAuthMaxPerSecond; i++ {
		if !sess.allowRefreshAuth(now) {
			t.Fatalf("expected call %d within burst to be allowed", i+1)
		}
	}
	if sess.allowRefreshAuth(now) {
		t.Fatalf("expected call exceeding %d/s to be throttled", refreshAuthMaxPerSecond)
	}
	if !sess.allowRefreshAuth(now.Add(time.Second)) {
		t.Fatalf("expected throttle window to reset after 1s")
	}

	// enforceHostActiveQuotas only closes pairs belonging to the specified hostID.
	tokA := signTestRelayToken(t, k1.priv,
		map[string]any{"alg": "EdDSA", "kid": "k1"},
		map[string]any{"iss": DefaultAccountIssuer, "aud": DefaultAccountAudience, "sub": "user_scope_a", "exp": now.Add(time.Hour).Unix()},
	)
	tokB := signTestRelayToken(t, k1.priv,
		map[string]any{"alg": "EdDSA", "kid": "k1"},
		map[string]any{"iss": DefaultAccountIssuer, "aud": DefaultAccountAudience, "sub": "user_scope_b", "exp": now.Add(time.Hour).Unix()},
	)

	idA := newTestHostIdentity(t)
	idB := newTestHostIdentity(t)
	ctrlA := registerHostWithToken(t, env, idA, "", tokA)
	defer func() { _ = ctrlA.Close() }()
	ctrlB := registerHostWithToken(t, env, idB, "", tokB)
	defer func() { _ = ctrlB.Close() }()

	cA, aA := pairHostAndClient(t, env, ctrlA, idA.hostID)
	defer func() { _ = cA.Close(); _ = aA.Close() }()
	cB, aB := pairHostAndClient(t, env, ctrlB, idB.hostID)
	defer func() { _ = cB.Close(); _ = aB.Close() }()

	// Pre-seed both anonymous host counters over 500B, then logout only host A.
	resA, _ := env.srv.stats.ReserveRelayQuotaForSubject(idA.hostID, "h:"+idA.hostID, 600, 0, 0)
	env.srv.stats.CommitRelayQuotaWithTier(resA, 600, 0, "")
	resB, _ := env.srv.stats.ReserveRelayQuotaForSubject(idB.hostID, "h:"+idB.hostID, 600, 0, 0)
	env.srv.stats.CommitRelayQuotaWithTier(resB, 600, 0, "")

	if err := ctrlA.WriteJSON(RefreshAuthMessage{Type: "refresh_auth", RelayToken: ""}); err != nil {
		t.Fatalf("write refresh_auth logout A: %v", err)
	}
	expectCloseCode(t, cA, CloseTooMany)
	expectCloseCode(t, aA, CloseTooMany)

	// Host B's tunnel remains alive and forwards traffic under u:user_scope_b.
	if err := aB.WriteMessage(websocket.BinaryMessage, bytes.Repeat([]byte("B"), 200)); err != nil {
		t.Fatalf("write B after A logout: %v", err)
	}
	if _, got, err := cB.ReadMessage(); err != nil || len(got) != 200 {
		t.Fatalf("expected B tunnel to stay alive, got len=%d err=%v", len(got), err)
	}
}
