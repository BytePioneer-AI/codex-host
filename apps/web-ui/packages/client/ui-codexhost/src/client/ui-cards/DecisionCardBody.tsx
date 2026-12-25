/**
 * Visual comparison decision card body (`kind: "decide"`).
 * Composes an uncluttered stage toolbar + framed `ImageCompareStage` (Swipe / Side / Flip+Blink),
 * gallery-direct selection in desktop Side mode (eliminating duplicate option rows),
 * `SlidingListHighlight` option list for Swipe / Flip / mobile, soft-well optional note,
 * live `then` outcome line, and preview-kind-aware zoom routing.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import clsx from "clsx";
import { ArrowExpand01Icon, Tick02Icon } from "@hugeicons/core-free-icons";
import {
  UI_CARD_MAX_NOTE_LENGTH,
  type UiCardCompareMode,
  type UiCardDecideOption,
  type UiCardDecidePayload,
  type UiCardDecideSubmission,
  type UiCardStatus,
} from "@codexhost/shared-contracts";
import {
  BottomSheet,
  Button,
  IconChevronDownOutlineRegular,
  IconCloseOutlineRegular,
  IconWarningOutlineRegular,
  ImageCompareStage,
  ImageLightbox,
  Menu,
  Modal,
  observeComposition,
  ShortcutKeys,
  SlidingListHighlight,
  SlidingTabs,
  StateDot,
  Tag,
  UiIcon,
  type ImageCompareItem,
  type ImageCompareMode,
  type ImageCompareStageLabels,
  type MenuItem,
  type SlidingTabOption,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { SandboxedHtmlFrame } from "./SandboxedHtmlFrame.tsx";
import { buildUiCardAssetUrl } from "./ui-cards-api.ts";
import type { UiCardDecideDraft } from "./ui-cards-store.ts";
import css from "./DecisionCardBody.module.css";

const OPTION_BADGES = ["A", "B", "C", "D"] as const;
const NARROW_BREAKPOINT_QUERY = "(max-width: 640px)";

export interface DecisionCardLabels {
  readonly modeSwipe: string;
  readonly modeSide: string;
  readonly modeFlip: string;
  readonly modeAriaLabel: string;
  readonly comparePairShort: (left: string, right: string) => string;
  readonly recommendedTag: string;
  readonly currentTag: string;
  readonly notePlaceholder: string;
  readonly noteLabel: string;
  readonly adoptAction: (label: string) => string;
  readonly adoptDefault: string;
  readonly submitting: string;
  readonly dismissAction: string;
  readonly selectHint: string;
  readonly thenPrefix: string;
  readonly imageLoadFailed: string;
  readonly zoomDialogTitle: string;
  readonly close: string;
  readonly previousOption: string;
  readonly nextOption: string;
  readonly stage: ImageCompareStageLabels;
}

export interface DecisionCardBodyProps {
  readonly payload: UiCardDecidePayload;
  readonly status: UiCardStatus;
  readonly submission?: UiCardDecideSubmission | undefined;
  readonly submitting?: boolean | undefined;
  readonly hostId?: string | undefined;
  readonly mode: UiCardCompareMode;
  readonly inStage?: boolean | undefined;
  readonly onModeChange?: ((next: UiCardCompareMode) => void) | undefined;
  readonly draft?: UiCardDecideDraft | undefined;
  readonly onDraftChange?: ((next: UiCardDecideDraft) => void) | undefined;
  readonly onSubmit: (submission: UiCardDecideSubmission) => void;
  readonly onDismiss: () => void;
  readonly labels: DecisionCardLabels;
}

export function resolveInitialCompareMode(payload: UiCardDecidePayload): UiCardCompareMode {
  if (payload.defaultMode !== undefined) return payload.defaultMode;
  return payload.options.length === 2 ? "swipe" : "side";
}

export function DecisionModeTabs({
  mode,
  onChange,
  labels,
}: {
  readonly mode: UiCardCompareMode;
  readonly onChange: (next: UiCardCompareMode) => void;
  readonly labels: Pick<
    DecisionCardLabels,
    "modeSwipe" | "modeSide" | "modeFlip" | "modeAriaLabel"
  >;
}): ReactNode {
  const options = useMemo<readonly SlidingTabOption<UiCardCompareMode>[]>(
    () => [
      { value: "swipe", label: labels.modeSwipe },
      { value: "side", label: labels.modeSide },
      { value: "flip", label: labels.modeFlip },
    ],
    [labels.modeFlip, labels.modeSide, labels.modeSwipe],
  );

  return (
    <SlidingTabs
      variant="ghost"
      size="sm"
      className={css.modeTabs}
      options={options}
      value={mode}
      onChange={onChange}
      aria-label={labels.modeAriaLabel}
    />
  );
}

function DecisionImagePreview({
  src,
  alt,
  failedLabel,
}: {
  readonly src: string;
  readonly alt: string;
  readonly failedLabel: string;
}): ReactNode {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [src]);

  if (failed) {
    return (
      <div className={css.imageFallback} role="img" aria-label={alt}>
        <IconWarningOutlineRegular size={18} />
        <span>{failedLabel}</span>
      </div>
    );
  }

  return (
    <img
      src={src}
      alt={alt}
      className={css.previewImage}
      draggable={false}
      onError={() => setFailed(true)}
    />
  );
}

function useIsNarrowViewport(): boolean {
  const [narrow, setNarrow] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia(NARROW_BREAKPOINT_QUERY).matches
      : false,
  );

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia(NARROW_BREAKPOINT_QUERY);
    const onChange = (): void => setNarrow(mql.matches);
    onChange();
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);

  return narrow;
}

function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Mac|iPhone|iPad|iPod/iu.test(navigator.platform || navigator.userAgent);
}

function optionBadge(index: number): string {
  return OPTION_BADGES[index] ?? String(index + 1);
}

function stripOptionPrefix(label: string, badge?: string): string {
  const trimmed = label.trim();
  const withoutNamedPrefix = trimmed
    .replace(/^(?:方案\s*[A-Za-z0-9]+|Option\s+[A-Za-z0-9]+)\s*[:：.·、—–-]\s*/iu, "")
    .trim();
  const candidate = withoutNamedPrefix.length > 0 ? withoutNamedPrefix : trimmed;
  if (!badge) return candidate;
  const escaped = badge.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const stripped = candidate.replace(new RegExp(`^${escaped}(?:[\\s.·:：、—–-]+)`, "u"), "").trim();
  return stripped.length > 0 ? stripped : candidate;
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

