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
import type { ConnectionHandle } from "@deepseek-ai/dsh-client-connection/client";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import { useBackDismiss, useDismissOnOutsidePointer } from "@deepseek-ai/dsh-client-ui-primitives";
import {
  formatAccountCreditsCompactCountdown,
  type HarnessAccountInspectResult,
} from "@codexhost/shared-contracts";
import { opsStripApi } from "./api.ts";
import { publishOrbLiveQuota, subscribeLiveQuota } from "./live-quota-store.ts";
import {
  opsPreferencesStore,
  setQuotaOrbHidden,
  setQuotaOrbPosition,
  type QuotaOrbEdge,
} from "./ops-preferences-store.ts";
import {
  ORB_SIZE_PX,
  buildDroppedOrbPosition,
  clampDraggedOrbCenter,
  computeQuotaPopoverLayout,
  detectOrbSnapEdge,
  formatCompactBalance,
  formatCompactPercent,
  mergeLiveQuotaCredits,
  reconcileFetchedAccountQuotas,
  resolveOrbAnchor,
  selectOrbQuotas,
  summarizeAccountQuotas,
  worstQuotaTone,
  type AccountQuotaFetchOutcome,
  type CodexAccountQuotaInput,
  type OpsAccountQuota,
  type OpsQuotaPeriodLabels,
  type QuotaTone,
} from "./ops-strip-model.ts";
import { RoleHarnessIcon } from "./roles/RoleHarnessIcon.tsx";
import { settingsOpenStore } from "./settings-open-store.ts";
import css from "./QuotaFloatingOrb.module.css";

export interface QuotaFloatingOrbFace {
  connection: Pick<ConnectionHandle, "state">;
  openSection: (id: string) => void;
  /** Subscribe to Host notifications that a Harness Account cache was refreshed. */
  subscribeHarnessAccountsChanged: (listener: () => void) => () => void;
}

type QuotaFloatingOrbProps = PropsLocale<"codexhostImport"> & QuotaFloatingOrbFace;

