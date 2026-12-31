/** Local offline voice model status, download and cleanup controls. */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { VoiceLocalModelStatus } from "@codexhost/shared-contracts";
import { Button, settingsControlStyles } from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-ui-settings/client";
import { voiceApi } from "./api.ts";
import css from "./VoiceSettingsRow.module.css";

type Locale = PropsLocale<"codexhostImport">;
const POLL_STATES = new Set<VoiceLocalModelStatus["state"]>([
  "downloading",
  "cancelling",
  "removing",
]);

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function VoiceLocalModelPanel({
  t,
  onReadyChange,
}: Locale & { readonly onReadyChange?: () => void }): ReactNode {
  const [status, setStatus] = useState<VoiceLocalModelStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const readyRef = useRef<boolean | null>(null);
  const onReadyChangeRef = useRef(onReadyChange);

  useEffect(() => {
    onReadyChangeRef.current = onReadyChange;
  }, [onReadyChange]);

  const applyStatus = useCallback((next: VoiceLocalModelStatus) => {
    setStatus(next);
    if (readyRef.current !== null && readyRef.current !== next.ready) {
      onReadyChangeRef.current?.();
    }
    readyRef.current = next.ready;
  }, []);

  const load = useCallback(async () => {
    try {
      const next = await voiceApi.localModel.status();
      applyStatus(next);
      setError(null);
      return next;
    } catch {
      setError(t("voiceSettings.local.loadFailed"));
      return null;
    }
  }, [applyStatus, t]);

  useEffect(() => {
    let active = true;
    void voiceApi.localModel.status().then(
      (next) => {
        if (active) {
          applyStatus(next);
          setError(null);
        }
      },
      () => {
        if (active) setError(t("voiceSettings.local.loadFailed"));
      },
    );
    return () => {
      active = false;
    };
  }, [applyStatus, t]);

  useEffect(() => {
    if (!status || !POLL_STATES.has(status.state)) return;
    const timer = window.setInterval(() => {
      void load();
    }, 500);
    return () => window.clearInterval(timer);
  }, [load, status]);

  const act = (operation: () => Promise<VoiceLocalModelStatus>): void => {
    setBusy(true);
    setError(null);
    void operation()
      .then((next) => {
        applyStatus(next);
        setError(null);
      })
      .catch(() => setError(t("voiceSettings.local.actionFailed")))
      .finally(() => setBusy(false));
  };

  const state = status?.state ?? "not-downloaded";
  const ready = status?.ready === true;
  const unsupported = status?.errorCode === "unsupported-platform";
  const downloading = state === "downloading" || state === "cancelling";
  const progress =
    status && status.totalBytes > 0
      ? Math.min(100, Math.max(0, Math.floor((status.downloadedBytes / status.totalBytes) * 100)))
      : 0;

  let stateText = t("voiceSettings.local.state.notDownloaded");
  if (state === "downloading") stateText = t("voiceSettings.local.state.downloading");
  else if (state === "cancelling") stateText = t("voiceSettings.local.state.cancelling");
  else if (state === "cancelled") stateText = t("voiceSettings.local.state.cancelled");
  else if (state === "ready") stateText = t("voiceSettings.local.state.ready");
  else if (state === "error") stateText = t("voiceSettings.local.state.error");
  else if (state === "removing") stateText = t("voiceSettings.local.state.removing");

  return (
    <div className={css.localPanel} data-voice-local-panel data-state={state}>
      <div className={css.localPanelHead}>
        <div>
          <div className={css.localModelName}>
            {status?.name ?? t("voiceSettings.local.modelName")}
          </div>
          <div className={css.modeNote}>{t("voiceSettings.local.description")}</div>
        </div>
        <span className={css.localState}>{stateText}</span>
      </div>
      <div className={css.localMeta}>
        {status
          ? t("voiceSettings.local.size", {
              size: formatMb(status.approxSizeBytes),
              downloaded: formatMb(status.downloadedBytes),
              total: formatMb(status.totalBytes),
            })
          : t("voiceSettings.local.modelName")}
      </div>
      {downloading && (
        <div
          className={css.localProgress}
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={progress}
          aria-label={t("voiceSettings.local.progressLabel")}
        >
          <span style={{ transform: `scaleX(${progress / 100})` }} />
        </div>
      )}
      {unsupported ? (
        <div className={css.feedbackError} role="alert">
          {t("voiceSettings.local.unsupported")}
        </div>
      ) : state === "error" ? (
        <div className={css.feedbackError}>{t("voiceSettings.local.downloadFailed")}</div>
      ) : null}
      <div className={css.localActions}>
        {!ready && !downloading && !unsupported && state !== "removing" && (
          <Button
            type="button"
            variant="tinted"
            className={settingsControlStyles.tintedAction}
            disabled={busy}
            data-voice-local-download
            onClick={() => act(() => voiceApi.localModel.download())}
          >
            {t(
              state === "cancelled" || state === "error"
                ? "voiceSettings.local.retry"
                : "voiceSettings.local.download",
            )}
          </Button>
        )}
        {downloading && (
          <Button
            type="button"
            variant="outline"
            className={settingsControlStyles.button}
            disabled={busy || state === "cancelling"}
            data-voice-local-cancel
            onClick={() => act(() => voiceApi.localModel.cancel())}
          >
            {t("voiceSettings.local.cancel")}
          </Button>
        )}
        {(ready || state === "error" || state === "cancelled") && (
          <Button
            type="button"
            variant="outline"
            className={settingsControlStyles.button}
            disabled={busy || downloading || state === "removing"}
            data-voice-local-remove
            onClick={() => act(() => voiceApi.localModel.remove())}
          >
            {t("voiceSettings.local.remove")}
          </Button>
        )}
      </div>
      {error !== null && (
        <div className={css.feedbackError} role="alert">
          {error}
        </div>
      )}
    </div>
  );
}
