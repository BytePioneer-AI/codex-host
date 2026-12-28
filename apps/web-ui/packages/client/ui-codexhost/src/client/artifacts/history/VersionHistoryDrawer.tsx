/** Reverse-chronological version history drawer with burst-revision collapsing. */
import { memo, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import clsx from "clsx";
import {
  ArrowDown01Icon,
  ArrowTurnBackwardIcon,
  ArrowUp01Icon,
  Cancel01Icon,
  GitCompareIcon,
} from "@hugeicons/core-free-icons";
import type { ArtifactVersionSummary } from "@codexhost/shared-contracts/artifacts";
import {
  Button,
  Skeleton,
  SlidingListHighlight,
  Tag,
  Tooltip,
  UiIcon,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  artifactAuthorLabel,
  formatArtifactBytes,
  formatArtifactRelativeTime,
} from "../artifact-format.ts";
import type { ArtifactsTranslate } from "../locales.ts";
import { groupVersionHistory, isVersionInBurstGroup } from "./version-grouping.ts";
import css from "./VersionHistoryDrawer.module.css";

export interface VersionHistoryDrawerProps {
  readonly versions: readonly ArtifactVersionSummary[];
  readonly loading: boolean;
  readonly headVersion: number;
  readonly activeVersion: number;
  readonly restoringVersion: number | null;
  readonly surface?: "rail" | "sheet" | undefined;
  readonly onSelectVersion: (version: number) => void;
  readonly onCompareVersion: (fromVersion: number, toVersion: number) => void;
  readonly onRestoreVersion: (targetVersion: number) => void;
  readonly onClose: () => void;
  readonly t: ArtifactsTranslate;
}

export const VersionHistoryDrawer = memo(function VersionHistoryDrawer({
  versions,
  loading,
  headVersion,
  activeVersion,
  restoringVersion,
  surface = "rail",
  onSelectVersion,
  onCompareVersion,
  onRestoreVersion,
  onClose,
  t,
}: VersionHistoryDrawerProps): ReactNode {
  const groupedItems = useMemo(() => groupVersionHistory(versions), [versions]);
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});

  useEffect(() => {
    const groupsContainingActive = groupedItems.filter(
      (item) => item.kind === "burst" && isVersionInBurstGroup(item, activeVersion),
    );
    if (groupsContainingActive.length === 0) return;
    setExpandedGroups((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const group of groupsContainingActive) {
        if (!next[group.key]) {
          next[group.key] = true;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [activeVersion, groupedItems]);

  const toggleGroup = useCallback((groupKey: string, currentlyExpanded: boolean) => {
    setExpandedGroups((prev) => ({ ...prev, [groupKey]: !currentlyExpanded }));
  }, []);

  const renderVersionEntry = (
    entry: ArtifactVersionSummary,
    options?: {
      readonly nested?: boolean | undefined;
      readonly burstTotalCount?: number | undefined;
    },
  ): ReactNode => {
    const isHead = entry.version === headVersion;
    const isViewing = entry.version === activeVersion;
    const isRestoring = restoringVersion === entry.version;
    const canCompareWithPrev = isHead && entry.version > 1;
    const canCompareWithLatest = !isHead && entry.version < headVersion - 1;
    const hasActions = canCompareWithLatest || canCompareWithPrev || !isHead;

    return (
      <div
        className={clsx(css.item, options?.nested && css.nestedItem, isViewing && css.itemActive)}
        data-slide-item=""
        data-artifact-version-item={entry.version}
      >
        <div className={css.itemTop}>
          <button
            type="button"
            className={css.versionButton}
            aria-current={isViewing ? "true" : undefined}
            onClick={() => onSelectVersion(entry.version)}
          >
            <span>{t("version.label", { version: entry.version })}</span>
            {isHead && <Tag tone="info">{t("history.current")}</Tag>}
            {isViewing && !isHead && <Tag tone="neutral">{t("history.viewing")}</Tag>}
          </button>
          <span className={css.time}>{formatArtifactRelativeTime(entry.createdAt, t)}</span>
        </div>

        <div className={css.meta}>
          <Tag tone="outline">{artifactAuthorLabel(entry.authorKind, t)}</Tag>
          {options?.burstTotalCount !== undefined && (
            <Tag tone="neutral">
              {t("history.groupSummary", { count: options.burstTotalCount })}
            </Tag>
          )}
          {entry.restoredFromVersion !== null && (
            <Tag tone="warning">
              {t("history.restoredFrom", { version: entry.restoredFromVersion })}
            </Tag>
          )}
          <span>{formatArtifactBytes(entry.totalBytes)}</span>
        </div>

        {entry.note !== null && entry.note.trim().length > 0 && (
          <p className={css.note}>{entry.note}</p>
        )}

        {hasActions && (
          <div className={css.actions}>
            {canCompareWithLatest ? (
              <Button
                variant="ghost"
                size="sm"
                icon={<UiIcon icon={GitCompareIcon} size={13} />}
                onClick={() => onCompareVersion(entry.version, headVersion)}
              >
                {t("diff.compareLabel", { from: entry.version, to: headVersion })}
              </Button>
            ) : canCompareWithPrev ? (
              <Button
                variant="ghost"
                size="sm"
                icon={<UiIcon icon={GitCompareIcon} size={13} />}
                onClick={() => onCompareVersion(entry.version - 1, entry.version)}
              >
                {t("diff.compareLabel", { from: entry.version - 1, to: entry.version })}
              </Button>
            ) : null}

            {!isHead && (
              <Tooltip
                label={t("action.restoreAsNewTooltip", { version: entry.version })}
                side="top"
              >
                <Button
                  variant="outline"
                  size="sm"
                  disabled={restoringVersion !== null}
                  icon={<UiIcon icon={ArrowTurnBackwardIcon} size={13} />}
                  onClick={() => onRestoreVersion(entry.version)}
                >
                  {isRestoring ? t("action.saving") : t("action.restoreAsNew")}
                </Button>
              </Tooltip>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <aside
      className={clsx(css.drawer, surface === "sheet" && css.drawerSheet)}
      aria-label={t("history.title")}
      data-artifact-history={surface}
    >
      {surface === "rail" && (
        <div className={css.header}>
          <div className={css.titleRow}>
            <h3 className={css.title}>{t("history.title")}</h3>
            <span className={css.count}>{versions.length}</span>
          </div>
          <Button
            variant="ghost"
            size="sm"
            className={css.closeBtn}
            aria-label={t("action.close")}
            icon={<UiIcon icon={Cancel01Icon} size={14} />}
            onClick={onClose}
          />
        </div>
      )}

      {loading && versions.length === 0 ? (
        <div className={css.skeletonList}>
          <Skeleton height={44} />
          <Skeleton height={44} />
          <Skeleton height={44} />
        </div>
      ) : groupedItems.length === 0 ? (
        <p className={css.empty}>{t("history.empty")}</p>
      ) : (
        <SlidingListHighlight className={css.list} itemSelector="[data-slide-item]">
          <ul className={css.listInner} role="list">
            {groupedItems.map((item) => {
              if (item.kind === "single") {
                return <li key={item.key}>{renderVersionEntry(item.entry)}</li>;
              }

              const containsActive = isVersionInBurstGroup(item, activeVersion);
              const isExpanded = expandedGroups[item.key] ?? containsActive;

              return (
                <li
                  key={item.key}
                  className={css.burstGroup}
                  data-artifact-version-burst={item.key}
                >
                  {renderVersionEntry(item.head, { burstTotalCount: item.totalCount })}

                  <button
                    type="button"
                    className={css.burstToggle}
                    aria-expanded={isExpanded}
                    onClick={() => toggleGroup(item.key, isExpanded)}
                  >
                    <UiIcon icon={isExpanded ? ArrowUp01Icon : ArrowDown01Icon} size={12} />
                    <span>
                      {isExpanded
                        ? t("history.groupCollapse")
                        : t("history.groupExpand", { count: item.collapsedVersions.length })}
                    </span>
                  </button>

                  {isExpanded && (
                    <ul className={css.burstList} role="list">
                      {item.collapsedVersions.map((collapsed) => (
                        <li key={collapsed.version}>
                          {renderVersionEntry(collapsed, { nested: true })}
                        </li>
                      ))}
                    </ul>
                  )}
                </li>
              );
            })}
          </ul>
        </SlidingListHighlight>
      )}
    </aside>
  );
});
