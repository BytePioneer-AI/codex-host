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
import { createPortal } from "react-dom";
import clsx from "clsx";
import { CheckIcon, MaximizeIcon } from "@solar-icons/react/linear";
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
  freshImageUrl,
  IconRefreshOutlineRegular,
  InlineImageLoading,
  nextImageLoad,
  useInlineImage,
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
  readonly adoptedTag: string;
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
  readonly imageLoading: string;
  readonly retry: string;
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
  labels,
  overlay,
  side,
}: {
  readonly src: string;
  readonly alt: string;
  readonly labels: DecisionCardLabels;
  readonly overlay: HTMLDivElement | null;
  readonly side: "left" | "right";
}): ReactNode {
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  const url = freshImageUrl(src, attempt);
  const image = useInlineImage(url, () => setFailed(true));

  const status = failed ? (
    <div className={css.imageFallback}>
      <span role="status">{labels.imageLoadFailed}</span>
      <Button
        variant="outline"
        className={css.imageRetry}
        icon={<IconRefreshOutlineRegular size={14} />}
        aria-label={`${labels.retry}: ${alt}`}
        onPointerDown={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.key !== "Escape") event.stopPropagation();
        }}
        onDoubleClick={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          setAttempt(nextImageLoad());
          setFailed(false);
        }}
      >
        {labels.retry}
      </Button>
    </div>
  ) : image.loading ? (
    <InlineImageLoading label={labels.imageLoading} compact={overlay !== null} />
  ) : null;

  return (
    <div
      className={css.imageFrame}
      aria-busy={(!failed && image.loading) || undefined}
      data-pending={status !== null || undefined}
    >
      {!failed && (
        <img
          key={url}
          ref={image.ref}
          src={url}
          alt={alt}
          className={clsx(css.previewImage, image.className)}
          draggable={false}
          decoding="async"
        />
      )}
      {overlay && status
        ? createPortal(
            <div className={css.swipeStatus} data-side={side}>
              {status}
            </div>,
            overlay,
          )
        : status}
    </div>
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
  const committedOptionId = status === "submitted" ? submission?.selectedOptionId : undefined;

  const initialSelectedId = useMemo<string | undefined>(() => {
    if (committedOptionId) return committedOptionId;
    const recommended = payload.options.find((opt) => opt.recommended);
    return recommended?.id;
  }, [committedOptionId, payload.options]);

  const initialReadonlyPreviewId = useMemo<string | undefined>(
    () => committedOptionId ?? initialSelectedId ?? payload.options[0]?.id,
    [committedOptionId, initialSelectedId, payload.options],
  );

  const [localSelectedId, setLocalSelectedId] = useState<string | undefined>(initialSelectedId);
  const [readonlyPreviewId, setReadonlyPreviewId] = useState<string | undefined>(
    initialReadonlyPreviewId,
  );
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [localNote, setLocalNote] = useState<string>(() => submission?.note ?? "");
  const [zoomedItemId, setZoomedItemId] = useState<string | null>(null);
  const [swipePair, setSwipePair] = useState<readonly [string, string] | undefined>(undefined);
  const [swipeOverlay, setSwipeOverlay] = useState<HTMLDivElement | null>(null);
  const [pairMenuOpen, setPairMenuOpen] = useState(false);
  const [measuredHtmlHeights, setMeasuredHtmlHeights] = useState<Record<string, number>>({});

  const prevReadonlyRef = useRef(isReadonly);
  const prevCommittedRef = useRef(committedOptionId);
  useEffect(() => {
    if (prevReadonlyRef.current !== isReadonly || prevCommittedRef.current !== committedOptionId) {
      prevReadonlyRef.current = isReadonly;
      prevCommittedRef.current = committedOptionId;
      if (isReadonly) {
        setReadonlyPreviewId(initialReadonlyPreviewId);
      }
    }
  }, [committedOptionId, initialReadonlyPreviewId, isReadonly]);

  const handleMeasuredHtmlHeight = useCallback((optionId: string, rawHeight: number): void => {
    const rounded = Math.ceil(rawHeight);
    if (!Number.isFinite(rounded) || rounded <= 0) return;
    setMeasuredHtmlHeights((prev) => {
      const existing = prev[optionId];
      if (existing !== undefined && Math.abs(existing - rounded) <= 4) return prev;
      return { ...prev, [optionId]: rounded };
    });
  }, []);

  const optionMeta = useMemo(() => {
    const map = new Map<string, { option: UiCardDecideOption; badge: string }>();
    payload.options.forEach((option, index) => {
      map.set(option.id, { option, badge: optionBadge(index) });
    });
    return map;
  }, [payload.options]);

  const activeOptionId = isReadonly
    ? readonlyPreviewId !== undefined && optionMeta.has(readonlyPreviewId)
      ? readonlyPreviewId
      : initialReadonlyPreviewId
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

  const selectedIdRef = useRef<string | undefined>(activeOptionId);
  selectedIdRef.current = activeOptionId;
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

  const baselineOption = useMemo<UiCardDecideOption | undefined>(
    () => payload.options.find((opt) => opt.role === "current") ?? payload.options[0],
    [payload.options],
  );

  const selectedOption = useMemo<UiCardDecideOption | undefined>(
    () => payload.options.find((opt) => opt.id === activeOptionId),
    [activeOptionId, payload.options],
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
      activeOptionId !== undefined && activeOptionId !== left.id
        ? optionMeta.get(activeOptionId)?.option
        : undefined;
    const right =
      selectedTarget ?? payload.options.find((opt) => opt.id !== left.id) ?? payload.options[1]!;
    return [left, right];
  }, [activeOptionId, baselineOption, optionMeta, payload.options, swipePair]);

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
      if (activeOptionId === left.id || activeOptionId === right.id) return activeOptionId;
      return right.id;
    }
    if (activeOptionId !== undefined && optionMeta.has(activeOptionId)) return activeOptionId;
    return (
      payload.options.find((opt) => opt.id !== baselineOption?.id)?.id ?? payload.options[0]?.id
    );
  }, [activeOptionId, baselineOption?.id, mode, optionMeta, payload.options, resolvedSwipePair]);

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
            key={`${hostId ?? ""}:${option.preview.assetId}`}
            src={buildUiCardAssetUrl(option.preview.assetId, hostId)}
            alt={option.preview.alt || option.label}
            labels={labels}
            overlay={mode === "swipe" ? swipeOverlay : null}
            side={option.id === resolvedSwipePair?.[0].id ? "left" : "right"}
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
        adopted: option.id === committedOptionId,
        adoptedLabel: labels.adoptedTag,
        recommended: option.recommended,
        recommendedLabel: labels.recommendedTag,
        currentLabel: labels.currentTag,
        then: option.then,
        content,
      };
    });
  }, [
    committedOptionId,
    handleMeasuredHtmlHeight,
    hostId,
    htmlMaxHeight,
    labels,
    mode,
    resolvedSwipePair,
    swipeOverlay,
    payload.options,
    syncedHtmlHeight,
  ]);

  const handleSelectOption = useCallback(
    (optionId: string): void => {
      if (submitting) return;
      setSwipePair((current) => {
        if (!current || current.includes(optionId)) return current;
        return undefined;
      });
      if (isReadonly) {
        setReadonlyPreviewId(optionId);
        return;
      }
      commitDraft(optionId, noteValueRef.current);
    },
    [commitDraft, isReadonly, submitting],
  );

  const handleCommit = useCallback((): void => {
    if (isReadonly || submitting || !activeOptionId) return;
    const trimmedNote = note.trim().slice(0, UI_CARD_MAX_NOTE_LENGTH);
    onSubmit({
      kind: "decide",
      selectedOptionId: activeOptionId,
      ...(trimmedNote.length > 0 ? { note: trimmedNote } : {}),
    });
  }, [activeOptionId, isReadonly, note, onSubmit, submitting]);

  const handleRootKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>): void => {
      if (submitting) return;
      if (
        event.nativeEvent.isComposing ||
        compositionGuardRef.current?.guards(event.nativeEvent) === true
      ) {
        return;
      }

      if (!isReadonly && (event.metaKey || event.ctrlKey) && event.key === "Enter") {
        if (!activeOptionId) return;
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
          handleSelectOption(targetOption.id);
        }
      }
    },
    [activeOptionId, handleCommit, handleSelectOption, isReadonly, payload.options, submitting],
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
            <UiIcon icon={MaximizeIcon} size={14} />
          </button>
        )}
      </div>

      <div className={css.stageWrap}>
        <ImageCompareStage
          items={stageItems}
          mode={mode as ImageCompareMode}
          selectedId={activeOptionId}
          readonlyPreview={isReadonly}
          onSelect={submitting ? undefined : handleSelectOption}
          hoveredId={hoveredId}
          onHoverChange={setHoveredId}
          swipePair={resolvedSwipePairIds}
          onSwipePairChange={setSwipePair}
          onZoom={(itemId) => setZoomedItemId(itemId)}
          swipeOverlay={<div className={css.swipeOverlay} ref={setSwipeOverlay} />}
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
            disabled={submitting}
            role={isReadonly ? "group" : "radiogroup"}
            aria-label={payload.title}
          >
            {payload.options.map((option, index) => {
              const isActive = option.id === activeOptionId;
              const isCommitted = option.id === committedOptionId;
              const showBadgeCheck = isReadonly ? isCommitted : isActive;
              const isHovered = option.id === hoveredId;
              const badge = optionBadge(index);
              return (
                <button
                  key={option.id}
                  type="button"
                  role={isReadonly ? undefined : "radio"}
                  aria-checked={isReadonly ? undefined : isActive}
                  aria-pressed={isReadonly ? isActive : undefined}
                  disabled={submitting}
                  data-slide-item=""
                  data-selected={isActive ? "true" : undefined}
                  data-committed={isCommitted ? "true" : undefined}
                  data-hovered={isHovered ? "true" : undefined}
                  className={clsx(
                    css.optionRow,
                    isActive && css.optionRowSelected,
                    isCommitted && !isActive && css.optionRowCommitted,
                  )}
                  onClick={() => handleSelectOption(option.id)}
                  onMouseEnter={() => setHoveredId(option.id)}
                  onMouseLeave={() => setHoveredId(null)}
                  onFocus={() => setHoveredId(option.id)}
                  onBlur={() => setHoveredId(null)}
                >
                  <span
                    className={css.badge}
                    data-selected={!isReadonly && isActive ? "true" : undefined}
                    data-preview={isReadonly && isActive && !isCommitted ? "true" : undefined}
                    data-committed={isCommitted ? "true" : undefined}
                  >
                    <span className={css.badgeLetter} aria-hidden={showBadgeCheck}>
                      {badge}
                    </span>
                    <span className={css.badgeCheck} aria-hidden={!showBadgeCheck}>
                      <UiIcon icon={CheckIcon} size={13} strokeWidth={2.2} />
                    </span>
                  </span>

                  <span className={css.optionText}>
                    <span className={css.optionTitleLine}>
                      <span className={css.optionLabel}>
                        {stripOptionPrefix(option.label, badge)}
                      </span>
                      {isCommitted && <Tag tone="success">{labels.adoptedTag}</Tag>}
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
                  disabled={!activeOptionId || submitting}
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
