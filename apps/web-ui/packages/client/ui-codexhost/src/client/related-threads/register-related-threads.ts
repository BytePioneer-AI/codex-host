import type { Context as ClientContext } from "@deepseek-ai/cordis";
import type { RelatedThreadTarget } from "@codexhost/shared-contracts";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import type { VoiceInputLike } from "../voice-status-store.ts";
import { PluginArtworkSubagent } from "@deepseek-ai/dsh-client-ui-primitives";
import type {} from "@deepseek-ai/dsh-client-locale/client";
import type {} from "@deepseek-ai/dsh-client-ui-chat/client";
import type {} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type {} from "@deepseek-ai/dsh-client-ui-renderer/client";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar-right/client";
import type {} from "@deepseek-ai/dsh-client-ui-tool/client";
import { CollabToolRow, type CollabToolRowInjected } from "./CollabToolRow.tsx";
import {
  RelatedThreadNoticeToast,
  RelatedThreadTabTitle,
  RelatedThreadViewer,
  type RelatedThreadPanelNavParams,
  type RelatedThreadViewerInjected,
} from "./RelatedThreadViewer.tsx";
import { SubagentGroupRow, type SubagentGroupRowInjected } from "./SubagentGroupRow.tsx";
import { registerSideChat } from "./register-side-chat.ts";
import {
  parseRelatedThreadAddress,
  RELATED_THREAD_ADDRESS_PREFIX,
  RELATED_THREAD_TAB_ID,
  RELATED_THREAD_TAB_KIND,
  SIDE_CHAT_TAB_KIND,
  relatedThreadAddress,
} from "./related-threads-address.ts";
import {
  RELATED_THREADS_LOCALE_NS,
  type RelatedThreadsLocaleKey,
  loaders as localeLoaders,
} from "./related-threads-locales.ts";
import { waitForRelatedParent } from "./related-threads-deeplink.ts";
import { RelatedThreadsStore } from "./related-threads-store.ts";

declare module "@deepseek-ai/dsh-client-ui-slots" {
  interface LocaleNamespaceMap {
    [RELATED_THREADS_LOCALE_NS]: RelatedThreadsLocaleKey;
  }
}

declare module "@deepseek-ai/dsh-client-ui-sidebar-right/client" {
  interface SidebarRightTabParamsMap {
    [RELATED_THREAD_TAB_KIND]: RelatedThreadPanelNavParams;
  }
}

export interface RelatedThreadsController {
  readonly store: RelatedThreadsStore;
  readonly openList: (parentSessionId: SessionId) => void;
  readonly openSideChat: (parentSessionId: SessionId) => void;
  readonly openAside: (target: RelatedThreadTarget) => void;
  readonly showUnavailableNotice: (offline?: boolean) => void;
  readonly openWhenParentReady: (
    target: RelatedThreadTarget,
    navigation: AbortSignal,
  ) => Promise<boolean>;
}

