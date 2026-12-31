import type { WebRealtimeTranscriptProjection } from "@codexhost/shared-contracts";
/**
 * Pure semantic virtual row projection, size estimation, and message/annotation
 * target resolution for the virtualized primary Chat transcript.
 */
import type {
  ConversationGroupedView,
  GroupKey,
  RenderEntry,
} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { InboxState } from "@deepseek-ai/dsh-agent/types";
import type { PendingSubmission } from "@deepseek-ai/dsh-api-session-controller/client";
import type { ChatNode } from "../contract/chat-nodes.ts";
import type { ChatNodeStore } from "../contract/snapshot.ts";
import type { ChatStoreState } from "../contract/store.ts";
import { storedTurnProcessEntry } from "../stores.ts";
import {
  computeGroupOuterHidden,
  computeNodeProcessState,
  isIndependentProcessToolNode,
  messageIdOfNode,
} from "./chat-row-visibility.ts";
import { hasUnseenScrollWrite } from "./follow-policy.ts";
import { chatRenderKey } from "./render-entry.ts";

export type PendingInput = PendingSubmission | InboxState["next-step"][number];

export interface VirtualRowBase {
  readonly key: string;
  readonly gapBefore: number;
  readonly turn: number | null;
  readonly isLatestUserInput: boolean;
  readonly estimatedSize: number | ((layout: ChatRowLayout) => number);
}

export type ChatVirtualRow =
  | (VirtualRowBase & {
      readonly kind: "handoff";
      readonly sessionId: string;
    })
  | (VirtualRowBase & {
      readonly kind: "node";
      readonly nodeKey: string;
      readonly groupPart?: string | undefined;
      readonly nodeKind: ChatNode["kind"];
      readonly compactAnswer: boolean;
      readonly messageId?: string | undefined;
      readonly seq?: number | undefined;
    })
  | (VirtualRowBase & {
      readonly kind: "voice-transcript";
      readonly message: WebRealtimeTranscriptProjection["messages"][number];
    })
  | (VirtualRowBase & {
      readonly kind: "group";
      readonly groupKey: GroupKey;
      readonly groupKind: string | undefined;
    })
  | (VirtualRowBase & {
      readonly kind: "submission";
      readonly submission: PendingSubmission;
    })
  | (VirtualRowBase & {
      readonly kind: "steering";
      readonly item: InboxState["next-step"][number];
    })
  | (VirtualRowBase & {
      readonly kind: "edit-recovery";
    })
  | (VirtualRowBase & {
      readonly kind: "rewind-error";
    })
  | (VirtualRowBase & {
      readonly kind: "running";
      readonly showRunningDivider: boolean;
    })
  | (VirtualRowBase & {
      readonly kind: "syncing";
    });

export interface BuildVirtualRowsInput {
  readonly sessionId: string;
  readonly entries: readonly RenderEntry[];
  readonly nodeStore: ChatNodeStore;
  readonly realtimeTranscript?: WebRealtimeTranscriptProjection | undefined;
  readonly groupedView: ConversationGroupedView<"chat"> | undefined;
  readonly chatStoreState: Readonly<ChatStoreState>;
  readonly foldCompleted: boolean;
  readonly pendingInputs: readonly PendingInput[];
  readonly lastInputTurn: number | undefined;
  readonly showHandoffDivider: boolean;
  readonly showEditRecovery: boolean;
  readonly showRewindError: boolean;
  readonly showRunningStatus: boolean;
  readonly showSyncing: boolean;
  /** True when top chrome (e.g. `older` / `open-error`) renders above row 0. */
  readonly hasTopChrome: boolean;
  /** Optional lookup for user-expanded process group height estimation. */
  readonly isGroupOpen?: ((groupKey: string) => boolean) | undefined;
  /** Transient Turn number force-expanded by in-thread search without mutating persisted open state. */
  readonly searchRevealedTurn?: number | null | undefined;
}

function turnOfNode(node: ChatNode | undefined): number | null {
  const location = node?.location;
  if (location?.kind === "turn" || location?.kind === "step") {
    return location.turn.turn;
  }
  return null;
}

export interface ChatRowLayout {
  readonly width: number;
  readonly fontSize: number;
  readonly coarsePointer: boolean;
}