export function DecisionCardBody({
  payload,
  status,
  submission,
  submitting = false,
  hostId,
  mode,
  inStage = false,
  onModeChange,
  draft,
  onDraftChange,
  onSubmit,
  onDismiss,
  labels,
}: DecisionCardBodyProps): ReactNode {
  const isReadonly = status !== "pending";
  const isNarrow = useIsNarrowViewport();

  const initialSelectedId = useMemo<string | undefined>(() => {
    if (submission?.selectedOptionId) return submission.selectedOptionId;
    const recommended = payload.options.find((opt) => opt.recommended);
    return recommended?.id;
  }, [payload.options, submission?.selectedOptionId]);

  const [localSelectedId, setLocalSelectedId] = useState<string | undefined>(initialSelectedId);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [localNote, setLocalNote] = useState<string>(() => submission?.note ?? "");
  const [zoomedItemId, setZoomedItemId] = useState<string | null>(null);
  const [swipePair, setSwipePair] = useState<readonly [string, string] | undefined>(undefined);
  const [pairMenuOpen, setPairMenuOpen] = useState(false);
  const [measuredHtmlHeights, setMeasuredHtmlHeights] = useState<Record<string, number>>({});

  const handleMeasuredHtmlHeight = useCallback((optionId: string, rawHeight: number): void => {
    const rounded = Math.ceil(rawHeight);
    if (!Number.isFinite(rounded) || rounded <= 0) return;
    setMeasuredHtmlHeights((prev) => {
      const existing = prev[optionId];
      if (existing !== undefined && Math.abs(existing - rounded) <= 4) return prev;
      return { ...prev, [optionId]: rounded };
    });
  }, []);

  const selectedId = isReadonly
    ? (submission?.selectedOptionId ?? initialSelectedId)
    : draft !== undefined
      ? draft.selectedOptionId
      : onDraftChange !== undefined
        ? initialSelectedId
        : localSelectedId;
  const note = isReadonly
    ? (submission?.note ?? "")
    : draft !== undefined
      ? draft.note
      : onDraftChange !== undefined
        ? ""
        : localNote;

  const selectedIdRef = useRef<string | undefined>(selectedId);
  selectedIdRef.current = selectedId;
  const noteValueRef = useRef<string>(note);
  noteValueRef.current = note;

  const commitDraft = useCallback(
    (nextSelectedId: string | undefined, nextNote: string): void => {
      selectedIdRef.current = nextSelectedId;
      noteValueRef.current = nextNote;
      if (onDraftChange !== undefined) {
        onDraftChange({
          kind: "decide",
          selectedOptionId: nextSelectedId,
          note: nextNote,
        });
      } else {
        setLocalSelectedId(nextSelectedId);
        setLocalNote(nextNote);
      }
    },
    [onDraftChange],
  );

  const noteRef = useRef<HTMLTextAreaElement | null>(null);
  const compositionGuardRef = useRef<{
    guards(event: KeyboardEvent): boolean;
    dispose(): void;
  } | null>(null);

  useEffect(() => {
    if (onDraftChange !== undefined) return;
    if (submission?.selectedOptionId !== undefined) {
      setLocalSelectedId(submission.selectedOptionId);
    }
    if (submission?.note !== undefined) {
      setLocalNote(submission.note);
    }
  }, [onDraftChange, submission?.note, submission?.selectedOptionId]);

  useEffect(() => {
    if (mode !== "swipe") {
      setPairMenuOpen(false);
    }
  }, [mode]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const guard = observeComposition(document);
    compositionGuardRef.current = guard;
    return () => {
      guard.dispose();
      if (compositionGuardRef.current === guard) compositionGuardRef.current = null;
    };
  }, []);

  // Auto-grow optional note textarea up to 3 lines while keeping empty single-line compact.
  useEffect(() => {
    const el = noteRef.current;
    if (!el) return;
    if (note.length === 0) {
      el.style.height = "";
      return;
    }
    el.style.height = "0px";
    const styles = window.getComputedStyle(el);
    const borderY =
      (Number.parseFloat(styles.borderTopWidth) || 0) +
      (Number.parseFloat(styles.borderBottomWidth) || 0);
    const minHeight = Number.parseFloat(styles.minHeight) || 36;
    const maxHeight = Number.parseFloat(styles.maxHeight) || 88;
    el.style.height = `${Math.min(maxHeight, Math.max(minHeight, Math.ceil(el.scrollHeight + borderY)))}px`;
  }, [note]);

  const optionMeta = useMemo(() => {
    const map = new Map<string, { option: UiCardDecideOption; badge: string }>();
    payload.options.forEach((option, index) => {
      map.set(option.id, { option, badge: optionBadge(index) });
    });
    return map;
  }, [payload.options]);

  const baselineOption = useMemo<UiCardDecideOption | undefined>(
    () => payload.options.find((opt) => opt.role === "current") ?? payload.options[0],
    [payload.options],
  );

  const selectedOption = useMemo<UiCardDecideOption | undefined>(
    () => payload.options.find((opt) => opt.id === selectedId),
    [payload.options, selectedId],
  );

  const hoveredOption = useMemo<UiCardDecideOption | undefined>(
    () => (hoveredId ? payload.options.find((opt) => opt.id === hoveredId) : undefined),
    [hoveredId, payload.options],
  );

  const activeOutcomeOption = hoveredOption ?? selectedOption;

  const resolvedSwipePair = useMemo<
    readonly [UiCardDecideOption, UiCardDecideOption] | null
  >(() => {
    if (payload.options.length === 0) return null;
    if (payload.options.length === 1) return [payload.options[0]!, payload.options[0]!];

    if (swipePair !== undefined) {
      const left = optionMeta.get(swipePair[0])?.option;
      const right = optionMeta.get(swipePair[1])?.option;
      if (left !== undefined && right !== undefined && left.id !== right.id) {
        return [left, right];
      }
    }

    const left = baselineOption ?? payload.options[0]!;
    const selectedTarget =
      selectedId !== undefined && selectedId !== left.id
        ? optionMeta.get(selectedId)?.option
        : undefined;
    const right =
      selectedTarget ?? payload.options.find((opt) => opt.id !== left.id) ?? payload.options[1]!;
    return [left, right];
  }, [baselineOption, optionMeta, payload.options, selectedId, swipePair]);

  const resolvedSwipePairIds = useMemo<readonly [string, string] | undefined>(
    () =>
      resolvedSwipePair !== null ? [resolvedSwipePair[0].id, resolvedSwipePair[1].id] : undefined,
    [resolvedSwipePair],
  );

  const swipePairMenuItems = useMemo<readonly MenuItem[]>(() => {
    if (payload.options.length <= 2) return [];
    const ordered =
      baselineOption !== undefined
        ? [baselineOption, ...payload.options.filter((opt) => opt.id !== baselineOption.id)]
        : [...payload.options];
    const entries: MenuItem[] = [];
    for (let i = 0; i < ordered.length; i += 1) {
      for (let j = i + 1; j < ordered.length; j += 1) {
        const left = ordered[i]!;
        const right = ordered[j]!;
        const leftBadge = optionMeta.get(left.id)?.badge ?? "";
        const rightBadge = optionMeta.get(right.id)?.badge ?? "";
        entries.push({
          id: `${left.id}\u0000${right.id}`,
          role: "menuitemradio",
          label: labels.comparePairShort(
            `${leftBadge} ${stripOptionPrefix(left.label, leftBadge)}`,
            `${rightBadge} ${stripOptionPrefix(right.label, rightBadge)}`,
          ),
        });
      }
    }
    return entries;
  }, [baselineOption, labels, optionMeta, payload.options]);

  const activePairKey = useMemo(() => {
    if (resolvedSwipePair === null) return undefined;
    const [left, right] = resolvedSwipePair;
    const direct = `${left.id}\u0000${right.id}`;
    if (swipePairMenuItems.some((entry) => entry.id === direct)) return direct;
    return `${right.id}\u0000${left.id}`;
  }, [resolvedSwipePair, swipePairMenuItems]);

  const toolbarZoomTargetId = useMemo<string | undefined>(() => {
    if (payload.options.length === 0) return undefined;
    if (mode === "swipe" && resolvedSwipePair !== null) {
      const [left, right] = resolvedSwipePair;
      if (selectedId === left.id || selectedId === right.id) return selectedId;
      return right.id;
    }
    if (selectedId !== undefined && optionMeta.has(selectedId)) return selectedId;
    return (
      payload.options.find((opt) => opt.id !== baselineOption?.id)?.id ?? payload.options[0]?.id
    );
  }, [baselineOption?.id, mode, optionMeta, payload.options, resolvedSwipePair, selectedId]);

  const htmlMaxHeight = mode === "side" ? (inStage ? 520 : 360) : inStage ? 740 : 540;
  const htmlDefaultHeight = mode === "side" ? (inStage ? 340 : 260) : inStage ? 460 : 340;

  const syncedHtmlHeight = useMemo<number>(() => {
    const activeIds =
      mode === "swipe" && resolvedSwipePair !== null
        ? [resolvedSwipePair[0].id, resolvedSwipePair[1].id]
        : payload.options.map((opt) => opt.id);
    let maxMeasured = 0;
    for (const id of activeIds) {
      const h = measuredHtmlHeights[id];
      if (h !== undefined && h > maxMeasured) maxMeasured = h;
    }
    const target = maxMeasured > 0 ? Math.max(240, maxMeasured) : htmlDefaultHeight;
    return Math.min(htmlMaxHeight, target);
  }, [
    htmlDefaultHeight,
    htmlMaxHeight,
    measuredHtmlHeights,
    mode,
    payload.options,
    resolvedSwipePair,
  ]);

  const showToolbarZoom = useMemo<boolean>(() => {
    if (toolbarZoomTargetId === undefined) return false;
    const targetOpt = optionMeta.get(toolbarZoomTargetId)?.option;
    return targetOpt?.preview.kind === "image";
  }, [optionMeta, toolbarZoomTargetId]);

  const stageItems = useMemo<readonly ImageCompareItem[]>(() => {
    return payload.options.map((option, index) => {
      const badge = optionBadge(index);
      const displayLabel = stripOptionPrefix(option.label, badge);
      const content =
        option.preview.kind === "image" ? (
          <DecisionImagePreview
            src={buildUiCardAssetUrl(option.preview.assetId, hostId)}
            alt={option.preview.alt || option.label}
            failedLabel={labels.imageLoadFailed}
          />
        ) : (
          <SandboxedHtmlFrame
            html={option.preview.html}
            title={option.label}
            interactionMode="passive"
            initialHeight={syncedHtmlHeight}
            minHeight={syncedHtmlHeight}
            maxHeight={htmlMaxHeight}
            onMeasuredHeight={(h) => handleMeasuredHtmlHeight(option.id, h)}
            readonly={false}
          />
        );
      return {
        id: option.id,
        label: displayLabel,
        badge,
        role: option.role,
        summary: option.summary,
        recommended: option.recommended,
        recommendedLabel: labels.recommendedTag,
        currentLabel: labels.currentTag,
        then: option.then,
        content,
      };
    });
  }, [
    handleMeasuredHtmlHeight,
    hostId,
    htmlMaxHeight,
    labels.currentTag,
    labels.imageLoadFailed,
    labels.recommendedTag,
    payload.options,
    syncedHtmlHeight,
  ]);

  const handleSelectOption = useCallback(
    (optionId: string): void => {
      if (isReadonly || submitting) return;
      commitDraft(optionId, noteValueRef.current);
    },
    [commitDraft, isReadonly, submitting],
  );

  const handleCommit = useCallback((): void => {
    if (isReadonly || submitting || !selectedId) return;
    const trimmedNote = note.trim().slice(0, UI_CARD_MAX_NOTE_LENGTH);
    onSubmit({
      kind: "decide",
      selectedOptionId: selectedId,
      ...(trimmedNote.length > 0 ? { note: trimmedNote } : {}),
    });
  }, [isReadonly, note, onSubmit, selectedId, submitting]);

  const handleRootKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>): void => {
      if (isReadonly || submitting) return;
      if (
        event.nativeEvent.isComposing ||
        compositionGuardRef.current?.guards(event.nativeEvent) === true
      ) {
        return;
      }

      if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
        if (!selectedId) return;
        event.preventDefault();
        event.stopPropagation();
        handleCommit();
        return;
      }

      if (
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !isEditableElement(event.target) &&
        event.key >= "1" &&
        event.key <= "4"
      ) {
        const index = Number(event.key) - 1;
        const targetOption = payload.options[index];
        if (targetOption !== undefined) {
          event.preventDefault();
          commitDraft(targetOption.id, noteValueRef.current);
        }
      }
    },
    [commitDraft, handleCommit, isReadonly, payload.options, selectedId, submitting],
  );

  // Zoom routing (Mandatory Review Fix #3): image -> ImageLightbox, html -> Modal / BottomSheet.
  const zoomedOption = useMemo(
    () => (zoomedItemId ? payload.options.find((opt) => opt.id === zoomedItemId) : undefined),
    [payload.options, zoomedItemId],
  );

  const imageOptions = useMemo(
    () =>
      payload.options.filter(
        (
          opt,
        ): opt is UiCardDecideOption & {
          readonly preview: Extract<UiCardDecideOption["preview"], { readonly kind: "image" }>;
        } => opt.preview.kind === "image",
      ),
    [payload.options],
  );

  const zoomedImageIndex =
    zoomedOption?.preview.kind === "image"
      ? imageOptions.findIndex((opt) => opt.id === zoomedOption.id)
      : -1;

  const lightboxNav = useMemo(() => {
    if (zoomedImageIndex < 0 || imageOptions.length <= 1) return undefined;
    const step = (delta: -1 | 1): void => {
      const next =
        imageOptions[(zoomedImageIndex + delta + imageOptions.length) % imageOptions.length];
      if (next !== undefined) setZoomedItemId(next.id);
    };
    return {
      itemKey: imageOptions[zoomedImageIndex]!.id,
      previousLabel: labels.previousOption,
      nextLabel: labels.nextOption,
      counter: `${String(zoomedImageIndex + 1)} / ${String(imageOptions.length)}`,
      onPrevious: () => step(-1),
      onNext: () => step(1),
    };
  }, [imageOptions, labels.nextOption, labels.previousOption, zoomedImageIndex]);

  const showOptionList = mode !== "side" || isNarrow;
  const showPairSelector =
    mode === "swipe" && payload.options.length > 2 && resolvedSwipePair !== null;
  const showNoteField =
    payload.allowNote !== false && (!isReadonly || (submission?.note?.trim().length ?? 0) > 0);
  const submitShortcutKeys = useMemo(() => (isMacPlatform() ? ["⌘", "↵"] : ["Ctrl", "↵"]), []);

  return (
    <div
      className={css.root}
      data-in-stage={inStage ? "true" : undefined}
      onKeyDown={handleRootKeyDown}
    >
      <div className={css.stageToolbar}>
        <div className={css.toolbarLeft}>
          {onModeChange !== undefined && (
            <DecisionModeTabs mode={mode} onChange={onModeChange} labels={labels} />
          )}
          {showPairSelector && resolvedSwipePair !== null && (
            <Menu
              open={pairMenuOpen}
              onClose={() => setPairMenuOpen(false)}
              items={swipePairMenuItems}
              selectedId={activePairKey}
              compact
              portal
              align="start"
              listClassName={css.pairMenuList}
              onSelect={(id) => {
                const [nextLeft, nextRight] = id.split("\u0000");
                if (nextLeft && nextRight) {
                  setSwipePair([nextLeft, nextRight]);
                }
                setPairMenuOpen(false);
              }}
              anchor={
                <button
                  type="button"
                  className={css.pairMenuTrigger}
                  aria-label={labels.stage.comparePairLabel}
                  aria-haspopup="menu"
                  aria-expanded={pairMenuOpen}
                  onClick={() => setPairMenuOpen((open) => !open)}
                >
                  <span className={css.pairMenuLabel}>
                    {labels.comparePairShort(
                      optionMeta.get(resolvedSwipePair[0].id)?.badge ?? "",
                      optionMeta.get(resolvedSwipePair[1].id)?.badge ?? "",
                    )}
                  </span>
                  <IconChevronDownOutlineRegular size={12} />
                </button>
              }
            />
          )}
        </div>

        {showToolbarZoom && toolbarZoomTargetId !== undefined && (
          <button
            type="button"
            className={css.toolbarZoomButton}
            aria-label={labels.stage.zoomAriaLabel}
            title={labels.stage.zoomAriaLabel}
            onClick={() => setZoomedItemId(toolbarZoomTargetId)}
          >
            <UiIcon icon={ArrowExpand01Icon} size={14} />
          </button>
        )}
      </div>

      <div className={css.stageWrap}>
        <ImageCompareStage
          items={stageItems}
          mode={mode as ImageCompareMode}
          selectedId={selectedId}
          onSelect={isReadonly ? undefined : handleSelectOption}
          hoveredId={hoveredId}
          onHoverChange={setHoveredId}
          swipePair={resolvedSwipePairIds}
          onSwipePairChange={setSwipePair}
          onZoom={(itemId) => setZoomedItemId(itemId)}
          hideSwipeToolbar
          hideStageZoom={mode !== "side"}
          labels={labels.stage}
        />
      </div>

      {showOptionList && (
        <div className={css.optionsSection}>
          <SlidingListHighlight
            className={css.optionList}
            itemSelector="[data-slide-item]"
            disabled={isReadonly || submitting}
            role="radiogroup"
            aria-label={payload.title}
          >
            {payload.options.map((option, index) => {
              const isSelected = option.id === selectedId;
              const isHovered = option.id === hoveredId;
              const badge = optionBadge(index);
              return (
                <button
                  key={option.id}
                  type="button"
                  role="radio"
                  aria-checked={isSelected}
                  disabled={isReadonly || submitting}
                  data-slide-item=""
                  data-selected={isSelected ? "true" : undefined}
                  data-hovered={isHovered ? "true" : undefined}
                  className={clsx(css.optionRow, isSelected && css.optionRowSelected)}
                  onClick={() => handleSelectOption(option.id)}
                  onMouseEnter={() => setHoveredId(option.id)}
                  onMouseLeave={() => setHoveredId(null)}
                  onFocus={() => setHoveredId(option.id)}
                  onBlur={() => setHoveredId(null)}
                >
                  <span className={css.badge} data-selected={isSelected ? "true" : undefined}>
                    <span className={css.badgeLetter} aria-hidden={isSelected}>
                      {badge}
                    </span>
                    <span className={css.badgeCheck} aria-hidden={!isSelected}>
                      <UiIcon icon={Tick02Icon} size={13} strokeWidth={2.2} />
                    </span>
                  </span>

                  <span className={css.optionText}>
                    <span className={css.optionTitleLine}>
                      <span className={css.optionLabel}>
                        {stripOptionPrefix(option.label, badge)}
                      </span>
                      {option.recommended && <Tag tone="info">{labels.recommendedTag}</Tag>}
                      {option.role === "current" && <Tag tone="neutral">{labels.currentTag}</Tag>}
                    </span>
                    {option.summary.trim().length > 0 && (
                      <span className={css.optionSummary}>{option.summary}</span>
                    )}
                  </span>
                </button>
              );
            })}
          </SlidingListHighlight>
        </div>
      )}

      {(showNoteField || !isReadonly) && (
        <div className={css.footerSection}>
          {showNoteField && (
            <textarea
              ref={noteRef}
              className={css.noteInput}
              rows={1}
              value={note}
              maxLength={UI_CARD_MAX_NOTE_LENGTH}
              readOnly={isReadonly}
              disabled={submitting}
              placeholder={payload.notePlaceholder || labels.notePlaceholder}
              aria-label={labels.noteLabel}
              onChange={(event) =>
                commitDraft(
                  selectedIdRef.current,
                  event.target.value.slice(0, UI_CARD_MAX_NOTE_LENGTH),
                )
              }
            />
          )}

          {!isReadonly && (
            <div className={css.commitBar}>
              <div className={css.liveOutcome} aria-live="polite">
                {activeOutcomeOption?.then ? (
                  <>
                    <span className={css.outcomePrefix}>{labels.thenPrefix}</span>
                    <span className={css.outcomeText}>{activeOutcomeOption.then}</span>
                  </>
                ) : (
                  <span className={css.outcomeHint}>{labels.selectHint}</span>
                )}
              </div>

              <div className={css.commitActions}>
                <Button
                  variant="ghost"
                  size="sm"
                  className={css.dismissButton}
                  disabled={submitting}
                  onClick={onDismiss}
                >
                  {labels.dismissAction}
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  className={css.primaryButton}
                  disabled={!selectedId || submitting}
                  onClick={handleCommit}
                >
                  {submitting && <StateDot state="ongoing" size={13} inheritColor />}
                  <span className={css.primaryButtonLabel}>
                    {submitting
                      ? labels.submitting
                      : selectedOption
                        ? labels.adoptAction(
                            stripOptionPrefix(
                              selectedOption.label,
                              optionMeta.get(selectedOption.id)?.badge,
                            ),
                          )
                        : labels.adoptDefault}
                  </span>
                  {!submitting && selectedOption && (
                    <ShortcutKeys keys={submitShortcutKeys} className={css.submitShortcut} />
                  )}
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      {zoomedOption?.preview.kind === "image" && (
        <ImageLightbox
          open
          src={buildUiCardAssetUrl(zoomedOption.preview.assetId, hostId)}
          alt={zoomedOption.preview.alt || zoomedOption.label}
          labels={{ dialog: labels.zoomDialogTitle, close: labels.close }}
          navigation={lightboxNav}
          onClose={() => setZoomedItemId(null)}
        />
      )}

      {zoomedOption?.preview.kind === "html" &&
        (isNarrow ? (
          <BottomSheet
            open
            title={zoomedOption.label}
            onClose={() => setZoomedItemId(null)}
            className={css.htmlZoomSheet}
            bodyClassName={css.htmlZoomSheetBody}
            header={
              <div className={css.htmlZoomSheetHeader}>
                <span className={css.htmlZoomTitle}>{zoomedOption.label}</span>
                <button
                  type="button"
                  className={css.htmlZoomClose}
                  aria-label={labels.close}
                  onClick={() => setZoomedItemId(null)}
                >
                  <IconCloseOutlineRegular size={14} />
                </button>
              </div>
            }
          >
            <SandboxedHtmlFrame
              html={zoomedOption.preview.html}
              title={zoomedOption.label}
              interactionMode="passive"
              fillContainer
              readonly={false}
            />
          </BottomSheet>
        ) : (
          <Modal
            open
            title={zoomedOption.label}
            closeLabel={labels.close}
            onClose={() => setZoomedItemId(null)}
            className={css.htmlZoomModal}
            contentClassName={css.htmlZoomModalContent}
          >
            <div className={css.htmlZoomModalStage}>
              <SandboxedHtmlFrame
                html={zoomedOption.preview.html}
                title={zoomedOption.label}
                interactionMode="passive"
                fillContainer
                readonly={false}
              />
            </div>
          </Modal>
        ))}
    </div>
  );
}
