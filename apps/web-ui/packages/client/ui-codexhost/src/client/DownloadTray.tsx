import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import {
  FileTypeIcon,
  IconCheckCircleFillRegular,
  IconChevronDownOutlineRegular,
  IconChevronUpOutlineRegular,
  IconCloseOutlineRegular,
  IconDownloadOutlineRegular,
  IconFolderOpenOutlineRegular,
  IconRefreshOutlineRegular,
  IconRightUpOutlineRegular,
  IconWarningOutlineRegular,
  StateDot,
  Tooltip,
  classifyFileType,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  formatBytes,
  formatSpeed,
  isActiveDownloadPhase,
  summarizeDownloadTray,
  type DownloadItem,
  type WorkspaceDownloadManager,
} from "./workspace-downloads.ts";
import css from "./DownloadTray.module.css";

export const WEB_AUTO_HIDE_MS = 4500;
export const DESKTOP_AUTO_HIDE_MS = 6000;
export const MOBILE_AUTO_HIDE_MS = 15000;

export function resolveDownloadTrayAutoHideMs(state: {
  readonly isDesktopShell: boolean;
  readonly isMobileClient: boolean;
}): number {
  if (state.isMobileClient) return MOBILE_AUTO_HIDE_MS;
  return state.isDesktopShell ? DESKTOP_AUTO_HIDE_MS : WEB_AUTO_HIDE_MS;
}

export interface DownloadTrayFace {
  readonly downloads: WorkspaceDownloadManager;
}

type TranslateFn = PropsLocale<"codexhostImport">["t"];

function revealTooltipLabel(t: TranslateFn): string {
  if (typeof document !== "undefined") {
    const platform = document.documentElement.getAttribute("data-platform");
    if (platform === "darwin") return t("file.download.revealFinder");
    if (document.documentElement.hasAttribute("data-windows-titlebar")) {
      return t("file.download.revealExplorer");
    }
  }
  if (typeof navigator !== "undefined") {
    if (/Mac|Darwin/iu.test(navigator.platform) || /Mac OS X/iu.test(navigator.userAgent)) {
      return t("file.download.revealFinder");
    }
    if (/Win/iu.test(navigator.platform) || /Windows/iu.test(navigator.userAgent)) {
      return t("file.download.revealExplorer");
    }
  }
  return t("file.download.revealFolder");
}

function formatEta(seconds: number, t: TranslateFn): string {
  if (seconds >= 60) {
    const minutes = Math.floor(seconds / 60);
    const rem = seconds % 60;
    return t("file.download.etaMinutes", {
      minutes: String(minutes),
      seconds: String(rem),
    });
  }
  return t("file.download.etaSeconds", { seconds: String(seconds) });
}

function errorSubtitle(item: DownloadItem, t: TranslateFn): string {
  switch (item.errorCode) {
    case "auth":
      return t("file.download.error.auth");
    case "forbidden":
      return t("file.download.error.forbidden");
    case "not_found":
      return t("file.download.error.notFound");
    case "rate_limited":
      return t("file.download.error.rateLimited");
    case "upgrade_required":
      return t("file.download.error.upgradeRequired");
    case "remote_unavailable":
      return t("file.download.error.remoteUnavailable");
    case "too_large":
      return item.errorDetail
        ? t("file.download.error.tooLarge", { limit: item.errorDetail })
        : t("file.download.error.tooLargeGeneric");
    case "http_error":
      return item.httpStatus !== undefined
        ? t("file.download.error.http", { status: String(item.httpStatus) })
        : t("file.download.failed");
    case "network":
      return t("file.download.error.network");
    case "native":
      return item.errorDetail?.trim() || t("file.download.failed");
    default:
      return item.errorDetail?.trim() || t("file.download.failed");
  }
}