export function estimateChatRowSize(row: ChatVirtualRow, layout: ChatRowLayout): number {
  return typeof row.estimatedSize === "number" ? row.estimatedSize : row.estimatedSize(layout);
}

export function findRowIndexForTurn(
  rows: readonly ChatVirtualRow[],
  turn: number,
  atOrAfter = false,
): number {
  for (let i = 0; i < rows.length; i += 1) {
    const rowTurn = rows[i]!.turn;
    if (rowTurn === null) continue;
    if (atOrAfter ? rowTurn >= turn : rowTurn === turn) return i;
  }
  return -1;
}

export function resolveTurnAtReadingLine(
  virtualizer: { getVirtualItemForOffset(offset: number): { readonly index: number } | undefined },
  rows: readonly ChatVirtualRow[],
  scrollTop: number,
  viewportHeight: number,
): number | null {
  if (rows.length === 0) return null;
  const readingY = scrollTop + Math.min(96, viewportHeight * 0.2);
  const hit = virtualizer.getVirtualItemForOffset(readingY);
  const startIndex = hit?.index ?? 0;
  for (let i = startIndex; i >= 0; i -= 1) {
    const turn = rows[i]?.turn;
    if (turn !== null && turn !== undefined) return turn;
  }
  for (let i = startIndex + 1; i < rows.length; i += 1) {
    const turn = rows[i]?.turn;
    if (turn !== null && turn !== undefined) return turn;
  }
  return null;
}

/**
 * When a released reader's anchor row disappears from the virtual list (for example,
 * when a completed Turn folds its process rows), resolve the surviving row index that
 * preserves the reader's Turn context:
 * 1. the same Turn's `turn-process` disclosure header,
 * 2. the first surviving row belonging to the same Turn,
 * 3. the nearest surviving preceding row from the previous snapshot.
 */
export function findSurvivingAnchorFallbackIndex(
  prevRows: readonly ChatVirtualRow[],
  prevAnchorIndex: number,
  nextRows: readonly ChatVirtualRow[],
  nextRowKeyToIndex: ReadonlyMap<string, number>,
): number {
  const prevAnchor = prevRows[prevAnchorIndex];
  if (prevAnchor === undefined || nextRowKeyToIndex.has(prevAnchor.key)) return -1;
  if (prevAnchor.turn !== null) {
    let firstSameTurn = -1;
    for (let i = 0; i < nextRows.length; i += 1) {
      const row = nextRows[i]!;
      if (row.turn !== prevAnchor.turn) continue;
      if (row.kind === "node" && row.nodeKind === "turn-process") return i;
      if (firstSameTurn === -1) firstSameTurn = i;
    }
    if (firstSameTurn !== -1) return firstSameTurn;
  }
  for (let i = prevAnchorIndex - 1; i >= 0; i -= 1) {
    const idx = nextRowKeyToIndex.get(prevRows[i]!.key);
    if (idx !== undefined) return idx;
  }
  return -1;
}

/** Resolve a fallback row index when the reader's current offset anchor disappeared across a row update. */
export function resolveDisappearedAnchorFallbackIndex(
  virtualizer: {
    readonly scrollOffset: number | null;
    readonly measurementsCache: readonly { readonly start: number }[];
    getVirtualItems(): readonly { readonly index: number; readonly start: number }[];
    getVirtualItemForOffset(offset: number): { readonly index: number } | undefined;
  } | null,
  scrollElement: Pick<HTMLElement, "scrollTop" | "scrollHeight" | "clientHeight"> | null,
  headerInset: number,
  prevRows: readonly ChatVirtualRow[],
  nextRows: readonly ChatVirtualRow[],
  nextRowKeyToIndex: ReadonlyMap<string, number>,
): number {
  if (virtualizer === null || scrollElement === null || prevRows === nextRows) return -1;
  if (prevRows.length === 0 || nextRows.length === 0) return -1;
  const fallbackAt = (offset: number): number => {
    const anchorItem =
      (headerInset > 0 ? virtualizer.getVirtualItemForOffset(offset + headerInset) : undefined) ??
      virtualizer.getVirtualItemForOffset(offset);
    return anchorItem === undefined
      ? -1
      : findSurvivingAnchorFallbackIndex(prevRows, anchorItem.index, nextRows, nextRowKeyToIndex);
  };
  const offset = virtualizer.scrollOffset ?? scrollElement.scrollTop;
  const fallback = fallbackAt(offset);
  // A process fold can race the browser's scroll event. Only read live geometry
  // for a disappearing anchor, and keep passive floor clamps on the old anchor.
  if (fallback < 0 || virtualizer.scrollOffset === null) return fallback;
  // iOS momentum can defer a signed layout adjustment. Compare in DOM coordinates
  // and translate the live position back to layout coordinates for the row lookup.
  const first = virtualizer.getVirtualItems()[0];
  const holdOffset =
    first === undefined
      ? 0
      : (virtualizer.measurementsCache[first.index]?.start ?? first.start) - first.start;
  return hasUnseenScrollWrite(offset - holdOffset, scrollElement)
    ? fallbackAt(scrollElement.scrollTop + holdOffset)
    : fallback;
}

