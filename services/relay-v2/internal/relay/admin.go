package relay

import (
	"bytes"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

const (
	statusAuthCookieName = "ch_status_auth"
	maxAdminBodyBytes    = 64 * 1024
)

// AdminHandler returns the HTTP handler for --admin-listen.
// It serves /api/stats, /api/policy, /api/nodes, /api/hosts/{hostId}/disable|enable, and /status.
func (s *Server) AdminHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := r.URL.Path
		if p == "/status" || p == "/status/" {
			s.handleStatusPage(w, r)
			return
		}
		if strings.HasPrefix(p, "/api/") {
			if !s.authorizeAdminRequest(w, r) {
				return
			}
			switch {
			case p == "/api/stats":
				s.handleAdminStats(w, r)
				return
			case p == "/api/policy":
				s.handleAdminPolicy(w, r)
				return
			case p == "/api/nodes":
				s.handleAdminNodes(w, r)
				return
			case strings.HasPrefix(p, "/api/hosts/"):
				s.handleAdminHostAction(w, r)
				return
			}
		}
		writeAdminJSONError(w, http.StatusNotFound, "not found")
	})
}

func (s *Server) authorizeAdminRequest(w http.ResponseWriter, r *http.Request) bool {
	if s.cfg.AdminToken == "" {
		return true
	}
	auth := r.Header.Get("Authorization")
	const prefix = "Bearer "
	if len(auth) > len(prefix) && strings.EqualFold(auth[:len(prefix)], prefix) {
		provided := auth[len(prefix):]
		if subtle.ConstantTimeCompare([]byte(provided), []byte(s.cfg.AdminToken)) == 1 {
			return true
		}
	}
	w.Header().Set("WWW-Authenticate", `Bearer realm="CodexHost Relay Admin"`)
	writeAdminJSONError(w, http.StatusUnauthorized, "unauthorized")
	return false
}

func writeAdminJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeAdminJSONError(w http.ResponseWriter, status int, msg string) {
	writeAdminJSON(w, status, map[string]string{"error": msg})
}

func (s *Server) handleAdminStats(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		writeAdminJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}

	days := defaultStatsDays
	if rawDays := strings.TrimSpace(r.URL.Query().Get("days")); rawDays != "" {
		n, err := strconv.Atoi(rawDays)
		if err != nil || n < 1 || n > maxDailyBuckets {
			writeAdminJSONError(w, http.StatusBadRequest, "days must be an integer between 1 and 90")
			return
		}
		days = n
	}

	day := strings.TrimSpace(r.URL.Query().Get("day"))
	if day != "" {
		if _, err := time.Parse("2006-01-02", day); err != nil {
			writeAdminJSONError(w, http.StatusBadRequest, "day must be in YYYY-MM-DD format")
			return
		}
	}

	snap := s.StatsSnapshot(days, day, s.cfg.AdminHostStats)
	if r.Method == http.MethodHead {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.WriteHeader(http.StatusOK)
		return
	}
	writeAdminJSON(w, http.StatusOK, snap)
}

type policyUpdateRequest struct {
	RateBytesPerSec        *int64 `json:"rateBytesPerSec"`
	DailyQuotaBytes        *int64 `json:"dailyQuotaBytes"`
	AccountDailyQuotaBytes *int64 `json:"accountDailyQuotaBytes"`
	MonthlyQuotaBytes      *int64 `json:"monthlyQuotaBytes"`
	BillingDay             *int   `json:"billingDay"`
}

func (s *Server) handleAdminPolicy(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeAdminJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	defer func() { _ = r.Body.Close() }()

	dec := json.NewDecoder(io.LimitReader(r.Body, maxAdminBodyBytes))
	dec.DisallowUnknownFields()
	var req policyUpdateRequest
	if err := dec.Decode(&req); err != nil {
		writeAdminJSONError(w, http.StatusBadRequest, "invalid JSON policy payload: "+err.Error())
		return
	}
	if req.RateBytesPerSec != nil && *req.RateBytesPerSec < 0 {
		writeAdminJSONError(w, http.StatusBadRequest, "rateBytesPerSec must be >= 0")
		return
	}
	if req.DailyQuotaBytes != nil && *req.DailyQuotaBytes < 0 {
		writeAdminJSONError(w, http.StatusBadRequest, "dailyQuotaBytes must be >= 0")
		return
	}
	if req.AccountDailyQuotaBytes != nil && *req.AccountDailyQuotaBytes < 0 {
		writeAdminJSONError(w, http.StatusBadRequest, "accountDailyQuotaBytes must be >= 0")
		return
	}
	if req.MonthlyQuotaBytes != nil && *req.MonthlyQuotaBytes < 0 {
		writeAdminJSONError(w, http.StatusBadRequest, "monthlyQuotaBytes must be >= 0")
		return
	}
	if req.BillingDay != nil && *req.BillingDay != 0 {
		if err := ValidateBillingDay(*req.BillingDay); err != nil {
			writeAdminJSONError(w, http.StatusBadRequest, err.Error())
			return
		}
	}

	s.adminPolicyMu.Lock()
	updated, err := s.policy.UpdateLimitsWithAccountAndRun(
		req.RateBytesPerSec,
		req.DailyQuotaBytes,
		req.AccountDailyQuotaBytes,
		req.MonthlyQuotaBytes,
		req.BillingDay,
		func(committed PolicySnapshot) {
			s.stats.SetBillingDay(committed.BillingDay)
		},
	)
	if err != nil {
		s.adminPolicyMu.Unlock()
		writeAdminJSONError(w, http.StatusInternalServerError, "failed to persist policy: "+err.Error())
		return
	}
	s.EnforceActiveQuotas()
	s.adminPolicyMu.Unlock()
	writeAdminJSON(w, http.StatusOK, updated)
}

