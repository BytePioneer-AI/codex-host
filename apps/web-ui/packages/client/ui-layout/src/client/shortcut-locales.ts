import type en from "./shortcut-locales/en.json";

export type LayoutShortcutLocaleKey = keyof typeof en;

// @i18n-loaders-start dir="./shortcut-locales" export="loaders"
export const loaders = {
  en: () => import("./shortcut-locales/en.json").then((m) => m.default),
  zh: () => import("./shortcut-locales/zh.json").then((m) => m.default),
  de: () => import("./shortcut-locales/de.json").then((m) => m.default),
  es: () => import("./shortcut-locales/es.json").then((m) => m.default),
  fr: () => import("./shortcut-locales/fr.json").then((m) => m.default),
  ja: () => import("./shortcut-locales/ja.json").then((m) => m.default),
  ko: () => import("./shortcut-locales/ko.json").then((m) => m.default),
  "pt-BR": () => import("./shortcut-locales/pt-BR.json").then((m) => m.default),
  ru: () => import("./shortcut-locales/ru.json").then((m) => m.default),
  "zh-TW": () => import("./shortcut-locales/zh-TW.json").then((m) => m.default),
} as const;
// @i18n-loaders-end
