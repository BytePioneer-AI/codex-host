/** Shared 60fps visual compare stage (Side-by-Side & Swipe Curtain) for Web and Diagram artifacts. */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import clsx from "clsx";
import { ArrowHorizontalIcon, LayoutTwoColumnIcon } from "@hugeicons/core-free-icons";
import { SlidingTabs, UiIcon, type SlidingTabOption } from "@deepseek-ai/dsh-client-ui-primitives";
import type { ArtifactsTranslate } from "../locales.ts";
import css from "./ArtifactVisualCompareStage.module.css";

export type VisualCompareLayout = "side" | "swipe";

export interface ArtifactVisualCompareStageProps {
  readonly fromLabel: string;
  readonly toLabel: string;
  readonly fromContent: ReactNode;
  readonly toContent: ReactNode;
  readonly surfaceVariant?: "web" | "diagram" | undefined;
  readonly initialRatio?: number | undefined;
  readonly extraDockSlot?: ReactNode | undefined;
  readonly onStageSizeChange?:
    | ((metrics: {
        readonly width: number;
        readonly height: number;
        readonly layout: VisualCompareLayout;
      }) => void)
    | undefined;
  readonly t: ArtifactsTranslate;
}

const SIDE_BY_SIDE_MIN_WIDTH = 720;

function clampRatio(value: number): number {
  if (!Number.isFinite(value)) return 50;
  return Math.max(2, Math.min(98, value));
}

