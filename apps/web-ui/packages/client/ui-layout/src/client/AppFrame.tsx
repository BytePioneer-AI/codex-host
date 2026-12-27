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
  dismissBackLayer,
  focusWithoutRing,
  observeComposition,
  PhoneSidebarProvider,
  Toast,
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
  PHONE_BREAKPOINT,
  RIGHTBAR_MAX_RATIO,
  RIGHTBAR_MIN,
  SIDEBAR_AUTO_COLLAPSE,
  SIDEBAR_COLLAPSED,
} from "./columns.ts";
import { DocumentTitle } from "./DocumentTitle.tsx";
import type { RightbarOwnerProps } from "./index.ts";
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
  onDrag: (dx: number, commit: boolean) => void;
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
      callbacks.current.onDrag(latest.current - origin.current, false);
    });
  }, []);
  const onPointerUp = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (capture.current?.id !== e.pointerId) return;
      callbacks.current.onDrag(e.clientX - origin.current, true);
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
  // Phone frames keep no icon rail: the sidebar opens as a drawer over the conversation.
  const phone = viewport < PHONE_BREAKPOINT;
  const sidebarCollapsed = resolveEffectiveSidebarCollapsed(layoutInfo);
  const drawerRef = useRef<HTMLDivElement>(null);
  const drawerBodyRef = useRef<HTMLDivElement>(null);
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
  const drawerPresent = usePhoneDrawerMotion(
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
    if (drawerBodyRef.current) drawerBodyRef.current.inert = !leftDrawerOpen;
  }, [leftDrawerOpen, phone]);
  useModalLayer(drawerRef, leftDrawerOpen && phoneViewCount === 0, closePhoneSidebar, false);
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
  const rightbarMoved = useRef(false);
  // Track-level transitions pause for the whole gesture: eased tracks would
  // detach the column edge from the pointer (AppFrame.module.css).
  const [dragging, setDragging] = useState(false);
  const draggingRef = useRef(false);
  draggingRef.current = dragging;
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
    (dx: number, commit: boolean) => {
      const width = sidebarBase.current + dx;
      actions.setSidebar(width);
      if (commit && dx !== 0) saveSidebarWidth(width);
    },
    [actions],
  );
  const onRightbarStart = useCallback(() => {
    rightbarBase.current = rightbarWidth.current;
    rightbarDragSlot.current = rightbarSlot.current;
    rightbarMoved.current = false;
    setDragging(true);
  }, []);
  const onRightbarDrag = useCallback(
    (dx: number) => {
      if (dx === 0 && !rightbarMoved.current) return;
      rightbarMoved.current = true;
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
      data-sidebar-hidden={(!phone && sidebarHidden) || undefined}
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
        <div className={css.sidebarCol}>{sidebar}</div>
      )}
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
            onClick={() => {
              if (stageRef.current?.getAttribute("data-phone-stage-active") !== "right") {
                setPhoneOpen(false);
              }
            }}
          />
        )}
      </div>
      <RightbarColumn style={rightbarColumnStyle}>
        {renderSlot("rightbar", {
          width: normal.rightbar,
          viewportWidth: viewport,
          bindSwipeNavigation,
          canShow: normal.rightbar > 0,
          trackedCenterWidth: normal.center,
        })}
      </RightbarColumn>
      <div className={css.bottomRow} data-shell-bottom>
        {renderSlot("shell.bottom", {})}
      </div>
      <div className={css.overlayLayer} data-shell-overlay>
        {overlays}
      </div>
      {/* Neither the collapsed rail nor the phone drawer is resizable. */}
      {!phone && !sidebarCollapsed && (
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
