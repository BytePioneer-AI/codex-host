/** Pure formatting and URL sanitization helpers for picked browser elements. */
import type { SidebarBrowserPickedElement } from "@codexhost/shared-contracts/sidebar-browser";

const MAX_DRAFT_URL_LENGTH = 160;
const MAX_NOTE_LENGTH = 1000;

function stripDisallowedControlChars(value: string, replaceWithSpace: boolean): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    const disallowed =
      code <= 0x08 ||
      code === 0x0b ||
      code === 0x0c ||
      (code >= 0x0e && code <= 0x1f) ||
      code === 0x7f;
    if (disallowed) {
      if (replaceWithSpace) out += " ";
    } else {
      out += value[i];
    }
  }
  return out;
}

function cleanInline(value: string): string {
  return stripDisallowedControlChars(value, true).replace(/\s+/gu, " ").trim();
}

/**
 * Strip query parameters, hash fragments, and credentials from a page URL before placing it
 * in a composer draft so OAuth codes, tokens, or session params are never copied into chat.
 */
export function sanitizePageUrlForDraft(rawUrl: string | undefined): string | undefined {
  if (rawUrl === undefined) return undefined;
  const trimmed = rawUrl.trim();
  if (trimmed === "") return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    const base = `${parsed.origin}${parsed.pathname}`;
    return base.length <= MAX_DRAFT_URL_LENGTH
      ? base
      : `${base.slice(0, MAX_DRAFT_URL_LENGTH - 1)}…`;
  } catch {
    return undefined;
  }
}

/** Concise single-line label shown on the highlight badge and inline popover header. */
export function formatElementBadgeLabel(element: SidebarBrowserPickedElement): string {
  const cleaned = cleanInline(element.selector);
  return cleaned !== "" ? cleaned : element.tag;
}

/**
 * Format a picked element and optional user modification note into a compact, self-contained
 * snippet suitable for appending to the active conversation composer draft.
 */
export function formatPickedElementDraft(
  element: SidebarBrowserPickedElement,
  options?: {
    readonly note?: string;
    readonly pageUrl?: string;
  },
): string {
  const selector = formatElementBadgeLabel(element).replaceAll("`", "'");
  const details: string[] = [];
  const label = element.textSnippet ?? element.ariaLabel;
  if (label !== undefined) {
    const safeLabel = cleanInline(label).replaceAll('"', "'");
    if (safeLabel !== "") details.push(`"${safeLabel}"`);
  }
  if (element.role !== undefined && element.role !== element.tag) {
    details.push(`role=${cleanInline(element.role)}`);
  }
  if (element.testId !== undefined && !selector.includes(element.testId)) {
    details.push(`testid=${cleanInline(element.testId)}`);
  }

  const pageUrl = sanitizePageUrlForDraft(options?.pageUrl);
  const detailSuffix = details.length > 0 ? ` (${details.join(", ")})` : "";
  const urlSuffix = pageUrl !== undefined ? ` on ${pageUrl}` : "";
  const header = `[Page element] \`${selector}\`${detailSuffix}${urlSuffix}`;

  const rawNote =
    options?.note === undefined ? "" : stripDisallowedControlChars(options.note, false).trim();
  if (rawNote === "") return header;
  const boundedNote =
    rawNote.length <= MAX_NOTE_LENGTH ? rawNote : `${rawNote.slice(0, MAX_NOTE_LENGTH - 1)}…`;
  return `${header}\nNote: ${boundedNote}`;
}
