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

func TestBillingCycleBoundsAndRollover(t *testing.T) {
	cases := []struct {
		now        time.Time
		billingDay int
		wantStart  string
		wantEnd    string
	}{
		{time.Date(2026, 12, 11, 10, 0, 0, 0, time.UTC), 1, "2026-12-01", "2026-12-31"},
		{time.Date(2026, 12, 11, 10, 0, 0, 0, time.UTC), 15, "2026-11-15", "2026-12-14"},
		{time.Date(2026, 12, 15, 0, 0, 0, 0, time.UTC), 15, "2026-12-15", "2027-01-14"},
		{time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC), 15, "2026-12-15", "2027-01-14"},
		{time.Date(2026, 1, 10, 8, 0, 0, 0, time.UTC), 15, "2025-12-15", "2026-01-14"},
		{time.Date(2026, 2, 28, 23, 59, 0, 0, time.UTC), 28, "2026-02-28", "2026-03-27"},
	}
	for _, tc := range cases {
		gotStart, gotEnd := BillingCycleBounds(tc.now, tc.billingDay)
		if gotStart != tc.wantStart || gotEnd != tc.wantEnd {
			t.Fatalf("BillingCycleBounds(%s, %d) = (%s, %s), want (%s, %s)",
				tc.now.Format("2006-01-02"), tc.billingDay, gotStart, gotEnd, tc.wantStart, tc.wantEnd)
		}
	}

	// Verify cross-month cycle accumulation, restart persistence, and automatic cycle rollover.
	dataDir := t.TempDir()
	var clockMu sync.Mutex
	curTime := time.Date(2026, 11, 20, 12, 0, 0, 0, time.UTC)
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

	l1, err := NewStatsLedger(dataDir, false, nowFn)
	if err != nil {
		t.Fatalf("NewStatsLedger: %v", err)
	}
	l1.SetBillingDay(15)
	l1.RecordRelayBytes("h1", 600, 400, false) // 1000 bytes on 2026-11-20

	// Advance into December before billing day 15 -> still same billing cycle (2026-11-15..2026-12-14).
	setTime(time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC))
	l1.RecordRelayBytes("h1", 300, 200, false) // +500 bytes = 1500 bytes in cycle
	if err := l1.Save(); err != nil {
		t.Fatalf("Save: %v", err)
	}

	// Reload on 2026-12-12: billing cycle total across Nov+Dec must be preserved.
	setTime(time.Date(2026, 12, 12, 9, 0, 0, 0, time.UTC))
	l2, err := NewStatsLedger(dataDir, false, nowFn)
	if err != nil {
		t.Fatalf("reload NewStatsLedger: %v", err)
	}
	l2.SetBillingDay(15)
	snap := l2.Snapshot(SnapshotOptions{
		Days:   30,
		Policy: PolicySnapshot{MonthlyQuotaBytes: 2000, BillingDay: 15},
	})
	if snap.CurrentMonth.CycleStart != "2026-11-15" || snap.CurrentMonth.CycleEnd != "2026-12-14" || snap.CurrentMonth.BillingDay != 15 {
		t.Fatalf("unexpected cycle metadata: %+v", snap.CurrentMonth)
	}
	if snap.CurrentMonth.Bytes != 1500 || snap.CurrentMonth.Upload != 900 || snap.CurrentMonth.Download != 600 {
		t.Fatalf("expected cross-month cycle total 1500 (900/600), got %+v", snap.CurrentMonth)
	}

	// Advance to billing day 2026-12-15 -> new billing cycle resets currentMonth bytes to 0.
	setTime(time.Date(2026, 12, 15, 0, 1, 0, 0, time.UTC))
	snapNext := l2.Snapshot(SnapshotOptions{
		Days:   30,
		Policy: PolicySnapshot{MonthlyQuotaBytes: 2000, BillingDay: 15},
	})
	if snapNext.CurrentMonth.CycleStart != "2026-12-15" || snapNext.CurrentMonth.CycleEnd != "2027-01-14" {
		t.Fatalf("unexpected rolled cycle bounds: %+v", snapNext.CurrentMonth)
	}
	if snapNext.CurrentMonth.Bytes != 0 {
		t.Fatalf("expected new billing cycle bytes=0, got %d", snapNext.CurrentMonth.Bytes)
	}
	if snapNext.Totals.Bytes != 1500 {
		t.Fatalf("expected lifetime totals preserved at 1500, got %d", snapNext.Totals.Bytes)
	}
}

