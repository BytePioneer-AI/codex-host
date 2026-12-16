export interface HarnessLocalizationEntry {
  label?: string | undefined;
  description?: string | undefined;
}

export type HarnessLocalizations = Record<string, HarnessLocalizationEntry>;
export type HarnessLocalizedText = Record<string, string>;

function translation<T>(
  entries: Readonly<Record<string, T>> | undefined,
  locale: string,
): T | undefined {
  if (!entries) return undefined;
  const language = locale.split("-")[0] ?? locale;
  for (const candidate of [locale, language]) {
    if (Object.hasOwn(entries, candidate)) return entries[candidate];
  }
  return undefined;
}

/** Resolve each field independently; unknown locales retain the plugin's original wording. */
export function localizeHarnessPresentation(
  value: {
    label: string;
    description?: string | undefined;
    localizations?: HarnessLocalizations | undefined;
  },
  locale: string,
): { label: string; description: string | undefined } {
  const localized = translation(value.localizations, locale);
  const language = translation(value.localizations, locale.split("-")[0] ?? locale);
  return {
    label: localized?.label ?? language?.label ?? value.label,
    description: localized?.description ?? language?.description ?? value.description,
  };
}

export function localizeHarnessText(value: HarnessLocalizedText, locale: string): string {
  return translation(value, locale) ?? value.en ?? "";
}
