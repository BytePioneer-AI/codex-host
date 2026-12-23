import { useRef, type CSSProperties, type Ref } from "react";
import { createPortal } from "react-dom";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import {
  IconCheckOutlineMedium,
  IconChevronRightOutlineRegular,
  IconRefreshOutlineRegular,
  MenuSurface,
  usePresenceExit,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type {
  CliUpdateErrorKind,
  CliUpdateRow,
  CliUpdateRunnerSnapshot,
} from "./cli-update-runner.ts";
import { RoleHarnessIcon } from "./roles/RoleHarnessIcon.tsx";
import css from "./CliUpdatesPopover.module.css";

const MEASURE_STYLE: CSSProperties = { visibility: "hidden", left: 0, top: 0 };
const POPOVER_EXIT_MS = 140;

type Translate = PropsLocale<"codexhostImport">["t"];

export interface CliUpdatesPopoverProps {
  readonly open: boolean;
  readonly popoverRef: Ref<HTMLDivElement>;
  readonly position: CSSProperties | null;
  readonly snapshot: CliUpdateRunnerSnapshot;
  readonly refreshing: boolean;
  readonly onRefresh: () => void;
  readonly onUpdateAll: () => void;
  readonly onRetryFailed: () => void;
  readonly onUpdateOne: (harnessId: string) => void;
  readonly onConfirmUpdate: (harnessId: string) => void;
  readonly onSkipConfirmation: (harnessId: string) => void;
  readonly onManageInSettings: () => void;
  readonly onIgnoreCurrent: () => void;
  readonly t: Translate;
}

function errorLabelForRow(row: CliUpdateRow, t: Translate): string {
  const kind: CliUpdateErrorKind = row.errorKind ?? "failed";
  switch (kind) {
    case "activeWork":
      return t("opsStrip.cliError.activeWork");
    case "desktopBundled":
      return t("opsStrip.cliError.desktopBundled");
    case "manualChannel":
      return t("opsStrip.cliError.manualChannel");
    case "notInstalled":
      return t("opsStrip.cliError.notInstalled");
    case "npmUnavailable":
      return t("opsStrip.cliError.npmUnavailable");
    case "unsupported":
      return t("opsStrip.cliError.unsupported");
    case "failed":
    default:
      return row.errorMessage ?? t("opsStrip.cliError.failed");
  }
}

function SpinnerIcon({ className }: { readonly className?: string }) {
  return (
    <svg className={className} viewBox="0 0 14 14" aria-hidden="true">
      <circle cx="7" cy="7" r="5" className={css.spinnerTrack} />
      <path d="M7 2a5 5 0 0 1 5 5" className={css.spinnerArc} />
    </svg>
  );
}

export function CliUpdatesPopover({
  open,
  popoverRef,
  position,
  snapshot,
  refreshing,
  onRefresh,
  onUpdateAll,
  onRetryFailed,
  onUpdateOne,
  onConfirmUpdate,
  onSkipConfirmation,
  onManageInSettings,
  onIgnoreCurrent,
  t,
}: CliUpdatesPopoverProps) {
  const shouldOpen = open && snapshot.rows.length > 0;
  const { mounted, leaving } = usePresenceExit(shouldOpen, POPOVER_EXIT_MS);
  const lastPositionRef = useRef<CSSProperties | null>(null);
  if (shouldOpen && position !== null) {
    lastPositionRef.current = position;
  }
  const effectivePosition = leaving ? (lastPositionRef.current ?? position) : position;

  if (!mounted || snapshot.rows.length === 0) return null;

  const { rows, updatingCount, failedCount, updatedCount, pendingCount, waveTotal, waveCompleted } =
    snapshot;

  const actionableIdleCount = rows.filter((row) => row.status === "idle").length;
  const allDone = updatingCount === 0 && pendingCount === 0 && updatedCount > 0;
  const retryOnlyMode = updatingCount === 0 && failedCount > 0 && actionableIdleCount === 0;
  const canUpdateAll = updatingCount === 0 && (actionableIdleCount > 0 || failedCount > 0);
  const progressPercent =
    waveTotal > 0 ? Math.max(10, Math.min(100, Math.round((waveCompleted / waveTotal) * 100))) : 0;
  const headerCount = allDone ? updatedCount : pendingCount + updatingCount;
  const canIgnore = updatingCount === 0 && pendingCount > 0;

  return createPortal(
    <MenuSurface
      ref={popoverRef}
      material="translucent"
      animateSide={effectivePosition !== null ? "top" : undefined}
      animateAlign="end"
      leaving={leaving}
      className={css.popover}
      data-cli-updates-popover=""
      role="dialog"
      aria-hidden={leaving || undefined}
      inert={leaving || undefined}
      aria-label={`${t("opsStrip.cliSectionTitle")} (${String(headerCount)})`}
      style={effectivePosition ?? MEASURE_STYLE}
    >
      <div className={css.header} data-updating={updatingCount > 0 || undefined}>
        <div className={css.headerTitleGroup}>
          <span className={css.title}>{t("opsStrip.cliSectionTitle")}</span>
          <span className={css.countBadge} data-done={allDone || undefined}>
            {headerCount}
          </span>
        </div>

        <div className={css.headerActions}>
          <button
            type="button"
            className={css.refreshButton}
            data-cli-updates-refresh=""
            data-spinning={refreshing || undefined}
            aria-label={t("opsStrip.cliRefresh")}
            title={t("opsStrip.cliRefresh")}
            disabled={refreshing || updatingCount > 0}
            onClick={onRefresh}
          >
            <IconRefreshOutlineRegular size={13} className={css.refreshIcon} />
          </button>

          {updatingCount > 0 ? (
            <button
              type="button"
              className={css.bulkButton}
              data-variant="updating"
              data-cli-updates-bulk=""
              disabled
            >
              <SpinnerIcon className={css.buttonSpinner} />
              <span>
                {t("opsStrip.cliUpdatingProgress", {
                  done: String(waveCompleted),
                  total: String(waveTotal),
                })}
              </span>
            </button>
          ) : retryOnlyMode ? (
            <button
              type="button"
              className={css.bulkButton}
              data-variant="retry"
              data-cli-updates-retry-all=""
              onClick={onRetryFailed}
            >
              {t("opsStrip.cliRetryFailed", { count: String(failedCount) })}
            </button>
          ) : allDone ? (
            <span className={css.allDoneBadge} data-cli-updates-all-done="">
              <IconCheckOutlineMedium size={12} />
              <span>{t("opsStrip.cliAllUpdated")}</span>
            </span>
          ) : (
            <button
              type="button"
              className={css.bulkButton}
              data-variant="primary"
              data-cli-updates-all=""
              disabled={!canUpdateAll}
              onClick={onUpdateAll}
            >
              {t("opsStrip.cliUpdateAll")}
            </button>
          )}
        </div>

        {updatingCount > 0 ? (
          <div className={css.progressTrack} aria-hidden="true">
            <div className={css.progressFill} style={{ width: `${String(progressPercent)}%` }} />
          </div>
        ) : null}
      </div>

      <ul className={css.list}>
        {rows.map((row) => {
          const errorSummary = row.status === "failed" ? errorLabelForRow(row, t) : null;
          const confirmSummary =
            row.status === "confirming"
              ? row.verifiedVersion
                ? t("opsStrip.cliConfirmUnverifiedRange", {
                    verified: row.verifiedVersion,
                    version: row.targetVersion ?? row.latestVersion,
                  })
                : t("opsStrip.cliConfirmUnverified", {
                    version: row.targetVersion ?? row.latestVersion,
                  })
              : null;

          return (
            <li
              key={row.harnessId}
              className={css.item}
              data-cli-update-row={row.harnessId}
              data-status={row.status}
            >
              <div className={css.itemInfo}>
                <div className={css.itemTitleRow}>
                  <span className={css.itemIcon}>
                    <RoleHarnessIcon harnessId={row.harnessId} size={14} />
                  </span>
                  <span className={css.itemName} title={row.harnessName}>
                    {row.harnessName}
                  </span>
                </div>

                {row.status === "failed" ? (
                  <div
                    className={css.itemSubline}
                    data-tone="error"
                    title={errorSummary ?? undefined}
                  >
                    {errorSummary}
                  </div>
                ) : row.status === "confirming" ? (
                  <div
                    className={css.itemSubline}
                    data-tone="warn"
                    title={confirmSummary ?? undefined}
                  >
                    {confirmSummary}
                  </div>
                ) : row.status === "updated" ? (
                  <div className={css.itemSubline} data-tone="success">
                    {t("opsStrip.cliUpdatedTo", {
                      version: row.toVersion ?? row.latestVersion,
                    })}
                  </div>
                ) : (
                  <div className={css.itemSubline} data-tone="version">
                    <span className={css.versionCurrent}>{row.currentVersion}</span>
                    <span className={css.versionArrow} aria-hidden="true">
                      →
                    </span>
                    <span className={css.versionLatest}>{row.latestVersion}</span>
                  </div>
                )}
              </div>

              <div className={css.itemAction}>
                {row.status === "idle" ? (
                  <button
                    type="button"
                    className={css.rowButton}
                    data-cli-update-one={row.harnessId}
                    onClick={() => onUpdateOne(row.harnessId)}
                  >
                    {t("opsStrip.cliUpdateOne")}
                  </button>
                ) : row.status === "updating" ? (
                  <span className={css.updatingStatus} role="status">
                    <SpinnerIcon className={css.rowSpinner} />
                    <span>{t("opsStrip.cliUpdating")}</span>
                  </span>
                ) : row.status === "updated" ? (
                  <span
                    className={css.updatedCheck}
                    role="status"
                    aria-label={t("opsStrip.cliUpdatedAria")}
                  >
                    <IconCheckOutlineMedium size={13} />
                  </span>
                ) : row.status === "confirming" ? (
                  <div className={css.confirmActions}>
                    <button
                      type="button"
                      className={css.rowButton}
                      data-variant="warn"
                      data-cli-update-confirm={row.harnessId}
                      onClick={() => onConfirmUpdate(row.harnessId)}
                    >
                      {t("opsStrip.cliConfirm")}
                    </button>
                    <button
                      type="button"
                      className={css.rowGhostButton}
                      data-cli-update-skip={row.harnessId}
                      onClick={() => onSkipConfirmation(row.harnessId)}
                    >
                      {t("opsStrip.cliSkip")}
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className={css.rowButton}
                    data-variant="retry"
                    data-cli-update-retry={row.harnessId}
                    onClick={() => onUpdateOne(row.harnessId)}
                  >
                    {t("opsStrip.cliRetry")}
                  </button>
                )}
              </div>
            </li>
          );
        })}
      </ul>

      <div className={css.footer}>
        <button
          type="button"
          className={css.footerLink}
          data-cli-updates-open=""
          onClick={onManageInSettings}
        >
          <span>{t("opsStrip.manageUpdates")}</span>
          <IconChevronRightOutlineRegular size={12} className={css.footerChevron} />
        </button>

        {canIgnore ? (
          <button
            type="button"
            className={css.footerMute}
            data-cli-updates-mute=""
            onClick={onIgnoreCurrent}
          >
            {t("opsStrip.cliMute")}
          </button>
        ) : null}
      </div>
    </MenuSurface>,
    document.body,
  );
}
