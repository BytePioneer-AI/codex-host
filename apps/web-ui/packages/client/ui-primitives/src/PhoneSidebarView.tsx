/** Presentation outlet for sidebar-owned menus and dialogs in a phone drawer. */
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type MutableRefObject,
} from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { IconChevronLeftOutlineRegular } from "./icons/index.tsx";
import {
  createSidebarViewMotion,
  type SidebarExitHandoff,
  type SidebarViewMotionController,
} from "./phone-sidebar-view-motion.ts";
import { useModalLayer } from "./useModalLayer.ts";
import css from "./PhoneSidebarView.module.css";

const PhoneSidebarContext = createContext<{
  target: HTMLElement | null;
  backLabel: string;
  readonly open: boolean;
  close: () => void;
  enterView: () => () => void;
  returnFocus: MutableRefObject<HTMLElement | null>;
} | null>(null);

const PhoneSidebarOpenContext = createContext(false);

export function PhoneSidebarProvider({
  target,
  backLabel,
  open,
  close,
  enterView,
  children,
}: {
  target: HTMLElement | null;
  backLabel: string;
  open: boolean;
  close: () => void;
  enterView: () => () => void;
  children: ReactNode;
}) {
  const returnFocus = useRef<HTMLElement | null>(null);
  const openRef = useRef(open);
  openRef.current = open;
  // Keep the handle object stable across drawer open/close transitions so
  // static consumers (SidebarRoot, WorkspaceBrowser, Tooltip) do not re-render
  // on the animation launch frame. Callers that need reactive open state use
  // `usePhoneSidebarOpen()`.
  const value = useMemo(
    () =>
      target === null
        ? null
        : {
            target,
            backLabel,
            get open() {
              return openRef.current;
            },
            close,
            enterView,
            returnFocus,
          },
    [target, backLabel, close, enterView],
  );
  return (
    <PhoneSidebarContext.Provider value={value}>
      <PhoneSidebarOpenContext.Provider value={target !== null && open}>
        {children}
      </PhoneSidebarOpenContext.Provider>
    </PhoneSidebarContext.Provider>
  );
}

export function usePhoneSidebar() {
  return useContext(PhoneSidebarContext);
}

export function usePhoneSidebarOpen() {
  return useContext(PhoneSidebarOpenContext);
}

