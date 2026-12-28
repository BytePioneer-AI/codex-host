/** Register the Chat Conversation target, renderers, stats, and details surface. */
import { ChangesDock } from "./chat/ChangesDock.tsx";
import type {} from "@deepseek-ai/dsh-client-product-analytics/client";
import type { Context } from "@deepseek-ai/cordis";
import type { ConnectionHandle } from "@deepseek-ai/dsh-client-connection/client";
import type { ImageAttachmentRef } from "@deepseek-ai/dsh-attachment";
import type {} from "@deepseek-ai/dsh-api-remotes/client";
import type { SessionBinding } from "@deepseek-ai/dsh-api-session-controller/client";
import type {
  ConversationMessageRevealRequest,
  GroupKey,
} from "@deepseek-ai/dsh-client-ui-conversation/client";
import {
  allowNativeForegroundHandoff,
  createSnapshotStore,
  type ObservableSnapshot,
} from "@deepseek-ai/dsh-client-store";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar-right/client";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar-browser/client";
import type {} from "@deepseek-ai/dsh-client-ui-input-trigger/client";
import {
  isAbsoluteWorkspacePath,
  resolveWorkspacePath,
} from "@deepseek-ai/dsh-util-workspace-path";
// Type-only service and declaration merges used by the apply world.
import type {} from "@deepseek-ai/dsh-client-locale/client";
import type {} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type {} from "@deepseek-ai/dsh-client-ui-layout/client";
import type {} from "@deepseek-ai/dsh-client-ui-renderer/client";
import type {} from "@deepseek-ai/dsh-client-ui-session/client";
import type {} from "@deepseek-ai/dsh-client-ui-settings/client";
import type {} from "@deepseek-ai/dsh-client-ui-workspace/client";
import type {
  ChatHandoffModalRequest,
  ChatNodeInjected,
  ChatScrollPosition,
  ChatViewInjected,
  QuotaNoticeInjected,
  QuotaNoticeState,
  TurnTailOwnerProps,
} from "./contract/slots.ts";
import type { ChatSnapshot } from "./contract/snapshot.ts";
import { EMPTY_CHAT_SNAPSHOT } from "./contract/snapshot.ts";
import { ApprovalCommand } from "./chat/ApprovalCommand.tsx";
import { ChatView } from "./chat/ChatView.tsx";
import {
  ReadOnlyChatView,
  ReadOnlySessionPreview,
  type ReadOnlyChatInjected,
  type SessionPreviewInjected,
} from "./chat/ReadOnlyChatView.tsx";
import { registerChatNodeRenderers } from "./chat/register-node-renderers.ts";
import { registerConversationNodes } from "./conversation-nodes/register.ts";
import { QuotaNoticeHost } from "./chat/QuotaNoticeHost.tsx";
import { NS, loaders as localeLoaders } from "./locale.ts";
import {
  TranscriptViewRow,
  type TranscriptViewRowInjected,
} from "./settings/TranscriptViewRow.tsx";
import { createChatStore } from "./stores.ts";
import { TranscriptViewPolicy } from "./transcript-view.ts";
import { derivePresentationPolicy } from "./presentation-policy.ts";
import {
  CHAT_SETTINGS_NAMESPACE,
  DEFAULT_LINK_OPENING,
  DEFAULT_TRANSCRIPT_VIEW_MODE,
  type ChatSettings,
} from "../chat-settings.ts";
import { LinkOpeningRow, type LinkOpeningRowInjected } from "./settings/LinkOpeningRow.tsx";
import { openWorkspaceLink } from "./open-workspace-link.ts";
import { useTurnDataValue } from "./chat/use-turn-data.ts";
import { bindDisclosure } from "./chat/use-disclosure.ts";

const CHAT_NODE_INJECT: ChatNodeInjected = {
  hooks: {
    turnData: (_standard, { turnData }) =>
      function useTurnData(key) {
        return useTurnDataValue(turnData, key);
      },
    disclosure: (_standard, { disclosureReset }) => bindDisclosure(disclosureReset),
  },
};

/** Maximum per-session chat scroll positions retained in memory. */
export const MAX_CHAT_SCROLL_POSITIONS = 128;

/** Bounded LRU store for per-session chat scroll positions (read/write refreshes recency). */
export class ChatScrollPositionCache {
  private readonly entries = new Map<SessionId, ChatScrollPosition>();