func TestSoftDrainAt90PercentAndRecovery(t *testing.T) {
	dataDir := t.TempDir()
	var clockMu sync.Mutex
	curTime := time.Date(2026, 12, 11, 12, 0, 0, 0, time.UTC)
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

	env := startTestRelay(t, Config{
		Open:              true,
		DataDir:           dataDir,
		MonthlyQuotaBytes: 1000, // 90% soft-drain at 900 bytes, hard cap at 1000 bytes
		BillingDay:        15,
		StatusPath:        "/node-status",
		Now:               nowFn,
	})

	id := newTestHostIdentity(t)
	hostCtrl, _ := registerHost(t, env, id, "")
	defer func() { _ = hostCtrl.Close() }()

	clientConn, acceptConn := pairHostAndClient(t, env, hostCtrl, id.hostID)

	// Send 800 bytes (< 90%) -> normal state.
	if err := acceptConn.WriteMessage(websocket.BinaryMessage, bytes.Repeat([]byte("A"), 800)); err != nil {
		t.Fatalf("write 800B: %v", err)
	}
	if mt, got, err := clientConn.ReadMessage(); err != nil || mt != websocket.BinaryMessage || len(got) != 800 {
		t.Fatalf("read 800B: mt=%d len=%d err=%v", mt, len(got), err)
	}

	readInfo := func() InfoResponse {
		t.Helper()
		resp, err := http.Get(env.baseHTTP + "/v2/info")
		if err != nil {
			t.Fatalf("GET /v2/info: %v", err)
		}
		defer func() { _ = resp.Body.Close() }()
		var info InfoResponse
		if err := json.NewDecoder(resp.Body).Decode(&info); err != nil {
			t.Fatalf("decode /v2/info: %v", err)
		}
		return info
	}

	if info := readInfo(); info.QuotaDraining || info.QuotaExceeded {
		t.Fatalf("expected normal state at 80%%, got %+v", info)
	}

	// Send 120 bytes -> total 920 bytes (92% >= 90%) -> enters soft-drain!
	if err := acceptConn.WriteMessage(websocket.BinaryMessage, bytes.Repeat([]byte("B"), 120)); err != nil {
		t.Fatalf("write 120B: %v", err)
	}
	if mt, got, err := clientConn.ReadMessage(); err != nil || mt != websocket.BinaryMessage || len(got) != 120 {
		t.Fatalf("read 120B: mt=%d len=%d err=%v", mt, len(got), err)
	}

	// Host control receives non-disconnecting quota_warning once; active data tunnel receives no spurious text frame.
	expectSoftDrainMsg := func(label string, c *websocket.Conn) {
		t.Helper()
		_ = c.SetReadDeadline(time.Now().Add(2 * time.Second))
		mt, raw, err := c.ReadMessage()
		_ = c.SetReadDeadline(time.Time{})
		if err != nil || mt != websocket.TextMessage {
			t.Fatalf("%s expected text quota_warning frame, got mt=%d err=%v", label, mt, err)
		}
		var qm QuotaWarningMessage
		if err := json.Unmarshal(raw, &qm); err != nil {
			t.Fatalf("%s decode quota_warning: %v (%s)", label, err, string(raw))
		}
		if qm.Type != "quota_warning" || qm.RetryAfterMs != SoftDrainRetryAfterMs || qm.Reason != "monthly_quota_draining" {
			t.Fatalf("%s unexpected quota_warning message: %+v", label, qm)
		}
	}
	expectSoftDrainMsg("hostCtrl", hostCtrl)

	// /v2/info & StatsSnapshot reflect soft-drain.
	if info := readInfo(); !info.QuotaDraining || info.QuotaExceeded {
		t.Fatalf("expected quotaDraining=true quotaExceeded=false, got %+v", info)
	}
	snap := env.srv.StatsSnapshot(30, "", false)
	if !snap.Live.QuotaDraining || snap.Live.QuotaExceeded || !snap.CurrentMonth.Draining || snap.CurrentMonth.Exceeded || snap.CurrentMonth.SoftThresholdPct != 90 {
		t.Fatalf("unexpected soft-drain snapshot: live=%+v month=%+v", snap.Live, snap.CurrentMonth)
	}

	// Status page shows billing cycle window and soft-drain badge.
	statusResp, err := http.Get(env.baseHTTP + "/node-status")
	if err != nil {
		t.Fatalf("GET /node-status: %v", err)
	}
	statusBody, _ := io.ReadAll(statusResp.Body)
	_ = statusResp.Body.Close()
	if !strings.Contains(string(statusBody), "2026-11-15") || !strings.Contains(string(statusBody), "Soft-Drain") {
		t.Fatalf("expected billing cycle and Soft-Drain badge on status page")
	}

	// New /v2/connect/* is rejected with 4429 monthly_quota_draining while active tunnel stays alive!
	rejected := dialWS(t, env.baseWS+"/v2/connect/"+id.hostID)
	expectCloseCode(t, rejected, CloseTooMany)
	_ = rejected.Close()

	// Active tunnel can still forward binary frames up to 100% hard cap without duplicate drain broadcast.
	if err := acceptConn.WriteMessage(websocket.BinaryMessage, bytes.Repeat([]byte("C"), 40)); err != nil {
		t.Fatalf("write 40B during soft-drain: %v", err)
	}
	if mt, got, err := clientConn.ReadMessage(); err != nil || mt != websocket.BinaryMessage || len(got) != 40 {
		t.Fatalf("expected active tunnel to continue forwarding during soft-drain: mt=%d len=%d err=%v", mt, len(got), err)
	}

	// Raising monthly quota via PolicyManager recovers from soft-drain immediately.
	raised := int64(5000)
	if _, err := env.srv.policy.UpdateLimits(nil, nil, &raised, nil); err != nil {
		t.Fatalf("raise quota: %v", err)
	}
	env.srv.EnforceActiveQuotas()
	if info := readInfo(); info.QuotaDraining || info.QuotaExceeded {
		t.Fatalf("expected recovery after raising quota, got %+v", info)
	}
	c2, a2 := pairHostAndClient(t, env, hostCtrl, id.hostID)
	_ = c2.Close()
	_ = a2.Close()

	// Lower quota back to 1000 (960B used -> draining again), then push past 1000B hard cap.
	orig := int64(1000)
	if _, err := env.srv.policy.UpdateLimits(nil, nil, &orig, nil); err != nil {
		t.Fatalf("lower quota: %v", err)
	}
	env.srv.EnforceActiveQuotas()
	expectSoftDrainMsg("hostCtrl-reenter", hostCtrl)

	if err := acceptConn.WriteMessage(websocket.BinaryMessage, bytes.Repeat([]byte("D"), 60)); err != nil {
		t.Fatalf("write 60B to hit 100%% cap: %v", err)
	}
	if mt, got, err := clientConn.ReadMessage(); err != nil || mt != websocket.BinaryMessage || len(got) != 60 {
		t.Fatalf("expected final boundary binary frame without stray text frame: mt=%d len=%d err=%v", mt, len(got), err)
	}
	expectCloseCode(t, clientConn, CloseTooMany)
	expectCloseCode(t, acceptConn, CloseTooMany)
	if info := readInfo(); !info.QuotaExceeded || info.QuotaDraining {
		t.Fatalf("expected quotaExceeded=true quotaDraining=false at 100%%, got %+v", info)
	}

	// Advancing clock into next billing cycle (2026-12-15) automatically recovers!
	setTime(time.Date(2026, 12, 15, 0, 5, 0, 0, time.UTC))
	if info := readInfo(); info.QuotaExceeded || info.QuotaDraining {
		t.Fatalf("expected automatic recovery on new billing cycle, got %+v", info)
	}
	c3, a3 := pairHostAndClient(t, env, hostCtrl, id.hostID)
	_ = c3.Close()
	_ = a3.Close()
}

