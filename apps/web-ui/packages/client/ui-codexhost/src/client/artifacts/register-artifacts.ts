/**
 * Client plugin registration for CodexHost Artifacts V1 (Waves 1–4):
 * - Lazy bilingual `codexhostArtifacts` dictionary (`en` / `zh`)
 * - 1:1 conversation node projection (`codexhost-artifact-event` -> `artifact`)
 * - Right sidebar viewer tab (`sidebar.right.pane.tab` + `sidebar.right.pane.tab.title`)
 * - Primary sidebar action & main panel for the global Artifacts library
 * - Narrow/mobile full-screen BottomSheet overlay (`shell.overlay`)
 * - Composer annotation dock (`conversation.input.dock`) + external draft submission provider
 * - Settings section for BYO Cloudflare sharing credentials (`settings.section`)
 * - ClientChannel & Web EventHub `codexhost/artifacts-changed` live invalidation
 */
import type { Context as ClientContext } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-client-locale/client";
import type {} from "@deepseek-ai/dsh-client-ui-chat/client";
import type {} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type {} from "@deepseek-ai/dsh-client-ui-layout/client";
import type {} from "@deepseek-ai/dsh-client-ui-renderer/client";
import type {} from "@deepseek-ai/dsh-client-ui-settings/client";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar/client";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar-right/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { remoteSessionHostIdOf } from "../groups/derive.ts";
import { subscribeHostExtensionEvents } from "../host-extensions-events.ts";
import {
  artifactCommentsStore,
  normalizeTargetScopeHostId,
} from "./annotations/artifact-comments-store.ts";
import { ComposerAnnotationDock } from "./annotations/ComposerAnnotationDock.tsx";
import {
  ARTIFACTS_CHANGED_EVENTS,
  getArtifact,
  parseArtifactsChangedEvent,
  type ArtifactsChangedEventPayload,
} from "./artifacts-api.ts";
import { artifactNodeDefinition } from "./artifact-node.ts";
import {
  artifactsStore,
  type AskAgentDispatchOutcome,
  type AskAgentDispatchRequest,
  type OpenArtifactRequest,
} from "./artifacts-store.ts";
import { ArtifactChatNode } from "./entry/ArtifactChatNode.tsx";
import { bindArtifactsLocale } from "./entry/GroupArtifactEvents.tsx";
import { SessionArtifactsButton } from "./entry/SessionArtifactsButton.tsx";
import {
  ARTIFACTS_PANEL_ID,
  ArtifactsAction,
  type ArtifactsActionFace,
} from "./library/ArtifactsAction.tsx";
import { encodeRemoteArtifactSessionId } from "./session-binding.ts";
import type { ArtifactsLibraryPageFace } from "./library/ArtifactsLibraryPage.tsx";
import { LazyArtifactsLibraryPage } from "./library/LazyArtifactsLibraryPage.tsx";
import { ARTIFACTS_NS, loaders as artifactLocaleLoaders } from "./locales.ts";
import { matchesSessionId, shouldAutoOpenNewArtifact } from "./session-binding.ts";
import { LazyShareSettingsSection } from "./share/LazyShareSettingsSection.tsx";
import { ARTIFACT_SHARE_SETTINGS_SECTION_ID } from "./share/ShareArtifactPopover.tsx";
import {
  ARTIFACTS_TAB_ID,
  ARTIFACTS_TAB_KIND,
  ArtifactTabTitle,
  LazyArtifactMobileSheet,
  LazyArtifactTabBody,
  type ArtifactMobileSheetInjected,
  type ArtifactTabBodyInjected,
} from "./viewer/LazyArtifactViewerSurfaces.tsx";

export { ARTIFACTS_NS, ARTIFACTS_PANEL_ID, ARTIFACTS_TAB_ID, ARTIFACTS_TAB_KIND };

declare module "@deepseek-ai/cordis" {
  interface Events {
    "codexhost/artifacts-changed"(payload?: unknown): void;
    "artifacts-changed"(payload?: unknown): void;
  }
}