// AdminNodesResponse is the JSON payload returned by GET and PUT /api/nodes.
type AdminNodesResponse struct {
	Configured  bool              `json:"configured"`
	Version     int               `json:"version"`
	Updated     string            `json:"updated,omitempty"`
	Nodes       []NodeEntry       `json:"nodes"`
	PinnedNodes []PinnedNodeEntry `json:"pinnedNodes,omitempty"`
}

type adminNodesUpdateRequest struct {
	Version     *int                  `json:"version,omitempty"`
	Nodes       []rawNodeEntry        `json:"nodes"`
	PinnedNodes *[]rawPinnedNodeEntry `json:"pinnedNodes,omitempty"`
}

func (s *Server) handleAdminNodes(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet, http.MethodHead:
		configured := s.nodes.Configured()
		var resp AdminNodesResponse
		if !configured {
			resp = AdminNodesResponse{
				Configured: false,
				Version:    NodesCatalogVersion,
				Nodes:      []NodeEntry{},
			}
		} else {
			doc := s.nodes.Document()
			resp = AdminNodesResponse{
				Configured:  true,
				Version:     doc.Version,
				Updated:     doc.Updated,
				Nodes:       doc.Nodes,
				PinnedNodes: doc.PinnedNodes,
			}
		}
		if r.Method == http.MethodHead {
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			w.Header().Set("Cache-Control", "no-store")
			w.Header().Set("X-Content-Type-Options", "nosniff")
			w.WriteHeader(http.StatusOK)
			return
		}
		writeAdminJSON(w, http.StatusOK, resp)
		return
	case http.MethodPut:
		s.handleAdminNodesPut(w, r)
		return
	default:
		writeAdminJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
}

func (s *Server) handleAdminNodesPut(w http.ResponseWriter, r *http.Request) {
	if !s.nodes.Configured() {
		writeAdminJSONError(w, http.StatusConflict, ErrNodesFileNotConfigured.Error())
		return
	}
	if r.Body == nil {
		writeAdminJSONError(w, http.StatusBadRequest, "missing JSON nodes payload")
		return
	}
	defer func() { _ = r.Body.Close() }()

	raw, err := io.ReadAll(io.LimitReader(r.Body, maxAdminBodyBytes+1))
	if err != nil {
		writeAdminJSONError(w, http.StatusBadRequest, "failed to read request body")
		return
	}
	if len(raw) > maxAdminBodyBytes {
		writeAdminJSONError(w, http.StatusRequestEntityTooLarge, fmt.Sprintf("request body exceeds %d bytes", maxAdminBodyBytes))
		return
	}

	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	var req adminNodesUpdateRequest
	if err := dec.Decode(&req); err != nil {
		writeAdminJSONError(w, http.StatusBadRequest, "invalid JSON nodes payload: "+err.Error())
		return
	}
	if err := dec.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		writeAdminJSONError(w, http.StatusBadRequest, "invalid JSON nodes payload: trailing content")
		return
	}
	if req.Version != nil && *req.Version != NodesCatalogVersion {
		writeAdminJSONError(w, http.StatusBadRequest, fmt.Sprintf("unsupported catalog version %d", *req.Version))
		return
	}
	if req.Nodes == nil {
		writeAdminJSONError(w, http.StatusBadRequest, "nodes array is required")
		return
	}

	nodes, err := normalizeNodeEntries(req.Nodes)
	if err != nil {
		writeAdminJSONError(w, http.StatusBadRequest, err.Error())
		return
	}

	var pinnedNodesUpdate *[]PinnedNodeEntry
	if req.PinnedNodes != nil {
		validatedPinned, err := normalizePinnedNodeEntries(*req.PinnedNodes)
		if err != nil {
			writeAdminJSONError(w, http.StatusBadRequest, err.Error())
			return
		}
		if validatedPinned == nil {
			validatedPinned = []PinnedNodeEntry{}
		}
		pinnedNodesUpdate = &validatedPinned
	}

	allowEmptyParam := strings.TrimSpace(r.URL.Query().Get("allowEmpty"))
	allowEmpty := allowEmptyParam == "1" || strings.EqualFold(allowEmptyParam, "true")
	if len(nodes) == 0 {
		if !allowEmpty {
			writeAdminJSONError(w, http.StatusBadRequest, "nodes list cannot be empty (pass ?allowEmpty=1 to clear catalog)")
			return
		}
	} else {
		hasHealthy := false
		for _, n := range nodes {
			if n.Healthy {
				hasHealthy = true
				break
			}
		}
		if !hasHealthy {
			writeAdminJSONError(w, http.StatusBadRequest, "at least one node must have healthy=true")
			return
		}
	}

	saved, err := s.nodes.ReplaceCatalog(nodes, pinnedNodesUpdate)
	if err != nil {
		if errors.Is(err, ErrNodesFileNotConfigured) {
			writeAdminJSONError(w, http.StatusConflict, ErrNodesFileNotConfigured.Error())
			return
		}
		s.logOperationalError("admin nodes catalog write failed", err)
		writeAdminJSONError(w, http.StatusInternalServerError, "failed to persist nodes catalog")
		return
	}

	writeAdminJSON(w, http.StatusOK, AdminNodesResponse{
		Configured:  true,
		Version:     saved.Version,
		Updated:     saved.Updated,
		Nodes:       saved.Nodes,
		PinnedNodes: saved.PinnedNodes,
	})
}

