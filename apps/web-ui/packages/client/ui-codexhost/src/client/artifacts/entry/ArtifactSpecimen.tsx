/** Pure-CSS miniature medium specimen (38x40px) for conversation Artifact cards. */
import { memo, type ReactNode } from "react";
import clsx from "clsx";
import type { ArtifactKind } from "@codexhost/shared-contracts/artifacts";
import css from "./ArtifactSpecimen.module.css";

export interface ArtifactSpecimenProps {
  readonly kind: ArtifactKind;
  readonly active?: boolean | undefined;
  readonly muted?: boolean | undefined;
}

export const ArtifactSpecimen = memo(function ArtifactSpecimen({
  kind,
  active,
  muted,
}: ArtifactSpecimenProps): ReactNode {
  const rootClass = clsx(css.specimen, active && css.specimenActive, muted && css.specimenMuted);

  if (kind === "diagram") {
    return (
      <span className={rootClass} data-artifact-specimen="diagram" aria-hidden="true">
        <span className={css.diagramPlate}>
          <span className={css.diagNodeTop} />
          <span className={css.diagStem} />
          <span className={css.diagFork} />
          <span className={css.diagBottomRow}>
            <span className={css.diagNodeLeft} />
            <span className={css.diagNodeRight} />
          </span>
        </span>
      </span>
    );
  }

  if (kind === "web") {
    return (
      <span className={rootClass} data-artifact-specimen="web" aria-hidden="true">
        <span className={css.webFrame}>
          <span className={css.webChrome}>
            <span className={clsx(css.webDot, css.webDotLead)} />
            <span className={css.webDot} />
            <span className={css.webDot} />
          </span>
          <span className={css.webBody}>
            <span className={css.webGauge}>
              <span className={css.webGaugeFill} />
            </span>
            <span className={css.webSlider}>
              <span className={css.webSliderFillPrimary} />
              <span className={css.webThumbPrimary} />
            </span>
            <span className={css.webSlider}>
              <span className={css.webSliderFillAccent} />
              <span className={css.webThumbAccent} />
            </span>
          </span>
        </span>
      </span>
    );
  }

  if (kind === "data") {
    return (
      <span className={rootClass} data-artifact-specimen="data" aria-hidden="true">
        <span className={css.dataGrid}>
          <span className={css.dataHeader}>
            <span className={css.dataHeaderCell} />
            <span className={css.dataHeaderCell} />
            <span className={css.dataHeaderCell} />
          </span>
          <span className={css.dataRow}>
            <span className={css.dataCellAccent} />
            <span className={css.dataCell} />
            <span className={css.dataCell} />
          </span>
          <span className={css.dataRow}>
            <span className={css.dataCell} />
            <span className={css.dataCell} />
            <span className={css.dataCellAccent} />
          </span>
          <span className={css.dataRow}>
            <span className={css.dataCell} />
            <span className={css.dataCell} />
            <span className={css.dataCell} />
          </span>
        </span>
      </span>
    );
  }

  if (kind === "image") {
    return (
      <span className={rootClass} data-artifact-specimen="image" aria-hidden="true">
        <span className={css.imageFrame}>
          <span className={css.imageCanvas}>
            <span className={css.imageSun} />
            <span className={css.imagePeakBack} />
            <span className={css.imagePeakFront} />
          </span>
        </span>
      </span>
    );
  }

  return (
    <span className={rootClass} data-artifact-specimen="document" aria-hidden="true">
      <span className={css.docBack} />
      <span className={css.docSheet}>
        <span className={css.docFold} />
        <span className={css.docHeading} />
        <span className={css.docCheckRow}>
          <span className={css.docCheckDone} />
          <span className={css.docLineLong} />
        </span>
        <span className={css.docCheckRow}>
          <span className={css.docCheckDone} />
          <span className={css.docLineMed} />
        </span>
        <span className={css.docCheckRow}>
          <span className={css.docCheckIdle} />
          <span className={css.docLineSoft} />
        </span>
      </span>
    </span>
  );
});
