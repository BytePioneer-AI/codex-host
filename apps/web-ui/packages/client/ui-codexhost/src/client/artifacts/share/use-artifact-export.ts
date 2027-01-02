/** Kind-aware downloads of the selected artifact version and local file actions. */
import { useCallback, useState } from "react";
import { isBinaryArtifactPath, type ArtifactKind } from "@codexhost/shared-contracts/artifacts";
import {
  diagramPng,
  saveExportedBlob,
  writeClipboard,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { buildArtifactExportUrl } from "../artifacts-api.ts";
import { triggerArtifactLocalOpen } from "../artifacts-api-extra.ts";
import { downloadArtifactBytes, readArtifactFileBytes } from "../viewer/artifact-binary-reader.ts";
import { readIsDarkTheme } from "../viewer/diagram-utils.ts";
import { packArtifactWebVersion } from "../viewer/use-artifact-web-sandbox.ts";
import {
  convertImage,
  exportDiagramImage,
  offlineHtmlBlob,
  standalonePage,
} from "./offline-export.ts";
import { buildMarkdownDocxBlob, printMarkdownAsPdf } from "./document-office-export.ts";

export interface UseArtifactExportOptions {
  readonly artifactId: string;
  readonly title: string;
  readonly version: number;
  readonly entryPath: string;
  readonly mediaType?: string | undefined;
  readonly content: string | null;
  readonly kind: ArtifactKind | undefined;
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
  kind,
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

  async function saveAs(extension: string, build: () => Promise<Blob> | Blob) {
    setExporting(true);
    try {
      const blob = await build();
      await saveExportedBlob({
        blob,
        fileName: sanitizeExportFilename(title, extension),
        mimeType: blob.type,
      });
      onNotify(labels.exported, "success");
    } catch {
      onNotify(labels.exportFailed);
    } finally {
      setExporting(false);
    }
  }

  function textContent(): string {
    if (content === null) throw new Error("Artifact text is unavailable");
    return content;
  }

  async function fetchExport(format: "md" | "html" | "zip"): Promise<Blob> {
    const url = buildArtifactExportUrl({ artifactId, version, format, hostId });
    const response = await fetch(url, { credentials: "same-origin" });
    if (!response.ok) throw new Error("Artifact export failed");
    if (format === "html") return offlineHtmlBlob(await response.text());
    const blob = await response.blob();
    const type = format === "zip" ? "application/zip" : "text/markdown;charset=utf-8";
    return blob.slice(0, blob.size, type);
  }

  function exportHtml() {
    return saveAs("html", async () => {
      if (kind === "web") {
        const { srcDoc } = await packArtifactWebVersion({
          artifactId,
          version,
          entryPath,
          hostId,
          mountGeneration: null,
          signal: new AbortController().signal,
        });
        return offlineHtmlBlob(standalonePage(title, { srcDoc }));
      }
      if (kind === "diagram") {
        const image = await exportDiagramImage(textContent(), entryPath, mediaType);
        return offlineHtmlBlob(standalonePage(title, { image }));
      }
      return fetchExport("html");
    });
  }

  function exportDiagramSvg() {
    return saveAs("svg", async () => {
      const image = await exportDiagramImage(textContent(), entryPath, mediaType);
      const svg = decodeSvgFromDataUrl(image.src);
      if (!svg) throw new Error("Invalid diagram image");
      return new Blob([svg], { type: "image/svg+xml;charset=utf-8" });
    });
  }

  function exportRaster(format: "jpg" | "png") {
    return saveAs(format, async () => {
      if (kind === "image") {
        const file = await readArtifactFileBytes(artifactId, { version, hostId });
        return convertImage(new Blob([file.bytes], { type: file.mediaType }), format);
      }
      const image = await exportDiagramImage(textContent(), entryPath, mediaType);
      return diagramPng(image, readIsDarkTheme());
    });
  }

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
    exportDocx: () =>
      saveAs("docx", () => buildMarkdownDocxBlob({ title, markdown: textContent() })),
    exportPdf,
    exportMarkdown: () =>
      saveAs("md", async () => {
        try {
          return await fetchExport("md");
        } catch {
          return new Blob([textContent()], { type: "text/markdown;charset=utf-8" });
        }
      }),
    exportHtml,
    exportZip: () => saveAs("zip", () => fetchExport("zip")),
    exportDiagramMmd: () =>
      saveAs("mmd", () => new Blob([textContent()], { type: "text/plain;charset=utf-8" })),
    exportDiagramSvg,
    exportRaster,
    downloadOriginal,
  };
}
