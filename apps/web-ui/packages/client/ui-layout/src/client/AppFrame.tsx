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
import type { CSSProperties, PointerEvent as ReactPointerEvent, ReactNode } from "react";
import {
  dismissBackLayer,
  focusWithoutRing,
  PhoneSidebarProvider,
  Toast,
  useModalLayer,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type {
  HostObservable,
  InjectFace,
  PropsLocale,
  PropsRenderSlots,
  PropsRuntime,
  PropsStore,
} from "@deepseek-ai/dsh-client-ui-slots";
import {
  CENTER_MIN,
  clampWidth,
  computeColumns,
  PHONE_BREAKPOINT,
  RIGHTBAR_DEFAULT_RATIO,
  RIGHTBAR_MAX_RATIO,
  RIGHTBAR_MIN,
  SIDEBAR_AUTO_COLLAPSE,
  SIDEBAR_COLLAPSED,
  SIDEBAR_DEFAULT,
  SIDEBAR_MAX,
  SIDEBAR_MIN,
} from "./columns.ts";
import { DocumentTitle } from "./DocumentTitle.tsx";
import type { RightbarOwnerProps } from "./index.ts";
import { bindPhoneRightbarMotion } from "./phone-rightbar-motion.ts";
import {
  createSidebarPeekMachine,
  isSidebarPeekDragStart,
  resolveSidebarPeekDragEnd,
  type SidebarPeekMachine,
} from "./sidebar-peek.ts";
import { usePhoneDrawerMotion } from "./use-phone-drawer-motion.ts";
import { useMobileWebBack } from "./use-mobile-web-back.ts";
import type { MainPanelId } from "./service.ts";
import type { createLayoutStore } from "./stores.ts";
import css from "./AppFrame.module.css";

interface AppFrameInjected {
  mobileWebBack: boolean;
  dismissMainPanel: () => boolean;
  subscribeSidebarPeekDismiss?: (listener: () => void) => () => void;
  hooks: {
    sidebarPeekEnabled: HostObservable<boolean>;
  };
}

/** Full composed props: runtime share + child-slot render share + store share. */
export type AppFrameProps = PropsRuntime<"root"> &
  PropsRenderSlots<
    "sidebar" | "main" | "rightbar" | "shell.bottom" | "shell.overlay" | "shell.leading"
  > &
  PropsStore<ReturnType<typeof createLayoutStore>> &
  InjectFace<AppFrameInjected> &
  PropsLocale<"common">;

const EDITABLE_SELECTOR = 'input, textarea, [contenteditable="true"], [contenteditable=""]';

function isEditableElement(target: EventTarget | null): target is HTMLElement {
  return target instanceof HTMLElement && target.matches(EDITABLE_SELECTOR);
}

function hasOpenOverlayMenu(): boolean {
  return document.querySelector('[role="menu"]') !== null;
}

function hasOpenOverlayDialog(): boolean {
  return document.querySelector('[role="dialog"]') !== null;
}

/** Center column grid item (session-body building block). */
function CenterColumn(props: { children?: ReactNode }) {
  return (
    <div className={css.centerCol} data-layout-center-col>
      {props.children}
    </div>
  );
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
function RightbarColumn(props: { children?: ReactNode; style?: CSSProperties | undefined }) {
  return (
    <div className={css.rightbarCol} data-rightbar-col style={props.style}>
      {props.children}
    </div>
  );
}

/**
 * One drag handle: pointer capture, rAF-throttled dx reports against the drag-start origin.
 * `side` keys the hover-reveal CSS to the owning column.
 */
function DragHandle(props: {
  side: "sidebar" | "rightbar";
  left: number;
  onStart: () => void;
  onDrag: (dx: number) => void;
  onEnd: () => void;
}) {
  const [dragging, setDragging] = useState(false);
  const origin = useRef(0);
  const latest = useRef(0);
  const frame = useRef<number | null>(null);
  const capture = useRef<{ element: HTMLDivElement; id: number } | null>(null);
  const callbacks = useRef({ onStart: props.onStart, onDrag: props.onDrag, onEnd: props.onEnd });
  callbacks.current = { onStart: props.onStart, onDrag: props.onDrag, onEnd: props.onEnd };

  const endDrag = useCallback(() => {
    const active = capture.current;
    if (active === null) return;
    capture.current = null;
    if (frame.current !== null) {
      cancelAnimationFrame(frame.current);
      frame.current = null;
    }
    if (active.element.hasPointerCapture(active.id))
      active.element.releasePointerCapture(active.id);
    setDragging(false);
    callbacks.current.onEnd();
  }, []);
  useEffect(() => endDrag, [endDrag]);

  const onPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || capture.current !== null) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    capture.current = { element: e.currentTarget, id: e.pointerId };
    origin.current = e.clientX;
    latest.current = e.clientX;
    callbacks.current.onStart();
    setDragging(true);
  }, []);
  const onPointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (capture.current?.id !== e.pointerId) return;
    latest.current = e.clientX;
    frame.current ??= requestAnimationFrame(() => {
      frame.current = null;
      callbacks.current.onDrag(latest.current - origin.current);
    });
  }, []);
  const onPointerUp = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (capture.current?.id !== e.pointerId) return;
      callbacks.current.onDrag(e.clientX - origin.current);
      endDrag();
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
      className={css.handle}
      style={{ left: props.left }}
      data-side={props.side}
      data-dragging={dragging || undefined}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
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
  useSidebarPeekEnabled,
  actions,
  renderSlot,
  t,
  mobileWebBack,
  dismissMainPanel,
  subscribeSidebarPeekDismiss,
}: AppFrameProps) {
  const layoutInfo = useStore((state) => state.layoutInfo);
  const sidebarPeekPreference = useSidebarPeekEnabled((enabled) => enabled);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const sidebarColRef = useRef<HTMLDivElement | null>(null);
  const sidebarSurfaceRef = useRef<HTMLDivElement | null>(null);
  const leadingSeatRef = useRef<HTMLDivElement | null>(null);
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
  // Phone frames keep no icon rail: the sidebar opens as a drawer over the conversation.
  const phone = viewport < PHONE_BREAKPOINT;
  const bindSwipeNavigation = useCallback<RightbarOwnerProps["bindSwipeNavigation"]>(
    (surface) => {
      const frame = frameRef.current;
      if (!phone || frame === null) return { setExpanded: () => {}, dispose: () => {} };
      return bindPhoneRightbarMotion(frame, surface);
    },
    [phone],
  );
  const sidebarCollapsed = narrow ? !layoutInfo.narrowExpanded : layoutInfo.sidebar === 0;
  // Hover Peek is active only on desktop while the left sidebar is collapsed and user preference is on.
  const peekEnabled = !phone && sidebarCollapsed && sidebarPeekPreference;
  const [peekOpen, setPeekOpen] = useState(false);
  const peekMachineRef = useRef<SidebarPeekMachine | null>(null);
  if (peekMachineRef.current === null) {
    peekMachineRef.current = createSidebarPeekMachine({
      onChange: (snapshot) => {
        setPeekOpen(snapshot.open);
      },
    });
  }
  const peekMachine = peekMachineRef.current;
  useEffect(() => () => peekMachine.dispose(), [peekMachine]);
  useEffect(() => {
    peekMachine.setEnabled(peekEnabled);
  }, [peekEnabled, peekMachine]);
  useEffect(() => {
    if (subscribeSidebarPeekDismiss === undefined) return;
    return subscribeSidebarPeekDismiss(() => {
      peekMachine.closeImmediate();
    });
  }, [peekMachine, subscribeSidebarPeekDismiss]);

  const isPointerHoveringSidebar = useCallback((): boolean => {
    const surface = sidebarSurfaceRef.current;
    const col = sidebarColRef.current;
    const leading = leadingSeatRef.current;
    try {
      return (
        surface?.matches(":hover") === true ||
        col?.matches(":hover") === true ||
        leading?.matches(":hover") === true
      );
    } catch {
      return false;
    }
  }, []);

  // Interaction locks & Escape handling while the Hover Peek floating overlay is open.
  useEffect(() => {
    if (!peekOpen) return;
    const syncOverlayLocks = (): void => {
      const pointerInside = isPointerHoveringSidebar();
      const menuOpen = hasOpenOverlayMenu();
      const dialogOpen = hasOpenOverlayDialog();
      const active = document.activeElement;
      const focusedInsideSidebar =
        isEditableElement(active) &&
        (sidebarColRef.current?.contains(active) === true ||
          active.closest('[role="dialog"]') !== null);
      peekMachine.setLock("context-menu", menuOpen, { pointerInside });
      peekMachine.setLock("focus-input", dialogOpen || focusedInsideSidebar, { pointerInside });
    };
    const onFocusChange = (): void => {
      queueMicrotask(syncOverlayLocks);
    };
    // Bubble on `window` so React row `onDragStart` has already populated
    // `THREAD_REFERENCE_MIME` in `dataTransfer`.
    const onDragStart = (event: DragEvent): void => {
      if (isSidebarPeekDragStart(event, sidebarColRef.current)) {
        peekMachine.setLock("session-drag", true);
      }
    };
    const onDragEnd = (event: DragEvent): void => {
      if (!peekMachine.getSnapshot().locks.has("session-drag")) return;
      const activeRects = [sidebarSurfaceRef.current, sidebarColRef.current, leadingSeatRef.current]
        .filter((el): el is HTMLDivElement => el !== null)
        .map((el) => el.getBoundingClientRect());
      const outcome = resolveSidebarPeekDragEnd({
        dropEffect: event.dataTransfer?.dropEffect,
        clientX: event.clientX,
        clientY: event.clientY,
        activeRects,
      });
      if (outcome.action === "close-immediate") {
        peekMachine.setLock("session-drag", false, { pointerInside: false });
        peekMachine.closeImmediate();
        return;
      }
      peekMachine.setLock("session-drag", false, { pointerInside: outcome.pointerInside });
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (hasOpenOverlayMenu() || hasOpenOverlayDialog()) return;
      if (peekMachine.handleEscape()) {
        event.preventDefault();
      }
    };
    const observer = new MutationObserver(syncOverlayLocks);
    observer.observe(document.body, { childList: true, subtree: true });
    syncOverlayLocks();
    document.addEventListener("focusin", onFocusChange);
    document.addEventListener("focusout", onFocusChange);
    window.addEventListener("dragstart", onDragStart);
    window.addEventListener("dragend", onDragEnd);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      observer.disconnect();
      document.removeEventListener("focusin", onFocusChange);
      document.removeEventListener("focusout", onFocusChange);
      window.removeEventListener("dragstart", onDragStart);
      window.removeEventListener("dragend", onDragEnd);
      window.removeEventListener("keydown", onKeyDown);
      peekMachine.setLock("session-drag", false);
    };
  }, [isPointerHoveringSidebar, peekMachine, peekOpen]);

  const handlePeekTriggerEnter = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (event.pointerType === "touch" || !peekEnabled) return;
      if (peekOpen) peekMachine.pointerEnterSurface();
      else peekMachine.pointerEnterTrigger();
    },
    [peekEnabled, peekMachine, peekOpen],
  );

  const handlePeekTriggerLeave = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (event.pointerType === "touch") return;
      const nextTarget = event.relatedTarget instanceof Node ? event.relatedTarget : null;
      if (
        nextTarget !== null &&
        (sidebarColRef.current?.contains(nextTarget) ||
          leadingSeatRef.current?.contains(nextTarget))
      ) {
        return;
      }
      peekMachine.pointerLeave();
    },
    [peekMachine],
  );
  const drawerRef = useRef<HTMLDivElement>(null);
  const drawerBodyRef = useRef<HTMLDivElement>(null);
  const backdropRef = useRef<HTMLButtonElement>(null);
  const [phoneViewTarget, setPhoneViewTarget] = useState<HTMLDivElement | null>(null);
  const [phoneViewCount, setPhoneViewCount] = useState(0);
  const enterPhoneView = useCallback(() => {
    setPhoneViewCount((count) => count + 1);
    return () => setPhoneViewCount((count) => count - 1);
  }, []);
  const setPhoneOpen = useCallback(
    (open: boolean) => {
      if (open === sidebarCollapsed) actions.toggleSidebar();
    },
    [actions, sidebarCollapsed],
  );
  const closePhoneSidebar = useCallback(() => setPhoneOpen(false), [setPhoneOpen]);
  const drawerPresent = usePhoneDrawerMotion(
    frameRef,
    drawerRef,
    backdropRef,
    phone,
    !sidebarCollapsed,
    setPhoneOpen,
  );
  useLayoutEffect(() => {
    if (drawerBodyRef.current) drawerBodyRef.current.inert = !drawerPresent;
  }, [drawerPresent, phone]);
  useModalLayer(
    drawerRef,
    phone && drawerPresent && phoneViewCount === 0,
    closePhoneSidebar,
    false,
  );
  const leftDrawerOpen = phone && !sidebarCollapsed;
  const activeMainPanelId = usePanelInfo((info) => info.activePanelId);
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
  const sidebarPreference = sidebarCollapsed
    ? 0
    : layoutInfo.sidebar === 0
      ? SIDEBAR_DEFAULT
      : layoutInfo.sidebar;
  const rightbarPreference =
    layoutInfo.rightbar ??
    (layoutInfo.rightbarDefault === "min" ? RIGHTBAR_MIN : viewport * RIGHTBAR_DEFAULT_RATIO);
  // Desktop reopen controls occupy the frame's shell.leading seat (macOS) or
  // the Windows caption row; neither platform keeps an icon rail.
  const darwin = document.documentElement.dataset.platform === "darwin";
  const collapsedWidth =
    darwin || phone || document.documentElement.hasAttribute("data-windows-titlebar")
      ? 0
      : SIDEBAR_COLLAPSED;
  // Opening on a narrow frame collapses the left sidebar. Eligibility must
  // include that space before the occupant's first shown report arrives.
  const normal = computeColumns(
    viewport,
    !layoutInfo.rightbarShown && narrow ? 0 : sidebarPreference,
    rightbarPreference,
    collapsedWidth,
  );
  const cols = computeColumns(
    viewport,
    sidebarPreference,
    layoutInfo.rightbarTrack ? rightbarPreference : 0,
    collapsedWidth,
  );
  const colsRef = useRef(cols);
  colsRef.current = cols;
  const rightbarWidth = useRef(normal.rightbar);
  rightbarWidth.current = normal.rightbar;
  const rightbarSlot = useRef<MainPanelId | null>(layoutInfo.rightbarSlot);
  rightbarSlot.current = layoutInfo.rightbarSlot;

  // The drag base is the rendered width captured at drag start (grabbing a
  // concession-clamped panel must not jump back to the stored preference);
  // it stays frozen for the whole gesture so dx deltas do not compound.
  const sidebarBase = useRef(0);
  const rightbarBase = useRef(0);
  const rightbarDragSlot = useRef<MainPanelId | null>(null);
  // Track-level transitions pause for the whole gesture: eased tracks would
  // detach the column edge from the pointer (AppFrame.module.css).
  const [dragging, setDragging] = useState(false);
  // Track easing is scoped to a discrete open/close toggle: data-animating
  // goes up when the collapse state or the rightbar track flips and comes down
  // at transition end (timeout as the reduced-motion/covered-frame fallback).
  // Steady-state viewport updates stay instant (AppFrame.module.css), and so
  // does a toggle arriving together with a viewport change — that is the
  // responsive auto-collapse firing mid window-resize, where easing would
  // chase the live window edge. The counter restarts the settle window when a
  // re-toggle interrupts a running transition.
  const [animating, setAnimating] = useState(0);
  const trackToggle = `${sidebarCollapsed}:${layoutInfo.rightbarTrack}`;
  const previousToggle = useRef(trackToggle);
  const previousViewport = useRef(viewport);
  useLayoutEffect(() => {
    const viewportChanged = previousViewport.current !== viewport;
    previousViewport.current = viewport;
    if (previousToggle.current === trackToggle) return;
    previousToggle.current = trackToggle;
    if (viewportChanged || phone) return;
    setAnimating((token) => token + 1);
  }, [trackToggle, viewport, phone]);
  useEffect(() => {
    if (animating === 0) return;
    const frame = frameRef.current;
    /* v8 ignore next -- the ref is always attached by effect time: the frame div renders unconditionally. */
    if (frame === null) return;
    const settle = () => {
      setAnimating(0);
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
  const onDragEnd = useCallback(() => {
    setDragging(false);
  }, []);
  const onSidebarStart = useCallback(() => {
    sidebarBase.current = colsRef.current.sidebar;
    setDragging(true);
  }, []);
  const onSidebarDrag = useCallback(
    (dx: number) => {
      actions.setSidebar(sidebarBase.current + dx);
    },
    [actions],
  );
  const onRightbarStart = useCallback(() => {
    rightbarBase.current = rightbarWidth.current;
    rightbarDragSlot.current = rightbarSlot.current;
    setDragging(true);
  }, []);
  const onRightbarDrag = useCallback(
    (dx: number) => {
      actions.setRightbar(rightbarBase.current - dx, rightbarDragSlot.current);
    },
    [actions],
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
      : clampWidth(rightbarPreference, RIGHTBAR_MIN, viewport * RIGHTBAR_MAX_RATIO);
  const drawerWidth = Math.min(320, Math.round(viewport * 0.86));
  const lastExpandedSidebarWidth = useRef(SIDEBAR_DEFAULT);
  if (!phone && !sidebarCollapsed && cols.sidebar >= SIDEBAR_MIN) {
    lastExpandedSidebarWidth.current = cols.sidebar;
  }
  const peekWidth = clampWidth(
    layoutInfo.sidebar > 0 ? layoutInfo.sidebar : lastExpandedSidebarWidth.current,
    SIDEBAR_MIN,
    SIDEBAR_MAX,
  );
  const desktopPeeking = !phone && sidebarCollapsed && peekOpen;
  const effectiveSidebarCollapsed = phone ? false : sidebarCollapsed;
  const effectiveSidebarWidth = phone
    ? drawerWidth - 12
    : desktopPeeking
      ? peekWidth
      : cols.sidebar;
  const sidebar = useMemo(
    () =>
      renderSlot("sidebar", {
        collapsed: effectiveSidebarCollapsed,
        peeking: desktopPeeking,
        width: effectiveSidebarWidth,
      }),
    [renderSlot, effectiveSidebarCollapsed, desktopPeeking, effectiveSidebarWidth],
  );
  // Close the phone drawer or desktop Hover Peek once the user switches sessions.
  const currentSessionId = useSessions(
    (state) =>
      Object.values(state.byId).find((session) => (session.retainedBy.mainView ?? 0) > 0)?.id,
  );
  const lastSessionId = useRef(currentSessionId);
  useEffect(() => {
    if (lastSessionId.current === currentSessionId) return;
    lastSessionId.current = currentSessionId;
    if (phone && !sidebarCollapsed) actions.toggleSidebar();
    else if (desktopPeeking) peekMachine.closeImmediate();
  }, [actions, currentSessionId, desktopPeeking, peekMachine, phone, sidebarCollapsed]);
  const lastPanelId = useRef(activeMainPanelId);
  useEffect(() => {
    if (lastPanelId.current === activeMainPanelId) return;
    lastPanelId.current = activeMainPanelId;
    if (desktopPeeking) peekMachine.closeImmediate();
  }, [activeMainPanelId, desktopPeeking, peekMachine]);
  const main = useMemo(
    () => <MainPanel usePanelInfo={usePanelInfo} renderSlot={renderSlot} />,
    [usePanelInfo, renderSlot],
  );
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

  const windowsTitlebar = document.documentElement.hasAttribute("data-windows-titlebar");
  const rightbarColumnStyle = windowsTitlebar
    ? ({ "--dsh-windows-sidebar-width": `${cols.sidebar}px` } as CSSProperties)
    : undefined;

  const frame = (
    <div
      ref={frameRef}
      className={css.frame}
      style={{
        gridTemplateColumns: `${gridSidebar}px minmax(${cols.rightbar === 0 || phone ? 0 : CENTER_MIN}px, 1fr) minmax(0px, ${phone ? 0 : rightbarMax}px)`,
      }}
      data-phone={phone || undefined}
      data-sidebar-collapsed={sidebarCollapsed || undefined}
      data-sidebar-peeking={desktopPeeking || undefined}
      data-sidebar-hidden={sidebarHidden || undefined}
      data-sidebar-zero={(!phone && cols.sidebar === 0) || undefined}
      data-rightbar-collapsed={cols.rightbar === 0 || undefined}
      data-rightbar-fullscreen={layoutInfo.rightbarFullscreen || undefined}
      data-rightbar-instant={layoutInfo.rightbarInstant || undefined}
      data-dragging={dragging || undefined}
      data-animating={animating > 0 || undefined}
      data-cx-region="app"
    >
      <DocumentTitle productTitle={productTitle} />
      {phone ? (
        <>
          <div className={css.phoneSidebarTrack} />
          <button
            ref={backdropRef}
            type="button"
            className={css.phoneBackdrop}
            aria-label={t("close")}
            tabIndex={-1}
            onClick={() => setPhoneOpen(false)}
          />
          <div
            ref={drawerRef}
            className={css.phoneDrawer}
            data-phone-drawer
            data-open={drawerPresent || undefined}
            role={phoneViewCount === 0 ? "dialog" : undefined}
            aria-modal={drawerPresent && phoneViewCount === 0 ? true : undefined}
            aria-label={productTitle}
            aria-hidden={!drawerPresent || undefined}
            tabIndex={-1}
            style={{ width: drawerWidth }}
          >
            <div ref={drawerBodyRef} className={css.phoneDrawerBody}>
              <div className={css.phoneDrawerContent} data-phone-sidebar-content>
                {sidebar}
              </div>
              <div ref={setPhoneViewTarget} className={css.phoneViews} />
            </div>
            <div
              className={css.phoneDrawerEdge}
              data-phone-drawer-edge
              aria-hidden="true"
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
              }}
            />
          </div>
        </>
      ) : (
        <div
          ref={sidebarColRef}
          className={css.sidebarCol}
          data-peeking={desktopPeeking || undefined}
          onPointerEnter={handlePeekTriggerEnter}
          onPointerLeave={handlePeekTriggerLeave}
        >
          <div
            ref={sidebarSurfaceRef}
            className={css.sidebarSurface}
            data-peeking={desktopPeeking || undefined}
            style={desktopPeeking ? { width: peekWidth } : undefined}
          >
            {sidebar}
          </div>
        </div>
      )}
      <>
        <CenterColumn>{main}</CenterColumn>
        <RightbarColumn style={rightbarColumnStyle}>
          {renderSlot("rightbar", {
            width: normal.rightbar,
            viewportWidth: viewport,
            bindSwipeNavigation,
            canShow: normal.rightbar > 0,
            trackedCenterWidth: normal.center,
          })}
        </RightbarColumn>
      </>
      <div className={css.bottomRow} data-shell-bottom>
        {renderSlot("shell.bottom", {})}
      </div>
      <div className={css.overlayLayer} data-shell-overlay>
        {overlays}
      </div>
      {leadingMounted && (
        <div
          ref={leadingSeatRef}
          className={css.leadingSeat}
          data-shell-leading
          onPointerEnter={handlePeekTriggerEnter}
          onPointerLeave={handlePeekTriggerLeave}
        >
          {leading}
        </div>
      )}
      {/* The collapsed rail is fixed-width: no resize handle while closed. */}
      {!sidebarCollapsed && (
        <DragHandle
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