// Bound the work even for a single unbroken code or log line.
const MAX_ESTIMATE_CHARS = 6144;
const MAX_REPLY_HEIGHT = 2400;

// Half-em Latin and full-em CJK. Blank Markdown lines separate blocks by a margin,
// fenced code blocks add header/padding chrome, and inline image lines reserve media height.
function estimateTextHeight(
  text: string,
  width: number,
  fontSize: number,
  markdown: boolean,
): number {
  const columns = Math.max(1, Math.floor((2 * width) / fontSize));
  const codeColumns = Math.max(1, Math.floor(columns * 0.85));
  const lineHeight = fontSize + 9;
  const end = Math.min(text.length, MAX_ESTIMATE_CHARS);
  let height = 0;
  let used = 0;
  let lineStart = 0;
  let inFence = false;
  for (let i = 0; i <= end; i += 1) {
    if (i === end || text.charCodeAt(i) === 10) {
      if (markdown && i > lineStart) {
        if (text.startsWith("```", lineStart) || text.startsWith("~~~", lineStart)) {
          inFence = !inFence;
          if (inFence) height += 44;
          used = 0;
          lineStart = i + 1;
          if (height >= MAX_REPLY_HEIGHT) break;
          continue;
        }
        if (!inFence && text.startsWith("![", lineStart)) {
          height += 240;
          used = 0;
          lineStart = i + 1;
          if (height >= MAX_REPLY_HEIGHT) break;
          continue;
        }
      }
      const cols = inFence ? codeColumns : columns;
      height += used === 0 && markdown ? 12 : Math.max(1, Math.ceil(used / cols)) * lineHeight;
      used = 0;
      lineStart = i + 1;
      if (height >= MAX_REPLY_HEIGHT) break;
    } else {
      used += text.charCodeAt(i) >= 0x2e80 ? 2 : 1;
    }
  }
  return height;
}

function estimateNodeSize(
  node: ChatNode,
  groupPart: string | undefined,
  gap: number,
  { width, fontSize, coarsePointer }: ChatRowLayout,
): number {
  const actions = coarsePointer ? 44 : 26 + (fontSize - 14);
  switch (node.kind) {
    case "user":
    case "steering": {
      let text = "";
      for (const part of node.data.content) {
        if (part.type === "text") text += part.text;
        if (text.length >= 768) break;
      }
      if (!text) return 72;
      // Bubble padding, collapsed height cap, and gap above the action strip.
      const textHeight = estimateTextHeight(text, width * 0.82 - 32, fontSize, false);
      return gap + Math.min(240, textHeight + 20) + 6 + actions;
    }
    case "assistant-step": {
      if (groupPart === "reasoning") return 40;
      let height = 0;
      for (const block of node.data.blocks) {
        if (block.kind === "text" && block.text) {
          if (height > 0) height += 12;
          height += estimateTextHeight(block.text, width, fontSize, true);
        } else if (block.kind === "image") {
          if (height > 0) height += 12;
          height += 260;
        } else if (block.kind === "viewed-images") {
          if (height > 0) height += 8;
          height += 36;
        } else if (block.kind === "reasoning" && groupPart !== "response") {
          if (height > 0) height += 8;
          height += 40;
        }
        if (height >= MAX_REPLY_HEIGHT) break;
      }
      return height === 0 ? 140 : gap + Math.min(MAX_REPLY_HEIGHT, height);
    }
    case "turn-process":
      return gap + 33 + (fontSize - 14);
    case "turn-tail":
      return node.data.closing === null ? 40 : gap + 4 + actions;
    case "tool-call":
      return gap + (isIndependentProcessToolNode(node) ? 180 : 68);
    case "compaction":
    case "command":
      return 52;
    case "turn-error":
    case "turn-max-tokens":
    case "model-retry":
      return 48;
    default:
      if ((node.kind as string) === "ui-card") return gap + 280;
      if ((node.kind as string) === "artifact") return gap + 96;
      return 72;
  }
}

