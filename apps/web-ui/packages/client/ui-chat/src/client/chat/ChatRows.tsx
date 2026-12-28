/**
 * Shared non-virtualized row list used by `ReadOnlyChatView` (Side Chat and
 * read-only transcripts) so it stays direct-flow without depending on `ChatView`.
 */
import { memo, type ComponentProps } from "react";
import type { RenderEntry } from "@deepseek-ai/dsh-client-ui-conversation/client";
import { assertNever } from "@deepseek-ai/dsh-util-values";
import type { ChatViewSlotProps } from "../contract/slots.ts";
import { ChatGroupSeat } from "./ChatGroupSeat.tsx";
import { ChatNodeSeat } from "./ChatNodeSeat.tsx";
import { PendingSteeringBubble, PendingSubmissionBubble } from "./MessageItem.tsx";
import { chatRenderKey } from "./render-entry.ts";
import type { PendingInput } from "./virtual-rows.ts";

export type ChatNodeListProps = Omit<
  ComponentProps<typeof ChatNodeSeat>,
  "nodeKey" | "groupPart"
> & {
  readonly entries: readonly RenderEntry[];
  readonly useChatGroup: ChatViewSlotProps["useChatGroup"];
  readonly pendingInputs: readonly PendingInput[];
  readonly lastInputTurn: number | undefined;
};

export const ChatNodeList = memo(function ChatNodeList({
  entries,
  useChatGroup,
  pendingInputs,
  lastInputTurn,
  ...seatProps
}: ChatNodeListProps) {
  const rows = entries.map((entry) => {
    switch (entry.kind) {
      case "node":
        return (
          <ChatNodeSeat
            {...seatProps}
            key={chatRenderKey(entry)}
            nodeKey={entry.key}
            {...(entry.groupPart === undefined ? {} : { groupPart: entry.groupPart })}
          />
        );
      case "group":
        return (
          <ChatGroupSeat
            {...seatProps}
            key={chatRenderKey(entry)}
            groupKey={entry.key}
            useChatGroup={useChatGroup}
          />
        );
      default:
        return assertNever(entry);
    }
  });
  const pendingRows = pendingInputs.map((item) =>
    "requestId" in item ? (
      <PendingSubmissionBubble
        key={item.requestId}
        submission={item}
        renderMessageImages={seatProps.renderMessageImages}
        onOpenFile={seatProps.openFile}
        t={seatProps.t}
      />
    ) : (
      <PendingSteeringBubble
        key={item.id}
        content={item.content}
        renderMessageImages={seatProps.renderMessageImages}
        onOpenFile={seatProps.openFile}
        t={seatProps.t}
      />
    ),
  );
  const tail = entries.at(-1);
  const node = tail?.kind === "node" ? seatProps.nodeStore.get(tail.key) : undefined;
  // An empty opening control follows one local transcript echo, never steering.
  if (
    node?.kind === "turn-process" &&
    node.location.kind === "turn" &&
    node.location.turn.status === "open" &&
    node.location.turn.turn !== lastInputTurn
  ) {
    const index = pendingInputs.findIndex(
      (item) => "requestId" in item && item.placement === "transcript",
    );
    if (index !== -1) rows.splice(rows.length - 1, 0, ...pendingRows.splice(index, 1));
  }
  return [...rows, ...pendingRows];
});
