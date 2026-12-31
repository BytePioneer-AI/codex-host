import type { JsonObject } from "@codexhost/protocol-core";
import {
  groupMemberThreadKey,
  hasGroupNoReplyDirective,
  hasPrivateGroupInput,
  isGroupNoReply,
  type GroupMember,
  type GroupRoom,
} from "@codexhost/shared-contracts";
import { canonicalizeAgentGroupMentions, parseGroupMentions } from "./group-mention-parser.js";
import type { GroupTurnFinalResult } from "./group-turn-text.js";
import { normalizeComparableGroupText } from "./group-wakes.js";

export interface PublishedMidTurnFinal {
  readonly itemId?: string | undefined;
  readonly normalized: string;
}

export interface EarlyMidTurnFinal {
  readonly turnId: string;
  readonly itemId?: string | undefined;
  readonly text: string;
  readonly checkPrivateInput?: ((groupSteers?: readonly string[]) => boolean) | undefined;
}

export function hasPublishedMidTurnFinal(
  publishedFinals: readonly PublishedMidTurnFinal[],
  normalized: string,
  finalItemId?: string,
): boolean {
  if (publishedFinals.length === 0) return false;
  if (finalItemId !== undefined) {
    return publishedFinals.some((entry) =>
      entry.itemId !== undefined ? entry.itemId === finalItemId : entry.normalized === normalized,
    );
  }
  return publishedFinals.some((entry) => entry.normalized === normalized);
}

/**
 * Rescue commentary-only turns when no CLI or mid-turn post was sent, relays are active,
 * and the commentary explicitly @mentions an eligible unblocked teammate to continue a relay.
 */
export function selectCommentaryRescueContent(input: {
  readonly room: GroupRoom;
  readonly sender: GroupMember;
  readonly commentaryFallback: string | undefined;
  readonly isPrivate: boolean;
  readonly hasAlreadyPosted: boolean;
  readonly relayValid: boolean;
  readonly isBlocked?: ((threadKey: string) => boolean) | undefined;
}): string | undefined {
  const { room, sender, commentaryFallback, isPrivate, hasAlreadyPosted, relayValid, isBlocked } =
    input;
  if (
    isPrivate ||
    hasAlreadyPosted ||
    !commentaryFallback?.trim() ||
    !room.allowAgentMentions ||
    room.relayPaused ||
    !relayValid ||
    isGroupNoReply(commentaryFallback) ||
    hasGroupNoReplyDirective(commentaryFallback)
  ) {
    return undefined;
  }
  const canonical = canonicalizeAgentGroupMentions(
    commentaryFallback,
    room.members,
    sender.memberId,
  );
  const parsed = parseGroupMentions({
    content: canonical,
    senderType: "agent",
    members: room.members,
    senderMemberId: sender.memberId,
  });
  const relayTargets = parsed.memberIds.filter((id) => {
    if (room.leaderMemberId !== undefined && sender.memberId !== room.leaderMemberId) {
      if (id !== room.leaderMemberId) return false;
    }
    const target = room.members.find((m) => m.memberId === id);
    return (
      target !== undefined &&
      (parsed.steerMemberIds?.includes(id) ||
        !isBlocked?.(groupMemberThreadKey(target.hostId, target.threadId)))
    );
  });
  return relayTargets.length > 0 ? commentaryFallback : undefined;
}

export interface MidTurnFinalFlight {
  readonly wake: { readonly roomId: string; readonly memberId: string };
  readonly bindingGeneration: number;
  readonly stopGeneration: number;
  turnId?: string | undefined;
  interrupted?: boolean | undefined;
  steered?: boolean | undefined;
  steering?: { confirmed(): Promise<readonly string[] | undefined> } | undefined;
  earlyMidTurnFinals?: EarlyMidTurnFinal[] | undefined;
  midTurnPublishChain?: Promise<void> | undefined;
  completing?: boolean | undefined;
  cliAppended?: boolean | undefined;
  cliPostedContents: string[];
  publishedFinals: PublishedMidTurnFinal[];
  isPrivate?: boolean | undefined;
}

export function hasFlightPosted(
  flight: Pick<MidTurnFinalFlight, "cliAppended" | "cliPostedContents" | "publishedFinals">,
): boolean {
  return (
    Boolean(flight.cliAppended) ||
    flight.cliPostedContents.length > 0 ||
    flight.publishedFinals.length > 0
  );
}

