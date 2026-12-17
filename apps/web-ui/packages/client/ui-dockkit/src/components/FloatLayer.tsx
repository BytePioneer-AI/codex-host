/**
 * The floating layer: one overlay panel per floating pane, bottom-to-top in the
 * model's z order. A floating pane hosts exactly one tab; its header is the
 * strip's row holding that tab's chip, never selectable or closable from the
 * chip, and the send-back and close controls. Pressing a panel's body raises it. Its grip
 * and corner report through their gesture instead: a press released in place is
 * a click and raises the panel; a drag records the move or resize, and that
 * operation raises the panel itself, so one gesture is one intent. Raising a
 * panel that is active and on top already changes nothing and reports nothing.
 *
 * The layer owns its own drag and resize gestures, so where it mounts is not
 * part of its contract: panels are positioned in viewport coordinates and read
 * only `state` and the outward contracts. An embedder may portal it anywhere,
 * and nothing here assumes the docked tree is an ancestor or even present.
 */
import { useCallback, useEffect, useState } from "react";
import type { PointerEvent as ReactPointerEvent, ReactNode } from "react";
import clsx from "clsx";
import {
  IconCloseOutlineRegular,
  IconPanelLeftOutlineRegular,
  Tooltip,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { DockIntents, DockLabels, TabRenderer } from "../contract/adapter.ts";
import type { FloatRect, LayoutState, PaneId, TabId, TabRecord } from "../contract/types.ts";
import { FLOAT_MIN_SIZE } from "../engine/constraints.ts";
import { clampFloatRect, movedRect, passedThreshold, resizedRect } from "../engine/geometry.ts";
import { floatRect, getPane, getTab, onlyTabId } from "../engine/tree.ts";
import { useGesture } from "./pointer.ts";
import { TabTitle } from "./TabTitle.tsx";
import css from "./dockkit.module.css";

/** The layout whose `floats` this layer draws. */
export interface FloatLayerProps {
  readonly state: LayoutState;
  readonly intents: DockIntents;
  readonly labels: DockLabels;
  readonly renderTab: TabRenderer;
  /** Whether a floating tab offers its close control; defaults to true. Called per tab on every render. */
  readonly canCloseTab?: (tabId: TabId) => boolean;
  /** The panel header's title content; omit to show the record's `title` text (see `DockSurfaceProps`). */
  readonly renderTabTitle?: TabRenderer;
}

/** A floating-panel gesture: what it moves and where it started. */
interface FloatDrag {
  readonly mode: "move" | "resize";
  readonly originX: number;
  readonly originY: number;
  readonly rect: FloatRect;
}

/** The rectangle a gesture has reached, bounded to the live viewport when measured. */
function draggedRect(
  drag: FloatDrag,
  x: number,
  y: number,
  viewport: FloatViewport | undefined,
): FloatRect {
  const dx = x - drag.originX;
  const dy = y - drag.originY;
  if (drag.mode === "move") {
    return clampToViewport(movedRect(drag.rect, dx, dy), viewport);
  }
  const resized = resizedRect(drag.rect, dx, dy, FLOAT_MIN_SIZE);
  if (viewport === undefined) return resized;
  return clampToViewport(
    {
      ...resized,
      width: Math.min(resized.width, Math.max(1, viewport.width - drag.rect.x)),
      height: Math.min(resized.height, Math.max(1, viewport.height - drag.rect.y)),
    },
    viewport,
  );
}

/** Whether two rectangles agree in every coordinate. */
function sameRect(a: FloatRect, b: FloatRect): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

/** Whether a floating pane is already where a raise would put it: focused and on top. */
function raised(state: LayoutState, paneId: PaneId): boolean {
  return state.activePaneId === paneId && state.floats.at(-1) === paneId;
}

/** Current viewport bounds and top chrome clearance for floating panels. */
export interface FloatViewport {
  readonly width: number;
  readonly height: number;
  readonly minTop: number;
}

/** Read live viewport size and host top-chrome clearance for floating panels. */
export function readFloatViewport(): FloatViewport | undefined {
  if (typeof window === "undefined") return undefined;
  const width = window.innerWidth;
  const height = window.innerHeight;
  if (!(width > 0) || !(height > 0)) return undefined;
  const root = typeof document === "undefined" ? null : document.documentElement;
  const windows = root?.hasAttribute("data-windows-titlebar") ?? false;
  // Desktop publishes the caption height in pixels on the root's inline style.
  const caption =
    windows && !root?.hasAttribute("data-fullscreen")
      ? Number.parseFloat(root?.style.getPropertyValue("--dsh-windows-titlebar-height") ?? "")
      : 0;
  const minTop = windows ? (Number.isFinite(caption) ? caption : 0) + 20 : 0;
  return { width, height, minTop };
}

/** Clamp a floating rectangle to `viewport` when measured. */
export function clampToViewport(rect: FloatRect, viewport: FloatViewport | undefined): FloatRect {
  return viewport === undefined ? rect : clampFloatRect(rect, viewport, viewport.minTop);
}

/** Track live viewport size only while floating panels are mounted. */
function useFloatViewport(active: boolean): FloatViewport | undefined {
  const [viewport, setViewport] = useState<FloatViewport | undefined>(() =>
    active ? readFloatViewport() : undefined,
  );
  useEffect(() => {
    if (!active || typeof window === "undefined") {
      setViewport(undefined);
      return undefined;
    }
    const sync = (): void => {
      const next = readFloatViewport();
      setViewport((current) =>
        current !== undefined &&
        next !== undefined &&
        current.width === next.width &&
        current.height === next.height &&
        current.minTop === next.minTop
          ? current
          : next,
      );
    };
    sync();
    window.addEventListener("resize", sync);
    return () => {
      window.removeEventListener("resize", sync);
    };
  }, [active]);
  return active ? (viewport ?? readFloatViewport()) : undefined;
}

/** Optional bridge letting a floating-panel move preview and commit docking onto a docked surface. */
export interface FloatDockBridge {
  /** Update the docked surface's drop preview for `(x, y)`; returns whether a dock target matched. */
  readonly preview: (x: number, y: number) => boolean;
  /** Commit docking `tabId` at `(x, y)` if a dock target matches; returns whether docking handled the release. */
  readonly commit: (tabId: TabId, x: number, y: number) => boolean;
  /** Clear any active dock preview (e.g. on cancel or gesture end). */
  readonly clear: () => void;
}

/**
 * Shared move/resize gestures; changing layout mode never owns the content DOM.
 * @param state - committed layout and float stacking order.
 * @param intents - gesture settlements.
 * @param dockDrop - optional docked-surface hit-tester for dragging floats back into dock panes.
 * @returns the current preview and focus/gesture callbacks.
 */
export function useFloatGestures(
  state: LayoutState,
  intents: DockIntents,
  dockDrop?: FloatDockBridge,
) {
  const [preview, setPreview] = useState<
    { paneId: PaneId; rect: FloatRect; docking: boolean } | undefined
  >(undefined);
  const viewport = useFloatViewport(state.floats.length > 0);
  const clamp = useCallback(
    (rect: FloatRect): FloatRect => clampToViewport(rect, viewport),
    [viewport],
  );
  const begin = useGesture(() => {
    setPreview(undefined);
    dockDrop?.clear();
  });

  /** Focus and raise a panel from a press or click on it, unless it is raised already. */
  const raise = (paneId: PaneId): void => {
    if (raised(state, paneId)) return;
    intents.focusPane(paneId);
  };

  /** Start a move or resize from a press on the panel's grip or corner; a release that moved nothing is a click. */
  const drag = (
    mode: "move" | "resize",
    paneId: PaneId,
    event: ReactPointerEvent<HTMLElement>,
  ): void => {
    // The press stops here: the panel's own press-to-focus would record a focus
    // entry before the drag's, and the release below decides which one it is.
    event.stopPropagation();
    event.preventDefault();
    const liveViewport = readFloatViewport();
    const pane = getPane(state, paneId);
    const saved = floatRect(pane);
    const tabId = onlyTabId(pane);
    const rect = clampToViewport(saved, liveViewport);
    const start: FloatDrag = { mode, originX: event.clientX, originY: event.clientY, rect };
    const canDockOnMove = mode === "move" && state.expanded && dockDrop !== undefined;
    let dragging = false;
    begin(event.currentTarget, event.pointerId, {
      move: (moved) => {
        if (!dragging) {
          if (!passedThreshold(start.originX, start.originY, moved.clientX, moved.clientY)) return;
          dragging = true;
        }
        const docking = canDockOnMove && dockDrop.preview(moved.clientX, moved.clientY);
        setPreview({
          paneId,
          rect: draggedRect(start, moved.clientX, moved.clientY, liveViewport),
          docking,
        });
      },
      up: (released) => {
        const dragged =
          dragging ||
          passedThreshold(start.originX, start.originY, released.clientX, released.clientY);
        if (!dragged) {
          raise(paneId);
          return;
        }
        if (canDockOnMove && dockDrop.commit(tabId, released.clientX, released.clientY)) return;
        const next = draggedRect(start, released.clientX, released.clientY, liveViewport);
        if (sameRect(next, saved)) raise(paneId);
        else if (mode === "move" && next.width === saved.width && next.height === saved.height)
          intents.moveFloat(paneId, next.x, next.y);
        else intents.resizeFloat(paneId, next);
      },
    });
  };

  return { preview, raise, drag, clamp };
}

/**
 * Header-only controls, usable above either retained or visibility-mounted bodies.
 * @param props - owning pane/tab, localized labels and gesture callbacks.
 * @returns the float header without a content container.
 */
export function FloatHeader({
  paneId,
  tab,
  labels,
  intents,
  renderTabTitle,
  canCloseTab,
  drag,
}: {
  readonly paneId: PaneId;
  readonly tab: TabRecord;
  readonly labels: DockLabels;
  readonly intents: DockIntents;
  readonly renderTabTitle: TabRenderer | undefined;
  readonly canCloseTab: ((id: TabId) => boolean) | undefined;
  readonly drag: ReturnType<typeof useFloatGestures>["drag"];
}): ReactNode {
  return (
    <header
      className={clsx(css.tabStrip, css.floatHeader)}
      data-dockkit-float-grip={paneId}
      onPointerDown={(event) => {
        drag("move", paneId, event);
      }}
    >
      <div className={clsx(css.tab, css.floatTitle)} data-dockkit-float-title>
        <TabTitle>{renderTabTitle?.(tab) ?? tab.title}</TabTitle>
      </div>
      <div className={css.stripFill} />
      <Tooltip label={labels.dockFloat} side="bottom" delayMs={500}>
        <button
          type="button"
          className={css.iconButton}
          aria-label={labels.dockFloat}
          data-dockkit-float-dock={paneId}
          onPointerDown={(event) => {
            event.stopPropagation();
          }}
          onClick={() => {
            intents.unfloatPane(paneId);
          }}
        >
          <IconPanelLeftOutlineRegular className={css.dockGlyph} />
        </button>
      </Tooltip>
      {(canCloseTab?.(tab.id) ?? true) && (
        <Tooltip
          label={labels.closeTab}
          shortcutKeys={labels.closeTabKeys}
          side="bottom"
          delayMs={500}
        >
          <button
            type="button"
            className={css.iconButton}
            aria-label={labels.closeTab}
            data-dockkit-float-close={paneId}
            onPointerDown={(event) => {
              event.stopPropagation();
            }}
            onClick={() => {
              intents.closeTab(tab.id);
            }}
          >
            <IconCloseOutlineRegular />
          </button>
        </Tooltip>
      )}
    </header>
  );
}

/** Every floating panel, in z order. */
export function FloatLayer({
  state,
  intents,
  labels,
  renderTab,
  renderTabTitle,
  canCloseTab,
}: FloatLayerProps): ReactNode {
  const { preview, raise, drag, clamp } = useFloatGestures(state, intents);

  return (
    <>
      {state.floats.map((paneId, depth) => {
        const pane = getPane(state, paneId);
        const tab = getTab(state, onlyTabId(pane));
        // A panel mid-gesture draws where the pointer has taken it and on top,
        // as the operation its release records will leave it.
        const lifted = preview?.paneId === paneId ? preview.rect : undefined;
        const live = clamp(lifted ?? floatRect(pane));
        return (
          <div
            key={paneId}
            className={css.float}
            data-dockkit-float={paneId}
            tabIndex={-1}
            data-dockkit-float-active={state.activePaneId === paneId || undefined}
            style={{
              left: live.x,
              top: `max(var(--dsh-dockkit-float-top, 0px), ${live.y}px)`,
              width: live.width,
              height: live.height,
              zIndex: lifted === undefined ? depth + 1 : state.floats.length + 1,
            }}
            onPointerDown={() => {
              raise(paneId);
            }}
          >
            <FloatHeader {...{ paneId, tab, labels, intents, renderTabTitle, canCloseTab, drag }} />
            <div className={css.floatBody}>{renderTab(tab)}</div>
            <div
              className={css.floatResize}
              data-dockkit-float-resize={paneId}
              onPointerDown={(event) => {
                drag("resize", paneId, event);
              }}
            />
          </div>
        );
      })}
    </>
  );
}
