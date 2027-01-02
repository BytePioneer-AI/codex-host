import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import type { AttachmentRailLabels } from "../AttachmentRail.tsx";
import type { DropOverlayLabels } from "../DropOverlay.tsx";
import type { FileCardLabels } from "../FileCard.tsx";
import type {
  ImageAnnotatorLabels,
  ImageLightboxLabels,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { MessageImageLabels } from "../MessageImage.tsx";

/** Resolve inline image annotator strings from the conversation namespace. */
export function imageAnnotatorLabels(t: TranslateNS<"conversation">): ImageAnnotatorLabels {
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

/**
 * Resolve original-image lightbox strings from the conversation namespace.
 * @param t - conversation namespace translator.
 * @returns translated lightbox labels.
 */
export function lightboxLabels(t: TranslateNS<"conversation">): ImageLightboxLabels {
  return {
    dialog: t("image.preview"),
    close: t("image.closePreview"),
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
    retry: t("image.retry"),
    annotator: imageAnnotatorLabels(t),
  };
}

/**
 * Resolve historical message-image strings from the conversation namespace.
 * @param t - conversation namespace translator.
 * @returns translated message-image labels.
 */
export function messageImageLabels(t: TranslateNS<"conversation">): MessageImageLabels {
  return {
    image: t("image.label"),
    open: t("image.openOriginal"),
    openNamed: (label) => t("image.openOriginalLabel", { label }),
    loading: t("image.loading"),
    loadFailed: t("image.loadFailed"),
    tooLarge: t("image.previewTooLarge"),
    lightbox: lightboxLabels(t),
  };
}

/**
 * Resolve the document-level drop invitation and its optional limits line.
 * @param t - conversation namespace translator.
 * @param accepting - whether the composer can accept dropped files.
 * @param limits - optional translated count and size values.
 * @returns translated drop-overlay labels.
 */
export function dropOverlayLabels(
  t: TranslateNS<"conversation">,
  accepting: boolean,
  limits?: { readonly count: number; readonly size: string },
): DropOverlayLabels {
  if (!accepting) return { title: t("attachment.dropBlocked") };
  return {
    title: t("attachment.dropTitle"),
    desc: limits === undefined ? undefined : t("attachment.dropDesc", limits),
  };
}

/**
 * Resolve pending-file card strings from the conversation namespace.
 * @param t - conversation namespace translator.
 * @param name - browser file name interpolated into remove/retry labels.
 * @returns translated file-card labels.
 */
export function fileCardLabels(t: TranslateNS<"conversation">, name: string): FileCardLabels {
  return {
    label: t("file.pending"),
    remove: t("file.remove", { name }),
    uploading: t("file.uploading"),
    uploadingPercent: (percent) => t("file.uploadingPercent", { percent }),
    failed: t("file.uploadFailed"),
    retry: t("file.retry", { name }),
  };
}

/**
 * Resolve the mixed draft-attachment rail strings from the conversation namespace.
 * @param t - conversation namespace translator.
 * @returns translated attachment-rail labels.
 */
export function attachmentRailLabels(t: TranslateNS<"conversation">): AttachmentRailLabels {
  return {
    group: t("attachment.pending"),
    scrollLeft: t("attachment.scrollLeft"),
    scrollRight: t("attachment.scrollRight"),
  };
}