func TestRateLimitPacingPreservesHeartbeat(t *testing.T) {
	env := startTestRelay(t, Config{
		Open:              true,
		RateBytesPerSec:   1024, // 256B burst; 768B frame waits ~500ms (> 3 * 70ms heartbeat budget)
		HeartbeatInterval: 70 * time.Millisecond,
	})

	id := newTestHostIdentity(t)
	hostCtrl, _ := registerHost(t, env, id, "")
	defer func() { _ = hostCtrl.Close() }()

	clientConn, acceptConn := pairHostAndClient(t, env, hostCtrl, id.hostID)
	defer func() { _ = clientConn.Close() }()
	defer func() { _ = acceptConn.Close() }()

	// Drain burst and send a paced frame whose wait exceeds (MaxMissedPongs+1)*HeartbeatInterval.
	payload := bytes.Repeat([]byte("P"), 768)
	if err := acceptConn.WriteMessage(websocket.BinaryMessage, payload); err != nil {
		t.Fatalf("write paced frame: %v", err)
	}
	_ = clientConn.SetReadDeadline(time.Now().Add(3 * time.Second))
	mt, got, err := clientConn.ReadMessage()
	_ = clientConn.SetReadDeadline(time.Time{})
	if err != nil || mt != websocket.BinaryMessage || len(got) != len(payload) {
		t.Fatalf("paced transfer should not fail heartbeat timeout: mt=%d len=%d err=%v", mt, len(got), err)
	}

	// Tunnel must remain healthy for subsequent traffic after pacing finishes.
	followUp := []byte("after-pacing")
	if err := clientConn.WriteMessage(websocket.BinaryMessage, followUp); err != nil {
		t.Fatalf("write followUp: %v", err)
	}
	_ = acceptConn.SetReadDeadline(time.Now().Add(2 * time.Second))
	mt, got, err = acceptConn.ReadMessage()
	_ = acceptConn.SetReadDeadline(time.Time{})
	if err != nil || mt != websocket.BinaryMessage || !bytes.Equal(got, followUp) {
		t.Fatalf("expected healthy tunnel after pacing, got mt=%d len=%d err=%v", mt, len(got), err)
	}
}