type disableHostRequest struct {
	Reason string `json:"reason"`
}

func (s *Server) handleAdminHostAction(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeAdminJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	if !s.cfg.AdminHostStats {
		writeAdminJSONError(w, http.StatusForbidden, "admin host stats not enabled")
		return
	}

	rest := strings.TrimPrefix(r.URL.Path, "/api/hosts/")
	parts := strings.Split(rest, "/")
	if len(parts) != 2 || parts[0] == "" {
		writeAdminJSONError(w, http.StatusNotFound, "not found")
		return
	}
	hostID, err := url.PathUnescape(parts[0])
	if err != nil || strings.TrimSpace(hostID) == "" {
		writeAdminJSONError(w, http.StatusBadRequest, "invalid hostId")
		return
	}
	action := parts[1]

	switch action {
	case "disable":
		var req disableHostRequest
		if r.Body != nil {
			defer func() { _ = r.Body.Close() }()
			dec := json.NewDecoder(io.LimitReader(r.Body, maxAdminBodyBytes))
			if err := dec.Decode(&req); err != nil && !errors.Is(err, io.EOF) {
				writeAdminJSONError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
				return
			}
		}
		entry, err := s.policy.DisableHost(hostID, req.Reason)
		if err != nil {
			writeAdminJSONError(w, http.StatusInternalServerError, "failed to disable host: "+err.Error())
			return
		}
		s.DisconnectHost(hostID, CloseForbidden, "disabled")
		writeAdminJSON(w, http.StatusOK, map[string]any{
			"hostId":     hostID,
			"disabled":   true,
			"reason":     entry.Reason,
			"disabledAt": entry.DisabledAt,
		})
	case "enable":
		if err := s.policy.EnableHost(hostID); err != nil {
			writeAdminJSONError(w, http.StatusInternalServerError, "failed to enable host: "+err.Error())
			return
		}
		writeAdminJSON(w, http.StatusOK, map[string]any{
			"hostId":   hostID,
			"disabled": false,
		})
	default:
		writeAdminJSONError(w, http.StatusNotFound, "not found")
	}
}

func statusCookieValue(token string) string {
	sum := sha256.Sum256([]byte("codexhost-relay-v2-status-auth:" + token))
	return hex.EncodeToString(sum[:])
}

func isRequestHTTPS(r *http.Request) bool {
	return r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https")
}

