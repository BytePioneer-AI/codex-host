/** Copy for the CodexHost UI (Tier-0 core + post-paint deferred settings/connect/plugins). */
import type { ImageLightboxLabels } from "@deepseek-ai/dsh-client-ui-primitives";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import type coreEn from "./locales/en.json";
import type settingsEn from "./settings-locales/en.json";

export type CoreImportLocaleKey = keyof typeof coreEn;
export type SettingsImportLocaleKey = keyof typeof settingsEn;
export type ImportLocaleKey = CoreImportLocaleKey | SettingsImportLocaleKey;

/** Resolve localized first-layer ImageLightbox download/copy/status strings from `codexhostImport`. */
export function importImageLightboxActionLabels(
  t: TranslateNS<"codexhostImport">,
  retryKey: "uiCards.action.retry" | "extensions.retry" = "uiCards.action.retry",
): Omit<ImageLightboxLabels, "dialog" | "close" | "annotator"> {
  return {
    download: t("image.lightbox.download"),
    copy: t("image.lightbox.copy"),
    preparingOriginal: t("image.lightbox.preparingOriginal"),
    downloaded: t("image.lightbox.downloaded"),
    copied: t("image.lightbox.copied"),
    downloadFailed: t("image.lightbox.downloadFailed"),
    copyFailed: t("image.lightbox.copyFailed"),
    copyUnsupported: t("image.lightbox.copyUnsupported"),
    corsError: t("image.lightbox.corsError"),
    originalLoadFailed: t("image.lightbox.originalLoadFailed"),
    retry: t(retryKey),
  };
}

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
