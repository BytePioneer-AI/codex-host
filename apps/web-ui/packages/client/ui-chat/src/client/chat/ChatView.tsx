// An enclosing `[data-conversation-scroll]` owns scrolling when present;
// otherwise this view owns it. Each row subscribes to one stable node key.

import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
} from "react";
import type {
  DraftResponseAnnotationInput,
  NodeKey,
  RenderEntry,
  RenderMessageImages,
} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { InboxState } from "@deepseek-ai/dsh-agent/types";
import type { PendingSubmission } from "@deepseek-ai/dsh-api-session-controller/client";
import {
  Button,
  IconChevronDownOutlineRegular,
  Modal,
  StateDot,
  useSustainedRecovery,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { ChatViewSlotProps, OpenFileOptions } from "../contract/slots.ts";
import type { ChatSnapshot } from "../contract/snapshot.ts";
import {
  PendingSteeringBubble,
  PendingSubmissionBubble,
  SentMessageRecovery,
} from "./MessageItem.tsx";
import { ChatNodeSeat } from "./ChatNodeSeat.tsx";
import { ChatGroupSeat } from "./ChatGroupSeat.tsx";
import { chatRenderKey } from "./render-entry.ts";
import { assertNever } from "@deepseek-ai/dsh-util-values";
import { TurnNavigator } from "./TurnNavigator.tsx";
import { RunningStatus } from "./RunningStatus.tsx";
import { mergeTurnRailItems, type TurnRailItem } from "./turn-rail-items.ts";
import { useChatScroll } from "./use-chat-scroll.ts";
import {
  entryFlowKey,
  flowKeyForScrollAnchor,
  resolveRevealTargetFlowKey,
  useTranscriptVirtualization,
  type TranscriptVirtualization,
} from "./use-transcript-virtualization.ts";
import {
  REMOTE_PEER_FILE_PROXY_PATH,
  REMOTE_PEER_HOST_ID_PREFIX,
  WEB_HANDOFF_PROJECTION,
  type ThreadHandoffMetadata,
} from "@codexhost/shared-contracts";
import { fileMediaUrl, resolveWorkspacePath } from "@deepseek-ai/dsh-util-workspace-path";
import { useSentMessageEditing } from "./SentMessageEditor.tsx";
import { SelectionActions } from "./SelectionActions.tsx";
import { ChatMarkdown } from "./ChatMarkdown.tsx";
import { HandoffDivider } from "./HandoffDivider.tsx";
import { HandoffModal } from "./HandoffModal.tsx";
import { useNearViewport } from "./near-viewport.ts";
import css from "./ChatView.module.css";

declare module "@deepseek-ai/dsh-session-projection/types" {
  interface SessionProjectionMap {
    /** Host-observed compaction activity, separate from ordinary Turn work. */
    compacting: boolean;
    /** Last failed remote history read; cleared by a successful authoritative read. */
    remoteHistoryError: { code: string; message: string } | null;
    nativeConnection: { state: "connected" | "reconnecting"; message?: string } | null;
    /** Cross-Harness context handoff provenance for derived Threads. */
    codexhostHandoff: ThreadHandoffMetadata | null;
  }
}

/** Resolve a remote-peer image path to the Hub file proxy without touching local workspace roots. */
function remotePeerFileMediaUrl(
  base: string,
  sessionId: string,
  rawPath: string,
): string | undefined {
  if (!/^https?:/u.test(base) || rawPath === "" || /[\u0000-\u001f\u007f]/u.test(rawPath)) {
    return undefined;
  }
  return new URL(
    `${REMOTE_PEER_FILE_PROXY_PATH}?sessionId=${encodeURIComponent(sessionId)}&path=${encodeURIComponent(rawPath)}`,
    base,
  ).href;
}

/** Host/OS refusal text for the file-open dialog; empty throws keep a locale fallback. */
function openFailureMessage(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : String(error);
  return message === "" ? fallback : message;
}

/**
 * Durable input identities suppress matching echoes in the same render.
 * The last input's Turn also distinguishes an empty opening control from
 * one whose human input or trigger notice is already present.
 */
function observedInputs(
  order: readonly string[],
  nodes: ChatSnapshot["nodes"],
): { readonly rpcIds: ReadonlySet<string>; readonly lastInputTurn: number | undefined } {
  const observed = new Set<string>();
  let lastInputTurn: number | undefined;
  for (const key of order) {
    const node = nodes.get(key);
    if (
      node === undefined ||
      (node.kind !== "user" && node.kind !== "steering" && node.kind !== "turn-trigger")
    )
      continue;
    if (node.location.kind === "turn" || node.location.kind === "step")
      lastInputTurn = node.location.turn.turn;
    if (node.kind === "turn-trigger") continue;
    const source = (node.data as { readonly source?: unknown }).source as
      { readonly kind?: unknown; readonly rpcId?: unknown } | undefined;
    if (source?.kind === "user" && typeof source.rpcId === "string") observed.add(source.rpcId);
  }
  return { rpcIds: observed, lastInputTurn };
}

type PendingInput = PendingSubmission | InboxState["next-step"][number];

type ChatNodeListProps = Omit<
  ComponentProps<typeof ChatNodeSeat>,
  "nodeKey" | "groupPart" | "mounted" | "placeholderHeight" | "registerRow"
> & {
  readonly entries: readonly RenderEntry[];
  readonly useChatGroup: ChatViewSlotProps["useChatGroup"];
  readonly pendingInputs: readonly PendingInput[];
  readonly lastInputTurn: number | undefined;
  readonly virtualization: TranscriptVirtualization;
};

const ChatNodeList = memo(function ChatNodeList({
  entries,
  useChatGroup,
  pendingInputs,
  lastInputTurn,
  virtualization,
  ...seatProps
}: ChatNodeListProps) {
  const registerRow = virtualization.active ? virtualization.registerRow : undefined;
  const rows = entries.map((entry, index) => {
    const flowKey = entryFlowKey(entry);
    const mounted = virtualization.isMounted(index, flowKey);
    const placeholderHeight = mounted
      ? undefined
      : virtualization.placeholderHeight(flowKey, entry.kind);
    switch (entry.kind) {
      case "node":
        return (
          <ChatNodeSeat
            {...seatProps}
            key={chatRenderKey(entry)}
            nodeKey={entry.key}
            mounted={mounted}
            placeholderHeight={placeholderHeight}
            registerRow={registerRow}
            {...(entry.groupPart === undefined ? {} : { groupPart: entry.groupPart })}
          />
        );
      case "group":
        return (
          <ChatGroupSeat
            {...seatProps}
            key={chatRenderKey(entry)}
            groupKey={entry.key}
            useChatGroup={useChatGroup}
            mounted={mounted}
            placeholderHeight={placeholderHeight}
            registerRow={registerRow}
          />
        );
      default:
        return assertNever(entry);
    }
  });
  const pendingRows = pendingInputs.map((item) =>
    "requestId" in item ? (
      <PendingSubmissionBubble
        key={item.requestId}
        submission={item}
        renderMessageImages={seatProps.renderMessageImages}
        t={seatProps.t}
      />
    ) : (
      <PendingSteeringBubble
        key={item.id}
        content={item.content}
        renderMessageImages={seatProps.renderMessageImages}
        t={seatProps.t}
      />
    ),
  );
  const tail = entries.at(-1);
  const node = tail?.kind === "node" ? seatProps.nodeStore.get(tail.key) : undefined;
  // An empty opening control follows one local transcript echo, never steering.
  // All rows share this keyed list so inserting the control keeps the echo mounted.
  if (
    node?.kind === "turn-process" &&
    node.location.kind === "turn" &&
    node.location.turn.status === "open" &&
    node.location.turn.turn !== lastInputTurn
  ) {
    const index = pendingInputs.findIndex(
      (item) => "requestId" in item && item.placement === "transcript",
    );
    if (index !== -1) rows.splice(rows.length - 1, 0, ...pendingRows.splice(index, 1));
  }
  return [...rows, ...pendingRows];
});

/**
 * The chat view slot entry: pure component over the composed props; each
 * ordered business Node crosses the keyed renderer seat.
 */
export function ChatView({
  connection,
  useSession,
  useChat,
  useChatNode,
  useChatNodeProcess,
  useChatGroup,
  useConversation,
  useSessions,
  useStore,
  actions,
  renderSlot,
  sessionId,
  openFile,
  openSkill,
  openExternalLink,
  openLinkInSidebar,
  useBrowserAvailable,
  resolveLink,
  loadOlder,
  loadThrough,
  loadImage,
  inspectCall,
  chatScroll,
  forkAt,
  openSession,
  handoff,
  clearHandoffRequest,
  loadModelCatalog,
  loadTurnDiffs,
  editMessage,
  fileMentions,
  usePresentation,
  useHandoffRequest,
  useProjection,
  useInput,
  inputActions,
  viewRequest,
  completeViewRequest,
  t,
}: ChatViewSlotProps) {
  const order = useChat((s) => s.order);
  const browserAvailable = useBrowserAvailable((available) => available);
  const groupedChat = useConversation((snapshot) => snapshot.views.grouped("chat"));
  const groupedEntries = useConversation((snapshot) => snapshot.views.grouped("chat")?.entries);
  const entries = useMemo<readonly RenderEntry[]>(
    () => groupedEntries ?? order.map((key) => ({ kind: "node", key: key as NodeKey })),
    [groupedEntries, order],
  );
  const nodeStore = useChat((s) => s.nodes);
  // The rail's items are accumulated in the Chat snapshot, so this selector is
  // both the data and its change signal: the array identity moves only when a
  // Turn enters, leaves, or changes its preview.
  const turnNavigationItems = useChat((s) => s.navigation.items());
  const latestTurnAnchor = turnNavigationItems.at(-1)?.anchorKey;
  const runningStartTime = useChatNode(latestTurnAnchor ?? "", (node) => {
    const location = node?.location;
    return location?.kind === "turn" || location?.kind === "step"
      ? location.turn.status === "open"
        ? location.turn.start?.time
        : undefined
      : undefined;
  });
  // Host-computed whole-log outline; the merge is view-layer only (the
  // conversation snapshot never carries projection values).
  const turnOutline = useProjection("turnOutline");
  const railItems = useMemo(
    () => mergeTurnRailItems(turnNavigationItems, turnOutline),
    [turnNavigationItems, turnOutline],
  );
  const inbox = useProjection("inbox") as unknown as InboxState | undefined;
  // Workspace root off the session list row: path summaries display relative to it.
  const cwd = useSessions((s) => s.byId[sessionId]?.cwd);
  const remoteHostId = useSessions((s) => s.byId[sessionId]?.projectionValues?.remoteHost?.hostId);
  const currentHarnessId = useSessions(
    (s) =>
      (
        s.byId[sessionId]?.projectionValues as
          { readonly harnessIdentity?: { readonly id?: string } | null } | undefined
      )?.harnessIdentity?.id,
  );
  const isRemote = useSessions((s) => Boolean(s.byId[sessionId]?.projectionValues?.remoteHost));
  const remotePeerFilePreview = useSessions((s) => {
    const remoteHost = s.byId[sessionId]?.projectionValues?.remoteHost;
    return (
      remoteHost?.hostId.startsWith(REMOTE_PEER_HOST_ID_PREFIX) === true &&
      remoteHost.filePreview === true
    );
  });
  const fileImages = useMemo(
    () => ({
      resolve: (path: string) => {
        if (remotePeerFilePreview) {
          return remotePeerFileMediaUrl(document.baseURI, sessionId, path);
        }
        if (isRemote) return undefined;
        return fileMediaUrl(document.baseURI, resolveWorkspacePath(cwd, path));
      },
      labels: {
        open: t("image.open"),
        loading: t("image.loading"),
        failed: t("image.failed"),
        dialog: t("image.dialog"),
        close: t("image.close"),
      },
    }),
    [cwd, isRemote, remotePeerFilePreview, sessionId, t],
  );
  // The transcript column holds every rendered answer: a selection is offered
  // the attach action only when it stays inside one of them.
  const attachSelection = useCallback(
    (annotation: DraftResponseAnnotationInput) => {
      return inputActions?.addResponseAnnotation(annotation, { focus: "end" }) !== undefined;
    },
    [inputActions],
  );
  const running = useSession((s) => s.running);
  const subagent = useSession((s) => s.subagent);
  const removed = useSession((s) => s.removed);
  const canAnnotate =
    inputActions !== undefined &&
    !removed &&
    (subagent === null ||
      (subagent.address.mode === "continuable" && subagent.parentAvailable === true));
  const [composingAnswerKey, setComposingAnswerKey] = useState<string | null>(null);
  const carrier = useSyncExternalStore(connection.state.subscribe, connection.state.getSnapshot);
  const recoveryLasting = useSustainedRecovery(carrier !== "connected");
  const compacting = useProjection("compacting");
  const handoffMeta = useProjection(WEB_HANDOFF_PROJECTION);
  const pendingHandoffRequest = useHandoffRequest((request) => request);
  const [handoffTarget, setHandoffTarget] = useState<{
    readonly sessionId: string;
    readonly atSeq?: number;
    readonly initialHarnessId?: string;
  } | null>(null);
  const activeHandoffTarget = handoffTarget?.sessionId === sessionId ? handoffTarget : null;
  const openHandoffAt = useCallback(
    (seq: number) => {
      setHandoffTarget({ sessionId, atSeq: seq });
    },
    [sessionId],
  );
  const closeHandoffModal = useCallback(() => {
    setHandoffTarget(null);
  }, []);
  const handoffEnabled = handoff !== undefined && loadModelCatalog !== undefined;
  useEffect(() => {
    if (
      pendingHandoffRequest === null ||
      pendingHandoffRequest.sessionId !== sessionId ||
      !handoffEnabled
    ) {
      return;
    }
    setHandoffTarget({
      sessionId,
      ...(pendingHandoffRequest.atSeq === undefined ? {} : { atSeq: pendingHandoffRequest.atSeq }),
      ...(pendingHandoffRequest.targetHarnessId === undefined
        ? {}
        : { initialHarnessId: pendingHandoffRequest.targetHarnessId }),
    });
    clearHandoffRequest(pendingHandoffRequest.seq);
  }, [clearHandoffRequest, handoffEnabled, pendingHandoffRequest, sessionId]);
  const openState = useSession((s) => s.openState);
  const historyError = useProjection("remoteHistoryError");
  const nativeConnection = useProjection("nativeConnection");
  const statusUnconfirmed =
    carrier === "disconnected" ||
    recoveryLasting ||
    openState === "error" ||
    !!historyError ||
    nativeConnection?.state === "reconnecting";
  const openError = useSession((s) => s.openError);
  const hasMore = useSession((s) => s.hasMore);
  const loadingOlder = useSession((s) => s.loadingOlder);
  const olderError = useSession((s) => s.olderError);
  const [fileOpenError, setFileOpenError] = useState<{
    path: string;
    options: OpenFileOptions | undefined;
    message: string;
  } | null>(null);
  const [fileOpenBusy, setFileOpenBusy] = useState(false);
  // Close/retry must ignore a settlement that started before the latest
  // gesture; otherwise a cancelled in-flight refusal reopens the dialog.
  const fileOpenRequest = useRef(0);

  const requestOpenFile = useCallback(
    (path: string, options?: OpenFileOptions) => {
      const id = ++fileOpenRequest.current;
      setFileOpenBusy(true);
      void (options === undefined ? openFile(path) : openFile(path, options)).then(
        () => {
          if (id !== fileOpenRequest.current) return;
          setFileOpenError(null);
          setFileOpenBusy(false);
        },
        (error: unknown) => {
          if (id !== fileOpenRequest.current) return;
          setFileOpenError({
            path,
            options,
            message: openFailureMessage(
              error,
              t(options?.reveal ? "fileOpen.folder" : "fileOpen.unknown"),
            ),
          });
          setFileOpenBusy(false);
        },
      );
    },
    [openFile, t],
  );

  const closeFileOpenError = useCallback(() => {
    fileOpenRequest.current += 1;
    setFileOpenError(null);
    setFileOpenBusy(false);
  }, []);

  const inboxSteering = useMemo(
    () => inbox?.["next-step"].filter((message) => message.source.kind === "user") ?? [],
    [inbox],
  );
  const pendingSubmissions = useSession((s) => s.pendingSubmissions);
  const editTarget = useProjection("sentMessageEdit");
  const messageEditing = useSentMessageEditing(
    editMessage,
    editTarget?.seq ?? null,
    openState !== "open" ||
      running ||
      pendingSubmissions.length > 0 ||
      (inbox?.["next-turn"].length ?? 0) > 0,
  );
  const editNodeVisible =
    messageEditing.draft &&
    order.some((key) => {
      const node = nodeStore.get(key);
      return node?.kind === "user" && node.data.seq === messageEditing.draft?.seq;
    });
  // A local non-queued submission is visible immediately, before Host admission
  // can report authoritative running state. Keep Stop tied to `running`, but do
  // not leave the transcript looking idle during that round-trip.
  const showRunningStatus =
    running || pendingSubmissions.some((submission) => submission.placement !== "queued");
  // Submission echoes still awaiting their durable counterpart. `order` is the
  // recompute trigger: durable user material always arrives as an append, and
  // every append replaces the order array.
  const [visibleSubmissions, lastInputTurn] = useMemo(() => {
    if (pendingSubmissions.length === 0) return [pendingSubmissions, undefined] as const;
    const observed = observedInputs(order, nodeStore);
    return [
      pendingSubmissions.filter(
        (submission) =>
          submission.placement !== "queued" && !observed.rpcIds.has(submission.requestId),
      ),
      observed.lastInputTurn,
    ] as const;
  }, [pendingSubmissions, order, nodeStore]);
  const pendingInputs = useMemo(() => {
    const local = new Map(
      visibleSubmissions.map((submission) => [submission.requestId, submission]),
    );
    // Admitted local identities outlive their bubbles until the Inbox claim watermark.
    const localIds = new Set(
      pendingSubmissions
        .filter((submission) => submission.placement !== "queued")
        .map((submission) => submission.requestId),
    );
    const pending = inboxSteering.flatMap<PendingInput>((item) => {
      const source = item.source;
      if (source.kind !== "user" || !("rpcId" in source)) return [item];
      const submission = local.get(source.rpcId);
      if (submission === undefined) return localIds.has(source.rpcId) ? [] : [item];
      local.delete(source.rpcId);
      return [submission];
    });
    return [...pending, ...local.values()];
  }, [inboxSteering, pendingSubmissions, visibleSubmissions]);
  const renderMessageImages = useCallback<RenderMessageImages>(
    (owner) => renderSlot("conversation.message.images", { ...owner, loadImage }),
    [loadImage, renderSlot],
  );

  const firstKey = order[0];
  const firstSeq = firstKey === undefined ? null : (nodeStore.get(firstKey)?.anchorSeq ?? null);
  const lastKey = order.at(-1) ?? null;
  const latestSteering = pendingInputs.findLast((item) => "source" in item);
  const steeringId =
    latestSteering?.source.kind === "user" && "rpcId" in latestSteering.source
      ? latestSteering.source.rpcId
      : (latestSteering?.id ?? null);
  const scroll = useChatScroll({
    displayReady: openState === "open" || order.length > 0,
    historyReady: openState === "open",
    order,
    firstSeq,
    lastKey,
    running,
    loadingOlder,
    olderFailed: olderError != null,
    hasMore,
    chatScroll,
    loadOlder,
    loadThrough,
    lastIsUser: lastKey !== null && nodeStore.get(lastKey)?.kind === "user",
    steeringId,
    submissionId: visibleSubmissions.at(-1)?.requestId ?? null,
    loadedTurns: turnNavigationItems,
  });
  const annotationToReveal = useInput((state) =>
    state.responseAnnotations.find((annotation) => annotation.id === viewRequest?.focus),
  );
  const editingFlowKey = useMemo(() => {
    const seq = messageEditing.draft?.seq;
    if (seq === undefined) return null;
    for (const entry of entries) {
      if (entry.kind !== "node") continue;
      const node = nodeStore.get(entry.key);
      if (node?.kind === "user" && node.data.seq === seq) return entryFlowKey(entry);
    }
    return null;
  }, [entries, messageEditing.draft?.seq, nodeStore]);
  const composingFlowKey = useMemo(
    () =>
      composingAnswerKey !== null
        ? resolveRevealTargetFlowKey(composingAnswerKey, entries, groupedChat)
        : null,
    [composingAnswerKey, entries, groupedChat],
  );
  const revealTargetFlowKey = useMemo(
    () =>
      viewRequest?.view === "chat" && annotationToReveal?.anchor !== undefined
        ? resolveRevealTargetFlowKey(annotationToReveal.anchor.answerKey, entries, groupedChat)
        : null,
    [annotationToReveal?.anchor, entries, groupedChat, viewRequest?.view],
  );
  const { initialized, revealResponseAnnotation } = scroll;
  const savedAnchorFlowKey = useMemo(() => {
    if (initialized) return null;
    const saved = chatScroll.read();
    return saved === null ? null : flowKeyForScrollAnchor(saved.anchorKey);
  }, [chatScroll, initialized, sessionId]);
  const virtualization = useTranscriptVirtualization({
    sessionId,
    entries,
    nodeStore,
    groupedView: groupedChat,
    listRef: scroll.listRef,
    columnRef: scroll.columnRef,
    followingTail: scroll.followingTail,
    editingFlowKey,
    composingFlowKey,
    revealTargetFlowKey,
    savedAnchorFlowKey,
    busyTurn: scroll.busyTurn,
    onTailScrollClamp: scroll.reconcileTail,
    onScrollCompensated: scroll.adjustBaseline,
  });
  const handoffGateRef = useRef<HTMLDivElement>(null);
  const showHandoffDivider = !hasMore && handoffMeta != null;
  useNearViewport(handoffGateRef, showHandoffDivider);
  const [pendingTurnJump, setPendingTurnJump] = useState<{
    readonly sessionId: string;
    readonly item: TurnRailItem;
  } | null>(null);
  const activePendingTurnJump =
    pendingTurnJump?.sessionId === sessionId ? pendingTurnJump.item : null;
  const navigateToTurn = useCallback(
    (item: TurnRailItem) => {
      const targetAnchorKey = item.anchor.kind === "loaded" ? item.anchor.key : null;
      virtualization.pinNavigationTarget({ turn: item.turn, anchorKey: targetAnchorKey });
      if (
        item.anchor.kind === "loaded" &&
        virtualization.active &&
        targetAnchorKey !== null &&
        !virtualization.isAnchorMounted(targetAnchorKey)
      ) {
        setPendingTurnJump({ sessionId, item });
        return;
      }
      setPendingTurnJump(null);
      scroll.navigateToTurn(item);
    },
    [scroll, sessionId, virtualization],
  );
  const returnToBottom = useCallback(() => {
    setPendingTurnJump(null);
    virtualization.clearNavigationPin();
    scroll.returnToBottom();
  }, [scroll, virtualization]);
  useLayoutEffect(() => {
    if (activePendingTurnJump === null) return;
    setPendingTurnJump(null);
    scroll.navigateToTurn(activePendingTurnJump);
  }, [activePendingTurnJump, scroll]);
  useLayoutEffect(() => {
    if (!initialized || viewRequest?.view !== "chat") return;
    if (revealTargetFlowKey !== null) {
      virtualization.pinNavigationTarget({ turn: null, anchorKey: revealTargetFlowKey });
      const targetInEntries = entries.some(
        (entry) =>
          entryFlowKey(entry) === revealTargetFlowKey ||
          (entry.kind === "node" && entry.key === revealTargetFlowKey),
      );
      if (
        virtualization.active &&
        targetInEntries &&
        !virtualization.isAnchorMounted(revealTargetFlowKey)
      ) {
        return;
      }
    }
    if (annotationToReveal !== undefined) revealResponseAnnotation(annotationToReveal);
    completeViewRequest();
  }, [
    initialized,
    viewRequest,
    annotationToReveal,
    entries,
    revealResponseAnnotation,
    revealTargetFlowKey,
    completeViewRequest,
    virtualization,
  ]);

  return (
    <div className={css.frame}>
      {scroll.initialized && (
        <TurnNavigator
          items={railItems}
          activeTurn={scroll.activeTurn}
          busyTurn={scroll.busyTurn}
          onNavigate={navigateToTurn}
          t={t}
        />
      )}
      <div
        className={css.root}
        data-chat-following-tail={scroll.followingTail ? "" : undefined}
        data-chat-virtualizing={virtualization.active ? "" : undefined}
      >
        <div ref={scroll.listRef} className={css.scroll}>
          <div ref={scroll.columnRef} className={css.column} data-chat-flow="">
            {openState === "loading" && order.length === 0 && (
              <div className={css.hint}>{t("chat.loadingHistory")}</div>
            )}
            {openState === "error" && openError !== null && (
              <div className={css.openError}>
                {t("chat.loadError", { message: openError.message, code: openError.code })}
              </div>
            )}
            {hasMore && (
              <div className={css.older}>
                {olderError != null ? (
                  <>
                    <span role="alert">
                      {t("chat.loadOlderError", { message: olderError.message })}
                    </span>
                    <button type="button" disabled={loadingOlder} onClick={scroll.loadEarlier}>
                      {t("chat.retryOlder")}
                    </button>
                  </>
                ) : (
                  <span role={loadingOlder ? "status" : undefined}>
                    {loadingOlder ? t("chat.loadingOlder") : t("chat.scrollOlder")}
                  </span>
                )}
              </div>
            )}
            {showHandoffDivider && (
              <div ref={handoffGateRef} data-chat-near-viewport-gate="">
                <HandoffDivider
                  handoff={handoffMeta}
                  hostId={remoteHostId}
                  onOpenSource={openSession}
                  t={t}
                />
              </div>
            )}
            <ChatMarkdown
              key={sessionId}
              openExternalLink={openExternalLink}
              openLinkInSidebar={browserAvailable ? openLinkInSidebar : undefined}
              hideLocalFileActions={isRemote}
              resolveLink={resolveLink}
              openFile={requestOpenFile}
              fileImages={fileImages}
              t={t}
            >
              <ChatNodeList
                entries={entries}
                pendingInputs={pendingInputs}
                lastInputTurn={lastInputTurn}
                nodeStore={nodeStore}
                useChatGroup={useChatGroup}
                useChatNode={useChatNode}
                useChatNodeProcess={useChatNodeProcess}
                usePresentation={usePresentation}
                useStore={useStore}
                actions={actions}
                cwd={cwd}
                openFile={requestOpenFile}
                openSkill={openSkill}
                inspectCall={inspectCall}
                forkAt={forkAt}
                handoffAt={handoffEnabled ? openHandoffAt : undefined}
                loadTurnDiffs={loadTurnDiffs}
                messageEditing={messageEditing}
                loadImage={loadImage}
                renderMessageImages={renderMessageImages}
                fileMentions={fileMentions}
                renderSlot={renderSlot}
                virtualization={virtualization}
                t={t}
              />
            </ChatMarkdown>
            {messageEditing.draft && !editNodeVisible && (
              <SentMessageRecovery
                editing={messageEditing}
                renderMessageImages={renderMessageImages}
                t={t}
              />
            )}
            {showRunningStatus && (
              <RunningStatus
                startTime={runningStartTime}
                compacting={compacting}
                stale={statusUnconfirmed}
                t={t}
              />
            )}
            {openState === "loading" && order.length > 0 && (
              <div className={css.syncing} role="status" data-history-syncing>
                <StateDot state="ongoing" className={css.syncingIcon} />
                <span>{t("chat.syncing")}</span>
              </div>
            )}
            {/* No pending placeholders: questions (ui-user-questions) and approvals
                (ApprovalPanel) both take over the composer, so a flow card would
                double-render the same wait. */}
          </div>
        </div>
      </div>
      {canAnnotate && (
        <SelectionActions
          key={sessionId}
          labels={{
            addToChat: t("selection.addToChat"),
            comment: t("selection.comment"),
            placeholder: t("selection.commentPlaceholder"),
            submit: t("selection.commentSubmit"),
            cancel: t("message.edit.cancel"),
            unavailable: t("selection.commentUnavailable"),
          }}
          onAdd={attachSelection}
          container={scroll.columnRef}
          onComposingAnswerChange={setComposingAnswerKey}
        />
      )}
      {!scroll.followingTail && (
        <div className={css.toBottomSlot}>
          <button
            type="button"
            className={css.toBottom}
            aria-label={t("chat.toBottom")}
            onClick={returnToBottom}
          >
            <IconChevronDownOutlineRegular />
          </button>
        </div>
      )}
      {activeHandoffTarget !== null && handoff !== undefined && loadModelCatalog !== undefined && (
        <HandoffModal
          key={`${sessionId}:${activeHandoffTarget.atSeq ?? "latest"}:${activeHandoffTarget.initialHarnessId ?? "auto"}`}
          open
          atSeq={activeHandoffTarget.atSeq}
          currentHarnessId={currentHarnessId}
          initialHarnessId={activeHandoffTarget.initialHarnessId}
          loadModelCatalog={loadModelCatalog}
          onSubmit={handoff}
          onClose={closeHandoffModal}
          t={t}
        />
      )}
      {fileOpenError !== null && (
        <FileOpenErrorDialog
          title={t(fileOpenError.options?.reveal ? "fileOpen.folder" : "fileOpen.title")}
          message={fileOpenError.message}
          busy={fileOpenBusy}
          onClose={closeFileOpenError}
          onRetry={() => {
            requestOpenFile(fileOpenError.path, fileOpenError.options);
          }}
          t={t}
        />
      )}
    </div>
  );
}

/** In-page Host open-path refusal: the wire reason plus a retry of the same path. */
function FileOpenErrorDialog({
  title,
  message,
  busy,
  onClose,
  onRetry,
  t,
}: {
  title: string;
  message: string;
  busy: boolean;
  onClose: () => void;
  onRetry: () => void;
  t: ChatViewSlotProps["t"];
}) {
  return (
    <Modal
      open
      onClose={onClose}
      closeLabel={t("close")}
      title={title}
      description={message}
      footer={
        <>
          <Button variant="outline" className={css.modalAction} onClick={onClose}>
            {t("cancel")}
          </Button>
          <Button variant="primary" className={css.modalAction} disabled={busy} onClick={onRetry}>
            {t("retry")}
          </Button>
        </>
      }
    />
  );
}
