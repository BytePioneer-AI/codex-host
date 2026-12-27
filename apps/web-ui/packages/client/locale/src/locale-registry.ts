/**
 * Single source of truth for built-in browser client locales.
 * Adding a new built-in language only requires adding an entry here
 * (plus its `<id>.json` dictionary files and regenerating module loaders).
 */

export interface BuiltInLocaleEntry {
  /** Stable BCP 47-style id stored as the locale preference and used as JSON filename. */
  readonly id: string;
  /** Display name written in the represented language. */
  readonly label: string;
  /** Canonical BCP 47 tag synced to `<html lang>` and `Intl.*` formatters. */
  readonly bcp47: string;
  /** Next language in the per-key fallback chain; omitted only for English. */
  readonly fallback?: string;
}

export const BUILT_IN_LOCALE_ENTRIES = [
  { id: "zh", label: "中文", bcp47: "zh-CN", fallback: "en" },
  { id: "zh-TW", label: "繁體中文", bcp47: "zh-TW", fallback: "zh" },
  { id: "en", label: "English", bcp47: "en" },
  { id: "ja", label: "日本語", bcp47: "ja", fallback: "en" },
  { id: "ko", label: "한국어", bcp47: "ko", fallback: "en" },
  { id: "ru", label: "Русский", bcp47: "ru", fallback: "en" },
  { id: "es", label: "Español", bcp47: "es", fallback: "en" },
  { id: "pt-BR", label: "Português (Brasil)", bcp47: "pt-BR", fallback: "en" },
  { id: "fr", label: "Français", bcp47: "fr", fallback: "en" },
  { id: "de", label: "Deutsch", bcp47: "de", fallback: "en" },
] as const satisfies readonly BuiltInLocaleEntry[];

/** Built-in locale identifiers shipped by the browser client. */
export type BuiltInLocaleId = (typeof BUILT_IN_LOCALE_ENTRIES)[number]["id"];

/** Ordered built-in locale identifiers shipped by the browser client. */
export const LOCALE_IDS = BUILT_IN_LOCALE_ENTRIES.map(
  (entry) => entry.id,
) as readonly BuiltInLocaleId[];

const BCP47_BY_LOCALE_KEY = new Map<string, string>(
  BUILT_IN_LOCALE_ENTRIES.map((entry) => [entry.id.toLowerCase(), entry.bcp47]),
);

/** Resolve the canonical BCP 47 tag for `<html lang>` and `Intl.*` formatters. */
export function resolveBcp47Tag(localeId: string): string {
  return BCP47_BY_LOCALE_KEY.get(localeId.toLowerCase()) ?? localeId;
}
