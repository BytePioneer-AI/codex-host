/** Copy for the CodexHost UI (Tier-0 core + post-paint deferred settings/connect/plugins). */
import type coreEn from "./locales/en.json";
import type settingsEn from "./settings-locales/en.json";

export type CoreImportLocaleKey = keyof typeof coreEn;
export type SettingsImportLocaleKey = keyof typeof settingsEn;
export type ImportLocaleKey = CoreImportLocaleKey | SettingsImportLocaleKey;

// @i18n-loaders-start dir="./locales" export="coreLoaders"
export const coreLoaders = {
  en: () => import("./locales/en.json").then((m) => m.default),
  zh: () => import("./locales/zh.json").then((m) => m.default),
  de: () => import("./locales/de.json").then((m) => m.default),
  es: () => import("./locales/es.json").then((m) => m.default),
  fr: () => import("./locales/fr.json").then((m) => m.default),
  ja: () => import("./locales/ja.json").then((m) => m.default),
  ko: () => import("./locales/ko.json").then((m) => m.default),
  "pt-BR": () => import("./locales/pt-BR.json").then((m) => m.default),
  ru: () => import("./locales/ru.json").then((m) => m.default),
  "zh-TW": () => import("./locales/zh-TW.json").then((m) => m.default),
} as const;
// @i18n-loaders-end

// @i18n-loaders-start dir="./settings-locales" export="deferredLoaders"
export const deferredLoaders = {
  en: () => import("./settings-locales/en.json").then((m) => m.default),
  zh: () => import("./settings-locales/zh.json").then((m) => m.default),
  de: () => import("./settings-locales/de.json").then((m) => m.default),
  es: () => import("./settings-locales/es.json").then((m) => m.default),
  fr: () => import("./settings-locales/fr.json").then((m) => m.default),
  ja: () => import("./settings-locales/ja.json").then((m) => m.default),
  ko: () => import("./settings-locales/ko.json").then((m) => m.default),
  "pt-BR": () => import("./settings-locales/pt-BR.json").then((m) => m.default),
  ru: () => import("./settings-locales/ru.json").then((m) => m.default),
  "zh-TW": () => import("./settings-locales/zh-TW.json").then((m) => m.default),
} as const;
// @i18n-loaders-end
