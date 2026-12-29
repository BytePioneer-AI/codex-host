/** Pure helpers for document reading-mode editorial opening header and metadata. */
import type { ArtifactAuthorKind } from "@codexhost/shared-contracts/artifacts";
import { artifactAuthorLabel, formatArtifactRelativeTime } from "../artifact-format.ts";
import type { ArtifactsTranslate } from "../locales.ts";

export interface SplitLeadingDocumentHeadingResult {
  /** Plain leading H1 text extracted for the editorial header, or null if kept inside Markdown body. */
  readonly heading: string | null;
  /** Whether the document starts with any ATX H1 (plain or with inline markdown). */
  readonly hasLeadingH1: boolean;
  /** Remaining Markdown content to pass to MarkdownText. */
  readonly body: string;
}

const LEADING_H1_RE = /^(?:[ \t]*\r?\n)*#[ \t]+([^\r\n]+?)(?:[ \t]+#+)?[ \t]*(?:\r?\n|$)/;
const INLINE_MARKDOWN_RE = /[`*_\[\]<>!\\]/;

/**
 * Split a plain leading ATX `# Heading` out of document Markdown so the editorial
 * header can place metadata right beneath the title without rendering a second H1
 * or shifting rendered heading indices used by the Table of Contents.
 */
export function splitLeadingDocumentHeading(markdown: string): SplitLeadingDocumentHeadingResult {
  const match = LEADING_H1_RE.exec(markdown);
  if (match === null) {
    return { heading: null, hasLeadingH1: false, body: markdown };
  }
  const rawHeading = (match[1] ?? "").trim();
  if (rawHeading.length === 0 || INLINE_MARKDOWN_RE.test(rawHeading)) {
    return { heading: null, hasLeadingH1: true, body: markdown };
  }
  const body = markdown.slice(match[0].length).replace(/^(?:[ \t]*\r?\n)+/, "");
  return { heading: rawHeading, hasLeadingH1: true, body };
}

/** Extract the final directory name from an absolute or relative project path. */
export function extractProjectName(projectPath: string | null | undefined): string | null {
  if (!projectPath) return null;
  const trimmed = projectPath.trim().replace(/[\\/]+$/, "");
  if (trimmed.length === 0) return null;
  const parts = trimmed.split(/[\\/]/).filter((part) => part.length > 0);
  const last = parts[parts.length - 1];
  return last && last.length > 0 ? last : null;
}

export interface DocumentEditorialMetaInput {
  readonly authorKind?: ArtifactAuthorKind | undefined;
  readonly projectPath?: string | null | undefined;
  readonly version: number;
  readonly timestamp?: string | undefined;
  readonly nowMs?: number | undefined;
  readonly t: ArtifactsTranslate;
}

/** Build ordered, non-empty editorial metadata chips from real artifact fields only. */
export function buildDocumentEditorialMetaItems(
  input: DocumentEditorialMetaInput,
): readonly string[] {
  const items: string[] = [];
  if (input.authorKind !== undefined) {
    const author = artifactAuthorLabel(input.authorKind, input.t);
    if (author) items.push(author);
  }
  const projectName = extractProjectName(input.projectPath);
  if (projectName !== null) {
    items.push(projectName);
  }
  items.push(input.t("version.label", { version: input.version }));
  if (input.timestamp) {
    const relative = formatArtifactRelativeTime(input.timestamp, input.t, input.nowMs);
    if (relative) items.push(relative);
  }
  return items;
}
