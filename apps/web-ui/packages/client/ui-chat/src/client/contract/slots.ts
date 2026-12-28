/** Chat-owned Slot declarations and composed component props. */
import type { ReactNode } from "react";
import type { MessageId } from "@deepseek-ai/dsh-llm/brand";
import type {
  AgentRole,
  ResponseAnnotation,
  ThreadHandoffExpectedGroupMember,
  ThreadHandoffGroupRebindFailure,
  ThreadHandoffHistoryPage,
  ThreadHandoffInFlightWatch,
  ThreadHandoffMetadata,
  ThreadHandoffReboundGroup,
  ThreadHandoffReboundWatch,
  ThreadHandoffWatchRebindFailure,
} from "@codexhost/shared-contracts";
import type { BrowserElementAnnotation } from "@codexhost/shared-contracts/browser-annotation";
import type { ModelCatalog, RemoteResult } from "@deepseek-ai/dsh-api-remotes/client";
import type {
  WorkspaceFileRange,
  WorkspaceFileText,
} from "@deepseek-ai/dsh-api-workspace-files/types";
import type { SessionEvent, SessionId, SessionSeq } from "@deepseek-ai/dsh-session/types";
import type { SelectionAnnotationDraft } from "@deepseek-ai/dsh-client-ui-primitives";
import type {
  CommandNode,
  CompactionSummaryNode,
  ConversationLocationDataStore,
  ConversationMessageRevealRequest,
  ConversationTurnDataMap,
  ConversationGroupData,
  GroupKey,
  GroupSnapshot,
  MessageImageLoader,
  MessageImagesOwnerProps,
  NodeReference,
  RenderMessageImages,
  TurnLocation,
} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type {
  HostObservable,
  InjectFace,
  KeyedSnapshotSelectorHook,
  PropsLocale,
  PropsRenderSlots,
  PropsRuntime,
  PropsStore,
  SlotHookFactory,
  SnapshotSelectorHook,
} from "@deepseek-ai/dsh-client-ui-slots";
import type { ConnectionHandle } from "@deepseek-ai/dsh-client-connection/client";
import type { ObservableSnapshot } from "@deepseek-ai/dsh-client-store";
import type {
  MarkdownFileMentions,
  MarkdownLinkResolver,
  DiffHunk,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { WorkspaceFileChangeEvidence } from "@deepseek-ai/dsh-api-workspace-files/client";
import type {} from "@deepseek-ai/dsh-client-ui-layout/client";
import type { createChatStore } from "../stores.ts";
import type { ChatKey } from "../locale.ts";
import type { ChatPresentationPolicy } from "../presentation-policy.ts";
import type { ToolCallId } from "./store.ts";
import type { ChatConversationViewNode, ChatNode, ChatNodeKind } from "./chat-nodes.ts";
import type {
  ChatNodeProcessSource,
  ChatNodeSource,
  ChatSnapshot,
  ChatTurnProcessPresentation,
} from "./snapshot.ts";
import type { TurnProcessSpec } from "./turn-process.ts";

/** Selector hook over the current Conversation binding's Chat target. */
export type UseChat = SnapshotSelectorHook<ChatSnapshot>;

/** Per-key selector hook over one Chat Node. */
export type UseChatNode = KeyedSnapshotSelectorHook<ChatConversationViewNode | undefined>;

/** Per-key selector hook over one Chat Node's Turn-process presentation. */
export type UseChatNodeProcess = KeyedSnapshotSelectorHook<ChatTurnProcessPresentation | undefined>;

/**
 * Selector hook over the live presentation policy. Callers select one field or
 * a derived conclusion, never the whole policy, so a mode change re-renders
 * only components whose selected value changed.
 */
export type UsePresentation = SnapshotSelectorHook<ChatPresentationPolicy>;

/** Where in a file an open should land. */
export interface OpenFileOptions {
  /** 1-based line to reveal; absent = the file's beginning. */
  readonly line?: number;
  /** Original Chat-card diff evidence to expose beside the file in Sidebar. */
  readonly change?: WorkspaceFileChangeEvidence;
  /** Hand the original file to the Host operating system's default application. */
  readonly external?: boolean;
  /** Reveal the original file's containing folder on the Host desktop. */
  readonly reveal?: boolean;
}

/** Owner currency of the completed-Turn extension chain. */
export interface TurnTailOwnerProps {
  turn: TurnLocation;
  seq: number;
  openFile: (path: string, options?: OpenFileOptions) => void;
}

/** Owner currency of finalized-assistant actions. */
export interface AssistantActionOwnerProps {
  messageId: MessageId;
}

/** Stable quota failure codes retained in the Session log; both raise the frame-wide notice. */
export type QuotaNoticeCode = "QUOTA" | "ACCOUNT_QUOTA";

/** The notice on display; `seq` keys remounts so an unretained later notice restarts its transient display. */
export interface QuotaNoticeState {
  /** Stable failure code retained in the Session log. */
  code: QuotaNoticeCode;
  /** Per-publication sequence; the host keys its surface by it. */
  seq: number;
}

/** Owner currency of one quota notice offered to the frame-wide chain. */
export interface QuotaNoticeOwnerProps {
  /** Stable failure code retained in the Session log. */
  code: QuotaNoticeCode;
  /** Provider-neutral notice copy in the active locale. */
  message: string;
  /** Take the notice down. */
  dismiss: () => void;
  /**
   * Prevent later quota failures from replacing this notice. Dismissal clears
   * all holds; releasing the last hold resumes future notices without replay.
   * Callers must release on unmount.
   * @returns idempotent release that cannot clear another hold.
   */
  keepOpen: () => () => void;
}

/** Quota notice host share: the notice on display and its dismissal. */
export interface QuotaNoticeInjected {
  hooks: {
    /** The notice on display, or none. */
    notice: HostObservable<QuotaNoticeState | null>;
  };
  /** Take the notice down. */
  dismissNotice: () => void;
  /**
   * Acquire a hold with the lifecycle defined by QuotaNoticeOwnerProps.keepOpen.
   * @returns idempotent release, or a no-op when no notice is live.
   */
  keepNoticeOpen: () => () => void;
}

/** Full props of the Chat-owned frame-wide quota notice host. */
export type QuotaNoticeHostProps = PropsRuntime<"shell.overlay"> &
  PropsLocale<"chat"> &
  PropsRenderSlots<"shell.quota-notice"> &
  InjectFace<QuotaNoticeInjected>;

/** Product-owned application links and their directory presentation. */
export interface ChatLinks {
  resolve: MarkdownLinkResolver;
  /** Session-scoped link resolver so host-relative links inherit a remote Session's host. */
  resolveForSession?: (sessionId: SessionId) => MarkdownLinkResolver;
  saveAs?: (sessionId: SessionId, path: string) => Promise<void>;
  describe?: (href: string) => { title: string; icon: ReactNode } | undefined;
  /** Resolve a Thread watch notice target on `hostId` (or `sessionId`'s host when omitted), loading its summary on demand when absent from the list. */
  watchTarget?: (
    sessionId: SessionId,
    threadId: string,
    hostId?: string,
  ) => { href: string; sessionUrl: string; open: () => void } | undefined;
}

/** Optional prose file-mention provider consumed by Chat. */
export interface ChatFileMentions {
  /**
   * Resolve prose links for one closing Turn.
   * @param owner - closing-Turn identity and file opener.
   * @param sessionId - viewed Session, including when history is inherited from a fork.
   * @returns link resolver when available.
   */
  forClosing(owner: TurnTailOwnerProps, sessionId: SessionId): MarkdownFileMentions | undefined;
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    /** Optional prose file-mention provider. */
    chatFileMentions: ChatFileMentions;
    /** Optional application-link resolver owned by the product integration. */
    chatLinks: ChatLinks;
  }
}

