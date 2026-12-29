/** Editorial rich-text word-level diff surface with semantic blocks, GFM tables, and step-through focus. */
import { Fragment, useEffect, useRef, type CSSProperties, type ReactNode } from "react";
import clsx from "clsx";
import type {
  WordDiffDocument,
  WordDiffParagraph,
  WordDiffSegment,
  WordDiffTable,
  WordDiffTableCell,
  WordDiffTableRow,
} from "./word-diff-helpers.ts";
import css from "./ArtifactWordDiffView.module.css";

export interface ArtifactWordDiffViewProps {
  readonly document: WordDiffDocument;
  readonly activeChangeIndex: number;
  readonly scrollSeq: number;
  readonly onSelectChange?: ((changeIndex: number) => void) | undefined;
}

type SegmentGroup =
  | { readonly kind: "equal"; readonly key: string; readonly segments: readonly WordDiffSegment[] }
  | {
      readonly kind: "change";
      readonly key: string;
      readonly changeIndex: number;
      readonly segments: readonly WordDiffSegment[];
    };

function groupSegmentsByChange(segments: readonly WordDiffSegment[]): readonly SegmentGroup[] {
  const groups: SegmentGroup[] = [];
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (seg.kind === "equal" || seg.changeIndex === undefined) {
      const prev = groups[groups.length - 1];
      if (prev !== undefined && prev.kind === "equal") {
        groups[groups.length - 1] = {
          ...prev,
          segments: [...prev.segments, seg],
        };
      } else {
        groups.push({ kind: "equal", key: `eq-${i}`, segments: [seg] });
      }
      continue;
    }
    const prev = groups[groups.length - 1];
    if (prev !== undefined && prev.kind === "change" && prev.changeIndex === seg.changeIndex) {
      groups[groups.length - 1] = {
        ...prev,
        segments: [...prev.segments, seg],
      };
    } else {
      groups.push({
        kind: "change",
        key: `chg-${seg.changeIndex}-${i}`,
        changeIndex: seg.changeIndex,
        segments: [seg],
      });
    }
  }
  return groups;
}

function renderFormattedText(seg: WordDiffSegment, key: string): ReactNode {
  let node: ReactNode = seg.text;
  if (seg.code) {
    node = <code className={css.inlineCode}>{node}</code>;
  }
  if (seg.italic) {
    node = <em>{node}</em>;
  }
  if (seg.bold) {
    node = <strong>{node}</strong>;
  }
  if (seg.href !== undefined) {
    node = (
      <a
        className={css.inlineLink}
        href={seg.href}
        target="_blank"
        rel="noopener noreferrer"
        onClick={(event) => event.stopPropagation()}
      >
        {node}
      </a>
    );
  }
  return <Fragment key={key}>{node}</Fragment>;
}

function renderStaticRichSegments(segments: readonly WordDiffSegment[]): ReactNode {
  return segments.map((seg, idx) => renderFormattedText(seg, `s-${idx}`));
}

function renderDiffSegments(
  segments: readonly WordDiffSegment[],
  activeChangeIndex: number,
  onSelectChange?: (changeIndex: number) => void,
): ReactNode {
  const groups = groupSegmentsByChange(segments);
  return groups.map((group) => {
    if (group.kind === "equal") {
      return (
        <Fragment key={group.key}>
          {group.segments.map((seg, idx) => renderFormattedText(seg, `${group.key}-${idx}`))}
        </Fragment>
      );
    }
    const isActive = group.changeIndex === activeChangeIndex;
    return (
      <span
        key={group.key}
        className={clsx(css.changeGroup, isActive && css.changeGroupActive)}
        data-diff-change-index={group.changeIndex}
        data-active={isActive ? "true" : undefined}
        onClick={onSelectChange !== undefined ? () => onSelectChange(group.changeIndex) : undefined}
      >
        {group.segments.map((seg, idx) =>
          seg.kind === "added" ? (
            <ins key={`${group.key}-ins-${idx}`} className={css.added}>
              {renderFormattedText(seg, `${group.key}-ins-t-${idx}`)}
            </ins>
          ) : (
            <del key={`${group.key}-del-${idx}`} className={css.removed}>
              {renderFormattedText(seg, `${group.key}-del-t-${idx}`)}
            </del>
          ),
        )}
      </span>
    );
  });
}

