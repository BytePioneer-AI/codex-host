/**
 * Pure derivation of per-member live progress and streaming reply state from
 * SessionEventSource entries, plus compact work-duration formatting.
 */
import { GROUP_NO_REPLY_MARKER, isGroupNoReply } from "@codexhost/shared-contracts";
import type { SessionEventLikeEntry } from "@deepseek-ai/dsh-api-session-controller/client";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import type { GroupPendingInteractionKind } from "./derive.ts";

export type GroupLiveToolCategory =
  "read" | "read-image" | "search" | "edit" | "command" | "web" | "subagent" | "plan" | "other";

export type GroupMemberLivePhase = "starting" | "thinking" | "tool" | "streaming" | "needs-you";

export interface GroupMemberLiveActivity {
  readonly phase: GroupMemberLivePhase;
  readonly startedAtMs: number;
  readonly toolCategory?: GroupLiveToolCategory | undefined;
  readonly toolName?: string | undefined;
  readonly toolTarget?: string | undefined;
  readonly reasoningHeadline?: string | undefined;
  readonly streamingText?: string | undefined;
  readonly pendingKind?: GroupPendingInteractionKind | undefined;
  readonly turnClosed: boolean;
}

interface ActiveToolRecord {
  readonly callId: string;
  name: string;
  argsParts: string[];
  argsTotalLength: number;
  attemptId?: string | undefined;
  streamingOnly: boolean;
  cachedTargetName: string;
  cachedTargetLength: number;
  cachedTargetValue: string | undefined;
}

export interface ClosedTurnStreamingSnapshot {
  readonly turnKey: string;
  readonly startedAtMs?: number;
  readonly streamingText: string;
}

export interface TrackedLatestTurnInfo {
  readonly turnKey: string;
  readonly turnStartSeq: number;
  readonly closed: boolean;
  readonly startedAtMs?: number | undefined;
}

export type LiveTrackerApplyKind = "lifecycle" | "delta" | "noop";

const TARGET_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const MAX_BASENAME_CHARS = 40;
const MAX_DETAIL_CHARS = 36;
const MAX_REASONING_HEADLINE_CHARS = 48;

function truncateGraphemes(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/gu, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  const graphemes: string[] = [];
  for (const { segment } of TARGET_SEGMENTER.segment(normalized)) {
    if (graphemes.length === maxChars) {
      return `${graphemes
        .slice(0, maxChars - 1)
        .join("")
        .trimEnd()}…`;
    }
    graphemes.push(segment);
  }
  return normalized;
}

/** Classify a tool name into the Group Chat live progress vocabulary. */
export function classifyLiveTool(name: string): GroupLiveToolCategory {
  if (name === "read") return "read";
  if (name === "read_image") return "read-image";
  if (name === "grep" || name === "glob" || name.endsWith("_inspect")) return "search";
  if (name === "write" || name === "edit" || name === "apply_patch") return "edit";
  if (
    name === "bash" ||
    name === "pwsh" ||
    name === "exec_command" ||
    name === "write_stdin" ||
    name.startsWith("terminal_")
  ) {
    return "command";
  }
  if (name === "web_search" || name === "web_fetch") return "web";
  if (name === "subagent" || name.startsWith("subagent_")) return "subagent";
  if (name === "todo_write" || name.endsWith("_goal")) return "plan";
  return "other";
}

function basenameOf(rawPath: string): string | undefined {
  const trimmed = rawPath.trim().replace(/[\\/]+$/u, "");
  if (!trimmed) return undefined;
  const parts = trimmed.split(/[\\/]/u).filter((part) => part.length > 0);
  const last = parts.at(-1);
  if (!last) return undefined;
  return truncateGraphemes(last, MAX_BASENAME_CHARS);
}

function unescapeJsonStringFragment(fragment: string): string {
  return fragment.replace(/\\(["\\/bfnrt])/gu, (_match, esc: string) => {
    switch (esc) {
      case "n":
        return "\n";
      case "r":
        return "\r";
      case "t":
        return "\t";
      case "b":
        return "\b";
      case "f":
        return "\f";
      default:
        return esc;
    }
  });
}

function parseArgsObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Partial JSON while streaming tool-call-delta; handled by string field fallback.
  }
  return null;
}

function extractPartialStringField(
  raw: string,
  key: string,
  requireClosingQuote: boolean,
): string | undefined {
  const pattern = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)(")?`, "u");
  const match = pattern.exec(raw);
  if (!match) return undefined;
  if (requireClosingQuote && match[2] !== '"') return undefined;
  const value = unescapeJsonStringFragment(match[1] ?? "").trim();
  return value.length > 0 ? value : undefined;
}

