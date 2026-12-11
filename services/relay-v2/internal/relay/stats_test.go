package relay

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestParseByteSize(t *testing.T) {
	valid := []struct {
		in   string
		want int64
	}{
		{"", 0},
		{"0", 0},
		{"0GB", 0},
		{"42", 42},
		{"1024b", 1024},
		{"1KB", 1_000},
		{"10kb", 10_000},
		{"10MB", 10_000_000},
		{"850GB", 850_000_000_000},
		{"2TB", 2_000_000_000_000},
		{"1KiB", 1024},
		{"4mib", 4 * 1024 * 1024},
		{"2GiB", 2 * 1024 * 1024 * 1024},
		{"1TiB", 1024 * 1024 * 1024 * 1024},
		{"1.5GB", 1_500_000_000},
		{"  2.5 MiB  ", 2621440},
	}
	for _, tc := range valid {
		got, err := ParseByteSize(tc.in)
		if err != nil {
			t.Fatalf("ParseByteSize(%q) unexpected error: %v", tc.in, err)
		}
		if got != tc.want {
			t.Fatalf("ParseByteSize(%q) = %d, want %d", tc.in, got, tc.want)
		}
	}

	invalid := []string{
		"-1",
		"-10GB",
		"GB",
		".GB",
		"10XB",
		"10 GB extra",
		"9999999999999TB",
		"abc",
	}
	for _, in := range invalid {
		if got, err := ParseByteSize(in); err == nil {
			t.Fatalf("ParseByteSize(%q) = %d, expected error", in, got)
		}
	}
}

func TestNormalizeStatusPath(t *testing.T) {
	valid := map[string]string{
		"":                    "",
		"   ":                 "",
		"status-secret":       "/status-secret",
		"/status-secret/":     "/status-secret",
		"/ops/node-status":    "/ops/node-status",
		"//custom/status-123": "/custom/status-123",
	}
	for in, want := range valid {
		got, err := NormalizeStatusPath(in)
		if err != nil {
			t.Fatalf("NormalizeStatusPath(%q) error: %v", in, err)
		}
		if got != want {
			t.Fatalf("NormalizeStatusPath(%q) = %q, want %q", in, got, want)
		}
	}

	invalid := []string{
		"/",
		"/healthz",
		"/healthz/sub",
		"/v2",
		"/v2/info",
		"/v2/status",
		"/cdn",
		"/cdn/assets",
		"/status?foo=1",
		"/status#frag",
		"/../etc/passwd",
		"/has space",
	}
	for _, in := range invalid {
		if got, err := NormalizeStatusPath(in); err == nil {
			t.Fatalf("NormalizeStatusPath(%q) = %q, expected error", in, got)
		}
	}
}