// authorizeStatusRequest enforces optional --status-token via Basic Auth, cookie, or ?token= cookie exchange.
// Returns (allowed, redirected).
func (s *Server) authorizeStatusRequest(w http.ResponseWriter, r *http.Request) (bool, bool) {
	token := s.cfg.StatusToken
	if token == "" {
		return true, false
	}

	if _, password, ok := r.BasicAuth(); ok {
		if subtle.ConstantTimeCompare([]byte(password), []byte(token)) == 1 {
			return true, false
		}
	}

	expectedCookie := statusCookieValue(token)
	if c, err := r.Cookie(statusAuthCookieName); err == nil {
		if subtle.ConstantTimeCompare([]byte(c.Value), []byte(expectedCookie)) == 1 {
			return true, false
		}
	}

	if qToken := r.URL.Query().Get("token"); qToken != "" {
		if subtle.ConstantTimeCompare([]byte(qToken), []byte(token)) == 1 {
			http.SetCookie(w, &http.Cookie{
				Name:     statusAuthCookieName,
				Value:    expectedCookie,
				Path:     r.URL.Path,
				HttpOnly: true,
				SameSite: http.SameSiteStrictMode,
				Secure:   isRequestHTTPS(r),
				MaxAge:   30 * 24 * 3600,
			})
			w.Header().Set("Cache-Control", "no-store")
			http.Redirect(w, r, r.URL.Path, http.StatusSeeOther)
			return false, true
		}
	}

	w.Header().Set("WWW-Authenticate", `Basic realm="CodexHost Relay Status"`)
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(http.StatusUnauthorized)
	if r.Method == http.MethodGet {
		_, _ = w.Write([]byte("unauthorized\n"))
	}
	return false, false
}

// handleStatusPage serves the strictly aggregate-only, zero-JS HTML + inline SVG status page.
func (s *Server) handleStatusPage(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	allowed, redirected := s.authorizeStatusRequest(w, r)
	if redirected || !allowed {
		return
	}

	// CRITICAL PRIVACY INVARIANT: includeHosts is ALWAYS false on the status page,
	// even when --admin-host-stats is enabled for loopback ops.
	snap := s.StatsSnapshot(defaultStatsDays, "", false)

	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodHead {
		return
	}
	_, _ = io.WriteString(w, renderStatusHTML(snap))
}

