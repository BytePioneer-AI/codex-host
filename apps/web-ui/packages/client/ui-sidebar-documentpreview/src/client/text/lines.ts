/** Source-line helpers shared by the plain renderer and the document scroller. */

/** A zero-line page is past EOF. One empty line has lines: 1 and text: "". */
export interface TextPage {
  readonly text: string;
  readonly lines: number;
}

/** One loaded window, retaining its 1-based start position in the source. */
export interface DocumentTextPage extends TextPage {
  readonly offset: number;
}

/**
 * Split a loaded page into its source lines.
 * @param page - source page.
 * @returns its lines, preserving one empty line but excluding a zero-line page.
 */
export function linesOf(page: TextPage): string[] {
  return page.lines === 0 ? [] : page.text.split("\n");
}

/** Loaded source page with its 1-based start position. */
export type LoadedPage = DocumentTextPage;

/**
 * Order loaded pages by source position.
 * @param pages - stored page table.
 * @returns pages in source order.
 */
export function loadedPages(pages: Readonly<Record<number, TextPage>>): LoadedPage[] {
  return Object.entries(pages)
    .map(([offset, page]) => ({ offset: Number(offset), ...page }))
    .sort((left, right) => left.offset - right.offset);
}

/**
 * Find the end of the loaded source prefix.
 * @param pages - ordered pages.
 * @returns the last loaded source line, or zero.
 */
export function lastLineLoaded(pages: readonly LoadedPage[]): number {
  const last = pages.at(-1);
  return last === undefined ? 0 : last.offset + last.lines - 1;
}

/**
 * Reveal a plain-text or highlighted source line.
 * @param body - scrolling document body or code-content viewport.
 * @param line - 1-based source line to reveal.
 * @returns Whether the current renderer exposes that line.
 */
export function scrollToLine(body: HTMLElement, line: number): boolean {
  if (!Number.isSafeInteger(line) || line < 1) return false;
  const row = body.hasAttribute("data-code-block-content")
    ? body.querySelectorAll<HTMLElement>("pre .line")[line - 1]
    : body.querySelector<HTMLElement>(`[data-textpreview-line="${line}"]`);
  if (row === undefined || row === null) return false;
  // A caller's plain-text scrollport need not be the row's offset parent.
  const top =
    row.offsetParent === body
      ? row.offsetTop
      : body.scrollTop +
        row.getBoundingClientRect().top -
        body.getBoundingClientRect().top -
        body.clientTop;
  body.scrollTop = Math.max(0, top);
  return true;
}
