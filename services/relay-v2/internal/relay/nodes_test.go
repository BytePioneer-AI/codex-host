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
			{ "id": "hk-1", "url": "https://hk-1.n.chost.dev", "region": "hk", "label": "Hong Kong", "tier": "community", "weight": 80 },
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
	if doc.Nodes[1].Tier != "community" || doc.Nodes[1].Weight != 80 {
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
		{"bad scheme", `[{"id":"a","url":"ws://a.example.com"}]`},
		{"bad tier", `[{"id":"a","url":"https://a.example.com","tier":"partner"}]`},
		{"credentials in url", `[{"id":"a","url":"https://u:p@a.example.com"}]`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := ParseNodesDocument([]byte(tc.raw)); err == nil {
				t.Fatalf("expected error for %s", tc.name)
			}
		})
	}
}
