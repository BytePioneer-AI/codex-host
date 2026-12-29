/** Lightweight public sub-export for Markdown TOC without office/PDF dependencies. */
export { MarkdownToc } from "./MarkdownToc.tsx";
export type { MarkdownTocProps } from "./MarkdownToc.tsx";
export {
  buildMarkdownTocTree,
  collectRenderedMarkdownHeadings,
  extractMarkdownHeadings,
  filterMarkdownHeadings,
  slugifyHeading,
  stripInlineMarkdown,
} from "./markdown-toc.ts";
export type { MarkdownHeading, MarkdownHeadingDepth, MarkdownTocNode } from "./markdown-toc.ts";