const NARROW_VIEWPORT_MAX_PX = 460;
const AUTO_OPEN_MIN_DESKTOP_PX = 1024;
const ORIGIN_BINDING_POLL_MS = 80;
const ORIGIN_BINDING_TIMEOUT_MS = 2500;
const RECONNECT_DEDUPE_WINDOW_MS = 120;

function isNarrowViewport(): boolean {
  return typeof window !== "undefined" && window.innerWidth < NARROW_VIEWPORT_MAX_PX;
}

function isArtifactsLibraryOpen(ctx: ClientContext): boolean {
  try {
    return ctx.layout.panelInfo.getSnapshot().activePanelId === ARTIFACTS_PANEL_ID;
  } catch {
    return false;
  }
}

function resolveActiveThreadId(): string | undefined {
  const scope = artifactCommentsStore.getActiveScope();
  if (scope?.scopeKind !== "thread" || !scope.threadId) return undefined;
  return scope.threadId;
}

function resolveActiveThreadBinding(ctx: ClientContext) {
  const threadId = resolveActiveThreadId();
  if (threadId === undefined) return undefined;
  return ctx.sessions.binding(threadId as SessionId);
}

function mergeDraftPrompt(existingDraft: string, prompt: string): string {
  return existingDraft.trim().length > 0 ? `${existingDraft}\n\n${prompt}` : prompt;
}

function submitPromptToBinding(
  ctx: ClientContext,
  binding: NonNullable<ReturnType<ClientContext["sessions"]["binding"]>>,
  prompt: string,
): "sent" | "inserted" | "failed" {
  const conv = ctx.get("conversation");
  if (conv === undefined) return "failed";
  try {
    const input = conv.input.for(binding.ctx);
    const current = input.state.getSnapshot().draft;
    input.setDraft(mergeDraftPrompt(current, prompt));
    try {
      input.submit("queue", "click");
      return "sent";
    } catch {
      input.focus();
      return "inserted";
    }
  } catch {
    try {
      const initialized = conv.input.requestDraftInitialization(binding, { prompt });
      if (initialized === "applied") return "inserted";
    } catch {
      // Fall through to unavailable so caller can degrade safely.
    }
    return "failed";
  }
}

async function waitForSessionBinding(
  ctx: ClientContext,
  sessionId: SessionId,
): Promise<ReturnType<ClientContext["sessions"]["binding"]>> {
  let binding = ctx.sessions.binding(sessionId);
  const deadline = Date.now() + ORIGIN_BINDING_TIMEOUT_MS;
  while (binding === undefined && Date.now() < deadline) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, ORIGIN_BINDING_POLL_MS);
    });
    binding = ctx.sessions.binding(sessionId);
  }
  return binding;
}

