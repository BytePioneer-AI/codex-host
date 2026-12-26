package relay

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/netip"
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

	// MaxNodesCatalogEntries caps the maximum number of nodes in a catalog.
	MaxNodesCatalogEntries = 64

	nodesReloadMinInterval = 2 * time.Second
)

// ErrNodesFileNotConfigured is returned when attempting to persist catalog updates without --nodes-file.
var ErrNodesFileNotConfigured = errors.New("nodes file is not configured (--nodes-file)")

var (
	nodeIDPattern  = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)
	spkiPinPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)
)

// NodeEntry describes a single Relay v2 node advertised in /v2/nodes.json.
type NodeEntry struct {
	ID              string `json:"id"`
	URL             string `json:"url"`
	Region          string `json:"region,omitempty"`
	Label           string `json:"label,omitempty"`
	Tier            string `json:"tier"`
	Weight          int    `json:"weight"`
	Healthy         bool   `json:"healthy"`
	PrimaryEligible *bool  `json:"primaryEligible,omitempty"`
	LegacyConnect   *bool  `json:"legacyConnect,omitempty"`
}

// PinnedNodeEntry describes a bare-IP, high-port, SPKI-pinned Relay v2 node
// advertised in /v2/nodes.json for native mobile shells.
type PinnedNodeEntry struct {
	ID      string `json:"id"`
	URL     string `json:"url"`
	Pin     string `json:"pin"`
	Region  string `json:"region,omitempty"`
	Label   string `json:"label,omitempty"`
	Tier    string `json:"tier"`
	Weight  int    `json:"weight"`
	Healthy bool   `json:"healthy"`
}

// NodesDocument is the JSON payload returned by GET /v2/nodes.json.
type NodesDocument struct {
	Version     int               `json:"version"`
	Updated     string            `json:"updated,omitempty"`
	Nodes       []NodeEntry       `json:"nodes"`
	PinnedNodes []PinnedNodeEntry `json:"pinnedNodes,omitempty"`
}

type rawNodeEntry struct {
	ID              string `json:"id"`
	URL             string `json:"url"`
	Pin             string `json:"pin,omitempty"`
	Region          string `json:"region,omitempty"`
	Label           string `json:"label,omitempty"`
	Tier            string `json:"tier,omitempty"`
	Weight          *int   `json:"weight,omitempty"`
	Healthy         *bool  `json:"healthy,omitempty"`
	PrimaryEligible *bool  `json:"primaryEligible,omitempty"`
	LegacyConnect   *bool  `json:"legacyConnect,omitempty"`
}

type rawPinnedNodeEntry struct {
	ID      string `json:"id"`
	URL     string `json:"url"`
	Pin     string `json:"pin"`
	Region  string `json:"region,omitempty"`
	Label   string `json:"label,omitempty"`
	Tier    string `json:"tier,omitempty"`
	Weight  *int   `json:"weight,omitempty"`
	Healthy *bool  `json:"healthy,omitempty"`
}