func TestStatsPersistenceAcrossRestart(t *testing.T) {
	dataDir := t.TempDir()
	webDir := t.TempDir()
	staticContent := strings.Repeat("cdn-payload-", 200)
	if err := os.WriteFile(filepath.Join(webDir, "bundle.js"), []byte(staticContent), 0o644); err != nil {
		t.Fatalf("write bundle.js: %v", err)
	}

	env1 := startTestRelay(t, Config{
		Open:           true,
		DataDir:        dataDir,
		WebDir:         webDir,
		AdminHostStats: false,
	})

	id := newTestHostIdentity(t)
	hostCtrl, _ := registerHost(t, env1, id, "")
	clientConn, acceptConn := pairHostAndClient(t, env1, hostCtrl, id.hostID)

	// Upload (host -> client): 1200 bytes.
	upPayload := bytes.Repeat([]byte("U"), 1200)
	if err := acceptConn.WriteMessage(websocket.BinaryMessage, upPayload); err != nil {
		t.Fatalf("host write binary: %v", err)
	}
	mt, gotUp, err := clientConn.ReadMessage()
	if err != nil || mt != websocket.BinaryMessage || len(gotUp) != len(upPayload) {
		t.Fatalf("client read binary: mt=%d len=%d err=%v", mt, len(gotUp), err)
	}

	// Download (client -> host): 800 bytes.
	downPayload := bytes.Repeat([]byte("D"), 800)
	if err := clientConn.WriteMessage(websocket.BinaryMessage, downPayload); err != nil {
		t.Fatalf("client write binary: %v", err)
	}
	mt, gotDown, err := acceptConn.ReadMessage()
	if err != nil || mt != websocket.BinaryMessage || len(gotDown) != len(downPayload) {
		t.Fatalf("host read binary: mt=%d len=%d err=%v", mt, len(gotDown), err)
	}

	// Static/CDN HTTP response accounting.
	resp, err := http.Get(env1.baseHTTP + "/bundle.js")
	if err != nil {
		t.Fatalf("GET /bundle.js: %v", err)
	}
	cdnBody, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || len(cdnBody) != len(staticContent) {
		t.Fatalf("unexpected /bundle.js response: status=%d len=%d", resp.StatusCode, len(cdnBody))
	}

	// Wait briefly while session & pair are STILL OPEN to confirm live onlineMs/clientMs flush before disconnect.
	time.Sleep(40 * time.Millisecond)
	liveSnap := env1.srv.StatsSnapshot(30, "", false)
	if liveSnap.Totals.OnlineMs <= 0 || liveSnap.Totals.ClientMs <= 0 {
		t.Fatalf("expected live onlineMs & clientMs > 0 while active, got onlineMs=%d clientMs=%d",
			liveSnap.Totals.OnlineMs, liveSnap.Totals.ClientMs)
	}
	if liveSnap.Live.OnlineHosts != 1 || liveSnap.Live.ActivePairs != 1 {
		t.Fatalf("unexpected live counts: %+v", liveSnap.Live)
	}
	if liveSnap.Live.UploadBps <= 0 || liveSnap.Live.DownloadBps <= 0 || liveSnap.Live.TotalBps <= 0 {
		t.Fatalf("expected positive live bps, got %+v", liveSnap.Live)
	}

	_ = clientConn.Close()
	_ = acceptConn.Close()
	_ = hostCtrl.Close()

	// Graceful Drain flushes & persists stats.json atomically.
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	env1.srv.Drain(ctx)
	_ = env1.httpSrv.Shutdown(ctx)

	nodeID1 := env1.srv.NodeID()
	snapBeforeRestart := env1.srv.StatsSnapshot(30, "", false)

	statsFile := filepath.Join(dataDir, "stats.json")
	info, err := os.Stat(statsFile)
	if err != nil {
		t.Fatalf("expected stats.json: %v", err)
	}
	if perm := info.Mode().Perm(); perm != 0o600 {
		t.Fatalf("expected stats.json mode 0600, got %04o", perm)
	}
	rawStats, err := os.ReadFile(statsFile)
	if err != nil {
		t.Fatalf("read stats.json: %v", err)
	}
	if strings.Contains(string(rawStats), id.hostID) {
		t.Fatalf("privacy violation: hostId %q leaked into stats.json", id.hostID)
	}
	if _, err := os.Stat(filepath.Join(dataDir, "host-stats.json")); !os.IsNotExist(err) {
		t.Fatalf("host-stats.json must not be created when AdminHostStats=false")
	}

	// Restart a fresh Server against the same DataDir.
	env2 := startTestRelay(t, Config{
		Open:           true,
		DataDir:        dataDir,
		AdminHostStats: false,
	})
	if env2.srv.NodeID() != nodeID1 {
		t.Fatalf("nodeId did not persist across restart: got %q want %q", env2.srv.NodeID(), nodeID1)
	}
	snapAfterRestart := env2.srv.StatsSnapshot(30, "", false)

	if snapAfterRestart.Totals.Upload != 1200 || snapAfterRestart.Totals.Download != 800 || snapAfterRestart.Totals.Bytes != 2000 {
		t.Fatalf("totals bytes mismatch after restart: %+v", snapAfterRestart.Totals)
	}
	if snapAfterRestart.Totals.CDNBytes != int64(len(staticContent)) {
		t.Fatalf("totals cdnBytes mismatch after restart: got %d want %d", snapAfterRestart.Totals.CDNBytes, len(staticContent))
	}
	if snapAfterRestart.Totals.Connections != 1 {
		t.Fatalf("totals connections mismatch after restart: got %d want 1", snapAfterRestart.Totals.Connections)
	}
	if snapAfterRestart.Totals.OnlineMs != snapBeforeRestart.Totals.OnlineMs || snapAfterRestart.Totals.ClientMs != snapBeforeRestart.Totals.ClientMs {
		t.Fatalf("duration totals mismatch after restart: before=(%d,%d) after=(%d,%d)",
			snapBeforeRestart.Totals.OnlineMs, snapBeforeRestart.Totals.ClientMs,
			snapAfterRestart.Totals.OnlineMs, snapAfterRestart.Totals.ClientMs)
	}
	if snapAfterRestart.CurrentMonth.Bytes != 2000 || snapAfterRestart.CurrentMonth.CDNBytes != int64(len(staticContent)) {
		t.Fatalf("currentMonth mismatch after restart: %+v", snapAfterRestart.CurrentMonth)
	}
	if len(snapAfterRestart.Daily) != 30 {
		t.Fatalf("expected 30 zero-filled daily entries, got %d", len(snapAfterRestart.Daily))
	}
	today := snapAfterRestart.Daily[len(snapAfterRestart.Daily)-1]
	if today.Bytes != 2000 || today.Upload != 1200 || today.Download != 800 || today.CDNBytes != int64(len(staticContent)) {
		t.Fatalf("today daily bucket mismatch after restart: %+v", today)
	}
}

