/**
 * Pure state model, keyboard rules, quote-chip formatting, and compact session feed
 * extraction for the fullscreen Preview Floating Chat capsule.
 */
import type {
  PendingSubmission,
  SessionEventLikeEntry,
} from "@deepseek-ai/dsh-api-session-controller/client";

/** Cross-panel custom window event dispatched when a preview tab quotes code/text to ask. */
export const PREVIEW_QUOTE_ASK_EVENT = "codexhost:preview-quote-ask" as const;

/** Desktop breakpoint matching AppFrame's PHONE_BREAKPOINT (640px). */
export const DESKTOP_MIN_VIEWPORT_WIDTH = 640;

/** Maximum recent compact messages kept in the expanded drawer feed. */
export const MAX_RECENT_MESSAGES = 24;

/** Maximum attached quote chips allowed simultaneously in the lightweight composer. */
export const MAX_QUOTE_CHIPS = 8;

const MAX_SNIPPET_PREVIEW_CHARS = 72;
const MAX_ANNOTATION_PREVIEW_CHARS = 56;
const MAX_SUMMARY_CHARS = 120;

export interface PreviewQuoteAskDetail {
  readonly sessionId?: string | undefined;
  readonly text: string;
  readonly filePath?: string | undefined;
  readonly startLine?: number | undefined;
  readonly endLine?: number | undefined;
  readonly annotation?: string | undefined;
  readonly action?: "ask" | "insert" | undefined;
}

export interface PreviewQuoteChip {
  readonly id: string;
  readonly text: string;
  readonly filePath?: string | undefined;
  readonly startLine?: number | undefined;
  readonly endLine?: number | undefined;
  readonly annotation?: string | undefined;
  readonly annotationPreview?: string | undefined;
  readonly label: string;
  readonly fullLocation?: string | undefined;
  readonly preview: string;
}

export interface PreviewFloatingChatVisibilityInput {
  readonly rightbarShown: boolean;
  readonly rightbarFullscreen: boolean;
  readonly isPhone: boolean;
  readonly activeSessionId: string | undefined;
  readonly sessionRemoved?: boolean | undefined;
}

export type PreviewFloatingChatMode = "absent" | "hidden" | "collapsed" | "expanded";

export type PreviewFloatingChatStatus = "running" | "error" | "unread" | "idle";

export interface PreviewFloatingChatState {
  readonly hidden: boolean;
  readonly expanded: boolean;
  readonly quotes: readonly PreviewQuoteChip[];
}

export const INITIAL_PREVIEW_FLOATING_CHAT_STATE: PreviewFloatingChatState = Object.freeze({
  hidden: false,
  expanded: false,
  quotes: Object.freeze([]),
});

export interface KeyboardEventLike {
  readonly key?: string;
  readonly code?: string;
  readonly metaKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly altKey?: boolean;
  readonly shiftKey?: boolean;
  readonly defaultPrevented?: boolean;
  readonly isComposing?: boolean;
  readonly keyCode?: number;
}

export interface CompactChatMessage {
  readonly id: string;
  readonly role: "user" | "assistant" | "error";
  readonly text: string;
  readonly streaming?: boolean | undefined;
  readonly pending?: boolean | undefined;
  readonly queued?: boolean | undefined;
  readonly toolName?: string | undefined;
  readonly timestamp?: number | undefined;
}

export interface CompactSessionFeed {
  readonly messages: readonly CompactChatMessage[];
  readonly latestProgressSummary?: string | undefined;
  readonly activeToolName?: string | undefined;
  readonly hasError: boolean;
  readonly lastErrorMessage?: string | undefined;
}

/**
 * Determine whether the Preview Floating Chat is eligible to render.
 * Only active in desktop (non-phone) fullscreen right-sidebar mode with an active session.
 */
export function isPreviewFloatingChatEligible(input: PreviewFloatingChatVisibilityInput): boolean {
  return (
    input.rightbarShown &&
    input.rightbarFullscreen &&
    !input.isPhone &&
    typeof input.activeSessionId === "string" &&
    input.activeSessionId.length > 0 &&
    input.sessionRemoved !== true
  );
}

