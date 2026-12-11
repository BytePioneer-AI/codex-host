package relay

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestPrivacyBoundaryDefaultMode(t *testing.T) {
	dataDir := t.TempDir()
	env := startTestRelay(t, Config{
		Open:           true,
		DataDir:        dataDir,
		AdminHostStats: false,
		StatusPath:     "/status-secret-xyz",
	})
	adminTS := httptest.NewServer(env.srv.AdminHandler())
	defer adminTS.Close()

	id := newTestHostIdentity(t)
	hostCtrl, _ := registerHost(t, env, id, "")
	clientConn, acceptConn := pairHostAndClient(t, env, hostCtrl, id.hostID)
	if err := acceptConn.WriteMessage(websocket.BinaryMessage, bytes.Repeat([]byte("P"), 512)); err != nil {
		t.Fatalf("write binary: %v", err)
	}
	_, _, _ = clientConn.ReadMessage()
	_ = clientConn.Close()
	_ = acceptConn.Close()
	_ = hostCtrl.Close()

	if err := env.srv.SaveStats(); err != nil {
		t.Fatalf("SaveStats: %v", err)
	}

	// 1. stats.json has zero hostIds and host-stats.json does not exist.
	rawStatsFile, err := os.ReadFile(filepath.Join(dataDir, "stats.json"))
	if err != nil {
		t.Fatalf("read stats.json: %v", err)
	}
	if strings.Contains(string(rawStatsFile), id.hostID) || strings.Contains(string(rawStatsFile), `"hosts"`) {
		t.Fatalf("privacy violation in stats.json: %s", string(rawStatsFile))
	}
	if _, err := os.Stat(filepath.Join(dataDir, "host-stats.json")); !os.IsNotExist(err) {
		t.Fatalf("host-stats.json must not exist when AdminHostStats=false")
	}

	// 2. GET /api/stats omits hosts, hostStatsEnabled, dailyTopHosts, dayBreakdown and never leaks hostId.
	resp, err := http.Get(adminTS.URL + "/api/stats?days=7&day=" + time.Now().UTC().Format("2006-01-02"))
	if err != nil {
		t.Fatalf("GET /api/stats: %v", err)
	}
	rawAPI, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/stats status=%d body=%s", resp.StatusCode, string(rawAPI))
	}
	apiStr := string(rawAPI)
	for _, forbidden := range []string{id.hostID, `"hosts"`, `"hostStatsEnabled"`, `"dailyTopHosts"`, `"dayBreakdown"`} {
		if strings.Contains(apiStr, forbidden) {
			t.Fatalf("privacy violation: /api/stats leaked %s in default mode: %s", forbidden, apiStr)
		}
	}

	// 3. Per-host disable/enable endpoints are rejected with 403 when AdminHostStats=false.
	for _, path := range []string{"/api/hosts/" + id.hostID + "/disable", "/api/hosts/" + id.hostID + "/enable"} {
		res, err := http.Post(adminTS.URL+path, "application/json", strings.NewReader(`{}`))
		if err != nil {
			t.Fatalf("POST %s: %v", path, err)
		}
		_ = res.Body.Close()
		if res.StatusCode != http.StatusForbidden {
			t.Fatalf("POST %s expected 403 when AdminHostStats=false, got %d", path, res.StatusCode)
		}
	}

	// 4. Both main listener --status-path and admin /status render aggregate-only zero-JS HTML + SVG without hostId.
	for _, statusURL := range []string{env.baseHTTP + "/status-secret-xyz", adminTS.URL + "/status"} {
		res, err := http.Get(statusURL)
		if err != nil {
			t.Fatalf("GET %s: %v", statusURL, err)
		}
		bodyBytes, _ := io.ReadAll(res.Body)
		_ = res.Body.Close()
		if res.StatusCode != http.StatusOK {
			t.Fatalf("GET %s status=%d", statusURL, res.StatusCode)
		}
		if csp := res.Header.Get("Content-Security-Policy"); !strings.Contains(csp, "default-src 'none'") {
			t.Fatalf("expected strict CSP on %s, got %q", statusURL, csp)
		}
		if cc := res.Header.Get("Cache-Control"); cc != "no-store" {
			t.Fatalf("expected Cache-Control: no-store on %s, got %q", statusURL, cc)
		}
		htmlBody := string(bodyBytes)
		if !strings.Contains(htmlBody, "<svg") || strings.Contains(htmlBody, "<script") {
			t.Fatalf("expected zero-JS inline SVG HTML on %s", statusURL)
		}
		if strings.Contains(htmlBody, id.hostID) {
			t.Fatalf("privacy violation: hostId %q appeared in status page %s", id.hostID, statusURL)
		}
	}
}