export interface RelatedThreadsRegistrationOptions {
  readonly voice?: VoiceInputLike | undefined;
  readonly voiceT?: TranslateNS<"codexhostImport"> | undefined;
}
export function registerRelatedThreads(
  ctx: ClientContext,
  sharedStore?: RelatedThreadsStore,
  options?: RelatedThreadsRegistrationOptions,
): RelatedThreadsController {
  const ownsStore = sharedStore === undefined;
  const store = sharedStore ?? new RelatedThreadsStore();
  const t = ctx.locale.bind(RELATED_THREADS_LOCALE_NS);
  const getLocale = () => ctx.locale.getLocale().active;

  if (ownsStore) {
    ctx.effect(
      () => ctx.locale.registerLazy(RELATED_THREADS_LOCALE_NS, localeLoaders),
      "ui-codexhost: related-threads dictionaries",
    );
    ctx.effect(() => () => store.dispose(), "ui-codexhost: related-threads store");
  }

  const sideChatController = registerSideChat(ctx, store, options);

  const openPanel = (parentSessionId: SessionId, params: RelatedThreadPanelNavParams): void => {
    const sidebar = ctx.sidebarRight;
    const existingTabs = sidebar.tabsIn?.(parentSessionId) ?? [];
    const soleGuideTab =
      existingTabs.length === 1 && existingTabs[0]?.kind === "guide" ? existingTabs[0] : undefined;
    if (typeof sidebar.openTabIn === "function") {
      sidebar.openTabIn(parentSessionId, RELATED_THREAD_TAB_KIND, {
        params,
        ...(soleGuideTab !== undefined ? { replaceTab: soleGuideTab.id } : {}),
      });
    } else if (params.mode === "detail") {
      sidebar.openResource(relatedThreadAddress(params.target), {
        kind: RELATED_THREAD_TAB_KIND,
      });
    } else {
      sidebar.openTab(RELATED_THREAD_TAB_KIND, { params });
    }
  };

  const openList = (parentSessionId: SessionId): void => {
    openPanel(parentSessionId, { mode: "list" });
  };

  const openSideChat = (parentSessionId: SessionId): void => {
    sideChatController.openSideChat(parentSessionId);
  };

  const openAside = (target: RelatedThreadTarget): void => {
    if (target.kind === "sidechat") {
      sideChatController.openTarget(target);
      return;
    }
    openPanel(target.parentId as SessionId, { mode: "detail", target });
  };

  const showUnavailableNotice = (offline = false): void => {
    store.showNotice(offline ? t("deeplink.offline") : t("deeplink.unavailable"));
  };

  const lifetime = new AbortController();
  ctx.effect(
    () => () => lifetime.abort(),
    "ui-codexhost: cancel pending related-thread navigation",
  );

  const openWhenParentReady = async (
    target: RelatedThreadTarget,
    navigation: AbortSignal,
  ): Promise<boolean> => {
    const opened = await waitForRelatedParent(
      target.parentId,
      ctx.sidebarRight.ready,
      AbortSignal.any([navigation, lifetime.signal]),
      () => openAside(target),
      () => showUnavailableNotice(false),
    );
    // A sidebar released during navigation can silently ignore openTabIn.
    const sidebar = ctx.sidebarRight;
    const kind = target.kind === "sidechat" ? SIDE_CHAT_TAB_KIND : RELATED_THREAD_TAB_KIND;
    return (
      opened &&
      sidebar.ready?.getSnapshot() === target.parentId &&
      sidebar.expanded.getSnapshot() &&
      sidebar.activeTab.getSnapshot()?.kind === kind
    );
  };

  ctx.effect(
    () =>
      ctx.sidebarRightTabs.register({
        id: RELATED_THREAD_TAB_ID,
        kind: RELATED_THREAD_TAB_KIND,
        patterns: [`${RELATED_THREAD_ADDRESS_PREFIX}subagent/**`],
        priority: "builtin",
        canOpen: (address) => parseRelatedThreadAddress(address)?.kind === "subagent",
        title: () => t("panel.tab.title"),
        guide: [
          {
            id: "subagents",
            order: 35,
            title: () => t("panel.tab.title"),
            description: () => t("panel.guide.description"),
            icon: PluginArtworkSubagent,
          },
        ],
      }),
    "ui-codexhost: related-threads right-sidebar tab type",
  );

  const viewerInject: RelatedThreadViewerInjected = { store, getLocale };
  ctx.effect(
    () =>
      ctx.slots.inject("sidebar.right.pane.tab", () =>
        ctx.slots.register(
          {
            name: "sidebar.right.pane.tab",
            key: RELATED_THREAD_TAB_ID,
            locale: RELATED_THREADS_LOCALE_NS,
            children: {
              "conversation.chat.readonly": { kind: "single", scope: "session" },
            },
            inject: (): RelatedThreadViewerInjected => viewerInject,
          },
          RelatedThreadViewer,
        ),
      ),
    "ui-codexhost: related-threads right-sidebar tab body",
  );

  ctx.effect(
    () =>
      ctx.slots.inject("sidebar.right.pane.tab.title", () =>
        ctx.slots.register(
          {
            name: "sidebar.right.pane.tab.title",
            key: RELATED_THREAD_TAB_ID,
            locale: RELATED_THREADS_LOCALE_NS,
            inject: (): RelatedThreadViewerInjected => viewerInject,
          },
          RelatedThreadTabTitle,
        ),
      ),
    "ui-codexhost: related-threads right-sidebar tab title",
  );

  const groupInject: SubagentGroupRowInjected = {
    store,
    openRelatedAside: openAside,
    getLocale,
  };
  ctx.effect(
    () =>
      ctx.slots.inject("conversation.chat.subagentGroup", () =>
        ctx.slots.register(
          {
            name: "conversation.chat.subagentGroup",
            locale: RELATED_THREADS_LOCALE_NS,
            inject: (): SubagentGroupRowInjected => groupInject,
          },
          SubagentGroupRow,
        ),
      ),
    "ui-codexhost: per-Turn subagentGroup inline disclosure",
  );

  const collabInject: CollabToolRowInjected = {
    store,
    openRelatedAside: openAside,
    getLocale,
  };
  ctx.effect(
    () =>
      ctx.slots.inject("tool.call.toolview", () =>
        ctx.slots.register(
          {
            name: "tool.call.toolview",
            key: "subagent_collab",
            locale: RELATED_THREADS_LOCALE_NS,
            inject: (): CollabToolRowInjected => collabInject,
          },
          CollabToolRow,
        ),
      ),
    "ui-codexhost: collabAgentToolCall borderless fallback row",
  );

  ctx.effect(
    () =>
      ctx.slots.inject("shell.overlay", () =>
        ctx.slots.register(
          {
            name: "shell.overlay",
            id: "codexhost.related-threads-notice",
            locale: RELATED_THREADS_LOCALE_NS,
            inject: (): RelatedThreadViewerInjected => viewerInject,
          },
          RelatedThreadNoticeToast,
        ),
      ),
    "ui-codexhost: related-threads unavailable notice toast",
  );

  return { store, openList, openSideChat, openAside, showUnavailableNotice, openWhenParentReady };
}
