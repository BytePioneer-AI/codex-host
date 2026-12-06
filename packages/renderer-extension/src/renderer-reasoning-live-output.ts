import { REASONING_TRANSCRIPT_COMMAND } from "@codexhost/shared-contracts";

import type { RendererMessageTarget } from "./renderer-manual-compaction.js";
import {
  TRANSCRIPT_ITEM_IDS_ATTRIBUTE,
  TRANSCRIPT_ITEM_SELECTOR,
  TRANSCRIPT_TEXT_BODY_SELECTOR,
} from "./renderer-transcript-dom.js";

export const REASONING_LIVE_OUTPUT_ATTRIBUTE = "data-codexhost-reasoning-live-output";
export const REASONING_LIVE_OUTPUT_SELECTOR = `pre[${REASONING_LIVE_OUTPUT_ATTRIBUTE}="true"]`;

const THINKING_COMMAND_LABEL = `$ ${REASONING_TRANSCRIPT_COMMAND}`;
const THINKING_COMMAND_SELECTOR = `[aria-label="${THINKING_COMMAND_LABEL}"]`;
const NATIVE_SCROLLER_CONTENT_SELECTOR = ".whitespace-pre > .w-max";
const ITEM_ID_ATTRIBUTE = "data-codexhost-reasoning-item-id";

const DEFAULT_FLUSH_DELAY_MS = 50;
const DEFAULT_LIVE_TEXT_LIMIT = 16_000;
const DEFAULT_MAX_TRACKED_ITEMS = 64;
const DEFAULT_MAX_UNCONFIRMED_ITEMS = 32;
const MAX_IGNORED_ITEMS = 256;
const MAX_FIBER_DEPTH = 24;

export interface ReasoningTranscriptLiveOutputOptions {
  /** Batching delay in milliseconds before flushing buffered deltas to the DOM. Defaults to 50. */
  flushDelayMs?: number;
  /** Maximum trailing characters retained per tracked item. Defaults to 16000. */
  liveTextLimit?: number;
  /** Maximum confirmed reasoning transcript items tracked concurrently. Defaults to 64. */
  maxTrackedItems?: number;
  /** Maximum unconfirmed command streams retained for mid-turn window reloads. Defaults to 32. */
  maxUnconfirmedItems?: number;
}

interface LiveOutputEntry {
  key: string;
  hostId: string;
  threadId: string;
  turnId: string;
  itemId: string;
  text: string;
}

interface ActiveMirror {
  entryKey: string;
  container: Element;
  pre: HTMLPreElement;
  observer: MutationObserver | null;
}

type ExecCardIdentity =
  | {
      kind: "thinking-in-progress";
      hostId: string;
      threadId: string;
      itemId: string;
    }
  | { kind: "settled" }
  | { kind: "non-thinking" }
  | { kind: "unknown" };

