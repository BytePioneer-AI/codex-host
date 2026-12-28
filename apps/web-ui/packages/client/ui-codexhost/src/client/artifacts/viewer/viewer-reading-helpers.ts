/** Pure helpers for document text zoom persistence, Ask Agent prompts, and outline annotation filtering. */
import type { ArtifactCommentRecord } from "@codexhost/shared-contracts/artifacts";
import {
  filterMarkdownHeadings,
  type MarkdownHeading,
} from "@deepseek-ai/dsh-client-ui-sidebar-documentpreview/markdown-toc";

export const DOCUMENT_ZOOM_STORAGE_KEY = "codexhost.artifact.documentZoomPercent";
export const DOCUMENT_ZOOM_MIN = 85;
export const DOCUMENT_ZOOM_MAX = 130;
export const DOCUMENT_ZOOM_DEFAULT = 100;
export const DOCUMENT_ZOOM_STEP = 5;

export type OutlineFilterMode = "all" | "annotated" | "changed";

export function clampDocumentZoomPercent(value: number): number {
  if (!Number.isFinite(value)) return DOCUMENT_ZOOM_DEFAULT;
  const rounded = Math.round(value);
  return Math.max(DOCUMENT_ZOOM_MIN, Math.min(DOCUMENT_ZOOM_MAX, rounded));
}

export function stepDocumentZoomPercent(current: number, direction: -1 | 1): number {
  const base = clampDocumentZoomPercent(current);
  return clampDocumentZoomPercent(base + direction * DOCUMENT_ZOOM_STEP);
}

export function readStoredDocumentZoom(): number {
  try {
    if (typeof window === "undefined" || !window.localStorage) return DOCUMENT_ZOOM_DEFAULT;
    const raw = window.localStorage.getItem(DOCUMENT_ZOOM_STORAGE_KEY);
    if (raw === null) return DOCUMENT_ZOOM_DEFAULT;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) ? clampDocumentZoomPercent(parsed) : DOCUMENT_ZOOM_DEFAULT;
  } catch {
    return DOCUMENT_ZOOM_DEFAULT;
  }
}

export function writeStoredDocumentZoom(percent: number): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    window.localStorage.setItem(
      DOCUMENT_ZOOM_STORAGE_KEY,
      String(clampDocumentZoomPercent(percent)),
    );
  } catch {
    // Ignore storage quota or opaque-origin failures.
  }
}

export function buildAskAgentPrompt(options: {
  readonly artifactId: string;
  readonly title: string;
  readonly version: number;
  readonly instruction: string;
}): string {
  const trimmedInstruction = options.instruction.trim();
  if (trimmedInstruction.length === 0) return "";
  const rawTitle = options.title.trim() || options.artifactId;
  const safeTitle = rawTitle.replaceAll("[", "(").replaceAll("]", ")");
  const safeVersion = Math.max(1, Math.floor(options.version || 1));
  const link = `[${safeTitle}](codexhost://artifact/${options.artifactId}?v=${safeVersion})`;
  return `${link}\n${trimmedInstruction}`;
}

export function normalizeHeadingSlug(slug: string): string {
  return slug.trim().toLowerCase();
}

export function collectAnnotatedHeadingIds(
  comments: readonly ArtifactCommentRecord[],
): ReadonlySet<string> {
  const slugs = new Set<string>();
  for (const comment of comments) {
    if (comment.status === "resolved") continue;
    if (comment.anchor.kind !== "document_text") continue;
    const slug = comment.anchor.headingSlug;
    if (slug !== undefined && slug.trim().length > 0) {
      slugs.add(normalizeHeadingSlug(slug));
    }
  }
  return slugs;
}

export function filterOutlineHeadings(
  headings: readonly MarkdownHeading[],
  query: string,
  filterMode: OutlineFilterMode,
  annotatedHeadingIds?: ReadonlySet<string>,
  changedHeadingIds?: ReadonlySet<string>,
): readonly MarkdownHeading[] {
  let base = headings;
  if (filterMode === "annotated" && annotatedHeadingIds !== undefined) {
    base = headings.filter((heading) => annotatedHeadingIds.has(normalizeHeadingSlug(heading.id)));
  } else if (filterMode === "changed" && changedHeadingIds !== undefined) {
    base = headings.filter((heading) => changedHeadingIds.has(normalizeHeadingSlug(heading.id)));
  }
  return filterMarkdownHeadings(base, query);
}