  constructor(private readonly maxEntries = MAX_CHAT_SCROLL_POSITIONS) {}

  get size(): number {
    return this.entries.size;
  }

  get(sessionId: SessionId): ChatScrollPosition | null {
    const position = this.entries.get(sessionId);
    if (position === undefined) return null;
    this.entries.delete(sessionId);
    this.entries.set(sessionId, position);
    return position;
  }

  set(sessionId: SessionId, position: ChatScrollPosition | null): void {
    if (position === null) {
      this.entries.delete(sessionId);
      return;
    }
    this.entries.delete(sessionId);
    this.entries.set(sessionId, position);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
  }
}

/** Services required by the Chat target and its presentation registrations. */
export const inject = [
  "slots",
  "uiRenderer",
  "sessions",
  "uiWorkspace",
  "uiSession",
  "uiConversation",
  "locale",
  "configForms",
  "remote",
  "remote.session",
  "remote.workspaceFiles",
  "sidebarRight",
];

/**
 * Mount all Chat-owned contributions.
 * @param ctx - Client root context.
 */
export function apply(ctx: Context): void {
  const quotaNotice = createSnapshotStore<QuotaNoticeState | null>(null);
  let quotaNoticeSeq = 0;
  const handoffRequest = createSnapshotStore<ChatHandoffModalRequest | null>(null);
  let handoffRequestSeq = 0;
  ctx.provide("chatHandoffLauncher", {
    open(sessionId, options) {
      handoffRequest.set({
        seq: ++handoffRequestSeq,
        sessionId,
        ...(options?.targetHarnessId === undefined
          ? {}
          : { targetHarnessId: options.targetHarnessId }),
        ...(options?.atSeq === undefined ? {} : { atSeq: options.atSeq }),
      });
    },
  });
  // Each hold is its own token, so a release can only drop the hold it was
  // issued for: one arriving after a dismissal or a later acquisition leaves
  // that newer hold alone.
  const quotaNoticeHolds = new Set<symbol>();
  const chatSources = new WeakMap<SessionBinding, ObservableSnapshot<ChatSnapshot>>();
  const quotaSubscriptions = new Set<() => Promise<void>>();
  ctx.effect(
    () => async () => {
      await Promise.all([...quotaSubscriptions].map((dispose) => dispose()));
    },
    "ui-chat: live quota notices",
  );
  const chatSource = (binding: SessionBinding): ObservableSnapshot<ChatSnapshot> => {
    let source = chatSources.get(binding);
    if (source === undefined) {
      // One live quota failure publishes one frame-wide notice; history
      // replacement or paging never does, because an old failure scrolling
      // back into view is not news.
      const dispose = binding.ctx.effect(() => {
        const stop = binding.eventSource.subscribe(() => {
          const { change } = binding.eventSource.getSnapshot();
          if (change.kind !== "append") return;
          for (const { event } of change.entries) {
            if (event.type !== "turn/end" || event.data.reason.kind !== "error") continue;
            const { code } = event.data.reason.error;
            if (quotaNoticeHolds.size > 0 || (code !== "QUOTA" && code !== "ACCOUNT_QUOTA"))
              continue;
            quotaNotice.set({ code, seq: ++quotaNoticeSeq });
          }
        });
        return () => {
          stop();
          chatSources.delete(binding);
          quotaSubscriptions.delete(dispose);
        };
      }, "ui-chat: Provider binding quota notices");
      quotaSubscriptions.add(dispose);
      const target = ctx.uiConversation.binding(binding).target("chat");
      source = {
        getSnapshot: () => target.getSnapshot() ?? EMPTY_CHAT_SNAPSHOT,
        subscribe: (listener) => target.subscribe(listener),
      };
      chatSources.set(binding, source);
    }
    return source;
  };
  registerConversationNodes(ctx);
  ctx.uiSession.provide({
    hooks: ["chat"],
    resolve: (binding) => ({ hooks: { chat: chatSource(binding) } }),
  });

  ctx.effect(() => ctx.locale.registerLazy(NS, localeLoaders), "ui-chat: dictionaries");
  const t = ctx.locale.bind(NS);
  const chatStore = createChatStore();
  const chatScrollPositions = new ChatScrollPositionCache();
  const chatSettings = ctx.configForms.get<ChatSettings>(CHAT_SETTINGS_NAMESPACE);
  const linkOpening = createSnapshotStore(
    chatSettings.getSnapshot().value?.linkOpening ?? DEFAULT_LINK_OPENING,
  );
  ctx.effect(() =>
    chatSettings.subscribe(() => {
      const accepted = chatSettings.getSnapshot().value?.linkOpening;
      if (accepted !== undefined) linkOpening.set(accepted);
    }),
  );
  const browserAvailable: ObservableSnapshot<boolean> = {
    getSnapshot: () => ctx.get("sidebarRightTabs")?.get("browser") !== undefined,
    subscribe: (listener) => ctx.get("sidebarRightTabs")?.subscribe(listener) ?? (() => {}),
  };
  const messageRevealRequest: ObservableSnapshot<ConversationMessageRevealRequest | null> = {
    getSnapshot: () => ctx.get("conversation")?.messageRevealRequest?.getSnapshot() ?? null,
    subscribe: (listener) =>
      ctx.get("conversation")?.messageRevealRequest?.subscribe(listener) ?? (() => {}),
  };
  const openLinkInSidebar = (url: string): boolean => {
    if (!browserAvailable.getSnapshot()) return false;
    ctx.sidebarRight.openTab("browser", { params: { url } });
    return true;
  };
  ctx.inject(["sidebarRightTabs"], (scope) => {
    scope.slots.inject("settings.general.item", () =>
      scope.slots.register(
        {
          name: "settings.general.item",
          id: "link-opening",
          order: 17,
          locale: NS,
          inject: (): LinkOpeningRowInjected => ({
            hooks: { linkOpening, browserAvailable },
            setLinkOpening: (destination) => {
              linkOpening.set(destination);
              void chatSettings.set("linkOpening", destination).catch(() => {
                // The local choice remains usable when persistence is unavailable.
              });
            },
          }),
        },
        LinkOpeningRow,
      ),
    );
  });
  const transcriptView = new TranscriptViewPolicy(
    chatSettings,
    "dshDesktop" in globalThis ? "standard" : DEFAULT_TRANSCRIPT_VIEW_MODE,
  );
  const presentation = derivePresentationPolicy(transcriptView.mode);
  ctx.effect(() => () => {
    transcriptView.dispose();
  });
  registerChatNodeRenderers(ctx, presentation);

  ctx.slots.inject("settings.general.item", () =>
    ctx.slots.register(
      {
        name: "settings.general.item",
        id: "transcript-view",
        order: 12,
        locale: NS,
        inject: (): TranscriptViewRowInjected => ({
          hooks: { transcriptView: transcriptView.mode },
          setTranscriptView: (mode) => {
            transcriptView.setMode(mode);
          },
        }),
      },
      TranscriptViewRow,
    ),
  );

  const sessionImages = (sessionId: SessionId) =>
    Object.assign(
      (attachment: ImageAttachmentRef) => ctx.uiConversation.imageUrl(sessionId, attachment),
      {
        peek: (attachment: ImageAttachmentRef) =>
          ctx.uiConversation.peekImageUrl(sessionId, attachment),
        peekLease: (attachment: ImageAttachmentRef) =>
          ctx.uiConversation.peekImageLease(sessionId, attachment),
        acquireLease: (attachment: ImageAttachmentRef) =>
          ctx.uiConversation.acquireImageLease(sessionId, attachment),
        dimensions: (attachment: ImageAttachmentRef) =>
          ctx.uiConversation.peekImageDimensions(sessionId, attachment),
        loadOriginal: (attachment: ImageAttachmentRef) =>
          ctx.uiConversation.originalImageUrl(sessionId, attachment),
      },
    );

  ctx.slots.inject("conversation.view", () => {
    const disposeView = ctx.slots.register(
      {
        name: "conversation.view",
        id: "chat",
        order: 0,
        label: () => t("view.chat"),
        locale: NS,
        children: {
          "conversation.chat.node": { kind: "keyed", scope: "session", inject: CHAT_NODE_INJECT },
          "conversation.message.images": { kind: "single", scope: "session" },
          "conversation.chat.subagentGroup": { kind: "single", scope: "session" },
        },
        store: chatStore,
        inject: (sessionId: SessionId): ChatViewInjected => {
          const binding = ctx.sessions.binding(sessionId);
          if (binding === undefined) throw new Error(`ui-chat: unknown session "${sessionId}"`);
          const session = binding.session;
          const chat = chatSource(binding);
          const conversation = ctx.uiConversation.binding(binding);
          const messageEditing = ctx.get("chatMessageEditing");
          const messageRewind = ctx.get("chatMessageRewind");
          const composerRestore = ctx.get("chatComposerRestore");
          const turnDiffs = ctx.get("chatTurnDiffs");
          const chatHandoff = ctx.get("chatHandoff");
          const isRemoteSession =
            String(sessionId).startsWith("web-remote:") ||
            ctx.sessions.list.getSnapshot().byId[sessionId]?.projectionValues?.remoteHost != null;
          const canFork = !isRemoteSession;
          const canRewind =
            messageRewind !== undefined &&
            !isRemoteSession &&
            ctx.sessions.subagentAddress(sessionId) === undefined;
          const chatLinks = ctx.get("chatLinks");
          const saveAs = chatLinks?.saveAs;
          const canHandoff =
            chatHandoff !== undefined &&
            !isRemoteSession &&
            ctx.sessions.subagentAddress(sessionId) === undefined;
          const openSessionById = (targetSessionId: string): void => {
            ctx.uiWorkspace.openSession(targetSessionId as SessionId);
          };
          return {
            connection: ctx.get("connection") as ConnectionHandle,
            hooks: { presentation, browserAvailable, handoffRequest, messageRevealRequest },
            keyedHooks: {
              chatNode: (key) => chat.getSnapshot().nodes.source(key),
              chatNodeProcess: (key) => chat.getSnapshot().nodes.processSource(key),
              chatGroup: (key) =>
                conversation.snapshot
                  .getSnapshot()
                  .views.grouped("chat")
                  ?.groupSource(key as GroupKey),
            },
            fileMentions: (owner: TurnTailOwnerProps) =>
              ctx.get("chatFileMentions")?.forClosing(owner, sessionId),
            readFilePreview: (path, range, signal) =>
              ctx.remote.workspaceFiles.read(sessionId, path, range, signal),
            openFile: async (path, options) => {
              const cwd = ctx.sessions.list.getSnapshot().byId[sessionId]?.cwd;
              if (options?.external || options?.reveal) {
                let absolutePath = resolveWorkspacePath(cwd, path);
                if (!options.reveal || !isAbsoluteWorkspacePath(absolutePath)) {
                  const meta = await ctx.remote.workspaceFiles.stat(sessionId, path);
                  if (!meta.ok) throw new Error(meta.error.message);
                  absolutePath = meta.value.absolutePath;
                }
                await allowNativeForegroundHandoff();
                const result = await ctx.remote.session.openWorkspacePath({
                  sessionId,
                  path: absolutePath,
                  ...(options.reveal ? { action: "reveal" } : {}),
                });
                if (!result.ok) throw new Error(result.error.message);
                return;
              }
              openWorkspaceLink(
                ctx.sidebarRight,
                sessionId,
                cwd,
                path,
                options?.line,
                options?.change,
              );
            },
            openSkill: (name) => {
              const scope = ctx.sessions.scope(sessionId);
              if (scope === undefined) return;
              ctx
                .get("inputTriggers")
                ?.sessionOf(scope)
                .openReference("skill", { ref: `/${name}` });
            },
            resolveLink: chatLinks?.resolveForSession?.(sessionId) ?? chatLinks?.resolve,
            saveFileAs: saveAs ? (path: string) => saveAs(sessionId, path) : undefined,
            openLinkInSidebar,
            openExternalLink: (url) => {
              if (linkOpening.getSnapshot() === "sidebar" && openLinkInSidebar(url)) return;
              window.open(url, "_blank", "noopener,noreferrer");
            },
            retryOpen: () => {
              void ctx.sessions.retryHistory(sessionId).catch(() => {});
            },
            loadOlder: () => {
              void session.loadOlder();
            },
            loadThrough: (seq) => session.loadThrough(seq),
            loadImage: sessionImages(sessionId),
            chatScroll: {
              save: (position) => {
                chatScrollPositions.set(sessionId, position);
              },
              read: () => chatScrollPositions.get(sessionId),
            },
            loadTurnDiffs: turnDiffs
              ? (turn, path) => turnDiffs.read(sessionId, turn, path)
              : undefined,
            editMessage: messageEditing
              ? (seq, text) => messageEditing.send(sessionId, seq, text)
              : undefined,
            rewindMessage: canRewind
              ? (seq, rangeId) => messageRewind.rewind(sessionId, seq, rangeId)
              : undefined,
            restoreRewoundPrompt:
              canRewind && composerRestore !== undefined
                ? (input) => composerRestore.restoreRewoundPrompt(sessionId, input)
                : undefined,
            forkAt: canFork
              ? (seq) => {
                  const turn = [...chat.getSnapshot().timeline.turns.values()].find(
                    (turn) => turn.end?.seq === seq,
                  );
                  const messageId = turn?.data.get("turn-tail")?.closing?.finalNode.messageId;
                  return ctx.sessions
                    .fork({
                      sessionId,
                      atSeq: seq,
                      increaseTitle: true,
                      onCreated: (childId) => {
                        ctx.get("productAnalytics")?.track("branch_session_click", {
                          session_id: childId,
                          parent_session_id: sessionId,
                          ...(messageId === undefined ? {} : { parent_message_id: messageId }),
                          click_position: "footer",
                        });
                      },
                    })
                    .then((childId) => {
                      ctx.uiWorkspace.openSession(childId);
                    });
                }
              : undefined,
            openSession: openSessionById,
            handoffHistory: isRemoteSession ? undefined : chatHandoff?.history,
            clearHandoffRequest: (seq) => {
              if (handoffRequest.getSnapshot()?.seq === seq) handoffRequest.set(null);
            },
            clearMessageRevealRequest: (seq) => {
              ctx.get("conversation")?.clearMessageRevealRequest?.(seq);
            },
            loadModelCatalog: canHandoff
              ? async () => {
                  const modelDirectories = ctx.get("modelDirectories" as never) as
                    | {
                        loadCatalog?: () => Promise<
                          import("@deepseek-ai/dsh-api-remotes/client").ModelCatalog
                        >;
                      }
                    | undefined;
                  if (typeof modelDirectories?.loadCatalog === "function") {
                    return modelDirectories.loadCatalog();
                  }
                  const response = await ctx.remote.session.modelCatalog(undefined);
                  if (!response.ok) throw new Error(response.error.message);
                  return response.value;
                }
              : undefined,
            loadHandoffRoles:
              canHandoff && chatHandoff.loadRoles !== undefined
                ? () => chatHandoff.loadRoles!()
                : undefined,
            handoffGroupBindings: canHandoff
              ? () =>
                  chatHandoff.groupMemberships?.(sessionId) ?? {
                    status: "ready",
                    bindings: [],
                  }
              : undefined,
            loadHandoffGroupBindings:
              canHandoff && chatHandoff.loadGroupMemberships !== undefined
                ? () => chatHandoff.loadGroupMemberships!(sessionId)
                : undefined,
            handoff: canHandoff
              ? async ({
                  atSeq,
                  targetHarnessId,
                  targetModel,
                  targetThinkingOptionId,
                  targetRoleSlug,
                  rebindGroupMembers,
                  rebindWatches,
                  expectedGroupMember,
                }) => {
                  const result = await chatHandoff.handoff({
                    sessionId,
                    ...(atSeq === undefined ? {} : { atSeq }),
                    targetHarnessId,
                    ...(targetModel === undefined ? {} : { targetModel }),
                    ...(targetThinkingOptionId === undefined ? {} : { targetThinkingOptionId }),
                    ...(targetRoleSlug === undefined ? {} : { targetRoleSlug }),
                    ...(rebindGroupMembers === undefined ? {} : { rebindGroupMembers }),
                    ...(rebindWatches === undefined ? {} : { rebindWatches }),
                    ...(expectedGroupMember === undefined ? {} : { expectedGroupMember }),
                  });
                  chatHandoff.onHandoffCompleted?.(sessionId, result);
                  const targetId = result.sessionId as SessionId;
                  if (ctx.uiWorkspace.continueSession !== undefined) {
                    await ctx.uiWorkspace.continueSession(sessionId, targetId);
                  } else {
                    ctx.uiWorkspace.openSession(targetId);
                  }
                }
              : undefined,
          };
        },
      },
      ChatView,
    );
    return disposeView;
  });

  const injectReadOnlyChat = (sessionId?: SessionId): ReadOnlyChatInjected => {
    const chatLinks = ctx.get("chatLinks");
    return {
      uiConversation: ctx.uiConversation,
      ScopeBindingProvider: ctx.uiRenderer.ScopeBindingProvider,
      renderDeclaredSlot: ctx.uiRenderer.renderDeclaredSlot,
      presentation,
      resolveLink:
        sessionId !== undefined
          ? (chatLinks?.resolveForSession?.(sessionId) ?? chatLinks?.resolve)
          : chatLinks?.resolve,
      openExternalLink: (url) => {
        if (linkOpening.getSnapshot() === "sidebar" && openLinkInSidebar(url)) return;
        window.open(url, "_blank", "noopener,noreferrer");
      },
      openLinkInSidebar: browserAvailable.getSnapshot() ? openLinkInSidebar : undefined,
    };
  };

  ctx.slots.inject("conversation.chat.readonly", () =>
    ctx.slots.register(
      {
        name: "conversation.chat.readonly",
        locale: NS,
        inject: () => injectReadOnlyChat(),
      },
      ReadOnlyChatView,
    ),
  );

  ctx.slots.inject("conversation.chat.preview", () =>
    ctx.slots.register(
      {
        name: "conversation.chat.preview",
        locale: NS,
        inject: (sessionId: SessionId): SessionPreviewInjected => {
          const binding = ctx.sessions.binding(sessionId);
          if (!binding) throw new Error("ui-chat: preview session is no longer available");
          const diffs = ctx.get("chatTurnDiffs");
          return {
            ...injectReadOnlyChat(sessionId),
            source: binding.eventSource,
            loadImage: sessionImages(sessionId),
            loadOlder: () => binding.session.loadOlder(),
            ...(diffs ? { loadTurnDiffs: (turn, path) => diffs.read(sessionId, turn, path) } : {}),
          };
        },
      },
      ReadOnlySessionPreview,
    ),
  );

  ctx.slots.inject("conversation.chat.readonly.sidechat", () =>
    ctx.slots.register(
      {
        name: "conversation.chat.readonly.sidechat",
        locale: NS,
        inject: (sessionId: SessionId): ReadOnlyChatInjected => ({
          ...injectReadOnlyChat(sessionId),
          showTurnNavigation: true,
          openFile: (path, options) => {
            // The side chat is detached; use the owning parent workspace for in-app previews.
            // Even a modifier-click must not invoke OS-level actions from the transcript.
            if (options?.external || options?.reveal) return;
            const parent = ctx.sessions.list.getSnapshot().byId[sessionId];
            if (parent === undefined || parent.projectionValues?.remoteHost != null) return;
            openWorkspaceLink(
              ctx.sidebarRight,
              sessionId,
              parent.cwd,
              path,
              options?.line,
              options?.change,
            );
          },
        }),
      },
      ReadOnlyChatView,
    ),
  );

  // The quota notice host lives in the frame-wide layer so a notice outlives
  // the Chat panel that reported it. Its chain child lets a package with a
  // billing surface claim the one live notice without importing Chat.
  ctx.slots.inject("shell.overlay", () =>
    ctx.slots.register(
      {
        name: "shell.overlay",
        id: "chat.quota-notice",
        locale: NS,
        children: { "shell.quota-notice": { kind: "chain", scope: "root" } },
        inject: (): QuotaNoticeInjected => ({
          hooks: { notice: quotaNotice },
          dismissNotice: () => {
            quotaNoticeHolds.clear();
            quotaNotice.set(null);
          },
          keepNoticeOpen: () => {
            // Nothing live to retain: later failures must still publish.
            if (quotaNotice.getSnapshot() === null) return () => {};
            const token = Symbol("ui-chat quota notice hold");
            quotaNoticeHolds.add(token);
            return () => {
              quotaNoticeHolds.delete(token);
            };
          },
        }),
      },
      QuotaNoticeHost,
    ),
  );

  // Order before full-width dock cards (todo: 0, watch-set: 5, native-goal: 10, queue: 20)
  // so the compact floating pill sits above them and its upward hover list never covers them.
  ctx.slots.inject("conversation.input.dock", () =>
    ctx.slots.register(
      { name: "conversation.input.dock", id: "file-changes", order: -10, locale: NS },
      ChangesDock,
    ),
  );

  ctx.slots.inject("conversation.approval.detail", () =>
    ctx.slots.register({ name: "conversation.approval.detail" }, ApprovalCommand),
  );
}
