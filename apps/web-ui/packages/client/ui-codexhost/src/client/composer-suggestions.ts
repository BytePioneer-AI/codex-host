import { COMPOSER_SUGGESTION_METHOD, type ComposerSuggestion } from "@codexhost/shared-contracts";

const STORAGE_KEY = "codexhost.composer-suggestions.enabled.v1";

const CONSUMER_ID = Symbol.for("codexhost.composer-suggestion.consumer.v1");

const listeners = new Set<() => void>();
const suggestions = new Map<string, ComposerSuggestion>();
const activeThreads = new Set<string>();
let fallbackEnabled: boolean | undefined;
let feedAbort: AbortController | undefined;
let feedReady = false;
let feedTimer: ReturnType<typeof setTimeout> | undefined;
let feedBackoffMs = 1_000;

/** Per-document consumer id shared with the `/api/ch/v1/events` stream lifecycle. */
export function composerSuggestionConsumerId(): string {
  if (typeof document !== "undefined") {
    const holder = document as Document & { [CONSUMER_ID]?: string };
    holder[CONSUMER_ID] ??=
      globalThis.crypto?.randomUUID?.() ?? `composer-${Math.random().toString(36).slice(2)}`;
    return holder[CONSUMER_ID];
  }
  return "composer-ssr";
}

function notify(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // Isolate subscriber errors.
    }
  }
}

/** Opt-in composer suggestions; disabled by default because sampling may consume model quota. */
export function composerSuggestionsEnabled(): boolean {
  if (typeof window === "undefined") return fallbackEnabled ?? false;
  try {
    return window.localStorage.getItem(STORAGE_KEY) === "true";
  } catch {
    return fallbackEnabled ?? false;
  }
}

export function setComposerSuggestionsEnabled(enabled: boolean): void {
  fallbackEnabled = enabled;
  try {
    if (typeof window !== "undefined") {
      window.localStorage.setItem(STORAGE_KEY, enabled ? "true" : "false");
    }
  } catch {
    // Ignore storage errors in restricted browser contexts.
  }
  notify();
}

export function subscribeComposerSuggestions(listener: () => void): () => void {
  listeners.add(listener);
  const onStorage = (event: StorageEvent): void => {
    if (event.key === null || event.key === STORAGE_KEY) notify();
  };
  if (typeof window !== "undefined") window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    if (typeof window !== "undefined") window.removeEventListener("storage", onStorage);
  };
}

async function postSubscription(
  threadId: string,
  action: "subscribe" | "unsubscribe",
  signal?: AbortSignal,
): Promise<void> {
  try {
    await fetch("api/ch/v1/rpc", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        method: COMPOSER_SUGGESTION_METHOD,
        params: { threadId, consumerId: composerSuggestionConsumerId(), action },
      }),
      ...(signal === undefined ? {} : { signal }),
    });
  } catch {
    // Suggestions are optional; a lost response must not surface as an error.
  }
}

function subscribeAllActive(): void {
  for (const threadId of activeThreads) void postSubscription(threadId, "subscribe");
}

function scheduleFeedReconnect(): void {
  if (feedTimer !== undefined || activeThreads.size === 0) return;
  const delay = feedBackoffMs;
  feedBackoffMs = Math.min(feedBackoffMs * 2, 10_000);
  feedTimer = setTimeout(() => {
    feedTimer = undefined;
    if (activeThreads.size > 0) void connectFeed();
  }, delay);
}

async function connectFeed(): Promise<void> {
  if (activeThreads.size === 0 || feedAbort !== undefined) return;
  const controller = new AbortController();
  feedAbort = controller;
  const params = new URLSearchParams({ consumerId: composerSuggestionConsumerId() });
  try {
    const response = await fetch(`api/ch/v1/events?${params.toString()}`, {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      headers: { accept: "application/x-ndjson" },
      signal: controller.signal,
    });
    if (!response.ok || response.body === null)
      throw new Error("Composer suggestion feed unavailable");
    feedBackoffMs = 1_000;
    feedReady = true;
    subscribeAllActive();
    const reader = response.body.getReader();
    for (;;) {
      const { done } = await reader.read();
      if (done) break;
    }
  } catch {
    // Aborted or disconnected; fall through to reconnect when threads remain active.
  }
  if (controller.signal.aborted) return;
  feedAbort = undefined;
  feedReady = false;
  scheduleFeedReconnect();
}

function closeFeed(): void {
  if (feedTimer !== undefined) {
    clearTimeout(feedTimer);
    feedTimer = undefined;
  }
  feedBackoffMs = 1_000;
  feedReady = false;
  const controller = feedAbort;
  feedAbort = undefined;
  controller?.abort();
}

/** Test helper: clears active Threads and closes the dedicated lifecycle stream. */
export function resetComposerSuggestionStreamForTest(): void {
  activeThreads.clear();
  closeFeed();
}

export function composerSuggestionFor(threadId: string): ComposerSuggestion | undefined {
  return suggestions.get(threadId);
}

export function setComposerSuggestion(suggestion: ComposerSuggestion): void {
  suggestions.set(suggestion.threadId, suggestion);
  notify();
}

export function clearComposerSuggestion(threadId: string): void {
  if (suggestions.delete(threadId)) notify();
}

export function clearAllComposerSuggestions(): void {
  if (suggestions.size === 0) return;
  suggestions.clear();
  notify();
}

/** Updates the page's active Thread eligibility and owns its dedicated lifecycle stream. */
export async function updateComposerSuggestionSubscription(
  threadId: string,
  action: "subscribe" | "unsubscribe",
  signal?: AbortSignal,
): Promise<void> {
  if (action === "unsubscribe") {
    activeThreads.delete(threadId);
    await postSubscription(threadId, "unsubscribe", signal);
    if (activeThreads.size === 0) closeFeed();
    return;
  }
  if (activeThreads.has(threadId)) return;
  activeThreads.add(threadId);
  if (feedReady) await postSubscription(threadId, "subscribe", signal);
  else void connectFeed();
}