func TestStats90DayPruningAndMidnightRollover(t *testing.T) {
	dataDir := t.TempDir()

	var clockMu sync.Mutex
	curTime := time.Date(2026, 6, 1, 23, 59, 0, 0, time.UTC)
	nowFn := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return curTime
	}
	setTime := func(ts time.Time) {
		clockMu.Lock()
		curTime = ts
		clockMu.Unlock()
	}

	ledger, err := NewStatsLedger(dataDir, true, nowFn)
	if err != nil {
		t.Fatalf("NewStatsLedger: %v", err)
	}

	sid := ledger.OnHostOnline("host-a", "1.0.0", false, 1)
	ledger.RecordRelayBytes("host-a", 1000, 500, false)

	// Advance 2 minutes across UTC midnight into 2026-06-02 00:01:00.
	setTime(time.Date(2026, 6, 2, 0, 1, 0, 0, time.UTC))
	ledger.OnHostOffline(sid, "closed", 0)

	snap := ledger.Snapshot(SnapshotOptions{Days: 2, IncludeHosts: true})
	if len(snap.Daily) != 2 {
		t.Fatalf("expected 2 days, got %d", len(snap.Daily))
	}
	if snap.Daily[0].Day != "2026-06-01" || snap.Daily[0].OnlineMs != 60_000 {
		t.Fatalf("expected 60000ms on 2026-06-01, got %+v", snap.Daily[0])
	}
	if snap.Daily[1].Day != "2026-06-02" || snap.Daily[1].OnlineMs != 60_000 {
		t.Fatalf("expected 60000ms on 2026-06-02, got %+v", snap.Daily[1])
	}
	if snap.CurrentMonth.Month != "2026-06" || snap.CurrentMonth.Bytes != 1500 {
		t.Fatalf("unexpected currentMonth in June: %+v", snap.CurrentMonth)
	}

	// Advance 95 days into September (new month + >90 days so June buckets prune!).
	setTime(time.Date(2026, 9, 5, 12, 0, 0, 0, time.UTC))
	ledger.RecordRelayBytes("host-a", 400, 100, false)
	if err := ledger.Save(); err != nil {
		t.Fatalf("Save: %v", err)
	}

	snapSep := ledger.Snapshot(SnapshotOptions{Days: 90, IncludeHosts: true})
	if snapSep.CurrentMonth.Month != "2026-09" || snapSep.CurrentMonth.Bytes != 500 {
		t.Fatalf("expected September currentMonth reset to 500 bytes, got %+v", snapSep.CurrentMonth)
	}
	if snapSep.Totals.Bytes != 2000 {
		t.Fatalf("expected lifetime totals preserved at 2000 bytes, got %d", snapSep.Totals.Bytes)
	}
	if len(snapSep.Daily) != 90 {
		t.Fatalf("expected 90 daily buckets, got %d", len(snapSep.Daily))
	}
	if snapSep.Daily[0].Day != "2026-06-08" {
		t.Fatalf("expected oldest bucket 2026-06-08, got %s", snapSep.Daily[0].Day)
	}

	// Verify persisted stats.json pruned the old June 1/2 buckets.
	raw, err := os.ReadFile(filepath.Join(dataDir, "stats.json"))
	if err != nil {
		t.Fatalf("read stats.json: %v", err)
	}
	if strings.Contains(string(raw), "2026-06-01") || strings.Contains(string(raw), "2026-06-02") {
		t.Fatalf("expected >90 day old buckets to be pruned from stats.json")
	}
}

