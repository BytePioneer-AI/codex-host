import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { createSnapshotStore, type ObservableSnapshot } from "@deepseek-ai/dsh-client-store";
import type {
  ConversationBinding,
  GroupKey,
  InputState,
  RenderMessageImages,
  RenderEntry,
  UiConversation,
} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type {
  SessionEventSource,
  SessionEventLikeEntry,
  SessionEventWindow,
  SessionSnapshot,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type { ChatPresentationPolicy } from "../presentation-policy.ts";
import type { Context } from "@deepseek-ai/cordis";
import type {
  PropsLocale,
  PropsRuntime,
  RenderOpts,
  ScopedStandardSourceBinding,
  StandardSourceBinding,
} from "@deepseek-ai/dsh-client-ui-slots";
import type { MarkdownLinkResolver } from "@deepseek-ai/dsh-client-ui-primitives";
import { SessionId } from "@deepseek-ai/dsh-session/types";
import { EMPTY_CHAT_SNAPSHOT, type ChatSnapshot } from "../contract/snapshot.ts";
import type {
  ChatNodeOwnerProps,
  ChatViewSlotProps,
  ReadOnlyChatOwnerProps,
  UsePresentation,
} from "../contract/slots.ts";
import type { ChatStoreState, TurnProcessViewEntry } from "../contract/store.ts";
import type { NS } from "../locale.ts";
import { usePreviewScroll } from "./use-preview-scroll.ts";
import {
  captureReadOnlyReadingPosition,
  restoreReadOnlyReadingPosition,
  useReadOnlyScroll,
  type ReadOnlyReadingPosition,
} from "./use-read-only-scroll.ts";
import {
  useReadOnlyVirtualizer,
  type ReadOnlyScrollController,
} from "./use-read-only-virtualizer.ts";
import { useAssistantReplyHoverReveal } from "./assistant-reply-hover.ts";
import { ChatGroupSeat } from "./ChatGroupSeat.tsx";
import { ChatMarkdown } from "./ChatMarkdown.tsx";
import { ChatNodeSeat } from "./ChatNodeSeat.tsx";
import { ChatNodeList } from "./ChatRows.tsx";
import { isCompletedAnswerHost, SelectionActions } from "./SelectionActions.tsx";
import { SideChatTurnNavigator } from "./SideChatTurnNavigator.tsx";
import { RunningStatus } from "./RunningStatus.tsx";
import { buildVirtualRows, type ChatVirtualRow } from "./virtual-rows.ts";
import { ChatVirtualStateContext, ChatVirtualUiState } from "./virtual-state-context.tsx";
import css from "./ChatView.module.css";

const EMPTY_INPUT_STATE: InputState = {
  draft: "",
  attachmentIds: [],
  draftRev: 0,
  phase: "plain",
  occurrences: [],
  queue: [],
  responseAnnotations: [],
};
const EMPTY_INPUT_SOURCE: ObservableSnapshot<InputState> = {
  getSnapshot: () => EMPTY_INPUT_STATE,
  subscribe: () => () => {},
};
const EMPTY_PENDING: readonly never[] = [];
const NOOP_FILE = (): void => {};
const NOOP_SKILL = (): void => {};
const EMPTY_MENTIONS = (): undefined => undefined;
const NOOP_SUBSCRIBE = (): (() => void) => () => {};

function makeSessionState(id: string, running: boolean): SessionSnapshot {
  return {
    sessionId: SessionId(id),
    blank: false,
    lastAgentError: null,
    promptError: null,
    promptAttempted: false,
    awaitingFirstTurn: false,
    openState: "open",
    openError: null,
    running,
    hasMore: false,
    loadingOlder: false,
    olderError: null,
    subagent: null,
    removed: false,
    pendingSubmissions: [],
  };
}

export interface ReadOnlyChatInjected {
  readonly showTurnNavigation?: boolean;
  readonly uiConversation: UiConversation;
  readonly ScopeBindingProvider: (props: {
    binding: StandardSourceBinding;
    children: ReactNode;
  }) => ReactNode;
  readonly renderDeclaredSlot: (
    slotKey: string,
    ownerProps?: object,
    opts?: RenderOpts,
  ) => ReactNode;
  readonly presentation: ObservableSnapshot<ChatPresentationPolicy>;
  readonly resolveLink?: MarkdownLinkResolver | undefined;
  readonly openExternalLink: (url: string) => void;
  readonly openFile?: ChatNodeOwnerProps["openFile"];
  readonly openLinkInSidebar?: (url: string) => boolean;
}

export type ReadOnlyChatViewProps = ReadOnlyChatOwnerProps &
  ReadOnlyChatInjected &
  PropsLocale<typeof NS>;

/**
 * Read-only transcript view reusing the main conversation's `ChatNodeSeat`,
 * `ChatGroupSeat`, `ChatMarkdown`, `RunningStatus`, and all registered
 * `conversation.chat.node` / `tool.call.toolview` / `conversation.message.images`
 * renderers inside an isolated `ScopeBindingProvider`, with row-level
 * virtualization for bounded scroll hosts.
 */
export function ReadOnlyChatView(props: ReadOnlyChatViewProps): ReactNode {
  return <SnapshotTranscript key={props.readOnlyId} {...props} />;
}

function SnapshotTranscript({ events, ...props }: ReadOnlyChatViewProps) {
  const toWindowEntries = (
    list: ReadOnlyChatOwnerProps["events"],
  ): readonly SessionEventLikeEntry[] => list.map((event) => ({ type: "event", event }));
  const revisionRef = useRef(1);
  const [feed] = useState(() => {
    const initialEntries = toWindowEntries(events);
    return createSnapshotStore<SessionEventWindow>({
      entries: initialEntries,
      hasMore: false,
      revision: 1,
      change: { kind: "replace", entries: initialEntries },
    });
  });
  const committedEventsRef = useRef(events);
  useLayoutEffect(() => {
    if (committedEventsRef.current === events) return;
    committedEventsRef.current = events;
    revisionRef.current += 1;
    const nextEntries = toWindowEntries(events);
    feed.set({
      entries: nextEntries,
      hasMore: false,
      revision: revisionRef.current,
      change: { kind: "replace", entries: nextEntries },
    });
  }, [events, feed]);
  return <ReadOnlyChatViewInner {...props} feed={feed} />;
}

export interface SessionPreviewInjected extends ReadOnlyChatInjected {
  readonly source: SessionEventSource;
  readonly loadImage: ReadOnlyChatOwnerProps["loadImage"];
  readonly loadTurnDiffs?: ReadOnlyChatOwnerProps["loadTurnDiffs"];
  readonly loadOlder: () => Promise<void>;
}

/** The real Session owns history and stream deltas. The isolated view owns only presentation. */
export function ReadOnlySessionPreview({
  useSession,
  useProjection,
  sessionId,
  useSessions,
  source,
  loadOlder,
  empty,
  unavailable,
  loading,
  t,
  ...props
}: PropsRuntime<"conversation.chat.preview"> & SessionPreviewInjected & PropsLocale<typeof NS>) {
  const state = useSession((s) => s);
  const cwd = useSessions((s) => s.byId[sessionId]?.cwd);
  const times = useProjection("codexhostTurnTimes");
  const changes = useProjection("codexhostTurnChanges");
  const historyError = useProjection("remoteHistoryError");
  if (state.removed || state.openState === "error" || historyError) return unavailable;
  if (state.openState !== "open" && !source.getSnapshot().entries.length) return loading;
  return (
    <ReadOnlyChatViewInner
      {...props}
      key={sessionId}
      readOnlyId={`readonly:preview:${sessionId}`}
      feed={source}
      live
      autoLoadOlder={!state.olderError}
      running={state.running}
      cwd={cwd}
      turnTimes={times}
      turnChanges={changes}
      hasOlder={state.hasMore}
      loadingOlder={state.loadingOlder}
      loadOlderLabel={state.olderError ? t("chat.retryOlder") : t("chat.loadOlder")}
      onLoadOlder={loadOlder}
      empty={empty}
      t={t}
    />
  );
}

type TranscriptProps = Omit<ReadOnlyChatViewProps, "events"> & {
  readonly feed: SessionEventSource;
  readonly live?: boolean;
  readonly autoLoadOlder?: boolean;
};

function ReadOnlyChatViewInner({ feed, ...props }: TranscriptProps): ReactNode {
  const { uiConversation, readOnlyId } = props;
  const [attached, setAttached] = useState<{
    readonly binding: ConversationBinding;
    readonly uiConversation: UiConversation;
    readonly feed: SessionEventSource;
    readonly readOnlyId: string;
  }>();
  // A live preview subscribes to a shared source. Attach only after commit, so
  // a suspended or discarded render cannot leave a hidden listener behind.
  useLayoutEffect(() => {
    const binding = uiConversation.createDetachedBinding(feed, readOnlyId);
    setAttached({ binding, uiConversation, feed, readOnlyId });
    return () => binding.dispose();
  }, [uiConversation, feed, readOnlyId]);
  const binding =
    attached &&
    attached.uiConversation === uiConversation &&
    attached.feed === feed &&
    attached.readOnlyId === readOnlyId
      ? attached.binding
      : undefined;
  return binding ? <BoundTranscript {...props} feed={feed} detached={binding} /> : null;
}

function BoundTranscript({
  detached,
  readOnlyId,
  feed,
  live,
  autoLoadOlder,
  showTurnNavigation,
  turnIds,
  readingKey,
  running,
  cwd,
  turnTimes,
  turnChanges,
  loadTurnDiffs,
  bringToMain,
  onQuoteSelection,
  loadImage,
  topBanner,
  hasOlder,
  loadingOlder,
  loadOlderLabel,
  loadingOlderLabel,
  onLoadOlder,
  empty,
  uiConversation,
  ScopeBindingProvider,
  renderDeclaredSlot,
  presentation,
  resolveLink,
  openExternalLink,
  openLinkInSidebar,
  openFile = NOOP_FILE,
  t,
}: TranscriptProps & { readonly detached: ConversationBinding }): ReactNode {
  const virtualUiState = useMemo(() => new ChatVirtualUiState(), [readOnlyId]);
  const [sessionStore] = useState(() => createSnapshotStore(makeSessionState(readOnlyId, running)));
  const [turnTimesStore] = useState(() =>
    createSnapshotStore<
      | Readonly<Record<string, { readonly start: number | null; readonly end: number | null }>>
      | undefined
    >(turnTimes),
  );
  const [turnChangesStore] = useState(() =>
    createSnapshotStore<Readonly<Record<string, readonly unknown[]>> | undefined>(turnChanges),
  );
  const [localStore] = useState(() => createSnapshotStore<ChatStoreState>({ turnProcesses: [] }));
  const previousTurnIds = useRef(turnIds);
  const pendingOlderTurnAnchorRef = useRef<ReadOnlyReadingPosition | null>(null);
  const scrollControllerRef = useRef<ReadOnlyScrollController | null>(null);

  useLayoutEffect(() => {
    const previous = previousTurnIds.current;
    previousTurnIds.current = turnIds;
    if (!previous || !turnIds || previous === turnIds) return;
    const { turnProcesses } = localStore.getSnapshot();
    if (turnProcesses.length > 0) {
      const currentTurns = new Map(turnIds.map((id, index) => [id, index + 1]));
      const next: TurnProcessViewEntry[] = [];
      for (const entry of turnProcesses) {
        const id = previous[entry.turn - 1];
        const turn = id === undefined ? undefined : currentTurns.get(id);
        if (turn !== undefined) next.push(turn === entry.turn ? entry : { ...entry, turn });
      }
      if (
        next.length !== turnProcesses.length ||
        next.some((entry, index) => entry !== turnProcesses[index])
      ) {
        localStore.set({ turnProcesses: next });
      }
    }

    // Preserve reading position after manual "Load older" prepends in snapshot views.
    const pendingAnchor = pendingOlderTurnAnchorRef.current;
    if (pendingAnchor !== null && turnIds.length > previous.length) {
      pendingOlderTurnAnchorRef.current = null;
      restoreReadOnlyReadingPosition(scrollControllerRef.current, turnIds, pendingAnchor);
    }
  }, [localStore, turnIds]);

  // Sync incoming props into detached observable stores before paint.
  const committedRunningRef = useRef(running);
  const committedTimesRef = useRef(turnTimes);
  const committedChangesRef = useRef(turnChanges);
  useLayoutEffect(() => {
    if (committedRunningRef.current !== running) {
      committedRunningRef.current = running;
      sessionStore.set(makeSessionState(readOnlyId, running));
    }
    if (committedTimesRef.current !== turnTimes) {
      committedTimesRef.current = turnTimes;
      turnTimesStore.set(turnTimes);
    }
    if (committedChangesRef.current !== turnChanges) {
      committedChangesRef.current = turnChanges;
      turnChangesStore.set(turnChanges);
    }
  }, [readOnlyId, running, turnTimes, turnChanges, sessionStore, turnTimesStore, turnChangesStore]);

  const rawChatTarget = detached.target("chat");
  const chatSource = useMemo<ObservableSnapshot<ChatSnapshot>>(
    () => ({
      getSnapshot: () =>
        (rawChatTarget.getSnapshot() as ChatSnapshot | undefined) ?? EMPTY_CHAT_SNAPSHOT,
      subscribe: (listener) => rawChatTarget.subscribe(listener),
    }),
    [rawChatTarget],
  );
  const conversationSource = detached.snapshot;

  const chatSnapshot = useSyncExternalStore(
    chatSource.subscribe,
    chatSource.getSnapshot,
    chatSource.getSnapshot,
  ) as ChatSnapshot;
  const conversationSnapshot = useSyncExternalStore(
    conversationSource.subscribe,
    conversationSource.getSnapshot,
    conversationSource.getSnapshot,
  );
  const chatStoreState = useSyncExternalStore(
    localStore.subscribe,
    localStore.getSnapshot,
    localStore.getSnapshot,
  );
  const presentationSnapshot = useSyncExternalStore(
    presentation.subscribe,
    presentation.getSnapshot,
    presentation.getSnapshot,
  );
  const groupedView = conversationSnapshot.views.grouped("chat");
  const entries: readonly RenderEntry[] = groupedView?.entries ?? [];
  const hasOlderButton = Boolean(hasOlder && onLoadOlder);

  const rows = useMemo(
    () =>
      buildVirtualRows({
        sessionId: readOnlyId,
        entries,
        nodeStore: chatSnapshot.nodes,
        groupedView,
        chatStoreState,
        foldCompleted: presentationSnapshot.foldCompletedTurns,
        pendingInputs: EMPTY_PENDING,
        lastInputTurn: undefined,
        showHandoffDivider: false,
        showEditRecovery: false,
        showRewindError: false,
        showRunningStatus: running,
        showSyncing: false,
        hasTopChrome: false,
        isGroupOpen: (groupKey) => virtualUiState.isGroupOpen(groupKey),
      }),
    [
      readOnlyId,
      entries,
      chatSnapshot.nodes,
      groupedView,
      chatStoreState,
      presentationSnapshot.foldCompletedTurns,
      running,
      virtualUiState,
    ],
  );

  const listRef = useRef<HTMLDivElement>(null);
  const columnRef = useRef<HTMLDivElement>(null);
  const topChromeRef = useRef<HTMLDivElement>(null);
  const isFollowingTailRef = useRef(live === true);

  const scrollController = useReadOnlyVirtualizer({
    readOnlyId,
    rows,
    listRef,
    columnRef,
    topChromeRef,
    hasTopChrome: hasOlderButton || Boolean(topBanner),
    isFollowingTailRef: live ? isFollowingTailRef : undefined,
  });
  scrollControllerRef.current = scrollController;

  const frameRef = useReadOnlyScroll(
    uiConversation,
    readingKey,
    previousTurnIds,
    rows.length > 0,
    listRef,
    scrollControllerRef,
  );

  const usePresentation = useMemo<UsePresentation>(
    () =>
      function useReadOnlyPresentation(selector) {
        const snap = useSyncExternalStore(
          presentation.subscribe,
          presentation.getSnapshot,
          presentation.getSnapshot,
        );
        return selector(snap);
      },
    [presentation],
  );

  const useStore = useMemo<ChatViewSlotProps["useStore"]>(
    () =>
      function useReadOnlyStore(selector) {
        const snap = useSyncExternalStore(
          localStore.subscribe,
          localStore.getSnapshot,
          localStore.getSnapshot,
        );
        return selector(snap);
      },
    [localStore],
  );

  const actions = useMemo<ChatViewSlotProps["actions"]>(
    () => ({
      setTurnProcessOpen: (turn: number, answerStep: number, open: boolean) => {
        const prev = localStore.getSnapshot();
        const nextList = [...prev.turnProcesses];
        const index = nextList.findIndex((entry) => entry.turn === turn);
        if (!open) {
          if (index >= 0) nextList.splice(index, 1);
        } else {
          const entry: TurnProcessViewEntry = { turn, answerStep };
          if (index < 0) nextList.push(entry);
          else nextList[index] = entry;
        }
        localStore.set({ turnProcesses: nextList });
      },
    }),
    [localStore],
  );

  const useChatNode = useMemo<ChatViewSlotProps["useChatNode"]>(
    () =>
      function useReadOnlyChatNode(key, selector = (value) => value) {
        const source = chatSource.getSnapshot().nodes.source(key);
        const snap = useSyncExternalStore(
          source ? source.subscribe : NOOP_SUBSCRIBE,
          () => (source ? source.getSnapshot() : undefined),
          () => (source ? source.getSnapshot() : undefined),
        );
        return selector(snap as never);
      } as ChatViewSlotProps["useChatNode"],
    [chatSource],
  );

  const useChatNodeProcess = useMemo<ChatViewSlotProps["useChatNodeProcess"]>(
    () =>
      function useReadOnlyChatNodeProcess(key, selector = (value) => value) {
        const source = chatSource.getSnapshot().nodes.processSource(key);
        const snap = useSyncExternalStore(
          source ? source.subscribe : NOOP_SUBSCRIBE,
          () => (source ? source.getSnapshot() : undefined),
          () => (source ? source.getSnapshot() : undefined),
        );
        return selector(snap as never);
      } as ChatViewSlotProps["useChatNodeProcess"],
    [chatSource],
  );

  const useChatGroup = useMemo<ChatViewSlotProps["useChatGroup"]>(
    () =>
      function useReadOnlyChatGroup(key, selector = (value) => value) {
        const source = conversationSource
          .getSnapshot()
          .views.grouped("chat")
          ?.groupSource(key as GroupKey);
        const snap = useSyncExternalStore(
          source ? source.subscribe : NOOP_SUBSCRIBE,
          () => (source ? source.getSnapshot() : undefined),
          () => (source ? source.getSnapshot() : undefined),
        );
        return selector(snap as never);
      } as ChatViewSlotProps["useChatGroup"],
    [conversationSource],
  );

  const scopeCtx = useMemo(() => {
    const cleanups = new Set<() => void>();
    const ctxLike = {
      effect(fn: () => (() => void) | void) {
        const stop = fn();
        if (typeof stop === "function") cleanups.add(stop);
        return () => {
          if (typeof stop === "function") {
            cleanups.delete(stop);
            stop();
          }
        };
      },
    };
    return {
      ctx: ctxLike as unknown as Context,
      dispose() {
        for (const stop of cleanups) stop();
        cleanups.clear();
      },
    };
  }, [readOnlyId]);
  useEffect(() => () => scopeCtx.dispose(), [scopeCtx]);

  const readOnlyScope = useMemo<ScopedStandardSourceBinding>(
    () => ({
      key: readOnlyId,
      ctx: scopeCtx.ctx,
      hooks: {
        chat: chatSource,
        conversation: conversationSource,
        session: sessionStore,
        input: EMPTY_INPUT_SOURCE,
      },
      keyedHooks: {
        projection: (key: string) => {
          if (key === "codexhostTurnTimes") return turnTimesStore;
          if (key === "codexhostTurnChanges") return turnChangesStore;
          return undefined;
        },
      },
      props: {
        sessionId: SessionId(readOnlyId),
        inputActions: undefined,
      },
    }),
    [
      readOnlyId,
      scopeCtx,
      chatSource,
      conversationSource,
      sessionStore,
      turnTimesStore,
      turnChangesStore,
    ],
  );

  const renderSlot = useMemo(
    () =>
      ((key: string, owner?: object, opts?: RenderOpts) =>
        renderDeclaredSlot(key, owner, opts)) as ChatViewSlotProps["renderSlot"],
    [renderDeclaredSlot],
  );

  const renderMessageImages = useCallback<RenderMessageImages>(
    (owner) => renderDeclaredSlot("conversation.message.images", { ...owner, loadImage }),
    [loadImage, renderDeclaredSlot],
  );

  const handleLoadOlderClick = useCallback(() => {
    if (!onLoadOlder) return;
    if (!live && listRef.current !== null && listRef.current.scrollTop > 0) {
      pendingOlderTurnAnchorRef.current = captureReadOnlyReadingPosition(
        listRef.current,
        scrollControllerRef.current,
        previousTurnIds.current,
      );
    } else {
      pendingOlderTurnAnchorRef.current = null;
    }
    onLoadOlder();
  }, [live, onLoadOlder]);

  useAssistantReplyHoverReveal(columnRef, readOnlyId);
  const previewScroll = usePreviewScroll(
    listRef,
    columnRef,
    live ? feed : undefined,
    onLoadOlder,
    !!(autoLoadOlder && hasOlder && !loadingOlder),
    loadingOlder === true,
    scrollControllerRef,
    isFollowingTailRef,
  );

  useLayoutEffect(() => {
    if (!live) return;
    previewScroll.notifyLayout();
  }, [live, previewScroll, rows.length, scrollController.totalSize, scrollController.virtualized]);

  const navigation = showTurnNavigation ? chatSnapshot.navigation.items() : undefined;
  const runningStartTime = useMemo(() => {
    if (!running) return undefined;
    const latestTurn = chatSnapshot.timeline.turnOrder.at(-1);
    if (latestTurn === undefined) return Date.now();
    const start = turnTimes?.[String(latestTurn)]?.start;
    return typeof start === "number" ? start : Date.now();
  }, [running, chatSnapshot.timeline.turnOrder, turnTimes]);

  const renderVirtualRowContent = (row: ChatVirtualRow): ReactNode => {
    switch (row.kind) {
      case "node":
        return (
          <ChatNodeSeat
            nodeKey={row.nodeKey}
            {...(row.groupPart === undefined ? {} : { groupPart: row.groupPart })}
            actionsReveal={
              (row.nodeKind === "user" || row.nodeKind === "steering") && !row.isLatestUserInput
                ? "hover"
                : undefined
            }
            readOnly={true}
            nodeStore={chatSnapshot.nodes}
            useChatNode={useChatNode}
            useChatNodeProcess={useChatNodeProcess}
            usePresentation={usePresentation}
            useStore={useStore}
            actions={actions}
            cwd={cwd}
            openFile={openFile}
            openSkill={NOOP_SKILL}
            inspectCall={undefined}
            forkAt={undefined}
            handoffAt={undefined}
            bringToMain={bringToMain}
            loadTurnDiffs={loadTurnDiffs}
            messageEditing={undefined}
            messageRewind={undefined}
            loadImage={loadImage}
            renderMessageImages={renderMessageImages}
            fileMentions={EMPTY_MENTIONS}
            renderSlot={renderSlot}
            t={t}
          />
        );
      case "group":
        return (
          <ChatGroupSeat
            groupKey={row.groupKey}
            useChatGroup={useChatGroup}
            readOnly={true}
            nodeStore={chatSnapshot.nodes}
            useChatNode={useChatNode}
            useChatNodeProcess={useChatNodeProcess}
            usePresentation={usePresentation}
            useStore={useStore}
            actions={actions}
            cwd={cwd}
            openFile={openFile}
            openSkill={NOOP_SKILL}
            inspectCall={undefined}
            forkAt={undefined}
            handoffAt={undefined}
            bringToMain={bringToMain}
            loadTurnDiffs={loadTurnDiffs}
            messageEditing={undefined}
            messageRewind={undefined}
            loadImage={loadImage}
            renderMessageImages={renderMessageImages}
            fileMentions={EMPTY_MENTIONS}
            renderSlot={renderSlot}
            t={t}
          />
        );
      case "running":
        return (
          <RunningStatus
            startTime={runningStartTime}
            compacting={undefined}
            stale={false}
            showDivider={row.showRunningDivider}
            t={t}
          />
        );
      default:
        return null;
    }
  };

  const virtualized = scrollController.virtualized;
  const virtualItems = virtualized ? scrollController.virtualizer.getVirtualItems() : [];
  const firstItem = virtualItems[0];
  const lastItem = virtualItems.at(-1);
  const beforeOffset =
    firstItem === undefined ? 0 : firstItem.start - scrollController.scrollMargin;
  const beforeSpacerHeight = Math.max(0, beforeOffset);
  const negativeLeadMargin = beforeOffset < 0 ? beforeOffset : 0;
  const afterSpacerHeight = Math.max(
    0,
    scrollController.totalSize -
      ((lastItem?.end ?? scrollController.scrollMargin) - scrollController.scrollMargin),
  );

  const olderButton = hasOlderButton ? (
    <div className={css.older}>
      <button type="button" disabled={loadingOlder === true} onClick={handleLoadOlderClick}>
        {loadingOlder
          ? (loadingOlderLabel ?? t("chat.loadingOlder"))
          : (loadOlderLabel ?? t("chat.scrollOlder"))}
      </button>
    </div>
  ) : null;

  return (
    <ScopeBindingProvider binding={readOnlyScope}>
      <ChatVirtualStateContext.Provider value={virtualUiState}>
        <div
          ref={frameRef}
          className={css.frame}
          data-chat-virtualized={virtualized ? "" : undefined}
        >
          <div className={css.root}>
            <div
              ref={listRef}
              className={css.scroll}
              data-session-preview-scroll={live ? "" : undefined}
            >
              <div ref={columnRef} className={css.column} data-chat-flow="">
                {virtualized ? (
                  <>
                    <div ref={topChromeRef} className={css.topChrome}>
                      {topBanner}
                      {olderButton}
                    </div>
                    <ChatMarkdown
                      key={readOnlyId}
                      openExternalLink={openExternalLink}
                      openLinkInSidebar={openLinkInSidebar}
                      hideLocalFileActions={true}
                      resolveLink={resolveLink}
                      openFile={openFile}
                      t={t}
                    >
                      {beforeSpacerHeight > 0 && (
                        <div
                          style={{ height: beforeSpacerHeight, flex: "none" }}
                          data-virtual-spacer="before"
                          aria-hidden="true"
                        />
                      )}
                      {virtualItems.map((vItem, idx) => {
                        const row = rows[vItem.index];
                        if (row === undefined) return null;
                        const prevItem = idx > 0 ? virtualItems[idx - 1] : undefined;
                        const gapHeight =
                          prevItem === undefined ? 0 : Math.max(0, vItem.start - prevItem.end);
                        return (
                          <Fragment key={vItem.key}>
                            {gapHeight > 0 && (
                              <div
                                style={{ height: gapHeight, flex: "none" }}
                                data-virtual-spacer="gap"
                                aria-hidden="true"
                              />
                            )}
                            <div
                              data-index={vItem.index}
                              ref={scrollController.virtualizer.measureElement}
                              className={css.virtualRow}
                              style={
                                row.gapBefore > 0 || (idx === 0 && negativeLeadMargin < 0)
                                  ? {
                                      ...(row.gapBefore > 0 ? { paddingTop: row.gapBefore } : {}),
                                      ...(idx === 0 && negativeLeadMargin < 0
                                        ? { marginTop: negativeLeadMargin }
                                        : {}),
                                    }
                                  : undefined
                              }
                            >
                              {renderVirtualRowContent(row)}
                            </div>
                          </Fragment>
                        );
                      })}
                      <div
                        style={{ height: afterSpacerHeight, flex: "none" }}
                        data-virtual-spacer="after"
                        aria-hidden="true"
                      />
                    </ChatMarkdown>
                  </>
                ) : (
                  <>
                    {topBanner}
                    {olderButton}
                    {entries.length === 0 && !running ? (
                      empty
                    ) : (
                      <ChatMarkdown
                        key={readOnlyId}
                        openExternalLink={openExternalLink}
                        openLinkInSidebar={openLinkInSidebar}
                        hideLocalFileActions={true}
                        resolveLink={resolveLink}
                        openFile={openFile}
                        t={t}
                      >
                        <ChatNodeList
                          entries={entries}
                          pendingInputs={EMPTY_PENDING}
                          lastInputTurn={undefined}
                          readOnly={true}
                          nodeStore={chatSnapshot.nodes}
                          useChatGroup={useChatGroup}
                          useChatNode={useChatNode}
                          useChatNodeProcess={useChatNodeProcess}
                          usePresentation={usePresentation}
                          useStore={useStore}
                          actions={actions}
                          cwd={cwd}
                          openFile={openFile}
                          openSkill={NOOP_SKILL}
                          inspectCall={undefined}
                          forkAt={undefined}
                          handoffAt={undefined}
                          bringToMain={bringToMain}
                          loadTurnDiffs={loadTurnDiffs}
                          messageEditing={undefined}
                          messageRewind={undefined}
                          loadImage={loadImage}
                          renderMessageImages={renderMessageImages}
                          fileMentions={EMPTY_MENTIONS}
                          renderSlot={renderSlot}
                          t={t}
                        />
                      </ChatMarkdown>
                    )}
                    {running ? (
                      <RunningStatus
                        startTime={runningStartTime}
                        compacting={undefined}
                        stale={false}
                        t={t}
                      />
                    ) : null}
                  </>
                )}
              </div>
            </div>
          </div>
          {onQuoteSelection !== undefined && (
            <SelectionActions
              key={readOnlyId}
              labels={{
                addToChat: t("selection.addToChat"),
                comment: t("selection.comment"),
                placeholder: t("selection.commentPlaceholder"),
                submit: t("selection.commentSubmit"),
                cancel: t("message.edit.cancel"),
                unavailable: t("selection.commentUnavailable"),
              }}
              canAdd={isCompletedAnswerHost}
              canComment={isCompletedAnswerHost}
              onAdd={(draft, host) =>
                isCompletedAnswerHost(host) &&
                onQuoteSelection({
                  text: draft.text,
                  ...(draft.annotation !== undefined ? { annotation: draft.annotation } : {}),
                })
              }
              container={columnRef}
            />
          )}
          {navigation && navigation.length >= 2 && (
            <SideChatTurnNavigator
              key={turnIds?.[0]}
              listRef={listRef}
              columnRef={columnRef}
              scrollControllerRef={scrollControllerRef}
              turns={navigation}
              t={t}
            />
          )}
        </div>
      </ChatVirtualStateContext.Provider>
    </ScopeBindingProvider>
  );
}
