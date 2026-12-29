/** Shared formatting, icon lookup, and primitive label builders for Artifacts UI. */
import { createElement, type ReactNode } from "react";
import {
  BrowserIcon,
  File02Icon,
  Image01Icon,
  Table01Icon,
  WorkflowSquare01Icon,
} from "@hugeicons/core-free-icons";
import type { ArtifactAuthorKind, ArtifactKind } from "@codexhost/shared-contracts/artifacts";
import {
  fileSizeText,
  UiIcon,
  type DiffBlockLabels,
  type MarkdownLabels,
  type UiIconData,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { ArtifactsTranslate } from "./locales.ts";

export function artifactKindIconData(kind: ArtifactKind): UiIconData {
  switch (kind) {
    case "diagram":
      return WorkflowSquare01Icon;
    case "web":
      return BrowserIcon;
    case "data":
      return Table01Icon;
    case "image":
      return Image01Icon;
    case "document":
    default:
      return File02Icon;
  }
}

export function artifactKindIcon(kind: ArtifactKind, size = 15): ReactNode {
  return createElement(UiIcon, { icon: artifactKindIconData(kind), size });
}

const FORMAT_EXTENSION_BADGE_MAP: Readonly<Record<string, string>> = {
  ".pdf": "PDF",
  ".docx": "DOCX",
  ".pptx": "PPTX",
  ".xlsx": "XLSX",
  ".xls": "XLS",
  ".csv": "CSV",
  ".tsv": "TSV",
  ".json": "JSON",
  ".jsonl": "JSON",
  ".ndjson": "JSON",
  ".yaml": "YAML",
  ".yml": "YAML",
  ".toml": "TOML",
  ".xml": "XML",
  ".excalidraw": "EXCALIDRAW",
  ".tsx": "REACT",
  ".jsx": "REACT",
  ".svg": "SVG",
  ".png": "PNG",
  ".jpg": "JPG",
  ".jpeg": "JPG",
  ".webp": "WEBP",
  ".gif": "GIF",
};

/** Return a short uppercase format badge label for notable entry file extensions, or null for default Markdown/HTML/Mermaid. */
export function artifactFormatExtensionBadge(entryPath: string): string | null {
  const clean = entryPath.trim().split(/[?#]/u, 1)[0]?.toLowerCase() ?? "";
  if (clean.length === 0) return null;
  if (clean.endsWith(".excalidraw.json")) return "EXCALIDRAW";
  const lastSlash = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  const base = lastSlash === -1 ? clean : clean.slice(lastSlash + 1);
  const dotIndex = base.lastIndexOf(".");
  if (dotIndex <= 0 || dotIndex === base.length - 1) return null;
  const ext = base.slice(dotIndex);
  return FORMAT_EXTENSION_BADGE_MAP[ext] ?? null;
}

export function formatArtifactRelativeTime(
  timestamp: string | number,
  t: ArtifactsTranslate,
  nowMs = Date.now(),
): string {
  const ms = typeof timestamp === "number" ? timestamp : Date.parse(timestamp);
  if (!Number.isFinite(ms)) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - ms) / 1000));
  if (diffSec < 60) return t("time.justNow");
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return t("time.minutesAgo", { count: diffMin });
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return t("time.hoursAgo", { count: diffHour });
  const diffDay = Math.floor(diffHour / 24);
  return t("time.daysAgo", { count: diffDay });
}

export function formatArtifactBytes(bytes: number): string {
  return fileSizeText(Math.max(0, bytes));
}

export function artifactAuthorLabel(authorKind: ArtifactAuthorKind, t: ArtifactsTranslate): string {
  switch (authorKind) {
    case "agent":
      return t("author.agent");
    case "user":
      return t("author.user");
    case "sync":
      return t("author.sync");
    case "promote":
      return t("author.promote");
  }
}

export function buildArtifactMarkdownLabels(t: ArtifactsTranslate): MarkdownLabels {
  return {
    code: {
      copyLabel: t("markdown.code.copy"),
      copiedLabel: t("markdown.code.copied"),
      toolbarLabels: {
        codeLabel: t("markdown.code.title"),
        wrapLabel: t("markdown.code.wrap"),
        unwrapLabel: t("markdown.code.unwrap"),
      },
    },
    footnotes: t("markdown.footnotes"),
    mermaid: {
      diagram: t("markdown.mermaid.diagram"),
      source: t("markdown.mermaid.source"),
      failed: t("markdown.mermaid.failed"),
      expand: t("markdown.mermaid.expand"),
      close: t("markdown.mermaid.close"),
      zoomIn: t("markdown.mermaid.zoomIn"),
      zoomOut: t("markdown.mermaid.zoomOut"),
      fit: t("markdown.mermaid.fit"),
      download: t("markdown.mermaid.download"),
      downloading: t("markdown.mermaid.downloading"),
      downloadFailed: t("markdown.mermaid.downloadFailed"),
    },
  };
}

export function buildArtifactDiffLabels(t: ArtifactsTranslate): DiffBlockLabels {
  return {
    codeLabel: t("markdown.code.title"),
    wrapLabel: t("markdown.code.wrap"),
    unwrapLabel: t("markdown.code.unwrap"),
    copy: t("diff.copy"),
    copied: t("diff.copied"),
    collapseAria: t("diff.collapseAria"),
    expandAria: (hidden) => t("diff.expandAria", { hidden }),
    collapse: t("diff.collapse"),
    expand: (hidden) => t("diff.expand", { hidden }),
  };
}
