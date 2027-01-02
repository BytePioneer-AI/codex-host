/**
 * Three-column shell frame, registered into the built-in 'root' slot (the web
 * shell renders only 'root'). Owns the grid tracks (sidebar | center |
 * rightbar), the drag handles (pointer capture + rAF throttle), the column
 * solve (columns.ts), and the child-slot render decisions: the sidebar slot
 * receives live parameters from that solve. The root-scoped main slot selects
 * the Conversation or a global panel. Each column occupant owns its Session
 * binding and reports the geometry it needs.
 *
 * The right column is a track, not a box: its occupant draws its panel anchored
 * to the frame's right edge at the resolved normal width, and the
 * track only decides whether the centre makes room for it. The occupant reports
 * shown/track/fullscreen through `ctx.layout`; fullscreen keeps the reported
 * track but hides the outer resize handle. Everything arrives through the framework
 * shares — zero cordis or framework imports, zero self-made hooks.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import {
  acquireMotionLease,
  dismissBackLayer,
  focusWithoutRing,
  observeComposition,
  PhoneSidebarProvider,
  replaceMotionLease,
  Toast,
  triggerMobileHapticPress,
  useModalLayer,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type {
  PropsLocale,
  PropsRenderSlots,
  PropsRuntime,
  PropsStore,
} from "@deepseek-ai/dsh-client-ui-slots";
import {
  CENTER_MIN,
  clampWidth,
  computeColumns,
  RIGHTBAR_MAX_RATIO,
  RIGHTBAR_MIN,
  SIDEBAR_AUTO_COLLAPSE,
  SIDEBAR_COLLAPSED,
  SIDEBAR_MAX,
  SIDEBAR_MIN,
} from "./columns.ts";
import { shouldUsePhoneDrawer, useTouchDrawerEnvironment } from "./phone-mode.ts";
import { DocumentTitle } from "./DocumentTitle.tsx";
import type { RightbarOwnerProps } from "./index.ts";
import { handOffPhonePage } from "./phone-page-handoff.ts";
import { bindPhoneRightbarMotion } from "./phone-rightbar-motion.ts";
import {
  createPhoneStageCoordinator,
  type PhoneStageCoordinator,
} from "./phone-stage-coordinator.ts";
import { usePhoneDrawerMotion } from "./use-phone-drawer-motion.ts";
import { useMobileWebBack } from "./use-mobile-web-back.ts";
import { isMainPanelDismissibleByEscape, shouldDismissMainPanelOnEscape } from "./panel-escape.ts";
import type { MainPanelId } from "./service.ts";
import {
  isRightbarFocusActive,
  resolveEffectiveRightbarWidth,
  resolveEffectiveSidebarCollapsed,
  saveSidebarWidth,
  type createLayoutStore,
} from "./stores.ts";
import css from "./AppFrame.module.css";

/** Full composed props: runtime share + child-slot render share + store share. */
export type AppFrameProps = PropsRuntime<"root"> &
  PropsRenderSlots<
    "sidebar" | "main" | "rightbar" | "shell.bottom" | "shell.overlay" | "shell.leading"
  > &
  PropsStore<ReturnType<typeof createLayoutStore>> &
  PropsLocale<"common"> & {
    mobileWebBack: boolean;
    dismissMainPanel: () => boolean;
  };

/** Center column grid item (session-body building block). */
function CenterColumn(props: { children?: ReactNode }) {
  return (
    <div className={css.centerCol} data-layout-center-col>
      {props.children}
    </div>
  );
}

/** Expand the collapsed icon rail track by horizontal safe-area clearance so controls stay unclipped. */
function sidebarTrackWidth(width: number, collapsed: boolean): string {
  if (width === 0) return "0px";
  return collapsed ? `calc(${width}px + env(safe-area-inset-left, 0px))` : `${width}px`;
}

/** Subscribe to the main key without subscribing the column frame to each panel id. */
function MainPanel({
  usePanelInfo,
  renderSlot,
}: Pick<PropsRuntime<"root">, "usePanelInfo"> & PropsRenderSlots<"main">) {
  const panelId = usePanelInfo((info) => info.activePanelId);
  return renderSlot("main", {}, { entryKey: panelId ?? "conversation" });
}

/**
 * Right column grid item. Zero-width unless the occupant asked for a track; the
 * occupant's panel is positioned against the column's right edge, which never
 * moves, so it can hang over the centre when there is no track.
 */
function RightbarColumn(props: {
  children?: ReactNode;
  style?: CSSProperties | undefined;
  columnRef?: React.RefObject<HTMLDivElement | null>;
}) {
  return (
    <div ref={props.columnRef} className={css.rightbarCol} data-rightbar-col style={props.style}>
      {props.children}
    </div>
  );
}

function findVisibleRightbarPanel(col: HTMLDivElement | null): HTMLElement | null {
  if (col === null) return null;
  const panels = col.querySelectorAll<HTMLElement>(
    '[data-sidebar-right-panel="push"][data-sidebar-right-open]',
  );
  for (const panel of panels) {
    if (panel.closest("[hidden]") === null) return panel;
  }
  return null;
}