/** Resolve the concrete visual mode from eligibility and local UI state. */
export function resolvePreviewFloatingChatMode(
  input: PreviewFloatingChatVisibilityInput,
  state: Pick<PreviewFloatingChatState, "hidden" | "expanded">,
): PreviewFloatingChatMode {
  if (!isPreviewFloatingChatEligible(input)) return "absent";
  if (state.hidden) return "hidden";
  return state.expanded ? "expanded" : "collapsed";
}

/** Priority order for the capsule status dot: running > error > unread > idle. */
export function resolvePreviewFloatingChatStatus(params: {
  readonly running: boolean;
  readonly hasError: boolean;
  readonly unread: boolean;
}): PreviewFloatingChatStatus {
  if (params.running) return "running";
  if (params.hasError) return "error";
  if (params.unread) return "unread";
  return "idle";
}

/** Toggle capsule visibility (Mod+.): hiding also collapses the drawer; restoring returns to collapsed pill. */
export function toggleCapsuleHidden(state: PreviewFloatingChatState): PreviewFloatingChatState {
  if (state.hidden) {
    return {
      ...state,
      hidden: false,
      expanded: false,
    };
  }
  return {
    ...state,
    hidden: true,
    expanded: false,
  };
}

/** Format platform-specific Mod+. shortcut label for tooltips and accessible hints. */
export function formatModDotHint(isMac: boolean): string {
  return isMac ? "⌘." : "Ctrl+.";
}

/** Match Mod+. (`Cmd+.` on macOS, `Ctrl+.` on Windows/Linux) without Alt or Shift. */
export function isModDotShortcut(event: KeyboardEventLike, isMac?: boolean): boolean {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return false;
  if (event.altKey || event.shiftKey) return false;
  const primaryMatch =
    isMac === true
      ? event.metaKey === true && !event.ctrlKey
      : isMac === false
        ? event.ctrlKey === true && !event.metaKey
        : event.metaKey === true || event.ctrlKey === true;
  if (!primaryMatch) return false;
  return event.code === "Period" || event.key === ".";
}

/**
 * Two-layer Escape backoff policy:
 * - When expanded, consume Escape to collapse the floating drawer first.
 * - Otherwise, pass Escape through so outer fullscreen handlers can exit fullscreen.
 */
export function resolveEscapeBackoff(
  mode: PreviewFloatingChatMode,
  event: KeyboardEventLike,
): "collapse-drawer" | "passthrough" {
  if (mode !== "expanded") return "passthrough";
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return "passthrough";
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return "passthrough";
  if (event.key !== "Escape") return "passthrough";
  return "collapse-drawer";
}

function normalizePositiveLine(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const line = Math.floor(value);
  return line >= 1 ? line : undefined;
}

