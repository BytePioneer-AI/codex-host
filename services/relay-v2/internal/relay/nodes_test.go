package relay

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func TestNodesEndpointEmptyByDefault(t *testing.T) {
	srv, err := NewServer(Config{Open: true})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	ts := httptest.NewServer(srv)
	defer ts.Close()

	resp, err := http.Get(ts.URL + "/v2/nodes.json")
	if err != nil {
		t.Fatalf("GET /v2/nodes.json: %v", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200, got %d", resp.StatusCode)
	}
	if resp.Header.Get("Access-Control-Allow-Origin") != "*" {
		t.Fatalf("expected CORS header, got %q", resp.Header.Get("Access-Control-Allow-Origin"))
	}
	etag := resp.Header.Get("ETag")
	if etag == "" {
		t.Fatalf("expected non-empty ETag")
	}

	var doc NodesDocument
	if err := json.NewDecoder(resp.Body).Decode(&doc); err != nil {
		t.Fatalf("decode nodes.json: %v", err)
	}
	if doc.Version != NodesCatalogVersion || len(doc.Nodes) != 0 {
		t.Fatalf("unexpected default doc: %+v", doc)
	}

	// Verify If-None-Match returns 304.
	req, _ := http.NewRequest(http.MethodGet, ts.URL+"/v2/nodes.json", nil)
	req.Header.Set("If-None-Match", etag)
	resp304, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("GET conditional: %v", err)
	}
	resp304.Body.Close()
	if resp304.StatusCode != http.StatusNotModified {
		t.Fatalf("expected 304, got %d", resp304.StatusCode)
	}
}

func TestNodesFileHotReloadAndErrorResilience(t *testing.T) {
	dir := t.TempDir()
	nodesPath := filepath.Join(dir, "nodes.json")

	initial := `{
		"version": 1,
		"updated": "2026-12-13T00:00:00Z",
		"nodes": [
			{ "id": "us-la-1", "url": "https://ws.chost.dev/", "region": "us-west", "label": "US West" },
			{ "id": "hk-1", "url": "https://hk-1.n.chost.dev", "region": "hk", "label": "Hong Kong", "tier": "official", "weight": 80 },
			{ "id": "sg-down", "url": "https://sg-1.n.chost.dev", "region": "sg", "healthy": false }
		]
	}`
	if err := os.WriteFile(nodesPath, []byte(initial), 0o600); err != nil {
		t.Fatalf("write nodes.json: %v", err)
	}

	var mu sync.Mutex
	now := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)
	clock := func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		return now
	}
	var errBuf bytes.Buffer
	srv, err := NewServer(Config{
		Open:        true,
		NodesFile:   nodesPath,
		Now:         clock,
		ErrorWriter: &errBuf,
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	ts := httptest.NewServer(srv)
	defer ts.Close()

	// Check /v2/nodes.json normalization & /v2/info regions.
	resp, err := http.Get(ts.URL + "/v2/nodes.json")
	if err != nil {
		t.Fatalf("GET /v2/nodes.json: %v", err)
	}
	var doc NodesDocument
	if err := json.NewDecoder(resp.Body).Decode(&doc); err != nil {
		t.Fatalf("decode nodes.json: %v", err)
	}
	resp.Body.Close()
	if len(doc.Nodes) != 3 {
		t.Fatalf("expected 3 nodes, got %d", len(doc.Nodes))
	}
	if doc.Nodes[0].URL != "https://ws.chost.dev" || doc.Nodes[0].Tier != "official" || doc.Nodes[0].Weight != DefaultNodeWeight || !doc.Nodes[0].Healthy {
		t.Fatalf("unexpected normalized node[0]: %+v", doc.Nodes[0])
	}
	if doc.Nodes[1].Tier != "official" || doc.Nodes[1].Weight != 80 {
		t.Fatalf("unexpected node[1]: %+v", doc.Nodes[1])
	}
	if doc.Nodes[2].Healthy {
		t.Fatalf("expected node[2] healthy=false")
	}

	infoResp, err := http.Get(ts.URL + "/v2/info")
	if err != nil {
		t.Fatalf("GET /v2/info: %v", err)
	}
	var info InfoResponse
	if err := json.NewDecoder(infoResp.Body).Decode(&info); err != nil {
		t.Fatalf("decode /v2/info: %v", err)
	}
	infoResp.Body.Close()
	if len(info.Regions) != 2 || info.Regions[0] != "us-west" || info.Regions[1] != "hk" {
		t.Fatalf("expected healthy regions [us-west hk], got %v", info.Regions)
	}

	// Corrupt file temporarily -> must retain last valid snapshot and log operational error.
	if err := os.WriteFile(nodesPath, []byte("{broken json"), 0o600); err != nil {
		t.Fatalf("write corrupt file: %v", err)
	}
	futureTime := time.Now().Add(5 * time.Second)
	_ = os.Chtimes(nodesPath, futureTime, futureTime)
	mu.Lock()
	now = now.Add(5 * time.Second)
	mu.Unlock()

	resp2, err := http.Get(ts.URL + "/v2/nodes.json")
	if err != nil {
		t.Fatalf("GET after corrupt: %v", err)
	}
	var doc2 NodesDocument
	_ = json.NewDecoder(resp2.Body).Decode(&doc2)
	resp2.Body.Close()
	if len(doc2.Nodes) != 3 {
		t.Fatalf("expected last valid snapshot of 3 nodes, got %d", len(doc2.Nodes))
	}
	if errBuf.Len() == 0 {
		t.Fatalf("expected reload error logged to ErrorWriter")
	}

	// Replace with valid updated catalog -> hot reloads automatically.
	updated := `[{"id":"jp-1","url":"https://jp-1.n.chost.dev","region":"jp","label":"Tokyo"}]`
	if err := os.WriteFile(nodesPath, []byte(updated), 0o600); err != nil {
		t.Fatalf("write updated file: %v", err)
	}
	futureTime2 := futureTime.Add(5 * time.Second)
	_ = os.Chtimes(nodesPath, futureTime2, futureTime2)
	mu.Lock()
	now = now.Add(5 * time.Second)
	mu.Unlock()

	resp3, err := http.Get(ts.URL + "/v2/nodes.json")
	if err != nil {
		t.Fatalf("GET after valid update: %v", err)
	}
	var doc3 NodesDocument
	_ = json.NewDecoder(resp3.Body).Decode(&doc3)
	resp3.Body.Close()
	if len(doc3.Nodes) != 1 || doc3.Nodes[0].ID != "jp-1" || doc3.Nodes[0].Region != "jp" {
		t.Fatalf("expected hot-reloaded jp-1, got %+v", doc3)
	}
}

func TestParseNodesDocumentRejectsInvalid(t *testing.T) {
	cases := []struct {
		name string
		raw  string
	}{
		{"duplicate id", `[{"id":"a","url":"https://a.example.com"},{"id":"a","url":"https://b.example.com"}]`},
		{"bad id", `[{"id":"bad id!","url":"https://a.example.com"}]`},
		{"bad scheme ws", `[{"id":"a","url":"ws://a.example.com"}]`},
		{"plaintext http", `[{"id":"a","url":"http://a.example.com"}]`},
		{"bad tier", `[{"id":"a","url":"https://a.example.com","tier":"partner"}]`},
		{"community tier rejected", `[{"id":"a","url":"https://a.example.com","tier":"community"}]`},
		{"credentials in url", `[{"id":"a","url":"https://u:p@a.example.com"}]`},
		{"missing hostname", `[{"id":"a","url":"https://:8443"}]`},
		{"invalid port", `[{"id":"a","url":"https://203.0.113.10:70000"}]`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := ParseNodesDocument([]byte(tc.raw)); err == nil {
				t.Fatalf("expected error for %s", tc.name)
			}
		})
	}
}

