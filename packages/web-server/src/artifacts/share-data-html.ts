/**
 * Offline self-contained HTML renderers for structured data artifacts
 * (.csv, .tsv, .xlsx, .xls, .json, .yaml, .yml, .toml, .xml).
 */
import {
  BASE_SHELL_CSS,
  MAX_INLINE_TABLE_ROWS,
  baseFileName,
  encodeRelativeHref,
  escapeHtml,
  formatByteSize,
  parseDelimitedTable,
  parseXlsxWorkbook,
  safeJsonForScript,
  type ParsedTableSheet,
} from "./share-data-parsers.ts";

const MAX_INLINE_TEXT_PREVIEW_CHARS = 512 * 1024;
const MAX_JSON_TREE_CHARS = 2 * 1024 * 1024;

export interface RenderDataArtifactOptions {
  readonly title: string;
  readonly entryPath: string;
  /** Omit for a single-file download with the original bytes embedded. */
  readonly assetPath?: string | undefined;
  readonly mediaType: string;
  readonly bytes: Buffer;
}

interface DataDownload {
  readonly assetPath: string;
  readonly inlineBytes?: Buffer | undefined;
}

function dataDownloadHref({ assetPath, inlineBytes }: DataDownload): string {
  return inlineBytes === undefined
    ? escapeHtml(encodeRelativeHref(assetPath))
    : `data:application/octet-stream;base64,${inlineBytes.toString("base64")}`;
}

function renderTabularDataHtml(
  params: DataDownload & {
    readonly title: string;
    readonly formatLabel: string;
    readonly sheets: readonly ParsedTableSheet[];
  },
): string {
  const safeTitle = escapeHtml(params.title);
  const safeFormat = escapeHtml(params.formatLabel);
  const safeHref = dataDownloadHref(params);
  const safeFileName = escapeHtml(baseFileName(params.assetPath));
  const firstSheet = params.sheets[0];
  const initialSummary = firstSheet
    ? `${String(firstSheet.totalRows)} rows × ${String(firstSheet.totalCols)} cols`
    : "0 rows";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeTitle}</title>