func TestMonthlyQuotaEnforcement(t *testing.T) {
	dataDir := t.TempDir()
	env := startTestRelay(t, Config{
		Open:              true,
		DataDir:           dataDir,
		MonthlyQuotaBytes: 1500,
	})

	id := newTestHostIdentity(t)
	hostCtrl, _ := registerHost(t, env, id, "")
	defer func() { _ = hostCtrl.Close() }()

	// Before exceeding quota, /v2/info omits quotaExceeded (false).
	checkInfoQuota := func(want bool) {
		t.Helper()
		resp, err := http.Get(env.baseHTTP + "/v2/info")
		if err != nil {
			t.Fatalf("GET /v2/info: %v", err)
		}
		raw, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		var info InfoResponse
		if err := json.Unmarshal(raw, &info); err != nil {
			t.Fatalf("unmarshal /v2/info: %v", err)
		}
		if info.QuotaExceeded != want {
			t.Fatalf("/v2/info quotaExceeded=%v, want %v (raw=%s)", info.QuotaExceeded, want, string(raw))
		}
		if !want && strings.Contains(string(raw), "quotaExceeded") {
			t.Fatalf("expected quotaExceeded omitted when false, got %s", string(raw))
		}
	}
	checkInfoQuota(false)

	clientConn, acceptConn := pairHostAndClient(t, env, hostCtrl, id.hostID)

	// Send 1000 bytes (below 1500 quota) -> succeeds.
	chunk1 := bytes.Repeat([]byte("a"), 1000)
	if err := acceptConn.WriteMessage(websocket.BinaryMessage, chunk1); err != nil {
		t.Fatalf("write chunk1: %v", err)
	}
	if _, got, err := clientConn.ReadMessage(); err != nil || len(got) != 1000 {
		t.Fatalf("read chunk1: len=%d err=%v", len(got), err)
	}
	checkInfoQuota(false)

	// Send 600 bytes -> crosses 1500 monthly quota -> tunnel closes with 4429 monthly_quota_exceeded.
	chunk2 := bytes.Repeat([]byte("b"), 600)
	if err := acceptConn.WriteMessage(websocket.BinaryMessage, chunk2); err != nil {
		t.Fatalf("write chunk2: %v", err)
	}
	// Drain forwarded chunk2 on client, then expect 4429 close.
	_ = clientConn.SetReadDeadline(time.Now().Add(3 * time.Second))
	_, got2, err := clientConn.ReadMessage()
	if err != nil || len(got2) != 600 {
		t.Fatalf("expected chunk2 before close: len=%d err=%v", len(got2), err)
	}
	expectCloseCode(t, clientConn, CloseTooMany)
	expectCloseCode(t, acceptConn, CloseTooMany)

	checkInfoQuota(true)

	// New /v2/connect/* must immediately close with 4429 monthly_quota_exceeded.
	rejected := dialWS(t, env.baseWS+"/v2/connect/"+id.hostID)
	expectCloseCode(t, rejected, CloseTooMany)
	_ = rejected.Close()

	snap := env.srv.StatsSnapshot(30, "", false)
	if snap.Totals.QuotaCount < 2 {
		t.Fatalf("expected quotaCount >= 2, got %d", snap.Totals.QuotaCount)
	}
	if !snap.CurrentMonth.Exceeded {
		t.Fatalf("expected currentMonth.exceeded=true, got %+v", snap.CurrentMonth)
	}

	// Drain & restart against the same DataDir: monthly quota stays exceeded mid-month!
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	env.srv.Drain(ctx)
	_ = env.httpSrv.Shutdown(ctx)

	env2 := startTestRelay(t, Config{
		Open:              true,
		DataDir:           dataDir,
		MonthlyQuotaBytes: 1500,
	})
	resp, err := http.Get(env2.baseHTTP + "/v2/info")
	if err != nil {
		t.Fatalf("GET /v2/info after restart: %v", err)
	}
	var info2 InfoResponse
	_ = json.NewDecoder(resp.Body).Decode(&info2)
	_ = resp.Body.Close()
	if !info2.QuotaExceeded {
		t.Fatalf("expected quotaExceeded=true to persist across restart")
	}

	hostCtrl2, _ := registerHost(t, env2, id, "")
	defer func() { _ = hostCtrl2.Close() }()
	rejected2 := dialWS(t, env2.baseWS+"/v2/connect/"+id.hostID)
	expectCloseCode(t, rejected2, CloseTooMany)
	_ = rejected2.Close()
}

