/**
 * Pure 1:1 Thread UI Card projection bridge and `SessionLog` synchronization helpers.
 *
 * Injects persisted Thread-scoped `UiCardRecord` entries into a projected `WireEvent` stream as
 * `user/message` events with `source: { kind: "codexhost-ui-card", cardId }` and deterministic
 * message IDs (`ui-card:<cardId>`), matching the `conversation.chat.node` single-channel renderer.
 */
import { randomUUID } from "node:crypto";
import {
  ARTIFACT_EVENT_SOURCE_KIND,
  UI_CARDS_LIST_METHOD,
  UI_CARDS_RPC_METHODS,
  UI_CARD_NODE_SOURCE_KIND,
  summarizeUiCardSubmission,
  uiCardsListResultSchema,
  type UiCardRecord,
} from "@codexhost/shared-contracts";
import type { ChHostClient } from "./ch-host-client.ts";
import type { SessionLog, WireEvent } from "./session-log.ts";
import { isRecord } from "./ch-thread-time.ts";

export const UI_CARD_MESSAGE_ID_PREFIX = "ui-card:";

// Wall-clock tolerance for timestamp-based Turn matching and pagination deferral.
const MAX_CLOCK_SKEW_MS = 2_000;
const MAX_COMPLETED_TURN_GRACE_MS = 60 * 60 * 1_000;

const UI_CARDS_RPC_METHOD_SET: ReadonlySet<string> = new Set(UI_CARDS_RPC_METHODS);

export interface UiCardTurnAnchor {
  readonly renderTurn?: number | undefined;
  readonly startSeq?: number | undefined;
  readonly endSeq?: number | undefined;
  readonly itemEndSeqs?: ReadonlyMap<string, number> | undefined;
}

export interface UiCardAnchorIndex {
  readonly turnById?: ReadonlyMap<string, UiCardTurnAnchor> | undefined;
  readonly itemEndSeqs?: ReadonlyMap<string, number> | undefined;
  /**
   * When true (paginated history still has unloaded older turns), cards with an explicit
   * `scope.turnId` that does not appear in the currently loaded window are deferred instead of
   * falling back to the tail.
   */
  readonly deferUnmatchedTurns?: boolean | undefined;
}

export interface UiCardInjectionResult {
  readonly events: WireEvent[];
  readonly seqMap: Map<number, number>;
  readonly insertedCardIds: string[];
}

export interface FetchThreadUiCardsResult {
  readonly supported: boolean;
  /** Present when the read succeeded (or when unsupported -> `[]`); omitted on transient errors. */
  readonly cards?: readonly UiCardRecord[] | undefined;
}

export function isUiCardsRpcMethod(method: string): boolean {
  return UI_CARDS_RPC_METHOD_SET.has(method);
}

export function uiCardMessageId(cardId: string): string {
  return `${UI_CARD_MESSAGE_ID_PREFIX}${cardId}`;
}

export function isUiCardWireEvent(event: WireEvent): boolean {
  if (event.type !== "user/message" || !isRecord(event.data)) return false;
  const source = event.data.source;
  return isRecord(source) && source.kind === UI_CARD_NODE_SOURCE_KIND;
}

function isArtifactOverlayWireEvent(event: WireEvent): boolean {
  if (event.type !== "user/message" || !isRecord(event.data)) return false;
  const source = event.data.source;
  return isRecord(source) && source.kind === ARTIFACT_EVENT_SOURCE_KIND;
}

export function extractUiCardIdFromEvent(event: WireEvent): string | undefined {
  if (!isUiCardWireEvent(event) || !isRecord(event.data)) return undefined;
  const source = event.data.source as Record<string, unknown>;
  return typeof source.cardId === "string" && source.cardId.length > 0 ? source.cardId : undefined;
}

export function buildUiCardFallbackText(card: UiCardRecord): string {
  return JSON.stringify({
    cardId: card.cardId,
    kind: card.kind,
    status: card.status,
    title: card.payload.title,
    summary: summarizeUiCardSubmission(card),
  });
}

