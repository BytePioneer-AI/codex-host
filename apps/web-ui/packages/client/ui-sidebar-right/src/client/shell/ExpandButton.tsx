/**
 * The way into a hidden panel: one button in the conversation header's corner
 * seat, shown while collapsed in single-pane mode, and always present per pane
 * in split-conversation mode so each pane controls its own right sidebar.
 */
import type { ShortcutCatalogEntry } from "@deepseek-ai/dsh-client-shortcuts/client";
import type { SplitWorkspaceSummary } from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { InjectFace, HostObservable } from "@deepseek-ai/dsh-client-ui-slots";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { ReactNode } from "react";
import {
  Button,
  IconPanelLeftOutlineRegular,
  isMobileDevice,
  Tooltip,
  triggerMobileHapticPress,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale, PropsRuntime, PropsStore } from "@deepseek-ai/dsh-client-ui-slots";
import type { createSidebarRightStore } from "../stores.ts";
import css from "./ExpandButton.module.css";

/** The button's props: the header corner seat, the shared store, split context, and copy. */
export type ExpandButtonProps = PropsRuntime<"conversation.session.header.corner"> &
  PropsStore<ReturnType<typeof createSidebarRightStore>> &
  PropsLocale<"sidebarRight"> &
  InjectFace<{
    hooks: {
      shortcuts: HostObservable<readonly ShortcutCatalogEntry[]>;
      splitWorkspace: HostObservable<SplitWorkspaceSummary>;
      rightbarShown: HostObservable<boolean>;
    };
    toggleSplitPaneRightbar: (sessionId: SessionId) => void;
  }>;

/** Opens or toggles the right sidebar for this pane's session. */
export function ExpandButton({
  sessionId,
  useStore,
  actions,
  t,
  useShortcuts,
  useSplitWorkspace,
  useRightbarShown,
  toggleSplitPaneRightbar,
}: ExpandButtonProps): ReactNode {
  // A session with no surface yet is collapsed: the panel seat materializes the
  // surface on its own mount, and until then there is nothing expanded.
  const shortcut = useShortcuts((entries) =>
    entries.find((entry) => entry.id === "sidebar.right.toggle"),
  );
  const ownExpanded = useStore((state) => state.bySession[sessionId]?.layout.expanded ?? false);
  const splitWorkspace = useSplitWorkspace((snapshot) => snapshot);
  const rightbarShown = useRightbarShown((value) => value);
  const isSplit = splitWorkspace.panes.length >= 2;
  const isFocusedSplitPane =
    isSplit && splitWorkspace.panes.some((pane) => pane.focused && pane.sessionId === sessionId);
  const isActiveSplitRightbar = isSplit && rightbarShown && isFocusedSplitPane;

  if (!isSplit && ownExpanded && !isMobileDevice()) return null;

  const disabled = !isSplit && ownExpanded;
  const tooltipLabel = isActiveSplitRightbar ? t("chrome.collapse") : t("chrome.expand");
  const ariaLabel = isActiveSplitRightbar ? t("chrome.collapseAria") : t("chrome.expandAria");
  const buttonClass = isSplit
    ? isActiveSplitRightbar
      ? `${css.button} ${css.active}`
      : css.button
    : ownExpanded
      ? `${css.button} ${css.expanded}`
      : css.button;

  return (
    <Tooltip
      label={tooltipLabel}
      shortcutKeys={isSplit && !isFocusedSplitPane ? undefined : shortcut?.keys}
      side="bottom"
      delayMs={500}
      disabled={disabled}
    >
      <Button
        size="sm"
        className={buttonClass}
        disabled={disabled}
        aria-label={ariaLabel}
        aria-pressed={isSplit ? isActiveSplitRightbar : undefined}
        aria-keyshortcuts={isSplit && !isFocusedSplitPane ? undefined : shortcut?.aria}
        data-sidebar-right-expand
        data-sidebar-right-active={isActiveSplitRightbar ? "true" : undefined}
        onClick={(event) => {
          event.stopPropagation();
          triggerMobileHapticPress(event);
          if (isSplit) {
            toggleSplitPaneRightbar(sessionId);
          } else {
            actions.setExpanded(sessionId, true);
          }
        }}
      >
        <IconPanelLeftOutlineRegular size={18} className={css.icon} />
      </Button>
    </Tooltip>
  );
}