function readStringArg(
  parsed: Record<string, unknown> | null,
  raw: string,
  keys: readonly string[],
  requireClosingQuote: boolean,
): string | undefined {
  if (parsed !== null) {
    for (const key of keys) {
      const value = parsed[key];
      if (typeof value === "string" && value.trim().length > 0) return value.trim();
      if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
        const joined = value
          .map((item) => item.trim())
          .filter(Boolean)
          .join(", ");
        if (joined.length > 0) return joined;
      }
    }
    return undefined;
  }
  for (const key of keys) {
    const partial = extractPartialStringField(raw, key, requireClosingQuote);
    if (partial !== undefined) return partial;
  }
  return undefined;
}

function extractApplyPatchPath(
  parsed: Record<string, unknown> | null,
  raw: string,
): string | undefined {
  const patchText = readStringArg(parsed, raw, ["patch", "input"], false);
  if (patchText === undefined) return undefined;
  const match = /\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+([^\r\n]+)/u.exec(patchText);
  return match?.[1]?.trim() || undefined;
}

function extractToolTarget(
  category: GroupLiveToolCategory,
  toolName: string,
  argsRaw: string,
): string | undefined {
  if (!argsRaw.trim()) return undefined;
  const parsed = parseArgsObject(argsRaw);
  switch (category) {
    case "read": {
      const filePath = readStringArg(parsed, argsRaw, ["file_path", "path", "target"], true);
      return filePath === undefined ? undefined : basenameOf(filePath);
    }
    case "edit": {
      const filePath =
        readStringArg(parsed, argsRaw, ["file_path", "path", "target"], true) ??
        (toolName === "apply_patch" ? extractApplyPatchPath(parsed, argsRaw) : undefined);
      return filePath === undefined ? undefined : basenameOf(filePath);
    }
    case "search": {
      const query = readStringArg(
        parsed,
        argsRaw,
        ["pattern", "query", "queries", "path", "target"],
        false,
      );
      return query === undefined ? undefined : truncateGraphemes(query, MAX_DETAIL_CHARS);
    }
    case "command": {
      const cmd = readStringArg(parsed, argsRaw, ["command", "cmd"], false);
      if (cmd === undefined) return undefined;
      const firstLine =
        cmd
          .split(/\r?\n/u)
          .map((line) => line.trim())
          .find((line) => line.length > 0) ?? cmd;
      return truncateGraphemes(firstLine, MAX_DETAIL_CHARS);
    }
    default:
      return undefined;
  }
}

