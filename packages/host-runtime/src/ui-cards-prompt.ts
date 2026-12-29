import type { StoredThreadRecordV1 } from "@codexhost/mapping-store";

import { withInjectedText, type InjectedTurnText } from "./external-thread-side-chat.js";
import {
  HOST_SKILLS_PROMPT_CLOSE,
  HOST_SKILLS_PROMPT_OPEN,
  LEGACY_SIDEBAR_BROWSER_PROMPT_CLOSE,
  LEGACY_SIDEBAR_BROWSER_PROMPT_OPEN,
  LEGACY_UI_CARDS_PROMPT_CLOSE,
  LEGACY_UI_CARDS_PROMPT_OPEN,
  formatGroupUiCardsRule,
  formatHostSkillsPrompt,
  hasHostSkillPromptEntry,
  mergeDeveloperInstructionsWithHostSkills,
} from "./host-skills-prompt.js";
import type { UiCardsSkillLocationOptions } from "./ui-cards-skill.js";

export const UI_CARDS_PROMPT_OPEN = LEGACY_UI_CARDS_PROMPT_OPEN;
export const UI_CARDS_PROMPT_CLOSE = LEGACY_UI_CARDS_PROMPT_CLOSE;
export { formatGroupUiCardsRule };

/**
 * First-turn `<codexhost_skills>` entry carrying `codexhost-ui`: points dynamically to the
 * native OS absolute path of the private `codexhost-ui` Skill with natural trigger and
 * exclusion boundaries.
 */
export function formatUiCardsFirstTurnPrompt(options: UiCardsSkillLocationOptions = {}): string {
  return formatHostSkillsPrompt({ ...options, uiCards: true })!;
}

/** Merge the `codexhost-ui` skill into official Codex `developerInstructions` once. */
export function appendUiCardsDeveloperInstructions(
  existing: unknown,
  options: UiCardsSkillLocationOptions = {},
): string {
  return mergeDeveloperInstructionsWithHostSkills(existing, { ...options, uiCards: true })!;
}

const ROLE_BLOCK_OPEN = "<codexhost_role ";
const ROLE_BLOCK_CLOSE = "</codexhost_role>";

function matchManagedSimpleBlock(value: string, cursor: number): number | null {
  if (value.startsWith(HOST_SKILLS_PROMPT_OPEN, cursor)) {
    const closeIndex = value.indexOf(
      HOST_SKILLS_PROMPT_CLOSE,
      cursor + HOST_SKILLS_PROMPT_OPEN.length,
    );
    return closeIndex === -1 ? null : closeIndex + HOST_SKILLS_PROMPT_CLOSE.length;
  }
  if (value.startsWith(UI_CARDS_PROMPT_OPEN, cursor)) {
    const closeIndex = value.indexOf(UI_CARDS_PROMPT_CLOSE, cursor + UI_CARDS_PROMPT_OPEN.length);
    return closeIndex === -1 ? null : closeIndex + UI_CARDS_PROMPT_CLOSE.length;
  }
  if (value.startsWith(LEGACY_SIDEBAR_BROWSER_PROMPT_OPEN, cursor)) {
    const closeIndex = value.indexOf(
      LEGACY_SIDEBAR_BROWSER_PROMPT_CLOSE,
      cursor + LEGACY_SIDEBAR_BROWSER_PROMPT_OPEN.length,
    );
    return closeIndex === -1 ? null : closeIndex + LEGACY_SIDEBAR_BROWSER_PROMPT_CLOSE.length;
  }
  return null;
}

function isManagedUiTail(value: string, start: number): boolean {
  let cursor = start;
  let blocks = 0;
  while (cursor < value.length) {
    while (cursor < value.length && /\s/u.test(value[cursor]!)) cursor += 1;
    if (cursor >= value.length) break;
    const next = matchManagedSimpleBlock(value, cursor);
    if (next === null) return false;
    cursor = next;
    blocks += 1;
  }
  return blocks > 0 || value.slice(start).trim().length === 0;
}