const INITIAL_FETCH_DELAY_MS = 2_500;
const REFRESH_INTERVAL_MS = 12 * 60_000;
const QUOTA_INSPECT_CONCURRENCY = 2;
const RPC_TIMEOUT_MS = 12_000;
const HOVER_RETREAT_DELAY_MS = 80;
const DRAG_THRESHOLD_PX = 6;
const RING_RADIUS = 12.2;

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
): Promise<AccountQuotaFetchOutcome> {
  const gate = createConcurrencyGate(QUOTA_INSPECT_CONCURRENCY);
  const [codexSettled, sourcesSettled] = await Promise.allSettled([
    (async (): Promise<CodexAccountQuotaInput[]> => {
      let list = await gate(() =>
        runWithTimeout(signal, (timeoutSignal) =>
          refresh
            ? opsStripApi.refreshCodexAccounts(timeoutSignal)
            : opsStripApi.listCodexAccounts(timeoutSignal),
        ),
      );
      if (!signal.aborted && !refresh && list.accounts.length === 0) {
        list = await gate(() =>
          runWithTimeout(signal, (timeoutSignal) =>
            opsStripApi.refreshCodexAccounts(timeoutSignal),
          ),
        );
      }
      if (signal.aborted || list.accounts.length === 0) return [];
      const inspected = await Promise.allSettled(
        list.accounts.map((account) =>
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
      const inspected = await Promise.allSettled(
        sources.map((source) =>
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
  if (codexOk && codexSettled.value.length === 1) {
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
      if (reported.length === 1 && reported[0]?.credits) {
        publishOrbLiveQuota({
          harnessId: inspection.harnessId,
          harnessName: inspection.harnessName,
          accountCredits: reported[0].credits,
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
  return { codexOk, harnessOk, accounts };
}

function toneCssVar(tone: QuotaTone): string {
  if (tone === "critical") return "var(--orb-tone-critical)";
  if (tone === "warn") return "var(--orb-tone-warn)";
  return "var(--orb-tone-normal)";
}

function accountHeadingDetail(
  account: OpsAccountQuota,
  duplicateHarnessIds: ReadonlySet<string>,
): string | undefined {
  if (duplicateHarnessIds.has(account.harnessId) && account.accountLabel) {
    return account.accountLabel;
  }
  return account.plan;
}

export function QuotaFloatingOrb({
  connection,
  openSection,
  subscribeHarnessAccountsChanged,
  t,
}: QuotaFloatingOrbProps) {
  const connected =
    useSyncExternalStore(connection.state.subscribe, connection.state.getSnapshot) === "connected";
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
      sevenDay: t("usage.plan.sevenDay"),
      sevenDayShort: t("usage.plan.sevenDay.short"),
      weekly: t("usage.plan.weekly"),
      weeklyShort: t("usage.plan.weekly.short"),
      monthly: t("usage.plan.monthly"),
      monthlyShort: t("usage.plan.monthly.short"),
      fallback: t("usage.group.quota"),
    }),
    [t],
  );

  const [accounts, setAccounts] = useState<readonly OpsAccountQuota[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [revealed, setRevealed] = useState(false);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [dragCenter, setDragCenter] = useState<{ readonly x: number; readonly y: number } | null>(
    null,
  );
  const [viewport, setViewport] = useState(() => ({
    width: typeof window === "undefined" ? 1440 : window.innerWidth,
    height: typeof window === "undefined" ? 900 : window.innerHeight,
  }));
  const [nowMs, setNowMs] = useState(() => Date.now());

  const activeControllerRef = useRef<AbortController | null>(null);
  const refreshInFlightRef = useRef(false);
  const connectedRef = useRef(connected);
  connectedRef.current = connected;
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;
  const lastFetchedAtRef = useRef(0);
  const prevSettingsOpenRef = useRef(settingsOpen);
  const retreatTimerRef = useRef<number | null>(null);
  const dockRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const suppressNextClickRef = useRef(false);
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
      void fetchAccountQuotas(
        controller.signal,
        locale,
        periodLabels,
        options?.refresh === true,
        options?.allowCredentialRefresh !== false,
      )
        .then((outcome) => {
          if (controller.signal.aborted) return;
          if (outcome.codexOk && outcome.harnessOk) {
            lastFetchedAtRef.current = Date.now();
          }
          setAccounts((previous) => reconcileFetchedAccountQuotas(previous, outcome).accounts);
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
    [locale, periodLabels, deferRead],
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
      if (Date.now() - lastFetchedAtRef.current >= REFRESH_INTERVAL_MS) {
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
      setAccounts((previous) => mergeLiveQuotaCredits(previous, entry, locale, periodLabels));
    });
  }, [locale, periodLabels]);

  useEffect(() => {
    const wasOpen = prevSettingsOpenRef.current;
    prevSettingsOpenRef.current = settingsOpen;
    if (settingsOpen) {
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
  }, [connected, prefs.quotaOrbHidden, runFetch, settingsOpen]);

  useEffect(() => {
    if (!popoverOpen) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 60_000);
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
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
  const orbShown = !prefs.quotaOrbHidden && accounts.length > 0;
  useBackDismiss(
    dockRef,
    orbShown && !settingsOpen && revealed && !popoverOpen && !dragging,
    dismissAll,
  );
  useBackDismiss(popoverRef, orbShown && !settingsOpen && popoverOpen, dismissAll);
  useDismissOnOutsidePointer(dockRef, revealed || popoverOpen, dismissAll, popoverRef, false);

  const duplicateHarnessIds = useMemo(() => {
    const counts = new Map<string, number>();
    for (const account of accounts) {
      counts.set(account.harnessId, (counts.get(account.harnessId) ?? 0) + 1);
    }
    const duplicates = new Set<string>();
    for (const [id, count] of counts) {
      if (count > 1) duplicates.add(id);
    }
    return duplicates;
  }, [accounts]);

  if (!orbShown) return null;

  const isMobile = viewport.width <= 640;
  const anchor = resolveOrbAnchor(
    prefs.quotaOrbPosition,
    viewport.width,
    viewport.height,
    isMobile,
    prefs.hasCustomOrbPosition,
  );
  const { visible, overflowCount } = selectOrbQuotas(accounts, 3);
  const primary = visible[0];
  if (!primary) return null;

  const worstTone = worstQuotaTone(accounts);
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
  // Keep data readouts (floating & expanded) strictly vertical; only top/bottom tucked or
  // compact icon rails lay horizontally along the top/bottom edge.
  const isHorizontal =
    (dockMode === "tucked" || dockMode === "compact") &&
    (anchor.edge === "top" || anchor.edge === "bottom");
  const displayedOrbs = isMobile && popoverOpen ? [primary] : visible;
  const showValue = dockMode === "expanded";
  const showOverflow =
    overflowCount > 0 &&
    (dockMode === "expanded" || dockMode === "compact" || dockMode === "floating");

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (settingsOpen || event.button !== 0 || popoverOpen) return;
    dragCleanupRef.current?.();
    const rect = dockRef.current?.getBoundingClientRect();
    const rawOffsetX = rect ? rect.left + rect.width / 2 - event.clientX : 0;
    const rawOffsetY = rect ? rect.top + rect.height / 2 - event.clientY : 0;
    const offsetX = Math.max(-24, Math.min(24, rawOffsetX));
    const offsetY = Math.max(-24, Math.min(24, rawOffsetY));
    const pointerId = event.pointerId;
    const startX = event.clientX;
    const startY = event.clientY;
    let currentX = anchor.cx;
    let currentY = anchor.cy;
    let moved = false;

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
        const { width, height } = viewportRef.current;
        setQuotaOrbPosition(buildDroppedOrbPosition(currentX, currentY, width, height));
      }
      setDragging(false);
      setDragCenter(null);
      setRevealed(false);
    };

    const onWindowPointerMove = (moveEvent: PointerEvent): void => {
      if (moveEvent.pointerId !== pointerId) return;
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
      const clamped = clampDraggedOrbCenter(
        moveEvent.clientX + offsetX,
        moveEvent.clientY + offsetY,
        width,
        height,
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

  const halfOrb = ORB_SIZE_PX / 2;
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
              : anchor.alignX === "end"
                ? {
                    right: `${String(Math.max(10, Math.round(viewport.width - anchor.cx - halfOrb)))}px`,
                  }
                : { left: `${String(Math.max(10, Math.round(anchor.cx - halfOrb)))}px` }),
          ...(anchor.edge === "top"
            ? { top: "0px" }
            : anchor.edge === "bottom"
              ? { bottom: "0px" }
              : anchor.alignY === "end"
                ? {
                    bottom: `${String(Math.max(10, Math.round(viewport.height - anchor.cy - halfOrb)))}px`,
                  }
                : { top: `${String(Math.max(10, Math.round(anchor.cy - halfOrb)))}px` }),
        };

  const snapPreviewEdge: QuotaOrbEdge | null =
    dragging && dragCenter
      ? detectOrbSnapEdge(dragCenter.x, dragCenter.y, viewport.width, viewport.height)
      : null;

  const snapGuideStyle: CSSProperties | undefined =
    snapPreviewEdge && dragCenter
      ? snapPreviewEdge === "left" || snapPreviewEdge === "right"
        ? {
            top: `${String(Math.max(36, Math.min(viewport.height - 36, dragCenter.y)))}px`,
          }
        : {
            left: `${String(Math.max(36, Math.min(viewport.width - 36, dragCenter.x)))}px`,
          }
      : undefined;

  const popoverLayout = computeQuotaPopoverLayout(
    anchor,
    viewport.width,
    viewport.height,
    isMobile,
  );
  const popoverStyle: CSSProperties = {
    left: `${String(popoverLayout.left)}px`,
    top: `${String(popoverLayout.top)}px`,
    maxHeight: `${String(popoverLayout.maxHeight)}px`,
  };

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
        className={css.viewportAnchor}
        data-quota-orb-hidden={settingsOpen || undefined}
        data-dragging={dragging || undefined}
        aria-hidden={settingsOpen || undefined}
        style={anchorStyle}
      >
        <div
          ref={dockRef}
          className={css.dock}
          data-quota-orb="dock"
          data-state={isRevealed ? "revealed" : "tucked"}
          data-mode={dockMode}
          data-edge={anchor.edge ?? "none"}
          data-align-x={anchor.alignX}
          data-orientation={isHorizontal ? "horizontal" : "vertical"}
          data-count={displayedOrbs.length}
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
          <div className={css.dockSurface}>
            <div className={css.orbList}>
              {displayedOrbs.map((account, index) => {
                const tightest = account.tightest;
                const tone = tightest?.tone ?? "normal";
                const remaining = tightest?.remainingPercent ?? 100;
                const arcLength = remaining <= 0 ? 0 : Math.max(2.5, remaining);
                const valueText = tightest
                  ? formatCompactPercent(remaining)
                  : account.balance
                    ? formatCompactBalance(account.balance, locale)
                    : "";
                return (
                  <button
                    key={account.id}
                    type="button"
                    className={css.orbRow}
                    data-quota-orb-button={account.harnessId}
                    data-tone={tone}
                    tabIndex={settingsOpen ? -1 : undefined}
                    aria-haspopup="dialog"
                    aria-expanded={popoverOpen}
                    aria-label={`${account.harnessName} ${t("usage.quota.remaining")} ${valueText}`}
                    style={
                      {
                        "--orb-item-tone": toneCssVar(tone),
                        "--orb-item-index": index,
                      } as CSSProperties
                    }
                    onClick={handleOrbClick}
                  >
                    <span className={css.orbGauge} aria-hidden="true">
                      <svg className={css.orbRing} viewBox="0 0 28 28">
                        <circle className={css.orbRingTrack} cx="14" cy="14" r={RING_RADIUS} />
                        {tightest && arcLength > 0 ? (
                          <circle
                            className={css.orbRingArc}
                            cx="14"
                            cy="14"
                            r={RING_RADIUS}
                            pathLength="100"
                            strokeDasharray={`${arcLength} 100`}
                            transform="rotate(-90 14 14)"
                          />
                        ) : null}
                      </svg>
                      <span className={css.orbIcon}>
                        <RoleHarnessIcon harnessId={account.harnessId} size={15} />
                      </span>
                    </span>
                    <span className={css.orbValueSlot} aria-hidden={!showValue}>
                      <span className={css.orbValue}>{valueText}</span>
                    </span>
                  </button>
                );
              })}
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

        {popoverOpen
          ? createPortal(
              <div
                ref={popoverRef}
                className={css.popover}
                data-quota-orb-popover=""
                role="dialog"
                aria-label={t("opsStrip.popoverTitle")}
                style={popoverStyle}
              >
                <div className={css.popoverHeader}>
                  <div className={css.popoverTitleGroup}>
                    <span className={css.popoverTitle}>{t("opsStrip.popoverTitle")}</span>
                    <span className={css.popoverHint}>{t("usage.quota.remaining")}</span>
                  </div>
                  <div className={css.popoverHeaderActions}>
                    <button
                      type="button"
                      className={css.iconAction}
                      data-spinning={refreshing || undefined}
                      aria-label={t("opsStrip.refresh")}
                      title={t("opsStrip.refresh")}
                      disabled={refreshing}
                      onClick={() => runFetch({ refresh: true })}
                    >
                      <svg viewBox="0 0 16 16" aria-hidden="true">
                        <path d="M13.5 8a5.5 5.5 0 1 1-1.35-3.61M13.5 2.75v2.75h-2.75" />
                      </svg>
                    </button>
                    <button type="button" className={css.linkAction} onClick={openAccounts}>
                      <span>{t("opsStrip.manageAccounts")}</span>
                      <svg className={css.chevron} viewBox="0 0 12 12" aria-hidden="true">
                        <path d="M4.5 2.75L7.75 6 4.5 9.25" />
                      </svg>
                    </button>
                  </div>
                </div>

                <div className={css.accountList}>
                  {accounts.map((account) => {
                    const detail = accountHeadingDetail(account, duplicateHarnessIds);
                    return (
                      <section key={account.id} className={css.accountBlock}>
                        <div className={css.accountHead}>
                          <span className={css.accountIcon} aria-hidden="true">
                            <RoleHarnessIcon harnessId={account.harnessId} size={14} />
                          </span>
                          <span className={css.accountName}>{account.harnessName}</span>
                          {detail ? <span className={css.accountMeta}>{detail}</span> : null}
                        </div>

                        {account.windows.length > 0 ? (
                          <div className={css.windowList}>
                            {account.windows.map((window, index) => {
                              const resetCountdown =
                                window.resetsAt === undefined
                                  ? null
                                  : formatAccountCreditsCompactCountdown(
                                      window.resetsAt,
                                      locale,
                                      nowMs,
                                    );
                              const labelText = window.scopeLabel
                                ? `${window.scopeLabel} · ${window.label}`
                                : window.label;
                              return (
                                <div
                                  key={`${window.scopeLabel ?? ""}:${window.label}:${String(index)}`}
                                  className={css.windowRow}
                                  data-tone={window.tone}
                                  style={
                                    { "--orb-row-tone": toneCssVar(window.tone) } as CSSProperties
                                  }
                                >
                                  <div className={css.windowMeta}>
                                    <span className={css.windowLabelGroup}>
                                      <span className={css.windowLabel}>{labelText}</span>
                                      {resetCountdown ? (
                                        <span className={css.windowReset}>{resetCountdown}</span>
                                      ) : null}
                                    </span>
                                    <span className={css.windowValue}>
                                      {window.emptyCap
                                        ? "—"
                                        : formatCompactPercent(window.remainingPercent)}
                                    </span>
                                  </div>
                                  <div
                                    className={css.progressTrack}
                                    role="progressbar"
                                    aria-label={`${account.harnessName} ${labelText}`}
                                    aria-valuemin={0}
                                    aria-valuemax={100}
                                    aria-valuenow={Math.round(window.remainingPercent)}
                                  >
                                    <span
                                      className={css.progressFill}
                                      style={{
                                        width: window.emptyCap
                                          ? "0%"
                                          : `${Math.min(100, Math.max(0, window.remainingPercent))}%`,
                                      }}
                                    />
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        ) : null}

                        {account.balance ? (
                          <div className={css.balanceRow}>
                            <span className={css.windowLabel}>
                              {account.balance.label ?? t("opsStrip.balance")}
                            </span>
                            <span className={css.balanceValue}>
                              {formatCompactBalance(account.balance, locale)}
                            </span>
                          </div>
                        ) : null}
                      </section>
                    );
                  })}
                </div>

                <div className={css.popoverFooter}>
                  <span className={css.dragHint}>{t("opsStrip.orbDragHint")}</span>
                  <button
                    type="button"
                    className={css.muteAction}
                    data-quota-orb-hide=""
                    onClick={hideOrb}
                  >
                    {t("opsStrip.orbHide")}
                  </button>
                </div>
              </div>,
              document.body,
            )
          : null}
      </div>
    </>
  );
}
