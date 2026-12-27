import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { ArrowExpand02Icon, ArrowShrink02Icon } from "@hugeicons/core-free-icons";
import clsx from "clsx";
import { writeRichClipboard } from "../clipboard.ts";
import { IconCheckOutlineRegular, IconCopyOutlineRegular } from "../icons/index.tsx";
import { Tooltip } from "../Tooltip.tsx";
import { UiIcon } from "../UiIcon.tsx";
import { useMarkdownDelegate } from "./MarkdownDelegate.tsx";
import css from "./MarkdownText.module.css";

const COPY_FEEDBACK_MS = 1600;

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function readCellText(cell: HTMLTableCellElement): string {
  if (cell.querySelector(".katex, br") === null) {
    return (cell.textContent ?? "").replace(/\r\n?/g, "\n").trim();
  }
  const clone = cell.cloneNode(true) as HTMLTableCellElement;
  for (const formula of clone.querySelectorAll(".katex")) {
    const tex = formula
      .querySelector('annotation[encoding="application/x-tex"]')
      ?.textContent?.trim();
    if (tex !== undefined && tex.length > 0) {
      const delimiter = formula.closest(".katex-display") === null ? "$" : "$$";
      formula.replaceWith(`${delimiter}${tex}${delimiter}`);
      continue;
    }
    formula.querySelector(".katex-mathml")?.remove();
  }
  for (const lineBreak of clone.querySelectorAll("br")) {
    lineBreak.replaceWith("\n");
  }
  return (clone.textContent ?? "").replace(/\r\n?/g, "\n").trim();
}

function escapeMarkdownCell(text: string): string {
  return text.replace(/(\\*)\|/g, "$1$1\\|").replace(/\n+/g, "<br>");
}

function separatorForAlign(align: string): string {
  if (align === "center") return ":---:";
  if (align === "right" || align === "end") return "---:";
  if (align === "left" || align === "start") return ":---";
  return "---";
}

function serializeHtmlCell(tag: "th" | "td", cell: HTMLTableCellElement): string {
  const align = cell.style.textAlign;
  const styleAttr =
    align === "left" || align === "center" || align === "right"
      ? ` style="text-align:${align}"`
      : "";
  const content = escapeHtml(readCellText(cell)).replace(/\n/g, "<br>");
  return `<${tag}${styleAttr}>${content}</${tag}>`;
}

/**
 * Serialize a rendered Markdown HTML table into both GFM Markdown plain text
 * and clean semantic HTML (stripped of theme classes and dark-mode styles) for
 * spreadsheet and rich-text clipboard pasting.
 */
export function serializeTableForClipboard(table: HTMLTableElement): {
  readonly text: string;
  readonly html: string;
} {
  const headRows = Array.from(table.tHead?.rows ?? []);
  const bodyRows = Array.from(table.tBodies).flatMap((body) => Array.from(body.rows));
  const allRows =
    headRows.length > 0 || bodyRows.length > 0
      ? [...headRows, ...bodyRows]
      : Array.from(table.rows);
  if (allRows.length === 0) {
    return { text: "", html: "" };
  }

  const headerRow = headRows[0] ?? allRows[0]!;
  const dataRows = headRows.length > 0 ? bodyRows : allRows.slice(1);
  const headerCells = Array.from(headerRow.cells);
  const colCount = Math.max(headerCells.length, ...dataRows.map((row) => row.cells.length));
  if (colCount === 0) {
    return { text: "", html: "" };
  }

  const alignments = Array.from(
    { length: colCount },
    (_, index) => headerCells[index]?.style.textAlign ?? "",
  );

  const formatMdRow = (row: HTMLTableRowElement): string => {
    const cells = Array.from({ length: colCount }, (_, index) => {
      const cell = row.cells[index];
      return cell === undefined ? "" : escapeMarkdownCell(readCellText(cell));
    });
    return `| ${cells.join(" | ")} |`;
  };

  const mdLines = [
    formatMdRow(headerRow),
    `| ${alignments.map(separatorForAlign).join(" | ")} |`,
    ...dataRows.map(formatMdRow),
  ];

  const headHtml = `<thead><tr>${Array.from({ length: colCount }, (_, index) => {
    const cell = headerRow.cells[index];
    return cell === undefined ? "<th></th>" : serializeHtmlCell("th", cell);
  }).join("")}</tr></thead>`;

  const bodyHtml =
    dataRows.length > 0
      ? `<tbody>${dataRows
          .map(
            (row) =>
              `<tr>${Array.from({ length: colCount }, (_, index) => {
                const cell = row.cells[index];
                return cell === undefined ? "<td></td>" : serializeHtmlCell("td", cell);
              }).join("")}</tr>`,
          )
          .join("")}</tbody>`
      : "";

  return {
    text: mdLines.join("\n"),
    html: `<table>${headHtml}${bodyHtml}</table>`,
  };
}

