/** Monochrome SVG tool and action glyphs for ImageAnnotator. */
import type { ReactNode } from "react";
import type { AnnotationTool } from "./image-annotator-core.ts";
import {
  IconCheckOutlineRegular,
  IconCopyOutlineRegular,
  IconDownloadOutlineRegular,
  IconPlusOutlineRegular,
  IconTrashOutlineRegular,
} from "./icons/index.tsx";

export function ToolGlyph({ tool }: { readonly tool: AnnotationTool }): ReactNode {
  switch (tool) {
    case "view":
      return (
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M18 11V6a2 2 0 0 0-4 0" />
          <path d="M14 10V4a2 2 0 0 0-4 0v6" />
          <path d="M10 10.5V6a2 2 0 0 0-4 0v8" />
          <path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.9-5.9-2.4L3.3 16a2 2 0 0 1 2.9-2.7L8 15" />
        </svg>
      );
    case "rect":
      return (
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <rect x="3.5" y="5.5" width="17" height="13" rx="2.5" />
        </svg>
      );
    case "ellipse":
      return (
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
          aria-hidden="true"
        >
          <ellipse cx="12" cy="12" rx="8.5" ry="6.5" />
        </svg>
      );
    case "arrow":
      return (
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M6 18L18 6" />
          <path d="M9.5 6H18v8.5" />
        </svg>
      );
    case "pen":
      return (
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M17 3.5a2.12 2.12 0 0 1 3 3L7.5 19l-4 1 1-4z" />
        </svg>
      );
    case "highlighter":
      return (
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="m9 11-6 6v3h9l3-3" />
          <path d="m21 12-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L13 4" />
        </svg>
      );
    case "text":
      return (
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.85"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M5 7V5h14v2" />
          <path d="M12 5v14" />
          <path d="M9 19h6" />
        </svg>
      );
    case "number":
      return (
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="8.5" />
          <path d="M10.5 9.8 12.2 8.2V16" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case "mosaic":
      return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <rect x="4" y="4" width="4.5" height="4.5" rx="1" />
          <rect x="13" y="4" width="4.5" height="4.5" rx="1" opacity="0.45" />
          <rect x="8.5" y="8.5" width="4.5" height="4.5" rx="1" opacity="0.72" />
          <rect x="17.5" y="8.5" width="2.5" height="4.5" rx="0.8" opacity="0.35" />
          <rect x="4" y="13" width="4.5" height="4.5" rx="1" opacity="0.45" />
          <rect x="13" y="13" width="4.5" height="4.5" rx="1" />
          <rect x="8.5" y="17.5" width="4.5" height="2.5" rx="0.8" opacity="0.4" />
          <rect x="17.5" y="17.5" width="2.5" height="2.5" rx="0.8" />
        </svg>
      );
  }
}

export function ActionGlyph({
  kind,
}: {
  readonly kind:
    "undo" | "redo" | "clear" | "copy" | "save" | "check" | "plus" | "zoomIn" | "zoomOut";
}): ReactNode {
  switch (kind) {
    case "undo":
      return (
        <svg
          width="15"
          height="15"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M9 14 4 9l5-5" />
          <path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />
        </svg>
      );
    case "redo":
      return (
        <svg
          width="15"
          height="15"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="m15 14 5-5-5-5" />
          <path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13" />
        </svg>
      );
    case "clear":
      return <IconTrashOutlineRegular size={15} aria-hidden="true" />;
    case "copy":
      return <IconCopyOutlineRegular size={15} aria-hidden="true" />;
    case "save":
      return <IconDownloadOutlineRegular size={15} aria-hidden="true" />;
    case "check":
      return <IconCheckOutlineRegular size={14} aria-hidden="true" />;
    case "plus":
      return <IconPlusOutlineRegular size={15} aria-hidden="true" />;
    case "zoomIn":
      return (
        <svg
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          aria-hidden="true"
        >
          <path d="M5 12h14" />
          <path d="M12 5v14" />
        </svg>
      );
    case "zoomOut":
      return (
        <svg
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          aria-hidden="true"
        >
          <path d="M5 12h14" />
        </svg>
      );
  }
}
