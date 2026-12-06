import {
  GROUP_CONTEXT_MAX_BYTES,
  GROUP_NO_REPLY_MARKER,
  GROUP_REFLECT_DEFAULT_MESSAGE_THRESHOLD,
  GROUP_SINGLE_MESSAGE_MAX_BYTES,
  type GroupMember,
  type GroupMemoryItem,
  type GroupMemoryItemKind,
  type GroupMemoryScoredItem,
  type GroupMemoryStoreState,
  type GroupMessage,
  type GroupRoom,
} from "@codexhost/shared-contracts";

const MS_PER_DAY = 86_400_000;
const LONG_TERM_HALF_LIFE_DAYS = 30;
const STATE_HALF_LIFE_DAYS = 3;
const STATE_HALF_LIFE_MESSAGES = 40;
const MIN_ACTIVE_SALIENCE = 0.45;
const NUDGE_MIN_SEQ_GAP = 12;
const MAX_REFLECT_TITLE_BYTES = 256;
const MAX_REFLECT_CURATOR_NAME_BYTES = 128;

const KIND_PREFIX: Record<GroupMemoryItemKind, string> = {
  rule: "RUL",
  decision: "DEC",
  correction: "COR",
  error: "ERR",
  pattern: "PAT",
  state: "STA",
};

const BASE_WEIGHT_BY_KIND: Record<GroupMemoryItemKind, number> = {
  rule: 4.0,
  correction: 3.6,
  decision: 3.0,
  error: 2.8,
  pattern: 2.4,
  state: 1.8,
};

export interface GroupMemoryScoreContext {
  readonly nowMs?: number | undefined;
  readonly roomLastSeq: number;
}

export interface ProjectedGroupMemory {
  readonly content: string;
  readonly totalActiveItems: number;
  readonly shownItems: number;
  readonly omittedItems: number;
  readonly flaggedHarmfulCount: number;
  readonly promotionCandidateIds: string[];
  /** True when active reinforced items exist but budget was too small to render even a hint. */
  readonly budgetExhaustedWithActiveItems: boolean;
}

export function createEmptyGroupMemoryStoreState(nowIso: string): GroupMemoryStoreState {
  return {
    version: 0,
    nextSequence: 1,
    lastConsolidatedSeq: 0,
    items: [],
    updatedAt: nowIso,
  };
}

export function formatGroupMemoryItemId(kind: GroupMemoryItemKind, sequence: number): string {
  const digits = String(Math.max(1, Math.trunc(sequence))).padStart(3, "0");
  return `${KIND_PREFIX[kind]}-${digits}`;
}

export function isItemFlaggedHarmful(
  item: Pick<GroupMemoryItem, "status" | "helpfulCount" | "harmfulCount" | "flaggedHarmful">,
): boolean {
  if (item.status === "pinned") return false;
  if (item.flaggedHarmful === true) return true;
  return item.harmfulCount >= 2 && item.harmfulCount > item.helpfulCount;
}

function roundScore(value: number): number {
  return Math.round(value * 100) / 100;
}

function latestSourceSeq(item: GroupMemoryItem): number {
  let latest = 0;
  for (const seq of item.sourceSeqs ?? []) {
    if (seq > latest) latest = seq;
  }
  return latest;
}

/**
 * Deterministic reinforcement & decay scoring combining ACE helpful/harmful signals,
 * recurring pattern links, type-specific half-lives, and anti-poisoning guards.
 */