/** Hook constrained to business data published on the current Chat Node's Turn. */
export type UseChatNodeTurnData = <Key extends Extract<keyof ConversationTurnDataMap, string>>(
  key: Key,
) => Readonly<ConversationTurnDataMap[Key]> | undefined;

/**
 * Subscribe to enclosing-Turn resets and own one initially collapsed disclosure.
 * Each invocation has independent open state; display-mode changes do not reset it.
 * @returns the current open state, explicit setter, and toggle action.
 */
export type UseDisclosure = () => {
  readonly expanded: boolean;
  /** @param open - whether this disclosure is expanded. */
  readonly setExpanded: (open: boolean) => void;
  readonly toggle: () => void;
};

/** Stable sources bound to one rendered Chat Node. */
export interface ChatNodeHookContext {
  readonly turnData: ConversationLocationDataStore<ConversationTurnDataMap> | undefined;
  readonly disclosureReset: ObservableSnapshot<number>;
}

/** Slot-level Hook factories for keyed Chat renderers. */
export interface ChatNodeInjected {
  hooks: {
    turnData: SlotHookFactory<"conversation.chat.node", UseChatNodeTurnData>;
    disclosure: SlotHookFactory<"conversation.chat.node", UseDisclosure>;
  };
}

export interface SentMessageEditReceipt {
  status: "accepted" | "rejected" | "unconfirmed" | "reverted";
  message?: string;
}
export interface MessageRewindTarget {
  readonly seq: number;
  readonly rangeId: string;
  readonly turnsToDrop: number;
  readonly active: boolean;
}
export interface MessageRewindReceipt {
  readonly status: "rewound" | "rejected" | "unconfirmed";
  readonly reason?: "rangeChanged";
  readonly text?: string | undefined;
  readonly rpcId?: string | undefined;
  readonly interrupted?: boolean | undefined;
  readonly turnsRemoved?: number | undefined;
  readonly message?: string | undefined;
}
export interface MessageForkController {
  readonly pendingSeq: number | null;
  readonly error: { readonly seq: number; readonly message: string } | null;
  fork(seq: number): void;
}
export interface MessageRewindController {
  readonly targets: ReadonlyMap<number, MessageRewindTarget>;
  readonly openSeq: number | null;
  readonly pendingSeq: number | null;
  readonly blockedReason: "queue" | "editing" | null;
  readonly error: string | null;
  readonly sessionError: string | null;
  open(seq: number): void;
  close(): void;
  dismissError(): void;
  confirm(seq: number, fallbackText: string): void;
}
export interface SentMessageEditing {
  targetSeq: number | null;
  draft: {
    seq: number;
    text: string;
    content: readonly unknown[];
    responseAnnotations: readonly ResponseAnnotation[];
    browserAnnotations?: readonly BrowserElementAnnotation[];
    pending: boolean;
    blocked: boolean;
    error?: string;
  } | null;
  begin(
    seq: number,
    text: string,
    content: readonly unknown[],
    responseAnnotations?: readonly ResponseAnnotation[],
    browserAnnotations?: readonly BrowserElementAnnotation[],
  ): void;
  change(text: string): void;
  cancel(): void;
  send(): void;
}

