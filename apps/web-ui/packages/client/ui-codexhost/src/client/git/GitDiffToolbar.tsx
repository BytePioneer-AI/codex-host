/**
 * JetBrains-style Diff Toolbar (zero native `<select>` — uses `SelectField`):
 * - Prev/Next difference (`↑ ↓`), Prev/Next file (`← i/N 个文件 →`)
 * - Side-by-side / Unified view toggles
 * - Whitespace ignore selector (4 levels) & Highlight granularity selector (3 levels)
 * - Synchronized scroll lock toggle & Refresh button
 * - Right-aligned summary (`N 处差异 · 已移动 M 个代码块`)
 */
import { useMemo, type ReactNode } from "react";
import {
  SelectField,
  Tooltip,
  type SelectFieldOption,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { HighlightGranularity, WhitespaceIgnoreMode } from "./diff-ribbons.ts";
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  ChevronLeftIcon,
  FoldAllIcon,
  LockIcon,
  NextHunkIcon,
  PrevHunkIcon,
  RefreshIcon,
  SplitPaneIcon,
  UnfoldAllIcon,
  UnifiedPaneIcon,
  UnlockIcon,
} from "./git-workbench-icons.tsx";
import type { GitDiffViewLabels } from "./git-types.ts";
import css from "./GitDiffToolbar.module.css";

export interface GitDiffToolbarProps {
  readonly mode: "unified" | "split";
  readonly showModeToggle: boolean;
  readonly whitespace: WhitespaceIgnoreMode;
  readonly granularity: HighlightGranularity;
  readonly syncScroll: boolean;
  readonly expandAllUnchanged: boolean;
  readonly hasFolds: boolean;
  readonly diffCount: number;
  readonly activeHunkIndex: number;
  readonly movedCount: number;
  readonly fileIndex?: number;
  readonly fileCount?: number;
  readonly loading: boolean;
  readonly labels: GitDiffViewLabels;
  readonly onBack?: () => void;
  readonly onPrevDiff: () => void;
  readonly onNextDiff: () => void;
  readonly onPrevFile?: () => void;
  readonly onNextFile?: () => void;
  readonly onModeChange: (mode: "unified" | "split") => void;
  readonly onWhitespaceChange: (next: WhitespaceIgnoreMode) => void;
  readonly onGranularityChange: (next: HighlightGranularity) => void;
  readonly onToggleSyncScroll: () => void;
  readonly onToggleExpandAllUnchanged: () => void;
  readonly onJumpNextMoved?: () => void;
  readonly onRefresh?: () => void;
}