export function createUiCardWireEvent(
  card: UiCardRecord,
  seq: number,
  fallbackTime?: number,
): WireEvent {
  const parsedTime = Date.parse(card.createdAt);
  const time = Number.isFinite(parsedTime) ? parsedTime : (fallbackTime ?? Date.now());
  return {
    type: "user/message",
    seq,
    time,
    data: {
      role: "user",
      content: [{ type: "text", text: buildUiCardFallbackText(card) }],
      source: { kind: UI_CARD_NODE_SOURCE_KIND, cardId: card.cardId },
      id: uiCardMessageId(card.cardId),
    },
    surfaceOp: "append",
  };
}

function compareCardsAscending(left: UiCardRecord, right: UiCardRecord): number {
  const leftMs = Date.parse(left.createdAt);
  const rightMs = Date.parse(right.createdAt);
  if (Number.isFinite(leftMs) && Number.isFinite(rightMs) && leftMs !== rightMs) {
    return leftMs - rightMs;
  }
  const byCreatedAt = left.createdAt.localeCompare(right.createdAt);
  if (byCreatedAt !== 0) return byCreatedAt;
  return left.cardId.localeCompare(right.cardId);
}

/** Deduplicate by `cardId` (last write wins) and sort chronologically by `createdAt` ascending. */
export function sortUiCardsByCreatedAt(cards: readonly UiCardRecord[]): UiCardRecord[] {
  const deduped = new Map<string, UiCardRecord>();
  for (const card of cards) {
    deduped.set(card.cardId, card);
  }
  return [...deduped.values()].sort(compareCardsAscending);
}

function isUnsupportedUiCardsError(error: unknown): boolean {
  if (typeof error === "object" && error !== null) {
    const record = error as { code?: unknown; details?: unknown };
    const code = record.code;
    if (
      code === -32601 ||
      code === "rpc/method-not-found" ||
      code === "gateway/not-found" ||
      code === "host/method-unavailable" ||
      code === "remote/unsupported"
    ) {
      return true;
    }
    if (typeof record.details === "object" && record.details !== null) {
      const details = record.details as {
        hostCode?: unknown;
        code?: unknown;
        httpStatus?: unknown;
      };
      if (
        details.hostCode === -32601 ||
        details.hostCode === "gateway/not-found" ||
        details.code === "gateway/not-found" ||
        details.code === "rpc/method-not-found" ||
        details.httpStatus === 404
      ) {
        return true;
      }
    }
  }
  const message = error instanceof Error ? error.message : String(error);
  return /unsupported ch method|method is not available|method not found|unknown .*method|no handler for/iu.test(
    message,
  );
}

/** Read all persisted UI cards scoped to one 1:1 Thread, degrading gracefully on older Hosts. */
export async function fetchThreadUiCards(
  host: Pick<ChHostClient, "request">,
  threadId: string,
): Promise<FetchThreadUiCardsResult> {
  try {
    const raw = await host.request(UI_CARDS_LIST_METHOD, { threadId });
    const parsed = uiCardsListResultSchema.safeParse(raw);
    if (!parsed.success) return { supported: true, cards: [] };
    const threadCards = parsed.data.cards.filter(
      (card) => card.scope.kind === "thread" && card.scope.threadId === threadId,
    );
    return { supported: true, cards: sortUiCardsByCreatedAt(threadCards) };
  } catch (error) {
    if (isUnsupportedUiCardsError(error)) {
      return { supported: false, cards: [] };
    }
    return { supported: true };
  }
}

interface TurnRange {
  readonly startIdx: number;
  /** Index where a Turn-tail card should be inserted (before `turn/end`, or after the Turn's last event). */
  readonly insertIdx: number;
}

function findTurnRangeByRenderTurn(
  events: readonly WireEvent[],
  renderTurn: number,
): TurnRange | undefined {
  let startIdx = -1;
  for (let i = 0; i < events.length; i += 1) {
    const event = events[i]!;
    if (event.type === "turn/start" && isRecord(event.data) && event.data.turn === renderTurn) {
      startIdx = i;
      break;
    }
  }
  if (startIdx === -1) return undefined;
  for (let i = startIdx + 1; i < events.length; i += 1) {
    const event = events[i]!;
    if (event.type === "turn/end" && isRecord(event.data) && event.data.turn === renderTurn) {
      return { startIdx, insertIdx: i };
    }
    if (event.type === "turn/start") {
      return { startIdx, insertIdx: i };
    }
  }
  return { startIdx, insertIdx: events.length };
}

