/** Structured data artifact viewer for tabular (.csv/.tsv/.xlsx/.xls) and hierarchical (.json/.yaml/.toml/.xml) artifacts. */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  AltArrowDownIcon,
  AltArrowRightIcon,
  AltArrowUpIcon,
  CheckIcon,
  ChevronsDownUpIcon,
  ChevronsUpDownIcon,
  CloseIcon,
  CodeIcon,
  CopyIcon,
  DangerTriangleIcon,
  DownloadMinimalisticIcon,
  GraphUpIcon,
  LinkSquareIcon,
  StructureIcon,
  TableIcon,
  TransferVerticalIcon,
  Tuning2Icon,
} from "@solar-icons/react/linear";
import {
  Button,
  CodeBlock,
  DiffBlock,
  SearchField,
  Skeleton,
  SlidingTabs,
  Tag,
  Tooltip,
  UiIcon,
  saveExportedBlob,
  writeClipboard,
  type ButtonVariant,
  type DiffBlockLabels,
  type SlidingTabOption,
  type UiIconData,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { readArtifactFile } from "../artifacts-api.ts";
import { canOpenArtifactLocally, triggerArtifactLocalOpen } from "../artifacts-api-extra.ts";
import type { ArtifactViewerMode } from "../artifacts-store.ts";
import type { ArtifactsTranslate } from "../locales.ts";
import { ArtifactAskAgentPill } from "./ArtifactAskAgentPill.tsx";
import { readArtifactFileBytes } from "./artifact-binary-reader.ts";
import {
  classifyDataEntry,
  computeNumericColumnStats,
  diffStructuredValues,
  filterAndSortRows,
  formatJsonPath,
  formatStatNumber,
  isHierarchicalDataFormat,
  isNumericColumn,
  isSpreadsheetFormat,
  parseDelimitedTable,
  parseStructuredTree,
  parseWorkbookTables,
  serializeTableToCsv,
  type HierarchicalDataFormat,
  type ParsedTableSheet,
  type SortDirection,
  type StructuredDataFormat,
  type StructuredDiffKind,
} from "./structured-data-parser.ts";
import css from "./ArtifactDataView.module.css";

const LABEL_PAIRS = {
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
type ResolvedLabels = { readonly [K in LabelKey]: string };
export type ArtifactDataViewLabels = { readonly [K in LabelKey]?: string | undefined };

export interface ArtifactDataViewProps {
  readonly artifactId: string;
  readonly title?: string | undefined;
  readonly version: number;
  readonly entryPath: string;
  readonly mediaType?: string | undefined;
  readonly content: string;
  readonly bytes?: Uint8Array<ArrayBuffer> | undefined;
  readonly mode: ArtifactViewerMode;
  readonly compareFromVersion?: number | undefined;
  readonly compareToVersion?: number | undefined;
  readonly compareContent?: string | undefined;
  readonly hostId?: string | undefined;
  readonly isDeleted?: boolean | undefined;
  readonly onNotify?: ((text: string, tone?: "success") => void) | undefined;
  readonly t?: ArtifactsTranslate | undefined;
  readonly labels?: ArtifactDataViewLabels | undefined;
}

type SurfaceBaseProps = Pick<
  ArtifactDataViewProps,
  "artifactId" | "title" | "version" | "entryPath" | "content" | "onNotify" | "t"
> & {
  readonly isDeleted: boolean;
  readonly canOpenLocal: boolean;
  readonly onOpenLocal: () => void;
  readonly onDownload: () => void;
  readonly labels: ResolvedLabels;
};

const TABLE_ROW_HEIGHT = 34;
const TREE_ROW_HEIGHT = 30;
const DEFAULT_TREE_EXPAND_DEPTH = 2;
const MAX_STAT_COLUMNS = 4;

const DEFAULT_MIME_MAP: Readonly<Record<StructuredDataFormat, string>> = {
  csv: "text/csv;charset=utf-8",
  tsv: "text/tab-separated-values;charset=utf-8",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xls: "application/vnd.ms-excel",
  json: "application/json;charset=utf-8",
  yaml: "application/yaml;charset=utf-8",
  toml: "application/toml;charset=utf-8",
  xml: "application/xml;charset=utf-8",
};

function resolveLabels(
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

function fileNameFromPath(entryPath: string, fallback: string): string {
  const clean = entryPath.split(/[?#]/u, 1)[0] ?? "";
  const base = clean.slice(Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\")) + 1).trim();
  return base.length > 0 ? base : fallback;
}

function formatNodeValue(value: unknown, quoteStrings: boolean): string {
  if (typeof value === "string") return quoteStrings ? JSON.stringify(value) : value;
  if (value === null || typeof value === "number" || typeof value === "boolean")
    return String(value);
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

const isContainerNode = (v: unknown): v is Record<string, unknown> | unknown[] =>
  typeof v === "object" && v !== null;

interface FlatTreeNode {
  readonly id: string;
  readonly depth: number;
  readonly keyLabel: string | null;
  readonly value: unknown;
  readonly isContainer: boolean;
  readonly isArray: boolean;
  readonly childCount: number;
  readonly expanded: boolean;
  readonly isMatch: boolean;
}

function buildVisibleTree(
  root: unknown,
  defaultExpandDepth: number,
  toggledMap: ReadonlyMap<string, boolean>,
  needle: string,
): { readonly nodes: readonly FlatTreeNode[]; readonly matchCount: number } {
  const filtering = needle.length > 0;
  const matches = new Set<string>();
  const ancestors = new Set<string>();
  const entriesOf = (v: Record<string, unknown> | unknown[]) =>
    Array.isArray(v) ? v.map((item, i) => [i, item] as const) : Object.entries(v);

  if (filtering) {
    const mark = (v: unknown, segs: (string | number)[], keyText: string): boolean => {
      const id = formatJsonPath(segs);
      const self =
        keyText.toLowerCase().includes(needle) ||
        (!isContainerNode(v) && String(v).toLowerCase().includes(needle));
      let child = false;
      if (isContainerNode(v)) {
        for (const [k, cv] of entriesOf(v)) {
          segs.push(k);
          if (mark(cv, segs, String(k))) child = true;
          segs.pop();
        }
      }
      if (self) matches.add(id);
      if (child) ancestors.add(id);
      return self || child;
    };
    mark(root, [], "$");
  }

  const nodes: FlatTreeNode[] = [];
  const visit = (
    v: unknown,
    segs: (string | number)[],
    depth: number,
    keyLabel: string | null,
  ): void => {
    const id = formatJsonPath(segs);
    const isMatch = matches.has(id);
    const hasDesc = ancestors.has(id);
    if (filtering && !isMatch && !hasDesc) return;
    const container = isContainerNode(v);
    const entries = container ? entriesOf(v) : [];
    const expanded =
      container && entries.length > 0
        ? filtering && hasDesc
          ? true
          : (toggledMap.get(id) ?? depth < defaultExpandDepth)
        : false;
    nodes.push({
      id,
      depth,
      keyLabel,
      value: v,
      isContainer: container,
      isArray: Array.isArray(v),
      childCount: entries.length,
      expanded,
      isMatch,
    });
    if (container && expanded) {
      for (const [k, cv] of entries) {
        segs.push(k);
        visit(cv, segs, depth + 1, typeof k === "number" ? `[${String(k)}]` : k);
        segs.pop();
      }
    }
  };
  visit(root, [], 0, null);
  return { nodes, matchCount: matches.size };
}

function copyWithNotify(
  text: string,
  msg: string,
  onNotify?: ((text: string, tone?: "success") => void) | undefined,
  onDone?: () => void,
): void {
  void writeClipboard(text).then((ok) => {
    if (!ok) return;
    onDone?.();
    onNotify?.(msg, "success");
  });
}

function ActionBtn(p: {
  icon: UiIconData;
  label: string;
  onClick: () => void;
  variant?: ButtonVariant;
  pressed?: boolean;
}): ReactNode {
  return (
    <Button
      variant={p.variant ?? "ghost"}
      size="sm"
      aria-pressed={p.pressed}
      icon={<UiIcon icon={p.icon} size={14} />}
      onClick={p.onClick}
    >
      {p.label}
    </Button>
  );
}

function DataSearch(p: {
  placeholder: string;
  value: string;
  onChange: (v: string) => void;
  clearLabel: string;
}): ReactNode {
  return (
    <SearchField
      className={css.searchWrap}
      placeholder={p.placeholder}
      aria-label={p.placeholder}
      value={p.value}
      onChange={p.onChange}
      clearLabel={p.clearLabel}
      onClear={() => p.onChange("")}
    />
  );
}

function StateStage(p: {
  format?: StructuredDataFormat;
  mode?: string;
  children: ReactNode;
}): ReactNode {
  return (
    <div className={css.stage} data-artifact-data-view="" data-format={p.format} data-mode={p.mode}>
      <div className={css.stateBox}>{p.children}</div>
    </div>
  );
}

function SourceCodePane(p: {
  code: string;
  lang: string;
  labels: ResolvedLabels;
  t?: ArtifactsTranslate | undefined;
}): ReactNode {
  return (
    <div className={css.sourcePane}>
      <div className={css.sourceInner}>
        <CodeBlock
          code={p.code}
          lang={p.lang}
          lineNumbers
          copyLabel={p.t ? p.t("markdown.code.copy") : p.labels.copyAll}
          copiedLabel={p.t ? p.t("markdown.code.copied") : p.labels.copied}
        />
      </div>
    </div>
  );
}

function DataViewerDock<T extends string = string>(
  p: Omit<SurfaceBaseProps, "content"> & {
    readonly tabValue?: T;
    readonly tabOptions?: readonly SlidingTabOption<T>[];
    readonly onTabChange?: (next: T) => void;
  },
): ReactNode {
  return (
    <div className={css.dock} data-artifact-data-dock="">
      {p.tabOptions !== undefined && p.tabValue !== undefined && p.onTabChange !== undefined && (
        <>
          <SlidingTabs
            variant="tray"
            size="sm"
            aria-label={p.entryPath}
            value={p.tabValue}
            options={p.tabOptions}
            onChange={p.onTabChange}
          />
          <span className={css.dockDivider} aria-hidden="true" />
        </>
      )}
      {p.canOpenLocal ? (
        <Tooltip label={p.labels.openLocalTooltip}>
          <Button
            variant="ghost"
            size="sm"
            icon={<UiIcon icon={LinkSquareIcon} size={14} />}
            onClick={p.onOpenLocal}
          >
            {p.labels.openLocal}
          </Button>
        </Tooltip>
      ) : (
        <ActionBtn
          icon={DownloadMinimalisticIcon}
          label={p.labels.download}
          onClick={p.onDownload}
        />
      )}
      {!p.isDeleted && p.onNotify !== undefined && p.t !== undefined && (
        <>
          <span className={css.dockDivider} aria-hidden="true" />
          <ArtifactAskAgentPill
            artifactId={p.artifactId}
            title={p.title ?? fileNameFromPath(p.entryPath, p.artifactId)}
            version={p.version}
            variant="dock"
            onNotify={p.onNotify}
            t={p.t}
          />
        </>
      )}
    </div>
  );
}

function renderTreeValue(node: FlatTreeNode): ReactNode {
  if (node.isContainer) {
    const n = node.childCount.toLocaleString("en-US");
    return (
      <span className={css.treeSummaryBadge}>
        {node.isArray ? `[ ${n} items ]` : `{ ${n} keys }`}
      </span>
    );
  }
  if (typeof node.value === "string") {
    return (
      <span className={css.treeValueString} title={node.value}>
        {JSON.stringify(node.value)}
      </span>
    );
  }
  if (typeof node.value === "number")
    return <span className={css.treeValueNumber}>{String(node.value)}</span>;
  if (typeof node.value === "boolean")
    return <span className={css.treeValueBoolean}>{String(node.value)}</span>;
  return (
    <span className={css.treeValueNull}>{node.value === null ? "null" : String(node.value)}</span>
  );
}

/* ==================== Tabular Surface ==================== */

interface TabularSurfaceProps extends SurfaceBaseProps {
  readonly format: "csv" | "tsv" | "xlsx" | "xls";
  readonly sheets: readonly ParsedTableSheet[];
  readonly workbookLoading: boolean;
  readonly workbookError: string | null;
  readonly onRetryWorkbook: () => void;
}

function TabularDataSurface(props: TabularSurfaceProps): ReactNode {
  const { entryPath, format, content, sheets, workbookLoading, workbookError } = props;
  const { onRetryWorkbook, onDownload, onNotify, t, labels } = props;
  const [displayTab, setDisplayTab] = useState<"table" | "source">("table");
  const [activeSheetIdx, setActiveSheetIdx] = useState(0);
  const [query, setQuery] = useState("");
  const [showColFilters, setShowColFilters] = useState(false);
  const [columnFilters, setColumnFilters] = useState<Record<number, string>>({});
  const [sortCol, setSortCol] = useState<number | null>(null);
  const [sortDir, setSortDir] = useState<SortDirection>(null);
  const [statsOpen, setStatsOpen] = useState(true);
  const [copiedCellKey, setCopiedCellKey] = useState<string | null>(null);
  const [copiedCsv, setCopiedCsv] = useState(false);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const safeSheetIdx = activeSheetIdx < sheets.length ? activeSheetIdx : 0;
  const activeSheet = sheets[safeSheetIdx] ?? null;

  const tableLayout = useMemo(() => {
    if (activeSheet === null) {
      return {
        numericCols: new Set<number>(),
        numericStats: [],
        columnWidths: [] as number[],
        totalWidth: 52,
      };
    }
    const numericCols = new Set<number>();
    const sampleCount = Math.min(activeSheet.rows.length, 120);
    const columnWidths = activeSheet.headers.map((header, colIndex) => {
      if (isNumericColumn(activeSheet.rows, colIndex)) numericCols.add(colIndex);
      let maxChars = header.length + 3;
      for (let r = 0; r < sampleCount; r += 1) {
        maxChars = Math.max(maxChars, (activeSheet.rows[r]?.[colIndex] ?? "").length);
      }
      return Math.max(96, Math.min(320, Math.round(maxChars * 8.2 + 28)));
    });
    return {
      numericCols,
      numericStats: computeNumericColumnStats(activeSheet.headers, activeSheet.rows).slice(
        0,
        MAX_STAT_COLUMNS,
      ),
      columnWidths,
      totalWidth: 52 + columnWidths.reduce((a, w) => a + w, 0),
    };
  }, [activeSheet]);

  const filteredRows = useMemo(
    () =>
      activeSheet === null
        ? []
        : filterAndSortRows(activeSheet.headers, activeSheet.rows, {
            query,
            columnFilters,
            sortCol,
            sortDir,
          }),
    [activeSheet, columnFilters, query, sortCol, sortDir],
  );

  const rowVirtualizer = useVirtualizer({
    count: filteredRows.length,
    getScrollElement: () => viewportRef.current,
    estimateSize: () => TABLE_ROW_HEIGHT,
    overscan: 14,
  });

  const handleSortClick = (colIndex: number): void => {
    if (sortCol !== colIndex) {
      setSortCol(colIndex);
      setSortDir("asc");
    } else {
      setSortDir((d) => (d === "asc" ? "desc" : d === "desc" ? null : "asc"));
    }
  };

  const handleCopyCell = (rowIdx: number, colIdx: number, value: string): void => {
    copyWithNotify(value, labels.cellCopied, onNotify, () => {
      setCopiedCellKey(`${String(rowIdx)}:${String(colIdx)}`);
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedCellKey(null), 1200);
    });
  };

  const sheetTabOptions: readonly SlidingTabOption<string>[] = sheets.map((s, idx) => ({
    value: String(idx),
    label: s.name,
    count: s.totalRows,
  }));
  const dockModeOptions: readonly SlidingTabOption<"table" | "source">[] = [
    { value: "table", label: labels.viewTable, icon: <UiIcon icon={TableIcon} size={13} /> },
    { value: "source", label: labels.viewSource, icon: <UiIcon icon={CodeIcon} size={13} /> },
  ];

  if (workbookLoading) {
    return (
      <StateStage format={format}>
        <Skeleton height={24} width="45%" />
        <Skeleton height={180} width="82%" />
        <span>{labels.loadingWorkbook}</span>
      </StateStage>
    );
  }
  if (workbookError !== null) {
    return (
      <StateStage format={format}>
        <UiIcon icon={DangerTriangleIcon} size={20} />
        <span>{workbookError || labels.workbookError}</span>
        <div className={css.toolbarActions}>
          <Button variant="outline" size="sm" onClick={onRetryWorkbook}>
            {labels.retry}
          </Button>
          <ActionBtn icon={DownloadMinimalisticIcon} label={labels.download} onClick={onDownload} />
        </div>
      </StateStage>
    );
  }

  const canViewSource = !isSpreadsheetFormat(format);
  const hasFilters =
    query.trim().length > 0 ||
    sortDir !== null ||
    Object.values(columnFilters).some((v) => v.trim().length > 0);
  const rowSummary =
    activeSheet === null
      ? ""
      : `${filteredRows.length !== activeSheet.rows.length ? `${filteredRows.length.toLocaleString("en-US")} / ` : ""}${activeSheet.totalRows.toLocaleString("en-US")} ${labels.rowsLabel} · ${activeSheet.totalCols.toLocaleString("en-US")} ${labels.colsLabel}`;

  return (
    <div className={css.stage} data-artifact-data-view="" data-format={format}>
      <div className={css.toolbar}>
        <div className={css.toolbarGroup}>
          <Tag tone="info">{format.toUpperCase()}</Tag>
          {rowSummary.length > 0 && <span className={css.metaText}>{rowSummary}</span>}
        </div>
        <div className={css.toolbarActions}>
          {displayTab === "table" && activeSheet !== null && activeSheet.headers.length > 0 && (
            <>
              <DataSearch
                placeholder={labels.searchPlaceholder}
                value={query}
                onChange={setQuery}
                clearLabel={labels.clearSearch}
              />
              <ActionBtn
                icon={Tuning2Icon}
                label={labels.columnFilterToggle}
                variant={showColFilters ? "tinted" : "ghost"}
                pressed={showColFilters}
                onClick={() => setShowColFilters((p) => !p)}
              />
              {hasFilters && (
                <ActionBtn
                  icon={CloseIcon}
                  label={labels.resetSort}
                  onClick={() => {
                    setQuery("");
                    setColumnFilters({});
                    setSortCol(null);
                    setSortDir(null);
                  }}
                />
              )}
              <ActionBtn
                icon={copiedCsv ? CheckIcon : CopyIcon}
                label={copiedCsv ? labels.copied : labels.copyCsv}
                onClick={() =>
                  copyWithNotify(
                    serializeTableToCsv(
                      activeSheet.headers,
                      filteredRows.map((r) => r.cells),
                      ",",
                    ),
                    labels.csvCopied,
                    onNotify,
                    () => {
                      setCopiedCsv(true);
                      setTimeout(() => setCopiedCsv(false), 1400);
                    },
                  )
                }
              />
            </>
          )}
        </div>
      </div>

      {sheets.length > 1 && displayTab === "table" && (
        <div className={css.sheetBar}>
          <SlidingTabs
            variant="underline"
            size="sm"
            kind="tabs"
            aria-label={entryPath}
            value={String(safeSheetIdx)}
            options={sheetTabOptions}
            onChange={(next) => {
              setActiveSheetIdx(Number(next));
              setColumnFilters({});
              setSortCol(null);
              setSortDir(null);
            }}
          />
        </div>
      )}

      {displayTab === "table" && tableLayout.numericStats.length > 0 && (
        <div className={css.statsBar}>
          <button
            type="button"
            className={css.statsToggle}
            aria-expanded={statsOpen}
            onClick={() => setStatsOpen((p) => !p)}
          >
            <UiIcon icon={GraphUpIcon} size={13} />
            <span>{labels.statsTitle}</span>
            <UiIcon icon={statsOpen ? AltArrowDownIcon : AltArrowRightIcon} size={12} />
          </button>
          {statsOpen && (
            <div className={css.statCapsules}>
              {tableLayout.numericStats.map((stat) => (
                <span key={stat.colIndex} className={css.statCapsule}>
                  <span className={css.statHeader} title={stat.header}>
                    {stat.header}
                  </span>
                  {(
                    [
                      [labels.statAvg, stat.avg],
                      [labels.statMin, stat.min],
                      [labels.statMax, stat.max],
                    ] as const
                  ).map(([lbl, val]) => (
                    <span key={lbl} className={css.statPair}>
                      <span className={css.statLabel}>{lbl}</span>
                      <span className={css.statVal}>{formatStatNumber(val)}</span>
                    </span>
                  ))}
                </span>
              ))}
            </div>
          )}
        </div>
      )}

      {displayTab === "source" && canViewSource ? (
        <SourceCodePane code={content} lang={format} labels={labels} t={t} />
      ) : activeSheet === null || activeSheet.headers.length === 0 ? (
        <div className={css.stateBox}>{labels.emptyTable}</div>
      ) : (
        <div ref={viewportRef} className={css.tableViewport}>
          <div className={css.tableInner} style={{ width: tableLayout.totalWidth }}>
            <div className={css.tableHeaderSticky}>
              <div className={css.tableHeaderRow} role="row">
                <div className={css.rowNumHeader} role="columnheader">
                  #
                </div>
                {activeSheet.headers.map((header, colIndex) => {
                  const isSorted = sortCol === colIndex && sortDir !== null;
                  const icon = isSorted
                    ? sortDir === "asc"
                      ? AltArrowUpIcon
                      : AltArrowDownIcon
                    : TransferVerticalIcon;
                  return (
                    <button
                      key={colIndex}
                      type="button"
                      role="columnheader"
                      aria-sort={
                        isSorted ? (sortDir === "asc" ? "ascending" : "descending") : "none"
                      }
                      className={clsx(
                        css.headerCell,
                        isSorted && css.headerCellSorted,
                        tableLayout.numericCols.has(colIndex) && css.headerCellNumeric,
                      )}
                      style={{ width: tableLayout.columnWidths[colIndex] ?? 140 }}
                      title={header}
                      onClick={() => handleSortClick(colIndex)}
                    >
                      <span className={css.headerLabel}>{header}</span>
                      <span className={clsx(css.sortIcon, isSorted && css.sortIconActive)}>
                        <UiIcon icon={icon} size={13} />
                      </span>
                    </button>
                  );
                })}
              </div>
              {showColFilters && (
                <div className={css.tableFilterRow}>
                  <div className={css.rowNumHeader} />
                  {activeSheet.headers.map((header, colIndex) => (
                    <div
                      key={colIndex}
                      className={css.filterCell}
                      style={{ width: tableLayout.columnWidths[colIndex] ?? 140 }}
                    >
                      <input
                        type="text"
                        className={css.filterInput}
                        aria-label={`${labels.filterColumnPlaceholder} ${header}`}
                        placeholder={labels.filterColumnPlaceholder}
                        value={columnFilters[colIndex] ?? ""}
                        onChange={(e) => {
                          const val = e.currentTarget.value;
                          setColumnFilters((prev) => ({ ...prev, [colIndex]: val }));
                        }}
                      />
                    </div>
                  ))}
                </div>
              )}
            </div>

            {filteredRows.length === 0 ? (
              <div className={css.stateBox}>{labels.emptyFilter}</div>
            ) : (
              <div
                className={css.tableVirtualBody}
                style={{ height: rowVirtualizer.getTotalSize() }}
                role="rowgroup"
              >
                {rowVirtualizer.getVirtualItems().map((virtualRow) => {
                  const rowEntry = filteredRows[virtualRow.index];
                  if (rowEntry === undefined) return null;
                  return (
                    <div
                      key={rowEntry.originalIndex}
                      role="row"
                      className={clsx(
                        css.tableBodyRow,
                        virtualRow.index % 2 === 1 && css.tableBodyRowAlt,
                      )}
                      style={{
                        transform: `translateY(${String(virtualRow.start)}px)`,
                        width: tableLayout.totalWidth,
                      }}
                    >
                      <div className={css.rowNumCell} role="cell">
                        {rowEntry.originalIndex + 1}
                      </div>
                      {activeSheet.headers.map((_, colIndex) => {
                        const cellVal = rowEntry.cells[colIndex] ?? "";
                        const isCopied =
                          copiedCellKey === `${String(rowEntry.originalIndex)}:${String(colIndex)}`;
                        return (
                          <button
                            key={colIndex}
                            type="button"
                            role="cell"
                            className={clsx(
                              css.dataCell,
                              tableLayout.numericCols.has(colIndex) && css.dataCellNumeric,
                              isCopied && css.dataCellCopied,
                            )}
                            style={{ width: tableLayout.columnWidths[colIndex] ?? 140 }}
                            title={cellVal}
                            onClick={() =>
                              handleCopyCell(rowEntry.originalIndex, colIndex, cellVal)
                            }
                          >
                            <span className={css.cellText}>{cellVal}</span>
                          </button>
                        );
                      })}
                    </div>
                  );
                })}
              </div>
            )}
            {activeSheet.truncated && (
              <div className={css.truncatedFooter}>{labels.truncatedBanner}</div>
            )}
          </div>
        </div>
      )}

      <DataViewerDock
        {...props}
        {...(canViewSource
          ? { tabValue: displayTab, tabOptions: dockModeOptions, onTabChange: setDisplayTab }
          : {})}
      />
    </div>
  );
}

/* ==================== Hierarchical Tree Surface ==================== */

function HierarchicalDataSurface(
  props: SurfaceBaseProps & { readonly format: HierarchicalDataFormat },
): ReactNode {
  const { entryPath, format, content, onNotify, t, labels } = props;
  const parsed = useMemo(() => parseStructuredTree(content, format), [content, format]);
  const [displayTab, setDisplayTab] = useState<"tree" | "source">(() =>
    parsed.ok ? "tree" : "source",
  );
  const [query, setQuery] = useState("");
  const [defaultExpandDepth, setDefaultExpandDepth] = useState<number>(DEFAULT_TREE_EXPAND_DEPTH);
  const [toggledMap, setToggledMap] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const [copiedAll, setCopiedAll] = useState(false);
  const viewportRef = useRef<HTMLDivElement | null>(null);

  const searchNeedle = query.trim().toLowerCase();
  const treeView = useMemo(
    () =>
      parsed.ok
        ? buildVisibleTree(parsed.value, defaultExpandDepth, toggledMap, searchNeedle)
        : { nodes: [] as readonly FlatTreeNode[], matchCount: 0 },
    [defaultExpandDepth, parsed, searchNeedle, toggledMap],
  );
  const rowVirtualizer = useVirtualizer({
    count: treeView.nodes.length,
    getScrollElement: () => viewportRef.current,
    estimateSize: () => TREE_ROW_HEIGHT,
    overscan: 16,
  });
  const handleToggleNode = (id: string, expanded: boolean): void =>
    setToggledMap((p) => new Map(p).set(id, !expanded));

  const dockModeOptions: readonly SlidingTabOption<"tree" | "source">[] = [
    {
      value: "tree",
      label: labels.viewTree,
      icon: <UiIcon icon={StructureIcon} size={13} />,
      disabled: !parsed.ok,
    },
    { value: "source", label: labels.viewSource, icon: <UiIcon icon={CodeIcon} size={13} /> },
  ];

  const rootSummary = !parsed.ok
    ? ""
    : Array.isArray(parsed.value)
      ? `${parsed.value.length.toLocaleString("en-US")} items`
      : isContainerNode(parsed.value)
        ? `${Object.keys(parsed.value).length.toLocaleString("en-US")} keys`
        : "";

  return (
    <div className={css.stage} data-artifact-data-view="" data-format={format}>
      <div className={css.toolbar}>
        <div className={css.toolbarGroup}>
          <Tag tone="info">{format.toUpperCase()}</Tag>
          {rootSummary.length > 0 && <span className={css.metaText}>{rootSummary}</span>}
          {searchNeedle.length > 0 && parsed.ok && (
            <span className={css.metaText}>
              {treeView.matchCount.toLocaleString("en-US")} {labels.matchesLabel}
            </span>
          )}
        </div>
        <div className={css.toolbarActions}>
          {displayTab === "tree" && parsed.ok && (
            <>
              <DataSearch
                placeholder={labels.treeSearchPlaceholder}
                value={query}
                onChange={setQuery}
                clearLabel={labels.clearSearch}
              />
              <ActionBtn
                icon={ChevronsUpDownIcon}
                label={labels.expandAll}
                onClick={() => {
                  setToggledMap(new Map());
                  setDefaultExpandDepth(Number.MAX_SAFE_INTEGER);
                }}
              />
              <ActionBtn
                icon={ChevronsDownUpIcon}
                label={labels.collapseAll}
                onClick={() => {
                  setToggledMap(new Map());
                  setDefaultExpandDepth(1);
                }}
              />
            </>
          )}
          <ActionBtn
            icon={copiedAll ? CheckIcon : CopyIcon}
            label={copiedAll ? labels.copied : labels.copyAll}
            onClick={() =>
              copyWithNotify(content, labels.contentCopied, onNotify, () => {
                setCopiedAll(true);
                setTimeout(() => setCopiedAll(false), 1400);
              })
            }
          />
        </div>
      </div>

      {!parsed.ok && (
        <div className={css.noticeBanner} role="note">
          <UiIcon icon={DangerTriangleIcon} size={15} />
          <span>
            {labels.parseErrorFallback}
            {parsed.line !== undefined
              ? ` (L${String(parsed.line)}${parsed.column !== undefined ? `:${String(parsed.column)}` : ""}: ${parsed.error})`
              : ` (${parsed.error})`}
          </span>
        </div>
      )}

      {displayTab === "source" || !parsed.ok ? (
        <SourceCodePane code={content} lang={format} labels={labels} t={t} />
      ) : treeView.nodes.length === 0 ? (
        <div className={css.stateBox}>{labels.emptyFilter}</div>
      ) : (
        <div ref={viewportRef} className={css.treeViewport} role="tree" aria-label={entryPath}>
          <div className={css.treeVirtualList} style={{ height: rowVirtualizer.getTotalSize() }}>
            {rowVirtualizer.getVirtualItems().map((virtualItem) => {
              const node = treeView.nodes[virtualItem.index];
              if (node === undefined) return null;
              const expandable = node.isContainer && node.childCount > 0;
              return (
                <div
                  key={node.id}
                  role="treeitem"
                  aria-expanded={expandable ? node.expanded : undefined}
                  className={clsx(css.treeRow, node.isMatch && css.treeRowMatch)}
                  style={{ transform: `translateY(${String(virtualItem.start)}px)` }}
                >
                  {node.depth > 0 && (
                    <span className={css.treeIndent} aria-hidden="true">
                      {Array.from({ length: node.depth }, (_, idx) => (
                        <span key={idx} className={css.treeGuide} />
                      ))}
                    </span>
                  )}
                  {expandable ? (
                    <button
                      type="button"
                      className={css.treeExpander}
                      aria-label={node.expanded ? labels.collapseAll : labels.expandAll}
                      onClick={() => handleToggleNode(node.id, node.expanded)}
                    >
                      <UiIcon
                        icon={node.expanded ? AltArrowDownIcon : AltArrowRightIcon}
                        size={13}
                      />
                    </button>
                  ) : (
                    <span className={css.treeExpanderSpacer} aria-hidden="true" />
                  )}

                  <div className={css.treeContent}>
                    {node.keyLabel !== null && (
                      <>
                        <span
                          className={clsx(css.treeKey, expandable && css.treeKeyClickable)}
                          title={node.keyLabel}
                          onClick={
                            expandable ? () => handleToggleNode(node.id, node.expanded) : undefined
                          }
                        >
                          {node.keyLabel}
                        </span>
                        <span className={css.treeColon}>:</span>
                      </>
                    )}
                    {renderTreeValue(node)}
                  </div>

                  <div className={css.treeRowActions}>
                    <button
                      type="button"
                      className={css.treeActionBtn}
                      title={node.id}
                      onClick={() =>
                        copyWithNotify(node.id, `${labels.pathCopied}: ${node.id}`, onNotify)
                      }
                    >
                      <UiIcon icon={CopyIcon} size={11} />
                      <span>{labels.copyPath}</span>
                    </button>
                    <button
                      type="button"
                      className={css.treeActionBtn}
                      onClick={() =>
                        copyWithNotify(
                          formatNodeValue(node.value, false),
                          labels.valueCopied,
                          onNotify,
                        )
                      }
                    >
                      <span>{labels.copyValue}</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      <DataViewerDock
        {...props}
        tabValue={parsed.ok ? displayTab : "source"}
        tabOptions={dockModeOptions}
        onTabChange={setDisplayTab}
      />
    </div>
  );
}

/* ==================== Compare Mode Surface ==================== */

function DiffValuePane(p: { label: string; tone: "before" | "after"; value: unknown }): ReactNode {
  return (
    <div
      className={clsx(
        css.diffValueBox,
        p.tone === "before" ? css.diffValueBefore : css.diffValueAfter,
      )}
    >
      <span className={css.diffValueLabel}>{p.label}</span>
      <pre className={css.diffValueCode}>{formatNodeValue(p.value, true)}</pre>
    </div>
  );
}

function StructuredCompareSurface(
  props: ArtifactDataViewProps & {
    readonly format: StructuredDataFormat;
    readonly labels: ResolvedLabels;
  },
): ReactNode {
  const { artifactId, version, entryPath, format, content, hostId, onNotify, t, labels } = props;
  const { compareFromVersion, compareToVersion, compareContent } = props;
  const [beforeText, setBeforeText] = useState<string | null>(compareContent ?? null);
  const [afterText, setAfterText] = useState<string | null>(content);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const [kindFilter, setKindFilter] = useState<"all" | StructuredDiffKind>("all");
  const [query, setQuery] = useState("");
  const resolvedTo = compareToVersion ?? version;
  const isCompareValid =
    compareContent !== undefined ||
    (compareFromVersion !== undefined &&
      compareFromVersion >= 1 &&
      resolvedTo >= 1 &&
      compareFromVersion !== resolvedTo);

  useEffect(() => {
    if (isSpreadsheetFormat(format)) return;
    if (compareContent !== undefined) {
      setBeforeText(compareContent);
      setAfterText(content);
      return;
    }
    if (!isCompareValid || compareFromVersion === undefined) {
      setBeforeText(null);
      setAfterText(null);
      return;
    }
    const ctrl = new AbortController();
    setLoading(true);
    setError(false);
    void Promise.all([
      readArtifactFile(artifactId, {
        version: compareFromVersion,
        path: entryPath,
        hostId,
        signal: ctrl.signal,
      }),
      resolvedTo === version
        ? Promise.resolve({ content })
        : readArtifactFile(artifactId, {
            version: resolvedTo,
            path: entryPath,
            hostId,
            signal: ctrl.signal,
          }),
    ])
      .then(([a, b]) => {
        if (!ctrl.signal.aborted) {
          setBeforeText(a.content);
          setAfterText(b.content);
        }
      })
      .catch(() => {
        if (!ctrl.signal.aborted) {
          setBeforeText(null);
          setAfterText(null);
          setError(true);
        }
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false);
      });
    return () => ctrl.abort();
  }, [
    artifactId,
    compareContent,
    compareFromVersion,
    content,
    entryPath,
    format,
    hostId,
    isCompareValid,
    resolvedTo,
    version,
  ]);

  const structuredDiff = useMemo(() => {
    if (!isHierarchicalDataFormat(format) || beforeText === null || afterText === null) return null;
    const left = parseStructuredTree(beforeText, format);
    const right = parseStructuredTree(afterText, format);
    return left.ok && right.ok ? diffStructuredValues(left.value, right.value) : null;
  }, [afterText, beforeText, format]);

  const filteredEntries = useMemo(() => {
    if (structuredDiff === null) return [];
    const needle = query.trim().toLowerCase();
    return structuredDiff.entries.filter(
      (e) =>
        (kindFilter === "all" || e.kind === kindFilter) &&
        (needle.length === 0 ||
          e.path.toLowerCase().includes(needle) ||
          (e.before !== undefined &&
            formatNodeValue(e.before, true).toLowerCase().includes(needle)) ||
          (e.after !== undefined && formatNodeValue(e.after, true).toLowerCase().includes(needle))),
    );
  }, [kindFilter, query, structuredDiff]);

  const counts = structuredDiff?.counts ?? { total: 0, added: 0, changed: 0, removed: 0 };
  const diffFilterOptions: readonly SlidingTabOption<"all" | StructuredDiffKind>[] = [
    { value: "all", label: labels.diffAll, count: counts.total },
    { value: "added", label: labels.diffAdded, count: counts.added },
    { value: "changed", label: labels.diffChanged, count: counts.changed },
    { value: "removed", label: labels.diffRemoved, count: counts.removed },
  ];
  const diffBlockLabels: DiffBlockLabels = {
    codeLabel: format.toUpperCase(),
    wrapLabel: "Wrap",
    unwrapLabel: "Unwrap",
    copy: t ? t("diff.copy") : labels.copyAll,
    copied: t ? t("diff.copied") : labels.copied,
    collapseAria: t ? t("diff.collapseAria") : "Collapse",
    expandAria: (hidden) => (t ? t("diff.expandAria", { hidden }) : `Expand ${String(hidden)}`),
    collapse: t ? t("diff.collapse") : "Show fewer lines",
    expand: (hidden) => (t ? t("diff.expand", { hidden }) : `Show ${String(hidden)} more lines`),
  };

  const stateMsg = isSpreadsheetFormat(format)
    ? labels.diffBinaryUnsupported
    : !isCompareValid
      ? t
        ? t("diff.noPrevious")
        : labels.diffNoPrevious
      : error || (!loading && (beforeText === null || afterText === null))
        ? labels.diffError
        : null;

  if (stateMsg !== null) return <StateStage mode="compare">{stateMsg}</StateStage>;
  if (loading) {
    return (
      <StateStage mode="compare">
        <Skeleton height={24} width="50%" />
        <Skeleton height={160} width="80%" />
        <span>{t ? t("diff.loading") : labels.diffLoading}</span>
      </StateStage>
    );
  }
  if (structuredDiff === null) {
    return (
      <div className={css.stage} data-artifact-data-view="" data-mode="compare">
        <div className={css.diffViewport}>
          <div className={css.diffInner}>
            <DiffBlock
              diffs={[{ path: entryPath, oldText: beforeText!, newText: afterText! }]}
              labels={diffBlockLabels}
              maxLines={800}
            />
          </div>
        </div>
      </div>
    );
  }

  const diffKindMeta = {
    added: { card: css.diffCardAdded, badge: css.diffKindAdded, text: `+ ${labels.diffAdded}` },
    removed: {
      card: css.diffCardRemoved,
      badge: css.diffKindRemoved,
      text: `- ${labels.diffRemoved}`,
    },
    changed: {
      card: css.diffCardChanged,
      badge: css.diffKindChanged,
      text: `~ ${labels.diffChanged}`,
    },
  };

  return (
    <div className={css.stage} data-artifact-data-view="" data-mode="compare">
      <div className={css.toolbar}>
        <div className={css.toolbarGroup}>
          <Tag tone="info">{format.toUpperCase()}</Tag>
          {compareFromVersion !== undefined && (
            <span className={css.metaText}>
              v{compareFromVersion} → v{resolvedTo}
            </span>
          )}
          <SlidingTabs
            variant="buttons"
            size="sm"
            aria-label={labels.diffAll}
            value={kindFilter}
            options={diffFilterOptions}
            onChange={setKindFilter}
          />
        </div>
        <div className={css.toolbarActions}>
          <DataSearch
            placeholder={labels.diffSearchPlaceholder}
            value={query}
            onChange={setQuery}
            clearLabel={labels.clearSearch}
          />
        </div>
      </div>

      {structuredDiff.truncated && (
        <div className={css.noticeBanner} role="note">
          <UiIcon icon={DangerTriangleIcon} size={15} />
          <span>{labels.diffTruncated}</span>
        </div>
      )}

      {structuredDiff.entries.length === 0 ? (
        <div className={css.stateBox}>{labels.diffEmpty}</div>
      ) : filteredEntries.length === 0 ? (
        <div className={css.stateBox}>{labels.emptyFilter}</div>
      ) : (
        <div className={css.diffViewport}>
          <div className={css.diffInner}>
            {filteredEntries.map((entry, idx) => {
              const meta = diffKindMeta[entry.kind];
              return (
                <div key={`${entry.path}:${String(idx)}`} className={clsx(css.diffCard, meta.card)}>
                  <div className={css.diffCardHeader}>
                    <div className={css.diffPathRow}>
                      <span className={clsx(css.diffKindBadge, meta.badge)}>{meta.text}</span>
                      <span className={css.diffPath} title={entry.path}>
                        {entry.path}
                      </span>
                    </div>
                    <button
                      type="button"
                      className={css.treeActionBtn}
                      onClick={() =>
                        copyWithNotify(entry.path, `${labels.pathCopied}: ${entry.path}`, onNotify)
                      }
                    >
                      <UiIcon icon={CopyIcon} size={11} />
                      <span>{labels.copyPath}</span>
                    </button>
                  </div>
                  {entry.kind === "changed" ? (
                    <div className={css.diffValuesGrid}>
                      <DiffValuePane label={labels.diffBefore} tone="before" value={entry.before} />
                      <span className={css.diffArrow} aria-hidden="true">
                        <UiIcon icon={AltArrowRightIcon} size={14} />
                      </span>
                      <DiffValuePane label={labels.diffAfter} tone="after" value={entry.after} />
                    </div>
                  ) : (
                    <div className={css.diffValuesSingle}>
                      <DiffValuePane
                        label={entry.kind === "added" ? labels.diffAfter : labels.diffBefore}
                        tone={entry.kind === "added" ? "after" : "before"}
                        value={entry.kind === "added" ? entry.after : entry.before}
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

/* ==================== Root Exported Component ==================== */

export function ArtifactDataView(props: ArtifactDataViewProps): ReactNode {
  const { artifactId, title, version, entryPath, mediaType, content, bytes, mode, hostId } = props;
  const format = useMemo(() => classifyDataEntry(entryPath, mediaType), [entryPath, mediaType]);
  const labels = useMemo(() => resolveLabels(props.labels, props.t), [props.labels, props.t]);
  const [fetchedBytes, setFetchedBytes] = useState<Uint8Array<ArrayBuffer> | undefined>(undefined);
  const [workbookSheets, setWorkbookSheets] = useState<readonly ParsedTableSheet[]>([]);
  const [workbookLoading, setWorkbookLoading] = useState(false);
  const [workbookError, setWorkbookError] = useState<string | null>(null);
  const [workbookRetry, setWorkbookRetry] = useState(0);
  const isExcel = isSpreadsheetFormat(format);

  useEffect(() => {
    if (!isExcel || mode === "compare") {
      setWorkbookSheets([]);
      setWorkbookLoading(false);
      setWorkbookError(null);
      return;
    }
    const ctrl = new AbortController();
    setWorkbookLoading(true);
    setWorkbookError(null);
    const load =
      bytes !== undefined
        ? Promise.resolve(bytes)
        : readArtifactFileBytes(artifactId, {
            version,
            path: entryPath,
            hostId,
            signal: ctrl.signal,
          }).then((res) => res.bytes);
    void load
      .then(async (resolved) => {
        if (ctrl.signal.aborted) return;
        setFetchedBytes(resolved);
        const parsed = await parseWorkbookTables(resolved, format, ctrl.signal);
        if (!ctrl.signal.aborted) setWorkbookSheets(parsed.sheets);
      })
      .catch((error: unknown) => {
        if (!ctrl.signal.aborted) {
          setWorkbookSheets([]);
          setWorkbookError(error instanceof Error ? error.message : labels.workbookError);
        }
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setWorkbookLoading(false);
      });
    return () => ctrl.abort();
  }, [
    artifactId,
    bytes,
    entryPath,
    format,
    hostId,
    isExcel,
    labels.workbookError,
    mode,
    version,
    workbookRetry,
  ]);

  const delimitedSheets = useMemo<readonly ParsedTableSheet[]>(() => {
    if (format !== "csv" && format !== "tsv") return [];
    const parsed = parseDelimitedTable(content, format === "tsv" ? "\t" : ",");
    return [{ name: fileNameFromPath(entryPath, format.toUpperCase()), ...parsed }];
  }, [content, entryPath, format]);

  const canOpenLocal = Boolean(artifactId) && canOpenArtifactLocally(hostId);

  const handleDownload = (): void => {
    const fileName = fileNameFromPath(entryPath, `${artifactId}.${format}`);
    const mimeType = mediaType ?? DEFAULT_MIME_MAP[format];
    const activeBytes = bytes ?? fetchedBytes;
    const blob = new Blob([isExcel && activeBytes !== undefined ? activeBytes : content], {
      type: mimeType,
    });
    void saveExportedBlob({ blob, fileName, mimeType });
  };

  const handleOpenLocal = (): void => {
    const t = props.t;
    void triggerArtifactLocalOpen({
      artifactId,
      version,
      path: entryPath,
      mode: "open",
      hostId,
      onFallbackDownload: handleDownload,
      onNotify: props.onNotify,
      labels: {
        openedLocal: t ? t("toast.openedLocal") : labels.openedLocal,
        openLocalFailed: t ? t("toast.openLocalFailed") : labels.openLocalFailed,
      },
    });
  };

  if (mode === "compare")
    return <StructuredCompareSurface {...props} format={format} labels={labels} />;

  const baseProps: SurfaceBaseProps = {
    artifactId,
    title,
    version,
    entryPath,
    content,
    isDeleted: props.isDeleted ?? false,
    canOpenLocal,
    onOpenLocal: handleOpenLocal,
    onDownload: handleDownload,
    onNotify: props.onNotify,
    t: props.t,
    labels: props.t ? { ...labels, openLocal: props.t("action.openLocal") } : labels,
  };
  const surfaceKey = `${artifactId}:${String(version)}:${entryPath}`;
  return isHierarchicalDataFormat(format) ? (
    <HierarchicalDataSurface key={surfaceKey} {...baseProps} format={format} />
  ) : (
    <TabularDataSurface
      key={surfaceKey}
      {...baseProps}
      format={format}
      sheets={isExcel ? workbookSheets : delimitedSheets}
      workbookLoading={isExcel && workbookLoading}
      workbookError={isExcel ? workbookError : null}
      onRetryWorkbook={() => setWorkbookRetry((p) => p + 1)}
    />
  );
}
