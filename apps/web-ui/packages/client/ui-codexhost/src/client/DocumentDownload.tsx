import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import {
  IconCheckOutlineRegular,
  IconCloseOutlineRegular,
  IconDownloadOutlineRegular,
  IconFolderOpenOutlineRegular,
  Toast,
  Tooltip,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  formatSpeed,
  isActiveDownloadPhase,
  workspaceDownloadKey,
  type DownloadItem,
  type WorkspaceDownloadManager,
} from "./workspace-downloads.ts";
import css from "./DocumentDownload.module.css";

const DONE_FLASH_MS = 1800;
const RING_RADIUS = 6.2;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

export interface DocumentDownloadFace {
  readonly downloads: WorkspaceDownloadManager;
  readonly revealFolder: (
    sessionId: string,
    path: string,
  ) => Promise<
    { readonly ok: true } | { readonly ok: false; readonly error: { readonly message: string } }
  >;
}

export interface DocumentDownloadActionFace {
  readonly downloads: WorkspaceDownloadManager;
}

function useFileDownloadState(
  downloads: WorkspaceDownloadManager,
  sessionId: string,
  filePath: string,
): { readonly item: DownloadItem | undefined; readonly recentlyDone: boolean } {
  const key = workspaceDownloadKey(sessionId, filePath);
  const item = useSyncExternalStore(downloads.subscribe, () =>
    downloads.getSnapshot().items.find((entry) => entry.key === key),
  );
  const [recentlyDone, setRecentlyDone] = useState(false);

  const isSuccess = item?.phase === "completed" || item?.phase === "handed_off";
  const finishedAt = item?.finishedAt;
  const itemId = item?.id;

  useEffect(() => {
    if (!isSuccess || finishedAt === undefined || itemId === undefined) {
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
  }, [isSuccess, finishedAt, itemId]);

  return { item, recentlyDone };
}

function progressPercent(item: DownloadItem): number | null {
  if (item.totalBytes === null || item.totalBytes <= 0) return null;
  return Math.max(0, Math.min(100, Math.round((item.downloadedBytes / item.totalBytes) * 100)));
}

function ProgressRing({ percent }: { readonly percent: number | null }): ReactNode {
  const indeterminate = percent === null;
  const offset = indeterminate
    ? RING_CIRCUMFERENCE * 0.72
    : RING_CIRCUMFERENCE * (1 - percent / 100);
  return (
    <svg
      className={indeterminate ? `${css.ring} ${css.ringSpin}` : css.ring}
      viewBox="0 0 16 16"
      aria-hidden="true"
    >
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

/** Reveals the file's containing folder locally and downloads the original bytes with live progress. */
export function DocumentDownload({
  filePath,
  sessionId,
  absolutePath,
  sizeBytes,
  downloads,
  revealFolder,
  t,
}: PropsRuntime<"sidebar.right.tab.document.actions"> &
  PropsLocale<"codexhostImport"> &
  DocumentDownloadFace): ReactNode {
  const [opening, setOpening] = useState(false);
  const [toast, setToast] = useState<{ seq: number; text: string } | null>(null);
  const showToast = (text: string) => {
    setToast((prev) => ({ seq: (prev?.seq ?? 0) + 1, text }));
  };
  const openFolderFailedLabel = t("file.openFolder.failed");
  const showError = (message?: string) => {
    showToast(message ? `${openFolderFailedLabel} ${message}` : openFolderFailedLabel);
  };

  const { item, recentlyDone } = useFileDownloadState(downloads, sessionId, filePath);
  const active = item !== undefined && isActiveDownloadPhase(item.phase);
  const pct = item ? progressPercent(item) : null;
  const isRemoteSession =
    sessionId.startsWith("web-remote:") || sessionId.startsWith("remote-control:");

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
      {absolutePath !== undefined && !isRemoteSession && (
        <Tooltip label={t("file.openFolder")} side="bottom" delayMs={500}>
          <button
            type="button"
            className={css.tool}
            aria-label={t("file.openFolder")}
            disabled={opening}
            onClick={() => {
              setOpening(true);
              void (async () => {
                try {
                  const result = await revealFolder(sessionId, absolutePath);
                  if (!result.ok) showError(result.error.message);
                } catch (error) {
                  showError(error instanceof Error ? error.message : undefined);
                } finally {
                  setOpening(false);
                }
              })();
            }}
          >
            <IconFolderOpenOutlineRegular />
          </button>
        </Tooltip>
      )}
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
      {toast && <Toast key={toast.seq} text={toast.text} onDone={() => setToast(null)} />}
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
