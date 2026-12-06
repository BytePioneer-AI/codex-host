import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { FileTypeIcon, relativeTime, writeClipboard } from "@deepseek-ai/dsh-client-ui-primitives";
import {
  computeGitGraphLayout,
  GRAPH_COLOR_COUNT,
  type GraphCommitRow,
  type GraphLaneContinuation,
  type GraphSegment,
} from "./git-graph-layout.ts";
import { CheckIcon, CopyIcon, GitEmptyIcon } from "./git-workbench-icons.tsx";
import type {
  GitCommitGraphLabels,
  GitCommitGraphProps,
  GitCommitRef,
  GitFileEntry,
  GitFileStatus,
  WebGitCommitFilesResult,
} from "./git-types.ts";
import css from "./GitCommitGraph.module.css";

const ROW_HEIGHT = 29;
const MID_Y = ROW_HEIGHT / 2;
const LANE_SPACING = 12;
const PAD_X = 11;
const STROKE_WIDTH = 1.75;
const MAX_INLINE_REFS_WIDE = 2;
const MAX_INLINE_REFS_NARROW = 1;
const NARROW_GRAPH_WIDTH = 360;

const LANE_COLORS: readonly string[] = Array.from(
  { length: GRAPH_COLOR_COUNT },
  (_, index) => `var(--git-graph-c${index})`,
);

const DEFAULT_LABELS: GitCommitGraphLabels = {
  emptyTitle: "No commits yet",
  emptyDescription: "This repository has no commit history to display.",
  loading: "Loading commit history…",
  errorTitle: "Failed to load commit history",
  loadMore: "Load more commits",
  loadingMore: "Loading…",
  loadingFiles: "Loading changed files…",
  noChangedFiles: "No changed files in this commit.",
  filesChanged: (count: number) => `${count} ${count === 1 ? "file" : "files"} changed`,
  copySha: "Copy SHA",
  copiedSha: "Copied",
  headRef: "HEAD",
  mergeCommit: "Merge",
  relativeNow: "now",
  relativeMinutes: (n: number) => `${n}m`,
  relativeHours: (n: number) => `${n}h`,
  relativeDays: (n: number) => `${n}d`,
  relativeMonths: (n: number) => `${n}mo`,
  relativeYears: (n: number) => `${n}y`,
};

const STATUS_BADGE: Readonly<Record<GitFileStatus, string>> = {
  added: "A",
  modified: "M",
  deleted: "D",
  renamed: "R",
  copied: "C",
  untracked: "U",
  conflicted: "!",
};

function laneX(lane: number): number {
  return PAD_X + lane * LANE_SPACING;
}

function laneColor(colorIndex: number): string {
  const normalized = ((colorIndex % LANE_COLORS.length) + LANE_COLORS.length) % LANE_COLORS.length;
  return LANE_COLORS[normalized]!;
}

function formatRelativeDate(iso: string, nowMs: number, labels: GitCommitGraphLabels): string {
  const timestamp = Date.parse(iso);
  if (Number.isNaN(timestamp)) return "";
  const bucket = relativeTime(timestamp, nowMs);
  switch (bucket.unit) {
    case "now":
      return labels.relativeNow;
    case "minutes":
      return labels.relativeMinutes(bucket.n);
    case "hours":
      return labels.relativeHours(bucket.n);
    case "days":
      return labels.relativeDays(bucket.n);
    case "months":
      return labels.relativeMonths(bucket.n);
    case "years":
      return labels.relativeYears(bucket.n);
  }
}

function formatFullDate(iso: string): string {
  const timestamp = Date.parse(iso);
  if (Number.isNaN(timestamp)) return iso;
  try {
    return new Date(timestamp).toLocaleString();
  } catch {
    return iso;
  }
}

function splitFilePath(path: string): { name: string; dir: string } {
  const idx = path.lastIndexOf("/");
  if (idx < 0) return { name: path, dir: "" };
  return { name: path.slice(idx + 1), dir: path.slice(0, idx) };
}

interface DisplayCommitRef {
  readonly kind: GitCommitRef["kind"];
  readonly label: string;
  readonly title: string;
}

