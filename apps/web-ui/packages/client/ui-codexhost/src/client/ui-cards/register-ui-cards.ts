/**
 * Client registration for V1a UI Cards:
 * - Conversation node projection (`codexhost-ui-card` -> `ui-card`)
 * - 1:1 chat node slot (`conversation.chat.node`, key `"ui-card"`)
 * - 1:1 pending anchor dock (`conversation.input.dock`, id `"pending-ui-card"`)
 * - ClientChannel `UI_CARDS_CAPABILITY` / `ui-cards-changed` live refresh & theme hot-sync
 */
import type { Context as ClientContext } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-client-locale/client";
import type {} from "@deepseek-ai/dsh-client-ui-chat/client";
import type {} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type {} from "@deepseek-ai/dsh-client-ui-renderer/client";
import type {} from "@deepseek-ai/dsh-client-ui-theme/client";
import { subscribeHostExtensionEvents } from "../host-extensions-events.ts";
import { ChatPendingCardDock, type ChatPendingCardDockInjected } from "./PendingCardDock.tsx";
import { notifyUiCardThemeChanged } from "./theme-sync.ts";
import { bindUiCardsLocale } from "./ui-card-labels.ts";
import { uiCardNodeDefinition } from "./ui-card-node.ts";
import { UiCardChatNode } from "./UiCardChatNode.tsx";
import { parseUiCardsChangedEvent, UI_CARDS_CHANGED_EVENTS } from "./ui-cards-api.ts";
import { uiCardsStore } from "./ui-cards-store.ts";

declare module "@deepseek-ai/cordis" {
  interface Events {
    "codexhost/ui-cards-changed"(payload?: unknown): void;
    "ui-cards-changed"(payload?: unknown): void;
  }
}

export function registerUiCards(ctx: ClientContext, ns: "codexhostImport"): void {
  let localeVersion = 0;
  ctx.effect(() => {
    const offLocale = ctx.locale.subscribe(() => {
      localeVersion += 1;
    });
    const offBinding = bindUiCardsLocale({
      translate: ctx.locale.bind(ns),
      getVersion: () => localeVersion,
      subscribe: (listener) => ctx.locale.subscribe(listener),
    });
    return () => {
      offBinding();
      offLocale();
    };
  }, "ui-codexhost: ui-cards locale bridge");

  ctx.effect(
    () =>
      ctx.on("theme/change", () => {
        notifyUiCardThemeChanged();
      }),
    "ui-codexhost: ui-cards sandbox theme sync",
  );

  ctx.inject(["uiConversation"], (scope) => {
    scope.uiConversation.events.register(uiCardNodeDefinition);
  });

  ctx.slots.inject("conversation.chat.node", () =>
    ctx.slots.register(
      {
        name: "conversation.chat.node",
        key: "ui-card",
        locale: ns,
      },
      UiCardChatNode,
    ),
  );

  ctx.slots.inject("conversation.input.dock", () =>
    ctx.slots.register(
      {
        name: "conversation.input.dock",
        id: "pending-ui-card",
        order: 4,
        locale: ns,
        inject: (): ChatPendingCardDockInjected => ({
          revealMessage: (request) => {
            ctx.get("conversation")?.revealMessage?.(request);
          },
        }),
      },
      ChatPendingCardDock,
    ),
  );

  ctx.effect(
    () =>
      subscribeHostExtensionEvents({
        document: typeof document === "undefined" ? undefined : document,
        onUiCardsChanged: (payload) => {
          uiCardsStore.handleChangedEvent(payload);
        },
        onReconnect: () => {
          uiCardsStore.handleReconnect();
        },
      }),
    "ui-codexhost: ui-cards client channel events",
  );

  for (const eventName of UI_CARDS_CHANGED_EVENTS) {
    ctx.effect(
      () =>
        ctx.remote.$on(eventName, (raw: unknown) => {
          uiCardsStore.handleChangedEvent(parseUiCardsChangedEvent(raw));
        }),
      `ui-codexhost: ${eventName}`,
    );
  }

  ctx.effect(
    () =>
      ctx.on("connection/reset", () => {
        uiCardsStore.handleReconnect();
      }),
    "ui-codexhost: refresh ui-cards on reconnect",
  );
}
