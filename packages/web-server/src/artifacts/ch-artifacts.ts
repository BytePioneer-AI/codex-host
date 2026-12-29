/**
 * Pure 1:1 Thread & Group Chat Artifact stream-event projection helpers.
 *
 * Injects persisted Thread-scoped `ArtifactStreamEvent` entries into a projected `WireEvent`
 * stream as `user/message` events with `source: { kind: "codexhost-artifact-event", ... }` and
 * deterministic message IDs (`artifact-event:<eventId>`), aligned with `ch-ui-cards.ts`.
 */
import { randomUUID } from "node:crypto";
import {
  ARTIFACTS_LIST_EVENTS_FOR_SCOPE_METHOD,
  ARTIFACTS_RPC_METHODS,
  ARTIFACT_EVENT_SOURCE_KIND,
  artifactListEventsForScopeResultSchema,
  type ArtifactStreamEvent,
  type GroupMessage,
} from "@codexhost/shared-contracts";
import type { ChHostClient } from "../ch-host-client.ts";
import { isUiCardWireEvent } from "../ch-ui-cards.ts";
import type { SessionLog, WireEvent } from "../session-log.ts";
import { isRecord } from "../ch-thread-time.ts";

export const ARTIFACT_EVENT_MESSAGE_ID_PREFIX = "artifact-event:";

const MAX_CLOCK_SKEW_MS = 2_000;
const MAX_COMPLETED_TURN_GRACE_MS = 60 * 60 * 1_000;
const ARTIFACTS_RPC_METHOD_SET: ReadonlySet<string> = new Set(ARTIFACTS_RPC_METHODS);

export interface ArtifactTurnAnchor {
  readonly renderTurn?: number | undefined;
  readonly startSeq?: number | undefined;
  readonly endSeq?: number | undefined;
  readonly itemEndSeqs?: ReadonlyMap<string, number> | undefined;
}

export interface ArtifactAnchorIndex {
  readonly turnById?: ReadonlyMap<string, ArtifactTurnAnchor> | undefined;
  readonly itemEndSeqs?: ReadonlyMap<string, number> | undefined;
  readonly deferUnmatchedTurns?: boolean | undefined;
}

export interface ArtifactInjectionResult {
  readonly events: WireEvent[];
  readonly seqMap: Map<number, number>;
  readonly insertedEventIds: string[];
}

export interface FetchArtifactEventsResult {
  readonly supported: boolean;
  readonly events?: readonly ArtifactStreamEvent[] | undefined;
}

export interface MutableArtifactTurnView {
  readonly turn: number;
  startSeq: number;
  endSeq?: number;
  readonly itemSeqs: Map<string, number>;
  readonly projector?: { remapSeqs(seqMap: ReadonlyMap<number, number>): void } | undefined;
}

export type GroupTimelineEntry =
  | { readonly kind: "message"; readonly message: GroupMessage }
  | { readonly kind: "artifact-event"; readonly event: ArtifactStreamEvent };

export function isArtifactsRpcMethod(method: string): boolean {
  return ARTIFACTS_RPC_METHOD_SET.has(method);
}

export function artifactEventMessageId(eventId: string): string {
  return `${ARTIFACT_EVENT_MESSAGE_ID_PREFIX}${eventId}`;
}

export function isArtifactEventWireEvent(event: WireEvent): boolean {
  if (event.type !== "user/message" || !isRecord(event.data)) return false;
  const source = event.data.source;
  return isRecord(source) && source.kind === ARTIFACT_EVENT_SOURCE_KIND;
}

export function isThreadOverlayWireEvent(event: WireEvent): boolean {
  return isUiCardWireEvent(event) || isArtifactEventWireEvent(event);
}

export function extractArtifactEventIdFromEvent(event: WireEvent): string | undefined {
  if (!isArtifactEventWireEvent(event) || !isRecord(event.data)) return undefined;
  const source = event.data.source as Record<string, unknown>;
  return typeof source.eventId === "string" && source.eventId.length > 0
    ? source.eventId
    : undefined;
}

