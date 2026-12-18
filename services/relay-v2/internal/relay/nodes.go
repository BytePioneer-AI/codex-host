package relay

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	// NodesCatalogVersion is the schema version emitted by GET /v2/nodes.json.
	NodesCatalogVersion = 1

	// DefaultNodeWeight is assigned when a catalog entry omits weight.
	DefaultNodeWeight = 100

	nodesReloadMinInterval = 2 * time.Second
)

var nodeIDPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)

// NodeEntry describes a single Relay v2 node advertised in /v2/nodes.json.
type NodeEntry struct {
	ID      string `json:"id"`
	URL     string `json:"url"`
	Region  string `json:"region,omitempty"`
	Label   string `json:"label,omitempty"`
	Tier    string `json:"tier"`
	Weight  int    `json:"weight"`
	Healthy bool   `json:"healthy"`
}

// NodesDocument is the JSON payload returned by GET /v2/nodes.json.
type NodesDocument struct {
	Version int         `json:"version"`
	Updated string      `json:"updated,omitempty"`
	Nodes   []NodeEntry `json:"nodes"`
}

type rawNodeEntry struct {
	ID      string `json:"id"`
	URL     string `json:"url"`
	Region  string `json:"region,omitempty"`
	Label   string `json:"label,omitempty"`
	Tier    string `json:"tier,omitempty"`
	Weight  *int   `json:"weight,omitempty"`
	Healthy *bool  `json:"healthy,omitempty"`
}

type rawNodesDocument struct {
	Version int            `json:"version,omitempty"`
	Updated string         `json:"updated,omitempty"`
	Nodes   []rawNodeEntry `json:"nodes"`
}

type nodeCatalogSnapshot struct {
	doc     NodesDocument
	payload []byte
	etag    string
	regions []string
}

// NodeCatalog loads, validates, and hot-reloads an optional JSON node catalog file.
type NodeCatalog struct {
	path      string
	onError   func(contextMsg string, err error)
	now       func() time.Time
	mu        sync.RWMutex
	lastCheck time.Time
	modTime   time.Time
	fileSize  int64
	snap      nodeCatalogSnapshot
}

// NewNodeCatalog initializes a NodeCatalog. When path is empty, it serves an empty catalog.
// When path is non-empty, the initial file must exist and be valid JSON.
func NewNodeCatalog(path string, now func() time.Time, onError func(contextMsg string, err error)) (*NodeCatalog, error) {
	if now == nil {
		now = time.Now
	}
	trimmed := strings.TrimSpace(path)
	c := &NodeCatalog{
		path:    trimmed,
		onError: onError,
		now:     now,
	}
	if trimmed == "" {
		c.snap = buildNodeCatalogSnapshot(NodesDocument{
			Version: NodesCatalogVersion,
			Nodes:   []NodeEntry{},
		})
		return c, nil
	}
	if err := c.reloadLocked(true); err != nil {
		return nil, err
	}
	return c, nil
}

// Snapshot returns the current serialized /v2/nodes.json payload, ETag, and healthy regions.
func (c *NodeCatalog) Snapshot() (payload []byte, etag string, regions []string) {
	if c == nil {
		snap := buildNodeCatalogSnapshot(NodesDocument{
			Version: NodesCatalogVersion,
			Nodes:   []NodeEntry{},
		})
		return snap.payload, snap.etag, snap.regions
	}
	if c.path != "" {
		c.maybeReload()
	}
	c.mu.RLock()
	snap := c.snap
	c.mu.RUnlock()
	return snap.payload, snap.etag, snap.regions
}

// Regions returns unique healthy node region identifiers in catalog order.
func (c *NodeCatalog) Regions() []string {
	_, _, regions := c.Snapshot()
	if len(regions) == 0 {
		return []string{}
	}
	out := make([]string, len(regions))
	copy(out, regions)
	return out
}

func (c *NodeCatalog) maybeReload() {
	now := c.now()
	c.mu.RLock()
	tooSoon := !c.lastCheck.IsZero() && now.Sub(c.lastCheck) < nodesReloadMinInterval
	c.mu.RUnlock()
	if tooSoon {
		return
	}

	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.lastCheck.IsZero() && now.Sub(c.lastCheck) < nodesReloadMinInterval {
		return
	}
	c.lastCheck = now
	if err := c.reloadLocked(false); err != nil && c.onError != nil {
		c.onError("nodes catalog reload failed (keeping last valid snapshot)", err)
	}
}

func (c *NodeCatalog) reloadLocked(force bool) error {
	info, err := os.Stat(c.path)
	if err != nil {
		return fmt.Errorf("stat nodes file %q: %w", c.path, err)
	}
	if !force && info.ModTime().Equal(c.modTime) && info.Size() == c.fileSize {
		return nil
	}
	raw, err := os.ReadFile(c.path)
	if err != nil {
		return fmt.Errorf("read nodes file %q: %w", c.path, err)
	}
	doc, err := ParseNodesDocument(raw)
	if err != nil {
		return fmt.Errorf("parse nodes file %q: %w", c.path, err)
	}
	c.snap = buildNodeCatalogSnapshot(doc)
	c.modTime = info.ModTime()
	c.fileSize = info.Size()
	c.lastCheck = c.now()
	return nil
}

