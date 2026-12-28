import type en from "./locales/en.json";

/** Git template a field still holding it reports as needing the actual address; no guide entry shows it. */
export const INSTALL_GIT_EXAMPLE = "https://github.com/author/dsh-plugin";
/** Local-path template a field still holding it reports as needing the actual path; no guide entry shows it. */
export const INSTALL_PATH_EXAMPLE = "/Users/name/my-plugin";

export type PluginManagerLocaleKey = keyof typeof en;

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