func TestParseNodesDocumentAcceptsBareIPHTTPSURLs(t *testing.T) {
	raw := `{
		"version": 1,
		"nodes": [
			{ "id": "ip4-default", "url": "https://203.0.113.10/", "region": "ap-east" },
			{ "id": "ip4-port", "url": "https://198.51.100.42:8443/", "region": "us-west" },
			{ "id": "ip6-port", "url": "https://[2001:db8::1]:8443/", "region": "eu-west" },
			{ "id": "domain-upper", "url": "HTTPS://HK-1.N.CHOST.DEV:443/", "region": "hk" }
		]
	}`
	doc, err := ParseNodesDocument([]byte(raw))
	if err != nil {
		t.Fatalf("ParseNodesDocument bare IP URLs: %v", err)
	}
	if len(doc.Nodes) != 4 {
		t.Fatalf("expected 4 nodes, got %d", len(doc.Nodes))
	}
	wantURLs := []string{
		"https://203.0.113.10",
		"https://198.51.100.42:8443",
		"https://[2001:db8::1]:8443",
		"https://hk-1.n.chost.dev:443",
	}
	for i, want := range wantURLs {
		if doc.Nodes[i].URL != want {
			t.Fatalf("node[%d].URL = %q, want %q", i, doc.Nodes[i].URL, want)
		}
	}
}

