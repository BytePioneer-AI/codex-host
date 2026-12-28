/** Editorial paper-style word-level diff surface with step-through focus highlighting. */
import { useEffect, useRef, type ReactNode } from "react";
import clsx from "clsx";
import type { WordDiffDocument, WordDiffParagraph, WordDiffSegment } from "./word-diff-helpers.ts";
import css from "./ArtifactWordDiffView.module.css";

export interface ArtifactWordDiffViewProps {
  readonly document: WordDiffDocument;
  readonly activeChangeIndex: number;
  readonly scrollSeq: number;
  readonly onSelectChange?: ((changeIndex: number) => void) | undefined;
}

type SegmentGroup =
  | { readonly kind: "equal"; readonly key: string; readonly text: string }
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
      groups.push({ kind: "equal", key: `eq-${i}`, text: seg.text });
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

function renderParagraphContent(
  paragraph: WordDiffParagraph,
  activeChangeIndex: number,
  onSelectChange?: (changeIndex: number) => void,
): ReactNode {
  const groups = groupSegmentsByChange(paragraph.segments);
  return groups.map((group) => {
    if (group.kind === "equal") {
      return <span key={group.key}>{group.text}</span>;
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
              {seg.text}
            </ins>
          ) : (
            <del key={`${group.key}-del-${idx}`} className={css.removed}>
              {seg.text}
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
    <article ref={containerRef} className={css.paper} data-artifact-word-diff="">
      {document.paragraphs.map((paragraph) => {
        const content = renderParagraphContent(paragraph, activeChangeIndex, onSelectChange);
        const blockClass = clsx(
          css.block,
          paragraph.status === "added" && css.blockAdded,
          paragraph.status === "removed" && css.blockRemoved,
          paragraph.blockKind === "heading" && headingClassForDepth(paragraph.headingDepth),
          paragraph.blockKind === "blockquote" && css.blockquote,
          paragraph.blockKind === "code" && css.codeBlock,
        );

        if (paragraph.blockKind === "code") {
          return (
            <pre key={paragraph.id} className={blockClass} data-diff-status={paragraph.status}>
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
          <div key={paragraph.id} className={blockClass} data-diff-status={paragraph.status}>
            {content}
          </div>
        );
      })}
    </article>
  );
}
