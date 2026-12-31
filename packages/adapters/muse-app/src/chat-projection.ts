// SPDX-License-Identifier: MIT
// Chat event extraction, history projection, and session list helpers for Meta Muse.

import type {
  HostAgentMessageItem,
  HostItemSnapshot,
  HostThreadSnapshot,
  HostTurnSnapshot,
} from "@codexhost/harness-adapter";
import {
  hostItemIdSchema,
  nativeTurnRefSchema,
  type HarnessId,
  type HostItemId,
} from "@codexhost/shared-contracts";

export const MUSE_CHAT_CAPABILITIES = [
  "hotel_results",
  "chat_cancel",
  "delta_stream",
  "custom_reactions",
  "custom_reactions_facebook_thumbs_up_v1",
] as const;

const IDLE_ACTIVITY_CODES = new Set(["idle", "online", "ready", "completed", "done", ""]);

export interface MuseChatEvent {
  readonly name: string;
  readonly seq: number;
  readonly tsMs?: number;
  readonly payload: Record<string, unknown>;
}

export interface MuseMediaPresentation {
  readonly path?: string;
  readonly url?: string;
  readonly name?: string;
  readonly mimeType?: string;
}

export interface MuseHistoryMessage {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly seq: number;
  readonly completed: boolean;
  readonly timestampMs?: number;
  readonly media: readonly MuseMediaPresentation[];
  readonly replyToMessageId?: string;
}

export interface MuseCloudSessionSummary {
  readonly id: string;
  readonly title: string;
  readonly updatedAtMs: number;
  readonly isPrimary?: boolean;
}

function asObj(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function firstStr(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return "";
}

export function normalizeChatEvent(raw: Record<string, unknown>): MuseChatEvent | null {
  const name = firstStr(raw.event, raw.event_name, raw.name);
  if (!name) return null;
  const seq = typeof raw.seq === "number" && Number.isFinite(raw.seq) ? raw.seq : 0;
  const tsMs = typeof raw.ts_ms === "number" && Number.isFinite(raw.ts_ms) ? raw.ts_ms : undefined;
  const payload = asObj(raw.payload ?? raw.data);
  return { name, seq, ...(tsMs !== undefined ? { tsMs } : {}), payload };
}

export function extractEventSessionId(payload: Record<string, unknown>): string {
  const chatContext = asObj(payload.chat_context);
  return firstStr(
    payload.session_id,
    payload.sessionId,
    payload.thread_id,
    payload.threadId,
    chatContext.chat_id,
    chatContext.session_id,
  );
}

export function extractAssistantMessageId(payload: Record<string, unknown>): string {
  return firstStr(
    payload.message_id,
    payload.messageId,
    payload.assistant_message_id,
    asObj(payload.message).id,
    asObj(payload.message).message_id,
  );
}

export function extractReplyToMessageId(payload: Record<string, unknown>): string {
  return firstStr(
    payload.reply_to_message_id,
    payload.replyToMessageId,
    payload.parent_message_id,
    asObj(payload.message).reply_to_message_id,
  );
}

export function extractAckIds(ack: Record<string, unknown>): {
  sessionId: string;
  userMessageId: string;
} {
  const result = asObj(ack.result);
  return {
    sessionId: firstStr(
      ack.session_id,
      ack.sessionId,
      result.session_id,
      result.sessionId,
      ack.thread_id,
    ),
    userMessageId: firstStr(
      ack.message_id,
      ack.user_message_id,
      result.message_id,
      result.user_message_id,
    ),
  };
}

const MUSE_HATCH_WIDGET_MARKER_RE = /\[\[hatch_widget:[^\]\r\n]+\]\]/u;
const MUSE_HATCH_WIDGET_PREFIX = "[[hatch_widget:";