func TestParseNodesDocumentPinnedNodesValidationAndCompatibility(t *testing.T) {
	validPin := "AbCdEf0123456789_-abcdefghijklmnopqrstuvwxyz"[:43]
	validPin2 := "ZyXwVu9876543210-_ABCDEFGHIJKLMNOPQRSTUVWXYZ"[:43]

	// Legacy document without pinnedNodes omits pinnedNodes in serialized JSON.
	legacyDoc, err := ParseNodesDocument([]byte(`{"version":1,"nodes":[{"id":"us-1","url":"https://ws.chost.dev"}]}`))
	if err != nil {
		t.Fatalf("ParseNodesDocument legacy: %v", err)
	}
	if len(legacyDoc.PinnedNodes) != 0 {
		t.Fatalf("expected no pinnedNodes for legacy catalog, got %+v", legacyDoc.PinnedNodes)
	}
	legacyJSON, err := json.Marshal(legacyDoc)
	if err != nil {
		t.Fatalf("marshal legacy doc: %v", err)
	}
	if bytes.Contains(legacyJSON, []byte(`"pinnedNodes"`)) {
		t.Fatalf("legacy serialized catalog must omit pinnedNodes, got %s", string(legacyJSON))
	}

	// Valid IPv4 + IPv6 high-port pinnedNodes.
	raw := `{
		"version": 1,
		"updated": "2026-12-23T00:00:00Z",
		"nodes": [
			{ "id": "us-1", "url": "https://ws.chost.dev", "region": "us-west" }
		],
		"pinnedNodes": [
			{
				"id": "CN-SH-1",
				"url": "HTTPS://8.8.8.10:28443/",
				"pin": "` + validPin + `",
				"region": "cn-east",
				"label": "Shanghai",
				"weight": 120
			},
			{
				"id": "cn-v6-1",
				"url": "https://[2606:4700::0001]:18443/",
				"pin": "` + validPin2 + `",
				"region": "cn-north",
				"healthy": false
			}
		]
	}`
	doc, err := ParseNodesDocument([]byte(raw))
	if err != nil {
		t.Fatalf("ParseNodesDocument valid pinnedNodes: %v", err)
	}
	if len(doc.PinnedNodes) != 2 {
		t.Fatalf("expected 2 pinnedNodes, got %d", len(doc.PinnedNodes))
	}
	if doc.PinnedNodes[0].ID != "cn-sh-1" ||
		doc.PinnedNodes[0].URL != "https://8.8.8.10:28443" ||
		doc.PinnedNodes[0].Pin != validPin ||
		doc.PinnedNodes[0].Tier != "official" ||
		doc.PinnedNodes[0].Weight != 120 ||
		!doc.PinnedNodes[0].Healthy {
		t.Fatalf("unexpected pinnedNodes[0]: %+v", doc.PinnedNodes[0])
	}
	if doc.PinnedNodes[1].ID != "cn-v6-1" ||
		doc.PinnedNodes[1].URL != "https://[2606:4700::1]:18443" ||
		doc.PinnedNodes[1].Pin != validPin2 ||
		doc.PinnedNodes[1].Weight != DefaultNodeWeight ||
		doc.PinnedNodes[1].Healthy {
		t.Fatalf("unexpected pinnedNodes[1]: %+v", doc.PinnedNodes[1])
	}

	// Reject pin mixed into public nodes[].
	if _, err := ParseNodesDocument([]byte(`{"version":1,"nodes":[{"id":"us-1","url":"https://ws.chost.dev","pin":"` + validPin + `"}]}`)); err == nil {
		t.Fatalf("expected error when pin is mixed into nodes[]")
	}

	// Reject invalid pinnedNodes entries.
	badCases := []struct {
		name  string
		entry string
	}{
		{"domain instead of ip", `{"id":"p1","url":"https://cn-1.n.chost.dev:8443","pin":"` + validPin + `"}`},
		{"documentation ipv4", `{"id":"p1","url":"https://203.0.113.10:8443","pin":"` + validPin + `"}`},
		{"documentation ipv6", `{"id":"p1","url":"https://[2001:db8::1]:8443","pin":"` + validPin + `"}`},
		{"plaintext http", `{"id":"p1","url":"http://8.8.8.10:8443","pin":"` + validPin + `"}`},
		{"missing explicit port", `{"id":"p1","url":"https://8.8.8.10","pin":"` + validPin + `"}`},
		{"port 443 rejected", `{"id":"p1","url":"https://8.8.8.10:443","pin":"` + validPin + `"}`},
		{"port 80 rejected", `{"id":"p1","url":"https://8.8.8.10:80","pin":"` + validPin + `"}`},
		{"privileged port 1023", `{"id":"p1","url":"https://8.8.8.10:1023","pin":"` + validPin + `"}`},
		{"port overflow", `{"id":"p1","url":"https://8.8.8.10:65536","pin":"` + validPin + `"}`},
		{"credentials in url", `{"id":"p1","url":"https://u:p@8.8.8.10:8443","pin":"` + validPin + `"}`},
		{"query in url", `{"id":"p1","url":"https://8.8.8.10:8443?x=1","pin":"` + validPin + `"}`},
		{"fragment in url", `{"id":"p1","url":"https://8.8.8.10:8443#f","pin":"` + validPin + `"}`},
		{"path in url", `{"id":"p1","url":"https://8.8.8.10:8443/prefix","pin":"` + validPin + `"}`},
		{"rfc1918 10/8", `{"id":"p1","url":"https://10.0.0.1:8443","pin":"` + validPin + `"}`},
		{"rfc1918 172.16/12", `{"id":"p1","url":"https://172.16.5.4:8443","pin":"` + validPin + `"}`},
		{"rfc1918 192.168/16", `{"id":"p1","url":"https://192.168.1.1:8443","pin":"` + validPin + `"}`},
		{"loopback ipv4", `{"id":"p1","url":"https://127.0.0.1:8443","pin":"` + validPin + `"}`},
		{"link-local ipv4", `{"id":"p1","url":"https://169.254.169.254:8443","pin":"` + validPin + `"}`},
		{"cgnat 100.64/10", `{"id":"p1","url":"https://100.64.0.1:8443","pin":"` + validPin + `"}`},
		{"cgnat upper", `{"id":"p1","url":"https://100.127.255.254:8443","pin":"` + validPin + `"}`},
		{"unspecified ipv4", `{"id":"p1","url":"https://0.0.0.0:8443","pin":"` + validPin + `"}`},
		{"this-network 0/8", `{"id":"p1","url":"https://0.1.2.3:8443","pin":"` + validPin + `"}`},
		{"multicast ipv4", `{"id":"p1","url":"https://224.0.0.1:8443","pin":"` + validPin + `"}`},
		{"reserved 240/4", `{"id":"p1","url":"https://240.0.0.1:8443","pin":"` + validPin + `"}`},
		{"broadcast ipv4", `{"id":"p1","url":"https://255.255.255.255:8443","pin":"` + validPin + `"}`},
		{"ipv6 loopback", `{"id":"p1","url":"https://[::1]:8443","pin":"` + validPin + `"}`},
		{"ipv6 unspecified", `{"id":"p1","url":"https://[::]:8443","pin":"` + validPin + `"}`},
		{"ipv6 ula fc00", `{"id":"p1","url":"https://[fc00::1]:8443","pin":"` + validPin + `"}`},
		{"ipv6 ula fd00", `{"id":"p1","url":"https://[fd12:3456::1]:8443","pin":"` + validPin + `"}`},
		{"ipv6 link-local", `{"id":"p1","url":"https://[fe80::1]:8443","pin":"` + validPin + `"}`},
		{"ipv6 multicast", `{"id":"p1","url":"https://[ff02::1]:8443","pin":"` + validPin + `"}`},
		{"ipv6 ipv4-mapped public", `{"id":"p1","url":"https://[::ffff:8.8.8.10]:8443","pin":"` + validPin + `"}`},
		{"ipv6 ipv4-mapped loopback", `{"id":"p1","url":"https://[::ffff:127.0.0.1]:8443","pin":"` + validPin + `"}`},
		{"ipv6 non-global unicast", `{"id":"p1","url":"https://[64:ff9b::1]:8443","pin":"` + validPin + `"}`},
		{"missing pin", `{"id":"p1","url":"https://8.8.8.10:8443"}`},
		{"short pin", `{"id":"p1","url":"https://8.8.8.10:8443","pin":"shortpin"}`},
		{"padded pin", `{"id":"p1","url":"https://8.8.8.10:8443","pin":"` + validPin[:42] + `="}`},
		{"std base64 plus in pin", `{"id":"p1","url":"https://8.8.8.10:8443","pin":"` + validPin[:42] + `+"}`},
		{"bad tier", `{"id":"p1","url":"https://8.8.8.10:8443","pin":"` + validPin + `","tier":"community"}`},
		{"bad id", `{"id":"bad id!","url":"https://8.8.8.10:8443","pin":"` + validPin + `"}`},
		{"duplicate id", `{"id":"p1","url":"https://8.8.8.10:8443","pin":"` + validPin + `"},{"id":"P1","url":"https://1.1.1.20:8443","pin":"` + validPin2 + `"}`},
	}
	for _, tc := range badCases {
		t.Run(tc.name, func(t *testing.T) {
			payload := `{"version":1,"nodes":[],"pinnedNodes":[` + tc.entry + `]}`
			if _, err := ParseNodesDocument([]byte(payload)); err == nil {
				t.Fatalf("expected error for pinnedNodes case %q", tc.name)
			}
		})
	}
}

