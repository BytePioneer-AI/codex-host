import {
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
  RenderEntry,
  UiConversation,
} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type {
  SessionEventLikeEntry,
  SessionEventWindow,
  SessionState,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type { InputState } from "@deepseek-ai/dsh-client-ui-input/client";
import type { Context } from "@deepseek-ai/cordis";
import type {
  PropsLocale,
  RenderOpts,
  ScopedStandardSourceBinding,
  StandardSourceBinding,
} from "@deepseek-ai/dsh-client-ui-slots";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { EMPTY_CHAT_SNAPSHOT, type ChatSnapshot } from "../contract/snapshot.ts";
import type {
  ChatNodeOwnerProps,
  ChatViewSlotProps,
  ReadOnlyChatOwnerProps,
  RenderMessageImages,
  UsePresentation,
} from "../contract/slots.ts";
import type { ChatStoreState, TurnProcessViewEntry } from "../contract/store.ts";
import type { NS } from "../locale.ts";
import { useReadOnlyScroll } from "./use-read-only-scroll.ts";
import { ChatMarkdown } from "./ChatMarkdown.tsx";
import { ChatNodeList } from "./ChatRows.tsx";
import { SideChatTurnNavigator } from "./SideChatTurnNavigator.tsx";
import { RunningStatus } from "./RunningStatus.tsx";
import css from "./ChatView.module.css";

const EMPTY_INPUT_STATE: InputState = {
  value: "",
  attachments: [],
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

function makeSessionState(running: boolean): SessionState {
  return {
    openState: "open",
    openError: null,
    running,
    hasMore: false,
    loadingOlder: false,
    olderError: null,
    subagent: null,
    removed: false,
    pendingSubmissions: [],
  } as unknown as SessionState;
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
  readonly presentation: ObservableSnapshot<
    import("../contract/presentation.ts").ChatPresentationPolicy
  >;
  readonly openExternalLink: (url: string) => void;
  readonly openFile?: ChatNodeOwnerProps["openFile"];
  readonly openLinkInSidebar?: (url: string) => boolean;
}

export type ReadOnlyChatViewProps = ReadOnlyChatOwnerProps &
  ReadOnlyChatInjected &
  PropsLocale<typeof NS>;

/**
 * Read-only transcript view reusing the main conversation's `ChatNodeList`,
 * `ChatNodeSeat`, `ChatGroupSeat`, `ChatMarkdown`, `RunningStatus`, and all
 * registered `conversation.chat.node` / `tool.call.toolview` / `conversation.message.images`
 * renderers inside an isolated `ScopeBindingProvider`.
 */
export function ReadOnlyChatView(props: ReadOnlyChatViewProps): ReactNode {
  return <ReadOnlyChatViewInner key={props.readOnlyId} {...props} />;
}

function ReadOnlyChatViewInner({
  readOnlyId,
  showTurnNavigation,
  events,
  turnIds,
  readingKey,
  running,
  cwd,
  turnTimes,
  turnChanges,
  loadTurnDiffs,
  bringToMain,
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
  openExternalLink,
  openLinkInSidebar,
  openFile = NOOP_FILE,
  t,
}: ReadOnlyChatViewProps): ReactNode {
  const toWindowEntries = (
    list: readonly import("@deepseek-ai/dsh-session/types").SessionEvent[],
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
  const [sessionStore] = useState(() =>
    createSnapshotStore<SessionState>(makeSessionState(running)),
  );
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
  useLayoutEffect(() => {
    const previous = previousTurnIds.current;
    previousTurnIds.current = turnIds;
    if (!previous || !turnIds || previous === turnIds) return;
    const { turnProcesses } = localStore.getSnapshot();
    if (turnProcesses.length === 0) return;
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
  }, [localStore, turnIds]);

  // Sync incoming props into detached observable stores before paint.
  const prevEventsRef = useRef(events);
  if (prevEventsRef.current !== events) {
    prevEventsRef.current = events;
    revisionRef.current += 1;
    const nextEntries = toWindowEntries(events);
    feed.set({
      entries: nextEntries,
      hasMore: false,
      revision: revisionRef.current,
      change: { kind: "replace", entries: nextEntries },
    });
  }
  const prevRunningRef = useRef(running);
  if (prevRunningRef.current !== running) {
    prevRunningRef.current = running;
    sessionStore.set(makeSessionState(running));
  }
  const prevTimesRef = useRef(turnTimes);
  if (prevTimesRef.current !== turnTimes) {
    prevTimesRef.current = turnTimes;
    turnTimesStore.set(turnTimes);
  }
  const prevChangesRef = useRef(turnChanges);
  if (prevChangesRef.current !== turnChanges) {
    prevChangesRef.current = turnChanges;
    turnChangesStore.set(turnChanges);
  }

  const [detached, setDetached] = useState<ConversationBinding & { dispose(): void }>(() =>
    uiConversation.createDetachedBinding(feed, readOnlyId),
  );
  const detachedDisposedRef = useRef(false);
  useEffect(() => {
    let active = detached;
    if (detachedDisposedRef.current) {
      detachedDisposedRef.current = false;
      active = uiConversation.createDetachedBinding(feed, readOnlyId);
      setDetached(active);
    }
    return () => {
      detachedDisposedRef.current = true;
      active.dispose();
    };
    // `detached` is intentionally excluded: StrictMode remount recreates it only after cleanup.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uiConversation, feed, readOnlyId]);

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
  const entries: readonly RenderEntry[] = conversationSnapshot.views.grouped("chat")?.entries ?? [];

  const frameRef = useReadOnlyScroll(
    uiConversation,
    readingKey,
    previousTurnIds,
    entries.length > 0,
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
        sessionId: readOnlyId as SessionId,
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

  const listRef = useRef<HTMLDivElement>(null);
  const columnRef = useRef<HTMLDivElement>(null);
  const navigation = showTurnNavigation ? chatSnapshot.navigation.items() : undefined;
  const runningStartTime = useMemo(() => {
    if (!running) return null;
    const latestTurn = chatSnapshot.timeline.turnOrder.at(-1);
    if (latestTurn === undefined) return Date.now();
    const start = turnTimes?.[String(latestTurn)]?.start;
    return typeof start === "number" ? start : Date.now();
  }, [running, chatSnapshot.timeline.turnOrder, turnTimes]);

  return (
    <ScopeBindingProvider binding={readOnlyScope}>
      <div ref={frameRef} className={css.frame}>
        <div className={css.root}>
          <div ref={listRef} className={css.scroll}>
            <div ref={columnRef} className={css.column} data-chat-flow="">
              {topBanner}
              {hasOlder && onLoadOlder ? (
                <div className={css.older}>
                  <button type="button" disabled={loadingOlder === true} onClick={onLoadOlder}>
                    {loadingOlder
                      ? (loadingOlderLabel ?? t("chat.loadingOlder"))
                      : (loadOlderLabel ?? t("chat.scrollOlder"))}
                  </button>
                </div>
              ) : null}
              {entries.length === 0 && !running ? (
                empty
              ) : (
                <ChatMarkdown
                  key={readOnlyId}
                  openExternalLink={openExternalLink}
                  openLinkInSidebar={openLinkInSidebar}
                  hideLocalFileActions={true}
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
            </div>
          </div>
        </div>
        {navigation && navigation.length >= 2 && (
          <SideChatTurnNavigator
            key={turnIds?.[0]}
            listRef={listRef}
            columnRef={columnRef}
            turns={navigation}
            t={t}
          />
        )}
      </div>
    </ScopeBindingProvider>
  );
}