function headingClassForDepth(depth: WordDiffParagraph["headingDepth"]): string {
  switch (depth) {
    case 1:
      return css.heading1;
    case 2:
      return css.heading2;
    case 3:
      return css.heading3;
    default:
      return css.heading4;
  }
}

function renderHeadingElement(
  paragraph: WordDiffParagraph,
  className: string,
  content: ReactNode,
): ReactNode {
  const props = {
    className,
    "data-diff-status": paragraph.status,
    "data-heading-id": paragraph.headingId,
  };
  switch (paragraph.headingDepth) {
    case 1:
      return <h1 {...props}>{content}</h1>;
    case 2:
      return <h2 {...props}>{content}</h2>;
    case 3:
      return <h3 {...props}>{content}</h3>;
    case 4:
      return <h4 {...props}>{content}</h4>;
    case 5:
      return <h5 {...props}>{content}</h5>;
    case 6:
      return <h6 {...props}>{content}</h6>;
    default:
      return <h2 {...props}>{content}</h2>;
  }
}

function cellAlignStyle(align: WordDiffTableCell["align"]): CSSProperties | undefined {
  if (align === "left" || align === "center" || align === "right") {
    return { textAlign: align };
  }
  return undefined;
}

function renderTableCell(
  cell: WordDiffTableCell,
  row: WordDiffTableRow,
  isHeader: boolean,
  isWholeTableChange: boolean,
  colIndex: number,
  activeChangeIndex: number,
  onSelectChange?: (changeIndex: number) => void,
): ReactNode {
  const isRowWholeChange = row.status === "added" || row.status === "removed";
  const isCellStandaloneChange =
    !isWholeTableChange &&
    !isRowWholeChange &&
    (cell.status === "added" || cell.status === "removed") &&
    cell.firstChangeIndex !== undefined;

  const isActiveCell = isCellStandaloneChange && cell.firstChangeIndex === activeChangeIndex;

  let cellContent: ReactNode;
  if (cell.status === "empty" || cell.segments.length === 0) {
    cellContent = null;
  } else if (
    isWholeTableChange ||
    isRowWholeChange ||
    cell.status === "added" ||
    cell.status === "removed"
  ) {
    const inner = renderStaticRichSegments(cell.segments);
    cellContent =
      cell.status === "removed" ? (
        <del className={css.cellDelText}>{inner}</del>
      ) : cell.status === "added" ? (
        <ins className={css.cellInsText}>{inner}</ins>
      ) : (
        inner
      );
  } else if (cell.status === "modified") {
    cellContent = renderDiffSegments(cell.segments, activeChangeIndex, onSelectChange);
  } else {
    cellContent = renderStaticRichSegments(cell.segments);
  }

  const cellClass = clsx(
    isHeader ? css.tableHeaderCell : css.tableCell,
    cell.status === "added" && css.tableCellAdded,
    cell.status === "removed" && css.tableCellRemoved,
    cell.status === "modified" && css.tableCellModified,
    cell.status === "empty" && css.tableCellEmpty,
    isCellStandaloneChange && css.tableInteractiveCell,
    isActiveCell && css.tableCellActive,
  );

  const commonProps = {
    className: cellClass,
    style: cellAlignStyle(cell.align),
    "data-diff-cell-status": cell.status,
    ...(isCellStandaloneChange && cell.firstChangeIndex !== undefined
      ? {
          "data-diff-change-index": cell.firstChangeIndex,
          "data-active": isActiveCell ? "true" : undefined,
          onClick:
            onSelectChange !== undefined ? () => onSelectChange(cell.firstChangeIndex!) : undefined,
        }
      : {}),
  };

  if (isHeader) {
    return (
      <th key={`${row.id}-c-${colIndex}`} scope="col" {...commonProps}>
        {cellContent}
      </th>
    );
  }
  return (
    <td key={`${row.id}-c-${colIndex}`} {...commonProps}>
      {cellContent}
    </td>
  );
}

