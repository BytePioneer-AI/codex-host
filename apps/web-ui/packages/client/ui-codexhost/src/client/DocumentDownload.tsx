import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import {
  IconCheckOutlineRegular,
  IconCloseOutlineRegular,
  IconDownloadOutlineRegular,
  StateDot,
  Tooltip,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { isActiveDownloadPhase, type DownloadItem } from "./workspace-download-model.ts";
import { formatSpeed, workspaceDownloadKey } from "./workspace-download-stream.ts";
import type { WorkspaceDownloadManager } from "./workspace-downloads.ts";
import css from "./DocumentDownload.module.css";

const DONE_FLASH_MS = 1800;
const RING_RADIUS = 6.2;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

export interface DocumentDownloadFace {
  readonly downloads: WorkspaceDownloadManager;
}

export interface DocumentDownloadActionFace {
  readonly downloads: WorkspaceDownloadManager;
}

export function useFileDownloadState(
  downloads: WorkspaceDownloadManager,
  sessionId: string,
  filePath: string,
): { readonly item: DownloadItem | undefined; readonly recentlyDone: boolean } {
  const key = workspaceDownloadKey(sessionId, filePath);
  const item = useSyncExternalStore(downloads.subscribe, () => {
    const items = downloads.getSnapshot().items.filter((entry) => entry.key === key);
    return items.find((entry) => isActiveDownloadPhase(entry.phase)) ?? items[0];
  });
  const [recentlyDone, setRecentlyDone] = useState(false);

  const isCompleted = item?.phase === "completed";
  const finishedAt = item?.finishedAt;
  const itemId = item?.id;

  useEffect(() => {
    if (!isCompleted || finishedAt === undefined || itemId === undefined) {
      setRecentlyDone(false);
      return;
    }
    const elapsed = Date.now() - finishedAt;
    const remaining = DONE_FLASH_MS - elapsed;
    if (remaining <= 0) {
      setRecentlyDone(false);
      return;
    }
    setRecentlyDone(true);
    const timer = window.setTimeout(() => setRecentlyDone(false), remaining);
    return () => window.clearTimeout(timer);
  }, [isCompleted, finishedAt, itemId]);

  return { item, recentlyDone };
}

function progressPercent(item: DownloadItem): number | null {
  if (item.totalBytes === null || item.totalBytes <= 0) return null;
  return Math.max(0, Math.min(100, Math.round((item.downloadedBytes / item.totalBytes) * 100)));
}

function ProgressRing({ percent }: { readonly percent: number | null }): ReactNode {
  if (percent === null) {
    return <StateDot state="ongoing" size={16} inheritColor />;
  }
  const offset = RING_CIRCUMFERENCE * (1 - percent / 100);
  return (
    <svg className={css.ring} viewBox="0 0 16 16" aria-hidden="true">
      <circle className={css.ringTrack} cx="8" cy="8" r={RING_RADIUS} />
      <circle
        className={css.ringArc}
        cx="8"
        cy="8"
        r={RING_RADIUS}
        strokeDasharray={RING_CIRCUMFERENCE}
        strokeDashoffset={offset}
      />
    </svg>
  );
}

/** Downloads the original bytes with live progress. */
export function DocumentDownload({
  filePath,
  sessionId,
  sizeBytes,
  downloads,
  t,
}: PropsRuntime<"sidebar.right.tab.document.actions"> &
  PropsLocale<"codexhostImport"> &
  DocumentDownloadFace): ReactNode {
  const { item, recentlyDone } = useFileDownloadState(downloads, sessionId, filePath);
  const active = item !== undefined && isActiveDownloadPhase(item.phase);
  const pct = item ? progressPercent(item) : null;

  let tooltipLabel = t("file.download");
  if (active && item) {
    if (item.phase === "connecting") {
      tooltipLabel = item.isRemote
        ? t("file.download.connectingRemote")
        : t("file.download.connecting");
    } else if (pct !== null && item.speedBytesPerSec !== null && item.speedBytesPerSec > 0) {
      tooltipLabel = t("file.download.downloadingPctSpeed", {
        percent: String(pct),
        speed: formatSpeed(item.speedBytesPerSec),
      });
    } else if (pct !== null) {
      tooltipLabel = t("file.download.downloadingPct", { percent: String(pct) });
    } else if (item.speedBytesPerSec !== null && item.speedBytesPerSec > 0) {
      tooltipLabel = t("file.download.downloadingSpeed", {
        speed: formatSpeed(item.speedBytesPerSec),
      });
    } else {
      tooltipLabel = t("file.download.downloading");
    }
  } else if (recentlyDone) {
    tooltipLabel = t("file.download.done");
  }

  return (
    <>
      <Tooltip label={tooltipLabel} side="bottom" delayMs={500}>
        <button
          type="button"
          className={
            recentlyDone
              ? `${css.tool} ${css.toolDone}`
              : active
                ? `${css.tool} ${css.toolActive}`
                : css.tool
          }
          aria-label={tooltipLabel}
          aria-busy={active || undefined}
          data-download-button
          data-download-state={active ? item?.phase : recentlyDone ? "done" : "idle"}
          onClick={() => {
            if (active && item) {
              downloads.focusItem(item.id);
              return;
            }
            downloads.start({
              sessionId,
              filePath,
              ...(sizeBytes !== undefined ? { sizeBytes } : {}),
            });
          }}
        >
          {active ? (
            <ProgressRing percent={item?.phase === "connecting" ? null : pct} />
          ) : recentlyDone ? (
            <IconCheckOutlineRegular />
          ) : (
            <IconDownloadOutlineRegular />
          )}
        </button>
      </Tooltip>
    </>
  );
}

/** Primary download CTA shown inside the unpreviewable document empty state. */
export function DocumentDownloadAction({
  filePath,
  sessionId,
  sizeBytes,
  downloads,
  t,
}: PropsRuntime<"sidebar.right.tab.document.unpreviewable"> &
  PropsLocale<"codexhostImport"> &
  DocumentDownloadActionFace): ReactNode {
  const { item, recentlyDone } = useFileDownloadState(downloads, sessionId, filePath);
  const active = item !== undefined && isActiveDownloadPhase(item.phase);
  const pct = item ? progressPercent(item) : null;

  let ctaText = t("file.download.cta");
  if (active && item) {
    if (item.phase === "connecting") {
      ctaText = item.isRemote ? t("file.download.connectingRemote") : t("file.download.connecting");
    } else if (pct !== null && item.speedBytesPerSec !== null && item.speedBytesPerSec > 0) {
      ctaText = `${pct}% · ${formatSpeed(item.speedBytesPerSec)}`;
    } else if (pct !== null) {
      ctaText = `${pct}%`;
    } else if (item.speedBytesPerSec !== null && item.speedBytesPerSec > 0) {
      ctaText = formatSpeed(item.speedBytesPerSec);
    } else {
      ctaText = t("file.download.downloading");
    }
  } else if (recentlyDone) {
    ctaText = t("file.download.done");
  }

  return (
    <div className={css.ctaGroup}>
      <button
        type="button"
        className={recentlyDone ? `${css.primaryCta} ${css.primaryCtaDone}` : css.primaryCta}
        aria-busy={active || undefined}
        data-download-cta
        data-download-state={active ? item?.phase : recentlyDone ? "done" : "idle"}
        onClick={() => {
          if (active && item) {
            downloads.focusItem(item.id);
            return;
          }
          downloads.start({
            sessionId,
            filePath,
            ...(sizeBytes !== undefined ? { sizeBytes } : {}),
          });
        }}
      >
        {active ? (
          <ProgressRing percent={item?.phase === "connecting" ? null : pct} />
        ) : recentlyDone ? (
          <IconCheckOutlineRegular />
        ) : (
          <IconDownloadOutlineRegular />
        )}
        <span className={css.ctaLabel}>{ctaText}</span>
        {active && pct !== null && (
          <span
            className={css.ctaProgressBar}
            style={{ transform: `scaleX(${pct / 100})` }}
            aria-hidden="true"
          />
        )}
      </button>
      {active && item && (
        <Tooltip label={t("file.download.cancel")} side="bottom" delayMs={400}>
          <button
            type="button"
            className={css.ctaCancel}
            aria-label={t("file.download.cancel")}
            onClick={() => downloads.cancel(item.id)}
          >
            <IconCloseOutlineRegular />
          </button>
        </Tooltip>
      )}
    </div>
  );
}