export function scoreGroupMemoryItem(
  item: GroupMemoryItem,
  context: GroupMemoryScoreContext,
): GroupMemoryScoredItem {
  const nowMs = context.nowMs ?? Date.now();
  if (item.status === "superseded" || item.status === "archived") {
    return {
      item,
      salience: 0,
      decayed: false,
      promotionCandidate: false,
      effectiveActive: false,
    };
  }

  const flaggedHarmful = isItemFlaggedHarmful(item);
  const baseWeight = BASE_WEIGHT_BY_KIND[item.kind];
  const reinforcementNet = 1.6 * Math.log1p(item.helpfulCount) - 2.8 * item.harmfulCount;
  const relationBonus = 0.6 * Math.min(item.relatedIds?.length ?? 0, 5);
  const alreadyPromoted = (item.promotedTo?.length ?? 0) > 0;
  const promotionCandidate =
    !flaggedHarmful &&
    !alreadyPromoted &&
    item.kind !== "state" &&
    (item.status === "pinned" || item.helpfulCount >= 2 || (item.relatedIds?.length ?? 0) >= 2);

  if (item.status === "pinned") {
    return {
      item,
      salience: roundScore(1_000 + Math.max(0, baseWeight + reinforcementNet + relationBonus)),
      decayed: false,
      promotionCandidate,
      effectiveActive: true,
    };
  }

  if (flaggedHarmful) {
    return {
      item,
      salience: 0,
      decayed: false,
      promotionCandidate: false,
      effectiveActive: false,
    };
  }

  const statusBonus = item.status === "verified" ? 1.2 : 0;
  const anchorRaw = item.lastReinforcedAt ?? item.updatedAt ?? item.createdAt;
  const anchorMs = Date.parse(anchorRaw);
  const ageDays = Number.isFinite(anchorMs) ? Math.max(0, (nowMs - anchorMs) / MS_PER_DAY) : 0;

  let decayFactor = 1;
  if (item.kind === "state") {
    const timeDecay = Math.pow(0.5, ageDays / STATE_HALF_LIFE_DAYS);
    const seqAnchor = latestSourceSeq(item);
    const deltaSeq = seqAnchor > 0 ? Math.max(0, context.roomLastSeq - seqAnchor) : 0;
    const seqDecay = Math.pow(0.5, deltaSeq / STATE_HALF_LIFE_MESSAGES);
    decayFactor = timeDecay * seqDecay;
  } else if (item.kind !== "rule") {
    decayFactor = Math.pow(0.5, ageDays / LONG_TERM_HALF_LIFE_DAYS);
  }

  const rawScore = Math.max(0.05, baseWeight + statusBonus + reinforcementNet + relationBonus);
  const salience = roundScore(rawScore * decayFactor);
  const decayed = item.kind === "state" ? decayFactor < 0.25 : decayFactor < 0.2;
  const effectiveActive = salience >= MIN_ACTIVE_SALIENCE;

  return {
    item,
    salience,
    decayed,
    promotionCandidate,
    effectiveActive,
  };
}

export function rankGroupMemoryItems(
  items: readonly GroupMemoryItem[],
  context: GroupMemoryScoreContext,
): GroupMemoryScoredItem[] {
  return items
    .map((item) => scoreGroupMemoryItem(item, context))
    .sort(
      (a, b) =>
        Number(b.effectiveActive) - Number(a.effectiveActive) ||
        b.salience - a.salience ||
        Date.parse(b.item.updatedAt) - Date.parse(a.item.updatedAt) ||
        a.item.id.localeCompare(b.item.id),
    );
}

const utf8Bytes = (text: string): number => Buffer.byteLength(text, "utf8");

const xmlEscape = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/gu, "\ufffd");

function xmlEscapedByteLength(text: string): number {
  return utf8Bytes(xmlEscape(text));
}

function truncatePlainForXmlEscapedBytes(text: string, maxEscapedBytes: number): string {
  if (maxEscapedBytes <= 0) return "";
  let budget = maxEscapedBytes;
  let out = "";
  for (const point of text) {
    const pointBytes = xmlEscapedByteLength(point);
    budget -= pointBytes;
    if (budget < 0) break;
    out += point;
  }
  return out;
}