<style>${BASE_SHELL_CSS}
  .controls {
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
    padding: 10px 16px;
    background: var(--surface);
    border-bottom: 1px solid var(--border);
  }
  .tabs {
    display: flex;
    align-items: center;
    gap: 4px;
    overflow-x: auto;
    max-width: 100%;
  }
  .tab {
    height: 28px;
    padding: 0 11px;
    border-radius: 6px;
    border: 1px solid transparent;
    background: transparent;
    color: var(--text-muted);
    font: 500 12.5px/1 var(--font-ui);
    cursor: pointer;
    white-space: nowrap;
  }
  .tab:hover { background: var(--surface-subtle); color: var(--text); }
  .tab.active {
    background: var(--accent-soft);
    color: var(--accent);
    border-color: transparent;
  }
  .search-wrap {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
    margin-left: auto;
  }
  .counter {
    font-size: 12px;
    color: var(--text-muted);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .table-wrap {
    flex: 1 1 auto;
    min-height: 0;
    overflow: auto;
    background: var(--surface);
  }
  table {
    width: 100%;
    border-collapse: separate;
    border-spacing: 0;
    font-size: 13px;
    font-variant-numeric: tabular-nums;
  }
  thead th {
    position: sticky;
    top: 0;
    z-index: 2;
    text-align: left;
    padding: 9px 12px;
    background: var(--surface-subtle);
    color: var(--text);
    font-weight: 600;
    border-bottom: 1px solid var(--border-strong);
    border-right: 1px solid var(--border);
    white-space: nowrap;
    cursor: pointer;
    user-select: none;
  }
  thead th:hover { background: var(--surface-hover); }
  thead th.row-num, tbody td.row-num {
    width: 48px;
    text-align: right;
    color: var(--text-muted);
    background: var(--surface-subtle);
    cursor: default;
    font-size: 11.5px;
  }
  tbody td {
    padding: 7px 12px;
    border-bottom: 1px solid var(--border);
    border-right: 1px solid var(--border);
    vertical-align: top;
    max-width: 420px;
    overflow-wrap: anywhere;
    white-space: pre-wrap;
  }
  tbody tr:hover td:not(.row-num) { background: var(--surface-subtle); }
  .sort-ind { margin-left: 5px; font-size: 10px; color: var(--accent); }
  .empty {
    padding: 48px 16px;
    text-align: center;
    color: var(--text-muted);
    font-size: 13.5px;
  }
  @media (max-width: 640px) {
    .controls { padding: 8px 12px; }
    .search-wrap { width: 100%; margin-left: 0; }
  }
</style>
</head>
<body>
<header class="topbar">
  <div class="title-group">
    <h1 title="${safeTitle}">${safeTitle}</h1>
    <span class="badge">${safeFormat}</span>
    <span class="badge" id="meta-badge">${escapeHtml(initialSummary)}</span>
  </div>
  <div class="actions">
    <a class="btn" id="btn-dl" href="${safeHref}" download="${safeFileName}">Download ${safeFileName}</a>
  </div>
</header>
<div class="banner" id="trunc-banner" hidden></div>
<div class="controls">
  <div class="tabs" id="sheet-tabs" role="tablist"></div>
  <div class="search-wrap">
    <input type="search" class="search-input" id="search-box" placeholder="Filter rows..." autocomplete="off">
    <span class="counter" id="match-counter"></span>
  </div>
</div>
<main class="table-wrap" id="table-wrap"></main>
<script id="share-data" type="application/json">${safeJsonForScript({ sheets: params.sheets, maxInlineRows: MAX_INLINE_TABLE_ROWS })}</script>
<script>
(function () {
  var isZh = /^zh/i.test(navigator.language || "");
  var payload = JSON.parse(document.getElementById("share-data").textContent || "{}");
  var sheets = payload.sheets || [];
  var maxInlineRows = payload.maxInlineRows || 3000;
  var activeIdx = 0;
  var query = "";
  var sortCol = -1;
  var sortDir = 0;

  var tabsEl = document.getElementById("sheet-tabs");
  var searchEl = document.getElementById("search-box");
  var counterEl = document.getElementById("match-counter");
  var badgeEl = document.getElementById("meta-badge");
  var bannerEl = document.getElementById("trunc-banner");
  var wrapEl = document.getElementById("table-wrap");

  if (isZh) {
    searchEl.placeholder = "搜索过滤表格内容...";
    document.getElementById("btn-dl").textContent = "下载原文件";
  }

  function parseNumeric(raw) {
    var trimmed = String(raw || "").trim();
    if (!trimmed) return null;
    var cleaned = trimmed.replace(/^[+$€£¥,\\s]+|[,%\\s]+$/g, "").replace(/,/g, "");
    if (!cleaned) return null;
    var num = Number(cleaned);
    return Number.isFinite(num) ? num : null;
  }

  function isNumericColumn(rows, col) {
    var nonEmpty = 0;
    var numeric = 0;
    var limit = Math.min(rows.length, 300);
    for (var i = 0; i < limit; i++) {
      var val = String(rows[i][col] || "").trim();
      if (!val) continue;
      nonEmpty++;
      if (parseNumeric(val) !== null) numeric++;
    }
    return nonEmpty > 0 && numeric / nonEmpty >= 0.8;
  }

  function renderTabs() {
    tabsEl.textContent = "";
    if (sheets.length <= 1) return;
    for (var i = 0; i < sheets.length; i++) {
      (function (idx) {
        var btn = document.createElement("button");
        btn.type = "button";
        btn.role = "tab";
        btn.className = "tab" + (idx === activeIdx ? " active" : "");
        btn.setAttribute("aria-selected", idx === activeIdx ? "true" : "false");
        btn.textContent = sheets[idx].name;
        btn.addEventListener("click", function () {
          activeIdx = idx;
          sortCol = -1;
          sortDir = 0;
          renderTabs();
          renderTable();
        });
        tabsEl.appendChild(btn);
      })(i);
    }
  }

  function renderTable() {
    var sheet = sheets[activeIdx];
    wrapEl.textContent = "";
    if (!sheet) {
      var empty = document.createElement("div");
      empty.className = "empty";
      empty.textContent = isZh ? "无表格数据" : "No tabular data";
      wrapEl.appendChild(empty);
      return;
    }

    badgeEl.textContent = isZh
      ? sheet.totalRows + " 行 · " + sheet.totalCols + " 列"
      : sheet.totalRows + " rows × " + sheet.totalCols + " cols";

    if (sheet.truncated) {
      bannerEl.hidden = false;
      bannerEl.textContent = isZh
        ? "当前仅内联预览前 " + maxInlineRows + " 行（共 " + sheet.totalRows + " 行），请下载原文件查看完整数据。"
        : "Showing first " + maxInlineRows + " of " + sheet.totalRows + " rows inline. Download the original file for full data.";
    } else {
      bannerEl.hidden = true;
    }

    var q = query.trim().toLowerCase();
    var indexed = [];
    for (var r = 0; r < sheet.rows.length; r++) {
      var cells = sheet.rows[r];
      if (!q) {
        indexed.push({ i: r, cells: cells });
      } else {
        for (var c = 0; c < cells.length; c++) {
          if (String(cells[c] || "").toLowerCase().indexOf(q) !== -1) {
            indexed.push({ i: r, cells: cells });
            break;
          }
        }
      }
    }

    if (sortCol >= 0 && sortDir !== 0) {
      var numericMode = isNumericColumn(sheet.rows, sortCol);
      indexed.sort(function (a, b) {
        var av = String(a.cells[sortCol] || "").trim();
        var bv = String(b.cells[sortCol] || "").trim();
        if (!av && !bv) return a.i - b.i;
        if (!av) return 1;
        if (!bv) return -1;
        if (numericMode) {
          var an = parseNumeric(av);
          var bn = parseNumeric(bv);
          if (an !== null && bn !== null && an !== bn) return (an - bn) * sortDir;
        }
        var cmp = av.localeCompare(bv, undefined, { numeric: true, sensitivity: "base" });
        return cmp !== 0 ? cmp * sortDir : a.i - b.i;
      });
    }

    counterEl.textContent = isZh
      ? "匹配 " + indexed.length + " / 共 " + sheet.rows.length + " 行"
      : indexed.length + " / " + sheet.rows.length + " rows";

    if (sheet.headers.length === 0) {
      var noCols = document.createElement("div");
      noCols.className = "empty";
      noCols.textContent = isZh ? "工作表为空" : "Empty sheet";
      wrapEl.appendChild(noCols);
      return;
    }

    var table = document.createElement("table");
    var thead = document.createElement("thead");
    var headTr = document.createElement("tr");
    var numTh = document.createElement("th");
    numTh.className = "row-num";
    numTh.textContent = "#";
    headTr.appendChild(numTh);

    for (var col = 0; col < sheet.headers.length; col++) {
      (function (colIdx) {
        var th = document.createElement("th");
        th.textContent = sheet.headers[colIdx];
        if (sortCol === colIdx && sortDir !== 0) {
          var ind = document.createElement("span");
          ind.className = "sort-ind";
          ind.textContent = sortDir === 1 ? "▲" : "▼";
          th.appendChild(ind);
        }
        th.addEventListener("click", function () {
          if (sortCol !== colIdx) { sortCol = colIdx; sortDir = 1; }
          else if (sortDir === 1) { sortDir = -1; }
          else { sortCol = -1; sortDir = 0; }
          renderTable();
        });
        headTr.appendChild(th);
      })(col);
    }
    thead.appendChild(headTr);
    table.appendChild(thead);

    var tbody = document.createElement("tbody");
    if (indexed.length === 0) {
      var emptyTr = document.createElement("tr");
      var emptyTd = document.createElement("td");
      emptyTd.colSpan = sheet.headers.length + 1;
      emptyTd.className = "empty";
      emptyTd.textContent = isZh ? "没有匹配的行" : "No matching rows";
      emptyTr.appendChild(emptyTd);
      tbody.appendChild(emptyTr);
    } else {
      var frag = document.createDocumentFragment();
      for (var k = 0; k < indexed.length; k++) {
        var item = indexed[k];
        var tr = document.createElement("tr");
        var idxTd = document.createElement("td");
        idxTd.className = "row-num";
        idxTd.textContent = String(item.i + 1);
        tr.appendChild(idxTd);
        for (var j = 0; j < sheet.headers.length; j++) {
          var td = document.createElement("td");
          td.textContent = item.cells[j] || "";
          tr.appendChild(td);
        }
        frag.appendChild(tr);
      }
      tbody.appendChild(frag);
    }
    table.appendChild(tbody);
    wrapEl.appendChild(table);
  }

  searchEl.addEventListener("input", function () {
    query = searchEl.value || "";
    renderTable();
  });

  renderTabs();
  renderTable();
})();
</script>
</body>
</html>
`;
}

function renderJsonTreeHtml(
  params: DataDownload & {
    readonly title: string;
    readonly value: unknown;
    readonly byteLength: number;
  },
): string {
  const safeTitle = escapeHtml(params.title);
  const safeHref = dataDownloadHref(params);
  const safeFileName = escapeHtml(baseFileName(params.assetPath));
  const safeSize = escapeHtml(formatByteSize(params.byteLength));

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeTitle}</title>
<style>${BASE_SHELL_CSS}
  .controls {
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
    padding: 10px 16px;
    background: var(--surface);
    border-bottom: 1px solid var(--border);
  }
  .tree-wrap {
    flex: 1 1 auto;
    min-height: 0;
    overflow: auto;
    padding: 16px 20px 48px;
    font: 13px/1.65 var(--font-mono);
    background: var(--surface);
  }
  .node { margin-left: 18px; }
  .node.root { margin-left: 0; }
  .row {
    display: flex;
    align-items: baseline;
    gap: 4px;
    padding: 1px 4px;
    border-radius: 4px;
  }
  .row:hover { background: var(--surface-subtle); }
  .toggle {
    flex: 0 0 auto;
    width: 16px;
    height: 16px;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--text-muted);
    font: 11px/1 var(--font-mono);
    cursor: pointer;
    user-select: none;
  }
  .spacer { display: inline-block; width: 16px; flex: 0 0 auto; }
  .k { color: var(--tok-key); }
  .p { color: var(--text-muted); }
  .s { color: var(--tok-str); overflow-wrap: anywhere; }
  .n { color: var(--tok-num); }
  .b { color: var(--tok-bool); }
  .z { color: var(--tok-null); font-style: italic; }
  .summary { color: var(--text-muted); font-size: 12px; cursor: pointer; }
  .children.collapsed { display: none; }
  .counter { font-size: 12px; color: var(--text-muted); font-variant-numeric: tabular-nums; }
  .empty { padding: 36px 12px; text-align: center; color: var(--text-muted); font-family: var(--font-ui); }
</style>
</head>
<body>
<header class="topbar">
  <div class="title-group">
    <h1 title="${safeTitle}">${safeTitle}</h1>
    <span class="badge">JSON</span>
    <span class="badge">${safeSize}</span>
  </div>
  <div class="actions">
    <button type="button" class="btn" id="btn-expand">Expand all</button>
    <button type="button" class="btn" id="btn-collapse">Collapse all</button>
    <button type="button" class="btn" id="btn-copy">Copy JSON</button>
    <a class="btn" id="btn-dl" href="${safeHref}" download="${safeFileName}">Download ${safeFileName}</a>
  </div>
</header>
<div class="controls">
  <input type="search" class="search-input" id="search-box" placeholder="Search keys or values..." autocomplete="off">
  <span class="counter" id="match-counter"></span>
</div>
<main class="tree-wrap" id="tree-wrap"></main>
<script id="share-data" type="application/json">${safeJsonForScript(params.value)}</script>
<script>
(function () {
  var isZh = /^zh/i.test(navigator.language || "");
  var rootData = JSON.parse(document.getElementById("share-data").textContent || "null");
  var wrapEl = document.getElementById("tree-wrap");
  var searchEl = document.getElementById("search-box");
  var counterEl = document.getElementById("match-counter");
  var expandBtn = document.getElementById("btn-expand");
  var collapseBtn = document.getElementById("btn-collapse");
  var copyBtn = document.getElementById("btn-copy");

  if (isZh) {
    expandBtn.textContent = "全部展开";
    collapseBtn.textContent = "全部收起";
    copyBtn.textContent = "复制 JSON";
    document.getElementById("btn-dl").textContent = "下载原文件";
    searchEl.placeholder = "搜索键名或值...";
  }

  var MAX_RENDER_NODES = 15000;
  var expandMode = "default";
  var query = "";

  function appendHighlighted(parent, text, q) {
    if (!q) { parent.appendChild(document.createTextNode(text)); return; }
    var lower = text.toLowerCase();
    var pos = 0;
    var idx;
    while ((idx = lower.indexOf(q, pos)) !== -1) {
      if (idx > pos) parent.appendChild(document.createTextNode(text.slice(pos, idx)));
      var mk = document.createElement("mark");
      mk.textContent = text.slice(idx, idx + q.length);
      parent.appendChild(mk);
      pos = idx + q.length;
    }
    if (pos < text.length) parent.appendChild(document.createTextNode(text.slice(pos)));
  }

  function isContainer(val) { return val !== null && typeof val === "object"; }

  function matchesSubtree(key, val, q) {
    if (!q) return true;
    if (key !== null && String(key).toLowerCase().indexOf(q) !== -1) return true;
    if (!isContainer(val)) return String(val).toLowerCase().indexOf(q) !== -1;
    if (Array.isArray(val)) {
      for (var i = 0; i < val.length; i++) {
        if (matchesSubtree(String(i), val[i], q)) return true;
      }
      return false;
    }
    var keys = Object.keys(val);
    for (var j = 0; j < keys.length; j++) {
      if (matchesSubtree(keys[j], val[keys[j]], q)) return true;
    }
    return false;
  }

  function renderTree() {
    wrapEl.textContent = "";
    var q = query.trim().toLowerCase();
    var state = { nodes: 0, matches: 0, capped: false };

    function buildNode(key, val, depth) {
      if (state.nodes >= MAX_RENDER_NODES) { state.capped = true; return null; }
      if (q && !matchesSubtree(key, val, q)) return null;
      state.nodes++;

      var container = document.createElement("div");
      container.className = "node" + (depth === 0 ? " root" : "");

      var row = document.createElement("div");
      row.className = "row";

      if (isContainer(val)) {
        var isArr = Array.isArray(val);
        var entries = isArr
          ? val.map(function (v, idx) { return [String(idx), v]; })
          : Object.keys(val).map(function (k) { return [k, val[k]]; });

        var open = q ? true : expandMode === "all" ? true : expandMode === "none" ? false : depth < 2;

        var toggle = document.createElement("button");
        toggle.type = "button";
        toggle.className = "toggle";
        toggle.textContent = open ? "▾" : "▸";
        row.appendChild(toggle);

        if (key !== null) {
          var keySpan = document.createElement("span");
          keySpan.className = "k";
          appendHighlighted(keySpan, JSON.stringify(key), q);
          row.appendChild(keySpan);
          var colon = document.createElement("span");
          colon.className = "p";
          colon.textContent = ":";
          row.appendChild(colon);
          if (q && String(key).toLowerCase().indexOf(q) !== -1) state.matches++;
        }

        var summary = document.createElement("span");
        summary.className = "summary";
        summary.textContent = isArr
          ? "[ " + entries.length + (entries.length === 1 ? " item ]" : " items ]")
          : "{ " + entries.length + (entries.length === 1 ? " key }" : " keys }");
        row.appendChild(summary);
        container.appendChild(row);

        var childrenEl = document.createElement("div");
        childrenEl.className = "children" + (open ? "" : " collapsed");

        function populateChildren() {
          if (childrenEl.dataset.built === "1") return;
          childrenEl.dataset.built = "1";
          for (var i = 0; i < entries.length; i++) {
            var child = buildNode(entries[i][0], entries[i][1], depth + 1);
            if (child) childrenEl.appendChild(child);
          }
        }
        if (open) populateChildren();

        function flip() {
          var willOpen = childrenEl.classList.contains("collapsed");
          if (willOpen) populateChildren();
          childrenEl.classList.toggle("collapsed", !willOpen);
          toggle.textContent = willOpen ? "▾" : "▸";
        }
        toggle.addEventListener("click", flip);
        summary.addEventListener("click", flip);
        container.appendChild(childrenEl);
      } else {
        var sp = document.createElement("span");
        sp.className = "spacer";
        row.appendChild(sp);

        if (key !== null) {
          var kSpan = document.createElement("span");
          kSpan.className = "k";
          appendHighlighted(kSpan, JSON.stringify(key), q);
          row.appendChild(kSpan);
          var col = document.createElement("span");
          col.className = "p";
          col.textContent = ":";
          row.appendChild(col);
          if (q && String(key).toLowerCase().indexOf(q) !== -1) state.matches++;
        }

        var valSpan = document.createElement("span");
        var textRep;
        if (typeof val === "string") { valSpan.className = "s"; textRep = JSON.stringify(val); }
        else if (typeof val === "number") { valSpan.className = "n"; textRep = String(val); }
        else if (typeof val === "boolean") { valSpan.className = "b"; textRep = String(val); }
        else { valSpan.className = "z"; textRep = "null"; }
        appendHighlighted(valSpan, textRep, q);
        if (q && String(val).toLowerCase().indexOf(q) !== -1) state.matches++;
        row.appendChild(valSpan);
        container.appendChild(row);
      }
      return container;
    }

    var built = buildNode(null, rootData, 0);
    if (!built) {
      var empty = document.createElement("div");
      empty.className = "empty";
      empty.textContent = isZh ? "未找到匹配的节点" : "No matching nodes";
      wrapEl.appendChild(empty);
    } else {
      wrapEl.appendChild(built);
    }

    if (q) {
      counterEl.textContent = isZh ? "匹配 " + state.matches + " 处" : state.matches + " matches";
    } else if (state.capped) {
      counterEl.textContent = isZh ? "节点过多，已限制展开数量" : "Large tree (partially rendered)";
    } else {
      counterEl.textContent = "";
    }
  }

  expandBtn.addEventListener("click", function () { expandMode = "all"; renderTree(); });
  collapseBtn.addEventListener("click", function () { expandMode = "none"; renderTree(); });
  searchEl.addEventListener("input", function () { query = searchEl.value || ""; renderTree(); });

  copyBtn.addEventListener("click", function () {
    var formatted = JSON.stringify(rootData, null, 2);
    var doneLabel = isZh ? "已复制" : "Copied";
    var origLabel = isZh ? "复制 JSON" : "Copy JSON";
    function markCopied() {
      copyBtn.textContent = doneLabel;
      setTimeout(function () { copyBtn.textContent = origLabel; }, 1400);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(formatted).then(markCopied).catch(function () {});
    } else {
      var ta = document.createElement("textarea");
      ta.value = formatted;
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand("copy"); markCopied(); } catch (_) {}
      ta.remove();
    }
  });

  renderTree();
})();
</script>
</body>
</html>
`;
}

