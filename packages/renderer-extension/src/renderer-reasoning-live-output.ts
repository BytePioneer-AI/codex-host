import { REASONING_TRANSCRIPT_COMMAND } from "@codexhost/shared-contracts";

import {
  TRANSCRIPT_ITEM_IDS_ATTRIBUTE,
  TRANSCRIPT_ITEM_SELECTOR,
  TRANSCRIPT_TEXT_BODY_SELECTOR,
} from "./renderer-transcript-dom.js";
import type { RendererMessageTarget } from "./renderer-manual-compaction.js";

export type { RendererMessageTarget };

interface OutputDeltaParams {
  itemId: string;
  delta: string;
}

const LIVE_OUTPUT_ATTRIBUTE = "data-codexhost-reasoning-live-output";
const DEFAULT_LIVE_TEXT_LIMIT = 8_000;
const MAX_TRACKED_ITEMS = 64;
const FLUSH_DELAY_MS = 50;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNotification(message: unknown, method: string): message is { params: unknown } {
  return isRecord(message) && message.type === "mcp-notification" && message.method === method;
}

function deltaParams(message: unknown): OutputDeltaParams | null {
  if (!isNotification(message, "item/commandExecution/outputDelta")) return null;
  const params = message.params;
  if (!isRecord(params)) return null;
  if (typeof params.itemId !== "string" || typeof params.delta !== "string") return null;
  if (params.delta.length === 0) return null;
  return { itemId: params.itemId, delta: params.delta };
}

function completedItemId(message: unknown): string | null {
  if (!isNotification(message, "item/completed")) return null;
  const params = message.params;
  if (!isRecord(params)) return null;
  const id = isRecord(params.item) ? params.item.id : params.itemId;
  return typeof id === "string" ? id : null;
}

function injectedNodes(ownerDocument: Document): HTMLElement[] {
  return [...ownerDocument.querySelectorAll(`[${LIVE_OUTPUT_ATTRIBUTE}="true"]`)].filter(
    (node): node is HTMLElement => node instanceof HTMLElement,
  );
}

function commandHeaderSelector(): string {
  return `[aria-label="$ ${REASONING_TRANSCRIPT_COMMAND}"]`;
}

/**
 * Visible native text of the shell body, excluding the injected live-output
 * node and the `$ thinking` command header (real Desktop renders visible
 * "$ thinking" text inside the header element — it is not transcript output).
 */
function nativeTextOf(body: Element): string {
  const headers = [...body.querySelectorAll(commandHeaderSelector())];
  const isHeaderRoot = (node: Node): boolean =>
    node instanceof HTMLElement &&
    (headers.some((header) => header === node || header.contains(node)) ||
      headers.some((header) => node.contains(header)));
  return [...body.childNodes]
    .filter((node) => {
      if (node instanceof HTMLElement && node.hasAttribute(LIVE_OUTPUT_ATTRIBUTE)) return false;
      return !isHeaderRoot(node);
    })
    .map((node) => node.textContent ?? "")
    .join("")
    .trim();
}

/**
 * Desktop 26.1123 defers live Command Execution output behind an explicit
 * "details opened" flag and drops the output changes of Items nested in an
 * activity group, so a Harness Reasoning transcript twin renders empty while
 * the Turn runs (BytePioneer-AI/codex-host#1677). The Host projection is fine:
 * the Renderer window receives every `item/commandExecution/outputDelta`, only
 * the native card refuses to display it.
 *
 * This mirrors the streamed deltas into the empty thinking card's shell body.
 * Native rendering stays in charge as soon as it has text of its own, and the
 * injected node is removed when the Item completes, so finished Turns keep
 * Desktop's own transcript rendering.
 */