export function buildArtifactEventFallbackText(event: ArtifactStreamEvent): string {
  return JSON.stringify({
    eventId: event.id,
    artifactId: event.artifactId,
    version: event.version,
    action: event.action,
    title: event.title,
    kind: event.kind,
    summary: event.summary,
    deletedAt: event.deletedAt,
  });
}

export function createArtifactEventWireEvent(
  event: ArtifactStreamEvent,
  seq: number,
  fallbackTime?: number,
): WireEvent {
  const parsedTime = Date.parse(event.createdAt);
  const time = Number.isFinite(parsedTime) ? parsedTime : (fallbackTime ?? Date.now());
  return {
    type: "user/message",
    seq,
    time,
    data: {
      role: "user",
      content: [{ type: "text", text: buildArtifactEventFallbackText(event) }],
      source: {
        kind: ARTIFACT_EVENT_SOURCE_KIND,
        eventId: event.id,
        artifactId: event.artifactId,
        version: event.version,
        action: event.action,
      },
      id: artifactEventMessageId(event.id),
    },
    surfaceOp: "append",
  };
}

function compareEventsAscending(left: ArtifactStreamEvent, right: ArtifactStreamEvent): number {
  const leftMs = Date.parse(left.createdAt);
  const rightMs = Date.parse(right.createdAt);
  if (Number.isFinite(leftMs) && Number.isFinite(rightMs) && leftMs !== rightMs) {
    return leftMs - rightMs;
  }
  const byCreatedAt = left.createdAt.localeCompare(right.createdAt);
  if (byCreatedAt !== 0) return byCreatedAt;
  return left.id.localeCompare(right.id);
}

/** Deduplicate by `id` (last write wins) and sort chronologically ascending. */
export function sortArtifactEventsByCreatedAt(
  events: readonly ArtifactStreamEvent[],
): ArtifactStreamEvent[] {
  const deduped = new Map<string, ArtifactStreamEvent>();
  for (const event of events) {
    deduped.set(event.id, event);
  }
  return [...deduped.values()].sort(compareEventsAscending);
}

