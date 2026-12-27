/**
 * Client plugin registration for CodexHost Artifacts V1 (Wave 1):
 * - Lazy bilingual `codexhostArtifacts` dictionary (`en` / `zh`)
 * - 1:1 conversation node projection (`codexhost-artifact-event` -> `artifact`)
 * - Right sidebar viewer tab (`sidebar.right.pane.tab` + `sidebar.right.pane.tab.title`)
 * - Primary sidebar action & main panel for the global Artifacts library
 * - Narrow/mobile full-screen BottomSheet overlay (`shell.overlay`)
 * - ClientChannel & Web EventHub `codexhost/artifacts-changed` live invalidation
 */
import type { Context as ClientContext } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-client-locale/client";
import type {} from "@deepseek-ai/dsh-client-ui-chat/client";
import type {} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type {} from "@deepseek-ai/dsh-client-ui-layout/client";
import type {} from "@deepseek-ai/dsh-client-ui-renderer/client";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar/client";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar-right/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { subscribeHostExtensionEvents } from "../host-extensions-events.ts";
import { ARTIFACTS_CHANGED_EVENTS, parseArtifactsChangedEvent } from "./artifacts-api.ts";
import { artifactNodeDefinition } from "./artifact-node.ts";
import { artifactsStore, type OpenArtifactRequest } from "./artifacts-store.ts";
import { ArtifactChatNode } from "./entry/ArtifactChatNode.tsx";
import { bindArtifactsLocale } from "./entry/GroupArtifactEvents.tsx";
import {
  ARTIFACTS_PANEL_ID,
  ArtifactsAction,
  type ArtifactsActionFace,
} from "./library/ArtifactsAction.tsx";
import type { ArtifactsLibraryPageFace } from "./library/ArtifactsLibraryPage.tsx";
import { LazyArtifactsLibraryPage } from "./library/LazyArtifactsLibraryPage.tsx";
import { ARTIFACTS_NS, loaders as artifactLocaleLoaders } from "./locales.ts";
import { ArtifactMobileSheet } from "./viewer/ArtifactMobileSheet.tsx";
import {
  ARTIFACTS_TAB_ID,
  ARTIFACTS_TAB_KIND,
  ArtifactTabBody,
  ArtifactTabTitle,
} from "./viewer/ArtifactSidebarTab.tsx";

export { ARTIFACTS_NS, ARTIFACTS_PANEL_ID, ARTIFACTS_TAB_ID, ARTIFACTS_TAB_KIND };

declare module "@deepseek-ai/cordis" {
  interface Events {
    "codexhost/artifacts-changed"(payload?: unknown): void;
    "artifacts-changed"(payload?: unknown): void;
  }
}

const NARROW_VIEWPORT_MAX_PX = 460;

function isNarrowViewport(): boolean {
  return typeof window !== "undefined" && window.innerWidth < NARROW_VIEWPORT_MAX_PX;
}

