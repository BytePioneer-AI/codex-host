import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { GroupMessage, GroupRoom } from "@codexhost/shared-contracts";
import { isEditableScrollTarget } from "@deepseek-ai/dsh-client-ui-primitives";
import {
  collaborationFoldRowKey,
  collectVisiblePendingTriggerIds,
  collectVisibleUnfoldedIds,
  expandHiddenFoldForSeq,
  foldCollaboration,
  foldingLeaderId,
  groupCollaborationFoldState,
  observeUserTimelineScroll,
  readInViewMessageIds,
  readTopInViewAnchor,
  resolveHiddenSavedFoldAnchorId,
  resolveNewlyFoldedVisibleIds,
  type CollaborationFold,
  type CollaborationFoldView,
  type TopInViewAnchor,
} from "./collaboration-folds.ts";
import type { GroupStore } from "./store.ts";

const EMPTY_EXPANDED_IDS: ReadonlySet<string> = new Set();
const COLLAPSED_FOLD_ROW_PX = 44;
const COLLAPSED_FOLD_ROW_COARSE_PX = 64;
const COARSE_POINTER_QUERY = "(pointer: coarse)";

interface HistoryWindowSnapshot {
  readonly viewKey: string;
  readonly earliestSeq: number | undefined;
  readonly foldLeaderId: string | undefined;
  readonly readVisiblePendingIds: () => readonly string[];
  readonly readVisibleUnfoldedIds: () => readonly string[];
  readonly readTopAnchor: () => TopInViewAnchor | null;
}

export interface CollaborationFoldsHandle {
  readonly roomId: string;
  readonly viewKey: string;
  readonly earliestSeq: number | undefined;
  readonly foldLeaderId: string | undefined;
  readonly messageBySeq: ReadonlyMap<number, GroupMessage>;
  readonly folds: CollaborationFoldView;
  readonly displayMessages: readonly GroupMessage[];
  readonly fixedRowSize: (msg: GroupMessage) => number | undefined;
  readonly rowKey: (msg: GroupMessage) => string;
  readonly toggleFold: (fold: CollaborationFold) => void;
  readonly expandFoldForSeq: (seq: number) => boolean;
  readonly prevHistoryRef: { current: HistoryWindowSnapshot | null };
  readonly pendingFoldFocusIdRef: { current: string | null };
  readonly pendingLeaderAnchor: TopInViewAnchor | null;
}

