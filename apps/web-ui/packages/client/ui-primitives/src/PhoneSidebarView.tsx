/** Presentation outlet for sidebar-owned menus and dialogs in a phone drawer. */
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type ReactNode,
  type MutableRefObject,
} from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { IconChevronLeftOutlineRegular } from "./icons/index.tsx";
import { useModalLayer } from "./useModalLayer.ts";
import css from "./PhoneSidebarView.module.css";

const PhoneSidebarContext = createContext<{
  target: HTMLElement | null;
  backLabel: string;
  readonly open: boolean;
  close: () => void;
  /**
   * Close, and run `work` once the slide is on screen. Rendering the next page in the same task
   * as the tap would hold the drawer still until that render finishes.
   */
  closeThen: (work: () => void) => void;
  enterView: () => () => void;
  returnFocus: MutableRefObject<HTMLElement | null>;
} | null>(null);

const PhoneSidebarOpenContext = createContext(false);

export function PhoneSidebarProvider({
  target,
  backLabel,
  open,
  close,
  closeThen,
  enterView,
  children,
}: {
  target: HTMLElement | null;
  backLabel: string;
  open: boolean;
  close: () => void;
  closeThen: (work: () => void) => void;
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
            closeThen,
            enterView,
            returnFocus,
          },
    [target, backLabel, close, closeThen, enterView],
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
  title,
  onBack,
  footerBackLabel,
  children,
  className,
  onKeyDownCapture,
}: {
  title: string;
  onBack: () => void;
  /** Optional thumb-reachable return for the session details view only. */
  footerBackLabel?: string | undefined;
  children: ReactNode;
  className?: string | undefined;
  onKeyDownCapture?: React.KeyboardEventHandler<HTMLDivElement> | undefined;
}) {
  const sidebar = usePhoneSidebar();
  const drawerOpen = usePhoneSidebarOpen();
  const view = useRef<HTMLDivElement>(null);
  const target = sidebar?.target;
  const enterView = sidebar?.enterView;
  const returnFocus = sidebar?.returnFocus;
  useLayoutEffect(() => enterView?.(), [enterView]);
  useLayoutEffect(() => {
    const active = document.activeElement;
    const previous = active instanceof HTMLElement && active !== document.body ? active : null;
    const content = target?.parentElement?.querySelector<HTMLElement>(
      "[data-phone-sidebar-content]",
    );
    if (previous && content?.contains(previous) && returnFocus) returnFocus.current = previous;
    if (content) content.inert = true;
    return () => {
      queueMicrotask(() => {
        if (content) content.inert = target?.querySelector("[data-phone-sidebar-view]") !== null;
        const focused = document.activeElement;
        if (!target?.closest("[data-phone-drawer][data-open]")) return;
        if (
          focused !== document.body &&
          focused?.isConnected &&
          !focused.matches("[data-phone-drawer]") &&
          content?.contains(focused) !== true
        )
          return;
        const fallback = target
          ?.closest("[data-phone-drawer]")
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
  }, [target, returnFocus]);
  useModalLayer(view, drawerOpen, onBack);
  const back = useRef(onBack);
  back.current = onBack;
  const wasDrawerOpen = useRef(drawerOpen);
  useEffect(() => {
    const closed = wasDrawerOpen.current && !drawerOpen;
    wasDrawerOpen.current = drawerOpen;
    if (closed) back.current();
  }, [drawerOpen]);
  if (sidebar?.target == null) return null;
  const content = (
    <>
      <div className={css.header}>
        <button type="button" className={css.back} aria-label={sidebar.backLabel} onClick={onBack}>
          <IconChevronLeftOutlineRegular size={18} />
        </button>
        <h2>{title}</h2>
      </div>
      {children}
    </>
  );
  return createPortal(
    <div
      ref={view}
      className={clsx(className, css.view, footerBackLabel !== undefined && css.withFooter)}
      data-phone-sidebar-view
      role="dialog"
      aria-modal="true"
      aria-label={title}
      tabIndex={-1}
      onKeyDownCapture={onKeyDownCapture}
      onClick={(event) => event.stopPropagation()}
    >
      {footerBackLabel === undefined ? (
        content
      ) : (
        <>
          <div className={css.content}>{content}</div>
          <div className={css.footer}>
            <button type="button" className={css.footerBack} onClick={onBack}>
              {footerBackLabel}
            </button>
          </div>
        </>
      )}
    </div>,
    sidebar.target,
  );
}