export function renderStructuredTextHtml(
  params: DataDownload & {
    readonly title: string;
    readonly formatLabel: string;
    readonly text: string;
    readonly byteLength: number;
    readonly notice?: string | undefined;
  },
): string {
  const safeTitle = escapeHtml(params.title);
  const safeFormat = escapeHtml(params.formatLabel);
  const safeHref = dataDownloadHref(params);
  const safeFileName = escapeHtml(baseFileName(params.assetPath));
  const safeSize = escapeHtml(formatByteSize(params.byteLength));
  const truncated = params.text.length > MAX_INLINE_TEXT_PREVIEW_CHARS;
  const previewText = truncated ? params.text.slice(0, MAX_INLINE_TEXT_PREVIEW_CHARS) : params.text;
  const lines = previewText.replace(/\r\n/gu, "\n").split("\n");
  const noticeParts: string[] = [];
  if (params.notice) noticeParts.push(params.notice);
  if (truncated) {
    noticeParts.push(
      `Preview truncated at ${formatByteSize(MAX_INLINE_TEXT_PREVIEW_CHARS)}. Download the original file to view all ${safeSize}.`,
    );
  }
  const bannerHtml =
    noticeParts.length > 0 ? `<div class="banner">${escapeHtml(noticeParts.join(" "))}</div>` : "";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeTitle}</title>
