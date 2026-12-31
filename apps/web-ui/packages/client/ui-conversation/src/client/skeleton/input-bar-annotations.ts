import type {
  ResponseAnnotationLabels,
  ResponseAnnotationTrayLabels,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { ComposerBarProps } from "../contract/slots.ts";
import type { DraftResponseAnnotation } from "../contract/input.ts";

export function buildResponseAnnotationTrayLabels(
  t: ComposerBarProps["t"],
): ResponseAnnotationTrayLabels {
  return {
    regionAria: t("annotation.rail"),
    count: (count) => t("annotation.trayCount", { count }),
    clearAll: t("annotation.clearAll"),
    collapse: t("annotation.collapse"),
    expand: t("annotation.expand"),
    emptyComment: t("annotation.emptyComment"),
    editHint: (index) => t("annotation.editHint", { index }),
    revealHint: (index) => t("annotation.revealHint", { index }),
    remove: (index) => t("annotation.remove", { index }),
  };
}

export function buildResponseAnnotationCardLabels(
  t: ComposerBarProps["t"],
): ResponseAnnotationLabels {
  return {
    label: (index) => t("annotation.label", { index }),
    railLabel: (index) => `${String(index)}.`,
    selectedText: t("annotation.quotedText"),
    userComment: t("annotation.userComment"),
    railTitle: (index, excerpt) => `${String(index)}. ${excerpt}`,
    remove: (index) => t("annotation.remove", { index }),
    editPlaceholder: t("annotation.editPlaceholder"),
    save: t("annotation.save"),
    cancel: t("annotation.cancel"),
    removeAction: t("annotation.removeAction"),
  };
}

export function mapResponseAnnotationTrayItems(annotations: readonly DraftResponseAnnotation[]) {
  return annotations.map((annotation) => ({
    id: annotation.id,
    text: annotation.text,
    ...(annotation.annotation === undefined ? {} : { annotation: annotation.annotation }),
    ...(annotation.from === undefined ? {} : { from: annotation.from }),
    ...(annotation.sourceId === undefined ? {} : { sourceId: annotation.sourceId }),
    ...(annotation.seq === undefined ? {} : { seq: annotation.seq }),
    canReveal: annotation.anchor !== undefined,
  }));
}