export function itemSubtitle(item: DownloadItem, t: TranslateFn): string {
  switch (item.phase) {
    case "connecting":
      return item.isRemote ? t("file.download.connectingRemote") : t("file.download.connecting");
    case "downloading": {
      const parts: string[] = [];
      if (item.totalBytes !== null && item.totalBytes > 0) {
        parts.push(`${formatBytes(item.downloadedBytes)} / ${formatBytes(item.totalBytes)}`);
      } else if (item.downloadedBytes > 0) {
        parts.push(formatBytes(item.downloadedBytes));
      }
      if (item.speedBytesPerSec !== null && item.speedBytesPerSec > 0) {
        parts.push(formatSpeed(item.speedBytesPerSec));
      }
      if (item.etaSeconds !== null && item.etaSeconds > 0) {
        parts.push(formatEta(item.etaSeconds, t));
      }
      return parts.length > 0 ? parts.join(" · ") : t("file.download.downloading");
    }
    case "completed": {
      const sizeBytes = item.downloadedBytes > 0 ? item.downloadedBytes : (item.totalBytes ?? 0);
      if (item.transport === "desktop") {
        return sizeBytes > 0
          ? t("file.download.savedDesktopSize", { size: formatBytes(sizeBytes) })
          : t("file.download.savedDesktop");
      }
      if (item.transport === "mobile-shell") {
        if (item.destination === "share_sheet") {
          return sizeBytes > 0
            ? t("file.download.savedIosShareSize", { size: formatBytes(sizeBytes) })
            : t("file.download.savedIosShare");
        }
        return sizeBytes > 0
          ? t("file.download.savedAndroidSize", { size: formatBytes(sizeBytes) })
          : t("file.download.savedAndroid");
      }
      if (item.transport === "ios-pwa" || item.mobilePlatform === "ios") {
        if (item.destination === "share_sheet") {
          return sizeBytes > 0
            ? t("file.download.completedIosShareSize", { size: formatBytes(sizeBytes) })
            : t("file.download.completedIosShare");
        }
        return sizeBytes > 0
          ? t("file.download.completedIosSize", { size: formatBytes(sizeBytes) })
          : t("file.download.completedIos");
      }
      if (item.mobilePlatform === "android") {
        return sizeBytes > 0
          ? t("file.download.completedAndroidSize", { size: formatBytes(sizeBytes) })
          : t("file.download.completedAndroid");
      }
      return sizeBytes > 0
        ? t("file.download.completedSize", { size: formatBytes(sizeBytes) })
        : t("file.download.completed");
    }
    case "handed_off":
      if (item.transport === "ios-pwa" || item.mobilePlatform === "ios") {
        return t("file.download.handedOffIos");
      }
      if (item.mobilePlatform === "android") {
        return t("file.download.handedOffAndroid");
      }
      return t("file.download.handedOff");
    case "ready_action":
      if (item.iosReady?.kind === "share") {
        return t("file.download.readyShare");
      }
      if (item.iosReady?.kind === "download" || item.iosReady?.kind === "open") {
        return t("file.download.readyDownload");
      }
      return t("file.download.ready", { name: item.fileName });
    case "cancelled":
      return t("file.download.cancelled");
    case "failed":
      return errorSubtitle(item, t);
  }
}

function itemPercent(item: DownloadItem): number | null {
  if (item.totalBytes === null || item.totalBytes <= 0) return null;
  return Math.max(0, Math.min(100, Math.round((item.downloadedBytes / item.totalBytes) * 100)));
}