function normalizeFilePath(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeAnnotation(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export interface SessionComposerState {
  readonly draft: string;
  readonly quotes: readonly PreviewQuoteChip[];
  readonly submitting: boolean;
  readonly stopping: boolean;
  readonly error: string | null;
}

export const EMPTY_SESSION_COMPOSER_STATE: SessionComposerState = Object.freeze({
  draft: "",
  quotes: Object.freeze([]),
  submitting: false,
  stopping: false,
  error: null,
});

/**
 * Restore draft/quotes after a failed send without overwriting newly typed input
 * or discarding quotes attached while the request was in flight.
 */
export function restoreFailedSessionComposerState(
  current: SessionComposerState,
  prevDraft: string,
  prevQuotes: readonly PreviewQuoteChip[],
  errorMessage: string,
): SessionComposerState {
  let mergedQuotes = prevQuotes;
  for (const chip of current.quotes) {
    mergedQuotes = appendQuoteChip(mergedQuotes, chip);
  }
  return {
    ...current,
    draft: current.draft.length === 0 ? prevDraft : current.draft,
    quotes: mergedQuotes,
    error: errorMessage,
  };
}

export interface UnreadBaselineState {
  readonly sessionId: string | undefined;
  readonly lastAssistantId: string | undefined;
  readonly prevRunning: boolean;
}

/**
 * Advance per-session unread tracking baseline: resets cleanly across session switches
 * and triggers unread when a new assistant reply arrives or the first turn completes
 * while the floating drawer is not expanded.
 */
export function advanceUnreadBaseline(
  prev: UnreadBaselineState,
  next: {
    readonly sessionId: string | undefined;
    readonly latestAssistantId: string | undefined;
    readonly running: boolean;
    readonly mode: PreviewFloatingChatMode;
  },
): {
  readonly baseline: UnreadBaselineState;
  readonly unreadChange: "none" | "mark" | "clear";
} {
  if (prev.sessionId !== next.sessionId) {
    return {
      baseline: {
        sessionId: next.sessionId,
        lastAssistantId: next.latestAssistantId,
        prevRunning: next.running,
      },
      unreadChange: "clear",
    };
  }

  const finishedTurn = prev.prevRunning && !next.running;
  const hasNewAssistant =
    next.latestAssistantId !== undefined &&
    ((prev.lastAssistantId !== undefined && prev.lastAssistantId !== next.latestAssistantId) ||
      (prev.lastAssistantId === undefined && finishedTurn));
  const shouldMark =
    (hasNewAssistant || finishedTurn) && (next.mode === "collapsed" || next.mode === "hidden");

  return {
    baseline: {
      sessionId: next.sessionId,
      lastAssistantId: next.latestAssistantId ?? prev.lastAssistantId,
      prevRunning: next.running,
    },
    unreadChange: shouldMark ? "mark" : next.mode === "expanded" ? "clear" : "none",
  };
}

/** Validate and normalize an incoming `codexhost:preview-quote-ask` CustomEvent detail. */
export function parsePreviewQuoteDetail(raw: unknown): PreviewQuoteAskDetail | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const sessionId = normalizeFilePath(record.sessionId);
  const text = typeof record.text === "string" ? record.text : "";
  const filePath = normalizeFilePath(record.filePath);
  const annotation = normalizeAnnotation(record.annotation);
  const rawStart = normalizePositiveLine(record.startLine);
  const rawEnd = normalizePositiveLine(record.endLine);
  let startLine = rawStart;
  let endLine = rawEnd;
  if (startLine !== undefined && endLine !== undefined && endLine < startLine) {
    const swap = startLine;
    startLine = endLine;
    endLine = swap;
  } else if (startLine === undefined && endLine !== undefined) {
    startLine = endLine;
    endLine = undefined;
  }
  const action = record.action === "ask" || record.action === "insert" ? record.action : undefined;
  if (text.trim().length === 0 && filePath === undefined) return null;
  return {
    ...(sessionId !== undefined ? { sessionId } : {}),
    text,
    ...(filePath !== undefined ? { filePath } : {}),
    ...(startLine !== undefined ? { startLine } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
    ...(annotation !== undefined ? { annotation } : {}),
    ...(action !== undefined ? { action } : {}),
  };
}

/** Extract the trailing file/directory basename from POSIX or Windows paths. */
export function extractPathBasename(filePath: string): string {
  const clean = filePath.replaceAll("\\", "/").replace(/\/+$/u, "");
  const slash = clean.lastIndexOf("/");
  if (slash < 0) return clean;
  const tail = clean.slice(slash + 1);
  return tail.length > 0 ? tail : clean;
}

/** Format compact chip display text (`AGENTS.md · L5-L14`) without noisy absolute directory prefixes. */
export function formatQuoteChipLabel(
  filePath?: string,
  startLine?: number,
  endLine?: number,
): string | undefined {
  const cleanPath = normalizeFilePath(filePath);
  const start = normalizePositiveLine(startLine);
  const end = normalizePositiveLine(endLine);
  const linePart =
    start !== undefined && end !== undefined && end !== start
      ? `L${Math.min(start, end)}-L${Math.max(start, end)}`
      : start !== undefined
        ? `L${start}`
        : undefined;
  if (cleanPath === undefined) return linePart;
  const base = extractPathBasename(cleanPath);
  return linePart !== undefined ? `${base} · ${linePart}` : base;
}

/** Format `filePath:Lstart-Lend` (or `filePath:Lstart` / `filePath`) for prompt headers and tooltips. */
export function formatQuoteLocation(
  filePath?: string,
  startLine?: number,
  endLine?: number,
): string | undefined {
  const cleanPath = normalizeFilePath(filePath);
  const start = normalizePositiveLine(startLine);
  const end = normalizePositiveLine(endLine);
  if (cleanPath === undefined) {
    if (start !== undefined && end !== undefined && end !== start) {
      return `L${Math.min(start, end)}-L${Math.max(start, end)}`;
    }
    if (start !== undefined) return `L${start}`;
    return undefined;
  }
  if (start !== undefined && end !== undefined && end !== start) {
    return `${cleanPath}:L${Math.min(start, end)}-L${Math.max(start, end)}`;
  }
  if (start !== undefined) {
    return `${cleanPath}:L${start}`;
  }
  return cleanPath;
}

function compactSingleLine(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/gu, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, maxChars - 1).trimEnd()}…`;
}

/** Build a displayable quote chip from normalized event detail. */
export function createQuoteChip(
  detail: PreviewQuoteAskDetail,
  id: string,
  fallbackLabel = "Quoted snippet",
): PreviewQuoteChip | null {
  const normalized = parsePreviewQuoteDetail(detail);
  if (normalized === null) return null;
  const fullLocation = formatQuoteLocation(
    normalized.filePath,
    normalized.startLine,
    normalized.endLine,
  );
  const chipLabel = formatQuoteChipLabel(
    normalized.filePath,
    normalized.startLine,
    normalized.endLine,
  );
  const preview = compactSingleLine(normalized.text, MAX_SNIPPET_PREVIEW_CHARS);
  const annotationPreview =
    normalized.annotation !== undefined
      ? compactSingleLine(normalized.annotation, MAX_ANNOTATION_PREVIEW_CHARS)
      : undefined;
  const label = chipLabel ?? (preview || fallbackLabel);
  return {
    id,
    text: normalized.text,
    ...(normalized.filePath !== undefined ? { filePath: normalized.filePath } : {}),
    ...(normalized.startLine !== undefined ? { startLine: normalized.startLine } : {}),
    ...(normalized.endLine !== undefined ? { endLine: normalized.endLine } : {}),
    ...(normalized.annotation !== undefined ? { annotation: normalized.annotation } : {}),
    ...(annotationPreview !== undefined ? { annotationPreview } : {}),
    label,
    ...(fullLocation !== undefined ? { fullLocation } : {}),
    preview,
  };
}

function isSameQuoteChip(a: PreviewQuoteChip, b: PreviewQuoteChip): boolean {
  return (
    a.filePath === b.filePath &&
    a.startLine === b.startLine &&
    a.endLine === b.endLine &&
    a.text.trim() === b.text.trim() &&
    (a.annotation ?? "") === (b.annotation ?? "")
  );
}

/** Append a quote chip, avoiding exact duplicates and capping total chip count. */
export function appendQuoteChip(
  quotes: readonly PreviewQuoteChip[],
  chip: PreviewQuoteChip,
): readonly PreviewQuoteChip[] {
  const existingIndex = quotes.findIndex((item) => isSameQuoteChip(item, chip));
  if (existingIndex >= 0) {
    return quotes;
  }
  const next = [...quotes, chip];
  return next.length > MAX_QUOTE_CHIPS ? next.slice(next.length - MAX_QUOTE_CHIPS) : next;
}

/** Remove a quote chip by id. */
export function removeQuoteChip(
  quotes: readonly PreviewQuoteChip[],
  id: string,
): readonly PreviewQuoteChip[] {
  const next = quotes.filter((item) => item.id !== id);
  return next.length === quotes.length ? quotes : next;
}

/** Infer a Markdown code-fence language hint from a file extension, if recognizable. */
function fenceLanguageForPath(filePath?: string): string {
  if (!filePath) return "";
  const dot = filePath.lastIndexOf(".");
  if (dot < 0 || dot === filePath.length - 1) return "";
  const ext = filePath.slice(dot + 1).toLowerCase();
  if (/^[a-z0-9_+-]{1,16}$/u.test(ext)) return ext;
  return "";
}

/** Choose a fence delimiter guaranteed not to collide with backticks inside `text`. */
function safeFenceDelimiter(text: string): string {
  const matches = text.match(/`{3,}/gu);
  if (!matches) return "```";
  const longest = matches.reduce((max, run) => Math.max(max, run.length), 3);
  return "`".repeat(longest + 1);
}