func TestPerHostDailyQuotaEnforcement(t *testing.T) {
	dataDir := t.TempDir()
	env := startTestRelay(t, Config{
		Open:            true,
		DataDir:         dataDir,
		DailyQuotaBytes: 1000,
		AdminHostStats:  false, // Confirm ephemeral per-host daily quota works even in strict privacy mode.
	})

	idA := newTestHostIdentity(t)
	idB := newTestHostIdentity(t)
	hostA, _ := registerHost(t, env, idA, "")
	defer func() { _ = hostA.Close() }()
	hostB, _ := registerHost(t, env, idB, "")
	defer func() { _ = hostB.Close() }()

	cA, aA := pairHostAndClient(t, env, hostA, idA.hostID)
	// Exceed host A's 1000-byte daily quota.
	if err := aA.WriteMessage(websocket.BinaryMessage, bytes.Repeat([]byte("x"), 1200)); err != nil {
		t.Fatalf("write hostA: %v", err)
	}
	_, _, _ = cA.ReadMessage()
	expectCloseCode(t, cA, CloseTooMany)
	expectCloseCode(t, aA, CloseTooMany)

	// New connect to host A is immediately rejected with 4429.
	cA2 := dialWS(t, env.baseWS+"/v2/connect/"+idA.hostID)
	expectCloseCode(t, cA2, CloseTooMany)
	_ = cA2.Close()

	// Host A control socket must remain online (not disconnected).
	if snap := env.srv.StatsSnapshot(30, "", false); snap.Live.OnlineHosts != 2 {
		t.Fatalf("expected both host control sockets to remain online, got onlineHosts=%d", snap.Live.OnlineHosts)
	}

	// Host B is completely unaffected and can pair and transfer data.
	cB, aB := pairHostAndClient(t, env, hostB, idB.hostID)
	defer func() { _ = cB.Close(); _ = aB.Close() }()
	msgB := []byte("hello-host-b")
	if err := aB.WriteMessage(websocket.BinaryMessage, msgB); err != nil {
		t.Fatalf("write hostB: %v", err)
	}
	_, gotB, err := cB.ReadMessage()
	if err != nil || !bytes.Equal(gotB, msgB) {
		t.Fatalf("expected hostB traffic unaffected, got %q err=%v", string(gotB), err)
	}

	// Verify stats.json remains strictly free of hostIds.
	if err := env.srv.SaveStats(); err != nil {
		t.Fatalf("SaveStats: %v", err)
	}
	raw, err := os.ReadFile(filepath.Join(dataDir, "stats.json"))
	if err != nil {
		t.Fatalf("read stats.json: %v", err)
	}
	if strings.Contains(string(raw), idA.hostID) || strings.Contains(string(raw), idB.hostID) {
		t.Fatalf("privacy violation: hostId appeared in stats.json")
	}
}

func TestPerHostRateLimiting(t *testing.T) {
	// 40 KB/s rate -> burst is 10 KB (250ms); sending 40 KB (8 x 5 KB frames) should pace ~750ms.
	env := startTestRelay(t, Config{
		Open:            true,
		RateBytesPerSec: 40_000,
	})

	id := newTestHostIdentity(t)
	hostCtrl, _ := registerHost(t, env, id, "")
	defer func() { _ = hostCtrl.Close() }()

	clientConn, acceptConn := pairHostAndClient(t, env, hostCtrl, id.hostID)
	defer func() { _ = clientConn.Close(); _ = acceptConn.Close() }()

	frame := bytes.Repeat([]byte("R"), 5000)
	start := time.Now()
	const frames = 8

	errCh := make(chan error, 1)
	go func() {
		for i := 0; i < frames; i++ {
			if err := acceptConn.WriteMessage(websocket.BinaryMessage, frame); err != nil {
				errCh <- err
				return
			}
		}
		errCh <- nil
	}()

	for i := 0; i < frames; i++ {
		_ = clientConn.SetReadDeadline(time.Now().Add(5 * time.Second))
		_, data, err := clientConn.ReadMessage()
		if err != nil || len(data) != len(frame) {
			t.Fatalf("read frame %d: len=%d err=%v", i, len(data), err)
		}
	}
	if err := <-errCh; err != nil {
		t.Fatalf("write frames: %v", err)
	}

	elapsed := time.Since(start)
	// 40 KB total minus 10 KB initial burst = 30 KB paced at 40 KB/s => ~750ms.
	if elapsed < 500*time.Millisecond {
		t.Fatalf("expected rate limiting to pace 40KB at 40KB/s (>=500ms), elapsed=%v", elapsed)
	}

	snap := env.srv.StatsSnapshot(30, "", false)
	if snap.Totals.RateLimitedCount == 0 {
		t.Fatalf("expected rateLimitedCount > 0 after paced transfer")
	}
}