function normalizeDisplayRefs(
  refs: readonly GitCommitRef[],
  headFallbackLabel: string,
): readonly DisplayCommitRef[] {
  if (refs.length === 0) return [];
  const hasHead = refs.some((r) => r.kind === "head");
  const firstBranch = refs.find((r) => r.kind === "branch");
  const mergedHeadBranch = hasHead && firstBranch ? firstBranch.name : undefined;

  const collapsed: DisplayCommitRef[] = mergedHeadBranch
    ? [
        {
          kind: "head",
          label: mergedHeadBranch,
          title: `HEAD → ${mergedHeadBranch}`,
        },
        ...refs
          .filter((r) => r.kind !== "head" && !(r.kind === "branch" && r.name === mergedHeadBranch))
          .map((r): DisplayCommitRef => ({ kind: r.kind, label: r.name, title: r.name })),
      ]
    : refs.map((r): DisplayCommitRef => {
        if (r.kind === "head") {
          const text = r.name || headFallbackLabel;
          return { kind: "head", label: text, title: text };
        }
        return { kind: r.kind, label: r.name, title: r.name };
      });

  const priority: Readonly<Record<GitCommitRef["kind"], number>> = {
    head: 0,
    branch: 1,
    tag: 2,
    remote: 3,
  };
  collapsed.sort((a, b) => priority[a.kind] - priority[b.kind]);
  return collapsed;
}

function renderSegment(segment: GraphSegment, index: number): ReactNode {
  const color = laneColor(segment.colorIndex);
  const x1 = laneX(segment.fromLane);
  const x2 = laneX(segment.toLane);

  switch (segment.kind) {
    case "vertical":
      return (
        <line
          key={index}
          x1={x1}
          y1={0}
          x2={x1}
          y2={ROW_HEIGHT}
          stroke={color}
          strokeWidth={STROKE_WIDTH}
        />
      );
    case "vertical-top":
      return (
        <line
          key={index}
          x1={x1}
          y1={0}
          x2={x1}
          y2={MID_Y}
          stroke={color}
          strokeWidth={STROKE_WIDTH}
        />
      );
    case "vertical-bottom":
      return (
        <line
          key={index}
          x1={x1}
          y1={MID_Y}
          x2={x1}
          y2={ROW_HEIGHT}
          stroke={color}
          strokeWidth={STROKE_WIDTH}
        />
      );
    case "merge-in": {
      const cy1 = MID_Y * 0.68;
      const cy2 = MID_Y * 0.32;
      return (
        <path
          key={index}
          d={`M ${x1} 0 C ${x1} ${cy1}, ${x2} ${cy2}, ${x2} ${MID_Y}`}
          fill="none"
          stroke={color}
          strokeWidth={STROKE_WIDTH}
          strokeLinecap="round"
        />
      );
    }
    case "branch-out": {
      const span = ROW_HEIGHT - MID_Y;
      const cy1 = MID_Y + span * 0.68;
      const cy2 = MID_Y + span * 0.32;
      return (
        <path
          key={index}
          d={`M ${x1} ${MID_Y} C ${x1} ${cy1}, ${x2} ${cy2}, ${x2} ${ROW_HEIGHT}`}
          fill="none"
          stroke={color}
          strokeWidth={STROKE_WIDTH}
          strokeLinecap="round"
        />
      );
    }
  }
}

/* ── Continuation SVG Rail for Seamless Expanded Commit Flow ─────────────── */

interface ContinuationRailProps {
  readonly width: number;
  readonly lanes: readonly GraphLaneContinuation[];
}

const ContinuationRail = memo(function ContinuationRail({
  width,
  lanes,
}: ContinuationRailProps): ReactNode {
  return (
    <div className={css.detailRail} style={{ width }} aria-hidden="true">
      <svg
        width={width}
        height="100%"
        viewBox={`0 0 ${width} 100`}
        preserveAspectRatio="none"
        className={css.graphSvg}
      >
        {lanes.map((item) => {
          const x = laneX(item.lane);
          return (
            <line
              key={item.lane}
              x1={x}
              y1={0}
              x2={x}
              y2={100}
              stroke={laneColor(item.colorIndex)}
              strokeWidth={STROKE_WIDTH}
              vectorEffect="non-scaling-stroke"
            />
          );
        })}
      </svg>
    </div>
  );
});

