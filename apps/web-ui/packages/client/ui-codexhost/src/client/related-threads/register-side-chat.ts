import type { Context as ClientContext } from "@deepseek-ai/cordis";
import type { RelatedThreadTarget } from "@codexhost/shared-contracts";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type {} from "@deepseek-ai/dsh-client-locale/client";
import type {} from "@deepseek-ai/dsh-client-ui-chat/client";
import type {} from "@deepseek-ai/dsh-client-ui-renderer/client";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar-right/client";
import { GuideArtworkSideChat } from "./SideChatIcon.tsx";
import {
  SideChatTabTitle,
  SideChatViewer,
  type SideChatPanelNavParams,
  type SideChatViewerInjected,
} from "./SideChatViewer.tsx";
import {
  parseRelatedThreadAddress,
  RELATED_THREAD_ADDRESS_PREFIX,
  relatedThreadAddress,
  SIDE_CHAT_TAB_ID,
  SIDE_CHAT_TAB_KIND,
} from "./related-threads-address.ts";
import { RELATED_THREADS_LOCALE_NS } from "./related-threads-locales.ts";
import type { RelatedThreadsStore } from "./related-threads-store.ts";

declare module "@deepseek-ai/dsh-client-ui-sidebar-right/client" {
  interface SidebarRightTabParamsMap {
    [SIDE_CHAT_TAB_KIND]: SideChatPanelNavParams;
  }
}

export interface SideChatSidebarController {
  readonly openSideChat: (parentSessionId: SessionId, params?: SideChatPanelNavParams) => void;
  readonly openTarget: (target: RelatedThreadTarget) => void;
}

/** Register the independent top-level Side Chat right-sidebar tab (`codexhost-side-chat`). */
export function registerSideChat(
  ctx: ClientContext,
  store: RelatedThreadsStore,
): SideChatSidebarController {
  const t = ctx.locale.bind(RELATED_THREADS_LOCALE_NS);
  const getLocale = () => ctx.locale.getLocale().active;

  const openSideChat = (
    parentSessionId: SessionId,
    params: SideChatPanelNavParams = { mode: "auto" },
  ): void => {
    const sidebar = ctx.sidebarRight;
    const existingTabs = sidebar.tabsIn?.(parentSessionId) ?? [];
    const soleGuideTab =
      existingTabs.length === 1 && existingTabs[0]?.kind === "guide" ? existingTabs[0] : undefined;
    if (typeof sidebar.openTabIn === "function") {
      sidebar.openTabIn(parentSessionId, SIDE_CHAT_TAB_KIND, {
        params,
        ...(soleGuideTab !== undefined ? { replaceTab: soleGuideTab.id } : {}),
      });
    } else if (params.mode === "detail") {
      sidebar.openResource(relatedThreadAddress(params.target), {
        kind: SIDE_CHAT_TAB_KIND,
      });
    } else {
      sidebar.openTab(SIDE_CHAT_TAB_KIND, { params });
    }
  };

  const openTarget = (target: RelatedThreadTarget): void => {
    openSideChat(target.parentId as SessionId, { mode: "detail", target });
  };

  ctx.effect(
    () =>
      ctx.sidebarRightTabs.register({
        id: SIDE_CHAT_TAB_ID,
        kind: SIDE_CHAT_TAB_KIND,
        patterns: [`${RELATED_THREAD_ADDRESS_PREFIX}sidechat/**`],
        priority: "builtin",
        canOpen: (address) => parseRelatedThreadAddress(address)?.kind === "sidechat",
        title: () => t("sidechat.tab.title"),
        guide: [
          {
            id: "side-chat",
            order: 36,
            title: () => t("sidechat.tab.title"),
            description: () => t("sidechat.guide.description"),
            icon: GuideArtworkSideChat,
          },
        ],
      }),
    "ui-codexhost: side-chat right-sidebar tab type",
  );

  const viewerInject: SideChatViewerInjected = { store, getLocale };
  ctx.effect(
    () =>
      ctx.slots.inject("sidebar.right.pane.tab", () =>
        ctx.slots.register(
          {
            name: "sidebar.right.pane.tab",
            key: SIDE_CHAT_TAB_ID,
            locale: RELATED_THREADS_LOCALE_NS,
            children: {
              "conversation.chat.readonly.sidechat": { kind: "single", scope: "session" },
            },
            inject: (): SideChatViewerInjected => viewerInject,
          },
          SideChatViewer,
        ),
      ),
    "ui-codexhost: side-chat right-sidebar tab body",
  );

  ctx.effect(
    () =>
      ctx.slots.inject("sidebar.right.pane.tab.title", () =>
        ctx.slots.register(
          {
            name: "sidebar.right.pane.tab.title",
            key: SIDE_CHAT_TAB_ID,
            locale: RELATED_THREADS_LOCALE_NS,
            inject: (): SideChatViewerInjected => viewerInject,
          },
          SideChatTabTitle,
        ),
      ),
    "ui-codexhost: side-chat right-sidebar tab title",
  );

  return { openSideChat, openTarget };
}