export interface ChatHandoffInput {
  readonly atSeq?: number;
  readonly targetHarnessId: string;
  readonly targetModel?: string;
  readonly targetThinkingOptionId?: string;
  /** Configured Role to hand off to; the Host applies its Harness, Model, and instructions. */
  readonly targetRoleSlug?: string;
  readonly rebindGroupMembers?: boolean;
  readonly rebindWatches?: boolean;
  readonly expectedGroupMember?: ThreadHandoffExpectedGroupMember;
}

export interface ChatHandoffRequest extends ChatHandoffInput {
  readonly sessionId: string;
}

export interface ChatHandoffResult {
  readonly sessionId: string;
  readonly handoff: ThreadHandoffMetadata;
  readonly reboundGroups?: readonly ThreadHandoffReboundGroup[];
  readonly groupRebindFailures?: readonly ThreadHandoffGroupRebindFailure[];
  readonly reboundWatches?: readonly ThreadHandoffReboundWatch[];
  readonly inFlightWatches?: readonly ThreadHandoffInFlightWatch[];
  readonly watchRebindFailures?: readonly ThreadHandoffWatchRebindFailure[];
}

export interface ChatHandoffGroupBinding {
  readonly roomId: string;
  readonly roomTitle: string;
  readonly memberId: string;
  readonly displayName: string;
}

