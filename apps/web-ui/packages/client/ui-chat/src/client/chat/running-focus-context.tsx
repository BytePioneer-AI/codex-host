/**
 * Reactive single-focus running state hook and transcript-scoped provider
 * shared by `ChatView` and `ReadOnlyChatView`.
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { NativeThreadProgress } from "@codexhost/shared-contracts";
import type {
  ConversationGroupedView,
  RenderEntry,
} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { ChatNode } from "../contract/chat-nodes.ts";
import type { ChatNodeStore } from "../contract/snapshot.ts";
import type { ChatViewSlotProps } from "../contract/slots.ts";
import type { ChatPresentationPolicy } from "../presentation-policy.ts";
import { LiveRunElapsed } from "./LiveRunElapsed.tsx";
import { RunningProgressNote } from "./RunningProgressNote.tsx";
import {
  deriveRunningFocus,
  findOpenTurnNumber,
  sameRunningFocusTarget,
  STREAMING_REPLY_IDLE_MS,
  streamingReplySignature,
  turnLocationOfNode,
  type RunningFocusTarget,
} from "./running-focus.ts";

export interface UseRunningFocusOptions {
  readonly running: boolean;
  readonly compacting?: boolean | undefined;
  readonly stale?: boolean | undefined;
  readonly entries: readonly RenderEntry[];
  readonly nodeStore: ChatNodeStore;
  readonly groupedView: ConversationGroupedView<"chat"> | undefined;
  readonly stepGrouping: ChatPresentationPolicy["stepGrouping"];
  readonly loadingSurfaceIds?: ReadonlySet<string> | undefined;
}

/**
 * Subscribe only to open-Turn (and trailing unscoped) node/group sources so
 * focus transitions react immediately while high-frequency streaming deltas
 * with an unchanged focus target cause zero extra parent re-renders.
 */
export function useRunningFocus({
  running,
  compacting,
  stale,
  entries,
  nodeStore,
  groupedView,
  stepGrouping,
  loadingSurfaceIds,
}: UseRunningFocusOptions): RunningFocusTarget {
  const isUiCardLoading = useMemo(
    () =>
      loadingSurfaceIds !== undefined && loadingSurfaceIds.size > 0
        ? (cardId: string) => loadingSurfaceIds.has(cardId)
        : undefined,
    [loadingSurfaceIds],
  );

  const idleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastReplySigRef = useRef<string | null>(null);
  const replyIdleRef = useRef<boolean>(false);

  const currentReplySig = running
    ? streamingReplySignature(entries, nodeStore, groupedView, stepGrouping)
    : null;
  const effectiveReplyIdle =
    currentReplySig !== null && currentReplySig === lastReplySigRef.current
      ? replyIdleRef.current
      : false;

  const computed = deriveRunningFocus({
    running,
    compacting,
    stale,
    entries,
    nodeStore,
    groupedView,
    stepGrouping,
    isUiCardLoading,
    replyIdle: effectiveReplyIdle,
  });

  const [liveTarget, setLiveTarget] = useState<RunningFocusTarget>(computed);
  const currentRef = useRef<RunningFocusTarget>(computed);

  // Synchronously reflect prop/structural changes without waiting for effects.
  const effectiveTarget = sameRunningFocusTarget(liveTarget, computed) ? liveTarget : computed;
  currentRef.current = effectiveTarget;

  const latestInputRef = useRef({
    running,
    compacting,
    stale,
    entries,
    nodeStore,
    groupedView,
    stepGrouping,
    isUiCardLoading,
  });
  latestInputRef.current = {
    running,
    compacting,
    stale,
    entries,
    nodeStore,
    groupedView,
    stepGrouping,
    isUiCardLoading,
  };

  const clearIdleTimer = useCallback((): void => {
    if (idleTimerRef.current !== null) {
      clearTimeout(idleTimerRef.current);
      idleTimerRef.current = null;
    }
  }, []);

  const scheduleIdleTimer = useCallback((): void => {
    clearIdleTimer();
    idleTimerRef.current = setTimeout(() => {
      idleTimerRef.current = null;
      const latest = latestInputRef.current;
      const liveSig = latest.running
        ? streamingReplySignature(
            latest.entries,
            latest.nodeStore,
            latest.groupedView,
            latest.stepGrouping,
          )
        : null;
      if (liveSig === null || liveSig !== lastReplySigRef.current) {
        return;
      }
      replyIdleRef.current = true;
      const next = deriveRunningFocus({
        running: latest.running,
        compacting: latest.compacting,
        stale: latest.stale,
        entries: latest.entries,
        nodeStore: latest.nodeStore,
        groupedView: latest.groupedView,
        stepGrouping: latest.stepGrouping,
        isUiCardLoading: latest.isUiCardLoading,
        replyIdle: true,
      });
      if (!sameRunningFocusTarget(currentRef.current, next)) {
        currentRef.current = next;
        setLiveTarget(next);
      }
    }, STREAMING_REPLY_IDLE_MS);
  }, [clearIdleTimer]);

  const reconcileReplyIdle = useCallback(
    (nextSig: string | null, isRunning: boolean): void => {
      if (!isRunning || nextSig === null) {
        lastReplySigRef.current = null;
        replyIdleRef.current = false;
        clearIdleTimer();
        return;
      }
      if (nextSig !== lastReplySigRef.current) {
        lastReplySigRef.current = nextSig;
        replyIdleRef.current = false;
        scheduleIdleTimer();
        return;
      }
      if (!replyIdleRef.current && idleTimerRef.current === null) {
        scheduleIdleTimer();
      }
    },
    [clearIdleTimer, scheduleIdleTimer],
  );

  useEffect(() => () => clearIdleTimer(), [clearIdleTimer]);

  useEffect(() => {
    if (!sameRunningFocusTarget(liveTarget, effectiveTarget)) {
      setLiveTarget(effectiveTarget);
    }
    reconcileReplyIdle(currentReplySig, running);
  }, [currentReplySig, effectiveTarget, liveTarget, reconcileReplyIdle, running]);

  useEffect(() => {
    const openTurn = findOpenTurnNumber(entries, nodeStore, groupedView);
    if (!running && openTurn === undefined && (loadingSurfaceIds?.size ?? 0) === 0) {
      return;
    }

    const unsubscribers = new Map<string, () => void>();
    const syncMemberSubscriptions = (): void => {
      const wantedKeys = new Set<string>();
      for (const entry of entries) {
        if (entry.kind === "node") {
          const node = nodeStore.get(entry.key) as ChatNode | undefined;
          const turn = turnLocationOfNode(node);
          if (turn === undefined || (openTurn !== undefined && turn.turn === openTurn)) {
            wantedKeys.add(`node:${entry.key}`);
          }
          continue;
        }
        const group = groupedView?.groupSource(entry.key)?.getSnapshot();
        if (group === undefined) continue;
        const firstKey = group.members[0]?.key;
        const turn =
          firstKey === undefined
            ? undefined
            : turnLocationOfNode(nodeStore.get(firstKey) as ChatNode | undefined);
        if (openTurn !== undefined && turn?.turn === openTurn) {
          wantedKeys.add(`group:${entry.key}`);
          for (const member of group.members) {
            wantedKeys.add(`node:${member.key}`);
          }
        }
      }

      for (const [id, unsub] of unsubscribers) {
        if (!wantedKeys.has(id)) {
          unsub();
          unsubscribers.delete(id);
        }
      }
      for (const id of wantedKeys) {
        if (unsubscribers.has(id)) continue;
        if (id.startsWith("group:")) {
          const groupKey = id.slice(6) as Parameters<
            NonNullable<ConversationGroupedView<"chat">>["groupSource"]
          >[0];
          const source = groupedView?.groupSource(groupKey);
          if (source !== undefined) {
            unsubscribers.set(id, source.subscribe(onSourceChange));
          }
        } else {
          const nodeKey = id.slice(5);
          const source = nodeStore.source(nodeKey);
          unsubscribers.set(id, source.subscribe(onSourceChange));
        }
      }
    };

    const onSourceChange = (): void => {
      syncMemberSubscriptions();
      const latest = latestInputRef.current;
      const liveSig = latest.running
        ? streamingReplySignature(
            latest.entries,
            latest.nodeStore,
            latest.groupedView,
            latest.stepGrouping,
          )
        : null;
      reconcileReplyIdle(liveSig, latest.running);
      const next = deriveRunningFocus({
        running: latest.running,
        compacting: latest.compacting,
        stale: latest.stale,
        entries: latest.entries,
        nodeStore: latest.nodeStore,
        groupedView: latest.groupedView,
        stepGrouping: latest.stepGrouping,
        isUiCardLoading: latest.isUiCardLoading,
        replyIdle: replyIdleRef.current,
      });
      if (!sameRunningFocusTarget(currentRef.current, next)) {
        currentRef.current = next;
        setLiveTarget(next);
      }
    };

    syncMemberSubscriptions();
    return () => {
      for (const unsub of unsubscribers.values()) unsub();
      unsubscribers.clear();
    };
  }, [entries, groupedView, loadingSurfaceIds, nodeStore, reconcileReplyIdle, running]);

  return effectiveTarget;
}