function cleanHeadlineText(raw: string): string | undefined {
  const cleaned = raw
    .replaceAll("**", "")
    .replaceAll("__", "")
    .replace(/^[\s#*>-]+/u, "")
    .replace(/[*`]+$/u, "")
    .replace(/\s+/gu, " ")
    .trim();
  if (!cleaned) return undefined;
  return truncateGraphemes(cleaned, MAX_REASONING_HEADLINE_CHARS);
}

/** Extract the latest concise reasoning headline line (with markdown emphasis stripped). */
export function extractReasoningHeadline(reasoningText: string): string | undefined {
  if (!reasoningText.trim()) return undefined;
  const lines = reasoningText.split(/\r?\n/u);
  // Prefer the latest explicit markdown bold or heading title line (e.g. `**核对路由边界**`).
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim() ?? "";
    if (!line) continue;
    const boldMatch = /^\*\*([^*\n]+)\*\*$/u.exec(line);
    if (boldMatch?.[1]) {
      const cleaned = cleanHeadlineText(boldMatch[1]);
      if (cleaned !== undefined) return cleaned;
    }
    const headingMatch = /^#{1,3}\s+(.+)$/u.exec(line);
    if (headingMatch?.[1]) {
      const cleaned = cleanHeadlineText(headingMatch[1]);
      if (cleaned !== undefined) return cleaned;
    }
  }
  const paragraphs = reasoningText.split(/\r?\n[\t ]*\r?\n/u);
  for (let i = paragraphs.length - 1; i >= 0; i--) {
    const firstLine = paragraphs[i]
      ?.split(/\r?\n/u)
      .map((line) => line.trim())
      .find((line) => line.length > 0);
    if (!firstLine) continue;
    const cleaned = cleanHeadlineText(firstLine);
    if (cleaned !== undefined) return cleaned;
  }
  return undefined;
}

const NO_REPLY_FENCE_OPEN_PATTERN = /^(`{3,}|~{3,})([^\n]*)$/u;
const NO_REPLY_LEADING_WRAPPERS_PATTERN = /^[`*_"'\s]+/u;
const NO_REPLY_TRAILING_PUNCT_AND_WRAPPERS_PATTERN = /^[.。!！`*_"'\s]*$/u;
const NO_REPLY_TRAILING_PUNCT_ONLY_PATTERN = /^[.。!！\s]*$/u;

function isAllSameChar(value: string, ch: string): boolean {
  if (value.length === 0) return false;
  for (let i = 0; i < value.length; i += 1) {
    if (value[i] !== ch) return false;
  }
  return true;
}

function isNoReplyLineOrPrefix(line: string): boolean {
  if (isGroupNoReply(line)) return true;
  const trimmed = line.trim();
  if (!trimmed) return false;

  const leadingMatch = NO_REPLY_LEADING_WRAPPERS_PATTERN.exec(trimmed);
  const openingWrappers = leadingMatch?.[0] ?? "";
  const rest = trimmed.slice(openingWrappers.length);
  if (rest.length === 0) {
    return true;
  }

  if (GROUP_NO_REPLY_MARKER.startsWith(rest)) {
    return true;
  }

  if (rest.startsWith(GROUP_NO_REPLY_MARKER)) {
    const after = rest.slice(GROUP_NO_REPLY_MARKER.length);
    if (openingWrappers.length > 0) {
      if (NO_REPLY_TRAILING_PUNCT_AND_WRAPPERS_PATTERN.test(after)) return true;
    } else if (NO_REPLY_TRAILING_PUNCT_ONLY_PATTERN.test(after)) {
      return true;
    }
    const separatorPattern = openingWrappers.length > 0 ? /^[.。!！`*_"'\s]*/u : /^[.。!！\s]*/u;
    const nextMatch = separatorPattern.exec(after);
    const nextStart = nextMatch?.[0].length ?? 0;
    const remainder = after.slice(nextStart);
    if (remainder.length > 0) {
      const hasSeparator = nextStart > 0 || remainder.startsWith("[");
      if (hasSeparator && isNoReplyLineOrPrefix(remainder)) {
        return true;
      }
    }
  }

  return false;
}

/**
 * True when live streaming text consists solely of one or more `[[NO_REPLY]]` segments
 * (including trailing blank lines or an in-progress streaming prefix on the final line).
 */
export function isHiddenNoReplyPreview(text: string): boolean {
  if (isGroupNoReply(text)) return true;
  if (!text.trim()) return false;

  const lines = text.split(/\r?\n/u);
  let lastNonBlankIdx = -1;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i]!.trim().length > 0) {
      lastNonBlankIdx = i;
      break;
    }
  }
  if (lastNonBlankIdx < 0) return false;

  let openFence: { char: string; length: number; hasContent: boolean } | null = null;
  for (let i = 0; i <= lastNonBlankIdx; i += 1) {
    const line = lines[i]!.trim();
    if (!line) continue;
    const isLastNonBlank = i === lastNonBlankIdx;

    if (openFence !== null) {
      if (line.length >= openFence.length && isAllSameChar(line, openFence.char)) {
        if (!openFence.hasContent) return false;
        if (isLastNonBlank) return true;
        openFence = null;
        continue;
      }
      if (isLastNonBlank) {
        if (
          openFence.hasContent &&
          line.length < openFence.length &&
          isAllSameChar(line, openFence.char)
        ) {
          return true;
        }
        return isNoReplyLineOrPrefix(line);
      }
      if (!isGroupNoReply(line)) return false;
      openFence.hasContent = true;
      continue;
    }

    const fenceMatch = NO_REPLY_FENCE_OPEN_PATTERN.exec(line);
    const fenceRun = fenceMatch?.[1];
    const fenceRest = fenceMatch?.[2] ?? "";
    const isFenceOpener =
      fenceRun !== undefined && (fenceRun[0] === "~" || !fenceRest.includes("`"));
    if (isFenceOpener) {
      openFence = { char: fenceRun[0]!, length: fenceRun.length, hasContent: false };
      if (isLastNonBlank) return true;
      continue;
    }

    if (isLastNonBlank) {
      return isNoReplyLineOrPrefix(line);
    }
    if (!isGroupNoReply(line)) return false;
  }

  return false;
}

function compactParts(parts: string[]): string {
  if (parts.length === 0) return "";
  if (parts.length === 1) return parts[0]!;
  const joined = parts.join("");
  parts.length = 1;
  parts[0] = joined;
  return joined;
}

function joinOrderedChunkMap(map: Map<number, string[]>): string {
  if (map.size === 0) return "";
  if (map.size === 1) {
    const first = map.values().next().value;
    return first === undefined ? "" : compactParts(first);
  }
  const indices = [...map.keys()].sort((a, b) => a - b);
  return indices.map((index) => compactParts(map.get(index) ?? [])).join("");
}

/**
 * Incremental tracker for the latest Turn in a SessionEventSource window.
 * Consumes `SessionEventWindow.change` deltas in O(1) per chunk without forcing
 * `MutableSessionEventSource` rope materialization or full-turn rescans.
 */
export class LiveActivityTracker {
  private latestTurn: TrackedLatestTurnInfo | null = null;
  private closedTurnStreaming: ClosedTurnStreamingSnapshot | null = null;
  private closedTurnSuppressedTurnKey: string | null = null;
  private lastDurableSeqInTurn = -1;
  private readonly completedCallIds = new Set<string>();
  private readonly activeTools = new Map<string, ActiveToolRecord>();
  private readonly streamTextByIndex = new Map<number, string[]>();
  private readonly nonBlankStreamTextIndices = new Set<number>();
  private readonly streamReasoningByIndex = new Map<number, string[]>();
  private currentAttemptId: string | undefined;
  private settledText: string | undefined;
  private settledReasoning: string | undefined;
  private hasThinkingSignal = false;
  private cachedReasoningText: string | undefined;
  private cachedReasoningHeadline: string | undefined;

  getLatestTurn(): TrackedLatestTurnInfo | null {
    return this.latestTurn;
  }

  getClosedTurnStreamingSnapshot(): ClosedTurnStreamingSnapshot | null {
    return this.closedTurnStreaming;
  }

  wasClosedTurnPreviewSuppressed(turnKey: string): boolean {
    return this.closedTurnSuppressedTurnKey === turnKey;
  }

  isOpenTurnPreviewSuppressed(): boolean {
    if (this.latestTurn === null || this.latestTurn.closed || this.activeTools.size > 0) {
      return false;
    }
    const rawText = this.rawStreamingText();
    return rawText !== undefined && isHiddenNoReplyPreview(rawText);
  }

  reset(): void {
    this.latestTurn = null;
    this.closedTurnStreaming = null;
    this.closedTurnSuppressedTurnKey = null;
    this.lastDurableSeqInTurn = -1;
    this.resetOpenTurnState();
  }

  private resetOpenTurnState(): void {
    this.completedCallIds.clear();
    this.activeTools.clear();
    this.clearStreamText();
    this.streamReasoningByIndex.clear();
    this.currentAttemptId = undefined;
    this.settledText = undefined;
    this.settledReasoning = undefined;
    this.hasThinkingSignal = false;
    this.cachedReasoningText = undefined;
    this.cachedReasoningHeadline = undefined;
  }

  private clearStreamText(): void {
    this.streamTextByIndex.clear();
    this.nonBlankStreamTextIndices.clear();
  }

  private clearStepText(): void {
    this.settledText = undefined;
    this.clearStreamText();
  }

  private rawStreamingText(): string | undefined {
    if (this.nonBlankStreamTextIndices.size > 0) {
      return joinOrderedChunkMap(this.streamTextByIndex);
    }
    if (this.settledText !== undefined && this.settledText.trim().length > 0) {
      return this.settledText;
    }
    return undefined;
  }

  private resolveStreamingText(): string | undefined {
    const text = this.rawStreamingText();
    return text !== undefined && !isHiddenNoReplyPreview(text) ? text : undefined;
  }

  private closeLatestTurn(): void {
    const turn = this.latestTurn;
    if (turn === null) return;
    const rawText = this.activeTools.size === 0 ? this.rawStreamingText() : undefined;
    const suppressed = rawText !== undefined && isHiddenNoReplyPreview(rawText);
    const streamingText = suppressed ? undefined : rawText;
    this.closedTurnSuppressedTurnKey = suppressed ? turn.turnKey : null;
    this.closedTurnStreaming =
      streamingText !== undefined
        ? {
            turnKey: turn.turnKey,
            ...(turn.startedAtMs !== undefined ? { startedAtMs: turn.startedAtMs } : {}),
            streamingText,
          }
        : null;
    this.latestTurn = { ...turn, closed: true };
    this.resetOpenTurnState();
  }

  private upsertActiveTool(
    callId: string,
    patch: {
      readonly name?: string | undefined;
      readonly argsRaw?: string | undefined;
      readonly argsDelta?: string | undefined;
      readonly attemptId?: string | undefined;
      readonly streamingOnly: boolean;
    },
  ): { readonly structural: boolean } {
    if (this.completedCallIds.has(callId)) return { structural: false };
    const existing = this.activeTools.get(callId);
    if (existing !== undefined) {
      let structural = false;
      if (patch.name && patch.name !== existing.name) {
        existing.name = patch.name;
        structural = true;
      }
      if (patch.argsRaw !== undefined) {
        existing.argsParts = patch.argsRaw.length > 0 ? [patch.argsRaw] : [];
        existing.argsTotalLength = patch.argsRaw.length;
      } else if (patch.argsDelta) {
        existing.argsParts.push(patch.argsDelta);
        existing.argsTotalLength += patch.argsDelta.length;
      }
      if (!patch.streamingOnly) existing.streamingOnly = false;
      if (patch.attemptId !== undefined) existing.attemptId = patch.attemptId;
      // Refresh recency order so the latest active tool is always last.
      this.activeTools.delete(callId);
      this.activeTools.set(callId, existing);
      return { structural };
    }
    const initialArgs = patch.argsRaw ?? patch.argsDelta ?? "";
    this.activeTools.set(callId, {
      callId,
      name: patch.name ?? "",
      argsParts: initialArgs.length > 0 ? [initialArgs] : [],
      argsTotalLength: initialArgs.length,
      attemptId: patch.attemptId,
      streamingOnly: patch.streamingOnly,
      cachedTargetName: "",
      cachedTargetLength: -1,
      cachedTargetValue: undefined,
    });
    return { structural: true };
  }

  resetFromEntries(entries: readonly SessionEventLikeEntry[]): void {
    this.reset();
    let turnStartIndex = -1;
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      if (entry?.type === "event" && entry.event.type === "turn/start") {
        turnStartIndex = i;
        const startedAtMs =
          typeof entry.event.time === "number" &&
          Number.isFinite(entry.event.time) &&
          entry.event.time > 0
            ? entry.event.time
            : undefined;
        this.latestTurn = {
          turnKey: `${String(entry.event.seq)}:${String(entry.event.data.turn)}`,
          turnStartSeq: entry.event.seq,
          closed: false,
          ...(startedAtMs !== undefined ? { startedAtMs } : {}),
        };
        this.lastDurableSeqInTurn = entry.event.seq;
        break;
      }
    }
    if (turnStartIndex < 0) return;

    for (let i = turnStartIndex + 1; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry) continue;
      if (entry.type === "event" && entry.event.type === "turn/end") {
        this.closeLatestTurn();
        return;
      }
      this.applyOpenTurnEntry(entry);
    }
  }

  applyEntry(entry: SessionEventLikeEntry): LiveTrackerApplyKind {
    if (entry.type === "event") {
      if (entry.event.type === "turn/start") {
        this.closedTurnStreaming = null;
        this.closedTurnSuppressedTurnKey = null;
        this.resetOpenTurnState();
        const startedAtMs =
          typeof entry.event.time === "number" &&
          Number.isFinite(entry.event.time) &&
          entry.event.time > 0
            ? entry.event.time
            : undefined;
        this.latestTurn = {
          turnKey: `${String(entry.event.seq)}:${String(entry.event.data.turn)}`,
          turnStartSeq: entry.event.seq,
          closed: false,
          ...(startedAtMs !== undefined ? { startedAtMs } : {}),
        };
        this.lastDurableSeqInTurn = entry.event.seq;
        return "lifecycle";
      }
      if (this.latestTurn === null || this.latestTurn.closed) {
        return "noop";
      }
      if (entry.event.type === "turn/end") {
        this.closeLatestTurn();
        return "lifecycle";
      }
      return this.applyOpenTurnEntry(entry);
    }

    if (this.latestTurn === null || this.latestTurn.closed) {
      return "noop";
    }
    return this.applyOpenTurnEntry(entry);
  }

  settleAssistant(
    attemptId: string,
    entry?: SessionEventLikeEntry,
  ): LiveTrackerApplyKind | "rehydrate" {
    if (this.latestTurn === null) {
      return entry !== undefined ? "rehydrate" : "noop";
    }
    if (this.latestTurn.closed) {
      return entry !== undefined && entry.event.seq >= this.latestTurn.turnStartSeq
        ? "rehydrate"
        : "noop";
    }
    if (entry !== undefined && entry.event.seq < this.latestTurn.turnStartSeq) {
      return "noop";
    }
    if (
      entry === undefined ||
      entry.type !== "event" ||
      entry.event.type !== "assistant/message" ||
      entry.event.seq < this.lastDurableSeqInTurn
    ) {
      // Abandonment or out-of-order settlement is rare; rehydrate from entries for exactness.
      return "rehydrate";
    }
    for (const [id, tool] of this.activeTools) {
      if (tool.streamingOnly && tool.attemptId === attemptId) {
        this.activeTools.delete(id);
      }
    }
    return this.applyOpenTurnEntry(entry);
  }

  private applyOpenTurnEntry(entry: SessionEventLikeEntry): LiveTrackerApplyKind {
    if (entry.type === "transient") {
      const { attemptId, chunk } = entry.event.data;
      const attemptKey = String(attemptId);
      const switchedAttempt = this.currentAttemptId !== attemptKey;
      if (switchedAttempt) {
        this.currentAttemptId = attemptKey;
        this.clearStreamText();
        this.streamReasoningByIndex.clear();
        // Drop undispatched streaming-only tool calls from a superseded attempt.
        for (const [id, tool] of this.activeTools) {
          if (tool.streamingOnly && tool.attemptId !== attemptKey) {
            this.activeTools.delete(id);
          }
        }
      }
      const hadThinking = this.hasThinkingSignal;
      this.hasThinkingSignal = true;
      switch (chunk.type) {
        case "text-delta": {
          const hadStreamingText =
            this.activeTools.size === 0 &&
            (this.nonBlankStreamTextIndices.size > 0 ||
              (this.settledText !== undefined && this.settledText.trim().length > 0));
          let parts = this.streamTextByIndex.get(chunk.index);
          if (parts === undefined) {
            parts = [];
            this.streamTextByIndex.set(chunk.index, parts);
          }
          if (chunk.text.length > 0) parts.push(chunk.text);
          const chunkHasContent = chunk.text.trim().length > 0;
          if (chunkHasContent) {
            this.nonBlankStreamTextIndices.add(chunk.index);
          }
          const nowStreamingText =
            this.activeTools.size === 0 && (hadStreamingText || chunkHasContent);
          return switchedAttempt || !hadThinking || (!hadStreamingText && nowStreamingText)
            ? "lifecycle"
            : "delta";
        }
        case "reasoning-delta": {
          let parts = this.streamReasoningByIndex.get(chunk.index);
          if (parts === undefined) {
            parts = [];
            this.streamReasoningByIndex.set(chunk.index, parts);
          }
          if (chunk.text.length > 0) parts.push(chunk.text);
          return switchedAttempt || !hadThinking ? "lifecycle" : "delta";
        }
        case "tool-call-delta": {
          const callId = String(chunk.id) || `${attemptKey}:${String(chunk.index)}`;
          this.clearStepText();
          const { structural } = this.upsertActiveTool(callId, {
            name: chunk.name,
            argsDelta: chunk.argumentsDelta,
            attemptId: attemptKey,
            streamingOnly: true,
          });
          return switchedAttempt || structural ? "lifecycle" : "delta";
        }
        case "block-end": {
          if (chunk.block.type === "text") {
            this.streamTextByIndex.set(chunk.index, [chunk.block.text]);
            if (chunk.block.text.trim().length > 0) {
              this.nonBlankStreamTextIndices.add(chunk.index);
            } else {
              this.nonBlankStreamTextIndices.delete(chunk.index);
            }
          } else if (chunk.block.type === "reasoning") {
            this.streamReasoningByIndex.set(chunk.index, [chunk.block.text]);
          } else if (chunk.block.type === "tool-call") {
            this.clearStepText();
            this.upsertActiveTool(String(chunk.block.id), {
              name: chunk.block.name,
              argsRaw: chunk.block.arguments,
              attemptId: attemptKey,
              streamingOnly: true,
            });
          }
          return "lifecycle";
        }
        default:
          return switchedAttempt || !hadThinking ? "lifecycle" : "noop";
      }
    }

    const event = entry.event;
    if (event.seq > this.lastDurableSeqInTurn) {
      this.lastDurableSeqInTurn = event.seq;
    }
    switch (event.type) {
      case "step/start": {
        this.hasThinkingSignal = true;
        this.currentAttemptId = undefined;
        this.clearStreamText();
        this.streamReasoningByIndex.clear();
        this.settledReasoning = undefined;
        return "lifecycle";
      }
      case "assistant/message": {
        this.hasThinkingSignal = true;
        this.currentAttemptId = undefined;
        this.clearStreamText();
        this.streamReasoningByIndex.clear();
        const textParts: string[] = [];
        const reasoningParts: string[] = [];
        let hasToolCalls = false;
        for (const block of event.data.message.content) {
          if (block.type === "text") {
            textParts.push(block.text);
          } else if (block.type === "reasoning") {
            reasoningParts.push(block.text);
          } else if (block.type === "tool-call") {
            hasToolCalls = true;
            this.upsertActiveTool(String(block.id), {
              name: block.name,
              argsRaw: block.arguments,
              streamingOnly: false,
            });
          }
        }
        const reasoningJoined = reasoningParts.join("\n");
        if (reasoningJoined.trim().length > 0) {
          this.settledReasoning = reasoningJoined;
        }
        if (hasToolCalls) {
          this.settledText = undefined;
        } else {
          const textJoined = textParts.join("");
          if (textJoined.trim().length > 0) {
            this.settledText = textJoined;
          }
        }
        return "lifecycle";
      }
      case "tool/call": {
        this.hasThinkingSignal = true;
        this.clearStepText();
        this.upsertActiveTool(String(event.data.callId), {
          name: event.data.name,
          argsRaw: event.data.arguments,
          streamingOnly: false,
        });
        return "lifecycle";
      }
      case "tool/result": {
        this.hasThinkingSignal = true;
        const callId = String(event.data.message.toolCallId);
        this.completedCallIds.add(callId);
        this.activeTools.delete(callId);
        this.clearStepText();
        this.settledReasoning = undefined;
        this.streamReasoningByIndex.clear();
        return "lifecycle";
      }
      default:
        return "noop";
    }
  }

  derive(
    pendingKind: GroupPendingInteractionKind | undefined,
    fallbackStartedAtMs: number,
  ): GroupMemberLiveActivity | null {
    const turn = this.latestTurn;
    const startedAtMs = turn?.startedAtMs ?? fallbackStartedAtMs;

    if (turn === null) {
      if (pendingKind !== undefined) {
        return {
          phase: "needs-you",
          pendingKind,
          startedAtMs: fallbackStartedAtMs,
          turnClosed: false,
        };
      }
      return {
        phase: "starting",
        startedAtMs: fallbackStartedAtMs,
        turnClosed: false,
      };
    }

    if (pendingKind !== undefined) {
      return {
        phase: "needs-you",
        pendingKind,
        startedAtMs: turn.closed ? fallbackStartedAtMs : startedAtMs,
        turnClosed: turn.closed,
      };
    }

    if (turn.closed) {
      return null;
    }

    // Priority 1 (after needs-you): active tool calls always fall back to 1-line tool progress.
    if (this.activeTools.size > 0) {
      let latestTool: ActiveToolRecord | undefined;
      for (const tool of this.activeTools.values()) latestTool = tool;
      if (latestTool !== undefined) {
        const toolName = latestTool.name.trim();
        const toolCategory = toolName ? classifyLiveTool(toolName) : "other";
        let toolTarget: string | undefined;
        if (
          latestTool.cachedTargetName === toolName &&
          latestTool.cachedTargetLength === latestTool.argsTotalLength
        ) {
          toolTarget = latestTool.cachedTargetValue;
        } else {
          const argsRaw = compactParts(latestTool.argsParts);
          toolTarget = extractToolTarget(toolCategory, toolName, argsRaw);
          latestTool.cachedTargetName = toolName;
          latestTool.cachedTargetLength = latestTool.argsTotalLength;
          latestTool.cachedTargetValue = toolTarget;
        }
        return {
          phase: "tool",
          startedAtMs,
          toolCategory,
          ...(toolName ? { toolName } : {}),
          ...(toolTarget !== undefined ? { toolTarget } : {}),
          turnClosed: false,
        };
      }
    }

    // Priority 2: streaming or settled assistant reply text when no tool calls are in flight.
    const effectiveText = this.resolveStreamingText();
    if (effectiveText !== undefined) {
      return {
        phase: "streaming",
        startedAtMs,
        streamingText: effectiveText,
        turnClosed: false,
      };
    }

    // Priority 3: thinking / post-tool reasoning.
    const liveReasoning = joinOrderedChunkMap(this.streamReasoningByIndex);
    const effectiveReasoning =
      liveReasoning.trim().length > 0 ? liveReasoning : this.settledReasoning;
    let reasoningHeadline: string | undefined;
    if (effectiveReasoning === undefined) {
      reasoningHeadline = undefined;
    } else if (effectiveReasoning === this.cachedReasoningText) {
      reasoningHeadline = this.cachedReasoningHeadline;
    } else {
      reasoningHeadline = extractReasoningHeadline(effectiveReasoning);
      this.cachedReasoningText = effectiveReasoning;
      this.cachedReasoningHeadline = reasoningHeadline;
    }
    if (this.hasThinkingSignal || reasoningHeadline !== undefined) {
      return {
        phase: "thinking",
        startedAtMs,
        ...(reasoningHeadline !== undefined ? { reasoningHeadline } : {}),
        turnClosed: false,
      };
    }

    return {
      phase: "starting",
      startedAtMs,
      turnClosed: false,
    };
  }
}

/**
 * Scan `SessionEventLikeEntry[]` for the latest open Turn (`turn/start` without a subsequent
 * `turn/end`) and derive the member's live progress or streaming reply state.
 *
 * Returns `null` when the latest Turn in `entries` is already closed (`turn/end` observed) and
 * there is no `pendingKind` override.
 */
export function deriveLiveActivityFromEvents(
  entries: readonly SessionEventLikeEntry[],
  pendingKind: GroupPendingInteractionKind | undefined,
  fallbackStartedAtMs: number,
): GroupMemberLiveActivity | null {
  const tracker = new LiveActivityTracker();
  tracker.resetFromEntries(entries);
  return tracker.derive(pendingKind, fallbackStartedAtMs);
}

/** Semantic equality check used by the live observer to avoid redundant React notifications. */
export function isSameLiveActivity(
  a: GroupMemberLiveActivity | undefined,
  b: GroupMemberLiveActivity | undefined,
): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  return (
    a.phase === b.phase &&
    a.startedAtMs === b.startedAtMs &&
    a.toolCategory === b.toolCategory &&
    a.toolName === b.toolName &&
    a.toolTarget === b.toolTarget &&
    a.reasoningHeadline === b.reasoningHeadline &&
    a.streamingText === b.streamingText &&
    a.pendingKind === b.pendingKind &&
    a.turnClosed === b.turnClosed
  );
}

/** Format a work duration in ms into a compact, readable label (`<1s`, `18s`, `1m 12s`, `1h 5m`). */
export function formatWorkDuration(durationMs: number, _locale?: string): string {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return "<1s";
  if (durationMs < 1_000) return "<1s";
  const totalSeconds = Math.floor(durationMs / 1_000);
  if (totalSeconds < 60) return `${String(totalSeconds)}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 60) {
    return seconds === 0
      ? `${String(totalMinutes)}m`
      : `${String(totalMinutes)}m ${String(seconds)}s`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes === 0 ? `${String(hours)}h` : `${String(hours)}h ${String(minutes)}m`;
}

/** Resolve the localized 1-line status phrase for a non-streaming live activity. */
export function formatLiveActivityPhrase(
  activity: GroupMemberLiveActivity,
  t: TranslateNS<"codexhostGroups">,
): string {
  if (activity.phase === "needs-you") {
    const kind = activity.pendingKind ?? "approval";
    return t(`live.needsYou.${kind}`);
  }
  if (activity.phase === "streaming") {
    return t("live.replying");
  }
  if (activity.phase === "tool") {
    switch (activity.toolCategory) {
      case "read":
        return activity.toolTarget
          ? t("live.tool.readTarget", { target: activity.toolTarget })
          : t("live.tool.read");
      case "read-image":
        return t("live.tool.readImage");
      case "search":
        return activity.toolTarget
          ? t("live.tool.searchTarget", { target: activity.toolTarget })
          : t("live.tool.search");
      case "edit":
        return activity.toolTarget
          ? t("live.tool.editTarget", { target: activity.toolTarget })
          : t("live.tool.edit");
      case "command":
        return activity.toolTarget
          ? t("live.tool.commandTarget", { target: activity.toolTarget })
          : t("live.tool.command");
      case "web":
        return t("live.tool.web");
      case "subagent":
        return t("live.tool.subagent");
      case "plan":
        return t("live.tool.plan");
      default:
        return activity.toolName
          ? t("live.tool.otherNamed", { name: activity.toolName })
          : t("live.tool.other");
    }
  }
  if (activity.phase === "thinking") {
    return activity.reasoningHeadline
      ? t("live.thinkingTopic", { topic: activity.reasoningHeadline })
      : t("live.thinking");
  }
  return t("live.thinking");
}