func TestAdminHostStatsAndDisableEnable(t *testing.T) {
	dataDir := t.TempDir()
	env := startTestRelay(t, Config{
		Open:           true,
		DataDir:        dataDir,
		AdminToken:     "ops-bearer-secret",
		AdminHostStats: true,
		StatusPath:     "/public-status",
	})
	adminTS := httptest.NewServer(env.srv.AdminHandler())
	defer adminTS.Close()

	// Verify bearer token enforcement on /api/*.
	unauthResp, err := http.Get(adminTS.URL + "/api/stats")
	if err != nil {
		t.Fatalf("unauth GET /api/stats: %v", err)
	}
	_ = unauthResp.Body.Close()
	if unauthResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 without admin token, got %d", unauthResp.StatusCode)
	}

	adminDo := func(method, path string, body string) *http.Response {
		t.Helper()
		var r io.Reader
		if body != "" {
			r = strings.NewReader(body)
		}
		req, err := http.NewRequest(method, adminTS.URL+path, r)
		if err != nil {
			t.Fatalf("NewRequest: %v", err)
		}
		req.Header.Set("Authorization", "Bearer ops-bearer-secret")
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("%s %s: %v", method, path, err)
		}
		return res
	}

	idA := newTestHostIdentity(t)
	idB := newTestHostIdentity(t)
	hostA, _ := registerHost(t, env, idA, "")
	hostB, _ := registerHost(t, env, idB, "")

	cA, aA := pairHostAndClient(t, env, hostA, idA.hostID)
	cB, aB := pairHostAndClient(t, env, hostB, idB.hostID)

	// Host A: 1500 upload, 500 download.
	if err := aA.WriteMessage(websocket.BinaryMessage, bytes.Repeat([]byte("A"), 1500)); err != nil {
		t.Fatalf("write A up: %v", err)
	}
	_, _, _ = cA.ReadMessage()
	if err := cA.WriteMessage(websocket.BinaryMessage, bytes.Repeat([]byte("a"), 500)); err != nil {
		t.Fatalf("write A down: %v", err)
	}
	_, _, _ = aA.ReadMessage()

	// Host B: 300 upload.
	if err := aB.WriteMessage(websocket.BinaryMessage, bytes.Repeat([]byte("B"), 300)); err != nil {
		t.Fatalf("write B up: %v", err)
	}
	_, _, _ = cB.ReadMessage()

	time.Sleep(30 * time.Millisecond)

	// Disconnect host B so we verify online sorting & disconnectReason.
	_ = cB.Close()
	_ = aB.Close()
	_ = hostB.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseNormalClosure, "bye"), time.Now().Add(time.Second))
	_ = hostB.Close()
	time.Sleep(30 * time.Millisecond)

	today := time.Now().UTC().Format("2006-01-02")
	statsResp := adminDo(http.MethodGet, "/api/stats?days=7&day="+today, "")
	var snap StatsSnapshot
	if err := json.NewDecoder(statsResp.Body).Decode(&snap); err != nil {
		t.Fatalf("decode /api/stats: %v", err)
	}
	_ = statsResp.Body.Close()
	if statsResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200, got %d", statsResp.StatusCode)
	}
	if !snap.HostStatsEnabled || snap.Hosts == nil {
		t.Fatalf("expected hostStatsEnabled=true and non-nil hosts")
	}
	hosts := *snap.Hosts
	if len(hosts) != 2 {
		t.Fatalf("expected 2 hosts, got %d: %+v", len(hosts), hosts)
	}
	// Online host A comes first.
	if hosts[0].HostID != idA.hostID || !hosts[0].Online || hosts[0].Upload != 1500 || hosts[0].Download != 500 || hosts[0].Bytes != 2000 || hosts[0].TodayBytes != 2000 {
		t.Fatalf("unexpected hostA stats: %+v", hosts[0])
	}
	if hosts[0].Connections != 1 || hosts[0].OnlineMs <= 0 || hosts[0].ClientMs <= 0 || hosts[0].AppVersion != "1.2.3" {
		t.Fatalf("unexpected hostA session stats: %+v", hosts[0])
	}
	if hosts[1].HostID != idB.hostID || hosts[1].Online || hosts[1].Bytes != 300 || hosts[1].DisconnectReason == "" {
		t.Fatalf("unexpected hostB stats: %+v", hosts[1])
	}
	if snap.DayBreakdown == nil || snap.DayBreakdown.Day != today || snap.DayBreakdown.TotalBytes != 2300 || snap.DayBreakdown.TotalHosts != 2 || len(snap.DayBreakdown.TopHosts) != 2 {
		t.Fatalf("unexpected dayBreakdown: %+v", snap.DayBreakdown)
	}
	if snap.DayBreakdown.TopHosts[0].HostID != idA.hostID || snap.DayBreakdown.TopHosts[1].HostID != idB.hostID {
		t.Fatalf("unexpected dayBreakdown ranking: %+v", snap.DayBreakdown.TopHosts)
	}

	// CRITICAL PRIVACY RULE: Even with --admin-host-stats enabled, status page NEVER leaks any hostId!
	for _, statusURL := range []string{env.baseHTTP + "/public-status", adminTS.URL + "/status"} {
		res, err := http.Get(statusURL)
		if err != nil {
			t.Fatalf("GET %s: %v", statusURL, err)
		}
		rawHTML, _ := io.ReadAll(res.Body)
		_ = res.Body.Close()
		if strings.Contains(string(rawHTML), idA.hostID) || strings.Contains(string(rawHTML), idB.hostID) {
			t.Fatalf("CRITICAL PRIVACY VIOLATION: status page %s leaked hostId when AdminHostStats=true", statusURL)
		}
	}

	// Disable host A: active control socket & active tunnel must disconnect immediately with 4403!
	disResp := adminDo(http.MethodPost, "/api/hosts/"+idA.hostID+"/disable", `{"reason":"manual_block"}`)
	_ = disResp.Body.Close()
	if disResp.StatusCode != http.StatusOK {
		t.Fatalf("POST disable status=%d", disResp.StatusCode)
	}
	expectCloseCode(t, hostA, CloseForbidden)
	expectCloseCode(t, cA, CloseForbidden)
	expectCloseCode(t, aA, CloseForbidden)

	// Future /v2/host registration and /v2/connect/* for host A must be rejected with 4403.
	blockedConn := dialWS(t, env.baseWS+"/v2/host")
	var ch ChallengeMessage
	if err := blockedConn.ReadJSON(&ch); err != nil {
		t.Fatalf("read challenge: %v", err)
	}
	_ = blockedConn.WriteJSON(RegisterMessage{
		Type:      "register",
		HostID:    idA.hostID,
		PublicKey: base64.RawURLEncoding.EncodeToString(idA.pub),
		Signature: base64.RawURLEncoding.EncodeToString(ed25519.Sign(idA.priv, RegistrationSigningPayload(idA.hostID, ch.Nonce))),
	})
	expectCloseCode(t, blockedConn, CloseForbidden)
	_ = blockedConn.Close()

	blockedClient := dialWS(t, env.baseWS+"/v2/connect/"+idA.hostID)
	expectCloseCode(t, blockedClient, CloseForbidden)
	_ = blockedClient.Close()

	// Check admin-policy.json permissions & persistence across restart.
	policyPath := filepath.Join(dataDir, "admin-policy.json")
	pInfo, err := os.Stat(policyPath)
	if err != nil {
		t.Fatalf("expected admin-policy.json: %v", err)
	}
	if pInfo.Mode().Perm() != 0o600 {
		t.Fatalf("expected admin-policy.json mode 0600, got %04o", pInfo.Mode().Perm())
	}

	// Enable host A -> can register again!
	enResp := adminDo(http.MethodPost, "/api/hosts/"+idA.hostID+"/enable", `{}`)
	_ = enResp.Body.Close()
	if enResp.StatusCode != http.StatusOK {
		t.Fatalf("POST enable status=%d", enResp.StatusCode)
	}
	hostA2, _ := registerHost(t, env, idA, "")
	_ = hostA2.Close()
}

