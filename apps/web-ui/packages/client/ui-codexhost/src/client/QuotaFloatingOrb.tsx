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
import { useDismissOnOutsidePointer } from "@deepseek-ai/dsh-client-ui-primitives";
import {
  formatAccountCreditsCompactCountdown,
  type HarnessAccountInspectResult,
} from "@codexhost/shared-contracts";
import { opsStripApi } from "./api.ts";
import {
  opsPreferencesStore,
  setQuotaOrbHidden,
  setQuotaOrbTopRatio,
} from "./ops-preferences-store.ts";
import {
  computeClampedOrbTopPx,
  computeQuotaPopoverLayout,
  formatCompactBalance,
  formatCompactPercent,
  reconcileFetchedAccountQuotas,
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
}

type QuotaFloatingOrbProps = PropsLocale<"codexhostImport"> & QuotaFloatingOrbFace;

const INITIAL_FETCH_DELAY_MS = 1_500;
const REFRESH_INTERVAL_MS = 12 * 60_000;
const RPC_TIMEOUT_MS = 12_000;
const HOVER_RETREAT_DELAY_MS = 340;
const DRAG_THRESHOLD_PX = 6;
const RING_RADIUS = 13.5;

function withTimeout(signal: AbortSignal): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(RPC_TIMEOUT_MS)]);
}