export function useCollaborationFolds({
  room,
  viewKey,
  isFilterActive,
  messagesLength,
  conversationMessages,
  messageBySeq,
  groupStore,
}: {
  readonly room: GroupRoom;
  readonly viewKey: string;
  readonly isFilterActive: boolean;
  readonly messagesLength: number;
  readonly conversationMessages: readonly GroupMessage[];
  readonly messageBySeq: ReadonlyMap<number, GroupMessage>;
  readonly groupStore: GroupStore;
}): CollaborationFoldsHandle {
  const [, setFoldStateVersion] = useState(0);
  const [isCoarsePointer, setIsCoarsePointer] = useState<boolean>(
    () =>
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia(COARSE_POINTER_QUERY).matches,
  );
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia(COARSE_POINTER_QUERY);
    const onChange = (): void => setIsCoarsePointer(mql.matches);
    onChange();
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);

  const seededViewKeyRef = useRef<string | null>(null);
  const pendingFoldFocusIdRef = useRef<string | null>(null);
  const prevHistoryRef = useRef<HistoryWindowSnapshot | null>(null);
  const isRestoringView = seededViewKeyRef.current !== viewKey;
  const storedExpandedIds = groupCollaborationFoldState.getExpanded(room.roomId);
  // A sender filter is an explicit request for those messages, so it shows them unfolded.
  const foldLeaderId = isFilterActive ? undefined : foldingLeaderId(room);
  const savedScrollForSeed =
    isRestoringView && !isFilterActive ? groupStore.getScrollState(room.roomId) : undefined;
  const savedFoldAnchorId = resolveHiddenSavedFoldAnchorId(
    savedScrollForSeed,
    conversationMessages,
    foldLeaderId,
    messageBySeq,
  );
  const earliestSeq = conversationMessages[0]?.seq;
  const transitionProtection = useMemo((): {
    readonly ids: readonly string[];
    readonly pendingAnchor: TopInViewAnchor | null;
  } => {
    const prev = prevHistoryRef.current;
    if (prev?.viewKey !== viewKey) {
      return { ids: [], pendingAnchor: null };
    }
    const leaderChanged = prev.foldLeaderId !== foldLeaderId;
    let pendingAnchor = leaderChanged ? prev.readTopAnchor() : null;
    if (foldLeaderId === undefined) {
      return { ids: [], pendingAnchor };
    }
    const historyPrepended =
      earliestSeq !== undefined && prev.earliestSeq !== undefined && earliestSeq < prev.earliestSeq;
    if (!historyPrepended && !leaderChanged) {
      return { ids: [], pendingAnchor: null };
    }
    const baseExpanded = storedExpandedIds ?? EMPTY_EXPANDED_IDS;
    const protectedIds: string[] = [];
    const seen = new Set<string>();
    const append = (ids: readonly string[]): void => {
      for (const id of ids) {
        if (seen.has(id)) continue;
        seen.add(id);
        protectedIds.push(id);
      }
    };
    if (historyPrepended) {
      const historyProtected = resolveNewlyFoldedVisibleIds(
        prev.readVisiblePendingIds(),
        conversationMessages,
        foldLeaderId,
        messageBySeq,
        baseExpanded,
      );
      if (historyProtected.length > 0 && pendingAnchor === null) {
        pendingAnchor = prev.readTopAnchor();
      }
      append(historyProtected);
    }
    if (leaderChanged) {
      append(
        resolveNewlyFoldedVisibleIds(
          prev.readVisibleUnfoldedIds(),
          conversationMessages,
          foldLeaderId,
          messageBySeq,
          baseExpanded,
        ),
      );
    }
    return { ids: protectedIds, pendingAnchor };
  }, [viewKey, earliestSeq, conversationMessages, foldLeaderId, messageBySeq, storedExpandedIds]);
  const newlyFoldedVisibleIds = transitionProtection.ids;
  const pendingLeaderAnchor = transitionProtection.pendingAnchor;

  const expandedMessageIds = useMemo(() => {
    const base = storedExpandedIds ?? EMPTY_EXPANDED_IDS;
    const extra = [
      ...(savedFoldAnchorId !== undefined && !base.has(savedFoldAnchorId)
        ? [savedFoldAnchorId]
        : []),
      ...newlyFoldedVisibleIds,
    ];
    return extra.length === 0 ? base : new Set([...base, ...extra]);
  }, [storedExpandedIds, savedFoldAnchorId, newlyFoldedVisibleIds]);

  // Merge restored anchors and newly reclassified in-view replies once without re-seeding on new tail messages.
  useLayoutEffect(() => {
    let changed = newlyFoldedVisibleIds.reduce(
      (acc, id) => groupCollaborationFoldState.mergeExpanded(room.roomId, id) || acc,
      false,
    );
    const waitSeed =
      savedScrollForSeed !== undefined &&
      savedScrollForSeed.followingTail !== true &&
      messagesLength === 0;
    if (seededViewKeyRef.current !== viewKey && !waitSeed) {
      seededViewKeyRef.current = viewKey;
      if (
        savedFoldAnchorId !== undefined &&
        groupCollaborationFoldState.mergeExpanded(room.roomId, savedFoldAnchorId)
      ) {
        changed = true;
      }
    }
    if (changed) setFoldStateVersion((v) => v + 1);
  }, [
    viewKey,
    room.roomId,
    savedFoldAnchorId,
    savedScrollForSeed,
    messagesLength,
    newlyFoldedVisibleIds,
  ]);

  const folds = useMemo(
    () => foldCollaboration(conversationMessages, foldLeaderId, messageBySeq, expandedMessageIds),
    [conversationMessages, foldLeaderId, messageBySeq, expandedMessageIds],
  );
  const displayMessages = folds.rows;
  const latestFoldLookupRef = useRef<{
    readonly roomId: string;
    readonly foldBySeq: ReadonlyMap<number, CollaborationFold>;
  }>({ roomId: room.roomId, foldBySeq: folds.foldBySeq });
  useLayoutEffect(() => {
    latestFoldLookupRef.current = { roomId: room.roomId, foldBySeq: folds.foldBySeq };
  }, [room.roomId, folds.foldBySeq]);

  const toggleFold = useCallback(
    (fold: CollaborationFold) => {
      const next = new Set(expandedMessageIds);
      for (const msg of fold.messages) {
        if (fold.expanded) next.delete(msg.messageId);
        else next.add(msg.messageId);
      }
      groupCollaborationFoldState.setExpanded(room.roomId, next);
      setFoldStateVersion((v) => v + 1);
    },
    [room.roomId, expandedMessageIds],
  );
  const expandFoldForSeq = useCallback((seq: number): boolean => {
    const { roomId: currentRoomId, foldBySeq } = latestFoldLookupRef.current;
    const { expandedFold, stateChanged } = expandHiddenFoldForSeq(
      groupCollaborationFoldState,
      currentRoomId,
      foldBySeq,
      seq,
    );
    if (stateChanged) setFoldStateVersion((v) => v + 1);
    return expandedFold;
  }, []);
  const collapsedFoldRowPx = isCoarsePointer ? COLLAPSED_FOLD_ROW_COARSE_PX : COLLAPSED_FOLD_ROW_PX;
  const fixedRowSize = useCallback(
    (msg: GroupMessage) =>
      folds.foldByRowId.get(msg.messageId)?.expanded === false ? collapsedFoldRowPx : undefined,
    [folds.foldByRowId, collapsedFoldRowPx],
  );
  const rowKey = useCallback(
    (msg: GroupMessage) => collaborationFoldRowKey(msg, folds.foldByRowId, isCoarsePointer),
    [folds.foldByRowId, isCoarsePointer],
  );

  return {
    roomId: room.roomId,
    viewKey,
    earliestSeq,
    foldLeaderId,
    messageBySeq,
    folds,
    displayMessages,
    fixedRowSize,
    rowKey,
    toggleFold,
    expandFoldForSeq,
    prevHistoryRef,
    pendingFoldFocusIdRef,
    pendingLeaderAnchor,
  };
}