type rawNodesDocument struct {
	Version     int                  `json:"version,omitempty"`
	Updated     string               `json:"updated,omitempty"`
	Nodes       []rawNodeEntry       `json:"nodes"`
	PinnedNodes []rawPinnedNodeEntry `json:"pinnedNodes,omitempty"`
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

// Configured reports whether the catalog is backed by a configured --nodes-file path.
func (c *NodeCatalog) Configured() bool {
	return c != nil && c.path != ""
}

func cloneBoolPtr(v *bool) *bool {
	if v == nil {
		return nil
	}
	b := *v
	return &b
}

func cloneNodeEntries(src []NodeEntry) []NodeEntry {
	out := make([]NodeEntry, len(src))
	for i, n := range src {
		n.PrimaryEligible = cloneBoolPtr(n.PrimaryEligible)
		n.LegacyConnect = cloneBoolPtr(n.LegacyConnect)
		out[i] = n
	}
	return out
}

// Document returns a defensive copy of the current NodesDocument.
func (c *NodeCatalog) Document() NodesDocument {
	if c == nil {
		return NodesDocument{
			Version: NodesCatalogVersion,
			Nodes:   []NodeEntry{},
		}
	}
	if c.path != "" {
		c.maybeReload()
	}
	c.mu.RLock()
	doc := c.snap.doc
	c.mu.RUnlock()

	doc.Nodes = cloneNodeEntries(doc.Nodes)
	if len(doc.PinnedNodes) > 0 {
		pinnedCopy := make([]PinnedNodeEntry, len(doc.PinnedNodes))
		copy(pinnedCopy, doc.PinnedNodes)
		doc.PinnedNodes = pinnedCopy
	} else {
		doc.PinnedNodes = nil
	}
	return doc
}

// Replace atomically writes a validated public node list to the configured nodes file,
// preserving any existing pinnedNodes, and immediately refreshes the in-memory snapshot.
func (c *NodeCatalog) Replace(nodes []NodeEntry) (NodesDocument, error) {
	return c.ReplaceCatalog(nodes, nil)
}

// ReplaceCatalog atomically writes a validated node list (and optional pinnedNodes update)
// to the configured nodes file and immediately refreshes the in-memory snapshot without waiting
// for reload cooldown. When pinnedNodes is nil, existing pinnedNodes are preserved.
func (c *NodeCatalog) ReplaceCatalog(nodes []NodeEntry, pinnedNodes *[]PinnedNodeEntry) (NodesDocument, error) {
	if c == nil || c.path == "" {
		return NodesDocument{}, ErrNodesFileNotConfigured
	}

	nodesCopy := cloneNodeEntries(nodes)

	c.mu.Lock()
	defer c.mu.Unlock()

	var nextPinned []PinnedNodeEntry
	if pinnedNodes != nil {
		if len(*pinnedNodes) > 0 {
			nextPinned = make([]PinnedNodeEntry, len(*pinnedNodes))
			copy(nextPinned, *pinnedNodes)
		}
	} else {
		// A file rotation can precede the next periodic snapshot refresh.
		if err := c.reloadLocked(true); err != nil {
			return NodesDocument{}, err
		}
		nextPinned = c.snap.doc.PinnedNodes
	}

	now := c.now().UTC()
	doc := NodesDocument{
		Version:     NodesCatalogVersion,
		Updated:     now.Format(time.RFC3339),
		Nodes:       nodesCopy,
		PinnedNodes: nextPinned,
	}

	formatted, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return NodesDocument{}, err
	}
	formatted = append(formatted, '\n')

	perm := os.FileMode(0o644)
	if info, err := os.Stat(c.path); err == nil {
		if existingPerm := info.Mode().Perm(); existingPerm != 0 {
			perm = existingPerm
		}
	}

	if err := writeFileAtomic(c.path, formatted, perm); err != nil {
		return NodesDocument{}, err
	}

	c.snap = buildNodeCatalogSnapshot(doc)
	if info, err := os.Stat(c.path); err == nil {
		c.modTime = info.ModTime()
		c.fileSize = info.Size()
	}
	c.lastCheck = now

	doc.Nodes = cloneNodeEntries(doc.Nodes)
	if len(doc.PinnedNodes) > 0 {
		outPinned := make([]PinnedNodeEntry, len(doc.PinnedNodes))
		copy(outPinned, doc.PinnedNodes)
		doc.PinnedNodes = outPinned
	} else {
		doc.PinnedNodes = nil
	}
	return doc, nil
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

	nodes, err := normalizeNodeEntries(doc.Nodes)
	if err != nil {
		return NodesDocument{}, err
	}

	pinnedNodes, err := normalizePinnedNodeEntries(doc.PinnedNodes)
	if err != nil {
		return NodesDocument{}, err
	}

	return NodesDocument{
		Version:     NodesCatalogVersion,
		Updated:     strings.TrimSpace(doc.Updated),
		Nodes:       nodes,
		PinnedNodes: pinnedNodes,
	}, nil
}

