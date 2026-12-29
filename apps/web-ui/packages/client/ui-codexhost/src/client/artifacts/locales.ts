import type en from "./locales/en.json";

export const ARTIFACTS_NS = "codexhostArtifacts" as const;

export type ArtifactsLocaleKey = keyof typeof en;

export type ArtifactsTranslate = (
  key: ArtifactsLocaleKey,
  params?: Record<string, string | number>,
) => string;

declare module "@deepseek-ai/dsh-client-ui-slots" {
  interface LocaleNamespaceMap {
    /** CodexHost Artifacts copy. */
    codexhostArtifacts: ArtifactsLocaleKey;
  }
}

// @i18n-loaders-start dir="./locales" export="loaders"
export const loaders = {
  en: () => import("./locales/en.json").then((m) => m.default),
  zh: () => import("./locales/zh.json").then((m) => m.default),
} as const;
// @i18n-loaders-end