export function useCollaborationFoldScrollEffects(
  handle: CollaborationFoldsHandle,
  scroll: {
    readonly scrollRef: { readonly current: HTMLDivElement | null };
    readonly innerRef: { readonly current: HTMLDivElement | null };
    readonly followingTail: boolean;
    readonly scrollToNavigationTop: (top: number) => void;
    readonly returnToBottom: () => void;
    readonly virtualizer: {
      readonly scrollOffset: number | null;
      getVirtualItems: () => readonly {
        readonly index: number;
        readonly start: number;
        readonly end: number;
      }[];
      getMeasurements?: () => readonly {
        readonly index: number;
        readonly start: number;
        readonly end: number;
      }[];
    };
  },
  groupStore: GroupStore,
): (fold: CollaborationFold) => void {
  const {
    roomId,
    viewKey,
    earliestSeq,
    foldLeaderId,
    messageBySeq,
    folds,
    displayMessages,
    toggleFold,
    prevHistoryRef,
    pendingFoldFocusIdRef,
    pendingLeaderAnchor,
  } = handle;

  const followingTailRef = useRef(scroll.followingTail);
  const consumedLeaderAnchorRef = useRef<TopInViewAnchor | null>(null);
  useLayoutEffect(() => {
    followingTailRef.current = scroll.followingTail;
  }, [scroll.followingTail]);

  useEffect(() => {
    pendingFoldFocusIdRef.current = null;
    consumedLeaderAnchorRef.current = null;
  }, [roomId, pendingFoldFocusIdRef]);

  // Restore the reader's messageId anchor after a folding leader change or an earlier-history
  // prepend that reclassifies an in-view row into `#fold-open` (which changes its virtualizer key).
  // Keep existing cached row measurements intact so untouched rows above the anchor retain exact heights.
  useLayoutEffect(() => {
    if (pendingLeaderAnchor === null || consumedLeaderAnchorRef.current === pendingLeaderAnchor) {
      return;
    }
    consumedLeaderAnchorRef.current = pendingLeaderAnchor;
    if (followingTailRef.current) return;
    const idx = displayMessages.findIndex((msg) => msg.messageId === pendingLeaderAnchor.messageId);
    if (idx < 0) return;
    const measurement = scroll.virtualizer.getMeasurements?.()[idx];
    if (measurement !== undefined) {
      scroll.scrollToNavigationTop(measurement.start + pendingLeaderAnchor.offsetInRow);
    }
  }, [foldLeaderId, earliestSeq, displayMessages, scroll, pendingLeaderAnchor]);

  useLayoutEffect(() => {
    const pendingIds = collectVisiblePendingTriggerIds(
      displayMessages,
      folds.foldByRowId,
      foldLeaderId,
      messageBySeq,
    );
    const unfoldedIds = collectVisibleUnfoldedIds(displayMessages, folds.foldByRowId);
    prevHistoryRef.current = {
      viewKey,
      earliestSeq,
      foldLeaderId,
      readVisiblePendingIds: () =>
        readInViewMessageIds(
          pendingIds,
          displayMessages,
          scroll.scrollRef.current,
          scroll.virtualizer,
          groupStore.getScrollState(roomId)?.anchorKey,
        ),
      readVisibleUnfoldedIds: () =>
        followingTailRef.current
          ? []
          : readInViewMessageIds(
              unfoldedIds,
              displayMessages,
              scroll.scrollRef.current,
              scroll.virtualizer,
              groupStore.getScrollState(roomId)?.anchorKey,
            ),
      readTopAnchor: () =>
        followingTailRef.current
          ? null
          : readTopInViewAnchor(displayMessages, scroll.scrollRef.current, scroll.virtualizer),
    };
  }, [
    viewKey,
    earliestSeq,
    displayMessages,
    folds.foldByRowId,
    foldLeaderId,
    messageBySeq,
    scroll.scrollRef,
    scroll.virtualizer,
    groupStore,
    roomId,
    prevHistoryRef,
  ]);

  // Clear a pending tail-return mark once the user actively scrolls away after opening a fold;
  // programmatic scroll writes (fold hold or room restore) leave the mark intact.
  useEffect(() => {
    const scrollEl = scroll.scrollRef.current;
    if (scrollEl === null) return;
    return observeUserTimelineScroll(scrollEl, isEditableScrollTarget, () => {
      groupCollaborationFoldState.clearResumeFollow(roomId);
    });
  }, [roomId, scroll.scrollRef]);

  // Representation-scoped row keys remount a fold header when toggled; restore focus for keyboard
  // users without scrolling the viewport away from the new position.
  useLayoutEffect(() => {
    const targetRowId = pendingFoldFocusIdRef.current;
    if (targetRowId === null) return;
    pendingFoldFocusIdRef.current = null;
    const innerEl = scroll.innerRef.current;
    if (innerEl === null) return;
    for (const row of innerEl.querySelectorAll<HTMLElement>("[data-collaboration-fold-row-id]")) {
      if (row.getAttribute("data-collaboration-fold-row-id") !== targetRowId) continue;
      row.querySelector<HTMLElement>("[data-disclosure-row]")?.focus({ preventScroll: true });
      break;
    }
  }, [displayMessages, folds.foldByRowId, scroll.innerRef, pendingFoldFocusIdRef]);

  // Opening a fold while following the tail would push its header out of view, so hold the reading
  // position until that fold closes again.
  return (fold: CollaborationFold): void => {
    const foldHeaderId = fold.messages[0]?.messageId;
    const activeEl = typeof document === "undefined" ? null : document.activeElement;
    const focusedFoldRow =
      activeEl instanceof HTMLElement
        ? activeEl.closest<HTMLElement>("[data-collaboration-fold-row-id]")
        : null;
    if (
      foldHeaderId !== undefined &&
      focusedFoldRow?.getAttribute("data-collaboration-fold-row-id") === foldHeaderId
    ) {
      pendingFoldFocusIdRef.current = foldHeaderId;
    }
    const scrollTop = scroll.scrollRef.current?.scrollTop;
    const foldIds = fold.messages.map((msg) => msg.messageId);
    if (!fold.expanded) {
      if (scroll.followingTail && scrollTop !== undefined) {
        scroll.scrollToNavigationTop(scrollTop);
        groupCollaborationFoldState.markResumeFollow(roomId, foldIds);
      } else {
        // Opening another fold while browsing history supersedes any earlier tail-return mark.
        groupCollaborationFoldState.clearResumeFollow(roomId);
      }
    } else if (groupCollaborationFoldState.consumeResumeFollow(roomId, foldIds)) {
      scroll.returnToBottom();
    }
    toggleFold(fold);
  };
}
