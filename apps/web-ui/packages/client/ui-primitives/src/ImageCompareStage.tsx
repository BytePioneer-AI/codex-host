/**
 * Zero-dependency optical comparison stage supporting Swipe (curtain divider),
 * Side (hairline contact sheet), and Flip + Blink Compare (instant baseline toggle)
 * for both static images and interactive sandboxed HTML frames.
 */

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import clsx from "clsx";
import { CheckIcon, MaximizeIcon } from "@solar-icons/react/linear";
import { focusWithoutRing } from "./focus.ts";
import {
  IconChevronDownOutlineRegular,
  IconChevronLeftOutlineRegular,
  IconChevronRightOutlineRegular,
  IconSwapOutlineRegular,
} from "./icons/index.tsx";
import { observeComposition } from "./keyboard-composition.ts";
import { Menu, type MenuItem } from "./Menu.tsx";
import { Tag } from "./Tag.tsx";
import { UiIcon } from "./UiIcon.tsx";
import css from "./ImageCompareStage.module.css";

export type ImageCompareMode = "swipe" | "side" | "flip";

export interface ImageCompareItem {
  readonly id: string;
  readonly label: string;
  readonly badge?: string | undefined;
  readonly role?: "current" | undefined;
  readonly summary?: string | undefined;
  readonly adopted?: boolean | undefined;
  readonly adoptedLabel?: string | undefined;
  readonly recommended?: boolean | undefined;
  readonly recommendedLabel?: string | undefined;
  readonly currentLabel?: string | undefined;
  readonly then?: string | undefined;
  /** Supports both <img> and <SandboxedHtmlFrame> */
  readonly content: ReactNode;
}

export interface ImageCompareStageLabels {
  readonly sliderAriaLabel?: string | undefined;
  readonly blinkHold?: string | undefined;
  readonly blinkActive?: string | undefined;
  readonly baselineTag?: string | undefined;
  readonly zoomAriaLabel?: string | undefined;
  readonly resetPositionHint?: string | undefined;
  readonly comparePairLabel?: string | undefined;
  readonly previousItemAriaLabel?: string | undefined;
  readonly nextItemAriaLabel?: string | undefined;
}

export interface ImageCompareStageProps {
  readonly items: readonly ImageCompareItem[];
  readonly mode: ImageCompareMode;
  readonly selectedId?: string | undefined;
  readonly readonlyPreview?: boolean | undefined;
  readonly onSelect?: ((id: string) => void) | undefined;
  readonly hoveredId?: string | null | undefined;
  readonly onHoverChange?: ((id: string | null) => void) | undefined;
  readonly swipePair?: readonly [string, string] | undefined;
  readonly onSwipePairChange?: ((pair: readonly [string, string]) => void) | undefined;
  readonly initialPosition?: number | undefined;
  readonly onZoom?: ((itemId: string) => void) | undefined;
  /** Status controls outside the clipped layers and the slider's pointer capture. */
  readonly swipeOverlay?: ReactNode;
  readonly hideSwipeToolbar?: boolean | undefined;
  readonly hideStageZoom?: boolean | undefined;
  readonly labels?: ImageCompareStageLabels | undefined;
  readonly className?: string | undefined;
}

const DEFAULT_LABELS: Required<ImageCompareStageLabels> = {
  sliderAriaLabel: "Comparison divider",
  blinkHold: "Hold to compare original",
  blinkActive: "Showing original",
  baselineTag: "Original",
  zoomAriaLabel: "Inspect full size",
  resetPositionHint: "Double-click to reset to 50%",
  comparePairLabel: "Compare pair",
  previousItemAriaLabel: "Previous option",
  nextItemAriaLabel: "Next option",
};

const TOUCH_DRAG_THRESHOLD_PX = 6;
const TOUCH_SCROLL_THRESHOLD_PX = 8;

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 50;
  return Math.max(0, Math.min(100, value));
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

function formatPairLabel(left: ImageCompareItem, right: ImageCompareItem): string {
  const leftText = left.badge ? `${left.badge} ${left.label}` : left.label;
  const rightText = right.badge ? `${right.badge} ${right.label}` : right.label;
  return `${leftText} vs ${rightText}`;
}

