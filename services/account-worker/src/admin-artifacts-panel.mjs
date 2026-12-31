export const ADMIN_ARTIFACTS_CSS = `
    .console-switch button {
      display: inline-flex; align-items: center; gap: 6px;
      padding: 4px 11px; border-radius: 7px; font-size: 12.5px; font-weight: 550;
      border: 0; background: transparent; color: var(--muted); font-family: inherit;
      cursor: pointer; white-space: nowrap; transition: background 120ms, color 120ms;
    }
    .console-switch button:hover { color: var(--text); }
    .console-switch button.active {
      background: var(--surface); color: var(--text);
      box-shadow: 0 1px 2px rgba(15, 23, 42, 0.08);
    }

    .art-kpi-grid {
      display: grid; grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 12px; margin-bottom: 16px;
    }
    .cf-card { padding: 16px; margin-bottom: 16px; }
    .cf-head {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
      gap: 10px; margin-bottom: 12px;
    }
    .cf-title { display: flex; align-items: center; gap: 8px; }
    .cf-title h2 { margin: 0; font-size: 14px; font-weight: 650; }
    .cf-meta { font-size: 12px; color: var(--muted); }
    .cf-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
    .seg-toggle {
      display: inline-flex; background: var(--surface-muted); border: 1px solid var(--border);
      border-radius: 7px; padding: 2px; gap: 2px;
    }
    .seg-toggle button {
      border: 0; background: transparent; color: var(--muted); font-family: inherit;
      font-size: 11.5px; font-weight: 550; padding: 3px 9px; border-radius: 5px; cursor: pointer;
    }
    .seg-toggle button.active {
      background: var(--surface); color: var(--text); box-shadow: 0 1px 2px rgba(15, 23, 42, 0.08);
    }

    .cf-grid {
      display: grid; grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 10px;
    }
    .cf-metric {
      border: 1px solid var(--border-soft); border-radius: 10px;
      background: var(--bg); padding: 12px; display: flex; flex-direction: column; gap: 8px;
      min-width: 0;
    }
    .cf-metric-head { display: flex; align-items: baseline; justify-content: space-between; gap: 6px; }
    .cf-metric-label { font-size: 12px; font-weight: 600; color: var(--muted); }
    .cf-metric-val { font-size: 15px; font-weight: 700; font-variant-numeric: tabular-nums; }
    .cf-bar-row { display: flex; flex-direction: column; gap: 4px; }
    .cf-bar-meta {
      display: flex; align-items: center; justify-content: space-between; gap: 6px;
      font-size: 11.5px; color: var(--muted); font-variant-numeric: tabular-nums;
    }
    .cf-bar-track {
      height: 6px; border-radius: 999px; background: var(--surface-muted); overflow: hidden;
    }
    .cf-bar-fill { height: 100%; border-radius: 999px; background: var(--accent); transition: width 180ms; }
    .cf-bar-fill.warn { background: var(--amber); }
    .cf-bar-fill.crit { background: var(--danger); }
    .cf-sublist { display: flex; flex-direction: column; gap: 3px; font-size: 11.5px; color: var(--muted); }
    .cf-subitem { display: flex; justify-content: space-between; gap: 8px; font-variant-numeric: tabular-nums; }
    .cf-subitem span:first-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .cf-hint {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
      gap: 12px; padding: 10px 12px; border-radius: 9px;
      background: var(--bg); border: 1px dashed var(--border); font-size: 12.5px; color: var(--muted);
    }
    .cf-code {
      display: inline-block; padding: 3px 7px; border-radius: 6px; background: var(--surface-muted);
      color: var(--text); font-family: ui-monospace, "SF Mono", Menlo, monospace; font-size: 11.5px;
    }
    .cf-warn-note {
      margin-top: 10px; padding: 7px 10px; border-radius: 8px;
      background: var(--amber-soft); color: var(--amber); font-size: 12px;
    }

    .top-users-bar {
      display: flex; flex-wrap: wrap; align-items: center; gap: 8px;
      padding: 10px 14px; margin-bottom: 14px;
    }
    .top-users-label { font-size: 12px; font-weight: 600; color: var(--muted); white-space: nowrap; }
    .top-user-chip {
      display: inline-flex; align-items: center; gap: 6px;
      padding: 3px 9px; border-radius: 999px; border: 1px solid var(--border);
      background: var(--bg); color: var(--text); font-size: 12px; cursor: pointer;
      font-family: inherit;
    }
    .top-user-chip:hover { border-color: var(--accent); background: var(--accent-soft); }
    .top-user-chip span { color: var(--muted); font-variant-numeric: tabular-nums; }

    .subtabs {
      display: flex; align-items: center; gap: 4px;
      padding: 10px 16px 0; border-bottom: 1px solid var(--border-soft);
    }
    .subtab {
      border: 0; background: transparent; color: var(--muted); font-family: inherit;
      font-size: 13px; font-weight: 600; padding: 8px 12px; cursor: pointer;
      border-bottom: 2px solid transparent; margin-bottom: -1px;
    }
    .subtab:hover { color: var(--text); }
    .subtab.active { color: var(--accent); border-bottom-color: var(--accent); }

    .link-btn {
      border: 0; background: transparent; color: var(--accent); font-family: inherit;
      font-size: inherit; padding: 0; cursor: pointer; text-align: left; text-decoration: none;
    }
    .link-btn:hover { text-decoration: underline; }
    .share-link {
      color: var(--accent); text-decoration: none; font-size: 12px;
      display: inline-block; max-width: 280px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    .share-link:hover { text-decoration: underline; }
    .badge.expired { background: var(--amber-soft); color: var(--amber); }
    .badge.revoked { background: var(--danger-soft); color: var(--danger); }
    .badge.code { background: var(--indigo-soft); color: var(--indigo); }
    .badge.public { background: var(--surface-muted); color: var(--muted); }
    .badge.custom { background: var(--amber-soft); color: var(--amber); }

    .quota-sections { padding: 16px; display: flex; flex-direction: column; gap: 18px; }
    .quota-box {
      border: 1px solid var(--border-soft); border-radius: 10px;
      padding: 15px 16px; background: var(--bg);
    }
    .quota-box h3 { margin: 0 0 4px; font-size: 14px; font-weight: 650; }
    .quota-desc { margin: 0 0 12px; font-size: 12px; color: var(--muted); }
    .quota-form-grid {
      display: grid; grid-template-columns: repeat(5, minmax(0, 1fr));
      gap: 10px; margin-bottom: 12px;
    }
    .quota-form-grid.override-grid { grid-template-columns: 1.4fr 0.8fr 0.9fr 0.8fr 1.4fr; }
    .quota-field { display: flex; flex-direction: column; gap: 4px; }
    .quota-field label { font-size: 11.5px; color: var(--muted); font-weight: 550; }
    .quota-field .input { width: 100%; background: var(--surface); }
    .quota-field small { font-size: 11px; color: var(--subtle); }
    .quota-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }

    .drawer-quota-grid {
      display: grid; grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 8px; margin-bottom: 10px;
    }
    .drawer-stat {
      padding: 8px 10px; border-radius: 8px; border: 1px solid var(--border-soft);
      background: var(--bg);
    }
    .drawer-stat-label { font-size: 11px; color: var(--muted); }
    .drawer-stat-val { font-size: 13px; font-weight: 650; font-variant-numeric: tabular-nums; margin-top: 2px; }
    .drawer-quota-form {
      padding: 10px 12px; border-radius: 9px; border: 1px solid var(--border);
      background: var(--bg); margin-bottom: 10px; display: flex; flex-direction: column; gap: 8px;
    }
    .drawer-quota-inputs { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }

    @media (max-width: 1100px) {
      .art-kpi-grid, .cf-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .quota-form-grid, .quota-form-grid.override-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    }
    @media (max-width: 720px) {
      .art-kpi-grid, .cf-grid { grid-template-columns: 1fr; }
      .quota-form-grid, .quota-form-grid.override-grid, .drawer-quota-grid, .drawer-quota-inputs { grid-template-columns: 1fr; }
    }
`;