function findTrailingPendingWidgetMarkerStart(text: string): number {
  const doubleIdx = text.lastIndexOf("[[");
  if (doubleIdx >= 0) {
    const tail = text.slice(doubleIdx);
    if (!tail.includes("]]") && !tail.includes("\n") && !tail.includes("\r")) {
      if (MUSE_HATCH_WIDGET_PREFIX.startsWith(tail) || tail.startsWith(MUSE_HATCH_WIDGET_PREFIX)) {
        return doubleIdx;
      }
    }
  }
  if (text.endsWith("[")) return text.length - 1;
  return -1;
}

function removeSpanWithLocalWhitespace(
  text: string,
  start: number,
  end: number,
  atMessageStart = true,
): string {
  let lineWsStart = start;
  while (lineWsStart > 0 && (text[lineWsStart - 1] === " " || text[lineWsStart - 1] === "\t")) {
    lineWsStart -= 1;
  }
  let lineWsEnd = end;
  while (lineWsEnd < text.length && (text[lineWsEnd] === " " || text[lineWsEnd] === "\t")) {
    lineWsEnd += 1;
  }

  const atLineStart = lineWsStart === 0 || text[lineWsStart - 1] === "\n";
  const atLineEnd =
    lineWsEnd === text.length || text[lineWsEnd] === "\n" || text[lineWsEnd] === "\r";

  if (atLineStart && atLineEnd) {
    let nlBeforeStart = lineWsStart;
    let beforeCount = 0;
    let breakUnit = "\n";
    while (nlBeforeStart > 0 && text[nlBeforeStart - 1] === "\n") {
      const step = nlBeforeStart >= 2 && text[nlBeforeStart - 2] === "\r" ? 2 : 1;
      if (beforeCount === 0) breakUnit = text.slice(nlBeforeStart - step, nlBeforeStart);
      nlBeforeStart -= step;
      beforeCount += 1;
    }

    let nlAfterEnd = lineWsEnd;
    let afterCount = 0;
    while (nlAfterEnd < text.length) {
      if (text[nlAfterEnd] === "\n") {
        nlAfterEnd += 1;
        afterCount += 1;
      } else if (text[nlAfterEnd] === "\r" && text[nlAfterEnd + 1] === "\n") {
        if (beforeCount === 0 && afterCount === 0) breakUnit = "\r\n";
        nlAfterEnd += 2;
        afterCount += 1;
      } else {
        break;
      }
    }

    if (nlBeforeStart === 0 && atMessageStart) return text.slice(nlAfterEnd);
    if (nlAfterEnd === text.length) return text.slice(0, nlBeforeStart);
    const keptBreaks = breakUnit.repeat(Math.min(Math.max(beforeCount, afterCount), 2));
    return text.slice(0, nlBeforeStart) + keptBreaks + text.slice(nlAfterEnd);
  }

  if (atLineStart || atLineEnd) {
    return text.slice(0, lineWsStart) + text.slice(lineWsEnd);
  }

  const hasSpaceBefore = lineWsStart < start;
  const hasSpaceAfter = lineWsEnd > end;
  if (hasSpaceBefore && hasSpaceAfter) {
    return text.slice(0, lineWsStart) + " " + text.slice(lineWsEnd);
  }
  if (hasSpaceBefore && /^[,.;:!?)\]]/u.test(text[lineWsEnd] ?? "")) {
    return text.slice(0, lineWsStart) + text.slice(lineWsEnd);
  }
  return text.slice(0, start) + text.slice(end);
}

const TRAILING_WIDGET_MARKER_RE = /\[\[hatch_widget:[^\]\r\n]+\]\][ \t\r\n]*$/u;

export interface StreamingMuseChunkResult {
  readonly text: string;
  readonly consumedLength: number;
  readonly removedTrailingMarker: boolean;
}

function countTrailingLineBreaks(text: string): number {
  let index = text.length;
  let count = 0;
  while (index > 0 && text[index - 1] === "\n") {
    index -= index >= 2 && text[index - 2] === "\r" ? 2 : 1;
    count += 1;
  }
  return count;
}

