import type {
  HarnessResult,
  HostThreadSnapshot,
  HostTurnSnapshot,
} from "@codexhost/harness-adapter";
import type { JsonObject } from "@codexhost/protocol-core";
import {
  hasPrivateGroupInput,
  isGroupNoReply,
  type NativeTurnRef,
} from "@codexhost/shared-contracts";

const EXTERNAL_FINAL_SNAPSHOT_RETRY_DELAYS_MS = [50, 150] as const;

export interface GroupTurnFinalResult {
  readonly text?: string | undefined;
  readonly generatedImages?: readonly string[] | undefined;
  readonly commentaryFallback?: string | undefined;
  readonly trailingNoReply?: boolean | undefined;
}

type AssistantEntryPhase = "final" | "unphased" | "commentary";

interface AssistantEntry {
  readonly phase: AssistantEntryPhase;
  readonly text: string;
}

function selectGroupTurnFinal(entries: Iterable<AssistantEntry>): GroupTurnFinalResult {
  let final: string | undefined;
  let unphased: string | undefined;
  let commentary: string | undefined;
  let lastPrimaryNoReply: string | undefined;
  let trailingNoReply = false;
  for (const { phase, text } of entries) {
    if (phase === "commentary") {
      commentary = text;
      continue;
    }
    if (isGroupNoReply(text)) {
      lastPrimaryNoReply = text;
      trailingNoReply = true;
      continue;
    }
    trailingNoReply = false;
    if (phase === "final") final = text;
    else unphased = text;
  }
  const text = final ?? unphased;
  if (text !== undefined) {
    return trailingNoReply ? { text, trailingNoReply: true } : { text };
  }
  if (lastPrimaryNoReply !== undefined) return { text: lastPrimaryNoReply };
  if (commentary !== undefined) return { commentaryFallback: commentary };
  return {};
}

function isItem(item: unknown): item is JsonObject {
  return typeof item === "object" && item !== null && !Array.isArray(item);
}

function waitMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function sameNativeTurnRef(left: NativeTurnRef, right: NativeTurnRef): boolean {
  return (
    left.harnessId === right.harnessId &&
    left.nativeSessionId === right.nativeSessionId &&
    left.nativeTurnKey === right.nativeTurnKey &&
    left.formatVersion === right.formatVersion
  );
}

function extractWireAssistantEntries(items: readonly unknown[]): AssistantEntry[] {
  const entries: AssistantEntry[] = [];
  for (const item of items) {
    if (!isItem(item)) continue;
    if (item.type !== "agentMessage" || typeof item.text !== "string" || !item.text.trim())
      continue;
    if (item.phase === "final_answer" || item.phase === "final") {
      entries.push({ phase: "final", text: item.text });
    } else if (item.phase == null) {
      entries.push({ phase: "unphased", text: item.text });
    } else if (item.phase === "commentary") {
      entries.push({ phase: "commentary", text: item.text });
    }
  }
  return entries;
}

function lastSteeredUserMessageIndex(items: readonly unknown[], hasInitialInput = false): number {
  let seenInitial = hasInitialInput;
  let lastSteer = -1;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (!isItem(item) || item.type !== "userMessage") continue;
    if (!seenInitial) {
      seenInitial = true;
      continue;
    }
    lastSteer = i;
  }
  return lastSteer;
}

/**
 * Extract public-facing assistant text from wire Turn items.
 * Prefers `final_answer`/`final` then unphased assistant messages; retains the last
 * `commentary` message only as a fallback candidate when no primary answer exists.
 * When legitimate same-turn group steers occurred, replies after the latest steered
 * `userMessage` take precedence over earlier pre-steer answers (even if unphased).
 */
export function groupTurnFinal(
  items: readonly unknown[],
  groupSteers?: readonly string[],
): GroupTurnFinalResult {
  if (hasPrivateGroupInput(items, groupSteers)) return {};
  const steerIndex = lastSteeredUserMessageIndex(items, false);
  if (steerIndex >= 0) {
    const afterSteer = selectGroupTurnFinal(
      extractWireAssistantEntries(items.slice(steerIndex + 1)),
    );
    if (afterSteer.text !== undefined) return afterSteer;
    const whole = selectGroupTurnFinal(extractWireAssistantEntries(items));
    if (whole.text !== undefined) return whole;
    const commentaryFallback = afterSteer.commentaryFallback ?? whole.commentaryFallback;
    return commentaryFallback !== undefined ? { commentaryFallback } : {};
  }
  return selectGroupTurnFinal(extractWireAssistantEntries(items));
}

