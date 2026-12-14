import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from "react";
import { createPortal } from "react-dom";
import type { ConnectionHandle } from "@deepseek-ai/dsh-client-connection/client";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-ui-settings/client";
import {
  IconSettingsOutlineMedium,
  Tooltip,
  useAnchoredPosition,
  useDismissOnOutsidePointer,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { checkHostUpdate, opsStripApi } from "./api.ts";
import {
  CLI_INSTALLATION_CACHE_TTL_MS,
  sharedCliInstallationCache,
  summarizeCachedCliUpdates,
} from "./cli-installation-cache.ts";
import { preloadHostSettings } from "./host-settings-loader.ts";
import { opsPreferencesStore, setCliUpdatesMuted } from "./ops-preferences-store.ts";
import type { OpsCliUpdate } from "./cli-update-summary.ts";
import { RoleHarnessIcon } from "./roles/RoleHarnessIcon.tsx";
import { setSettingsOpen } from "./settings-open-store.ts";
import { setHostUpdateAvailable } from "./update-badge-store.ts";
import css from "./SettingsLauncher.module.css";

export interface SettingsLauncherFace {
  connection: Pick<ConnectionHandle, "state">;
  openSection: (id: string) => void;
}

const UPDATE_REFRESH_INTERVAL_MS = 15 * 60_000;
const UPDATE_RECONNECT_COOLDOWN_MS = 60_000;
const CLI_INITIAL_FETCH_DELAY_MS = 4_000;
const CLI_REFRESH_INTERVAL_MS = CLI_INSTALLATION_CACHE_TTL_MS;
const CLI_CHECK_CONCURRENCY = 1;
const CLI_RPC_TIMEOUT_MS = 12_000;
const MEASURE_STYLE: CSSProperties = { visibility: "hidden", left: 0, top: 0 };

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

async function mapSettledBounded<T, R>(
  items: readonly T[],
  concurrency: number,
  signal: AbortSignal,
  worker: (item: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const results = new Array<PromiseSettledResult<R>>(items.length);
  let cursor = 0;
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const runWorker = async (): Promise<void> => {
    while (!signal.aborted) {
      const index = cursor++;
      if (index >= items.length) return;
      try {
        results[index] = { status: "fulfilled", value: await worker(items[index]!) };
      } catch (reason: unknown) {
        results[index] = { status: "rejected", reason };
      }
    }
  };
  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results.filter((entry): entry is PromiseSettledResult<R> => entry !== undefined);
}

async function fetchCliUpdates(
  signal: AbortSignal,
  options?: { readonly force?: boolean },
): Promise<OpsCliUpdate[]> {
  const force = options?.force === true;
  const { plugins } = await runWithTimeout(signal, CLI_RPC_TIMEOUT_MS, (timeoutSignal) =>
    opsStripApi.listHarnessPlugins(timeoutSignal),
  );
  const sessionPlugins = plugins.filter((plugin) => plugin.kind !== "usage");
  if (signal.aborted) return summarizeCachedCliUpdates(sharedCliInstallationCache);

  let succeededCount = 0;
  if (sessionPlugins.length > 0) {
    const checked = await mapSettledBounded(
      sessionPlugins,
      CLI_CHECK_CONCURRENCY,
      signal,
      async (plugin): Promise<void> => {
        if (!force) {
          const cached = sharedCliInstallationCache.getHarness(plugin.id);
          if (cached) {
            if (!cached.pluginName) {
              sharedCliInstallationCache.setHarness(plugin.id, cached.state, {
                checkedAt: cached.checkedAt,
                pluginName: plugin.name,
                silent: true,
              });
            }
            return;
          }
        }
        const state = await runWithTimeout(signal, CLI_RPC_TIMEOUT_MS, (timeoutSignal) =>
          opsStripApi.checkHarnessInstallation(plugin.id, timeoutSignal),
        );
        if (signal.aborted) return;
        sharedCliInstallationCache.setHarness(plugin.id, state, {
          pluginName: plugin.name,
          silent: true,
        });
      },
    );
    succeededCount += checked.filter((entry) => entry.status === "fulfilled").length;
  }

  if (!signal.aborted) {
    const cachedCodex = !force ? sharedCliInstallationCache.getCodex() : undefined;
    if (cachedCodex) {
      succeededCount += 1;
    } else {
      try {
        const codexState = await runWithTimeout(signal, CLI_RPC_TIMEOUT_MS, (timeoutSignal) =>
          opsStripApi.checkCodexInstallation(timeoutSignal),
        );
        if (!signal.aborted) {
          sharedCliInstallationCache.setCodex(codexState, { silent: true });
          succeededCount += 1;
        }
      } catch {
        // Older Hosts or unsupported environments may lack codexhost/codex/installation.
      }
    }
  }

  if (signal.aborted) return summarizeCachedCliUpdates(sharedCliInstallationCache);
  if (sessionPlugins.length > 0 && succeededCount === 0) {
    throw new Error("All harness installation checks failed");
  }
  const activeIds = new Set(sessionPlugins.map((plugin) => plugin.id));
  for (const cachedId of sharedCliInstallationCache.listHarnesses().keys()) {
    if (!activeIds.has(cachedId)) {
      sharedCliInstallationCache.invalidateHarness(cachedId);
    }
  }
  sharedCliInstallationCache.notify();
  return summarizeCachedCliUpdates(sharedCliInstallationCache);
}

export function SettingsLauncher({
  wide,
  settingsOpen,
  settingsShortcut,
  openSettings,
  connection,
  openSection,
  t,
}: PropsRuntime<"settings.launcher"> & PropsLocale<"codexhostImport"> & SettingsLauncherFace) {
  const connected =
    useSyncExternalStore(connection.state.subscribe, connection.state.getSnapshot) === "connected";
  const prefs = useSyncExternalStore(
    opsPreferencesStore.subscribe,
    opsPreferencesStore.getSnapshot,
  );
  const [updateAvailable, setUpdateAvailable] = useState(false);
  const [readyVersion, setReadyVersion] = useState<string | null>(null);
  const [cliUpdates, setCliUpdates] = useState<readonly OpsCliUpdate[]>(() =>
    summarizeCachedCliUpdates(sharedCliInstallationCache),
  );
  const [cliPopoverOpen, setCliPopoverOpen] = useState(false);

  const cliAnchorRef = useRef<HTMLButtonElement | null>(null);
  const cliPopoverRef = useRef<HTMLDivElement | null>(null);
  const cliControllerRef = useRef<AbortController | null>(null);
  const cliLastFetchedAtRef = useRef(0);
  const prevSettingsOpenRef = useRef(settingsOpen);
  const updateLastCheckedAtRef = useRef(0);
  const prevUpdateSettingsOpenRef = useRef(settingsOpen);

  useEffect(() => {
    const syncFromCache = (): void => {
      setCliUpdates(summarizeCachedCliUpdates(sharedCliInstallationCache));
    };
    syncFromCache();
    return sharedCliInstallationCache.subscribe(syncFromCache);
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
      activeController?.abort();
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
          }
        })
        .catch(() => undefined)
        .finally(() => {
          if (!controller.signal.aborted) {
            updateLastCheckedAtRef.current = Date.now();
          }
        });
    };
    if (
      wasSettingsOpen ||
      updateLastCheckedAtRef.current === 0 ||
      Date.now() - updateLastCheckedAtRef.current >= UPDATE_RECONNECT_COOLDOWN_MS
    ) {
      refresh();
    }
    const timer = window.setInterval(() => {
      if (document.visibilityState === "hidden") return;
      refresh();
    }, UPDATE_REFRESH_INTERVAL_MS);
    return () => {
      window.clearInterval(timer);
      activeController?.abort();
    };
  }, [connected, settingsOpen]);

  const refreshCliUpdates = useCallback((force = false) => {
    if (opsPreferencesStore.getSnapshot().cliUpdatesMuted) return;
    cliControllerRef.current?.abort();
    const controller = new AbortController();
    cliControllerRef.current = controller;
    void fetchCliUpdates(controller.signal, { force })
      .then((next) => {
        if (controller.signal.aborted) return;
        cliLastFetchedAtRef.current = Date.now();
        setCliUpdates(next);
      })
      .catch(() => undefined)
      .finally(() => {
        if (cliControllerRef.current === controller) cliControllerRef.current = null;
      });
  }, []);

  useEffect(() => {
    if (!connected || prefs.cliUpdatesMuted) {
      cliControllerRef.current?.abort();
      cliControllerRef.current = null;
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

  const showInlineCliHint = wide && !prefs.cliUpdatesMuted && cliUpdates.length > 0;
  const cliSummary = cliUpdates
    .map((item) => `${item.harnessName} ${item.currentVersion} → ${item.latestVersion}`)
    .join(" · ");

  const label = readyVersion
    ? t("settings.updateReady", { version: readyVersion })
    : updateAvailable
      ? t("settings.updateAvailable")
      : t("settings.open");

  return (
    <div className={css.row} data-wide={wide}>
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
          onClick={() => {
            if (updateAvailable) openSection("codexhost-updates");
            else openSettings();
          }}
        >
          <span className={css.icon}>
            <IconSettingsOutlineMedium size={wide ? 16 : 18} />
            {updateAvailable ? <span className={css.badge} aria-hidden="true" /> : null}
          </span>
          {wide ? <span className={css.label}>{t("settings.open")}</span> : null}
        </button>
      </Tooltip>

      {showInlineCliHint ? (
        <Tooltip
          disabled={cliPopoverOpen}
          label={t("opsStrip.cliTooltip", {
            count: String(cliUpdates.length),
            detail: cliSummary,
          })}
          side="top"
          portal
        >
          <button
            ref={cliAnchorRef}
            type="button"
            className={css.cliHint}
            data-cli-updates-hint=""
            aria-haspopup="dialog"
            aria-expanded={cliPopoverOpen}
            aria-label={t("opsStrip.cliUpdatesAria", {
              count: String(cliUpdates.length),
              detail: cliSummary,
            })}
            onClick={() => setCliPopoverOpen((open) => !open)}
          >
            <span className={css.cliHintDot} aria-hidden="true" />
            <svg className={css.cliHintArrow} viewBox="0 0 12 12" aria-hidden="true">
              <path d="M6 9.25V2.75M3.5 5.25L6 2.75l2.5 2.5" />
            </svg>
            <span className={css.cliHintCount}>{cliUpdates.length}</span>
          </button>
        </Tooltip>
      ) : null}

      {cliPopoverOpen && showInlineCliHint
        ? createPortal(
            <div
              ref={cliPopoverRef}
              className={css.cliPopover}
              data-cli-updates-popover=""
              role="dialog"
              aria-label={t("opsStrip.cliSectionTitle", { count: String(cliUpdates.length) })}
              style={cliPopoverPosition ?? MEASURE_STYLE}
            >
              <div className={css.cliPopoverHeader}>
                <span className={css.cliPopoverTitle}>
                  {t("opsStrip.cliSectionTitle", { count: String(cliUpdates.length) })}
                </span>
              </div>
              <ul className={css.cliList}>
                {cliUpdates.map((item) => (
                  <li key={item.harnessId} className={css.cliItem}>
                    <span className={css.cliItemName}>
                      <RoleHarnessIcon harnessId={item.harnessId} size={13} />
                      <span>{item.harnessName}</span>
                    </span>
                    <span className={css.cliItemVersion}>
                      {item.currentVersion} → {item.latestVersion}
                    </span>
                  </li>
                ))}
              </ul>
              <div className={css.cliActions}>
                <button
                  type="button"
                  className={css.cliPrimaryAction}
                  data-cli-updates-open=""
                  onClick={() => {
                    setCliPopoverOpen(false);
                    openSection("codexhost-connections");
                  }}
                >
                  <span>{t("opsStrip.manageUpdates")}</span>
                  <svg className={css.cliChevron} viewBox="0 0 12 12" aria-hidden="true">
                    <path d="M4.5 2.75L7.75 6 4.5 9.25" />
                  </svg>
                </button>
                <button
                  type="button"
                  className={css.cliMuteAction}
                  data-cli-updates-mute=""
                  onClick={() => {
                    setCliPopoverOpen(false);
                    setCliUpdatesMuted(true);
                  }}
                >
                  {t("opsStrip.cliMute")}
                </button>
              </div>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