func renderStatusHTML(snap StatsSnapshot) string {
	statusLabel := "Operational"
	statusClass := "badge-ok"
	if snap.CurrentMonth.Exceeded {
		statusLabel = "Monthly Quota Reached"
		statusClass = "badge-warn"
	} else if snap.CurrentMonth.Draining {
		statusLabel = fmt.Sprintf("Soft-Draining (≥%d%%)", snap.CurrentMonth.SoftThresholdPct)
		statusClass = "badge-soft"
	}

	var b strings.Builder
	b.Grow(12 * 1024)
	b.WriteString(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>CodexHost Relay v2 — Node Status</title>
<style>
:root{
  --bg:#f8f9fb;--surface:#ffffff;--surface-alt:#f3f4f7;--border:#e5e7eb;
  --text:#111827;--muted:#6b7280;--subtle:#9ca3af;
  --ok-bg:#ecfdf5;--ok-fg:#047857;--ok-dot:#10b981;
  --soft-bg:#fffbeb;--soft-fg:#b45309;--soft-dot:#f59e0b;
  --warn-bg:#fef2f2;--warn-fg:#b91c1c;--warn-dot:#ef4444;
  --up:#5e6ad2;--down:#22c55e;--track:#e5e7eb;--grid:#e5e7eb;
}
@media (prefers-color-scheme:dark){
  :root{
    --bg:#0d1015;--surface:#141821;--surface-alt:#1a1f2b;--border:#252c3a;
    --text:#f3f4f6;--muted:#9ca3af;--subtle:#6b7280;
    --ok-bg:#052e22;--ok-fg:#6ee7b7;--ok-dot:#34d399;
    --soft-bg:#3b2606;--soft-fg:#fcd34d;--soft-dot:#f59e0b;
    --warn-bg:#3b1114;--warn-fg:#fca5a5;--warn-dot:#f87171;
    --up:#5e6ad2;--down:#22c55e;--track:#252c3a;--grid:#252c3a;
  }
}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font-family:ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;line-height:1.5;-webkit-font-smoothing:antialiased}
.wrap{max-width:980px;margin:0 auto;padding:28px 20px 44px}
header{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;margin-bottom:22px}
.title-group{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
h1{margin:0;font-size:20px;font-weight:650;letter-spacing:-0.02em}
.pill{font-size:12px;font-weight:550;padding:3px 9px;border-radius:999px;border:1px solid var(--border);background:var(--surface);color:var(--muted);font-variant-numeric:tabular-nums}
.badge{display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:600;padding:4px 10px;border-radius:999px}
.badge-ok{background:var(--ok-bg);color:var(--ok-fg)}
.badge-soft{background:var(--soft-bg);color:var(--soft-fg)}
.badge-warn{background:var(--warn-bg);color:var(--warn-fg)}
.dot{width:7px;height:7px;border-radius:50%;background:currentColor}
.meta{font-size:12px;color:var(--muted);font-variant-numeric:tabular-nums}
.grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;margin-bottom:16px}
@media (max-width:760px){.grid{grid-template-columns:repeat(2,minmax(0,1fr))}}
.card{background:var(--surface);border:1px solid var(--border);border-radius:12px;padding:16px}
.kpi-label{font-size:12px;color:var(--muted);margin-bottom:6px;font-weight:500}
.kpi-value{font-size:24px;font-weight:650;letter-spacing:-0.02em;font-variant-numeric:tabular-nums;line-height:1.15}
.kpi-sub{font-size:12px;color:var(--muted);margin-top:6px;font-variant-numeric:tabular-nums}
.section{margin-bottom:16px}
.section-head{display:flex;align-items:baseline;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:12px}
h2{margin:0;font-size:14px;font-weight:650;letter-spacing:-0.01em}
.legend{display:flex;align-items:center;gap:14px;font-size:12px;color:var(--muted)}
.swatch{display:inline-block;width:10px;height:10px;border-radius:3px;margin-right:5px;vertical-align:-1px}
.bar-track{position:relative;height:10px;background:var(--track);border-radius:999px;overflow:hidden;margin:10px 0 8px}
.bar-fill{height:100%;border-radius:999px;background:var(--up)}
.bar-fill.soft{background:var(--soft-dot)}
.bar-fill.warn{background:var(--warn-dot)}
.bar-mark{position:absolute;top:0;bottom:0;width:2px;background:var(--soft-dot);opacity:0.7}
.kv-row{display:flex;flex-wrap:wrap;gap:16px;font-size:12.5px;color:var(--muted);font-variant-numeric:tabular-nums}
.kv-row strong{color:var(--text);font-weight:600}
.totals-grid{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:10px}
@media (max-width:760px){.totals-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}
.mini{background:var(--surface-alt);border-radius:8px;padding:10px 12px}
.mini-label{font-size:11px;color:var(--muted);margin-bottom:3px}
.mini-val{font-size:15px;font-weight:600;font-variant-numeric:tabular-nums}
.chart-wrap{width:100%;overflow-x:auto}
svg.chart{display:block;width:100%;height:auto;min-width:520px}
details{margin-top:12px;border-top:1px solid var(--border);padding-top:10px}
summary{cursor:pointer;font-size:13px;font-weight:600;color:var(--muted);user-select:none}
summary:hover{color:var(--text)}
.table-wrap{overflow-x:auto;margin-top:10px}
table{width:100%;border-collapse:collapse;font-size:12.5px;font-variant-numeric:tabular-nums}
th,td{padding:7px 8px;text-align:right;border-bottom:1px solid var(--border);white-space:nowrap}
th:first-child,td:first-child{text-align:left}
th{color:var(--muted);font-weight:600;font-size:11.5px}
tr:last-child td{border-bottom:none}
footer{margin-top:18px;font-size:12px;color:var(--muted);display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px}
</style>
</head>
<body>
<div class="wrap">
<header>
  <div class="title-group">
    <h1>CodexHost Relay v2</h1>
    <span class="badge `)
	b.WriteString(statusClass)
	b.WriteString(`"><span class="dot"></span>`)
	b.WriteString(statusLabel)
	b.WriteString(`</span>
    <span class="pill">v`)
	b.WriteString(html.EscapeString(snap.Version))
	b.WriteString(`</span>
  </div>
  <div class="meta">Node `)
	b.WriteString(html.EscapeString(snap.NodeID))
	b.WriteString(` &middot; Uptime `)
	b.WriteString(html.EscapeString(formatDurationHuman(snap.UptimeSeconds)))
	b.WriteString(`</div>
</header>

<section class="grid">
  <div class="card">
    <div class="kpi-label">Online Hosts</div>
    <div class="kpi-value">`)
	b.WriteString(strconv.Itoa(snap.Live.OnlineHosts))
	b.WriteString(`</div>
    <div class="kpi-sub">Peak `)
	b.WriteString(strconv.FormatInt(snap.Totals.PeakHosts, 10))
	b.WriteString(`</div>
  </div>
  <div class="card">
    <div class="kpi-label">Active Tunnels</div>
    <div class="kpi-value">`)
	b.WriteString(strconv.Itoa(snap.Live.ActivePairs))
	b.WriteString(`</div>
    <div class="kpi-sub">Standby `)
	b.WriteString(strconv.Itoa(snap.Live.StandbyConns))
	b.WriteString(`</div>
  </div>
  <div class="card">
    <div class="kpi-label">Connections</div>
    <div class="kpi-value">`)
	b.WriteString(strconv.FormatInt(snap.Live.ActiveConns, 10))
	b.WriteString(` <span style="font-size:14px;color:var(--muted);font-weight:500">/ `)
	b.WriteString(strconv.Itoa(snap.Live.MaxConns))
	b.WriteString(`</span></div>
    <div class="kpi-sub">Peak `)
	b.WriteString(strconv.FormatInt(snap.Totals.PeakConns, 10))
	b.WriteString(`</div>
  </div>
  <div class="card">
    <div class="kpi-label">Live Throughput</div>
    <div class="kpi-value">`)
	b.WriteString(html.EscapeString(formatBytesRate(snap.Live.TotalBps)))
	b.WriteString(`</div>
    <div class="kpi-sub">&uarr; `)
	b.WriteString(html.EscapeString(formatBytesRate(snap.Live.UploadBps)))
	b.WriteString(` &middot; &darr; `)
	b.WriteString(html.EscapeString(formatBytesRate(snap.Live.DownloadBps)))
	b.WriteString(`</div>
  </div>
</section>

<section class="card section">
  <div class="section-head">
    <h2>Billing Cycle (`)
	b.WriteString(html.EscapeString(snap.CurrentMonth.CycleStart))
	b.WriteString(` &ndash; `)
	b.WriteString(html.EscapeString(snap.CurrentMonth.CycleEnd))
	b.WriteString(` UTC)</h2>
    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">`)
	if snap.CurrentMonth.QuotaBytes > 0 && snap.CurrentMonth.Draining {
		b.WriteString(fmt.Sprintf(`<span class="badge badge-soft"><span class="dot"></span>Soft-Drain &ge;%d%%</span>`, snap.CurrentMonth.SoftThresholdPct))
	}
	b.WriteString(`<span class="pill">`)
	if snap.CurrentMonth.QuotaBytes > 0 {
		pct := float64(snap.CurrentMonth.Bytes) * 100.0 / float64(snap.CurrentMonth.QuotaBytes)
		b.WriteString(fmt.Sprintf("%s / %s (%.1f%%)",
			html.EscapeString(formatBytesHuman(snap.CurrentMonth.Bytes)),
			html.EscapeString(formatBytesHuman(snap.CurrentMonth.QuotaBytes)),
			pct,
		))
	} else {
		b.WriteString("Monthly Cap: Unlimited")
	}
	b.WriteString(`</span>
    </div>
  </div>`)

	if snap.CurrentMonth.QuotaBytes > 0 {
		pct := float64(snap.CurrentMonth.Bytes) * 100.0 / float64(snap.CurrentMonth.QuotaBytes)
		barPct := pct
		if barPct > 100 {
			barPct = 100
		}
		if barPct < 0 {
			barPct = 0
		}
		fillClass := "bar-fill"
		if snap.CurrentMonth.Exceeded {
			fillClass = "bar-fill warn"
		} else if snap.CurrentMonth.Draining {
			fillClass = "bar-fill soft"
		}
		b.WriteString(`<div class="bar-track"><div class="`)
		b.WriteString(fillClass)
		b.WriteString(`" style="width:`)
		b.WriteString(fmt.Sprintf("%.2f%%", barPct))
		b.WriteString(`"></div><div class="bar-mark" style="left:`)
		b.WriteString(strconv.Itoa(snap.CurrentMonth.SoftThresholdPct))
		b.WriteString(`%" title="Soft-drain threshold"></div></div>`)
	}

	b.WriteString(`<div class="kv-row">
    <span>Billing Day: <strong>`)
	b.WriteString(strconv.Itoa(snap.CurrentMonth.BillingDay))
	b.WriteString(`</strong></span>
    <span>Relay Total: <strong>`)
	b.WriteString(html.EscapeString(formatBytesHuman(snap.CurrentMonth.Bytes)))
	b.WriteString(`</strong></span>
    <span>Upload (Host &rarr; Client): <strong>`)
	b.WriteString(html.EscapeString(formatBytesHuman(snap.CurrentMonth.Upload)))
	b.WriteString(`</strong></span>
    <span>Download (Client &rarr; Host): <strong>`)
	b.WriteString(html.EscapeString(formatBytesHuman(snap.CurrentMonth.Download)))
	b.WriteString(`</strong></span>
    <span>Static / CDN: <strong>`)
	b.WriteString(html.EscapeString(formatBytesHuman(snap.CurrentMonth.CDNBytes)))
	b.WriteString(`</strong></span>`)
	if snap.CurrentMonth.QuotaBytes > 0 {
		rem := snap.CurrentMonth.QuotaBytes - snap.CurrentMonth.Bytes
		if rem < 0 {
			rem = 0
		}
		b.WriteString(`<span>Remaining: <strong>`)
		b.WriteString(html.EscapeString(formatBytesHuman(rem)))
		b.WriteString(`</strong></span><span>Soft-Drain: <strong>`)
		b.WriteString(strconv.Itoa(snap.CurrentMonth.SoftThresholdPct))
		b.WriteString(`%</strong></span>`)
	}
	b.WriteString(`</div>
</section>

<section class="card section">
  <div class="section-head">
    <h2>30-Day UTC Traffic</h2>
    <div class="legend">
      <span><span class="swatch" style="background:var(--up)"></span>Upload (Host &rarr; Client)</span>
      <span><span class="swatch" style="background:var(--down)"></span>Download (Client &rarr; Host)</span>
    </div>
  </div>
  <div class="chart-wrap">`)
	b.WriteString(renderDailyTrafficSVG(snap.Daily))
	b.WriteString(`</div>
  <details>
    <summary>Daily Breakdown (Last `)
	b.WriteString(strconv.Itoa(len(snap.Daily)))
	b.WriteString(` UTC Days)</summary>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Date (UTC)</th>
            <th>Total</th>
            <th>Upload</th>
            <th>Download</th>
            <th>CDN</th>
            <th>Tunnels</th>
            <th>Peak Hosts</th>
            <th>Peak Conns</th>
            <th>Quota Rejects</th>
          </tr>
        </thead>
        <tbody>`)
	for i := len(snap.Daily) - 1; i >= 0; i-- {
		d := snap.Daily[i]
		b.WriteString(`<tr><td>`)
		b.WriteString(html.EscapeString(d.Day))
		b.WriteString(`</td><td>`)
		b.WriteString(html.EscapeString(formatBytesHuman(d.Bytes)))
		b.WriteString(`</td><td>`)
		b.WriteString(html.EscapeString(formatBytesHuman(d.Upload)))
		b.WriteString(`</td><td>`)
		b.WriteString(html.EscapeString(formatBytesHuman(d.Download)))
		b.WriteString(`</td><td>`)
		b.WriteString(html.EscapeString(formatBytesHuman(d.CDNBytes)))
		b.WriteString(`</td><td>`)
		b.WriteString(strconv.FormatInt(d.Connections, 10))
		b.WriteString(`</td><td>`)
		b.WriteString(strconv.FormatInt(d.PeakHosts, 10))
		b.WriteString(`</td><td>`)
		b.WriteString(strconv.FormatInt(d.PeakConns, 10))
		b.WriteString(`</td><td>`)
		b.WriteString(strconv.FormatInt(d.QuotaCount, 10))
		b.WriteString(`</td></tr>`)
	}
	b.WriteString(`</tbody>
      </table>
    </div>
  </details>
</section>

<section class="card section">
  <div class="section-head">
    <h2>Lifetime Totals</h2>
    <span class="meta">Started `)
	b.WriteString(html.EscapeString(snap.StartedAt))
	b.WriteString(`</span>
  </div>
  <div class="totals-grid">
    <div class="mini"><div class="mini-label">Relay Bytes</div><div class="mini-val">`)
	b.WriteString(html.EscapeString(formatBytesHuman(snap.Totals.Bytes)))
	b.WriteString(`</div></div>
    <div class="mini"><div class="mini-label">Static / CDN</div><div class="mini-val">`)
	b.WriteString(html.EscapeString(formatBytesHuman(snap.Totals.CDNBytes)))
	b.WriteString(`</div></div>
    <div class="mini"><div class="mini-label">Paired Tunnels</div><div class="mini-val">`)
	b.WriteString(strconv.FormatInt(snap.Totals.Connections, 10))
	b.WriteString(`</div></div>
    <div class="mini"><div class="mini-label">Host Online Time</div><div class="mini-val">`)
	b.WriteString(html.EscapeString(formatDurationHuman(snap.Totals.OnlineMs / 1000)))
	b.WriteString(`</div></div>
    <div class="mini"><div class="mini-label">Quota Rejects</div><div class="mini-val">`)
	b.WriteString(strconv.FormatInt(snap.Totals.QuotaCount, 10))
	b.WriteString(`</div></div>
  </div>
</section>

<footer>
  <span>Aggregate node metrics only &mdash; zero host IDs, zero client IPs, end-to-end encrypted relay.</span>
  <span>Per-host rate: `)
	if snap.Policy.RateBytesPerSec > 0 {
		b.WriteString(html.EscapeString(formatBytesRate(snap.Policy.RateBytesPerSec)))
	} else {
		b.WriteString("unlimited")
	}
	b.WriteString(` &middot; Per-host daily cap: `)
	if snap.Policy.DailyQuotaBytes > 0 {
		b.WriteString(html.EscapeString(formatBytesHuman(snap.Policy.DailyQuotaBytes)))
	} else {
		b.WriteString("unlimited")
	}
	b.WriteString(`</span>
</footer>
</div>
</body>
</html>
`)
	return b.String()
}