/** Use only public-facing assistant items, not reasoning, commentary, or tool items. */
export function groupFinalText(items: readonly unknown[]): string | undefined {
  return groupTurnFinal(items).text;
}

function extractSnapshotAssistantEntries(items: HostTurnSnapshot["items"]): AssistantEntry[] {
  const entries: AssistantEntry[] = [];
  for (const { item, outcome } of items) {
    if (outcome.status !== "succeeded" || item.type !== "agentMessage" || !item.text.trim()) {
      continue;
    }
    if (item.phase === "final_answer") {
      entries.push({ phase: "final", text: item.text });
    } else if (item.phase === undefined) {
      entries.push({ phase: "unphased", text: item.text });
    } else if (item.phase === "commentary") {
      entries.push({ phase: "commentary", text: item.text });
    }
  }
  return entries;
}

/** Extract public-facing assistant text from a completed external HostTurnSnapshot. */
export function groupSnapshotTurnFinal(
  turn: HostTurnSnapshot,
  groupSteers?: readonly string[],
): GroupTurnFinalResult {
  if (turn.outcome.status !== "succeeded" && turn.outcome.status !== "unknown") return {};
  const rawItems = turn.items.map(({ item }) => item);
  if (hasPrivateGroupInput(rawItems, groupSteers, turn.input.length > 0)) return {};
  const steerIndex = lastSteeredUserMessageIndex(rawItems, turn.input.length > 0);
  if (steerIndex >= 0) {
    const afterSteer = selectGroupTurnFinal(
      extractSnapshotAssistantEntries(turn.items.slice(steerIndex + 1)),
    );
    if (afterSteer.text !== undefined) return afterSteer;
    const whole = selectGroupTurnFinal(extractSnapshotAssistantEntries(turn.items));
    if (whole.text !== undefined) return whole;
    const commentaryFallback = afterSteer.commentaryFallback ?? whole.commentaryFallback;
    return commentaryFallback !== undefined ? { commentaryFallback } : {};
  }
  return selectGroupTurnFinal(extractSnapshotAssistantEntries(turn.items));
}

export async function readExternalGroupFinalResult(input: {
  turn: JsonObject;
  steered: boolean;
  groupSteers?: readonly string[] | undefined;
  nativeTurnRef?: NativeTurnRef | undefined;
  readSnapshot?: (() => Promise<HarnessResult<HostThreadSnapshot>>) | undefined;
  retryDelaysMs?: readonly number[] | undefined;
}): Promise<GroupTurnFinalResult> {
  const { turn, steered, nativeTurnRef, readSnapshot } = input;
  const { groupSteers } = input;
  if (
    turn.status !== "completed" ||
    (steered && !groupSteers?.length) ||
    !Array.isArray(turn.items)
  )
    return {};
  if (hasPrivateGroupInput(turn.items, groupSteers)) return {};
  const live = groupTurnFinal(turn.items, groupSteers);
  if (live.text !== undefined) return live;
  if (!readSnapshot || !nativeTurnRef) return live;

  const retryDelaysMs = input.retryDelaysMs ?? EXTERNAL_FINAL_SNAPSHOT_RETRY_DELAYS_MS;
  for (let attempt = 0; ; attempt++) {
    const delayMs = retryDelaysMs[attempt];
    try {
      const snapshot = await readSnapshot();
      if (!snapshot.ok) {
        if (snapshot.error.retryable && delayMs !== undefined) {
          await waitMs(delayMs);
          continue;
        }
        return live;
      }
      const matched = snapshot.value.turns.find((candidate) =>
        sameNativeTurnRef(candidate.nativeTurnRef, nativeTurnRef),
      );
      if (!matched) return live;
      if (
        hasPrivateGroupInput(
          matched.items.map(({ item }) => item),
          groupSteers,
          matched.input.length > 0,
        )
      )
        return {};
      if (matched.outcome.status === "failed" || matched.outcome.status === "cancelled") return {};
      const fromSnapshot = groupSnapshotTurnFinal(matched, groupSteers);
      if (fromSnapshot.text !== undefined) return fromSnapshot;
      const commentaryFallback = fromSnapshot.commentaryFallback ?? live.commentaryFallback;
      return commentaryFallback !== undefined ? { commentaryFallback } : {};
    } catch {
      if (delayMs === undefined) return live;
      await waitMs(delayMs);
    }
  }
}
