/** Clean neutral miniature preview rendered in the upper half of each single-layer gallery card. */
import { memo, type ReactNode } from "react";
import clsx from "clsx";
import type { ArtifactKind } from "@codexhost/shared-contracts/artifacts";
import css from "./ArtifactMiniPaper.module.css";

export interface ArtifactMiniPaperProps {
  readonly kind: ArtifactKind;
  readonly title: string;
  readonly excerpt: string;
}

export function stripDuplicateTitlePrefix(excerpt: string, title: string): string {
  const trimmed = excerpt.trim();
  const cleanTitle = title.trim();
  if (trimmed.length === 0 || cleanTitle.length === 0) return trimmed;
  const normalizedTitle = cleanTitle.replace(/^#+\s*/u, "").trim();
  if (normalizedTitle.length === 0) return trimmed;
  const candidate = trimmed.replace(/^#+\s*/u, "");
  if (candidate.toLowerCase().startsWith(normalizedTitle.toLowerCase())) {
    const rest = candidate
      .slice(normalizedTitle.length)
      .replace(/^[\s:：\-–—·|•]+/u, "")
      .trim();
    return rest;
  }
  return trimmed;
}

function splitExcerptLines(
  excerpt: string,
  title: string,
): {
  readonly lead: string;
  readonly codeSnippet: string | null;
} {
  const trimmed = stripDuplicateTitlePrefix(excerpt, title);
  if (trimmed.length === 0) return { lead: "", codeSnippet: null };
  const codeMatch = trimmed.match(/`([^`]{6,84})`/u);
  if (codeMatch !== null && codeMatch[1] !== undefined) {
    const lead = trimmed
      .replace(codeMatch[0], "")
      .replace(/\s{2,}/gu, " ")
      .trim();
    return { lead: lead.length > 0 ? lead : trimmed, codeSnippet: codeMatch[1] };
  }
  return { lead: trimmed, codeSnippet: null };
}

export const ArtifactMiniPaper = memo(function ArtifactMiniPaper({
  kind,
  title,
  excerpt,
}: ArtifactMiniPaperProps): ReactNode {
  const { lead, codeSnippet } = splitExcerptLines(excerpt, title);

  if (kind === "diagram") {
    return (
      <div className={clsx(css.preview, css.diagram)} aria-hidden="true">
        <div className={css.docHeading}>{title}</div>
        {lead.length > 0 && <p className={css.docExcerpt}>{lead}</p>}
        <div className={css.flowRow}>
          <span className={clsx(css.flowNode, css.flowNodeAccent)} />
          <span className={css.flowWire} />
          <span className={css.flowNode} />
          <span className={css.flowWire} />
          <span className={css.flowNode} />
        </div>
      </div>
    );
  }

  if (kind === "web") {
    return (
      <div className={clsx(css.preview, css.web)} aria-hidden="true">
        <div className={css.webChrome}>
          <span className={css.webDots}>
            <i />
            <i />
            <i />
          </span>
          <span className={css.webUrlBar} />
        </div>
        <div className={css.webBody}>
          <div className={css.webHeading}>{title}</div>
          {lead.length > 0 && <p className={css.webExcerpt}>{lead}</p>}
          <div className={css.webGrid}>
            <span className={css.webTile} />
            <span className={css.webTile} />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={clsx(css.preview, css.doc)} aria-hidden="true">
      <div className={css.docHeading}>{title}</div>
      {lead.length > 0 ? (
        <p className={css.docExcerpt}>{lead}</p>
      ) : (
        <div className={css.docLines}>
          <span className={css.lineLong} />
          <span className={css.lineMed} />
          <span className={css.lineShort} />
        </div>
      )}
      {codeSnippet !== null ? (
        <div className={css.miniCode}>{codeSnippet}</div>
      ) : (
        <div className={css.docTailLines}>
          <span className={css.lineLong} />
          <span className={css.lineShort} />
        </div>
      )}
    </div>
  );
});