export function ArtifactVisualCompareStage({
  fromLabel,
  toLabel,
  fromContent,
  toContent,
  surfaceVariant = "web",
  initialRatio = 50,
  extraDockSlot,
  onStageSizeChange,
  t,
}: ArtifactVisualCompareStageProps): ReactNode {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const swipeStageRef = useRef<HTMLDivElement | null>(null);
  const sliderRef = useRef<HTMLDivElement | null>(null);
  const userChoseLayoutRef = useRef(false);
  const stageSizeRef = useRef({ width: 0, height: 0 });
  const dragRectRef = useRef<{ readonly left: number; readonly width: number } | null>(null);
  const liveRatioRef = useRef<number>(clampRatio(initialRatio));
  const rafIdRef = useRef<number | null>(null);
  const onStageSizeChangeRef = useRef(onStageSizeChange);
  onStageSizeChangeRef.current = onStageSizeChange;

  const [measured, setMeasured] = useState(false);
  const [layout, setLayout] = useState<VisualCompareLayout>("side");
  const layoutRef = useRef<VisualCompareLayout>(layout);
  layoutRef.current = layout;

  const [ratio, setRatio] = useState<number>(() => clampRatio(initialRatio));
  const [dragging, setDragging] = useState(false);

  const applySplitDom = useCallback((nextPct: number) => {
    liveRatioRef.current = nextPct;
    const stage = swipeStageRef.current;
    if (stage !== null) {
      stage.style.setProperty("--compare-split", `${nextPct}%`);
    }
    const slider = sliderRef.current;
    if (slider !== null) {
      slider.setAttribute("aria-valuenow", String(Math.round(nextPct)));
    }
    const root = rootRef.current;
    if (root !== null) {
      root.setAttribute("data-compare-ratio", String(Math.round(nextPct)));
    }
  }, []);

  // Measure synchronously before paint so wide/narrow views never flash the wrong layout.
  useLayoutEffect(() => {
    const el = rootRef.current;
    if (el === null) return;
    const syncSize = () => {
      const width = el.clientWidth;
      const height = el.clientHeight;
      if (width <= 0 || height <= 0) return;
      stageSizeRef.current = { width, height };
      const resolvedLayout: VisualCompareLayout = userChoseLayoutRef.current
        ? layoutRef.current
        : width >= SIDE_BY_SIDE_MIN_WIDTH
          ? "side"
          : "swipe";
      if (!userChoseLayoutRef.current && resolvedLayout !== layoutRef.current) {
        layoutRef.current = resolvedLayout;
        setLayout(resolvedLayout);
      }
      setMeasured(true);
      onStageSizeChangeRef.current?.({ width, height, layout: resolvedLayout });
    };
    syncSize();
    if (typeof ResizeObserver === "undefined") {
      setMeasured(true);
      return;
    }
    const observer = new ResizeObserver(syncSize);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(
    () => () => {
      if (rafIdRef.current !== null) cancelAnimationFrame(rafIdRef.current);
    },
    [],
  );

  const handleLayoutChange = useCallback((next: VisualCompareLayout) => {
    userChoseLayoutRef.current = true;
    layoutRef.current = next;
    setLayout(next);
    if (stageSizeRef.current.width > 0) {
      onStageSizeChangeRef.current?.({
        width: stageSizeRef.current.width,
        height: stageSizeRef.current.height,
        layout: next,
      });
    }
  }, []);

  const scheduleRatioUpdate = useCallback(
    (clientX: number) => {
      const rect = dragRectRef.current;
      if (rect === null || rect.width <= 0) return;
      const next = clampRatio(((clientX - rect.left) / rect.width) * 100);
      liveRatioRef.current = next;
      if (rafIdRef.current !== null) return;
      rafIdRef.current = requestAnimationFrame(() => {
        rafIdRef.current = null;
        applySplitDom(liveRatioRef.current);
      });
    },
    [applySplitDom],
  );

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0 && event.pointerType === "mouse") return;
      const stage = swipeStageRef.current;
      if (stage === null) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      const rect = stage.getBoundingClientRect();
      dragRectRef.current = { left: rect.left, width: rect.width };
      setDragging(true);
      scheduleRatioUpdate(event.clientX);
    },
    [scheduleRatioUpdate],
  );

  const handlePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (dragRectRef.current === null) return;
      scheduleRatioUpdate(event.clientX);
    },
    [scheduleRatioUpdate],
  );

  const finishDrag = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      dragRectRef.current = null;
      applySplitDom(liveRatioRef.current);
      setRatio(liveRatioRef.current);
      setDragging(false);
    },
    [applySplitDom],
  );

  const commitRatio = useCallback(
    (next: number) => {
      const clamped = clampRatio(next);
      applySplitDom(clamped);
      setRatio(clamped);
    },
    [applySplitDom],
  );

  const handleSliderKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      const step = event.shiftKey ? 10 : 2;
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        commitRatio(liveRatioRef.current - step);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        commitRatio(liveRatioRef.current + step);
      } else if (event.key === "Home") {
        event.preventDefault();
        commitRatio(5);
      } else if (event.key === "End") {
        event.preventDefault();
        commitRatio(95);
      }
    },
    [commitRatio],
  );

  const layoutOptions = useMemo<readonly SlidingTabOption<VisualCompareLayout>[]>(
    () => [
      {
        value: "side",
        label: t("compare.modeSide"),
        icon: <UiIcon icon={LayoutTwoColumnIcon} size={13} />,
      },
      {
        value: "swipe",
        label: t("compare.modeSwipe"),
        icon: <UiIcon icon={ArrowHorizontalIcon} size={13} />,
      },
    ],
    [t],
  );

  const roundedRatio = Math.round(ratio);
  const swipeStyle = { "--compare-split": `${ratio}%` } as CSSProperties;

  return (
    <div
      ref={rootRef}
      className={clsx(
        css.root,
        surfaceVariant === "diagram" ? css.surfaceDiagram : css.surfaceWeb,
        !measured && css.rootPending,
      )}
      data-artifact-visual-compare=""
      data-compare-layout={layout}
      data-compare-ratio={roundedRatio}
    >
      {layout === "side" ? (
        <div className={css.sideGrid} data-compare-side-grid="">
          <div className={css.sidePane} data-compare-pane="from">
            <span className={css.versionChip} aria-hidden="true">
              {fromLabel}
            </span>
            <div className={css.paneContent}>{fromContent}</div>
          </div>
          <div className={css.sidePane} data-compare-pane="to">
            <span className={clsx(css.versionChip, css.versionChipTarget)} aria-hidden="true">
              <span className={css.targetDot} />
              <span>{toLabel}</span>
            </span>
            <div className={css.paneContent}>{toContent}</div>
          </div>
        </div>
      ) : (
        <div
          ref={swipeStageRef}
          className={clsx(css.swipeStage, dragging && css.swipeDragging)}
          style={swipeStyle}
          data-compare-swipe-stage=""
        >
          <div className={css.swipeLayer} data-compare-layer="to">
            {toContent}
          </div>
          <div className={clsx(css.swipeLayer, css.swipeFromLayer)} data-compare-layer="from">
            {fromContent}
          </div>

          {dragging && <div className={css.dragShield} aria-hidden="true" />}

          <span className={clsx(css.versionChip, css.chipLeft)} aria-hidden="true">
            {fromLabel}
          </span>
          <span
            className={clsx(css.versionChip, css.versionChipTarget, css.chipRight)}
            aria-hidden="true"
          >
            <span className={css.targetDot} />
            <span>{toLabel}</span>
          </span>

          <div
            ref={sliderRef}
            className={css.dividerRail}
            role="slider"
            tabIndex={0}
            aria-label={t("compare.sliderAria")}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={roundedRatio}
            data-compare-slider=""
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={finishDrag}
            onPointerCancel={finishDrag}
            onKeyDown={handleSliderKeyDown}
            onDoubleClick={() => commitRatio(50)}
          >
            <span className={css.dividerLine} aria-hidden="true" />
            <span className={css.dividerHandle} aria-hidden="true">
              <UiIcon icon={ArrowHorizontalIcon} size={14} />
            </span>
          </div>
        </div>
      )}

      <div className={css.dock} data-artifact-compare-dock="">
        <SlidingTabs
          variant="tray"
          size="sm"
          aria-label={t("compare.layoutAria")}
          value={layout}
          options={layoutOptions}
          onChange={handleLayoutChange}
        />
        {extraDockSlot !== undefined && (
          <>
            <span className={css.dockDivider} aria-hidden="true" />
            {extraDockSlot}
          </>
        )}
      </div>
    </div>
  );
}