function isUnsupportedArtifactsError(error: unknown): boolean {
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

/** Read persisted artifact stream events for one 1:1 Thread, degrading gracefully on older Hosts. */
export async function fetchThreadArtifactEvents(
  host: Pick<ChHostClient, "request">,
  threadId: string,
): Promise<FetchArtifactEventsResult> {
  try {
    const raw = await host.request(ARTIFACTS_LIST_EVENTS_FOR_SCOPE_METHOD, {
      scopeKind: "thread",
      threadId,
    });
    const parsed = artifactListEventsForScopeResultSchema.safeParse(raw);
    if (!parsed.success) return { supported: true, events: [] };
    const filtered = parsed.data.events.filter(
      (event) => event.scopeKind === "thread" && event.threadId === threadId,
    );
    return { supported: true, events: sortArtifactEventsByCreatedAt(filtered) };
  } catch (error) {
    if (isUnsupportedArtifactsError(error)) {
      return { supported: false, events: [] };
    }
    return { supported: true };
  }
}

/** Read persisted artifact stream events for one Group Room, degrading gracefully on older Hosts. */
export async function fetchGroupArtifactEvents(
  host: Pick<ChHostClient, "request">,
  roomId: string,
): Promise<FetchArtifactEventsResult> {
  try {
    const raw = await host.request(ARTIFACTS_LIST_EVENTS_FOR_SCOPE_METHOD, {
      scopeKind: "group",
      roomId,
    });
    const parsed = artifactListEventsForScopeResultSchema.safeParse(raw);
    if (!parsed.success) return { supported: true, events: [] };
    const filtered = parsed.data.events.filter(
      (event) => event.scopeKind === "group" && event.roomId === roomId,
    );
    return { supported: true, events: sortArtifactEventsByCreatedAt(filtered) };
  } catch (error) {
    if (isUnsupportedArtifactsError(error)) {
      return { supported: false, events: [] };
    }
    return { supported: true };
  }
}

/**
 * Project Group Room `ArtifactStreamEvent[]` into a Group Chat message window, anchoring each
 * event right after its `groupSeq` (or chronologically when unanchored) with deduplication.
 */
export function mergeGroupArtifactEvents(
  messages: readonly GroupMessage[],
  events: readonly ArtifactStreamEvent[],
): GroupTimelineEntry[] {
  const sortedEvents = sortArtifactEventsByCreatedAt(events);
  if (sortedEvents.length === 0) {
    return messages.map((message) => ({ kind: "message", message }));
  }
  if (messages.length === 0) {
    return sortedEvents.map((event) => ({ kind: "artifact-event", event }));
  }

  const byAnchorSeq = new Map<number, ArtifactStreamEvent[]>();
  const trailing: ArtifactStreamEvent[] = [];
  const minSeq = messages[0]!.seq;
  const maxSeq = messages[messages.length - 1]!.seq;

  for (const event of sortedEvents) {
    if (event.groupSeq !== null && event.groupSeq >= minSeq && event.groupSeq <= maxSeq) {
      let bucket = byAnchorSeq.get(event.groupSeq);
      if (!bucket) {
        bucket = [];
        byAnchorSeq.set(event.groupSeq, bucket);
      }
      bucket.push(event);
    } else if (event.groupSeq === null || event.groupSeq > maxSeq) {
      trailing.push(event);
    }
  }

  const merged: GroupTimelineEntry[] = [];
  for (const message of messages) {
    merged.push({ kind: "message", message });
    const anchored = byAnchorSeq.get(message.seq);
    if (anchored) {
      for (const event of anchored) {
        merged.push({ kind: "artifact-event", event });
      }
    }
  }
  for (const event of trailing) {
    merged.push({ kind: "artifact-event", event });
  }
  return merged;
}

interface TurnRange {
  readonly startIdx: number;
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
  index?: ArtifactAnchorIndex,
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
  index?: ArtifactAnchorIndex,
): number | undefined {
  const from = turnRange?.startIdx ?? 0;
  const to = turnRange?.insertIdx ?? events.length;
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

  const indexedSeq =
    (turnId !== undefined ? index?.turnById?.get(turnId)?.itemEndSeqs?.get(itemId) : undefined) ??
    index?.itemEndSeqs?.get(itemId);
  if (indexedSeq !== undefined) {
    const idx = events.findIndex((event) => event.seq === indexedSeq);
    if (idx !== -1) return idx;
  }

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
  const eventMs = Date.parse(createdAt);
  if (!Number.isFinite(eventMs)) return undefined;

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
    if (eventMs < range.startTime - MAX_CLOCK_SKEW_MS) continue;
    const nextRange = ranges[i + 1];
    if (nextRange !== undefined && Number.isFinite(nextRange.startTime)) {
      if (eventMs < nextRange.startTime - MAX_CLOCK_SKEW_MS) {
        return { startIdx: range.startIdx, insertIdx: range.insertIdx };
      }
      continue;
    }
    if (range.open) {
      if (eventMs - range.startTime <= MAX_COMPLETED_TURN_GRACE_MS) {
        return { startIdx: range.startIdx, insertIdx: range.insertIdx };
      }
      continue;
    }
    const upperBound = Math.max(range.startTime, range.endTime) + MAX_COMPLETED_TURN_GRACE_MS;
    if (eventMs <= upperBound) {
      return { startIdx: range.startIdx, insertIdx: range.insertIdx };
    }
  }
  return undefined;
}

function isBeforeEarliestLoadedTurn(events: readonly WireEvent[], createdAt: string): boolean {
  const eventMs = Date.parse(createdAt);
  if (!Number.isFinite(eventMs)) return false;
  let earliestTurnStart = Number.POSITIVE_INFINITY;
  for (const event of events) {
    if (event.type !== "turn/start") continue;
    if (typeof event.time === "number" && Number.isFinite(event.time)) {
      if (event.time < earliestTurnStart) earliestTurnStart = event.time;
    }
  }
  return Number.isFinite(earliestTurnStart) && eventMs < earliestTurnStart - MAX_CLOCK_SKEW_MS;
}

