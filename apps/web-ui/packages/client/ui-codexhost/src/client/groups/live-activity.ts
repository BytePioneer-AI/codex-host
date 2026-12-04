/**
 * Pure derivation of per-member live progress and streaming reply state from
 * SessionEventSource entries, plus compact work-duration formatting.
 */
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
  argsRaw: string;
  attemptId?: string | undefined;
  streamingOnly: boolean;
}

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

function joinOrderedIndexMap(map: ReadonlyMap<number, string>): string {
  if (map.size === 0) return "";
  const indices = [...map.keys()].sort((a, b) => a - b);
  return indices.map((index) => map.get(index) ?? "").join("");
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
  let turnStartIndex = -1;
  let turnStartTime: number | undefined;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry?.type === "event" && entry.event.type === "turn/start") {
      turnStartIndex = i;
      if (
        typeof entry.event.time === "number" &&
        Number.isFinite(entry.event.time) &&
        entry.event.time > 0
      ) {
        turnStartTime = entry.event.time;
      }
      break;
    }
  }

  const startedAtMs = turnStartTime ?? fallbackStartedAtMs;

  if (turnStartIndex < 0) {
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

  let turnClosed = false;
  for (let i = turnStartIndex + 1; i < entries.length; i++) {
    const entry = entries[i];
    if (entry?.type === "event" && entry.event.type === "turn/end") {
      turnClosed = true;
      break;
    }
  }

  if (pendingKind !== undefined) {
    return {
      phase: "needs-you",
      pendingKind,
      startedAtMs: turnClosed ? fallbackStartedAtMs : startedAtMs,
      turnClosed,
    };
  }

  if (turnClosed) {
    return null;
  }

  const completedCallIds = new Set<string>();
  const activeTools = new Map<string, ActiveToolRecord>();
  const streamTextByIndex = new Map<number, string>();
  const streamReasoningByIndex = new Map<number, string>();
  let currentAttemptId: string | undefined;
  let settledText: string | undefined;
  let settledReasoning: string | undefined;
  let hasThinkingSignal = false;

  const clearStepText = (): void => {
    settledText = undefined;
    streamTextByIndex.clear();
  };

  const upsertActiveTool = (
    callId: string,
    patch: {
      readonly name?: string | undefined;
      readonly argsRaw?: string | undefined;
      readonly argsDelta?: string | undefined;
      readonly attemptId?: string | undefined;
      readonly streamingOnly: boolean;
    },
  ): void => {
    if (completedCallIds.has(callId)) return;
    const existing = activeTools.get(callId);
    if (existing !== undefined) {
      if (patch.name) existing.name = patch.name;
      if (patch.argsRaw !== undefined) existing.argsRaw = patch.argsRaw;
      else if (patch.argsDelta) existing.argsRaw += patch.argsDelta;
      if (!patch.streamingOnly) existing.streamingOnly = false;
      if (patch.attemptId !== undefined) existing.attemptId = patch.attemptId;
      // Refresh recency order so the latest active tool is always last.
      activeTools.delete(callId);
      activeTools.set(callId, existing);
      return;
    }
    activeTools.set(callId, {
      callId,
      name: patch.name ?? "",
      argsRaw: patch.argsRaw ?? patch.argsDelta ?? "",
      attemptId: patch.attemptId,
      streamingOnly: patch.streamingOnly,
    });
  };

  for (let i = turnStartIndex + 1; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry) continue;

    if (entry.type === "transient") {
      const { attemptId, chunk } = entry.event.data;
      const attemptKey = String(attemptId);
      if (currentAttemptId !== attemptKey) {
        currentAttemptId = attemptKey;
        streamTextByIndex.clear();
        streamReasoningByIndex.clear();
        // Drop undispatched streaming-only tool calls from a superseded attempt.
        for (const [id, tool] of activeTools) {
          if (tool.streamingOnly && tool.attemptId !== attemptKey) {
            activeTools.delete(id);
          }
        }
      }
      hasThinkingSignal = true;
      switch (chunk.type) {
        case "text-delta": {
          const prev = streamTextByIndex.get(chunk.index) ?? "";
          streamTextByIndex.set(chunk.index, prev + chunk.text);
          break;
        }
        case "reasoning-delta": {
          const prev = streamReasoningByIndex.get(chunk.index) ?? "";
          streamReasoningByIndex.set(chunk.index, prev + chunk.text);
          break;
        }
        case "tool-call-delta": {
          const callId = String(chunk.id) || `${attemptKey}:${String(chunk.index)}`;
          clearStepText();
          upsertActiveTool(callId, {
            name: chunk.name,
            argsDelta: chunk.argumentsDelta,
            attemptId: attemptKey,
            streamingOnly: true,
          });
          break;
        }
        case "block-end": {
          if (chunk.block.type === "text") {
            streamTextByIndex.set(chunk.index, chunk.block.text);
          } else if (chunk.block.type === "reasoning") {
            streamReasoningByIndex.set(chunk.index, chunk.block.text);
          } else if (chunk.block.type === "tool-call") {
            clearStepText();
            upsertActiveTool(String(chunk.block.id), {
              name: chunk.block.name,
              argsRaw: chunk.block.arguments,
              attemptId: attemptKey,
              streamingOnly: true,
            });
          }
          break;
        }
        default:
          break;
      }
      continue;
    }

    const event = entry.event;
    switch (event.type) {
      case "step/start": {
        hasThinkingSignal = true;
        currentAttemptId = undefined;
        streamTextByIndex.clear();
        streamReasoningByIndex.clear();
        settledReasoning = undefined;
        break;
      }
      case "assistant/message": {
        hasThinkingSignal = true;
        currentAttemptId = undefined;
        streamTextByIndex.clear();
        streamReasoningByIndex.clear();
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
            upsertActiveTool(String(block.id), {
              name: block.name,
              argsRaw: block.arguments,
              streamingOnly: false,
            });
          }
        }
        const reasoningJoined = reasoningParts.join("\n");
        if (reasoningJoined.trim().length > 0) {
          settledReasoning = reasoningJoined;
        }
        if (hasToolCalls) {
          settledText = undefined;
        } else {
          const textJoined = textParts.join("");
          if (textJoined.trim().length > 0) {
            settledText = textJoined;
          }
        }
        break;
      }
      case "tool/call": {
        hasThinkingSignal = true;
        clearStepText();
        upsertActiveTool(String(event.data.callId), {
          name: event.data.name,
          argsRaw: event.data.arguments,
          streamingOnly: false,
        });
        break;
      }
      case "tool/result": {
        hasThinkingSignal = true;
        const callId = String(event.data.message.toolCallId);
        completedCallIds.add(callId);
        activeTools.delete(callId);
        clearStepText();
        settledReasoning = undefined;
        streamReasoningByIndex.clear();
        break;
      }
      default:
        break;
    }
  }

  // Priority 1 (after needs-you): active tool calls always fall back to 1-line tool progress.
  if (activeTools.size > 0) {
    let latestTool: ActiveToolRecord | undefined;
    for (const tool of activeTools.values()) latestTool = tool;
    if (latestTool !== undefined) {
      const toolName = latestTool.name.trim();
      const toolCategory = toolName ? classifyLiveTool(toolName) : "other";
      const toolTarget = extractToolTarget(toolCategory, toolName, latestTool.argsRaw);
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
  const liveText = joinOrderedIndexMap(streamTextByIndex);
  const effectiveText = liveText.trim().length > 0 ? liveText : settledText;
  if (effectiveText !== undefined && effectiveText.trim().length > 0) {
    return {
      phase: "streaming",
      startedAtMs,
      streamingText: effectiveText,
      turnClosed: false,
    };
  }

  // Priority 3: thinking / post-tool reasoning.
  const liveReasoning = joinOrderedIndexMap(streamReasoningByIndex);
  const effectiveReasoning = liveReasoning.trim().length > 0 ? liveReasoning : settledReasoning;
  const reasoningHeadline =
    effectiveReasoning === undefined ? undefined : extractReasoningHeadline(effectiveReasoning);
  if (hasThinkingSignal || reasoningHeadline !== undefined) {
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
