/** Permission-preset settings and current-session access dictionaries. */
import type en from "./locales/en.json";
import type accessEn from "./access-locales/en.json";

/** Namespace for the current-session permission access gate. */
export const PERMISSION_ACCESS_NS = "permission.access" as const;

export type PermissionSettingsKey = keyof typeof en;
export type PermissionAccessKey = keyof typeof accessEn;

// @i18n-loaders-start dir="./locales" export="loaders"
export const loaders = {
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

// @i18n-loaders-start dir="./access-locales" export="accessLoaders"
export const accessLoaders = {
  en: () => import("./access-locales/en.json").then((m) => m.default),
  zh: () => import("./access-locales/zh.json").then((m) => m.default),
  de: () => import("./access-locales/de.json").then((m) => m.default),
  es: () => import("./access-locales/es.json").then((m) => m.default),
  fr: () => import("./access-locales/fr.json").then((m) => m.default),
  ja: () => import("./access-locales/ja.json").then((m) => m.default),
  ko: () => import("./access-locales/ko.json").then((m) => m.default),
  "pt-BR": () => import("./access-locales/pt-BR.json").then((m) => m.default),
  ru: () => import("./access-locales/ru.json").then((m) => m.default),
  "zh-TW": () => import("./access-locales/zh-TW.json").then((m) => m.default),
} as const;
// @i18n-loaders-end