function toolResultContainsArtifactId(event: WireEvent, artifactId: string): boolean {
  if (event.type !== "tool/result" || !isRecord(event.data)) return false;
  const message = event.data.message;
  if (isRecord(message) && Array.isArray(message.content)) {
    for (const block of message.content) {
      if (isRecord(block) && typeof block.text === "string" && block.text.includes(artifactId)) {
        return true;
      }
    }
  }
  if (isRecord(event.data.meta) && Array.isArray(event.data.meta.codexhostOutput)) {
    for (const entry of event.data.meta.codexhostOutput) {
      if (
        isRecord(entry) &&
        typeof entry.preview === "string" &&
        entry.preview.includes(artifactId)
      ) {
        return true;
      }
    }
  }
  return false;
}

function findArtifactToolResultSlot(
  events: readonly WireEvent[],
  artifactId: string,
  turnRange: TurnRange | undefined,
): number | undefined {
  const from = turnRange?.startIdx ?? 0;
  const to = turnRange?.insertIdx ?? events.length;
  for (let i = to - 1; i >= from; i -= 1) {
    if (!toolResultContainsArtifactId(events[i]!, artifactId)) continue;
    const afterTool = i + 1;
    if (afterTool < to && events[afterTool]?.type === "step/end") {
      return afterTool + 1;
    }
    return afterTool;
  }
  return undefined;
}

