import { resolveSlotKeywords } from "@deepseek-ai/dsh-client-ui-slots";
import type { SettingsKey } from "./locales.ts";
import type { SettingsSectionRow } from "./shell-contract.ts";

export interface SettingsNavGroupBucket {
  readonly key: string;
  readonly label: string | undefined;
  readonly rows: readonly SettingsSectionRow[];
}

/** Existing i18n keys plus dedicated search-keyword key indexed for the Appearance section. */
export const APPEARANCE_KEYWORD_KEYS: readonly SettingsKey[] = [
  "appearance.description",
  "appearance.languageAndTheme",
  "appearance.typographyAndZoom",
  "appearance.sidebarAndSessions",
  "appearance.searchKeywords",
];

/** English fallback search keywords for the built-in Appearance settings section. */
export const APPEARANCE_ENGLISH_KEYWORDS: readonly string[] = [
  "appearance",
  "theme",
  "dark",
  "light",
  "color",
  "accent",
  "icon",
  "app icon",
  "logo",
  "otter",
  "language",
  "locale",
  "i18n",
  "wallpaper",
  "background",
  "font",
  "font size",
  "typography",
  "zoom",
  "scale",
  "sidebar",
  "layout",
  "display",
  "session list",
  "thread tree",
  "navigation",
  "group chat",
];

/** Existing i18n keys plus dedicated search-keyword key indexed for the General section. */
export const GENERAL_KEYWORD_KEYS: readonly SettingsKey[] = [
  "general.description",
  "general.appAndNotifications",
  "general.interaction",
  "general.advanced",
  "developerTools.title",
  "developerTools.description",
  "general.searchKeywords",
];

/** English fallback search keywords for the built-in General settings section. */
export const GENERAL_ENGLISH_KEYWORDS: readonly string[] = [
  "general",
  "notification",
  "notifications",
  "push",
  "alert",
  "sound",
  "pwa",
  "install",
  "menu bar",
  "tray",
  "codex desktop",
  "shortcut",
  "shortcuts",
  "hotkey",
  "keybinding",
  "keyboard",
  "developer",
  "coding view",
  "diff",
  "transcript",
  "link",
  "browser",
  "search engine",
  "enter",
  "send",
  "markdown",
  "paste",
  "suggestion",
  "voice",
  "speech",
  "microphone",
  "workspace",
  "directory",
  "folder",
  "advanced",
  "interaction",
];

/**
 * Split a comma/semicolon/newline-separated keyword string (or natural-language
 * clause list) into trimmed non-empty search terms.
 */
export function splitSearchKeywords(raw: string): readonly string[] {
  return raw
    .split(/[,，、;；\n]+/u)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/**
 * Build deduplicated search keywords from active-locale i18n keys combined with
 * English fallback terms. Unresolved keys (where `translate(key) === key`) are skipped.
 */
export function buildLocalizedSearchKeywords<K extends string>(
  translate: (key: K) => string,
  keys: readonly K[],
  englishFallback: readonly string[],
): readonly string[] {
  const seen = new Set<string>();
  const keywords: string[] = [];
  const push = (value: string) => {
    const trimmed = value.trim();
    if (trimmed === "") return;
    const folded = trimmed.toLowerCase();
    if (seen.has(folded)) return;
    seen.add(folded);
    keywords.push(trimmed);
  };
  for (const key of keys) {
    const translated = translate(key);
    if (!translated || translated === key) continue;
    for (const part of splitSearchKeywords(translated)) {
      push(part);
    }
  }
  for (const fallback of englishFallback) {
    push(fallback);
  }
  return keywords;
}

/** Resolve active-locale plus English-fallback keywords for the Appearance section. */
export function buildAppearanceSectionKeywords(
  translate: (key: SettingsKey) => string,
): readonly string[] {
  return buildLocalizedSearchKeywords(
    translate,
    APPEARANCE_KEYWORD_KEYS,
    APPEARANCE_ENGLISH_KEYWORDS,
  );
}

/** Resolve active-locale plus English-fallback keywords for the General section. */
export function buildGeneralSectionKeywords(
  translate: (key: SettingsKey) => string,
): readonly string[] {
  return buildLocalizedSearchKeywords(translate, GENERAL_KEYWORD_KEYS, GENERAL_ENGLISH_KEYWORDS);
}

/** Split a raw settings search query into lowercase non-empty tokens. */
export function tokenizeSettingsQuery(query: string): readonly string[] {
  const trimmed = query.trim().toLowerCase();
  if (trimmed === "") return [];
  return trimmed.split(/\s+/u).filter((token) => token.length > 0);
}

/**
 * Return whether a settings section row (together with its optional group label)
 * matches every token of the query (case-insensitive substring match).
 */
export function matchesSettingsSection(
  row: SettingsSectionRow,
  tokens: readonly string[],
  groupLabel?: string,
): boolean {
  if (tokens.length === 0) return true;
  const fields: string[] = [];
  if (groupLabel) fields.push(groupLabel.toLowerCase());
  fields.push(row.label.toLowerCase(), row.id.toLowerCase());
  const keywords = resolveSlotKeywords(row.keywords);
  if (keywords) {
    for (const keyword of keywords) {
      if (keyword) fields.push(keyword.toLowerCase());
    }
  }
  return tokens.every((token) => fields.some((field) => field.includes(token)));
}

/** Filter grouped settings navigation buckets by search query. */
export function filterSettingsGroups(
  groups: readonly SettingsNavGroupBucket[],
  query: string,
): readonly SettingsNavGroupBucket[] {
  const tokens = tokenizeSettingsQuery(query);
  if (tokens.length === 0) return groups;
  return groups
    .map((group) => ({
      ...group,
      rows: group.rows.filter((row) => matchesSettingsSection(row, tokens, group.label)),
    }))
    .filter((group) => group.rows.length > 0);
}
