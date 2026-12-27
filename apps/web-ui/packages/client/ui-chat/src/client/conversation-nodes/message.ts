import type { Context } from "@deepseek-ai/cordis";
import type {
  ContextMessageNode,
  ConversationNodeDefinition,
  SteeringMessageNode,
  UserMessageNode,
} from "@deepseek-ai/dsh-client-ui-conversation/client";
import { isAppendSurfaceEvent, isReplacementSurfaceEvent } from "@deepseek-ai/dsh-session/surface";
import {
  responseAnnotationsOf,
  type ResponseAnnotation,
} from "@codexhost/shared-contracts/annotations";
import { parseGroupContextMessage } from "@codexhost/shared-contracts/group-chat";
import type { InboxState } from "./inbox.ts";
import { chatNode } from "./common.ts";
import { contextForm, contextProducer } from "./event-projection.ts";

interface ReferencedUserMessageNode extends UserMessageNode {
  /** Labels cited by the immediately following session-reference context. */
  readonly referenceLabels?: readonly string[];
  /** Skill names the same step's `skill-invocation` injections loaded. */
  readonly skillNames?: readonly string[];
  /** Selected passages this message carried, in attachment order. */
  readonly responseAnnotations?: readonly ResponseAnnotation[];
  /** Selected passages carried inside a `<codexhost_group>` wake envelope. */
  readonly groupResponseAnnotations?: readonly ResponseAnnotation[];
}

interface ReferencedSteeringMessageNode extends SteeringMessageNode {
  /** Labels cited by the immediately following session-reference context. */
  readonly referenceLabels?: readonly string[];
  /** Skill names the same step's `skill-invocation` injections loaded. */
  readonly skillNames?: readonly string[];
  /** Selected passages this message carried, in attachment order. */
  readonly responseAnnotations?: readonly ResponseAnnotation[];
  /** Selected passages carried inside a `<codexhost_group>` wake envelope. */
  readonly groupResponseAnnotations?: readonly ResponseAnnotation[];
}

type MessageNode =
  | ReferencedUserMessageNode
  | ReferencedSteeringMessageNode
  | (ContextMessageNode & { readonly waking?: boolean });

declare module "../contract/chat-nodes.ts" {
  interface ChatNodeDataMap {
    /** Ordinary turn-opening user message. */
    user: ReferencedUserMessageNode;
    /** User message admitted into an active turn. */
    steering: ReferencedSteeringMessageNode;
    /** Non-user context injected into model history. */
    context: ContextMessageNode;
    /** Non-human input that starts a Turn. */
    "turn-trigger": ContextMessageNode;
  }
}

function isCompactionCheckpoint(
  event: Parameters<ConversationNodeDefinition["match"]>[0],
): boolean {
  if (event.type !== "user/message" || !isReplacementSurfaceEvent(event)) return false;
  const source = event.data.source as { kind?: unknown };
  return source.kind === "compact-checkpoint";
}

/** Context presentation shared by user-role injections and developer messages. */
function contextMessage(
  event: Pick<ContextMessageNode, "seq" | "time">,
  message: Pick<ContextMessageNode, "content" | "source">,
): ContextMessageNode {
  return {
    kind: "context",
    seq: event.seq,
    time: event.time,
    content: message.content,
    source: message.source,
    producer: contextProducer(message.source),
    form: contextForm(message.source),
  };
}

