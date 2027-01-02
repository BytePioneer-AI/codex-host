import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { createPortal } from "react-dom";
import type { ObservableSnapshot } from "@deepseek-ai/dsh-client-store";
import type { ConnectionHandle } from "@deepseek-ai/dsh-client-connection/client";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import { EyeOffIcon } from "@solar-icons/react/linear";
import {
  useBackDismiss,
  useDismissOnOutsidePointer,
  usePresenceExit,
  UiIcon,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  DEVICE_QUOTA_REFRESH_MS as REFRESH_INTERVAL_MS,
  sameLocalHarnessQuotaList,
} from "@codexhost/shared-contracts/constants";
import type { CodexAccountSummary, HarnessAccountInspectResult } from "@codexhost/shared-contracts";
import { localHarnessIdentities, useOrbDeviceQuotas } from "./use-orb-device-quotas.ts";
import { opsStripApi } from "./api.ts";
import { publishOrbLiveQuota, subscribeLiveQuota } from "./live-quota-store.ts";
import {
  opsPreferencesStore,
  resetQuotaOrbAccountOrder,
  setQuotaOrbAccountHidden,
  setQuotaOrbAccountOrder,
  setQuotaOrbAccountVisible,
  setQuotaOrbHidden,
  setQuotaOrbPosition,
  syncKnownHarnessAccountKeys,
  type HiddenQuotaOrbAccount,
  type QuotaOrbEdge,
} from "./ops-preferences-store.ts";
import {
  ORB_SIZE_PX,
  buildDroppedOrbPosition,
  buildQuotaProbeFilter,
  clampDraggedOrbCenter,
  clampOrbRailTopPx,
  codexAccountKey,
  computeMaxVisibleOrbs,
  computeQuotaPopoverLayout,
  detectOrbSnapEdge,
  mergeLiveQuotaCredits,
  railHeightPx,
  reconcileFetchedAccountQuotas,
  resolveOrbAnchor,
  selectOrbQuotas,
  shouldBlockLiveQuotaMerge,
  summarizeAccountQuotas,
  worstQuotaTone,
  type AccountQuotaFetchOutcome,
  type CodexAccountQuotaInput,
  type OpsAccountQuota,
  type OpsQuotaPeriodLabels,
  type QuotaProbeFilter,
} from "./ops-strip-model.ts";
import {
  isSortableQuotaAccount,
  orderQuotaOrbAccounts,
  reorderQuotaOrbAccountKeys,
  shouldAvoidRightSidebarEdge,
} from "./quota-orb-visibility.ts";
import {
  computeMobileOrbAvoidanceState,
  isChatPanelId,
  isInwardRevealGesture,
  useMobileOrbEnvironment,
} from "./quota-orb-mobile-avoidance.ts";
import { QuotaOrbPopover } from "./QuotaOrbPopover.tsx";
import { settingsOpenStore } from "./settings-open-store.ts";
import { QuotaOrbButton } from "./QuotaOrbButton.tsx";
import css from "./QuotaFloatingOrb.module.css";

export interface QuotaFloatingOrbFace {
  connection: Pick<ConnectionHandle, "state">;
  openSection: (id: string) => void;
  /** Subscribe to Host notifications that a Harness Account cache was refreshed. */
  subscribeHarnessAccountsChanged: (listener: () => void) => () => void;
  /** Reactive expansion state of the right Sidebar, used for right-edge avoidance. */
  rightSidebarExpanded?: ObservableSnapshot<boolean>;
  /** Reactive active main panel info, used on mobile to yield on non-chat pages. */
  panelInfo?: ObservableSnapshot<{ readonly activePanelId: string | null }>;
}

const NOOP_SIDEBAR_EXPANDED: ObservableSnapshot<boolean> = {
  getSnapshot: () => false,
  subscribe: () => () => undefined,
};

const NOOP_PANEL_INFO: ObservableSnapshot<{ readonly activePanelId: string | null }> = {
  getSnapshot: () => ({ activePanelId: null }),
  subscribe: () => () => undefined,
};

type QuotaFloatingOrbProps = PropsLocale<"codexhostImport"> & QuotaFloatingOrbFace;

const INITIAL_FETCH_DELAY_MS = 2_500;

const QUOTA_INSPECT_CONCURRENCY = 2;
/** Exceeds the Host's 12s per-Harness account probe timeout so Host fallbacks settle before browser abort. */
const RPC_TIMEOUT_MS = 15_000;
const HOVER_RETREAT_DELAY_MS = 80;
const DRAG_THRESHOLD_PX = 6;
const MOBILE_BREAKPOINT_PX = 640;
const MOBILE_CHROME_CLEARANCE_GAP_PX = 8;
const MOBILE_FALLBACK_HEADER_CLEARANCE_PX = 56;
const MOBILE_TOP_CHROME_SELECTOR =
  "[data-conversation-header], [data-group-header-layout], [data-shell-leading], [data-mobile-needs-you]";

function measureMobileTopClearancePx(anchorEl: HTMLElement | null, viewportHeight: number): number {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return MOBILE_FALLBACK_HEADER_CLEARANCE_PX;
  }
  const maxClearance = Math.max(10, Math.floor(viewportHeight * 0.45));
  let safeAreaTop = 0;
  if (anchorEl) {
    const parsed = Number.parseFloat(window.getComputedStyle(anchorEl).scrollMarginTop);
    if (Number.isFinite(parsed) && parsed > 0) safeAreaTop = parsed;
  }
  let chromeBottom = 0;
  const nodes = document.querySelectorAll<HTMLElement>(MOBILE_TOP_CHROME_SELECTOR);
  for (const node of nodes) {
    const rect = node.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    if (rect.top < -4 || rect.bottom <= 0 || rect.bottom > maxClearance) continue;
    chromeBottom = Math.max(chromeBottom, Math.ceil(rect.bottom));
  }
  const fallbackClearance = Math.ceil(safeAreaTop) + MOBILE_FALLBACK_HEADER_CLEARANCE_PX;
  const measured =
    chromeBottom > 0
      ? Math.max(chromeBottom + MOBILE_CHROME_CLEARANCE_GAP_PX, fallbackClearance)
      : fallbackClearance;
  return Math.max(10, Math.min(measured, maxClearance));
}

