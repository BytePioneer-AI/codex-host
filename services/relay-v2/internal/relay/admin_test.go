package relay

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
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

func TestAdminNodesUnconfigured(t *testing.T) {
	env := startTestRelay(t, Config{
		Open:       true,
		AdminToken: "nodes-admin-token",
	})
	adminTS := httptest.NewServer(env.srv.AdminHandler())
	defer adminTS.Close()

	// Missing Bearer token -> 401 on both GET and PUT.
	for _, method := range []string{http.MethodGet, http.MethodPut} {
		req, _ := http.NewRequest(method, adminTS.URL+"/api/nodes", strings.NewReader(`{"nodes":[]}`))
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("%s /api/nodes unauth: %v", method, err)
		}
		_ = res.Body.Close()
		if res.StatusCode != http.StatusUnauthorized {
			t.Fatalf("%s /api/nodes without token: got %d, want 401", method, res.StatusCode)
		}
	}

	// Wrong Bearer token -> 401.
	badReq, _ := http.NewRequest(http.MethodPut, adminTS.URL+"/api/nodes", strings.NewReader(`{"nodes":[]}`))
	badReq.Header.Set("Authorization", "Bearer wrong-token")
	badRes, err := http.DefaultClient.Do(badReq)
	if err != nil {
		t.Fatalf("PUT /api/nodes wrong token: %v", err)
	}
	_ = badRes.Body.Close()
	if badRes.StatusCode != http.StatusUnauthorized {
		t.Fatalf("PUT /api/nodes wrong token: got %d, want 401", badRes.StatusCode)
	}

	// GET /api/nodes when --nodes-file is not configured -> 200 {configured: false, version: 1, nodes: []}.
	getReq, _ := http.NewRequest(http.MethodGet, adminTS.URL+"/api/nodes", nil)
	getReq.Header.Set("Authorization", "Bearer nodes-admin-token")
	getRes, err := http.DefaultClient.Do(getReq)
	if err != nil {
		t.Fatalf("GET /api/nodes: %v", err)
	}
	rawGet, _ := io.ReadAll(getRes.Body)
	_ = getRes.Body.Close()
	if getRes.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/nodes unconfigured status=%d body=%s", getRes.StatusCode, string(rawGet))
	}
	var got AdminNodesResponse
	if err := json.Unmarshal(rawGet, &got); err != nil {
		t.Fatalf("decode GET /api/nodes: %v", err)
	}
	if got.Configured || got.Version != NodesCatalogVersion || got.Updated != "" || got.Nodes == nil || len(got.Nodes) != 0 {
		t.Fatalf("unexpected unconfigured GET /api/nodes response: %+v (raw=%s)", got, string(rawGet))
	}

	// PUT /api/nodes when --nodes-file is not configured -> 409 Conflict.
	putReq, _ := http.NewRequest(http.MethodPut, adminTS.URL+"/api/nodes", strings.NewReader(`{"nodes":[{"id":"us-1","url":"https://us-1.example.com"}]}`))
	putReq.Header.Set("Authorization", "Bearer nodes-admin-token")
	putReq.Header.Set("Content-Type", "application/json")
	putRes, err := http.DefaultClient.Do(putReq)
	if err != nil {
		t.Fatalf("PUT /api/nodes unconfigured: %v", err)
	}
	var errBody map[string]string
	_ = json.NewDecoder(putRes.Body).Decode(&errBody)
	_ = putRes.Body.Close()
	if putRes.StatusCode != http.StatusConflict {
		t.Fatalf("PUT /api/nodes unconfigured status=%d, want 409", putRes.StatusCode)
	}
	if !strings.Contains(errBody["error"], "--nodes-file") {
		t.Fatalf("unexpected 409 error payload: %+v", errBody)
	}
}

