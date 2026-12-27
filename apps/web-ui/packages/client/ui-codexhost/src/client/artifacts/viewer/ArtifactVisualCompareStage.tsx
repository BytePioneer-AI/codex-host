/** Shared visual compare stage (Side-by-Side & Swipe Curtain) for Web and Diagram artifacts. */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import clsx from "clsx";
import { ArrowHorizontalIcon, LayoutTwoColumnIcon } from "@hugeicons/core-free-icons";
import {
  SegmentedControl,
  UiIcon,
  type SegmentedControlOption,
} from "@deepseek-ai/dsh-client-ui-primitives";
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
  const userChoseLayoutRef = useRef(false);
  const onStageSizeChangeRef = useRef(onStageSizeChange);
  onStageSizeChangeRef.current = onStageSizeChange;

  const [layout, setLayout] = useState<VisualCompareLayout>("swipe");
  const [ratio, setRatio] = useState<number>(() => clampRatio(initialRatio));
  const [dragging, setDragging] = useState(false);

  const stageSizeRef = useRef({ width: 720, height: 520 });

  useEffect(() => {
    const el = rootRef.current;
    if (el === null || typeof ResizeObserver === "undefined") return;
    const syncSize = () => {
      const width = el.clientWidth;
      const height = el.clientHeight;
      if (width <= 0 || height <= 0) return;
      stageSizeRef.current = { width, height };
      const nextAutoLayout: VisualCompareLayout =
        width >= SIDE_BY_SIDE_MIN_WIDTH ? "side" : "swipe";
      if (!userChoseLayoutRef.current) {
        setLayout(nextAutoLayout);
        onStageSizeChangeRef.current?.({ width, height, layout: nextAutoLayout });
      } else {
        onStageSizeChangeRef.current?.({ width, height, layout });
      }
    };
    syncSize();
    const observer = new ResizeObserver(syncSize);
    observer.observe(el);
    return () => observer.disconnect();
  }, [layout]);

  const handleLayoutChange = useCallback((next: VisualCompareLayout) => {
    userChoseLayoutRef.current = true;
    setLayout(next);
    onStageSizeChangeRef.current?.({
      width: stageSizeRef.current.width,
      height: stageSizeRef.current.height,
      layout: next,
    });
  }, []);

  const updateRatioFromClientX = useCallback((clientX: number) => {
    const stage = swipeStageRef.current;
    if (stage === null) return;
    const rect = stage.getBoundingClientRect();
    if (rect.width <= 0) return;
    const next = ((clientX - rect.left) / rect.width) * 100;
    setRatio(clampRatio(next));
  }, []);

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0 && event.pointerType === "mouse") return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      setDragging(true);
      updateRatioFromClientX(event.clientX);
    },
    [updateRatioFromClientX],
  );

  const handlePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!dragging) return;
      updateRatioFromClientX(event.clientX);
    },
    [dragging, updateRatioFromClientX],
  );

  const handlePointerUpOrCancel = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    setDragging(false);
  }, []);

  const handleSliderKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 10 : 2;
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      setRatio((prev) => clampRatio(prev - step));
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      setRatio((prev) => clampRatio(prev + step));
    } else if (event.key === "Home") {
      event.preventDefault();
      setRatio(5);
    } else if (event.key === "End") {
      event.preventDefault();
      setRatio(95);
    }
  }, []);

  const layoutOptions = useMemo<readonly SegmentedControlOption<VisualCompareLayout>[]>(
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

  return (
    <div
      ref={rootRef}
      className={clsx(css.root, surfaceVariant === "diagram" ? css.surfaceDiagram : css.surfaceWeb)}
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
          data-compare-swipe-stage=""
        >
          <div className={css.swipeLayer} data-compare-layer="to">
            {toContent}
          </div>
          <div
            className={css.swipeLayer}
            data-compare-layer="from"
            style={{ clipPath: `inset(0 ${100 - ratio}% 0 0)` }}
          >
            {fromContent}
          </div>

          {dragging && <div className={css.dragShield} aria-hidden="true" />}

          {ratio >= 8 && (
            <span className={clsx(css.versionChip, css.chipLeft)} aria-hidden="true">
              {fromLabel}
            </span>
          )}
          {ratio <= 92 && (
            <span
              className={clsx(css.versionChip, css.versionChipTarget, css.chipRight)}
              aria-hidden="true"
            >
              <span className={css.targetDot} />
              <span>{toLabel}</span>
            </span>
          )}

          <div
            className={css.dividerRail}
            role="slider"
            tabIndex={0}
            aria-label={t("compare.sliderAria")}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={roundedRatio}
            data-compare-slider=""
            style={{ left: `${ratio}%` }}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUpOrCancel}
            onPointerCancel={handlePointerUpOrCancel}
            onKeyDown={handleSliderKeyDown}
            onDoubleClick={() => setRatio(50)}
          >
            <span className={css.dividerLine} aria-hidden="true" />
            <span className={css.dividerHandle} aria-hidden="true">
              <UiIcon icon={ArrowHorizontalIcon} size={14} />
            </span>
          </div>
        </div>
      )}

      <div className={css.dock} data-artifact-compare-dock="">
        <SegmentedControl
          id="artifact-visual-compare-layout"
          label={t("compare.layoutAria")}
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
