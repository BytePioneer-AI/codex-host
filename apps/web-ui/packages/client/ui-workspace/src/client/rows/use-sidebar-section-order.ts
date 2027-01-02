import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { TouchDropSlot } from "./use-touch-workspace-drag.ts";
import {
  activeSidebarSectionDrag,
  mergeSidebarSectionOrder,
  moveSidebarSection,
  pruneSidebarSectionOrder,
  sidebarSectionDropHalf,
  type SidebarSectionDrop,
} from "./section-order.ts";

interface SidebarSectionOrderState {
  readonly source: string;
  readonly over: SidebarSectionDrop | null;
}

/** Pointer and drop-face shared by every orderable top-level sidebar block. */
export interface SidebarSectionOrderController {
  readonly enabled: boolean;
  readonly order: readonly string[];
  readonly draggingKey: string | null;
  readonly over: SidebarSectionDrop | null;
  readonly beginMouseDrag: (key: string) => void;
  readonly hover: (key: string, half: "before" | "after") => void;
  readonly clearHover: (key: string) => void;
  readonly drop: (key: string, half: "before" | "after") => void;
  readonly cancelDrag: (key: string) => void;
  readonly beginTouchDrag: (key: string) => void;
  readonly moveTouchDrag: (key: string, clientX: number, clientY: number) => TouchDropSlot | null;
  readonly finishTouchDrag: (key: string, clientX: number, clientY: number) => void;
}

function resolveTouchTarget(
  sourceKey: string,
  clientX: number,
  clientY: number,
): SidebarSectionDrop | null {
  if (typeof document === "undefined" || typeof document.elementsFromPoint !== "function")
    return null;
  for (const element of document.elementsFromPoint(clientX, clientY)) {
    const block = element.closest<HTMLElement>("[data-sidebar-order-block]");
    const key = block?.dataset.sidebarOrderBlock;
    if (block === null || key === undefined || key === sourceKey) continue;
    const rect = block.getBoundingClientRect();
    if (rect.height <= 0) continue;
    return { key, half: sidebarSectionDropHalf(rect, clientY) };
  }
  return null;
}

/**
 * Persist and drag the browser-local order of the sidebar's top-level blocks.
 * Mouse drops arrive through native dragover/drop; touch uses the shared
 * long-press helper so a short move still scrolls the sidebar.
 */
export function useSidebarSectionOrder({
  persistedOrder,
  keys,
  setOrder,
  enabled,
  ready,
  canPruneNativeSections = false,
}: {
  readonly persistedOrder: readonly string[] | undefined;
  readonly keys: readonly string[];
  readonly setOrder: (order: readonly string[]) => void;
  readonly enabled: boolean;
  readonly ready: boolean;
  /**
   * Whether the Host confirmed the custom-section catalog. Until then an empty
   * `keys` list must not erase saved `native-section:*` positions.
   */
  readonly canPruneNativeSections?: boolean;
}): SidebarSectionOrderController {
  const order = useMemo(
    () =>
      mergeSidebarSectionOrder(persistedOrder, keys, {
        keepNativeSections: !canPruneNativeSections,
      }),
    [canPruneNativeSections, keys, persistedOrder],
  );
  const [state, setState] = useState<SidebarSectionOrderState | null>(null);
  const stateRef = useRef<SidebarSectionOrderState | null>(null);

  const update = useCallback((next: SidebarSectionOrderState | null): void => {
    stateRef.current = next;
    setState(next);
  }, []);

  useEffect(() => {
    if (!ready || persistedOrder === undefined) return;
    const pruned = pruneSidebarSectionOrder(persistedOrder, keys, {
      keepNativeSections: !canPruneNativeSections,
    });
    if (pruned !== null) setOrder(pruned);
  }, [canPruneNativeSections, keys, persistedOrder, ready, setOrder]);

  const active = activeSidebarSectionDrag(state, keys, enabled);
  useLayoutEffect(() => {
    const current = stateRef.current;
    if (current !== null && activeSidebarSectionDrag(current, keys, enabled) === null) update(null);
  }, [enabled, keys, update]);

  const begin = useCallback(
    (key: string): void => {
      if (!enabled) return;
      update({ source: key, over: null });
    },
    [enabled, update],
  );

  const hover = useCallback(
    (key: string, half: "before" | "after"): void => {
      const current = stateRef.current;
      if (current === null || current.source === key) return;
      if (current.over?.key === key && current.over.half === half) return;
      update({ source: current.source, over: { key, half } });
    },
    [update],
  );

  const clearHover = useCallback(
    (key: string): void => {
      const current = stateRef.current;
      if (current === null || current.over?.key !== key) return;
      update({ source: current.source, over: null });
    },
    [update],
  );

  const commit = useCallback(
    (source: string, target: string, half: "before" | "after"): void => {
      const next = moveSidebarSection(order, source, target, half, keys);
      update(null);
      if (next !== null) setOrder(next);
    },
    [keys, order, setOrder, update],
  );

  const drop = useCallback(
    (key: string, half: "before" | "after"): void => {
      const current = stateRef.current;
      if (current === null || current.source === key) return;
      commit(current.source, key, half);
    },
    [commit],
  );

  const cancelDrag = useCallback(
    (key: string): void => {
      if (stateRef.current?.source === key) update(null);
    },
    [update],
  );

  const moveTouchDrag = useCallback(
    (key: string, clientX: number, clientY: number): TouchDropSlot | null => {
      const current = stateRef.current;
      if (current === null || current.source !== key) return null;
      const target = resolveTouchTarget(key, clientX, clientY);
      if (target === null) {
        if (current.over !== null) update({ source: key, over: null });
        return null;
      }
      if (current.over?.key !== target.key || current.over.half !== target.half)
        update({ source: key, over: target });
      return { id: target.key, half: target.half };
    },
    [update],
  );

  return useMemo(
    () => ({
      enabled,
      order,
      draggingKey: active?.source ?? null,
      over: active?.over ?? null,
      beginMouseDrag: begin,
      hover,
      clearHover,
      drop,
      cancelDrag,
      beginTouchDrag: begin,
      moveTouchDrag,
      finishTouchDrag: (key, clientX, clientY) => {
        if (stateRef.current?.source !== key) return;
        const target = resolveTouchTarget(key, clientX, clientY);
        if (target === null) {
          update(null);
          return;
        }
        commit(key, target.key, target.half);
      },
    }),
    [
      active,
      begin,
      cancelDrag,
      clearHover,
      commit,
      drop,
      enabled,
      hover,
      moveTouchDrag,
      order,
      update,
    ],
  );
}