func TestAdminPolicyUpdateAndRestartPrecedence(t *testing.T) {
	dataDir := t.TempDir()
	env1 := startTestRelay(t, Config{
		Open:              true,
		DataDir:           dataDir,
		RateBytesPerSec:   1000,
		DailyQuotaBytes:   2000,
		MonthlyQuotaBytes: 3000,
	})
	adminTS1 := httptest.NewServer(env1.srv.AdminHandler())
	defer adminTS1.Close()

	// Reject negative value with 400.
	badResp, err := http.Post(adminTS1.URL+"/api/policy", "application/json", strings.NewReader(`{"rateBytesPerSec":-5}`))
	if err != nil {
		t.Fatalf("POST bad policy: %v", err)
	}
	_ = badResp.Body.Close()
	if badResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for negative rate, got %d", badResp.StatusCode)
	}

	// Update rateBytesPerSec=50000, monthlyQuotaBytes=0 (explicitly unlimited), billingDay=15, leaving dailyQuotaBytes untouched.
	okResp, err := http.Post(adminTS1.URL+"/api/policy", "application/json", strings.NewReader(`{"rateBytesPerSec":50000,"monthlyQuotaBytes":0,"billingDay":15}`))
	if err != nil {
		t.Fatalf("POST policy: %v", err)
	}
	var updated PolicySnapshot
	if err := json.NewDecoder(okResp.Body).Decode(&updated); err != nil {
		t.Fatalf("decode policy: %v", err)
	}
	_ = okResp.Body.Close()
	if okResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200, got %d", okResp.StatusCode)
	}
	if updated.RateBytesPerSec != 50000 || updated.DailyQuotaBytes != 2000 || updated.MonthlyQuotaBytes != 0 || updated.BillingDay != 15 {
		t.Fatalf("unexpected updated policy: %+v", updated)
	}

	// billingDay=0 keeps existing billingDay (15); out-of-range (29) returns 400.
	keepResp, err := http.Post(adminTS1.URL+"/api/policy", "application/json", strings.NewReader(`{"billingDay":0}`))
	if err != nil {
		t.Fatalf("POST keep billingDay: %v", err)
	}
	var kept PolicySnapshot
	_ = json.NewDecoder(keepResp.Body).Decode(&kept)
	_ = keepResp.Body.Close()
	if keepResp.StatusCode != http.StatusOK || kept.BillingDay != 15 {
		t.Fatalf("expected billingDay=0 to keep 15, got status=%d policy=%+v", keepResp.StatusCode, kept)
	}
	badDayResp, err := http.Post(adminTS1.URL+"/api/policy", "application/json", strings.NewReader(`{"billingDay":29}`))
	if err != nil {
		t.Fatalf("POST bad billingDay: %v", err)
	}
	_ = badDayResp.Body.Close()
	if badDayResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for billingDay=29, got %d", badDayResp.StatusCode)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	env1.srv.Drain(ctx)
	_ = env1.httpSrv.Shutdown(ctx)

	// Restart with different CLI defaults: persisted API overrides (rate=50000, monthly=0, billingDay=15) win,
	// while non-overridden dailyQuotaBytes picks up the new CLI default (9000).
	env2 := startTestRelay(t, Config{
		Open:              true,
		DataDir:           dataDir,
		RateBytesPerSec:   1111,
		DailyQuotaBytes:   9000,
		MonthlyQuotaBytes: 7777,
		BillingDay:        5,
	})
	snap := env2.srv.StatsSnapshot(30, "", false)
	if snap.Policy.RateBytesPerSec != 50000 || snap.Policy.MonthlyQuotaBytes != 0 || snap.Policy.DailyQuotaBytes != 9000 || snap.Policy.BillingDay != 15 {
		t.Fatalf("unexpected policy precedence after restart: %+v", snap.Policy)
	}
	if snap.CurrentMonth.BillingDay != 15 {
		t.Fatalf("expected stats currentMonth.billingDay=15 after restart, got %d", snap.CurrentMonth.BillingDay)
	}
}

