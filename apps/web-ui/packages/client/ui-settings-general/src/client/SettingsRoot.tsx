/**
 * Settings shell root: the sidebar-foot trigger row plus the centered modal
 * panel (figma 2552:26025, 760x500) with the section nav rail. The shell is
 * a pure composition face — slot-owned text (trigger label, panel title,
 * close label, sections) arrives from registrants through slots; accessible
 * names resolve from localized content (trigger: shell locale; dialog:
 * aria-labelledby the title node; close: visually-hidden slot text). Modal
 * open state and the active section id belong to the declared owner store;
 * the onboarding coordinator mounts exactly one ordered registrant while the
 * sessions-derived empty-Hero fact is active. Visible dialog chrome belongs
 * to the step, so a mounted-but-deciding step paints nothing here.
 */
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import {
  ConnectionIndicator,
  SlidingListHighlight,
  Tooltip,
  useModalLayer,
  usePresenceExit,
  IconChevronLeftOutlineRegular,
  IconChevronRightOutlineRegular,
  IconCloseOutlineRegular,
  IconSearchOutlineRegular,
  IconSettingsAboutOutline,
  IconSettingsAccountsOutline,
  IconSettingsAgentsOutline,
  IconSettingsAppearanceOutline,
  IconSettingsDelegationOutline,
  IconSettingsExtensionsOutline,
  IconSettingsOutlineMedium,
  IconSettingsRemoteOutline,
  IconSettingsResourcesOutline,
  IconSettingsUpdatesOutline,
  IconSettingsUsageOutline,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { ConnectionIndicatorState } from "@deepseek-ai/dsh-client-ui-primitives";
import type { SlotBadge } from "@deepseek-ai/dsh-client-ui-slots";
import type { SettingsKey } from "./locales.ts";
import type { SettingsRootComponentProps, SettingsSectionRow } from "./shell-contract.ts";
import { filterSettingsGroups, type SettingsNavGroupBucket } from "./settings-search.ts";
import { GeneralItemRenderProvider } from "./general-item-context.ts";
import css from "./SettingsRoot.module.css";
import { DesktopUpdateIndicator } from "./DesktopUpdateIndicator.tsx";
import { NativeSettingsHost } from "./NativeSettingsHost.tsx";
import { getNativeSettingsBridge } from "./native-settings.ts";

const RECOVERY_CONFIRMATION_MS = 2_000;
const SETTINGS_MODAL_EXIT_MS = 140;

/** Delay before showing the connecting pill so sub-second network blips stay quiet. */
const CONNECTING_SHOW_DELAY_MS = 1_500;

/** Minimum visible time for the connecting pill once shown; shorter flashes read as flicker. */
const CONNECTING_MIN_VISIBLE_MS = 800;

const NAV_GROUP_ORDER = ["preferences", "agents", "connectivity", "system", "extensions"] as const;

type NavGroupKey = (typeof NAV_GROUP_ORDER)[number];

const NAV_GROUP_LABELS: Record<NavGroupKey, SettingsKey> = {
  preferences: "group.preferences",
  agents: "group.agents",
  connectivity: "group.connectivity",
  system: "group.system",
  extensions: "group.extensions",
};

const noopSubscribe = () => () => {};
const getFalse = () => false;

function isNavGroupKey(value: string): value is NavGroupKey {
  return Object.hasOwn(NAV_GROUP_LABELS, value);
}

/** Resolve the section icon from slot metadata. */
function renderNavIcon(row: SettingsSectionRow) {
  const icon = row.icon ?? (row.id.startsWith("cx-ext-settings:") ? "extensions" : "settings");
  switch (icon) {
    case "appearance":
      return <IconSettingsAppearanceOutline className={css.navIcon} size={16} />;
    case "agents":
      return <IconSettingsAgentsOutline className={css.navIcon} size={16} />;
    case "delegation":
      return <IconSettingsDelegationOutline className={css.navIcon} size={16} />;
    case "accounts":
      return <IconSettingsAccountsOutline className={css.navIcon} size={16} />;
    case "usage":
      return <IconSettingsUsageOutline className={css.navIcon} size={16} />;
    case "resources":
      return <IconSettingsResourcesOutline className={css.navIcon} size={16} />;
    case "remote":
      return <IconSettingsRemoteOutline className={css.navIcon} size={16} />;
    case "updates":
      return <IconSettingsUpdatesOutline className={css.navIcon} size={16} />;
    case "about":
      return <IconSettingsAboutOutline className={css.navIcon} size={16} />;
    case "extensions":
      return <IconSettingsExtensionsOutline className={css.navIcon} size={16} />;
    default:
      return <IconSettingsOutlineMedium className={css.navIcon} size={16} />;
  }
}

function NavBadge({ badge, label }: { badge: SlotBadge | undefined; label: string }) {
  const observable = typeof badge === "object" && badge !== null ? badge : undefined;
  const observed = useSyncExternalStore(
    observable ? observable.subscribe : noopSubscribe,
    observable ? observable.getSnapshot : getFalse,
  );
  const visible = typeof badge === "boolean" ? badge : observed;
  if (!visible) return null;
  return (
    <>
      <span className={css.navBadge} aria-hidden="true" />
      <span className={css.hiddenLabel}>{label}</span>
    </>
  );
}

function groupSections(
  rows: readonly SettingsSectionRow[],
  t: SettingsRootComponentProps["t"],
): readonly SettingsNavGroupBucket[] {
  const buckets = new Map<string, SettingsSectionRow[]>();
  for (const row of rows) {
    const groupKey = row.group ?? (row.id.startsWith("cx-ext-settings:") ? "extensions" : "other");
    const list = buckets.get(groupKey);
    if (list) list.push(row);
    else buckets.set(groupKey, [row]);
  }
  const orderedKeys: string[] = [];
  for (const key of NAV_GROUP_ORDER) {
    if (buckets.has(key)) orderedKeys.push(key);
  }
  for (const key of buckets.keys()) {
    if (!orderedKeys.includes(key)) orderedKeys.push(key);
  }
  return orderedKeys.map((key) => ({
    key,
    label: isNavGroupKey(key) ? t(NAV_GROUP_LABELS[key]) : undefined,
    rows: buckets.get(key) ?? [],
  }));
}

type PanelProps = {
  open: boolean;
  leaving: boolean;
  rows: readonly SettingsSectionRow[];
  t: SettingsRootComponentProps["t"];
  renderSlot: SettingsRootComponentProps["renderSlot"];
  activeId: string | undefined;
  onSelect: (id: string) => void;
  onClose: () => void;
};

/**
 * Body-portaled modal layer: full-viewport mask + centered panel. Close paths: the
 * header button, a mask click, and document-level Escape (mounted only while
 * open, so the listener lifetime is the panel's).
 */
function SettingsPanel({
  open,
  leaving,
  rows,
  t,
  renderSlot,
  activeId,
  onSelect,
  onClose,
}: PanelProps) {
  // Entries can unmount underneath the requested id, so the render-time
  // projection falls back to the first row when the id is gone.
  const [navQuery, setNavQuery] = useState("");
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(max-width: 640px)");
    if (mq.matches) setNavQuery("");
    const onChange = (event: MediaQueryListEvent) => {
      if (event.matches) setNavQuery("");
    };
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  const groups = useMemo(() => groupSections(rows, t), [rows, t]);
  const visibleGroups = useMemo(() => filterSettingsGroups(groups, navQuery), [groups, navQuery]);
  const orderedRows = useMemo(() => groups.flatMap((group) => group.rows), [groups]);
  const active = orderedRows.find((r) => r.id === activeId)?.id ?? orderedRows[0]?.id;
  const titleId = useId();
  const renderGeneralItem = useCallback(
    (id: string) => renderSlot("settings.general.item", {}, { only: id }),
    [renderSlot],
  );

  const panel = useRef<HTMLDivElement>(null);
  const navList = useRef<HTMLDivElement>(null);
  useModalLayer(panel, open, onClose);

  const [mobileView, setMobileView] = useState<"index" | "detail">(() =>
    activeId !== undefined ? "detail" : "index",
  );
  const lastExternalActiveRef = useRef(activeId);
  useEffect(() => {
    if (activeId !== undefined && activeId !== lastExternalActiveRef.current) {
      setMobileView("detail");
    }
    lastExternalActiveRef.current = activeId;
  }, [activeId]);

  useEffect(() => {
    if (mobileView !== "detail") return;
    const activeButton = navList.current?.querySelector<HTMLButtonElement>('[aria-current="true"]');
    activeButton?.scrollIntoView({ inline: "nearest", block: "nearest" });
  }, [active, mobileView]);

  const activeRow = orderedRows.find((r) => r.id === active);
  const dragStartYRef = useRef<number | null>(null);
  const [dragOffsetY, setDragOffsetY] = useState(0);

  const handleSheetPointerDown = (event: React.PointerEvent<HTMLElement>) => {
    if (event.pointerType !== "touch" && !window.matchMedia("(max-width: 640px)").matches) return;
    if ((event.target as HTMLElement).closest("button")) return;
    dragStartYRef.current = event.clientY;
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const handleSheetPointerMove = (event: React.PointerEvent<HTMLElement>) => {
    if (dragStartYRef.current === null) return;
    const delta = Math.max(0, event.clientY - dragStartYRef.current);
    setDragOffsetY(delta);
  };

  const handleSheetPointerEnd = (event: React.PointerEvent<HTMLElement>) => {
    if (dragStartYRef.current === null) return;
    const delta = event.clientY - dragStartYRef.current;
    dragStartYRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (delta > 88 && !leaving) {
      setDragOffsetY(0);
      onClose();
      return;
    }
    setDragOffsetY(0);
  };

  // Portalled beside #root like the Modal primitive: a covering surface mounted
  // inside the root would precede the columns' chrome in document order, so a
  // chrome row that declares window drag after it would override its subtraction.
  // Beside the root, base.css's `body > :not(#root)` rule subtracts it instead.
  return createPortal(
    <div
      className={css.overlay}
      data-leaving={leaving ? "true" : undefined}
      inert={leaving || undefined}
      role="presentation"
    >
      <div className={css.mask} aria-hidden="true" onClick={leaving ? undefined : onClose} />
      <div
        ref={panel}
        tabIndex={-1}
        data-shortcut-modal="settings"
        data-mobile-view={mobileView}
        className={css.panel}
        style={
          dragOffsetY > 0
            ? { transform: `translateY(${dragOffsetY}px)`, transition: "none" }
            : undefined
        }
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <div
          className={css.sheetGrabArea}
          aria-hidden="true"
          onPointerDown={handleSheetPointerDown}
          onPointerMove={handleSheetPointerMove}
          onPointerUp={handleSheetPointerEnd}
          onPointerCancel={handleSheetPointerEnd}
        >
          <span className={css.sheetHandle} />
        </div>
        <nav className={css.nav}>
          <div
            className={css.navTitle}
            id={titleId}
            tabIndex={-1}
            data-modal-autofocus={active === undefined ? "" : undefined}
            onPointerDown={handleSheetPointerDown}
            onPointerMove={handleSheetPointerMove}
            onPointerUp={handleSheetPointerEnd}
            onPointerCancel={handleSheetPointerEnd}
          >
            {renderSlot("settings.header", {})}
            <button
              type="button"
              className={css.mobileIndexClose}
              onClick={leaving ? undefined : onClose}
            >
              <IconCloseOutlineRegular size={16} />
              <span className={css.hiddenLabel}>{renderSlot("settings.close", {})}</span>
            </button>
          </div>
          <div className={css.navSearchWrap}>
            <label className={css.navSearch}>
              <IconSearchOutlineRegular className={css.navSearchIcon} size={13} />
              <input
                type="search"
                className={css.navSearchInput}
                value={navQuery}
                placeholder={t("nav.searchPlaceholder")}
                aria-label={t("nav.searchPlaceholder")}
                onChange={(event) => {
                  setNavQuery(event.currentTarget.value);
                }}
              />
            </label>
          </div>
          <SlidingListHighlight
            ref={navList}
            className={css.navList}
            indicatorClassName={css.navHighlight}
            disabled={leaving}
          >
            {visibleGroups.length === 0 ? (
              <div className={css.navEmpty}>{t("nav.searchEmpty")}</div>
            ) : (
              visibleGroups.map((group) => (
                <div key={group.key} className={css.navGroup}>
                  {group.label !== undefined && (
                    <div className={css.navGroupLabel} aria-hidden="true">
                      {group.label}
                    </div>
                  )}
                  <div className={css.navGroupCard}>
                    {group.rows.map((row) => (
                      <button
                        key={row.id}
                        type="button"
                        data-slide-item=""
                        className={clsx(css.navCell, row.id === active && css.active)}
                        aria-current={row.id === active ? "true" : undefined}
                        data-modal-autofocus={row.id === active ? "" : undefined}
                        onClick={() => {
                          onSelect(row.id);
                          setMobileView("detail");
                        }}
                      >
                        <span className={css.navIconWrap}>{renderNavIcon(row)}</span>
                        <span className={css.navLabel}>{row.label}</span>
                        <NavBadge badge={row.badge} label={t("nav.updateAvailable")} />
                        <IconChevronRightOutlineRegular className={css.navChevron} size={14} />
                      </button>
                    ))}
                  </div>
                </div>
              ))
            )}
          </SlidingListHighlight>
        </nav>
        <div className={css.content}>
          <div
            className={css.header}
            onPointerDown={handleSheetPointerDown}
            onPointerMove={handleSheetPointerMove}
            onPointerUp={handleSheetPointerEnd}
            onPointerCancel={handleSheetPointerEnd}
          >
            <button
              type="button"
              className={css.mobileBack}
              onClick={() => {
                setMobileView("index");
              }}
            >
              <IconChevronLeftOutlineRegular size={18} />
              <span className={css.hiddenLabel}>{t("title")}</span>
            </button>
            <div className={css.mobileDetailTitle}>{activeRow?.label}</div>
            <div className={css.actions}>{renderSlot("settings.action", {})}</div>
            <button type="button" className={css.close} onClick={leaving ? undefined : onClose}>
              <IconCloseOutlineRegular size={16} />
              <span className={css.hiddenLabel}>{renderSlot("settings.close", {})}</span>
            </button>
          </div>
          <div className={css.options}>
            <GeneralItemRenderProvider value={renderGeneralItem}>
              {active !== undefined && (
                <div key={active} className={css.sectionStage}>
                  {renderSlot("settings.section", { close: onClose }, { only: active })}
                </div>
              )}
            </GeneralItemRenderProvider>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/**
 * Render the settings trigger and panel.
 * @param props - composed slot props (contract/slots.ts).
 * @returns the settings shell element tree.
 */
export function SettingsRoot(props: SettingsRootComponentProps) {
  const {
    wide,
    reconnect,
    useConnectionState,
    useSections,
    useOnboardingSteps,
    useSessions,
    renderSlot,
    t,
    useDesktopUpdate,
    openDesktopUpdate,
    useStore,
    actions,
    useShortcuts,
  } = props;
  const { open, activeId } = useStore((state) => state);
  const { mounted: panelMounted, leaving: panelLeaving } = usePresenceExit(
    open,
    SETTINGS_MODAL_EXIT_MS,
  );
  const shortcut = useShortcuts((rows) => rows.find((row) => row.id === "settings.open"));
  const [nativeSettings] = useState(getNativeSettingsBridge);
  const { close, openSection } = actions;
  const handleSelectSection = useCallback(
    (id: string) => {
      delete document.documentElement.dataset.codexhostSettingsScrollTarget;
      actions.select(id);
    },
    [actions],
  );
  const handleClose = useCallback(() => {
    delete document.documentElement.dataset.codexhostSettingsScrollTarget;
    close();
  }, [close]);
  useEffect(() => {
    const consumeHashSection = (): void => {
      const hash = window.location.hash;
      const targetSection =
        hash === "#connect-devices"
          ? "codexhost-connect-devices"
          : hash === "#updates"
            ? "codexhost-updates"
            : hash === "#about" || hash === "#sponsor"
              ? "codexhost-about"
              : null;
      if (targetSection === null) return;
      if (hash === "#sponsor") {
        document.documentElement.dataset.codexhostSettingsScrollTarget = "sponsor";
        window.dispatchEvent(new Event("codexhost:settings-scroll-target"));
      } else {
        delete document.documentElement.dataset.codexhostSettingsScrollTarget;
      }
      openSection(targetSection);
      const url = new URL(window.location.href);
      url.hash = "";
      window.history.replaceState(window.history.state, "", url.href);
    };
    consumeHashSection();
    window.addEventListener("hashchange", consumeHashSection);
    return () => {
      window.removeEventListener("hashchange", consumeHashSection);
    };
  }, [openSection]);
  const [requestedOnboarding, setRequestedOnboarding] = useState<string | undefined>();
  const [completedOnboarding, setCompletedOnboarding] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [showRecovery, setShowRecovery] = useState(false);
  const [connectingVisible, setConnectingVisible] = useState(false);
  const [holdConnecting, setHoldConnecting] = useState(false);
  const connectingShownAt = useRef<number | undefined>(undefined);
  const outageVisibleRef = useRef(false);

  // The ledger tick keeps the nav rows fresh: registrants re-register with
  // freshly localized text on locale change, and the trigger/header/close
  // seats re-render through their own outlets' subscriptions.
  const rows = useSections((s) => s);
  const nativeGroups = useMemo(() => groupSections(rows, t), [rows, t]);
  const desktopUpdate = useDesktopUpdate((state) => state);
  const connectionState = useConnectionState((state) => state);
  const previousConnectionState = useRef(connectionState);
  const onboardingSteps = useOnboardingSteps((s) => s);
  const onboardingActive = useSessions((state) => {
    const main = Object.values(state.byId).find(
      (session) => (session.retainedBy.mainView ?? 0) > 0,
    );
    return state.phase === "ready" && (main === undefined || main.blank);
  });
  const onboardingStep =
    requestedOnboarding !== undefined
      ? onboardingSteps.find((step) => step.id === requestedOnboarding)
      : onboardingActive
        ? onboardingSteps.find((step) => !completedOnboarding.has(step.id))
        : undefined;

  useEffect(() => {
    if (onboardingActive) return;
    setCompletedOnboarding(new Set());
  }, [onboardingActive]);

  const onboardingStepSeen = useRef(onboardingStep);
  // An onboarding step owns the viewport and marks `#root` inert. The panel portals
  // beside `#root`, outside that mark, so a step that appears while the panel is open
  // takes the panel down rather than leaving it focusable behind the onboarding mask.
  useEffect(() => {
    const appeared = onboardingStepSeen.current === undefined && onboardingStep !== undefined;
    onboardingStepSeen.current = onboardingStep;
    if (appeared && open) close();
  }, [onboardingStep, open, close]);

  useLayoutEffect(() => {
    const previous = previousConnectionState.current;
    previousConnectionState.current = connectionState;
    if (connectionState === "disconnected") {
      outageVisibleRef.current = true;
      setShowRecovery(false);
      return;
    }
    if (connectionState !== "connected") {
      setShowRecovery(false);
      return;
    }
    const hadVisibleOutage = outageVisibleRef.current;
    outageVisibleRef.current = false;
    if (!hadVisibleOutage || (previous !== "disconnected" && previous !== "connecting")) return;
    setShowRecovery(true);
  }, [connectionState]);

  // The confirmation window starts when the recovered pill becomes visible,
  // which the connecting minimum-visible hold can delay past the transition.
  useLayoutEffect(() => {
    if (!showRecovery || holdConnecting) return;
    const timeout = window.setTimeout(() => {
      setShowRecovery(false);
    }, RECOVERY_CONFIRMATION_MS);
    return () => {
      window.clearTimeout(timeout);
    };
  }, [showRecovery, holdConnecting]);

  useLayoutEffect(() => {
    if (connectionState === "connecting") {
      if (outageVisibleRef.current) {
        connectingShownAt.current = Date.now();
        setConnectingVisible(true);
        return;
      }
      setConnectingVisible(false);
      const delayTimer = window.setTimeout(() => {
        connectingShownAt.current = Date.now();
        outageVisibleRef.current = true;
        setConnectingVisible(true);
      }, CONNECTING_SHOW_DELAY_MS);
      return () => {
        window.clearTimeout(delayTimer);
      };
    }
    setConnectingVisible(false);
    const shownAt = connectingShownAt.current;
    if (shownAt === undefined) return;
    connectingShownAt.current = undefined;
    const remaining = CONNECTING_MIN_VISIBLE_MS - (Date.now() - shownAt);
    if (remaining <= 0) return;
    setHoldConnecting(true);
    const timeout = window.setTimeout(() => {
      setHoldConnecting(false);
    }, remaining);
    return () => {
      window.clearTimeout(timeout);
      setHoldConnecting(false);
    };
  }, [connectionState]);

  const completeOnboardingStep = useCallback((id: string) => {
    setRequestedOnboarding(undefined);
    setCompletedOnboarding((previous) => {
      if (previous.has(id)) return previous;
      return new Set([...previous, id]);
    });
  }, []);

  let connectionIndicator: ConnectionIndicatorState | undefined;
  if ((connectionState === "connecting" && connectingVisible) || holdConnecting) {
    connectionIndicator = "connecting";
  } else if (connectionState === "disconnected") {
    connectionIndicator = "disconnected";
  } else if (showRecovery) {
    connectionIndicator = "recovered";
  }

  return (
    <>
      <div className={clsx(css.triggerRow, !wide && css.railRow)}>
        {renderSlot(
          "settings.launcher",
          {
            wide,
            settingsOpen: open,
            openSettings: actions.open,
            ...(shortcut?.keys.length
              ? { settingsShortcut: { keys: shortcut.keys, aria: shortcut.aria } }
              : {}),
            openOnboarding: (id) => {
              close();
              setRequestedOnboarding(id);
            },
          },
          {
            fallback: (
              <Tooltip disabled={open} label={t("trigger")} shortcutKeys={shortcut?.keys}>
                <button
                  type="button"
                  className={clsx(css.trigger, !wide && css.rail)}
                  aria-label={t("trigger")}
                  aria-keyshortcuts={shortcut?.aria}
                  aria-haspopup="dialog"
                  aria-expanded={open}
                  onClick={() => {
                    actions.open();
                  }}
                >
                  {renderSlot("settings.trigger", { wide })}
                </button>
              </Tooltip>
            ),
          },
        )}
        <ConnectionIndicator
          state={
            wide && desktopUpdate.presentation?.phase !== "installing"
              ? connectionIndicator
              : undefined
          }
          disconnectedLabel={t("connection.error")}
          connectingLabel={t("connection.connecting")}
          recoveredLabel={t("connection.connected")}
          reconnectActionLabel={t("connection.reconnect")}
          restartActionLabel={t("connection.restart")}
          onReconnect={reconnect}
        />
        <DesktopUpdateIndicator
          wide={wide}
          hidden={
            connectionIndicator !== undefined && desktopUpdate.presentation?.phase !== "installing"
          }
          t={t}
          view={desktopUpdate}
          onOpen={openDesktopUpdate}
        />
      </div>
      {nativeSettings !== undefined
        ? open && (
            <NativeSettingsHost
              bridge={nativeSettings}
              groups={nativeGroups}
              t={t}
              renderSlot={renderSlot}
              activeId={activeId}
              onSelect={handleSelectSection}
              onIndex={actions.open}
              onClose={handleClose}
            />
          )
        : panelMounted && (
            <SettingsPanel
              open={open}
              leaving={panelLeaving}
              rows={rows}
              t={t}
              renderSlot={renderSlot}
              activeId={activeId}
              onSelect={handleSelectSection}
              onClose={handleClose}
            />
          )}
      {/* Dialog chrome and `#root` inert ownership live inside each step's
          visible branch. A step still deciding (private facts loading)
          renders null, so nothing paints or blocks while it decides. */}
      {onboardingStep !== undefined &&
        renderSlot(
          "settings.onboarding",
          {
            stepId: onboardingStep.id,
            explicit: requestedOnboarding !== undefined,
            complete: () => {
              completeOnboardingStep(onboardingStep.id);
            },
            openSection,
          },
          { only: onboardingStep.id },
        )}
    </>
  );
}
