/** Localized copy for the Git workbench (`codexhostGit`). */
import type {} from "@deepseek-ai/dsh-client-ui-slots";
import type { TranslateNS } from "@deepseek-ai/dsh-client-locale/client";
import type { GitCommitGraphLabels, GitDiffViewLabels } from "./git-workbench-types.ts";
import type en from "./locales/en.json";

export const GIT_LOCALE_NS = "codexhostGit" as const;

export type GitLocaleKey = keyof typeof en;

declare module "@deepseek-ai/dsh-client-ui-slots" {
  interface LocaleNamespaceMap {
    codexhostGit: GitLocaleKey;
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

export function buildGitDiffViewLabels(t: TranslateNS<"codexhostGit">): GitDiffViewLabels {
  return {
    back: t("diff.back"),
    unified: t("diff.unified"),
    split: t("diff.split"),
    viewModeAria: t("diff.viewModeAria"),
    loading: t("diff.loading"),
    empty: t("diff.empty"),
    emptyDescription: t("diff.emptyDescription"),
    errorTitle: t("diff.errorTitle"),
    binaryTitle: t("diff.binaryTitle"),
    binaryFile: t("diff.binaryFile"),
    tooLargeTitle: t("diff.tooLargeTitle", { lines: "{lines}" }),
    tooLargeDescription: t("diff.tooLargeDescription"),
    forceLoad: t("diff.forceLoad"),
    noChanges: t("diff.noChanges"),
    expandContext: t("diff.expandContext"),
    addComment: t("diff.addComment"),
    commentRangeHint: t("diff.commentRangeHint"),
    commentPlaceholder: t("diff.commentPlaceholder"),
    sendToChat: t("diff.sendToChat"),
    cancel: t("diff.cancel"),
    stagedBadge: t("diff.stagedBadge"),
    unstagedBadge: t("diff.unstagedBadge"),
    headBadge: t("diff.headBadge"),
    commitBadge: t("diff.commitBadge"),
    prevChange: t("diff.prevChange"),
    nextChange: t("diff.nextChange"),
    prevFile: t("diff.prevFile"),
    nextFile: t("diff.nextFile"),
    fileProgress: (current, total) =>
      t("diff.fileProgress", { current: String(current), total: String(total) }),
    whitespaceNone: t("diff.whitespaceNone"),
    whitespaceTrim: t("diff.whitespaceTrim"),
    whitespaceChanges: t("diff.whitespaceChanges"),
    whitespaceAll: t("diff.whitespaceAll"),
    highlightWords: t("diff.highlightWords"),
    highlightLines: t("diff.highlightLines"),
    highlightNone: t("diff.highlightNone"),
    syncScroll: t("diff.syncScroll"),
    refresh: t("diff.refresh"),
    diffSummary: (count) => t("diff.diffSummary", { count: String(count) }),
    movedSummary: (count) => t("diff.movedSummary", { count: String(count) }),
    unchangedLines: (count) => t("diff.unchangedLines", { count: String(count) }),
    expandAllUnchanged: t("diff.expandAllUnchanged"),
    collapseAllUnchanged: t("diff.collapseAllUnchanged"),
    expandUp: (count) => t("diff.expandUpLines", { count: String(count) }),
    expandDown: (count) => t("diff.expandDownLines", { count: String(count) }),
    revertHunk: t("diff.revertHunk"),
    confirmRevertHunk: t("diff.confirmRevertHunk"),
    revertHunkConfirm: t("diff.revertHunkConfirm"),
    stageHunk: t("diff.stageHunk"),
    unstageHunk: t("diff.unstageHunk"),
    stageFile: t("diff.stageFile"),
    unstageFile: t("diff.unstageFile"),
    yourVersion: t("diff.yourVersion"),
    movedFrom: (line) => t("diff.movedFrom", { line: String(line) }),
    movedTo: (line) => t("diff.movedTo", { line: String(line) }),
  };
}

export function buildGitCommitGraphLabels(t: TranslateNS<"codexhostGit">): GitCommitGraphLabels {
  return {
    loading: t("commits.loading"),
    empty: t("commits.empty"),
    emptyDescription: t("commits.emptyDescription"),
    errorTitle: t("commits.errorTitle"),
    loadMore: t("commits.loadMore"),
    loadingMore: t("commits.loadingMore"),
    loadingFiles: t("commits.loadingFiles"),
    noFiles: t("commits.noFiles"),
    filesChanged: (count: number) => t("commits.filesChanged", { count: String(count) }),
    mergeCommit: t("commits.mergeCommit"),
    copySha: t("commits.copySha"),
    copiedSha: t("commits.copiedSha"),
    relativeNow: t("commits.relativeNow"),
    relativeMinutes: (n: number) => t("commits.relativeMinutes", { n: String(n) }),
    relativeHours: (n: number) => t("commits.relativeHours", { n: String(n) }),
    relativeDays: (n: number) => t("commits.relativeDays", { n: String(n) }),
    relativeMonths: (n: number) => t("commits.relativeMonths", { n: String(n) }),
    relativeYears: (n: number) => t("commits.relativeYears", { n: String(n) }),
  };
}
