import { useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { canAttachSessionToParent, canDragSessionForNest } from "./thread-nest-drop.ts";
import type { ThreadNestDragController, ThreadNestDragState } from "./ThreadNestDragContext.tsx";

export interface UseThreadNestDragControllerInput {
  readonly enabled: boolean;
  readonly list: SessionListState;
  readonly archivedIdSet: ReadonlySet<SessionId>;
  readonly sectionedSessionIds: ReadonlySet<SessionId> | undefined;
  readonly onClearCompetingHover: () => void;
  readonly onCancelCompetingDrags: () => void;
  readonly onToggleExpanded: (targetId: SessionId, expanded: boolean) => void;
  readonly attachSessionToParent:
    ((sessionId: SessionId, parentSessionId: SessionId) => Promise<boolean>) | undefined;
}

export function useThreadNestDragController({
  enabled,
  list,
  archivedIdSet,
  sectionedSessionIds,
  onClearCompetingHover,
  onCancelCompetingDrags,
  onToggleExpanded,
  attachSessionToParent,
}: UseThreadNestDragControllerInput): {
  readonly nestDragActive: boolean;
  readonly nestDragController: ThreadNestDragController | null;
} {
  const nestDragStore = useMemo(
    () => createSnapshotStore<ThreadNestDragState>({ sourceId: null, overTargetId: null }),
    [],
  );
  const nestDragActive = useSyncExternalStore(
    nestDragStore.subscribe,
    () => nestDragStore.getSnapshot().sourceId !== null,
    () => false,
  );
  const depsRef = useRef({
    list,
    archivedIdSet,
    sectionedSessionIds,
    onClearCompetingHover,
    onCancelCompetingDrags,
    onToggleExpanded,
    attachSessionToParent,
  });
  useLayoutEffect(() => {
    depsRef.current = {
      list,
      archivedIdSet,
      sectionedSessionIds,
      onClearCompetingHover,
      onCancelCompetingDrags,
      onToggleExpanded,
      attachSessionToParent,
    };
  });
  useEffect(() => {
    if (enabled) return;
    const current = nestDragStore.getSnapshot();
    if (current.sourceId !== null || current.overTargetId !== null) {
      nestDragStore.set({ sourceId: null, overTargetId: null });
    }
  }, [enabled, nestDragStore]);
  useEffect(() => {
    if (!nestDragActive) return;
    const sourceId = nestDragStore.getSnapshot().sourceId;
    if (sourceId !== null && list.byId[sourceId] === undefined) {
      nestDragStore.set({ sourceId: null, overTargetId: null });
    }
  }, [nestDragActive, nestDragStore, list.byId]);
  useEffect(() => {
    if (!nestDragActive) return;
    const cancel = (): void => {
      const current = nestDragStore.getSnapshot();
      if (current.sourceId !== null || current.overTargetId !== null) {
        nestDragStore.set({ sourceId: null, overTargetId: null });
      }
      depsRef.current.onCancelCompetingDrags();
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") cancel();
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", cancel);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", cancel);
    };
  }, [nestDragActive, nestDragStore]);

  const nestDragController = useMemo<ThreadNestDragController | null>(() => {
    if (!enabled) return null;
    const clearNest = (): void => {
      const current = nestDragStore.getSnapshot();
      if (current.sourceId !== null || current.overTargetId !== null) {
        nestDragStore.set({ sourceId: null, overTargetId: null });
      }
    };
    return {
      state: nestDragStore,
      canDrag: (node) => {
        const deps = depsRef.current;
        return canDragSessionForNest({
          sessionId: node.id,
          list: deps.list,
          archivedSet: deps.archivedIdSet,
        });
      },
      canDropUnder: (targetNode) => {
        const sourceId = nestDragStore.getSnapshot().sourceId;
        if (sourceId === null) return false;
        const deps = depsRef.current;
        return canAttachSessionToParent({
          sourceId,
          targetId: targetNode.id,
          list: deps.list,
          archivedSet: deps.archivedIdSet,
          ...(deps.sectionedSessionIds ? { sectionedSet: deps.sectionedSessionIds } : {}),
        });
      },
      start: (sessionId) => {
        nestDragStore.set({ sourceId: sessionId, overTargetId: null });
      },
      hover: (targetId) => {
        const current = nestDragStore.getSnapshot();
        if (current.sourceId === null) return;
        if (targetId !== null) {
          // Clear competing hover indicators so hovering a nested child row
          // (where per-row reorder drag is undefined) cannot leave stale markers.
          depsRef.current.onClearCompetingHover();
        }
        if (current.overTargetId === targetId) return;
        nestDragStore.set({ sourceId: current.sourceId, overTargetId: targetId });
      },
      drop: (targetId, dropEffect) => {
        const sourceId = nestDragStore.getSnapshot().sourceId;
        clearNest();
        if (sourceId === null || dropEffect === "copy") return;
        const deps = depsRef.current;
        if (
          !canAttachSessionToParent({
            sourceId,
            targetId,
            list: deps.list,
            archivedSet: deps.archivedIdSet,
            ...(deps.sectionedSessionIds ? { sectionedSet: deps.sectionedSessionIds } : {}),
          })
        ) {
          return;
        }
        // Cancel competing sidebar drags so dragend cannot commit a stale reorder.
        deps.onCancelCompetingDrags();
        void deps.attachSessionToParent?.(sourceId, targetId).then((attached) => {
          if (attached) deps.onToggleExpanded(targetId, true);
        });
      },
      end: clearNest,
    };
  }, [enabled, nestDragStore]);

  return { nestDragActive, nestDragController };
}
