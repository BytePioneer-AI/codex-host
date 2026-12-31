import { memo, useEffect, useRef, useState } from "react";
import type { PropsRenderSlots } from "@deepseek-ai/dsh-client-ui-slots";
import type { ChatNodeViewProps, TurnTailOwnerProps } from "../contract/slots.ts";
import { MessageIconActions } from "./MessageIconActions.tsx";
import { TurnChangesCard } from "./TurnChangesCard.tsx";
import { assistantText } from "./turn-assistant.ts";
import { useTurnMessageTime } from "./turn-message-time.ts";
import { hasAssistantReplyContent } from "../contract/assistant-content.ts";
import type { ChatNode } from "../contract/chat-nodes.ts";
import type { ChatSnapshot } from "../contract/snapshot.ts";
import { resolveTurnTailActions } from "../conversation-nodes/turn-tail.ts";
import css from "./TurnTailNodeView.module.css";

type TurnTailNodeViewProps = ChatNodeViewProps<"turn-tail"> &
  PropsRenderSlots<"conversation.chat.turnTail" | "conversation.chat.assistant-actions">;

function lastContent(
  snapshot: ChatSnapshot,
  turn: number,
  skipWarning: boolean,
): ChatNode | undefined {
  const keys = snapshot.locations.getTurn(turn);
  for (let index = keys.length - 1; index >= 0; index--) {
    const node = snapshot.nodes.get(keys[index] as string) as ChatNode | undefined;
    if (
      node === undefined ||
      node.kind === "turn-tail" ||
      node.kind === "turn-process" ||
      (skipWarning && node.kind === "turn-max-tokens")
    )
      continue;
    return node;
  }
  return undefined;
}

