/** Floating toolbar dock, style popover, and live status toast for ImageAnnotator. */
import type { ReactNode, RefObject } from "react";
import clsx from "clsx";
import {
  ANNOTATION_COLORS,
  ANNOTATION_SIZE_PRESETS,
  type AnnotationSizeKey,
  type AnnotationSizePreset,
  type AnnotationTool,
  type ImageAnnotatorLabels,
} from "./image-annotator-core.ts";
import { ActionGlyph, ToolGlyph } from "./ImageAnnotatorIcons.tsx";
import css from "./ImageAnnotator.module.css";

export const TOOL_ORDER: readonly AnnotationTool[] = [
  "view",
  "rect",
  "ellipse",
  "arrow",
  "pen",
  "highlighter",
  "text",
  "number",
  "mosaic",
];

export interface ImageAnnotatorToolbarProps {
  readonly dockWrapRef: RefObject<HTMLDivElement | null>;
  readonly toolbarRef: RefObject<HTMLDivElement | null>;
  readonly popoverRef: RefObject<HTMLDivElement | null>;
  readonly styleTriggerRef: RefObject<HTMLButtonElement | null>;
  readonly popoverId: string;
  readonly labels: ImageAnnotatorLabels;
  readonly tool: AnnotationTool;
  readonly color: string;
  readonly sizeKey: AnnotationSizeKey;
  readonly activeSizePreset: AnnotationSizePreset;
  readonly styleOpen: boolean;
  readonly committing: boolean;
  readonly mosaicAvailable: boolean;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly hasComposerAction: boolean;
  readonly hasDualComposerActions: boolean;
  readonly primaryMode: "replace" | "insert";
  readonly statusMessage: string;
  readonly statusShowCopyAction: boolean;
  readonly onSelectTool: (tool: AnnotationTool) => void;
  readonly onSelectColor: (hex: string) => void;
  readonly onSelectSize: (key: AnnotationSizeKey) => void;
  readonly onToggleStyle: () => void;
  readonly onUndo: () => void;
  readonly onRedo: () => void;
  readonly onClear: () => void;
  readonly onCopyPng: () => void;
  readonly onSavePng: () => void;
  readonly onCommitToComposer: (mode: "insert" | "replace") => void;
}