interface RawRow {
  readonly key: string;
  readonly kind: ChatVirtualRow["kind"];
  readonly turn: number | null;
  readonly isUserInput: boolean;
  readonly isOutputForRunningDivider: boolean;
  readonly isTurnProcessHeader: boolean;
  readonly isCompactAnswer: boolean;
  readonly isResponsePart: boolean;
  readonly build: (
    gapBefore: number,
    isLatestUserInput: boolean,
    showRunningDivider: boolean,
  ) => ChatVirtualRow;
}

function computeGapBefore(
  index: number,
  current: RawRow,
  prev: RawRow | undefined,
  hasTopChrome: boolean,
): number {
  if (index === 0 && !hasTopChrome) return 0;
  if (current.kind === "running") return 12;
  if (
    current.isTurnProcessHeader ||
    current.isCompactAnswer ||
    (prev !== undefined && prev.isTurnProcessHeader)
  ) {
    return 16;
  }
  if (current.isResponsePart || (prev !== undefined && prev.isResponsePart)) {
    return 12;
  }
  return 6;
}

/**
 * Project the committed Chat state into a flat, visibility-filtered, ordered
 * virtual row list with stable keys, semantic spacing, latest-user-input flags,
 * and running-divider flags.
 */
export function buildVirtualRows(input: BuildVirtualRowsInput): readonly ChatVirtualRow[] {
  const raw: RawRow[] = [];

  if (input.showHandoffDivider) {
    const sessionId = input.sessionId;
    raw.push({
      key: `handoff:${sessionId}`,
      kind: "handoff",
      turn: null,
      isUserInput: false,
      isOutputForRunningDivider: false,
      isTurnProcessHeader: false,
      isCompactAnswer: false,
      isResponsePart: false,
      build: (gapBefore, isLatestUserInput) => ({
        kind: "handoff",
        key: `handoff:${sessionId}`,
        sessionId,
        gapBefore,
        turn: null,
        isLatestUserInput,
        estimatedSize: 48,
      }),
    });
  }

  // Mirror ChatNodeList's exact empty-opening-control splicing rule:
  // an empty opening `turn-process` follows one local transcript echo, never steering.
  const tail = input.entries.at(-1);
  const tailNode = tail?.kind === "node" ? input.nodeStore.get(tail.key) : undefined;
  let splicedSubmissionIndex = -1;
  if (
    tailNode?.kind === "turn-process" &&
    tailNode.location.kind === "turn" &&
    tailNode.location.turn.status === "open" &&
    tailNode.location.turn.turn !== input.lastInputTurn
  ) {
    splicedSubmissionIndex = input.pendingInputs.findIndex(
      (item) => "requestId" in item && item.placement === "transcript",
    );
  }

  const pushPendingItem = (item: PendingInput): void => {
    if ("requestId" in item) {
      const key = `pending:${item.requestId}`;
      raw.push({
        key,
        kind: "submission",
        turn: null,
        isUserInput: true,
        isOutputForRunningDivider: false,
        isTurnProcessHeader: false,
        isCompactAnswer: false,
        isResponsePart: false,
        build: (gapBefore, isLatestUserInput) => ({
          kind: "submission",
          key,
          submission: item,
          gapBefore,
          turn: null,
          isLatestUserInput,
          estimatedSize: 96,
        }),
      });
    } else {
      const key = `steering:${item.id}`;
      raw.push({
        key,
        kind: "steering",
        turn: null,
        isUserInput: true,
        isOutputForRunningDivider: false,
        isTurnProcessHeader: false,
        isCompactAnswer: false,
        isResponsePart: false,
        build: (gapBefore, isLatestUserInput) => ({
          kind: "steering",
          key,
          item,
          gapBefore,
          turn: null,
          isLatestUserInput,
          estimatedSize: 96,
        }),
      });
    }
  };

  const speech = input.realtimeTranscript?.messages ?? [];
  let speechIndex = 0;
  const appendSpeechBefore = (anchorSeq: number): void => {
    for (; speechIndex < speech.length; speechIndex++) {
      const message = speech[speechIndex]!;
      if (message.afterSeq >= anchorSeq) break;
      const key = `voice:${message.id}`;
      raw.push({
        kind: "voice-transcript",
        key,
        turn: null,
        isUserInput: message.role === "user",
        isOutputForRunningDivider: message.role === "assistant",
        isTurnProcessHeader: false,
        isCompactAnswer: false,
        isResponsePart: false,
        build: (gapBefore, isLatestUserInput) => ({
          kind: "voice-transcript",
          key,
          message,
          gapBefore,
          turn: null,
          isLatestUserInput,
          estimatedSize: 56,
        }),
      });
    }
  };

  for (let i = 0; i < input.entries.length; i += 1) {
    const entry = input.entries[i]!;
    if (splicedSubmissionIndex !== -1 && i === input.entries.length - 1) {
      pushPendingItem(input.pendingInputs[splicedSubmissionIndex]!);
    }

    if (entry.kind === "node") {
      const node = input.nodeStore.get(entry.key) as ChatNode | undefined;
      if (node === undefined) continue;
      appendSpeechBefore(node.anchorSeq);
      const processPresentation = input.nodeStore.processSource(entry.key).getSnapshot();
      const specTurn = processPresentation?.spec.turn;
      const storedEntry =
        specTurn === undefined ? undefined : storedTurnProcessEntry(input.chatStoreState, specTurn);
      const forceOpen =
        specTurn !== undefined &&
        input.searchRevealedTurn !== undefined &&
        input.searchRevealedTurn !== null &&
        specTurn === input.searchRevealedTurn;
      const processState = computeNodeProcessState(
        node,
        processPresentation,
        storedEntry,
        input.foldCompleted,
        entry.groupPart,
        forceOpen,
      );
      if (processState.processHidden) continue;

      const key = chatRenderKey(entry);
      const turn = turnOfNode(node);
      const messageId = messageIdOfNode(node);
      const seq = node.kind === "user" ? node.data.seq : undefined;
      const isUserInput = node.kind === "user" || node.kind === "steering";
      const isOutputForRunningDivider =
        node.kind !== "user" && node.kind !== "steering" && node.kind !== "turn-trigger";

      raw.push({
        key,
        kind: "node",
        turn,
        isUserInput,
        isOutputForRunningDivider,
        isTurnProcessHeader: node.kind === "turn-process",
        isCompactAnswer: processState.compactAnswer,
        isResponsePart: entry.groupPart === "response",
        build: (gapBefore, isLatestUserInput) => ({
          kind: "node",
          key,
          nodeKey: entry.key,
          ...(entry.groupPart === undefined ? {} : { groupPart: entry.groupPart }),
          nodeKind: node.kind,
          compactAnswer: processState.compactAnswer,
          ...(messageId === undefined ? {} : { messageId }),
          ...(seq === undefined ? {} : { seq }),
          gapBefore,
          turn,
          isLatestUserInput,
          estimatedSize: (layout) => estimateNodeSize(node, entry.groupPart, gapBefore, layout),
        }),
      });
    } else {
      const group = input.groupedView?.groupSource(entry.key)?.getSnapshot();
      if (group === undefined || group.members.length === 0) continue;
      const firstKey = group.members[0]?.key ?? "";
      const firstNode = input.nodeStore.get(firstKey);
      if (firstNode) appendSpeechBefore(firstNode.anchorSeq);
      const firstProcess = input.nodeStore.processSource(firstKey).getSnapshot();
      const groupTurn = group.data.turn;
      const storedEntry =
        groupTurn === undefined
          ? undefined
          : storedTurnProcessEntry(input.chatStoreState, groupTurn);
      const forceOpen =
        groupTurn !== undefined &&
        input.searchRevealedTurn !== undefined &&
        input.searchRevealedTurn !== null &&
        groupTurn === input.searchRevealedTurn;
      if (computeGroupOuterHidden(firstProcess, storedEntry, input.foldCompleted, forceOpen)) {
        continue;
      }

      const key = chatRenderKey(entry);
      const isOpen = input.isGroupOpen?.(entry.key) === true;
      const estimatedSize = isOpen ? Math.min(400, 36 + group.members.length * 44) : 36;

      raw.push({
        key,
        kind: "group",
        turn: groupTurn ?? null,
        isUserInput: false,
        isOutputForRunningDivider: true,
        isTurnProcessHeader: false,
        isCompactAnswer: false,
        isResponsePart: false,
        build: (gapBefore, isLatestUserInput) => ({
          kind: "group",
          key,
          groupKey: entry.key,
          groupKind: group.data.groupKind,
          gapBefore,
          turn: groupTurn ?? null,
          isLatestUserInput,
          estimatedSize,
        }),
      });
    }
  }

  appendSpeechBefore(Infinity);
  for (let i = 0; i < input.pendingInputs.length; i += 1) {
    if (i === splicedSubmissionIndex) continue;
    pushPendingItem(input.pendingInputs[i]!);
  }

  if (input.showEditRecovery) {
    raw.push({
      key: "status:edit-recovery",
      kind: "edit-recovery",
      turn: null,
      isUserInput: false,
      isOutputForRunningDivider: false,
      isTurnProcessHeader: false,
      isCompactAnswer: false,
      isResponsePart: false,
      build: (gapBefore, isLatestUserInput) => ({
        kind: "edit-recovery",
        key: "status:edit-recovery",
        gapBefore,
        turn: null,
        isLatestUserInput,
        estimatedSize: 160,
      }),
    });
  }

  if (input.showRewindError) {
    raw.push({
      key: "status:rewind-error",
      kind: "rewind-error",
      turn: null,
      isUserInput: false,
      isOutputForRunningDivider: false,
      isTurnProcessHeader: false,
      isCompactAnswer: false,
      isResponsePart: false,
      build: (gapBefore, isLatestUserInput) => ({
        kind: "rewind-error",
        key: "status:rewind-error",
        gapBefore,
        turn: null,
        isLatestUserInput,
        estimatedSize: 48,
      }),
    });
  }

  if (input.showRunningStatus) {
    raw.push({
      key: "status:running",
      kind: "running",
      turn: null,
      isUserInput: false,
      isOutputForRunningDivider: false,
      isTurnProcessHeader: false,
      isCompactAnswer: false,
      isResponsePart: false,
      build: (gapBefore, isLatestUserInput, showRunningDivider) => ({
        kind: "running",
        key: "status:running",
        showRunningDivider,
        gapBefore,
        turn: null,
        isLatestUserInput,
        estimatedSize: 44,
      }),
    });
  }

  if (input.showSyncing) {
    raw.push({
      key: "status:syncing",
      kind: "syncing",
      turn: null,
      isUserInput: false,
      isOutputForRunningDivider: false,
      isTurnProcessHeader: false,
      isCompactAnswer: false,
      isResponsePart: false,
      build: (gapBefore, isLatestUserInput) => ({
        kind: "syncing",
        key: "status:syncing",
        gapBefore,
        turn: null,
        isLatestUserInput,
        estimatedSize: 36,
      }),
    });
  }

  // Locate the single latest user/steering/pending input row across the full transcript.
  let latestUserInputIndex = -1;
  for (let i = raw.length - 1; i >= 0; i -= 1) {
    if (raw[i]!.isUserInput) {
      latestUserInputIndex = i;
      break;
    }
  }

  const rows: ChatVirtualRow[] = new Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) {
    const current = raw[i]!;
    const prev = i > 0 ? raw[i - 1] : undefined;
    const gapBefore = computeGapBefore(i, current, prev, input.hasTopChrome);
    const isLatestUserInput = i === latestUserInputIndex;
    const showRunningDivider =
      current.kind === "running" && prev !== undefined && prev.isOutputForRunningDivider;
    rows[i] = current.build(gapBefore, isLatestUserInput, showRunningDivider);
  }
  return rows;
}