func TestAdminNodesGetPutValidationAndInstantReload(t *testing.T) {
	dir := t.TempDir()
	nodesPath := filepath.Join(dir, "nodes.json")
	initial := `{
  "version": 1,
  "updated": "2026-12-01T00:00:00Z",
  "nodes": [
    { "id": "us-1", "url": "https://us-1.example.com/", "region": "us-west", "label": "US West", "tier": "official", "weight": 100, "healthy": true }
  ]
}
`
	if err := os.WriteFile(nodesPath, []byte(initial), 0o640); err != nil {
		t.Fatalf("write initial nodes.json: %v", err)
	}

	var clockMu sync.Mutex
	now := time.Date(2026, 12, 21, 12, 30, 0, 0, time.UTC)
	clock := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return now
	}

	env := startTestRelay(t, Config{
		Open:       true,
		NodesFile:  nodesPath,
		AdminToken: "ops-nodes-secret",
		Now:        clock,
	})
	adminTS := httptest.NewServer(env.srv.AdminHandler())
	defer adminTS.Close()

	adminDo := func(method, path, body string) (*http.Response, []byte) {
		t.Helper()
		var r io.Reader
		if body != "" {
			r = strings.NewReader(body)
		}
		req, err := http.NewRequest(method, adminTS.URL+path, r)
		if err != nil {
			t.Fatalf("NewRequest: %v", err)
		}
		req.Header.Set("Authorization", "Bearer ops-nodes-secret")
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("%s %s: %v", method, path, err)
		}
		raw, _ := io.ReadAll(res.Body)
		_ = res.Body.Close()
		return res, raw
	}

	// 1. GET /api/nodes returns current configured catalog (and HEAD succeeds; POST -> 405).
	getRes, getRaw := adminDo(http.MethodGet, "/api/nodes", "")
	if getRes.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/nodes status=%d body=%s", getRes.StatusCode, string(getRaw))
	}
	var initialResp AdminNodesResponse
	if err := json.Unmarshal(getRaw, &initialResp); err != nil {
		t.Fatalf("decode GET /api/nodes: %v", err)
	}
	if !initialResp.Configured || initialResp.Version != 1 || initialResp.Updated != "2026-12-01T00:00:00Z" || len(initialResp.Nodes) != 1 || initialResp.Nodes[0].ID != "us-1" || initialResp.Nodes[0].URL != "https://us-1.example.com" {
		t.Fatalf("unexpected initial GET /api/nodes: %+v", initialResp)
	}
	if strings.Contains(string(getRaw), nodesPath) {
		t.Fatalf("GET /api/nodes must not leak host filesystem path %q", nodesPath)
	}

	headRes, headRaw := adminDo(http.MethodHead, "/api/nodes", "")
	if headRes.StatusCode != http.StatusOK || len(headRaw) != 0 {
		t.Fatalf("HEAD /api/nodes status=%d len=%d", headRes.StatusCode, len(headRaw))
	}
	postRes, _ := adminDo(http.MethodPost, "/api/nodes", `{}`)
	if postRes.StatusCode != http.StatusMethodNotAllowed {
		t.Fatalf("POST /api/nodes status=%d, want 405", postRes.StatusCode)
	}

	// Capture initial /v2/nodes.json ETag so we can verify instant invalidation later (with frozen clock!).
	pubInitialRes, err := http.Get(env.baseHTTP + "/v2/nodes.json")
	if err != nil {
		t.Fatalf("GET /v2/nodes.json: %v", err)
	}
	initialETag := pubInitialRes.Header.Get("ETag")
	_ = pubInitialRes.Body.Close()
	if initialETag == "" {
		t.Fatalf("expected non-empty initial ETag")
	}

	// 2. Validation & safety guardrail rejections (must all return 400 and leave catalog untouched).
	var tooManyNodes []string
	for i := range MaxNodesCatalogEntries + 1 {
		tooManyNodes = append(tooManyNodes, fmt.Sprintf(`{"id":"node-%02d","url":"https://n%02d.example.com"}`, i, i))
	}
	invalidCases := []struct {
		name string
		path string
		body string
	}{
		{"malformed json", "/api/nodes", `{bad`},
		{"trailing json", "/api/nodes", `{"nodes":[{"id":"a","url":"https://a.example.com"}]}{}`},
		{"unknown field", "/api/nodes", `{"nodes":[{"id":"a","url":"https://a.example.com"}],"extra":1}`},
		{"unknown node field", "/api/nodes", `{"nodes":[{"id":"a","url":"https://a.example.com","health":true}]}`},
		{"missing nodes field", "/api/nodes", `{}`},
		{"unsupported version", "/api/nodes", `{"version":2,"nodes":[{"id":"a","url":"https://a.example.com"}]}`},
		{"invalid id", "/api/nodes", `{"nodes":[{"id":"BAD ID!","url":"https://a.example.com"}]}`},
		{"duplicate id", "/api/nodes", `{"nodes":[{"id":"a","url":"https://a.example.com"},{"id":"A","url":"https://b.example.com"}]}`},
		{"plaintext http", "/api/nodes", `{"nodes":[{"id":"a","url":"http://a.example.com"}]}`},
		{"ws scheme", "/api/nodes", `{"nodes":[{"id":"a","url":"wss://a.example.com"}]}`},
		{"userinfo in url", "/api/nodes", `{"nodes":[{"id":"a","url":"https://u:p@a.example.com"}]}`},
		{"query in url", "/api/nodes", `{"nodes":[{"id":"a","url":"https://a.example.com?foo=bar"}]}`},
		{"fragment in url", "/api/nodes", `{"nodes":[{"id":"a","url":"https://a.example.com#frag"}]}`},
		{"unsupported tier", "/api/nodes", `{"nodes":[{"id":"a","url":"https://a.example.com","tier":"community"}]}`},
		{"negative weight", "/api/nodes", `{"nodes":[{"id":"a","url":"https://a.example.com","weight":-1}]}`},
		{"too many nodes", "/api/nodes", `{"nodes":[` + strings.Join(tooManyNodes, ",") + `]}`},
		{"empty nodes without allowEmpty", "/api/nodes", `{"nodes":[]}`},
		{"all unhealthy", "/api/nodes", `{"nodes":[{"id":"a","url":"https://a.example.com","healthy":false},{"id":"b","url":"https://b.example.com","healthy":false}]}`},
		{"all unhealthy even with allowEmpty", "/api/nodes?allowEmpty=1", `{"nodes":[{"id":"a","url":"https://a.example.com","healthy":false}]}`},
	}
	for _, tc := range invalidCases {
		t.Run(tc.name, func(t *testing.T) {
			res, raw := adminDo(http.MethodPut, tc.path, tc.body)
			if res.StatusCode != http.StatusBadRequest {
				t.Fatalf("PUT %s (%s): status=%d want 400 (body=%s)", tc.path, tc.name, res.StatusCode, string(raw))
			}
		})
	}

	// Body exceeding 64 KiB -> 413 Request Entity Too Large.
	oversized := `{"nodes":[{"id":"big","url":"https://big.example.com","label":"` + strings.Repeat("x", maxAdminBodyBytes) + `"}]}`
	overRes, _ := adminDo(http.MethodPut, "/api/nodes", oversized)
	if overRes.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized PUT /api/nodes status=%d, want 413", overRes.StatusCode)
	}

	// 3. Valid PUT /api/nodes: atomically persists, preserves permissions, and refreshes /v2/nodes.json IMMEDIATELY (clock NOT advanced!).
	updateBody := `{
		"nodes": [
			{ "id": "HK-1", "url": "HTTPS://HK-1.EXAMPLE.COM/", "region": "hk", "label": "Hong Kong", "weight": 80, "healthy": true },
			{ "id": "sg-1", "url": "https://sg-1.example.com:8443/", "region": "sg", "label": "Singapore", "healthy": false }
		]
	}`
	putRes, putRaw := adminDo(http.MethodPut, "/api/nodes", updateBody)
	if putRes.StatusCode != http.StatusOK {
		t.Fatalf("PUT /api/nodes valid status=%d body=%s", putRes.StatusCode, string(putRaw))
	}
	var saved AdminNodesResponse
	if err := json.Unmarshal(putRaw, &saved); err != nil {
		t.Fatalf("decode PUT /api/nodes response: %v", err)
	}
	wantUpdated := "2026-12-21T12:30:00Z"
	if !saved.Configured || saved.Version != 1 || saved.Updated != wantUpdated || len(saved.Nodes) != 2 {
		t.Fatalf("unexpected PUT /api/nodes response: %+v", saved)
	}
	if saved.Nodes[0].ID != "hk-1" || saved.Nodes[0].URL != "https://hk-1.example.com" || saved.Nodes[0].Tier != "official" || saved.Nodes[0].Weight != 80 || !saved.Nodes[0].Healthy {
		t.Fatalf("unexpected normalized node[0]: %+v", saved.Nodes[0])
	}
	if saved.Nodes[1].ID != "sg-1" || saved.Nodes[1].URL != "https://sg-1.example.com:8443" || saved.Nodes[1].Weight != DefaultNodeWeight || saved.Nodes[1].Healthy {
		t.Fatalf("unexpected normalized node[1]: %+v", saved.Nodes[1])
	}

	// Verify file on disk has formatted JSON, preserved permissions (0640), and parses back identically.
	fi, err := os.Stat(nodesPath)
	if err != nil {
		t.Fatalf("stat updated nodes.json: %v", err)
	}
	if fi.Mode().Perm() != 0o640 {
		t.Fatalf("expected preserved mode 0640, got %04o", fi.Mode().Perm())
	}
	diskRaw, err := os.ReadFile(nodesPath)
	if err != nil {
		t.Fatalf("read updated nodes.json: %v", err)
	}
	diskDoc, err := ParseNodesDocument(diskRaw)
	if err != nil {
		t.Fatalf("ParseNodesDocument(disk): %v", err)
	}
	if diskDoc.Updated != wantUpdated || len(diskDoc.Nodes) != 2 || diskDoc.Nodes[0].ID != "hk-1" {
		t.Fatalf("unexpected disk doc: %+v", diskDoc)
	}

	// Verify GET /v2/nodes.json reflects the update INSTANTLY (clock still frozen at same timestamp, 0s elapsed!)
	// and invalidates the old ETag.
	pubReq, _ := http.NewRequest(http.MethodGet, env.baseHTTP+"/v2/nodes.json", nil)
	pubReq.Header.Set("If-None-Match", initialETag)
	pubRes, err := http.DefaultClient.Do(pubReq)
	if err != nil {
		t.Fatalf("GET /v2/nodes.json after PUT: %v", err)
	}
	var pubDoc NodesDocument
	if err := json.NewDecoder(pubRes.Body).Decode(&pubDoc); err != nil {
		t.Fatalf("decode public /v2/nodes.json: %v", err)
	}
	_ = pubRes.Body.Close()
	if pubRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 (not 304) after PUT /api/nodes, got %d", pubRes.StatusCode)
	}
	if pubRes.Header.Get("ETag") == initialETag {
		t.Fatalf("expected new ETag after PUT /api/nodes")
	}
	if pubDoc.Updated != wantUpdated || len(pubDoc.Nodes) != 2 || pubDoc.Nodes[0].ID != "hk-1" || pubDoc.Nodes[1].ID != "sg-1" {
		t.Fatalf("GET /v2/nodes.json did not reflect update immediately: %+v", pubDoc)
	}

	// Verify GET /v2/info immediately reflects only healthy regions (["hk"], not unhealthy "sg").
	infoRes, err := http.Get(env.baseHTTP + "/v2/info")
	if err != nil {
		t.Fatalf("GET /v2/info: %v", err)
	}
	var info InfoResponse
	_ = json.NewDecoder(infoRes.Body).Decode(&info)
	_ = infoRes.Body.Close()
	if len(info.Regions) != 1 || info.Regions[0] != "hk" {
		t.Fatalf("GET /v2/info regions=%v, want [hk]", info.Regions)
	}

	// 4. Intentional clear with ?allowEmpty=1 succeeds and immediately updates /v2/nodes.json.
	clearRes, clearRaw := adminDo(http.MethodPut, "/api/nodes?allowEmpty=1", `{"nodes":[]}`)
	if clearRes.StatusCode != http.StatusOK {
		t.Fatalf("PUT /api/nodes?allowEmpty=1 status=%d body=%s", clearRes.StatusCode, string(clearRaw))
	}
	var cleared AdminNodesResponse
	_ = json.Unmarshal(clearRaw, &cleared)
	if !cleared.Configured || len(cleared.Nodes) != 0 {
		t.Fatalf("unexpected cleared response: %+v", cleared)
	}
	pubEmptyRes, err := http.Get(env.baseHTTP + "/v2/nodes.json")
	if err != nil {
		t.Fatalf("GET /v2/nodes.json after clear: %v", err)
	}
	var pubEmpty NodesDocument
	_ = json.NewDecoder(pubEmptyRes.Body).Decode(&pubEmpty)
	_ = pubEmptyRes.Body.Close()
	if len(pubEmpty.Nodes) != 0 {
		t.Fatalf("expected empty /v2/nodes.json after clear, got %+v", pubEmpty)
	}

	// 5. Concurrent reads and writes under -race.
	var wg sync.WaitGroup
	for i := range 6 {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			payload := fmt.Sprintf(`{"nodes":[{"id":"node-%d","url":"https://n%d.example.com","region":"r%d","healthy":true}]}`, idx, idx, idx)
			res, _ := adminDo(http.MethodPut, "/api/nodes", payload)
			if res.StatusCode != http.StatusOK {
				t.Errorf("concurrent PUT %d status=%d", idx, res.StatusCode)
			}
			gRes, _ := adminDo(http.MethodGet, "/api/nodes", "")
			if gRes.StatusCode != http.StatusOK {
				t.Errorf("concurrent GET /api/nodes %d status=%d", idx, gRes.StatusCode)
			}
			pRes, err := http.Get(env.baseHTTP + "/v2/nodes.json")
			if err != nil {
				t.Errorf("concurrent GET /v2/nodes.json %d: %v", idx, err)
				return
			}
			_ = pRes.Body.Close()
		}(i)
	}
	wg.Wait()
}

