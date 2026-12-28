/** Export and copy actions for local artifacts (Word .docx, PDF, Markdown, HTML, Diagram .mmd/.svg/.png, Web .zip). */
import { useCallback, useState } from "react";
import {
  diagramPng,
  saveExportedBlob,
  writeClipboard,
  type MermaidImage,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { buildArtifactExportUrl } from "../artifacts-api.ts";
import { readIsDarkTheme } from "../viewer/diagram-utils.ts";
import {
  DOCX_MIME_TYPE,
  buildMarkdownDocxBlob,
  printMarkdownAsPdf,
} from "./document-office-export.ts";

export interface UseArtifactExportOptions {
  readonly artifactId: string;
  readonly title: string;
  readonly version: number;
  readonly content: string | null;
  readonly diagramImage?: MermaidImage | null | undefined;
  readonly hostId?: string | undefined;
  readonly onNotify: (message: string, tone?: "success") => void;
  readonly labels: {
    readonly copiedMarkdown: string;
    readonly exported: string;
    readonly exportFailed: string;
  };
}

function sanitizeExportFilename(title: string, extension: string): string {
  const cleaned = title
    .trim()
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/gu, "-")
    .replace(/\s+/gu, "-")
    .replace(/-+/gu, "-")
    .replace(/^-|-$/gu, "");
  const stem = cleaned.length > 0 ? cleaned.slice(0, 80) : "artifact";
  return `${stem}.${extension}`;
}

function decodeSvgFromDataUrl(src: string): string | null {
  const prefix = "data:image/svg+xml;charset=utf-8,";
  if (!src.startsWith(prefix)) return null;
  try {
    return decodeURIComponent(src.slice(prefix.length));
  } catch {
    return null;
  }
}

export function useArtifactExport({
  artifactId,
  title,
  version,
  content,
  diagramImage,
  hostId,
  onNotify,
  labels,
}: UseArtifactExportOptions) {
  const [exporting, setExporting] = useState(false);

  const copyMarkdown = useCallback(async () => {
    if (content === null) return;
    try {
      await writeClipboard(content);
      onNotify(labels.copiedMarkdown, "success");
    } catch {
      onNotify(labels.exportFailed);
    }
  }, [content, labels.copiedMarkdown, labels.exportFailed, onNotify]);

  const exportFormat = useCallback(
    async (format: "md" | "html" | "zip") => {
      setExporting(true);
      try {
        const fileName = sanitizeExportFilename(title, format);
        const mimeType =
          format === "md"
            ? "text/markdown;charset=utf-8"
            : format === "zip"
              ? "application/zip"
              : "text/html;charset=utf-8";
        const url = buildArtifactExportUrl({ artifactId, version, format, hostId });
        const response = await fetch(url, { credentials: "same-origin" });
        if (response.ok) {
          const blob = await response.blob();
          await saveExportedBlob({ blob, fileName, mimeType });
          onNotify(labels.exported, "success");
          return;
        }
        if (format === "md" && content !== null) {
          const blob = new Blob([content], { type: mimeType });
          await saveExportedBlob({ blob, fileName, mimeType });
          onNotify(labels.exported, "success");
          return;
        }
        onNotify(labels.exportFailed);
      } catch {
        if (format === "md" && content !== null) {
          try {
            const fileName = sanitizeExportFilename(title, "md");
            const blob = new Blob([content], { type: "text/markdown;charset=utf-8" });
            await saveExportedBlob({
              blob,
              fileName,
              mimeType: "text/markdown;charset=utf-8",
            });
            onNotify(labels.exported, "success");
            return;
          } catch {
            // Fall through to error toast.
          }
        }
        onNotify(labels.exportFailed);
      } finally {
        setExporting(false);
      }
    },
    [artifactId, content, hostId, labels.exportFailed, labels.exported, onNotify, title, version],
  );

  const exportDiagramMmd = useCallback(async () => {
    if (content === null) return;
    setExporting(true);
    try {
      const mimeType = "text/plain;charset=utf-8";
      const blob = new Blob([content], { type: mimeType });
      await saveExportedBlob({
        blob,
        fileName: sanitizeExportFilename(title, "mmd"),
        mimeType,
      });
      onNotify(labels.exported, "success");
    } catch {
      onNotify(labels.exportFailed);
    } finally {
      setExporting(false);
    }
  }, [content, labels.exportFailed, labels.exported, onNotify, title]);

  const exportDiagramSvg = useCallback(async () => {
    const svgText =
      diagramImage !== null && diagramImage !== undefined
        ? decodeSvgFromDataUrl(diagramImage.src)
        : content !== null && content.trim().startsWith("<svg")
          ? content
          : null;
    if (svgText === null) {
      onNotify(labels.exportFailed);
      return;
    }
    setExporting(true);
    try {
      const mimeType = "image/svg+xml;charset=utf-8";
      const blob = new Blob([svgText], { type: mimeType });
      await saveExportedBlob({
        blob,
        fileName: sanitizeExportFilename(title, "svg"),
        mimeType,
      });
      onNotify(labels.exported, "success");
    } catch {
      onNotify(labels.exportFailed);
    } finally {
      setExporting(false);
    }
  }, [content, diagramImage, labels.exportFailed, labels.exported, onNotify, title]);

  const exportDiagramPng = useCallback(async () => {
    if (diagramImage === null || diagramImage === undefined) {
      onNotify(labels.exportFailed);
      return;
    }
    setExporting(true);
    try {
      const blob = await diagramPng(diagramImage, readIsDarkTheme());
      await saveExportedBlob({
        blob,
        fileName: sanitizeExportFilename(title, "png"),
        mimeType: "image/png",
      });
      onNotify(labels.exported, "success");
    } catch {
      onNotify(labels.exportFailed);
    } finally {
      setExporting(false);
    }
  }, [diagramImage, labels.exportFailed, labels.exported, onNotify, title]);

  const exportDocx = useCallback(async () => {
    if (content === null) {
      onNotify(labels.exportFailed);
      return;
    }
    setExporting(true);
    try {
      const blob = buildMarkdownDocxBlob({ title, markdown: content });
      await saveExportedBlob({
        blob,
        fileName: sanitizeExportFilename(title, "docx"),
        mimeType: DOCX_MIME_TYPE,
      });
      onNotify(labels.exported, "success");
    } catch {
      onNotify(labels.exportFailed);
    } finally {
      setExporting(false);
    }
  }, [content, labels.exportFailed, labels.exported, onNotify, title]);

  const exportPdf = useCallback(async () => {
    if (content === null) {
      onNotify(labels.exportFailed);
      return;
    }
    setExporting(true);
    try {
      await printMarkdownAsPdf({ title, markdown: content });
      onNotify(labels.exported, "success");
    } catch {
      onNotify(labels.exportFailed);
    } finally {
      setExporting(false);
    }
  }, [content, labels.exportFailed, labels.exported, onNotify, title]);

  return {
    exporting,
    copyMarkdown,
    exportDocx,
    exportPdf,
    exportMarkdown: () => exportFormat("md"),
    exportHtml: () => exportFormat("html"),
    exportZip: () => exportFormat("zip"),
    exportDiagramMmd,
    exportDiagramSvg,
    exportDiagramPng,
  };
}