function trimPostMarkerOverlap(previousText: string, nextText: string): string {
  if (!previousText || !nextText) return nextText;
  let out = nextText;
  const prevBreaks = countTrailingLineBreaks(previousText);
  if (prevBreaks > 0) {
    let allowedBreaks = Math.max(0, 2 - prevBreaks);
    let keepPrefixEnd = 0;
    let cursor = 0;
    while (cursor < out.length) {
      let step = 0;
      if (out[cursor] === "\n") step = 1;
      else if (out[cursor] === "\r" && out[cursor + 1] === "\n") step = 2;
      else break;
      if (allowedBreaks > 0) {
        allowedBreaks -= 1;
        keepPrefixEnd = cursor + step;
      }
      cursor += step;
    }
    if (cursor > keepPrefixEnd) {
      out = out.slice(0, keepPrefixEnd) + out.slice(cursor);
    }
  } else if (previousText.endsWith(" ") || previousText.endsWith("\t")) {
    out = out.replace(/^[ \t]+/u, "");
  }
  return out;
}

/**
 * Incrementally cleans only the unemitted streaming suffix so already-emitted text stays
 * strictly monotonic and never triggers mid-stream `text.replace` updates.
 */
export function consumeStreamingMuseChunk(
  pendingRaw: string,
  options?: {
    readonly previousText?: string | undefined;
    readonly trimOverlapAfterMarker?: boolean | undefined;
  },
): StreamingMuseChunkResult {
  if (!pendingRaw) {
    return { text: "", consumedLength: 0, removedTrailingMarker: false };
  }
  const previousText = options?.previousText ?? "";
  const pendingStart = findTrailingPendingWidgetMarkerStart(pendingRaw);
  let holdStart = pendingRaw.length;
  if (pendingStart >= 0) {
    holdStart = pendingStart;
    while (holdStart > 0 && /[ \t\r\n]/u.test(pendingRaw[holdStart - 1]!)) {
      holdStart -= 1;
    }
  }
  const readyRaw = pendingRaw.slice(0, holdStart);
  if (!readyRaw) {
    return {
      text: "",
      consumedLength: 0,
      removedTrailingMarker: Boolean(options?.trimOverlapAfterMarker),
    };
  }
  const atMessageStart = previousText.length === 0;
  let cleaned = readyRaw;
  let removedAny = false;
  let match: RegExpExecArray | null;
  while ((match = MUSE_HATCH_WIDGET_MARKER_RE.exec(cleaned)) !== null) {
    removedAny = true;
    cleaned = removeSpanWithLocalWhitespace(
      cleaned,
      match.index,
      match.index + match[0].length,
      atMessageStart,
    );
  }
  if (options?.trimOverlapAfterMarker && previousText) {
    cleaned = trimPostMarkerOverlap(previousText, cleaned);
  }
  const endsWithMarker = removedAny && TRAILING_WIDGET_MARKER_RE.test(readyRaw);
  const removedTrailingMarker =
    endsWithMarker || (cleaned.length === 0 && Boolean(options?.trimOverlapAfterMarker));
  return { text: cleaned, consumedLength: holdStart, removedTrailingMarker };
}

/**
 * Strips Meta Muse inline UI widget placeholders (such as `[[hatch_widget:widget-pending]]`)
 * and only cleans whitespace adjacent to removed markers so normal Markdown (hard line breaks,
 * blank lines inside code blocks) stays untouched. When `streaming` is true, an incomplete
 * trailing `[[hatch_widget:...` prefix or single `[` is also held back to avoid UI flicker.
 */