/**
 * One drag handle: pointer capture, synchronous dx reports against the drag-start
 * origin (zero rAF pipeline lag, zero React re-renders on press/release).
 * `side` keys the hover-reveal CSS to the owning column.
 */
function DragHandle(props: {
  side: "sidebar" | "rightbar";
  left: number;
  handleRef?: React.RefObject<HTMLDivElement | null>;
  frameRef?: React.RefObject<HTMLDivElement | null>;
  onStart: () => void;
  onDrag: (dx: number, commit: boolean) => void;
  onEnd: () => void;
}) {
  const origin = useRef(0);
  const scale = useRef(1);
  const capture = useRef<{
    element: HTMLDivElement;
    frame: HTMLDivElement;
    id: number;
    release: () => void;
  } | null>(null);
  const callbacks = useRef({ onStart: props.onStart, onDrag: props.onDrag, onEnd: props.onEnd });
  callbacks.current = { onStart: props.onStart, onDrag: props.onDrag, onEnd: props.onEnd };

  const endDrag = useCallback(() => {
    const active = capture.current;
    if (active === null) return;
    capture.current = null;
    try {
      active.element.removeAttribute("data-dragging");
      active.frame.removeAttribute("data-dragging");
      callbacks.current.onEnd();
    } finally {
      active.release();
      if (active.element.hasPointerCapture(active.id))
        active.element.releasePointerCapture(active.id);
    }
  }, []);
  useEffect(() => endDrag, [endDrag]);

  const onPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0 || capture.current !== null) return;
      e.preventDefault();
      const frame = props.frameRef?.current;
      if (!frame || frame.hasAttribute("data-dragging")) return;
      const frameWidth = frame.offsetWidth;
      const nextScale = frameWidth > 0 ? frame.getBoundingClientRect().width / frameWidth : 1;
      scale.current = nextScale > 0 && Number.isFinite(nextScale) ? nextScale : 1;
      e.currentTarget.setPointerCapture(e.pointerId);
      capture.current = {
        element: e.currentTarget,
        frame,
        id: e.pointerId,
        release: acquireMotionLease(frame, props.side),
      };
      origin.current = e.clientX;
      try {
        e.currentTarget.setAttribute("data-dragging", "");
        frame.setAttribute("data-dragging", "");
        callbacks.current.onStart();
      } catch (error) {
        endDrag();
        throw error;
      }
    },
    [props.frameRef, props.side, endDrag],
  );
  const updateDrag = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (capture.current?.id !== e.pointerId) return;
      const dx = Math.round((e.clientX - origin.current) / scale.current);
      const commit = e.type === "pointerup" || (e.buttons & 1) === 0;
      let keepDragging = false;
      try {
        callbacks.current.onDrag(dx, commit);
        keepDragging = !commit;
      } finally {
        if (!keepDragging) endDrag();
      }
    },
    [endDrag],
  );
  const onPointerCancel = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (capture.current?.id === e.pointerId) endDrag();
    },
    [endDrag],
  );

  return (
    <div
      ref={props.handleRef}
      className={css.handle}
      style={{ left: props.left }}
      data-side={props.side}
      onMouseDown={(e) => {
        if (e.button === 0) e.preventDefault();
      }}
      onPointerDown={onPointerDown}
      onPointerMove={updateDrag}
      onPointerUp={updateDrag}
      onPointerCancel={onPointerCancel}
      onLostPointerCapture={onPointerCancel}
    />
  );
}