export function ImageCompareStage({
  items,
  mode,
  selectedId,
  readonlyPreview = false,
  onSelect,
  hoveredId,
  onHoverChange,
  swipePair,
  onSwipePairChange,
  initialPosition = 50,
  onZoom,
  swipeOverlay,
  hideSwipeToolbar = false,
  hideStageZoom = false,
  labels,
  className,
}: ImageCompareStageProps) {
  const resolvedLabels = useMemo<Required<ImageCompareStageLabels>>(
    () => ({
      sliderAriaLabel: labels?.sliderAriaLabel ?? DEFAULT_LABELS.sliderAriaLabel,
      blinkHold: labels?.blinkHold ?? DEFAULT_LABELS.blinkHold,
      blinkActive: labels?.blinkActive ?? DEFAULT_LABELS.blinkActive,
      baselineTag: labels?.baselineTag ?? DEFAULT_LABELS.baselineTag,
      zoomAriaLabel: labels?.zoomAriaLabel ?? DEFAULT_LABELS.zoomAriaLabel,
      resetPositionHint: labels?.resetPositionHint ?? DEFAULT_LABELS.resetPositionHint,
      comparePairLabel: labels?.comparePairLabel ?? DEFAULT_LABELS.comparePairLabel,
      previousItemAriaLabel: labels?.previousItemAriaLabel ?? DEFAULT_LABELS.previousItemAriaLabel,
      nextItemAriaLabel: labels?.nextItemAriaLabel ?? DEFAULT_LABELS.nextItemAriaLabel,
    }),
    [labels],
  );

  const [uncontrolledSelectedId, setUncontrolledSelectedId] = useState<string | undefined>(
    undefined,
  );
  const [mobileBrowseId, setMobileBrowseId] = useState<string | undefined>(undefined);
  const [uncontrolledHoveredId, setUncontrolledHoveredId] = useState<string | null>(null);
  const [uncontrolledSwipePair, setUncontrolledSwipePair] = useState<
    readonly [string, string] | undefined
  >(undefined);
  const [position, setPosition] = useState<number>(() => clampPercent(initialPosition));
  const [isDragging, setIsDragging] = useState(false);
  const [pairMenuOpen, setPairMenuOpen] = useState(false);
  const [isBlinking, setIsBlinking] = useState(false);

  const swipeTrackRef = useRef<HTMLDivElement | null>(null);
  const flipStageRef = useRef<HTMLDivElement | null>(null);
  const compositionGuardRef = useRef<{
    guards(event: KeyboardEvent): boolean;
    dispose(): void;
  } | null>(null);

  const dragSessionRef = useRef<{
    pointerId: number;
    touch: boolean;
    startedOnDivider: boolean;
    dragging: boolean;
    moved: boolean;
    startX: number;
    startY: number;
  } | null>(null);

  const itemById = useMemo(() => {
    const map = new Map<string, ImageCompareItem>();
    for (const item of items) map.set(item.id, item);
    return map;
  }, [items]);

  const baselineItem = useMemo<ImageCompareItem | undefined>(
    () => items.find((item) => item.role === "current") ?? items[0],
    [items],
  );

  const activeSelectedId = useMemo<string | undefined>(() => {
    const raw = selectedId !== undefined ? selectedId : uncontrolledSelectedId;
    return raw !== undefined && itemById.has(raw) ? raw : undefined;
  }, [itemById, selectedId, uncontrolledSelectedId]);

  useEffect(() => {
    if (activeSelectedId !== undefined) {
      setMobileBrowseId(activeSelectedId);
    }
  }, [activeSelectedId]);

  const activeHoveredId = hoveredId !== undefined ? hoveredId : uncontrolledHoveredId;

  const handleSelect = (id: string): void => {
    if (!itemById.has(id)) return;
    if (selectedId === undefined) setUncontrolledSelectedId(id);
    onSelect?.(id);
  };

  const handleHoverChange = (id: string | null): void => {
    if (hoveredId === undefined) setUncontrolledHoveredId(id);
    onHoverChange?.(id);
  };

  const resolvedSwipePair = useMemo<readonly [ImageCompareItem, ImageCompareItem] | null>(() => {
    if (items.length === 0) return null;
    if (items.length === 1) return [items[0]!, items[0]!];

    const candidate = swipePair ?? uncontrolledSwipePair;
    if (candidate !== undefined) {
      const left = itemById.get(candidate[0]);
      const right = itemById.get(candidate[1]);
      if (left !== undefined && right !== undefined && left.id !== right.id) {
        return [left, right];
      }
    }

    const left = baselineItem ?? items[0]!;
    const selectedItem =
      activeSelectedId !== undefined && activeSelectedId !== left.id
        ? itemById.get(activeSelectedId)
        : undefined;
    const right = selectedItem ?? items.find((item) => item.id !== left.id) ?? items[1]!;
    return [left, right];
  }, [activeSelectedId, baselineItem, itemById, items, swipePair, uncontrolledSwipePair]);

  const handleSwipePairChange = (pair: readonly [string, string]): void => {
    if (swipePair === undefined) setUncontrolledSwipePair(pair);
    onSwipePairChange?.(pair);
  };

  const swipePairMenuItems = useMemo<readonly MenuItem[]>(() => {
    if (items.length <= 2) return [];
    const ordered =
      baselineItem !== undefined
        ? [baselineItem, ...items.filter((item) => item.id !== baselineItem.id)]
        : [...items];
    const entries: MenuItem[] = [];
    for (let i = 0; i < ordered.length; i += 1) {
      for (let j = i + 1; j < ordered.length; j += 1) {
        const left = ordered[i]!;
        const right = ordered[j]!;
        entries.push({
          id: `${left.id}\u0000${right.id}`,
          role: "menuitemradio",
          label: formatPairLabel(left, right),
        });
      }
    }
    return entries;
  }, [baselineItem, items]);

  // Flip target: selected item, or a non-baseline candidate distinct from baseline.
  const primaryFlipItem = useMemo<ImageCompareItem | undefined>(() => {
    if (items.length === 0) return undefined;
    if (activeSelectedId !== undefined) {
      const chosen = itemById.get(activeSelectedId);
      if (chosen !== undefined) return chosen;
    }
    return (
      items.find((item) => item.id !== baselineItem?.id) ?? items[items.length - 1] ?? items[0]
    );
  }, [activeSelectedId, baselineItem, itemById, items]);

  const canBlink =
    mode === "flip" &&
    baselineItem !== undefined &&
    primaryFlipItem !== undefined &&
    primaryFlipItem.id !== baselineItem.id;

  const activeBlink = canBlink && isBlinking;

  // Reset transient interaction states when leaving a mode or when baseline/target collapses.
  useEffect(() => {
    if (mode !== "swipe") {
      dragSessionRef.current = null;
      setIsDragging(false);
      setPairMenuOpen(false);
    }
    if (!canBlink) {
      setIsBlinking(false);
    }
  }, [canBlink, mode]);

  // Guard CJK IME composition when handling Space-to-blink in Flip mode.
  useEffect(() => {
    if (mode !== "flip" || typeof document === "undefined") return;
    const guard = observeComposition(document);
    compositionGuardRef.current = guard;
    return () => {
      guard.dispose();
      if (compositionGuardRef.current === guard) compositionGuardRef.current = null;
    };
  }, [mode]);

  // Ensure releasing Space or losing window focus always exits Blink cleanly.
  useEffect(() => {
    if (!activeBlink || typeof window === "undefined") return;
    const stopBlink = (): void => setIsBlinking(false);
    const onWindowKeyUp = (event: globalThis.KeyboardEvent): void => {
      if (event.code === "Space" || event.key === " ") {
        setIsBlinking(false);
      }
    };
    const onVisibilityChange = (): void => {
      if (document.hidden) setIsBlinking(false);
    };
    window.addEventListener("keyup", onWindowKeyUp);
    window.addEventListener("blur", stopBlink);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("keyup", onWindowKeyUp);
      window.removeEventListener("blur", stopBlink);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [activeBlink]);

  if (items.length === 0) return null;

  /* ---------- Swipe pointer & keyboard handlers ---------- */

  const positionFromClientX = (clientX: number): number => {
    const track = swipeTrackRef.current;
    if (track === null) return position;
    const rect = track.getBoundingClientRect();
    if (rect.width <= 0) return position;
    return clampPercent(((clientX - rect.left) / rect.width) * 100);
  };

  const endSwipeDrag = (): void => {
    dragSessionRef.current = null;
    setIsDragging(false);
  };

  const onSwipePointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    const target = event.target instanceof Element ? event.target : null;
    const startedOnDivider = target?.closest("[data-compare-divider]") !== null;
    const touch = event.pointerType === "touch";

    focusWithoutRing(event.currentTarget, { preventScroll: true });

    if (!touch || startedOnDivider) {
      dragSessionRef.current = {
        pointerId: event.pointerId,
        touch,
        startedOnDivider,
        dragging: true,
        moved: false,
        startX: event.clientX,
        startY: event.clientY,
      };
      setIsDragging(true);
      setPosition(positionFromClientX(event.clientX));
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Synthetic pointer events may not support capture.
      }
      return;
    }

    // Touch outside the divider: wait for horizontal intent before capturing so vertical scroll stays fluid.
    dragSessionRef.current = {
      pointerId: event.pointerId,
      touch: true,
      startedOnDivider: false,
      dragging: false,
      moved: false,
      startX: event.clientX,
      startY: event.clientY,
    };
  };

  const onSwipePointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const session = dragSessionRef.current;
    if (session === null || session.pointerId !== event.pointerId) return;

    const dx = event.clientX - session.startX;
    const dy = event.clientY - session.startY;
    if (!session.dragging) {
      if (Math.abs(dy) >= TOUCH_SCROLL_THRESHOLD_PX && Math.abs(dy) > Math.abs(dx)) {
        endSwipeDrag();
        return;
      }
      if (Math.abs(dx) >= TOUCH_DRAG_THRESHOLD_PX && Math.abs(dx) >= Math.abs(dy)) {
        session.dragging = true;
        session.moved = true;
        setIsDragging(true);
        try {
          event.currentTarget.setPointerCapture(event.pointerId);
        } catch {
          // Synthetic pointer events may not support capture.
        }
        setPosition(positionFromClientX(event.clientX));
      }
      return;
    }

    if (Math.abs(dx) > 2 || Math.abs(dy) > 2) session.moved = true;
    setPosition(positionFromClientX(event.clientX));
  };

  const onSwipePointerUp = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const session = dragSessionRef.current;
    if (session === null || session.pointerId !== event.pointerId) return;
    if (session.touch && !session.dragging && !session.moved) {
      setPosition(positionFromClientX(event.clientX));
    }
    endSwipeDrag();
  };

  const onSwipeDoubleClick = (): void => {
    setPosition(50);
  };

  const onSwipeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.nativeEvent.isComposing || isEditableTarget(event.target)) return;
    const step = event.shiftKey ? 1 : 5;
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      setPosition((current) => clampPercent(current - step));
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      setPosition((current) => clampPercent(current + step));
    } else if (event.key === "Home") {
      event.preventDefault();
      setPosition(0);
    } else if (event.key === "End") {
      event.preventDefault();
      setPosition(100);
    }
  };

  /* ---------- Flip keyboard & pointer handlers ---------- */

  const onFlipKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (!canBlink) return;
    if (event.code !== "Space" && event.key !== " ") return;
    if (isEditableTarget(event.target)) return;
    if (
      event.nativeEvent.isComposing ||
      compositionGuardRef.current?.guards(event.nativeEvent) === true
    ) {
      return;
    }
    const target = event.target instanceof HTMLElement ? event.target : null;
    if (
      target !== null &&
      target.closest("button, a, [role='menuitem']") !== null &&
      target.closest("[data-blink-trigger]") === null
    ) {
      return;
    }
    event.preventDefault();
    if (!isBlinking) setIsBlinking(true);
  };

  const onFlipKeyUp = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.code !== "Space" && event.key !== " ") return;
    if (!isBlinking) return;
    event.preventDefault();
    setIsBlinking(false);
  };

  const startBlinkPointer = (event: ReactPointerEvent<HTMLButtonElement>): void => {
    if (!canBlink) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    setIsBlinking(true);
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Synthetic pointer events may not support capture.
    }
  };

  const stopBlinkPointer = (): void => {
    setIsBlinking(false);
  };

  /* ---------- Render by mode ---------- */

  if (mode === "swipe" && resolvedSwipePair !== null) {
    const [leftItem, rightItem] = resolvedSwipePair;
    const roundedPosition = Math.round(position);
    const directPairKey = `${leftItem.id}\u0000${rightItem.id}`;
    const reversedPairKey = `${rightItem.id}\u0000${leftItem.id}`;
    const activePairKey = swipePairMenuItems.some((entry) => entry.id === directPairKey)
      ? directPairKey
      : reversedPairKey;
    const swipeZoomTargetId =
      activeSelectedId === leftItem.id || activeSelectedId === rightItem.id
        ? activeSelectedId
        : position > 50
          ? leftItem.id
          : rightItem.id;
    const trackStyle = { "--compare-pos": `${position}%` } as CSSProperties;

    return (
      <div className={clsx(css.root, className)} data-compare-mode="swipe">
        <div className={css.swipeStage}>
          {items.length > 2 && !hideSwipeToolbar && (
            <div className={css.swipeToolbar}>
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
                    handleSwipePairChange([nextLeft, nextRight]);
                  }
                  setPairMenuOpen(false);
                }}
                anchor={
                  <button
                    type="button"
                    className={css.pairMenuTrigger}
                    aria-label={resolvedLabels.comparePairLabel}
                    aria-haspopup="menu"
                    aria-expanded={pairMenuOpen}
                    onClick={() => setPairMenuOpen((open) => !open)}
                  >
                    <span className={css.pairMenuLabel}>
                      {formatPairLabel(leftItem, rightItem)}
                    </span>
                    <IconChevronDownOutlineRegular size={12} />
                  </button>
                }
              />
            </div>
          )}

          <div className={css.swipeViewportWrap}>
            <div
              ref={swipeTrackRef}
              className={css.swipeTrack}
              style={trackStyle}
              role="slider"
              tabIndex={0}
              aria-label={resolvedLabels.sliderAriaLabel}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={roundedPosition}
              aria-valuetext={`${roundedPosition}%`}
              title={resolvedLabels.resetPositionHint}
              data-dragging={isDragging ? "true" : undefined}
              onPointerDown={onSwipePointerDown}
              onPointerMove={onSwipePointerMove}
              onPointerUp={onSwipePointerUp}
              onPointerCancel={endSwipeDrag}
              onLostPointerCapture={endSwipeDrag}
              onDragStart={(event) => event.preventDefault()}
              onDoubleClick={onSwipeDoubleClick}
              onKeyDown={onSwipeKeyDown}
            >
              <div className={css.swipeLayerBase}>
                <div className={css.mediaSlot}>{rightItem.content}</div>
              </div>
              <div className={css.swipeLayerTop}>
                <div className={css.mediaSlot}>{leftItem.content}</div>
              </div>

              {isDragging && <div className={css.dragShield} aria-hidden="true" />}

              <div className={css.dividerRail} data-compare-divider="" aria-hidden="true">
                <span className={css.dividerLine} />
                <span className={css.dividerHandle}>
                  <IconSwapOutlineRegular size={13} />
                </span>
              </div>
            </div>
            {swipeOverlay}
          </div>

          <div className={css.swipeCaptionBar}>
            <div className={css.swipeCaptionLabels}>
              <span className={clsx(css.swipeCaptionChip, css.swipeCaptionChipLeft)}>
                {leftItem.badge !== undefined && (
                  <span className={css.floatingChipBadge}>{leftItem.badge}</span>
                )}
                <span className={css.floatingChipText}>{leftItem.label}</span>
              </span>
              <span className={clsx(css.swipeCaptionChip, css.swipeCaptionChipRight)}>
                {rightItem.badge !== undefined && (
                  <span className={css.floatingChipBadge}>{rightItem.badge}</span>
                )}
                <span className={css.floatingChipText}>{rightItem.label}</span>
              </span>
            </div>
            {onZoom !== undefined && !hideStageZoom && (
              <button
                type="button"
                className={css.zoomButton}
                aria-label={resolvedLabels.zoomAriaLabel}
                title={resolvedLabels.zoomAriaLabel}
                onClick={() => onZoom(swipeZoomTargetId)}
              >
                <UiIcon icon={MaximizeIcon} size={14} />
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  if (mode === "side") {
    const activeMobileId =
      mobileBrowseId !== undefined && itemById.has(mobileBrowseId)
        ? mobileBrowseId
        : activeSelectedId;
    const mobileActiveIndex = Math.max(
      0,
      activeMobileId !== undefined ? items.findIndex((item) => item.id === activeMobileId) : 0,
    );
    const gridStyle = { "--compare-cols": String(items.length) } as CSSProperties;
    const isInteractive = onSelect !== undefined;

    const browseMobileItem = (id: string): void => {
      setMobileBrowseId(id);
      if (isInteractive) handleSelect(id);
    };

    const stepMobileSide = (delta: -1 | 1): void => {
      const nextIndex = (mobileActiveIndex + delta + items.length) % items.length;
      const nextItem = items[nextIndex];
      if (nextItem !== undefined) browseMobileItem(nextItem.id);
    };

    return (
      <div className={clsx(css.root, className)} data-compare-mode="side">
        <div className={css.sideStage}>
          <div className={css.sideGrid} style={gridStyle}>
            {items.map((item, index) => {
              const isSelected = item.id === activeSelectedId;
              const isAdopted = Boolean(item.adopted);
              const showBadgeCheck = readonlyPreview ? isAdopted : isSelected;
              const isHovered = item.id === activeHoveredId;
              const isMobileActive = index === mobileActiveIndex;
              const hasSummary = Boolean(item.summary && item.summary.trim().length > 0);
              return (
                <div
                  key={item.id}
                  className={css.sideCell}
                  data-selected={isSelected ? "true" : undefined}
                  data-adopted={isAdopted ? "true" : undefined}
                  data-hovered={isHovered ? "true" : undefined}
                  data-interactive={isInteractive ? "true" : undefined}
                  data-mobile-active={isMobileActive ? "true" : "false"}
                  onMouseEnter={() => handleHoverChange(item.id)}
                  onMouseLeave={() => handleHoverChange(null)}
                  onClick={() => {
                    if (isInteractive) handleSelect(item.id);
                  }}
                >
                  <div className={css.sideMedia}>
                    <div className={css.mediaSlot}>{item.content}</div>
                    {onZoom !== undefined && (
                      <button
                        type="button"
                        className={clsx(css.zoomButton, css.sideCellZoom)}
                        aria-label={resolvedLabels.zoomAriaLabel}
                        title={resolvedLabels.zoomAriaLabel}
                        onClick={(event) => {
                          event.stopPropagation();
                          onZoom(item.id);
                        }}
                      >
                        <UiIcon icon={MaximizeIcon} size={13} />
                      </button>
                    )}
                  </div>

                  <button
                    type="button"
                    className={css.sideCaptionButton}
                    aria-pressed={isSelected}
                    disabled={!isInteractive}
                    onFocus={() => handleHoverChange(item.id)}
                    onBlur={() => handleHoverChange(null)}
                    onClick={(event) => {
                      event.stopPropagation();
                      if (isInteractive) handleSelect(item.id);
                    }}
                  >
                    <span className={css.sideCaptionHead}>
                      {item.badge !== undefined && (
                        <span
                          className={css.sideCellBadge}
                          data-selected={!readonlyPreview && isSelected ? "true" : undefined}
                          data-preview={
                            readonlyPreview && isSelected && !isAdopted ? "true" : undefined
                          }
                          data-adopted={isAdopted ? "true" : undefined}
                        >
                          <span className={css.sideBadgeLetter} aria-hidden={showBadgeCheck}>
                            {item.badge}
                          </span>
                          <span className={css.sideBadgeCheck} aria-hidden={!showBadgeCheck}>
                            <UiIcon icon={CheckIcon} size={12} strokeWidth={2.3} />
                          </span>
                        </span>
                      )}
                      <span className={css.sideCellTitleWrap}>
                        <span className={css.sideCellLabel}>{item.label}</span>
                        {isAdopted && item.adoptedLabel && (
                          <Tag tone="success" className={css.sideCellTag}>
                            {item.adoptedLabel}
                          </Tag>
                        )}
                        {item.recommended && item.recommendedLabel && (
                          <Tag tone="info" className={css.sideCellTag}>
                            {item.recommendedLabel}
                          </Tag>
                        )}
                        {item.role === "current" && item.currentLabel && (
                          <Tag tone="neutral" className={css.sideCellTag}>
                            {item.currentLabel}
                          </Tag>
                        )}
                      </span>
                    </span>
                    {hasSummary && <span className={css.sideCellSummary}>{item.summary}</span>}
                  </button>
                </div>
              );
            })}
          </div>

          {items.length > 1 && (
            <div className={css.sideMobileSwitcher}>
              <button
                type="button"
                className={css.sideMobileNavButton}
                aria-label={resolvedLabels.previousItemAriaLabel}
                onClick={() => stepMobileSide(-1)}
              >
                <IconChevronLeftOutlineRegular size={14} />
              </button>
              <div className={css.sideMobileDots}>
                {items.map((item, index) => {
                  const active = index === mobileActiveIndex;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      className={css.sideMobileDot}
                      data-active={active ? "true" : undefined}
                      aria-pressed={active}
                      aria-label={item.label}
                      onClick={() => browseMobileItem(item.id)}
                    >
                      {item.badge ?? String(index + 1)}
                    </button>
                  );
                })}
              </div>
              <button
                type="button"
                className={css.sideMobileNavButton}
                aria-label={resolvedLabels.nextItemAriaLabel}
                onClick={() => stepMobileSide(1)}
              >
                <IconChevronRightOutlineRegular size={14} />
              </button>
            </div>
          )}
        </div>
      </div>
    );
  }

  /* ---------- Flip + Blink Compare mode ---------- */

  const activeFlipItem = primaryFlipItem ?? items[0]!;
  const displayedItem = activeBlink && baselineItem !== undefined ? baselineItem : activeFlipItem;

  return (
    <div className={clsx(css.root, className)} data-compare-mode="flip">
      <div
        ref={flipStageRef}
        className={css.flipStage}
        tabIndex={0}
        onKeyDown={onFlipKeyDown}
        onKeyUp={onFlipKeyUp}
      >
        <div
          className={css.flipCanvas}
          onPointerDown={(event) => {
            if (
              flipStageRef.current !== null &&
              event.target instanceof Element &&
              event.target.closest("button, a, input, textarea, select, iframe") === null
            ) {
              focusWithoutRing(flipStageRef.current, { preventScroll: true });
            }
          }}
        >
          <div className={css.flipLayer} data-visible={activeBlink ? "false" : "true"}>
            <div className={css.mediaSlot}>{activeFlipItem.content}</div>
          </div>
          {canBlink && baselineItem !== undefined && (
            <div className={css.flipLayer} data-visible={activeBlink ? "true" : "false"}>
              <div className={css.mediaSlot}>{baselineItem.content}</div>
            </div>
          )}
        </div>

        <div className={css.flipTopBar}>
          <span
            className={clsx(css.floatingChip, css.flipStatusChip)}
            data-blinking={activeBlink ? "true" : undefined}
          >
            {activeBlink ? (
              <>
                <span className={css.floatingChipBadge}>{resolvedLabels.baselineTag}</span>
                <span className={css.floatingChipText}>{displayedItem.label}</span>
              </>
            ) : (
              <>
                {displayedItem.badge !== undefined && (
                  <span className={css.floatingChipBadge}>{displayedItem.badge}</span>
                )}
                <span className={css.floatingChipText}>{displayedItem.label}</span>
              </>
            )}
          </span>

          {onZoom !== undefined && !hideStageZoom && (
            <button
              type="button"
              className={css.zoomButton}
              aria-label={resolvedLabels.zoomAriaLabel}
              title={resolvedLabels.zoomAriaLabel}
              onClick={() => onZoom(displayedItem.id)}
            >
              <UiIcon icon={MaximizeIcon} size={14} />
            </button>
          )}
        </div>

        {canBlink && (
          <div className={css.flipBottomControls}>
            <button
              type="button"
              className={css.blinkButton}
              data-blink-trigger=""
              data-active={activeBlink ? "true" : undefined}
              aria-pressed={activeBlink}
              onPointerDown={startBlinkPointer}
              onPointerUp={stopBlinkPointer}
              onPointerCancel={stopBlinkPointer}
              onPointerLeave={stopBlinkPointer}
              onLostPointerCapture={stopBlinkPointer}
              onContextMenu={(event) => event.preventDefault()}
            >
              <IconSwapOutlineRegular size={13} />
              <span>{activeBlink ? resolvedLabels.blinkActive : resolvedLabels.blinkHold}</span>
              <span className={css.blinkKeyHint} aria-hidden="true">
                Space
              </span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