function findTurnRange(
  events: readonly WireEvent[],
  turnId: string,
  index?: UiCardAnchorIndex,
): TurnRange | undefined {
  const anchor = index?.turnById?.get(turnId);
  if (anchor?.renderTurn !== undefined) {
    const byRender = findTurnRangeByRenderTurn(events, anchor.renderTurn);
    if (byRender) return byRender;
  }
  if (anchor?.startSeq !== undefined) {
    const startIdx = events.findIndex((event) => event.seq === anchor.startSeq);
    if (startIdx !== -1) {
      if (anchor.endSeq !== undefined) {
        const endIdx = events.findIndex((event) => event.seq === anchor.endSeq);
        if (endIdx !== -1) {
          const isTurnEnd = events[endIdx]?.type === "turn/end";
          return { startIdx, insertIdx: isTurnEnd ? endIdx : endIdx + 1 };
        }
      }
      for (let i = startIdx + 1; i < events.length; i += 1) {
        const event = events[i]!;
        if (event.type === "turn/end" || event.type === "turn/start") {
          return { startIdx, insertIdx: i };
        }
      }
      return { startIdx, insertIdx: events.length };
    }
  }
  // Fallback scan when callers provide no turn index (e.g. direct tests or synthetic streams).
  for (let i = 0; i < events.length; i += 1) {
    const event = events[i]!;
    if (event.type !== "turn/start" || !isRecord(event.data)) continue;
    if (event.data.turnId === turnId || String(event.data.turn) === turnId) {
      const renderTurn = typeof event.data.turn === "number" ? event.data.turn : undefined;
      for (let j = i + 1; j < events.length; j += 1) {
        const next = events[j]!;
        if (
          next.type === "turn/end" &&
          (renderTurn === undefined || (isRecord(next.data) && next.data.turn === renderTurn))
        ) {
          return { startIdx: i, insertIdx: j };
        }
        if (next.type === "turn/start") {
          return { startIdx: i, insertIdx: j };
        }
      }
      return { startIdx: i, insertIdx: events.length };
    }
  }
  return undefined;
}

function findItemEndIndex(
  events: readonly WireEvent[],
  itemId: string,
  turnId: string | undefined,
  turnRange: TurnRange | undefined,
  index?: UiCardAnchorIndex,
): number | undefined {
  const from = turnRange?.startIdx ?? 0;
  const to = turnRange?.insertIdx ?? events.length;

  // 1. Prefer the matching `tool/result` (true completion position of a tool execution item).
  let toolResultIdx = -1;
  for (let i = from; i < to; i += 1) {
    const event = events[i]!;
    if (event.type !== "tool/result" || !isRecord(event.data)) continue;
    const message = event.data.message;
    const source = isRecord(message) ? message.source : undefined;
    if (isRecord(source) && source.callId === itemId) {
      toolResultIdx = i;
    }
  }
  if (toolResultIdx !== -1) return toolResultIdx;

  // 2. Check explicit seq index provided by `ChThreadView` (covers narration & user messages).
  const indexedSeq =
    (turnId !== undefined ? index?.turnById?.get(turnId)?.itemEndSeqs?.get(itemId) : undefined) ??
    index?.itemEndSeqs?.get(itemId);
  if (indexedSeq !== undefined) {
    const idx = events.findIndex((event) => event.seq === indexedSeq);
    if (idx !== -1) return idx;
  }

  // 3. Fallback scan by callId / message id / itemId within the scope range.
  let matchedIdx = -1;
  for (let i = from; i < to; i += 1) {
    const event = events[i]!;
    if (!isRecord(event.data)) continue;
    if (event.type === "tool/call" && event.data.callId === itemId) {
      matchedIdx = i;
    } else if (event.type === "user/message" && event.data.id === itemId) {
      matchedIdx = i;
    } else if (event.type === "assistant/message") {
      const message = event.data.message;
      if ((isRecord(message) && message.id === itemId) || event.data.itemId === itemId) {
        matchedIdx = i;
      }
    } else if (event.data.itemId === itemId || event.data.id === itemId) {
      matchedIdx = i;
    }
  }
  return matchedIdx !== -1 ? matchedIdx : undefined;
}

