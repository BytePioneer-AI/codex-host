/** The page's next-message suggestion switch; the settings and every outbound message read it here. */
export const COMPOSER_SUGGESTIONS_STORAGE_KEY = "codexhost.composer-suggestions.enabled.v1";

/** Keeps the switch until the page is reloaded if the browser denies storage. */
let fallback = false;

/** Off by default because a suggestion may use model quota. */
export function composerSuggestionsEnabled(): boolean {
  try {
    return globalThis.localStorage.getItem(COMPOSER_SUGGESTIONS_STORAGE_KEY) === "true";
  } catch {
    return fallback;
  }
}

export function storeComposerSuggestionsEnabled(enabled: boolean): void {
  fallback = enabled;
  try {
    globalThis.localStorage.setItem(COMPOSER_SUGGESTIONS_STORAGE_KEY, String(enabled));
  } catch {
    // Restricted browser context.
  }
}
