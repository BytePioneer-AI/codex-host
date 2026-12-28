/** Capped process-group scrolling over native CSS `column-reverse` bottom pinning. */
import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useState,
  type DOMAttributes,
  type RefObject,
} from "react";
import {
  normalizedScrollMetrics,
  writeLogicalScrollTop,
  type NormalizedScrollMetrics,
} from "./scroll-metrics.ts";

export interface ScrollEdges {
  readonly canScrollUp: boolean;
  readonly canScrollDown: boolean;
}

const AT_REST: ScrollEdges = { canScrollUp: false, canScrollDown: false };
const EDGE_THRESHOLD_PX = 1;
const PIN_BOTTOM_THRESHOLD_PX = 1;

/**
 * Pure controller for a single capped process-group body (`column-reverse` native tail pin).
 *
 * - Keeps bottom-pinning 100% native CSS (zero JS smooth-scroll chasing on live growth).
 * - Preserves one-shot manual-open positioning: running groups open at logical bottom
 *   (`scrollTop = 0`), closed history groups open at logical top (`scrollTop = -floor`).
 * - When the user has scrolled away from the bottom to read older steps inside a
 *   `column-reverse` container and new steps append at the bottom, compensates the
 *   negative `scrollTop` so the older steps stay anchored in place.
 * - Computes edge fade flags (`canScrollUp` / `canScrollDown`) from normalized logical metrics.
 */
export class ProcessScrollController {
  private initialPosition: "top" | "bottom" | null = null;
  private pinnedToBottom = true;
  private lastLogicalTop: number | null = null;
  private lastRawTop: number | null = null;
  private lastFloor: number | null = null;
  private skipNextDriftCompensation = false;

  initialize(position: "top" | "bottom"): void {
    this.initialPosition = position;
    this.pinnedToBottom = position === "bottom";
    this.lastLogicalTop = null;
    this.lastRawTop = null;
    this.lastFloor = null;
    this.skipNextDriftCompensation = false;
  }

  /** Skip the next resize anti-drift adjustment so head-prepended nodes stay natively anchored in `column-reverse`. */
  preserveAnchorOnNextResize(): void {
    this.skipNextDriftCompensation = true;
  }

  reset(): void {
    this.initialPosition = null;
    this.pinnedToBottom = true;
    this.lastLogicalTop = null;
    this.lastRawTop = null;
    this.lastFloor = null;
    this.skipNextDriftCompensation = false;
  }

  sync(body: HTMLElement | null, cause: "resize" | "scroll"): ScrollEdges {
    if (body === null || body.closest?.("[hidden], [data-group-expanded-mode]") != null) {
      this.reset();
      return AT_REST;
    }

    let metrics: NormalizedScrollMetrics = normalizedScrollMetrics(body);

    if (cause === "scroll") {
      this.initialPosition = null;
      this.skipNextDriftCompensation = false;
      this.pinnedToBottom = metrics.distanceFromBottom <= PIN_BOTTOM_THRESHOLD_PX;
      this.recordMetrics(metrics);
      return this.edgesFrom(metrics);
    }

    // cause === "resize"
    const initial = this.initialPosition;
    if (initial !== null) {
      if (initial === "bottom") {
        metrics = writeLogicalScrollTop(body, metrics.floor, metrics);
        this.pinnedToBottom = true;
        this.initialPosition = null;
      } else if (metrics.floor > 0) {
        metrics = writeLogicalScrollTop(body, 0, metrics);
        this.pinnedToBottom = false;
        this.initialPosition = null;
      } else {
        this.pinnedToBottom = false;
      }
      this.recordMetrics(metrics);
      return this.edgesFrom(metrics);
    }

    if (this.skipNextDriftCompensation) {
      if (this.lastFloor === null || metrics.floor > this.lastFloor + 0.5) {
        this.skipNextDriftCompensation = false;
      }
      this.recordMetrics(metrics);
      return this.edgesFrom(metrics);
    }

    // Off-bottom reading anti-drift for `column-reverse`:
    // In `column-reverse`, `rawTop` stays anchored relative to the bottom edge. When new
    // steps append at the bottom while the reader is viewing older steps above (`!pinnedToBottom`),
    // `floor` grows while `rawTop` stays unchanged, which shifts `logicalTop = floor + rawTop`
    // downward and pushes the read text upward out of view. Compensate only when `rawTop` did
    // not move by itself (so native overflow-anchor or user scrolls are never overwritten).
    if (
      metrics.reversed &&
      !this.pinnedToBottom &&
      this.lastLogicalTop !== null &&
      this.lastRawTop !== null &&
      this.lastFloor !== null &&
      metrics.floor > this.lastFloor + 0.5 &&
      Math.abs(metrics.rawTop - this.lastRawTop) <= 1 &&
      Math.abs(metrics.top - this.lastLogicalTop) > 0.5
    ) {
      metrics = writeLogicalScrollTop(body, this.lastLogicalTop, metrics);
    }

    this.recordMetrics(metrics);
    return this.edgesFrom(metrics);
  }