func TestLedgerConnCountSyncedOnDisconnectAcrossMidnight(t *testing.T) {
	var clockMu sync.Mutex
	curTime := time.Date(2026, 12, 11, 23, 55, 0, 0, time.UTC)
	nowFn := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return curTime
	}

	env := startTestRelay(t, Config{
		Open: true,
		Now:  nowFn,
	})

	id := newTestHostIdentity(t)
	hostCtrl, _ := registerHost(t, env, id, "")
	_ = hostCtrl.Close()

	deadline := time.Now().Add(2 * time.Second)
	for env.srv.ActiveConns() != 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if env.srv.ActiveConns() != 0 {
		t.Fatalf("expected 0 activeConns after close, got %d", env.srv.ActiveConns())
	}

	// Advance into next UTC day with zero active connections.
	clockMu.Lock()
	curTime = time.Date(2026, 12, 12, 0, 5, 0, 0, time.UTC)
	clockMu.Unlock()

	snap := env.srv.StatsSnapshot(7, "", false)
	var day2Peak int64 = -1
	for _, d := range snap.Daily {
		if d.Day == "2026-12-12" {
			day2Peak = d.PeakConns
		}
	}
	if day2Peak != 0 {
		t.Fatalf("expected idle day 2026-12-12 peakConns == 0, got %d", day2Peak)
	}
}

func TestPolicyPersistFailureDoesNotMutateMemory(t *testing.T) {
	dir := t.TempDir()
	pm, err := NewPolicyManager(dir, 1000, 2000, 3000, 5, time.Now)
	if err != nil {
		t.Fatalf("NewPolicyManager: %v", err)
	}
	if _, err := pm.DisableHost("host-existing", "initial"); err != nil {
		t.Fatalf("seed DisableHost: %v", err)
	}

	// Replace admin-policy.json with a directory so subsequent atomic writes fail.
	policyPath := filepath.Join(dir, "admin-policy.json")
	if err := os.Remove(policyPath); err != nil {
		t.Fatalf("remove seeded policy: %v", err)
	}
	if err := os.Mkdir(policyPath, 0o700); err != nil {
		t.Fatalf("mkdir blocker: %v", err)
	}

	newRate := int64(500)
	newDay := 15
	if _, err := pm.UpdateLimits(&newRate, nil, nil, &newDay); err == nil {
		t.Fatalf("expected UpdateLimits persistence error")
	}
	if pm.RateBytesPerSec() != 1000 || pm.BillingDay() != 5 {
		t.Fatalf("memory mutated after failed UpdateLimits: rate=%d billingDay=%d", pm.RateBytesPerSec(), pm.BillingDay())
	}

	if _, err := pm.DisableHost("host-a", "abuse"); err == nil {
		t.Fatalf("expected DisableHost persistence error")
	}
	if pm.IsHostDisabled("host-a") {
		t.Fatalf("memory mutated after failed DisableHost")
	}

	if err := pm.EnableHost("host-existing"); err == nil {
		t.Fatalf("expected EnableHost persistence error")
	}
	if !pm.IsHostDisabled("host-existing") {
		t.Fatalf("memory mutated after failed EnableHost")
	}
}