export const ADMIN_ARTIFACTS_CLIENT_JS = `
    const artState = {
      loaded: false,
      loading: false,
      error: "",
      subTab: "shares",
      overview: null,
      cfUsage: null,
      cfLoading: false,
      cfError: "",
      cfPlanView: null,
      shares: { items: [], total: 0, limit: 25, offset: 0 },
      sharesQ: "",
      sharesStatus: "all",
      sharesAccess: "all",
      sharesSort: "updated",
      subdomains: { items: [], total: 0, limit: 50, offset: 0 },
      subdomainsQ: "",
      quotas: null,
      overrideForm: { userId: "", maxShares: "", quotaMb: "", maxSubdomains: "", note: "" },
    };

    function fmtBytesFull(bytes) {
      const b = Number(bytes || 0);
      if (b <= 0) return "0 B";
      if (b < 1024) return b + " B";
      if (b < 1024 * 1024) return (b / 1024).toFixed(1).replace(/\\.0$/, "") + " KB";
      if (b < 1024 * 1024 * 1024) return (b / (1024 * 1024)).toFixed(2).replace(/\\.00$/, "") + " MB";
      return (b / (1024 * 1024 * 1024)).toFixed(2).replace(/\\.00$/, "") + " GB";
    }

    function fmtCompactNum(n) {
      const v = Number(n || 0);
      if (v >= 1000000000) return (v / 1000000000).toFixed(2).replace(/\\.00$/, "") + "B";
      if (v >= 1000000) return (v / 1000000).toFixed(2).replace(/\\.00$/, "") + "M";
      if (v >= 10000) return (v / 1000).toFixed(1).replace(/\\.0$/, "") + "K";
      return fmt(v);
    }

    function bytesToMbInput(bytes) {
      if (bytes === null || bytes === undefined) return "";
      const mb = Number(bytes) / (1024 * 1024);
      if (!Number.isFinite(mb) || mb <= 0) return "";
      return String(Math.round(mb * 100) / 100);
    }

    function parseNullableIntField(raw) {
      const s = String(raw ?? "").trim();
      if (!s) return null;
      const n = Number(s);
      if (!Number.isInteger(n) || n < 1) return NaN;
      return n;
    }

    function parseNullableMbToBytes(raw) {
      const s = String(raw ?? "").trim();
      if (!s) return null;
      const mb = Number(s);
      if (!Number.isFinite(mb) || mb <= 0) return NaN;
      return Math.round(mb * 1024 * 1024);
    }

    function fmtIsoDate(iso) {
      if (!iso) return "永久";
      const ts = Date.parse(iso);
      if (!Number.isFinite(ts)) return "—";
      return fmtDate(ts);
    }

    function fmtIsoRelative(iso) {
      if (!iso) return "—";
      const ts = Date.parse(iso);
      if (!Number.isFinite(ts)) return "—";
      return fmtRelative(ts);
    }

    function shareStatusLabel(status) {
      if (status === "active") return "活跃";
      if (status === "expired") return "已过期";
      if (status === "revoked") return "已下架";
      return String(status || "");
    }

    function progressBarHtml(label, usedText, limitText, ratio) {
      const pct = Number.isFinite(ratio) ? Math.max(0, Math.min(100, ratio * 100)) : 0;
      const cls = pct >= 90 ? "crit" : pct >= 70 ? "warn" : "";
      const pctLabel = Number.isFinite(ratio) ? (pct < 0.1 && pct > 0 ? "<0.1%" : pct.toFixed(1).replace(/\\.0$/, "") + "%") : "";
      return (
        '<div class="cf-bar-row">' +
          '<div class="cf-bar-meta">' +
            '<span>' + esc(label) + '</span>' +
            '<span>' + esc(usedText) + (limitText ? ' / ' + esc(limitText) : '') + (pctLabel ? ' (' + pctLabel + ')' : '') + '</span>' +
          '</div>' +
          '<div class="cf-bar-track"><div class="cf-bar-fill ' + cls + '" style="width:' + pct.toFixed(1) + '%"></div></div>' +
        '</div>'
      );
    }

    async function loadArtifactsOverview() {
      artState.overview = await apiFetch("/v1/admin/artifacts/overview");
    }

    async function loadArtifactsShares(offset = artState.shares.offset) {
      const qs = new URLSearchParams({
        limit: String(artState.shares.limit),
        offset: String(Math.max(0, offset)),
        status: artState.sharesStatus,
        accessMode: artState.sharesAccess,
        sort: artState.sharesSort,
      });
      if (artState.sharesQ.trim()) qs.set("q", artState.sharesQ.trim());
      artState.shares = await apiFetch("/v1/admin/artifacts/shares?" + qs.toString());
    }

    async function loadArtifactsSubdomains(offset = artState.subdomains.offset) {
      const qs = new URLSearchParams({
        limit: String(artState.subdomains.limit),
        offset: String(Math.max(0, offset)),
      });
      if (artState.subdomainsQ.trim()) qs.set("q", artState.subdomainsQ.trim());
      artState.subdomains = await apiFetch("/v1/admin/artifacts/subdomains?" + qs.toString());
    }

    async function loadArtifactsQuotas() {
      artState.quotas = await apiFetch("/v1/admin/artifacts/quotas");
    }

    async function loadCloudflareUsage(forceRefresh = false) {
      artState.cfLoading = true;
      artState.cfError = "";
      renderMain();
      try {
        const suffix = forceRefresh ? "?refresh=1" : "";
        artState.cfUsage = await apiFetch("/v1/admin/cloudflare/usage" + suffix);
        if (!artState.cfPlanView && artState.cfUsage && artState.cfUsage.plan) {
          artState.cfPlanView = artState.cfUsage.plan;
        }
      } catch (err) {
        artState.cfError = "拉取 Cloudflare 用量失败：" + (err && err.message ? err.message : err);
      } finally {
        artState.cfLoading = false;
        renderMain();
      }
    }

    async function loadArtifactsAll({ refreshCf = false } = {}) {
      artState.loading = true;
      artState.error = "";
      renderMain();
      try {
        const tasks = [
          loadArtifactsOverview(),
          artState.subTab === "shares"
            ? loadArtifactsShares(artState.shares.offset)
            : artState.subTab === "subdomains"
              ? loadArtifactsSubdomains(artState.subdomains.offset)
              : loadArtifactsQuotas(),
        ];
        if (!artState.cfUsage || refreshCf) {
          tasks.push(
            apiFetch("/v1/admin/cloudflare/usage" + (refreshCf ? "?refresh=1" : ""))
              .then((res) => {
                artState.cfUsage = res;
                artState.cfError = "";
                if (!artState.cfPlanView && res && res.plan) artState.cfPlanView = res.plan;
              })
              .catch((err) => {
                artState.cfError = "拉取 Cloudflare 用量失败：" + (err && err.message ? err.message : err);
              }),
          );
        }
        await Promise.all(tasks);
        artState.loaded = true;
      } catch (err) {
        artState.error = "加载产物分享数据失败：" + (err && err.message ? err.message : err);
      } finally {
        artState.loading = false;
        renderMain();
      }
    }

    async function loadDrawerUserArtifacts(userId) {
      state.drawerArtifacts = null;
      state.drawerArtifactsLoading = true;
      state.drawerArtifactsError = "";
      state.drawerQuotaEditOpen = false;
      renderMain();
      try {
        const data = await apiFetch("/v1/admin/users/" + encodeURIComponent(userId) + "/artifacts");
        if (state.selectedUserId !== userId) return;
        state.drawerArtifacts = data;
      } catch (err) {
        if (state.selectedUserId !== userId) return;
        state.drawerArtifactsError = "加载产物配额失败：" + (err && err.message ? err.message : err);
      } finally {
        if (state.selectedUserId === userId) {
          state.drawerArtifactsLoading = false;
          renderMain();
        }
      }
    }

    function renderCloudflareCard() {
      const cf = artState.cfUsage;
      const ov = artState.overview;
      const planKey = artState.cfPlanView || (cf && cf.plan) || "free";
      const limits = cf && cf.planLimits ? (cf.planLimits[planKey] || cf.planLimits.free) : null;

      let bodyHtml = "";
      if (artState.cfError) {
        bodyHtml = '<div class="cf-hint"><span style="color:var(--danger);">' + esc(artState.cfError) + '</span></div>';
      } else if (!cf) {
        bodyHtml = '<div class="cf-hint"><span>' + (artState.cfLoading ? "正在读取 Cloudflare 实时用量..." : "等待加载 Cloudflare 用量...") + '</span></div>';
      } else if (!cf.configured) {
        const cmds = (cf.setupHint && cf.setupHint.commands) || [
          "npx wrangler secret put CF_ACCOUNT_ID",
          "npx wrangler secret put CF_ANALYTICS_API_TOKEN",
        ];
        bodyHtml =
          '<div class="cf-hint">' +
            '<div>' +
              '<strong>尚未配置 Cloudflare Analytics 只读凭证</strong>' +
              '<div style="margin-top:4px;">在 <span class="mono">services/account-worker</span> 配置只读 Token（Account Analytics: Read，可选 D1: Read）后即可实时查看 R2 / D1 / Workers 额度。' +
              (ov ? ' 当前 D1 已知活跃分享存储：<strong>' + esc(fmtBytesFull(ov.activeBytes)) + '</strong>。' : '') +
              '</div>' +
            '</div>' +
            '<div style="display:flex;flex-wrap:wrap;gap:6px;">' +
              cmds.map((c) => '<code class="cf-code">' + esc(c) + '</code>').join("") +
            '</div>' +
          '</div>';
      } else {
        const w = cf.workers || { today: {}, last7d: {}, scripts: [] };
        const r2 = cf.r2 || { buckets: [] };
        const d1 = cf.d1 || { today: {}, month: {}, databases: [] };

        const workerBar =
          planKey === "free"
            ? progressBarHtml("今日请求", fmtCompactNum(w.today.requests), fmtCompactNum(limits.workersDailyRequests), w.today.requests / limits.workersDailyRequests)
            : progressBarHtml("近 7 日请求（对照月包含）", fmtCompactNum(w.last7d.requests), fmtCompactNum(limits.workersMonthlyRequests), w.last7d.requests / limits.workersMonthlyRequests);

        const r2StorageBar = progressBarHtml(
          "总存储占用",
          fmtBytesFull(r2.totalBytes),
          fmtBytesFull(limits.r2StorageBytes),
          r2.totalBytes / limits.r2StorageBytes,
        );
        const r2ClassABar = progressBarHtml(
          "Class A（写/列）",
          fmtCompactNum(r2.monthClassAOps),
          fmtCompactNum(limits.r2ClassAMonthly),
          r2.monthClassAOps / limits.r2ClassAMonthly,
        );
        const r2ClassBBar = progressBarHtml(
          "Class B（读）",
          fmtCompactNum(r2.monthClassBOps),
          fmtCompactNum(limits.r2ClassBMonthly),
          r2.monthClassBOps / limits.r2ClassBMonthly,
        );
        const d1ReadBar =
          planKey === "free"
            ? progressBarHtml("今日读行", fmtCompactNum(d1.today.rowsRead), fmtCompactNum(limits.d1DailyRowsRead), d1.today.rowsRead / limits.d1DailyRowsRead)
            : progressBarHtml("本月读行", fmtCompactNum(d1.month.rowsRead), fmtCompactNum(limits.d1MonthlyRowsRead), d1.month.rowsRead / limits.d1MonthlyRowsRead);
        const d1WriteBar =
          planKey === "free"
            ? progressBarHtml("今日写行", fmtCompactNum(d1.today.rowsWritten), fmtCompactNum(limits.d1DailyRowsWritten), d1.today.rowsWritten / limits.d1DailyRowsWritten)
            : progressBarHtml("本月写行", fmtCompactNum(d1.month.rowsWritten), fmtCompactNum(limits.d1MonthlyRowsWritten), d1.month.rowsWritten / limits.d1MonthlyRowsWritten);
        const d1SizeBar =
          d1.totalSizeBytes !== null && d1.totalSizeBytes !== undefined
            ? progressBarHtml("库总体积", fmtBytesFull(d1.totalSizeBytes), fmtBytesFull(limits.d1StorageBytes), d1.totalSizeBytes / limits.d1StorageBytes)
            : '<div class="cf-bar-meta"><span>库总体积</span><span>未授 D1:Read</span></div>';

        bodyHtml =
          '<div class="cf-grid">' +
            '<div class="cf-metric">' +
              '<div class="cf-metric-head"><span class="cf-metric-label">Workers 请求</span><span class="cf-metric-val">' + esc(fmtCompactNum(w.today.requests)) + ' / 日</span></div>' +
              workerBar +
              '<div class="cf-sublist">' +
                '<div class="cf-subitem"><span>近 7 日 / 错误</span><span>' + esc(fmtCompactNum(w.last7d.requests)) + ' · ' + esc(fmt(w.last7d.errors)) + ' err</span></div>' +
                (w.scripts || []).slice(0, 3).map((s) =>
                  '<div class="cf-subitem"><span class="mono">' + esc(s.scriptName) + '</span><span>' + esc(fmtCompactNum(s.todayRequests)) + '</span></div>'
                ).join("") +
              '</div>' +
            '</div>' +
            '<div class="cf-metric">' +
              '<div class="cf-metric-head"><span class="cf-metric-label">R2 存储</span><span class="cf-metric-val">' + esc(fmtBytesFull(r2.totalBytes)) + '</span></div>' +
              r2StorageBar +
              '<div class="cf-sublist">' +
                '<div class="cf-subitem"><span>对象总数</span><span>' + esc(fmt(r2.totalObjects)) + '</span></div>' +
                (r2.buckets || []).slice(0, 3).map((b) =>
                  '<div class="cf-subitem"><span class="mono">' + esc(b.bucketName) + '</span><span>' + esc(fmtBytesFull(b.totalBytes)) + '</span></div>'
                ).join("") +
              '</div>' +
            '</div>' +
            '<div class="cf-metric">' +
              '<div class="cf-metric-head"><span class="cf-metric-label">R2 本月操作</span><span class="cf-metric-val">' + esc(fmtCompactNum((r2.monthClassAOps || 0) + (r2.monthClassBOps || 0))) + '</span></div>' +
              r2ClassABar +
              r2ClassBBar +
            '</div>' +
            '<div class="cf-metric">' +
              '<div class="cf-metric-head"><span class="cf-metric-label">D1 数据库</span><span class="cf-metric-val">' + (d1.totalSizeBytes != null ? esc(fmtBytesFull(d1.totalSizeBytes)) : esc(fmtCompactNum(d1.today.queries)) + ' 次/日') + '</span></div>' +
              d1SizeBar +
              d1ReadBar +
              d1WriteBar +
            '</div>' +
          '</div>' +
          (Array.isArray(cf.partialErrors) && cf.partialErrors.length > 0
            ? '<div class="cf-warn-note">部分指标降级：' + esc(cf.partialErrors.join("；")) + '</div>'
            : '');
      }

      return (
        '<section class="card cf-card">' +
          '<div class="cf-head">' +
            '<div class="cf-title">' +
              '<h2>Cloudflare 实时用量与额度</h2>' +
              (cf && cf.configured && cf.fetchedAt
                ? '<span class="cf-meta">' + (cf.cached ? "60s 缓存 · " : "") + '更新于 ' + esc(fmtIsoRelative(cf.fetchedAt)) + '</span>'
                : '') +
            '</div>' +
            '<div class="cf-actions">' +
              '<div class="seg-toggle" role="group" aria-label="参考套餐">' +
                '<button type="button" data-cf-plan="free" class="' + (planKey === "free" ? "active" : "") + '">Free 基准</button>' +
                '<button type="button" data-cf-plan="paid" class="' + (planKey === "paid" ? "active" : "") + '">Paid 基准</button>' +
              '</div>' +
              '<button type="button" class="btn sm" id="cf-refresh-btn" ' + (artState.cfLoading ? "disabled" : "") + '>' + (artState.cfLoading ? "刷新中..." : "刷新额度") + '</button>' +
            '</div>' +
          '</div>' +
          bodyHtml +
        '</section>'
      );
    }

    function renderSharesTab() {
      const data = artState.shares || { items: [], total: 0, limit: 25, offset: 0 };
      const items = data.items || [];
      const curPage = Math.floor((data.offset || 0) / (data.limit || 25)) + 1;
      const totalPages = Math.max(1, Math.ceil((data.total || 0) / (data.limit || 25)));

      return (
        '<div class="toolbar">' +
          '<div class="filters">' +
            '<input id="art-shares-q" class="input search-input" type="search" value="' + esc(artState.sharesQ) + '" placeholder="搜索标题 / slug / 域名 / 路径 / 用户邮箱..." />' +
            '<select id="art-shares-status" class="select" aria-label="分享状态">' +
              '<option value="all"' + (artState.sharesStatus === "all" ? " selected" : "") + '>全部状态</option>' +
              '<option value="active"' + (artState.sharesStatus === "active" ? " selected" : "") + '>活跃</option>' +
              '<option value="expired"' + (artState.sharesStatus === "expired" ? " selected" : "") + '>已过期</option>' +
              '<option value="revoked"' + (artState.sharesStatus === "revoked" ? " selected" : "") + '>已下架</option>' +
            '</select>' +
            '<select id="art-shares-access" class="select" aria-label="访问权限">' +
              '<option value="all"' + (artState.sharesAccess === "all" ? " selected" : "") + '>全部权限</option>' +
              '<option value="public"' + (artState.sharesAccess === "public" ? " selected" : "") + '>公开</option>' +
              '<option value="code"' + (artState.sharesAccess === "code" ? " selected" : "") + '>访问码</option>' +
            '</select>' +
            '<select id="art-shares-sort" class="select" aria-label="排序">' +
              '<option value="updated"' + (artState.sharesSort === "updated" ? " selected" : "") + '>最近更新</option>' +
              '<option value="size"' + (artState.sharesSort === "size" ? " selected" : "") + '>体积最大</option>' +
              '<option value="expires"' + (artState.sharesSort === "expires" ? " selected" : "") + '>最快到期</option>' +
              '<option value="created"' + (artState.sharesSort === "created" ? " selected" : "") + '>最新创建</option>' +
            '</select>' +
          '</div>' +
          '<span class="count-meta">共 ' + fmt(data.total) + ' 条分享</span>' +
        '</div>' +
        '<div class="table-wrap"><table><thead><tr>' +
          '<th>产物与链接</th><th>所属用户</th><th>权限</th><th class="num">文件 / 容量</th><th class="num">到期时间</th><th>状态</th><th class="num">操作</th>' +
        '</tr></thead><tbody>' +
        (items.length === 0
          ? '<tr><td colspan="7" class="empty">' + (artState.loading ? "正在加载分享列表..." : "暂无匹配的产物分享") + '</td></tr>'
          : items.map((s) => {
              const userLabel = s.userEmail || s.userDisplayName || s.userId;
              const isRevoked = s.status === "revoked";
              return (
                '<tr>' +
                  '<td>' +
                    '<div style="font-weight:600;max-width:280px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + esc(s.title) + '</div>' +
                    '<a class="share-link mono" href="' + esc(s.shareUrl) + '" target="_blank" rel="noopener noreferrer">' + esc(s.shareUrl) + '</a>' +
                  '</td>' +
                  '<td>' +
                    '<button type="button" class="link-btn" data-open-user="' + esc(s.userId) + '">' + esc(userLabel) + '</button>' +
                    '<div class="user-sub mono">' + esc(s.userId) + '</div>' +
                  '</td>' +
                  '<td><span class="badge ' + (s.accessMode === "code" ? "code" : "public") + '">' + (s.accessMode === "code" ? "访问码" : "公开") + '</span></td>' +
                  '<td class="num">' + fmt(s.fileCount) + ' 文件 · ' + esc(fmtBytesFull(s.totalBytes)) + '</td>' +
                  '<td class="num"><div class="time-stack"><span>' + esc(fmtIsoDate(s.expiresAt)) + '</span><span class="time-sub">更新 ' + esc(fmtIsoRelative(s.updatedAt)) + '</span></div></td>' +
                  '<td><span class="badge ' + esc(s.status) + '">' + esc(shareStatusLabel(s.status)) + '</span></td>' +
                  '<td class="num">' +
                    (isRevoked
                      ? '<span class="time-sub">已下架</span>'
                      : '<button type="button" class="btn sm danger-outline" data-revoke-share="' + esc(s.slug) + '" data-revoke-title="' + esc(s.title) + '">下架</button>') +
                  '</td>' +
                '</tr>'
              );
            }).join("")) +
        '</tbody></table></div>' +
        '<div class="pager">' +
          '<span>第 ' + curPage + ' / ' + totalPages + ' 页 · 每页 ' + (data.limit || 25) + ' 条</span>' +
          '<div class="pager-btns">' +
            '<button type="button" class="btn sm" id="art-shares-prev" ' + (curPage <= 1 ? "disabled" : "") + '>上一页</button>' +
            '<button type="button" class="btn sm" id="art-shares-next" ' + (curPage >= totalPages ? "disabled" : "") + '>下一页</button>' +
          '</div>' +
        '</div>'
      );
    }

    function renderSubdomainsTab() {
      const data = artState.subdomains || { items: [], total: 0, limit: 50, offset: 0 };
      const items = data.items || [];
      return (
        '<div class="toolbar">' +
          '<div class="filters">' +
            '<input id="art-subs-q" class="input search-input" type="search" value="' + esc(artState.subdomainsQ) + '" placeholder="搜索子域名 / 用户邮箱 / User ID..." />' +
          '</div>' +
          '<span class="count-meta">共 ' + fmt(data.total) + ' 个专属域名</span>' +
        '</div>' +
        '<div class="table-wrap"><table><thead><tr>' +
          '<th>专属域名</th><th>归属用户</th><th class="num">活跃分享</th><th class="num">占用容量</th><th class="num">认领时间</th><th class="num">操作</th>' +
        '</tr></thead><tbody>' +
        (items.length === 0
          ? '<tr><td colspan="6" class="empty">' + (artState.loading ? "正在加载专属域名..." : "暂无已认领的专属域名") + '</td></tr>'
          : items.map((item) => {
              const userLabel = item.userEmail || item.userDisplayName || item.userId;
              return (
                '<tr>' +
                  '<td><a class="share-link mono" href="https://' + esc(item.domain) + '/" target="_blank" rel="noopener noreferrer">' + esc(item.domain) + '</a></td>' +
                  '<td><button type="button" class="link-btn" data-open-user="' + esc(item.userId) + '">' + esc(userLabel) + '</button><div class="user-sub mono">' + esc(item.userId) + '</div></td>' +
                  '<td class="num">' + fmt(item.activeShares) + '</td>' +
                  '<td class="num">' + esc(fmtBytesFull(item.activeBytes)) + '</td>' +
                  '<td class="num">' + esc(fmtIsoDate(item.createdAt)) + '</td>' +
                  '<td class="num"><button type="button" class="btn sm danger-outline" data-reclaim-sub="' + esc(item.subdomain) + '" data-reclaim-active="' + Number(item.activeShares || 0) + '">收回</button></td>' +
                '</tr>'
              );
            }).join("")) +
        '</tbody></table></div>'
      );
    }

    function renderQuotasTab() {
      const q = artState.quotas;
      if (!q || !q.global) {
        return '<div class="empty">' + (artState.loading ? "正在加载配额设置..." : "暂无配额数据") + '</div>';
      }
      const g = q.global;
      const eff = g.effective || {};
      const defs = g.defaults || {};
      const overrides = q.overrides || [];
      const f = artState.overrideForm;

      return (
        '<div class="quota-sections">' +
          '<div class="quota-box">' +
            '<h3>全站默认配额设置（即时生效）</h3>' +
            '<p class="quota-desc">优先级：单人覆盖 &gt; 全局 D1 设置 &gt; 环境变量 / 系统默认。' +
              (g.updatedAt ? ' 最近更新：' + esc(fmtIsoRelative(g.updatedAt)) + (g.updatedBy ? '（' + esc(g.updatedBy) + '）' : '') : ' 当前使用系统默认值。') +
            '</p>' +
            '<div class="quota-form-grid">' +
              '<div class="quota-field">' +
                '<label for="gq-max-shares">单账号最大活跃分享数</label>' +
                '<input id="gq-max-shares" class="input" type="number" min="1" max="10000" value="' + esc(eff.maxShares) + '" />' +
                '<small>系统默认：' + fmt(defs.maxShares) + '</small>' +
              '</div>' +
              '<div class="quota-field">' +
                '<label for="gq-quota-mb">单账号存储配额 (MB)</label>' +
                '<input id="gq-quota-mb" class="input" type="number" min="1" step="any" value="' + esc(bytesToMbInput(eff.quotaBytes)) + '" />' +
                '<small>系统默认：' + esc(fmtBytesFull(defs.quotaBytes)) + '</small>' +
              '</div>' +
              '<div class="quota-field">' +
                '<label for="gq-max-subs">单账号最大专属域名数</label>' +
                '<input id="gq-max-subs" class="input" type="number" min="1" max="100" value="' + esc(eff.maxSubdomains) + '" />' +
                '<small>系统默认：' + fmt(defs.maxSubdomains) + '</small>' +
              '</div>' +
              '<div class="quota-field">' +
                '<label for="gq-bundle-mb">单包最大体积 (MB)</label>' +
                '<input id="gq-bundle-mb" class="input" type="number" min="1" max="50" step="any" value="' + esc(bytesToMbInput(eff.maxBundleBytes)) + '" />' +
                '<small>默认 ' + esc(fmtBytesFull(defs.maxBundleBytes)) + ' · 上限 50 MB</small>' +
              '</div>' +
              '<div class="quota-field">' +
                '<label for="gq-bundle-files">单包最大文件数</label>' +
                '<input id="gq-bundle-files" class="input" type="number" min="1" max="512" value="' + esc(eff.maxBundleFiles) + '" />' +
                '<small>默认 ' + fmt(defs.maxBundleFiles) + ' · 上限 512</small>' +
              '</div>' +
            '</div>' +
            '<div class="quota-actions">' +
              '<button type="button" class="btn primary" id="save-global-quotas-btn">保存全局设置</button>' +
              '<button type="button" class="btn" id="reset-global-quotas-btn">恢复系统默认</button>' +
            '</div>' +
          '</div>' +

          '<div class="quota-box">' +
            '<h3>单人专属配额覆盖（' + fmt(overrides.length) + ' 人）</h3>' +
            '<p class="quota-desc">为指定 User ID 设置个性化上限；任意项留空则沿用全站默认。也可在任意用户的右侧详情抽屉中直接设置。</p>' +
            '<div class="quota-form-grid override-grid">' +
              '<div class="quota-field">' +
                '<label for="oq-user-id">目标 User ID</label>' +
                '<input id="oq-user-id" class="input mono" type="text" value="' + esc(f.userId) + '" placeholder="usr_..." />' +
              '</div>' +
              '<div class="quota-field">' +
                '<label for="oq-max-shares">分享数上限</label>' +
                '<input id="oq-max-shares" class="input" type="number" min="1" max="10000" value="' + esc(f.maxShares) + '" placeholder="沿用全局" />' +
              '</div>' +
              '<div class="quota-field">' +
                '<label for="oq-quota-mb">存储配额 (MB)</label>' +
                '<input id="oq-quota-mb" class="input" type="number" min="1" step="any" value="' + esc(f.quotaMb) + '" placeholder="沿用全局" />' +
              '</div>' +
              '<div class="quota-field">' +
                '<label for="oq-max-subs">专属域名数</label>' +
                '<input id="oq-max-subs" class="input" type="number" min="1" max="100" value="' + esc(f.maxSubdomains) + '" placeholder="沿用全局" />' +
              '</div>' +
              '<div class="quota-field">' +
                '<label for="oq-note">备注（可选）</label>' +
                '<input id="oq-note" class="input" type="text" maxlength="200" value="' + esc(f.note) + '" placeholder="例如：核心贡献者 / 赞助用户" />' +
              '</div>' +
            '</div>' +
            '<div class="quota-actions" style="margin-bottom:14px;">' +
              '<button type="button" class="btn primary" id="save-user-override-btn">保存单人覆盖</button>' +
              '<button type="button" class="btn" id="clear-override-form-btn">清空表单</button>' +
            '</div>' +
            '<div class="table-wrap"><table><thead><tr>' +
              '<th>用户</th><th class="num">分享数上限</th><th class="num">存储配额</th><th class="num">域名上限</th><th>备注</th><th class="num">更新时间</th><th class="num">操作</th>' +
            '</tr></thead><tbody>' +
            (overrides.length === 0
              ? '<tr><td colspan="7" class="empty">当前没有单人配额覆盖，全部用户沿用全站默认限制</td></tr>'
              : overrides.map((o) => {
                  const label = o.userEmail || o.userDisplayName || o.userId;
                  return (
                    '<tr>' +
                      '<td><button type="button" class="link-btn" data-open-user="' + esc(o.userId) + '">' + esc(label) + '</button><div class="user-sub mono">' + esc(o.userId) + '</div></td>' +
                      '<td class="num">' + (o.maxShares != null ? fmt(o.maxShares) : '<span class="time-sub">默认</span>') + '</td>' +
                      '<td class="num">' + (o.quotaBytes != null ? esc(fmtBytesFull(o.quotaBytes)) : '<span class="time-sub">默认</span>') + '</td>' +
                      '<td class="num">' + (o.maxSubdomains != null ? fmt(o.maxSubdomains) : '<span class="time-sub">默认</span>') + '</td>' +
                      '<td>' + esc(o.note || "—") + '</td>' +
                      '<td class="num">' + esc(fmtIsoRelative(o.updatedAt)) + '</td>' +
                      '<td class="num" style="white-space:nowrap;">' +
                        '<button type="button" class="btn sm" data-edit-override="' + esc(o.userId) + '">编辑</button> ' +
                        '<button type="button" class="btn sm danger-outline" data-delete-override="' + esc(o.userId) + '">恢复默认</button>' +
                      '</td>' +
                    '</tr>'
                  );
                }).join("")) +
            '</tbody></table></div>' +
          '</div>' +
        '</div>'
      );
    }

    function renderArtifactsView() {
      const ov = artState.overview;
      const topUsers = (ov && ov.topUsers) || [];
      return (
        (artState.error
          ? '<div class="card" style="padding:12px 16px;margin-bottom:16px;color:var(--danger);font-size:13px;">' + esc(artState.error) + '</div>'
          : '') +
        '<section class="art-kpi-grid">' +
          '<div class="card kpi-card">' +
            '<div class="kpi-top"><span class="kpi-label">活跃分享数</span></div>' +
            '<div class="kpi-val">' + (ov ? fmt(ov.activeShares) : "—") + '</div>' +
            '<div class="kpi-sub">' + (ov ? '近 24h +' + fmt(ov.createdLast24h) + ' · 过期 ' + fmt(ov.expiredShares) + ' · 下架 ' + fmt(ov.revokedShares) : "加载中...") + '</div>' +
          '</div>' +
          '<div class="card kpi-card">' +
            '<div class="kpi-top"><span class="kpi-label">活跃总容量</span></div>' +
            '<div class="kpi-val">' + (ov ? esc(fmtBytesFull(ov.activeBytes)) : "—") + '</div>' +
            '<div class="kpi-sub">' + (ov ? '共 ' + fmt(ov.activeFiles) + ' 个文件 · 累计 ' + fmt(ov.totalShares) + ' 条记录' : "加载中...") + '</div>' +
          '</div>' +
          '<div class="card kpi-card">' +
            '<div class="kpi-top"><span class="kpi-label">已认领专属域名</span></div>' +
            '<div class="kpi-val">' + (ov ? fmt(ov.claimedSubdomains) : "—") + '</div>' +
            '<div class="kpi-sub">*.' + esc((ov && ov.baseDomain) || "chost.page") + '</div>' +
          '</div>' +
          '<div class="card kpi-card">' +
            '<div class="kpi-top"><span class="kpi-label">活跃创作者</span></div>' +
            '<div class="kpi-val">' + (ov ? fmt(ov.activeCreators) : "—") + '</div>' +
            '<div class="kpi-sub">' + (ov ? '个性化配额 ' + fmt(ov.overriddenAccounts) + ' 人' : "加载中...") + '</div>' +
          '</div>' +
        '</section>' +
        renderCloudflareCard() +
        (topUsers.length > 0
          ? '<section class="card top-users-bar">' +
              '<span class="top-users-label">Top 存储占用：</span>' +
              topUsers.slice(0, 8).map((u) => {
                const name = u.userEmail || u.userDisplayName || u.userId;
                return '<button type="button" class="top-user-chip" data-open-user="' + esc(u.userId) + '">' +
                  esc(name) + '<span>' + esc(fmtBytesFull(u.activeBytes)) + ' · ' + fmt(u.activeShares) + ' 个</span></button>';
              }).join("") +
            '</section>'
          : '') +
        '<section class="card panel">' +
          '<div class="subtabs" role="tablist">' +
            '<button type="button" class="subtab' + (artState.subTab === "shares" ? " active" : "") + '" data-art-subtab="shares">分享列表</button>' +
            '<button type="button" class="subtab' + (artState.subTab === "subdomains" ? " active" : "") + '" data-art-subtab="subdomains">专属域名</button>' +
            '<button type="button" class="subtab' + (artState.subTab === "quotas" ? " active" : "") + '" data-art-subtab="quotas">配额设置</button>' +
          '</div>' +
          (artState.subTab === "shares"
            ? renderSharesTab()
            : artState.subTab === "subdomains"
              ? renderSubdomainsTab()
              : renderQuotasTab()) +
        '</section>'
      );
    }

    function renderDrawerArtifactsSection() {
      if (state.drawerArtifactsLoading) {
        return '<div class="sec-head"><h3>产物分享与配额</h3></div><div class="item-sub">正在读取该用户的产物分享与配额...</div>';
      }
      if (state.drawerArtifactsError) {
        return '<div class="sec-head"><h3>产物分享与配额</h3><button type="button" class="btn sm" id="retry-drawer-art">重试</button></div><div class="item-sub" style="color:var(--danger);">' + esc(state.drawerArtifactsError) + '</div>';
      }
      const data = state.drawerArtifacts;
      if (!data) {
        return '<div class="sec-head"><h3>产物分享与配额</h3></div><div class="item-sub">暂无数据</div>';
      }
      const q = data.quotas || {};
      const ov = q.override || {};
      const u = data.usage || {};
      const subs = data.subdomains || [];
      const shares = data.shares || [];

      return (
        '<div class="sec-head">' +
          '<h3>产物分享与配额 ' + (q.isOverridden ? '<span class="badge custom">已定制</span>' : '<span class="badge public">全站默认</span>') + '</h3>' +
          '<button type="button" class="btn sm" id="toggle-drawer-quota-btn">' + (state.drawerQuotaEditOpen ? "收起配额" : "调整配额") + '</button>' +
        '</div>' +
        '<div class="drawer-quota-grid">' +
          '<div class="drawer-stat"><div class="drawer-stat-label">活跃分享</div><div class="drawer-stat-val">' + fmt(u.activeShares) + ' / ' + fmt(q.maxShares) + '</div></div>' +
          '<div class="drawer-stat"><div class="drawer-stat-label">已用容量</div><div class="drawer-stat-val">' + esc(fmtBytesFull(u.activeBytes)) + ' / ' + esc(fmtBytesFull(q.quotaBytes)) + '</div></div>' +
          '<div class="drawer-stat"><div class="drawer-stat-label">专属域名</div><div class="drawer-stat-val">' + fmt(subs.length) + ' / ' + fmt(q.maxSubdomains) + '</div></div>' +
        '</div>' +
        (ov.note ? '<div class="item-sub" style="margin-bottom:8px;">配额备注：' + esc(ov.note) + '</div>' : '') +
        (state.drawerQuotaEditOpen
          ? '<div class="drawer-quota-form">' +
              '<div class="drawer-quota-inputs">' +
                '<div class="quota-field"><label for="dq-max-shares">分享上限</label><input id="dq-max-shares" class="input" type="number" min="1" max="10000" value="' + esc(ov.maxShares ?? "") + '" placeholder="默认 ' + fmt(q.global && q.global.maxShares) + '" /></div>' +
                '<div class="quota-field"><label for="dq-quota-mb">容量 (MB)</label><input id="dq-quota-mb" class="input" type="number" min="1" step="any" value="' + esc(bytesToMbInput(ov.quotaBytes)) + '" placeholder="默认 ' + esc(bytesToMbInput(q.global && q.global.quotaBytes)) + '" /></div>' +
                '<div class="quota-field"><label for="dq-max-subs">域名上限</label><input id="dq-max-subs" class="input" type="number" min="1" max="100" value="' + esc(ov.maxSubdomains ?? "") + '" placeholder="默认 ' + fmt(q.global && q.global.maxSubdomains) + '" /></div>' +
              '</div>' +
              '<div class="quota-field"><label for="dq-note">备注（可选）</label><input id="dq-note" class="input" type="text" maxlength="200" value="' + esc(ov.note || "") + '" placeholder="留空或填写说明" /></div>' +
              '<div class="quota-actions">' +
                '<button type="button" class="btn sm primary" id="save-drawer-quota-btn">保存专属配额</button>' +
                (q.isOverridden ? '<button type="button" class="btn sm danger-outline" id="reset-drawer-quota-btn">恢复默认</button>' : '') +
              '</div>' +
            '</div>'
          : '') +
        (subs.length > 0
          ? '<div class="tag-row" style="margin-bottom:10px;">' +
              subs.map((s) => '<a class="badge provider mono" style="text-decoration:none;" href="https://' + esc(s.domain) + '/" target="_blank" rel="noopener noreferrer">' + esc(s.domain) + '</a>').join("") +
            '</div>'
          : '') +
        (shares.length === 0
          ? '<div class="item-sub">该用户暂无产物分享记录</div>'
          : shares.slice(0, 10).map((s) =>
              '<div class="item-card">' +
                '<div class="item-main">' +
                  '<div class="item-title">' + esc(s.title) + ' <span class="badge ' + esc(s.status) + '">' + esc(shareStatusLabel(s.status)) + '</span></div>' +
                  '<div class="item-sub"><a class="share-link mono" href="' + esc(s.shareUrl) + '" target="_blank" rel="noopener noreferrer">' + esc(s.shareUrl) + '</a></div>' +
                  '<div class="item-sub">' + fmt(s.fileCount) + ' 文件 · ' + esc(fmtBytesFull(s.totalBytes)) + ' · 更新 ' + esc(fmtIsoRelative(s.updatedAt)) + '</div>' +
                '</div>' +
                (s.status !== "revoked"
                  ? '<button type="button" class="btn sm danger-outline" data-drawer-revoke-share="' + esc(s.slug) + '">下架</button>'
                  : '') +
              '</div>'
            ).join(""))
      );
    }

    let artSearchTimer = null;
    function bindArtifactsEvents() {
      document.querySelectorAll("[data-open-user]").forEach((btn) => {
        btn.addEventListener("click", () => openUserDrawer(btn.dataset.openUser));
      });

      document.querySelectorAll("[data-cf-plan]").forEach((btn) => {
        btn.addEventListener("click", () => {
          artState.cfPlanView = btn.dataset.cfPlan;
          renderMain();
        });
      });

      const cfRefreshBtn = $("cf-refresh-btn");
      if (cfRefreshBtn) {
        cfRefreshBtn.addEventListener("click", () => loadCloudflareUsage(true));
      }

      document.querySelectorAll("[data-art-subtab]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const nextTab = btn.dataset.artSubtab;
          if (artState.subTab === nextTab) return;
          artState.subTab = nextTab;
          renderMain();
          try {
            if (nextTab === "shares") await loadArtifactsShares(0);
            else if (nextTab === "subdomains") await loadArtifactsSubdomains(0);
            else await loadArtifactsQuotas();
          } catch (err) {
            showToast("加载失败：" + (err && err.message ? err.message : err));
          } finally {
            renderMain();
          }
        });
      });

      // Shares tab bindings
      const sharesQ = $("art-shares-q");
      if (sharesQ) {
        sharesQ.addEventListener("input", (e) => {
          artState.sharesQ = e.target.value;
          clearTimeout(artSearchTimer);
          artSearchTimer = setTimeout(() => loadArtifactsShares(0).then(renderMain).catch((err) => showToast(err.message)), 260);
        });
        sharesQ.addEventListener("keydown", (e) => {
          if (e.key === "Enter" && !e.isComposing) {
            clearTimeout(artSearchTimer);
            loadArtifactsShares(0).then(renderMain).catch((err) => showToast(err.message));
          }
        });
      }
      const statusSel = $("art-shares-status");
      if (statusSel) statusSel.addEventListener("change", (e) => { artState.sharesStatus = e.target.value; loadArtifactsShares(0).then(renderMain).catch((err) => showToast(err.message)); });
      const accessSel = $("art-shares-access");
      if (accessSel) accessSel.addEventListener("change", (e) => { artState.sharesAccess = e.target.value; loadArtifactsShares(0).then(renderMain).catch((err) => showToast(err.message)); });
      const sortSel = $("art-shares-sort");
      if (sortSel) sortSel.addEventListener("change", (e) => { artState.sharesSort = e.target.value; loadArtifactsShares(0).then(renderMain).catch((err) => showToast(err.message)); });

      const prevBtn = $("art-shares-prev");
      if (prevBtn) prevBtn.addEventListener("click", () => loadArtifactsShares(Math.max(0, artState.shares.offset - artState.shares.limit)).then(renderMain));
      const nextBtn = $("art-shares-next");
      if (nextBtn) nextBtn.addEventListener("click", () => loadArtifactsShares(artState.shares.offset + artState.shares.limit).then(renderMain));

      document.querySelectorAll("[data-revoke-share]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const slug = btn.dataset.revokeShare;
          const title = btn.dataset.revokeTitle || slug;
          if (!window.confirm("确认强制下架产物「" + title + "」（" + slug + "）？下架后访客将立即看到 410。")) return;
          try {
            await apiFetch("/v1/admin/artifacts/shares/" + encodeURIComponent(slug) + "/revoke", { method: "POST" });
            showToast("已强制下架分享");
            await loadArtifactsAll();
          } catch (err) {
            showToast("下架失败：" + (err && err.message ? err.message : err));
          }
        });
      });

      // Subdomains tab bindings
      const subsQ = $("art-subs-q");
      if (subsQ) {
        subsQ.addEventListener("input", (e) => {
          artState.subdomainsQ = e.target.value;
          clearTimeout(artSearchTimer);
          artSearchTimer = setTimeout(() => loadArtifactsSubdomains(0).then(renderMain).catch((err) => showToast(err.message)), 260);
        });
      }

      document.querySelectorAll("[data-reclaim-sub]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const sub = btn.dataset.reclaimSub;
          const activeCount = Number(btn.dataset.reclaimActive || 0);
          const msg = activeCount > 0
            ? "专属域名 " + sub + " 下仍有 " + activeCount + " 个活跃分享。确认强制收回域名并同时下架其名下全部活跃分享？"
            : "确认收回专属域名 " + sub + "？";
          if (!window.confirm(msg)) return;
          try {
            const suffix = activeCount > 0 ? "?force=1" : "";
            await apiFetch("/v1/admin/artifacts/subdomains/" + encodeURIComponent(sub) + suffix, { method: "DELETE" });
            showToast("已收回专属域名 " + sub);
            await loadArtifactsAll();
          } catch (err) {
            showToast("收回失败：" + (err && err.message ? err.message : err));
          }
        });
      });

      // Quotas tab bindings
      const saveGlobalBtn = $("save-global-quotas-btn");
      if (saveGlobalBtn) {
        saveGlobalBtn.addEventListener("click", async () => {
          const maxShares = parseNullableIntField($("gq-max-shares").value);
          const quotaBytes = parseNullableMbToBytes($("gq-quota-mb").value);
          const maxSubdomains = parseNullableIntField($("gq-max-subs").value);
          const maxBundleBytes = parseNullableMbToBytes($("gq-bundle-mb").value);
          const maxBundleFiles = parseNullableIntField($("gq-bundle-files").value);
          if ([maxShares, quotaBytes, maxSubdomains, maxBundleBytes, maxBundleFiles].some((v) => Number.isNaN(v))) {
            showToast("请填写合法的正整数配额值");
            return;
          }
          try {
            await apiFetch("/v1/admin/artifacts/quotas/global", {
              method: "PUT",
              body: { maxShares, quotaBytes, maxSubdomains, maxBundleBytes, maxBundleFiles },
            });
            showToast("已保存全局默认配额，立即生效");
            await Promise.all([loadArtifactsOverview(), loadArtifactsQuotas()]);
            renderMain();
          } catch (err) {
            showToast("保存失败：" + (err && err.message ? err.message : err));
          }
        });
      }

      const resetGlobalBtn = $("reset-global-quotas-btn");
      if (resetGlobalBtn) {
        resetGlobalBtn.addEventListener("click", async () => {
          if (!window.confirm("确认将全站默认配额全部恢复为系统默认值？")) return;
          try {
            await apiFetch("/v1/admin/artifacts/quotas/global", {
              method: "PUT",
              body: {
                maxShares: null,
                quotaBytes: null,
                maxSubdomains: null,
                maxBundleBytes: null,
                maxBundleFiles: null,
              },
            });
            showToast("已恢复系统默认配额");
            await Promise.all([loadArtifactsOverview(), loadArtifactsQuotas()]);
            renderMain();
          } catch (err) {
            showToast("恢复失败：" + (err && err.message ? err.message : err));
          }
        });
      }

      const saveUserOverrideBtn = $("save-user-override-btn");
      if (saveUserOverrideBtn) {
        saveUserOverrideBtn.addEventListener("click", async () => {
          const userId = ($("oq-user-id").value || "").trim();
          if (!userId) {
            showToast("请输入目标 User ID");
            return;
          }
          const maxShares = parseNullableIntField($("oq-max-shares").value);
          const quotaBytes = parseNullableMbToBytes($("oq-quota-mb").value);
          const maxSubdomains = parseNullableIntField($("oq-max-subs").value);
          const note = ($("oq-note").value || "").trim() || null;
          if ([maxShares, quotaBytes, maxSubdomains].some((v) => Number.isNaN(v))) {
            showToast("请填写合法的正数或留空");
            return;
          }
          try {
            await apiFetch("/v1/admin/artifacts/quotas/users/" + encodeURIComponent(userId), {
              method: "PUT",
              body: { maxShares, quotaBytes, maxSubdomains, note },
            });
            artState.overrideForm = { userId: "", maxShares: "", quotaMb: "", maxSubdomains: "", note: "" };
            showToast("已更新单人专属配额");
            await Promise.all([loadArtifactsOverview(), loadArtifactsQuotas()]);
            renderMain();
          } catch (err) {
            showToast("保存失败：" + (err && err.message ? err.message : err));
          }
        });
      }

      const clearOverrideBtn = $("clear-override-form-btn");
      if (clearOverrideBtn) {
        clearOverrideBtn.addEventListener("click", () => {
          artState.overrideForm = { userId: "", maxShares: "", quotaMb: "", maxSubdomains: "", note: "" };
          renderMain();
        });
      }

      document.querySelectorAll("[data-edit-override]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const uid = btn.dataset.editOverride;
          const found = ((artState.quotas && artState.quotas.overrides) || []).find((o) => o.userId === uid);
          if (!found) return;
          artState.overrideForm = {
            userId: found.userId,
            maxShares: found.maxShares != null ? String(found.maxShares) : "",
            quotaMb: bytesToMbInput(found.quotaBytes),
            maxSubdomains: found.maxSubdomains != null ? String(found.maxSubdomains) : "",
            note: found.note || "",
          };
          renderMain();
        });
      });

      document.querySelectorAll("[data-delete-override]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const uid = btn.dataset.deleteOverride;
          if (!window.confirm("确认清除用户 " + uid + " 的专属配额，恢复沿用全站默认？")) return;
          try {
            await apiFetch("/v1/admin/artifacts/quotas/users/" + encodeURIComponent(uid), { method: "DELETE" });
            showToast("已恢复该用户为默认配额");
            await Promise.all([loadArtifactsOverview(), loadArtifactsQuotas()]);
            renderMain();
          } catch (err) {
            showToast("操作失败：" + (err && err.message ? err.message : err));
          }
        });
      });
    }

    function bindDrawerArtifactsEvents(uid) {
      const retryBtn = $("retry-drawer-art");
      if (retryBtn) retryBtn.addEventListener("click", () => loadDrawerUserArtifacts(uid));

      const toggleBtn = $("toggle-drawer-quota-btn");
      if (toggleBtn) {
        toggleBtn.addEventListener("click", () => {
          state.drawerQuotaEditOpen = !state.drawerQuotaEditOpen;
          renderMain();
        });
      }

      const saveBtn = $("save-drawer-quota-btn");
      if (saveBtn) {
        saveBtn.addEventListener("click", async () => {
          const maxShares = parseNullableIntField($("dq-max-shares").value);
          const quotaBytes = parseNullableMbToBytes($("dq-quota-mb").value);
          const maxSubdomains = parseNullableIntField($("dq-max-subs").value);
          const note = ($("dq-note").value || "").trim() || null;
          if ([maxShares, quotaBytes, maxSubdomains].some((v) => Number.isNaN(v))) {
            showToast("请填写合法的正数或留空");
            return;
          }
          try {
            await apiFetch("/v1/admin/artifacts/quotas/users/" + encodeURIComponent(uid), {
              method: "PUT",
              body: { maxShares, quotaBytes, maxSubdomains, note },
            });
            showToast("已保存该用户的专属配额");
            await loadDrawerUserArtifacts(uid);
            if (state.activeView === "artifacts") await loadArtifactsAll();
          } catch (err) {
            showToast("保存失败：" + (err && err.message ? err.message : err));
          }
        });
      }

      const resetBtn = $("reset-drawer-quota-btn");
      if (resetBtn) {
        resetBtn.addEventListener("click", async () => {
          if (!window.confirm("确认清除该用户的专属配额并恢复全站默认？")) return;
          try {
            await apiFetch("/v1/admin/artifacts/quotas/users/" + encodeURIComponent(uid), { method: "DELETE" });
            showToast("已恢复该用户为默认配额");
            await loadDrawerUserArtifacts(uid);
            if (state.activeView === "artifacts") await loadArtifactsAll();
          } catch (err) {
            showToast("恢复失败：" + (err && err.message ? err.message : err));
          }
        });
      }

      document.querySelectorAll("[data-drawer-revoke-share]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const slug = btn.dataset.drawerRevokeShare;
          if (!window.confirm("确认强制下架分享 " + slug + "？")) return;
          try {
            await apiFetch("/v1/admin/artifacts/shares/" + encodeURIComponent(slug) + "/revoke", { method: "POST" });
            showToast("已强制下架分享");
            await loadDrawerUserArtifacts(uid);
            if (state.activeView === "artifacts") await loadArtifactsAll();
          } catch (err) {
            showToast("下架失败：" + (err && err.message ? err.message : err));
          }
        });
      });
    }
`;