export function stripMuseInlinePlaceholders(
  text: string,
  options?: { readonly streaming?: boolean | undefined },
): string {
  if (!text) return "";
  let cleaned = text;
  let match: RegExpExecArray | null;
  while ((match = MUSE_HATCH_WIDGET_MARKER_RE.exec(cleaned)) !== null) {
    cleaned = removeSpanWithLocalWhitespace(cleaned, match.index, match.index + match[0].length);
  }
  if (options?.streaming) {
    const pendingStart = findTrailingPendingWidgetMarkerStart(cleaned);
    if (pendingStart >= 0) {
      cleaned = removeSpanWithLocalWhitespace(cleaned, pendingStart, cleaned.length);
    }
  }
  return cleaned;
}

function extractTranscriptAssistantText(payload: Record<string, unknown>): string | undefined {
  const transcript = asObj(payload.transcript);
  const messages = Array.isArray(transcript.messages) ? transcript.messages : [];
  const chunks: string[] = [];
  for (const entry of messages) {
    const msg = asObj(entry);
    if (msg.role && msg.role !== "assistant") continue;
    if (typeof msg.text === "string" && msg.text) {
      chunks.push(msg.text);
      continue;
    }
    const content = msg.content;
    if (typeof content === "string" && content) {
      chunks.push(content);
      continue;
    }
    if (Array.isArray(content)) {
      for (const part of content) {
        const partObj = asObj(part);
        if (typeof partObj.text === "string" && partObj.text) chunks.push(partObj.text);
      }
    }
  }
  return chunks.length > 0 ? chunks.join("") : undefined;
}

export function extractCleanedAssistantText(payload: Record<string, unknown>): string | undefined {
  let sawRaw = false;
  for (const value of [payload.text, payload.content, payload.final_text]) {
    if (typeof value !== "string" || value.trim().length === 0) continue;
    sawRaw = true;
    const cleaned = stripMuseInlinePlaceholders(value.trim());
    if (cleaned) return cleaned;
  }
  const transcriptText = extractTranscriptAssistantText(payload);
  if (transcriptText !== undefined) {
    sawRaw = true;
    const cleaned = stripMuseInlinePlaceholders(transcriptText);
    if (cleaned) return cleaned;
  }
  return sawRaw ? "" : undefined;
}

export function extractAssistantText(payload: Record<string, unknown>): string {
  return extractCleanedAssistantText(payload) ?? "";
}

export function applyTextReplace(current: string, payload: Record<string, unknown>): string {
  const replacement = typeof payload.text === "string" ? payload.text : "";
  const start = typeof payload.start === "number" ? payload.start : undefined;
  const end = typeof payload.end === "number" ? payload.end : undefined;
  if (start !== undefined && end !== undefined && start >= 0 && end >= start) {
    return current.slice(0, start) + replacement + current.slice(end);
  }
  return replacement;
}

export function extractMediaPresentations(
  payload: Record<string, unknown>,
): MuseMediaPresentation[] {
  const out: MuseMediaPresentation[] = [];
  const collect = (node: unknown): void => {
    if (!node) return;
    if (Array.isArray(node)) {
      for (const item of node) collect(item);
      return;
    }
    const obj = asObj(node);
    const mediaPath = firstStr(obj.path, obj.file_path, obj.media_path, obj.workspace_path);
    const url = firstStr(obj.url, obj.src, obj.image_url);
    const name = firstStr(obj.name, obj.filename, obj.title);
    const mimeType = firstStr(obj.mime_type, obj.mimeType, obj.content_type);
    if (mediaPath || url) {
      out.push({
        ...(mediaPath ? { path: mediaPath } : {}),
        ...(url ? { url } : {}),
        ...(name ? { name } : {}),
        ...(mimeType ? { mimeType } : {}),
      });
    }
    for (const key of ["media", "attachments", "items", "images", "artifacts", "presentation"]) {
      if (key in obj) collect(obj[key]);
    }
  };
  collect(payload);
  return out;
}

export function formatMediaPresentationText(items: readonly MuseMediaPresentation[]): string {
  return items
    .map((item) => {
      const label = item.name || item.path || item.url || "attachment";
      const target = item.path || item.url || "";
      return target && target !== label ? `[Media] ${label} (${target})` : `[Media] ${label}`;
    })
    .join("\n");
}