export interface SemanticRevealResolution {
  readonly rowKey: string;
  readonly turnToExpand?: { readonly turn: number; readonly answerStep: number } | undefined;
  readonly groupKeyToExpand?: GroupKey | undefined;
}

function extractNodeSearchText(node: ChatNode, groupPart?: string): string {
  if (node.kind === "user" || node.kind === "steering") {
    const parts: string[] = [];
    for (const block of node.data.content) {
      const b = block as { type?: string; text?: string };
      if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
    }
    return parts.join(" ");
  }
  if (node.kind === "assistant-step") {
    const parts: string[] = [];
    for (const block of node.data.blocks) {
      if (groupPart === "reasoning") {
        if (block.kind === "reasoning") parts.push(block.text);
      } else if (groupPart === "response") {
        if (block.kind === "text") parts.push(block.text);
      } else if (block.kind === "text" || block.kind === "reasoning") {
        parts.push(block.text);
      }
    }
    return parts.join(" ");
  }
  return "";
}

function normalizeSearchText(raw: string): string {
  return raw.replaceAll("…", " ").replaceAll("...", " ").replace(/\s+/gu, " ").trim().toLowerCase();
}

function scoreTextMatch(text: string, tokens: readonly string[], snippetProbe: string): number {
  const normalized = normalizeSearchText(text);
  if (normalized === "") return 0;
  let score = 0;
  if (snippetProbe.length >= 6 && normalized.includes(snippetProbe)) {
    score += 120;
  }
  let matchedTokens = 0;
  for (const token of tokens) {
    if (normalized.includes(token)) matchedTokens += 1;
  }
  if (tokens.length > 0) {
    if (matchedTokens === 0 && score === 0) return 0;
    score += matchedTokens * 30;
    if (matchedTokens === tokens.length) score += 40;
  }
  return score;
}

