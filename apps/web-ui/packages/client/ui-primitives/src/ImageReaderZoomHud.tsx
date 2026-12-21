/** Top floating frosted-pill zoom and reading HUD for ImageAnnotator. */
import type { ReactNode, RefObject } from "react";
import clsx from "clsx";
import {
  DEFAULT_IMAGE_ANNOTATOR_LABELS,
  type ImageAnnotatorLabels,
} from "./image-annotator-core.ts";
import type { ZoomPreset } from "./image-viewport-math.ts";
import { ActionGlyph } from "./ImageAnnotatorIcons.tsx";
import css from "./ImageAnnotator.module.css";

export interface ImageReaderZoomHudProps {
  readonly zoomHudRef: RefObject<HTMLDivElement | null>;
  readonly labels: ImageAnnotatorLabels;
  readonly zoomPercent: number;
  readonly atMinZoom: boolean;
  readonly atMaxZoom: boolean;
  readonly preset: ZoomPreset;
  readonly naturalWidth: number;
  readonly naturalHeight: number;
  readonly onZoomOut: () => void;
  readonly onZoomIn: () => void;
  readonly onToggleFitOrActual: () => void;
  readonly onZoomFit: () => void;
  readonly onZoomActual: () => void;
  readonly onZoomFitWidth: () => void;
}

export function ImageReaderZoomHud({
  zoomHudRef,
  labels,
  zoomPercent,
  atMinZoom,
  atMaxZoom,
  preset,
  naturalWidth,
  naturalHeight,
  onZoomOut,
  onZoomIn,
  onToggleFitOrActual,
  onZoomFit,
  onZoomActual,
  onZoomFitWidth,
}: ImageReaderZoomHudProps): ReactNode {
  const zoomOutTip = labels.zoomOut ?? DEFAULT_IMAGE_ANNOTATOR_LABELS.zoomOut!;
  const zoomInTip = labels.zoomIn ?? DEFAULT_IMAGE_ANNOTATOR_LABELS.zoomIn!;
  const zoomToggleTip = labels.zoomToggle ?? DEFAULT_IMAGE_ANNOTATOR_LABELS.zoomToggle!;
  const zoomFitText = labels.zoomFit ?? DEFAULT_IMAGE_ANNOTATOR_LABELS.zoomFit!;
  const zoomFitTip = labels.zoomFitTip ?? DEFAULT_IMAGE_ANNOTATOR_LABELS.zoomFitTip!;
  const zoomActualText = labels.zoomActual ?? DEFAULT_IMAGE_ANNOTATOR_LABELS.zoomActual!;
  const zoomActualTip = labels.zoomActualTip ?? DEFAULT_IMAGE_ANNOTATOR_LABELS.zoomActualTip!;
  const zoomWidthText = labels.zoomWidth ?? DEFAULT_IMAGE_ANNOTATOR_LABELS.zoomWidth!;
  const zoomWidthTip = labels.zoomWidthTip ?? DEFAULT_IMAGE_ANNOTATOR_LABELS.zoomWidthTip!;
  const zoomHudAria = labels.zoomHudAria ?? DEFAULT_IMAGE_ANNOTATOR_LABELS.zoomHudAria!;
  const dimTitle = labels.dimTitle ?? DEFAULT_IMAGE_ANNOTATOR_LABELS.dimTitle!;
  const hasDimensions = naturalWidth > 0 && naturalHeight > 0;

  return (
    <div
      ref={zoomHudRef}
      className={css.zoomHud}
      role="toolbar"
      aria-label={zoomHudAria}
      data-image-annotator-ui=""
      data-image-reader-zoom-hud=""
      onMouseDown={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      <button
        type="button"
        className={clsx(css.btn, css.zoomHudBtn)}
        data-zoom-action="out"
        data-tip={zoomOutTip}
        title={zoomOutTip}
        aria-label={zoomOutTip}
        aria-disabled={atMinZoom || undefined}
        onClick={() => {
          if (!atMinZoom) onZoomOut();
        }}
      >
        <ActionGlyph kind="zoomOut" />
      </button>

      <button
        type="button"
        className={clsx(css.btn, css.zoomHudBtn, css.zoomReadout)}
        data-zoom-action="readout"
        data-tip={zoomToggleTip}
        title={zoomToggleTip}
        aria-label={zoomToggleTip}
        onClick={onToggleFitOrActual}
      >
        {zoomPercent}%
      </button>

      <button
        type="button"
        className={clsx(css.btn, css.zoomHudBtn)}
        data-zoom-action="in"
        data-tip={zoomInTip}
        title={zoomInTip}
        aria-label={zoomInTip}
        aria-disabled={atMaxZoom || undefined}
        onClick={() => {
          if (!atMaxZoom) onZoomIn();
        }}
      >
        <ActionGlyph kind="zoomIn" />
      </button>

      <span className={css.separator} role="separator" aria-orientation="vertical" />

      <button
        type="button"
        className={clsx(css.btn, css.zoomHudBtn, css.zoomModeBtn)}
        data-zoom-preset="fit"
        data-tip={zoomFitTip}
        title={zoomFitTip}
        aria-label={zoomFitTip}
        aria-pressed={preset === "fit"}
        onClick={onZoomFit}
      >
        {zoomFitText}
      </button>

      <button
        type="button"
        className={clsx(css.btn, css.zoomHudBtn, css.zoomModeBtn)}
        data-zoom-preset="actual"
        data-tip={zoomActualTip}
        title={zoomActualTip}
        aria-label={zoomActualTip}
        aria-pressed={preset === "actual"}
        onClick={onZoomActual}
      >
        {zoomActualText}
      </button>

      <button
        type="button"
        className={clsx(css.btn, css.zoomHudBtn, css.zoomModeBtn)}
        data-zoom-preset="width"
        data-tip={zoomWidthTip}
        title={zoomWidthTip}
        aria-label={zoomWidthTip}
        aria-pressed={preset === "width"}
        onClick={onZoomFitWidth}
      >
        {zoomWidthText}
      </button>

      {hasDimensions && (
        <>
          <span
            className={clsx(css.separator, css.zoomDimSep)}
            role="separator"
            aria-orientation="vertical"
          />
          <span className={css.zoomDim} title={dimTitle} data-zoom-dimensions="">
            {naturalWidth}×{naturalHeight}
          </span>
        </>
      )}
    </div>
  );
}
