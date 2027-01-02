import { useCallback, useEffect, useMemo, useRef, useState, type HTMLAttributes } from "react";
import { REMOTE_PEER_HOST_ID_PREFIX } from "@codexhost/shared-contracts/remote-peers";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { WorkspaceReorderPinnedSessionRequest as Move } from "@deepseek-ai/dsh-api-workspace-controller/types";
import type { SessionNode } from "../tree.ts";
import type { RowDragProps } from "./Rows.tsx";
import { useThreadNestDrag } from "./ThreadNestDragContext.tsx";
import { touchWorkspaceDropHalf, useTouchWorkspaceDrag } from "./use-touch-workspace-drag.ts";

type Source = Pick<Move, "sessionId" | "expectedSessionIds">;
type Target = Pick<Move, "targetSessionId" | "position">;
type Reorder = (move: Move) => Promise<void>;

function pinGroups(rows: readonly SessionNode[]) {
  const groups = new Map<string, SessionId[]>();
  const byId = new Map<SessionId, SessionId[]>();
  for (const row of rows) {
    if (!row.pinned || row.archived || row.blank || (row.tree?.depth ?? 0) !== 0) continue;
    if (
      row.remote &&
      (row.remote.state !== "connected" ||
        !row.remote.hostId.startsWith(REMOTE_PEER_HOST_ID_PREFIX))
    )
      continue;
    const host = row.remote?.hostId ?? "local";
    const ids = groups.get(host) ?? [];
    ids.push(row.id);
    groups.set(host, ids);
    byId.set(row.id, ids);
  }
  return byId;
}