interface OutputHost {
  container: Element;
  mode: "native-scroller" | "body-fallback";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string {
  return typeof value === "string" && value.length > 0 ? value : "";
}

function compositeKey(hostId: string, threadId: string, itemId: string): string {
  return JSON.stringify([hostId, threadId, itemId]);
}

function trimTail(text: string, limit: number): string {
  if (limit <= 0) return "";
  return text.length > limit ? text.slice(text.length - limit) : text;
}

function upsertLru<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function rememberLruKey(set: Set<string>, key: string, limit: number): void {
  if (set.has(key)) set.delete(key);
  set.add(key);
  while (set.size > limit) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

function hasThinkingCommandHeader(body: Element): boolean {
  return body.querySelector(THINKING_COMMAND_SELECTOR) !== null;
}

function readExecCardIdentity(body: Element): ExecCardIdentity {
  const fiberKey = Object.getOwnPropertyNames(body).find((name) =>
    name.startsWith("__reactFiber$"),
  );
  if (!fiberKey) return { kind: "unknown" };

  let fiber: unknown = Reflect.get(body, fiberKey);
  for (let depth = 0; depth < MAX_FIBER_DEPTH && isRecord(fiber); depth += 1) {
    const props = fiber.memoizedProps;
    if (isRecord(props) && isRecord(props.item) && props.item.type === "exec") {
      const item = props.item;
      const cmd = Array.isArray(item.cmd) ? item.cmd : null;
      const isThinking =
        cmd !== null && cmd.length > 0
          ? cmd.length === 1 && cmd[0] === REASONING_TRANSCRIPT_COMMAND
          : hasThinkingCommandHeader(body);
      if (!isThinking) return { kind: "non-thinking" };

      const executionStatus = nonEmptyString(item.executionStatus);
      if (executionStatus && executionStatus !== "inProgress") return { kind: "settled" };

      const itemId = nonEmptyString(item.commandExecutionItemId) || nonEmptyString(item.callId);
      if (!itemId) return { kind: "unknown" };

      return {
        kind: "thinking-in-progress",
        hostId: nonEmptyString(props.hostId),
        threadId: nonEmptyString(props.conversationId),
        itemId,
      };
    }
    fiber = fiber.return;
  }
  return { kind: "unknown" };
}

function resolveOutputHost(body: Element): OutputHost {
  for (const candidate of body.querySelectorAll(NATIVE_SCROLLER_CONTENT_SELECTOR)) {
    if (!candidate.closest(THINKING_COMMAND_SELECTOR)) {
      return { container: candidate, mode: "native-scroller" };
    }
  }
  return { container: body, mode: "body-fallback" };
}

function isMirrorElement(node: Node | null): boolean {
  if (!node) return false;
  if (node.nodeType === 1) {
    return (node as Element).getAttribute(REASONING_LIVE_OUTPUT_ATTRIBUTE) === "true";
  }
  return false;
}

function isInsideMirror(node: Node | null): boolean {
  let current: Node | null = node;
  while (current) {
    if (isMirrorElement(current)) return true;
    current = current.parentNode;
  }
  return false;
}

function isSelfOnlyMutation(record: MutationRecord): boolean {
  if (isInsideMirror(record.target)) return true;
  if (record.type !== "childList") return false;
  const total = record.addedNodes.length + record.removedNodes.length;
  if (total === 0) return false;
  for (const node of record.addedNodes) {
    if (!isMirrorElement(node)) return false;
  }
  for (const node of record.removedNodes) {
    if (!isMirrorElement(node)) return false;
  }
  return true;
}

function hasFallbackNativeText(node: Node): boolean {
  if (node.nodeType === 3) {
    return (node.textContent ?? "").trim().length > 0;
  }
  if (node.nodeType !== 1) return false;
  const element = node as Element;
  if (
    element.getAttribute(REASONING_LIVE_OUTPUT_ATTRIBUTE) === "true" ||
    element.getAttribute("aria-label") === THINKING_COMMAND_LABEL ||
    element.tagName === "BUTTON"
  ) {
    return false;
  }
  for (const child of element.childNodes) {
    if (hasFallbackNativeText(child)) return true;
  }
  return false;
}

function hasNativeOutput(host: OutputHost): boolean {
  if (host.mode === "native-scroller") {
    for (const child of host.container.childNodes) {
      if (isMirrorElement(child)) continue;
      if ((child.textContent ?? "").trim().length > 0) return true;
    }
    return false;
  }
  for (const child of host.container.childNodes) {
    if (hasFallbackNativeText(child)) return true;
  }
  return false;
}

function decodeTargetIds(itemNode: Element): string[] {
  const raw = itemNode.getAttribute(TRANSCRIPT_ITEM_IDS_ATTRIBUTE);
  if (!raw) return [];
  const ids: string[] = [];
  for (const token of raw.split(/\s+/)) {
    if (!token) continue;
    try {
      ids.push(decodeURIComponent(token));
    } catch {
      ids.push(token);
    }
  }
  return ids;
}

function matchesScope(
  entry: LiveOutputEntry,
  scope: { hostId: string; threadId: string; itemId: string },
): boolean {
  if (entry.itemId !== scope.itemId) return false;
  if (entry.hostId && scope.hostId && entry.hostId !== scope.hostId) return false;
  if (entry.threadId && scope.threadId && entry.threadId !== scope.threadId) return false;
  return true;
}

function findEntryByScope(
  map: ReadonlyMap<string, LiveOutputEntry>,
  scope: { hostId: string; threadId: string; itemId: string },
): LiveOutputEntry | null {
  const exact = map.get(compositeKey(scope.hostId, scope.threadId, scope.itemId));
  if (exact) return exact;
  let match: LiveOutputEntry | null = null;
  for (const entry of map.values()) {
    if (!matchesScope(entry, scope)) continue;
    if (match) return null;
    match = entry;
  }
  return match;
}

/**
 * Mirrors live `item/commandExecution/outputDelta` updates into Codex Desktop's
 * running `thinking` transcript cards when Desktop defers live command output
 * and mounts the card without an `outputKey` (such as inside a running activity
 * group's `liveDisclosure`).
 *
 * Scoped exclusively to in-progress `thinking` transcript twins, never mutates
 * React-owned nodes, and yields immediately once native output appears or the
 * item/turn settles.
 */
export function installReasoningTranscriptLiveOutput(
  messages: RendererMessageTarget | null,
  ownerDocument: Document,
  options: ReasoningTranscriptLiveOutputOptions = {},
): () => void {
  if (
    !messages ||
    typeof messages.addEventListener !== "function" ||
    typeof messages.removeEventListener !== "function"
  ) {
    return () => {};
  }

  const ownerWindow = ownerDocument.defaultView;
  const flushDelayMs = Math.max(0, options.flushDelayMs ?? DEFAULT_FLUSH_DELAY_MS);
  const liveTextLimit = Math.max(0, options.liveTextLimit ?? DEFAULT_LIVE_TEXT_LIMIT);
  const maxTrackedItems = Math.max(1, options.maxTrackedItems ?? DEFAULT_MAX_TRACKED_ITEMS);
  const maxUnconfirmedItems = Math.max(
    1,
    options.maxUnconfirmedItems ?? DEFAULT_MAX_UNCONFIRMED_ITEMS,
  );
  const MutationObserverCtor = ownerWindow?.MutationObserver ?? globalThis.MutationObserver;

  const thinkingEntries = new Map<string, LiveOutputEntry>();
  const unconfirmedEntries = new Map<string, LiveOutputEntry>();
  const ignoredCommandKeys = new Set<string>();
  const activeMirrors = new Map<Element, ActiveMirror>();

  let disposed = false;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;

  const removeMirror = (body: Element): void => {
    const mirror = activeMirrors.get(body);
    if (mirror) {
      mirror.observer?.disconnect();
      mirror.pre.remove();
      activeMirrors.delete(body);
    }
    for (const stale of body.querySelectorAll(REASONING_LIVE_OUTPUT_SELECTOR)) {
      stale.remove();
    }
  };

  const removeMirrorsForEntryKey = (entryKey: string): void => {
    for (const [body, mirror] of [...activeMirrors.entries()]) {
      if (mirror.entryKey === entryKey) removeMirror(body);
    }
  };

  const clearFlushTimer = (): void => {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
  };

  const scheduleSync = (): void => {
    if (disposed || flushTimer !== null) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      sync();
    }, flushDelayMs);
  };

