import type { ComposerSuggestion, ComposerSuggestionInput } from "@codexhost/shared-contracts";
import { COMPOSER_SUGGESTION_PATH } from "@codexhost/shared-contracts/constants";

// Preserve an explicit opt-in from the previous three-way setting. Manual stays off.
const modeKey = "codexhost.composer-suggestions.mode.v1";
const listeners = new Set<() => void>();
let temporary: boolean | undefined;

export function suggestionsEnabled(): boolean {
  if (temporary !== undefined) return temporary;
  try {
    return localStorage.getItem(modeKey) === "auto";
  } catch {
    return false;
  }
}

export function setSuggestionsEnabled(enabled: boolean) {
  try {
    localStorage.setItem(modeKey, enabled ? "auto" : "off");
    temporary = undefined;
  } catch {
    temporary = enabled;
  }
  for (const listener of listeners) listener();
}

export function subscribeSuggestions(listener: () => void) {
  listeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

export type Ready = Extract<ComposerSuggestion, { status: "ready" }>;

/** The visible draft can outlive the Host's short cache. Its account and turn must still match. */
export function canUseSuggestion(visible: Ready, current: ComposerSuggestion): boolean {
  return (
    (current.status === "ready" || current.status === "idle" || current.status === "skipped") &&
    current.scope === visible.scope &&
    current.sourceTurnId === visible.sourceTurnId
  );
}

/** A menu pick may retry one known empty result. A ready or pending result is only observed. */
export function suggestionRequest(
  threadId: string,
  result: ComposerSuggestion,
  manual: boolean,
): ComposerSuggestionInput | undefined {
  if (result.status === "idle") {
    return { threadId, action: "generate", scope: result.scope, sourceTurnId: result.sourceTurnId };
  }
  if (manual && (result.status === "skipped" || result.status === "failed")) {
    const { scope, sourceTurnId, revision } = result;
    return { threadId, action: "retry", scope, sourceTurnId, revision };
  }
}

export async function requestSuggestion(
  input: ComposerSuggestionInput,
  signal: AbortSignal,
): Promise<ComposerSuggestion> {
  const { threadId, ...params } = input;
  try {
    const response = await fetch(COMPOSER_SUGGESTION_PATH.slice(1), {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: threadId, ...params }),
      signal,
    });
    if (response.status === 403 || response.status === 404) return { status: "unsupported" };
    if (response.ok) {
      const value = (await response.json()) as ComposerSuggestion;
      if (value && typeof value.status === "string") return value;
    }
  } catch {
    /* A lost response must never repeat a billable action. */
  }
  return { status: "unavailable" };
}
