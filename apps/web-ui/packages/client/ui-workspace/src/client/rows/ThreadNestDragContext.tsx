import { createContext, useContext, useSyncExternalStore } from "react";
import type { SnapshotStore } from "@deepseek-ai/dsh-client-store";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { SessionNode } from "../tree.ts";

export interface ThreadNestDragState {
  readonly sourceId: SessionId | null;
  readonly overTargetId: SessionId | null;
}

/**
 * Stable sidebar-wide drag-to-nest controller shared across Pinned, Custom Sections,
 * Workspaces, and Recents. Reactive hover state lives in `state` so only the rows
 * entering or leaving a drop highlight re-render.
 */
export interface ThreadNestDragController {
  readonly state: SnapshotStore<ThreadNestDragState>;
  readonly canDrag: (node: SessionNode) => boolean;
  readonly canDropUnder: (targetNode: SessionNode) => boolean;
  readonly start: (sessionId: SessionId) => void;
  readonly hover: (targetId: SessionId | null) => void;
  readonly drop: (targetId: SessionId, dropEffect?: string | null) => void;
  readonly end: () => void;
}

const NOOP_SUBSCRIBE = () => () => {};

export const ThreadNestDragContext = createContext<ThreadNestDragController | null>(null);

export function useThreadNestDrag(): ThreadNestDragController | null {
  return useContext(ThreadNestDragContext);
}

/** Subscribe a single row only to whether it is the current drag-to-nest drop target. */
export function useThreadNestDropUnder(sessionId: SessionId): boolean {
  const controller = useContext(ThreadNestDragContext);
  return useSyncExternalStore(
    controller ? controller.state.subscribe : NOOP_SUBSCRIBE,
    () => controller !== null && controller.state.getSnapshot().overTargetId === sessionId,
    () => false,
  );
}
