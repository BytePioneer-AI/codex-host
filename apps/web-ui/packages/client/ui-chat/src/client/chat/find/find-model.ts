/**
 * Pure state/coordination helpers for in-conversation full-text search (Cmd/Ctrl+F)
 * and cross-package global search (Cmd+K) message jumps.
 */

export interface RemoteFindMessageHit {
  readonly seq: number;
  readonly messageId?: string;
  readonly role: "user" | "assistant";
  readonly matchCount: number;
}

export interface RemoteFindResult {
  readonly items: readonly RemoteFindMessageHit[];
  readonly totalMatches: number;
}

export interface VirtualFindTarget {
  readonly seq: number;
  readonly messageId?: string;
  readonly role: "user" | "assistant";
  readonly occurrenceInMessage: number;
}

export interface PendingChatMessageJump {
  readonly sessionId: string;
  readonly query: string;
  readonly snippet: string;
  readonly messageId?: string;
  readonly seq?: number;
}

export const CHAT_MESSAGE_JUMP_EVENT = "codexhost:chat-message-jump";

const MAX_PREFILL_CHARS = 120;

/** Fold whitespace and lowercase a query string to match backend `foldSearchText`. */
export function foldFindQuery(raw: string): string {
  return raw.replaceAll("\0", "").replace(/\s+/gu, " ").trim().toLowerCase();
}

/** Step a 0-based active match index with wraparound, returning -1 when there are no matches. */
export function stepFindIndex(current: number, total: number, delta: 1 | -1): number {
  if (total <= 0) return -1;
  if (current < 0 || current >= total) {
    return delta > 0 ? 0 : total - 1;
  }
  return (current + delta + total) % total;
}

/**
 * Resolve a flat 0-based match index across per-message hit counts into a concrete message
 * target (`seq`, optional `messageId`) and 0-based `occurrenceInMessage`.
 */
export function resolveVirtualTarget(
  items: readonly RemoteFindMessageHit[],
  flatIndex: number,
): VirtualFindTarget | null {
  if (flatIndex < 0) return null;
  let remaining = flatIndex;
  for (const item of items) {
    if (item.matchCount <= 0) continue;
    if (remaining < item.matchCount) {
      return {
        seq: item.seq,
        ...(item.messageId !== undefined ? { messageId: item.messageId } : {}),
        role: item.role,
        occurrenceInMessage: remaining,
      };
    }
    remaining -= item.matchCount;
  }
  return null;
}

/** Return the first flat match index belonging to a given `messageId` or `seq`, or -1 if absent. */
export function findVirtualIndexForMessage(
  items: readonly RemoteFindMessageHit[],
  target: { readonly seq?: number; readonly messageId?: string },
): number {
  let offset = 0;
  for (const item of items) {
    if (item.matchCount <= 0) continue;
    const idMatch =
      typeof target.messageId === "string" &&
      target.messageId.length > 0 &&
      item.messageId === target.messageId;
    const seqMatch = typeof target.seq === "number" && item.seq === target.seq;
    if (idMatch || seqMatch) return offset;
    offset += item.matchCount;
  }
  return -1;
}

/** True when navigating to `targetSeq` requires paging older history from the backend. */
export function needsHistoryLoadForSeq(
  hasMore: boolean,
  firstSeq: number | null,
  targetSeq: number,
): boolean {
  if (!hasMore) return false;
  return firstSeq === null || targetSeq < firstSeq;
}

/**
 * Sanitize a DOM text selection for Cmd/Ctrl+F prefill: reject empty, multiline, or overly
 * long selections so opening the find bar never dumps paragraphs into the search box.
 */
export function extractSelectionPrefill(text: string): string | null {
  if (/[\r\n]/u.test(text)) return null;
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_PREFILL_CHARS) return null;
  return trimmed;
}

/**
 * Match strictly Cmd+F on macOS or Ctrl+F on Windows/Linux.
 * Never intercepts Shift (Cmd+Shift+F / Ctrl+Shift+F) or Alt combinations.
 */
export function isFindShortcutEvent(
  event: {
    readonly key: string;
    readonly code?: string;
    readonly metaKey: boolean;
    readonly ctrlKey: boolean;
    readonly shiftKey: boolean;
    readonly altKey: boolean;
  },
  isMac: boolean,
): boolean {
  if (event.shiftKey || event.altKey) return false;
  const isF = event.code === "KeyF" || event.key.toLowerCase() === "f";
  if (!isF) return false;
  return isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
}