func TestWaitRateRefundsTokensOnCancel(t *testing.T) {
	pm, err := NewPolicyManager("", 1024, 0, 0, 1, time.Now)
	if err != nil {
		t.Fatalf("NewPolicyManager: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel()
	if _, err := pm.WaitRate(ctx, "host-refund", 64*1024); err == nil {
		t.Fatalf("expected context deadline exceeded for 64KiB under 1KiB/s")
	}

	// Subsequent small frame must proceed immediately without waiting ~64 seconds.
	start := time.Now()
	fastCtx, fastCancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
	defer fastCancel()
	if _, err := pm.WaitRate(fastCtx, "host-refund", 128); err != nil {
		t.Fatalf("expected immediate pass after cancelled reservation refund: %v", err)
	}
	if elapsed := time.Since(start); elapsed > 200*time.Millisecond {
		t.Fatalf("expected refunded bucket to pass fast, took %v", elapsed)
	}
}

func TestStandbyHostExitCancelsBlockedClientWaitRate(t *testing.T) {
	env := startTestRelay(t, Config{
		Open:            true,
		RateBytesPerSec: 1024, // 64KiB client frame would otherwise wait ~64s
	})

	id := newTestHostIdentity(t)
	hostCtrl, _ := registerHost(t, env, id, "")
	defer func() { _ = hostCtrl.Close() }()

	standbyConn := openStandbySocket(t, env, id)
	clientConn := dialWS(t, env.baseWS+"/v2/connect/"+id.hostID)
	defer func() { _ = clientConn.Close() }()

	// Wait for paired on both sides.
	readPaired := func(c *websocket.Conn) {
		t.Helper()
		_ = c.SetReadDeadline(time.Now().Add(2 * time.Second))
		mt, raw, err := c.ReadMessage()
		_ = c.SetReadDeadline(time.Time{})
		if err != nil || mt != websocket.TextMessage || !strings.Contains(string(raw), `"paired"`) {
			t.Fatalf("expected paired frame, got mt=%d raw=%q err=%v", mt, string(raw), err)
		}
	}
	readPaired(standbyConn)
	readPaired(clientConn)

	// Client sends a large frame so relayStandbyPair's client pump blocks in WaitRate for ~64s.
	if err := clientConn.WriteMessage(websocket.BinaryMessage, bytes.Repeat([]byte("R"), 64*1024)); err != nil {
		t.Fatalf("write 64KiB: %v", err)
	}
	time.Sleep(40 * time.Millisecond)

	// Host standby disconnects -> pair.ctx must cancel immediately and release connections promptly.
	start := time.Now()
	_ = standbyConn.Close()

	deadline := time.Now().Add(2 * time.Second)
	for env.srv.liveStats().ActivePairs != 0 && time.Now().Before(deadline) {
		time.Sleep(15 * time.Millisecond)
	}
	if env.srv.liveStats().ActivePairs != 0 {
		t.Fatalf("expected standby pair cleanup after host exit, still %d active pairs after %v", env.srv.liveStats().ActivePairs, time.Since(start))
	}
}

func TestAtomicQuotaReservationAndMonthlyClosesAllTunnels(t *testing.T) {
	// Unit test atomic reservation: at most one boundary-crossing frame is admitted.
	ledger, err := NewStatsLedger("", false, time.Now)
	if err != nil {
		t.Fatalf("NewStatsLedger: %v", err)
	}
	ledger.RecordRelayBytes("h1", 800, 0, true)

	res1, reason1 := ledger.ReserveRelayQuota("h1", 250, 1000, 0)
	if reason1 != "" || !res1.active {
		t.Fatalf("expected first boundary frame reservation to succeed, got reason=%q", reason1)
	}
	_, reason2 := ledger.ReserveRelayQuota("h1", 200, 1000, 0)
	if reason2 != "monthly_quota_exceeded" {
		t.Fatalf("expected second concurrent frame to be rejected, got %q", reason2)
	}
	// Releasing res1 (e.g. peer write failure) frees capacity cleanly without billing bytes.
	ledger.ReleaseRelayQuota(res1)
	if ledger.CurrentMonthBytes() != 800 {
		t.Fatalf("expected released reservation not to bill bytes, got %d", ledger.CurrentMonthBytes())
	}
	res3, reason3 := ledger.ReserveRelayQuota("h1", 200, 1000, 0)
	if reason3 != "" {
		t.Fatalf("expected reservation to succeed after release, got %q", reason3)
	}
	ledger.CommitRelayQuota(res3, 200, 0)

	// Integration test: crossing monthly hard cap on tunnel A closes idle tunnel B with 4429 too.
	env := startTestRelay(t, Config{
		Open:              true,
		MonthlyQuotaBytes: 1000,
	})
	id1 := newTestHostIdentity(t)
	ctrl1, _ := registerHost(t, env, id1, "")
	defer func() { _ = ctrl1.Close() }()
	c1, a1 := pairHostAndClient(t, env, ctrl1, id1.hostID)
	defer func() { _ = c1.Close(); _ = a1.Close() }()

	id2 := newTestHostIdentity(t)
	ctrl2, _ := registerHost(t, env, id2, "")
	defer func() { _ = ctrl2.Close() }()
	c2, a2 := pairHostAndClient(t, env, ctrl2, id2.hostID)
	defer func() { _ = c2.Close(); _ = a2.Close() }()

	if err := a1.WriteMessage(websocket.BinaryMessage, bytes.Repeat([]byte("M"), 1100)); err != nil {
		t.Fatalf("write 1100B on tunnel 1: %v", err)
	}
	_, _, _ = c1.ReadMessage()
	expectCloseCode(t, c1, CloseTooMany)
	expectCloseCode(t, a1, CloseTooMany)
	expectCloseCode(t, c2, CloseTooMany)
	expectCloseCode(t, a2, CloseTooMany)
}

func TestStatsSaveFailurePreservesHostsDirtyAndDrainReturnsError(t *testing.T) {
	dir := t.TempDir()
	ledger, err := NewStatsLedger(dir, true, time.Now)
	if err != nil {
		t.Fatalf("NewStatsLedger: %v", err)
	}
	ledger.RecordRelayBytes("host-z", 512, 0, true)

	// Block stats.json with a directory so node save fails before host-stats.json is written.
	statsPath := filepath.Join(dir, "stats.json")
	if err := os.Mkdir(statsPath, 0o700); err != nil {
		t.Fatalf("mkdir stats.json blocker: %v", err)
	}
	if err := ledger.Save(); err == nil {
		t.Fatalf("expected Save to fail when stats.json is a directory")
	}

	// Remove blocker and retry Save with no new host mutations -> both files must now be written.
	if err := os.Remove(statsPath); err != nil {
		t.Fatalf("remove blocker: %v", err)
	}
	if err := ledger.Save(); err != nil {
		t.Fatalf("expected retry Save to succeed: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, "host-stats.json")); err != nil {
		t.Fatalf("expected host-stats.json to be persisted after retry: %v", err)
	}

	// Drain must return final stats save error and log to ErrorWriter.
	dir2 := t.TempDir()
	var errBuf bytes.Buffer
	srv, err := NewServer(Config{
		Open:        true,
		DataDir:     dir2,
		ErrorWriter: &errBuf,
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	srv.stats.RecordRelayBytes("host-d", 100, 0, false)
	if err := os.Mkdir(filepath.Join(dir2, "stats.json"), 0o700); err != nil {
		t.Fatalf("mkdir stats.json blocker2: %v", err)
	}
	if err := srv.Drain(context.Background()); err == nil {
		t.Fatalf("expected Drain to return error when final stats save fails")
	}
	if !strings.Contains(errBuf.String(), "final stats save failed") {
		t.Fatalf("expected operational error log on ErrorWriter, got %q", errBuf.String())
	}
}

func TestValidateAdminListenLoopbackOnly(t *testing.T) {
	for _, good := range []string{"", "127.0.0.1:8444", "[::1]:8444", "localhost:8444", "127.0.0.2:0"} {
		if err := ValidateAdminListen(good); err != nil {
			t.Fatalf("expected loopback %q to pass, got %v", good, err)
		}
	}
	for _, bad := range []string{":8444", "0.0.0.0:8444", "[::]:8444", "192.168.1.10:8444", "relay.example.com:8444", "not-a-hostport"} {
		if err := ValidateAdminListen(bad); err == nil {
			t.Fatalf("expected non-loopback %q to fail", bad)
		}
	}
}
