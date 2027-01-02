import { useEffect, useRef, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { WorkspaceId } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { RowDragProps } from "./Rows.tsx";
import type { useSectionDrag } from "./use-section-drag.ts";
import { useTouchSessionReorder } from "./use-touch-session-reorder.ts";

export interface StableRowDragState {
  accountKey: string;
  sessionId: SessionId;
  pinned: boolean;
  over: { id: SessionId; half: "before" | "after" } | null;
}

export interface StableRowDragMeta {
  readonly accountKey: string;
  readonly sessionId: SessionId;
  readonly pinned: boolean;
  readonly blank: boolean;
  readonly canLocalReorder: boolean;
  readonly canSectionDragRow: boolean;
  readonly canProjectDragRow: boolean;
}

interface StableRowDragHandlers {
  readonly start: () => void;
  readonly hover: (half: "before" | "after") => void;
  readonly clearHover: () => void;
  readonly drop: (half: "before" | "after") => void;
  readonly end: (copied?: boolean) => void;
}

interface CachedStableRowDrag {
  readonly mode: "local" | "sectionOrProject";
  readonly canDrag: boolean | undefined;
  readonly active: boolean;
  readonly marker: "before" | "after" | null;
  readonly touchDragging: boolean;
  readonly value: RowDragProps;
}

export interface StableRowDragContext {
  readonly drag: StableRowDragState | null;
  readonly sectionDrag: ReturnType<typeof useSectionDrag>;
  readonly dropCommitted: RefObject<boolean>;
  readonly setDrag: Dispatch<SetStateAction<StableRowDragState | null>>;
  readonly setProjectDrag?: Dispatch<
    SetStateAction<{ sessionId: SessionId; over: WorkspaceId | null } | null>
  >;
  readonly commitDrag: (
    activeDrag: StableRowDragState,
    over: NonNullable<StableRowDragState["over"]>,
  ) => void;
}

/**
 * Stabilize per-row `RowDragProps` identity so `SessionNodeItem`'s `React.memo`
 * comparator (`prev.drag === next.drag`) stays valid during idle renders and
 * session selection switches. Callbacks read latest drag/row metadata through
 * refs and are allocated once per row key.
 */
export function useStableRowDragRegistry(
  context: StableRowDragContext,
  liveById: SessionListState["byId"],
) {
  const ctxRef = useRef(context);
  ctxRef.current = context;
  const metaRef = useRef(new Map<string, StableRowDragMeta>());
  const handlersRef = useRef(new Map<string, StableRowDragHandlers>());
  const cacheRef = useRef(new Map<string, CachedStableRowDrag>());
  const touch = useTouchSessionReorder(context);

  useEffect(() => {
    for (const [key, meta] of metaRef.current) {
      if (liveById[meta.sessionId] === undefined) {
        metaRef.current.delete(key);
        handlersRef.current.delete(key);
        cacheRef.current.delete(key);
      }
    }
  }, [liveById]);

  const getHandlers = (key: string): StableRowDragHandlers => {
    let handlers = handlersRef.current.get(key);
    if (handlers !== undefined) return handlers;
    handlers = {
      start: () => {
        const meta = metaRef.current.get(key);
        if (meta === undefined) return;
        const ctx = ctxRef.current;
        if (meta.canProjectDragRow) {
          ctx.setProjectDrag?.({ sessionId: meta.sessionId, over: null });
        }
        if (meta.canLocalReorder) {
          (ctx.dropCommitted as { current: boolean }).current = false;
          ctx.setDrag({
            accountKey: meta.accountKey,
            sessionId: meta.sessionId,
            pinned: meta.pinned,
            over: null,
          });
          if (meta.canSectionDragRow) ctx.sectionDrag.startFromUnsectioned(meta.sessionId);
          else ctx.sectionDrag.end();
        } else if (meta.canSectionDragRow) {
          ctx.sectionDrag.startFromUnsectioned(meta.sessionId);
        }
      },
      hover: (half) => {
        const meta = metaRef.current.get(key);
        if (meta === undefined || !meta.canLocalReorder) return;
        const ctx = ctxRef.current;
        const normalized = meta.blank ? "after" : half;
        ctx.sectionDrag.clearHover();
        ctx.setDrag((current) =>
          current === null
            ? current
            : {
                ...current,
                over: { id: meta.sessionId, half: normalized },
              },
        );
      },
      clearHover: () => {
        const ctx = ctxRef.current;
        ctx.setDrag((current) => (current?.over ? { ...current, over: null } : current));
      },
      drop: (half) => {
        const meta = metaRef.current.get(key);
        if (meta === undefined || !meta.canLocalReorder) return;
        const ctx = ctxRef.current;
        const normalized = meta.blank ? "after" : half;
        ctx.sectionDrag.end();
        if (ctx.drag === null) return;
        ctx.commitDrag(ctx.drag, { id: meta.sessionId, half: normalized });
      },
      end: (copied) => {
        const meta = metaRef.current.get(key);
        if (meta === undefined) return;
        const ctx = ctxRef.current;
        if (meta.canProjectDragRow) ctx.setProjectDrag?.(null);
        if (meta.canLocalReorder) {
          const canFinish = ctx.sectionDrag.canFinishLocalDrop(copied);
          ctx.sectionDrag.end();
          if (canFinish && ctx.drag?.over) ctx.commitDrag(ctx.drag, ctx.drag.over);
          else ctx.setDrag(null);
          (ctx.dropCommitted as { current: boolean }).current = false;
        } else {
          ctx.sectionDrag.end();
        }
      },
    };
    handlersRef.current.set(key, handlers);
    return handlers;
  };

  const resolve = (
    key: string,
    meta: StableRowDragMeta,
    active: boolean,
    marker: "before" | "after" | null,
  ): RowDragProps | undefined => {
    metaRef.current.set(key, meta);
    if (!meta.canLocalReorder && !meta.canSectionDragRow && !meta.canProjectDragRow) {
      cacheRef.current.delete(key);
      return undefined;
    }
    const mode: "local" | "sectionOrProject" = meta.canLocalReorder ? "local" : "sectionOrProject";
    const canDrag = mode === "sectionOrProject" ? true : undefined;
    const effectiveActive = mode === "local" ? active : false;
    const effectiveMarker = mode === "local" ? marker : null;
    const touchDragging =
      touch.dragging &&
      context.drag?.sessionId === meta.sessionId &&
      context.drag.accountKey === meta.accountKey;
    const cached = cacheRef.current.get(key);
    if (
      cached !== undefined &&
      cached.mode === mode &&
      cached.canDrag === canDrag &&
      cached.active === effectiveActive &&
      cached.marker === effectiveMarker &&
      cached.touchDragging === touchDragging
    ) {
      return cached.value;
    }
    const handlers = getHandlers(key);
    const value: RowDragProps = {
      ...(canDrag === undefined ? {} : { canDrag }),
      ...(touchDragging ? { touchDragging: true } : {}),
      start: handlers.start,
      active: effectiveActive,
      marker: effectiveMarker,
      hover: handlers.hover,
      clearHover: handlers.clearHover,
      drop: handlers.drop,
      end: handlers.end,
    };
    cacheRef.current.set(key, {
      mode,
      canDrag,
      active: effectiveActive,
      marker: effectiveMarker,
      touchDragging,
      value,
    });
    return value;
  };
  return { resolve, touchHandlers: touch.handlers };
}