/* ── Seamless Cardless Expanded Commit Details ───────────────────────────── */

interface CommitDetailFlowProps {
  readonly row: GraphCommitRow;
  readonly railWidth: number;
  readonly details: WebGitCommitFilesResult | undefined;
  readonly loadingFiles: boolean;
  readonly selectedFilePath: string | undefined;
  readonly labels: GitCommitGraphLabels;
  readonly onSelectFile: (sha: string, file: GitFileEntry) => void;
}

const CommitDetailFlow = memo(function CommitDetailFlow({
  row,
  railWidth,
  details,
  loadingFiles,
  selectedFilePath,
  labels,
  onSelectFile,
}: CommitDetailFlowProps): ReactNode {
  const { commit } = row;
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopySha = useCallback(() => {
    void writeClipboard(commit.sha).then(() => {
      setCopied(true);
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        setCopied(false);
      }, 1400);
    });
  }, [commit.sha]);

  const fullBody = (details?.body ?? commit.body ?? "").trim();
  const files = details?.files ?? [];

  return (
    <div className={css.detailWrap}>
      <ContinuationRail width={railWidth} lanes={row.outgoingLanes} />
      <div className={css.detailFlow}>
        <div className={css.detailMetaRow}>
          <button
            type="button"
            className={css.copyShaBtn}
            onClick={handleCopySha}
            title={copied ? labels.copiedSha : labels.copySha}
          >
            {copied ? <CheckIcon size={11} /> : <CopyIcon size={11} />}
            <span>{copied ? labels.copiedSha : commit.shortSha}</span>
          </button>
          <span className={css.metaDot} aria-hidden="true">
            ·
          </span>
          <span className={css.metaAuthor}>{commit.authorName}</span>
          <span className={css.metaDot} aria-hidden="true">
            ·
          </span>
          <span className={css.metaDate}>{formatFullDate(commit.authoredAt)}</span>
          {row.isMerge && <span className={css.mergeTag}>{labels.mergeCommit}</span>}
        </div>

        {fullBody.length > 0 && <p className={css.detailBody}>{fullBody}</p>}

        <div className={css.filesList}>
          {loadingFiles ? (
            <p className={css.detailHint}>{labels.loadingFiles}</p>
          ) : details === undefined || files.length === 0 ? (
            <p className={css.detailHint}>{labels.noChangedFiles}</p>
          ) : (
            files.map((file) => {
              const isSelected = selectedFilePath === file.path;
              const { name, dir } = splitFilePath(file.path);
              const isRenamed = file.originalPath !== undefined && file.originalPath !== file.path;
              const displayTitle = isRenamed ? `${file.originalPath} → ${file.path}` : file.path;

              return (
                <button
                  key={`${file.status}:${file.path}`}
                  type="button"
                  className={css.fileRow}
                  aria-current={isSelected ? "true" : undefined}
                  title={displayTitle}
                  onClick={() => {
                    onSelectFile(commit.sha, file);
                  }}
                >
                  <FileTypeIcon path={file.path} size={15} className={css.fileIcon} />
                  <span className={css.filePathWrap}>
                    <span className={css.fileName}>{name}</span>
                    {(isRenamed || dir) && (
                      <span className={css.fileDir}>
                        {isRenamed ? `${file.originalPath} → ${dir || "."}` : dir}
                      </span>
                    )}
                  </span>
                  {!file.binary &&
                    (file.additions !== undefined || file.deletions !== undefined) && (
                      <span className={css.fileStats}>
                        {file.additions !== undefined && file.additions > 0 && (
                          <span className={css.statAdd}>+{file.additions}</span>
                        )}
                        {file.deletions !== undefined && file.deletions > 0 && (
                          <span className={css.statDel}>-{file.deletions}</span>
                        )}
                      </span>
                    )}
                  <span className={css.fileStatusBadge} data-status={file.status}>
                    {STATUS_BADGE[file.status]}
                  </span>
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
});

/* ── Single Compact Commit Graph Row (29px) ──────────────────────────────── */

interface CommitGraphRowItemProps {
  readonly row: GraphCommitRow;
  readonly railWidth: number;
  readonly maxInlineRefs: number;
  readonly expanded: boolean;
  readonly nowMs: number;
  readonly labels: GitCommitGraphLabels;
  readonly onToggle: (sha: string) => void;
}

const CommitGraphRowItem = memo(function CommitGraphRowItem({
  row,
  railWidth,
  maxInlineRefs,
  expanded,
  nowMs,
  labels,
  onToggle,
}: CommitGraphRowItemProps): ReactNode {
  const { commit } = row;
  const cx = laneX(row.lane);
  const dotColor = laneColor(row.colorIndex);
  const timeText = formatRelativeDate(commit.authoredAt, nowMs, labels);
  const fullDate = formatFullDate(commit.authoredAt);
  const displayRefs = useMemo(
    () => normalizeDisplayRefs(commit.refs, labels.headRef),
    [commit.refs, labels.headRef],
  );
  const visibleRefs = displayRefs.slice(0, maxInlineRefs);
  const hiddenRefs = displayRefs.slice(maxInlineRefs);
  const overflowCount = hiddenRefs.length;

  const rowTooltip = `${commit.shortSha} · ${commit.authorName} · ${fullDate}\n${commit.subject}`;

  return (
    <button
      type="button"
      className={css.commitRow}
      aria-expanded={expanded}
      data-head={row.isHead || undefined}
      title={rowTooltip}
      onClick={() => {
        onToggle(commit.sha);
      }}
    >
      <span className={css.graphCell} style={{ width: railWidth }} aria-hidden="true">
        <svg
          width={railWidth}
          height={ROW_HEIGHT}
          viewBox={`0 0 ${railWidth} ${ROW_HEIGHT}`}
          className={css.graphSvg}
        >
          {row.segments.map(renderSegment)}
          {row.isHead ? (
            <>
              <circle cx={cx} cy={MID_Y} r={5.6} fill={dotColor} fillOpacity={0.22} />
              <circle
                cx={cx}
                cy={MID_Y}
                r={3.6}
                fill={dotColor}
                stroke="var(--git-sidebar-bg, var(--dsw-alias-bg-base))"
                strokeWidth={1.3}
              />
              <circle
                cx={cx}
                cy={MID_Y}
                r={1.3}
                fill="var(--git-sidebar-bg, var(--dsw-alias-bg-base))"
              />
            </>
          ) : row.isMerge ? (
            <>
              <circle
                cx={cx}
                cy={MID_Y}
                r={4}
                fill="var(--git-sidebar-bg, var(--dsw-alias-bg-base))"
                stroke={dotColor}
                strokeWidth={1.75}
              />
              <circle cx={cx} cy={MID_Y} r={1.5} fill={dotColor} />
            </>
          ) : (
            <circle
              cx={cx}
              cy={MID_Y}
              r={3.1}
              fill={dotColor}
              stroke="var(--git-sidebar-bg, var(--dsw-alias-bg-base))"
              strokeWidth={1.25}
            />
          )}
        </svg>
      </span>

      <span className={css.commitLine}>
        <span className={css.subject}>{commit.subject}</span>

        <span className={css.commitRight}>
          {visibleRefs.length > 0 && (
            <span className={css.refs}>
              {visibleRefs.map((ref) => (
                <span
                  key={`${ref.kind}:${ref.title}`}
                  className={css.refPill}
                  data-kind={ref.kind}
                  title={ref.title}
                >
                  <span className={css.refPillText}>{ref.label}</span>
                </span>
              ))}
              {overflowCount > 0 && (
                <span
                  className={css.refOverflow}
                  title={hiddenRefs.map((ref) => ref.title).join(", ")}
                >
                  +{overflowCount}
                </span>
              )}
            </span>
          )}
          <span className={css.time}>{timeText}</span>
        </span>
      </span>
    </button>
  );
});

/* ── Main GitCommitGraph Component ───────────────────────────────────────── */

export function GitCommitGraph({
  commits,
  loading,
  hasMore,
  loadingMore,
  error,
  expandedCommitSha,
  commitFilesBySha,
  loadingCommitSha,
  selectedCommitFile,
  onToggleCommit,
  onSelectCommitFile,
  onLoadMore,
  labels: labelOverrides,
}: GitCommitGraphProps): ReactNode {
  const labels = useMemo<GitCommitGraphLabels>(
    () => ({
      ...DEFAULT_LABELS,
      ...labelOverrides,
    }),
    [labelOverrides],
  );

  const layout = useMemo(() => computeGitGraphLayout(commits), [commits]);
  const railWidth = Math.max(24, PAD_X * 2 + Math.max(0, layout.maxLanes - 1) * LANE_SPACING);
  const nowMs = useMemo(() => Date.now(), [commits]);
  const rootRef = useRef<HTMLElement | null>(null);
  const [isNarrow, setIsNarrow] = useState(false);

  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const update = (width: number): void => {
      if (width > 0) setIsNarrow(width <= NARROW_GRAPH_WIDTH);
    };
    update(Math.round(el.getBoundingClientRect().width));
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      update(Math.round(entries[0]?.contentRect.width ?? 0));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [commits.length]);

  const maxInlineRefs = isNarrow ? MAX_INLINE_REFS_NARROW : MAX_INLINE_REFS_WIDE;

  if (loading && commits.length === 0) {
    return (
      <section className={css.root} aria-busy="true" aria-label={labels.loading}>
        <div className={css.skeletonList}>
          {[68, 54, 76, 62, 70, 48, 64, 58].map((width, idx) => (
            <div key={idx} className={css.skeletonRow}>
              <span className={css.skeletonDot} />
              <span className={css.skeletonLine} style={{ width: `${width}%` }} />
            </div>
          ))}
        </div>
      </section>
    );
  }

  if (error && commits.length === 0) {
    return (
      <section className={css.root}>
        <div className={css.stateBox}>
          <h3 className={`${css.stateTitle} ${css.errorTitle}`}>{labels.errorTitle}</h3>
          <p className={css.stateDesc}>{error}</p>
        </div>
      </section>
    );
  }

  if (commits.length === 0) {
    return (
      <section className={css.root}>
        <div className={css.stateBox}>
          <div className={css.stateIconBadge} aria-hidden="true">
            <GitEmptyIcon size={20} />
          </div>
          <h3 className={css.stateTitle}>{labels.emptyTitle}</h3>
          <p className={css.stateDesc}>{labels.emptyDescription}</p>
        </div>
      </section>
    );
  }

  return (
    <section ref={rootRef} className={css.root}>
      <div className={css.list} role="list">
        {layout.rows.map((row) => {
          const sha = row.commit.sha;
          const isExpanded = expandedCommitSha === sha;
          return (
            <div key={sha} className={css.commitGroup} role="listitem">
              <CommitGraphRowItem
                row={row}
                railWidth={railWidth}
                maxInlineRefs={maxInlineRefs}
                expanded={isExpanded}
                nowMs={nowMs}
                labels={labels}
                onToggle={onToggleCommit}
              />
              {isExpanded && (
                <CommitDetailFlow
                  row={row}
                  railWidth={railWidth}
                  details={commitFilesBySha[sha]}
                  loadingFiles={loadingCommitSha === sha}
                  selectedFilePath={
                    selectedCommitFile?.sha === sha ? selectedCommitFile.path : undefined
                  }
                  labels={labels}
                  onSelectFile={onSelectCommitFile}
                />
              )}
            </div>
          );
        })}
      </div>

      {hasMore && (
        <div className={css.footer}>
          <button
            type="button"
            className={css.loadMoreBtn}
            disabled={loadingMore}
            onClick={onLoadMore}
          >
            {loadingMore ? labels.loadingMore : labels.loadMore}
          </button>
        </div>
      )}
    </section>
  );
}