/**
 * Format attached quote chips and user prompt text into one clean message body.
 * Returns empty string when neither quotes nor non-whitespace user input exist.
 */
export function formatComposedPrompt(
  quotes: readonly PreviewQuoteChip[],
  inputText: string,
): string {
  const trimmedInput = inputText.trim();
  if (quotes.length === 0) return trimmedInput;

  const quoteBlocks = quotes
    .map((chip) => {
      const location = formatQuoteLocation(chip.filePath, chip.startLine, chip.endLine);
      const body = chip.text.trim();
      const note = chip.annotation?.trim();
      if (body.length === 0) {
        if (location && note) return `> \`${location}\`\nComment: ${note}`;
        if (location) return `> \`${location}\``;
        return note ? `Comment: ${note}` : "";
      }
      const fence = safeFenceDelimiter(body);
      const lang = fenceLanguageForPath(chip.filePath);
      const header = location ? `Reference \`${location}\`:\n` : "";
      const block = `${header}${fence}${lang}\n${body}\n${fence}`;
      return note ? `${block}\nComment: ${note}` : block;
    })
    .filter((block) => block.length > 0);

  if (quoteBlocks.length === 0) return trimmedInput;
  if (trimmedInput.length === 0) return quoteBlocks.join("\n\n");
  return `${quoteBlocks.join("\n\n")}\n\n${trimmedInput}`;
}