function compactSingleLine(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

function formatProjectedItemLine(scored: GroupMemoryScoredItem): string {
  const { item } = scored;
  const net = item.helpfulCount - item.harmfulCount;
  const signalTag = net > 0 ? `[+${net}]` : net < 0 ? `[${net}]` : "";
  const statusTag = item.status === "pinned" ? "[pinned]" : `[${item.status}]`;
  const hints: string[] = [];
  if (item.sourceSeqs && item.sourceSeqs.length > 0) {
    const seqSummary =
      item.sourceSeqs.length <= 2
        ? `seq ${item.sourceSeqs.join(",")}`
        : `seq ${item.sourceSeqs[0]}..${item.sourceSeqs.at(-1)}`;
    hints.push(seqSummary);
  }
  if (item.tags.length > 0) {
    hints.push(`#${item.tags.slice(0, 3).join(" #")}`);
  }
  if (scored.promotionCandidate) {
    hints.push("promote?");
  }
  const suffix = hints.length > 0 ? ` (${hints.join("; ")})` : "";
  return `- [${item.id}]${statusTag}${signalTag} ${compactSingleLine(item.summary)}${suffix}`;
}

/**
 * Projects manual room notes + top-K reinforced items within an XML-escaped byte budget.
 * - When no active reinforced items exist, returns `notes` verbatim to preserve existing behavior.
 * - When notes alone exceed the budget while active items exist, reserves room for both the
 *   notes readback hint and the reinforced items `group memory list` hint so active items are
 *   never silently hidden.
 * - When even the minimal reinforced-items hint cannot fit, returns empty content with
 *   `budgetExhaustedWithActiveItems: true` so the packer treats memory as undelivered rather
 *   than emitting `cleared="true"`.
 */
export function projectGroupMemoryForContext(input: {
  readonly roomId: string;
  readonly notes: string;
  readonly itemsState: GroupMemoryStoreState | null | undefined;
  readonly roomLastSeq: number;
  readonly maxEscapedBytes?: number | undefined;
  readonly nowMs?: number | undefined;
}): ProjectedGroupMemory {
  const ranked = input.itemsState
    ? rankGroupMemoryItems(input.itemsState.items, {
        roomLastSeq: input.roomLastSeq,
        nowMs: input.nowMs,
      })
    : [];
  const active = ranked.filter((entry) => entry.effectiveActive);
  const flaggedHarmfulCount = ranked.filter(
    (entry) =>
      entry.item.status !== "superseded" &&
      entry.item.status !== "archived" &&
      isItemFlaggedHarmful(entry.item),
  ).length;
  const promotionCandidateIds = active
    .filter((entry) => entry.promotionCandidate)
    .map((entry) => entry.item.id);

  if (active.length === 0) {
    return {
      content: input.notes,
      totalActiveItems: 0,
      shownItems: 0,
      omittedItems: 0,
      flaggedHarmfulCount,
      promotionCandidateIds: [],
      budgetExhaustedWithActiveItems: false,
    };
  }

  const trimmedNotes = input.notes.trim();
  const maxEscapedBytes = input.maxEscapedBytes ?? Number.POSITIVE_INFINITY;
  const heading = (shown: number) =>
    shown === active.length
      ? `## Reinforced Memory (${active.length})`
      : `## Reinforced Memory (top ${shown}/${active.length})`;
  const omissionFooter = (omitted: number) =>
    `[${omitted} more item${omitted === 1 ? "" : "s"} stored; run "$CODEXHOST_CLI_PATH" group memory list ${input.roomId} or group memory get ${input.roomId} <id>]`;
  const storedItemsFooter = `[${active.length} reinforced item${active.length === 1 ? "" : "s"} stored; run "$CODEXHOST_CLI_PATH" group memory list ${input.roomId}]`;

  const prefixText = trimmedNotes ? `${trimmedNotes}\n\n` : "";
  const prefixBytes = xmlEscapedByteLength(prefixText);

  // If manual notes fill or exceed the budget while active reinforced items exist, clip notes
  // to preserve both the notes readback hint and the reinforced items list hint.
  if (trimmedNotes && prefixBytes >= maxEscapedBytes) {
    const combinedTail = `\n… [notes truncated; run "$CODEXHOST_CLI_PATH" group memory read ${input.roomId} --format text]\n\n${storedItemsFooter}`;
    const tailBytes = xmlEscapedByteLength(combinedTail);
    if (tailBytes < maxEscapedBytes) {
      const notesExcerpt = truncatePlainForXmlEscapedBytes(
        trimmedNotes,
        maxEscapedBytes - tailBytes,
      );
      return {
        content: notesExcerpt ? `${notesExcerpt}${combinedTail}` : storedItemsFooter,
        totalActiveItems: active.length,
        shownItems: 0,
        omittedItems: active.length,
        flaggedHarmfulCount,
        promotionCandidateIds,
        budgetExhaustedWithActiveItems: false,
      };
    }
    if (xmlEscapedByteLength(storedItemsFooter) <= maxEscapedBytes) {
      return {
        content: storedItemsFooter,
        totalActiveItems: active.length,
        shownItems: 0,
        omittedItems: active.length,
        flaggedHarmfulCount,
        promotionCandidateIds,
        budgetExhaustedWithActiveItems: false,
      };
    }
    return {
      content: "",
      totalActiveItems: active.length,
      shownItems: 0,
      omittedItems: active.length,
      flaggedHarmfulCount,
      promotionCandidateIds,
      budgetExhaustedWithActiveItems: true,
    };
  }

  const lines: string[] = [];
  let linesBytes = 0;
  for (let index = 0; index < active.length; index++) {
    const line = formatProjectedItemLine(active[index]!);
    const remainingAfter = active.length - (index + 1);
    const nextHeadingBytes = xmlEscapedByteLength(`${heading(index + 1)}\n`);
    const nextLineBytes = xmlEscapedByteLength(`${lines.length > 0 ? "\n" : ""}${line}`);
    const footerBytes =
      remainingAfter > 0 ? xmlEscapedByteLength(`\n${omissionFooter(remainingAfter)}`) : 0;
    if (
      prefixBytes + nextHeadingBytes + linesBytes + nextLineBytes + footerBytes >
      maxEscapedBytes
    ) {
      break;
    }
    lines.push(line);
    linesBytes += nextLineBytes;
  }

  if (lines.length === 0) {
    const compactNotice = storedItemsFooter;
    const combined = trimmedNotes ? `${trimmedNotes}\n\n${compactNotice}` : compactNotice;
    if (xmlEscapedByteLength(combined) <= maxEscapedBytes) {
      return {
        content: combined,
        totalActiveItems: active.length,
        shownItems: 0,
        omittedItems: active.length,
        flaggedHarmfulCount,
        promotionCandidateIds,
        budgetExhaustedWithActiveItems: false,
      };
    }
    if (trimmedNotes) {
      const combinedTail = `\n… [notes truncated; run "$CODEXHOST_CLI_PATH" group memory read ${input.roomId} --format text]\n\n${compactNotice}`;
      const tailBytes = xmlEscapedByteLength(combinedTail);
      if (tailBytes < maxEscapedBytes) {
        const notesExcerpt = truncatePlainForXmlEscapedBytes(
          trimmedNotes,
          maxEscapedBytes - tailBytes,
        );
        return {
          content: notesExcerpt ? `${notesExcerpt}${combinedTail}` : compactNotice,
          totalActiveItems: active.length,
          shownItems: 0,
          omittedItems: active.length,
          flaggedHarmfulCount,
          promotionCandidateIds,
          budgetExhaustedWithActiveItems: false,
        };
      }
    }
    if (xmlEscapedByteLength(compactNotice) <= maxEscapedBytes) {
      return {
        content: compactNotice,
        totalActiveItems: active.length,
        shownItems: 0,
        omittedItems: active.length,
        flaggedHarmfulCount,
        promotionCandidateIds,
        budgetExhaustedWithActiveItems: false,
      };
    }
    return {
      content: "",
      totalActiveItems: active.length,
      shownItems: 0,
      omittedItems: active.length,
      flaggedHarmfulCount,
      promotionCandidateIds,
      budgetExhaustedWithActiveItems: true,
    };
  }

  const omitted = active.length - lines.length;
  const sectionParts = [heading(lines.length), ...lines];
  if (omitted > 0) sectionParts.push(omissionFooter(omitted));
  const section = sectionParts.join("\n");
  return {
    content: trimmedNotes ? `${trimmedNotes}\n\n${section}` : section,
    totalActiveItems: active.length,
    shownItems: lines.length,
    omittedItems: omitted,
    flaggedHarmfulCount,
    promotionCandidateIds,
    budgetExhaustedWithActiveItems: false,
  };
}

/**
 * Evaluates whether a waking member should receive a one-line, zero-idle-cost self-improvement hint.
 */
export function computeGroupImprovementHint(input: {
  readonly room: GroupRoom;
  readonly member: GroupMember;
  readonly itemsState: GroupMemoryStoreState | null | undefined;
  readonly compacted: boolean;
  readonly lastHintedSeq: number;
  readonly nowMs?: number | undefined;
}): string | undefined {
  const { room, member, itemsState, compacted, lastHintedSeq } = input;
  const ranked = itemsState
    ? rankGroupMemoryItems(itemsState.items, {
        roomLastSeq: room.lastSeq,
        nowMs: input.nowMs,
      })
    : [];
  const flaggedHarmful = ranked.filter(
    (entry) =>
      entry.item.status !== "superseded" &&
      entry.item.status !== "archived" &&
      isItemFlaggedHarmful(entry.item),
  );
  const lastConsolidatedSeq = Math.max(
    room.lastConsolidatedSeq ?? 0,
    itemsState?.lastConsolidatedSeq ?? 0,
  );
  const unconsolidatedSpan = Math.max(0, room.lastSeq - lastConsolidatedSeq);
  const isLeaderRoom = room.leaderMemberId !== undefined;
  const isCuratorCandidate = !isLeaderRoom || room.leaderMemberId === member.memberId;

  if (
    flaggedHarmful.length > 0 &&
    (lastHintedSeq === 0 || room.lastSeq - lastHintedSeq >= NUDGE_MIN_SEQ_GAP)
  ) {
    const ids = flaggedHarmful
      .slice(0, 3)
      .map((entry) => entry.item.id)
      .join(", ");
    return (
      `Memory hygiene: ${flaggedHarmful.length} item(s) flagged harmful (${ids}); ` +
      `review and supersede or archive them via "$CODEXHOST_CLI_PATH" group memory archive|supersede ${room.roomId}.`
    );
  }

  if (compacted && (ranked.length > 0 || unconsolidatedSpan >= 6)) {
    return (
      `Context compacted: rely on <memory> above and record new durable corrections, decisions, or root causes ` +
      `via "$CODEXHOST_CLI_PATH" group memory add ${room.roomId}.`
    );
  }

  if (
    isCuratorCandidate &&
    unconsolidatedSpan >= GROUP_REFLECT_DEFAULT_MESSAGE_THRESHOLD &&
    room.lastSeq - lastHintedSeq >= NUDGE_MIN_SEQ_GAP
  ) {
    return (
      `${unconsolidatedSpan} messages since last memory consolidation (seq ${lastConsolidatedSeq + 1}..${room.lastSeq}). ` +
      `At a natural pause, consolidate durable lessons (add/reinforce/supersede/archive) and run ` +
      `"$CODEXHOST_CLI_PATH" group memory consolidate ${room.roomId} --through-seq ${room.lastSeq}.`
    );
  }

  return undefined;
}

const xmlAttr = (name: string, value: string) =>
  ` ${name}="${xmlEscape(value).replace(/\r|\n|\t/gu, (c) => `&#${c.charCodeAt(0)};`)}"`;

function truncateAttrValue(value: string, maxEscapedBytes: number): string {
  if (maxEscapedBytes <= 0) return "";
  let budget = maxEscapedBytes;
  let out = "";
  for (const point of value) {
    const encoded = xmlEscape(point).replace(/\r|\n|\t/gu, (c) => `&#${c.charCodeAt(0)};`);
    budget -= utf8Bytes(encoded);
    if (budget < 0) return `${out}…`;
    out += point;
  }
  return out;
}

function truncateForXmlBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  let budget = maxBytes;
  let out = "";
  for (const point of text) {
    const escaped = xmlEscape(point);
    budget -= utf8Bytes(escaped);
    if (budget < 0) break;
    out += escaped;
  }
  return out;
}