export function shouldSkipCompletedFlightFinal(
  flight: Pick<MidTurnFinalFlight, "interrupted" | "steered" | "cliAppended" | "cliPostedContents">,
  result: Pick<
    GroupTurnFinalResult,
    "text" | "commentaryFallback" | "trailingNoReply" | "generatedImages"
  >,
): boolean {
  if (flight.interrupted || flight.steered) return true;
  const hasCliPost = Boolean(flight.cliAppended) || flight.cliPostedContents.length > 0;
  const { text, commentaryFallback, trailingNoReply, generatedImages } = result;
  if (text && (isGroupNoReply(text) || (hasCliPost && trailingNoReply))) return true;
  if (!text?.trim() && commentaryFallback && hasGroupNoReplyDirective(commentaryFallback)) {
    return true;
  }
  return !text?.trim() && !commentaryFallback?.trim() && !generatedImages?.length;
}

export function resolveCompletedFlightReply(input: {
  readonly room: GroupRoom;
  readonly sender: GroupMember;
  readonly flight: Pick<
    MidTurnFinalFlight,
    "cliAppended" | "cliPostedContents" | "publishedFinals" | "isPrivate"
  >;
  readonly primary: string | undefined;
  readonly commentaryFallback: string | undefined;
  readonly finalItemId: string | undefined;
  readonly hasAttachments?: boolean | undefined;
  readonly relayValid: boolean;
  readonly isBlocked?: ((threadKey: string) => boolean) | undefined;
}):
  | { readonly action: "publish"; readonly content: string }
  | { readonly action: "skip"; readonly posted: boolean } {
  const {
    room,
    sender,
    flight,
    primary,
    commentaryFallback,
    finalItemId,
    hasAttachments = false,
    relayValid,
    isBlocked,
  } = input;
  const hasCliPost = Boolean(flight.cliAppended) || flight.cliPostedContents.length > 0;
  const hasAlreadyPosted = hasCliPost || flight.publishedFinals.length > 0;
  let content = primary?.trim() ? primary : "";
  // An image may accompany an eligible handoff. Never expose unrelated progress text.
  if (!content) {
    content =
      selectCommentaryRescueContent({
        room,
        sender,
        commentaryFallback,
        isPrivate: Boolean(flight.isPrivate),
        hasAlreadyPosted,
        relayValid,
        isBlocked,
      }) ?? "";
  }
  if (!content && !hasAttachments) return { action: "skip", posted: hasAlreadyPosted };
  if (content) {
    const normalized = normalizeComparableGroupText(content, room.members, sender.memberId);
    const duplicate =
      (hasCliPost && flight.cliPostedContents.includes(normalized)) ||
      hasPublishedMidTurnFinal(flight.publishedFinals, normalized, finalItemId);
    if (duplicate) {
      if (!hasAttachments) return { action: "skip", posted: true };
      content = "";
    }
  }
  return { action: "publish", content };
}

export interface PublishMidTurnFinalContext<TFlight extends MidTurnFinalFlight> {
  readonly isClosed: () => boolean;
  readonly currentFlight: (threadId: string) => TFlight | undefined;
  readonly isStopping: (roomId: string) => boolean;
  readonly stopGeneration: (roomId: string) => number;
  readonly memberBindingGeneration: (roomId: string, memberId: string) => number;
  readonly lockRoom: <T>(roomId: string, fn: () => Promise<T>) => Promise<T>;
  readonly getRoom: (roomId: string) => Promise<GroupRoom | null>;
  readonly memberThreadKey: (member: Pick<GroupMember, "hostId" | "threadId">) => string;
  readonly publish: (
    room: GroupRoom,
    content: string,
    sender: GroupMember,
    flight: TFlight,
    turnId: string,
    onAppended: () => void,
  ) => Promise<void>;
  readonly diagnose: (error: unknown) => void;
}

export function drainEarlyMidTurnFinals<TFlight extends MidTurnFinalFlight>(
  ctx: PublishMidTurnFinalContext<TFlight>,
  threadId: string,
  flight: Pick<MidTurnFinalFlight, "turnId" | "earlyMidTurnFinals">,
): void {
  const earlyMidTurn = flight.earlyMidTurnFinals;
  delete flight.earlyMidTurnFinals;
  if (!flight.turnId || !earlyMidTurn?.length) return;
  for (const pendingFinal of earlyMidTurn) {
    if (pendingFinal.turnId === flight.turnId) {
      publishMidTurnGroupFinal(
        ctx,
        threadId,
        pendingFinal.turnId,
        pendingFinal.itemId,
        pendingFinal.text,
        pendingFinal.checkPrivateInput,
      );
    }
  }
}

