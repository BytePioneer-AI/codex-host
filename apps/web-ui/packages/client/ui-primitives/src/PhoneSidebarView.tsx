/** Presentation outlet for sidebar-owned menus and dialogs in a phone drawer. */
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type ReactNode,
  type RefObject,
  type MutableRefObject,
} from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { IconChevronLeftOutlineRegular } from "./icons/index.tsx";
import { useModalLayer } from "./useModalLayer.ts";
import css from "./PhoneSidebarView.module.css";

const PhoneSidebarContext = createContext<{
  target: HTMLElement | null;
  drawer: RefObject<HTMLElement>;
  backLabel: string;
  open: boolean;
  close: () => void;
  enterView: () => () => void;
  returnFocus: MutableRefObject<HTMLElement | null>;
} | null>(null);

export function PhoneSidebarProvider({
  target,
  drawer,
  backLabel,
  open,
  close,
  enterView,
  children,
}: {
  target: HTMLElement | null;
  drawer: RefObject<HTMLElement>;
  backLabel: string;
  open: boolean;
  close: () => void;
  enterView: () => () => void;
  children: ReactNode;
}) {
  const returnFocus = useRef<HTMLElement | null>(null);
  const value = useMemo(
    () =>
      target === null ? null : { target, drawer, backLabel, open, close, enterView, returnFocus },
    [target, drawer, backLabel, open, close, enterView],
  );
  return <PhoneSidebarContext.Provider value={value}>{children}</PhoneSidebarContext.Provider>;
}

export function usePhoneSidebar() {
  return useContext(PhoneSidebarContext);
}

/** Reuses the owner's close/pending contract and the standard focus lifetime. */
export function PhoneSidebarView({
  title,
  onBack,
  details,
  returnTo,
  children,
  className,
  onKeyDownCapture,
}: {
  title: string;
  onBack: () => void;
  details?: ReactNode;
  returnTo?: HTMLElement | null | undefined;
  children: ReactNode;
  className?: string | undefined;
  onKeyDownCapture?: React.KeyboardEventHandler<HTMLDivElement> | undefined;
}) {
  const sidebar = usePhoneSidebar();
  const view = useRef<HTMLDivElement>(null);
  const target = sidebar?.target;
  const drawer = sidebar?.drawer;
  const enterView = sidebar?.enterView;
  const returnFocus = sidebar?.returnFocus;
  useLayoutEffect(() => enterView?.(), [enterView]);
  useLayoutEffect(() => {
    const active = document.activeElement;
    const previous =
      returnTo ?? (active instanceof HTMLElement && active !== document.body ? active : null);
    const content = drawer?.current?.querySelector<HTMLElement>("[data-phone-sidebar-content]");
    if (previous && content?.contains(previous) && returnFocus) returnFocus.current = previous;
    if (content) content.inert = true;
    return () => {
      queueMicrotask(() => {
        if (content) content.inert = target?.querySelector("[data-phone-sidebar-view]") !== null;
        const focused = document.activeElement;
        if (!drawer?.current?.hasAttribute("data-open")) return;
        if (
          focused !== document.body &&
          focused?.isConnected &&
          !focused.matches("[data-phone-drawer]") &&
          content?.contains(focused) !== true
        )
          return;
        const fallback = drawer?.current?.querySelector<HTMLElement>("[data-phone-sidebar-return]");
        const control =
          previous?.isConnected && previous.getClientRects().length > 0
            ? previous
            : returnFocus?.current?.isConnected && returnFocus.current.getClientRects().length > 0
              ? returnFocus.current
              : fallback;
        control?.focus({ preventScroll: true });
      });
    };
  }, [target, drawer, returnFocus, returnTo]);
  useModalLayer(view, sidebar?.open === true, onBack);
  const back = useRef(onBack);
  back.current = onBack;
  const wasDrawerOpen = useRef(sidebar?.open === true);
  useEffect(() => {
    const closed = wasDrawerOpen.current && sidebar?.open === false;
    wasDrawerOpen.current = sidebar?.open === true;
    if (closed) back.current();
  }, [sidebar?.open]);
  if (sidebar?.target == null) return null;
  return createPortal(
    <div className={css.layer} onClick={(event) => event.stopPropagation()}>
      <button
        type="button"
        className={css.scrim}
        aria-hidden="true"
        tabIndex={-1}
        onClick={onBack}
      />
      <div
        ref={view}
        className={clsx(className, css.view, details != null && css.withDetails)}
        data-phone-sidebar-view
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        onKeyDownCapture={onKeyDownCapture}
      >
        <div className={css.header}>
          <button
            type="button"
            className={css.back}
            aria-label={sidebar.backLabel}
            onClick={onBack}
          >
            <IconChevronLeftOutlineRegular />
          </button>
          <h2>{title}</h2>
        </div>
        {details}
        {children}
      </div>
    </div>,
    sidebar.target,
  );
}