export function registerArtifacts(ctx: ClientContext): void {
  ctx.effect(
    () => ctx.locale.registerLazy(ARTIFACTS_NS, artifactLocaleLoaders, { defer: "post-paint" }),
    "ui-codexhost: artifacts dictionaries",
  );

  let localeVersion = 0;
  ctx.effect(() => {
    const offLocale = ctx.locale.subscribe(() => {
      localeVersion += 1;
    });
    const offBridge = bindArtifactsLocale({
      translate: ctx.locale.bind(ARTIFACTS_NS),
      getVersion: () => localeVersion,
      subscribe: (listener) => ctx.locale.subscribe(listener),
    });
    return () => {
      offBridge();
      offLocale();
    };
  }, "ui-codexhost: artifacts locale bridge");

  ctx.inject(["uiConversation"], (scope) => {
    scope.uiConversation.events.register(artifactNodeDefinition);
  });

  ctx.slots.inject("conversation.chat.node", () =>
    ctx.slots.register(
      {
        name: "conversation.chat.node",
        key: "artifact",
        locale: ARTIFACTS_NS,
      },
      ArtifactChatNode,
    ),
  );

  const openLibrary = (): void => {
    ctx.layout.selectPanel(ARTIFACTS_PANEL_ID);
  };

  ctx.effect(
    () =>
      artifactsStore.setOpenLibraryHandler(() => {
        openLibrary();
      }),
    "ui-codexhost: artifacts library handler",
  );

  ctx.slots.inject("main", () =>
    ctx.slots.register(
      {
        name: "main",
        key: ARTIFACTS_PANEL_ID,
        locale: ARTIFACTS_NS,
        inject: (): ArtifactsLibraryPageFace => ({
          onClose: () => ctx.layout.selectPanel(null),
        }),
      },
      LazyArtifactsLibraryPage,
    ),
  );

  ctx.slots.inject("sidebar.primary.action", () =>
    ctx.slots.register(
      {
        name: "sidebar.primary.action",
        id: ARTIFACTS_PANEL_ID,
        order: 36,
        label: () => ctx.locale.bind(ARTIFACTS_NS)("panel"),
        locale: ARTIFACTS_NS,
        inject: (): ArtifactsActionFace => ({
          openArtifacts: openLibrary,
          closeArtifacts: () => ctx.layout.selectPanel(null),
        }),
      },
      ArtifactsAction,
    ),
  );

  ctx.slots.inject("shell.overlay", () =>
    ctx.slots.register(
      {
        name: "shell.overlay",
        id: "codexhost.artifact-mobile-sheet",
        locale: ARTIFACTS_NS,
      },
      ArtifactMobileSheet,
    ),
  );

  ctx.inject(["sidebarRight", "sidebarRightTabs"], (scope) => {
    const t = scope.locale.bind(ARTIFACTS_NS);

    scope.effect(
      () =>
        scope.sidebarRightTabs.register({
          id: ARTIFACTS_TAB_ID,
          kind: ARTIFACTS_TAB_KIND,
          priority: "builtin",
          title: () => t("tab.title"),
        }),
      "ui-codexhost: artifact right-sidebar tab type",
    );

    scope.effect(
      () =>
        scope.slots.inject("sidebar.right.pane.tab", () =>
          scope.slots.register(
            {
              name: "sidebar.right.pane.tab",
              key: ARTIFACTS_TAB_ID,
              locale: ARTIFACTS_NS,
            },
            ArtifactTabBody,
          ),
        ),
      "ui-codexhost: artifact right-sidebar tab body",
    );

    scope.effect(
      () =>
        scope.slots.inject("sidebar.right.pane.tab.title", () =>
          scope.slots.register(
            {
              name: "sidebar.right.pane.tab.title",
              key: ARTIFACTS_TAB_ID,
              locale: ARTIFACTS_NS,
            },
            ArtifactTabTitle,
          ),
        ),
      "ui-codexhost: artifact right-sidebar tab title",
    );

    scope.effect(
      () =>
        artifactsStore.setPresenter((request: OpenArtifactRequest): boolean => {
          if (isNarrowViewport()) return false;
          const params = {
            artifactId: request.artifactId,
            ...(request.version !== undefined ? { version: request.version } : {}),
            ...(request.anchor !== undefined ? { anchor: request.anchor } : {}),
            ...(request.hostId !== undefined ? { hostId: request.hostId } : {}),
            ...(request.mode !== undefined ? { mode: request.mode } : {}),
            ...(request.compareFromVersion !== undefined
              ? { compareFromVersion: request.compareFromVersion }
              : {}),
          };
          try {
            if (request.sessionId !== undefined && request.sessionId.length > 0) {
              scope.sidebarRight.openTabIn(request.sessionId as SessionId, ARTIFACTS_TAB_KIND, {
                params,
              });
            } else {
              scope.sidebarRight.openTab(ARTIFACTS_TAB_KIND, { params });
            }
            return true;
          } catch {
            return false;
          }
        }),
      "ui-codexhost: artifact sidebar presenter",
    );
  });

  ctx.effect(
    () =>
      subscribeHostExtensionEvents({
        document: typeof document === "undefined" ? undefined : document,
        onArtifactsChanged: (payload) => {
          artifactsStore.handleChangedEvent(payload);
        },
        onReconnect: () => {
          artifactsStore.handleReconnect();
        },
      }),
    "ui-codexhost: artifacts client channel events",
  );

  for (const eventName of ARTIFACTS_CHANGED_EVENTS) {
    ctx.effect(
      () =>
        ctx.remote.$on(eventName, (raw: unknown) => {
          artifactsStore.handleChangedEvent(parseArtifactsChangedEvent(raw));
        }),
      `ui-codexhost: ${eventName}`,
    );
  }

  ctx.effect(
    () =>
      ctx.on("connection/reset", () => {
        artifactsStore.handleReconnect();
      }),
    "ui-codexhost: refresh artifacts on reconnect",
  );
}