func TestHighLoad75PercentPreUpgradeRejection(t *testing.T) {
	// MaxConns=4 -> 75% busy threshold is 3 active connections.
	env := startTestRelay(t, Config{
		Open:              true,
		MaxConns:          4,
		MaxClientsPerHost: 1,
		MonthlyQuotaBytes: 1000,
	})

	id := newTestHostIdentity(t)
	hostCtrl, _ := registerHost(t, env, id, "")
	defer func() { _ = hostCtrl.Close() }()

	// Pair 1 client -> activeConns = 3 (hostCtrl + clientConn + acceptConn) => 75% busy!
	clientConn, acceptConn := pairHostAndClient(t, env, hostCtrl, id.hostID)
	defer func() { _ = clientConn.Close(); _ = acceptConn.Close() }()

	dialExpectHTTP := func(rawURL string, wantStatus int) {
		t.Helper()
		conn, resp, err := websocket.DefaultDialer.Dial(rawURL, nil)
		if err == nil {
			_ = conn.Close()
			t.Fatalf("dial %s succeeded unexpectedly, wanted HTTP %d before upgrade", rawURL, wantStatus)
		}
		if resp == nil {
			t.Fatalf("dial %s returned nil HTTP response: %v", rawURL, err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != wantStatus {
			t.Fatalf("dial %s HTTP status=%d, want %d", rawURL, resp.StatusCode, wantStatus)
		}
		if ra := resp.Header.Get("Retry-After"); ra != "5" {
			t.Fatalf("dial %s Retry-After=%q, want \"5\"", rawURL, ra)
		}
	}

	// 1. At 75% load, per-host client limit rejects BEFORE WS upgrade with HTTP 429 + Retry-After: 5.
	dialExpectHTTP(env.baseWS+"/v2/connect/"+id.hostID, http.StatusTooManyRequests)

	// 2. Enter 90% soft-drain (920/1000) while still at 75% load -> pre-upgrade HTTP 503 + Retry-After: 5.
	if err := acceptConn.WriteMessage(websocket.BinaryMessage, bytes.Repeat([]byte("S"), 920)); err != nil {
		t.Fatalf("write 920B: %v", err)
	}
	_, _, _ = clientConn.ReadMessage()
	dialExpectHTTP(env.baseWS+"/v2/connect/"+id.hostID, http.StatusServiceUnavailable)

	// 3. Open 2 more host control sockets (total 3 activeConns after closing the pair) and hit 100% hard quota:
	//    pre-upgrade HTTP 429 + Retry-After: 5 for monthly_quota_exceeded.
	env.srv.stats.RecordRelayBytes(id.hostID, 100, 0, false)
	_ = clientConn.Close()
	_ = acceptConn.Close()
	time.Sleep(20 * time.Millisecond)

	id2 := newTestHostIdentity(t)
	h2, _ := registerHost(t, env, id2, "")
	defer func() { _ = h2.Close() }()
	id3 := newTestHostIdentity(t)
	h3, _ := registerHost(t, env, id3, "")
	defer func() { _ = h3.Close() }()
	// Now activeConns == 3 (75% of MaxConns=4) and monthly quota is 1020/1000 (exceeded).
	dialExpectHTTP(env.baseWS+"/v2/connect/"+id.hostID, http.StatusTooManyRequests)

	// 4. Fill to 100% capacity (4/4) -> pre-upgrade HTTP 503 + Retry-After: 5.
	id4 := newTestHostIdentity(t)
	h4, _ := registerHost(t, env, id4, "")
	defer func() { _ = h4.Close() }()
	dialExpectHTTP(env.baseWS+"/v2/host", http.StatusServiceUnavailable)
}

func TestStatusPageTokenAuth(t *testing.T) {
	env := startTestRelay(t, Config{
		Open:        true,
		StatusPath:  "/node-status",
		StatusToken: "donor-secret-token",
	})

	noRedirectClient := &http.Client{
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}

	// 1. Unauthenticated -> 401 with Basic challenge.
	res, err := noRedirectClient.Get(env.baseHTTP + "/node-status")
	if err != nil {
		t.Fatalf("GET unauth: %v", err)
	}
	_ = res.Body.Close()
	if res.StatusCode != http.StatusUnauthorized || !strings.HasPrefix(res.Header.Get("WWW-Authenticate"), "Basic ") {
		t.Fatalf("expected 401 Basic challenge, got status=%d www-auth=%q", res.StatusCode, res.Header.Get("WWW-Authenticate"))
	}

	// 2. Basic Auth (any username, password = token) -> 200 OK.
	req, _ := http.NewRequest(http.MethodGet, env.baseHTTP+"/node-status", nil)
	req.SetBasicAuth("anyone", "donor-secret-token")
	res, err = noRedirectClient.Do(req)
	if err != nil {
		t.Fatalf("GET basic auth: %v", err)
	}
	_ = res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 with Basic Auth, got %d", res.StatusCode)
	}

	// 3. Query ?token= sets HttpOnly SameSite=Strict cookie and redirects 303 to clean path.
	res, err = noRedirectClient.Get(env.baseHTTP + "/node-status?token=donor-secret-token")
	if err != nil {
		t.Fatalf("GET ?token=: %v", err)
	}
	_ = res.Body.Close()
	if res.StatusCode != http.StatusSeeOther || res.Header.Get("Location") != "/node-status" {
		t.Fatalf("expected 303 redirect to /node-status, got status=%d loc=%q", res.StatusCode, res.Header.Get("Location"))
	}
	cookies := res.Cookies()
	if len(cookies) != 1 || cookies[0].Name != statusAuthCookieName || !cookies[0].HttpOnly || cookies[0].SameSite != http.SameSiteStrictMode {
		t.Fatalf("unexpected status auth cookie: %+v", cookies)
	}

	// 4. Subsequent request with the cookie succeeds without ?token= or Basic Auth.
	req2, _ := http.NewRequest(http.MethodGet, env.baseHTTP+"/node-status", nil)
	req2.AddCookie(cookies[0])
	res2, err := noRedirectClient.Do(req2)
	if err != nil {
		t.Fatalf("GET with cookie: %v", err)
	}
	body2, _ := io.ReadAll(res2.Body)
	_ = res2.Body.Close()
	if res2.StatusCode != http.StatusOK || !strings.Contains(string(body2), "CodexHost Relay v2") {
		t.Fatalf("expected 200 status page with cookie, got status=%d", res2.StatusCode)
	}
}
