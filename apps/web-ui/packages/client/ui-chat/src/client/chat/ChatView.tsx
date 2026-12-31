// Primary virtualized Chat transcript view. Owns its dedicated scrollport
// (`[data-conversation-scroll]`) inside the non-scrolling ConversationContent host.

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
import type {
  DraftResponseAnnotationInput,
  NodeKey,
  RenderEntry,
  RenderMessageImages,
} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { InboxState } from "@deepseek-ai/dsh-agent/types";
import {
  Button,
  IconChevronDownOutlineRegular,
  ImageLightboxGalleryProvider,
  LoadingSurfaceRegistry,
  LoadingSurfaceRegistryProvider,
  Modal,
  StateDot,
  useLoadingSurfaceIds,
  useSustainedRecovery,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { assertNever } from "@deepseek-ai/dsh-util-values";
import type { ChatViewSlotProps, OpenFileOptions } from "../contract/slots.ts";
import type { ChatSnapshot, CommandNode } from "../contract/snapshot.ts";
import type { ManualCompactionChatData } from "../contract/chat-nodes.ts";
import {
  collectRenderedUiCardIds,
  isSuppressedUiCardReceiptNode,
  PendingSteeringBubble,
  PendingSubmissionBubble,
  RenderedUiCardIdsContext,
  SentMessageRecovery,
} from "./MessageItem.tsx";
import { ChatNodeSeat } from "./ChatNodeSeat.tsx";
import { ChatGroupSeat } from "./ChatGroupSeat.tsx";
import { TurnNavigator } from "./TurnNavigator.tsx";
import { RunningStatus } from "./RunningStatus.tsx";
import { ChatRunningFocusProvider, useRunningFocus } from "./running-focus-context.tsx";
import { mergeTurnRailItems } from "./turn-rail-items.ts";
import { useChatScroll } from "./use-chat-scroll.ts";
import {
  buildVirtualRows,
  findAnnotationRevealTarget,
  findMessageRevealTarget,
  type ChatVirtualRow,
  type PendingInput,
} from "./virtual-rows.ts";
import { ChatVirtualStateContext, ChatVirtualUiState } from "./virtual-state-context.tsx";
import {
  REMOTE_PEER_FILE_PROXY_PATH,
  WEB_HANDOFF_PROJECTION,
  WEB_INITIAL_HISTORY_PROJECTION,
  isAcceptedInitialHistory,
  WEB_THREAD_PROGRESS_PROJECTION,
} from "@codexhost/shared-contracts/constants";
import type {
  NativeThreadProgress,
  ThreadHandoffMetadata,
  WebRealtimeTranscriptProjection,
} from "@codexhost/shared-contracts";
import {
  fileMediaUrl,
  resolveWorkspacePath,
  workspaceFileMediaUrl,
} from "@deepseek-ai/dsh-util-workspace-path";
import { useSentMessageEditing } from "./SentMessageEditor.tsx";
import { MessageRewindErrorBanner, useMessageRewind } from "./MessageRewindControl.tsx";
import { useMessageFork } from "./use-message-fork.ts";
import {
  isCompletedAnswerHost,
  SelectionActions,
  type SelectionAnnotationDraft,
  type SelectionExtraAction,
} from "./SelectionActions.tsx";

/** Cancelable window event dispatched when the user asks about a main-chat selection in a Side Chat. */
export const SIDE_CHAT_QUOTE_ASK_EVENT = "codexhost:side-chat-quote-ask" as const;

export interface SideChatQuoteAskDetail {
  readonly sessionId: string;
  readonly text: string;
  readonly action: "ask";
}
import { InlineFileHoverPreview } from "./InlineFileHoverPreview.tsx";
import { useAssistantReplyHoverReveal } from "./assistant-reply-hover.ts";
import { ChatMarkdown } from "./ChatMarkdown.tsx";
import { localPathMediaUrl } from "./AssistantMarkdown.tsx";
import { collectChatLightboxEntries, resolveChatGalleryFileEntry } from "./chat-gallery.ts";
import { HandoffDivider } from "./HandoffDivider.tsx";
import { HandoffHistory } from "./HandoffHistory.tsx";
import { HandoffModal } from "./HandoffModal.tsx";
import { useNearViewport } from "./near-viewport.ts";
import { ChatFindBar, useChatFind } from "./find/ChatFindBar.tsx";
import css from "./ChatView.module.css";
import messageCss from "./MessageItem.module.css";
import assistantCss from "./AssistantMarkdown.module.css";

declare module "@deepseek-ai/dsh-session-projection/types" {
  interface SessionProjectionMap {
    /** Host-observed compaction activity, separate from ordinary Turn work. */
    compacting: boolean;
    /** Last failed remote history read; cleared by a successful authoritative read. */
    remoteHistoryError: { code: string; message: string } | null;
    nativeConnection: { state: "connected" | "reconnecting"; message?: string } | null;
    codexhostInitialHistory: "waiting" | "accepted" | "ready";
    /** Cross-Harness context handoff provenance for derived Threads. */
    codexhostHandoff: ThreadHandoffMetadata | null;
    /** Last confirmed progress of an active native Codex Turn. */
    codexhostThreadProgress: NativeThreadProgress | null;
    codexhostRealtimeTranscript: WebRealtimeTranscriptProjection;
  }
}

const NOOP_FLUSH_TAIL_HYDRATION = (): void => {};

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

function parseAnnotatedTarget(
  answerKey: string | undefined,
): { readonly nodeKey: string; readonly groupPart: string | null } | undefined {
  if (answerKey === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(answerKey);
    if (Array.isArray(parsed) && typeof parsed[0] === "string") {
      return {
        nodeKey: parsed[0],
        groupPart: typeof parsed[1] === "string" ? parsed[1] : null,
      };
    }
  } catch {
    return undefined;
  }
  return undefined;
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
    if (node?.kind === "command" || node?.kind === "manual-compaction") {
      const command =
        node.kind === "command"
          ? (node.data as CommandNode)
          : (node.data as ManualCompactionChatData).command;
      if (command.source?.kind === "user" && command.source.rpcId)
        observed.add(command.source.rpcId);
      continue;
    }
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

/** Suppress loading flicker when history returns quickly. */
const OLDER_LOADING_LABEL_DELAY_MS = 200;

function DelayedOlderLoadingLabel({ label }: { readonly label: string }) {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setVisible(true);
    }, OLDER_LOADING_LABEL_DELAY_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, []);
  if (!visible) return null;
  return <span role="status">{label}</span>;
}

