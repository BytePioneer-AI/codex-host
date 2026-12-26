import { createHash } from "node:crypto";
import type { StoredThreadRecordV1 } from "@codexhost/mapping-store";

import { withInjectedText, type InjectedTurnText } from "./external-thread-side-chat.js";
import { uiCardsSkillPath, type UiCardsSkillLocationOptions } from "./ui-cards-skill.js";

export const UI_CARDS_PROMPT_OPEN = "<codexhost_ui>";
export const UI_CARDS_PROMPT_CLOSE = "</codexhost_ui>";

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * First-turn `<codexhost_ui>` skill entry following the official skill-creator pattern:
 * points dynamically to the native OS absolute path of the private `codexhost-ui` Skill
 * (`SKILL.md` as the sole entry point) with natural trigger and exclusion boundaries.
 */
export function formatUiCardsFirstTurnPrompt(options: UiCardsSkillLocationOptions = {}): string {
  const skillPath = uiCardsSkillPath(options);
  return [
    UI_CARDS_PROMPT_OPEN,
    "Session host: CodexHost. Read the SKILL.md below before using this host-only skill:",
    `- codexhost-ui (${skillPath}): Render native in-chat interactive UI cards in CodexHost — visual option comparisons (2-4 UI/design variants), interactive calculators, parameter sliders, forms, filterable tables, charts, and interactive offline SVG/HTML diagrams. Use this whenever the user wants to visually compare design options, tweak sliders/toggles to estimate numbers or explore data interactively, or click through an interactive mechanism diagram, even if they do not explicitly ask for a "card" or "UI". Not for routine code edits, plain text/Markdown comparisons, or simple text/choice confirmations (keep using native question tools).`,
    UI_CARDS_PROMPT_CLOSE,
  ].join("\n");
}

/** Concise UI Cards rule appended inside a Group Chat room's first-wake `rulesBlock`. */
export function formatGroupUiCardsRule(options: UiCardsSkillLocationOptions = {}): string {
  const skillPath = uiCardsSkillPath(options);
  return `UI cards: read ${skillPath} before using host-only skill \`codexhost-ui\` (visual option comparisons, interactive calculators/sliders/forms/tables/charts, or offline interactive SVG/HTML diagrams; not for routine edits, plain Markdown comparisons, or simple text/choice confirmations).`;
}

/** Append the managed `<codexhost_ui>` block to official Codex `developerInstructions` once. */
export function appendUiCardsDeveloperInstructions(
  existing: unknown,
  options: UiCardsSkillLocationOptions = {},
): string {
  const hint = formatUiCardsFirstTurnPrompt(options);
  if (typeof existing === "string" && existing.trim().length > 0) {
    if (existing.includes(UI_CARDS_PROMPT_OPEN)) return existing;
    return `${existing}\n\n${hint}`;
  }
  return hint;
}

const ROLE_BLOCK_OPEN = "<codexhost_role ";
const ROLE_BLOCK_CLOSE = "</codexhost_role>";
const BROWSER_BLOCK_OPEN = "<codexhost_browser>";
const BROWSER_BLOCK_CLOSE = "</codexhost_browser>";

function matchManagedSimpleBlock(value: string, cursor: number): number | null {
  if (value.startsWith(UI_CARDS_PROMPT_OPEN, cursor)) {
    const closeIndex = value.indexOf(UI_CARDS_PROMPT_CLOSE, cursor + UI_CARDS_PROMPT_OPEN.length);
    return closeIndex === -1 ? null : closeIndex + UI_CARDS_PROMPT_CLOSE.length;
  }
  if (value.startsWith(BROWSER_BLOCK_OPEN, cursor)) {
    const closeIndex = value.indexOf(BROWSER_BLOCK_CLOSE, cursor + BROWSER_BLOCK_OPEN.length);
    return closeIndex === -1 ? null : closeIndex + BROWSER_BLOCK_CLOSE.length;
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
 * Accepts managed `<codexhost_role ...>...</codexhost_role>`, `<codexhost_ui>...</codexhost_ui>`,
 * `<codexhost_browser>...</codexhost_browser>`, or a whitespace-separated combination of those
 * managed blocks with no unmanaged outer text. Role bodies may contain literal `</codexhost_role>`
 * text, so closing boundaries are matched against a valid trailing managed block or end of string.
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

const REQUEST_HEADING = /(?:^|\n)## My request:[ \t]*(?:\r?\n|$)/u;

function splitAttachmentContext(text: string): { context: string; request: string } | undefined {
  if (!/^\s*# Files mentioned by the user:/u.test(text)) return undefined;
  const heading = REQUEST_HEADING.exec(text);
  if (!heading) return undefined;
  const end = heading.index + heading[0].length;
  return { context: text.slice(0, end), request: text.slice(end) };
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
 * Dynamically prepend the first-turn `<codexhost_ui>` hint on an external Harness 1:1 Thread
 * without ever pre-filling `pendingInjectedText` on disk (preserving prewarm recycling) and
 * recording exact `{ offset, length, sha256 }` metadata so `withoutInjectedText` strips it
 * cleanly from CodexHost UI replay.
 */
export function withFirstTurnUiCardsInjectedText(
  held: ExternalFirstTurnPromptRecord | null | undefined,
  text: string,
  options: UiCardsSkillLocationOptions & {
    readonly hideInput?: boolean | undefined;
    readonly injectUiCards?: boolean | undefined;
  } = {},
): InjectedTurnText {
  const hideInput = options.hideInput === true;
  const injectUiCards =
    options.injectUiCards ?? shouldInjectFirstTurnUiCardsPrompt(held, { hideInput });
  if (!injectUiCards || hideInput) {
    return withInjectedText(held, text, hideInput);
  }
  const persistedPending = held?.pendingInjectedText ?? [];
  const released = held?.releasedInjectedTexts ?? 0;
  const uiHint = formatUiCardsFirstTurnPrompt(options);
  const alreadyPresent = persistedPending.some((entry) => entry.includes(UI_CARDS_PROMPT_OPEN));
  const combinedPending = alreadyPresent ? persistedPending : [...persistedPending, uiHint];
  const heldPrefix = `${combinedPending.join("\n\n")}\n\n`;
  const attachmentContext = splitAttachmentContext(text);
  const eofHeading =
    attachmentContext !== undefined &&
    attachmentContext.request.length === 0 &&
    !attachmentContext.context.endsWith("\n");
  const injectedPrefix = eofHeading && heldPrefix.length > 0 ? `\n${heldPrefix}` : heldPrefix;
  const delivered = attachmentContext
    ? attachmentContext.context + injectedPrefix + attachmentContext.request
    : injectedPrefix + text;
  const offset = attachmentContext ? attachmentContext.context.length : 0;
  return {
    text: delivered,
    // Count only persisted pendingInjectedText entries so releasedInjectedTexts stays exact.
    through: released + persistedPending.length,
    prefix: {
      length: injectedPrefix.length,
      sha256: sha256(injectedPrefix),
      offset,
    },
  };
}