function findPreFinalAssistantSlot(events: readonly WireEvent[], turnRange: TurnRange): number {
  let lastAssistantIdx = -1;
  for (let i = turnRange.insertIdx - 1; i >= turnRange.startIdx; i -= 1) {
    if (events[i]?.type === "assistant/message") {
      lastAssistantIdx = i;
      break;
    }
  }
  if (lastAssistantIdx === -1) return turnRange.insertIdx;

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
  event: ArtifactStreamEvent,
  index?: ArtifactAnchorIndex,
): number | null {
  const turnId = event.turnId ?? undefined;
  const anchorAfterItemId = event.anchorAfterItemId ?? undefined;
  const explicitTurnRange =
    turnId !== undefined ? findTurnRange(baseEvents, turnId, index) : undefined;
  const turnRange =
    explicitTurnRange ??
    (turnId === undefined ? findTurnRangeByTimestamp(baseEvents, event.createdAt) : undefined);

  if (anchorAfterItemId !== undefined) {
    const itemIdx = findItemEndIndex(baseEvents, anchorAfterItemId, turnId, turnRange, index);
    if (itemIdx !== undefined) {
      let slot = itemIdx + 1;
      while (slot < baseEvents.length && isUiCardWireEvent(baseEvents[slot]!)) {
        slot += 1;
      }
      return slot;
    }
  }

  const toolSlot = findArtifactToolResultSlot(baseEvents, event.artifactId, turnRange);
  if (toolSlot !== undefined) {
    let slot = toolSlot;
    while (slot < baseEvents.length && isUiCardWireEvent(baseEvents[slot]!)) {
      slot += 1;
    }
    return slot;
  }

  if (turnRange !== undefined) {
    return findPreFinalAssistantSlot(baseEvents, turnRange);
  }

  if (index?.deferUnmatchedTurns === true) {
    if (turnId !== undefined || isBeforeEarliestLoadedTurn(baseEvents, event.createdAt)) {
      return null;
    }
  }

  return baseEvents.length;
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

function refreshArtifactEventText(wire: WireEvent, event: ArtifactStreamEvent): WireEvent {
  const nextText = buildArtifactEventFallbackText(event);
  if (isRecord(wire.data) && Array.isArray(wire.data.content)) {
    const first = wire.data.content[0];
    if (isRecord(first) && first.type === "text" && first.text === nextText) {
      return wire;
    }
    return {
      ...wire,
      data: {
        ...wire.data,
        content: [{ type: "text", text: nextText }],
      },
    };
  }
  return createArtifactEventWireEvent(event, wire.seq, wire.time);
}

export function injectArtifactEventsWithMap(
  events: readonly WireEvent[],
  artifactEvents: readonly ArtifactStreamEvent[],
  index?: ArtifactAnchorIndex,
  nextEpoch?: string,
): ArtifactInjectionResult {
  const sorted = sortArtifactEventsByCreatedAt(artifactEvents);

  const existingIds: string[] = [];
  const existingBaseSlot = new Map<string, number>();
  let baseCount = 0;
  for (const event of events) {
    const existingId = extractArtifactEventIdFromEvent(event);
    if (existingId !== undefined) {
      existingIds.push(existingId);
      existingBaseSlot.set(existingId, baseCount);
    } else {
      baseCount += 1;
    }
  }
  const baseEvents =
    existingIds.length > 0
      ? events.filter((event) => !isArtifactEventWireEvent(event))
      : [...events];
  const eligible: Array<{ event: ArtifactStreamEvent; slot: number }> = [];
  for (const item of sorted) {
    const slot = resolveInsertionSlot(baseEvents, item, index);
    if (slot !== null) eligible.push({ event: item, slot });
  }

  if (
    existingIds.length === eligible.length &&
    eligible.every(({ event, slot }) => existingBaseSlot.get(event.id) === slot)
  ) {
    const byId = new Map(eligible.map(({ event }) => [event.id, event]));
    const seqMap = new Map<number, number>();
    const updated = events.map((wire) => {
      const eventId = extractArtifactEventIdFromEvent(wire);
      if (eventId !== undefined) {
        const item = byId.get(eventId);
        return item ? refreshArtifactEventText(wire, item) : wire;
      }
      seqMap.set(wire.seq, wire.seq);
      return wire;
    });
    return {
      events: updated,
      seqMap,
      insertedEventIds: eligible.map(({ event }) => event.id),
    };
  }

  const buckets = new Map<number, ArtifactStreamEvent[]>();
  for (const { event, slot } of eligible) {
    let list = buckets.get(slot);
    if (!list) {
      list = [];
      buckets.set(slot, list);
    }
    list.push(event);
  }

  const firstSeq = events.length > 0 ? events[0]!.seq : 0;
  const seqMap = new Map<number, number>();
  const rawOutput: Array<
    { kind: "base"; event: WireEvent; newSeq: number } | { kind: "artifact"; event: WireEvent }
  > = [];

  for (let i = 0; i <= baseEvents.length; i += 1) {
    const itemsAtSlot = buckets.get(i);
    if (itemsAtSlot) {
      const fallbackTime = i > 0 ? baseEvents[i - 1]?.time : baseEvents[0]?.time;
      for (const item of itemsAtSlot) {
        const newSeq = firstSeq + rawOutput.length;
        rawOutput.push({
          kind: "artifact",
          event: createArtifactEventWireEvent(item, newSeq, fallbackTime),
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
    entry.kind === "artifact"
      ? entry.event
      : remapEventReferences(entry.event, entry.newSeq, seqMap, nextEpoch),
  );

  return {
    events: resultEvents,
    seqMap,
    insertedEventIds: eligible.map(({ event }) => event.id),
  };
}

export function injectArtifactEvents(
  events: readonly WireEvent[],
  artifactEvents: readonly ArtifactStreamEvent[],
  index?: ArtifactAnchorIndex,
): WireEvent[] {
  return injectArtifactEventsWithMap(events, artifactEvents, index).events;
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

export function syncLogWithArtifactEvents(
  log: SessionLog,
  artifactEvents: readonly ArtifactStreamEvent[],
  index: ArtifactAnchorIndex,
  remapTurnSeqs: (seqMap: ReadonlyMap<number, number>) => void,
): { readonly changed: boolean; readonly reconnected: boolean } {
  const sorted = sortArtifactEventsByCreatedAt(artifactEvents);
  const existingById = new Map<string, number>();
  const existingBaseSlot = new Map<string, number>();
  let baseCount = 0;
  for (let i = 0; i < log.events.length; i += 1) {
    const eventId = extractArtifactEventIdFromEvent(log.events[i]!);
    if (eventId !== undefined) {
      existingById.set(eventId, i);
      existingBaseSlot.set(eventId, baseCount);
    } else {
      baseCount += 1;
    }
  }

  if (sorted.length === 0 && existingById.size === 0) {
    return { changed: false, reconnected: false };
  }

  const baseEvents =
    existingById.size > 0
      ? log.events.filter((event) => !isArtifactEventWireEvent(event))
      : log.events;
  const eligible: Array<{ event: ArtifactStreamEvent; slot: number }> = [];
  for (const item of sorted) {
    const slot = resolveInsertionSlot(baseEvents, item, index);
    if (slot !== null) eligible.push({ event: item, slot });
  }
  const eligibleIds = new Set(eligible.map(({ event }) => event.id));

  let metadataUpdated = false;
  for (const { event } of eligible) {
    const existingIdx = existingById.get(event.id);
    if (existingIdx === undefined) continue;
    const current = log.events[existingIdx]!;
    const refreshed = refreshArtifactEventText(current, event);
    if (refreshed !== current) {
      log.events[existingIdx] = refreshed;
      metadataUpdated = true;
    }
  }

  const removedAny = [...existingById.keys()].some((id) => !eligibleIds.has(id));
  const additions = eligible.filter(({ event }) => !existingById.has(event.id));
  const slotMoved = eligible.some(
    ({ event, slot }) => existingById.has(event.id) && existingBaseSlot.get(event.id) !== slot,
  );

  if (!removedAny && additions.length === 0 && !slotMoved) {
    return { changed: metadataUpdated, reconnected: false };
  }

  if (!removedAny && !slotMoved && additions.every(({ slot }) => slot === baseEvents.length)) {
    for (const { event } of additions) {
      const wire = createArtifactEventWireEvent(event, log.lastSeq + 1, log.events.at(-1)?.time);
      log.append(wire.type, wire.data, { surfaceOp: wire.surfaceOp }, wire.time);
    }
    return { changed: true, reconnected: false };
  }

  const nextEpoch = randomUUID();
  const injected = injectArtifactEventsWithMap(log.events, sorted, index, nextEpoch);
  log.events.splice(0, log.events.length, ...injected.events);
  remapActiveAttemptSeq(log, injected.seqMap);
  remapTurnSeqs(injected.seqMap);
  log.epoch = nextEpoch;
  if (log.hasFollowers) {
    log.reconnectFollowers();
  }
  return { changed: true, reconnected: true };
}

export function syncTurnViewsWithArtifactEvents(
  log: SessionLog,
  turns: ReadonlyMap<string, MutableArtifactTurnView>,
  artifactEvents: readonly ArtifactStreamEvent[],
  deferUnmatchedTurns = false,
): boolean {
  const turnById = new Map<string, ArtifactTurnAnchor>();
  for (const [turnId, view] of turns) {
    turnById.set(turnId, {
      renderTurn: view.turn,
      startSeq: view.startSeq,
      endSeq: view.endSeq,
      itemEndSeqs: view.itemSeqs,
    });
  }
  return syncLogWithArtifactEvents(
    log,
    artifactEvents,
    { turnById, deferUnmatchedTurns },
    (seqMap) => {
      for (const view of turns.values()) {
        view.startSeq = seqMap.get(view.startSeq) ?? view.startSeq;
        if (view.endSeq !== undefined) view.endSeq = seqMap.get(view.endSeq) ?? view.endSeq;
        for (const [itemId, seq] of view.itemSeqs) {
          const mapped = seqMap.get(seq);
          if (mapped !== undefined) view.itemSeqs.set(itemId, mapped);
        }
        view.projector?.remapSeqs(seqMap);
      }
    },
  ).changed;
}