<style>${BASE_SHELL_CSS}
  .controls {
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
    padding: 10px 16px;
    background: var(--surface);
    border-bottom: 1px solid var(--border);
  }
  .code-wrap {
    flex: 1 1 auto;
    min-height: 0;
    overflow: auto;
    background: var(--surface);
    font: 13px/1.6 var(--font-mono);
    font-variant-ligatures: none;
  }
  .code-table { width: 100%; border-collapse: collapse; }
  .ln {
    width: 56px;
    padding: 0 12px 0 8px;
    text-align: right;
    color: var(--text-muted);
    user-select: none;
    vertical-align: top;
    border-right: 1px solid var(--border);
    font-size: 12px;
    font-variant-numeric: tabular-nums;
  }
  .lc { padding: 0 16px; white-space: pre; vertical-align: top; }
  .code-table tr:hover td { background: var(--surface-subtle); }
  .counter { font-size: 12px; color: var(--text-muted); font-variant-numeric: tabular-nums; }
  .empty { padding: 36px 12px; text-align: center; color: var(--text-muted); font-family: var(--font-ui); }
</style>
</head>
<body>
<header class="topbar">
  <div class="title-group">
    <h1 title="${safeTitle}">${safeTitle}</h1>
    <span class="badge">${safeFormat}</span>
    <span class="badge">${String(lines.length)} lines · ${safeSize}</span>
  </div>
  <div class="actions">
    <button type="button" class="btn" id="btn-copy">Copy</button>
    <a class="btn" id="btn-dl" href="${safeHref}" download="${safeFileName}">Download ${safeFileName}</a>
  </div>