func TestAdminNodesPreservesAndUpdatesPinnedNodes(t *testing.T) {
	dir := t.TempDir()
	nodesPath := filepath.Join(dir, "nodes.json")
	pin1 := "AbCdEf0123456789_-abcdefghijklmnopqrstuvwxyz"[:43]
	pin2 := "ZyXwVu9876543210-_ABCDEFGHIJKLMNOPQRSTUVWXYZ"[:43]

	initial := `{
  "version": 1,
  "updated": "2026-12-23T00:00:00Z",
  "nodes": [
    { "id": "us-1", "url": "https://us-1.example.com", "region": "us-west", "healthy": true }
  ],
  "pinnedNodes": [
    { "id": "cn-1", "url": "https://8.8.8.10:28443", "pin": "` + pin1 + `", "region": "cn-east", "label": "Shanghai", "healthy": true }
  ]
}
`
	if err := os.WriteFile(nodesPath, []byte(initial), 0o640); err != nil {
		t.Fatalf("write initial nodes.json: %v", err)
	}

	env := startTestRelay(t, Config{
		Open:       true,
		NodesFile:  nodesPath,
		AdminToken: "ops-pinned-secret",
	})
	adminTS := httptest.NewServer(env.srv.AdminHandler())
	defer adminTS.Close()

	adminDo := func(method, path, body string) (*http.Response, []byte) {
		t.Helper()
		var r io.Reader
		if body != "" {
			r = strings.NewReader(body)
		}
		req, err := http.NewRequest(method, adminTS.URL+path, r)
		if err != nil {
			t.Fatalf("NewRequest: %v", err)
		}
		req.Header.Set("Authorization", "Bearer ops-pinned-secret")
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("%s %s: %v", method, path, err)
		}
		raw, _ := io.ReadAll(res.Body)
		_ = res.Body.Close()
		return res, raw
	}

	// 1. GET /api/nodes includes pinnedNodes.
	getRes, getRaw := adminDo(http.MethodGet, "/api/nodes", "")
	if getRes.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/nodes status=%d body=%s", getRes.StatusCode, string(getRaw))
	}
	var got AdminNodesResponse
	if err := json.Unmarshal(getRaw, &got); err != nil {
		t.Fatalf("decode GET /api/nodes: %v", err)
	}
	if len(got.PinnedNodes) != 1 || got.PinnedNodes[0].ID != "cn-1" || got.PinnedNodes[0].Pin != pin1 {
		t.Fatalf("unexpected initial pinnedNodes: %+v", got.PinnedNodes)
	}

	// Rotate on disk during the reload cooldown, before a public-only PUT.
	if err := os.WriteFile(nodesPath, []byte(strings.Replace(initial, pin1, pin2, 1)), 0o640); err != nil {
		t.Fatal(err)
	}

	// 2. PUT /api/nodes omitting pinnedNodes preserves existing pinnedNodes!
	putRes, putRaw := adminDo(http.MethodPut, "/api/nodes", `{"nodes":[{"id":"hk-1","url":"https://hk-1.example.com","healthy":true}]}`)
	if putRes.StatusCode != http.StatusOK {
		t.Fatalf("PUT /api/nodes without pinnedNodes status=%d body=%s", putRes.StatusCode, string(putRaw))
	}
	var kept AdminNodesResponse
	_ = json.Unmarshal(putRaw, &kept)
	if len(kept.Nodes) != 1 || kept.Nodes[0].ID != "hk-1" {
		t.Fatalf("expected updated nodes=[hk-1], got %+v", kept.Nodes)
	}
	if len(kept.PinnedNodes) != 1 || kept.PinnedNodes[0].ID != "cn-1" || kept.PinnedNodes[0].Pin != pin2 {
		t.Fatalf("expected pinnedNodes to be preserved when omitted, got %+v", kept.PinnedNodes)
	}

	// 3. PUT /api/nodes with invalid pinnedNodes returns 400 and leaves catalog untouched.
	badRes, _ := adminDo(http.MethodPut, "/api/nodes", `{"nodes":[{"id":"hk-1","url":"https://hk-1.example.com","healthy":true}],"pinnedNodes":[{"id":"bad","url":"https://10.0.0.1:8443","pin":"`+pin2+`"}]}`)
	if badRes.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for private pinned IP, got %d", badRes.StatusCode)
	}

	// 4. PUT /api/nodes with valid pinnedNodes replaces them and refreshes /v2/nodes.json immediately.
	updRes, updRaw := adminDo(http.MethodPut, "/api/nodes", `{"nodes":[{"id":"hk-1","url":"https://hk-1.example.com","healthy":true}],"pinnedNodes":[{"id":"cn-2","url":"https://1.1.1.25:38443/","pin":"`+pin2+`","region":"cn-south","healthy":true}]}`)
	if updRes.StatusCode != http.StatusOK {
		t.Fatalf("PUT /api/nodes with pinnedNodes status=%d body=%s", updRes.StatusCode, string(updRaw))
	}
	var updated AdminNodesResponse
	_ = json.Unmarshal(updRaw, &updated)
	if len(updated.PinnedNodes) != 1 || updated.PinnedNodes[0].ID != "cn-2" || updated.PinnedNodes[0].URL != "https://1.1.1.25:38443" || updated.PinnedNodes[0].Pin != pin2 {
		t.Fatalf("unexpected replaced pinnedNodes: %+v", updated.PinnedNodes)
	}

	pubRes, err := http.Get(env.baseHTTP + "/v2/nodes.json")
	if err != nil {
		t.Fatalf("GET /v2/nodes.json: %v", err)
	}
	var pubDoc NodesDocument
	_ = json.NewDecoder(pubRes.Body).Decode(&pubDoc)
	_ = pubRes.Body.Close()
	if len(pubDoc.PinnedNodes) != 1 || pubDoc.PinnedNodes[0].ID != "cn-2" || pubDoc.PinnedNodes[0].Pin != pin2 {
		t.Fatalf("GET /v2/nodes.json pinnedNodes mismatch: %+v", pubDoc.PinnedNodes)
	}

	// 5. PUT /api/nodes with explicit empty pinnedNodes: [] clears pinnedNodes and omits it on /v2/nodes.json.
	clrRes, clrRaw := adminDo(http.MethodPut, "/api/nodes", `{"nodes":[{"id":"hk-1","url":"https://hk-1.example.com","healthy":true}],"pinnedNodes":[]}`)
	if clrRes.StatusCode != http.StatusOK {
		t.Fatalf("PUT /api/nodes clear pinnedNodes status=%d body=%s", clrRes.StatusCode, string(clrRaw))
	}
	pubRes2, err := http.Get(env.baseHTTP + "/v2/nodes.json")
	if err != nil {
		t.Fatalf("GET /v2/nodes.json after clear: %v", err)
	}
	pubRaw2, _ := io.ReadAll(pubRes2.Body)
	_ = pubRes2.Body.Close()
	if strings.Contains(string(pubRaw2), `"pinnedNodes"`) {
		t.Fatalf("expected cleared pinnedNodes to be omitted in /v2/nodes.json, got %s", string(pubRaw2))
	}
}