function findTurnRangeByTimestamp(
  events: readonly WireEvent[],
  createdAt: string,
): TurnRange | undefined {
  const cardMs = Date.parse(createdAt);
  if (!Number.isFinite(cardMs)) return undefined;

  const ranges: Array<{
    readonly startIdx: number;
    readonly insertIdx: number;
    readonly startTime: number;
    readonly endTime: number;
    readonly open: boolean;
  }> = [];

  for (let i = 0; i < events.length; i += 1) {
    const event = events[i]!;
    if (event.type !== "turn/start") continue;
    const renderTurn =
      isRecord(event.data) && typeof event.data.turn === "number" ? event.data.turn : undefined;
    let insertIdx = events.length;
    let open = true;
    for (let j = i + 1; j < events.length; j += 1) {
      const next = events[j]!;
      if (
        next.type === "turn/end" &&
        (renderTurn === undefined || !isRecord(next.data) || next.data.turn === renderTurn)
      ) {
        insertIdx = j;
        open = false;
        break;
      }
      if (next.type === "turn/start") {
        insertIdx = j;
        open = false;
        break;
      }
    }
    const startTime = typeof event.time === "number" ? event.time : Number.NaN;
    const endEvent = insertIdx < events.length ? events[insertIdx] : events[insertIdx - 1];
    const endTime = typeof endEvent?.time === "number" ? endEvent.time : startTime;
    ranges.push({ startIdx: i, insertIdx, startTime, endTime, open });
  }

  for (let i = ranges.length - 1; i >= 0; i -= 1) {
    const range = ranges[i]!;
    if (!Number.isFinite(range.startTime)) continue;
    if (cardMs < range.startTime - MAX_CLOCK_SKEW_MS) continue;
    const nextRange = ranges[i + 1];
    if (nextRange !== undefined && Number.isFinite(nextRange.startTime)) {
      if (cardMs < nextRange.startTime - MAX_CLOCK_SKEW_MS) {
        return { startIdx: range.startIdx, insertIdx: range.insertIdx };
      }
      continue;
    }
    if (range.open) {
      if (cardMs - range.startTime <= MAX_COMPLETED_TURN_GRACE_MS) {
        return { startIdx: range.startIdx, insertIdx: range.insertIdx };
      }
      continue;
    }
    const upperBound = Math.max(range.startTime, range.endTime) + MAX_COMPLETED_TURN_GRACE_MS;
    if (cardMs <= upperBound) {
      return { startIdx: range.startIdx, insertIdx: range.insertIdx };
    }
  }
  return undefined;
}

function isBeforeEarliestLoadedTurn(events: readonly WireEvent[], createdAt: string): boolean {
  const cardMs = Date.parse(createdAt);
  if (!Number.isFinite(cardMs)) return false;
  let earliestTurnStart = Number.POSITIVE_INFINITY;
  for (const event of events) {
    if (event.type !== "turn/start") continue;
    if (typeof event.time === "number" && Number.isFinite(event.time)) {
      if (event.time < earliestTurnStart) earliestTurnStart = event.time;
    }
  }
  return Number.isFinite(earliestTurnStart) && cardMs < earliestTurnStart - MAX_CLOCK_SKEW_MS;
}

function toolResultContainsCardId(event: WireEvent, cardId: string): boolean {
  if (event.type !== "tool/result" || !isRecord(event.data)) return false;
  const message = event.data.message;
  if (isRecord(message) && Array.isArray(message.content)) {
    for (const block of message.content) {
      if (isRecord(block) && typeof block.text === "string" && block.text.includes(cardId)) {
        return true;
      }
    }
  }
  if (isRecord(event.data.meta) && Array.isArray(event.data.meta.codexhostOutput)) {
    for (const entry of event.data.meta.codexhostOutput) {
      if (isRecord(entry) && typeof entry.preview === "string" && entry.preview.includes(cardId)) {
        return true;
      }
    }
  }
  return false;
}