function turnExpansionForNode(
  nodeKey: string,
  nodeStore: ChatNodeStore,
): { readonly turn: number; readonly answerStep: number } | undefined {
  const proc = nodeStore.processSource(nodeKey).getSnapshot();
  if (proc === undefined || proc.alwaysOpen === true || !proc.turnClosed) return undefined;
  return { turn: proc.spec.turn, answerStep: proc.spec.answerStep ?? 0 };
}

/**
 * Resolve a Global Search message-reveal request against the loaded Chat model
 * (including folded Turns and collapsed process groups) so the virtualizer can
 * expand any hiding ancestor and scroll the row into the mounted DOM window.
 *
 * When `messageId` is provided, only an exact `messageId` match is accepted
 * (never falls back to highlighting a different message).
 */
export function findMessageRevealTarget(input: {
  readonly entries: readonly RenderEntry[];
  readonly groupedView: ConversationGroupedView<"chat"> | undefined;
  readonly nodeStore: ChatNodeStore;
  readonly messageId?: string | undefined;
  readonly seq?: number | undefined;
  readonly query: string;
  readonly snippet: string;
}): SemanticRevealResolution | null {
  const { entries, groupedView, nodeStore, messageId, seq, query, snippet } = input;

  const hasExplicitMessageId = typeof messageId === "string" && messageId !== "";
  if (hasExplicitMessageId) {
    let reasoningFallback: SemanticRevealResolution | null = null;
    for (const entry of entries) {
      if (entry.kind === "node") {
        const node = nodeStore.get(entry.key) as ChatNode | undefined;
        if (messageIdOfNode(node) === messageId) {
          const match: SemanticRevealResolution = {
            rowKey: chatRenderKey(entry),
            turnToExpand: turnExpansionForNode(entry.key, nodeStore),
          };
          if (entry.groupPart !== "reasoning") return match;
          reasoningFallback ??= match;
        }
      } else {
        const group = groupedView?.groupSource(entry.key)?.getSnapshot();
        if (group === undefined) continue;
        for (const member of group.members) {
          const node = nodeStore.get(member.key) as ChatNode | undefined;
          if (messageIdOfNode(node) === messageId) {
            const match: SemanticRevealResolution = {
              rowKey: chatRenderKey(entry),
              turnToExpand: turnExpansionForNode(member.key, nodeStore),
              groupKeyToExpand: entry.key,
            };
            if (member.groupPart !== "reasoning") return match;
            reasoningFallback ??= match;
          }
        }
      }
    }
    if (reasoningFallback !== null || seq === undefined) return reasoningFallback;
  }

  if (typeof seq === "number" && Number.isFinite(seq)) {
    let reasoningFallback: SemanticRevealResolution | null = null;
    for (const entry of entries) {
      if (entry.kind === "node") {
        const node = nodeStore.get(entry.key) as ChatNode | undefined;
        const nodeMessageId = messageIdOfNode(node);
        if (
          node?.anchorSeq === seq &&
          (!hasExplicitMessageId || nodeMessageId === undefined || nodeMessageId === messageId)
        ) {
          const match: SemanticRevealResolution = {
            rowKey: chatRenderKey(entry),
            turnToExpand: turnExpansionForNode(entry.key, nodeStore),
          };
          if (entry.groupPart !== "reasoning") return match;
          reasoningFallback ??= match;
        }
      } else {
        const group = groupedView?.groupSource(entry.key)?.getSnapshot();
        if (group === undefined) continue;
        for (const member of group.members) {
          const node = nodeStore.get(member.key) as ChatNode | undefined;
          const nodeMessageId = messageIdOfNode(node);
          if (
            node?.anchorSeq === seq &&
            (!hasExplicitMessageId || nodeMessageId === undefined || nodeMessageId === messageId)
          ) {
            const match: SemanticRevealResolution = {
              rowKey: chatRenderKey(entry),
              turnToExpand: turnExpansionForNode(member.key, nodeStore),
              groupKeyToExpand: entry.key,
            };
            if (member.groupPart !== "reasoning") return match;
            reasoningFallback ??= match;
          }
        }
      }
    }
    if (reasoningFallback !== null || hasExplicitMessageId) return reasoningFallback;
  }

  const tokens = normalizeSearchText(query)
    .split(" ")
    .filter((token) => token.length > 0);
  const snippetClean = normalizeSearchText(snippet);
  const snippetProbe = snippetClean.length >= 8 ? snippetClean.slice(0, 48) : snippetClean;
  if (tokens.length === 0 && snippetProbe === "") return null;

  let best: SemanticRevealResolution | null = null;
  let bestScore = 0;

  for (const entry of entries) {
    if (entry.kind === "node") {
      const node = nodeStore.get(entry.key) as ChatNode | undefined;
      if (node === undefined) continue;
      const score = scoreTextMatch(
        extractNodeSearchText(node, entry.groupPart),
        tokens,
        snippetProbe,
      );
      if (score > bestScore) {
        bestScore = score;
        best = {
          rowKey: chatRenderKey(entry),
          turnToExpand: turnExpansionForNode(entry.key, nodeStore),
        };
      }
    } else {
      const group = groupedView?.groupSource(entry.key)?.getSnapshot();
      if (group === undefined) continue;
      for (const member of group.members) {
        const node = nodeStore.get(member.key) as ChatNode | undefined;
        if (node === undefined) continue;
        const score = scoreTextMatch(
          extractNodeSearchText(node, member.groupPart),
          tokens,
          snippetProbe,
        );
        if (score > bestScore) {
          bestScore = score;
          best = {
            rowKey: chatRenderKey(entry),
            turnToExpand: turnExpansionForNode(member.key, nodeStore),
            groupKeyToExpand: entry.key,
          };
        }
      }
    }
  }
  return best;
}