func renderDailyTrafficSVG(daily []DailyStats) string {
	const (
		width  = 900.0
		height = 210.0
		padL   = 62.0
		padR   = 12.0
		padT   = 14.0
		padB   = 28.0
	)
	plotW := width - padL - padR
	plotH := height - padT - padB

	var maxBytes int64
	for _, d := range daily {
		total := d.Upload + d.Download
		if total > maxBytes {
			maxBytes = total
		}
	}
	if maxBytes <= 0 {
		maxBytes = 1024
	}

	var b strings.Builder
	b.Grow(4096)
	b.WriteString(fmt.Sprintf(`<svg class="chart" viewBox="0 0 %.0f %.0f" role="img" aria-label="30-day relay traffic">`, width, height))

	// Horizontal gridlines (0%, 50%, 100%).
	for _, frac := range []float64{0, 0.5, 1.0} {
		y := padT + plotH*(1-frac)
		val := int64(float64(maxBytes) * frac)
		b.WriteString(fmt.Sprintf(`<line x1="%.1f" y1="%.1f" x2="%.1f" y2="%.1f" stroke="var(--grid)" stroke-width="1"/>`, padL, y, width-padR, y))
		b.WriteString(fmt.Sprintf(`<text x="%.1f" y="%.1f" text-anchor="end" font-size="10.5" fill="var(--muted)">%s</text>`,
			padL-8, y+3.5, html.EscapeString(formatBytesHuman(val))))
	}

	n := len(daily)
	if n > 0 {
		step := plotW / float64(n)
		barW := step * 0.68
		if barW < 4 {
			barW = 4
		}
		if barW > 22 {
			barW = 22
		}

		for i, d := range daily {
			x := padL + float64(i)*step + (step-barW)/2
			upH := (float64(d.Upload) / float64(maxBytes)) * plotH
			downH := (float64(d.Download) / float64(maxBytes)) * plotH

			total := d.Upload + d.Download
			tip := fmt.Sprintf("%s: %s total (upload %s, download %s)",
				d.Day, formatBytesHuman(total), formatBytesHuman(d.Upload), formatBytesHuman(d.Download))

			b.WriteString(`<g><title>`)
			b.WriteString(html.EscapeString(tip))
			b.WriteString(`</title>`)

			// Stacked: download on bottom (green), upload on top (purple).
			baseY := padT + plotH
			if downH > 0 {
				if downH < 1.5 {
					downH = 1.5
				}
				yDown := baseY - downH
				b.WriteString(fmt.Sprintf(`<rect x="%.1f" y="%.1f" width="%.1f" height="%.1f" rx="2" fill="var(--down)"/>`,
					x, yDown, barW, downH))
				baseY = yDown
			}
			if upH > 0 {
				if upH < 1.5 {
					upH = 1.5
				}
				yUp := baseY - upH
				if yUp < padT {
					upH = baseY - padT
					yUp = padT
				}
				b.WriteString(fmt.Sprintf(`<rect x="%.1f" y="%.1f" width="%.1f" height="%.1f" rx="2" fill="var(--up)"/>`,
					x, yUp, barW, upH))
			}
			if total == 0 {
				b.WriteString(fmt.Sprintf(`<rect x="%.1f" y="%.1f" width="%.1f" height="2" rx="1" fill="var(--track)"/>`,
					x, padT+plotH-2, barW))
			}
			b.WriteString(`</g>`)

			// X-axis date ticks at start, middle, end (and ~every 7 days).
			showTick := i == 0 || i == n-1 || (n >= 10 && i%(n/4) == 0 && n-1-i > 2)
			if showTick {
				label := d.Day
				if len(label) == 10 {
					label = label[5:] // MM-DD
				}
				b.WriteString(fmt.Sprintf(`<text x="%.1f" y="%.1f" text-anchor="middle" font-size="10.5" fill="var(--muted)">%s</text>`,
					x+barW/2, height-8, html.EscapeString(label)))
			}
		}
	}

	b.WriteString(`</svg>`)
	return b.String()
}