/** The three-column frame (see module doc). */
export function AppFrame({
  useStore,
  useSessions,
  usePanelInfo,
  actions,
  renderSlot,
  t,
  mobileWebBack,
  dismissMainPanel,
}: AppFrameProps) {
  const layoutInfo = useStore((state) => state.layoutInfo);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const viewport = layoutInfo.viewportWidth;

  // Track the frame's own box (not the window): rAF-throttled ResizeObserver.
  useLayoutEffect(() => {
    const el = frameRef.current;
    /* v8 ignore next -- the ref is always attached by effect time: the frame div renders unconditionally. */
    if (el === null) return;
    let raf: number | null = null;
    let disposed = false;
    const measure = () => {
      const width = el.getBoundingClientRect().width;
      if (width > 0) actions.setViewportWidth(width);
    };
    measure();
    const observer = new ResizeObserver(() => {
      if (disposed) return;
      raf ??= requestAnimationFrame(() => {
        raf = null;
        measure();
      });
    });
    observer.observe(el);
    return () => {
      disposed = true;
      observer.disconnect();
      if (raf !== null) cancelAnimationFrame(raf);
    };
  }, [actions]);

  const narrow = viewport < SIDEBAR_AUTO_COLLAPSE;
  // Narrow frames keep no icon rail below 640px, and below 1024px on touch / mobile shells
  // (such as unfolded foldables) so the sidebar opens smoothly as an overlay drawer.
  const touchDrawerEnv = useTouchDrawerEnvironment();
  const phone = shouldUsePhoneDrawer(viewport, touchDrawerEnv);
  const sidebarCollapsed = resolveEffectiveSidebarCollapsed(layoutInfo);
  const drawerRef = useRef<HTMLDivElement>(null);
  const drawerBodyRef = useRef<HTMLDivElement>(null);
  const drawerContentRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const backdropRef = useRef<HTMLButtonElement>(null);
  const stageCoordinatorRef = useRef<PhoneStageCoordinator | null>(null);
  stageCoordinatorRef.current ??= createPhoneStageCoordinator();
  const bindSwipeNavigation = useCallback<RightbarOwnerProps["bindSwipeNavigation"]>(
    (surface) => {
      const frame = frameRef.current;
      if (!phone || frame === null) return { setExpanded: () => {}, dispose: () => {} };
      return bindPhoneRightbarMotion(
        frame,
        surface,
        stageRef.current,
        backdropRef.current,
        stageCoordinatorRef.current ?? undefined,
      );
    },
    [phone],
  );
  const [phoneViewTarget, setPhoneViewTarget] = useState<HTMLDivElement | null>(null);
  const [phoneViewCount, setPhoneViewCount] = useState(0);
  const enterPhoneView = useCallback(() => {
    setPhoneViewCount((count) => count + 1);
    return () => setPhoneViewCount((count) => count - 1);
  }, []);
  const sidebarCollapsedRef = useRef(sidebarCollapsed);
  sidebarCollapsedRef.current = sidebarCollapsed;
  const setPhoneOpen = useCallback(
    (open: boolean) => {
      if (narrow) {
        actions.setNarrowExpanded(open);
      } else if (open === sidebarCollapsedRef.current) {
        actions.toggleSidebar();
      }
    },
    [actions, narrow],
  );
  const closePhoneSidebar = useCallback(() => setPhoneOpen(false), [setPhoneOpen]);
  const pendingPage = useRef<(() => void) | null>(null);
  const closePhoneSidebarThen = useCallback(
    (work: () => void) => {
      // A second tap lands after the first one's page, never instead of it.
      pendingPage.current?.();
      if (sidebarCollapsedRef.current) return work();
      closePhoneSidebar();
      const page = stageRef.current?.querySelector<HTMLElement>("[data-layout-center-col]");
      pendingPage.current = handOffPhonePage(page ?? null, () => {
        pendingPage.current = null;
        work();
      });
    },
    [closePhoneSidebar],
  );
  const { present: drawerPresent, whenSettled } = usePhoneDrawerMotion(
    frameRef,
    drawerRef,
    stageRef,
    backdropRef,
    phone,
    !sidebarCollapsed,
    setPhoneOpen,
    stageCoordinatorRef.current,
  );
  const leftDrawerOpen = phone && !sidebarCollapsed;
  useLayoutEffect(() => {
    // `inert` restyles every row, so a closing drawer keeps its body until it is off screen.
    if (drawerBodyRef.current)
      drawerBodyRef.current.inert = phone && !leftDrawerOpen && !drawerPresent;
    if (!phone && drawerContentRef.current) drawerContentRef.current.inert = false;
  }, [leftDrawerOpen, drawerPresent, phone]);
  useModalLayer(
    drawerRef,
    leftDrawerOpen && phoneViewCount === 0,
    closePhoneSidebar,
    false,
    phone ? whenSettled : undefined,
  );
  const activeMainPanelId = usePanelInfo((info) => info.activePanelId);
  useEffect(() => {
    if (!isMainPanelDismissibleByEscape(activeMainPanelId)) return;
    const composition = observeComposition(document);
    const onKeyDown = (event: KeyboardEvent): void => {
      const composing = composition.guards(event);
      if (
        !shouldDismissMainPanelOnEscape(event, {
          activePanelId: activeMainPanelId,
          doc: document,
          leftDrawerOpen,
          composing,
        })
      ) {
        return;
      }
      event.preventDefault();
      dismissMainPanel();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      composition.dispose();
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [activeMainPanelId, dismissMainPanel, leftDrawerOpen]);
  const exitPrompt = useMobileWebBack(
    mobileWebBack,
    () => {
      if (dismissBackLayer(document, "overlay")) return true;
      if (leftDrawerOpen) {
        closePhoneSidebar();
        return true;
      }
      return dismissBackLayer(document, "drawer") || dismissMainPanel();
    },
    leftDrawerOpen,
    activeMainPanelId,
  );
  const wasDrawerPresent = useRef(drawerPresent);
  useEffect(() => {
    const closed = wasDrawerPresent.current && !drawerPresent;
    wasDrawerPresent.current = drawerPresent;
    if (!phone || !closed) return;
    if (
      document.activeElement === document.body ||
      drawerRef.current?.contains(document.activeElement)
    ) {
      const control = frameRef.current?.querySelector<HTMLElement>("[data-shell-leading] button");
      if (control) focusWithoutRing(control, { preventScroll: true });
    }
  }, [phone, drawerPresent]);
  const sidebarPreference = sidebarCollapsed ? 0 : layoutInfo.sidebar;
  const rightbarPreference = resolveEffectiveRightbarWidth(layoutInfo);
  // Desktop reopen controls occupy the frame's shell.leading seat (macOS) or
  // the Windows caption row; neither platform keeps an icon rail.
  const darwin = document.documentElement.dataset.platform === "darwin";
  const collapsedWidth =
    darwin || phone || document.documentElement.hasAttribute("data-windows-titlebar")
      ? 0
      : SIDEBAR_COLLAPSED;
  const windowsTitlebar = document.documentElement.hasAttribute("data-windows-titlebar");
  const rightbarColRef = useRef<HTMLDivElement | null>(null);
  const sidebarHandleRef = useRef<HTMLDivElement | null>(null);
  const rightbarHandleRef = useRef<HTMLDivElement | null>(null);
  // Active drag dimensions live in a ref and write directly to the frame DOM so
  // dragging runs at native refresh rate without re-rendering all three columns
  // on every pixel. Reading the ref here also prevents unrelated mid-drag React
  // commits from snapping the grid tracks back to pre-drag store values.
  const liveDragRef = useRef<{ sidebar: number; rightbar: number } | null>(null);
  const effectiveSidebarPref = liveDragRef.current?.sidebar ?? sidebarPreference;
  const effectiveRightbarPref = liveDragRef.current?.rightbar ?? rightbarPreference;
  // Opening on a narrow frame collapses the left sidebar. Eligibility must
  // include that space before the occupant's first shown report arrives.
  const normal = computeColumns(
    viewport,
    !layoutInfo.rightbarShown && narrow ? 0 : effectiveSidebarPref,
    effectiveRightbarPref,
    collapsedWidth,
  );
  const cols = computeColumns(
    viewport,
    effectiveSidebarPref,
    layoutInfo.rightbarTrack ? effectiveRightbarPref : 0,
    collapsedWidth,
  );
  const colsRef = useRef(cols);
  colsRef.current = cols;
  const rightbarWidth = useRef(normal.rightbar);
  rightbarWidth.current = normal.rightbar;
  const rightbarSlot = useRef<MainPanelId | null>(layoutInfo.rightbarSlot);
  rightbarSlot.current = layoutInfo.rightbarSlot;
  const dragEnvRef = useRef({
    viewport,
    narrow,
    phone,
    sidebarCollapsed,
    sidebarPreference,
    rightbarPreference,
    collapsedWidth,
    rightbarShown: layoutInfo.rightbarShown,
    rightbarTrack: layoutInfo.rightbarTrack,
    rightbarFullscreen: layoutInfo.rightbarFullscreen,
    windowsTitlebar,
  });
  dragEnvRef.current = {
    viewport,
    narrow,
    phone,
    sidebarCollapsed,
    sidebarPreference,
    rightbarPreference,
    collapsedWidth,
    rightbarShown: layoutInfo.rightbarShown,
    rightbarTrack: layoutInfo.rightbarTrack,
    rightbarFullscreen: layoutInfo.rightbarFullscreen,
    windowsTitlebar,
  };

  // The drag base is the rendered width captured at drag start (grabbing a
  // concession-clamped panel must not jump back to the stored preference);
  // it stays frozen for the whole gesture so dx deltas do not compound.
  const sidebarBase = useRef(0);
  const rightbarBase = useRef(0);
  const rightbarDragSlot = useRef<MainPanelId | null>(null);
  const rightbarMoved = useRef(false);
  const dragCommitted = useRef(false);
  const activePanelElRef = useRef<HTMLElement | null>(null);
  // Track-level transitions pause for the whole gesture via DOM `data-dragging`
  // without triggering a React re-render on pointerdown or pointerup.
  const draggingRef = useRef(false);
  // Track easing is scoped to a discrete open/close toggle or focus ratio change:
  // data-animating goes up when the collapse state, rightbar track, or focus width
  // ratio flips and comes down at transition end (timeout as the reduced-motion /
  // covered-frame fallback). Steady-state viewport updates stay instant
  // (AppFrame.module.css), and so does a toggle arriving together with a viewport
  // change — that is the responsive auto-collapse firing mid window-resize, where
  // easing would chase the live window edge. The counter restarts the settle window
  // when a re-toggle interrupts a running transition.
  const [animating, setAnimating] = useState(0);
  const effectiveFocusRatio =
    isRightbarFocusActive(layoutInfo) && !layoutInfo.rightbarFocusWidthBroken
      ? (layoutInfo.rightbarFocus?.minWidthRatio ?? 0)
      : 0;
  const trackToggle = `${sidebarCollapsed}:${layoutInfo.rightbarTrack}:${effectiveFocusRatio}`;
  const previousToggle = useRef(trackToggle);
  const previousViewport = useRef(viewport);
  useLayoutEffect(() => {
    const viewportChanged = previousViewport.current !== viewport;
    previousViewport.current = viewport;
    if (previousToggle.current === trackToggle) return;
    previousToggle.current = trackToggle;
    if (viewportChanged || phone || draggingRef.current) return;
    setAnimating((token) => token + 1);
  }, [trackToggle, viewport, phone]);
  const animationRelease = useRef<(() => void) | null>(null);
  useLayoutEffect(() => () => animationRelease.current?.(), []);
  useLayoutEffect(() => {
    if (animating === 0) {
      animationRelease.current?.();
      animationRelease.current = null;
      return;
    }
    const frame = frameRef.current;
    /* v8 ignore next -- the ref is always attached by effect time: the frame div renders unconditionally. */
    if (frame === null) return;
    animationRelease.current = replaceMotionLease(frame, "sidebar-animation");
    const settle = () => {
      setAnimating((current) => (current === animating ? 0 : current));
    };
    const onTransitionEnd = (event: TransitionEvent) => {
      if (event.target === frame && event.propertyName === "grid-template-columns") settle();
    };
    frame.addEventListener("transitionend", onTransitionEnd);
    const timer = setTimeout(settle, 600);
    return () => {
      frame.removeEventListener("transitionend", onTransitionEnd);
      clearTimeout(timer);
    };
  }, [animating]);
  const lastLivePanelWidth = useRef<string | null>(null);
  const lastLiveGridTemplate = useRef<string | null>(null);
  const applyLiveColumns = useCallback((nextSidebarPref: number, nextRightbarPref: number) => {
    const frame = frameRef.current;
    if (frame === null) return;
    const env = dragEnvRef.current;
    const clampedRightbarPref = clampWidth(
      nextRightbarPref,
      RIGHTBAR_MIN,
      Math.max(RIGHTBAR_MIN, env.viewport * RIGHTBAR_MAX_RATIO),
    );
    const liveSidebarPref = env.sidebarCollapsed
      ? 0
      : clampWidth(nextSidebarPref, SIDEBAR_MIN, SIDEBAR_MAX);
    const liveNormal = computeColumns(
      env.viewport,
      !env.rightbarShown && env.narrow ? 0 : liveSidebarPref,
      clampedRightbarPref,
      env.collapsedWidth,
    );
    const liveCols = computeColumns(
      env.viewport,
      liveSidebarPref,
      env.rightbarTrack ? clampedRightbarPref : 0,
      env.collapsedWidth,
    );
    liveDragRef.current = {
      sidebar: liveSidebarPref,
      rightbar: clampedRightbarPref,
    };
    colsRef.current = liveCols;
    rightbarWidth.current = liveNormal.rightbar;
    const liveGridSidebar = env.phone ? 0 : liveCols.sidebar;
    const liveGridRightbar = env.phone ? 0 : liveCols.rightbar;
    const nextGridTemplate = `${sidebarTrackWidth(liveGridSidebar, env.sidebarCollapsed)} minmax(0, 1fr) ${liveGridRightbar}px`;
    if (lastLiveGridTemplate.current !== nextGridTemplate) {
      lastLiveGridTemplate.current = nextGridTemplate;
      frame.style.gridTemplateColumns = nextGridTemplate;
    }
    const nextCompact = !env.phone && !env.sidebarCollapsed && liveCols.sidebar < 180;
    if (frame.hasAttribute("data-sidebar-compact") !== nextCompact) {
      frame.toggleAttribute("data-sidebar-compact", nextCompact);
    }
    if (env.rightbarShown && !env.rightbarFullscreen && liveNormal.rightbar > 0) {
      let panelEl = activePanelElRef.current;
      if (panelEl !== null && (!panelEl.isConnected || panelEl.closest("[hidden]") !== null)) {
        panelEl = null;
        activePanelElRef.current = null;
      }
      panelEl ??= findVisibleRightbarPanel(rightbarColRef.current);
      if (panelEl !== null) {
        activePanelElRef.current = panelEl;
        const nextPanelWidth = `${liveNormal.rightbar}px`;
        if (lastLivePanelWidth.current !== nextPanelWidth) {
          lastLivePanelWidth.current = nextPanelWidth;
          panelEl.style.width = nextPanelWidth;
        }
      }
    }
    if (sidebarHandleRef.current !== null) {
      const nextSidebarLeft = `${liveCols.sidebar}px`;
      if (sidebarHandleRef.current.style.left !== nextSidebarLeft) {
        sidebarHandleRef.current.style.left = nextSidebarLeft;
      }
    }
    if (rightbarHandleRef.current !== null) {
      const nextRightbarLeft = `${env.viewport - liveNormal.rightbar}px`;
      if (rightbarHandleRef.current.style.left !== nextRightbarLeft) {
        rightbarHandleRef.current.style.left = nextRightbarLeft;
      }
    }
    if (env.windowsTitlebar && rightbarColRef.current !== null) {
      const nextWinSidebar = `${liveCols.sidebar}px`;
      if (
        rightbarColRef.current.style.getPropertyValue("--dsh-windows-sidebar-width") !==
        nextWinSidebar
      ) {
        rightbarColRef.current.style.setProperty("--dsh-windows-sidebar-width", nextWinSidebar);
      }
    }
  }, []);
  const clearLiveDragStyles = useCallback((restoreCommitted: boolean) => {
    const frame = frameRef.current;
    const panelEl = activePanelElRef.current;
    liveDragRef.current = null;
    lastLivePanelWidth.current = null;
    lastLiveGridTemplate.current = null;
    activePanelElRef.current = null;
    if (frame === null) return;
    if (!restoreCommitted) return;
    const env = dragEnvRef.current;
    const restoredNormal = computeColumns(
      env.viewport,
      !env.rightbarShown && env.narrow ? 0 : env.sidebarPreference,
      env.rightbarPreference,
      env.collapsedWidth,
    );
    const restoredCols = computeColumns(
      env.viewport,
      env.sidebarPreference,
      env.rightbarTrack ? env.rightbarPreference : 0,
      env.collapsedWidth,
    );
    colsRef.current = restoredCols;
    rightbarWidth.current = restoredNormal.rightbar;
    const restoredRightbarMax =
      restoredCols.rightbar === 0
        ? 0
        : clampWidth(env.rightbarPreference, RIGHTBAR_MIN, env.viewport * RIGHTBAR_MAX_RATIO);
    const restoredGridSidebar = env.phone ? 0 : restoredCols.sidebar;
    frame.style.gridTemplateColumns = `${sidebarTrackWidth(restoredGridSidebar, env.sidebarCollapsed)} minmax(${restoredCols.rightbar === 0 || env.phone ? 0 : CENTER_MIN}px, 1fr) minmax(0px, ${env.phone ? 0 : restoredRightbarMax}px)`;
    frame.toggleAttribute(
      "data-sidebar-compact",
      !env.phone && !env.sidebarCollapsed && restoredCols.sidebar < 180,
    );
    if (
      panelEl !== null &&
      env.rightbarShown &&
      !env.rightbarFullscreen &&
      restoredNormal.rightbar > 0
    ) {
      panelEl.style.width = `${restoredNormal.rightbar}px`;
    }
    if (sidebarHandleRef.current !== null) {
      sidebarHandleRef.current.style.left = `${restoredCols.sidebar}px`;
    }
    if (rightbarHandleRef.current !== null) {
      rightbarHandleRef.current.style.left = `${env.viewport - restoredNormal.rightbar}px`;
    }
    if (env.windowsTitlebar && rightbarColRef.current !== null) {
      rightbarColRef.current.style.setProperty(
        "--dsh-windows-sidebar-width",
        `${restoredCols.sidebar}px`,
      );
    }
  }, []);
  const onDragEnd = useCallback(() => {
    const committed = dragCommitted.current;
    dragCommitted.current = false;
    draggingRef.current = false;
    clearLiveDragStyles(!committed);
  }, [clearLiveDragStyles]);
  const onSidebarStart = useCallback(() => {
    sidebarBase.current = colsRef.current.sidebar;
    dragCommitted.current = false;
    draggingRef.current = true;
    activePanelElRef.current = findVisibleRightbarPanel(rightbarColRef.current);
  }, []);
  const onSidebarDrag = useCallback(
    (dx: number, commit: boolean) => {
      const width = Math.round(sidebarBase.current + dx);
      applyLiveColumns(width, dragEnvRef.current.rightbarPreference);
      if (!commit) return;
      dragCommitted.current = true;
      // Restore responsive minmax template on commit so subsequent viewport
      // resizes keep native CSS Grid squeeze behavior even if width is unchanged.
      const env = dragEnvRef.current;
      const finalCols = colsRef.current;
      const finalRightbarMax =
        finalCols.rightbar === 0
          ? 0
          : clampWidth(env.rightbarPreference, RIGHTBAR_MIN, env.viewport * RIGHTBAR_MAX_RATIO);
      if (frameRef.current !== null) {
        frameRef.current.style.gridTemplateColumns = `${sidebarTrackWidth(env.phone ? 0 : finalCols.sidebar, env.sidebarCollapsed)} minmax(${finalCols.rightbar === 0 || env.phone ? 0 : CENTER_MIN}px, 1fr) minmax(0px, ${env.phone ? 0 : finalRightbarMax}px)`;
      }
      clearLiveDragStyles(false);
      actions.setSidebar(width);
      if (dx !== 0) saveSidebarWidth(width);
    },
    [actions, applyLiveColumns, clearLiveDragStyles],
  );
  const onRightbarStart = useCallback(() => {
    rightbarBase.current = rightbarWidth.current;
    rightbarDragSlot.current = rightbarSlot.current;
    rightbarMoved.current = false;
    dragCommitted.current = false;
    draggingRef.current = true;
    activePanelElRef.current = findVisibleRightbarPanel(rightbarColRef.current);
  }, []);
  const onRightbarDrag = useCallback(
    (dx: number, commit: boolean) => {
      if (dx === 0 && !rightbarMoved.current) {
        if (commit) {
          dragCommitted.current = true;
          clearLiveDragStyles(false);
        }
        return;
      }
      rightbarMoved.current = true;
      const width = Math.round(rightbarBase.current - dx);
      applyLiveColumns(dragEnvRef.current.sidebarPreference, width);
      if (!commit) return;
      dragCommitted.current = true;
      const env = dragEnvRef.current;
      const finalCols = colsRef.current;
      const finalRightbarMax =
        finalCols.rightbar === 0
          ? 0
          : clampWidth(width, RIGHTBAR_MIN, env.viewport * RIGHTBAR_MAX_RATIO);
      if (frameRef.current !== null) {
        frameRef.current.style.gridTemplateColumns = `${sidebarTrackWidth(env.phone ? 0 : finalCols.sidebar, env.sidebarCollapsed)} minmax(${finalCols.rightbar === 0 || env.phone ? 0 : CENTER_MIN}px, 1fr) minmax(0px, ${env.phone ? 0 : finalRightbarMax}px)`;
      }
      clearLiveDragStyles(false);
      actions.setRightbar(width, rightbarDragSlot.current);
    },
    [actions, applyLiveColumns, clearLiveDragStyles],
  );
  const productTitle = process.env.DSH_CLIENT_TITLE ?? t("brand.localBuild");
  // The rendered template lets the grid solve the squeeze natively: the centre
  // declares its protected minimum and the right column bids up to the clamped
  // preference, so a window resize lands in the same layout pass as the frame
  // edge. The JS solve lags the viewport by a ResizeObserver + rAF frame; when
  // it priced the squeeze itself, the centre column absorbed each width change
  // whole and was corrected two frames later — visible jitter. cols keeps only
  // the discrete decisions (track present, collapse state) and the drag base.
  const rightbarMax =
    cols.rightbar === 0
      ? 0
      : clampWidth(effectiveRightbarPref, RIGHTBAR_MIN, viewport * RIGHTBAR_MAX_RATIO);
  const drawerWidth = Math.min(316, Math.round(viewport * 0.81));
  const effectiveSidebarCollapsed = phone ? false : sidebarCollapsed;
  const effectiveSidebarWidth = phone ? drawerWidth - 8 : cols.sidebar;
  const sidebar = useMemo(
    () =>
      renderSlot("sidebar", {
        collapsed: effectiveSidebarCollapsed,
        width: effectiveSidebarWidth,
      }),
    [renderSlot, effectiveSidebarCollapsed, effectiveSidebarWidth],
  );
  // Close the phone drawer idempotently before first paint so the compositor
  // slide-out starts on Frame 0 and never double-toggles if a child effect
  // (e.g. openRightbar) already collapsed narrowExpanded in the same commit.
  const currentSessionId = useSessions(
    (state) =>
      Object.values(state.byId).find((session) => (session.retainedBy.mainView ?? 0) > 0)?.id,
  );
  const lastSessionId = useRef(currentSessionId);
  useLayoutEffect(() => {
    if (lastSessionId.current === currentSessionId) return;
    lastSessionId.current = currentSessionId;
    if (phone) actions.setNarrowExpanded(false);
  }, [actions, currentSessionId, phone]);
  const main = useMemo(
    () => <MainPanel usePanelInfo={usePanelInfo} renderSlot={renderSlot} />,
    [usePanelInfo, renderSlot],
  );
  const rightbar = useMemo(
    () =>
      renderSlot("rightbar", {
        width: normal.rightbar,
        viewportWidth: viewport,
        bindSwipeNavigation,
        canShow: normal.rightbar > 0,
        trackedCenterWidth: normal.center,
        phone,
      }),
    [renderSlot, normal.rightbar, viewport, bindSwipeNavigation, normal.center, phone],
  );
  const bottom = useMemo(() => renderSlot("shell.bottom", {}), [renderSlot]);
  const overlays = useMemo(() => renderSlot("shell.overlay", {}), [renderSlot]);
  // Window-chrome seat over the main panels' top-left corner: only a fully
  // hidden sidebar column on macOS desktop leaves window chrome without a
  // home — the Windows zero-width collapse keeps its controls in the caption
  // row (ui-sidebar). AppFrame.module.css publishes the matching
  // --dsh-frame-leading-clearance under the same collapsed condition.
  const leading = useMemo(() => renderSlot("shell.leading", {}), [renderSlot]);
  // Phone presentation stays intact until the drawer finishes its visible exit.
  const sidebarHidden = phone ? !drawerPresent : sidebarCollapsed;
  // On phone, the drawer overlays the leading button (z-index 41 vs 15), so keeping
  // leadingSeat mounted avoids a blank flicker while the drawer slides closed.
  const leadingMounted = phone || (darwin && sidebarHidden);
  const gridSidebar = phone ? 0 : cols.sidebar;
  const sidebarCompact = !phone && !sidebarCollapsed && cols.sidebar < 180;

  const rightbarColumnStyle = windowsTitlebar
    ? ({ "--dsh-windows-sidebar-width": `${cols.sidebar}px` } as CSSProperties)
    : undefined;

  const frame = (
    <div
      ref={frameRef}
      className={css.frame}
      style={{
        gridTemplateColumns: `${sidebarTrackWidth(gridSidebar, sidebarCollapsed)} minmax(${cols.rightbar === 0 || phone ? 0 : CENTER_MIN}px, 1fr) minmax(0px, ${phone ? 0 : rightbarMax}px)`,
      }}
      data-phone={phone || undefined}
      data-sidebar-collapsed={sidebarCollapsed || undefined}
      data-sidebar-compact={sidebarCompact || undefined}
      data-sidebar-hidden={(!phone && sidebarHidden) || undefined}
      data-sidebar-zero={(!phone && cols.sidebar === 0) || undefined}
      data-rightbar-collapsed={cols.rightbar === 0 || undefined}
      data-rightbar-fullscreen={layoutInfo.rightbarFullscreen || undefined}
      data-rightbar-instant={layoutInfo.rightbarInstant || undefined}
      data-animating={animating > 0 || undefined}
      data-cx-region="app"
    >
      <DocumentTitle productTitle={productTitle} />
      {phone && <div className={css.phoneSidebarTrack} />}
      <div
        ref={drawerRef}
        className={phone ? css.phoneDrawer : css.sidebarCol}
        data-phone-drawer={phone || undefined}
        data-open={(phone && drawerPresent) || undefined}
        role={phone && phoneViewCount === 0 ? "dialog" : undefined}
        aria-modal={phone && drawerPresent && phoneViewCount === 0 ? true : undefined}
        aria-label={phone ? productTitle : undefined}
        aria-hidden={(phone && !drawerPresent) || undefined}
        tabIndex={phone ? -1 : undefined}
        style={phone ? { width: drawerWidth } : undefined}
      >
        <div ref={drawerBodyRef} className={css.phoneDrawerBody}>
          <div
            ref={drawerContentRef}
            className={css.phoneDrawerContent}
            data-phone-sidebar-content={phone || undefined}
          >
            {sidebar}
          </div>
          {phone && <div ref={setPhoneViewTarget} className={css.phoneViews} />}
        </div>
        {phone && (
          <div
            className={css.phoneDrawerEdge}
            data-phone-drawer-edge
            aria-hidden="true"
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
            }}
          />
        )}
      </div>
      <div ref={stageRef} className={css.phoneStage} data-phone-stage>
        <CenterColumn>{main}</CenterColumn>
        {leadingMounted && (
          <div className={css.leadingSeat} data-shell-leading>
            {leading}
          </div>
        )}
        {phone && (
          <button
            ref={backdropRef}
            type="button"
            className={css.phoneBackdrop}
            aria-label={t("close")}
            tabIndex={-1}
            onClick={(event) => {
              triggerMobileHapticPress(event);
              if (stageRef.current?.getAttribute("data-phone-stage-active") !== "right") {
                setPhoneOpen(false);
              }
            }}
          />
        )}
      </div>
      <RightbarColumn columnRef={rightbarColRef} style={rightbarColumnStyle}>
        {rightbar}
      </RightbarColumn>
      <div className={css.bottomRow} data-shell-bottom>
        {bottom}
      </div>
      <div className={css.overlayLayer} data-shell-overlay>
        {overlays}
      </div>
      {/* Neither the collapsed rail nor the phone drawer is resizable. */}
      {!phone && !sidebarCollapsed && (
        <DragHandle
          handleRef={sidebarHandleRef}
          frameRef={frameRef}
          side="sidebar"
          left={cols.sidebar}
          onStart={onSidebarStart}
          onDrag={onSidebarDrag}
          onEnd={onDragEnd}
        />
      )}
      {layoutInfo.rightbarShown && !layoutInfo.rightbarFullscreen && normal.rightbar > 0 && (
        <DragHandle
          key={layoutInfo.rightbarSlot === null ? "default" : `panel:${layoutInfo.rightbarSlot}`}
          handleRef={rightbarHandleRef}
          frameRef={frameRef}
          side="rightbar"
          left={viewport - normal.rightbar}
          onStart={onRightbarStart}
          onDrag={onRightbarDrag}
          onEnd={onDragEnd}
        />
      )}
    </div>
  );
  return (
    <PhoneSidebarProvider
      target={phone ? phoneViewTarget : null}
      open={drawerPresent}
      close={closePhoneSidebar}
      closeThen={closePhoneSidebarThen}
      backLabel={t("back")}
      enterView={enterPhoneView}
    >
      {frame}
      {exitPrompt.deadline !== null && (
        <Toast
          key={exitPrompt.deadline}
          text={t("backAgainToExit")}
          holdMs={1000}
          onDone={exitPrompt.dismiss}
        />
      )}
    </PhoneSidebarProvider>
  );
}
