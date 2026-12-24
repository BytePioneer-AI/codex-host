import { COMPOSER_SUGGESTION_METHOD, type ComposerSuggestion } from "@codexhost/shared-contracts";

const STORAGE_KEY = "codexhost.composer-suggestions.enabled.v1";

const listeners = new Set<() => void>();
const suggestions = new Map<string, ComposerSuggestion>();
let fallbackEnabled: boolean | undefined;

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

/** Best-effort subscription RPC; Runtime generates on Turn completion and publishes on the live event stream. */
export async function updateComposerSuggestionSubscription(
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
        params: { threadId, action },
      }),
      ...(signal === undefined ? {} : { signal }),
    });
  } catch {
    // Suggestions are optional; a lost response must not surface as an error.
  }
}