function findCardToolResultSlot(
  events: readonly WireEvent[],
  cardId: string,
  turnRange: TurnRange | undefined,
): number | undefined {
  const from = turnRange?.startIdx ?? 0;
  const to = turnRange?.insertIdx ?? events.length;
  for (let i = to - 1; i >= from; i -= 1) {
    if (!toolResultContainsCardId(events[i]!, cardId)) continue;
    const afterTool = i + 1;
    if (afterTool < to && events[afterTool]?.type === "step/end") {
      return afterTool + 1;
    }
    return afterTool;
  }
  return undefined;
}

/**
 * Find the natural mid-turn slot strictly before the Turn's closing `assistant/message` (and
 * therefore before `turn/end` and its copy/fork/rollback footer), while never jumping ahead of
 * the opening `user/message`.
 */
function findPreFinalAssistantSlot(events: readonly WireEvent[], turnRange: TurnRange): number {
  let lastAssistantIdx = -1;
  for (let i = turnRange.insertIdx - 1; i >= turnRange.startIdx; i -= 1) {
    if (events[i]?.type === "assistant/message") {
      lastAssistantIdx = i;
      break;
    }
  }
  if (lastAssistantIdx === -1) return turnRange.insertIdx;

  // Step back over an immediately preceding `step/start` so the card sits cleanly between steps,
  // unless doing so would precede the opening `user/message`.
  let slot = lastAssistantIdx;
  if (slot - 1 > turnRange.startIdx && events[slot - 1]?.type === "step/start") {
    let hasUserBefore = false;
    for (let i = turnRange.startIdx; i < slot - 1; i += 1) {
      if (events[i]?.type === "user/message") {
        hasUserBefore = true;
        break;
      }
    }
    if (hasUserBefore) slot -= 1;
  }
  return slot;
}

function resolveInsertionSlot(
  baseEvents: readonly WireEvent[],
  card: UiCardRecord,
  index?: UiCardAnchorIndex,
): number | null {
  const turnId = card.scope.kind === "thread" ? card.scope.turnId : undefined;
  const anchorAfterItemId = card.scope.kind === "thread" ? card.scope.anchorAfterItemId : undefined;
  const explicitTurnRange =
    turnId !== undefined ? findTurnRange(baseEvents, turnId, index) : undefined;
  const turnRange =
    explicitTurnRange ??
    (turnId === undefined ? findTurnRangeByTimestamp(baseEvents, card.createdAt) : undefined);

  if (anchorAfterItemId !== undefined) {
    const itemIdx = findItemEndIndex(baseEvents, anchorAfterItemId, turnId, turnRange, index);
    if (itemIdx !== undefined) return itemIdx + 1;
  }

  const toolSlot = findCardToolResultSlot(baseEvents, card.cardId, turnRange);
  if (toolSlot !== undefined) return toolSlot;

  if (turnRange !== undefined) {
    let slot = findPreFinalAssistantSlot(baseEvents, turnRange);
    while (slot > turnRange.startIdx && isArtifactOverlayWireEvent(baseEvents[slot - 1]!)) {
      slot -= 1;
    }
    return slot;
  }

  if (index?.deferUnmatchedTurns === true) {
    if (turnId !== undefined || isBeforeEarliestLoadedTurn(baseEvents, card.createdAt)) {
      return null;
    }
  }

  let tailSlot = baseEvents.length;
  while (tailSlot > 0 && isArtifactOverlayWireEvent(baseEvents[tailSlot - 1]!)) {
    tailSlot -= 1;
  }
  return tailSlot;
}

