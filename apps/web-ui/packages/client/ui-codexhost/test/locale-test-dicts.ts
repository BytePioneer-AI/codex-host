import coreEn from "../src/client/locales/en.json";
import coreZh from "../src/client/locales/zh.json";
import settingsEn from "../src/client/settings-locales/en.json";
import settingsZh from "../src/client/settings-locales/zh.json";
import type { ImportLocaleKey } from "../src/client/locales.ts";

export type { ImportLocaleKey };
export const en: Record<ImportLocaleKey, string> = { ...coreEn, ...settingsEn };
export const zh: Record<ImportLocaleKey, string> = { ...coreZh, ...settingsZh };