/**
 * Match standard next/previous find shortcuts while the Find Bar is open:
 * - macOS: `Cmd+G` / `Shift+Cmd+G`, or `F3` / `Shift+F3`
 * - Windows/Linux: `Ctrl+G` / `Shift+Ctrl+G`, or `F3` / `Shift+F3`
 * Returns `1` (next), `-1` (previous), or `0` (not a find-step shortcut).
 */
export function isFindNextShortcutEvent(
  event: {
    readonly key: string;
    readonly code?: string;
    readonly metaKey: boolean;
    readonly ctrlKey: boolean;
    readonly shiftKey: boolean;
    readonly altKey: boolean;
  },
  isMac: boolean,
): 1 | -1 | 0 {
  if (event.altKey) return 0;
  const primary = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  const isG = event.code === "KeyG" || event.key.toLowerCase() === "g";
  if (primary && isG) {
    return event.shiftKey ? -1 : 1;
  }
  if (!event.metaKey && !event.ctrlKey && event.key === "F3") {
    return event.shiftKey ? -1 : 1;
  }
  return 0;
}

function generateRpcId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `find-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Query the backend single-session SQLite FTS/literal search endpoint (`session/findIn`). */
export async function fetchSessionFindIn(
  sessionId: string,
  query: string,
  signal: AbortSignal,
): Promise<RemoteFindResult> {
  const response = await fetch("api/session/findIn", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    signal,
    body: JSON.stringify({
      type: "client-request",
      rpcId: generateRpcId(),
      method: "session/findIn",
      payload: { args: { request: { sessionId, query } } },
    }),
  });
  if (!response.ok) {
    throw new Error(`HTTP ${String(response.status)}`);
  }
  const envelope = (await response.json()) as {
    result?:
      | {
          ok: true;
          value?: {
            items?: readonly RemoteFindMessageHit[];
            totalMatches?: number;
          };
        }
      | { ok: false; error?: { message?: string } };
  };
  if (!envelope.result?.ok) {
    throw new Error(envelope.result?.error?.message ?? "Session find failed");
  }
  const rawItems = Array.isArray(envelope.result.value?.items) ? envelope.result.value.items : [];
  const items = rawItems.filter(
    (item): item is RemoteFindMessageHit =>
      typeof item?.seq === "number" &&
      Number.isFinite(item.seq) &&
      typeof item?.matchCount === "number" &&
      item.matchCount > 0 &&
      (item.role === "user" || item.role === "assistant"),
  );
  const totalMatches =
    typeof envelope.result.value?.totalMatches === "number" &&
    Number.isFinite(envelope.result.value.totalMatches)
      ? envelope.result.value.totalMatches
      : items.reduce((sum, item) => sum + item.matchCount, 0);
  return { items, totalMatches };
}

const PENDING_JUMP_KEY = "__codexhostPendingChatMessageJump";

function pendingJumpHost(): Record<string, unknown> | undefined {
  return typeof globalThis !== "undefined"
    ? (globalThis as unknown as Record<string, unknown>)
    : undefined;
}

/**
 * Queue and announce a message jump request (used by Cmd+K global search) so an already-mounted
 * or about-to-mount ChatView for `sessionId` loads history on demand and highlights the match.
 */
export function dispatchChatMessageJump(jump: PendingChatMessageJump): void {
  const host = pendingJumpHost();
  if (host !== undefined) {
    host[PENDING_JUMP_KEY] = jump;
  }
  if (typeof window !== "undefined" && typeof CustomEvent !== "undefined") {
    window.dispatchEvent(
      new CustomEvent<PendingChatMessageJump>(CHAT_MESSAGE_JUMP_EVENT, { detail: jump }),
    );
  }
}

/** Consume any pending jump queued for `sessionId`. */
export function consumeChatMessageJump(sessionId: string): PendingChatMessageJump | null {
  const host = pendingJumpHost();
  if (host === undefined) return null;
  const pending = host[PENDING_JUMP_KEY] as PendingChatMessageJump | undefined;
  if (pending === undefined || pending.sessionId !== sessionId) return null;
  delete host[PENDING_JUMP_KEY];
  return pending;
}
