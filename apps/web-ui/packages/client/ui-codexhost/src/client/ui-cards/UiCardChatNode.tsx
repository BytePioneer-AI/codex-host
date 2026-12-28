/** `conversation.chat.node` renderer for 1:1 chat `ui-card` nodes. */
import { memo, type ReactNode } from "react";
import type {} from "@deepseek-ai/dsh-client-ui-chat/client";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import { remoteSessionHostIdOf } from "../groups/derive.ts";
import { UiCardView } from "./UiCardView.tsx";
import type {} from "./ui-card-node.ts";
import css from "./UiCardChatNode.module.css";

type UiCardChatNodeProps = PropsRuntime<"conversation.chat.node", "ui-card"> &
  PropsLocale<"codexhostImport">;

export const UiCardChatNode = memo(function UiCardChatNode({
  node,
  sessionId,
  t,
}: UiCardChatNodeProps): ReactNode {
  const hostId = node.data.hostId ?? remoteSessionHostIdOf(sessionId);
  return (
    <div className={css.row} data-ui-card-node={node.data.cardId}>
      <UiCardView
        cardId={node.data.cardId}
        threadId={sessionId}
        hostId={hostId}
        fallbackTitle={node.data.fallbackTitle}
        fallbackSummary={node.data.fallbackSummary}
        t={t}
      />
    </div>
  );
});
