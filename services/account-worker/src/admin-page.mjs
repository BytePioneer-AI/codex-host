import { ADMIN_ARTIFACTS_CLIENT_JS, ADMIN_ARTIFACTS_CSS } from "./admin-artifacts-panel.mjs";
import { ASSETS } from "./page-layout.mjs";

const ANALYTICS_DASHBOARD_URL = "https://ext-stats.chost.dev/dashboard";

function safeJsonForScript(value) {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

export function renderAdminHtml({
  authenticated = false,
  hasUserAdminList = false,
  csrfToken = "",
  adminUser = null,
  relayAdminUrl = "",
}) {
  const boot = safeJsonForScript({
    authenticated,
    hasUserAdminList,
    csrfToken,
    adminUser,
    analyticsUrl: ANALYTICS_DASHBOARD_URL,
    relayAdminUrl: authenticated ? relayAdminUrl : "",
  });

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex,nofollow" />
  <meta name="color-scheme" content="light dark" />
  <link rel="icon" type="image/png" href="${ASSETS.icon}" />
  <title>CodexHost 用户管理后台</title>
  <style>
    :root {
      --bg: #f6f8fa;
      --surface: #ffffff;
      --surface-muted: #f1f4f7;
      --surface-elev: rgba(255, 255, 255, 0.9);
      --border: #dde3e9;
      --border-soft: rgba(17, 24, 39, 0.08);
      --text: #161b22;
      --muted: #5a6573;
      --subtle: #7e8997;
      --accent: #1f5c63;
      --accent-hover: #184a50;
      --accent-ink: #ffffff;
      --accent-soft: rgba(31, 92, 99, 0.11);
      --green: #16794c;
      --green-soft: rgba(22, 121, 76, 0.12);
      --amber: #a66a00;
      --amber-soft: rgba(166, 106, 0, 0.13);
      --indigo: #4b55c4;
      --indigo-soft: rgba(75, 85, 196, 0.12);
      --danger: #c63643;
      --danger-hover: #ad2a36;
      --danger-soft: rgba(198, 54, 67, 0.1);
      --danger-border: rgba(198, 54, 67, 0.28);
      --radius: 12px;
      --shadow: 0 1px 2px rgba(15, 23, 42, 0.04), 0 6px 18px -12px rgba(15, 23, 42, 0.09);
      --shadow-drawer: -8px 0 32px rgba(15, 23, 42, 0.14);
    }
    @media (prefers-color-scheme: dark) {
      :root:not([data-theme="light"]) {
        --bg: #0c1015;
        --surface: #131921;
        --surface-muted: #1a222d;
        --surface-elev: rgba(19, 25, 33, 0.88);
        --border: #25303f;
        --border-soft: rgba(240, 246, 252, 0.07);
        --text: #e9eef4;
        --muted: #909cab;
        --subtle: #677485;
        --accent: #5ac4b4;
        --accent-hover: #49b2a2;
        --accent-ink: #0a1416;
        --accent-soft: rgba(90, 196, 180, 0.14);
        --green: #45c486;
        --green-soft: rgba(69, 196, 134, 0.14);
        --amber: #e2b14a;
        --amber-soft: rgba(226, 177, 74, 0.15);
        --indigo: #8d96f8;
        --indigo-soft: rgba(141, 150, 248, 0.16);
        --danger: #f06d77;
        --danger-hover: #dc5863;
        --danger-soft: rgba(240, 109, 119, 0.14);
        --danger-border: rgba(240, 109, 119, 0.3);
        --shadow: 0 2px 8px rgba(0, 0, 0, 0.32);
        --shadow-drawer: -10px 0 36px rgba(0, 0, 0, 0.55);
      }
    }
    :root[data-theme="dark"] {
      --bg: #0c1015;
      --surface: #131921;
      --surface-muted: #1a222d;
      --surface-elev: rgba(19, 25, 33, 0.88);
      --border: #25303f;
      --border-soft: rgba(240, 246, 252, 0.07);
      --text: #e9eef4;
      --muted: #909cab;
      --subtle: #677485;
      --accent: #5ac4b4;
      --accent-hover: #49b2a2;
      --accent-ink: #0a1416;
      --accent-soft: rgba(90, 196, 180, 0.14);
      --green: #45c486;
      --green-soft: rgba(69, 196, 134, 0.14);
      --amber: #e2b14a;
      --amber-soft: rgba(226, 177, 74, 0.15);
      --indigo: #8d96f8;
      --indigo-soft: rgba(141, 150, 248, 0.16);
      --danger: #f06d77;
      --danger-hover: #dc5863;
      --danger-soft: rgba(240, 109, 119, 0.14);
      --danger-border: rgba(240, 109, 119, 0.3);
      --shadow: 0 2px 8px rgba(0, 0, 0, 0.32);
      --shadow-drawer: -10px 0 36px rgba(0, 0, 0, 0.55);
    }

    *, *::before, *::after { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100dvh;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Segoe UI Variable", "Segoe UI", "Microsoft YaHei UI", sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
    }

    .container { max-width: 1320px; margin: 0 auto; padding: 0 22px 56px; }
    .topbar-wrap {
      position: sticky; top: 0; z-index: 40;
      background: var(--surface-elev);
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
      border-bottom: 1px solid var(--border-soft);
      margin: 0 -22px 20px;
      padding: 11px 22px;
    }
    .topbar {
      max-width: 1276px; margin: 0 auto;
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px;
    }
    .topbar-left { display: flex; flex-wrap: wrap; align-items: center; gap: 14px; }
    .brand { display: inline-flex; align-items: center; gap: 9px; text-decoration: none; color: var(--text); }
    .brand img { width: 24px; height: 24px; border-radius: 6px; display: block; }
    .brand h1 { font-size: 16px; margin: 0; font-weight: 650; letter-spacing: -0.02em; }

    /* Two-way console switcher shared with ext-stats */
    .console-switch {
      display: inline-flex; align-items: center; gap: 2px;
      background: var(--surface-muted); border: 1px solid var(--border);
      border-radius: 9px; padding: 2px;
    }
    .console-switch a, .console-switch span {
      display: inline-flex; align-items: center; gap: 6px;
      padding: 4px 11px; border-radius: 7px; font-size: 12.5px; font-weight: 550;
      text-decoration: none; white-space: nowrap; transition: background 120ms, color 120ms;
    }
    .console-switch .sw-ico { font-style: normal; padding: 0; font-size: 13px; line-height: 1; }
    .console-switch .active {
      background: var(--surface); color: var(--text);
      box-shadow: 0 1px 2px rgba(15, 23, 42, 0.08);
    }
    .console-switch a { color: var(--muted); }
    .console-switch a:hover { color: var(--text); }

    .controls { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
    .btn {
      display: inline-flex; align-items: center; justify-content: center; gap: 6px;
      border: 1px solid var(--border); background: var(--surface); color: var(--text);
      padding: 5px 11px; border-radius: 8px; font-size: 12.5px; font-weight: 500;
      font-family: inherit; cursor: pointer; text-decoration: none; white-space: nowrap;
      transition: background 120ms, border-color 120ms, color 120ms;
    }
    .btn:hover { background: var(--surface-muted); }
    .btn:disabled { opacity: 0.52; cursor: not-allowed; }
    .btn.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-ink); font-weight: 600; }
    .btn.primary:hover { background: var(--accent-hover); border-color: var(--accent-hover); }
    .btn.danger { background: var(--danger); border-color: var(--danger); color: #fff; }
    .btn.danger:hover { background: var(--danger-hover); border-color: var(--danger-hover); }
    .btn.danger-outline { background: transparent; border-color: var(--danger-border); color: var(--danger); }
    .btn.danger-outline:hover { background: var(--danger-soft); border-color: var(--danger); }
    .btn.sm { padding: 4px 9px; font-size: 12px; }

    /* KPI Row */
    .kpi-grid {
      display: grid; grid-template-columns: repeat(5, minmax(0, 1fr));
      gap: 12px; margin-bottom: 18px;
    }
    .card {
      background: var(--surface); border: 1px solid var(--border);
      border-radius: var(--radius); box-shadow: var(--shadow); min-width: 0;
    }
    .kpi-card { padding: 15px 16px; display: flex; flex-direction: column; gap: 4px; }
    .kpi-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
    .kpi-label { font-size: 12px; color: var(--muted); font-weight: 500; }
    .kpi-val {
      font-size: 24px; font-weight: 700; letter-spacing: -0.025em; line-height: 1.2;
      font-variant-numeric: tabular-nums; margin: 2px 0;
    }
    .kpi-sub { font-size: 12px; color: var(--muted); font-variant-numeric: tabular-nums; }
    .oauth-pills { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 4px; }
    .mini-pill {
      display: inline-flex; align-items: center; gap: 4px;
      padding: 2px 7px; border-radius: 6px; background: var(--surface-muted);
      font-size: 11.5px; color: var(--text); font-variant-numeric: tabular-nums;
    }
    .mini-pill span { color: var(--muted); }

    /* Toolbar & Table */
    .panel { overflow: hidden; }
    .toolbar {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px;
      padding: 14px 16px; border-bottom: 1px solid var(--border-soft);
    }
    .filters { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; flex: 1; min-width: 240px; }
    .input, .select, .textarea {
      border: 1px solid var(--border); background: var(--bg); color: var(--text);
      border-radius: 8px; padding: 6px 10px; font-size: 13px; font-family: inherit;
    }
    .input:focus, .select:focus, .textarea:focus { outline: none; border-color: var(--accent); }
    .search-input { width: 260px; max-width: 100%; }
    .count-meta { font-size: 12.5px; color: var(--muted); font-variant-numeric: tabular-nums; }

    .table-wrap { overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { padding: 11px 14px; text-align: left; border-bottom: 1px solid var(--border-soft); vertical-align: middle; }
    th { font-size: 11.5px; font-weight: 600; color: var(--muted); white-space: nowrap; background: var(--surface-muted); }
    th.num, td.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
    tbody tr.user-row { cursor: pointer; transition: background 100ms; }
    tbody tr.user-row:hover { background: var(--surface-muted); }
    tbody tr.user-row.selected { background: var(--accent-soft); }

    .user-cell { display: flex; align-items: center; gap: 10px; min-width: 210px; }
    .avatar {
      width: 32px; height: 32px; border-radius: 999px; flex: none; overflow: hidden;
      display: inline-flex; align-items: center; justify-content: center;
      background: linear-gradient(135deg, #245d63, #173d42); color: #fff;
      font-size: 12px; font-weight: 650; border: 1px solid var(--border-soft);
    }
    .avatar img { width: 100%; height: 100%; object-fit: cover; display: block; }
    .user-meta { min-width: 0; }
    .user-name-line { display: flex; align-items: center; gap: 6px; }
    .user-name { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 220px; }
    .note-dot {
      display: inline-block; width: 6px; height: 6px; border-radius: 50%;
      background: var(--amber); flex: none;
    }
    .user-sub {
      font-size: 12px; color: var(--muted); overflow: hidden; text-overflow: ellipsis;
      white-space: nowrap; max-width: 260px;
    }
    .mono { font-family: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace; font-size: 11.5px; }

    .badge {
      display: inline-flex; align-items: center; gap: 5px;
      padding: 2px 8px; border-radius: 6px; font-size: 11.5px; font-weight: 600;
      white-space: nowrap;
    }
    .badge.free { background: var(--surface-muted); color: var(--muted); }
    .badge.pro { background: var(--accent-soft); color: var(--accent); }
    .badge.sponsor { background: var(--amber-soft); color: var(--amber); }
    .badge.team { background: var(--indigo-soft); color: var(--indigo); }
    .badge.active { background: var(--green-soft); color: var(--green); }
    .badge.disabled { background: var(--danger-soft); color: var(--danger); }
    .badge.provider { background: var(--surface-muted); color: var(--text); font-weight: 500; }
    .dot { width: 6px; height: 6px; border-radius: 50%; display: inline-block; flex: none; }
    .dot.ok { background: var(--green); }
    .dot.off { background: var(--subtle); }
    .tag-row { display: flex; flex-wrap: wrap; gap: 4px; }
    .time-stack { display: flex; flex-direction: column; align-items: flex-end; gap: 1px; line-height: 1.35; }
    .time-sub { font-size: 11.5px; color: var(--muted); }

    .pager {
      display: flex; align-items: center; justify-content: space-between; gap: 12px;
      padding: 12px 16px; border-top: 1px solid var(--border-soft); font-size: 12.5px; color: var(--muted);
    }
    .pager-btns { display: flex; align-items: center; gap: 8px; }
    .empty { padding: 36px 16px; text-align: center; color: var(--muted); font-size: 13.5px; }

    /* Slide-over detail drawer */
    .drawer-backdrop {
      position: fixed; inset: 0; z-index: 60;
      background: rgba(8, 12, 18, 0.42);
      display: none; justify-content: flex-end;
    }
    .drawer-backdrop.open { display: flex; }
    .drawer {
      width: 500px; max-width: 100vw; height: 100%;
      background: var(--surface); border-left: 1px solid var(--border);
      box-shadow: var(--shadow-drawer);
      display: flex; flex-direction: column; overflow: hidden;
    }
    .drawer-head {
      padding: 18px 20px; border-bottom: 1px solid var(--border-soft);
      display: flex; align-items: flex-start; justify-content: space-between; gap: 12px;
    }
    .drawer-body { flex: 1; overflow-y: auto; padding: 18px 20px 32px; display: flex; flex-direction: column; gap: 20px; }
    .drawer-sec { border-top: 1px solid var(--border-soft); padding-top: 16px; }
    .drawer-sec:first-child { border-top: 0; padding-top: 0; }
    .sec-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 10px; }
    .sec-head h3 { margin: 0; font-size: 13.5px; font-weight: 650; }
    .field-row { display: flex; flex-direction: column; gap: 6px; margin-bottom: 10px; }
    .field-row label { font-size: 12px; color: var(--muted); font-weight: 550; }
    .textarea { width: 100%; min-height: 76px; resize: vertical; line-height: 1.45; }

    .item-card {
      padding: 10px 12px; border-radius: 9px; border: 1px solid var(--border-soft);
      background: var(--bg); display: flex; align-items: center; justify-content: space-between; gap: 10px;
      margin-bottom: 8px;
    }
    .item-card:last-child { margin-bottom: 0; }
    .item-main { min-width: 0; flex: 1; }
    .item-title { font-size: 13px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .item-sub { font-size: 11.5px; color: var(--muted); font-variant-numeric: tabular-nums; margin-top: 2px; }

    .danger-box {
      padding: 13px 14px; border-radius: 10px;
      border: 1px solid var(--danger-border); background: var(--danger-soft);
      display: flex; flex-direction: column; gap: 10px;
    }
    .danger-box p { margin: 0; font-size: 12.5px; color: var(--text); }
    .toast {
      position: fixed; right: 20px; bottom: 20px; z-index: 80;
      padding: 10px 14px; border-radius: 9px; font-size: 13px; font-weight: 500;
      background: var(--text); color: var(--surface); box-shadow: 0 8px 24px rgba(0,0,0,0.24);
      opacity: 0; pointer-events: none; transition: opacity 150ms;
    }
    .toast.show { opacity: 1; }

    /* Token login fallback */
    .auth-shell { min-height: 100dvh; display: flex; align-items: center; justify-content: center; padding: 20px; }
    .auth-card { width: 100%; max-width: 390px; padding: 24px; }
    .auth-card h1 { font-size: 18px; margin: 0 0 6px; }
    .auth-card p { font-size: 13px; color: var(--muted); margin: 0 0 14px; }
    .auth-card .input { width: 100%; padding: 9px 11px; margin-bottom: 12px; font-size: 14px; }
    .err-text { color: var(--danger); font-size: 12.5px; margin-top: 8px; }

    @media (max-width: 1100px) {
      .kpi-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); }
    }
    @media (max-width: 720px) {
      .container { padding: 0 12px 40px; }
      .topbar-wrap { margin: 0 -12px 14px; padding: 10px 12px; }
      .kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .search-input { width: 100%; }
    }
${ADMIN_ARTIFACTS_CSS}
  </style>
</head>
<body>
  <div id="app"></div>
  <div id="toast" class="toast" role="status" aria-live="polite"></div>
  <script>
    const BOOT = ${boot};
    function readViewFromHash() {
      return window.location.hash === "#artifacts" ? "artifacts" : "users";
    }

    function syncHashForView(view) {
      const targetHash = view === "artifacts" ? "#artifacts" : "";
      if (window.location.hash === targetHash) return;
      try {
        window.history.replaceState(
          null,
          "",
          targetHash || (window.location.pathname + window.location.search),
        );
      } catch {}
    }

    const state = {
      authenticated: BOOT.authenticated,
      csrfToken: BOOT.csrfToken || "",
      adminUser: BOOT.adminUser || null,
      relayAdminUrl: BOOT.relayAdminUrl || "",
      activeView: readViewFromHash(),
      overview: null,
      users: { items: [], total: 0, page: 1, pageSize: 25, totalPages: 1 },
      q: "",
      tier: "all",
      status: "all",
      provider: "all",
      loading: false,
      error: "",
      selectedUserId: null,
      detail: null,
      detailLoading: false,
      drawerArtifacts: null,
      drawerArtifactsLoading: false,
      drawerArtifactsError: "",
      drawerQuotaEditOpen: false,
      drawerDeleteOpen: false,
      drawerDeleteConfirm: "",
    };

    const $ = (id) => document.getElementById(id);
    const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c]));
    const fmt = (n) => Number(n || 0).toLocaleString("en-US");

    function fmtBytes(bytes) {
      const b = Number(bytes || 0);
      if (b <= 0) return "—";
      if (b < 1024) return b + " B";
      if (b < 1024 * 1024) return (b / 1024).toFixed(1).replace(/\\.0$/, "") + " KB";
      return (b / (1024 * 1024)).toFixed(2).replace(/\\.00$/, "") + " MB";
    }

    function fmtDate(ts) {
      if (!ts) return "—";
      const d = new Date(Number(ts));
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, "0");
      const day = String(d.getDate()).padStart(2, "0");
      return y + "-" + m + "-" + day;
    }

    function fmtRelative(ts) {
      if (!ts) return "—";
      const diff = Math.max(0, Date.now() - Number(ts));
      const mins = Math.floor(diff / 60000);
      if (mins < 1) return "刚刚";
      if (mins < 60) return mins + " 分钟前";
      const hrs = Math.floor(mins / 60);
      if (hrs < 24) return hrs + " 小时前";
      const days = Math.floor(hrs / 24);
      if (days < 30) return days + " 天前";
      return fmtDate(ts);
    }

    function fmtProvider(p) {
      const k = String(p || "").toLowerCase();
      if (k === "github") return "GitHub";
      if (k === "google") return "Google";
      if (k === "apple") return "Apple";
      return String(p || "");
    }

    function initials(name, email) {
      const src = String(name || email || "C").trim();
      const parts = src.split(/\\s+/).filter(Boolean);
      return (parts.length >= 2 ? parts[0][0] + parts[1][0] : src.slice(0, 2)).toUpperCase();
    }

    let toastTimer = null;
    function showToast(msg) {
      const el = $("toast");
      if (!el) return;
      el.textContent = msg;
      el.classList.add("show");
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => el.classList.remove("show"), 2400);
    }

    async function apiFetch(path, opts = {}) {
      const headers = Object.assign({}, opts.headers || {});
      const method = (opts.method || "GET").toUpperCase();
      if (method !== "GET" && method !== "HEAD" && state.csrfToken) {
        headers["x-csrf-token"] = state.csrfToken;
      }
      if (opts.body !== undefined && !headers["content-type"]) {
        headers["content-type"] = "application/json";
      }
      const res = await fetch(path, {
        method,
        headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      });
      const json = await res.json().catch(() => ({}));
      if (res.status === 401) {
        state.authenticated = false;
        render();
        throw new Error("登录状态已失效");
      }
      if (!res.ok) {
        throw new Error(json.error || "HTTP " + res.status);
      }
      return json;
    }

    async function loadOverview() {
      state.overview = await apiFetch("/v1/admin/overview");
    }

    async function loadUsers(page = state.users.page) {
      const qs = new URLSearchParams({
        page: String(page),
        pageSize: String(state.users.pageSize),
        tier: state.tier,
        status: state.status,
        provider: state.provider,
      });
      if (state.q.trim()) qs.set("q", state.q.trim());
      state.users = await apiFetch("/v1/admin/users?" + qs.toString());
    }

    async function loadAll(page = state.users.page) {
      state.loading = true;
      state.error = "";
      renderMain();
      try {
        await Promise.all([loadOverview(), loadUsers(page)]);
      } catch (err) {
        state.error = "加载失败：" + (err?.message || err);
      } finally {
        state.loading = false;
        renderMain();
      }
    }

    async function openUserDrawer(userId) {
      state.selectedUserId = userId;
      state.detail = null;
      state.detailLoading = true;
      state.drawerArtifacts = null;
      state.drawerArtifactsLoading = true;
      state.drawerArtifactsError = "";
      state.drawerQuotaEditOpen = false;
      state.drawerDeleteOpen = false;
      state.drawerDeleteConfirm = "";
      renderMain();
      loadDrawerUserArtifacts(userId);
      try {
        state.detail = await apiFetch("/v1/admin/users/" + encodeURIComponent(userId));
      } catch (err) {
        showToast("加载用户详情失败：" + (err?.message || err));
        state.selectedUserId = null;
      } finally {
        state.detailLoading = false;
        renderMain();
      }
    }

    function closeDrawer() {
      state.selectedUserId = null;
      state.detail = null;
      state.drawerArtifacts = null;
      state.drawerArtifactsLoading = false;
      state.drawerArtifactsError = "";
      state.drawerQuotaEditOpen = false;
      state.drawerDeleteOpen = false;
      state.drawerDeleteConfirm = "";
      renderMain();
    }