  const resolveFallbackEntry = (body: Element): LiveOutputEntry | null => {
    if (!hasThinkingCommandHeader(body)) return null;
    const itemNode = body.closest(TRANSCRIPT_ITEM_SELECTOR);
    if (!itemNode) return null;

    const thinkingBodies = [...itemNode.querySelectorAll(TRANSCRIPT_TEXT_BODY_SELECTOR)].filter(
      hasThinkingCommandHeader,
    );
    if (thinkingBodies.length !== 1 || thinkingBodies[0] !== body) return null;

    const targetIds = decodeTargetIds(itemNode);
    if (targetIds.length === 0) return null;

    let matched: LiveOutputEntry | null = null;
    for (const targetId of targetIds) {
      for (const entry of thinkingEntries.values()) {
        if (entry.itemId !== targetId) continue;
        if (matched && matched.key !== entry.key) return null;
        matched = entry;
      }
    }
    return matched;
  };

  const resolveEntryForBody = (body: Element): LiveOutputEntry | "settled" | null => {
    const identity = readExecCardIdentity(body);
    if (identity.kind === "non-thinking") return null;
    if (identity.kind === "settled") return "settled";
    if (identity.kind === "thinking-in-progress") {
      const confirmed = findEntryByScope(thinkingEntries, identity);
      if (confirmed) return confirmed;
      const unconfirmed = findEntryByScope(unconfirmedEntries, identity);
      if (unconfirmed) {
        // React fiber confirmed this itemId belongs to an in-progress thinking card.
        unconfirmedEntries.delete(unconfirmed.key);
        upsertLru(thinkingEntries, unconfirmed.key, unconfirmed, maxTrackedItems);
        return unconfirmed;
      }
      return null;
    }
    return resolveFallbackEntry(body);
  };

