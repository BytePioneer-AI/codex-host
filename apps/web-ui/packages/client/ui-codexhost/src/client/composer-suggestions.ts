import type { ComposerSuggestion, ComposerSuggestionInput } from "@codexhost/shared-contracts";
import { COMPOSER_SUGGESTION_PATH } from "@codexhost/shared-contracts/constants";

export type Mode = "off" | "manual" | "auto";
const modeKey = "codexhost.composer-suggestions.mode.v1";
const listeners = new Set<() => void>();
let temporary: Mode | undefined;

export function readMode(): Mode {
  if (temporary) return temporary;
  try {
    const mode = localStorage.getItem(modeKey);
    return mode === "off" || mode === "auto" ? mode : "manual";
  } catch {
    return "manual";
  }
}
export function setMode(mode: Mode) {
  try {
    localStorage.setItem(modeKey, mode);
    temporary = undefined;
  } catch {
    temporary = mode;
  }
  for (const listener of listeners) listener();
}
export function subscribeMode(listener: () => void) {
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
