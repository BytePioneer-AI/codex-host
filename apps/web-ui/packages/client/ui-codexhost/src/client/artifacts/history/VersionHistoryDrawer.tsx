/** Reverse-chronological version history floating card (or sheet body on mobile). */
import { memo, type ReactNode } from "react";
import clsx from "clsx";
import { Cancel01Icon, GitCompareIcon, RotateLeft01Icon } from "@hugeicons/core-free-icons";
import type { ArtifactVersionSummary } from "@codexhost/shared-contracts/artifacts";
import {
  Button,
  Skeleton,
  SlidingListHighlight,
  Tag,
  UiIcon,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  artifactAuthorLabel,
  formatArtifactBytes,
  formatArtifactRelativeTime,
} from "../artifact-format.ts";
import type { ArtifactsTranslate } from "../locales.ts";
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
  const ordered = [...versions].sort((a, b) => b.version - a.version);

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
            <span className={css.count}>{ordered.length}</span>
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

      {loading && ordered.length === 0 ? (
        <div className={css.skeletonList}>
          <Skeleton height={44} />
          <Skeleton height={44} />
          <Skeleton height={44} />
        </div>
      ) : ordered.length === 0 ? (
        <p className={css.empty}>{t("history.empty")}</p>
      ) : (
        <SlidingListHighlight className={css.list} itemSelector="[data-slide-item]">
          <ul className={css.listInner} role="list">
            {ordered.map((entry) => {
              const isHead = entry.version === headVersion;
              const isViewing = entry.version === activeVersion;
              const isRestoring = restoringVersion === entry.version;
              const canCompareWithLatest = entry.version < headVersion;
              const canCompareWithPrev = entry.version > 1;

              return (
                <li
                  key={entry.version}
                  className={clsx(css.item, isViewing && css.itemActive)}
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
                    <span className={css.time}>
                      {formatArtifactRelativeTime(entry.createdAt, t)}
                    </span>
                  </div>

                  <div className={css.meta}>
                    <Tag tone="outline">{artifactAuthorLabel(entry.authorKind, t)}</Tag>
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
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={restoringVersion !== null}
                        icon={<UiIcon icon={RotateLeft01Icon} size={13} />}
                        onClick={() => onRestoreVersion(entry.version)}
                      >
                        {isRestoring ? t("action.saving") : t("action.restoreAsNew")}
                      </Button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </SlidingListHighlight>
      )}
    </aside>
  );
});