  private recordMetrics(metrics: NormalizedScrollMetrics): void {
    this.lastLogicalTop = metrics.top;
    this.lastRawTop = metrics.rawTop;
    this.lastFloor = metrics.floor;
  }

  private edgesFrom(metrics: NormalizedScrollMetrics): ScrollEdges {
    return {
      canScrollUp: metrics.distanceFromTop > EDGE_THRESHOLD_PX,
      canScrollDown: metrics.distanceFromBottom > EDGE_THRESHOLD_PX,
    };
  }
}

/**
 * Observe one group's body and content without JS follow-chasing against native CSS pinning.
 * @param bodyRef - capped scrolling body (`column-reverse` when grouped and open).
 * @param contentRef - uncapped inner content whose size reports growth.
 * @param open - local disclosure state.
 * @param grouped - whether the display mode retains the group's height cap.
 * @returns edge fades, minimal DOM event bindings, and one-shot positioning for manual opening.
 */
export function useProcessScroll(
  bodyRef: RefObject<HTMLDivElement | null>,
  contentRef: RefObject<HTMLDivElement | null>,
  open: boolean,
  grouped: boolean,
): {
  edges: ScrollEdges;
  events: Pick<DOMAttributes<HTMLDivElement>, "onScroll">;
  initialize: (position: "top" | "bottom") => void;
  preserveAnchorOnNextResize: () => void;
} {
  const [controller] = useState(() => new ProcessScrollController());
  const [edges, setEdges] = useState<ScrollEdges>(AT_REST);

  const initialize = useCallback(
    (position: "top" | "bottom") => {
      controller.initialize(position);
    },
    [controller],
  );

  const preserveAnchorOnNextResize = useCallback(() => {
    controller.preserveAnchorOnNextResize();
  }, [controller]);

  const sync = useCallback(
    (cause: "resize" | "scroll") => {
      const next = controller.sync(bodyRef.current, cause);
      setEdges((previous) =>
        previous.canScrollUp === next.canScrollUp && previous.canScrollDown === next.canScrollDown
          ? previous
          : next,
      );
    },
    [bodyRef, controller],
  );

  const events = useMemo(
    () => ({
      onScroll: () => {
        sync("scroll");
      },
    }),
    [sync],
  );

  useLayoutEffect(() => {
    if (!grouped || !open) {
      controller.reset();
      setEdges(AT_REST);
      return;
    }
    sync("resize");
  }, [controller, grouped, open, sync]);

  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (body === null || !open || !grouped || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      sync("resize");
    });
    observer.observe(body);
    if (contentRef.current !== null) observer.observe(contentRef.current);
    return () => {
      observer.disconnect();
    };
  }, [bodyRef, contentRef, grouped, open, sync]);

  return { edges, events, initialize, preserveAnchorOnNextResize };
}