</header>
${bannerHtml}
<div class="controls">
  <input type="search" class="search-input" id="search-box" placeholder="Filter lines..." autocomplete="off">
  <span class="counter" id="match-counter"></span>
</div>
<main class="code-wrap" id="code-wrap"></main>
<script id="share-data" type="application/json">${safeJsonForScript({ text: previewText, lines })}</script>
<script>
(function () {
  var isZh = /^zh/i.test(navigator.language || "");
  var payload = JSON.parse(document.getElementById("share-data").textContent || "{}");
  var lines = payload.lines || [];
  var fullText = payload.text || "";
  var wrapEl = document.getElementById("code-wrap");
  var searchEl = document.getElementById("search-box");
  var counterEl = document.getElementById("match-counter");
  var copyBtn = document.getElementById("btn-copy");

  if (isZh) {
    copyBtn.textContent = "复制";
    document.getElementById("btn-dl").textContent = "下载原文件";
    searchEl.placeholder = "按关键词过滤行...";
  }

  function appendHighlighted(parent, text, q) {
    if (!q) { parent.appendChild(document.createTextNode(text)); return; }
    var lower = text.toLowerCase();
    var pos = 0;
    var idx;
    while ((idx = lower.indexOf(q, pos)) !== -1) {
      if (idx > pos) parent.appendChild(document.createTextNode(text.slice(pos, idx)));
      var mk = document.createElement("mark");
      mk.textContent = text.slice(idx, idx + q.length);
      parent.appendChild(mk);
      pos = idx + q.length;
    }
    if (pos < text.length) parent.appendChild(document.createTextNode(text.slice(pos)));
  }

  function renderLines() {
    wrapEl.textContent = "";
    var q = (searchEl.value || "").trim().toLowerCase();
    var matched = [];
    for (var i = 0; i < lines.length; i++) {
      if (!q || lines[i].toLowerCase().indexOf(q) !== -1) {
        matched.push({ num: i + 1, text: lines[i] });
      }
    }
    counterEl.textContent = isZh
      ? "匹配 " + matched.length + " / 共 " + lines.length + " 行"
      : matched.length + " / " + lines.length + " lines";

    if (matched.length === 0) {
      var empty = document.createElement("div");
      empty.className = "empty";
      empty.textContent = isZh ? "没有匹配的行" : "No matching lines";
      wrapEl.appendChild(empty);
      return;
    }
    var table = document.createElement("table");
    table.className = "code-table";
    var tbody = document.createElement("tbody");
    var frag = document.createDocumentFragment();
    for (var k = 0; k < matched.length; k++) {
      var tr = document.createElement("tr");
      var ln = document.createElement("td");
      ln.className = "ln";
      ln.textContent = String(matched[k].num);
      var lc = document.createElement("td");
      lc.className = "lc";
      appendHighlighted(lc, matched[k].text, q);
      tr.appendChild(ln);
      tr.appendChild(lc);
      frag.appendChild(tr);
    }
    tbody.appendChild(frag);
    table.appendChild(tbody);
    wrapEl.appendChild(table);
  }

  searchEl.addEventListener("input", renderLines);
  copyBtn.addEventListener("click", function () {
    var doneLabel = isZh ? "已复制" : "Copied";
    var origLabel = isZh ? "复制" : "Copy";
    function markCopied() {
      copyBtn.textContent = doneLabel;
      setTimeout(function () { copyBtn.textContent = origLabel; }, 1400);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(fullText).then(markCopied).catch(function () {});
    } else {
      var ta = document.createElement("textarea");
      ta.value = fullText;
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand("copy"); markCopied(); } catch (_) {}
      ta.remove();
    }
  });

  renderLines();
})();
</script>
</body>
</html>
`;
}

export function renderBinaryDataCardHtml(
  params: DataDownload & {
    readonly title: string;
    readonly formatLabel: string;
    readonly mediaType: string;
    readonly byteLength: number;
    readonly description: string;
  },
): string {
  const safeTitle = escapeHtml(params.title);
  const safeFormat = escapeHtml(params.formatLabel);
  const safeHref = dataDownloadHref(params);
  const safeFileName = escapeHtml(baseFileName(params.assetPath));
  const safeMime = escapeHtml(params.mediaType);
  const safeSize = escapeHtml(formatByteSize(params.byteLength));
  const safeDesc = escapeHtml(params.description);

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeTitle}</title>
<style>${BASE_SHELL_CSS}
  .card-stage {
    flex: 1 1 auto;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px 16px;
  }
  .card {
    width: 100%;
    max-width: 520px;
    padding: 28px;
    border-radius: 14px;
    background: var(--surface);
    border: 1px solid var(--border);
  }
  .card h2 { margin: 0 0 8px; font-size: 18px; font-weight: 600; }
  .card p { margin: 0 0 18px; color: var(--text-muted); font-size: 14px; }
  .meta-list {
    display: grid;
    grid-template-columns: auto 1fr;
    gap: 8px 16px;
    margin: 0 0 22px;
    padding: 14px;
    border-radius: 10px;
    background: var(--surface-subtle);
    font-size: 13px;
  }
  .meta-list dt { color: var(--text-muted); }
  .meta-list dd { margin: 0; font-family: var(--font-mono); overflow-wrap: anywhere; }
</style>
</head>
<body>
<header class="topbar">
  <div class="title-group">
    <h1 title="${safeTitle}">${safeTitle}</h1>
    <span class="badge">${safeFormat}</span>
  </div>
  <div class="actions">
    <a class="btn btn-primary" href="${safeHref}" download="${safeFileName}">Download ${safeFileName}</a>
  </div>
</header>
<main class="card-stage">
  <section class="card">
    <h2>${safeTitle}</h2>
    <p>${safeDesc}</p>
    <dl class="meta-list">
      <dt>File</dt><dd>${safeFileName}</dd>
      <dt>Format</dt><dd>${safeFormat} (${safeMime})</dd>
      <dt>Size</dt><dd>${safeSize}</dd>
    </dl>
    <a class="btn btn-primary" href="${safeHref}" download="${safeFileName}">Download ${safeFileName}</a>
  </section>
</main>
</body>
</html>
`;
}

