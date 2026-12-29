/**
 * Pure geometry helpers mapping between PDF scrollport offsets and stable
 * page-based reading anchors (`page` + `offsetRatio`).
 *
 * Anchoring by page + relative intra-page offset preserves the exact reading
 * location across session switches, mixed-size (portrait/landscape) pages, and
 * sidebar-width changes where absolute pixel offsets drift.
 */

/** Vertical geometry of one PDF page container relative to scrollport content origin. */
export interface PdfPageMetric {
  readonly page: number;
  readonly top: number;
  readonly height: number;
}

/** Stable reading location within a PDF document. */
export interface PdfReadingAnchor {
  readonly page: number;
  /** Fraction in `[0, 0.9999]` of `page`'s height scrolled past the viewport top. */
  readonly offsetRatio: number;
}

const MAX_OFFSET_RATIO = 0.9999;

/** Clamp and round an untrusted intra-page offset ratio, returning `undefined` if invalid. */
export function sanitizePageOffsetRatio(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value >= 1) {
    return undefined;
  }
  const clamped = Math.min(MAX_OFFSET_RATIO, Math.max(0, value));
  return Math.round(clamped * 10_000) / 10_000;
}

function normalizePages(pages: readonly PdfPageMetric[]): PdfPageMetric[] {
  const valid = pages.filter((item) => item.page >= 1 && item.height > 0);
  if (valid.length <= 1) return valid;
  let sorted = true;
  for (let i = 1; i < valid.length; i += 1) {
    if (valid[i]!.page < valid[i - 1]!.page) {
      sorted = false;
      break;
    }
  }
  return sorted ? valid : [...valid].sort((a, b) => a.page - b.page);
}

/**
 * Deterministically resolve the current reading anchor from `scrollTop` and
 * page boxes, independent of `IntersectionObserver` callback ordering.
 */
export function resolvePdfReadingAnchor(
  scrollTop: number,
  pages: readonly PdfPageMetric[],
): PdfReadingAnchor | undefined {
  const ordered = normalizePages(pages);
  if (ordered.length === 0) return undefined;
  const clampedScroll = Number.isFinite(scrollTop) ? Math.max(0, scrollTop) : 0;
  const first = ordered[0]!;
  if (clampedScroll <= first.top) {
    return { page: first.page, offsetRatio: 0 };
  }
  for (let i = 0; i < ordered.length; i += 1) {
    const current = ordered[i]!;
    const bottom = current.top + current.height;
    if (clampedScroll < bottom) {
      const ratio = sanitizePageOffsetRatio((clampedScroll - current.top) / current.height) ?? 0;
      return { page: current.page, offsetRatio: ratio };
    }
    const next = ordered[i + 1];
    if (next !== undefined && clampedScroll < next.top) {
      // Scroll top sits inside the gap between pages: anchor at the top of the next page.
      return { page: next.page, offsetRatio: 0 };
    }
  }
  const last = ordered[ordered.length - 1]!;
  return { page: last.page, offsetRatio: MAX_OFFSET_RATIO };
}

/**
 * Convert a saved reading anchor back into a scrollport `scrollTop` using
 * current rendered/placeholder page boxes.
 */
export function resolvePdfAnchorScrollTop(
  anchor: PdfReadingAnchor,
  pages: readonly PdfPageMetric[],
): number | undefined {
  const ordered = normalizePages(pages);
  if (ordered.length === 0) return undefined;
  const targetPage = Math.max(1, Math.floor(anchor.page));
  let metric = ordered.find((item) => item.page === targetPage);
  if (metric === undefined) {
    // Clamp gracefully if a reloaded PDF has fewer pages than before.
    const last = ordered[ordered.length - 1]!;
    metric = targetPage > last.page ? last : ordered[0]!;
  }
  const ratio = sanitizePageOffsetRatio(anchor.offsetRatio) ?? 0;
  return Math.max(0, Math.round(metric.top + metric.height * ratio));
}

/** Read current PDF page boxes relative to `scrollport`'s content origin. */
export function collectPdfPageMetrics(
  scrollport: HTMLElement,
  container: HTMLElement,
): PdfPageMetric[] {
  const scrollportTop = scrollport.getBoundingClientRect().top;
  const scrollTop = scrollport.scrollTop;
  const nodes = container.querySelectorAll<HTMLElement>("[data-pdf-page]");
  const metrics: PdfPageMetric[] = [];
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i];
    if (node === undefined) continue;
    const page = Number(node.dataset.pdfPage);
    if (!Number.isSafeInteger(page) || page < 1) continue;
    const rect = node.getBoundingClientRect();
    if (rect.height <= 0) continue;
    metrics.push({
      page,
      top: rect.top - scrollportTop + scrollTop,
      height: rect.height,
    });
  }
  return metrics;
}