export type ChatHandoffGroupBindingsState =
  | { readonly status: "ready"; readonly bindings: readonly ChatHandoffGroupBinding[] }
  | { readonly status: "loading" }
  | { readonly status: "error"; readonly message?: string };

export interface ChatHandoffModalRequest {
  readonly seq: number;
  readonly sessionId: SessionId;
  readonly targetHarnessId?: string;
  readonly atSeq?: number;
}

export interface ChatHandoffLauncher {
  open(
    sessionId: SessionId,
    options?: { readonly targetHarnessId?: string; readonly atSeq?: number },
  ): void;
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    chatTurnDiffs: {
      read(sessionId: string, turn: number, path?: string): Promise<readonly DiffHunk[]>;
    };
    chatMessageEditing: {
      send(sessionId: string, atSeq: number, text: string): Promise<SentMessageEditReceipt>;
    };
    chatMessageRewind: {
      rewind(sessionId: string, atSeq: number, rangeId: string): Promise<MessageRewindReceipt>;
    };
    chatHandoff: {
      handoff(request: ChatHandoffRequest): Promise<ChatHandoffResult>;
      history?(sessionId: string, beforeTurn?: number): Promise<ThreadHandoffHistoryPage>;
      groupMemberships?(sessionId: string): ChatHandoffGroupBindingsState;
      loadGroupMemberships?(sessionId: string): Promise<readonly ChatHandoffGroupBinding[]>;
      /** Configured Roles that can be handoff targets. */
      loadRoles?(): Promise<readonly AgentRole[]>;
      onHandoffCompleted?(sourceSessionId: string, result: ChatHandoffResult): void;
    };
    chatHandoffLauncher: ChatHandoffLauncher;
  }
}
declare module "@deepseek-ai/dsh-session-projection/types" {
  interface SessionProjectionMap {
    sentMessageEdit: { seq: number | null };
    messageRewind: { readonly targets: readonly MessageRewindTarget[] };
  }
}

/** Owner props for the read-only transcript slot (`conversation.chat.readonly`). */
export interface ReadOnlyChatOwnerProps {
  /** Synthetic non-session identifier for React keying and isolated scope identity. */
  readonly readOnlyId: string;
  /** Opt into in-memory reading restoration for this transcript and history generation. */
  readonly readingKey?: string;
  /** Monotonic DSH SessionEvent[] transcript (projected via ChThreadView). */
  readonly events: readonly SessionEvent[];
  /** Source turn IDs in transcript order, including turns without a displayed reply. */
  readonly turnIds?: readonly string[];
  /** Whether the underlying related Thread is actively running. */
  readonly running: boolean;
  readonly cwd?: string | undefined;
  readonly turnTimes?: Readonly<
    Record<string, { readonly start: number | null; readonly end: number | null }>
  >;
  readonly turnChanges?: Readonly<Record<string, readonly unknown[]>>;
  /** Load full diffs for one displayed Turn when its summary omits inline hunks. */
  readonly loadTurnDiffs?:
    ((turn: number, path?: string) => Promise<readonly DiffHunk[]>) | undefined;
  /** Append one completed assistant reply to the parent session's main draft without sending. */
  readonly bringToMain?: ((text: string) => boolean) | undefined;
  /** Attach a selected assistant passage (with optional comment) to the current Side Chat draft. */
  readonly onQuoteSelection?: ((draft: SelectionAnnotationDraft) => boolean) | undefined;
  readonly loadImage: MessageImageLoader;
  readonly topBanner?: ReactNode;
  readonly hasOlder?: boolean;
  readonly loadingOlder?: boolean;
  readonly loadOlderLabel?: string;
  readonly loadingOlderLabel?: string;
  readonly onLoadOlder?: () => void | Promise<void>;
  readonly empty?: ReactNode;
}

