import type { MarkdownLabels } from "@deepseek-ai/dsh-client-ui-primitives";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import type en from "./locales/en.json";

export const PREVIEW_FLOATING_CHAT_LOCALE_NS = "codexhost.previewFloatingChat" as const;

export type PreviewFloatingChatLocaleKey = keyof typeof en;

declare module "@deepseek-ai/dsh-client-ui-slots" {
  interface LocaleNamespaceMap {
    [PREVIEW_FLOATING_CHAT_LOCALE_NS]: PreviewFloatingChatLocaleKey;
  }
}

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

export function previewFloatingChatMarkdownLabels(
  t: TranslateNS<typeof PREVIEW_FLOATING_CHAT_LOCALE_NS>,
): MarkdownLabels {
  return {
    code: {
      copyLabel: t("markdown.copy"),
      copiedLabel: t("markdown.copied"),
      toolbarLabels: {
        codeLabel: t("markdown.code"),
        wrapLabel: t("markdown.wrap"),
        unwrapLabel: t("markdown.unwrap"),
      },
    },
    footnotes: t("markdown.footnotes"),
    mermaid: {
      expand: t("markdown.mermaid.expand"),
      close: t("markdown.mermaid.close"),
      zoomIn: t("markdown.mermaid.zoomIn"),
      zoomOut: t("markdown.mermaid.zoomOut"),
      fit: t("markdown.mermaid.fit"),
      download: t("markdown.mermaid.download"),
      downloading: t("markdown.mermaid.downloading"),
      downloadFailed: t("markdown.mermaid.downloadFailed"),
      diagram: t("markdown.mermaid.diagram"),
      source: t("markdown.mermaid.source"),
      failed: t("markdown.mermaid.failed"),
    },
  };
}