export async function waitForMidTurnPublishes(
  flight: Pick<MidTurnFinalFlight, "midTurnPublishChain">,
): Promise<void> {
  while (flight.midTurnPublishChain) {
    const pending = flight.midTurnPublishChain;
    await pending;
    if (flight.midTurnPublishChain === pending) return;
  }
}

export function publishMidTurnGroupFinal<TFlight extends MidTurnFinalFlight>(
  ctx: PublishMidTurnFinalContext<TFlight>,
  threadId: string,
  turnId: string,
  itemId: string | undefined,
  text: string,
  checkPrivateInput?: (groupSteers?: readonly string[]) => boolean,
): void {
  if (ctx.isClosed() || !text.trim() || isGroupNoReply(text)) return;
  const flight = ctx.currentFlight(threadId);
  if (!flight || flight.completing || flight.interrupted || flight.steered) return;
  if (!flight.turnId) {
    (flight.earlyMidTurnFinals ??= []).push({ turnId, itemId, text, checkPrivateInput });
    return;
  }
  if (flight.turnId !== turnId) return;
  if (itemId !== undefined && flight.publishedFinals.some((entry) => entry.itemId === itemId)) {
    return;
  }
  const { roomId, memberId } = flight.wake;
  // Already-accepted mid-turn publishes finish ahead of turn completion (awaited via
  // `waitForMidTurnPublishes`) so early drains or room-lock waits never drop earlier replies.
  const stillActive = () =>
    !ctx.isClosed() &&
    ctx.currentFlight(threadId) === flight &&
    flight.turnId === turnId &&
    !flight.interrupted &&
    !flight.steered;
  const previous = flight.midTurnPublishChain ?? Promise.resolve();
  const next = previous
    .then(async () => {
      if (!stillActive()) return;
      const groupSteers = await flight.steering?.confirmed();
      if (!stillActive()) return;
      if (checkPrivateInput?.(groupSteers)) return;
      await ctx.lockRoom(roomId, async () => {
        if (
          !stillActive() ||
          ctx.isStopping(roomId) ||
          ctx.stopGeneration(roomId) !== flight.stopGeneration ||
          ctx.memberBindingGeneration(roomId, memberId) !== flight.bindingGeneration
        ) {
          return;
        }
        if (
          itemId !== undefined &&
          flight.publishedFinals.some((entry) => entry.itemId === itemId)
        ) {
          return;
        }
        const room = await ctx.getRoom(roomId);
        const sender = room?.members.find(
          (m) =>
            m.memberId === memberId &&
            ctx.memberThreadKey(m) === threadId &&
            m.status !== "removed",
        );
        if (!room || !sender) return;
        const normalized = normalizeComparableGroupText(text, room.members, sender.memberId);
        if (flight.cliPostedContents.includes(normalized)) {
          flight.publishedFinals.push({
            ...(itemId !== undefined ? { itemId } : {}),
            normalized,
          });
          return;
        }
        if (
          itemId === undefined &&
          flight.publishedFinals.some((entry) => entry.normalized === normalized)
        ) {
          return;
        }
        await ctx.publish(room, text, sender, flight, turnId, () => {
          flight.publishedFinals.push({
            ...(itemId !== undefined ? { itemId } : {}),
            normalized,
          });
        });
      });
    })
    .catch(ctx.diagnose);
  flight.midTurnPublishChain = next;
}

const MAX_TRACKED_OFFICIAL_TURNS = 256;

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface MidTurnFinalPublisher {
  publishMidTurnFinal(
    threadId: string,
    turnId: string,
    itemId: string | undefined,
    text: string,
    checkPrivateInput?: (groupSteers?: readonly string[]) => boolean,
  ): void;
}

export function publishExternalMidTurnFinal<TTurnId extends string>(
  groups: MidTurnFinalPublisher,
  thread: { readonly id: string; readonly steeredTurnIds: ReadonlySet<TTurnId> },
  turnId: TTurnId,
  itemId: string | undefined,
  text: string,
  wireItems: readonly JsonObject[],
): void {
  const wasSteered = thread.steeredTurnIds.has(turnId);
  const wireItemsSnapshot = [...wireItems];
  groups.publishMidTurnFinal(
    thread.id,
    turnId,
    itemId,
    text,
    (groupSteers) =>
      ((wasSteered || thread.steeredTurnIds.has(turnId)) && !groupSteers?.length) ||
      hasPrivateGroupInput(wireItemsSnapshot, groupSteers),
  );
}