async function fetchAccountQuotas(
  signal: AbortSignal,
  locale: string,
  labels: OpsQuotaPeriodLabels,
  refresh: boolean,
): Promise<AccountQuotaFetchOutcome> {
  const [codexSettled, sourcesSettled] = await Promise.allSettled([
    (async (): Promise<CodexAccountQuotaInput[]> => {
      const list = await opsStripApi.listCodexAccounts(withTimeout(signal));
      if (signal.aborted || list.accounts.length === 0) return [];
      const inspected = await Promise.allSettled(
        list.accounts.map(async (account) => {
          const usage = await opsStripApi.inspectCodexAccountUsage(
            account.accountId,
            withTimeout(signal),
            refresh,
          );
          return { account, usage };
        }),
      );
      const values = inspected.flatMap((entry) =>
        entry.status === "fulfilled" ? [entry.value] : [],
      );
      if (values.length === 0) throw new Error("Codex account usage inspect failed");
      return values;
    })(),
    (async (): Promise<HarnessAccountInspectResult[]> => {
      const { sources } = await opsStripApi.listHarnessAccountSources(withTimeout(signal));
      if (signal.aborted || sources.length === 0) return [];
      const inspected = await Promise.allSettled(
        sources.map((source) =>
          opsStripApi.inspectHarnessAccount(source.harnessId, withTimeout(signal), refresh),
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

export function QuotaFloatingOrb({ connection, openSection, t }: QuotaFloatingOrbProps) {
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
  const [dragTopPx, setDragTopPx] = useState<number | null>(null);
  const [viewport, setViewport] = useState(() => ({
    width: typeof window === "undefined" ? 1440 : window.innerWidth,
    height: typeof window === "undefined" ? 900 : window.innerHeight,
  }));
  const [nowMs, setNowMs] = useState(() => Date.now());

  const activeControllerRef = useRef<AbortController | null>(null);
  const connectedRef = useRef(connected);
  connectedRef.current = connected;
  const lastFetchedAtRef = useRef(0);
  const prevSettingsOpenRef = useRef(settingsOpen);
  const retreatTimerRef = useRef<number | null>(null);
  const dockRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const dragStateRef = useRef<{
    pointerId: number;
    startY: number;
    startTop: number;
    currentTop: number;
    moved: boolean;
  } | null>(null);
  const suppressNextClickRef = useRef(false);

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

  const runFetch = useCallback(
    (options?: { readonly refresh?: boolean }) => {
      if (!connectedRef.current || opsPreferencesStore.getSnapshot().quotaOrbHidden) return;
      activeControllerRef.current?.abort();
      const controller = new AbortController();
      activeControllerRef.current = controller;
      setRefreshing(true);
      void fetchAccountQuotas(controller.signal, locale, periodLabels, options?.refresh === true)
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
            setRefreshing(false);
          } else if (activeControllerRef.current === null) {
            setRefreshing(false);
          }
        });
    },
    [locale, periodLabels],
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
      setRefreshing(false);
    };
  }, [connected, prefs.quotaOrbHidden, runFetch]);

  useEffect(() => {
    const wasOpen = prevSettingsOpenRef.current;
    prevSettingsOpenRef.current = settingsOpen;
    if (settingsOpen) {
      setPopoverOpen(false);
      setRevealed(false);
      return;
    }
    if (wasOpen && connected && !prefs.quotaOrbHidden && document.visibilityState === "visible") {
      runFetch();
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

  useEffect(() => () => cancelRetreat(), [cancelRetreat]);

  const dismissAll = useCallback(() => {
    setPopoverOpen(false);
    setRevealed(false);
  }, []);
  useDismissOnOutsidePointer(dockRef, revealed || popoverOpen, dismissAll, popoverRef);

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

  if (prefs.quotaOrbHidden || accounts.length === 0) return null;

  const isMobile = viewport.width <= 640;
  const topPx =
    dragTopPx ??
    computeClampedOrbTopPx(
      prefs.quotaOrbTopRatio,
      viewport.height,
      isMobile,
      prefs.hasCustomOrbPosition,
    );
  const { visible, overflowCount } = selectOrbQuotas(accounts, 3);
  const primary = visible[0];
  if (!primary) return null;

  const worstTone = worstQuotaTone(accounts);
  const isRevealed = revealed || popoverOpen;
  const displayedOrbs = isRevealed && !(isMobile && popoverOpen) ? visible : [primary];

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (settingsOpen || event.button !== 0 || popoverOpen) return;
    dragStateRef.current = {
      pointerId: event.pointerId,
      startY: event.clientY,
      startTop: topPx,
      currentTop: topPx,
      moved: false,
    };
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const drag = dragStateRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const deltaY = event.clientY - drag.startY;
    if (!drag.moved && Math.abs(deltaY) < DRAG_THRESHOLD_PX) return;
    if (!drag.moved) {
      drag.moved = true;
      setDragging(true);
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Ignore if capture is unavailable.
      }
    }
    const nextTop = computeClampedOrbTopPx(
      (drag.startTop + deltaY) / Math.max(1, viewport.height),
      viewport.height,
      isMobile,
      true,
    );
    drag.currentTop = nextTop;
    setDragTopPx(nextTop);
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const drag = dragStateRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragStateRef.current = null;
    if (drag.moved) {
      suppressNextClickRef.current = true;
      window.setTimeout(() => {
        suppressNextClickRef.current = false;
      }, 60);
      setQuotaOrbTopRatio(drag.currentTop / Math.max(1, viewport.height));
      setDragging(false);
      setDragTopPx(null);
    }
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
    // On touch/coarse pointers without hover, first tap glides out the orbs; second tap opens details.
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

  const popoverLayout = computeQuotaPopoverLayout(topPx, viewport.height, isMobile);
  const popoverStyle: CSSProperties = {
    right: `${String(popoverLayout.right)}px`,
    top: `${String(popoverLayout.top)}px`,
    maxHeight: `${String(popoverLayout.maxHeight)}px`,
  };

  return (
    <div
      className={css.viewportAnchor}
      data-quota-orb-hidden={settingsOpen || undefined}
      aria-hidden={settingsOpen || undefined}
      style={{ top: `${String(topPx)}px` }}
    >
      <div
        ref={dockRef}
        className={css.dock}
        data-quota-orb="dock"
        data-state={isRevealed ? "revealed" : "tucked"}
        data-tone={worstTone}
        data-dragging={dragging || undefined}
        onPointerEnter={(event) => {
          if (settingsOpen || event.pointerType !== "mouse") return;
          cancelRetreat();
          setRevealed(true);
        }}
        onPointerLeave={(event) => {
          if (event.pointerType !== "mouse" || popoverOpen || dragging) return;
          scheduleRetreat();
        }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
      >
        <div className={css.dockTrack}>
          {displayedOrbs.map((account, index) => {
            const tightest = account.tightest;
            const tone = tightest?.tone ?? "normal";
            const remaining = tightest?.remainingPercent ?? 100;
            const valueText = tightest
              ? formatCompactPercent(remaining)
              : account.balance
                ? formatCompactBalance(account.balance, locale)
                : "";
            return (
              <div
                key={account.id}
                className={css.orbItem}
                data-tone={tone}
                style={
                  {
                    "--orb-item-tone": toneCssVar(tone),
                    "--orb-item-index": index,
                  } as CSSProperties
                }
              >
                {isRevealed && !popoverOpen ? (
                  <span className={css.orbTag} aria-hidden="true">
                    <span className={css.orbTagName}>{account.shortName}</span>
                    <span className={css.orbTagValue}>{valueText}</span>
                  </span>
                ) : null}
                <button
                  type="button"
                  className={css.orbButton}
                  data-quota-orb-button={account.harnessId}
                  tabIndex={settingsOpen ? -1 : undefined}
                  aria-haspopup="dialog"
                  aria-expanded={popoverOpen}
                  aria-label={`${account.harnessName} ${t("usage.quota.remaining")} ${valueText}`}
                  onClick={handleOrbClick}
                >
                  <svg className={css.orbRing} viewBox="0 0 36 36" aria-hidden="true">
                    <circle className={css.orbRingTrack} cx="18" cy="18" r={RING_RADIUS} />
                    {tightest ? (
                      <circle
                        className={css.orbRingArc}
                        cx="18"
                        cy="18"
                        r={RING_RADIUS}
                        pathLength="100"
                        strokeDasharray={`${Math.max(8, remaining)} 100`}
                        transform="rotate(-90 18 18)"
                      />
                    ) : null}
                  </svg>
                  <span className={css.orbIcon} aria-hidden="true">
                    <RoleHarnessIcon harnessId={account.harnessId} size={14} />
                  </span>
                </button>
              </div>
            );
          })}

          {isRevealed && overflowCount > 0 ? (
            <button
              type="button"
              className={css.overflowBead}
              tabIndex={settingsOpen ? -1 : undefined}
              aria-label={t("opsStrip.quotasAria")}
              onClick={togglePopover}
            >
              +{overflowCount}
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
  );
}
