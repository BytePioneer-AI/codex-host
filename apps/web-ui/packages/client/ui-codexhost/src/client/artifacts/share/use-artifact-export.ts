/** Export and copy actions for local artifacts (Word .docx, PDF, Markdown, HTML, Diagram .mmd/.svg/.png, Web .zip). */
import { useCallback, useState } from "react";
import { isBinaryArtifactPath } from "@codexhost/shared-contracts/artifacts";
import {
  diagramPng,
  saveExportedBlob,
  writeClipboard,
  type MermaidImage,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { buildArtifactExportUrl } from "../artifacts-api.ts";
import { triggerArtifactLocalOpen } from "../artifacts-api-extra.ts";
import { downloadArtifactBytes, readArtifactFileBytes } from "../viewer/artifact-binary-reader.ts";
import { readIsDarkTheme } from "../viewer/diagram-utils.ts";
import {
  isExcalidrawPath,
  parseExcalidrawScene,
  renderExcalidrawToSvgString,
} from "../viewer/excalidraw-scene.ts";
import {
  DOCX_MIME_TYPE,
  buildMarkdownDocxBlob,
  printMarkdownAsPdf,
} from "./document-office-export.ts";

export interface UseArtifactExportOptions {
  readonly artifactId: string;
  readonly title: string;
  readonly version: number;
  readonly entryPath: string;
  readonly mediaType?: string | undefined;
  readonly content: string | null;
  readonly diagramImage?: MermaidImage | null | undefined;
  readonly hostId?: string | undefined;
  readonly onNotify: (message: string, tone?: "success") => void;
  readonly labels: {
    readonly copiedMarkdown: string;
    readonly exported: string;
    readonly exportFailed: string;
    readonly openedLocal: string;
    readonly revealedLocal: string;
    readonly openLocalFailed: string;
  };
}

function resolveOriginalFileName(title: string, entryPath: string): string {
  const cleanPath = entryPath.trim().split(/[?#]/u, 1)[0] ?? "";
  const base = cleanPath.slice(
    Math.max(cleanPath.lastIndexOf("/"), cleanPath.lastIndexOf("\\")) + 1,
  );
  if (base.toLowerCase().endsWith(".excalidraw.json")) {
    return sanitizeExportFilename(title, "excalidraw");
  }
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx > 0 && dotIdx < base.length - 1) {
    return sanitizeExportFilename(title, base.slice(dotIdx + 1).toLowerCase());
  }
  return base.length > 0 ? base : sanitizeExportFilename(title, "bin");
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
  entryPath,
  mediaType,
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
    let svgText: string | null =
      diagramImage !== null && diagramImage !== undefined
        ? decodeSvgFromDataUrl(diagramImage.src)
        : content !== null && content.trim().startsWith("<svg")
          ? content
          : null;
    if (svgText === null && content !== null && isExcalidrawPath(entryPath, mediaType)) {
      const parsed = parseExcalidrawScene(content);
      if (parsed.ok) {
        svgText = renderExcalidrawToSvgString(parsed.scene, {
          dark: readIsDarkTheme(),
          padding: 40,
          includeBackground: true,
        });
      }
    }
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
  }, [
    content,
    diagramImage,
    entryPath,
    labels.exportFailed,
    labels.exported,
    mediaType,
    onNotify,
    title,
  ]);

  const exportDiagramPng = useCallback(async () => {
    let targetImage = diagramImage ?? null;
    if (targetImage === null && content !== null && isExcalidrawPath(entryPath, mediaType)) {
      const parsed = parseExcalidrawScene(content);
      if (parsed.ok) {
        const svgText = renderExcalidrawToSvgString(parsed.scene, {
          dark: readIsDarkTheme(),
          padding: 40,
          includeBackground: true,
        });
        const widthMatch = /\bwidth="(\d+(?:\.\d+)?)"/u.exec(svgText);
        const heightMatch = /\bheight="(\d+(?:\.\d+)?)"/u.exec(svgText);
        targetImage = {
          src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgText)}`,
          width: Math.max(1, Math.round(Number(widthMatch?.[1] ?? 800))),
          height: Math.max(1, Math.round(Number(heightMatch?.[1] ?? 600))),
        };
      }
    }
    if (targetImage === null) {
      onNotify(labels.exportFailed);
      return;
    }
    setExporting(true);
    try {
      const blob = await diagramPng(targetImage, readIsDarkTheme());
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
  }, [
    content,
    diagramImage,
    entryPath,
    labels.exportFailed,
    labels.exported,
    mediaType,
    onNotify,
    title,
  ]);

  const downloadOriginal = useCallback(async () => {
    setExporting(true);
    try {
      const fileName = resolveOriginalFileName(title, entryPath);
      if (!isBinaryArtifactPath(entryPath) && content !== null) {
        const mimeType = mediaType?.trim() || "text/plain;charset=utf-8";
        const blob = new Blob([content], { type: mimeType });
        await saveExportedBlob({ blob, fileName, mimeType });
        onNotify(labels.exported, "success");
        return;
      }
      const res = await readArtifactFileBytes(artifactId, {
        version,
        path: entryPath,
        hostId,
      });
      downloadArtifactBytes(res.bytes, fileName, res.mediaType || mediaType);
      onNotify(labels.exported, "success");
    } catch {
      onNotify(labels.exportFailed);
    } finally {
      setExporting(false);
    }
  }, [
    artifactId,
    content,
    entryPath,
    hostId,
    labels.exportFailed,
    labels.exported,
    mediaType,
    onNotify,
    title,
    version,
  ]);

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

  const openLocal = useCallback(async () => {
    setExporting(true);
    try {
      await triggerArtifactLocalOpen({
        artifactId,
        version,
        path: entryPath || undefined,
        mode: "open",
        hostId,
        onFallbackDownload: downloadOriginal,
        onNotify,
        labels,
      });
    } finally {
      setExporting(false);
    }
  }, [artifactId, downloadOriginal, entryPath, hostId, labels, onNotify, version]);

  const revealLocal = useCallback(async () => {
    setExporting(true);
    try {
      await triggerArtifactLocalOpen({
        artifactId,
        version,
        path: entryPath || undefined,
        mode: "reveal",
        hostId,
        onFallbackDownload: downloadOriginal,
        onNotify,
        labels,
      });
    } finally {
      setExporting(false);
    }
  }, [artifactId, downloadOriginal, entryPath, hostId, labels, onNotify, version]);

  return {
    exporting,
    copyMarkdown,
    openLocal,
    revealLocal,
    exportDocx,
    exportPdf,
    exportMarkdown: () => exportFormat("md"),
    exportHtml: () => exportFormat("html"),
    exportZip: () => exportFormat("zip"),
    exportDiagramMmd,
    exportDiagramSvg,
    exportDiagramPng,
    downloadOriginal,
  };
}