/**
 * Tracks observed official Codex `userMessage` items per active `(threadId, turnId)` so mid-turn
 * `item/completed` final-answer publishing applies the same `hasPrivateGroupInput` isolation as
 * turn-completion reads and external harness projection.
 */
export class OfficialTurnUserMessageTracker {
  readonly #turns = new Map<string, JsonObject[]>();
  readonly #completedTurns = new Set<string>();

  #key(threadId: string, turnId: string): string {
    return `${threadId}\0${turnId}`;
  }

  observe(threadId: string, turnId: string, item: JsonObject, fromCompleted: boolean): void {
    const id = typeof item.id === "string" && item.id.length > 0 ? item.id : undefined;
    if (!id && !fromCompleted) return;
    const key = this.#key(threadId, turnId);
    let list = this.#turns.get(key);
    if (!list) {
      if (this.#turns.size >= MAX_TRACKED_OFFICIAL_TURNS) {
        const oldest = this.#turns.keys().next().value;
        if (oldest !== undefined) this.#turns.delete(oldest);
      }
      list = [];
      this.#turns.set(key, list);
    }
    if (id !== undefined) {
      const existingIndex = list.findIndex((entry) => entry.id === id);
      if (existingIndex >= 0) {
        list[existingIndex] = item;
        return;
      }
    }
    list.push(item);
  }

  items(threadId: string, turnId: string): readonly JsonObject[] {
    return this.#turns.get(this.#key(threadId, turnId)) ?? [];
  }

  clearTurn(threadId: string, turnId: string): void {
    const key = this.#key(threadId, turnId);
    this.#turns.delete(key);
    this.#completedTurns.delete(key);
    if (this.#completedTurns.size >= MAX_TRACKED_OFFICIAL_TURNS) {
      const oldest = this.#completedTurns.values().next().value;
      if (oldest !== undefined) this.#completedTurns.delete(oldest);
    }
    this.#completedTurns.add(key);
  }

  clearThread(threadId: string): void {
    const prefix = `${threadId}\0`;
    for (const key of this.#turns.keys()) {
      if (key.startsWith(prefix)) this.#turns.delete(key);
    }
    for (const key of this.#completedTurns) {
      if (key.startsWith(prefix)) this.#completedTurns.delete(key);
    }
  }

  clear(): void {
    this.#turns.clear();
    this.#completedTurns.clear();
  }

  observeNotification(method: unknown, params: JsonObject, groups: MidTurnFinalPublisher): void {
    const threadId = typeof params.threadId === "string" ? params.threadId : undefined;
    if (!threadId) return;
    if (method === "thread/closed") {
      this.clearThread(threadId);
      return;
    }
    if (method === "turn/started") {
      const turn = isPlainObject(params.turn) ? params.turn : null;
      if (turn && typeof turn.id === "string") {
        this.#completedTurns.delete(this.#key(threadId, turn.id));
      }
      return;
    }
    if (method === "turn/completed") {
      const turn = isPlainObject(params.turn) ? params.turn : null;
      if (turn && typeof turn.id === "string") this.clearTurn(threadId, turn.id);
      return;
    }
    if (
      (method !== "item/started" && method !== "item/completed") ||
      typeof params.turnId !== "string" ||
      !isPlainObject(params.item)
    ) {
      return;
    }
    if (this.#completedTurns.has(this.#key(threadId, params.turnId))) return;
    if (params.item.type === "userMessage") {
      this.observe(threadId, params.turnId, params.item, method === "item/completed");
      return;
    }
    if (
      method === "item/completed" &&
      params.item.type === "agentMessage" &&
      (params.item.phase === "final_answer" || params.item.phase === "final") &&
      typeof params.item.text === "string" &&
      params.item.text.trim()
    ) {
      const itemId =
        typeof params.item.id === "string" && params.item.id.length > 0
          ? params.item.id
          : undefined;
      const observedUserMessages = [...this.items(threadId, params.turnId)];
      groups.publishMidTurnFinal(threadId, params.turnId, itemId, params.item.text, (groupSteers) =>
        hasPrivateGroupInput(observedUserMessages, groupSteers),
      );
    }
  }
}