export function isIdleAgentStatus(payload: Record<string, unknown>): boolean {
  const code = firstStr(payload.activity_code, payload.status, payload.state).toLowerCase();
  const busy = payload.busy === true;
  const subagents = typeof payload.subagents === "number" ? payload.subagents : 0;
  return !busy && subagents === 0 && IDLE_ACTIVITY_CODES.has(code);
}

export function isNeedsApprovalStatus(payload: Record<string, unknown>): boolean {
  const code = firstStr(payload.activity_code, payload.status, payload.state).toLowerCase();
  return code === "needs_approval" || code === "awaiting_approval";
}

export function parseHistoryMessages(raw: unknown): MuseHistoryMessage[] {
  const root = asObj(raw);
  const inner = asObj(root.result ?? root.data ?? root);
  const list = (
    Array.isArray(inner.chat_events)
      ? inner.chat_events
      : Array.isArray(inner.events)
        ? inner.events
        : Array.isArray(inner.messages)
          ? inner.messages
          : Array.isArray(inner.items)
            ? inner.items
            : Array.isArray(raw)
              ? raw
              : []
  ) as unknown[];

  const byId = new Map<string, MuseHistoryMessage>();
  let fallbackSeq = 0;

  for (const entry of list) {
    fallbackSeq += 1;
    const row = asObj(entry);
    const payload = asObj(row.payload ?? row);
    const eventName = firstStr(row.event_name, row.event, row.type).toLowerCase();
    const roleRaw = firstStr(row.role, payload.role).toLowerCase();
    const isUser = eventName.includes("message.user") || roleRaw === "user";
    const isAssistant =
      eventName.includes("message.assistant") ||
      eventName.includes("message_done") ||
      roleRaw === "assistant";
    if (!isUser && !isAssistant) continue;

    const id = firstStr(
      payload.message_id,
      payload.messageId,
      row.message_id,
      row.id,
      `hist_${fallbackSeq}`,
    );
    const seq =
      typeof row.seq === "number" && Number.isFinite(row.seq)
        ? row.seq
        : typeof payload.seq === "number" && Number.isFinite(payload.seq)
          ? payload.seq
          : fallbackSeq;
    const text = isUser
      ? firstStr(
          payload.text,
          payload.content,
          payload.display_text,
          row.display_text,
          asObj(Array.isArray(payload.items) ? payload.items[0] : {}).text,
        )
      : extractCleanedAssistantText(payload) ||
        stripMuseInlinePlaceholders(firstStr(payload.display_text, row.display_text));
    const media = isAssistant ? extractMediaPresentations(payload) : [];
    const status = firstStr(payload.status, row.status).toLowerCase();
    const completed =
      isUser ||
      status === "" ||
      status === "completed" ||
      status === "complete" ||
      status === "done";
    const tsMs =
      typeof row.ts_ms === "number"
        ? row.ts_ms
        : typeof row.occurred_at_ms === "number"
          ? row.occurred_at_ms
          : typeof payload.ts_ms === "number"
            ? payload.ts_ms
            : typeof payload.occurred_at_ms === "number"
              ? payload.occurred_at_ms
              : undefined;
    const replyToMessageId = extractReplyToMessageId(payload) || undefined;

    const existing = byId.get(id);
    if (!existing || seq >= existing.seq) {
      byId.set(id, {
        id,
        role: isUser ? "user" : "assistant",
        text: text.length >= (existing?.text.length ?? 0) ? text : existing!.text,
        seq: Math.max(seq, existing?.seq ?? 0),
        completed: completed || Boolean(existing?.completed),
        ...(tsMs !== undefined
          ? { timestampMs: tsMs }
          : existing?.timestampMs !== undefined
            ? { timestampMs: existing.timestampMs }
            : {}),
        media: media.length > 0 ? media : (existing?.media ?? []),
        ...(replyToMessageId ? { replyToMessageId } : {}),
      });
    }
  }

  return [...byId.values()].sort((a, b) => a.seq - b.seq);
}