/**
 * Primary virtualized Chat view slot entry.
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
  readFilePreview,
  saveFileAs,
  openSkill,
  openExternalLink,
  openLinkInSidebar,
  useBrowserAvailable,
  resolveLink,
  retryOpen,
  loadOlder,
  loadThrough,
  loadImage,
  inspectCall,
  chatScroll,
  forkAt,
  openSession,
  handoff,
  handoffHistory,
  handoffGroupBindings,
  loadHandoffGroupBindings,
  clearHandoffRequest,
  clearMessageRevealRequest,
  loadModelCatalog,
  loadHandoffRoles,
  loadTurnDiffs,
  editMessage,
  rewindMessage,
  restoreRewoundPrompt,
  fileMentions,
  usePresentation,
  useHandoffRequest,
  useMessageRevealRequest,
  useProjection,
  useInput,
  inputActions,
  viewRequest,
  completeViewRequest,
  t,
}: ChatViewSlotProps) {
  const virtualUiState = useMemo(() => new ChatVirtualUiState(), [sessionId]);
  const loadingSurfaceRegistry = useMemo(() => new LoadingSurfaceRegistry(), [sessionId]);
  const loadingSurfaceIds = useLoadingSurfaceIds(loadingSurfaceRegistry);
  const order = useChat((s) => s.order);
  const browserAvailable = useBrowserAvailable((available) => available);
  const groupedView = useConversation((snapshot) => snapshot.views.grouped("chat"));
  const groupedEntries = groupedView?.entries;
  const entries = useMemo<readonly RenderEntry[]>(
    () => groupedEntries ?? order.map((key) => ({ kind: "node", key: key as NodeKey })),
    [groupedEntries, order],
  );
  const nodeStore = useChat((s) => s.nodes);
  const renderedUiCardIds = useMemo(
    () => collectRenderedUiCardIds(order, nodeStore),
    [order, nodeStore],
  );
  const chatStoreState = useStore((s) => s);
  const foldCompleted = usePresentation((policy) => policy.foldCompletedTurns);
  const stepGrouping = usePresentation((policy) => policy.stepGrouping);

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
  const turnOutline = useProjection("turnOutline");
  const railItems = useMemo(
    () => mergeTurnRailItems(turnNavigationItems, turnOutline),
    [turnNavigationItems, turnOutline],
  );
  const inbox = useProjection("inbox") as unknown as InboxState | undefined;
  const cwd = useSessions((s) => s.byId[sessionId]?.cwd);
  const remoteHost = useSessions((s) => s.byId[sessionId]?.projectionValues?.remoteHost);
  const remoteHostId = remoteHost?.hostId;
  const currentHarnessId = useSessions(
    (s) =>
      (
        s.byId[sessionId]?.projectionValues as
          { readonly harnessIdentity?: { readonly id?: string } | null } | undefined
      )?.harnessIdentity?.id,
  );
  const isRemote = Boolean(remoteHost);
  const remoteFilePreview = remoteHost?.filePreview === true;
  const fileImages = useMemo(
    () => ({
      scopeKey: sessionId,
      resolve: (path: string) => {
        if (remoteFilePreview) {
          return remotePeerFileMediaUrl(document.baseURI, sessionId, path);
        }
        if (isRemote) return undefined;
        let local = resolveWorkspacePath(cwd, path);
        if (/(?:^|[/\\])\.\.(?:[/\\]|$)/u.test(local)) {
          const unix = local.replaceAll("\\", "/");
          const drive = /^([A-Za-z]:)(\/|$)/u.exec(unix);
          const prefix = drive ? `${drive[1]}/` : unix.startsWith("/") ? "/" : "";
          if (prefix !== "") {
            const rest = drive ? unix.slice(drive[0].length) : unix.slice(1);
            const parts: string[] = [];
            for (const segment of rest.split("/")) {
              if (segment === "" || segment === ".") continue;
              if (segment === "..") {
                if (parts.length > 0) parts.pop();
              } else {
                parts.push(segment);
              }
            }
            local = `${prefix}${parts.join("/")}`;
          }
        }
        const url = fileMediaUrl(document.baseURI, local);
        // Project links authorize local Markdown images against their conversation.
        return url && url + "&sessionId=" + encodeURIComponent(sessionId);
      },
      labels: {
        open: t("image.open"),
        loading: t("image.loading"),
        failed: t("image.failed"),
        dialog: t("image.dialog"),
        close: t("image.close"),
        annotator: {
          annotate: t("image.annotator.annotate"),
          toolbarAria: t("image.annotator.toolbarAria"),
          toolsGroupAria: t("image.annotator.toolsGroupAria"),
          historyGroupAria: t("image.annotator.historyGroupAria"),
          exportGroupAria: t("image.annotator.exportGroupAria"),
          stylePopoverAria: t("image.annotator.stylePopoverAria"),
          colorsGroupAria: t("image.annotator.colorsGroupAria"),
          sizesGroupAria: t("image.annotator.sizesGroupAria"),
          view: t("image.annotator.view"),
          rect: t("image.annotator.rect"),
          ellipse: t("image.annotator.ellipse"),
          arrow: t("image.annotator.arrow"),
          pen: t("image.annotator.pen"),
          highlighter: t("image.annotator.highlighter"),
          text: t("image.annotator.text"),
          number: t("image.annotator.number"),
          mosaic: t("image.annotator.mosaic"),
          style: t("image.annotator.style"),
          undo: t("image.annotator.undo"),
          redo: t("image.annotator.redo"),
          clear: t("image.annotator.clear"),
          copy: t("image.annotator.copy"),
          save: t("image.annotator.save"),
          insert: t("image.annotator.insert"),
          insertTip: t("image.annotator.insertTip"),
          replace: t("image.annotator.replace"),
          replaceTip: t("image.annotator.replaceTip"),
          addAsNewTip: t("image.annotator.addAsNewTip"),
          sizeSmall: t("image.annotator.sizeSmall"),
          sizeMedium: t("image.annotator.sizeMedium"),
          sizeLarge: t("image.annotator.sizeLarge"),
          textPlaceholder: t("image.annotator.textPlaceholder"),
          toastInserted: t("image.annotator.toastInserted"),
          toastReplaced: t("image.annotator.toastReplaced"),
          toastCopied: t("image.annotator.toastCopied"),
          toastSaved: t("image.annotator.toastSaved"),
          toastFallbackCopy: t("image.annotator.toastFallbackCopy"),
          toastCorsError: t("image.annotator.toastCorsError"),
          toastExportError: t("image.annotator.toastExportError"),
          toastTextTooTall: t("image.annotator.toastTextTooTall"),
          zoomIn: t("image.annotator.zoomIn"),
          zoomOut: t("image.annotator.zoomOut"),
          zoomToggle: t("image.annotator.zoomToggle"),
          zoomFit: t("image.annotator.zoomFit"),
          zoomFitTip: t("image.annotator.zoomFitTip"),
          zoomActual: t("image.annotator.zoomActual"),
          zoomActualTip: t("image.annotator.zoomActualTip"),
          zoomWidth: t("image.annotator.zoomWidth"),
          zoomWidthTip: t("image.annotator.zoomWidthTip"),
          zoomHudAria: t("image.annotator.zoomHudAria"),
          dimTitle: t("image.annotator.dimTitle"),
        },
      },
    }),
    [cwd, isRemote, remoteFilePreview, sessionId, t],
  );
  const fileVideos = useMemo(
    () => ({
      resolve: (path: string) => {
        if (
          isRemote ||
          sessionId.startsWith("web-remote:") ||
          sessionId.startsWith("remote-control:")
        ) {
          return undefined;
        }
        return workspaceFileMediaUrl(document.baseURI, sessionId, resolveWorkspacePath(cwd, path));
      },
    }),
    [cwd, isRemote, sessionId],
  );
  const attachSelection = useCallback(
    (annotation: DraftResponseAnnotationInput) => {
      return inputActions?.addResponseAnnotation(annotation, { focus: "end" }) !== undefined;
    },
    [inputActions],
  );
  const running = useSession((s) => s.running);
  const localRunStartTime = useSession((s) => s.localRunStartTime);
  const effectiveRunningStartTime = localRunStartTime ?? runningStartTime;
  const subagent = useSession((s) => s.subagent);
  const removed = useSession((s) => s.removed);
  const canAnnotate =
    inputActions !== undefined &&
    !removed &&
    (subagent === null ||
      (subagent.address.mode === "continuable" && subagent.parentAvailable === true));
  const canAskInSideChat =
    canAnnotate &&
    subagent === null &&
    !sessionId.startsWith("draft-") &&
    !sessionId.startsWith("web-remote:");
  const askInSideChat = useCallback(
    (draft: SelectionAnnotationDraft, host: Element): boolean => {
      const trimmed = draft.text.trim();
      if (!trimmed || typeof window === "undefined" || !isCompletedAnswerHost(host)) return false;
      const event = new CustomEvent<SideChatQuoteAskDetail>(SIDE_CHAT_QUOTE_ASK_EVENT, {
        cancelable: true,
        detail: { sessionId, text: trimmed, action: "ask" },
      });
      return !window.dispatchEvent(event) || event.defaultPrevented;
    },
    [sessionId],
  );
  const selectionExtraActions = useMemo<readonly SelectionExtraAction[] | undefined>(
    () =>
      canAskInSideChat
        ? [
            {
              id: "ask-in-side-chat",
              label: t("selection.askInSideChat"),
              available: isCompletedAnswerHost,
              onSelect: askInSideChat,
            },
          ]
        : undefined,
    [askInSideChat, canAskInSideChat, t],
  );
  const carrier = useSyncExternalStore(connection.state.subscribe, connection.state.getSnapshot);
  const recoveryLasting = useSustainedRecovery(carrier !== "connected");
  const compacting = useProjection("compacting");
  const threadProgress = useProjection(WEB_THREAD_PROGRESS_PROJECTION);
  const handoffMeta = useProjection(WEB_HANDOFF_PROJECTION);
  const pendingHandoffRequest = useHandoffRequest((request) => request);
  const pendingMessageReveal = useMessageRevealRequest((request) => request);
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
  const openError = useSession((s) => s.openError);
  const initialHistory = useProjection(WEB_INITIAL_HISTORY_PROJECTION);
  const awaitingHistory = isAcceptedInitialHistory(openError?.code, initialHistory);
  const statusUnconfirmed =
    carrier === "disconnected" ||
    recoveryLasting ||
    (openState === "error" && !awaitingHistory) ||
    !!historyError ||
    nativeConnection?.state === "reconnecting";
  const hasMore = useSession((s) => s.hasMore);
  const loadingOlder = useSession((s) => s.loadingOlder);
  const olderError = useSession((s) => s.olderError);
  const [fileOpenError, setFileOpenError] = useState<{
    path: string;
    options: OpenFileOptions | undefined;
    message: string;
  } | null>(null);
  const [fileOpenBusy, setFileOpenBusy] = useState(false);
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
  const hasUnadmittedOrQueuedSubmissions =
    (inbox?.["next-turn"].length ?? 0) > 0 ||
    visibleSubmissions.length > 0 ||
    pendingSubmissions.some((submission) => submission.placement === "queued");
  const editTarget = useProjection("sentMessageEdit");
  const rewindProjection = useProjection("messageRewind");
  const [rewindPendingSeq, setRewindPendingSeq] = useState<number | null>(null);
  const messageEditing = useSentMessageEditing(
    editMessage,
    editTarget?.seq ?? null,
    openState !== "open" ||
      running ||
      pendingSubmissions.length > 0 ||
      (inbox?.["next-turn"].length ?? 0) > 0 ||
      rewindPendingSeq !== null,
  );
  const messageRewind = useMessageRewind({
    sessionId,
    t,
    rewindMessage,
    restoreRewoundPrompt,
    targets: rewindProjection?.targets,
    unavailable: openState !== "open",
    hasQueuedMessages: hasUnadmittedOrQueuedSubmissions,
    hasActiveEdit: messageEditing.draft !== null,
    onPendingSeqChange: setRewindPendingSeq,
  });
  const messageFork = useMessageFork({ sessionId, forkAt });
  const editNodeVisible =
    messageEditing.draft !== null &&
    order.some((key) => {
      const node = nodeStore.get(key);
      return node?.kind === "user" && node.data.seq === messageEditing.draft?.seq;
    });
  const sessionRunning =
    running || pendingSubmissions.some((submission) => submission.placement !== "queued");
  const runningFocus = useRunningFocus({
    running: sessionRunning,
    compacting,
    stale: statusUnconfirmed,
    entries,
    nodeStore,
    groupedView,
    stepGrouping,
    loadingSurfaceIds,
  });
  const showRunningStatus = runningFocus.kind === "fallback";
  const pendingInputs = useMemo(() => {
    const local = new Map(
      visibleSubmissions.map((submission) => [submission.requestId, submission]),
    );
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
  const latestTranscriptSubmission = visibleSubmissions.findLast(
    (submission) => submission.placement === "transcript",
  );
  const latestLocalSteering = visibleSubmissions.findLast(
    (submission) => submission.placement === "steering",
  );
  const latestSteering = pendingInputs.findLast((item) => "source" in item);
  const steeringId =
    latestSteering?.source.kind === "user" && "rpcId" in latestSteering.source
      ? latestSteering.source.rpcId
      : (latestSteering?.id ?? latestLocalSteering?.requestId ?? null);

  const showLoadingHint = openState === "loading" && order.length === 0;
  const showOpenError = openState === "error" && openError !== null;
  const showOlderError = hasMore && olderError != null;
  const hasTopChrome = showLoadingHint || showOpenError || showOlderError;
  const showHandoffDivider = !hasMore && handoffMeta != null;
  const showEditRecovery = messageEditing.draft !== null && !editNodeVisible;
  const showRewindError = messageRewind.error !== null || messageRewind.sessionError !== null;
  const showSyncing = openState === "loading" && order.length > 0;

  const realtimeTranscript = useProjection("codexhostRealtimeTranscript");
  const searchRevealedTurn = useSyncExternalStore(
    useCallback((listener) => virtualUiState.subscribeSearchReveal(listener), [virtualUiState]),
    useCallback(() => virtualUiState.getSearchReveal()?.turn ?? null, [virtualUiState]),
    () => null,
  );
  const rows = useMemo(
    () =>
      buildVirtualRows({
        sessionId,
        entries,
        nodeStore,
        realtimeTranscript,
        groupedView,
        chatStoreState,
        foldCompleted,
        pendingInputs,
        lastInputTurn,
        showHandoffDivider,
        showEditRecovery,
        showRewindError,
        showRunningStatus,
        showSyncing,
        hasTopChrome,
        isGroupOpen: (groupKey) => virtualUiState.isGroupEffectivelyOpen(groupKey),
        searchRevealedTurn,
      }),
    [
      sessionId,
      entries,
      nodeStore,
      realtimeTranscript,
      groupedView,
      chatStoreState,
      foldCompleted,
      pendingInputs,
      lastInputTurn,
      showHandoffDivider,
      showEditRecovery,
      showRewindError,
      showRunningStatus,
      showSyncing,
      hasTopChrome,
      virtualUiState,
      searchRevealedTurn,
    ],
  );

  const annotationToReveal = useInput((state) =>
    state.responseAnnotations.find((annotation) => annotation.id === viewRequest?.focus),
  );
  const revealTarget =
    viewRequest?.view === "chat"
      ? parseAnnotatedTarget(annotationToReveal?.anchor?.answerKey)
      : undefined;
  const revealNodeKey = revealTarget?.nodeKey;

  // Keep the actively edited user row mounted even if the reader scrolls away
  // so IME composition, textarea focus, and selection are preserved.
  const pinnedRowKeys = useMemo(() => {
    const keys: string[] = [];
    const editSeq = messageEditing.draft?.seq;
    if (editSeq !== undefined) {
      const editRow = rows.find((row) => row.kind === "node" && row.seq === editSeq);
      if (editRow !== undefined) keys.push(editRow.key);
    }
    return keys;
  }, [messageEditing.draft?.seq, rows]);

  const scroll = useChatScroll({
    sessionId,
    rows,
    pinnedRowKeys,
    displayReady:
      openState === "open" || order.length > 0 || Boolean(realtimeTranscript?.messages.length),
    historyReady: openState === "open",
    firstSeq,
    hasMore,
    loadingOlder,
    olderFailed: olderError != null,
    running,
    steeringId,
    submissionId: latestTranscriptSubmission?.requestId ?? null,
    loadedTurns: turnNavigationItems,
    chatScroll,
    loadOlder,
    loadThrough,
  });

  const handoffGateRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const galleryLabels = useMemo(
    () => ({
      ...fileImages.labels,
      previous: t("image.previous"),
      next: t("image.next"),
      retry: t("image.retry"),
    }),
    [fileImages.labels, t],
  );
  const collectGalleryItems = useCallback(
    () =>
      collectChatLightboxEntries({
        order,
        nodeStore,
        pendingSubmissions: visibleSubmissions,
        inboxSteering,
        loadImage,
        resolveFileImage: fileImages.resolve,
        resolvePathImage: (value) => localPathMediaUrl(document.baseURI, value, fileImages.resolve),
        fallbackLabel: t("image.dialog"),
      }),
    [fileImages, inboxSteering, loadImage, nodeStore, order, t, visibleSubmissions],
  );
  const resolveGalleryFilePath = useCallback(
    (path: string) => resolveChatGalleryFileEntry(path, fileImages.resolve),
    [fileImages],
  );
  useNearViewport(handoffGateRef, showHandoffDivider);

  // Response annotation reveal: expand folded ancestor -> mount virtual row -> align range.
  const [revealRetry, setRevealRetry] = useState(0);
  const revealRetryRef = useRef<{ request: typeof viewRequest; attempts: number }>({
    request: null,
    attempts: 0,
  });
  useLayoutEffect(() => {
    if (!scroll.initialized || viewRequest?.view !== "chat") return;
    if (annotationToReveal !== undefined) {
      if (revealNodeKey !== undefined) {
        const target = findAnnotationRevealTarget({
          entries,
          groupedView,
          nodeStore,
          nodeKey: revealNodeKey,
          groupPart: revealTarget?.groupPart,
        });
        if (target !== null) {
          if (target.turnToExpand !== undefined) {
            actions.setTurnProcessOpen(
              target.turnToExpand.turn,
              target.turnToExpand.answerStep,
              true,
            );
          }
          if (target.groupKeyToExpand !== undefined) {
            virtualUiState.setGroupOpen(target.groupKeyToExpand, true);
          }
          scroll.revealRowByKey(target.rowKey, "center");
        }
      }
      const landed = scroll.revealResponseAnnotation(annotationToReveal);
      if (!landed && revealNodeKey !== undefined) {
        if (revealRetryRef.current.request !== viewRequest) {
          revealRetryRef.current = { request: viewRequest, attempts: 0 };
        }
        if (revealRetryRef.current.attempts < 3) {
          revealRetryRef.current.attempts += 1;
          setRevealRetry((count) => count + 1);
          return;
        }
      }
    }
    revealRetryRef.current = { request: null, attempts: 0 };
    completeViewRequest();
  }, [
    scroll,
    viewRequest,
    annotationToReveal,
    revealNodeKey,
    revealRetry,
    entries,
    groupedView,
    nodeStore,
    actions,
    virtualUiState,
    completeViewRequest,
  ]);

  // Global Search semantic message reveal: resolve in model -> expand folded Turn/group -> scroll virtualizer to mount row.
  const messageRevealRetryRef = useRef<{ seq: number; attempts: number }>({
    seq: -1,
    attempts: 0,
  });
  const [messageRevealRetry, setMessageRevealRetry] = useState(0);
  useLayoutEffect(() => {
    if (
      !scroll.initialized ||
      pendingMessageReveal === null ||
      pendingMessageReveal.sessionId !== sessionId
    ) {
      return;
    }
    const target = findMessageRevealTarget({
      entries,
      groupedView,
      nodeStore,
      messageId: pendingMessageReveal.messageId,
      query: pendingMessageReveal.query,
      snippet: pendingMessageReveal.snippet,
    });
    if (target === null) {
      if (openState === "open") {
        clearMessageRevealRequest(pendingMessageReveal.seq);
      }
      return;
    }
    if (target.turnToExpand !== undefined) {
      actions.setTurnProcessOpen(target.turnToExpand.turn, target.turnToExpand.answerStep, true);
    }
    if (target.groupKeyToExpand !== undefined) {
      virtualUiState.setGroupOpen(target.groupKeyToExpand, true);
    }
    const revealed = scroll.revealRowByKey(target.rowKey, "center");
    if (!revealed) {
      if (messageRevealRetryRef.current.seq !== pendingMessageReveal.seq) {
        messageRevealRetryRef.current = { seq: pendingMessageReveal.seq, attempts: 0 };
      }
      if (messageRevealRetryRef.current.attempts < 2) {
        messageRevealRetryRef.current.attempts += 1;
        setMessageRevealRetry((count) => count + 1);
        return;
      }
    }
    clearMessageRevealRequest(pendingMessageReveal.seq);
  }, [
    scroll,
    pendingMessageReveal,
    sessionId,
    entries,
    groupedView,
    nodeStore,
    openState,
    actions,
    virtualUiState,
    clearMessageRevealRequest,
    messageRevealRetry,
  ]);

  const virtualItems = scroll.virtualizer.getVirtualItems();
  const totalSize = scroll.virtualizer.getTotalSize();

  useAssistantReplyHoverReveal(scroll.columnRef, sessionId);

  const renderVirtualRowContent = (row: ChatVirtualRow): ReactNode => {
    switch (row.kind) {
      case "handoff":
        return (
          <div ref={handoffGateRef} data-chat-near-viewport-gate="">
            {handoffHistory && handoffMeta != null ? (
              <HandoffHistory
                key={sessionId}
                targetId={sessionId}
                handoff={handoffMeta}
                readHistory={handoffHistory}
                hostId={remoteHostId}
                onOpenSource={openSession}
                t={t}
              />
            ) : handoffMeta != null ? (
              <HandoffDivider
                handoff={handoffMeta}
                hostId={remoteHostId}
                onOpenSource={openSession}
                t={t}
              />
            ) : null}
          </div>
        );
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
            revealNodeKey={revealNodeKey}
            nodeStore={nodeStore}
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
            messageFork={messageFork}
            handoffAt={handoffEnabled ? openHandoffAt : undefined}
            loadTurnDiffs={loadTurnDiffs}
            messageEditing={messageEditing}
            messageRewind={messageRewind}
            loadImage={loadImage}
            renderMessageImages={renderMessageImages}
            fileMentions={fileMentions}
            renderSlot={renderSlot}
            t={t}
          />
        );
      case "group":
        return (
          <ChatGroupSeat
            groupKey={row.groupKey}
            useChatGroup={useChatGroup}
            revealNodeKey={revealNodeKey}
            nodeStore={nodeStore}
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
            messageFork={messageFork}
            handoffAt={handoffEnabled ? openHandoffAt : undefined}
            loadTurnDiffs={loadTurnDiffs}
            messageEditing={messageEditing}
            messageRewind={messageRewind}
            loadImage={loadImage}
            renderMessageImages={renderMessageImages}
            fileMentions={fileMentions}
            renderSlot={renderSlot}
            t={t}
          />
        );
      case "voice-transcript":
        return row.message.role === "user" ? (
          <div className={messageCss.userRow} data-voice-transcript="user">
            <div className={messageCss.userStack}>
              <div className={messageCss.bubble} data-user-bubble="">
                {row.message.text}
              </div>
            </div>
          </div>
        ) : (
          <div className={assistantCss.body} data-voice-transcript="assistant">
            <div className={css.voiceTranscriptText}>{row.message.text}</div>
          </div>
        );
      case "submission":
        return (
          <PendingSubmissionBubble
            submission={row.submission}
            renderMessageImages={renderMessageImages}
            onOpenFile={requestOpenFile}
            t={t}
          />
        );
      case "steering":
        return (
          <PendingSteeringBubble
            content={row.item.content}
            renderMessageImages={renderMessageImages}
            onOpenFile={requestOpenFile}
            t={t}
          />
        );
      case "edit-recovery":
        return (
          <SentMessageRecovery
            editing={messageEditing}
            renderMessageImages={renderMessageImages}
            onOpenFile={requestOpenFile}
            t={t}
          />
        );
      case "rewind-error":
        return <MessageRewindErrorBanner rewind={messageRewind} t={t} />;
      case "running":
        return (
          <RunningStatus
            startTime={effectiveRunningStartTime}
            compacting={
              runningFocus.kind === "fallback" ? runningFocus.mode === "compacting" : compacting
            }
            stale={
              runningFocus.kind === "fallback" ? runningFocus.mode === "stale" : statusUnconfirmed
            }
            progress={threadProgress}
            t={t}
          />
        );
      case "syncing":
        return (
          <div className={css.syncing} role="status" data-history-syncing>
            <StateDot state="ongoing" className={css.syncingIcon} />
            <span>{t("chat.syncing")}</span>
          </div>
        );
      default:
        return assertNever(row);
    }
  };

  const firstItem = virtualItems[0];
  const lastItem = virtualItems.at(-1);
  // During a WebKit gesture TanStack shifts the drawn rows before it can move scrollTop.
  // Keep the history trigger in that same coordinate space when the next page arrives.
  const rowShift =
    firstItem === undefined
      ? 0
      : firstItem.start -
        (scroll.virtualizer.measurementsCache[firstItem.index]?.start ?? firstItem.start);
  // Spacer geometry preserves negative `firstItem.start` offsets emitted by
  // `@tanstack/virtual-core >= 3.22.2` while iOS `_holdOffset` holds an active
  // touch/prepend correction. Without the negative lead margin, clamping
  // `beforeSpacerHeight` to 0 pushes visible rows downward during the hold and
  // teleports them upward when `_holdOffset` flushes.
  const beforeOffset = firstItem === undefined ? 0 : firstItem.start - scroll.scrollMargin;
  const beforeSpacerHeight = Math.max(0, beforeOffset);
  const negativeLeadMargin = beforeOffset < 0 ? beforeOffset : 0;
  const afterSpacerHeight = Math.max(
    0,
    totalSize - ((lastItem?.end ?? scroll.scrollMargin) - scroll.scrollMargin),
  );

  const revealFindTarget = useCallback(
    (target: {
      readonly seq?: number;
      readonly messageId?: string;
      readonly query?: string;
      readonly snippet?: string;
    }): boolean => {
      const resolved = findMessageRevealTarget({
        entries,
        groupedView,
        nodeStore,
        messageId: target.messageId,
        seq: target.seq,
        query: target.query ?? "",
        snippet: target.snippet ?? "",
      });
      if (resolved === null) return false;
      if (resolved.turnToExpand !== undefined) {
        actions.setTurnProcessOpen(
          resolved.turnToExpand.turn,
          resolved.turnToExpand.answerStep,
          true,
        );
      }
      if (resolved.groupKeyToExpand !== undefined) {
        virtualUiState.setGroupOpen(resolved.groupKeyToExpand, true);
      }
      return scroll.revealRowByKey(resolved.rowKey, "center");
    },
    [actions, entries, groupedView, nodeStore, scroll, virtualUiState],
  );

  const virtualWindowKey = `${String(firstItem?.key ?? "")}:${String(lastItem?.key ?? "")}:${virtualItems.length}:${rows.length}:${String(searchRevealedTurn ?? "")}`;
  const hasUnmountedRows = virtualItems.length < rows.length;
  const find = useChatFind({
    sessionId,
    openState,
    hasMore,
    virtualized: hasUnmountedRows,
    firstSeq,
    renderedCount: virtualItems.length,
    renderedKey: virtualWindowKey,
    headerInset: scroll.headerInset,
    entries,
    groupedView,
    nodeStore,
    pendingInputs,
    virtualUiState,
    revealRowByKey: scroll.revealRowByKey,
    scopeRef: frameRef,
    columnRef: scroll.columnRef,
    loadThrough,
    flushTailHydration: NOOP_FLUSH_TAIL_HYDRATION,
    revealTarget: revealFindTarget,
  });

  const findPortalHost = frameRef.current?.closest("[data-conversation-content]") ?? null;

  return (
    <ImageLightboxGalleryProvider
      scopeKey={sessionId}
      containerRef={frameRef}
      collectItems={collectGalleryItems}
      resolveFilePath={resolveGalleryFilePath}
      labels={galleryLabels}
      onInsertAnnotatedImage={canAnnotate ? undefined : null}
    >
      <ChatVirtualStateContext.Provider value={virtualUiState}>
        <LoadingSurfaceRegistryProvider value={loadingSurfaceRegistry}>
          <ChatRunningFocusProvider
            focus={runningFocus}
            startTime={effectiveRunningStartTime}
            progress={threadProgress}
            stale={statusUnconfirmed}
            t={t}
          >
            <RenderedUiCardIdsContext.Provider value={renderedUiCardIds}>
              <div
                ref={frameRef}
                className={css.frame}
                data-chat-virtualized=""
                data-chat-find-scope=""
              >
                <ChatFindBar
                  find={find}
                  topOffset={scroll.headerInset}
                  portalTarget={findPortalHost}
                  t={t}
                />
                {scroll.initialized && (
                  <TurnNavigator
                    variant="primary"
                    scrollElementRef={scroll.listRef}
                    items={railItems}
                    activeTurn={scroll.activeTurn}
                    busyTurn={scroll.busyTurn}
                    onNavigate={scroll.navigateToTurn}
                    t={t}
                  />
                )}
                <div className={css.root}>
                  <div ref={scroll.listRef} className={css.scroll} data-conversation-scroll="">
                    <div ref={scroll.columnRef} className={css.column} data-chat-flow="">
                      {hasMore && (
                        <div
                          ref={scroll.olderSentinelRef}
                          className={css.olderSentinel}
                          style={{ top: scroll.headerInset + rowShift }}
                          data-chat-older-sentinel=""
                        >
                          {loadingOlder && olderError == null && (
                            <div className={css.older}>
                              <DelayedOlderLoadingLabel label={t("chat.loadingOlder")} />
                            </div>
                          )}
                        </div>
                      )}
                      <div
                        ref={scroll.topChromeRef}
                        className={css.topChrome}
                        style={
                          hasTopChrome && scroll.headerInset > 0
                            ? { paddingTop: scroll.headerInset + 8 }
                            : undefined
                        }
                      >
                        {showOlderError && olderError != null && (
                          <div className={css.older}>
                            <span role="alert">
                              {t("chat.loadOlderError", { message: olderError.message })}
                            </span>
                            <button
                              type="button"
                              disabled={loadingOlder}
                              onClick={scroll.loadEarlier}
                            >
                              {t("chat.retryOlder")}
                            </button>
                          </div>
                        )}
                        {showLoadingHint && (
                          <div className={css.hint}>{t("chat.loadingHistory")}</div>
                        )}
                        {showOpenError && openError !== null && (
                          <div
                            className={awaitingHistory ? css.syncing : css.openError}
                            role={awaitingHistory ? "status" : "alert"}
                          >
                            <span className={css.openErrorText}>
                              {awaitingHistory
                                ? t("chat.initialHistoryAccepted")
                                : t("chat.loadError", {
                                    message: openError.message,
                                    code: openError.code,
                                  })}
                            </span>
                            {retryOpen !== undefined && (
                              <Button
                                size="sm"
                                variant="outline"
                                className={css.openErrorAction}
                                onClick={retryOpen}
                              >
                                {awaitingHistory ? t("chat.retryHistory") : t("retry")}
                              </Button>
                            )}
                          </div>
                        )}
                      </div>
                      <ChatMarkdown
                        key={sessionId}
                        openExternalLink={openExternalLink}
                        openLinkInSidebar={browserAvailable ? openLinkInSidebar : undefined}
                        hideLocalFileActions={isRemote}
                        saveFileAs={
                          !isRemote || remoteHost?.workspaceFiles ? saveFileAs : undefined
                        }
                        resolveLink={resolveLink}
                        openFile={requestOpenFile}
                        fileImages={fileImages}
                        fileVideos={fileVideos}
                        registerWideTable={scroll.registerWideTable}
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
                          const pendingHoverReveal =
                            (row.kind === "submission" || row.kind === "steering") &&
                            !row.isLatestUserInput
                              ? "hover"
                              : undefined;
                          const suppressedReceipt =
                            row.kind === "node" &&
                            (row.nodeKind === "user" || row.nodeKind === "steering") &&
                            isSuppressedUiCardReceiptNode(
                              nodeStore.get(row.nodeKey),
                              renderedUiCardIds,
                            );
                          const effectiveGapBefore = suppressedReceipt ? 0 : row.gapBefore;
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
                                data-chat-row-key={row.key}
                                ref={scroll.virtualizer.measureElement}
                                className={css.virtualRow}
                                style={
                                  effectiveGapBefore > 0 || (idx === 0 && negativeLeadMargin < 0)
                                    ? {
                                        ...(effectiveGapBefore > 0
                                          ? { paddingTop: effectiveGapBefore }
                                          : {}),
                                        ...(idx === 0 && negativeLeadMargin < 0
                                          ? { marginTop: negativeLeadMargin }
                                          : {}),
                                      }
                                    : undefined
                                }
                                data-actions-reveal={pendingHoverReveal}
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
                    extraActions={selectionExtraActions}
                    container={scroll.columnRef}
                  />
                )}
                <InlineFileHoverPreview
                  containerRef={scroll.columnRef}
                  readFilePreview={readFilePreview}
                  openFile={requestOpenFile}
                  t={t}
                />
                {scroll.showReturnButton && (
                  <div className={css.toBottomSlot}>
                    <button
                      type="button"
                      className={css.toBottom}
                      aria-label={t("chat.toBottom")}
                      onClick={scroll.returnToBottom}
                    >
                      <IconChevronDownOutlineRegular />
                    </button>
                  </div>
                )}
                {activeHandoffTarget !== null &&
                  handoff !== undefined &&
                  loadModelCatalog !== undefined && (
                    <HandoffModal
                      key={`${sessionId}:${activeHandoffTarget.atSeq ?? "latest"}:${activeHandoffTarget.initialHarnessId ?? "auto"}`}
                      open
                      atSeq={activeHandoffTarget.atSeq}
                      currentHarnessId={currentHarnessId}
                      initialHarnessId={activeHandoffTarget.initialHarnessId}
                      groupBindingsState={handoffGroupBindings?.()}
                      loadGroupBindings={loadHandoffGroupBindings}
                      loadModelCatalog={loadModelCatalog}
                      loadRoles={loadHandoffRoles}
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
            </RenderedUiCardIdsContext.Provider>
          </ChatRunningFocusProvider>
        </LoadingSurfaceRegistryProvider>
      </ChatVirtualStateContext.Provider>
    </ImageLightboxGalleryProvider>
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