func normalizeNodeEntries(rawNodes []rawNodeEntry) ([]NodeEntry, error) {
	if len(rawNodes) > MaxNodesCatalogEntries {
		return nil, fmt.Errorf("too many nodes (%d > max %d)", len(rawNodes), MaxNodesCatalogEntries)
	}

	nodes := make([]NodeEntry, 0, len(rawNodes))
	seenIDs := make(map[string]struct{}, len(rawNodes))
	for i, item := range rawNodes {
		id := strings.ToLower(strings.TrimSpace(item.ID))
		if !nodeIDPattern.MatchString(id) {
			return nil, fmt.Errorf("node[%d]: invalid id %q", i, item.ID)
		}
		if _, dup := seenIDs[id]; dup {
			return nil, fmt.Errorf("node[%d]: duplicate id %q", i, id)
		}
		seenIDs[id] = struct{}{}

		if strings.TrimSpace(item.Pin) != "" {
			return nil, fmt.Errorf("node[%d] (%s): pin is not allowed in nodes[] (use pinnedNodes[])", i, id)
		}

		normalizedURL, err := normalizeCatalogNodeURL(item.URL)
		if err != nil {
			return nil, fmt.Errorf("node[%d] (%s): %w", i, id, err)
		}

		tier := strings.ToLower(strings.TrimSpace(item.Tier))
		if tier == "" {
			tier = "official"
		}
		if tier != "official" {
			return nil, fmt.Errorf("node[%d] (%s): unsupported tier %q", i, id, item.Tier)
		}

		weight := DefaultNodeWeight
		if item.Weight != nil {
			if *item.Weight < 0 || *item.Weight > 10000 {
				return nil, fmt.Errorf("node[%d] (%s): weight %d out of range", i, id, *item.Weight)
			}
			weight = *item.Weight
		}

		healthy := true
		if item.Healthy != nil {
			healthy = *item.Healthy
		}

		nodes = append(nodes, NodeEntry{
			ID:              id,
			URL:             normalizedURL,
			Region:          strings.TrimSpace(item.Region),
			Label:           strings.TrimSpace(item.Label),
			Tier:            tier,
			Weight:          weight,
			Healthy:         healthy,
			PrimaryEligible: cloneBoolPtr(item.PrimaryEligible),
			LegacyConnect:   cloneBoolPtr(item.LegacyConnect),
		})
	}
	return nodes, nil
}

func normalizePinnedNodeEntries(rawNodes []rawPinnedNodeEntry) ([]PinnedNodeEntry, error) {
	if len(rawNodes) == 0 {
		return nil, nil
	}
	if len(rawNodes) > MaxNodesCatalogEntries {
		return nil, fmt.Errorf("too many pinnedNodes (%d > max %d)", len(rawNodes), MaxNodesCatalogEntries)
	}

	nodes := make([]PinnedNodeEntry, 0, len(rawNodes))
	seenIDs := make(map[string]struct{}, len(rawNodes))
	for i, item := range rawNodes {
		id := strings.ToLower(strings.TrimSpace(item.ID))
		if !nodeIDPattern.MatchString(id) {
			return nil, fmt.Errorf("pinnedNodes[%d]: invalid id %q", i, item.ID)
		}
		if _, dup := seenIDs[id]; dup {
			return nil, fmt.Errorf("pinnedNodes[%d]: duplicate id %q", i, id)
		}
		seenIDs[id] = struct{}{}

		normalizedURL, err := normalizePinnedNodeURL(item.URL)
		if err != nil {
			return nil, fmt.Errorf("pinnedNodes[%d] (%s): %w", i, id, err)
		}

		pin := strings.TrimSpace(item.Pin)
		if !spkiPinPattern.MatchString(pin) {
			return nil, fmt.Errorf("pinnedNodes[%d] (%s): invalid spki pin (expected 43-char base64url)", i, id)
		}

		tier := strings.ToLower(strings.TrimSpace(item.Tier))
		if tier == "" {
			tier = "official"
		}
		if tier != "official" {
			return nil, fmt.Errorf("pinnedNodes[%d] (%s): unsupported tier %q", i, id, item.Tier)
		}

		weight := DefaultNodeWeight
		if item.Weight != nil {
			if *item.Weight < 0 || *item.Weight > 10000 {
				return nil, fmt.Errorf("pinnedNodes[%d] (%s): weight %d out of range", i, id, *item.Weight)
			}
			weight = *item.Weight
		}

		healthy := true
		if item.Healthy != nil {
			healthy = *item.Healthy
		}

		nodes = append(nodes, PinnedNodeEntry{
			ID:      id,
			URL:     normalizedURL,
			Pin:     pin,
			Region:  strings.TrimSpace(item.Region),
			Label:   strings.TrimSpace(item.Label),
			Tier:    tier,
			Weight:  weight,
			Healthy: healthy,
		})
	}
	return nodes, nil
}

