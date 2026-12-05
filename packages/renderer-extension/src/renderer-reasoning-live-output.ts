import { REASONING_TRANSCRIPT_COMMAND } from "@codexhost/shared-contracts";

import {
  TRANSCRIPT_ITEM_IDS_ATTRIBUTE,
  TRANSCRIPT_ITEM_SELECTOR,
  TRANSCRIPT_TEXT_BODY_SELECTOR,
} from "./renderer-transcript-dom.js";

export interface RendererMessageTarget {
  addEventListener(
    type: "message",
    listener: (event: { data: unknown; source: unknown }) => void,
  ): void;
  removeEventListener(
    type: "message",
    listener: (event: { data: unknown; source: unknown }) => void,
  ): void;
}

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

function nativeTextOf(body: Element): string {
  return [...body.childNodes]
    .filter((node) => !(node instanceof HTMLElement && node.hasAttribute(LIVE_OUTPUT_ATTRIBUTE)))
    .map((node) => node.textContent ?? "")
    .join("");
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
  let flushScheduled = false;
  let disposed = false;

  const schedule = (): void => {
    if (flushScheduled) return;
    flushScheduled = true;
    const run = (): void => {
      flushScheduled = false;
      flush();
    };
    setTimeout(run, FLUSH_DELAY_MS);
  };

  const reasoningBodyFor = (itemId: string): HTMLElement | null => {
    for (const node of ownerDocument.querySelectorAll(TRANSCRIPT_ITEM_SELECTOR)) {
      const ids = node.getAttribute(TRANSCRIPT_ITEM_IDS_ATTRIBUTE) ?? "";
      if (!ids.split(/\s+/u).includes(itemId)) continue;
      const body = node.querySelector(TRANSCRIPT_TEXT_BODY_SELECTOR);
      if (!(body instanceof HTMLElement)) return null;
      // Scope to the transcript twin, never to ordinary command output.
      if (!body.querySelector(`[aria-label="$ ${REASONING_TRANSCRIPT_COMMAND}"]`)) return null;
      return body;
    }
    return null;
  };

  const upsert = (body: HTMLElement, itemId: string, text: string): void => {
    const existing = body.querySelector(`[${LIVE_OUTPUT_ATTRIBUTE}="true"]`);
    if (existing instanceof HTMLElement && existing.dataset.itemId === itemId) {
      existing.textContent = text;
      return;
    }
    const pre = ownerDocument.createElement("pre");
    pre.setAttribute(LIVE_OUTPUT_ATTRIBUTE, "true");
    pre.dataset.itemId = itemId;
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
    for (const itemId of dirty) {
      const text = liveText.get(itemId);
      if (text === undefined) continue;
      const body = reasoningBodyFor(itemId);
      if (!body) continue;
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
  };

  const listener = (event: { data: unknown; source: unknown }): void => {
    if (disposed) return;
    // Desktop's main process posts these notifications without a window source.
    if (event.source != null && event.source !== messages) return;
    const delta = deltaParams(event.data);
    if (delta) {
      const previous = liveText.get(delta.itemId) ?? "";
      liveText.set(delta.itemId, (previous + delta.delta).slice(-limit));
      if (liveText.size > MAX_TRACKED_ITEMS) {
        const oldest = liveText.keys().next();
        if (!oldest.done && oldest.value !== delta.itemId) liveText.delete(oldest.value);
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
    messages.removeEventListener("message", listener);
    for (const injected of injectedNodes(ownerDocument)) injected.remove();
    liveText.clear();
    dirty.clear();
  };
}