/** Stable owner currency delivered to a keyed Chat renderer. */
export interface ChatNodeOwnerProps {
  /** Read-only transcript mode: suppresses turn-tail extensions and assistant write actions. */
  readOnly?: boolean;
  /** Renderer-owned Node portion selected by the grouping Definition. */
  groupPart?: string;
  cwd?: string | undefined;
  /** Open the current source file of a skill referenced by a sent message. */
  openSkill: (name: string) => void;
  openFile: (path: string, options?: OpenFileOptions) => void;
  inspectCall: ((callId: ToolCallId) => void) | undefined;
  forkAt?: ((seq: number) => Promise<void>) | undefined;
  messageFork?: MessageForkController | undefined;
  handoffAt?: ((seq: number) => void) | undefined;
  bringToMain?: ((text: string) => boolean) | undefined;
  loadTurnDiffs?: ((turn: number, path?: string) => Promise<readonly DiffHunk[]>) | undefined;
  messageEditing?: SentMessageEditing | undefined;
  messageRewind?: MessageRewindController | undefined;
  /**
   * Session-authorized image loader, down-threaded from the Chat view so a
   * chat-node renderer can render the attachment presentation slot directly
   * with only the durable references plus this loader, instead of receiving a
   * rendering closure.
   */
  loadImage: MessageImageLoader;
  renderMessageImages: RenderMessageImages;
  fileMentions: (owner: TurnTailOwnerProps) => MarkdownFileMentions | undefined;
  /** Turn-process state when this Node belongs to a projected Turn. */
  turnProcess?: TurnProcessOwnerProps | undefined;
  /**
   * Annotations of the user message this Node's Turn answers, in attachment
   * order; empty when the Turn answers a message without any. The seat resolves
   * them per Node, so every renderer receives the array it actually reads.
   */
  responseAnnotations: readonly ResponseAnnotation[];
}

/** Shared presentation state for one Turn-process answer generation. */
export interface TurnProcessOwnerProps {
  /** Process content eligible to share one Turn-level disclosure. */
  readonly hasContent: boolean;
  readonly spec: TurnProcessSpec;
  readonly foldable: boolean;
  readonly open: boolean;
  setOpen(open: boolean): void;
}

/** Shared presentation policy source for renderers that depend on the work-details mode. */
export interface PresentationInjected {
  hooks: {
    /** Live presentation policy derived from the accepted work-details mode. */
    presentation: ObservableSnapshot<ChatPresentationPolicy>;
  };
}

/** Full props of one keyed Chat renderer. */
export type ChatNodeViewProps<Kind extends ChatNodeKind = ChatNodeKind> = PropsRuntime<
  "conversation.chat.node",
  Kind
> &
  PropsLocale<"chat">;

/** Command-row owner share. */
export interface CommandRowOwnerProps {
  node: CommandNode;
  compaction?: CompactionSummaryNode;
}

/** Full props of a registered command row. */
export type CommandRowProps = PropsRuntime<"conversation.chat.commandview">;

/** Shared Chat store handle. */
export type ChatStore = ReturnType<typeof createChatStore>;

/** In-memory row-level reader position (`null` in the store means following tail). */
export interface ChatScrollPosition {
  readonly anchorKey: string;
  readonly offsetInRow: number;
}