export interface MarkdownTableProps {
  readonly wide: boolean;
  readonly copyLabel: string;
  readonly copiedLabel: string;
  readonly fitWidthLabel?: string | undefined;
  readonly restoreWidthLabel?: string | undefined;
  readonly children: ReactNode;
}

/**
 * Wraps a rendered Markdown `<table>` in its horizontal scroll container (keeping
 * `.md-table-wide > table` intact for wide-table breakout layouts) and overlays
 * top-right actions for fit-to-width wrapping and rich HTML/Markdown copying.
 */
export function MarkdownTable({
  wide,
  copyLabel,
  copiedLabel,
  fitWidthLabel = "Fit to width",
  restoreWidthLabel = "Restore width",
  children,
}: MarkdownTableProps): ReactNode {
  const { registerWideTable } = useMarkdownDelegate();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [copied, setCopied] = useState(false);
  const [fitWidth, setFitWidth] = useState(false);
  const [overflows, setOverflows] = useState(false);

  useLayoutEffect(() => {
    if (!wide || fitWidth) return;
    const element = scrollRef.current;
    if (element === null || registerWideTable === undefined) return;
    return registerWideTable(element);
  }, [wide, fitWidth, registerWideTable]);

  useEffect(() => {
    if (fitWidth) return;
    const scrollEl = scrollRef.current;
    if (scrollEl === null) return;
    const measure = () => {
      setOverflows(scrollEl.scrollWidth > scrollEl.clientWidth + 1);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(scrollEl);
    const tableEl = scrollEl.querySelector("table");
    if (tableEl !== null) observer.observe(tableEl);
    return () => {
      observer.disconnect();
    };
  }, [fitWidth, wide]);

  useEffect(
    () => () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    },
    [],
  );

  const handleCopy = useCallback(() => {
    const table = scrollRef.current?.querySelector("table");
    if (table === null || table === undefined) return;
    const payload = serializeTableForClipboard(table);
    if (payload.text.length === 0) return;
    void writeRichClipboard(payload).then((ok) => {
      if (!ok) return;
      setCopied(true);
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        setCopied(false);
      }, COPY_FEEDBACK_MS);
    });
  }, []);

  const label = copied ? copiedLabel : copyLabel;
  const fitLabel = fitWidth ? restoreWidthLabel : fitWidthLabel;
  const showFitToggle = wide || overflows || fitWidth;

  return (
    <div
      className={css.tableBlock}
      data-copied={copied ? "true" : undefined}
      data-fit-width={fitWidth ? "true" : undefined}
    >
      <div className={css.tableActions}>
        {showFitToggle && (
          <Tooltip label={fitLabel} side="top" portal>
            <button
              type="button"
              className={clsx(css.tableCopyButton, fitWidth && css.tableFitButtonActive)}
              data-fit-width={fitWidth ? "true" : undefined}
              aria-label={fitLabel}
              aria-pressed={fitWidth}
              onClick={() => setFitWidth((prev) => !prev)}
            >
              <UiIcon icon={fitWidth ? ArrowExpand02Icon : ArrowShrink02Icon} size={14} />
            </button>
          </Tooltip>
        )}
        <Tooltip label={label} side="top" portal>
          <button
            type="button"
            className={css.tableCopyButton}
            data-copied={copied ? "true" : undefined}
            aria-label={label}
            onClick={handleCopy}
          >
            {copied ? (
              <IconCheckOutlineRegular size={14} className={css.tableCopiedIcon} />
            ) : (
              <IconCopyOutlineRegular size={14} />
            )}
          </button>
        </Tooltip>
      </div>
      <div
        ref={scrollRef}
        className={
          fitWidth
            ? clsx(css.tableScroll, css.tableFit)
            : wide
              ? clsx(css.tableScroll, "md-table-wide")
              : clsx(css.tableScroll, css.tableFill)
        }
        tabIndex={wide && !fitWidth ? 0 : undefined}
      >
        {children}
      </div>
    </div>
  );
}