func formatBytesHuman(n int64) string {
	if n < 0 {
		n = 0
	}
	const (
		kb = 1000.0
		mb = 1000.0 * kb
		gb = 1000.0 * mb
		tb = 1000.0 * gb
	)
	f := float64(n)
	switch {
	case f >= tb:
		return fmt.Sprintf("%.2f TB", f/tb)
	case f >= gb:
		return fmt.Sprintf("%.2f GB", f/gb)
	case f >= mb:
		return fmt.Sprintf("%.2f MB", f/mb)
	case f >= kb:
		return fmt.Sprintf("%.1f KB", f/kb)
	default:
		return fmt.Sprintf("%d B", n)
	}
}

func formatBytesRate(bps int64) string {
	return formatBytesHuman(bps) + "/s"
}

func formatDurationHuman(seconds int64) string {
	if seconds <= 0 {
		return "0m"
	}
	days := seconds / 86400
	hours := (seconds % 86400) / 3600
	mins := (seconds % 3600) / 60
	secs := seconds % 60
	switch {
	case days > 0:
		return fmt.Sprintf("%dd %dh %dm", days, hours, mins)
	case hours > 0:
		return fmt.Sprintf("%dh %dm", hours, mins)
	case mins > 0:
		return fmt.Sprintf("%dm %ds", mins, secs)
	default:
		return fmt.Sprintf("%ds", secs)
	}
}
