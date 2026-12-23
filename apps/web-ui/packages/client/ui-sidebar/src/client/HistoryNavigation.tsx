/** Global Back/Forward buttons beside the sidebar toggle. */
import type { ReactNode } from "react";
import clsx from "clsx";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { Tooltip, type TooltipSide } from "@deepseek-ai/dsh-client-ui-primitives";
import type { InjectFace, PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type { SidebarRootInjected } from "./contract/slots.ts";
import css from "./HistoryNavigation.module.css";

/** Shortcut commands registered by ui-workspace (navigation-history-input.ts). */
const BACK_SHORTCUT = "navigation.back";
const FORWARD_SHORTCUT = "navigation.forward";

/** Props shared by the sidebar column and the window-chrome seat. */
export type HistoryNavigationProps = Pick<
  InjectFace<SidebarRootInjected>,
  "goBack" | "goForward" | "useNavigationHistory" | "useShortcuts"
> &
  Pick<PropsLocale<"sidebar">, "t"> & {
    /** Tooltip placement; the Windows caption row keeps tooltips below itself. */
    tooltipSide?: TooltipSide;
    className?: string;
  };

/**
 * Back and Forward over the main view (Threads, drafts, global panels).
 * Unavailable directions stay focusable and announce themselves as disabled.
 */
export function HistoryNavigation({
  goBack,
  goForward,
  useNavigationHistory,
  useShortcuts,
  t,
  tooltipSide = "bottom",
  className,
}: HistoryNavigationProps) {
  const canGoBack = useNavigationHistory((state) => state.canGoBack);
  const canGoForward = useNavigationHistory((state) => state.canGoForward);
  const backShortcut = useShortcuts((rows) => rows.find((row) => row.id === BACK_SHORTCUT));
  const forwardShortcut = useShortcuts((rows) => rows.find((row) => row.id === FORWARD_SHORTCUT));
  const button = (
    label: string,
    shortcut: typeof backShortcut,
    enabled: boolean,
    run: () => void,
    icon: ReactNode,
  ) => (
    <Tooltip label={label} shortcutKeys={shortcut?.keys} delayMs={500} side={tooltipSide}>
      <button
        type="button"
        className={css.button}
        aria-label={label}
        aria-keyshortcuts={shortcut?.aria}
        aria-disabled={enabled ? undefined : true}
        onClick={() => {
          if (enabled) run();
        }}
      >
        {icon}
      </button>
    </Tooltip>
  );
  return (
    <div className={clsx(css.group, className)} data-history-navigation>
      {button(
        t("history.back"),
        backShortcut,
        canGoBack,
        goBack,
        <ChevronLeft size={15} strokeWidth={1.7} aria-hidden="true" />,
      )}
      {button(
        t("history.forward"),
        forwardShortcut,
        canGoForward,
        goForward,
        <ChevronRight size={15} strokeWidth={1.7} aria-hidden="true" />,
      )}
    </div>
  );
}