function remapEventReferences(
  event: WireEvent,
  newSeq: number,
  seqMap: ReadonlyMap<number, number>,
  nextEpoch?: string,
): WireEvent {
  let changed = event.seq !== newSeq;
  let nextSourceEventSeqs = event.sourceEventSeqs;
  if (event.sourceEventSeqs !== undefined) {
    const mapped = event.sourceEventSeqs.map((seq) => seqMap.get(seq) ?? seq);
    if (mapped.some((seq, idx) => seq !== event.sourceEventSeqs![idx])) {
      nextSourceEventSeqs = mapped;
      changed = true;
    }
  }

  let nextData = event.data;
  if (
    event.type === "tool/result" &&
    isRecord(event.data) &&
    isRecord(event.data.meta) &&
    Array.isArray(event.data.meta.codexhostOutput)
  ) {
    let previewChanged = false;
    const nextOutputs = event.data.meta.codexhostOutput.map((entry) => {
      if (
        !isRecord(entry) ||
        !isRecord(entry.reference) ||
        typeof entry.reference.seq !== "number"
      ) {
        return entry;
      }
      const mappedSeq = seqMap.get(entry.reference.seq) ?? entry.reference.seq;
      const mappedEpoch = nextEpoch ?? entry.reference.epoch;
      if (mappedSeq === entry.reference.seq && mappedEpoch === entry.reference.epoch) return entry;
      previewChanged = true;
      return {
        ...entry,
        reference: {
          ...entry.reference,
          seq: mappedSeq,
          ...(nextEpoch !== undefined ? { epoch: nextEpoch } : {}),
        },
      };
    });
    if (previewChanged) {
      nextData = {
        ...event.data,
        meta: { ...event.data.meta, codexhostOutput: nextOutputs },
      };
      changed = true;
    }
  }

  if (!changed) return event;
  return {
    ...event,
    seq: newSeq,
    data: nextData,
    ...(nextSourceEventSeqs !== undefined ? { sourceEventSeqs: nextSourceEventSeqs } : {}),
  };
}

function refreshCardEventText(event: WireEvent, card: UiCardRecord): WireEvent {
  const nextText = buildUiCardFallbackText(card);
  if (isRecord(event.data) && Array.isArray(event.data.content)) {
    const first = event.data.content[0];
    if (isRecord(first) && first.type === "text" && first.text === nextText) {
      return event;
    }
    return {
      ...event,
      data: {
        ...event.data,
        content: [{ type: "text", text: nextText }],
      },
    };
  }
  return createUiCardWireEvent(card, event.seq, event.time);
}

/**
 * Pure deterministic injection of Thread `UiCardRecord[]` into a projected `WireEvent[]` stream.
 *
 * Returns the new event array alongside a `seqMap` (mapping each retained base event's prior `seq`
 * to its new `seq`) and the list of injected `cardId`s. Calling this function repeatedly with the
 * same cards is idempotent and produces identical stable IDs without duplicates.
 */