func TestParseBandwidthRate(t *testing.T) {
	cases := []struct {
		raw  string
		want int64
	}{
		{"0", 0},
		{"", 0},
		{"3Mbps", 375_000},
		{"3mbps", 375_000},
		{"1.5Mbps", 187_500},
		{"800Kbps", 100_000},
		{"3Mb/s", 375_000},
		{"500KB/s", 500_000},
		{"500KiB/s", 512_000},
		{"2MB/s", 2_000_000},
		{"2MBps", 2_000_000},
		{"500KB", 500_000},
		{"12345", 12_345},
	}
	for _, tc := range cases {
		got, err := ParseBandwidthRate(tc.raw)
		if err != nil {
			t.Fatalf("ParseBandwidthRate(%q) error: %v", tc.raw, err)
		}
		if got != tc.want {
			t.Fatalf("ParseBandwidthRate(%q) = %d, want %d", tc.raw, got, tc.want)
		}
	}
	for _, bad := range []string{"-3Mbps", "abc", "500XB/s", "Mbps"} {
		if _, err := ParseBandwidthRate(bad); err == nil {
			t.Fatalf("ParseBandwidthRate(%q) expected error, got nil", bad)
		}
	}
}

func getHealthzJSON(t *testing.T, url string, useAccept bool) HealthzResponse {
	t.Helper()
	req, err := http.NewRequest(http.MethodGet, url, nil)
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	if useAccept {
		req.Header.Set("Accept", "application/json")
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("GET %s: %v", url, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET %s status=%d, want 200", url, resp.StatusCode)
	}
	var out HealthzResponse
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatalf("decode healthz json: %v", err)
	}
	return out
}

