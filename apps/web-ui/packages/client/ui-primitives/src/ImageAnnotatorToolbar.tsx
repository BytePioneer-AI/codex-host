/** Floating toolbar dock, style popover, and live status toast for ImageAnnotator. */
import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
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
import { IconEllipsisOutlineRegular } from "./icons/index.tsx";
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

/**
 * Tools that stay on the narrow dock row; the rest move into the "more" sheet so every remaining
 * control keeps a 44×44px hit area down to 320px viewports.
 */
const NARROW_PRIMARY_TOOLS: readonly AnnotationTool[] = ["view", "rect", "arrow", "pen", "text"];

const NARROW_DOCK_QUERY = "(max-width: 760px)";

/** Tracks the narrow dock breakpoint so only one toolbar variant exists in the DOM. */
function useNarrowDock(): boolean {
  const [narrow, setNarrow] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia(NARROW_DOCK_QUERY).matches
      : false,
  );
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const query = window.matchMedia(NARROW_DOCK_QUERY);
    const sync = (): void => setNarrow(query.matches);
    sync();
    if (typeof query.addEventListener === "function") {
      query.addEventListener("change", sync);
      return () => query.removeEventListener("change", sync);
    }
    query.addListener?.(sync);
    return () => query.removeListener?.(sync);
  }, []);
  return narrow;
}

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

  const narrow = useNarrowDock();
  const [moreOpen, setMoreOpen] = useState(false);
  const moreTriggerRef = useRef<HTMLButtonElement | null>(null);
  const moreSheetRef = useRef<HTMLDivElement | null>(null);
  const moreId = `${popoverId}-more`;
  // `more` is an optional caller label; core labels are owned outside this file.
  const moreLabel =
    (labels as ImageAnnotatorLabels & { readonly more?: string }).more ?? "More tools";
  const secondaryTools = TOOL_ORDER.filter((entry) => !NARROW_PRIMARY_TOOLS.includes(entry));
  const moreHasActiveTool = secondaryTools.includes(tool);

  useEffect(() => {
    if (!narrow) {
      if (moreOpen) setMoreOpen(false);
      return;
    }
    if (!moreOpen) return;
    const firstEnabled = moreSheetRef.current?.querySelector<HTMLButtonElement>(
      'button:not([aria-disabled="true"])',
    );
    firstEnabled?.focus();
  }, [narrow, moreOpen]);

  useEffect(() => {
    if (!narrow || !moreOpen) return;
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== "Escape" || event.isComposing) return;
      // Consume at window capture so neither annotator shortcuts nor lightbox close handlers run.
      event.preventDefault();
      event.stopImmediatePropagation();
      setMoreOpen(false);
      moreTriggerRef.current?.focus();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [narrow, moreOpen]);

  const renderToolButton = (entry: AnnotationTool, fromMore = false): ReactNode => {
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
        onClick={() => {
          if (fromMore) {
            setMoreOpen(false);
            moreTriggerRef.current?.focus();
          } else {
            setMoreOpen(false);
          }
          onSelectTool(entry);
        }}
      >
        <ToolGlyph tool={entry} />
      </button>
    );
  };

  const styleTrigger = (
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
      <span className={css.swatchRing} style={{ backgroundColor: color }} aria-hidden="true" />
      <span
        className={css.sizeBar}
        style={{ height: `${activeSizePreset.bar}px` }}
        aria-hidden="true"
      />
    </button>
  );

  const undoButton = (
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
  );

  const redoButton = (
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
  );

  const clearButton = (
    <button
      type="button"
      className={css.btn}
      data-tip={labels.clear}
      title={labels.clear}
      aria-label={labels.clear}
      aria-disabled={!canUndo}
      onClick={() => {
        setMoreOpen(false);
        moreTriggerRef.current?.focus();
        if (canUndo) onClear();
      }}
    >
      <ActionGlyph kind="clear" />
    </button>
  );

  const copyButton = (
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
  );

  const saveButton = (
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
  );

  const addAsNewButton = (
    <button
      type="button"
      className={css.btn}
      data-tip={labels.addAsNewTip}
      title={labels.addAsNewTip}
      aria-label={labels.addAsNewTip}
      aria-disabled={committing || undefined}
      onClick={() => {
        setMoreOpen(false);
        moreTriggerRef.current?.focus();
        if (!committing) onCommitToComposer("insert");
      }}
    >
      <ActionGlyph kind="plus" />
    </button>
  );

  const primaryButton = hasComposerAction ? (
    <button
      type="button"
      className={clsx(css.btn, css.primaryBtn)}
      data-tip={primaryMode === "replace" ? labels.replaceTip : labels.insertTip}
      title={primaryMode === "replace" ? labels.replaceTip : labels.insertTip}
      aria-label={primaryMode === "replace" ? labels.replace : labels.insert}
      aria-disabled={committing || undefined}
      aria-busy={committing || undefined}
      onClick={() => {
        if (!committing) onCommitToComposer(primaryMode);
      }}
    >
      <ActionGlyph kind="check" />
      <span className={css.primaryLabel}>
        {primaryMode === "replace" ? labels.replace : labels.insert}
      </span>
    </button>
  ) : null;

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
          {narrow ? (
            <>
              <div className={css.group} role="group" aria-label={labels.toolsGroupAria}>
                {NARROW_PRIMARY_TOOLS.map((entry) => renderToolButton(entry))}
                <button
                  ref={moreTriggerRef}
                  type="button"
                  className={clsx(css.btn, css.moreTrigger)}
                  data-more-trigger=""
                  data-more-active={moreHasActiveTool ? "true" : undefined}
                  aria-label={moreLabel}
                  title={moreLabel}
                  aria-expanded={moreOpen}
                  aria-controls={moreId}
                  onClick={() => setMoreOpen((open) => !open)}
                >
                  <IconEllipsisOutlineRegular size={16} aria-hidden="true" />
                </button>
              </div>
              <div className={css.actionRow}>
                {styleTrigger}
                {undoButton}
                {redoButton}
                {copyButton}
                {saveButton}
                {primaryButton}
              </div>
            </>
          ) : (
            <>
              <div className={css.group} role="group" aria-label={labels.toolsGroupAria}>
                {TOOL_ORDER.map((entry) => renderToolButton(entry))}
              </div>

              <span className={css.separator} role="separator" aria-orientation="vertical" />

              {/* Desktop keeps this row transparent to layout; narrow screens turn it into its own dock row. */}
              <div className={css.actionRow}>
                {styleTrigger}

                <span className={css.separator} role="separator" aria-orientation="vertical" />

                <div className={css.group} role="group" aria-label={labels.historyGroupAria}>
                  {undoButton}
                  {redoButton}
                  {clearButton}
                </div>

                <span className={css.separator} role="separator" aria-orientation="vertical" />

                <div className={css.group} role="group" aria-label={labels.exportGroupAria}>
                  {copyButton}
                  {saveButton}
                  {hasDualComposerActions && addAsNewButton}
                  {primaryButton}
                </div>
              </div>
            </>
          )}
        </div>

        {/* Kept after the toolbar in DOM order for keyboard traversal; flex `order` keeps it above visually. */}
        {narrow && moreOpen && (
          <div
            ref={moreSheetRef}
            id={moreId}
            className={css.moreSheet}
            role="group"
            aria-label={moreLabel}
            data-image-annotator-more=""
          >
            {secondaryTools.map((entry) => renderToolButton(entry, true))}
            {clearButton}
            {hasDualComposerActions && addAsNewButton}
          </div>
        )}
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