export function injectUiCardEventsWithMap(
  events: readonly WireEvent[],
  cards: readonly UiCardRecord[],
  index?: UiCardAnchorIndex,
  nextEpoch?: string,
): UiCardInjectionResult {
  const sorted = sortUiCardsByCreatedAt(cards);

  // Fast idempotency check: if the exact same set of card IDs is already present in `events` at
  // their resolved base slots, refresh each card's fallback metadata in place without renumbering.
  const existingIds: string[] = [];
  const existingBaseSlot = new Map<string, number>();
  let baseCount = 0;
  for (const event of events) {
    const existingId = extractUiCardIdFromEvent(event);
    if (existingId !== undefined) {
      existingIds.push(existingId);
      existingBaseSlot.set(existingId, baseCount);
    } else {
      baseCount += 1;
    }
  }
  const baseEvents =
    existingIds.length > 0 ? events.filter((event) => !isUiCardWireEvent(event)) : [...events];
  const eligibleCards: Array<{ card: UiCardRecord; slot: number }> = [];
  for (const card of sorted) {
    const slot = resolveInsertionSlot(baseEvents, card, index);
    if (slot !== null) eligibleCards.push({ card, slot });
  }

  if (
    existingIds.length === eligibleCards.length &&
    eligibleCards.every(({ card, slot }) => existingBaseSlot.get(card.cardId) === slot)
  ) {
    const byId = new Map(eligibleCards.map(({ card }) => [card.cardId, card]));
    const seqMap = new Map<number, number>();
    const updated = events.map((event) => {
      const cardId = extractUiCardIdFromEvent(event);
      if (cardId !== undefined) {
        const card = byId.get(cardId);
        return card ? refreshCardEventText(event, card) : event;
      }
      seqMap.set(event.seq, event.seq);
      return event;
    });
    return {
      events: updated,
      seqMap,
      insertedCardIds: eligibleCards.map(({ card }) => card.cardId),
    };
  }

  const buckets = new Map<number, UiCardRecord[]>();
  for (const { card, slot } of eligibleCards) {
    let list = buckets.get(slot);
    if (!list) {
      list = [];
      buckets.set(slot, list);
    }
    list.push(card);
  }

  const firstSeq = events.length > 0 ? events[0]!.seq : 0;
  const seqMap = new Map<number, number>();
  const rawOutput: Array<
    { kind: "base"; event: WireEvent; newSeq: number } | { kind: "card"; event: WireEvent }
  > = [];

  for (let i = 0; i <= baseEvents.length; i += 1) {
    const cardsAtSlot = buckets.get(i);
    if (cardsAtSlot) {
      const fallbackTime = i > 0 ? baseEvents[i - 1]?.time : baseEvents[0]?.time;
      for (const card of cardsAtSlot) {
        const newSeq = firstSeq + rawOutput.length;
        rawOutput.push({
          kind: "card",
          event: createUiCardWireEvent(card, newSeq, fallbackTime),
        });
      }
    }
    if (i < baseEvents.length) {
      const baseEvent = baseEvents[i]!;
      const newSeq = firstSeq + rawOutput.length;
      seqMap.set(baseEvent.seq, newSeq);
      rawOutput.push({ kind: "base", event: baseEvent, newSeq });
    }
  }

  const resultEvents = rawOutput.map((entry) =>
    entry.kind === "card"
      ? entry.event
      : remapEventReferences(entry.event, entry.newSeq, seqMap, nextEpoch),
  );

  return {
    events: resultEvents,
    seqMap,
    insertedCardIds: eligibleCards.map(({ card }) => card.cardId),
  };
}

/** Pure deterministic projection helper returning the merged `WireEvent[]` stream. */
export function injectUiCardEvents(
  events: readonly WireEvent[],
  cards: readonly UiCardRecord[],
  index?: UiCardAnchorIndex,
): WireEvent[] {
  return injectUiCardEventsWithMap(events, cards, index).events;
}

function remapActiveAttemptSeq(log: SessionLog, seqMap: ReadonlyMap<number, number>): void {
  const attempt = log.activeAttempt;
  if (attempt === undefined || attempt.startedAfterSeq < 0) return;
  const direct = seqMap.get(attempt.startedAfterSeq);
  if (direct !== undefined) {
    attempt.startedAfterSeq = direct;
    return;
  }
  let mapped = log.firstSeq - 1;
  for (const [oldSeq, newSeq] of seqMap) {
    if (oldSeq <= attempt.startedAfterSeq) mapped = newSeq;
    else break;
  }
  attempt.startedAfterSeq = log.events.length === 0 ? -1 : mapped;
}

/**
 * Synchronize a live `SessionLog` with the Thread's latest `UiCardRecord[]`:
 * - Status-only updates refresh the fallback text in place without interrupting followers;
 * - New cards anchored at the stream tail are appended live via `SessionLog.append`;
 * - Mid-stream insertions or removals rebuild the event stream, remap Turn coordinates, bump the
 *   log `epoch`, and reconnect followers cleanly.
 */