func TestHealthzSoftCapacityAndBackwardCompatibility(t *testing.T) {
	var mu sync.Mutex
	now := time.Date(2026, 12, 17, 12, 0, 0, 0, time.UTC)
	clock := func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		return now
	}

	softBw, err := ParseBandwidthRate("3Mbps") // 375,000 B/s
	if err != nil {
		t.Fatalf("ParseBandwidthRate: %v", err)
	}
	srv, err := NewServer(Config{
		Open:              true,
		MaxConns:          10,
		SoftMaxConns:      2,
		SoftBandwidthBps:  softBw,
		MonthlyQuotaBytes: 100_000_000,
		Now:               clock,
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	ts := httptest.NewServer(srv)
	defer ts.Close()

	// Plain GET /healthz remains "ok" for backward compatibility.
	plainResp, err := http.Get(ts.URL + "/healthz")
	if err != nil {
		t.Fatalf("GET /healthz: %v", err)
	}
	var plainBuf bytes.Buffer
	_, _ = plainBuf.ReadFrom(plainResp.Body)
	plainResp.Body.Close()
	if plainResp.StatusCode != http.StatusOK || plainBuf.String() != "ok" {
		t.Fatalf("plain /healthz = (%d, %q), want (200, \"ok\")", plainResp.StatusCode, plainBuf.String())
	}

	// Empty server with Accept: application/json reports accepting=true, load=0, capacity=2.
	h0 := getHealthzJSON(t, ts.URL+"/healthz", true)
	if !h0.OK || !h0.Accepting || h0.Load != 0 || h0.ActiveConns != 0 || h0.Capacity != 2 || h0.Reason != "" {
		t.Fatalf("unexpected initial healthz: %+v", h0)
	}

	// 1 active connection -> load = 0.5, accepting = true.
	if ok, _ := srv.beginConn(); !ok {
		t.Fatalf("beginConn 1 failed")
	}
	h1 := getHealthzJSON(t, ts.URL+"/healthz?format=json", false)
	if !h1.OK || !h1.Accepting || h1.Load != 0.5 || h1.ActiveConns != 1 || h1.Capacity != 2 || h1.Reason != "" {
		t.Fatalf("unexpected 1-conn healthz: %+v", h1)
	}

	// 2 active connections reaches SoftMaxConns -> accepting = false, reason = soft_full, load = 1,
	// yet a 3rd connection is still allowed up to hard MaxConns (soft cap never kicks).
	if ok, _ := srv.beginConn(); !ok {
		t.Fatalf("beginConn 2 failed")
	}
	h2 := getHealthzJSON(t, ts.URL+"/healthz", true)
	if !h2.OK || h2.Accepting || h2.Load != 1 || h2.ActiveConns != 2 || h2.Capacity != 2 || h2.Reason != "soft_full" {
		t.Fatalf("unexpected soft-capped healthz: %+v", h2)
	}
	if ok, _ := srv.beginConn(); !ok {
		t.Fatalf("beginConn 3 should still be permitted under hard MaxConns=10")
	}
	srv.endConn()
	srv.endConn()
	srv.endConn()

	// Advance clock by 10s so rolling window is full 10s, then record 50% and 100%+ of soft bandwidth.
	mu.Lock()
	now = now.Add(10 * time.Second)
	mu.Unlock()

	// 1,875,000 bytes over 10s window = 187,500 B/s = 0.5 of 375,000 B/s.
	srv.stats.RecordRelayBytes("host-a", 1_000_000, 875_000, false)
	hBwHalf := getHealthzJSON(t, ts.URL+"/healthz", true)
	if !hBwHalf.OK || !hBwHalf.Accepting || hBwHalf.Load != 0.5 {
		t.Fatalf("unexpected half-bandwidth healthz: %+v", hBwHalf)
	}

	// Add another 2,000,000 bytes in same 10s window -> 387,500 B/s >= 375,000 B/s -> accepting=false, load=1.
	srv.stats.RecordRelayBytes("host-a", 1_000_000, 1_000_000, false)
	hBwFull := getHealthzJSON(t, ts.URL+"/healthz", true)
	if !hBwFull.OK || hBwFull.Accepting || hBwFull.Load != 1 {
		t.Fatalf("unexpected saturated-bandwidth healthz: %+v", hBwFull)
	}

	// Advance past 10s window -> bandwidth load drops back to 0 and accepting=true.
	mu.Lock()
	now = now.Add(11 * time.Second)
	mu.Unlock()
	hBwRecovered := getHealthzJSON(t, ts.URL+"/healthz", true)
	if !hBwRecovered.OK || !hBwRecovered.Accepting || hBwRecovered.Load != 0 {
		t.Fatalf("unexpected recovered healthz: %+v", hBwRecovered)
	}

	// Monthly quota >= 90% soft drain marks accepting=false with reason=quota_draining.
	srv.stats.RecordRelayBytes("host-a", 90_000_000, 0, false)
	mu.Lock()
	now = now.Add(11 * time.Second)
	mu.Unlock()
	hQuota := getHealthzJSON(t, ts.URL+"/healthz", true)
	if !hQuota.OK || hQuota.Accepting || hQuota.Load != 0 || hQuota.Reason != "quota_draining" {
		t.Fatalf("unexpected monthly-quota-draining healthz: %+v", hQuota)
	}

	// Monthly quota >= 100% marks accepting=false with reason=quota_exceeded.
	srv.stats.RecordRelayBytes("host-a", 10_000_000, 0, false)
	hQuotaExceeded := getHealthzJSON(t, ts.URL+"/healthz", true)
	if !hQuotaExceeded.OK || hQuotaExceeded.Accepting || hQuotaExceeded.Reason != "quota_exceeded" {
		t.Fatalf("unexpected monthly-quota-exceeded healthz: %+v", hQuotaExceeded)
	}
}

func TestHealthzDefault85PercentSoftCapacity(t *testing.T) {
	// SoftMaxConns == 0 defaults to ceil(MaxConns * 0.85): ceil(10 * 0.85) = 9.
	srv, err := NewServer(Config{
		Open:     true,
		MaxConns: 10,
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	ts := httptest.NewServer(srv)
	defer ts.Close()

	h0 := getHealthzJSON(t, ts.URL+"/healthz", true)
	if !h0.Accepting || h0.Capacity != 9 || h0.Reason != "" {
		t.Fatalf("expected default 85%% capacity=9, got %+v", h0)
	}

	for range 8 {
		if ok, _ := srv.beginConn(); !ok {
			t.Fatalf("beginConn failed")
		}
	}
	h8 := getHealthzJSON(t, ts.URL+"/healthz", true)
	if !h8.Accepting || h8.ActiveConns != 8 || h8.Capacity != 9 || h8.Reason != "" {
		t.Fatalf("expected accepting at 8/9, got %+v", h8)
	}

	// 9th conn hits default 85% soft capacity -> accepting=false, reason=soft_full,
	// while 10th conn is still accepted under hard MaxConns.
	if ok, _ := srv.beginConn(); !ok {
		t.Fatalf("beginConn 9 failed")
	}
	h9 := getHealthzJSON(t, ts.URL+"/healthz", true)
	if h9.Accepting || h9.ActiveConns != 9 || h9.Capacity != 9 || h9.Reason != "soft_full" {
		t.Fatalf("expected soft_full at 9/9, got %+v", h9)
	}
	if ok, _ := srv.beginConn(); !ok {
		t.Fatalf("beginConn 10 should succeed under hard MaxConns=10")
	}
	for range 10 {
		srv.endConn()
	}
}

func TestHostRegisterDuringMonthlyQuotaDrainingGetsSyncFeedback(t *testing.T) {
	env := startTestRelay(t, Config{
		Open:              true,
		MonthlyQuotaBytes: 1000,
	})
	// Put node into 92% monthly quota draining before host registers.
	env.srv.stats.RecordRelayBytes("other-host", 920, 0, false)

	id := newTestHostIdentity(t)
	ws, registered := registerHost(t, env, id, "")
	defer ws.Close()

	if registered.Type != "registered" || !registered.QuotaDraining || registered.QuotaExceeded {
		t.Fatalf("expected registered with quotaDraining=true, got %+v", registered)
	}

	var warning QuotaWarningMessage
	if err := ws.ReadJSON(&warning); err != nil {
		t.Fatalf("read immediate quota_warning: %v", err)
	}
	if warning.Type != "quota_warning" || warning.Reason != "monthly_quota_draining" {
		t.Fatalf("expected immediate monthly_quota_draining warning, got %+v", warning)
	}
}

func assertBoolPtr(t *testing.T, label string, got *bool, want *bool) {
	t.Helper()
	if want == nil {
		if got != nil {
			t.Fatalf("%s: got *%v, want nil", label, *got)
		}
		return
	}
	if got == nil {
		t.Fatalf("%s: got nil, want *%v", label, *want)
	}
	if *got != *want {
		t.Fatalf("%s: got *%v, want *%v", label, *got, *want)
	}
}

func TestNodesPrimaryEligibleAndLegacyConnectRoundTrip(t *testing.T) {
	dir := t.TempDir()
	nodesPath := filepath.Join(dir, "nodes.json")

	initial := `{
		"version": 1,
		"updated": "2026-12-24T00:00:00Z",
		"nodes": [
			{ "id": "hk-default", "url": "https://hk-1.n.chost.dev", "region": "hk", "healthy": true },
			{ "id": "us-legacy", "url": "https://ws.chost.dev", "region": "us-west", "healthy": false, "primaryEligible": false, "legacyConnect": true },
			{ "id": "sg-explicit", "url": "https://sg-1.n.chost.dev", "region": "sg", "healthy": true, "primaryEligible": true, "legacyConnect": false }
		]
	}`
	if err := os.WriteFile(nodesPath, []byte(initial), 0o600); err != nil {
		t.Fatalf("write initial nodes.json: %v", err)
	}

	const adminToken = "test-admin-nodes-roundtrip-token"
	srv, err := NewServer(Config{
		Open:       true,
		NodesFile:  nodesPath,
		AdminToken: adminToken,
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	pubTS := httptest.NewServer(srv)
	defer pubTS.Close()
	adminTS := httptest.NewServer(srv.AdminHandler())
	defer adminTS.Close()

	boolPtr := func(v bool) *bool { return &v }

	// 1. File load -> GET /v2/nodes.json strictly preserves nil vs *false vs *true and omits nil keys.
	res, err := http.Get(pubTS.URL + "/v2/nodes.json")
	if err != nil {
		t.Fatalf("GET /v2/nodes.json: %v", err)
	}
	var rawBuf bytes.Buffer
	_, _ = rawBuf.ReadFrom(res.Body)
	res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("GET /v2/nodes.json status=%d", res.StatusCode)
	}

	var doc NodesDocument
	if err := json.Unmarshal(rawBuf.Bytes(), &doc); err != nil {
		t.Fatalf("decode /v2/nodes.json: %v", err)
	}
	if len(doc.Nodes) != 3 {
		t.Fatalf("expected 3 nodes, got %d", len(doc.Nodes))
	}
	assertBoolPtr(t, "hk-default.PrimaryEligible", doc.Nodes[0].PrimaryEligible, nil)
	assertBoolPtr(t, "hk-default.LegacyConnect", doc.Nodes[0].LegacyConnect, nil)
	assertBoolPtr(t, "us-legacy.PrimaryEligible", doc.Nodes[1].PrimaryEligible, boolPtr(false))
	assertBoolPtr(t, "us-legacy.LegacyConnect", doc.Nodes[1].LegacyConnect, boolPtr(true))
	assertBoolPtr(t, "sg-explicit.PrimaryEligible", doc.Nodes[2].PrimaryEligible, boolPtr(true))
	assertBoolPtr(t, "sg-explicit.LegacyConnect", doc.Nodes[2].LegacyConnect, boolPtr(false))

	// Verify raw JSON omits nil fields on hk-default while explicitly encoding false/true on the others.
	var rawMap struct {
		Nodes []map[string]any `json:"nodes"`
	}
	if err := json.Unmarshal(rawBuf.Bytes(), &rawMap); err != nil {
		t.Fatalf("decode raw map: %v", err)
	}
	if _, ok := rawMap.Nodes[0]["primaryEligible"]; ok {
		t.Fatalf("hk-default must omit primaryEligible when nil")
	}
	if _, ok := rawMap.Nodes[0]["legacyConnect"]; ok {
		t.Fatalf("hk-default must omit legacyConnect when nil")
	}
	if v, ok := rawMap.Nodes[1]["primaryEligible"].(bool); !ok || v != false {
		t.Fatalf("us-legacy raw primaryEligible = %v (present=%v), want false", rawMap.Nodes[1]["primaryEligible"], ok)
	}
	if v, ok := rawMap.Nodes[1]["legacyConnect"].(bool); !ok || v != true {
		t.Fatalf("us-legacy raw legacyConnect = %v (present=%v), want true", rawMap.Nodes[1]["legacyConnect"], ok)
	}
	if v, ok := rawMap.Nodes[2]["primaryEligible"].(bool); !ok || v != true {
		t.Fatalf("sg-explicit raw primaryEligible = %v (present=%v), want true", rawMap.Nodes[2]["primaryEligible"], ok)
	}
	if v, ok := rawMap.Nodes[2]["legacyConnect"].(bool); !ok || v != false {
		t.Fatalf("sg-explicit raw legacyConnect = %v (present=%v), want false", rawMap.Nodes[2]["legacyConnect"], ok)
	}

	// 2. PUT /api/nodes flips/clears flags -> immediately reflected on /v2/nodes.json and persists to disk.
	putBody := `{
		"nodes": [
			{ "id": "hk-default", "url": "https://hk-1.n.chost.dev", "healthy": true, "primaryEligible": false, "legacyConnect": false },
			{ "id": "us-legacy", "url": "https://ws.chost.dev", "healthy": false, "legacyConnect": false },
			{ "id": "sg-explicit", "url": "https://sg-1.n.chost.dev", "healthy": true, "primaryEligible": true }
		]
	}`
	putReq, _ := http.NewRequest(http.MethodPut, adminTS.URL+"/api/nodes", bytes.NewBufferString(putBody))
	putReq.Header.Set("Authorization", "Bearer "+adminToken)
	putReq.Header.Set("Content-Type", "application/json")
	putRes, err := http.DefaultClient.Do(putReq)
	if err != nil {
		t.Fatalf("PUT /api/nodes: %v", err)
	}
	var putResp AdminNodesResponse
	if err := json.NewDecoder(putRes.Body).Decode(&putResp); err != nil {
		t.Fatalf("decode PUT /api/nodes: %v", err)
	}
	putRes.Body.Close()
	if putRes.StatusCode != http.StatusOK {
		t.Fatalf("PUT /api/nodes status=%d, want 200", putRes.StatusCode)
	}
	assertBoolPtr(t, "put hk-default.PrimaryEligible", putResp.Nodes[0].PrimaryEligible, boolPtr(false))
	assertBoolPtr(t, "put hk-default.LegacyConnect", putResp.Nodes[0].LegacyConnect, boolPtr(false))
	assertBoolPtr(t, "put us-legacy.PrimaryEligible", putResp.Nodes[1].PrimaryEligible, nil)
	assertBoolPtr(t, "put us-legacy.LegacyConnect", putResp.Nodes[1].LegacyConnect, boolPtr(false))
	assertBoolPtr(t, "put sg-explicit.PrimaryEligible", putResp.Nodes[2].PrimaryEligible, boolPtr(true))
	assertBoolPtr(t, "put sg-explicit.LegacyConnect", putResp.Nodes[2].LegacyConnect, nil)

	// 3. Reloading a brand-new NodeCatalog from disk preserves every nil/*false/*true value.
	reloadedCatalog, err := NewNodeCatalog(nodesPath, nil, nil)
	if err != nil {
		t.Fatalf("NewNodeCatalog reload: %v", err)
	}
	reloaded := reloadedCatalog.Document()
	if len(reloaded.Nodes) != 3 {
		t.Fatalf("reloaded expected 3 nodes, got %d", len(reloaded.Nodes))
	}
	assertBoolPtr(t, "reloaded hk-default.PrimaryEligible", reloaded.Nodes[0].PrimaryEligible, boolPtr(false))
	assertBoolPtr(t, "reloaded hk-default.LegacyConnect", reloaded.Nodes[0].LegacyConnect, boolPtr(false))
	assertBoolPtr(t, "reloaded us-legacy.PrimaryEligible", reloaded.Nodes[1].PrimaryEligible, nil)
	assertBoolPtr(t, "reloaded us-legacy.LegacyConnect", reloaded.Nodes[1].LegacyConnect, boolPtr(false))
	assertBoolPtr(t, "reloaded sg-explicit.PrimaryEligible", reloaded.Nodes[2].PrimaryEligible, boolPtr(true))
	assertBoolPtr(t, "reloaded sg-explicit.LegacyConnect", reloaded.Nodes[2].LegacyConnect, nil)

	// Defensive copy check: mutating Document() pointers must not affect the catalog snapshot.
	*reloaded.Nodes[0].PrimaryEligible = true
	freshDoc := reloadedCatalog.Document()
	assertBoolPtr(t, "defensive copy hk-default.PrimaryEligible", freshDoc.Nodes[0].PrimaryEligible, boolPtr(false))
}