async function handleAskAgentDispatch(
  ctx: ClientContext,
  request: AskAgentDispatchRequest,
): Promise<AskAgentDispatchOutcome> {
  if (request.prompt.trim().length === 0) return "unavailable";
  const prompt = request.target === "new" ? request.prompt : request.prompt.trim();

  if (request.target === "current") {
    const binding = resolveActiveThreadBinding(ctx);
    if (binding === undefined) return "unavailable";
    if (isArtifactsLibraryOpen(ctx)) {
      artifactsStore.selectLibraryArtifact(null);
      ctx.layout.selectPanel(null);
    }
    const result = submitPromptToBinding(ctx, binding, prompt);
    if (result === "sent") return "sent_current";
    if (result === "inserted") return "inserted_draft";
    return "unavailable";
  }

  if (request.target === "origin") {
    const originId = request.originThreadId?.trim();
    if (!originId) return "unavailable";
    const remoteHostId =
      request.hostId !== undefined &&
      request.hostId.trim().length > 0 &&
      request.hostId.trim() !== "local"
        ? request.hostId.trim()
        : undefined;
    const originSessionId = (
      remoteHostId !== undefined && !originId.startsWith("web-remote:")
        ? encodeRemoteArtifactSessionId(remoteHostId, originId)
        : originId
    ) as SessionId;
    const inLibrary = isArtifactsLibraryOpen(ctx);
    const activeThreadId = resolveActiveThreadId();
    const uiWorkspace = ctx.get("uiWorkspace");
    let binding = ctx.sessions.binding(originSessionId);

    if (binding !== undefined && !inLibrary) {
      if (activeThreadId !== originSessionId) {
        uiWorkspace?.openSession(originSessionId);
      }
      const result = submitPromptToBinding(ctx, binding, prompt);
      if (result === "sent") return "sent_origin";
      if (result === "inserted") return "inserted_draft";
      return "unavailable";
    }

    if (uiWorkspace === undefined) return "unavailable";
    if (inLibrary) {
      artifactsStore.selectLibraryArtifact(null);
      ctx.layout.selectPanel(null);
    }
    uiWorkspace.openSession(originSessionId);
    binding = (await waitForSessionBinding(ctx, originSessionId)) ?? binding;
    if (binding === undefined) return "unavailable";
    const result = submitPromptToBinding(ctx, binding, prompt);
    if (result === "sent") return "sent_origin";
    if (result === "inserted") return "inserted_draft";
    return "unavailable";
  }

  // target === "new"
  const uiWorkspace = ctx.get("uiWorkspace");
  if (uiWorkspace === undefined) return "unavailable";
  if (isArtifactsLibraryOpen(ctx)) {
    artifactsStore.selectLibraryArtifact(null);
  }
  const projectPath = request.projectPath?.trim();
  if (projectPath && projectPath.length > 0) {
    await uiWorkspace.startSessionInFolder(projectPath, { prompt, clearPreviousDraft: true });
  } else {
    uiWorkspace.startSession(undefined, { prompt, clearPreviousDraft: true });
  }
  return "started_new";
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

  // Conversation header quick-entry button for session artifacts (hidden when count === 0).
  ctx.inject(["conversation"], (scope) => {
    scope.slots.inject("conversation.session.header.utilities", () =>
      scope.slots.register(
        {
          name: "conversation.session.header.utilities",
          id: "codexhost.session-artifacts",
          order: 75,
          locale: ARTIFACTS_NS,
        },
        SessionArtifactsButton,
      ),
    );
  });

  // Wave 3: 1:1 Composer annotation capsule dock + external submission block provider.
  ctx.slots.inject("conversation.input.dock", () =>
    ctx.slots.register(
      {
        name: "conversation.input.dock",
        id: "codexhost.artifact-annotations",
        order: 8,
        locale: ARTIFACTS_NS,
      },
      ComposerAnnotationDock,
    ),
  );

  ctx.inject(["conversation"], (scope) => {
    const unregister = scope.conversation.registerExternalDraftProvider?.({
      id: "codexhost-artifact-annotations",
      hasPending: (sessionId) => {
        const hostId = normalizeTargetScopeHostId(remoteSessionHostIdOf(sessionId));
        return (
          artifactCommentsStore.getDraftsForScope(
            {
              hostId,
              scopeKind: "thread",
              threadId: sessionId,
            },
            { excludeReserved: true },
          ).length > 0
        );
      },
      prepareSubmission: (sessionId) => {
        const hostId = normalizeTargetScopeHostId(remoteSessionHostIdOf(sessionId));
        const prepared = artifactCommentsStore.prepareScopeSubmission(
          {
            hostId,
            scopeKind: "thread",
            threadId: sessionId,
          },
          { reserve: true },
        );
        return prepared === null
          ? null
          : {
              blockText: prepared.blockText,
              onSent: prepared.onSent,
              onCancel: prepared.onCancel,
            };
      },
      subscribe: artifactCommentsStore.subscribe,
    });
    if (unregister) {
      scope.effect(() => unregister, "ui-codexhost: artifact annotations composer provider");
    }
  });

  // Wave 2: Insert Web sandbox runtime errors into active 1:1 composer.
  ctx.effect(
    () =>
      artifactsStore.setInsertComposerTextHandler((text) => {
        const scope = artifactCommentsStore.getActiveScope();
        if (scope?.scopeKind !== "thread" || !scope.threadId) return false;
        const binding = ctx.sessions.binding(scope.threadId as SessionId);
        const conv = ctx.get("conversation");
        if (binding === undefined || conv === undefined) return false;
        try {
          const input = conv.input.for(binding.ctx);
          const current = input.state.getSnapshot().draft;
          input.setDraft(current.trim().length > 0 ? `${current}\n\n${text}` : text);
          input.focus();
          return true;
        } catch {
          return false;
        }
      }),
    "ui-codexhost: insert artifact error into composer",
  );

  ctx.effect(
    () =>
      artifactsStore.setOpenOriginThreadHandler((threadId) => {
        const uiWorkspace = ctx.get("uiWorkspace");
        if (uiWorkspace === undefined) return false;
        artifactsStore.selectLibraryArtifact(null);
        ctx.layout.selectPanel(null);
        uiWorkspace.openSession(threadId as SessionId);
        return true;
      }),
    "ui-codexhost: open artifact origin session",
  );

  // Wave 4C: Direct-send Ask Agent dispatch across origin / current / new conversations.
  ctx.effect(
    () =>
      artifactsStore.setHasCurrentThreadResolver(
        () =>
          ctx.get("conversation") !== undefined && resolveActiveThreadBinding(ctx) !== undefined,
      ),
    "ui-codexhost: artifact active thread resolver",
  );

  ctx.effect(
    () => artifactsStore.setIsLibraryActiveResolver(() => isArtifactsLibraryOpen(ctx)),
    "ui-codexhost: artifact library active resolver",
  );

  ctx.effect(
    () => artifactsStore.setAskAgentHandler((request) => handleAskAgentDispatch(ctx, request)),
    "ui-codexhost: artifact ask agent dispatch handler",
  );

  // Wave 4: Settings navigation & BYO Cloudflare sharing settings section.
  ctx.inject(["settingsNavigation"], (scope) => {
    scope.effect(
      () =>
        artifactsStore.setOpenSettingsHandler((sectionId) => {
          scope.settingsNavigation.openSection(sectionId);
        }),
      "ui-codexhost: artifact settings navigation",
    );
  });

  ctx.slots.inject("settings.section", () =>
    ctx.slots.register(
      {
        name: "settings.section",
        id: ARTIFACT_SHARE_SETTINGS_SECTION_ID,
        order: 22,
        group: "connectivity",
        icon: "remote",
        label: () => ctx.locale.bind(ARTIFACTS_NS)("shareSettings.navLabel"),
        keywords: () => [
          ctx.locale.bind(ARTIFACTS_NS)("shareSettings.navLabel"),
          "artifact",
          "share",
          "cloudflare",
          "pages",
          "r2",
        ],
        locale: ARTIFACTS_NS,
      },
      LazyShareSettingsSection,
    ),
  );

  const openLibrary = (artifactId?: string): void => {
    if (artifactId === undefined) {
      artifactsStore.selectLibraryArtifact(null);
    }
    ctx.layout.selectPanel(ARTIFACTS_PANEL_ID);
  };

  ctx.effect(
    () =>
      artifactsStore.setOpenLibraryHandler((artifactId) => {
        openLibrary(artifactId);
      }),
    "ui-codexhost: artifacts library handler",
  );

  const openOriginSession = (targetSessionId: string): void => {
    ctx.layout.selectPanel(null);
    ctx.uiWorkspace.openSession(targetSessionId as SessionId);
  };
  const loadSessionSummary = (id: SessionId) => ctx.sessions.loadSummary(id);

  ctx.slots.inject("main", () =>
    ctx.slots.register(
      {
        name: "main",
        key: ARTIFACTS_PANEL_ID,
        locale: ARTIFACTS_NS,
        inject: (): ArtifactsLibraryPageFace => ({
          sessionsList: ctx.sessions.list,
          loadSessionSummary,
          onOpenSession: openOriginSession,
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
        inject: (): ArtifactMobileSheetInjected => ({
          sessionsList: ctx.sessions.list,
          onOpenOriginSession: openOriginSession,
        }),
      },
      LazyArtifactMobileSheet,
    ),
  );

  let getMountedSidebarSession: (() => string | undefined) | undefined;
  const autoOpenedArtifactIds = new Set<string>();

  const handleLiveArtifactsChanged = (payload: ArtifactsChangedEventPayload): void => {
    artifactsStore.handleChangedEvent(payload);
    if (
      typeof window === "undefined" ||
      window.innerWidth < AUTO_OPEN_MIN_DESKTOP_PX ||
      payload.artifactId === undefined ||
      payload.threadId === undefined ||
      autoOpenedArtifactIds.has(payload.artifactId)
    ) {
      return;
    }
    const mountedSession = getMountedSidebarSession?.();
    if (
      mountedSession === undefined ||
      !matchesSessionId(mountedSession, payload.threadId, payload.hostId)
    ) {
      return;
    }
    const artifactId = payload.artifactId;
    const hostId = payload.hostId;
    autoOpenedArtifactIds.add(artifactId);
    void getArtifact(artifactId, { hostId })
      .then((detail) => {
        if (!shouldAutoOpenNewArtifact(detail)) return;
        const currentMounted = getMountedSidebarSession?.();
        if (
          currentMounted === undefined ||
          !matchesSessionId(currentMounted, payload.threadId, hostId)
        ) {
          return;
        }
        artifactsStore.openArtifact({
          artifactId,
          hostId,
          sessionId: currentMounted,
          mode: "read",
        });
      })
      .catch(() => {
        autoOpenedArtifactIds.delete(artifactId);
      });
  };

  ctx.inject(["sidebarRight", "sidebarRightTabs"], (scope) => {
    const t = scope.locale.bind(ARTIFACTS_NS);

    scope.effect(() => {
      getMountedSidebarSession = () => {
        const mounted = scope.sidebarRight.mounted.getSnapshot();
        return mounted === undefined ? undefined : String(mounted);
      };
      return () => {
        getMountedSidebarSession = undefined;
      };
    }, "ui-codexhost: artifact mounted session tracker");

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
              inject: (): ArtifactTabBodyInjected => ({
                sessionsList: ctx.sessions.list,
                onOpenOriginSession: openOriginSession,
              }),
            },
            LazyArtifactTabBody,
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
        artifactsStore.setPresenter((request: OpenArtifactRequest, requestSeq: number): boolean => {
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
            requestSeq,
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

  let lastReconnectAt = Number.NEGATIVE_INFINITY;
  const handleLiveReconnect = (): void => {
    const now = Date.now();
    if (now - lastReconnectAt < RECONNECT_DEDUPE_WINDOW_MS) return;
    lastReconnectAt = now;
    artifactsStore.handleReconnect();
  };

  ctx.effect(
    () =>
      subscribeHostExtensionEvents({
        document: typeof document === "undefined" ? undefined : document,
        onArtifactsChanged: (payload) => {
          handleLiveArtifactsChanged(payload);
        },
        onReconnect: handleLiveReconnect,
      }),
    "ui-codexhost: artifacts client channel events",
  );

  for (const eventName of ARTIFACTS_CHANGED_EVENTS) {
    ctx.effect(
      () =>
        ctx.remote.$on(eventName, (raw: unknown) => {
          handleLiveArtifactsChanged(parseArtifactsChangedEvent(raw));
        }),
      `ui-codexhost: ${eventName}`,
    );
  }

  ctx.effect(
    () => ctx.on("connection/reset", handleLiveReconnect),
    "ui-codexhost: refresh artifacts on reconnect",
  );
}