/** Business callbacks injected into the Chat view. */
export interface ChatViewInjected {
  connection: Pick<ConnectionHandle, "state">;
  hooks: {
    /** Live presentation policy derived from the accepted work-details mode. */
    presentation: ObservableSnapshot<ChatPresentationPolicy>;
    /** Whether the Sidebar Browser is registered. */
    browserAvailable: ObservableSnapshot<boolean>;
    /** Pending cross-Harness handoff modal open request initiated outside ChatView. */
    handoffRequest: ObservableSnapshot<ChatHandoffModalRequest | null>;
    /** Pending semantic message-reveal request (e.g. from Global Search). */
    messageRevealRequest: ObservableSnapshot<ConversationMessageRevealRequest | null>;
  };
  keyedHooks: {
    /** Resolve the stable source for one Chat Node key. */
    chatNode: (key: string) => ChatNodeSource;
    /** Resolve the stable Turn-process source for one Chat Node key. */
    chatNodeProcess: (key: string) => ChatNodeProcessSource;
    /** Resolve one optional group without subscribing the root View to its data. */
    chatGroup: (
      key: string,
    ) => ObservableSnapshot<GroupSnapshot<ConversationGroupData<"chat">> | undefined> | undefined;
  };
  /** Open the current source file of a skill referenced by a sent message. */
  openSkill: (name: string) => void;
  /** Open one HTTP(S) message link at the selected destination, using an external tab if Sidebar Browser is unavailable. */
  openExternalLink: (url: string) => void;
  /** Open one HTTP(S) message link in Sidebar Browser when available. */
  openLinkInSidebar: (url: string) => boolean;
  /** Resolve product-specific message links without exposing their protocols to Chat. */
  resolveLink?: MarkdownLinkResolver | undefined;
  openFile: (path: string, options?: OpenFileOptions) => Promise<void>;
  /** Bounded workspace file line-window read for inline hover previews. */
  readFilePreview?:
    | ((
        path: string,
        range: WorkspaceFileRange,
        signal?: AbortSignal,
      ) => Promise<RemoteResult<WorkspaceFileText>>)
    | undefined;
  saveFileAs?: ((path: string) => Promise<void>) | undefined;
  retryOpen?: (() => void) | undefined;
  loadOlder: () => void;
  /** Jump loader: page history back through seq; resolves when the window covers it. */
  loadThrough: (seq: SessionSeq) => Promise<void>;
  loadImage: MessageImageLoader;
  chatScroll: {
    save: (position: ChatScrollPosition | null) => void;
    read: () => ChatScrollPosition | null;
  };
  forkAt?: ((seq: number) => Promise<void>) | undefined;
  openSession: (sessionId: string) => void;
  handoff?: ((input: ChatHandoffInput) => Promise<void>) | undefined;
  handoffHistory?:
    ((sessionId: string, beforeTurn?: number) => Promise<ThreadHandoffHistoryPage>) | undefined;
  handoffGroupBindings?: (() => ChatHandoffGroupBindingsState) | undefined;
  loadHandoffGroupBindings?: (() => Promise<readonly ChatHandoffGroupBinding[]>) | undefined;
  clearHandoffRequest: (seq: number) => void;
  clearMessageRevealRequest: (seq: number) => void;
  loadModelCatalog?: (() => Promise<ModelCatalog>) | undefined;
  loadHandoffRoles?: (() => Promise<readonly AgentRole[]>) | undefined;
  editMessage?: ((seq: number, text: string) => Promise<SentMessageEditReceipt>) | undefined;
  rewindMessage?: ((seq: number, rangeId: string) => Promise<MessageRewindReceipt>) | undefined;
  restoreRewoundPrompt?:
    ((input: { readonly text: string; readonly rpcId?: string }) => void) | undefined;
  loadTurnDiffs?: ((turn: number, path?: string) => Promise<readonly DiffHunk[]>) | undefined;
  fileMentions: (owner: TurnTailOwnerProps) => MarkdownFileMentions | undefined;
}

/** Props passed to the optional standalone `subagent_collab` per-Turn group renderer. */
export interface SubagentGroupOwnerProps {
  readonly groupKey: GroupKey;
  readonly turn: number;
  readonly closed: boolean;
  readonly revision: number;
  readonly members: readonly NodeReference[];
  readonly nodeStore: ChatNodeStore;
  readonly open: boolean;
  readonly setOpen: (open: boolean) => void;
}

/** Full Chat view props. */
export type ChatViewSlotProps = PropsRuntime<"conversation.view"> &
  PropsRenderSlots<
    "conversation.chat.node" | "conversation.message.images" | "conversation.chat.subagentGroup"
  > &
  PropsStore<ChatStore> &
  InjectFace<ChatViewInjected> &
  PropsLocale<"chat">;