function renderTableBlock(
  paragraph: WordDiffParagraph,
  table: WordDiffTable,
  blockClass: string,
  activeChangeIndex: number,
  onSelectChange?: (changeIndex: number) => void,
): ReactNode {
  const isWholeTableChange = paragraph.status === "added" || paragraph.status === "removed";
  const isWholeTableActive =
    isWholeTableChange &&
    paragraph.firstChangeIndex !== undefined &&
    paragraph.firstChangeIndex === activeChangeIndex;

  return (
    <div
      key={paragraph.id}
      className={clsx(blockClass, css.tableBlock, isWholeTableActive && css.tableBlockActive)}
      data-diff-status={paragraph.status}
      {...(isWholeTableChange && paragraph.firstChangeIndex !== undefined
        ? {
            "data-diff-change-index": paragraph.firstChangeIndex,
            "data-active": isWholeTableActive ? "true" : undefined,
            onClick:
              onSelectChange !== undefined
                ? () => onSelectChange(paragraph.firstChangeIndex!)
                : undefined,
          }
        : {})}
    >
      <div className={css.tableScroll}>
        <table className={css.table}>
          <thead>
            <tr className={css.tableHeadRow} data-diff-row-status={table.headerRow.status}>
              {table.headerRow.cells.map((cell, colIdx) =>
                renderTableCell(
                  cell,
                  table.headerRow,
                  true,
                  isWholeTableChange,
                  colIdx,
                  activeChangeIndex,
                  onSelectChange,
                ),
              )}
            </tr>
          </thead>
          <tbody>
            {table.bodyRows.map((row) => {
              const isRowStandaloneChange =
                !isWholeTableChange &&
                (row.status === "added" || row.status === "removed") &&
                row.firstChangeIndex !== undefined;
              const isRowActive =
                isRowStandaloneChange && row.firstChangeIndex === activeChangeIndex;

              return (
                <tr
                  key={row.id}
                  className={clsx(
                    css.tableRow,
                    row.status === "added" && css.tableRowAdded,
                    row.status === "removed" && css.tableRowRemoved,
                    isRowStandaloneChange && css.tableInteractiveRow,
                    isRowActive && css.tableRowActive,
                  )}
                  data-diff-row-status={row.status}
                  {...(isRowStandaloneChange && row.firstChangeIndex !== undefined
                    ? {
                        "data-diff-change-index": row.firstChangeIndex,
                        "data-active": isRowActive ? "true" : undefined,
                        onClick:
                          onSelectChange !== undefined
                            ? () => onSelectChange(row.firstChangeIndex!)
                            : undefined,
                      }
                    : {})}
                >
                  {row.cells.map((cell, colIdx) =>
                    renderTableCell(
                      cell,
                      row,
                      false,
                      isWholeTableChange,
                      colIdx,
                      activeChangeIndex,
                      onSelectChange,
                    ),
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function ArtifactWordDiffView({
  document,
  activeChangeIndex,
  scrollSeq,
  onSelectChange,
}: ArtifactWordDiffViewProps): ReactNode {
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (document.totalChanges <= 0 || activeChangeIndex < 0) return;
    const container = containerRef.current;
    if (container === null) return;
    const target = container.querySelector<HTMLElement>(
      `[data-diff-change-index="${activeChangeIndex}"]`,
    );
    if (target === null || typeof target.scrollIntoView !== "function") return;
    const reducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    target.scrollIntoView({
      behavior: reducedMotion ? "auto" : "smooth",
      block: "center",
    });
  }, [activeChangeIndex, document.totalChanges, scrollSeq]);

  return (
    <article
      ref={containerRef}
      className={css.paper}
      data-artifact-word-diff=""
      data-document-markdown=""
    >
      {document.paragraphs.map((paragraph) => {
        const blockClass = clsx(
          css.block,
          paragraph.status === "modified" && css.blockModified,
          paragraph.status === "added" && css.blockAdded,
          paragraph.status === "removed" && css.blockRemoved,
          paragraph.blockKind === "heading" && headingClassForDepth(paragraph.headingDepth),
          paragraph.blockKind === "blockquote" && css.blockquote,
          paragraph.blockKind === "code" && css.codeBlock,
        );

        if (paragraph.blockKind === "thematic_break") {
          const isBreakChange =
            (paragraph.status === "added" || paragraph.status === "removed") &&
            paragraph.firstChangeIndex !== undefined;
          return (
            <hr
              key={paragraph.id}
              className={clsx(
                css.thematicBreak,
                paragraph.status === "added" && css.blockAdded,
                paragraph.status === "removed" && css.blockRemoved,
              )}
              data-diff-status={paragraph.status}
              {...(isBreakChange && paragraph.firstChangeIndex !== undefined
                ? {
                    "data-diff-change-index": paragraph.firstChangeIndex,
                    "data-active":
                      paragraph.firstChangeIndex === activeChangeIndex ? "true" : undefined,
                    onClick:
                      onSelectChange !== undefined
                        ? () => onSelectChange(paragraph.firstChangeIndex!)
                        : undefined,
                  }
                : {})}
            />
          );
        }

        if (paragraph.blockKind === "table" && paragraph.table !== undefined) {
          return renderTableBlock(
            paragraph,
            paragraph.table,
            blockClass,
            activeChangeIndex,
            onSelectChange,
          );
        }

        if (
          (paragraph.blockKind === "bullet_list" || paragraph.blockKind === "ordered_list") &&
          paragraph.items !== undefined
        ) {
          const isWholeListChange = paragraph.status === "added" || paragraph.status === "removed";
          const isWholeListActive =
            isWholeListChange &&
            paragraph.firstChangeIndex !== undefined &&
            paragraph.firstChangeIndex === activeChangeIndex;
          const ListTag = paragraph.blockKind === "ordered_list" ? "ol" : "ul";
          return (
            <ListTag
              key={paragraph.id}
              start={paragraph.blockKind === "ordered_list" ? paragraph.orderedStart : undefined}
              className={clsx(blockClass, css.listBlock, isWholeListActive && css.listBlockActive)}
              data-diff-status={paragraph.status}
              {...(isWholeListChange && paragraph.firstChangeIndex !== undefined
                ? {
                    "data-diff-change-index": paragraph.firstChangeIndex,
                    "data-active": isWholeListActive ? "true" : undefined,
                    onClick:
                      onSelectChange !== undefined
                        ? () => onSelectChange(paragraph.firstChangeIndex!)
                        : undefined,
                  }
                : {})}
            >
              {paragraph.items.map((item) => {
                const itemContent = isWholeListChange
                  ? renderStaticRichSegments(item.segments)
                  : renderDiffSegments(item.segments, activeChangeIndex, onSelectChange);
                return (
                  <li
                    key={item.id}
                    className={clsx(
                      css.listItem,
                      !isWholeListChange && item.status === "added" && css.listItemAdded,
                      !isWholeListChange && item.status === "removed" && css.listItemRemoved,
                    )}
                    style={
                      item.depth > 0 ? ({ "--list-depth": item.depth } as CSSProperties) : undefined
                    }
                    data-diff-item-status={item.status}
                  >
                    {isWholeListChange && paragraph.status === "removed" ? (
                      <del className={css.cellDelText}>{itemContent}</del>
                    ) : isWholeListChange && paragraph.status === "added" ? (
                      <ins className={css.cellInsText}>{itemContent}</ins>
                    ) : (
                      itemContent
                    )}
                  </li>
                );
              })}
            </ListTag>
          );
        }

        const content = renderDiffSegments(paragraph.segments, activeChangeIndex, onSelectChange);

        if (paragraph.blockKind === "heading") {
          return (
            <Fragment key={paragraph.id}>
              {renderHeadingElement(paragraph, blockClass, content)}
            </Fragment>
          );
        }

        if (paragraph.blockKind === "code") {
          return (
            <pre
              key={paragraph.id}
              className={blockClass}
              data-diff-status={paragraph.status}
              data-code-lang={paragraph.codeLanguage}
            >
              <code>{content}</code>
            </pre>
          );
        }

        if (paragraph.blockKind === "blockquote") {
          return (
            <blockquote
              key={paragraph.id}
              className={blockClass}
              data-diff-status={paragraph.status}
            >
              {content}
            </blockquote>
          );
        }

        return (
          <p key={paragraph.id} className={blockClass} data-diff-status={paragraph.status}>
            {content}
          </p>
        );
      })}
    </article>
  );
}
