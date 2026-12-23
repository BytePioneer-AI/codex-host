import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { WorkspaceThreadSection } from "@deepseek-ai/dsh-api-workspace-controller/types";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { SessionNode, SessionOrderBy } from "../tree.ts";
import type { SectionDragInteraction } from "./PinnedSection.tsx";
import {
  canCommitSectionDrop,
  FINE_POINTER_MEDIA_QUERY,
  isFinePointerDevice,
  isSectionMovableSession,
  normalizeSectionDropTarget,
  resolveSectionDropMove,
  type SectionDragState,
  type SectionDropTarget,
  type SectionMoveOutcome,
  type SectionMovePayload,
} from "./section-dnd.ts";

export function useFinePointer(): boolean {
  const [fine, setFine] = useState<boolean>(isFinePointerDevice);
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const media = window.matchMedia(FINE_POINTER_MEDIA_QUERY);
    setFine(media.matches);
    const onChange = (event: MediaQueryListEvent): void => {
      setFine(event.matches);
    };
    if (typeof media.addEventListener === "function") {
      media.addEventListener("change", onChange);
      return () => {
        media.removeEventListener("change", onChange);
      };
    }
  }, []);
  return fine;
}

export function useSectionDrag({
  enabled,
  orderBy = "manual",
  nativeSections,
  visibleSectionRows,
  nativeThreadIds,
  pinnedSessionIds,
  archivedSessionIds,
  moveSessionToSection,
  onCancelLocalDrag,
}: {
  enabled: boolean;
  orderBy?: SessionOrderBy;
  nativeSections: readonly WorkspaceThreadSection[];
  visibleSectionRows: ReadonlyMap<string, readonly SessionId[]>;
  nativeThreadIds: ReadonlySet<SessionId>;
  pinnedSessionIds: readonly SessionId[];
  archivedSessionIds: readonly SessionId[];
  moveSessionToSection?: (payload: SectionMovePayload) => Promise<SectionMoveOutcome>;
  onCancelLocalDrag: () => void;
}) {
  const [sectionDrag, setSectionDrag] = useState<SectionDragState | null>(null);
  const stateRef = useRef<SectionDragState | null>(null);
  const committedRef = useRef(false);
  const cancelledRef = useRef(false);
  const cancelLocalRef = useRef(onCancelLocalDrag);

  const setState = (next: SectionDragState | null): void => {
    stateRef.current = next;
    setSectionDrag(next);
  };

  const active = enabled && sectionDrag !== null;

  useLayoutEffect(() => {
    cancelLocalRef.current = onCancelLocalDrag;
    if (enabled || stateRef.current === null) return;
    cancelledRef.current = true;
    stateRef.current = null;
    setSectionDrag(null);
    cancelLocalRef.current();
  }, [enabled, onCancelLocalDrag]);

  useEffect(() => {
    if (!active) return;
    const cancel = (): void => {
      cancelledRef.current = true;
      setState(null);
      cancelLocalRef.current();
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
  }, [active]);

  const canDragRow = (node: SessionNode, remote = false): boolean =>
    enabled &&
    isSectionMovableSession({
      sessionId: node.id,
      nativeThreadIds,
      pinnedSessionIds,
      archivedSessionIds,
      blank: node.blank,
      archived: node.archived,
      pinned: node.pinned,
      remote: remote || Boolean(node.remote),
      depth: node.tree?.depth ?? 0,
    });

  const start = (sessionId: SessionId, sourceSectionId: string | null): void => {
    if (!enabled) return;
    committedRef.current = false;
    cancelledRef.current = false;
    setState({ source: { sessionId, sourceSectionId }, over: null });
  };

  const hover = (rawTarget: SectionDropTarget): void => {
    const current = stateRef.current;
    if (current === null || cancelledRef.current) return;
    if (rawTarget.kind === "unsectioned" && current.source.sourceSectionId === null) return;
    const target = normalizeSectionDropTarget(current.source, rawTarget, orderBy);
    if (target === null) {
      clearHover();
      return;
    }
    const prev = current.over;
    if (
      prev !== null &&
      prev.kind === target.kind &&
      (target.kind === "unsectioned" ||
        (target.kind === "section-end" &&
          prev.kind === "section-end" &&
          prev.sectionId === target.sectionId) ||
        (target.kind === "section-row" &&
          prev.kind === "section-row" &&
          prev.sectionId === target.sectionId &&
          prev.targetSessionId === target.targetSessionId &&
          prev.half === target.half))
    ) {
      return;
    }
    setState({ ...current, over: target });
  };

  const clearHover = (): void => {
    const current = stateRef.current;
    if (current === null || current.over === null) return;
    setState({ ...current, over: null });
  };

  const commitDrop = (target: SectionDropTarget, dropEffect?: string | null): void => {
    const current = stateRef.current;
    if (
      !enabled ||
      current === null ||
      !canCommitSectionDrop({
        committed: committedRef.current,
        cancelled: cancelledRef.current,
        dropEffect,
      })
    ) {
      return;
    }
    committedRef.current = true;
    setState(null);
    cancelLocalRef.current();
    const payload = resolveSectionDropMove(
      current.source,
      target,
      nativeSections,
      visibleSectionRows,
      orderBy,
    );
    if (payload !== null && moveSessionToSection !== undefined) {
      void moveSessionToSection(payload);
    }
  };

  const end = (): void => {
    setState(null);
    committedRef.current = false;
    cancelledRef.current = false;
  };

  const interaction: SectionDragInteraction | undefined = enabled
    ? {
        active,
        draggedSessionId: sectionDrag?.source.sessionId ?? null,
        over: sectionDrag?.over ?? null,
        canDragRow: (node) => canDragRow(node),
        canDropIntoSection: (sectionId) =>
          sectionDrag !== null &&
          (orderBy !== "updated" || sectionDrag.source.sourceSectionId !== sectionId),
        startFromSection: (sessionId, sectionId) => {
          start(sessionId, sectionId);
        },
        hoverSectionEnd: (sectionId) => {
          hover({ kind: "section-end", sectionId });
        },
        hoverSectionRow: (sectionId, targetSessionId, half) => {
          hover({ kind: "section-row", sectionId, targetSessionId, half });
        },
        dropSectionEnd: (sectionId, dropEffect) => {
          commitDrop({ kind: "section-end", sectionId }, dropEffect);
        },
        dropSectionRow: (sectionId, targetSessionId, half, dropEffect) => {
          commitDrop({ kind: "section-row", sectionId, targetSessionId, half }, dropEffect);
        },
        clearHover,
        end,
      }
    : undefined;

  return {
    active,
    hasSectionTarget: active && sectionDrag.over !== null,
    canFinishLocalDrop: (copied?: boolean) =>
      canCommitSectionDrop({
        committed: committedRef.current,
        cancelled: cancelledRef.current,
        dropEffect: copied ? "copy" : null,
      }),
    canDropToUnsectioned: active && sectionDrag.source.sourceSectionId !== null,
    isUnsectionedTarget: active && sectionDrag.over?.kind === "unsectioned",
    canDragRow,
    startFromUnsectioned: (sessionId: SessionId) => {
      start(sessionId, null);
    },
    hoverUnsectioned: () => {
      hover({ kind: "unsectioned" });
    },
    dropUnsectioned: (dropEffect?: string | null) => {
      commitDrop({ kind: "unsectioned" }, dropEffect);
    },
    clearHover,
    end,
    interaction,
  };
}
