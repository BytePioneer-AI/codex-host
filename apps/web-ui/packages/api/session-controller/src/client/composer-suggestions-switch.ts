import { COMPOSER_SUGGESTIONS_STORAGE_KEY } from "@codexhost/shared-contracts/constants";

/** Whether this page shows next-message suggestions, sampled for one outbound prompt. */
export function composerSuggestionsSwitchedOn(): boolean {
  try {
    return globalThis.localStorage.getItem(COMPOSER_SUGGESTIONS_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}