export function ImageAnnotatorToolbar({
  dockWrapRef,
  toolbarRef,
  popoverRef,
  styleTriggerRef,
  popoverId,
  labels,
  tool,
  color,
  sizeKey,
  activeSizePreset,
  styleOpen,
  committing,
  mosaicAvailable,
  canUndo,
  canRedo,
  hasComposerAction,
  hasDualComposerActions,
  primaryMode,
  statusMessage,
  statusShowCopyAction,
  onSelectTool,
  onSelectColor,
  onSelectSize,
  onToggleStyle,
  onUndo,
  onRedo,
  onClear,
  onCopyPng,
  onSavePng,
  onCommitToComposer,
}: ImageAnnotatorToolbarProps): ReactNode {
  const sizeLabelOf = (key: AnnotationSizeKey): string =>
    key === "s" ? labels.sizeSmall : key === "m" ? labels.sizeMedium : labels.sizeLarge;

  return (
    <>
      <div
        ref={dockWrapRef}
        className={css.dockWrap}
        data-image-annotator-ui=""
        onMouseDown={(event) => event.stopPropagation()}
        onClick={(event) => event.stopPropagation()}
      >
        {styleOpen && (
          <div
            ref={popoverRef}
            id={popoverId}
            className={css.popover}
            role="group"
            aria-label={labels.stylePopoverAria}
          >
            <div className={css.colors} role="group" aria-label={labels.colorsGroupAria}>
              {ANNOTATION_COLORS.map((hex) => (
                <button
                  key={hex}
                  type="button"
                  className={css.colorSwatch}
                  aria-label={hex}
                  aria-pressed={color === hex}
                  onClick={() => onSelectColor(hex)}
                >
                  <span
                    className={css.colorDot}
                    style={{ backgroundColor: hex }}
                    aria-hidden="true"
                  />
                </button>
              ))}
            </div>
            <span className={css.separator} role="separator" aria-orientation="vertical" />
            <div className={css.sizes} role="group" aria-label={labels.sizesGroupAria}>
              {ANNOTATION_SIZE_PRESETS.map((preset) => {
                const label = sizeLabelOf(preset.key);
                return (
                  <button
                    key={preset.key}
                    type="button"
                    className={css.sizeBtn}
                    title={label}
                    aria-label={label}
                    aria-pressed={sizeKey === preset.key}
                    onClick={() => onSelectSize(preset.key)}
                  >
                    <span
                      className={css.sizeDot}
                      style={{ width: `${preset.dot}px`, height: `${preset.dot}px` }}
                      aria-hidden="true"
                    />
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <div
          ref={toolbarRef}
          className={css.toolbar}
          role="toolbar"
          aria-label={labels.toolbarAria}
          {...({ focusgroup: "toolbar wrap" } as Record<string, string>)}
        >
          <div className={css.group} role="group" aria-label={labels.toolsGroupAria}>
            {TOOL_ORDER.map((entry) => {
              const mosaicDisabled = entry === "mosaic" && !mosaicAvailable;
              const tip = mosaicDisabled ? labels.toastCorsError : labels[entry];
              return (
                <button
                  key={entry}
                  type="button"
                  className={css.btn}
                  data-tool-btn={entry}
                  data-tip={tip}
                  title={tip}
                  aria-label={tip}
                  aria-pressed={tool === entry}
                  aria-disabled={committing || mosaicDisabled || undefined}
                  onClick={() => onSelectTool(entry)}
                >
                  <ToolGlyph tool={entry} />
                </button>
              );
            })}
          </div>

          <span className={css.separator} role="separator" aria-orientation="vertical" />

          <button
            ref={styleTriggerRef}
            type="button"
            className={clsx(css.btn, css.styleTrigger)}
            data-style-trigger=""
            data-tip={labels.style}
            title={labels.style}
            aria-label={labels.style}
            aria-expanded={styleOpen}
            aria-controls={popoverId}
            onClick={onToggleStyle}
          >
            <span
              className={css.swatchRing}
              style={{ backgroundColor: color }}
              aria-hidden="true"
            />
            <span
              className={css.sizeBar}
              style={{ height: `${activeSizePreset.bar}px` }}
              aria-hidden="true"
            />
          </button>

          <span className={css.separator} role="separator" aria-orientation="vertical" />

          <div className={css.group} role="group" aria-label={labels.historyGroupAria}>
            <button
              type="button"
              className={css.btn}
              data-tip={labels.undo}
              title={labels.undo}
              aria-label={labels.undo}
              aria-disabled={!canUndo}
              onClick={() => {
                if (canUndo) onUndo();
              }}
            >
              <ActionGlyph kind="undo" />
            </button>
            <button
              type="button"
              className={css.btn}
              data-tip={labels.redo}
              title={labels.redo}
              aria-label={labels.redo}
              aria-disabled={!canRedo}
              onClick={() => {
                if (canRedo) onRedo();
              }}
            >
              <ActionGlyph kind="redo" />
            </button>
            <button
              type="button"
              className={css.btn}
              data-tip={labels.clear}
              title={labels.clear}
              aria-label={labels.clear}
              aria-disabled={!canUndo}
              onClick={() => {
                if (canUndo) onClear();
              }}
            >
              <ActionGlyph kind="clear" />
            </button>
          </div>

          <span className={css.separator} role="separator" aria-orientation="vertical" />

          <div className={css.group} role="group" aria-label={labels.exportGroupAria}>
            <button
              type="button"
              className={css.btn}
              data-tip={labels.copy}
              title={labels.copy}
              aria-label={labels.copy}
              aria-disabled={committing || undefined}
              onClick={() => {
                if (!committing) onCopyPng();
              }}
            >
              <ActionGlyph kind="copy" />
            </button>
            <button
              type="button"
              className={css.btn}
              data-tip={labels.save}
              title={labels.save}
              aria-label={labels.save}
              aria-disabled={committing || undefined}
              onClick={() => {
                if (!committing) onSavePng();
              }}
            >
              <ActionGlyph kind="save" />
            </button>
            {hasDualComposerActions && (
              <button
                type="button"
                className={css.btn}
                data-tip={labels.addAsNewTip}
                title={labels.addAsNewTip}
                aria-label={labels.addAsNewTip}
                aria-disabled={committing || undefined}
                onClick={() => {
                  if (!committing) onCommitToComposer("insert");
                }}
              >
                <ActionGlyph kind="plus" />
              </button>
            )}
            {hasComposerAction && (
              <button
                type="button"
                className={clsx(css.btn, css.primaryBtn)}
                data-tip={primaryMode === "replace" ? labels.replaceTip : labels.insertTip}
                title={primaryMode === "replace" ? labels.replaceTip : labels.insertTip}
                aria-disabled={committing || undefined}
                aria-busy={committing || undefined}
                onClick={() => {
                  if (!committing) onCommitToComposer(primaryMode);
                }}
              >
                <ActionGlyph kind="check" />
                <span>{primaryMode === "replace" ? labels.replace : labels.insert}</span>
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Live status region stays mounted outside the toolbar so screen readers announce copy/save outcomes. */}
      <div className={css.statusRegion} role="status" aria-live="polite" aria-atomic="true">
        {statusMessage.length > 0 && (
          <div className={css.statusToast}>
            <span>{statusMessage}</span>
            {statusShowCopyAction && (
              <button
                type="button"
                className={css.statusActionBtn}
                onMouseDown={(event) => event.stopPropagation()}
                onClick={(event) => {
                  event.stopPropagation();
                  onCopyPng();
                }}
              >
                {labels.copy}
              </button>
            )}
          </div>
        )}
      </div>
    </>
  );
}