export interface ChatRunningFocusContextValue {
  readonly focus: RunningFocusTarget;
  /** Inline static elapsed counter attached outside TextShimmer on the active focus row. */
  readonly elapsedMeta: ReactNode;
  /** Quiet static heartbeat note attached below the active focus row when RunningStatus yields. */
  readonly heartbeatNote: ReactNode;
}

const ChatRunningFocusContext = createContext<ChatRunningFocusContextValue | null>(null);

export interface ChatRunningFocusProviderProps {
  readonly focus: RunningFocusTarget;
  readonly startTime: number | undefined;
  readonly progress?: NativeThreadProgress | null | undefined;
  readonly stale?: boolean | undefined;
  readonly t: ChatViewSlotProps["t"];
  readonly children: ReactNode;
}

/** Provide derived single-focus ownership, inline elapsed timer, and heartbeat note to transcript seats. */
export function ChatRunningFocusProvider({
  focus,
  startTime,
  progress,
  stale = false,
  t,
  children,
}: ChatRunningFocusProviderProps): ReactNode {
  const elapsedMeta = useMemo(
    () => (startTime === undefined ? null : <LiveRunElapsed startTime={startTime} t={t} />),
    [startTime, t],
  );
  const heartbeatNote = useMemo(
    () =>
      progress == null ? null : <RunningProgressNote progress={progress} stale={stale} t={t} />,
    [progress, stale, t],
  );
  const value = useMemo<ChatRunningFocusContextValue>(
    () => ({ focus, elapsedMeta, heartbeatNote }),
    [focus, elapsedMeta, heartbeatNote],
  );
  return (
    <ChatRunningFocusContext.Provider value={value}>{children}</ChatRunningFocusContext.Provider>
  );
}

/** Read the enclosing transcript's single-focus assignment, or `null` outside ChatView/ReadOnlyChatView. */
export function useChatRunningFocus(): ChatRunningFocusContextValue | null {
  return useContext(ChatRunningFocusContext);
}
