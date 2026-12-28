/** Conversation node projection for 1:1 chat UI Cards (`source.kind === "codexhost-ui-card"`). */
import { UI_CARD_NODE_SOURCE_KIND } from "@codexhost/shared-contracts";
import type {} from "@deepseek-ai/dsh-client-ui-chat/client";
import type { ConversationNodeDefinition } from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { SessionEvent } from "@deepseek-ai/dsh-session/types";

export interface UiCardChatData {
  readonly cardId: string;
  readonly fallbackText: string;
  readonly fallbackTitle?: string | undefined;
  readonly fallbackSummary?: string | undefined;
  readonly hostId?: string | undefined;
  readonly time: number;
}

declare module "@deepseek-ai/dsh-client-ui-chat/client" {
  interface ChatNodeDataMap {
    /** Interactive visual decision or offline sandboxed HTML card. */
    "ui-card": UiCardChatData;
  }
}

interface UiCardNodeState extends UiCardChatData {
  readonly seq: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAppendSurface(event: SessionEvent): boolean {
  return "surfaceOp" in event && event.surfaceOp === "append";
}

function uiCardSourceOf(
  event: Pick<SessionEvent<"user/message">, "data">,
): { readonly cardId: string; readonly hostId?: string | undefined } | null {
  const source: unknown = event.data.source;
  if (!isRecord(source) || source.kind !== UI_CARD_NODE_SOURCE_KIND) return null;
  if (typeof source.cardId !== "string" || source.cardId.trim().length === 0) return null;
  const hostId =
    typeof source.hostId === "string" && source.hostId.trim().length > 0
      ? source.hostId.trim()
      : undefined;
  return { cardId: source.cardId.trim(), ...(hostId !== undefined ? { hostId } : {}) };
}

function parseFallbackSummary(text: string): {
  readonly fallbackTitle?: string | undefined;
  readonly fallbackSummary?: string | undefined;
} {
  if (!text.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed)) return {};
    const fallbackTitle =
      typeof parsed.title === "string" && parsed.title.trim().length > 0
        ? parsed.title.trim()
        : undefined;
    const fallbackSummary =
      typeof parsed.summary === "string" && parsed.summary.trim().length > 0
        ? parsed.summary.trim()
        : typeof parsed.description === "string" && parsed.description.trim().length > 0
          ? parsed.description.trim()
          : undefined;
    return {
      ...(fallbackTitle !== undefined ? { fallbackTitle } : {}),
      ...(fallbackSummary !== undefined ? { fallbackSummary } : {}),
    };
  } catch {
    return {};
  }
}

/** Conversation node definition projecting `codexhost-ui-card` user messages into `ui-card` nodes. */
export const uiCardNodeDefinition: ConversationNodeDefinition<UiCardNodeState> = {
  kind: UI_CARD_NODE_SOURCE_KIND,
  target: "chat",
  match: (event) => {
    if (event.type !== "user/message" || !isAppendSurface(event)) return null;
    const source = uiCardSourceOf(event);
    return source === null ? null : { id: String(event.data.id), role: "start" };
  },
  start: (_context, match) => {
    if (match.event.type !== "user/message") {
      throw new Error("codexhost-ui-card start requires user/message");
    }
    const event = match.event;
    const source = uiCardSourceOf(event);
    if (source === null) {
      throw new Error("codexhost-ui-card start requires a ui-card source");
    }
    const block = event.data.content.find((item) => item.type === "text");
    const fallbackText = block?.text ?? "";
    const parsed = parseFallbackSummary(fallbackText);
    return {
      seq: event.seq,
      time: event.time,
      cardId: source.cardId,
      ...(source.hostId !== undefined ? { hostId: source.hostId } : {}),
      fallbackText,
      ...parsed,
    };
  },
  update: (context) => context.state,
  buildViewNode: (context) => {
    if (context.state === undefined) return null;
    const { seq, ...data } = context.state;
    return {
      key: context.key,
      kind: "ui-card",
      id: context.id,
      target: "chat",
      anchorSeq: seq,
      location: context.start?.location ?? { kind: "unresolved" },
      visibility: "visible",
      data,
    };
  },
};