export function syncLogWithUiCards(
  log: SessionLog,
  cards: readonly UiCardRecord[],
  index: UiCardAnchorIndex,
  remapTurnSeqs: (seqMap: ReadonlyMap<number, number>) => void,
): { readonly changed: boolean; readonly reconnected: boolean } {
  const sorted = sortUiCardsByCreatedAt(cards);
  const existingById = new Map<string, number>();
  const existingBaseSlot = new Map<string, number>();
  let baseCount = 0;
  for (let i = 0; i < log.events.length; i += 1) {
    const cardId = extractUiCardIdFromEvent(log.events[i]!);
    if (cardId !== undefined) {
      existingById.set(cardId, i);
      existingBaseSlot.set(cardId, baseCount);
    } else {
      baseCount += 1;
    }
  }

  if (sorted.length === 0 && existingById.size === 0) {
    return { changed: false, reconnected: false };
  }

  const baseEvents =
    existingById.size > 0 ? log.events.filter((event) => !isUiCardWireEvent(event)) : log.events;
  const eligible: Array<{ card: UiCardRecord; slot: number }> = [];
  for (const card of sorted) {
    const slot = resolveInsertionSlot(baseEvents, card, index);
    if (slot !== null) eligible.push({ card, slot });
  }
  const eligibleIds = new Set(eligible.map(({ card }) => card.cardId));

  // Refresh metadata in place for any card that already exists in the log.
  let metadataUpdated = false;
  for (const { card } of eligible) {
    const existingIdx = existingById.get(card.cardId);
    if (existingIdx === undefined) continue;
    const current = log.events[existingIdx]!;
    const refreshed = refreshCardEventText(current, card);
    if (refreshed !== current) {
      log.events[existingIdx] = refreshed;
      metadataUpdated = true;
    }
  }

  const removedAny = [...existingById.keys()].some((id) => !eligibleIds.has(id));
  const additions = eligible.filter(({ card }) => !existingById.has(card.cardId));
  const slotMoved = eligible.some(
    ({ card, slot }) => existingById.has(card.cardId) && existingBaseSlot.get(card.cardId) !== slot,
  );

  if (!removedAny && additions.length === 0 && !slotMoved) {
    return { changed: metadataUpdated, reconnected: false };
  }

  // Live append fast-path: every new card belongs at the very tail of the stream.
  if (!removedAny && !slotMoved && additions.every(({ slot }) => slot === baseEvents.length)) {
    for (const { card } of additions) {
      const wire = createUiCardWireEvent(card, log.lastSeq + 1, log.events.at(-1)?.time);
      log.append(wire.type, wire.data, { surfaceOp: wire.surfaceOp }, wire.time);
    }
    return { changed: true, reconnected: false };
  }

  // Structural insertion before the tail (or removal): rebuild dense sequence coordinates.
  const nextEpoch = randomUUID();
  const injected = injectUiCardEventsWithMap(log.events, sorted, index, nextEpoch);
  log.events.splice(0, log.events.length, ...injected.events);
  remapActiveAttemptSeq(log, injected.seqMap);
  remapTurnSeqs(injected.seqMap);
  log.epoch = nextEpoch;
  if (log.hasFollowers) {
    log.reconnectFollowers();
  }
  return { changed: true, reconnected: true };
}

export interface MutableUiCardTurnView {
  readonly turn: number;
  startSeq: number;
  endSeq?: number;
  readonly itemSeqs: Map<string, number>;
  readonly projector?: { remapSeqs(seqMap: ReadonlyMap<number, number>): void } | undefined;
}

/** Synchronize UI Card nodes into `log` and remap `turns` coordinates in place. */
export function syncTurnViewsWithUiCards(
  log: SessionLog,
  turns: ReadonlyMap<string, MutableUiCardTurnView>,
  cards: readonly UiCardRecord[],
  deferUnmatchedTurns = false,
): boolean {
  const turnById = new Map<string, UiCardTurnAnchor>();
  for (const [turnId, view] of turns) {
    turnById.set(turnId, {
      renderTurn: view.turn,
      startSeq: view.startSeq,
      endSeq: view.endSeq,
      itemEndSeqs: view.itemSeqs,
    });
  }
  return syncLogWithUiCards(log, cards, { turnById, deferUnmatchedTurns }, (seqMap) => {
    for (const view of turns.values()) {
      view.startSeq = seqMap.get(view.startSeq) ?? view.startSeq;
      if (view.endSeq !== undefined) view.endSeq = seqMap.get(view.endSeq) ?? view.endSeq;
      for (const [itemId, seq] of view.itemSeqs) {
        const mapped = seqMap.get(seq);
        if (mapped !== undefined) view.itemSeqs.set(itemId, mapped);
      }
      view.projector?.remapSeqs(seqMap);
    }
  }).changed;
}