/**
 * Builds a strictly <= 16 KiB reflection & consolidation wake envelope for a designated room curator.
 * Uses the standard `<codexhost_group>` + `<messages>` structure so message parsers handle it seamlessly.
 */
export function buildGroupReflectContext(input: {
  readonly room: GroupRoom;
  readonly curator: GroupMember;
  readonly messages: readonly GroupMessage[];
  readonly notes: string;
  readonly itemsState: GroupMemoryStoreState;
  readonly fromSeq: number;
  readonly focus?: string | undefined;
  readonly nowMs?: number | undefined;
}): string {
  const { room, curator, messages, notes, itemsState, fromSeq, focus } = input;
  const ranked = rankGroupMemoryItems(itemsState.items, {
    roomLastSeq: room.lastSeq,
    nowMs: input.nowMs,
  });
  const active = ranked.filter((entry) => entry.effectiveActive);
  const flagged = ranked.filter(
    (entry) =>
      entry.item.status !== "superseded" &&
      entry.item.status !== "archived" &&
      isItemFlaggedHarmful(entry.item),
  );
  const decayed = ranked.filter(
    (entry) =>
      entry.decayed && entry.item.status !== "superseded" && entry.item.status !== "archived",
  );
  const candidates = active.filter((entry) => entry.promotionCandidate);

  const safeTitle = truncateAttrValue(room.title, MAX_REFLECT_TITLE_BYTES);
  const safeCurator = truncateAttrValue(curator.displayName, MAX_REFLECT_CURATOR_NAME_BYTES);
  const open = `<codexhost_group${xmlAttr("room", safeTitle)}${xmlAttr("you", safeCurator)}>\n`;
  const messagesOpen = "<messages>\n";
  const suffix = "</messages>\n</codexhost_group>";

  const omissionLine = (endSeq: number) =>
    `<![CDATA[Earlier messages (seq ${fromSeq}..${endSeq}) omitted; run "$CODEXHOST_CLI_PATH" group read ${room.roomId} --from ${fromSeq} --to ${endSeq} --format text to inspect.]]>\n`;

  const lastConsolidatedSeq = Math.max(
    room.lastConsolidatedSeq ?? 0,
    itemsState.lastConsolidatedSeq ?? 0,
  );
  const skippedGapStart = lastConsolidatedSeq + 1;
  const skippedGapEnd = fromSeq > skippedGapStart ? fromSeq - 1 : 0;

  const buildInstructions = (
    focusLine: string | undefined,
    omittedThrough: number,
    truncatedSeqs: readonly number[],
  ) => {
    const missingParts: string[] = [];
    if (skippedGapEnd >= skippedGapStart) {
      missingParts.push(
        `earlier unconsolidated messages skipped before --from (seq ${skippedGapStart}..${skippedGapEnd}) via "$CODEXHOST_CLI_PATH" group read ${room.roomId} --from ${skippedGapStart} --to ${skippedGapEnd} --format text`,
      );
    }
    if (omittedThrough > 0) {
      missingParts.push(
        `omitted messages (seq ${fromSeq}..${omittedThrough}) via "$CODEXHOST_CLI_PATH" group read ${room.roomId} --from ${fromSeq} --to ${omittedThrough} --format text`,
      );
    }
    if (truncatedSeqs.length > 0) {
      const sorted = [...truncatedSeqs].sort((a, b) => a - b);
      const listed = sorted.slice(0, 6).join(", ");
      const extra = sorted.length > 6 ? `, +${sorted.length - 6} more` : "";
      missingParts.push(
        `truncated message(s) (seq ${listed}${extra}) via "$CODEXHOST_CLI_PATH" group read ${room.roomId} --from <seq> --to <seq> --format text`,
      );
    }
    const step4 =
      missingParts.length > 0
        ? `4. Read ${missingParts.join(" and ")} BEFORE advancing consolidation; once every contiguous message through seq ${room.lastSeq} is reviewed in full, run: group memory consolidate ${room.roomId} --through-seq ${room.lastSeq}`
        : `4. Mark consolidation complete: group memory consolidate ${room.roomId} --through-seq ${room.lastSeq}`;
    return [
      `<reflect_task room_id="${xmlEscape(room.roomId)}" from_seq="${fromSeq}" to_seq="${room.lastSeq}">`,
      `Self-improvement consolidation pass: review recent group messages (seq ${fromSeq}..${room.lastSeq}) and existing reinforced memory.`,
      ...(focusLine ? [focusLine] : []),
      `Actions (use "$CODEXHOST_CLI_PATH" group memory ...):`,
      `1. Capture durable corrections, decisions, root-cause errors, or reusable patterns via: group memory add ${room.roomId} --kind <rule|decision|correction|error|pattern|state> --summary "..." [--detail "..."] [--source-seq ...] [--related ...] [--supersedes ...]`,
      `2. Reinforce proven items (--signal helpful) or flag disproven ones (--signal harmful) via: group memory reinforce ${room.roomId} <id> --signal helpful|harmful`,
      `3. Supersede outdated conclusions (group memory supersede ${room.roomId} <oldId> --by <newId>) and archive finished/stale state items (group memory archive ${room.roomId} <id>).`,
      step4,
      `5. For high-value promotion candidates, NEVER edit project docs/skills/roles directly—run group memory promote-plan ${room.roomId} <id> --target <project_doc|skill|role> ... to preview a diff and ask the human to confirm.`,
      `6. Post one concise summary of what changed (include ${GROUP_NO_REPLY_MARKER} so no teammates are woken unnecessarily).`,
      `</reflect_task>\n`,
    ].join("\n");
  };

  // Reserve worst-case instruction length (both omitted-history and truncated-message step 4)
  // plus omission banner before budgeting focus, snapshot, and messages.
  const worstCaseEndSeq = Math.max(fromSeq, room.lastSeq);
  const worstCaseTruncatedSeqs = Array.from({ length: 7 }, () => worstCaseEndSeq);
  const worstCaseOmissionBytes = utf8Bytes(omissionLine(worstCaseEndSeq));
  const worstCaseInstructionsWithoutFocus = buildInstructions(
    undefined,
    worstCaseEndSeq,
    worstCaseTruncatedSeqs,
  );
  const baseOverhead =
    utf8Bytes(open) +
    utf8Bytes(worstCaseInstructionsWithoutFocus) +
    worstCaseOmissionBytes +
    utf8Bytes(messagesOpen) +
    utf8Bytes(suffix);

  let focusLine: string | undefined;
  const trimmedFocus = focus?.trim();
  if (trimmedFocus) {
    const maxFocusLineBudget = Math.max(0, GROUP_CONTEXT_MAX_BYTES - baseOverhead - 1_024);
    const focusPrefix = "Focus: ";
    const bodyBudget = maxFocusLineBudget - utf8Bytes(focusPrefix) - 4;
    if (bodyBudget > 0) {
      const escapedFocus = xmlEscape(trimmedFocus);
      const bounded =
        utf8Bytes(escapedFocus) <= bodyBudget
          ? escapedFocus
          : `${truncateForXmlBytes(trimmedFocus, bodyBudget)}…`;
      focusLine = `${focusPrefix}${bounded}`;
    }
  }

  const memorySummaryLines: string[] = [];
  if (notes.trim()) {
    memorySummaryLines.push(`Notes preview: ${compactSingleLine(notes).slice(0, 400)}`);
  }
  if (active.length > 0) {
    memorySummaryLines.push(`Active items (${active.length}):`);
    for (const entry of active.slice(0, 20)) {
      memorySummaryLines.push(formatProjectedItemLine(entry));
    }
    if (active.length > 20) {
      memorySummaryLines.push(
        `(+${active.length - 20} more; run "$CODEXHOST_CLI_PATH" group memory list ${room.roomId})`,
      );
    }
  } else {
    memorySummaryLines.push("Active items: (none)");
  }
  if (flagged.length > 0) {
    memorySummaryLines.push(
      `Flagged harmful (${flagged.length}): ${flagged.map((e) => `${e.item.id} "${compactSingleLine(e.item.summary)}"`).join("; ")}`,
    );
  }
  if (decayed.length > 0) {
    memorySummaryLines.push(
      `Stale/decayed candidates to archive (${decayed.length}): ${decayed.map((e) => e.item.id).join(", ")}`,
    );
  }
  if (candidates.length > 0) {
    memorySummaryLines.push(
      `Promotion candidates (${candidates.length}): ${candidates.map((e) => e.item.id).join(", ")}`,
    );
  }

  const nonSystem = messages.filter((msg) => msg.senderType !== "system");
  const worstCaseWithFocus = buildInstructions(focusLine, worstCaseEndSeq, worstCaseTruncatedSeqs);
  const fixedWorstCaseBytes =
    utf8Bytes(open) +
    utf8Bytes(worstCaseWithFocus) +
    worstCaseOmissionBytes +
    utf8Bytes(messagesOpen) +
    utf8Bytes(suffix);
  const maxSnapshotBudget = Math.max(
    0,
    Math.min(4_096, GROUP_CONTEXT_MAX_BYTES - fixedWorstCaseBytes - 1_024),
  );
  const rawSnapshot = memorySummaryLines.join("\n");
  let snapshotBlock = "";
  if (maxSnapshotBudget > 64) {
    const snapOpen = `<memory_state version="${room.memoryVersion}">\n`;
    const snapClose = "\n</memory_state>\n";
    const bodyBudget = maxSnapshotBudget - utf8Bytes(snapOpen) - utf8Bytes(snapClose) - 32;
    if (bodyBudget > 0) {
      const fullEscaped = xmlEscape(rawSnapshot);
      const body =
        utf8Bytes(fullEscaped) <= bodyBudget
          ? fullEscaped
          : `${truncateForXmlBytes(rawSnapshot, bodyBudget)}…`;
      snapshotBlock = `${snapOpen}${body}${snapClose}`;
    }
  }

  // Reserve omission-line bytes upfront whenever packing cannot fit all messages, guaranteeing
  // the final envelope never exceeds GROUP_CONTEXT_MAX_BYTES.
  let remaining =
    GROUP_CONTEXT_MAX_BYTES -
    utf8Bytes(open) -
    utf8Bytes(worstCaseWithFocus) -
    utf8Bytes(snapshotBlock) -
    worstCaseOmissionBytes -
    utf8Bytes(messagesOpen) -
    utf8Bytes(suffix);
  const packed: string[] = [];
  const truncatedSeqs: number[] = [];
  let omittedThrough = 0;

  for (let i = nonSystem.length - 1; i >= 0; i--) {
    const msg = nonSystem[i]!;
    const from = truncateAttrValue(msg.senderName || msg.senderHandle || "user", 128);
    const msgOpen = `<msg seq="${msg.seq}"${xmlAttr("from", from)} sender_type="${msg.senderType}">`;
    const msgClose = "</msg>\n";
    const singleCap = Math.min(GROUP_SINGLE_MESSAGE_MAX_BYTES, remaining);
    if (singleCap <= utf8Bytes(msgOpen) + utf8Bytes(msgClose)) {
      omittedThrough = msg.seq;
      break;
    }
    const full = `${msgOpen}${xmlEscape(msg.content)}${msgClose}`;
    let serialized: string;
    let wasTruncated = false;
    if (utf8Bytes(full) <= singleCap) {
      serialized = full;
    } else {
      const truncSuffix = `\n… [truncated; run "$CODEXHOST_CLI_PATH" group read ${xmlEscape(room.roomId)} --from ${msg.seq} --to ${msg.seq} --format text]`;
      const bodyCap = singleCap - utf8Bytes(msgOpen) - utf8Bytes(msgClose) - utf8Bytes(truncSuffix);
      if (bodyCap <= 0) {
        omittedThrough = msg.seq;
        break;
      }
      serialized = `${msgOpen}${truncateForXmlBytes(msg.content, bodyCap)}${truncSuffix}${msgClose}`;
      wasTruncated = true;
    }
    if (utf8Bytes(serialized) <= remaining) {
      packed.push(serialized);
      if (wasTruncated) truncatedSeqs.push(msg.seq);
      remaining -= utf8Bytes(serialized);
      continue;
    }
    omittedThrough = msg.seq;
    break;
  }

  const instructions = buildInstructions(focusLine, omittedThrough, truncatedSeqs);
  const omissionBanner = omittedThrough > 0 ? omissionLine(omittedThrough) : "";
  const envelope = `${open}${instructions}${snapshotBlock}${omissionBanner}${messagesOpen}${packed.reverse().join("")}${suffix}`;
  if (utf8Bytes(envelope) <= GROUP_CONTEXT_MAX_BYTES) {
    return envelope;
  }
  // Extreme fallback: drop snapshot and messages to stay strictly within GROUP_CONTEXT_MAX_BYTES.
  const fallbackOmitted = nonSystem.at(-1)?.seq ?? omittedThrough;
  const fallbackBanner = fallbackOmitted > 0 ? omissionLine(fallbackOmitted) : "";
  return `${open}${buildInstructions(undefined, fallbackOmitted, [])}${fallbackBanner}${messagesOpen}${suffix}`;
}
