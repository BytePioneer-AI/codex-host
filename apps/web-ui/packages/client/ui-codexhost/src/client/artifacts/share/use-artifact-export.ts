/** Export and copy actions for local artifacts (Wave 1: Markdown & offline HTML). */
import { useCallback, useState } from "react";
import { saveExportedBlob, writeClipboard } from "@deepseek-ai/dsh-client-ui-primitives";
import { buildArtifactExportUrl } from "../artifacts-api.ts";

export interface UseArtifactExportOptions {
  readonly artifactId: string;
  readonly title: string;
  readonly version: number;
  readonly content: string | null;
  readonly hostId?: string | undefined;
  readonly onNotify: (message: string, tone?: "success") => void;
  readonly labels: {
    readonly copiedMarkdown: string;
    readonly exported: string;
    readonly exportFailed: string;
  };
}

function sanitizeExportFilename(title: string, extension: "md" | "html"): string {
  const cleaned = title
    .trim()
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/gu, "-")
    .replace(/\s+/gu, "-")
    .replace(/-+/gu, "-")
    .replace(/^-|-$/gu, "");
  const stem = cleaned.length > 0 ? cleaned.slice(0, 80) : "artifact";
  return `${stem}.${extension}`;
}

export function useArtifactExport({
  artifactId,
  title,
  version,
  content,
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
    async (format: "md" | "html") => {
      setExporting(true);
      try {
        const fileName = sanitizeExportFilename(title, format);
        const mimeType =
          format === "md" ? "text/markdown;charset=utf-8" : "text/html;charset=utf-8";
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

  return {
    exporting,
    copyMarkdown,
    exportMarkdown: () => exportFormat("md"),
    exportHtml: () => exportFormat("html"),
  };
}
