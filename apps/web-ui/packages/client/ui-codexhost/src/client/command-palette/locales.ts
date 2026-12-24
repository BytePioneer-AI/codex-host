import type en from "./locales/en.json";

export const COMMAND_PALETTE_LOCALE_NS = "codexhostCommandPalette" as const;

export type CommandPaletteLocaleKey = keyof typeof en;

// @i18n-loaders-start dir="./locales" export="loaders"
export const loaders = {
  en: () => import("./locales/en.json").then((m) => m.default),
  zh: () => import("./locales/zh.json").then((m) => m.default),
  "zh-TW": () => import("./locales/zh-TW.json").then((m) => m.default),
} as const;
// @i18n-loaders-end