/** Floating bottom-right download progress & speed tray mounted in `shell.overlay`. */
export function DownloadTray({
  downloads,
  t,
}: DownloadTrayFace & PropsLocale<"codexhostImport">): ReactNode {
  const state = useSyncExternalStore(downloads.subscribe, downloads.getSnapshot);
  const [paused, setPaused] = useState(false);
  const hoveredRef = useRef(false);
  const focusedRef = useRef(false);
  const trayRef = useRef<HTMLElement | null>(null);

  const summary = summarizeDownloadTray(state.items);

  const canAutoHide =
    state.items.length > 0 &&
    summary.activeCount === 0 &&
    summary.failedCount === 0 &&
    summary.readyCount === 0;

  const latestFinishedAt = state.items.reduce(
    (max, item) => Math.max(max, item.finishedAt ?? 0),
    0,
  );

  useEffect(() => {
    if (!canAutoHide || paused) return;
    const delay = resolveDownloadTrayAutoHideMs(state);
    const timer = window.setTimeout(() => {
      downloads.clearFinished();
    }, delay);
    return () => window.clearTimeout(timer);
  }, [
    canAutoHide,
    paused,
    state.isDesktopShell,
    state.isMobileClient,
    latestFinishedAt,
    state.items.length,
    downloads,
  ]);

  if (state.items.length === 0) return null;

  let headerTitle: string;
  switch (summary.kind) {
    case "active":
      if (summary.activeCount === 1) {
        headerTitle =
          summary.totalSpeedBytesPerSec > 0
            ? t("file.download.trayActiveOneSpeed", {
                speed: formatSpeed(summary.totalSpeedBytesPerSec),
              })
            : t("file.download.trayActiveOne");
      } else {
        headerTitle =
          summary.totalSpeedBytesPerSec > 0
            ? t("file.download.trayActiveManySpeed", {
                count: String(summary.activeCount),
                speed: formatSpeed(summary.totalSpeedBytesPerSec),
              })
            : t("file.download.trayActiveMany", { count: String(summary.activeCount) });
      }
      break;
    case "failed":
      headerTitle = t("file.download.trayFailed");
      break;
    case "ready_action":
      headerTitle =
        summary.readyCount > 1
          ? t("file.download.trayReadyMany", { count: String(summary.readyCount) })
          : t("file.download.trayReady");
      break;
    case "completed":
      headerTitle =
        summary.completedCount > 1
          ? t("file.download.trayCompletedMany", { count: String(summary.completedCount) })
          : t("file.download.trayCompleted");
      break;
    case "cancelled":
      headerTitle =
        summary.cancelledCount > 1
          ? t("file.download.trayCancelledMany", { count: String(summary.cancelledCount) })
          : t("file.download.trayCancelled");
      break;
  }

  const collapsedLead =
    summary.kind === "active" ? (
      <StateDot state="running" />
    ) : (
      <span
        className={
          summary.kind === "failed"
            ? `${css.statusDot} ${css.statusDotError}`
            : summary.kind === "ready_action"
              ? `${css.statusDot} ${css.statusDotReady}`
              : summary.kind === "completed"
                ? `${css.statusDot} ${css.statusDotDone}`
                : `${css.statusDot} ${css.statusDotNeutral}`
        }
        aria-hidden="true"
      />
    );

  const countLabel =
    state.items.length > 1
      ? `${String(summary.completedCount)}/${String(state.items.length)}`
      : null;

  const updatePaused = () => {
    setPaused(hoveredRef.current || focusedRef.current);
  };

  const revealLabel = revealTooltipLabel(t);

  const content: ReactNode = state.collapsed ? (
    <aside
      ref={trayRef}
      className={css.trayAnchor}
      aria-label={t("file.download.trayLabel")}
      data-download-tray="collapsed"
      data-download-tray-state={summary.kind}
      onMouseEnter={() => {
        hoveredRef.current = true;
        updatePaused();
      }}
      onMouseLeave={() => {
        hoveredRef.current = false;
        updatePaused();
      }}
      onFocusCapture={() => {
        focusedRef.current = true;
        updatePaused();
      }}
      onBlurCapture={(event) => {
        if (!trayRef.current?.contains(event.relatedTarget as Node | null)) {
          focusedRef.current = false;
          updatePaused();
        }
      }}
    >
      <button
        type="button"
        className={css.collapsedPill}
        aria-label={t("file.download.trayExpand")}
        onClick={() => downloads.setCollapsed(false)}
      >
        {collapsedLead}
        <span className={css.collapsedText}>{headerTitle}</span>
        {countLabel !== null && <span className={css.headerCount}>{countLabel}</span>}
        <IconChevronUpOutlineRegular size={14} className={css.collapsedChevron} />
      </button>
    </aside>
  ) : (
    <aside
      ref={trayRef}
      className={css.trayAnchor}
      aria-label={t("file.download.trayLabel")}
      data-download-tray="expanded"
      data-download-tray-state={summary.kind}
      onMouseEnter={() => {
        hoveredRef.current = true;
        updatePaused();
      }}
      onMouseLeave={() => {
        hoveredRef.current = false;
        updatePaused();
      }}
      onFocusCapture={() => {
        focusedRef.current = true;
        updatePaused();
      }}
      onBlurCapture={(event) => {
        if (!trayRef.current?.contains(event.relatedTarget as Node | null)) {
          focusedRef.current = false;
          updatePaused();
        }
      }}
    >
      <div className={css.card} role="region" aria-live="polite">
        <div className={css.header}>
          <div className={css.headerLead}>
            {summary.kind === "active" ? (
              <StateDot state="running" />
            ) : summary.kind === "failed" ? (
              <IconWarningOutlineRegular size={14} className={css.headerIconError} />
            ) : summary.kind === "ready_action" ? (
              <span className={`${css.statusDot} ${css.statusDotReady}`} aria-hidden="true" />
            ) : summary.kind === "completed" ? (
              <IconCheckCircleFillRegular size={14} className={css.headerIconDone} />
            ) : (
              <span className={`${css.statusDot} ${css.statusDotNeutral}`} aria-hidden="true" />
            )}
            <span className={css.headerTitle}>{headerTitle}</span>
            {countLabel !== null && <span className={css.headerCount}>{countLabel}</span>}
          </div>
          <div className={css.headerActions}>
            <Tooltip label={t("file.download.trayCollapse")} side="top" delayMs={400}>
              <button
                type="button"
                className={css.iconBtn}
                aria-label={t("file.download.trayCollapse")}
                onClick={() => downloads.setCollapsed(true)}
              >
                <IconChevronDownOutlineRegular size={14} />
              </button>
            </Tooltip>
            {summary.activeCount === 0 && (
              <Tooltip label={t("file.download.trayClose")} side="top" delayMs={400}>
                <button
                  type="button"
                  className={css.iconBtn}
                  aria-label={t("file.download.trayClose")}
                  onClick={() => {
                    for (const item of state.items) {
                      downloads.dismiss(item.id);
                    }
                  }}
                >
                  <IconCloseOutlineRegular size={14} />
                </button>
              </Tooltip>
            )}
          </div>
        </div>

        <ul className={css.list}>
          {state.items.map((item) => {
            const active = isActiveDownloadPhase(item.phase);
            const pct = itemPercent(item);
            const indeterminate =
              item.phase === "connecting" || (item.phase === "downloading" && pct === null);
            const highlighted =
              state.highlightedId === item.id &&
              item.highlightSeq > 0 &&
              item.highlightSeq === state.highlightSeq;

            return (
              <li
                key={item.id}
                className={css.row}
                data-download-item-phase={item.phase}
                data-highlighted={highlighted ? String(item.highlightSeq) : undefined}
              >
                <div
                  className={
                    item.phase === "failed"
                      ? `${css.fileIconWrap} ${css.fileIconError}`
                      : css.fileIconWrap
                  }
                  aria-hidden="true"
                >
                  <FileTypeIcon kind={classifyFileType(item.fileName)} size={18} />
                </div>

                <div className={css.rowBody}>
                  <div className={css.rowTop}>
                    <span className={css.fileName} title={item.filePath}>
                      {item.fileName}
                    </span>
                    {active && pct !== null && <span className={css.percent}>{pct}%</span>}
                  </div>

                  <div
                    className={
                      item.phase === "failed" ? `${css.metaLine} ${css.metaError}` : css.metaLine
                    }
                    title={itemSubtitle(item, t)}
                  >
                    {itemSubtitle(item, t)}
                  </div>

                  {active && (
                    <div
                      className={css.progressTrack}
                      role="progressbar"
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={pct ?? undefined}
                    >
                      <div
                        className={
                          indeterminate
                            ? `${css.progressFill} ${css.progressIndeterminate}`
                            : css.progressFill
                        }
                        style={indeterminate ? undefined : { width: `${pct}%` }}
                      />
                    </div>
                  )}

                  {item.phase === "completed" &&
                    item.transport === "mobile-shell" &&
                    item.canOpen === true && (
                      <div className={css.iosActionRow}>
                        <button
                          type="button"
                          className={css.iosActionBtn}
                          data-download-open-action={item.destination ?? "downloads"}
                          onClick={() => void downloads.open(item.id)}
                        >
                          {item.destination === "share_sheet" ? (
                            <IconDownloadOutlineRegular size={13} className={css.actionBtnIcon} />
                          ) : (
                            <IconRightUpOutlineRegular size={13} className={css.actionBtnIcon} />
                          )}
                          <span>
                            {item.destination === "share_sheet"
                              ? t("file.download.saveAction")
                              : t("file.download.openFileAction")}
                          </span>
                        </button>
                      </div>
                    )}

                  {item.phase === "ready_action" && item.iosReady && (
                    <div className={css.iosActionRow}>
                      {item.iosReady.kind === "share" ? (
                        <button
                          type="button"
                          className={css.iosActionBtn}
                          data-download-ready-action="share"
                          onClick={() => void downloads.triggerIosReadyAction(item.id)}
                        >
                          <IconDownloadOutlineRegular size={13} className={css.actionBtnIcon} />
                          <span>{t("file.download.saveAction")}</span>
                        </button>
                      ) : item.iosReady.kind === "download" ? (
                        <a
                          href={item.iosReady.url}
                          download={item.iosReady.name}
                          rel="noopener"
                          className={css.iosActionBtn}
                          data-download-ready-action="download"
                          onClick={() => void downloads.triggerIosReadyAction(item.id)}
                        >
                          <IconDownloadOutlineRegular size={13} className={css.actionBtnIcon} />
                          <span>{t("file.download.saveFileAction")}</span>
                        </a>
                      ) : (
                        <a
                          href={item.iosReady.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className={css.iosActionBtn}
                          data-download-ready-action="open"
                          onClick={() => void downloads.triggerIosReadyAction(item.id)}
                        >
                          <IconRightUpOutlineRegular size={13} className={css.actionBtnIcon} />
                          <span>{t("file.download.openAction")}</span>
                        </a>
                      )}
                    </div>
                  )}
                </div>

                <div className={css.rowActions}>
                  {active && (
                    <Tooltip label={t("file.download.cancel")} side="top" delayMs={400}>
                      <button
                        type="button"
                        className={css.iconBtn}
                        aria-label={t("file.download.cancel")}
                        onClick={() => downloads.cancel(item.id)}
                      >
                        <IconCloseOutlineRegular size={14} />
                      </button>
                    </Tooltip>
                  )}

                  {item.phase === "completed" && item.canReveal && (
                    <Tooltip label={revealLabel} side="top" delayMs={400}>
                      <button
                        type="button"
                        className={css.iconBtn}
                        aria-label={revealLabel}
                        onClick={() => void downloads.reveal(item.id)}
                      >
                        <IconFolderOpenOutlineRegular size={14} />
                      </button>
                    </Tooltip>
                  )}

                  {(item.phase === "failed" || item.phase === "cancelled") &&
                    ((item.sessionId.length > 0 && item.filePath.length > 0) ||
                      Boolean(item.sourceUrl)) && (
                      <Tooltip label={t("file.download.retry")} side="top" delayMs={400}>
                        <button
                          type="button"
                          className={css.iconBtn}
                          aria-label={t("file.download.retry")}
                          onClick={() => downloads.retry(item.id)}
                        >
                          <IconRefreshOutlineRegular size={14} />
                        </button>
                      </Tooltip>
                    )}

                  {!active && (
                    <Tooltip label={t("file.download.dismiss")} side="top" delayMs={400}>
                      <button
                        type="button"
                        className={css.iconBtn}
                        aria-label={t("file.download.dismiss")}
                        onClick={() => downloads.dismiss(item.id)}
                      >
                        <IconCloseOutlineRegular size={14} />
                      </button>
                    </Tooltip>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      </div>
    </aside>
  );

  // Portal to `document.body` so `z-index: 1120` escapes `shell.overlay`'s lower stacking context
  // and stays visible above mobile full-screen sidebars, modals, and image lightboxes.
  return typeof document === "undefined" ? content : createPortal(content, document.body);
}