// ParseNodesDocument validates and normalizes a nodes catalog JSON payload.
// It accepts either `{ "version": 1, "nodes": [...] }` or a bare JSON array `[...]`.
func ParseNodesDocument(raw []byte) (NodesDocument, error) {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" {
		return NodesDocument{}, fmt.Errorf("empty nodes catalog")
	}

	var doc rawNodesDocument
	if strings.HasPrefix(trimmed, "[") {
		if err := json.Unmarshal([]byte(trimmed), &doc.Nodes); err != nil {
			return NodesDocument{}, err
		}
	} else {
		if err := json.Unmarshal([]byte(trimmed), &doc); err != nil {
			return NodesDocument{}, err
		}
	}

	nodes := make([]NodeEntry, 0, len(doc.Nodes))
	seenIDs := make(map[string]struct{}, len(doc.Nodes))
	for i, item := range doc.Nodes {
		id := strings.ToLower(strings.TrimSpace(item.ID))
		if !nodeIDPattern.MatchString(id) {
			return NodesDocument{}, fmt.Errorf("node[%d]: invalid id %q", i, item.ID)
		}
		if _, dup := seenIDs[id]; dup {
			return NodesDocument{}, fmt.Errorf("node[%d]: duplicate id %q", i, id)
		}
		seenIDs[id] = struct{}{}

		normalizedURL, err := normalizeCatalogNodeURL(item.URL)
		if err != nil {
			return NodesDocument{}, fmt.Errorf("node[%d] (%s): %w", i, id, err)
		}

		tier := strings.ToLower(strings.TrimSpace(item.Tier))
		if tier == "" {
			tier = "official"
		}
		if tier != "official" && tier != "community" {
			return NodesDocument{}, fmt.Errorf("node[%d] (%s): invalid tier %q", i, id, item.Tier)
		}

		weight := DefaultNodeWeight
		if item.Weight != nil {
			if *item.Weight < 0 || *item.Weight > 10000 {
				return NodesDocument{}, fmt.Errorf("node[%d] (%s): weight %d out of range", i, id, *item.Weight)
			}
			weight = *item.Weight
		}

		healthy := true
		if item.Healthy != nil {
			healthy = *item.Healthy
		}

		nodes = append(nodes, NodeEntry{
			ID:      id,
			URL:     normalizedURL,
			Region:  strings.TrimSpace(item.Region),
			Label:   strings.TrimSpace(item.Label),
			Tier:    tier,
			Weight:  weight,
			Healthy: healthy,
		})
	}

	return NodesDocument{
		Version: NodesCatalogVersion,
		Updated: strings.TrimSpace(doc.Updated),
		Nodes:   nodes,
	}, nil
}

func normalizeCatalogNodeURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", fmt.Errorf("missing url")
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return "", fmt.Errorf("invalid url %q: %w", raw, err)
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "https" && scheme != "http" {
		return "", fmt.Errorf("unsupported url scheme %q", parsed.Scheme)
	}
	if parsed.Host == "" || parsed.Hostname() == "" {
		return "", fmt.Errorf("url %q missing host", raw)
	}
	if portStr := parsed.Port(); portStr != "" {
		port, err := strconv.Atoi(portStr)
		if err != nil || port < 1 || port > 65535 {
			return "", fmt.Errorf("url %q has invalid port %q", raw, portStr)
		}
	}
	// Normalize host case while preserving IPv4/IPv6 bare literals and explicit ports.
	hostname := parsed.Hostname()
	if net.ParseIP(hostname) == nil {
		hostname = strings.ToLower(hostname)
	}
	if portStr := parsed.Port(); portStr != "" {
		parsed.Host = net.JoinHostPort(hostname, portStr)
	} else if strings.Contains(hostname, ":") {
		parsed.Host = "[" + hostname + "]"
	} else {
		parsed.Host = hostname
	}
	if parsed.User != nil {
		return "", fmt.Errorf("url %q must not contain credentials", raw)
	}
	if parsed.RawQuery != "" || parsed.Fragment != "" {
		return "", fmt.Errorf("url %q must not contain query or fragment", raw)
	}
	parsed.Scheme = scheme
	parsed.Path = strings.TrimRight(parsed.Path, "/")
	return parsed.String(), nil
}

func buildNodeCatalogSnapshot(doc NodesDocument) nodeCatalogSnapshot {
	if doc.Nodes == nil {
		doc.Nodes = []NodeEntry{}
	}
	doc.Version = NodesCatalogVersion
	payload, _ := json.Marshal(doc)
	sum := sha256.Sum256(payload)
	etag := `"` + hex.EncodeToString(sum[:12]) + `"`

	seenRegions := make(map[string]struct{}, len(doc.Nodes))
	regions := make([]string, 0, len(doc.Nodes))
	for _, n := range doc.Nodes {
		if !n.Healthy || n.Region == "" {
			continue
		}
		if _, ok := seenRegions[n.Region]; ok {
			continue
		}
		seenRegions[n.Region] = struct{}{}
		regions = append(regions, n.Region)
	}
	return nodeCatalogSnapshot{
		doc:     doc,
		payload: payload,
		etag:    etag,
		regions: regions,
	}
}