var (
	ipv4DisallowedPrefixes = []netip.Prefix{
		netip.MustParsePrefix("0.0.0.0/8"),       // "This" network / unspecified
		netip.MustParsePrefix("10.0.0.0/8"),      // RFC 1918 private
		netip.MustParsePrefix("100.64.0.0/10"),   // RFC 6598 CGNAT
		netip.MustParsePrefix("127.0.0.0/8"),     // Loopback
		netip.MustParsePrefix("169.254.0.0/16"),  // Link-local
		netip.MustParsePrefix("172.16.0.0/12"),   // RFC 1918 private
		netip.MustParsePrefix("192.0.0.0/24"),    // IETF protocol assignments
		netip.MustParsePrefix("192.0.2.0/24"),    // TEST-NET-1
		netip.MustParsePrefix("192.88.99.0/24"),  // Deprecated 6to4 relay
		netip.MustParsePrefix("198.51.100.0/24"), // TEST-NET-2
		netip.MustParsePrefix("203.0.113.0/24"),  // TEST-NET-3
		netip.MustParsePrefix("192.168.0.0/16"),  // RFC 1918 private
		netip.MustParsePrefix("198.18.0.0/15"),   // Benchmarking
		netip.MustParsePrefix("224.0.0.0/4"),     // Multicast
		netip.MustParsePrefix("240.0.0.0/4"),     // Reserved + limited broadcast
	}
	ipv6DisallowedPrefixes = []netip.Prefix{
		netip.MustParsePrefix("2001:2::/48"),   // Benchmarking
		netip.MustParsePrefix("2001:db8::/32"), // Documentation
		netip.MustParsePrefix("2002::/16"),     // 6to4
		netip.MustParsePrefix("3fff::/20"),     // Documentation
	}
	ipv6GlobalUnicastPrefix = netip.MustParsePrefix("2000::/3")
)

func isPublicPinnedIP(addr netip.Addr) bool {
	if !addr.IsValid() || addr.Zone() != "" {
		return false
	}
	if addr.Is4In6() {
		return false
	}
	if addr.Is4() {
		for _, prefix := range ipv4DisallowedPrefixes {
			if prefix.Contains(addr) {
				return false
			}
		}
		return true
	}
	if addr.Is6() {
		// Restrict IPv6 strictly to IANA Global Unicast (2000::/3), excluding ULA,
		// link-local, loopback, unspecified, multicast, and IPv4-mapped ranges.
		for _, prefix := range ipv6DisallowedPrefixes {
			if prefix.Contains(addr) {
				return false
			}
		}
		return ipv6GlobalUnicastPrefix.Contains(addr)
	}
	return false
}

func normalizePinnedNodeURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", fmt.Errorf("missing url")
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return "", fmt.Errorf("invalid url %q: %w", raw, err)
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "https" {
		return "", fmt.Errorf("unsupported url scheme %q (https required)", parsed.Scheme)
	}
	if parsed.User != nil {
		return "", fmt.Errorf("url %q must not contain credentials", raw)
	}
	if parsed.RawQuery != "" || parsed.Fragment != "" {
		return "", fmt.Errorf("url %q must not contain query or fragment", raw)
	}
	cleanPath := strings.TrimRight(parsed.Path, "/")
	if cleanPath != "" {
		return "", fmt.Errorf("url %q must not contain a path", raw)
	}

	hostname := parsed.Hostname()
	if hostname == "" {
		return "", fmt.Errorf("url %q missing host", raw)
	}
	addr, err := netip.ParseAddr(hostname)
	if err != nil {
		return "", fmt.Errorf("url %q must use a bare IP literal", raw)
	}
	if addr.Is6() != strings.HasPrefix(parsed.Host, "[") {
		return "", fmt.Errorf("url %q must bracket IPv6 only", raw)
	}
	if !isPublicPinnedIP(addr) {
		return "", fmt.Errorf("url %q must use a public IP address", raw)
	}

	portStr := parsed.Port()
	if portStr == "" {
		return "", fmt.Errorf("url %q must specify an explicit high port (1024..65535)", raw)
	}
	port, err := strconv.Atoi(portStr)
	if err != nil || strconv.Itoa(port) != portStr || port < 1024 || port > 65535 || port == 80 || port == 443 {
		return "", fmt.Errorf("url %q has invalid port %q (must be 1024..65535)", raw, portStr)
	}

	return "https://" + net.JoinHostPort(addr.String(), strconv.Itoa(port)), nil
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
	if scheme != "https" {
		return "", fmt.Errorf("unsupported url scheme %q (https required)", parsed.Scheme)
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
	if len(doc.PinnedNodes) == 0 {
		doc.PinnedNodes = nil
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