export function GitDiffToolbar({
  mode,
  showModeToggle,
  whitespace,
  granularity,
  syncScroll,
  expandAllUnchanged,
  hasFolds,
  diffCount,
  activeHunkIndex,
  movedCount,
  fileIndex,
  fileCount,
  loading,
  labels,
  onBack,
  onPrevDiff,
  onNextDiff,
  onPrevFile,
  onNextFile,
  onModeChange,
  onWhitespaceChange,
  onGranularityChange,
  onToggleSyncScroll,
  onToggleExpandAllUnchanged,
  onJumpNextMoved,
  onRefresh,
}: GitDiffToolbarProps): ReactNode {
  const whitespaceOptions = useMemo<readonly SelectFieldOption<WhitespaceIgnoreMode>[]>(
    () => [
      { value: "none", label: labels.whitespaceNone },
      { value: "trim", label: labels.whitespaceTrim },
      { value: "changes", label: labels.whitespaceChanges },
      { value: "all", label: labels.whitespaceAll },
    ],
    [labels.whitespaceNone, labels.whitespaceTrim, labels.whitespaceChanges, labels.whitespaceAll],
  );

  const granularityOptions = useMemo<readonly SelectFieldOption<HighlightGranularity>[]>(
    () => [
      { value: "words", label: labels.highlightWords },
      { value: "lines", label: labels.highlightLines },
      { value: "none", label: labels.highlightNone },
    ],
    [labels.highlightWords, labels.highlightLines, labels.highlightNone],
  );

  const hasFileNav = fileIndex !== undefined && fileCount !== undefined && fileCount > 0;

  return (
    <div className={css.toolbarHost}>
      <div className={css.root} role="toolbar" aria-label={labels.viewModeAria}>
        <div className={css.leftGroup}>
          {onBack && (
            <button type="button" className={css.backBtn} aria-label={labels.back} onClick={onBack}>
              <ChevronLeftIcon size={14} />
              <span>{labels.back}</span>
            </button>
          )}

          <div className={css.btnCluster}>
            <Tooltip label={labels.prevChange} side="bottom" portal>
              <button
                type="button"
                className={css.iconBtn}
                disabled={diffCount === 0}
                aria-label={labels.prevChange}
                onClick={onPrevDiff}
              >
                <PrevHunkIcon size={14} />
              </button>
            </Tooltip>
            <Tooltip label={labels.nextChange} side="bottom" portal>
              <button
                type="button"
                className={css.iconBtn}
                disabled={diffCount === 0}
                aria-label={labels.nextChange}
                onClick={onNextDiff}
              >
                <NextHunkIcon size={14} />
              </button>
            </Tooltip>
          </div>

          {hasFileNav && (
            <>
              <span className={css.sep} aria-hidden="true" />
              <div className={css.btnCluster}>
                <Tooltip label={labels.prevFile} side="bottom" portal>
                  <button
                    type="button"
                    className={css.iconBtn}
                    disabled={!onPrevFile}
                    aria-label={labels.prevFile}
                    onClick={onPrevFile}
                  >
                    <ArrowLeftIcon size={13} />
                  </button>
                </Tooltip>
                <span className={css.fileCounter}>
                  {labels.fileProgress(fileIndex + 1, fileCount)}
                </span>
                <Tooltip label={labels.nextFile} side="bottom" portal>
                  <button
                    type="button"
                    className={css.iconBtn}
                    disabled={!onNextFile}
                    aria-label={labels.nextFile}
                    onClick={onNextFile}
                  >
                    <ArrowRightIcon size={13} />
                  </button>
                </Tooltip>
              </div>
            </>
          )}

          {showModeToggle && (
            <>
              <span className={css.sep} aria-hidden="true" />
              <div className={css.modeCluster} role="group" aria-label={labels.viewModeAria}>
                <Tooltip label={labels.split} side="bottom" portal>
                  <button
                    type="button"
                    className={
                      mode === "split" ? `${css.iconBtn} ${css.iconBtnActive}` : css.iconBtn
                    }
                    aria-label={labels.split}
                    aria-pressed={mode === "split"}
                    onClick={() => onModeChange("split")}
                  >
                    <SplitPaneIcon size={14} />
                  </button>
                </Tooltip>
                <Tooltip label={labels.unified} side="bottom" portal>
                  <button
                    type="button"
                    className={
                      mode === "unified" ? `${css.iconBtn} ${css.iconBtnActive}` : css.iconBtn
                    }
                    aria-label={labels.unified}
                    aria-pressed={mode === "unified"}
                    onClick={() => onModeChange("unified")}
                  >
                    <UnifiedPaneIcon size={14} />
                  </button>
                </Tooltip>
              </div>
            </>
          )}

          <span className={css.sep} aria-hidden="true" />

          <SelectField
            value={whitespace}
            options={whitespaceOptions}
            onChange={onWhitespaceChange}
            ariaLabel={labels.whitespaceNone}
            size="sm"
            className={css.toolbarSelect}
          />

          <SelectField
            value={granularity}
            options={granularityOptions}
            onChange={onGranularityChange}
            ariaLabel={labels.highlightWords}
            size="sm"
            className={css.toolbarSelect}
          />

          <Tooltip
            label={expandAllUnchanged ? labels.collapseAllUnchanged : labels.expandAllUnchanged}
            side="bottom"
            portal
          >
            <button
              type="button"
              className={expandAllUnchanged ? `${css.iconBtn} ${css.iconBtnActive}` : css.iconBtn}
              disabled={!hasFolds && !expandAllUnchanged}
              aria-label={
                expandAllUnchanged ? labels.collapseAllUnchanged : labels.expandAllUnchanged
              }
              aria-pressed={expandAllUnchanged}
              onClick={onToggleExpandAllUnchanged}
            >
              {expandAllUnchanged ? <FoldAllIcon size={13} /> : <UnfoldAllIcon size={13} />}
            </button>
          </Tooltip>

          {mode === "split" && showModeToggle && (
            <Tooltip label={labels.syncScroll} side="bottom" portal>
              <button
                type="button"
                className={syncScroll ? `${css.iconBtn} ${css.iconBtnActive}` : css.iconBtn}
                aria-label={labels.syncScroll}
                aria-pressed={syncScroll}
                onClick={onToggleSyncScroll}
              >
                {syncScroll ? <LockIcon size={13} /> : <UnlockIcon size={13} />}
              </button>
            </Tooltip>
          )}

          {onRefresh && (
            <Tooltip label={labels.refresh} side="bottom" portal>
              <button
                type="button"
                className={css.iconBtn}
                disabled={loading}
                aria-label={labels.refresh}
                onClick={onRefresh}
              >
                <RefreshIcon size={13} />
              </button>
            </Tooltip>
          )}
        </div>

        <div className={css.rightGroup}>
          <span className={css.summaryText}>
            {diffCount > 0 && activeHunkIndex >= 0
              ? `${activeHunkIndex + 1}/${diffCount} · ${labels.diffSummary(diffCount)}`
              : labels.diffSummary(diffCount)}
          </span>
          {movedCount > 0 && (
            <button type="button" className={css.movedBadge} onClick={onJumpNextMoved}>
              · {labels.movedSummary(movedCount)}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