/** Full props of the durable-message image renderer. */
export type MessageImagesProps = PropsRuntime<"conversation.message.images"> &
  PropsLocale<"conversation">;

declare module "@deepseek-ai/dsh-client-ui-slots" {
  interface SessionStandardProps {
    /** Selector hook over the current Conversation binding's Chat target. */
    useChat: UseChat;
  }

  interface LocaleNamespaceMap {
    /** Chat target, transcript node, statistics, and details copy. */
    chat: ChatKey;
  }

  interface SlotMap {
    /**
     * Final Chat node renderer, keyed by `ChatNodeKind`. The component receives
     * the typed node, shared Chat actions, and Turn-data hook. Reusing a key
     * replaces that node renderer; a kind with no occupant renders no row.
     */
    "conversation.chat.node": {
      kind: "keyed";
      scope: "session";
      owner: ChatNodeOwnerProps;
      keyProps: { [Kind in ChatNodeKind]: { node: ChatNode<Kind> } };
      hookContext: ChatNodeHookContext;
      inject: ChatNodeInjected;
    };
    /**
     * Renderer for one consecutive group of durable message images. The owner
     * supplies image references, an authorized loader, and alignment. A
     * registration replaces the shipped gallery; without one, images are omitted.
     */
    "conversation.message.images": {
      kind: "single";
      scope: "session";
      owner: MessageImagesOwnerProps;
    };
    /**
     * Standalone per-Turn `subagent_collab` group disclosure renderer.
     * Falls back to rendering individual member seats when unoccupied.
     */
    "conversation.chat.subagentGroup": {
      kind: "single";
      scope: "session";
      owner: SubagentGroupOwnerProps;
    };
    /**
     * Command row keyed by the command name. The component receives the folded
     * command lifecycle and linked compaction when present. Reusing a key
     * replaces that command renderer; an unoccupied key uses the generic card.
     */
    "conversation.chat.commandview": {
      kind: "keyed";
      scope: "session";
      owner: CommandRowOwnerProps;
    };
    /**
     * Ordered feature contributions before a completed Turn's action row. Each
     * entry receives the Turn, closing sequence, and file opener. A fresh `id`
     * adds an entry; entries without content return null.
     */
    "conversation.chat.turnTail": { kind: "list"; scope: "session"; owner: TurnTailOwnerProps };
    /**
     * Ordered actions for one finalized assistant message. Each entry receives
     * the durable message id; a fresh `id` adds an action and reusing one replaces
     * that entry. With no entries, the standard action row remains unchanged.
     */
    "conversation.chat.assistant-actions": {
      kind: "list";
      scope: "session";
      owner: AssistantActionOwnerProps;
    };
    /**
     * Read-only chat transcript renderer reusing the main conversation's
     * ChatNodeList, ProcessGroup folding, Markdown, attachments, and tool views
     * without registering a real Session or rendering any write controls.
     */
    "conversation.chat.readonly": {
      kind: "single";
      scope: "session";
      owner: ReadOnlyChatOwnerProps;
    };
    /** A retained Session, read-only and independent of the selected conversation. */
    "conversation.chat.preview": {
      kind: "single";
      scope: "session";
      owner: {
        readonly empty: ReactNode;
        readonly unavailable: ReactNode;
        readonly loading: ReactNode;
      };
    };
    /** Dedicated read-only transcript slot for the standalone Side Chat right-sidebar tab. */
    "conversation.chat.readonly.sidechat": {
      kind: "single";
      scope: "session";
      owner: ReadOnlyChatOwnerProps;
    };
    /**
     * Frame-wide quota notice chain. The Chat-owned host in `shell.overlay`
     * offers the one live notice; the first entry whose selector claims its
     * code takes over the surface, and the all-decline case renders the host's
     * generic warning Toast. The host lives outside the Chat panel, so a notice
     * survives switching or closing the panel that reported it.
     */
    "shell.quota-notice": { kind: "chain"; scope: "root"; owner: QuotaNoticeOwnerProps };
  }
}