/**
 * Render an offline self-contained HTML viewer for any `kind === "data"` artifact
 * (.csv, .tsv, .xlsx, .xls, .json, .yaml, .yml, .toml, .xml).
 */
export function renderDataArtifactHtml(options: RenderDataArtifactOptions): string {
  const download: DataDownload = {
    assetPath: options.assetPath ?? options.entryPath,
    inlineBytes: options.assetPath === undefined ? options.bytes : undefined,
  };
  const lower = options.entryPath.trim().toLowerCase();
  const mime = options.mediaType.toLowerCase();

  if (lower.endsWith(".csv") || mime.includes("text/csv")) {
    const sheet = parseDelimitedTable(options.bytes.toString("utf8"), ",");
    return renderTabularDataHtml({
      title: options.title,
      formatLabel: "CSV",
      ...download,
      sheets: [sheet],
    });
  }

  if (lower.endsWith(".tsv") || mime.includes("tab-separated-values")) {
    const sheet = parseDelimitedTable(options.bytes.toString("utf8"), "\t");
    return renderTabularDataHtml({
      title: options.title,
      formatLabel: "TSV",
      ...download,
      sheets: [sheet],
    });
  }

  if (lower.endsWith(".xlsx") || mime.includes("spreadsheetml.sheet")) {
    try {
      const sheets = parseXlsxWorkbook(options.bytes);
      if (sheets.length > 0) {
        return renderTabularDataHtml({
          title: options.title,
          formatLabel: "XLSX",
          ...download,
          sheets,
        });
      }
    } catch {
      // Fall through to graceful binary download card if workbook XML/ZIP is malformed.
    }
    return renderBinaryDataCardHtml({
      title: options.title,
      formatLabel: "XLSX",
      ...download,
      mediaType: options.mediaType,
      byteLength: options.bytes.byteLength,
      description:
        "This Excel workbook could not be parsed for inline preview. Download the original file to open it locally.",
    });
  }

  if (lower.endsWith(".xls") || mime.includes("application/vnd.ms-excel")) {
    return renderBinaryDataCardHtml({
      title: options.title,
      formatLabel: "XLS",
      ...download,
      mediaType: options.mediaType,
      byteLength: options.bytes.byteLength,
      description:
        "Legacy binary Excel (.xls) workbooks cannot be previewed directly in the browser. Download the original file to inspect it in a spreadsheet app.",
    });
  }

  const text = options.bytes.toString("utf8");

  if (lower.endsWith(".json") || mime.includes("json")) {
    if (text.length <= MAX_JSON_TREE_CHARS) {
      try {
        const parsed: unknown = JSON.parse(text);
        return renderJsonTreeHtml({
          title: options.title,
          ...download,
          value: parsed,
          byteLength: options.bytes.byteLength,
        });
      } catch {
        // Fall through to structured text inspector on malformed JSON.
      }
    }
    return renderStructuredTextHtml({
      title: options.title,
      formatLabel: "JSON",
      ...download,
      text,
      byteLength: options.bytes.byteLength,
    });
  }

  if (lower.endsWith(".yaml") || lower.endsWith(".yml") || mime.includes("yaml")) {
    return renderStructuredTextHtml({
      title: options.title,
      formatLabel: "YAML",
      ...download,
      text,
      byteLength: options.bytes.byteLength,
    });
  }

  if (lower.endsWith(".toml") || mime.includes("toml")) {
    return renderStructuredTextHtml({
      title: options.title,
      formatLabel: "TOML",
      ...download,
      text,
      byteLength: options.bytes.byteLength,
    });
  }

  if (lower.endsWith(".xml") || mime.includes("xml")) {
    return renderStructuredTextHtml({
      title: options.title,
      formatLabel: "XML",
      ...download,
      text,
      byteLength: options.bytes.byteLength,
    });
  }

  return renderStructuredTextHtml({
    title: options.title,
    formatLabel: "DATA",
    ...download,
    text,
    byteLength: options.bytes.byteLength,
  });
}
