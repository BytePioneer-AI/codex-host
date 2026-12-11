import type { ConversationSlotProps } from "../contract/slots.ts";
import { ConversationWidthControls } from "./ConversationWidthControls.tsx";
import css from "./ConversationRoot.module.css";

const CONTENT_SLOTS = { widthControls: ConversationWidthControls };

/**
 * Render the existing main Conversation frame around the extracted content.
 * @param props - the original `main.conversation` Slot props.
 * @returns the unchanged root, Header, content, and width-control subtree.
 */
export function ConversationMainPanel(props: ConversationSlotProps) {
  const { sessionId, useSession, useSessions, useConversation, renderSlot, renderFactorySlot } =
    props;
  // Select discrete scalars instead of whole session/conversation snapshots so
  // streaming chunks and event appends never re-render the top-level shell.
  const openState = useSession((s) => s.openState);
  const sessionBlank = useSession((s) => s.blank);
  const awaitingFirstTurn = useSession((s) => s.awaitingFirstTurn);
  const running = useSession((s) => s.running);
  const promptAttempted = useSession((s) => s.promptAttempted);
  const parentAvailabilityPending = useSession(
    (s) => s.subagent?.address.mode === "continuable" && s.subagent.parentAvailable === undefined,
  );
  const hasActiveTargets = useConversation((s) => s.activeTargets.size > 0);
  const shellPhase =
    openState === undefined || hasActiveTargets === undefined
      ? "blank"
      : hasActiveTargets || (!sessionBlank && !awaitingFirstTurn) || running
        ? "active"
        : promptAttempted
          ? "engaging"
          : "blank";
  const summaryBlank = useSessions((s) =>
    sessionId === undefined ? undefined : s.byId[sessionId]?.blank,
  );

  // While a session is still replaying (loading + blank) the hero/docked
  // choice is unknowable — render the composer hidden instead of flashing
  // the centered hero and snapping to the docked bar (or vice versa).
  // Exemption: a session the list summary already proves blank can only
  // land on the hero, so hiding would blank the column for the whole
  // history round-trip (the startup auto-selection flash) for nothing.
  // The exemption is deliberately open-state-wide, not loading-only: a
  // summary-blank session is the hero before its open starts (`cold`) and
  // after one fails (`error`) for the same reason — there is no history.
  // A restored continuable subagent waits for a Host summary to establish
  // parent availability. This keeps the composer
  // hidden instead of briefly rendering the parent-offline takeover.
  const settling =
    sessionId !== undefined &&
    ((shellPhase === "blank" && openState === "loading" && summaryBlank !== true) ||
      parentAvailabilityPending === true);
  const hero =
    sessionId === undefined ||
    (shellPhase === "blank" && (openState === "open" || summaryBlank === true));
  const phase = settling ? "settling" : hero ? "hero" : "active";

  return (
    <div className={css.root} data-phase={phase} data-cx-region="conversation">
      {renderSlot("conversation.header", {})}
      {renderSlot("conversation.header.notice", {})}
      {renderFactorySlot(
        "conversation.content",
        {
          variant: "main",
          phase,
          hero,
        },
        {
          slots: CONTENT_SLOTS,
        },
      )}
      {renderSlot("conversation.overlay", { phase })}
    </div>
  );
}
