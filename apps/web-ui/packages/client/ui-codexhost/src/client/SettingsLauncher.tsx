import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ConnectionHandle } from "@deepseek-ai/dsh-client-connection/client";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-ui-settings/client";
import {
  IconCheckOutlineMedium,
  IconSettingsOutlineMedium,
  StateDot,
  Tooltip,
  useAnchoredPosition,
  useDismissOnOutsidePointer,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { checkHostUpdate } from "./api.ts";
import { CLI_INSTALLATION_CACHE_TTL_MS } from "./cli-installation-cache.ts";
import {
  fetchCliUpdates,
  resolveCliUpdatesPillState,
  sharedCliUpdateRunner,
  type CliUpdatesPillState,
} from "./cli-update-runner.ts";
import { CliUpdatesPopover } from "./CliUpdatesPopover.tsx";
import { preloadHostSettings } from "./host-settings-loader.ts";
import { dismissCliUpdateVersions, opsPreferencesStore } from "./ops-preferences-store.ts";
import { setSettingsOpen } from "./settings-open-store.ts";
import { SidebarAccountBar } from "./SidebarAccountBar.tsx";
import { setHostUpdateAvailable } from "./update-badge-store.ts";
import css from "./SettingsLauncher.module.css";

export interface SettingsLauncherFace {
  connection: Pick<ConnectionHandle, "state">;
  openSection: (id: string) => void;
  openAnnualReport?: () => void;
}

const UPDATE_REFRESH_INTERVAL_MS = 15 * 60_000;
const UPDATE_WAITING_REFRESH_INTERVAL_MS = 3_000;
const UPDATE_WAITING_CHANGED_EVENT = "codexhost:update-waiting-changed";
const UPDATE_RECONNECT_COOLDOWN_MS = 60_000;
const CLI_INITIAL_FETCH_DELAY_MS = 4_000;
const CLI_REFRESH_INTERVAL_MS = CLI_INSTALLATION_CACHE_TTL_MS;
const CLI_DONE_DWELL_MS = 2_000;
const CLI_DONE_FADE_MS = 280;

async function runWithTimeout<T>(
  signal: AbortSignal,
  timeoutMs: number,
  run: (timeoutSignal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (signal.aborted) {
    return run(signal);
  }
  const controller = new AbortController();
  const onAbort = (): void => {
    controller.abort(signal.reason);
  };
  signal.addEventListener("abort", onAbort, { once: true });
  const timer = window.setTimeout(() => {
    controller.abort(new DOMException("Timed out", "TimeoutError"));
  }, timeoutMs);
  try {
    return await run(controller.signal);
  } finally {
    window.clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

function cliTooltipLabel(
  pill: Exclude<CliUpdatesPillState, { readonly mode: "hidden" }>,
  t: PropsLocale<"codexhostImport">["t"],
): string {
  switch (pill.mode) {
    case "updating":
      return t("opsStrip.cliTooltipUpdating", {
        done: String(pill.done),
        total: String(pill.total),
      });
    case "failed":
      return pill.count === 1
        ? t("opsStrip.cliTooltipFailedOne")
        : t("opsStrip.cliTooltipFailed", { count: String(pill.count) });
    case "done":
      return t("opsStrip.cliTooltipDone");
    case "idle":
      return pill.count === 1
        ? t("opsStrip.cliTooltipOne")
        : t("opsStrip.cliTooltip", { count: String(pill.count) });
  }
}

export function SettingsLauncher({
  wide,
  settingsOpen,
  settingsShortcut,
  openSettings,
  connection,
  openSection,
  openAnnualReport,
  t,
}: PropsRuntime<"settings.launcher"> & PropsLocale<"codexhostImport"> & SettingsLauncherFace) {
  const connected =
    useSyncExternalStore(connection.state.subscribe, connection.state.getSnapshot) === "connected";
  const prefs = useSyncExternalStore(
    opsPreferencesStore.subscribe,
    opsPreferencesStore.getSnapshot,
  );
  const runnerSnap = useSyncExternalStore(
    sharedCliUpdateRunner.subscribe,
    sharedCliUpdateRunner.getSnapshot,
  );
  const [updateAvailable, setUpdateAvailable] = useState(false);
  const [readyVersion, setReadyVersion] = useState<string | null>(null);
  const [waitingForIdle, setWaitingForIdle] = useState(false);
  const [cliPopoverOpen, setCliPopoverOpen] = useState(false);
  const [cliRefreshing, setCliRefreshing] = useState(false);
  const [pillFading, setPillFading] = useState(false);

  const cliAnchorRef = useRef<HTMLSpanElement | null>(null);
  const cliPopoverRef = useRef<HTMLDivElement | null>(null);
  const cliControllerRef = useRef<AbortController | null>(null);
  const cliLastFetchedAtRef = useRef(0);
  const prevSettingsOpenRef = useRef(settingsOpen);
  const updateLastCheckedAtRef = useRef(0);
  const prevUpdateSettingsOpenRef = useRef(settingsOpen);

  useEffect(() => {
    sharedCliUpdateRunner.setPopoverOpen(cliPopoverOpen);
  }, [cliPopoverOpen]);

  useEffect(() => {
    return () => {
      sharedCliUpdateRunner.setPopoverOpen(false);
    };
  }, []);

  useEffect(() => {
    setSettingsOpen(settingsOpen);
    if (settingsOpen) {
      setCliPopoverOpen(false);
      preloadHostSettings();
    }
  }, [settingsOpen]);

  useEffect(() => {
    const wasSettingsOpen = prevUpdateSettingsOpenRef.current;
    prevUpdateSettingsOpenRef.current = settingsOpen;
    if (!connected || settingsOpen) return;
    let activeController: AbortController | null = null;
    const refresh = (): void => {
      if (activeController !== null) return;
      const controller = new AbortController();
      activeController = controller;
      // Closing settings or periodic polling refreshes the badge as background staging completes.
      void runWithTimeout(controller.signal, 5_000, (timeoutSignal) =>
        checkHostUpdate(timeoutSignal),
      )
        .then((result) => {
          if (
            !controller.signal.aborted &&
            (result.error === null || result.latestVersion !== null)
          ) {
            const available =
              result.updateAvailable &&
              (result.installationAvailable ||
                result.error !== null ||
                result.backgroundPhase === "failed");
            const staged =
              available &&
              result.stagedVersion &&
              result.stagedVersion === result.latestVersion &&
              result.backgroundPhase === "ready"
                ? result.stagedVersion
                : null;
            setUpdateAvailable(available);
            setHostUpdateAvailable(available);
            setReadyVersion(staged);
            const nextWaiting = result.restartWhenIdle ?? null;
            setWaitingForIdle(nextWaiting !== null);
            window.dispatchEvent(
              new CustomEvent(UPDATE_WAITING_CHANGED_EVENT, {
                detail: {
                  restartWhenIdle: nextWaiting,
                  version: result.latestVersion ?? null,
                },
              }),
            );
          }
        })
        .catch(() => undefined)
        .finally(() => {
          if (activeController === controller) {
            activeController = null;
          }
          if (!controller.signal.aborted) {
            updateLastCheckedAtRef.current = Date.now();
          }
        });
    };
    if (
      wasSettingsOpen ||
      waitingForIdle ||
      updateLastCheckedAtRef.current === 0 ||
      Date.now() - updateLastCheckedAtRef.current >= UPDATE_RECONNECT_COOLDOWN_MS
    ) {
      refresh();
    }
    const timer = window.setInterval(
      () => {
        if (document.visibilityState === "hidden" || activeController !== null) return;
        refresh();
      },
      waitingForIdle ? UPDATE_WAITING_REFRESH_INTERVAL_MS : UPDATE_REFRESH_INTERVAL_MS,
    );
    return () => {
      window.clearInterval(timer);
      activeController?.abort();
      activeController = null;
    };
  }, [connected, settingsOpen, waitingForIdle]);

  const refreshCliUpdates = useCallback((force = false, showSpinner = false) => {
    if (opsPreferencesStore.getSnapshot().cliUpdatesMuted) return;
    cliControllerRef.current?.abort();
    const controller = new AbortController();
    cliControllerRef.current = controller;
    if (showSpinner) setCliRefreshing(true);
    void fetchCliUpdates(controller.signal, { force })
      .then(() => {
        if (controller.signal.aborted) return;
        cliLastFetchedAtRef.current = Date.now();
      })
      .catch(() => undefined)
      .finally(() => {
        if (cliControllerRef.current === controller) {
          cliControllerRef.current = null;
          setCliRefreshing(false);
        }
      });
  }, []);

  useEffect(() => {
    if (!connected || prefs.cliUpdatesMuted) {
      cliControllerRef.current?.abort();
      cliControllerRef.current = null;
      setCliRefreshing(false);
      if (prefs.cliUpdatesMuted) setCliPopoverOpen(false);
      return;
    }
    const initialTimer = window.setTimeout(() => {
      if (document.visibilityState === "hidden") return;
      refreshCliUpdates(false);
    }, CLI_INITIAL_FETCH_DELAY_MS);
    const pollTimer = window.setInterval(() => {
      if (document.visibilityState === "hidden") return;
      refreshCliUpdates(true);
    }, CLI_REFRESH_INTERVAL_MS);
    const onVisibilityChange = (): void => {
      if (document.visibilityState !== "visible") return;
      if (Date.now() - cliLastFetchedAtRef.current >= CLI_REFRESH_INTERVAL_MS) {
        refreshCliUpdates(true);
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.clearTimeout(initialTimer);
      window.clearInterval(pollTimer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      cliControllerRef.current?.abort();
      cliControllerRef.current = null;
    };
  }, [connected, prefs.cliUpdatesMuted, refreshCliUpdates]);

  useEffect(() => {
    const wasOpen = prevSettingsOpenRef.current;
    prevSettingsOpenRef.current = settingsOpen;
    if (
      wasOpen &&
      !settingsOpen &&
      connected &&
      !prefs.cliUpdatesMuted &&
      document.visibilityState === "visible"
    ) {
      if (cliLastFetchedAtRef.current === 0) {
        refreshCliUpdates(false);
      } else if (Date.now() - cliLastFetchedAtRef.current >= CLI_REFRESH_INTERVAL_MS) {
        refreshCliUpdates(true);
      }
    }
  }, [connected, prefs.cliUpdatesMuted, refreshCliUpdates, settingsOpen]);

  useEffect(() => {
    if (!wide && cliPopoverOpen) setCliPopoverOpen(false);
  }, [cliPopoverOpen, wide]);

  useEffect(() => {
    if (!cliPopoverOpen) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setCliPopoverOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [cliPopoverOpen]);

  const pillState = resolveCliUpdatesPillState({
    wide,
    muted: prefs.cliUpdatesMuted,
    popoverOpen: cliPopoverOpen,
    dismissedVersions: prefs.dismissedCliUpdateVersions,
    snapshot: runnerSnap,
  });

  // Briefly dwell on the completed check state when updates finish in the background, then fade out.
  useEffect(() => {
    if (pillState.mode !== "done" || cliPopoverOpen) {
      setPillFading(false);
      return;
    }
    let fadeTimer = 0;
    const dwellTimer = window.setTimeout(() => {
      setPillFading(true);
      fadeTimer = window.setTimeout(() => {
        setPillFading(false);
        sharedCliUpdateRunner.clearBackgroundCompletion();
      }, CLI_DONE_FADE_MS);
    }, CLI_DONE_DWELL_MS);
    return () => {
      window.clearTimeout(dwellTimer);
      window.clearTimeout(fadeTimer);
    };
  }, [cliPopoverOpen, pillState.mode]);

  const closeCliPopover = useCallback(() => setCliPopoverOpen(false), []);
  useDismissOnOutsidePointer(cliAnchorRef, cliPopoverOpen, closeCliPopover, cliPopoverRef);
  const cliPopoverPosition = useAnchoredPosition({
    open: cliPopoverOpen,
    anchorRef: cliAnchorRef,
    panelRef: cliPopoverRef,
    side: "top",
    align: "end",
    gap: 8,
    margin: 12,
  });

  const handleManualRefresh = useCallback(() => {
    refreshCliUpdates(true, true);
  }, [refreshCliUpdates]);

  const handleUpdateAll = useCallback(() => {
    void sharedCliUpdateRunner.updateAll();
  }, []);

  const handleRetryFailed = useCallback(() => {
    void sharedCliUpdateRunner.retryFailed();
  }, []);

  const handleUpdateOne = useCallback((harnessId: string) => {
    void sharedCliUpdateRunner.updateOne(harnessId);
  }, []);

  const handleConfirmUpdate = useCallback((harnessId: string) => {
    void sharedCliUpdateRunner.confirmUpdate(harnessId);
  }, []);

  const handleSkipConfirmation = useCallback((harnessId: string) => {
    sharedCliUpdateRunner.skipConfirmation(harnessId);
  }, []);

  const handleManageInSettings = useCallback(() => {
    setCliPopoverOpen(false);
    openSection("codexhost-connections");
  }, [openSection]);

  const handleIgnoreCurrent = useCallback(() => {
    const pendingRows = sharedCliUpdateRunner
      .getSnapshot()
      .rows.filter(
        (row) => row.status === "idle" || row.status === "failed" || row.status === "confirming",
      );
    dismissCliUpdateVersions(pendingRows);
    sharedCliUpdateRunner.clearNonRunning();
    setCliPopoverOpen(false);
  }, []);

  const showInlineCliHint = pillState.mode !== "hidden";
  const shortTooltip = showInlineCliHint ? cliTooltipLabel(pillState, t) : "";

  const label = readyVersion
    ? t("settings.updateReady", { version: readyVersion })
    : updateAvailable
      ? t("settings.updateAvailable")
      : t("settings.open");

  const cliHintNode = showInlineCliHint ? (
    <span ref={cliAnchorRef} className={css.cliHintAnchor}>
      <Tooltip
        disabled={cliPopoverOpen}
        label={shortTooltip}
        side="top"
        align="end"
        maxWidth={220}
        portal
      >
        <button
          type="button"
          className={css.cliHint}
          data-cli-updates-hint=""
          data-state={pillState.mode}
          data-fading={pillFading || undefined}
          aria-haspopup="dialog"
          aria-expanded={cliPopoverOpen}
          aria-label={shortTooltip}
          onClick={() => setCliPopoverOpen((open) => !open)}
        >
          <span className={css.cliHintPill}>
            {pillState.mode === "updating" ? (
              <>
                <StateDot state="ongoing" size={12} inheritColor />
                <span className={css.cliHintCount}>
                  {pillState.done}/{pillState.total}
                </span>
              </>
            ) : pillState.mode === "failed" ? (
              <>
                <span className={css.cliHintDot} aria-hidden="true" />
                <svg className={css.cliHintAlert} viewBox="0 0 12 12" aria-hidden="true">
                  <path d="M6 2.5v4.2" />
                  <circle cx="6" cy="9.25" r="0.75" fill="currentColor" stroke="none" />
                </svg>
                <span className={css.cliHintCount}>{pillState.count}</span>
              </>
            ) : pillState.mode === "done" ? (
              <IconCheckOutlineMedium size={12} className={css.cliHintCheck} />
            ) : (
              <>
                <span className={css.cliHintDot} aria-hidden="true" />
                <svg className={css.cliHintArrow} viewBox="0 0 12 12" aria-hidden="true">
                  <path d="M6 9.25V2.75M3.5 5.25L6 2.75l2.5 2.5" />
                </svg>
                <span className={css.cliHintCount}>{pillState.count}</span>
              </>
            )}
          </span>
        </button>
      </Tooltip>
    </span>
  ) : null;

  const handleOpenSettings = (): void => {
    if (updateAvailable) openSection("codexhost-updates");
    else openSettings();
  };

  return (
    <div className={css.row} data-wide={wide}>
      {wide ? (
        <SidebarAccountBar
          connected={connected}
          settingsOpen={settingsOpen}
          settingsLabel={label}
          settingsShortcut={settingsShortcut}
          updateAvailable={updateAvailable}
          readyVersion={readyVersion}
          onOpenAccount={() => openSection("codexhost-account-sync")}
          {...(openAnnualReport ? { onOpenAnnualReport: openAnnualReport } : {})}
          onOpenRemoteAccess={() => openSection("codexhost-connect-devices")}
          onOpenSettings={handleOpenSettings}
          trailing={cliHintNode}
          t={t}
        />
      ) : (
        <Tooltip disabled={settingsOpen} label={label} shortcutKeys={settingsShortcut?.keys}>
          <button
            type="button"
            className={css.trigger}
            data-wide={wide}
            data-update-available={updateAvailable || undefined}
            data-update-ready={readyVersion ? "true" : undefined}
            aria-label={label}
            aria-keyshortcuts={settingsShortcut?.aria}
            aria-haspopup="dialog"
            aria-expanded={settingsOpen}
            onClick={handleOpenSettings}
          >
            <span className={css.icon}>
              <IconSettingsOutlineMedium size={18} />
              {updateAvailable ? <span className={css.badge} aria-hidden="true" /> : null}
            </span>
          </button>
        </Tooltip>
      )}

      <CliUpdatesPopover
        open={cliPopoverOpen && showInlineCliHint}
        popoverRef={cliPopoverRef}
        position={cliPopoverPosition}
        snapshot={runnerSnap}
        refreshing={cliRefreshing}
        onRefresh={handleManualRefresh}
        onUpdateAll={handleUpdateAll}
        onRetryFailed={handleRetryFailed}
        onUpdateOne={handleUpdateOne}
        onConfirmUpdate={handleConfirmUpdate}
        onSkipConfirmation={handleSkipConfirmation}
        onManageInSettings={handleManageInSettings}
        onIgnoreCurrent={handleIgnoreCurrent}
        t={t}
      />
    </div>
  );
}