/**
 * Validate official Codex `developerInstructions` restored across native thread resume.
 * Accepts managed `<codexhost_role ...>...</codexhost_role>`, `<codexhost_skills>...</codexhost_skills>`,
 * `<codexhost_ui>...</codexhost_ui>`, `<codexhost_browser>...</codexhost_browser>`, or a
 * whitespace-separated combination of those managed blocks with no unmanaged outer text. Role
 * bodies may contain literal `</codexhost_role>` text, so closing boundaries are matched against
 * a valid trailing managed block or end of string.
 */
export function isManagedOfficialDeveloperInstructions(value: string): boolean {
  let cursor = 0;
  while (cursor < value.length && /\s/u.test(value[cursor]!)) cursor += 1;
  if (cursor >= value.length) return false;

  if (value.startsWith(ROLE_BLOCK_OPEN, cursor)) {
    const openEnd = value.indexOf(">", cursor + ROLE_BLOCK_OPEN.length);
    if (openEnd === -1) return false;
    let searchFrom = openEnd + 1;
    while (searchFrom <= value.length) {
      const closeIndex = value.indexOf(ROLE_BLOCK_CLOSE, searchFrom);
      if (closeIndex === -1) return false;
      const after = closeIndex + ROLE_BLOCK_CLOSE.length;
      if (isManagedUiTail(value, after)) return true;
      searchFrom = after;
    }
    return false;
  }

  let blocks = 0;
  while (cursor < value.length) {
    while (cursor < value.length && /\s/u.test(value[cursor]!)) cursor += 1;
    if (cursor >= value.length) break;
    const next = matchManagedSimpleBlock(value, cursor);
    if (next !== null) {
      cursor = next;
      blocks += 1;
      continue;
    }
    if (value.startsWith(ROLE_BLOCK_OPEN, cursor)) {
      return isManagedOfficialDeveloperInstructions(value.slice(cursor));
    }
    return false;
  }
  return blocks > 0;
}

export type ExternalFirstTurnPromptRecord = Pick<
  StoredThreadRecordV1,
  | "pendingInjectedText"
  | "releasedInjectedTexts"
  | "turnMappings"
  | "injectedTurnPrefixes"
  | "subagent"
>;

/** True only on the first real non-subagent 1:1 Turn of an external Thread. */
export function shouldInjectFirstTurnUiCardsPrompt(
  stored: ExternalFirstTurnPromptRecord | null | undefined,
  options?: { readonly hideInput?: boolean | undefined },
): boolean {
  if (!stored || options?.hideInput === true || stored.subagent) return false;
  if (stored.turnMappings.length > 0) return false;
  if ((stored.injectedTurnPrefixes?.length ?? 0) > 0) return false;
  return true;
}

/**
 * Dynamically prepend the first-turn `<codexhost_skills>` UI cards hint on an external Harness
 * 1:1 Thread without pre-filling `pendingInjectedText` on disk (preserving prewarm recycling)
 * and recording exact `{ offset, length, sha256 }` metadata so `withoutInjectedText` strips it
 * cleanly from CodexHost UI replay.
 */
export function withFirstTurnUiCardsInjectedText(
  held: ExternalFirstTurnPromptRecord | null | undefined,
  text: string,
  options: UiCardsSkillLocationOptions & {
    readonly hideInput?: boolean | undefined;
    readonly injectUiCards?: boolean | undefined;
    readonly extraPrefixes?: readonly string[] | undefined;
  } = {},
): InjectedTurnText {
  const hideInput = options.hideInput === true;
  const persistedPending = held?.pendingInjectedText ?? [];
  const callerPrefixes = (options.extraPrefixes ?? []).filter(
    (entry) =>
      !(
        entry.trimStart().startsWith("<codexhost_role ") &&
        persistedPending.some((pending) => pending.trimStart().startsWith("<codexhost_role "))
      ),
  );
  const injectUiCards =
    options.injectUiCards ?? shouldInjectFirstTurnUiCardsPrompt(held, { hideInput });
  if (!injectUiCards || hideInput) {
    return withInjectedText(held, text, hideInput, hideInput ? [] : callerPrefixes);
  }
  const alreadyPresent = persistedPending.some((entry) =>
    hasHostSkillPromptEntry(entry, "uiCards"),
  );
  const extraPrefixes = alreadyPresent
    ? callerPrefixes
    : [...callerPrefixes, formatUiCardsFirstTurnPrompt(options)];
  return withInjectedText(held, text, false, extraPrefixes);
}