/**
 * Resolve a response-annotation's target `nodeKey` (top-level or inside a
 * process group) to its virtual row key and any enclosing disclosures to expand.
 */
export function findAnnotationRevealTarget(input: {
  readonly entries: readonly RenderEntry[];
  readonly groupedView: ConversationGroupedView<"chat"> | undefined;
  readonly nodeStore: ChatNodeStore;
  readonly nodeKey: string;
  readonly groupPart?: string | null | undefined;
}): SemanticRevealResolution | null {
  const { entries, groupedView, nodeStore, nodeKey, groupPart } = input;
  const wantedPart = typeof groupPart === "string" && groupPart !== "" ? groupPart : undefined;
  let fallback: SemanticRevealResolution | null = null;
  for (const entry of entries) {
    if (entry.kind === "node" && entry.key === nodeKey) {
      const match: SemanticRevealResolution = {
        rowKey: chatRenderKey(entry),
        turnToExpand: turnExpansionForNode(entry.key, nodeStore),
      };
      if (wantedPart === undefined || entry.groupPart === wantedPart) return match;
      fallback ??= match;
    }
    if (entry.kind === "group") {
      const group = groupedView?.groupSource(entry.key)?.getSnapshot();
      if (group === undefined) continue;
      for (const member of group.members) {
        if (member.key !== nodeKey) continue;
        const match: SemanticRevealResolution = {
          rowKey: chatRenderKey(entry),
          turnToExpand: turnExpansionForNode(nodeKey, nodeStore),
          groupKeyToExpand: entry.key,
        };
        if (wantedPart === undefined || member.groupPart === wantedPart) return match;
        fallback ??= match;
      }
    }
  }
  return fallback;
}
