/** Copy for Multi-Harness Group Chat surfaces (sidebar, modal, chat page, return pill). */
import type {
  ImageAnnotatorLabels,
  ImageLightboxLabels,
  MarkdownLabels,
  ResponseAnnotationLabels,
  ResponseAnnotationTrayLabels,
  SelectionActionsLabels,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import type en from "./locales/en.json";

export type GroupsLocaleKey = keyof typeof en;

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

export function groupMarkdownLabels(t: TranslateNS<"codexhostGroups">): MarkdownLabels {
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
    table: {
      fitWidthLabel: t("markdown.table.fitWidth"),
      restoreWidthLabel: t("markdown.table.restoreWidth"),
    },
  };
}

export function groupSelectionLabels(t: TranslateNS<"codexhostGroups">): SelectionActionsLabels {
  return {
    addToChat: t("selection.addToChat"),
    comment: t("selection.comment"),
    placeholder: t("selection.commentPlaceholder"),
    submit: t("selection.commentSubmit"),
    cancel: t("cancel"),
    unavailable: t("selection.commentUnavailable"),
  };
}

export function groupAnnotationLabels(t: TranslateNS<"codexhostGroups">): ResponseAnnotationLabels {
  return {
    label: (index) => t("annotation.label", { index: String(index) }),
    railLabel: (index) => t("annotation.chipLabel", { index: String(index) }),
    railTitle: (index, excerpt) => t("annotation.title", { index: String(index), excerpt }),
    remove: (index) => t("annotation.remove", { index: String(index) }),
    selectedText: t("annotation.selectedText"),
    userComment: t("annotation.userComment"),
    editPlaceholder: t("selection.commentPlaceholder"),
    save: t("annotation.save"),
    cancel: t("cancel"),
    removeAction: t("annotation.removeAction"),
  };
}

export function groupAnnotationTrayLabels(
  t: TranslateNS<"codexhostGroups">,
): ResponseAnnotationTrayLabels {
  return {
    regionAria: t("annotation.rail"),
    count: (count) => t("annotation.trayCount", { count: String(count) }),
    clearAll: t("annotation.clearAll"),
    collapse: t("annotation.collapse"),
    expand: t("annotation.expand"),
    emptyComment: t("annotation.emptyComment"),
    editHint: (index) => t("annotation.editHint", { index: String(index) }),
    revealHint: (index) => t("annotation.revealHint", { index: String(index) }),
    remove: (index) => t("annotation.remove", { index: String(index) }),
  };
}

export function groupImageAnnotatorLabels(t: TranslateNS<"codexhostGroups">): ImageAnnotatorLabels {
  return {
    annotate: t("image.annotator.annotate"),
    toolbarAria: t("image.annotator.toolbarAria"),
    toolsGroupAria: t("image.annotator.toolsGroupAria"),
    historyGroupAria: t("image.annotator.historyGroupAria"),
    exportGroupAria: t("image.annotator.exportGroupAria"),
    stylePopoverAria: t("image.annotator.stylePopoverAria"),
    colorsGroupAria: t("image.annotator.colorsGroupAria"),
    sizesGroupAria: t("image.annotator.sizesGroupAria"),
    view: t("image.annotator.view"),
    rect: t("image.annotator.rect"),
    ellipse: t("image.annotator.ellipse"),
    arrow: t("image.annotator.arrow"),
    pen: t("image.annotator.pen"),
    highlighter: t("image.annotator.highlighter"),
    text: t("image.annotator.text"),
    number: t("image.annotator.number"),
    mosaic: t("image.annotator.mosaic"),
    more: t("image.annotator.more"),
    style: t("image.annotator.style"),
    undo: t("image.annotator.undo"),
    redo: t("image.annotator.redo"),
    clear: t("image.annotator.clear"),
    copy: t("image.annotator.copy"),
    save: t("image.annotator.save"),
    insert: t("image.annotator.insert"),
    insertTip: t("image.annotator.insertTip"),
    replace: t("image.annotator.replace"),
    replaceTip: t("image.annotator.replaceTip"),
    addAsNewTip: t("image.annotator.addAsNewTip"),
    sizeSmall: t("image.annotator.sizeSmall"),
    sizeMedium: t("image.annotator.sizeMedium"),
    sizeLarge: t("image.annotator.sizeLarge"),
    textPlaceholder: t("image.annotator.textPlaceholder"),
    toastInserted: t("image.annotator.toastInserted"),
    toastReplaced: t("image.annotator.toastReplaced"),
    toastCopied: t("image.annotator.toastCopied"),
    toastSaved: t("image.annotator.toastSaved"),
    toastFallbackCopy: t("image.annotator.toastFallbackCopy"),
    toastCorsError: t("image.annotator.toastCorsError"),
    toastExportError: t("image.annotator.toastExportError"),
    toastTextTooTall: t("image.annotator.toastTextTooTall"),
    zoomIn: t("image.annotator.zoomIn"),
    zoomOut: t("image.annotator.zoomOut"),
    zoomToggle: t("image.annotator.zoomToggle"),
    zoomFit: t("image.annotator.zoomFit"),
    zoomFitTip: t("image.annotator.zoomFitTip"),
    zoomActual: t("image.annotator.zoomActual"),
    zoomActualTip: t("image.annotator.zoomActualTip"),
    zoomWidth: t("image.annotator.zoomWidth"),
    zoomWidthTip: t("image.annotator.zoomWidthTip"),
    zoomHudAria: t("image.annotator.zoomHudAria"),
    dimTitle: t("image.annotator.dimTitle"),
  };
}

export function groupImageLightboxActionLabels(
  t: TranslateNS<"codexhostGroups">,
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
    retry: t("retry"),
  };
}