  const upsertMirror = (body: Element, host: OutputHost, entry: LiveOutputEntry): void => {
    const existing = activeMirrors.get(body);
    if (
      existing &&
      existing.container === host.container &&
      existing.pre.parentNode === host.container
    ) {
      existing.entryKey = entry.key;
      if (existing.pre.getAttribute(ITEM_ID_ATTRIBUTE) !== entry.itemId) {
        existing.pre.setAttribute(ITEM_ID_ATTRIBUTE, entry.itemId);
      }
      if (existing.pre.textContent !== entry.text) {
        existing.pre.textContent = entry.text;
      }
      return;
    }

    removeMirror(body);
    const pre = ownerDocument.createElement("pre");
    pre.setAttribute(REASONING_LIVE_OUTPUT_ATTRIBUTE, "true");
    pre.setAttribute(ITEM_ID_ATTRIBUTE, entry.itemId);
    if (host.mode === "native-scroller") {
      pre.style.margin = "0";
      pre.style.font = "inherit";
      pre.style.whiteSpace = "inherit";
      pre.style.overflowWrap = "inherit";
    } else {
      pre.className = "whitespace-pre";
      pre.style.margin = "0";
      pre.style.fontFamily = "inherit";
    }
    pre.textContent = entry.text;
    host.container.append(pre);

    let observer: MutationObserver | null = null;
    if (typeof MutationObserverCtor === "function") {
      observer = new MutationObserverCtor((records) => {
        if (disposed || records.every(isSelfOnlyMutation)) return;
        scheduleSync();
      });
      observer.observe(host.container, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    }

    activeMirrors.set(body, { entryKey: entry.key, container: host.container, pre, observer });
  };

  const sync = (): void => {
    if (disposed) return;

    for (const [body] of [...activeMirrors.entries()]) {
      if (!body.isConnected) removeMirror(body);
    }

    if (thinkingEntries.size === 0 && unconfirmedEntries.size === 0 && activeMirrors.size === 0) {
      return;
    }

    for (const body of ownerDocument.querySelectorAll(TRANSCRIPT_TEXT_BODY_SELECTOR)) {
      const entry = resolveEntryForBody(body);
      if (entry === "settled" || entry === null || entry.text.length === 0) {
        if (activeMirrors.has(body)) removeMirror(body);
        continue;
      }

      const host = resolveOutputHost(body);
      if (hasNativeOutput(host)) {
        removeMirror(body);
        continue;
      }

      upsertMirror(body, host, entry);
    }
  };

  const deleteMatchingEntries = (
    map: Map<string, LiveOutputEntry>,
    predicate: (entry: LiveOutputEntry) => boolean,
  ): void => {
    for (const [key, entry] of [...map.entries()]) {
      if (!predicate(entry)) continue;
      map.delete(key);
      removeMirrorsForEntryKey(key);
    }
  };

  const onMessage = (event: { data?: unknown; source?: unknown }): void => {
    if (disposed) return;
    if (event.source != null && event.source !== messages) return;
    const message = event.data;
    if (
      !isRecord(message) ||
      message.type !== "mcp-notification" ||
      typeof message.method !== "string" ||
      !isRecord(message.params)
    ) {
      return;
    }

    const hostId = nonEmptyString(message.hostId);
    const { method, params } = message;

    if (method === "item/started") {
      const item = params.item;
      if (!isRecord(item) || item.type !== "commandExecution") return;
      const itemId = nonEmptyString(item.id);
      if (!itemId) return;
      const threadId = nonEmptyString(params.threadId);
      const turnId = nonEmptyString(params.turnId);
      const key = compositeKey(hostId, threadId, itemId);

      if (item.command !== REASONING_TRANSCRIPT_COMMAND) {
        rememberLruKey(ignoredCommandKeys, key, MAX_IGNORED_ITEMS);
        unconfirmedEntries.delete(key);
        return;
      }

      ignoredCommandKeys.delete(key);
      const prior = unconfirmedEntries.get(key) ?? thinkingEntries.get(key);
      unconfirmedEntries.delete(key);
      const initialText =
        typeof item.aggregatedOutput === "string" && item.aggregatedOutput.length > 0
          ? item.aggregatedOutput
          : (prior?.text ?? "");
      upsertLru(
        thinkingEntries,
        key,
        {
          key,
          hostId,
          threadId,
          turnId,
          itemId,
          text: trimTail(initialText, liveTextLimit),
        },
        maxTrackedItems,
      );
      if (initialText.length > 0) scheduleSync();
      return;
    }

    if (method === "item/commandExecution/outputDelta") {
      const itemId = nonEmptyString(params.itemId);
      const delta = typeof params.delta === "string" ? params.delta : "";
      if (!itemId || delta.length === 0) return;
      const threadId = nonEmptyString(params.threadId);
      const turnId = nonEmptyString(params.turnId);
      const key = compositeKey(hostId, threadId, itemId);
      if (ignoredCommandKeys.has(key)) return;

      const confirmed = thinkingEntries.get(key);
      if (confirmed) {
        confirmed.text = trimTail(confirmed.text + delta, liveTextLimit);
        if (turnId && !confirmed.turnId) confirmed.turnId = turnId;
        upsertLru(thinkingEntries, key, confirmed, maxTrackedItems);
        scheduleSync();
        return;
      }

      const existing = unconfirmedEntries.get(key);
      const next: LiveOutputEntry = existing
        ? {
            ...existing,
            turnId: existing.turnId || turnId,
            text: trimTail(existing.text + delta, liveTextLimit),
          }
        : {
            key,
            hostId,
            threadId,
            turnId,
            itemId,
            text: trimTail(delta, liveTextLimit),
          };
      upsertLru(unconfirmedEntries, key, next, maxUnconfirmedItems);
      scheduleSync();
      return;
    }

    if (method === "item/completed") {
      const item = params.item;
      const itemId = isRecord(item) ? nonEmptyString(item.id) : nonEmptyString(params.itemId);
      if (!itemId) return;
      const threadId = nonEmptyString(params.threadId);
      const key = compositeKey(hostId, threadId, itemId);
      ignoredCommandKeys.delete(key);
      const scope = { hostId, threadId, itemId };
      deleteMatchingEntries(thinkingEntries, (entry) => matchesScope(entry, scope));
      deleteMatchingEntries(unconfirmedEntries, (entry) => matchesScope(entry, scope));
      return;
    }

    if (method === "turn/completed") {
      const threadId = nonEmptyString(params.threadId);
      const turn = params.turn;
      const turnId = isRecord(turn) ? nonEmptyString(turn.id) : nonEmptyString(params.turnId);
      if (!turnId) return;
      const matchesTurn = (entry: LiveOutputEntry): boolean =>
        entry.turnId === turnId &&
        (!entry.hostId || !hostId || entry.hostId === hostId) &&
        (!entry.threadId || !threadId || entry.threadId === threadId);
      deleteMatchingEntries(thinkingEntries, matchesTurn);
      deleteMatchingEntries(unconfirmedEntries, matchesTurn);
    }
  };

  let rootObserver: MutationObserver | null = null;
  const rootTarget = ownerDocument.body ?? ownerDocument.documentElement;
  if (rootTarget && typeof MutationObserverCtor === "function") {
    rootObserver = new MutationObserverCtor((records) => {
      if (
        disposed ||
        (thinkingEntries.size === 0 && unconfirmedEntries.size === 0 && activeMirrors.size === 0)
      ) {
        return;
      }
      if (records.every(isSelfOnlyMutation)) return;
      scheduleSync();
    });
    rootObserver.observe(rootTarget, { childList: true, subtree: true });
  }

  messages.addEventListener("message", onMessage);

  return () => {
    if (disposed) return;
    disposed = true;
    clearFlushTimer();
    messages.removeEventListener("message", onMessage);
    rootObserver?.disconnect();
    rootObserver = null;
    for (const [body] of [...activeMirrors.entries()]) removeMirror(body);
    thinkingEntries.clear();
    unconfirmedEntries.clear();
    ignoredCommandKeys.clear();
  };
}