/** Turn-local actions and feature tail over the Location index, independent of Assistant placement. */
export const TurnTailNodeView = memo(function TurnTailNodeView({
  node,
  readOnly,
  openFile,
  forkAt,
  messageFork,
  handoffAt,
  bringToMain,
  loadTurnDiffs,
  renderSlot,
  t,
  useChat,
  useSession,
  useProjection,
}: TurnTailNodeViewProps) {
  const historyReady = useSession((snapshot) => snapshot.openState === "open");
  const forking = useRef(false);
  const mounted = useRef(true);
  const [localForkPending, setLocalForkPending] = useState(false);
  const [localForkError, setLocalForkError] = useState<string>();
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );
  const data = node.data;
  const nodeStore = useChat((snapshot) => snapshot.nodes);
  const hasLaterChatNode = useChat(
    (snapshot) => (lastContent(snapshot, data.turn, true)?.anchorSeq ?? -1) > data.seq,
  );
  const isLatestTurnTail = useChat((snapshot) => {
    for (let index = snapshot.timeline.turnOrder.length - 1; index >= 0; index -= 1) {
      const candidateTurn = snapshot.timeline.turnOrder[index];
      if (candidateTurn === undefined) continue;
      if (snapshot.timeline.turns.get(candidateTurn)?.data.get("turn-tail") !== undefined) {
        return candidateTurn === data.turn;
      }
    }
    return false;
  });
  const hasAlwaysVisibleCompletedReply = useChat((snapshot) => {
    if (data.closing === null) return !data.branchUnavailable;
    const last = lastContent(snapshot, data.turn, false);
    if (last?.kind !== "assistant-step") return !data.branchUnavailable;
    const block = last.data.blocks.findLast(
      (candidate) =>
        (candidate.kind !== "text" && candidate.kind !== "reasoning") ||
        candidate.text.trim() !== "",
    );
    return !data.branchUnavailable || (block !== undefined && hasAssistantReplyContent([block]));
  });
  const turn =
    node.location.kind === "turn" || node.location.kind === "step" ? node.location.turn : undefined;
  const time = useTurnMessageTime(useProjection, turn?.turn, "end");
  if (turn === undefined) return null;
  const closing = data.closing;
  const owner: TurnTailOwnerProps = { turn, seq: closing?.finalNode.seq ?? data.seq, openFile };
  const tail = readOnly === true ? null : renderSlot("conversation.chat.turnTail", owner);
  const canFork = messageFork !== undefined || forkAt !== undefined;
  const canHandoff = readOnly !== true && handoffAt !== undefined;
  const {
    showActions: canShowTurnBoundaryActions,
    alwaysReveal: alwaysRevealActions,
    handoffUnavailable,
  } = resolveTurnTailActions({
    closingPresent: closing !== null,
    branchUnavailable: data.branchUnavailable,
    canFork,
    canHandoff,
    isLatestTurnTail,
    hasAlwaysVisibleCompletedReply,
    hasLaterChatNode,
    historyReady,
  });
  if (!canShowTurnBoundaryActions)
    return tail === null ? null : (
      <div className={css.root} data-turn-tail={data.turn}>
        {tail}
      </div>
    );
  // Interruption-frozen partials carry no messageId, so they address no
  // durable message and contribute no per-message actions.
  const messageId = closing?.finalNode.messageId;
  const assistantActions =
    readOnly === true || messageId === undefined
      ? null
      : renderSlot("conversation.chat.assistant-actions", { messageId });
  const replyText = closing === null ? undefined : assistantText(closing.blocks);
  const branchPending =
    messageFork !== undefined ? messageFork.pendingSeq === data.seq : localForkPending;
  const branchDisabled =
    messageFork !== undefined
      ? messageFork.pendingSeq !== null && messageFork.pendingSeq !== data.seq
      : false;
  const forkError =
    messageFork !== undefined
      ? messageFork.error?.seq === data.seq
        ? messageFork.error.message
        : undefined
      : localForkError;
  return (
    <div
      className={css.root}
      data-turn-tail={data.turn}
      data-actions-reveal={alwaysRevealActions ? "always" : "hover"}
    >
      <TurnChangesCard
        nodeStore={nodeStore}
        turn={data.turn}
        t={t}
        useProjection={useProjection}
        loadTurnDiffs={loadTurnDiffs}
        openFile={openFile}
      />
      {tail}
      <MessageIconActions
        text={replyText}
        time={time}
        clock="end"
        onBringToMain={
          bringToMain !== undefined &&
          messageId !== undefined &&
          replyText !== undefined &&
          replyText.trim().length > 0
            ? () => bringToMain(replyText)
            : undefined
        }
        // The branch action owns boundary resolution: it sends the real
        // turn/end seq it already has, and the Host cuts exactly there.
        onBranch={
          !canFork
            ? undefined
            : () => {
                if (!historyReady) return;
                if (messageFork !== undefined) {
                  messageFork.fork(data.seq);
                  return;
                }
                if (forkAt === undefined || forking.current) return;
                forking.current = true;
                setLocalForkPending(true);
                setLocalForkError(undefined);
                void Promise.resolve()
                  .then(() => forkAt(data.seq))
                  .catch((error: unknown) => {
                    if (!mounted.current) return;
                    setLocalForkError(error instanceof Error ? error.message : String(error));
                  })
                  .finally(() => {
                    forking.current = false;
                    if (mounted.current) setLocalForkPending(false);
                  });
              }
        }
        branchPending={branchPending}
        branchDisabled={branchDisabled}
        branchUnavailable={!historyReady || data.branchUnavailable || hasLaterChatNode}
        onHandoff={
          !canHandoff
            ? undefined
            : () => {
                if (!historyReady) return;
                handoffAt(data.seq);
              }
        }
        handoffUnavailable={handoffUnavailable}
        className={css.actions}
        extraActions={assistantActions}
        t={t}
      />
      {forkError !== undefined && (
        <p role="alert" className={css.forkError}>
          {t("message.branchFailed", { message: forkError })}
        </p>
      )}
    </div>
  );
});
