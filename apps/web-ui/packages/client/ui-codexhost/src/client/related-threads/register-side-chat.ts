import type { Context as ClientContext } from "@deepseek-ai/cordis";
import type { RelatedThreadTarget } from "@codexhost/shared-contracts";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { randomUUID } from "@deepseek-ai/dsh-util-crypto";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-locale/client";
import type {} from "@deepseek-ai/dsh-client-ui-chat/client";
import type {} from "@deepseek-ai/dsh-client-ui-renderer/client";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar-right/client";
import type { VoiceInputLike } from "../voice-status-store.ts";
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
import { SIDE_CHAT_MAX_QUOTE_CHARS } from "./SideChatComposer.tsx";
import { RELATED_THREADS_LOCALE_NS } from "./related-threads-locales.ts";
import { isEligibleLocalParent, type RelatedThreadsStore } from "./related-threads-store.ts";

const SIDE_CHAT_QUOTE_ASK_EVENT = "codexhost:side-chat-quote-ask" as const;

interface SideChatQuoteAskDetail {
  readonly sessionId?: unknown;
  readonly text?: unknown;
  readonly action?: unknown;
}

declare module "@deepseek-ai/dsh-client-ui-sidebar-right/client" {
  interface SidebarRightTabParamsMap {
    [SIDE_CHAT_TAB_KIND]: SideChatPanelNavParams;
  }
}

export interface SideChatSidebarController {
  readonly openSideChat: (parentSessionId: SessionId, params?: SideChatPanelNavParams) => void;
  readonly openTarget: (target: RelatedThreadTarget) => void;
}

export interface SideChatRegistrationOptions {
  readonly voice?: VoiceInputLike | undefined;
  readonly voiceT?: TranslateNS<"codexhostImport"> | undefined;
}

/** Register the independent top-level Side Chat right-sidebar tab (`codexhost-side-chat`). */
export function registerSideChat(
  ctx: ClientContext,
  store: RelatedThreadsStore,
  options?: SideChatRegistrationOptions,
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

  const viewerInject: SideChatViewerInjected = {
    store,
    getLocale,
    ...(options?.voice ? { voice: options.voice } : {}),
    ...(options?.voiceT ? { voiceT: options.voiceT } : {}),
  };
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

  ctx.effect(() => {
    if (typeof window === "undefined") return () => {};
    const onQuoteAsk = (raw: Event): void => {
      if (!(raw instanceof CustomEvent)) return;
      const detail = raw.detail as SideChatQuoteAskDetail | null | undefined;
      if (!detail || detail.action !== "ask") return;
      const parentId = typeof detail.sessionId === "string" ? detail.sessionId : "";
      const text = typeof detail.text === "string" ? detail.text.trim() : "";
      if (!isEligibleLocalParent(parentId) || text.length === 0) return;
      if (text.length > SIDE_CHAT_MAX_QUOTE_CHARS) {
        store.showNotice(
          t("sidechat.composer.quoteTooLong", {
            max: SIDE_CHAT_MAX_QUOTE_CHARS.toLocaleString(),
          }),
        );
        return;
      }
      store.enqueuePendingSideChatQuote(parentId, {
        id: randomUUID(),
        quote: {
          text,
          source: t("sidechat.source.mainChat"),
        },
      });
      openSideChat(parentId as SessionId, { mode: "new" });
      raw.preventDefault();
    };
    window.addEventListener(SIDE_CHAT_QUOTE_ASK_EVENT, onQuoteAsk);
    return () => {
      window.removeEventListener(SIDE_CHAT_QUOTE_ASK_EVENT, onQuoteAsk);
    };
  }, "ui-codexhost: main-chat selection ask-in-side-chat listener");

  return { openSideChat, openTarget };
}