function extractTextFromContentBlocks(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    const item = block as Record<string, unknown>;
    if (item.type === "text" && typeof item.text === "string") {
      parts.push(item.text);
    }
  }
  return parts.join("\n").trim();
}

function extractFirstToolNameFromContentBlocks(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    const item = block as Record<string, unknown>;
    if (item.type === "toolCall" || item.type === "tool_use") {
      if (typeof item.name === "string" && item.name.trim().length > 0) {
        return item.name.trim();
      }
    }
  }
  return undefined;
}

function stripMarkdownForSummary(text: string): string {
  return text
    .replace(/```[\s\S]*?```/gu, " ")
    .replace(/`([^`\r\n]+)`/gu, "$1")
    .replace(/!\[([^\]]*)\]\([^)\n]+\)/gu, "$1")
    .replace(/\[([^\]]+)\]\([^)\n]+\)/gu, "$1")
    .replace(/^[ \t]*#{1,6}[ \t]+/gmu, "")
    .replace(/^[ \t]*>[ \t]?/gmu, "")
    .replace(/[*_~]+/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
}

/** Extract the `next-turn` queued user message list from a session's `inbox` projection snapshot. */
export function extractQueuedNextTurnMessages(inbox: unknown): readonly unknown[] {
  if (typeof inbox !== "object" || inbox === null) return [];
  const nextTurn = (inbox as Record<string, unknown>)["next-turn"];
  return Array.isArray(nextTurn) ? nextTurn : [];
}

/**
 * Extract recent messages and live assistant streaming progress directly from a Session's
 * contiguous event window, queued inbox messages, and pending local submission echoes.
 */
export function extractCompactSessionFeed(
  entries: readonly SessionEventLikeEntry[],
  pendingSubmissions: readonly PendingSubmission[] = [],
  lastAgentError: string | null = null,
  promptErrorMessage: string | null = null,
  maxMessages = MAX_RECENT_MESSAGES,
  queuedNextTurn: readonly unknown[] = [],
): CompactSessionFeed {
  const messages: CompactChatMessage[] = [];
  const admittedRpcIds = new Set<string>();
  const admittedMessageIds = new Set<string>();

  let streamingAttemptId: string | undefined;
  let streamingTextParts: Map<number, string> = new Map();
  let streamingReasoningParts: Map<number, string> = new Map();
  let activeToolName: string | undefined;
  let streamingTimestamp: number | undefined;
  let lastErrorMessage: string | undefined;

  const flushStreamingReset = (): void => {
    streamingAttemptId = undefined;
    streamingTextParts = new Map();
    streamingReasoningParts = new Map();
    activeToolName = undefined;
    streamingTimestamp = undefined;
  };

  for (const entry of entries) {
    if (entry.type === "transient") {
      const ev = entry.event;
      if (ev.type !== "assistant/live-chunk") continue;
      const attemptId = String(ev.data.attemptId);
      if (streamingAttemptId !== undefined && streamingAttemptId !== attemptId) {
        flushStreamingReset();
      }
      streamingAttemptId = attemptId;
      streamingTimestamp = ev.time;
      const chunk = ev.data.chunk;
      if (chunk.type === "text-delta") {
        const prev = streamingTextParts.get(chunk.index) ?? "";
        streamingTextParts.set(chunk.index, prev + chunk.text);
      } else if (chunk.type === "reasoning-delta") {
        const prev = streamingReasoningParts.get(chunk.index) ?? "";
        streamingReasoningParts.set(chunk.index, prev + chunk.text);
      } else if (chunk.type === "tool-call-delta") {
        if (typeof chunk.name === "string" && chunk.name.trim().length > 0) {
          activeToolName = chunk.name.trim();
        }
      } else if (chunk.type === "block-end") {
        const block = chunk.block as unknown as Record<string, unknown> | undefined;
        if (block?.type === "text" && typeof block.text === "string") {
          streamingTextParts.set(chunk.index, block.text);
        } else if (
          (block?.type === "toolCall" || block?.type === "tool_use") &&
          typeof block.name === "string" &&
          block.name.trim().length > 0
        ) {
          activeToolName = block.name.trim();
        }
      }
      continue;
    }

    const event = entry.event as unknown as {
      readonly type: string;
      readonly seq: number;
      readonly time: number;
      readonly surfaceOp?: unknown;
      readonly data?: Record<string, unknown>;
    };

    if (event.type === "user/message") {
      if (event.surfaceOp && event.surfaceOp !== "append") continue;
      const source = event.data?.source as { kind?: unknown; rpcId?: unknown } | undefined;
      if (source?.kind !== "user") continue;
      if (typeof event.data?.id === "string" && event.data.id.length > 0) {
        admittedMessageIds.add(event.data.id);
      }
      if (typeof source.rpcId === "string" && source.rpcId.length > 0) {
        admittedRpcIds.add(source.rpcId);
      }
      const text = extractTextFromContentBlocks(event.data?.content);
      if (text.length === 0) continue;
      flushStreamingReset();
      messages.push({
        id: `user-${event.seq}`,
        role: "user",
        text,
        timestamp: event.time,
      });
      continue;
    }

    if (event.type === "assistant/message") {
      if (event.surfaceOp && event.surfaceOp !== "append") continue;
      const msgObj = event.data?.message as { content?: unknown } | undefined;
      const text = extractTextFromContentBlocks(msgObj?.content);
      const toolName = extractFirstToolNameFromContentBlocks(msgObj?.content);
      flushStreamingReset();
      if (text.length > 0) {
        messages.push({
          id: `assistant-${event.seq}`,
          role: "assistant",
          text,
          ...(toolName !== undefined ? { toolName } : {}),
          timestamp: event.time,
        });
      } else if (toolName !== undefined) {
        activeToolName = toolName;
      }
      continue;
    }

    if (event.type === "turn/error") {
      const rawMessage =
        typeof event.data?.message === "string"
          ? event.data.message.trim()
          : typeof (event.data?.error as { message?: unknown } | undefined)?.message === "string"
            ? String((event.data?.error as { message: string }).message).trim()
            : "";
      if (rawMessage.length > 0) {
        lastErrorMessage = rawMessage;
        messages.push({
          id: `error-${event.seq}`,
          role: "error",
          text: rawMessage,
          timestamp: event.time,
        });
      }
      continue;
    }
  }

  // Append active live streaming assistant message if present.
  const sortedStreamText = [...streamingTextParts.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, chunk]) => chunk)
    .join("")
    .trim();
  const sortedReasoningText = [...streamingReasoningParts.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, chunk]) => chunk)
    .join("")
    .trim();

  if (sortedStreamText.length > 0) {
    messages.push({
      id: `streaming-${streamingAttemptId ?? "live"}`,
      role: "assistant",
      text: sortedStreamText,
      streaming: true,
      ...(activeToolName !== undefined ? { toolName: activeToolName } : {}),
      ...(streamingTimestamp !== undefined ? { timestamp: streamingTimestamp } : {}),
    });
  }

  // Append Host-acknowledged queued follow-ups waiting in `inbox["next-turn"]`.
  const queuedRpcIds = new Set<string>();
  for (let i = 0; i < queuedNextTurn.length; i += 1) {
    const raw = queuedNextTurn[i];
    if (typeof raw !== "object" || raw === null) continue;
    const item = raw as Record<string, unknown>;
    const source = item.source as { kind?: unknown; rpcId?: unknown } | undefined;
    if (source?.kind !== "user") continue;
    const messageId = typeof item.id === "string" && item.id.length > 0 ? item.id : undefined;
    if (messageId !== undefined && admittedMessageIds.has(messageId)) continue;
    const rpcId =
      typeof source.rpcId === "string" && source.rpcId.length > 0 ? source.rpcId : undefined;
    if (rpcId !== undefined) {
      if (admittedRpcIds.has(rpcId)) continue;
      queuedRpcIds.add(rpcId);
    }
    const text = extractTextFromContentBlocks(item.content);
    if (text.length === 0) continue;
    messages.push({
      id: messageId !== undefined ? `queued-${messageId}` : `queued-${rpcId ?? String(i)}`,
      role: "user",
      text,
      pending: true,
      queued: true,
    });
  }

  // Append not-yet-admitted local submission echoes.
  for (const pending of pendingSubmissions) {
    const requestId = String(pending.requestId);
    if (admittedRpcIds.has(requestId) || queuedRpcIds.has(requestId)) continue;
    const text = pending.text.trim();
    if (text.length === 0) continue;
    messages.push({
      id: `pending-${requestId}`,
      role: "user",
      text,
      pending: true,
      ...(pending.placement === "queued" ? { queued: true } : {}),
      timestamp: pending.time,
    });
  }

  const trimmedMessages =
    messages.length > maxMessages ? messages.slice(messages.length - maxMessages) : messages;

  // Compute latest assistant progress summary for the collapsed capsule.
  let latestProgressSummary: string | undefined;
  if (sortedStreamText.length > 0) {
    const summary = compactSingleLine(stripMarkdownForSummary(sortedStreamText), MAX_SUMMARY_CHARS);
    if (summary.length > 0) latestProgressSummary = summary;
  } else if (sortedReasoningText.length > 0) {
    const summary = compactSingleLine(
      stripMarkdownForSummary(sortedReasoningText),
      MAX_SUMMARY_CHARS,
    );
    if (summary.length > 0) latestProgressSummary = summary;
  } else {
    for (let i = trimmedMessages.length - 1; i >= 0; i -= 1) {
      const item = trimmedMessages[i]!;
      if (item.role === "assistant") {
        const summary = compactSingleLine(stripMarkdownForSummary(item.text), MAX_SUMMARY_CHARS);
        if (summary.length > 0) {
          latestProgressSummary = summary;
          break;
        }
      }
    }
  }

  const resolvedError =
    (promptErrorMessage && promptErrorMessage.trim()) ||
    (lastAgentError && lastAgentError.trim()) ||
    lastErrorMessage;

  return {
    messages: trimmedMessages,
    ...(latestProgressSummary !== undefined ? { latestProgressSummary } : {}),
    ...(activeToolName !== undefined ? { activeToolName } : {}),
    hasError: Boolean(resolvedError),
    ...(resolvedError ? { lastErrorMessage: resolvedError } : {}),
  };
}

/**
 * Pick the concise single-line text shown inside the collapsed capsule:
 * prefers live streaming/progress summary while running, otherwise session title or latest summary.
 */
export function selectCapsuleHeadline(params: {
  readonly sessionTitle?: string | undefined;
  readonly latestProgressSummary?: string | undefined;
  readonly running: boolean;
  readonly activeToolLabel?: string | undefined;
  readonly runningFallback: string;
  readonly defaultTitle: string;
}): string {
  const title = params.sessionTitle?.trim();
  const summary = params.latestProgressSummary?.trim();
  if (params.running) {
    if (summary) return summary;
    if (params.activeToolLabel) return params.activeToolLabel;
    if (title) return title;
    return params.runningFallback;
  }
  if (title) return title;
  if (summary) return summary;
  return params.defaultTitle;
}
