/**
 * Common and settings.locale dictionary loaders.
 * English (`en.json`) is the structural source of truth for keys.
 */
import type commonEn from "./common/en.json";
import type settingsEn from "./settings/en.json";

export type CommonKey = keyof typeof commonEn;
export type SettingsLocaleKey = keyof typeof settingsEn;

// @i18n-loaders-start dir="./common" export="commonLoaders"
export const commonLoaders = {
  en: () => import("./common/en.json").then((m) => m.default),
  zh: () => import("./common/zh.json").then((m) => m.default),
  de: () => import("./common/de.json").then((m) => m.default),
  es: () => import("./common/es.json").then((m) => m.default),
  fr: () => import("./common/fr.json").then((m) => m.default),
  ja: () => import("./common/ja.json").then((m) => m.default),
  ko: () => import("./common/ko.json").then((m) => m.default),
  "pt-BR": () => import("./common/pt-BR.json").then((m) => m.default),
  ru: () => import("./common/ru.json").then((m) => m.default),
  "zh-TW": () => import("./common/zh-TW.json").then((m) => m.default),
} as const;
// @i18n-loaders-end

// @i18n-loaders-start dir="./settings" export="settingsLoaders"
export const settingsLoaders = {
  en: () => import("./settings/en.json").then((m) => m.default),
  zh: () => import("./settings/zh.json").then((m) => m.default),
  de: () => import("./settings/de.json").then((m) => m.default),
  es: () => import("./settings/es.json").then((m) => m.default),
  fr: () => import("./settings/fr.json").then((m) => m.default),
  ja: () => import("./settings/ja.json").then((m) => m.default),
  ko: () => import("./settings/ko.json").then((m) => m.default),
  "pt-BR": () => import("./settings/pt-BR.json").then((m) => m.default),
  ru: () => import("./settings/ru.json").then((m) => m.default),
  "zh-TW": () => import("./settings/zh-TW.json").then((m) => m.default),
} as const;
// @i18n-loaders-end