/** Reuses the owner's close/pending contract and the standard focus lifetime. */
export function PhoneSidebarView({
  open = true,
  title,
  onBack,
  onExitComplete,
  footerBackLabel,
  children,
  className,
  onKeyDownCapture,
}: {
  open?: boolean | undefined;
  title: string;
  onBack: () => void;
  /** Called once the exit animation finishes and the view unmounts. */
  onExitComplete?: (() => void) | undefined;
  /** Optional thumb-reachable return for callers that explicitly request one. */
  footerBackLabel?: string | undefined;
  children: ReactNode;
  className?: string | undefined;
  onKeyDownCapture?: React.KeyboardEventHandler<HTMLDivElement> | undefined;
}) {
  const sidebar = usePhoneSidebar();
  const drawerOpen = usePhoneSidebarOpen();
  const layerRef = useRef<HTMLDivElement>(null);
  const scrimRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<HTMLDivElement>(null);
  const target = sidebar?.target ?? null;
  const enterView = sidebar?.enterView;
  const returnFocus = sidebar?.returnFocus;

  const [mounted, setMounted] = useState(open);
  const [leaving, setLeaving] = useState(false);
  const [prevOpen, setPrevOpen] = useState(open);
  const motionRef = useRef<SidebarViewMotionController | null>(null);
  const exitHandoffRef = useRef<SidebarExitHandoff | null>(null);
  const onExitCompleteRef = useRef(onExitComplete);
  onExitCompleteRef.current = onExitComplete;
  const back = useRef(onBack);
  back.current = onBack;

  if (open !== prevOpen) {
    setPrevOpen(open);
    if (open) {
      setMounted(true);
      setLeaving(false);
    } else if (mounted) {
      if (!drawerOpen || target === null) {
        setMounted(false);
        setLeaving(false);
      } else {
        setLeaving(true);
      }
    }
  }

  // Keep the last rendered title/children frozen while sliding out so owners that
  // clear local content on close do not flash an empty view mid-exit.
  const snapshotRef = useRef<{ title: string; children: ReactNode }>({ title, children });
  if (open) {
    snapshotRef.current = { title, children };
  }
  useEffect(() => {
    if (!mounted) {
      snapshotRef.current = { title: "", children: null };
    }
  }, [mounted]);

  useLayoutEffect(() => {
    if (!open) return;
    return enterView?.();
  }, [open, enterView]);

  useLayoutEffect(() => {
    if (!open || target === null) return;
    const active = document.activeElement;
    const previous = active instanceof HTMLElement && active !== document.body ? active : null;
    const content = target.parentElement?.querySelector<HTMLElement>(
      "[data-phone-sidebar-content]",
    );
    if (previous && content?.contains(previous) && returnFocus) returnFocus.current = previous;
    if (content) content.inert = true;
    return () => {
      queueMicrotask(() => {
        if (content) {
          content.inert =
            target.querySelector(
              '[data-phone-sidebar-layer]:not([data-leaving="true"]) [data-phone-sidebar-view]',
            ) !== null;
        }
        const focused = document.activeElement;
        if (!target.closest("[data-phone-drawer][data-open]")) return;
        if (
          focused !== document.body &&
          focused?.isConnected &&
          !focused.matches("[data-phone-drawer]") &&
          content?.contains(focused) !== true
        )
          return;
        const fallback = target
          .closest("[data-phone-drawer]")
          ?.querySelector<HTMLElement>("[data-phone-sidebar-return]");
        const control =
          previous?.isConnected && previous.getClientRects().length > 0
            ? previous
            : returnFocus?.current?.isConnected && returnFocus.current.getClientRects().length > 0
              ? returnFocus.current
              : fallback;
        control?.focus({ preventScroll: true });
      });
    };
  }, [open, target, returnFocus]);

  // Mount/dispose the WAAPI transition + left-edge swipe-back controller.
  useLayoutEffect(() => {
    if (!mounted || target === null) return;
    const layer = layerRef.current;
    const scrim = scrimRef.current;
    const view = viewRef.current;
    if (layer === null || scrim === null || view === null) return;

    const controller = createSidebarViewMotion({
      target,
      layer,
      view,
      scrim,
      onCommitSwipeBack: (handoff) => {
        exitHandoffRef.current = handoff;
        back.current();
      },
    });
    motionRef.current = controller;
    return () => {
      controller.dispose();
      if (motionRef.current === controller) motionRef.current = null;
    };
  }, [mounted, target]);

  // Drive push-in and pop-out animations whenever `open` / `leaving` transitions.
  useLayoutEffect(() => {
    if (!mounted || target === null) return;
    const controller = motionRef.current;
    if (controller === null) return;

    if (open) {
      exitHandoffRef.current = null;
      controller.playEnter();
      return;
    }

    if (leaving) {
      if (!drawerOpen) {
        exitHandoffRef.current = null;
        controller.cancelAndReset();
        setMounted(false);
        setLeaving(false);
        onExitCompleteRef.current?.();
        return;
      }
      const handoff = exitHandoffRef.current;
      exitHandoffRef.current = null;
      controller.playExit(handoff, () => {
        setMounted(false);
        setLeaving(false);
        onExitCompleteRef.current?.();
      });
    }
  }, [mounted, open, leaving, drawerOpen, target]);

  useModalLayer(viewRef, open && drawerOpen, onBack);

  const wasDrawerOpen = useRef(drawerOpen);
  useEffect(() => {
    const closed = wasDrawerOpen.current && !drawerOpen;
    wasDrawerOpen.current = drawerOpen;
    if (closed && open) back.current();
    if (closed && leaving) {
      motionRef.current?.cancelAndReset();
      setMounted(false);
      setLeaving(false);
      onExitCompleteRef.current?.();
    }
  }, [drawerOpen, open, leaving]);

  if (target === null || !mounted) return null;

  const displayTitle = open ? title : snapshotRef.current.title;
  const displayChildren = open ? children : snapshotRef.current.children;
  const content = (
    <>
      <div className={css.header}>
        <button
          type="button"
          className={css.back}
          aria-label={sidebar!.backLabel}
          onClick={leaving ? undefined : onBack}
        >
          <IconChevronLeftOutlineRegular size={18} />
        </button>
        <h2>{displayTitle}</h2>
      </div>
      {displayChildren}
    </>
  );

  return createPortal(
    <div
      ref={layerRef}
      className={css.layer}
      data-phone-sidebar-layer=""
      data-leaving={leaving ? "true" : undefined}
      inert={leaving || undefined}
    >
      <div ref={scrimRef} className={css.scrim} aria-hidden="true" />
      <div
        ref={viewRef}
        className={clsx(className, css.view, footerBackLabel !== undefined && css.withFooter)}
        data-phone-sidebar-view={leaving ? "leaving" : "entering"}
        role="dialog"
        aria-modal="true"
        aria-label={displayTitle}
        tabIndex={-1}
        onKeyDownCapture={leaving ? undefined : onKeyDownCapture}
        onClick={(event) => event.stopPropagation()}
      >
        {footerBackLabel === undefined ? (
          content
        ) : (
          <>
            <div className={css.content}>{content}</div>
            <div className={css.footer}>
              <button
                type="button"
                className={css.footerBack}
                onClick={leaving ? undefined : onBack}
              >
                {footerBackLabel}
              </button>
            </div>
          </>
        )}
      </div>
    </div>,
    target,
  );
}