/** User, steering, and injected-context message classification Definition. */
export const messageDefinition: ConversationNodeDefinition<MessageNode> = {
  kind: "input-message",
  target: "chat",
  match: (event) => {
    if (event.type === "user/message") {
      return isAppendSurfaceEvent(event) && !isCompactionCheckpoint(event)
        ? { id: String(event.data.id), role: "start" }
        : null;
    }
    return null;
  },
  start: (_context, match, reader) => {
    const event = match.event;
    if (event.type !== "user/message") throw new Error("input-message start requires user/message");
    if (event.data.source.kind !== "user") {
      const nextTurn = reader.previous<InboxState>("inbox-next-turn")?.state;
      const nextStep = reader.previous<InboxState>("inbox-next-step")?.state;
      const location = match.location;
      const turnStart = location.kind === "step" ? location.turn.start?.seq : undefined;
      // An idle steer opens Step 1 without a next-turn claim in this Turn.
      // A human in that same next-step claim owns the opening instead of its notices.
      const idleSteer =
        location.kind === "step" &&
        location.step.step === 1 &&
        turnStart !== undefined &&
        (nextStep?.claimSeq ?? -1) > turnStart &&
        (nextTurn?.claimSeq ?? -1) < turnStart &&
        nextStep?.claimedHuman === false &&
        nextStep.currentClaimed.has(String(event.data.id));

      return {
        ...contextMessage(event, event.data),
        waking: nextTurn?.currentClaimed.has(String(event.data.id)) === true || idleSteer,
      };
    }
    const claimed =
      reader
        .previous<InboxState>("inbox-next-step")
        ?.state.currentClaimed.has(String(event.data.id)) === true;
    return claimed
      ? {
          kind: "steering",
          messageId: event.data.id,
          seq: event.seq,
          time: event.time,
          content: event.data.content,
          source: event.data.source,
        }
      : {
          kind: "user",
          seq: event.seq,
          time: event.time,
          content: event.data.content,
          source: event.data.source,
        };
  },
  update: (context) => context.state,
  buildViewNode: (context) => {
    if (context.state === undefined) return null;
    const waking =
      context.state.kind === "context" &&
      context.start?.event.type === "user/message" &&
      context.state.waking === true;
    // Annotations ride the message text; the reply that answers it resolves
    // its citations against them.
    const state =
      context.state.kind === "user" || context.state.kind === "steering"
        ? {
            ...context.state,
            ...annotationsOf(context.state),
          }
        : context.state;
    return chatNode(
      context,
      waking ? "turn-trigger" : context.state.kind,
      context.state.seq,
      state,
    );
  },
};

/**
 * Resolve group wake user annotations only when attribution is unambiguous:
 * `<codexhost_group>` envelopes do not carry `triggerSeq`, so if multiple user
 * entries in the same wake carry annotations, fail closed rather than binding
 * inline reply citations to a potentially non-triggering message.
 */
function extractUnambiguousGroupAnnotations(
  text: string,
): readonly ResponseAnnotation[] | undefined {
  const groupContext = parseGroupContextMessage(text);
  if (groupContext === null) return undefined;
  let matched: readonly ResponseAnnotation[] | undefined;
  for (const entry of groupContext.messages) {
    if (entry.senderType !== "user") continue;
    const entryAnnotations = responseAnnotationsOf(entry.content);
    if (entryAnnotations.length === 0) continue;
    if (matched !== undefined) return undefined;
    matched = entryAnnotations;
  }
  return matched;
}

/** Attach the message's annotation block when it carries one; absent otherwise. */
function annotationsOf(state: ReferencedUserMessageNode | ReferencedSteeringMessageNode): {
  readonly responseAnnotations?: readonly ResponseAnnotation[];
  readonly groupResponseAnnotations?: readonly ResponseAnnotation[];
} {
  const text = state.content
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n");
  const responseAnnotations = responseAnnotationsOf(text);
  if (responseAnnotations.length > 0) return { responseAnnotations };
  const groupResponseAnnotations = extractUnambiguousGroupAnnotations(text);
  return groupResponseAnnotations === undefined ? {} : { groupResponseAnnotations };
}

/** Developer history uses the input-message lifecycle and context presentation. */
export const developerMessageDefinition: ConversationNodeDefinition<MessageNode> = {
  ...messageDefinition,
  kind: "developer-message",
  match: (event) =>
    event.type === "developer/message"
      ? { id: String(event.data.message.id), role: "start" }
      : null,
  start: (_context, match) => {
    const event = match.event;
    if (event.type !== "developer/message")
      throw new Error("developer-message start requires developer/message");
    return contextMessage(event, event.data.message);
  },
};

/**
 * Register user, steering, injected-context, and developer message contributions.
 * @param ctx - owning UI Conversation context.
 */
export function registerMessageConversationNode(ctx: Context): void {
  ctx.uiConversation.events.register(messageDefinition);
  ctx.uiConversation.events.register(developerMessageDefinition);
}