export function projectHistoryToSnapshot(
  harnessId: HarnessId,
  nativeSessionId: string,
  messages: readonly MuseHistoryMessage[],
): HostThreadSnapshot {
  const turns: HostTurnSnapshot[] = [];
  let pendingUser: MuseHistoryMessage | null = null;
  let currentAssistants: MuseHistoryMessage[] = [];

  const flushTurn = (): void => {
    if (!pendingUser && currentAssistants.length === 0) return;
    const keySource = currentAssistants[0]?.id ?? pendingUser!.id;
    const nativeTurnRef = nativeTurnRefSchema.parse({
      harnessId,
      nativeSessionId,
      nativeTurnKey: `msg:${keySource}`,
      formatVersion: 1,
    });
    const items: HostItemSnapshot[] = currentAssistants.map((msg) => {
      const mediaSuffix = msg.media.length > 0 ? formatMediaPresentationText(msg.media) : "";
      const fullText = [msg.text, mediaSuffix].filter(Boolean).join("\n\n");
      const item: HostAgentMessageItem = {
        type: "agentMessage",
        itemId: hostItemIdSchema.parse(`muse-msg:${msg.id}`) as HostItemId,
        text: fullText,
      };
      return { item, outcome: { status: "succeeded" } };
    });
    turns.push({
      nativeTurnRef,
      input: pendingUser ? [{ type: "text", text: pendingUser.text }] : [],
      items,
      outcome: { status: "succeeded" },
      ...(pendingUser?.timestampMs ? { startedAtMs: pendingUser.timestampMs } : {}),
      ...(currentAssistants.at(-1)?.timestampMs
        ? { completedAtMs: currentAssistants.at(-1)!.timestampMs }
        : {}),
    });
    pendingUser = null;
    currentAssistants = [];
  };

  for (const msg of messages) {
    if (msg.role === "user") {
      flushTurn();
      pendingUser = msg;
    } else if (msg.replyToMessageId && msg.replyToMessageId === msg.id) {
      // Self-referencing assistant message represents an autonomous cloud push.
      flushTurn();
      currentAssistants.push(msg);
      flushTurn();
    } else {
      currentAssistants.push(msg);
    }
  }
  flushTurn();

  return { turns };
}

export function parseCloudSessionsList(raw: unknown): MuseCloudSessionSummary[] {
  const root = asObj(raw);
  const inner = asObj(root.result ?? root.data ?? root);
  const list = (
    Array.isArray(inner.sessions)
      ? inner.sessions
      : Array.isArray(inner.items)
        ? inner.items
        : Array.isArray(raw)
          ? raw
          : []
  ) as unknown[];

  const out: MuseCloudSessionSummary[] = [];
  for (const entry of list) {
    const obj = asObj(entry);
    const id = firstStr(obj.id, obj.session_id, obj.sessionId);
    if (!id) continue;
    const title = firstStr(obj.title, obj.name, obj.display_title) || "Meta Muse Session";
    const rawTs = obj.updated_at_ms ?? obj.updatedAtMs ?? obj.updated_at ?? obj.created_at_ms ?? 0;
    const numTs = typeof rawTs === "number" && Number.isFinite(rawTs) ? rawTs : 0;
    const updatedAtMs =
      numTs > 0 && numTs < 1e12 ? Math.round(numTs * 1000) : Math.max(0, Math.round(numTs));
    const isPrimary = obj.is_primary === true || obj.isPrimary === true;
    out.push({ id, title, updatedAtMs, ...(isPrimary ? { isPrimary: true } : {}) });
  }
  return out.sort((a, b) => {
    if (Boolean(a.isPrimary) !== Boolean(b.isPrimary)) return a.isPrimary ? -1 : 1;
    return b.updatedAtMs - a.updatedAtMs;
  });
}
