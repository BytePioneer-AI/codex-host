/** Localized copy adapters for Cordis-free Markdown primitives. */

import type {
  MarkdownLabels,
  ResponseAnnotationLabels,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { ChatViewSlotProps } from "./contract/slots.ts";

/**
 * Build the complete Markdown chrome copy for one locale revision.
 * @param t - Chat locale seat.
 * @returns Labels for code fences and footnotes.
 */
export function markdownLabels(t: ChatViewSlotProps["t"]): MarkdownLabels {
  return {
    code: {
      copyLabel: t("copy"),
      copiedLabel: t("copied"),
      toolbarLabels: {
        codeLabel: t("codeBlock.title"),
        wrapLabel: t("codeBlock.wrap"),
        unwrapLabel: t("codeBlock.unwrap"),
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

/**
 * Build the response-annotation copy for one locale revision.
 * @param t - Chat locale seat.
 * @returns Labels for the annotation chip, its card, and a reply's citation.
 */
export function annotationLabels(t: ChatViewSlotProps["t"]): ResponseAnnotationLabels {
  return {
    label: (index) => t("annotation.label", { index }),
    railLabel: (index) => t("annotation.chipLabel", { index }),
    railTitle: (index, excerpt) => t("annotation.title", { index, excerpt }),
    remove: (index) => t("annotation.remove", { index }),
    selectedText: t("annotation.selectedText"),
    userComment: t("annotation.userComment"),
    editPlaceholder: t("selection.commentPlaceholder"),
    save: t("annotation.save"),
    cancel: t("message.edit.cancel"),
    removeAction: t("annotation.removeAction"),
  };
}