export function installReasoningTranscriptLiveOutput(
  messages: RendererMessageTarget,
  ownerDocument: Document,
  options: { liveTextLimit?: number } = {},
): () => void {
  const limit = Math.max(1, options.liveTextLimit ?? DEFAULT_LIVE_TEXT_LIMIT);
  const liveText = new Map<string, string>();
  const dirty = new Set<string>();
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let flushScheduled = false;
  let disposed = false;

  const schedule = (): void => {
    if (flushScheduled) return;
    flushScheduled = true;
    const run = (): void => {
      flushScheduled = false;
      flushTimer = null;
      flush();
    };
    flushTimer = setTimeout(run, FLUSH_DELAY_MS);
  };

  // One thinking card per transcript Item node, resolved across every shell
  // body in the group so ordinary commands earlier in the same group cannot
  // shadow the thinking card. Multiple thinking cards in one group are
  // ambiguous — skip rather than risk writing into the wrong card.
  const reasoningBodyFor = (itemId: string): HTMLElement | null => {
    for (const node of ownerDocument.querySelectorAll(TRANSCRIPT_ITEM_SELECTOR)) {
      const ids = node.getAttribute(TRANSCRIPT_ITEM_IDS_ATTRIBUTE) ?? "";
      if (!ids.split(/\s+/u).includes(itemId)) continue;
      const header = commandHeaderSelector();
      const bodies = [...node.querySelectorAll(TRANSCRIPT_TEXT_BODY_SELECTOR)].filter(
        (candidate): candidate is HTMLElement =>
          candidate instanceof HTMLElement && candidate.querySelector(header) !== null,
      );
      if (bodies.length !== 1) return null;
      const [body] = bodies;
      return body ?? null;
    }
    return null;
  };

  const upsert = (body: HTMLElement, itemId: string, text: string): void => {
    const existing = body.querySelector(`[${LIVE_OUTPUT_ATTRIBUTE}="true"]`);
    if (existing instanceof HTMLElement && existing.dataset.itemId === itemId) {
      // Identical text would still fire the MutationObserver below.
      if (existing.textContent !== text) existing.textContent = text;
      return;
    }
    const pre = ownerDocument.createElement("pre");
    pre.setAttribute(LIVE_OUTPUT_ATTRIBUTE, "true");
    pre.dataset.itemId = itemId;
    // Reuse the card's own transcript class so Appearance's "Wrap thinking
    // text" soft-wrap setting applies to the injected node too.
    pre.className = "whitespace-pre";
    pre.textContent = text;
    body.append(pre);
  };

  const flush = (): void => {
    if (disposed) return;
    for (const injected of injectedNodes(ownerDocument)) {
      const itemId = injected.dataset.itemId;
      if (itemId === undefined || liveText.has(itemId)) continue;
      injected.remove();
    }
    const pending: string[] = [];
    for (const itemId of dirty) {
      const text = liveText.get(itemId);
      if (text === undefined) continue;
      const body = reasoningBodyFor(itemId);
      if (!body) {
        // Card not mounted yet (collapsed by default, or the user entered the
        // Thread mid-Turn): keep the item pending so the observer below can
        // flush it as soon as the DOM appears.
        pending.push(itemId);
        continue;
      }
      const native = nativeTextOf(body);
      if (native.length > 0) {
        // Native output made it through after all; never fight Desktop for the lane.
        body.querySelector(`[${LIVE_OUTPUT_ATTRIBUTE}="true"]`)?.remove();
        liveText.delete(itemId);
        continue;
      }
      upsert(body, itemId, text);
    }
    dirty.clear();
    for (const itemId of pending) dirty.add(itemId);
  };

  const observer = new MutationObserver((records) => {
    if (disposed) return;
    // Ignore mutations the mirror itself causes (its own injected nodes).
    const relevant = records.some((record) =>
      [...record.addedNodes, ...record.removedNodes].some(
        (node) => !(node instanceof HTMLElement && node.hasAttribute(LIVE_OUTPUT_ATTRIBUTE)),
      ),
    );
    if (!relevant) return;
    for (const itemId of liveText.keys()) dirty.add(itemId);
    schedule();
  });
  const observeTarget = ownerDocument.body ?? ownerDocument.documentElement;
  if (observeTarget) {
    observer.observe(observeTarget, { childList: true, subtree: true });
  }

  const listener = (event: { data?: unknown; source?: unknown }): void => {
    if (disposed) return;
    // Desktop's main process posts these notifications without a window source.
    if (event.source != null && event.source !== messages) return;
    const delta = deltaParams(event.data);
    if (delta) {
      const previous = liveText.get(delta.itemId) ?? "";
      const text = (previous + delta.delta).slice(-limit);
      // Re-insert so the map stays LRU-ordered by recency: an unrelated
      // Thread's ordinary command output cannot evict a still-streaming
      // reasoning item.
      liveText.delete(delta.itemId);
      liveText.set(delta.itemId, text);
      if (liveText.size > MAX_TRACKED_ITEMS) {
        for (const key of liveText.keys()) {
          if (key === delta.itemId || dirty.has(key)) continue;
          const injected = ownerDocument.querySelector(
            `[${LIVE_OUTPUT_ATTRIBUTE}="true"][data-item-id="${key}"]`,
          );
          // Keep items whose mirror is already on screen or still waiting for
          // a card to mount; evict the oldest fully-displayed entry instead.
          if (injected instanceof HTMLElement) continue;
          liveText.delete(key);
          break;
        }
      }
      dirty.add(delta.itemId);
      schedule();
      return;
    }
    const completed = completedItemId(event.data);
    if (completed !== null) {
      liveText.delete(completed);
      dirty.add(completed);
      schedule();
    }
  };

  messages.addEventListener("message", listener);
  return () => {
    if (disposed) return;
    disposed = true;
    observer.disconnect();
    if (flushTimer !== null) clearTimeout(flushTimer);
    messages.removeEventListener("message", listener);
    for (const injected of injectedNodes(ownerDocument)) injected.remove();
    liveText.clear();
    dirty.clear();
  };
}