${ADMIN_ARTIFACTS_CLIENT_JS}

    function renderLogin() {
      $("app").innerHTML = \`
        <div class="auth-shell">
          <div class="card auth-card">
            <div class="brand" style="margin-bottom:14px;">
              <img src="${ASSETS.icon}" alt="CodexHost" />
              <h1>CodexHost 用户管理后台</h1>
            </div>
            <p>请输入管理员 Token 登录，或使用管理员账号登录后直接访问。</p>
            <form id="admin-login-form">
              <input id="admin-token-input" class="input" type="password" autocomplete="current-password" placeholder="ADMIN_TOKEN" required />
              <button class="btn primary" style="width:100%;padding:8px 12px;" type="submit">进入管理后台</button>
            </form>
            \${BOOT.hasUserAdminList ? '<div style="margin-top:12px;text-align:center;"><a class="btn" style="width:100%;" href="/login?next=/admin">使用 OAuth 管理员账号登录</a></div>' : ""}
            \${state.error ? '<div class="err-text">' + esc(state.error) + '</div>' : ""}
          </div>
        </div>\`;
      $("admin-login-form")?.addEventListener("submit", async (e) => {
        e.preventDefault();
        const token = $("admin-token-input").value.trim();
        state.error = "";
        try {
          const res = await fetch("/v1/admin/auth", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ token }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            state.error = "Token 无效，请重试";
            renderLogin();
            return;
          }
          state.authenticated = true;
          state.csrfToken = data.csrfToken || "";
          state.relayAdminUrl = data.relayAdminUrl || "";
          if (state.activeView === "artifacts") {
            await Promise.all([loadAll(1), loadArtifactsAll()]);
          } else {
            await loadAll(1);
          }
        } catch (err) {
          state.error = "登录失败：" + (err?.message || err);
          renderLogin();
        }
      });
    }

    function renderDrawer() {
      if (!state.selectedUserId) return "";
      const det = state.detail;
      const u = det?.user;
      if (state.detailLoading || !u) {
        return \`<div class="drawer-backdrop open" id="drawer-backdrop">
          <aside class="drawer"><div class="drawer-head"><strong>加载中...</strong><button class="btn sm" id="close-drawer">关闭</button></div><div class="empty">正在读取用户详情...</div></aside>
        </div>\`;
      }
      const isDisabled = u.disabledAt !== null && u.disabledAt !== undefined;
      const safeAvatar = u.avatarUrl && /^https?:\\/\\//i.test(u.avatarUrl) ? u.avatarUrl : "";
      const coveredSessions = new Set((det.devices || []).map((d) => d.sessionId).filter(Boolean));
      const standaloneSessions = (det.sessions || []).filter((s) => !coveredSessions.has(s.id));

      return \`<div class="drawer-backdrop open" id="drawer-backdrop">
        <aside class="drawer" role="dialog" aria-label="用户详情">
          <div class="drawer-head">
            <div class="user-cell" style="min-width:0;">
              <div class="avatar">\${safeAvatar ? '<img src="' + esc(safeAvatar) + '" alt="" referrerpolicy="no-referrer" />' : esc(initials(u.displayName, u.email))}</div>
              <div class="user-meta">
                <div class="user-name-line">
                  <strong style="font-size:15px;">\${esc(u.displayName)}</strong>
                  <span class="badge \${isDisabled ? "disabled" : "active"}">\${isDisabled ? "已封禁" : "正常"}</span>
                </div>
                <div class="user-sub">\${esc(u.email || "未绑定邮箱")}</div>
                <div class="user-sub mono">\${esc(u.id)} · 注册 \${fmtDate(u.createdAt)}</div>
              </div>
            </div>
            <button class="btn sm" id="close-drawer">关闭</button>
          </div>

          <div class="drawer-body">
            <section class="drawer-sec">
              <div class="sec-head">
                <h3>Tier 与管理员备注</h3>
                <span class="tag-row">\${(u.providers || []).map((p) => '<span class="badge provider">' + esc(fmtProvider(p)) + '</span>').join("")}</span>
              </div>
              <div class="field-row">
                <label for="d-tier">账号等级 (Tier)</label>
                <select id="d-tier" class="select">
                  \${["free", "pro", "sponsor", "team"].map((t) => \`<option value="\${t}" \${u.tier === t ? "selected" : ""}>\${t}</option>\`).join("")}
                </select>
              </div>
              <div class="field-row">
                <label for="d-note">内部备注（仅管理员可见）</label>
                <textarea id="d-note" class="textarea" placeholder="记录运营备注、赞助来源或处理说明...">\${esc(u.adminNote || "")}</textarea>
              </div>
              <button class="btn primary" id="save-user-btn">保存修改</button>
            </section>

            <section class="drawer-sec">
              <div class="sec-head">
                <h3>设备与活跃会话（\${det.devices.length} 设备 · \${det.sessions.length} 会话）</h3>
                <button class="btn sm danger-outline" id="revoke-all-btn" \${det.devices.length === 0 && det.sessions.length === 0 ? "disabled" : ""}>强制全端下线</button>
              </div>
              \${det.devices.length === 0 && standaloneSessions.length === 0
                ? '<div class="item-sub" style="padding:4px 0;">当前无已绑定设备或活跃会话</div>'
                : det.devices.map((d) => \`
                    <div class="item-card">
                      <div class="item-main">
                        <div class="item-title">\${esc(d.name)}</div>
                        <div class="item-sub">
                          <i class="dot \${d.online ? "ok" : "off"}"></i>
                          \${d.online ? "在线" : "活跃 " + fmtRelative(d.lastSeenAt)} · \${esc(d.platform)}\${d.appVersion ? " · v" + esc(d.appVersion.replace(/^v/i, "")) : ""}
                        </div>
                      </div>
                      <button class="btn sm" data-kick-device="\${esc(d.deviceId)}">踢下线</button>
                    </div>\`).join("")
                  + standaloneSessions.map((s) => \`
                    <div class="item-card">
                      <div class="item-main">
                        <div class="item-title">\${esc(s.clientName || s.clientKind)}</div>
                        <div class="item-sub">会话 · \${esc(s.clientKind)} · 最近使用 \${fmtRelative(s.lastUsedAt)}</div>
                      </div>
                      <button class="btn sm" data-kick-session="\${esc(s.id)}">踢下线</button>
                    </div>\`).join("")}
            </section>

            <section class="drawer-sec">
              <div class="sec-head">
                <h3>云端同步元数据（\${det.syncObjects.length} 项 · \${fmtBytes(det.syncTotalBytes)}）</h3>
                <button class="btn sm danger-outline" id="clear-sync-btn" \${det.syncObjects.length === 0 ? "disabled" : ""}>清空云端同步</button>
              </div>
              <div class="item-sub" style="margin-bottom:8px;">仅展示对象 Key、大小与更新时间，后台绝不读取用户密文内容。</div>
              \${det.syncObjects.length === 0
                ? '<div class="item-sub">暂无云端同步对象</div>'
                : det.syncObjects.map((o) => \`
                    <div class="item-card">
                      <div class="item-main">
                        <div class="item-title mono">\${esc(o.key)}</div>
                        <div class="item-sub">\${fmtBytes(o.sizeBytes)} · 更新于 \${fmtRelative(o.updatedAt)}</div>
                      </div>
                    </div>\`).join("")}
            </section>

            <section class="drawer-sec" id="drawer-artifacts-sec">
              \${renderDrawerArtifactsSection()}
            </section>

            <section class="drawer-sec">
              <div class="sec-head"><h3>账号管控与危险操作</h3></div>
              <div class="item-card">
                <div class="item-main">
                  <div class="item-title">\${isDisabled ? "当前已封禁（" + fmtDate(u.disabledAt) + "）" : "封禁此账号"}</div>
                  <div class="item-sub">\${isDisabled ? "解封后用户可重新通过 OAuth 登录。" : "封禁后立即吊销全部活跃会话并拦阻所有 API 与登录。"}</div>
                </div>
                <button class="btn sm \${isDisabled ? "primary" : "danger-outline"}" id="toggle-ban-btn">\${isDisabled ? "解封账号" : "封禁账号"}</button>
              </div>

              <div class="danger-box" style="margin-top:10px;">
                <p><strong>彻底删除用户</strong>：级联清除 D1 账号、OAuth 绑定、设备会话与 R2 全部同步对象，不可恢复。</p>
                \${!state.drawerDeleteOpen
                  ? '<div><button class="btn sm danger-outline" id="open-delete-btn">删除用户...</button></div>'
                  : \`<div class="field-row" style="margin-bottom:4px;">
                       <label for="delete-confirm-input">输入用户 ID（<span class="mono">\${esc(u.id)}</span>）\${u.email ? "或邮箱（" + esc(u.email) + "）" : ""}以确认</label>
                       <input id="delete-confirm-input" class="input" type="text" value="\${esc(state.drawerDeleteConfirm)}" placeholder="\${esc(u.id)}" autocomplete="off" />
                     </div>
                     <div style="display:flex;gap:8px;">
                       <button class="btn sm danger" id="confirm-delete-btn">确认永久删除</button>
                       <button class="btn sm" id="cancel-delete-btn">取消</button>
                     </div>\`}
              </div>
            </section>
          </div>
        </aside>
      </div>\`;
    }

    function renderMain() {
      const ov = state.overview;
      const list = state.users;
      const prov = ov?.providers || {};

      $("app").innerHTML = \`
        <div class="container">
          <div class="topbar-wrap">
            <header class="topbar">
              <div class="topbar-left">
                <a class="brand" href="/admin">
                  <img src="${ASSETS.icon}" alt="CodexHost" />
                  <h1>CodexHost 后台</h1>
                </a>
                <nav class="console-switch" aria-label="后台切换">
                  <button type="button" id="tab-view-users" class="\${state.activeView === "users" ? "active" : ""}"><i class="sw-ico" aria-hidden="true">👥</i>用户管理</button>
                  <button type="button" id="tab-view-artifacts" class="\${state.activeView === "artifacts" ? "active" : ""}"><i class="sw-ico" aria-hidden="true">📦</i>产物分享</button>
                  <a href="\${esc(BOOT.analyticsUrl)}" rel="noopener"><i class="sw-ico" aria-hidden="true">📊</i>数据分析</a>
                  \${state.relayAdminUrl ? '<a href="' + esc(state.relayAdminUrl) + '" target="_blank" rel="noopener noreferrer"><i class="sw-ico" aria-hidden="true">🛰️</i>中转管理</a>' : ""}
                </nav>
              </div>
              <div class="controls">
                \${state.adminUser ? '<a class="btn" href="/account">返回我的账号</a>' : ""}
                <button class="btn" id="refresh-btn">\${(state.activeView === "artifacts" ? artState.loading : state.loading) ? "刷新中..." : "刷新"}</button>
                <button class="btn" id="theme-btn">深/浅色</button>
                <button class="btn" id="logout-btn">退出</button>
              </div>
            </header>
          </div>

          \${state.activeView === "artifacts" ? renderArtifactsView() : \`
          \${state.error ? '<div class="card" style="padding:12px 16px;margin-bottom:16px;color:var(--danger);font-size:13px;">' + esc(state.error) + '</div>' : ""}

          <section class="kpi-grid">
            <div class="card kpi-card">
              <div class="kpi-top"><span class="kpi-label">总注册用户</span></div>
              <div class="kpi-val">\${ov ? fmt(ov.totalUsers) : "—"}</div>
              <div class="kpi-sub">\${ov ? "今日 +" + fmt(ov.newTodayUsers) + " · 近 7 日 +" + fmt(ov.new7dUsers) + (ov.disabledUsers > 0 ? " · 停用 " + fmt(ov.disabledUsers) : "") : "加载中..."}</div>
            </div>
            <div class="card kpi-card">
              <div class="kpi-top"><span class="kpi-label">活跃设备</span></div>
              <div class="kpi-val">\${ov ? fmt(ov.onlineDevices) : "—"}<span style="font-size:14px;font-weight:500;color:var(--muted);"> / \${ov ? fmt(ov.totalDevices) : "—"}</span></div>
              <div class="kpi-sub">\${ov ? "5 分钟在线 · 近 7 日活跃 " + fmt(ov.active7dDevices) : "加载中..."}</div>
            </div>
            <div class="card kpi-card">
              <div class="kpi-top"><span class="kpi-label">活跃会话数</span></div>
              <div class="kpi-val">\${ov ? fmt(ov.activeSessions) : "—"}</div>
              <div class="kpi-sub">未过期且未吊销的客户端会话</div>
            </div>
            <div class="card kpi-card">
              <div class="kpi-top"><span class="kpi-label">云端同步</span></div>
              <div class="kpi-val">\${ov ? fmt(ov.syncUsers) : "—"}<span style="font-size:13px;font-weight:500;color:var(--muted);"> 人</span></div>
              <div class="kpi-sub">\${ov ? "总占用 " + fmtBytes(ov.syncTotalBytes) + " · " + fmt(ov.syncObjects) + " 对象" : "加载中..."}</div>
            </div>
            <div class="card kpi-card">
              <div class="kpi-top"><span class="kpi-label">OAuth 来源分布</span></div>
              <div class="oauth-pills">
                <span class="mini-pill"><span>GitHub</span><strong>\${fmt(prov.github)}</strong></span>
                <span class="mini-pill"><span>Google</span><strong>\${fmt(prov.google)}</strong></span>
                <span class="mini-pill"><span>Apple</span><strong>\${fmt(prov.apple)}</strong></span>
              </div>
              <div class="kpi-sub" style="margin-top:auto;">按独立绑定用户统计</div>
            </div>
          </section>

          <section class="card panel">
            <div class="toolbar">
              <div class="filters">
                <input id="q-input" class="input search-input" type="search" value="\${esc(state.q)}" placeholder="搜索昵称 / 邮箱 / User ID..." />
                <select id="tier-filter" class="select" aria-label="Tier 筛选">
                  <option value="all" \${state.tier === "all" ? "selected" : ""}>全部 Tier</option>
                  <option value="free" \${state.tier === "free" ? "selected" : ""}>free</option>
                  <option value="pro" \${state.tier === "pro" ? "selected" : ""}>pro</option>
                  <option value="sponsor" \${state.tier === "sponsor" ? "selected" : ""}>sponsor</option>
                  <option value="team" \${state.tier === "team" ? "selected" : ""}>team</option>
                </select>
                <select id="status-filter" class="select" aria-label="状态筛选">
                  <option value="all" \${state.status === "all" ? "selected" : ""}>全部状态</option>
                  <option value="active" \${state.status === "active" ? "selected" : ""}>正常</option>
                  <option value="disabled" \${state.status === "disabled" ? "selected" : ""}>已封禁</option>
                </select>
                <select id="provider-filter" class="select" aria-label="OAuth 来源筛选">
                  <option value="all" \${state.provider === "all" ? "selected" : ""}>全部来源</option>
                  <option value="github" \${state.provider === "github" ? "selected" : ""}>GitHub</option>
                  <option value="google" \${state.provider === "google" ? "selected" : ""}>Google</option>
                  <option value="apple" \${state.provider === "apple" ? "selected" : ""}>Apple</option>
                </select>
              </div>
              <span class="count-meta">共 \${fmt(list.total)} 位用户</span>
            </div>

            <div class="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>用户</th>
                    <th>登录方式</th>
                    <th>Tier</th>
                    <th>状态</th>
                    <th class="num">设备数</th>
                    <th class="num">同步体积</th>
                    <th class="num">注册 / 最近活跃</th>
                  </tr>
                </thead>
                <tbody>
                  \${list.items.length === 0
                    ? '<tr><td colspan="7" class="empty">' + (state.loading ? "正在加载用户列表..." : "没有匹配的用户记录") + '</td></tr>'
                    : list.items.map((u) => {
                        const isDisabled = u.disabledAt !== null && u.disabledAt !== undefined;
                        const safeAvatar = u.avatarUrl && /^https?:\\/\\//i.test(u.avatarUrl) ? u.avatarUrl : "";
                        const selected = state.selectedUserId === u.id ? " selected" : "";
                        return \`<tr class="user-row\${selected}" data-user-id="\${esc(u.id)}">
                          <td>
                            <div class="user-cell">
                              <div class="avatar">\${safeAvatar ? '<img src="' + esc(safeAvatar) + '" alt="" referrerpolicy="no-referrer" />' : esc(initials(u.displayName, u.email))}</div>
                              <div class="user-meta">
                                <div class="user-name-line">
                                  <span class="user-name">\${esc(u.displayName)}</span>
                                  \${u.adminNote ? '<i class="note-dot" title="有管理员备注"></i>' : ""}
                                </div>
                                <div class="user-sub">\${esc(u.email || "—")} · <span class="mono">\${esc(u.id)}</span></div>
                              </div>
                            </div>
                          </td>
                          <td><div class="tag-row">\${(u.providers || []).map((p) => '<span class="badge provider">' + esc(fmtProvider(p)) + '</span>').join("")}</div></td>
                          <td><span class="badge \${esc(u.tier)}">\${esc(u.tier)}</span></td>
                          <td><span class="badge \${isDisabled ? "disabled" : "active"}">\${isDisabled ? "已封禁" : "正常"}</span></td>
                          <td class="num">\${fmt(u.deviceCount)}\${u.onlineDeviceCount > 0 ? ' <span style="color:var(--green);font-size:11.5px;">(' + fmt(u.onlineDeviceCount) + ' 在线)</span>' : ""}</td>
                          <td class="num">\${fmtBytes(u.syncBytes)}</td>
                          <td class="num">
                            <div class="time-stack">
                              <span>\${fmtDate(u.createdAt)}</span>
                              <span class="time-sub">活跃 \${fmtRelative(u.lastActiveAt)}</span>
                            </div>
                          </td>
                        </tr>\`;
                      }).join("")}
                </tbody>
              </table>
            </div>

            <div class="pager">
              <span>第 \${list.page} / \${list.totalPages} 页 · 每页 \${list.pageSize} 条</span>
              <div class="pager-btns">
                <button class="btn sm" id="prev-page" \${list.page <= 1 ? "disabled" : ""}>上一页</button>
                <button class="btn sm" id="next-page" \${list.page >= list.totalPages ? "disabled" : ""}>下一页</button>
              </div>
            </div>
          </section>
          \`}
        </div>
        \${renderDrawer()}\`;

      bindMainEvents();
    }

    let searchTimer = null;
    function bindMainEvents() {
      $("tab-view-users")?.addEventListener("click", () => {
        if (state.activeView === "users") return;
        state.activeView = "users";
        syncHashForView("users");
        renderMain();
      });
      $("tab-view-artifacts")?.addEventListener("click", () => {
        if (state.activeView === "artifacts") return;
        state.activeView = "artifacts";
        syncHashForView("artifacts");
        renderMain();
        if (!artState.loaded) loadArtifactsAll();
      });
      $("refresh-btn")?.addEventListener("click", () => {
        if (state.activeView === "artifacts") loadArtifactsAll({ refreshCf: true });
        else loadAll(state.users.page);
      });
      $("theme-btn")?.addEventListener("click", () => {
        const cur = document.documentElement.dataset.theme;
        const prefersDark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
        const isDark = cur === "dark" || (!cur && prefersDark);
        const next = isDark ? "light" : "dark";
        document.documentElement.dataset.theme = next;
        try { localStorage.setItem("ch-admin-theme", next); } catch {}
      });
      $("logout-btn")?.addEventListener("click", async () => {
        try {
          await apiFetch("/v1/admin/logout", { method: "POST" });
        } catch {}
        window.location.href = "/login";
      });

      const qInput = $("q-input");
      if (qInput) {
        qInput.addEventListener("input", (e) => {
          state.q = e.target.value;
          clearTimeout(searchTimer);
          searchTimer = setTimeout(() => loadAll(1), 240);
        });
        qInput.addEventListener("keydown", (e) => {
          if (e.key === "Enter" && !e.isComposing) {
            clearTimeout(searchTimer);
            loadAll(1);
          }
        });
      }
      $("tier-filter")?.addEventListener("change", (e) => { state.tier = e.target.value; loadAll(1); });
      $("status-filter")?.addEventListener("change", (e) => { state.status = e.target.value; loadAll(1); });
      $("provider-filter")?.addEventListener("change", (e) => { state.provider = e.target.value; loadAll(1); });
      $("prev-page")?.addEventListener("click", () => loadAll(Math.max(1, state.users.page - 1)));
      $("next-page")?.addEventListener("click", () => loadAll(Math.min(state.users.totalPages, state.users.page + 1)));

      document.querySelectorAll("tr.user-row[data-user-id]").forEach((row) => {
        row.addEventListener("click", () => openUserDrawer(row.dataset.userId));
      });

      if (state.activeView === "artifacts") {
        bindArtifactsEvents();
      }

      // Drawer interactions
      $("close-drawer")?.addEventListener("click", closeDrawer);
      $("drawer-backdrop")?.addEventListener("click", (e) => {
        if (e.target.id === "drawer-backdrop") closeDrawer();
      });

      const uid = state.selectedUserId;
      if (!uid || !state.detail) return;
      const u = state.detail.user;
      bindDrawerArtifactsEvents(uid);

      $("save-user-btn")?.addEventListener("click", async () => {
        const tier = $("d-tier").value;
        const adminNote = $("d-note").value;
        try {
          await apiFetch("/v1/admin/users/" + encodeURIComponent(uid), {
            method: "PATCH",
            body: { tier, adminNote },
          });
          showToast("已保存账号等级与备注");
          await Promise.all([loadAll(state.users.page), openUserDrawer(uid)]);
        } catch (err) {
          showToast("保存失败：" + (err?.message || err));
        }
      });

      document.querySelectorAll("[data-kick-device]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const did = btn.dataset.kickDevice;
          try {
            await apiFetch("/v1/admin/users/" + encodeURIComponent(uid) + "/devices/" + encodeURIComponent(did) + "/revoke", { method: "POST" });
            showToast("设备已下线");
            await Promise.all([loadAll(state.users.page), openUserDrawer(uid)]);
          } catch (err) {
            showToast("操作失败：" + (err?.message || err));
          }
        });
      });

      document.querySelectorAll("[data-kick-session]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const sid = btn.dataset.kickSession;
          try {
            await apiFetch("/v1/admin/users/" + encodeURIComponent(uid) + "/sessions/" + encodeURIComponent(sid) + "/revoke", { method: "POST" });
            showToast("会话已吊销");
            await Promise.all([loadAll(state.users.page), openUserDrawer(uid)]);
          } catch (err) {
            showToast("操作失败：" + (err?.message || err));
          }
        });
      });

      $("revoke-all-btn")?.addEventListener("click", async () => {
        try {
          await apiFetch("/v1/admin/users/" + encodeURIComponent(uid) + "/revoke-all", { method: "POST" });
          showToast("已强制该用户全端下线");
          await Promise.all([loadAll(state.users.page), openUserDrawer(uid)]);
        } catch (err) {
          showToast("操作失败：" + (err?.message || err));
        }
      });

      $("clear-sync-btn")?.addEventListener("click", async () => {
        if (!window.confirm("确认清空该用户的全部云端同步对象（D1 + R2）？此操作不可撤销。")) return;
        try {
          await apiFetch("/v1/admin/users/" + encodeURIComponent(uid) + "/sync/clear", { method: "POST" });
          showToast("已清空该用户云端同步数据");
          await Promise.all([loadAll(state.users.page), openUserDrawer(uid)]);
        } catch (err) {
          showToast("清空失败：" + (err?.message || err));
        }
      });

      $("toggle-ban-btn")?.addEventListener("click", async () => {
        const isDisabled = u.disabledAt !== null && u.disabledAt !== undefined;
        const ep = isDisabled ? "enable" : "disable";
        try {
          await apiFetch("/v1/admin/users/" + encodeURIComponent(uid) + "/" + ep, { method: "POST" });
          showToast(isDisabled ? "已解封账号" : "已封禁账号并吊销会话");
          await Promise.all([loadAll(state.users.page), openUserDrawer(uid)]);
        } catch (err) {
          showToast("操作失败：" + (err?.message || err));
        }
      });

      $("open-delete-btn")?.addEventListener("click", () => {
        state.drawerDeleteOpen = true;
        renderMain();
      });
      $("cancel-delete-btn")?.addEventListener("click", () => {
        state.drawerDeleteOpen = false;
        state.drawerDeleteConfirm = "";
        renderMain();
      });
      $("delete-confirm-input")?.addEventListener("input", (e) => {
        state.drawerDeleteConfirm = e.target.value;
      });
      $("confirm-delete-btn")?.addEventListener("click", async () => {
        const confirm = state.drawerDeleteConfirm.trim();
        if (!confirm) {
          showToast("请输入用户 ID 或邮箱确认");
          return;
        }
        try {
          await apiFetch("/v1/admin/users/" + encodeURIComponent(uid), {
            method: "DELETE",
            body: { confirm },
          });
          showToast("已永久删除用户");
          closeDrawer();
          await loadAll(state.users.page);
        } catch (err) {
          showToast("删除失败：" + (err?.message || err));
        }
      });
    }

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && state.selectedUserId) closeDrawer();
    });
    window.addEventListener("hashchange", () => {
      const nextView = readViewFromHash();
      if (nextView === state.activeView) return;
      state.activeView = nextView;
      if (state.authenticated) {
        renderMain();
        if (nextView === "artifacts" && !artState.loaded) loadArtifactsAll();
      }
    });

    function render() {
      if (!state.authenticated) renderLogin();
      else renderMain();
    }

    try {
      const saved = localStorage.getItem("ch-admin-theme");
      if (saved === "dark" || saved === "light") document.documentElement.dataset.theme = saved;
    } catch {}

    render();
    if (state.authenticated) {
      loadAll(1);
      if (state.activeView === "artifacts") loadArtifactsAll();
    }
  </script>
</body>
</html>`;
}