async function runWithTimeout<T>(
  signal: AbortSignal,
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
  }, RPC_TIMEOUT_MS);
  try {
    return await run(controller.signal);
  } finally {
    window.clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

function createConcurrencyGate(limit: number) {
  let active = 0;
  const waiters: Array<() => void> = [];
  const release = (): void => {
    const next = waiters.shift();
    if (next) {
      next();
    } else {
      active -= 1;
    }
  };
  return async <T,>(run: () => Promise<T>): Promise<T> => {
    if (active >= limit) {
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
      });
    } else {
      active += 1;
    }
    try {
      return await run();
    } finally {
      release();
    }
  };
}

async function fetchAccountQuotas(
  signal: AbortSignal,
  locale: string,
  labels: OpsQuotaPeriodLabels,
  refresh: boolean,
  allowCredentialRefresh: boolean,
  filter?: QuotaProbeFilter,
  onCodexList?: (current: CodexAccountSummary | undefined) => void,
): Promise<AccountQuotaFetchOutcome> {
  const gate = createConcurrencyGate(QUOTA_INSPECT_CONCURRENCY);
  const skippedAccountKeys = new Set<string>();
  const skippedHarnessIds = new Set<string>();
  const codexList = (async () => {
    let list = await gate(() =>
      runWithTimeout(signal, (timeoutSignal) =>
        refresh
          ? opsStripApi.refreshCodexAccounts(timeoutSignal)
          : opsStripApi.listCodexAccounts(timeoutSignal),
      ),
    );
    if (!signal.aborted && !refresh && list.accounts.length === 0) {
      list = await gate(() =>
        runWithTimeout(signal, (timeoutSignal) => opsStripApi.refreshCodexAccounts(timeoutSignal)),
      );
    }
    return list;
  })();
  // Start peer reads alongside usage probes. A failed list cannot authorize a local merge.
  if (onCodexList) {
    void codexList.then(
      (list) => onCodexList(list.accounts.find((a) => a.accountId === list.currentAccountId)),
      () => onCodexList(undefined),
    );
  }
  const [codexSettled, sourcesSettled] = await Promise.allSettled([
    (async (): Promise<CodexAccountQuotaInput[]> => {
      const list = await codexList;
      if (signal.aborted || list.accounts.length === 0) return [];
      // Hidden accounts keep their last data; an all-hidden list is a silent no-op, not an error.
      const toInspect = filter
        ? list.accounts.filter((account) => {
            const key = codexAccountKey(account.accountId);
            if (filter.hiddenCodexKeys.has(key)) {
              skippedAccountKeys.add(key);
              return false;
            }
            return true;
          })
        : list.accounts;
      if (signal.aborted) return [];
      if (toInspect.length === 0) return [];
      const inspected = await Promise.allSettled(
        toInspect.map((account) =>
          gate(async () => {
            if (signal.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
            const usage = await runWithTimeout(signal, (timeoutSignal) =>
              opsStripApi.inspectCodexAccountUsage(account.accountId, timeoutSignal, refresh),
            );
            return { account, usage };
          }),
        ),
      );
      const values = inspected.flatMap((entry) =>
        entry.status === "fulfilled" ? [entry.value] : [],
      );
      if (values.length === 0) throw new Error("Codex account usage inspect failed");
      return values;
    })(),
    (async (): Promise<HarnessAccountInspectResult[]> => {
      const { sources } = await gate(() =>
        runWithTimeout(signal, (timeoutSignal) =>
          opsStripApi.listHarnessAccountSources(timeoutSignal),
        ),
      );
      if (signal.aborted || sources.length === 0) return [];
      // Only Harnesses whose every known account is hidden skip the probe; never-probed or
      // partially hidden Harnesses keep probing so their enabled accounts stay fresh.
      const sourcesToInspect = filter
        ? sources.filter((source) => {
            if (filter.skippedHarnessIds.has(source.harnessId)) {
              skippedHarnessIds.add(source.harnessId);
              return false;
            }
            return true;
          })
        : sources;
      if (signal.aborted) return [];
      if (sourcesToInspect.length === 0) return [];
      const inspected = await Promise.allSettled(
        sourcesToInspect.map((source) =>
          gate(async () => {
            if (signal.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
            return runWithTimeout(signal, (timeoutSignal) =>
              opsStripApi.inspectHarnessAccount(
                source.harnessId,
                timeoutSignal,
                refresh,
                allowCredentialRefresh,
              ),
            );
          }),
        ),
      );
      const values = inspected.flatMap((entry) =>
        entry.status === "fulfilled" ? [entry.value] : [],
      );
      if (values.length === 0) throw new Error("Harness account inspect failed");
      return values;
    })(),
  ]);

  const codexOk = codexSettled.status === "fulfilled";
  const harnessOk = sourcesSettled.status === "fulfilled";
  if (codexOk && codexSettled.value.length === 1 && skippedAccountKeys.size === 0) {
    const codexCredits = codexSettled.value[0]?.usage.accountCredits;
    if (codexCredits) {
      publishOrbLiveQuota({
        harnessId: "codex",
        harnessName: "Codex",
        accountCredits: codexCredits,
      });
    }
  }
  if (harnessOk) {
    for (const inspection of sourcesSettled.value) {
      const reported = inspection.accounts ?? (inspection.account ? [inspection.account] : []);
      const account = reported.length === 1 ? reported[0] : undefined;
      if (account?.credits || account?.balance) {
        publishOrbLiveQuota({
          harnessId: inspection.harnessId,
          harnessName: inspection.harnessName,
          ...(account.credits ? { accountCredits: account.credits } : {}),
          ...(account.balance ? { accountBalance: account.balance } : {}),
        });
      }
    }
  }
  const accounts = summarizeAccountQuotas({
    codexAccounts: codexOk ? codexSettled.value : [],
    harnessInspections: harnessOk ? sourcesSettled.value : [],
    locale,
    labels,
  });
  // Known keys track the accounts that actually surface (summarize drops empty placeholders),
  // and only for Harnesses this fetch really probed, so skip decisions never drift.
  if (harnessOk) {
    const keysByHarness = new Map<string, string[]>();
    for (const account of accounts) {
      if (account.harnessId === "codex") continue;
      const keys = keysByHarness.get(account.harnessId) ?? [];
      keys.push(account.accountKey);
      keysByHarness.set(account.harnessId, keys);
    }
    for (const [harnessId, keys] of keysByHarness) {
      syncKnownHarnessAccountKeys(harnessId, keys);
    }
  }
  return {
    codexOk,
    harnessOk,
    accounts,
    ...(skippedAccountKeys.size > 0 || skippedHarnessIds.size > 0
      ? { skippedAccountKeys, skippedHarnessIds }
      : {}),
  };
}

export function QuotaFloatingOrb({
  connection,
  openSection,
  subscribeHarnessAccountsChanged,
  rightSidebarExpanded,
  panelInfo,
  t,
}: QuotaFloatingOrbProps) {
  const connected =
    useSyncExternalStore(connection.state.subscribe, connection.state.getSnapshot) === "connected";
  const sidebarExpandedSource = rightSidebarExpanded ?? NOOP_SIDEBAR_EXPANDED;
  const isRightSidebarExpanded = useSyncExternalStore(
    sidebarExpandedSource.subscribe,
    sidebarExpandedSource.getSnapshot,
    sidebarExpandedSource.getSnapshot,
  );
  const panelInfoSource = panelInfo ?? NOOP_PANEL_INFO;
  const activePanelId = useSyncExternalStore(
    panelInfoSource.subscribe,
    () => panelInfoSource.getSnapshot().activePanelId,
    () => panelInfoSource.getSnapshot().activePanelId,
  );
  const settingsOpen = useSyncExternalStore(
    settingsOpenStore.subscribe,
    settingsOpenStore.getSnapshot,
  );
  const prefs = useSyncExternalStore(
    opsPreferencesStore.subscribe,
    opsPreferencesStore.getSnapshot,
  );
  const locale = t("usage.dateLocale");
  const periodLabels = useMemo<OpsQuotaPeriodLabels>(
    () => ({
      fiveHour: t("usage.plan.fiveHour"),
      fiveHourShort: t("usage.plan.fiveHour.short"),
      fiveHourCompact: t("opsStrip.period.fiveHour"),
      sevenDay: t("usage.plan.sevenDay"),
      sevenDayShort: t("usage.plan.sevenDay.short"),
      sevenDayCompact: t("opsStrip.period.sevenDay"),
      daily: t("usage.plan.daily"),
      dailyShort: t("usage.plan.daily.short"),
      weekly: t("usage.plan.weekly"),
      weeklyShort: t("usage.plan.weekly.short"),
      weeklyCompact: t("opsStrip.period.weekly"),
      monthly: t("usage.plan.monthly"),
      monthlyShort: t("usage.plan.monthly.short"),
      monthlyCompact: t("opsStrip.period.monthly"),
      fallback: t("usage.group.quota"),
    }),
    [t],
  );

  const [localAccounts, setAccounts] = useState<readonly OpsAccountQuota[]>([]);
  const localAccountsRef = useRef<readonly OpsAccountQuota[]>([]);
  localAccountsRef.current = localAccounts;
  const { accounts, readRemote, readingRemote, invalidate } = useOrbDeviceQuotas(
    connected && !prefs.quotaOrbHidden,
    localAccounts,
    locale,
    periodLabels,
    t("computerSwitcher.thisComputer"),
  );
  const [refreshing, setRefreshing] = useState(false);
  const [revealed, setRevealed] = useState(false);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const { mounted: popoverMounted, leaving: popoverLeaving } = usePresenceExit(popoverOpen, 140);
  const lastPopoverLayoutRef = useRef<{
    style: CSSProperties;
    side: "top" | "bottom" | "left" | "right";
  } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [dragCenter, setDragCenter] = useState<{ readonly x: number; readonly y: number } | null>(
    null,
  );
  const [viewport, setViewport] = useState(() => ({
    width: typeof window === "undefined" ? 1440 : window.innerWidth,
    height: typeof window === "undefined" ? 900 : window.innerHeight,
  }));
  const isMobile = viewport.width <= MOBILE_BREAKPOINT_PX;
  const [mobileTopClearance, setMobileTopClearance] = useState(() =>
    typeof window !== "undefined" && window.innerWidth <= MOBILE_BREAKPOINT_PX
      ? MOBILE_FALLBACK_HEADER_CLEARANCE_PX
      : 0,
  );
  const [nowMs, setNowMs] = useState(() => Date.now());

  const activeControllerRef = useRef<AbortController | null>(null);
  const refreshInFlightRef = useRef(false);
  const remoteDue = useRef(false);
  const connectedRef = useRef(connected);
  connectedRef.current = connected;
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;
  const mobileTopClearanceRef = useRef(mobileTopClearance);
  mobileTopClearanceRef.current = mobileTopClearance;
  const viewportAnchorRef = useRef<HTMLDivElement | null>(null);
  const lastFetchedAtRef = useRef(0);
  const prevSettingsOpenRef = useRef(settingsOpen);
  const retreatTimerRef = useRef<number | null>(null);
  const dockRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const suppressNextClickRef = useRef(false);
  const mobileEnv = useMobileOrbEnvironment(
    isMobile && connected && !prefs.quotaOrbHidden,
    popoverRef,
  );
  const mobileTouch = isMobile && mobileEnv.coarsePointer;
  useEffect(() => {
    if (mobileTouch && mobileEnv.scrolling && revealed && !popoverOpen) {
      setRevealed(false);
    }
  }, [mobileTouch, mobileEnv.scrolling, revealed, popoverOpen]);
  /** A read put off until the running one settles or the page can show it again. */
  const deferredReadRef = useRef<{ readonly allowCredentialRefresh: boolean } | null>(null);
  const subscribeHarnessAccountsChangedRef = useRef(subscribeHarnessAccountsChanged);
  subscribeHarnessAccountsChangedRef.current = subscribeHarnessAccountsChanged;

  const cancelRetreat = useCallback(() => {
    if (retreatTimerRef.current !== null) {
      window.clearTimeout(retreatTimerRef.current);
      retreatTimerRef.current = null;
    }
  }, []);

  const scheduleRetreat = useCallback(() => {
    cancelRetreat();
    retreatTimerRef.current = window.setTimeout(() => {
      retreatTimerRef.current = null;
      setRevealed(false);
    }, HOVER_RETREAT_DELAY_MS);
  }, [cancelRetreat]);

  const deferRead = useCallback((allowCredentialRefresh: boolean): void => {
    // One replay serves every deferred read, so it may refresh credentials only when one of
    // them may: a notification never may, an ordinary read keeps its own permission.
    deferredReadRef.current = {
      allowCredentialRefresh:
        (deferredReadRef.current?.allowCredentialRefresh ?? false) || allowCredentialRefresh,
    };
  }, []);

  const runFetch = useCallback(
    (options?: { readonly refresh?: boolean; readonly allowCredentialRefresh?: boolean }) => {
      if (!connectedRef.current || opsPreferencesStore.getSnapshot().quotaOrbHidden) return;
      if (refreshInFlightRef.current && options?.refresh !== true) {
        // A read that lands while another is running is replayed once after it finishes.
        deferRead(options?.allowCredentialRefresh !== false);
        return;
      }
      activeControllerRef.current?.abort();
      const controller = new AbortController();
      activeControllerRef.current = controller;
      refreshInFlightRef.current = true;
      setRefreshing(true);
      // Passive reads skip hidden accounts; the popover's manual refresh always probes everything.
      const prefsSnapshot = opsPreferencesStore.getSnapshot();
      const probeFilter =
        options?.refresh === true
          ? undefined
          : buildQuotaProbeFilter(
              prefsSnapshot.quotaOrbHiddenAccounts,
              prefsSnapshot.knownHarnessAccountKeys,
            );
      // A local Harness cache notification is not a remote polling trigger.
      const fetchRemote = remoteDue.current || options?.allowCredentialRefresh !== false;
      const initialHarnesses = localHarnessIdentities(localAccountsRef.current);
      let remoteCodex: CodexAccountSummary | undefined;
      let dispatchedRemote = false;
      void fetchAccountQuotas(
        controller.signal,
        locale,
        periodLabels,
        options?.refresh === true,
        options?.allowCredentialRefresh !== false,
        probeFilter,
        fetchRemote
          ? (current) => {
              if (controller.signal.aborted || settingsOpenStore.getSnapshot()) return;
              remoteCodex = current;
              dispatchedRemote = true;
              remoteDue.current = false;
              readRemote(
                options?.refresh === true,
                current,
                probeFilter?.hiddenCodexKeys,
                initialHarnesses,
              );
            }
          : undefined,
      )
        .then((outcome) => {
          if (controller.signal.aborted) return;
          if (outcome.codexOk && outcome.harnessOk) {
            lastFetchedAtRef.current = Date.now();
          }
          const next = reconcileFetchedAccountQuotas(localAccountsRef.current, outcome).accounts;
          setAccounts((previous) => reconcileFetchedAccountQuotas(previous, outcome).accounts);
          if (dispatchedRemote && !settingsOpenStore.getSnapshot()) {
            const nextHarnesses = localHarnessIdentities(next);
            if (!sameLocalHarnessQuotaList(initialHarnesses, nextHarnesses)) {
              readRemote(false, remoteCodex, probeFilter?.hiddenCodexKeys, nextHarnesses);
            }
          }
        })
        .catch(() => undefined)
        .finally(() => {
          if (activeControllerRef.current === controller) {
            activeControllerRef.current = null;
            refreshInFlightRef.current = false;
            setRefreshing(false);
          } else if (activeControllerRef.current === null) {
            refreshInFlightRef.current = false;
            setRefreshing(false);
          }
        });
    },
    [locale, periodLabels, deferRead, readRemote],
  );

  useEffect(() => {
    const onResize = (): void => {
      setViewport({ width: window.innerWidth, height: window.innerHeight });
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    if (!connected || prefs.quotaOrbHidden) {
      activeControllerRef.current?.abort();
      activeControllerRef.current = null;
      refreshInFlightRef.current = false;
      setRefreshing(false);
      return;
    }
    const initialTimer = window.setTimeout(() => {
      if (document.visibilityState === "hidden") return;
      if (settingsOpenStore.getSnapshot()) {
        deferRead(true);
        return;
      }
      runFetch();
    }, INITIAL_FETCH_DELAY_MS);
    const pollTimer = window.setInterval(() => {
      if (document.visibilityState === "hidden" || settingsOpenStore.getSnapshot()) return;
      runFetch();
    }, REFRESH_INTERVAL_MS);
    const onVisibilityChange = (): void => {
      if (document.visibilityState !== "visible" || settingsOpenStore.getSnapshot()) return;
      const deferred = deferredReadRef.current;
      if (deferred) {
        // A read was put off while the page could not show it; run it now.
        deferredReadRef.current = null;
        runFetch({ refresh: false, allowCredentialRefresh: deferred.allowCredentialRefresh });
        return;
      }
      if (remoteDue.current || Date.now() - lastFetchedAtRef.current >= REFRESH_INTERVAL_MS) {
        runFetch();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.clearTimeout(initialTimer);
      window.clearInterval(pollTimer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      activeControllerRef.current?.abort();
      activeControllerRef.current = null;
      refreshInFlightRef.current = false;
      setRefreshing(false);
    };
  }, [connected, prefs.quotaOrbHidden, runFetch]);

  useEffect(() => {
    // The Host already refreshed its cache: read it back, never ask for another probe.
    return subscribeHarnessAccountsChangedRef.current(() => {
      if (
        connectedRef.current &&
        !opsPreferencesStore.getSnapshot().quotaOrbHidden &&
        !settingsOpenStore.getSnapshot() &&
        document.visibilityState === "visible"
      ) {
        runFetch({ refresh: false, allowCredentialRefresh: false });
        return;
      }
      // Deferred like every other read while the settings page is open; its closing effect
      // or the next visible poll runs it, so neither has to read twice.
      deferRead(false);
    });
  }, [runFetch, deferRead]);

  useEffect(() => {
    const deferred = deferredReadRef.current;
    if (refreshing || !deferred) return;
    if (document.visibilityState !== "visible" || settingsOpenStore.getSnapshot()) return;
    deferredReadRef.current = null;
    runFetch({ refresh: false, allowCredentialRefresh: deferred.allowCredentialRefresh });
  }, [refreshing, runFetch]);

  useEffect(() => {
    return subscribeLiveQuota((entry) => {
      if (entry.source !== "session") return;
      // A fully hidden Harness must not resurrect through a synthesized session entry.
      const prefsSnapshot = opsPreferencesStore.getSnapshot();
      setAccounts((previous) => {
        if (
          shouldBlockLiveQuotaMerge(
            previous,
            entry,
            prefsSnapshot.quotaOrbHiddenAccounts,
            prefsSnapshot.knownHarnessAccountKeys,
          )
        ) {
          return previous;
        }
        return mergeLiveQuotaCredits(previous, entry, locale, periodLabels);
      });
    });
  }, [locale, periodLabels]);

  useEffect(() => {
    const wasOpen = prevSettingsOpenRef.current;
    prevSettingsOpenRef.current = settingsOpen;
    if (settingsOpen) {
      // A local account switch can invalidate a previous match even on a cache-only replay.
      invalidate();
      remoteDue.current = true;
      setPopoverOpen(false);
      setRevealed(false);
      return;
    }
    if (wasOpen && connected && !prefs.quotaOrbHidden && document.visibilityState === "visible") {
      const deferred = deferredReadRef.current;
      deferredReadRef.current = null;
      runFetch(
        deferred
          ? { refresh: false, allowCredentialRefresh: deferred.allowCredentialRefresh }
          : undefined,
      );
    }
  }, [connected, prefs.quotaOrbHidden, runFetch, settingsOpen, invalidate]);

  useEffect(() => {
    if (!popoverOpen) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 60_000);
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        setPopoverOpen(false);
        setRevealed(false);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [popoverOpen]);

  useEffect(
    () => () => {
      cancelRetreat();
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
    },
    [cancelRetreat],
  );

  const dismissAll = useCallback(() => {
    setPopoverOpen(false);
    setRevealed(false);
  }, []);
  const hiddenEntries = useMemo(
    () =>
      prefs.quotaOrbHiddenAccounts.map((entry) => {
        const source = accounts.find((a) => a.remote && a.accountKey === entry.key)?.deviceSources;
        return source ? { ...entry, accountLabel: source } : entry;
      }),
    [accounts, prefs.quotaOrbHiddenAccounts],
  );
  const hiddenKeySet = useMemo(
    () => new Set(hiddenEntries.map((entry) => entry.key)),
    [hiddenEntries],
  );
  const enabledAccounts = useMemo(
    () =>
      orderQuotaOrbAccounts(
        accounts.filter((account) => !hiddenKeySet.has(account.accountKey)),
        prefs.quotaOrbAccountOrder,
      ),
    [accounts, hiddenKeySet, prefs.quotaOrbAccountOrder],
  );
  // Hidden entries keep the orb alive even before any account data arrives (cold start):
  // the neutral manage orb is Web's only recovery entry into the popover's hidden section.
  const orbShown = !prefs.quotaOrbHidden && (accounts.length > 0 || hiddenEntries.length > 0);

  // Track iOS/Android safe-area-inset-top + floating mobile topbar / shortcut tab bar height
  // so docked or dragged mobile orbs never overlap header controls. Desktop (!isMobile) stays 0.
  useEffect(() => {
    if (!isMobile || !orbShown) {
      if (!isMobile) {
        mobileTopClearanceRef.current = 0;
        setMobileTopClearance(0);
      }
      return;
    }

    let rafId: number | null = null;
    const observedHeaders = new Set<HTMLElement>();
    let resizeObserver: ResizeObserver | null = null;

    const updateClearance = (): void => {
      const next = measureMobileTopClearancePx(
        viewportAnchorRef.current,
        viewportRef.current.height,
      );
      mobileTopClearanceRef.current = next;
      setMobileTopClearance((prev) => (prev === next ? prev : next));
    };

    const syncObservedHeaders = (): void => {
      if (!resizeObserver) return;
      const current = new Set(document.querySelectorAll<HTMLElement>(MOBILE_TOP_CHROME_SELECTOR));
      for (const el of observedHeaders) {
        if (!current.has(el)) {
          resizeObserver.unobserve(el);
          observedHeaders.delete(el);
        }
      }
      for (const el of current) {
        if (!observedHeaders.has(el)) {
          resizeObserver.observe(el);
          observedHeaders.add(el);
        }
      }
    };

    const scheduleMeasure = (): void => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        syncObservedHeaders();
        updateClearance();
      });
    };

    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(scheduleMeasure);
      syncObservedHeaders();
    }

    updateClearance();
    scheduleMeasure();

    let mutationObserver: MutationObserver | null = null;
    if (typeof MutationObserver !== "undefined") {
      const root = document.querySelector<HTMLElement>('[data-cx-region="app"]') ?? document.body;
      if (root) {
        mutationObserver = new MutationObserver(() => {
          let needsResync = observedHeaders.size === 0;
          if (!needsResync) {
            for (const el of observedHeaders) {
              if (!el.isConnected) {
                needsResync = true;
                break;
              }
            }
          }
          if (needsResync) scheduleMeasure();
        });
        mutationObserver.observe(root, { childList: true, subtree: true });
      }
    }

    window.addEventListener("resize", scheduleMeasure);
    const visualViewport = window.visualViewport;
    visualViewport?.addEventListener("resize", scheduleMeasure);

    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      window.removeEventListener("resize", scheduleMeasure);
      visualViewport?.removeEventListener("resize", scheduleMeasure);
    };
  }, [isMobile, orbShown]);
  useBackDismiss(
    dockRef,
    orbShown && !settingsOpen && revealed && !popoverOpen && !dragging,
    dismissAll,
  );
  useBackDismiss(popoverRef, orbShown && !settingsOpen && popoverOpen, dismissAll);
  useDismissOnOutsidePointer(dockRef, revealed || popoverOpen, dismissAll, popoverRef, false);

  // Heading detail disambiguates multi-account Harnesses: every loaded account counts on its
  // own (two accounts may share one mailbox and differ only by label), and hidden entries
  // only add to the count when they are not among the loaded ones.
  const duplicateHarnessIds = useMemo(() => {
    const counts = new Map<string, number>();
    const seenKeys = new Set<string>();
    for (const account of accounts) {
      seenKeys.add(account.accountKey);
      counts.set(account.harnessId, (counts.get(account.harnessId) ?? 0) + 1);
    }
    for (const entry of hiddenEntries) {
      if (seenKeys.has(entry.key)) continue;
      counts.set(entry.harnessId, (counts.get(entry.harnessId) ?? 0) + 1);
    }
    const duplicates = new Set<string>();
    for (const [id, count] of counts) {
      if (count > 1) duplicates.add(id);
    }
    return duplicates;
  }, [accounts, hiddenEntries]);

  if (!orbShown) return null;

  const topClearance = isMobile ? mobileTopClearance : 0;
  const anchor = resolveOrbAnchor(
    prefs.quotaOrbPosition,
    viewport.width,
    viewport.height,
    isMobile,
    prefs.hasCustomOrbPosition,
    topClearance,
  );
  const { visible, overflowCount } = selectOrbQuotas(
    enabledAccounts,
    computeMaxVisibleOrbs(viewport.height, isMobile),
  );
  const primary = visible[0];
  // Every account hidden: keep one neutral orb so the popover (and its hidden section)
  // stays reachable; the rail disappearing entirely would strand Web's only recovery entry.
  const allHidden = primary === undefined && hiddenEntries.length > 0;

  const worstTone = worstQuotaTone(enabledAccounts);
  const isRevealed = !dragging && (revealed || popoverOpen);
  const dockMode = dragging
    ? "dragging"
    : popoverOpen
      ? "compact"
      : isRevealed
        ? "expanded"
        : anchor.edge !== null
          ? "tucked"
          : "floating";
  const avoidRightSidebar = shouldAvoidRightSidebarEdge({
    rightSidebarExpanded: isRightSidebarExpanded,
    edge: anchor.edge,
    dockMode,
  });
  const mobileAvoidance = computeMobileOrbAvoidanceState({
    mobileTouch,
    edge: anchor.edge,
    dockMode,
    nonChatPage: !isChatPanelId(activePanelId),
    scrolling: mobileEnv.scrolling,
    keyboardOpen: mobileEnv.keyboardOpen,
    popoverOpen,
    dragging,
  });
  // Keep data readouts (floating & expanded) strictly vertical; only top/bottom tucked or
  // compact icon rails lay horizontally along the top/bottom edge.
  const isHorizontal =
    (dockMode === "tucked" || dockMode === "compact") &&
    (anchor.edge === "top" || anchor.edge === "bottom");
  const displayedOrbs = primary === undefined ? [] : isMobile && popoverOpen ? [primary] : visible;
  const showOverflow =
    overflowCount > 0 &&
    (dockMode === "expanded" || dockMode === "compact" || dockMode === "floating");

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (settingsOpen || event.button !== 0 || popoverOpen) return;
    dragCleanupRef.current?.();
    const rect = dockRef.current?.getBoundingClientRect();
    // Use the collapsed orb gauge for horizontal offset so dragging an expanded readout does not
    // carry its readout width into the collapsed dragging position.
    const gaugeRect = !isHorizontal
      ? dockRef.current?.querySelector(`.${css.orbGauge}`)?.getBoundingClientRect()
      : undefined;
    const rawOffsetX = gaugeRect
      ? gaugeRect.left + gaugeRect.width / 2 - event.clientX
      : rect
        ? rect.left + rect.width / 2 - event.clientX
        : 0;
    const rawOffsetY = rect ? rect.top + rect.height / 2 - event.clientY : 0;
    const maxOffsetY = rect ? Math.max(24, rect.height / 2) : 24;
    const offsetX = Math.max(-24, Math.min(24, rawOffsetX));
    const offsetY = Math.max(-maxOffsetY, Math.min(maxOffsetY, rawOffsetY));
    const pointerId = event.pointerId;
    const startX = event.clientX;
    const startY = event.clientY;
    const startedRecessed = mobileAvoidance.mobileRecessed;
    const startEdge = anchor.edge;
    let lastClientX = startX;
    let lastClientY = startY;
    let currentX = anchor.cx;
    let currentY = anchor.cy;
    let moved = false;
    if (viewportRef.current.width <= MOBILE_BREAKPOINT_PX) {
      mobileTopClearanceRef.current = measureMobileTopClearancePx(
        viewportAnchorRef.current,
        viewportRef.current.height,
      );
    }

    const cleanup = (): void => {
      window.removeEventListener("pointermove", onWindowPointerMove);
      window.removeEventListener("pointerup", onWindowPointerEnd);
      window.removeEventListener("pointercancel", onWindowPointerEnd);
      window.removeEventListener("blur", onWindowBlur);
      if (dragCleanupRef.current === cleanup) {
        dragCleanupRef.current = null;
      }
    };

    const finishDrag = (commit: boolean): void => {
      cleanup();
      if (!moved) return;
      suppressNextClickRef.current = true;
      window.setTimeout(() => {
        suppressNextClickRef.current = false;
      }, 60);
      if (commit) {
        if (
          startedRecessed &&
          isInwardRevealGesture({
            edge: startEdge,
            deltaX: lastClientX - startX,
            deltaY: lastClientY - startY,
          })
        ) {
          setDragging(false);
          setDragCenter(null);
          setRevealed(true);
          return;
        }
        const { width, height } = viewportRef.current;
        const mobileViewport = width <= MOBILE_BREAKPOINT_PX;
        const activeTopClearance = mobileViewport ? mobileTopClearanceRef.current : 0;
        setQuotaOrbPosition(
          buildDroppedOrbPosition(
            currentX,
            currentY,
            width,
            height,
            activeTopClearance,
            mobileViewport,
          ),
        );
      }
      setDragging(false);
      setDragCenter(null);
      setRevealed(false);
    };

    const onWindowPointerMove = (moveEvent: PointerEvent): void => {
      if (moveEvent.pointerId !== pointerId) return;
      lastClientX = moveEvent.clientX;
      lastClientY = moveEvent.clientY;
      const deltaX = moveEvent.clientX - startX;
      const deltaY = moveEvent.clientY - startY;
      if (!moved && Math.hypot(deltaX, deltaY) < DRAG_THRESHOLD_PX) return;
      if (!moved) {
        moved = true;
        cancelRetreat();
        setRevealed(false);
        setDragging(true);
      }
      const { width, height } = viewportRef.current;
      const activeTopClearance = width <= MOBILE_BREAKPOINT_PX ? mobileTopClearanceRef.current : 0;
      const clamped = clampDraggedOrbCenter(
        moveEvent.clientX + offsetX,
        moveEvent.clientY + offsetY,
        width,
        height,
        activeTopClearance,
      );
      currentX = clamped.cx;
      currentY = clamped.cy;
      setDragCenter({ x: clamped.cx, y: clamped.cy });
    };

    const onWindowPointerEnd = (endEvent: PointerEvent): void => {
      if (endEvent.pointerId !== pointerId) return;
      finishDrag(true);
    };

    const onWindowBlur = (): void => {
      finishDrag(true);
    };

    dragCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onWindowPointerMove);
    window.addEventListener("pointerup", onWindowPointerEnd);
    window.addEventListener("pointercancel", onWindowPointerEnd);
    window.addEventListener("blur", onWindowBlur);
  };

  const togglePopover = (): void => {
    setPopoverOpen((open) => {
      const next = !open;
      if (next && Date.now() - lastFetchedAtRef.current >= REFRESH_INTERVAL_MS) {
        runFetch();
      }
      return next;
    });
  };

  const handleOrbClick = (event: React.MouseEvent<HTMLButtonElement>): void => {
    if (settingsOpen) return;
    if (suppressNextClickRef.current) {
      event.preventDefault();
      return;
    }
    cancelRetreat();
    // On touch/coarse pointers without hover, first tap opens the readout list; second tap opens details.
    const isTouchLike =
      typeof window !== "undefined" &&
      window.matchMedia("(hover: none), (pointer: coarse)").matches;
    if (isTouchLike && !isRevealed) {
      setRevealed(true);
      return;
    }
    setRevealed(true);
    togglePopover();
  };

  // The manage orb has no readout tray to expand, so the touch two-tap reveal would leave the
  // first tap without any visible response; it opens the popover directly.
  const handleManageOrbClick = (event: React.MouseEvent<HTMLButtonElement>): void => {
    if (settingsOpen) return;
    if (suppressNextClickRef.current) {
      event.preventDefault();
      return;
    }
    cancelRetreat();
    setRevealed(true);
    togglePopover();
  };

  const openAccounts = (): void => {
    setPopoverOpen(false);
    setRevealed(false);
    openSection("codexhost-accounts");
  };

  const hideOrb = (): void => {
    setPopoverOpen(false);
    setRevealed(false);
    setQuotaOrbHidden(true);
  };

  const hideAccount = (account: OpsAccountQuota): void => {
    // Hidden entries keep their identity so the collapsed section survives reloads; the
    // Harness's observed key set lets passive probes skip it once every account is hidden.
    setQuotaOrbAccountHidden(
      {
        key: account.accountKey,
        harnessId: account.harnessId,
        harnessName: account.harnessName,
        ...(account.accountLabel ? { accountLabel: account.accountLabel } : {}),
        ...(account.plan ? { plan: account.plan } : {}),
      },
      account.harnessId === "codex" || account.remote
        ? undefined
        : localAccounts
            .filter((known) => known.harnessId === account.harnessId)
            .map((known) => known.accountKey),
    );
  };

  const showAccount = (entry: HiddenQuotaOrbAccount): void => {
    setQuotaOrbAccountVisible(entry.key);
    // The account may have skipped probes while hidden; one ordinary read brings it back.
    runFetch({ refresh: false });
  };

  const reorderAccounts = (
    visibleKeys: readonly string[],
    activeKey: string,
    overKey: string,
  ): void => {
    const existingOrder = opsPreferencesStore.getSnapshot().quotaOrbAccountOrder;
    const baseOrder =
      existingOrder.length > 0
        ? existingOrder
        : accounts.filter(isSortableQuotaAccount).map((account) => account.accountKey);
    const nextOrder = reorderQuotaOrbAccountKeys(visibleKeys, baseOrder, activeKey, overKey);
    if (nextOrder === baseOrder) return;
    setQuotaOrbAccountOrder(nextOrder);
  };

  const resetAccountOrder = (): void => {
    resetQuotaOrbAccountOrder();
  };

  const halfOrb = ORB_SIZE_PX / 2;
  // Keep expanded labels inside the viewport even when the orb is floating near the middle.
  const expansionSpace = anchor.alignX === "end" ? anchor.cx : viewport.width - anchor.cx;
  const availableReadout = Math.max(0, expansionSpace - halfOrb - 24);
  // The viewport-height cap can still let a tall rail overflow when the orb docks low; clamp
  // the free-floating anchor so the whole rail (plus its `+N` row) stays on screen.
  const railCount = allHidden ? 1 : displayedOrbs.length;
  const railHeight = railHeightPx(railCount, showOverflow);
  const overflowWidth = showOverflow ? 18 + (String(overflowCount).length + 1) * 7 : 0;
  const horizontalRailWidth = railCount * 28 + Math.max(0, railCount - 1) * 6 + 10 + overflowWidth;
  const minRailTop = isMobile ? Math.max(10, topClearance) : 10;
  const maxRailTop = Math.max(10, viewport.height - railHeight - 10);
  const effectiveMinRailTop = Math.min(minRailTop, maxRailTop);
  const clampedRailTop = clampOrbRailTopPx(anchor.cy, railHeight, viewport.height, minRailTop);
  const maxRailLeft = Math.max(10, viewport.width - horizontalRailWidth - 10);
  const anchorStyle: CSSProperties =
    dragging && dragCenter
      ? {
          left: `${String(dragCenter.x)}px`,
          top: `${String(dragCenter.y)}px`,
        }
      : {
          ...(anchor.edge === "right"
            ? { right: "0px" }
            : anchor.edge === "left"
              ? { left: "0px" }
              : isHorizontal
                ? {
                    left: `${String(
                      Math.min(
                        Math.max(10, Math.round(anchor.cx - horizontalRailWidth / 2)),
                        maxRailLeft,
                      ),
                    )}px`,
                  }
                : anchor.alignX === "end"
                  ? {
                      right: `${String(Math.max(10, Math.round(viewport.width - anchor.cx - halfOrb)))}px`,
                    }
                  : { left: `${String(Math.max(10, Math.round(anchor.cx - halfOrb)))}px` }),
          ...(anchor.edge === "top"
            ? { top: isMobile ? `${String(effectiveMinRailTop)}px` : "0px" }
            : anchor.edge === "bottom"
              ? { bottom: "0px" }
              : {
                  top: `${String(clampedRailTop)}px`,
                }),
        };

  const snapPreviewEdge: QuotaOrbEdge | null =
    dragging && dragCenter
      ? detectOrbSnapEdge(dragCenter.x, dragCenter.y, viewport.width, viewport.height, topClearance)
      : null;

  const snapGuideStyle: CSSProperties | undefined =
    snapPreviewEdge && dragCenter
      ? snapPreviewEdge === "left" || snapPreviewEdge === "right"
        ? {
            top: `${String(
              Math.max(
                Math.max(36, effectiveMinRailTop + 18),
                Math.min(viewport.height - 36, dragCenter.y),
              ),
            )}px`,
          }
        : {
            left: `${String(Math.max(36, Math.min(viewport.width - 36, dragCenter.x)))}px`,
            ...(snapPreviewEdge === "top" && isMobile && topClearance > 0
              ? { top: `${String(effectiveMinRailTop)}px` }
              : {}),
          }
      : undefined;

  const popoverLayout = computeQuotaPopoverLayout(
    anchor,
    viewport.width,
    viewport.height,
    isMobile,
    topClearance,
  );
  const computedPopoverSide: "top" | "bottom" | "left" | "right" =
    anchor.edge === "right"
      ? "left"
      : anchor.edge === "left"
        ? "right"
        : anchor.edge === "top"
          ? "bottom"
          : anchor.edge === "bottom"
            ? "top"
            : anchor.alignX === "end"
              ? "left"
              : "right";
  const computedPopoverStyle: CSSProperties = {
    left: `${String(popoverLayout.left)}px`,
    top: `${String(popoverLayout.top)}px`,
    maxHeight: `${String(popoverLayout.maxHeight)}px`,
  };
  if (popoverOpen) {
    lastPopoverLayoutRef.current = {
      style: computedPopoverStyle,
      side: computedPopoverSide,
    };
  }
  const activePopoverStyle =
    popoverLeaving && lastPopoverLayoutRef.current
      ? lastPopoverLayoutRef.current.style
      : computedPopoverStyle;
  const activePopoverSide =
    popoverLeaving && lastPopoverLayoutRef.current
      ? lastPopoverLayoutRef.current.side
      : computedPopoverSide;

  return (
    <>
      {snapPreviewEdge ? (
        <div
          className={css.edgeSnapGuide}
          data-edge={snapPreviewEdge}
          style={snapGuideStyle}
          aria-hidden="true"
        />
      ) : null}
      <div
        ref={viewportAnchorRef}
        className={css.viewportAnchor}
        data-quota-orb-hidden={settingsOpen || undefined}
        data-mobile-yield={mobileAvoidance.yieldReason ?? undefined}
        data-dragging={dragging || undefined}
        aria-hidden={settingsOpen || mobileAvoidance.yieldReason !== null || undefined}
        style={anchorStyle}
      >
        <div
          ref={dockRef}
          className={css.dock}
          style={
            {
              "--orb-available-readout": `${availableReadout}px`,
            } as CSSProperties
          }
          data-quota-orb="dock"
          data-state={isRevealed ? "revealed" : "tucked"}
          data-mode={dockMode}
          data-edge={anchor.edge ?? "none"}
          data-sidebar-avoid={avoidRightSidebar ? "true" : undefined}
          data-mobile-recessed={mobileAvoidance.mobileRecessed ? "true" : undefined}
          data-align-x={anchor.alignX}
          data-orientation={isHorizontal ? "horizontal" : "vertical"}
          data-count={allHidden ? 1 : displayedOrbs.length}
          data-tone={worstTone}
          data-dragging={dragging || undefined}
          onPointerEnter={(event) => {
            if (settingsOpen || dragging || event.pointerType !== "mouse") return;
            cancelRetreat();
            setRevealed(true);
          }}
          onPointerLeave={(event) => {
            if (event.pointerType !== "mouse" || popoverOpen || dragging) return;
            scheduleRetreat();
          }}
          onPointerDown={handlePointerDown}
        >
          <div
            className={css.dockSurface}
            onClick={(event) => {
              if (!mobileAvoidance.mobileRecessed || settingsOpen) return;
              if (suppressNextClickRef.current) {
                event.preventDefault();
                return;
              }
              event.stopPropagation();
              cancelRetreat();
              setRevealed(true);
            }}
          >
            <div className={css.orbList}>
              {displayedOrbs.map((account) => (
                <QuotaOrbButton
                  key={account.id}
                  account={account}
                  t={t}
                  settingsOpen={settingsOpen}
                  popoverOpen={popoverOpen}
                  onClick={handleOrbClick}
                />
              ))}
              {allHidden ? (
                <button
                  type="button"
                  className={css.orbRow}
                  data-quota-orb-manage=""
                  tabIndex={settingsOpen ? -1 : undefined}
                  aria-haspopup="dialog"
                  aria-expanded={popoverOpen}
                  aria-label={t("opsStrip.orbAllHidden")}
                  title={t("opsStrip.orbAllHidden")}
                  onClick={handleManageOrbClick}
                >
                  <span className={css.orbGauge}>
                    <svg className={css.manageOrbRing} viewBox="0 0 28 28" aria-hidden="true">
                      <circle cx="14" cy="14" r="12.8" />
                    </svg>
                    <UiIcon icon={EyeOffIcon} size={14} className={css.manageOrbIcon} />
                  </span>
                </button>
              ) : null}
            </div>

            {showOverflow ? (
              <button
                type="button"
                className={css.overflowRow}
                tabIndex={settingsOpen ? -1 : undefined}
                aria-label={t("opsStrip.quotasAria")}
                onClick={togglePopover}
              >
                <span>+{overflowCount}</span>
              </button>
            ) : null}
          </div>
        </div>

        {popoverMounted
          ? createPortal(
              <QuotaOrbPopover
                t={t}
                style={activePopoverStyle}
                animateSide={activePopoverSide}
                leaving={popoverLeaving}
                popoverRef={popoverRef}
                locale={locale}
                nowMs={nowMs}
                refreshing={refreshing || readingRemote}
                enabledAccounts={enabledAccounts}
                hiddenEntries={hiddenEntries}
                duplicateHarnessIds={duplicateHarnessIds}
                allHidden={allHidden}
                runFetch={runFetch}
                hideOrb={hideOrb}
                hideAccount={hideAccount}
                showAccount={showAccount}
                hasCustomOrder={prefs.quotaOrbAccountOrder.length > 0}
                reorderAccounts={reorderAccounts}
                resetAccountOrder={resetAccountOrder}
                openAccounts={openAccounts}
              />,
              document.body,
            )
          : null}
      </div>
    </>
  );
}