/** The marker is local. Only a confirmed Host projection changes the sequence of rows. */
export function usePinnedDrag(rows: readonly SessionNode[], reorder: Reorder | undefined) {
  const groups = useMemo(() => pinGroups(reorder ? rows : []), [rows, reorder]);
  const [source, setSource] = useState<Source | null>(null);
  const [over, setOver] = useState<Target | null>(null);
  const [pending, setPending] = useState(false);
  const press = useRef<SessionId | null>(null);
  const section = useRef<HTMLElement | null>(null);
  const nestDrag = useThreadNestDrag();
  useEffect(() => {
    if (!source || !nestDrag) return;
    return nestDrag.state.subscribe(() => {
      if (nestDrag.state.getSnapshot().overTargetId !== null) {
        setOver((old) => (old === null ? old : null));
      }
    });
  }, [source, nestDrag]);

  function start(sessionId: SessionId) {
    const expectedSessionIds = groups.get(sessionId);
    if (expectedSessionIds && expectedSessionIds.length > 1 && !pending) {
      setSource({ sessionId, expectedSessionIds });
    }
  }
  function end() {
    setSource(null);
    setOver(null);
  }
  function validTarget(id: SessionId) {
    return (
      source !== null &&
      source.sessionId !== id &&
      groups.has(id) &&
      groups.get(id) === groups.get(source.sessionId)
    );
  }
  function hover(target: Target | null) {
    setOver((old) =>
      old?.targetSessionId === target?.targetSessionId && old?.position === target?.position
        ? old
        : target,
    );
  }
  function drop(target: Target | null) {
    end();
    if (!source || !target || !reorder || pending || !validTarget(target.targetSessionId)) return;
    const ids = groups.get(source.sessionId);
    if (
      !ids ||
      ids.length !== source.expectedSessionIds.length ||
      ids.some((id, i) => source.expectedSessionIds[i] !== id)
    )
      return;
    const adjacent = ids.indexOf(source.sessionId) + (target.position === "before" ? 1 : -1);
    if (ids[adjacent] === target.targetSessionId) return;
    setPending(true);
    void reorder({ ...source, ...target }).finally(() => setPending(false));
  }

  function rowAt(element: EventTarget | null) {
    return element instanceof Element
      ? element.closest<HTMLElement>(
          '[data-thread-sortable="true"][data-thread-pinned="true"][data-row-key^="session:"]',
        )
      : null;
  }
  function touchTarget(x: number, y: number): Target | null {
    const row = rowAt(document.elementFromPoint(x, y));
    if (!row || !section.current?.contains(row)) return null;
    const id = row.dataset.rowKey?.slice("session:".length) as SessionId;
    return validTarget(id)
      ? { targetSessionId: id, position: touchWorkspaceDropHalf(row.getBoundingClientRect(), y) }
      : null;
  }
  // One gesture recognizer for the entire block, including long lists.
  const touch = useTouchWorkspaceDrag({
    enabled: !!reorder && !pending,
    // A lone pin has nowhere to go; its long press only opens the menu.
    canStart: () => press.current !== null && (groups.get(press.current)?.length ?? 0) > 1,
    callbacks: {
      start: () => {
        if (press.current) start(press.current);
      },
      move: (x, y) => {
        const target = touchTarget(x, y);
        hover(target);
        return target && { id: target.targetSessionId, half: target.position };
      },
      finish: (x, y) => drop(touchTarget(x, y)),
      cancel: end,
    },
  });
  const handlers: HTMLAttributes<HTMLDivElement> = !reorder
    ? {}
    : {
        onPointerDownCapture(event) {
          const row = rowAt(event.target);
          if (!row || !event.currentTarget.contains(row) || !event.isPrimary) return;
          press.current = row.dataset.rowKey?.slice("session:".length) as SessionId;
          section.current = event.currentTarget;
          touch.handlers.onPointerDown(event);
        },
        onLostPointerCapture(event) {
          if (event.target === event.currentTarget) touch.handlers.onLostPointerCapture(event);
        },
        onClickCapture(event) {
          if (rowAt(event.target) && touch.consumeSuppressedClick()) {
            event.preventDefault();
            event.stopPropagation();
          }
        },
        onContextMenuCapture(event) {
          if (touch.suppressContextMenu()) {
            event.preventDefault();
            event.stopPropagation();
          }
        },
        onDragStartCapture(event) {
          if (touch.isTouchPress()) {
            event.preventDefault();
            event.stopPropagation();
          }
        },
        onDragLeave(event) {
          if (source && !event.currentTarget.contains(event.relatedTarget as Node | null))
            hover(null);
        },
      };

  const actionsRef = useRef({ start, hover, drop, end });
  actionsRef.current = { start, hover, drop, end };
  const prevDragMapRef = useRef<Map<SessionId, RowDragProps>>(new Map());
  const dragById = useMemo(() => {
    const next = new Map<SessionId, RowDragProps>();
    if (pending) return next;
    const prev = prevDragMapRef.current;
    for (const [id, ids] of groups) {
      if (ids.length < 2) continue;
      const active =
        source !== null &&
        source.sessionId !== id &&
        groups.get(id) === groups.get(source.sessionId);
      const marker = over?.targetSessionId === id ? over.position : null;
      const touchDragging = touch.dragging && source?.sessionId === id;
      const cached = prev.get(id);
      if (
        cached !== undefined &&
        cached.active === active &&
        cached.marker === marker &&
        cached.touchDragging === touchDragging
      ) {
        next.set(id, cached);
      } else {
        next.set(id, {
          start: cached?.start ?? (() => actionsRef.current.start(id)),
          active,
          marker,
          touchDragging,
          hover:
            cached?.hover ??
            ((position) => actionsRef.current.hover({ targetSessionId: id, position })),
          clearHover: cached?.clearHover ?? (() => actionsRef.current.hover(null)),
          drop:
            cached?.drop ??
            ((position) => actionsRef.current.drop({ targetSessionId: id, position })),
          end: cached?.end ?? (() => actionsRef.current.end()),
        });
      }
    }
    return next;
  }, [groups, pending, source, over, touch.dragging]);

  useEffect(() => {
    prevDragMapRef.current = dragById;
  }, [dragById]);

  const rowDrag = useCallback(
    (node: SessionNode): RowDragProps | undefined => dragById.get(node.id),
    [dragById],
  );
  return { handlers, rowDrag };
}
