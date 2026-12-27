/** Pure-CSS miniature medium preview rendered in the upper canvas of each gallery card. */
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
        <div className={css.diagramStage}>
          <div className={css.flowPrimary}>
            <span className={css.flowNode}>
              <span className={css.nodeBarShort} />
            </span>
            <span className={css.flowWire} />
            <span className={clsx(css.flowNode, css.flowNodeMid)}>
              <span className={css.nodeBarMed} />
            </span>
            <span className={css.flowWireAccent} />
            <span className={clsx(css.flowNode, css.flowNodeAccent)}>
              <span className={css.nodeBarAccent} />
            </span>
          </div>
          <div className={css.flowBranches}>
            <span className={css.flowBranchSpacer} />
            <span className={css.flowDropCol}>
              <span className={css.flowDropLine} />
              <span className={css.flowSubNode}>
                <span className={css.nodeBarShort} />
              </span>
            </span>
            <span className={css.flowDropCol}>
              <span className={css.flowDropLineAccent} />
              <span className={clsx(css.flowSubNode, css.flowSubNodeAccent)}>
                <span className={css.nodeBarAccent} />
              </span>
            </span>
          </div>
        </div>
      </div>
    );
  }

  if (kind === "web") {
    return (
      <div className={clsx(css.preview, css.web)} aria-hidden="true">
        <div className={css.sheet}>
          <div className={css.webTop}>
            <span className={css.webHeading}>{title}</span>
            <span className={css.webMetricPill} />
          </div>
          <div className={css.webGaugeTrack}>
            <span className={css.webGaugeFill} />
          </div>
          {lead.length > 0 && <p className={css.webExcerpt}>{lead}</p>}
          <div className={css.webControlRows}>
            <div className={css.webSliderRow}>
              <span className={css.webLabelBar} />
              <span className={css.webSliderTrack}>
                <span className={css.webSliderFill} />
                <span className={css.webSliderThumb} />
              </span>
            </div>
            <div className={css.webPillsRow}>
              <span className={css.webLabelBarShort} />
              <div className={css.webSegPills}>
                <span className={css.webPill} />
                <span className={clsx(css.webPill, css.webPillActive)} />
                <span className={css.webPill} />
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={clsx(css.preview, css.doc)} aria-hidden="true">
      <div className={css.sheet}>
        <div className={css.docHeading}>{title}</div>
        {lead.length > 0 ? (
          <p className={css.docExcerpt}>{lead}</p>
        ) : (
          <div className={css.docChecklist}>
            <div className={css.docCheckItem}>
              <span className={css.miniBoxDone} />
              <span className={css.lineLong} />
            </div>
            <div className={css.docCheckItem}>
              <span className={css.miniBoxDone} />
              <span className={css.lineMed} />
            </div>
            <div className={css.docCheckItem}>
              <span className={css.miniBoxIdle} />
              <span className={css.lineShort} />
            </div>
          </div>
        )}
        {codeSnippet !== null ? (
          <div className={css.miniCode}>{codeSnippet}</div>
        ) : (
          <div className={css.docTailRows}>
            <div className={css.docCheckItem}>
              <span className={css.miniBoxDone} />
              <span className={css.lineLong} />
            </div>
            <div className={css.docCheckItem}>
              <span className={css.miniBoxIdle} />
              <span className={css.lineMed} />
            </div>
          </div>
        )}
      </div>
    </div>
  );
});
