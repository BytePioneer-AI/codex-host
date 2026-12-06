/** Resident conversation navigation and Session-specific header content. */
import clsx from "clsx";
import { Button, IconCloseOutlineRegular, Tooltip } from "@deepseek-ai/dsh-client-ui-primitives";
import type { ConversationHeaderProps } from "../contract/slots.ts";
import { conversationPhase } from "../contract/snapshot.ts";
import { useSplitPaneContext } from "../split/context.ts";
import css from "./ConversationRoot.module.css";

/** A Session-maybe header remounts on selection; resolve its current focus surface after commit. */
function restoreNavigationFocus(): void {
  const focus = (): void => {
    const header = document.querySelector<HTMLElement>("[data-conversation-navigation-focus]");
    const control = header?.querySelector<HTMLElement>("[data-navigation-focus-return]");
    const target =
      control !== undefined && control !== null && control.getClientRects().length > 0
        ? control
        : header;
    target?.focus({ preventScroll: true });
  };
  focus();
  requestAnimationFrame(() => {
    if (document.activeElement === document.body) focus();
  });
}

/**
 * Keeps global navigation available before a Session exists.
 * @param props - Optional Session sources and authorized header slots.
 * @returns The persistent header with any selected Session's title and views.
 */
export function ConversationHeader({
  sessionId,
  useSession,
  useConversation,
  renderSlot,
  t,
}: ConversationHeaderProps) {
  const session = useSession((s) => s);
  const conversation = useConversation((s) => s);
  const split = useSplitPaneContext();
  const blank =
    session === undefined ||
    conversation === undefined ||
    (session.blank && conversationPhase(session, conversation) === "blank");
  return (
    <header
      className={clsx(
        css.header,
        blank && css.headerBlank,
        sessionId === undefined && css.headerSessionless,
        split.isSplit && css.headerSplit,
        split.isSplit && !split.isFocused && css.headerSplitUnfocused,
      )}
      data-window-drag
      data-conversation-header=""
      data-conversation-navigation-focus
      data-cx-region="topbar"
      data-split-header={split.isSplit ? "true" : undefined}
      data-split-first={split.isSplit ? (split.isFirst ? "true" : "false") : undefined}
      tabIndex={-1}
    >
      {(!split.isSplit || split.isFirst) && (
        <div className={css.headerLeading} data-conversation-header-leading="">
          {renderSlot("conversation.header.leading", {})}
        </div>
      )}
      {sessionId === undefined ? (
        <div className={css.titleRow}>
          {renderSlot("conversation.header.navigation", { restoreNavigationFocus })}
          <div className={css.headerCorner} data-conversation-header-corner="">
            <span className={css.phoneTrailingAction}>
              {renderSlot("conversation.header.trailing", {})}
            </span>
            {split.isSplit && split.onClosePane !== undefined && (
              <Tooltip label={t("split.closePane")} side="bottom" delayMs={400}>
                <Button
                  size="sm"
                  className={css.splitCloseButton}
                  aria-label={t("split.closePane")}
                  data-split-pane-close=""
                  onClick={(event) => {
                    event.stopPropagation();
                    split.onClosePane?.();
                  }}
                >
                  <IconCloseOutlineRegular className={css.splitCloseIcon} />
                </Button>
              </Tooltip>
            )}
          </div>
        </div>
      ) : (
        renderSlot("conversation.session.header", {
          hideChrome: blank,
          titleNavigation: renderSlot("conversation.header.navigation", { restoreNavigationFocus }),
          trailingAction: renderSlot("conversation.header.trailing", {}),
        })
      )}
      {renderSlot("conversation.header.shortcuts", { restoreNavigationFocus })}
    </header>
  );
}
