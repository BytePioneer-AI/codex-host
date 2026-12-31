/** Bilingual fallback labels and default MIME types for structured data artifact views. */
import type { ArtifactsTranslate } from "../locales.ts";
import type { StructuredDataFormat } from "./structured-data-parser.ts";

export const LABEL_PAIRS = {
  searchPlaceholder: ["搜索表格内容...", "Search table..."],
  treeSearchPlaceholder: ["搜索键名或值...", "Search keys or values..."],
  diffSearchPlaceholder: ["按路径或值筛选变更...", "Filter changes by path or value..."],
  clearSearch: ["清空搜索", "Clear search"],
  resetSort: ["重置筛选", "Reset"],
  copyCsv: ["复制 CSV", "Copy CSV"],
  copyAll: ["复制全文", "Copy all"],
  copied: ["已复制", "Copied"],
  download: ["下载原文件", "Download"],
  openLocal: ["本地打开", "Open locally"],
  openLocalTooltip: ["用系统默认应用打开", "Open with default app"],
  openedLocal: ["已用默认应用打开", "Opened with default app"],
  openLocalFailed: ["本机打开失败", "Could not open locally"],
  viewTable: ["表格", "Table"],
  viewTree: ["树形", "Tree"],
  viewSource: ["源码", "Source"],
  expandAll: ["全部展开", "Expand all"],
  collapseAll: ["全部收起", "Collapse all"],
  copyPath: ["路径", "Path"],
  copyValue: ["值", "Value"],
  rowsLabel: ["行", "rows"],
  colsLabel: ["列", "cols"],
  statsTitle: ["数值概览", "Numeric summary"],
  statMin: ["最小", "min"],
  statMax: ["最大", "max"],
  statAvg: ["均值", "avg"],
  emptyTable: ["当前工作表暂无数据", "This sheet has no data."],
  emptyFilter: ["没有匹配当前筛选条件的内容", "No items match the current filter."],
  parseErrorFallback: ["结构化解析失败，已切换至源码视图", "Parse failed; showing source."],
  loadingWorkbook: ["正在解析工作簿...", "Parsing workbook..."],
  workbookError: ["工作簿解析失败", "Failed to parse workbook."],
  retry: ["重试", "Retry"],
  truncatedBanner: [
    "仅展示前 10,000 行，可下载查看完整数据。",
    "Showing first 10,000 rows; download for all.",
  ],
  filterColumnPlaceholder: ["筛选...", "Filter..."],
  columnFilterToggle: ["列筛选", "Column filter"],
  diffAll: ["全部", "All"],
  diffAdded: ["新增", "Added"],
  diffChanged: ["变更", "Changed"],
  diffRemoved: ["删除", "Removed"],
  diffEmpty: ["两个版本之间没有字段差异", "No field differences."],
  diffNoPrevious: ["v1 为初始版本，暂无更早版本可对比", "v1 has no earlier version."],
  diffLoading: ["正在对比版本差异...", "Comparing versions..."],
  diffError: ["加载对比版本失败", "Failed to load comparison."],
  diffBefore: ["变更前", "Before"],
  diffAfter: ["变更后", "After"],
  diffTruncated: ["仅展示前 2,000 处字段差异。", "Showing first 2,000 differences."],
  diffBinaryUnsupported: ["二进制表格暂不支持字段对比。", "Diff unavailable for binary workbooks."],
  cellCopied: ["已复制单元格内容", "Copied cell value"],
  pathCopied: ["已复制路径", "Copied path"],
  valueCopied: ["已复制节点值", "Copied value"],
  csvCopied: ["已复制为 CSV", "Copied as CSV"],
  contentCopied: ["已复制源码内容", "Copied source content"],
  matchesLabel: ["处匹配", "matches"],
} as const;

type LabelKey = keyof typeof LABEL_PAIRS;
export type ResolvedLabels = { readonly [K in LabelKey]: string };
export type ArtifactDataViewLabels = { readonly [K in LabelKey]?: string | undefined };

export const DEFAULT_MIME_MAP: Readonly<Record<StructuredDataFormat, string>> = {
  csv: "text/csv;charset=utf-8",
  tsv: "text/tab-separated-values;charset=utf-8",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xls: "application/vnd.ms-excel",
  json: "application/json;charset=utf-8",
  yaml: "application/yaml;charset=utf-8",
  toml: "application/toml;charset=utf-8",
  xml: "application/xml;charset=utf-8",
};

export function resolveLabels(
  overrides: ArtifactDataViewLabels | undefined,
  t: ArtifactsTranslate | undefined,
): ResolvedLabels {
  let isZh =
    typeof document !== "undefined" &&
    (document.documentElement.lang || navigator.language || "").toLowerCase().startsWith("zh");
  if (t !== undefined) {
    try {
      isZh = /[\u4e00-\u9fff]/u.test(t("diagram.source"));
    } catch {
      /* keep fallback */
    }
  }
  const idx = isZh ? 0 : 1;
  return Object.fromEntries(
    (Object.keys(LABEL_PAIRS) as LabelKey[]).map((k) => [k, overrides?.[k] ?? LABEL_PAIRS[k][idx]]),
  ) as ResolvedLabels;
}
