/**
 * CodexHost client features, browser half: a sidebar entry that opens a page listing the native
 * sessions each installed Harness can hand over (Claude Code, Pi, ...). Importing maps the
 * native session into a Web session; its history is replayed when the conversation opens.
 */
import { createElement } from "react";
import { randomUUID } from "@deepseek-ai/dsh-util-crypto";
import type { Context as ClientContext } from "@deepseek-ai/cordis";
import { allowNativeForegroundHandoff, createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import type { ConnectionHandle } from "@deepseek-ai/dsh-client-connection/client";
import type {} from "@deepseek-ai/dsh-client-locale/client";
import type { MainPanelId } from "@deepseek-ai/dsh-client-ui-layout/client";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar/client";
import type {} from "@deepseek-ai/dsh-client-ui-renderer/client";
import type {} from "@deepseek-ai/dsh-client-ui-workspace/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { WorkspaceId } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type {} from "@deepseek-ai/dsh-client-ui-settings/client";
import { GROUPS_CHANGED_EVENT } from "@codexhost/shared-contracts/group-chat";
import {
  RELAY_MIGRATION_PROGRESS_EVENT,
  RELAY_V2_READY_EVENT,
  REMOTE_PEERS_CHANGED_EVENT,
} from "@codexhost/shared-contracts/remote-peers";
import {
  HARNESS_ACCOUNTS_CHANGED_METHOD,
  RELATED_THREADS_CHANGED_EVENT,
  WATCH_SETS_CHANGED_EVENT,
} from "@codexhost/shared-contracts/constants";
import type {
  AgentRole,
  RelatedThreadsChangedEvent,
  RelatedThreadTarget,
} from "@codexhost/shared-contracts";
import { registerHarnessDiscovery } from "./harness-discovery.tsx";
import { registerSkillLibrary } from "./skill-library.tsx";
import { registerThreadReferenceDiscovery } from "./thread-reference-discovery.ts";
import { registerDroppedFolders } from "./dropped-folders.ts";
import { registerThreadReferenceAction } from "./thread-reference-action.ts";
import { registerSplitPaneSidebarAction } from "./split-pane-action.tsx";
import { registerCopyConversationMarkdownAction } from "./copy-conversation-markdown-action.tsx";
import { registerOpenInNewWindowSidebarAction } from "./open-in-new-window-action.tsx";
import { registerDetachThreadParentAction } from "./detach-thread-parent-action.tsx";
import { registerPreviewFloatingChat } from "./preview-floating-chat/register.ts";
import { GIT_TAB_KIND, registerGitSidebar } from "./git/register-git-sidebar.ts";
import { registerWorktreeSlots } from "./git/register-worktree.ts";
import { LazyGitWorkbenchStore } from "./git/git-store-loader.ts";
import {
  createSessionSummaryIslandController,
  SessionFloatingSummaryIsland,
  SessionSummaryIslandToggle,
  type SessionSummaryIslandInjected,
} from "./summary-island/SessionSummaryIsland.tsx";
import { ROLES_PANEL_ID, RolesAction, type RolesActionFace } from "./roles/RolesIcon.tsx";
import type { RolesPageFace } from "./roles/RolesPage.tsx";
import { LazyRolesPage } from "./roles/LazyRolesPage.tsx";
import { registerRoleMentionDiscovery } from "./roles/role-mention-discovery.tsx";
import { en as rolesEn, zh as rolesZh, type RolesLocaleKey } from "./roles/locales.ts";
import { groupsApi, hasCustomGroupRpcTransport } from "./groups/api.ts";
import { GroupStoreCore } from "./groups/store-core.ts";
import { startGroupListRecovery } from "./groups/recovery.ts";
import type { GroupChatPageFace } from "./groups/GroupChatPage.tsx";
import { LazyGroupChatPage } from "./groups/LazyGroupChatPage.tsx";
import { resolveGroupWorkspaceSessionId } from "./groups/open-file-session.ts";
import {
  GROUP_MEMORY_TAB_KIND,
  registerGroupMemorySidebar,
} from "./groups/register-group-memory-sidebar.tsx";
import { GroupSidebarSection } from "./groups/GroupSidebarSection.tsx";
import { GroupSidebarRowSlot, type GroupSidebarRowFace } from "./groups/GroupSidebarRow.tsx";
import type { GroupChatsVisibilityFace } from "./groups/GroupChatsVisibilityRow.tsx";
import { SessionGroupPrefix } from "./groups/SessionGroupPrefix.tsx";
import {
  ReturnToGroupBanner,
  type ReturnToGroupBannerFace,
} from "./groups/ReturnToGroupBanner.tsx";
import type { GroupOverlaysFace } from "./groups/GroupOverlays.tsx";
import { LazyGroupOverlays } from "./groups/LazyGroupOverlays.tsx";
import { en as groupsEn, zh as groupsZh, type GroupsLocaleKey } from "./groups/locales.ts";
import {
  desktopScreenshotApi,
  handoffApi,
  interruptedTurnResumeApi,
  messageRewindApi,
  queueMessageEditApi,
  sentMessageEditApi,
  turnDiffsApi,
  voiceApi,
} from "./api.ts";
import { DesktopScreenshot } from "./desktop-screenshot.ts";
import {
  DesktopScreenshotButton,
  type DesktopScreenshotButtonFace,
  type DesktopScreenshotFace,
} from "./DesktopScreenshotButton.tsx";
import { LazyDesktopScreenshotPreview } from "./LazyDesktopScreenshotPreview.tsx";
import { LazyVoiceInput } from "./voice-input-loader.ts";
import {
  groupVoiceKey,
  refreshCachedVoiceStatus,
  retainVoiceStatusWatchers,
  roomIdFromGroupVoiceKey,
  VoiceTray,
} from "./voice-status-store.ts";
import type { VoiceActivityFace, VoiceFace } from "./VoiceInput.tsx";
import {
  LazyVoiceActivity,
  LazyVoiceInputButton,
  LazyVoiceNotice,
  type VoiceButtonFace,
} from "./LazyVoiceControls.tsx";
import { ImportIcon } from "./ImportIcon.tsx";
import { registerMediaPreview } from "./MediaPreview.tsx";
import {
  registerRelatedThreads,
  type RelatedThreadsController,
} from "./related-threads/register-related-threads.ts";
import {
  navigateRelatedLink,
  parseRelatedDeepLink,
  NEW_SESSION_QUERY,
} from "./related-threads/related-threads-deeplink.ts";
import {
  en as relatedThreadsEn,
  RELATED_THREADS_LOCALE_NS,
  zh as relatedThreadsZh,
} from "./related-threads/related-threads-locales.ts";
import { RelatedThreadsStore } from "./related-threads/related-threads-store.ts";
import { parseWatchSetsChangedEvent } from "./watch-sets/watch-sets-api.ts";
import {
  en as watchSetsEn,
  WATCH_SETS_LOCALE_NS,
  zh as watchSetsZh,
} from "./watch-sets/watch-sets-locales.ts";
import { bindWatchSetsReconnect, WatchSetsStore } from "./watch-sets/watch-sets-store.ts";
import {
  WatchSetProgressDock,
  type WatchSetProgressDockInjected,
} from "./watch-sets/WatchSetProgressDock.tsx";
import { chatFileMentions } from "./file-mentions.ts";
import {
  LazyDocumentDownloadAction,
  LazyDocumentOpenWith,
  type LazyDocumentDownloadActionFace,
  type LazyDocumentOpenWithFace,
} from "./LazyDocumentActions.tsx";
import { LazyDownloadTray, type LazyDownloadTrayFace } from "./LazyDownloadTray.tsx";
import { LazyWorkspaceDownloadManager } from "./workspace-downloads-loader.ts";
import { RemoteAccessAction, type RemoteAccessActionFace } from "./RemoteAccessAction.tsx";
import { watchLocalRemoteAccessShortcut } from "./local-web-access.ts";
import type {} from "@deepseek-ai/dsh-api-session-controller/client";
import { SessionHarnessIcon, SessionRoleBadge } from "./SessionHarnessIcon.tsx";
import { NativeGoalBar } from "./NativeGoalBar.tsx";
import {
  dispatchRelayMigrationProgress,
  dispatchRelayV2Ready,
  parseRelayMigrationProgressPayload,
  parseRelayV2ReadyPayload,
} from "./relay-migration-events.ts";
import { SessionOpeningOverlayNotice } from "./SessionOpeningNotice.tsx";
import { registerConversationHeaderNotices } from "./register-header-notices.ts";
import { HostUsageDock } from "./HostUsageDock.tsx";
import type {
  ComposerAttachment,
  ConversationController,
} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type {} from "@deepseek-ai/dsh-client-ui-input-trigger/client";
import {
  THREAD_LINK_PATTERN,
  localThreadId,
  resolveThreadLinkSessionId,
  threadReferenceOf,
  threadReferenceUri,
} from "@deepseek-ai/dsh-client-ui-conversation/thread-reference";
import type {} from "@deepseek-ai/dsh-client-ui-chat/client";
import type {} from "@deepseek-ai/dsh-api-remotes/client";
import { setConnectDevicesTab } from "./connect-devices-tab.ts";
import { LazyConnectDevicesSection } from "./LazyConnectDevicesSection.tsx";
import {
  RemoteWorkspaceDialogController,
  type RemoteWorkspaceDialogFace,
} from "./remote-workspace-dialog-controller.ts";
import { LazyRemoteWorkspaceDialog } from "./LazyRemoteWorkspaceDialog.tsx";
import {
  RemotePeerSshAuthController,
  type RemotePeerSshAuthModalFace,
} from "./remote-peer-ssh-auth-controller.ts";
import { LazyRemotePeerSshAuthModal } from "./LazyRemotePeerSshAuthModal.tsx";
import {
  parseSshAuthPromptEvent,
  REMOTE_PEER_SSH_AUTH_PROMPT_EVENT,
} from "./ssh-peer-contracts.ts";
import {
  RemoteSessionBanner,
  RemoteSessionChip,
  type RemoteSessionBannerFace,
} from "./RemoteSessionBanner.tsx";
import {
  dispatchRemotePeersServerChanged,
  OPEN_ADD_REMOTE_WORKSPACE_EVENT,
  OPEN_REMOTE_PEERS_SETTINGS_EVENT,
  type OpenAddRemoteWorkspaceDetail,
} from "./remote-peers-events.ts";
import type { PluginsSectionFace } from "./PluginsSection.tsx";
import { LazyPluginsSection } from "./LazyPluginsSection.tsx";
import { PluginsAction, type PluginsActionFace } from "./PluginsIcon.tsx";
import { hostUpdateBadge } from "./update-badge-store.ts";
import { createPluginsNavigation, PLUGINS_PANEL_ID } from "./plugins-navigation.ts";
import { webExtensionAppearance } from "./native-extensions/appearance.ts";
import { watchAuthentication } from "./auth-watch.ts";
import { watchReleaseAnnouncement } from "./release-announcement.ts";
import {
  ensureServiceWorker,
  isViewingNotificationTarget,
  resubmitNotifications,
} from "./notifications.ts";
import type {} from "@deepseek-ai/dsh-client-web";
import type { PwaInstallFace } from "./PwaInstallRow.tsx";
import {
  acknowledgeShellBadge,
  isMainViewCoveredByPanel,
  isViewingMainSession,
  recordShellBadgeNotification,
  startShellBadge,
  stopShellBadge,
  type ShellBadgeSource,
} from "./shell-badge.ts";
import {
  getAndroidNotificationPort,
  getShellNotificationBridge,
  isNativeShell,
  type ShellNotificationClickPayload,
} from "./shell-notifications.ts";
import {
  clearPendingShellHostRoute,
  getShellHostNavigationBridge,
  watchShellHostNavigation,
} from "./shell-host-navigation.ts";
import { LazyWallpaperController, type WallpaperHandle } from "./wallpaper-loader.ts";
import {
  formatZoomShortcutHint,
  getShellZoomBridge,
  registerShellZoomShortcuts,
  ShellZoomController,
} from "./shell-zoom.ts";
import type { ShellZoomFace } from "./ShellZoomRow.tsx";
import { installMenuCommands } from "./menu-commands.ts";
import type { ImportPageFace } from "./ImportPage.tsx";
import { LazyImportPage } from "./LazyImportPage.tsx";
import type { HostSettingsSectionFace } from "./host-settings-loader.ts";
import { LazyHostSettingsSection } from "./LazyHostSettingsSection.tsx";
import { SettingsLauncher, type SettingsLauncherFace } from "./SettingsLauncher.tsx";
import type { QuotaFloatingOrbFace } from "./QuotaFloatingOrb.tsx";
import { LazyQuotaFloatingOrb } from "./LazyQuotaFloatingOrb.tsx";
import { ComputerSwitcher, type ComputerSwitcherFace } from "./ComputerSwitcher.tsx";
import { SidebarStarCard, type SidebarStarCardFace } from "./SidebarStarCard.tsx";
import { getCodexDesktopBridge, type CodexDesktopRowFace } from "./codex-desktop-bridge.ts";
import {
  LazyCodexDesktopRow,
  LazyGroupChatsVisibilityRow,
  LazyNotificationsRow,
  LazyOpsPreferencesRow,
  LazyProjectlessWorkspaceRow,
  LazyPwaInstallRow,
  LazyShellZoomRow,
  LazyVoiceSettingsRow,
  LazyWallpaperRow,
} from "./LazyGeneralSettingsRows.tsx";
import type { ProjectlessWorkspaceRowFace } from "./ProjectlessWorkspaceRow.tsx";
import { normalizeLocalDirectoryListing } from "./create-workspace-model.ts";
import type {} from "@deepseek-ai/dsh-client-ui-theme/client";
import type {} from "@deepseek-ai/dsh-client-shortcuts/client";
import { registerCommandPalette } from "./command-palette/register-command-palette.ts";
import type { CommandPaletteLocaleKey } from "./command-palette/locales.ts";
import { en, zh, type ImportLocaleKey } from "./locales.ts";

declare module "@deepseek-ai/dsh-client-ui-slots" {
  interface LocaleNamespaceMap {
    /** CodexHost import panel copy. */
    codexhostImport: ImportLocaleKey;
    /** CodexHost Custom Agent Roles copy. */
    codexhostRoles: RolesLocaleKey;
    /** CodexHost Multi-Harness Group Chat copy. */
    codexhostGroups: GroupsLocaleKey;
    /** CodexHost Global Command Palette copy. */
    codexhostCommandPalette: CommandPaletteLocaleKey;
  }
}

/** Dictionary namespace owned by this plugin. */
export const NS = "codexhostImport";

/** Dictionary namespace for Custom Agent Roles surfaces. */
export const ROLES_NS = "codexhostRoles";

/** Dictionary namespace for Multi-Harness Group Chat surfaces. */
export const GROUPS_NS = "codexhostGroups";

/** The id shared by the sidebar entry and the main panel it opens. */
export const PANEL_ID = "codexhost-import" as MainPanelId;

/** The id shared by the Roles sidebar entry and its badge gallery panel. */
export { ROLES_PANEL_ID };

/** The main panel id for Multi-Harness Group Chat rooms. */
export const GROUP_CHAT_PANEL_ID = "codexhost-group-chat" as MainPanelId;

/** Services used by the panel. */
export const inject = [
  "slots",
  "locale",
  "layout",
  "uiWorkspace",
  "workspaces",
  "sessions",
  "remote",
  "remote.session",
  "remote.commands",
  "remote.workspaceFiles",
  "inputTriggers",
  "theme",
  "connection",
];

/** Console settings pages shown in Web settings, grouped and ordered with dedicated icons. */
const HOST_SETTINGS_PAGES = [
  {
    pageId: "connections",
    label: "settings.connections",
    order: 10,
    group: "agents",
    icon: "agents",
  },
  {
    pageId: "delegation",
    label: "settings.delegation",
    order: 11,
    group: "agents",
    icon: "delegation",
  },
  {
    pageId: "accounts",
    label: "settings.accounts",
    order: 12,
    group: "agents",
    icon: "accounts",
  },
  {
    pageId: "usage-statistics",
    label: "settings.usage",
    order: 13,
    group: "agents",
    icon: "usage",
  },
  {
    pageId: "resources",
    label: "settings.resources",
    order: 14,
    group: "agents",
    icon: "resources",
  },
  {
    pageId: "updates",
    label: "settings.updates",
    order: 30,
    group: "system",
    icon: "updates",
    badge: hostUpdateBadge,
  },
  {
    pageId: "about",
    label: "settings.about",
    order: 31,
    group: "system",
    icon: "about",
  },
  {
    pageId: "sponsor",
    label: "settings.sponsor",
    order: 32,
    group: "system",
    icon: "sponsor",
  },
] as const;

/**
 * Contribute the sidebar entry and its main-column page.
 * @param ctx - the browser plugin context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), "ui-codexhost: dictionaries");
  ctx.effect(
    () => ctx.locale.register(ROLES_NS, { zh: rolesZh, en: rolesEn }),
    "ui-codexhost: roles dictionaries",
  );
  ctx.effect(
    () => ctx.locale.register(GROUPS_NS, { zh: groupsZh, en: groupsEn }),
    "ui-codexhost: groups dictionaries",
  );
  const t = ctx.locale.bind(NS);
  registerMediaPreview(ctx);
  registerCommandPalette(ctx, {
    rolesPanelId: ROLES_PANEL_ID,
    groupChatPanelId: GROUP_CHAT_PANEL_ID,
    importPanelId: PANEL_ID,
  });
  const downloads = new LazyWorkspaceDownloadManager();
  ctx.effect(() => () => downloads.dispose(), "ui-codexhost: workspace downloads");
  ctx.slots.inject("shell.overlay", () =>
    ctx.slots.register(
      {
        name: "shell.overlay",
        id: "codexhost.download-tray",
        locale: NS,
        inject: (): LazyDownloadTrayFace => ({ downloads }),
      },
      LazyDownloadTray,
    ),
  );
  ctx.slots.inject("sidebar.right.tab.document.actions", () =>
    ctx.slots.register(
      {
        name: "sidebar.right.tab.document.actions",
        id: "codexhost-open-with",
        locale: NS,
        inject: (): LazyDocumentOpenWithFace => ({
          downloads,
          listApplications: (path, signal) =>
            ctx.remote.session.workspacePathApplications({ path }, signal),
          openPath: async ({ sessionId, ...request }) => {
            await allowNativeForegroundHandoff();
            return ctx.remote.session.openWorkspacePath({
              sessionId: sessionId as SessionId,
              ...request,
            });
          },
        }),
      },
      LazyDocumentOpenWith,
    ),
  );
  ctx.slots.inject("sidebar.right.tab.document.unpreviewable", () =>
    ctx.slots.register(
      {
        name: "sidebar.right.tab.document.unpreviewable",
        id: "codexhost-download-action",
        locale: NS,
        inject: (): LazyDocumentDownloadActionFace => ({ downloads }),
      },
      LazyDocumentDownloadAction,
    ),
  );
  const installation = ctx.get("pwaInstall");
  if (installation !== undefined && !isNativeShell()) {
    ctx.slots.inject("settings.general.item", () =>
      ctx.slots.register(
        {
          name: "settings.general.item",
          id: "codexhost.pwa-install",
          order: 90,
          locale: NS,
          inject: (): PwaInstallFace => ({ installation }),
        },
        LazyPwaInstallRow,
      ),
    );
  }
  const wallpaper = new LazyWallpaperController();
  ctx.effect(() => () => wallpaper.dispose(), "ui-codexhost: wallpaper");
  ctx.slots.inject("settings.general.item", () =>
    ctx.slots.register(
      {
        name: "settings.general.item",
        id: "codexhost.wallpaper",
        order: 10.5,
        locale: NS,
        inject: (): { readonly wallpaper: WallpaperHandle } => ({ wallpaper }),
      },
      LazyWallpaperRow,
    ),
  );
  const shellZoomBridge = getShellZoomBridge();
  if (shellZoomBridge !== undefined) {
    const shellZoom = new ShellZoomController(shellZoomBridge);
    ctx.effect(() => () => shellZoom.dispose(), "ui-codexhost: shell zoom");
    ctx.slots.inject("settings.general.item", () =>
      ctx.slots.register(
        {
          name: "settings.general.item",
          id: "codexhost.shell-zoom",
          order: 11.25,
          locale: NS,
          inject: (): ShellZoomFace => ({
            zoom: shellZoom,
            shortcutHint: formatZoomShortcutHint(ctx.get("shortcuts")),
          }),
        },
        LazyShellZoomRow,
      ),
    );
    ctx.inject(["shortcuts"], (scope) => {
      scope.effect(
        () =>
          registerShellZoomShortcuts(scope.shortcuts, shellZoomBridge, {
            zoomIn: () => t("shellZoom.shortcut.zoomIn"),
            zoomOut: () => t("shellZoom.shortcut.zoomOut"),
            reset: () => t("shellZoom.shortcut.reset"),
          }),
        "ui-codexhost: shell zoom shortcuts",
      );
    });
  }
  ctx.inject(["shortcuts"], (scope) => {
    scope.effect(
      () => installMenuCommands(window, (commandId) => scope.shortcuts.invokeCommand(commandId)),
      "ui-codexhost: shell menu commands",
    );
  });
  ctx.provide("interruptedTurnResume", interruptedTurnResumeApi);
  ctx.provide("chatMessageEditing", sentMessageEditApi);
  ctx.provide("chatMessageRewind", messageRewindApi);
  ctx.provide("chatFileMentions", chatFileMentions);
  ctx.provide("queueMessageEditing", queueMessageEditApi);
  ctx.provide("chatTurnDiffs", turnDiffsApi);
  let activeGroupStore: GroupStoreCore | undefined;
  const voice = new LazyVoiceInput(voiceApi.transcribe, {
    retainSession: (sessionId) => {
      if (roomIdFromGroupVoiceKey(sessionId) !== undefined) return undefined;
      const id = sessionId as SessionId;
      const target = ctx.sessions.subagentAddress(id) ?? id;
      return ctx.sessions.retain(target, { source: "controllerOperation" });
    },
    isSessionPresent: (sessionId) => {
      const groupRoomId = roomIdFromGroupVoiceKey(sessionId);
      if (groupRoomId !== undefined) {
        const snap = activeGroupStore?.store.getSnapshot();
        if (snap === undefined) return false;
        if (snap.listStatus === "ready" && !snap.rooms.some((r) => r.roomId === groupRoomId)) {
          return false;
        }
        return true;
      }
      const id = sessionId as SessionId;
      if (ctx.workspaces.list.getSnapshot().archivedSessionIds.includes(id)) return false;
      const binding = ctx.sessions.binding(id);
      if (binding?.session.getSnapshot().removed) return false;
      const list = ctx.sessions.list.getSnapshot();
      if (list.phase === "ready" && list.byId[id] === undefined && binding === undefined) {
        return false;
      }
      return true;
    },
    isSessionLocked: (sessionId) => {
      if (roomIdFromGroupVoiceKey(sessionId) !== undefined) return false;
      const id = sessionId as SessionId;
      if (ctx.get("conversation")?.blocks.storeFor(id).getSnapshot() !== undefined) return true;
      const binding = ctx.sessions.binding(id);
      const snap = binding?.session.getSnapshot();
      if (snap === undefined || snap.removed) return true;
      return (
        snap.subagent?.address.mode === "continuable" && snap.subagent.parentAvailable !== true
      );
    },
    subscribeSessions: (listener) => {
      const offSessions = ctx.sessions.list.subscribe(listener);
      const offWorkspaces = ctx.workspaces.list.subscribe(listener);
      return () => {
        offSessions();
        offWorkspaces();
      };
    },
  });
  const tray = new VoiceTray();
  void refreshCachedVoiceStatus();
  ctx.effect(() => retainVoiceStatusWatchers(), "ui-codexhost: watch voice status");
  ctx.effect(
    () =>
      ctx.on("connection/reset", () => {
        void refreshCachedVoiceStatus({ force: true });
      }),
    "ui-codexhost: refresh voice status on reconnect",
  );
  ctx.effect(() => () => voice.dispose(), "ui-codexhost: release microphone");
  const activeVoiceSessionId = (): string | undefined => {
    if (ctx.layout.panelInfo.getSnapshot().activePanelId === GROUP_CHAT_PANEL_ID) {
      const snap = activeGroupStore?.store.getSnapshot();
      const activeRoomId = snap?.activeRoomId ?? snap?.rooms[0]?.roomId;
      if (!activeRoomId) return undefined;
      const key = groupVoiceKey(activeRoomId);
      const resolved = voice.resolveActiveSessionId(key);
      return resolved === key ? key : undefined;
    }
    const focused =
      document.activeElement instanceof Element
        ? document.activeElement.closest<HTMLElement>("[data-conversation-session]")?.dataset
            .conversationSession
        : undefined;
    if (focused) return voice.resolveActiveSessionId(focused);
    const mainSessionId = Object.values(ctx.sessions.list.getSnapshot().byId).find(
      (item) => (item.retainedBy.mainView ?? 0) > 0,
    )?.id;
    return voice.resolveActiveSessionId(mainSessionId);
  };
  // Mod+Shift+Space starts or finishes; Escape cancels while recording or transcribing.
  ctx.effect(() => {
    const onKey = (event: KeyboardEvent) => {
      const sessionId = activeVoiceSessionId();
      if (!sessionId) return;
      const { phase } = voice.getSnapshot(sessionId);
      if (event.key === "Escape" && (phase === "recording" || phase === "transcribing")) {
        event.preventDefault();
        voice.cancel(sessionId);
      } else if (
        event.code === "Space" &&
        event.shiftKey &&
        (event.metaKey || event.ctrlKey) &&
        !event.altKey
      ) {
        event.preventDefault();
        voice.toggle(sessionId);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, "ui-codexhost: voice shortcuts");
  let pendingOpenRoom: (() => void) | undefined;
  const openGroupRoom = (roomId: string, onSuperseded?: () => void): void => {
    if (activeGroupStore === undefined) {
      const open = () => {
        navigation?.removeEventListener("abort", cancel);
        openGroupRoom(roomId, onSuperseded);
      };
      const cancel = () => {
        if (pendingOpenRoom !== open) return;
        pendingOpenRoom = undefined;
        onSuperseded?.();
      };
      const navigation = onSuperseded && ctx.layout.beginNavigation();
      navigation?.addEventListener("abort", cancel, { once: true });
      pendingOpenRoom = open;
      return;
    }
    pendingOpenRoom = undefined;
    const snap = activeGroupStore.store.getSnapshot();
    if (snap.listStatus === "idle") {
      void activeGroupStore.loadRooms().catch(() => undefined);
    } else if (!snap.rooms.some((room) => room.roomId === roomId)) {
      void activeGroupStore.refreshRooms().catch(() => undefined);
    }
    activeGroupStore.openRoom(roomId);
    // openRoom selects the group panel, which ends the previous navigation.
    // A later selection should cancel retries while the room list is loading.
    if (onSuperseded) {
      ctx.layout.beginNavigation().addEventListener("abort", onSuperseded, { once: true });
    }
  };
  ctx.provide("chatHandoff", {
    handoff: handoffApi.handoff,
    history: handoffApi.history,
    groupMemberships: (sessionId) =>
      activeGroupStore
        ? activeGroupStore.getGroupBindingsState(sessionId)
        : { status: "ready", bindings: [] },
    loadGroupMemberships: async (sessionId) => {
      if (!activeGroupStore) return [];
      await activeGroupStore.refreshRooms();
      return activeGroupStore.findMembersByThreadId(sessionId);
    },
    loadRoles: async () => (await ctx.get("modelDirectories")?.roles.load()) ?? [],
    onHandoffCompleted: (sourceSessionId, result) => {
      activeGroupStore?.handleThreadHandoff(
        sourceSessionId,
        result.sessionId,
        result.reboundGroups,
        result.handoff.targetHarnessId,
      );
      if (result.groupRebindFailures && result.groupRebindFailures.length > 0) {
        const detail = result.groupRebindFailures.map((failure) => failure.message).join("; ");
        const activeLocale = ctx.locale.getLocale().active;
        const noticeText = activeLocale.startsWith("zh")
          ? `新会话已创建，但部分群聊席位未能自动切换：${detail}`
          : `New session created, but some Group Chat seats could not be updated automatically: ${detail}`;
        activeGroupStore?.showNotice(noticeText);
      }
    },
  });
  const gitStore = new LazyGitWorkbenchStore();
  ctx.effect(() => () => gitStore.dispose(), "ui-codexhost: git workbench store");
  const relatedStore = new RelatedThreadsStore();
  ctx.effect(
    () =>
      ctx.locale.register(RELATED_THREADS_LOCALE_NS, {
        zh: relatedThreadsZh,
        en: relatedThreadsEn,
      }),
    "ui-codexhost: related-threads early dictionaries",
  );
  const relatedLifetime = new AbortController();
  ctx.effect(
    () => () => {
      relatedLifetime.abort();
      relatedStore.dispose();
    },
    "ui-codexhost: related-threads store",
  );
  ctx.effect(
    () =>
      ctx.on("connection/reset", () => {
        relatedStore.handleReconnect();
      }),
    "ui-codexhost: refresh related-threads on reconnect",
  );
  ctx.effect(
    () =>
      ctx.remote.$on(RELATED_THREADS_CHANGED_EVENT, (raw) => {
        const record =
          typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : undefined;
        const payload: RelatedThreadsChangedEvent | undefined =
          record === undefined
            ? undefined
            : {
                ...(typeof record.parentId === "string" && record.parentId.length > 0
                  ? { parentId: record.parentId }
                  : {}),
                ...(record.kind === "subagent" || record.kind === "sidechat"
                  ? { kind: record.kind }
                  : {}),
                ...(typeof record.childId === "string" && record.childId.length > 0
                  ? { childId: record.childId }
                  : {}),
              };
        relatedStore.handleServerChanged(payload);
      }),
    "ui-codexhost: refresh related-threads on host changes",
  );
  const watchSetsStore = new WatchSetsStore();
  ctx.effect(
    () =>
      ctx.locale.register(WATCH_SETS_LOCALE_NS, {
        zh: watchSetsZh,
        en: watchSetsEn,
      }),
    "ui-codexhost: watch-sets dictionaries",
  );
  ctx.effect(() => () => watchSetsStore.dispose(), "ui-codexhost: watch-sets store");
  ctx.effect(
    () =>
      ctx.remote.$on(WATCH_SETS_CHANGED_EVENT, (raw: unknown) => {
        const payload = parseWatchSetsChangedEvent(raw);
        if (payload !== undefined) watchSetsStore.handleServerChanged(payload);
      }),
    "ui-codexhost: refresh watch-sets on host changes",
  );
  ctx.effect(
    () =>
      bindWatchSetsReconnect(watchSetsStore, {
        connection: ctx.get("connection") as ConnectionHandle | undefined,
        onConnectionReset: (listener) => ctx.on("connection/reset", listener),
      }),
    "ui-codexhost: refresh watch-sets on reconnect",
  );
  ctx.effect(() => {
    if (typeof document === "undefined") return () => {};
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        watchSetsStore.handleVisibilityChange(true);
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, "ui-codexhost: refresh watch-sets on visibility change");
  type AndroidReceipt = "received" | "opened" | "cancelled" | "retry";
  let relatedController: RelatedThreadsController | undefined;
  let pendingRelatedAside: ((controller: RelatedThreadsController) => void) | undefined;
  const showRelatedUnavailable = (offline = false): void => {
    if (relatedController !== undefined) {
      relatedController.showUnavailableNotice(offline);
      return;
    }
    const relatedT = ctx.locale.bind(RELATED_THREADS_LOCALE_NS);
    relatedStore.showNotice(
      offline ? relatedT("deeplink.offline") : relatedT("deeplink.unavailable"),
    );
  };
  const openRelated = async (
    target: RelatedThreadTarget,
    navigation: AbortSignal,
  ): Promise<boolean> => {
    ctx.uiWorkspace.openSession(target.parentId as SessionId, navigation);
    if (navigation.aborted) return false;
    let controller = relatedController;
    if (!controller) {
      const waiting = Promise.withResolvers<RelatedThreadsController | undefined>();
      const cancel = () => waiting.resolve(undefined);
      const timer = window.setTimeout(cancel, 10_000);
      pendingRelatedAside = waiting.resolve;
      navigation.addEventListener("abort", cancel, { once: true });
      controller = await waiting.promise;
      if (pendingRelatedAside === waiting.resolve) pendingRelatedAside = undefined;
      window.clearTimeout(timer);
      navigation.removeEventListener("abort", cancel);
    }
    if (!controller || navigation.aborted) return false;
    return controller.openWhenParentReady(target, navigation);
  };
  const navigateRelated = (
    input: string | RelatedThreadTarget,
    navigation = ctx.layout.beginNavigation(),
    onUnavailable?: (offline?: { message: string }) => void,
    receipt?: (result: AndroidReceipt) => void,
    retryOffline = true,
  ): void => {
    const signal = AbortSignal.any([navigation, relatedLifetime.signal]);
    let retrying = false;
    let openedOffline = false;
    void navigateRelatedLink(input, signal, {
      openSession: (id) => ctx.uiWorkspace.openSession(id as SessionId, signal),
      openRelated,
      showUnavailable: (offline) => {
        if (offline && typeof input === "string") {
          const id = input as SessionId;
          const catalog = ctx.sessions.list.getSnapshot();
          const loaded = ctx.sessions.binding(id)?.session.getSnapshot();
          // Only a previously opened ordinary catalog entry can be used offline. Retained
          // subagent fallbacks also exist in byId, and explicit links always need verification.
          if (
            loaded?.openState === "open" &&
            !loaded.removed &&
            loaded.subagent === null &&
            catalog.ids.includes(id) &&
            catalog.byId[id]?.origin !== "subagent"
          ) {
            ctx.uiWorkspace.openSession(id, signal);
            openedOffline = true;
            return;
          }
        }
        if (offline && retryOffline && receipt && typeof input === "string") {
          // Keep one retry with the original navigation. A newer selection wins.
          const state = (ctx.get("connection") as ConnectionHandle).state;
          retrying = true;
          const finish = () => {
            unsubscribe();
            window.clearTimeout(timer);
            signal.removeEventListener("abort", finish);
            if (relatedLifetime.signal.aborted) return;
            if (signal.aborted) receipt("cancelled");
            else navigateRelated(input, navigation, undefined, receipt, false);
          };
          const retry = () => {
            if (state.getSnapshot() === "connected") finish();
          };
          const timer = window.setTimeout(finish, 1500);
          const unsubscribe = state.subscribe(retry);
          signal.addEventListener("abort", finish, { once: true });
          return;
        }
        onUnavailable?.(
          offline
            ? { message: ctx.locale.bind(RELATED_THREADS_LOCALE_NS)("deeplink.offline") }
            : undefined,
        );
        showRelatedUnavailable(offline);
      },
    }).then(
      (result) => {
        if (retrying || !receipt || relatedLifetime.signal.aborted) return;
        if (signal.aborted || result === "cancelled" || result === "unavailable")
          receipt("cancelled");
        else if (result === "related") receipt("opened");
        else if (result === "retry" && !openedOffline) receipt("retry");
        else receipt("received");
      },
      (error: unknown) => {
        if (!receipt) throw error;
        // The sidebar or workspace can disappear between the probe and opening it.
        receipt(signal.aborted ? "cancelled" : "retry");
      },
    );
  };
  ctx.inject(["conversation", "uiSession"], registerThreadReferenceAction);
  ctx.inject(["conversation", "uiSession", "layout"], registerSplitPaneSidebarAction);
  const summaryController = createSessionSummaryIslandController();
  registerCopyConversationMarkdownAction(ctx);
  registerOpenInNewWindowSidebarAction(ctx);
  registerDetachThreadParentAction(ctx);
  registerPreviewFloatingChat(ctx);
  ctx.inject(["sidebarRight", "sidebarRightTabs"], (scope) => {
    registerGitSidebar(scope, gitStore);
    relatedController = registerRelatedThreads(scope, relatedStore);
    pendingRelatedAside?.(relatedController);
    if (typeof scope.uiWorkspace.setRelatedThreadRedirect === "function") {
      scope.effect(
        () =>
          scope.uiWorkspace.setRelatedThreadRedirect?.((outcome, navigation, onUnavailable) => {
            if (outcome.kind === "unavailable") {
              showRelatedUnavailable(false);
              return;
            }
            navigateRelated(outcome, navigation, onUnavailable);
          }) ?? (() => {}),
        "ui-codexhost: hidden related-thread navigation redirect",
      );
    }
  });
  ctx.inject(["sidebarRight", "sidebarRightTabs", "uiSession"], (scope) => {
    const openGitChanges = (sessionId: SessionId): void => {
      const sidebar = scope.sidebarRight;
      const existingTabs = sidebar.tabsIn?.(sessionId) ?? [];
      const soleGuideTab =
        existingTabs.length === 1 && existingTabs[0]?.kind === "guide"
          ? existingTabs[0]
          : undefined;
      sidebar.openTabIn(sessionId, GIT_TAB_KIND, {
        params: { section: "changes" },
        ...(soleGuideTab !== undefined ? { replaceTab: soleGuideTab.id } : {}),
      });
    };
    const openRelatedList = (sessionId: SessionId): void => {
      relatedController?.openList(sessionId);
    };
    const openSideChat = (sessionId: SessionId): void => {
      relatedController?.openSideChat(sessionId);
    };
    const summaryInject: SessionSummaryIslandInjected = {
      gitStore,
      relatedStore,
      controller: summaryController,
      rightSidebarExpanded: scope.sidebarRight.expanded,
      openGitChanges,
      openRelatedList,
      openSideChat,
      openSession: (targetSessionId) => {
        scope.uiWorkspace.openSession(targetSessionId);
      },
    };
    registerWorktreeSlots(scope, ctx.sessions.list, openGitChanges);
    scope.slots.inject("conversation.session.header.utilities", () =>
      scope.slots.register(
        {
          name: "conversation.session.header.utilities",
          id: "codexhost.summary-island-toggle",
          order: 90,
          locale: NS,
          inject: (): SessionSummaryIslandInjected => summaryInject,
        },
        SessionSummaryIslandToggle,
      ),
    );
    scope.slots.inject("conversation.overlay", () =>
      scope.slots.register(
        {
          name: "conversation.overlay",
          id: "codexhost.summary-island",
          locale: NS,
          inject: (): SessionSummaryIslandInjected => summaryInject,
        },
        SessionFloatingSummaryIsland,
      ),
    );
  });
  ctx.inject(["conversation"], (scope) => {
    const screenshot = new DesktopScreenshot(
      desktopScreenshotApi.capture,
      desktopScreenshotApi.listDisplays,
    );
    const conversation = scope.conversation as ConversationController;
    const drafts: DesktopScreenshotFace["drafts"] = {
      create: (sessionId, file) => conversation.createDrafts(sessionId as SessionId, [file]),
      release: (created) =>
        conversation.releaseDraftAttachments(created as readonly ComposerAttachment[]),
    };
    scope.effect(() => () => screenshot.close(), "ui-codexhost: release desktop screenshot");
    const registerSource: VoiceButtonFace["registerSource"] = (source) =>
      scope.inputTriggers.registerSource(source);
    const screenshotButton: DesktopScreenshotButtonFace = {
      screenshot,
      drafts,
      registerSource,
    };
    scope.slots.inject("conversation.input.right", () =>
      scope.slots.register(
        {
          name: "conversation.input.right",
          id: "codexhost.desktop-screenshot",
          locale: NS,
          inject: (): DesktopScreenshotButtonFace => screenshotButton,
        },
        DesktopScreenshotButton,
      ),
    );
    scope.slots.inject("conversation.input.notice", () =>
      scope.slots.register(
        {
          name: "conversation.input.notice",
          id: "codexhost.desktop-screenshot",
          locale: NS,
          inject: (): DesktopScreenshotFace => ({ screenshot, drafts }),
        },
        LazyDesktopScreenshotPreview,
      ),
    );
    scope.slots.inject("conversation.input.right", () =>
      scope.slots.register(
        {
          name: "conversation.input.right",
          id: "codexhost.voice",
          locale: NS,
          inject: (): VoiceButtonFace => ({
            voice,
            blocks: scope.conversation.blocks,
            tray,
            registerSource,
          }),
        },
        LazyVoiceInputButton,
      ),
    );
    scope.slots.inject("conversation.input.activity", () =>
      scope.slots.register(
        {
          name: "conversation.input.activity",
          locale: NS,
          inject: (): VoiceActivityFace => ({ voice, tray }),
        },
        LazyVoiceActivity,
      ),
    );
    scope.slots.inject("conversation.input.notice", () =>
      scope.slots.register(
        {
          name: "conversation.input.notice",
          id: "codexhost.voice",
          locale: NS,
          inject: (): VoiceFace => ({ voice }),
        },
        LazyVoiceNotice,
      ),
    );
  });
  ctx.inject(["connection", "modelDirectories", "commandUi"], (scope) => {
    registerRoleMentionDiscovery(scope);
    registerHarnessDiscovery(scope);
    registerSkillLibrary(scope);
  });
  ctx.inject(["modelDirectories"], (scope) => {
    const { roles, harnessCatalog } = scope.modelDirectories;
    void roles.load().catch(() => {
      /* surfaced on the Roles page / Harness picker */
    });
    const startChatWithRole = async (role: AgentRole): Promise<void> => {
      // Verify the Role's Harness has an available model before creating a blank draft.
      await scope.modelDirectories.resolveRoleSelection(role);
      const workspaces = scope.workspaces.list.getSnapshot();
      const sessions = scope.sessions.list.getSnapshot();
      let workspaceId: WorkspaceId | undefined;
      if (!workspaces.canStartProjectless) {
        const localWorkspaces = workspaces.items.filter(
          (item) => !String(item.workspaceId).startsWith("web-remote:"),
        );
        const activeSessionId = Object.values(sessions.byId).find(
          (item) => (item.retainedBy.mainView ?? 0) > 0,
        )?.id;
        workspaceId =
          (activeSessionId === undefined
            ? undefined
            : localWorkspaces.find((item) => item.sessionIds.includes(activeSessionId))
                ?.workspaceId) ?? localWorkspaces[0]?.workspaceId;
      }
      const sessionId = await scope.sessions.create(
        workspaceId === undefined ? undefined : { workspaceId },
      );
      await scope.modelDirectories.startWithRole(sessionId, role);
      scope.uiWorkspace.openSession(sessionId);
    };
    scope.slots.inject("main", () =>
      scope.slots.register(
        {
          name: "main",
          key: ROLES_PANEL_ID,
          locale: ROLES_NS,
          inject: (): RolesPageFace => ({
            rolesStore: roles.store,
            loadRoles: () => roles.load(),
            refreshRoles: () => roles.refresh(),
            loadRoleCatalog: (refresh) => roles.loadCatalog(refresh),
            likeRoleCatalog: (slug) => roles.likeCatalogRole(slug),
            saveRole: (input) => roles.save(input),
            deleteRole: (slug) => roles.remove(slug),
            harnessCatalog,
            locale: {
              get: () => ctx.locale.getLocale().active,
              subscribe: (listener) => ctx.locale.subscribe(listener),
            },
            startChatWithRole,
            onClose: () => ctx.layout.selectPanel(null),
          }),
        },
        LazyRolesPage,
      ),
    );
    scope.slots.inject("sidebar.primary.action", () =>
      scope.slots.register(
        {
          name: "sidebar.primary.action",
          id: ROLES_PANEL_ID,
          order: 30,
          label: () => ctx.locale.bind(ROLES_NS)("panel"),
          locale: ROLES_NS,
          inject: (): RolesActionFace => ({
            openRoles: () => ctx.layout.selectPanel(ROLES_PANEL_ID),
            closeRoles: () => ctx.layout.selectPanel(null),
          }),
        },
        RolesAction,
      ),
    );
  });
  ctx.inject(["uiSession", "modelDirectories"], (scope) => {
    const { roles, harnessCatalog } = scope.modelDirectories;
    const groupStore = new GroupStoreCore({
      selectGroupPanel: () => {
        scope.layout.selectPanel(GROUP_CHAT_PANEL_ID);
      },
      closeGroupPanelIfActive: () => {
        scope.layout.selectPanel(null);
      },
      openNativeThread: (threadId) => {
        scope.uiWorkspace.openSession(threadId as SessionId);
      },
      isGroupPanelActive: () =>
        scope.layout.panelInfo.getSnapshot().activePanelId === GROUP_CHAT_PANEL_ID,
      markMemberSessionsRead: (threadIds) => {
        scope.uiSession.markCompletionsRead(threadIds as readonly SessionId[]);
      },
      onShowInSidebarChange: (visible) => {
        void callCodexHostPreference("patch", {
          operation: { kind: "groupChatsSidebar", visible },
        }).catch(() => undefined);
      },
    });
    activeGroupStore = groupStore;
    // Back/Forward revisit Group Chat rooms; the key is the room the page shows.
    const shownRoomId = (): string | null => {
      const snap = groupStore.store.getSnapshot();
      return snap.activeRoomId ?? snap.rooms[0]?.roomId ?? null;
    };
    // Only opening a room is navigation. A shown room that changes while the
    // opened room stays the same (the room list loading or reordering) replaces
    // the history entry.
    let seenActiveRoomId = groupStore.store.getSnapshot().activeRoomId;
    let roomListReconciling = false;
    // Host of each room seen, so a room missing only because its Host failed
    // to list stays revisitable instead of being treated as deleted.
    const roomHosts = new Map<string, string>();
    const noteRoomHosts = (): void => {
      for (const room of groupStore.store.getSnapshot().rooms)
        roomHosts.set(room.roomId, room.remote?.hostId ?? "local");
    };
    noteRoomHosts();
    scope.effect(
      () =>
        scope.uiWorkspace.registerPanelSubView?.(GROUP_CHAT_PANEL_ID, {
          getKey: shownRoomId,
          subscribe: (listener) =>
            groupStore.store.subscribe(() => {
              noteRoomHosts();
              const { activeRoomId } = groupStore.store.getSnapshot();
              roomListReconciling = activeRoomId === seenActiveRoomId || seenActiveRoomId === null;
              seenActiveRoomId = activeRoomId;
              try {
                listener();
              } finally {
                roomListReconciling = false;
              }
            }),
          isReconciling: () => roomListReconciling,
          restore: (roomId) => {
            if (roomId !== null && roomId !== shownRoomId()) groupStore.openRoom(roomId);
          },
          isValid: (roomId) => {
            const snap = groupStore.store.getSnapshot();
            if (snap.listStatus !== "ready" || snap.rooms.some((room) => room.roomId === roomId))
              return true;
            // Absent from a partial list is unverified, not deleted.
            const hostId = roomHosts.get(roomId);
            return hostId === undefined
              ? snap.failedHostIds.length > 0
              : snap.failedHostIds.includes(hostId);
          },
        }) ?? (() => {}),
      "ui-codexhost: group room history",
    );
    scope.effect(
      () =>
        groupStore.store.subscribe(() => {
          voice.pruneSessions();
        }),
      "ui-codexhost: prune voice entries for removed group rooms",
    );
    scope.effect(
      () => () => {
        groupStore.dispose();
        if (activeGroupStore === groupStore) activeGroupStore = undefined;
      },
      "ui-codexhost: bind active group store for handoff",
    );
    const recovery = startGroupListRecovery({
      groupStore,
      fetchPreferences: () =>
        callCodexHostPreference<{ showGroupChatsInSidebar?: unknown }>("get", {}),
    });
    scope.effect(() => () => recovery.dispose(), "ui-codexhost: group list recovery");
    scope.effect(
      () =>
        scope.layout.panelInfo.subscribe(() => {
          groupStore.handleGroupPanelActive(
            scope.layout.panelInfo.getSnapshot().activePanelId === GROUP_CHAT_PANEL_ID,
          );
        }),
      "ui-codexhost: sync group read cursor on panel switch",
    );
    scope.effect(
      () =>
        scope.uiSession.sessionStatus.subscribe(() => {
          groupStore.reconcileSessionStatuses(scope.uiSession.sessionStatus.getSnapshot());
        }),
      "ui-codexhost: suppress group-triggered member completion unread",
    );
    scope.effect(
      () =>
        scope.remote.$on(GROUPS_CHANGED_EVENT, (payload) => {
          const roomId = typeof payload === "string" ? payload : payload?.roomId;
          groupStore.handleGroupsChanged(roomId);
        }),
      "ui-codexhost: groups changed event",
    );
    scope.effect(
      () =>
        scope.remote.$on("codexhost/preferences-changed", () => {
          recovery.syncPreferences();
        }),
      "ui-codexhost: sync group sidebar visibility preference",
    );
    scope.effect(
      () =>
        scope.on("connection/reset", () => {
          recovery.syncPreferences();
          groupStore.handleReconnect();
        }),
      "ui-codexhost: refresh groups on reconnect",
    );
    groupStore.reconcileSessionList(scope.sessions.list.getSnapshot());
    scope.effect(
      () =>
        scope.uiWorkspace.setGroupSidebarSource(
          groupStore.sidebarRooms,
          groupStore.sidebarStatus,
          (roomId, threadId) => {
            groupStore.jumpToMemberThread(roomId, threadId);
          },
          (roomIds) => {
            groupStore.markGroupRoomsRead(roomIds);
          },
        ),
      "ui-codexhost: bind group sidebar source",
    );
    const mainSessionId = (list: ReturnType<typeof scope.sessions.list.getSnapshot>) =>
      Object.values(list.byId).find((item) => (item.retainedBy.mainView ?? 0) > 0)?.id;
    scope.effect(
      () =>
        scope.sessions.list.subscribe(() => {
          const list = scope.sessions.list.getSnapshot();
          groupStore.reconcileSessionList(list);
          groupStore.reconcileActiveSession(mainSessionId(list));
        }),
      "ui-codexhost: reconcile group return banner and hidden subsessions",
    );
    const sidebarFace: GroupSidebarRowFace = {
      groupStore,
      sessionsList: scope.sessions.list,
      sessionStatus: scope.uiSession.sessionStatus,
      groupPanelId: GROUP_CHAT_PANEL_ID,
    };
    scope.slots.inject("settings.general.item", () =>
      scope.slots.register(
        {
          name: "settings.general.item",
          id: "codexhost.group-chats-visibility",
          order: 26,
          locale: GROUPS_NS,
          inject: (): GroupChatsVisibilityFace => ({ groupStore }),
        },
        LazyGroupChatsVisibilityRow,
      ),
    );
    scope.slots.inject("sidebar.session.row.titlePrefix", () =>
      scope.slots.register(
        {
          name: "sidebar.session.row.titlePrefix",
          id: "codexhost.groupPrefix",
          order: 10,
          inject: () => ({ groupStore }),
        },
        SessionGroupPrefix,
      ),
    );
    scope.slots.inject("sidebar.workspaces.groups.section", () =>
      scope.slots.register(
        {
          name: "sidebar.workspaces.groups.section",
          locale: GROUPS_NS,
          inject: (): GroupSidebarRowFace => sidebarFace,
        },
        GroupSidebarSection,
      ),
    );
    scope.slots.inject("sidebar.workspaces.groups.row", () =>
      scope.slots.register(
        {
          name: "sidebar.workspaces.groups.row",
          locale: GROUPS_NS,
          inject: (): GroupSidebarRowFace => sidebarFace,
        },
        GroupSidebarRowSlot,
      ),
    );
    const searchLocalSessions = async (
      query: string,
      signal: AbortSignal,
      hostId?: string,
    ): Promise<readonly { readonly sessionId: SessionId; readonly snippet: string }[]> => {
      if (!hasCustomGroupRpcTransport()) {
        return groupsApi.searchSessions(query, signal, hostId);
      }
      const result = await scope.sessions.search(query, signal);
      return result.ok ? result.value.items : [];
    };
    const loadSessionSummary = (sessionId: SessionId): Promise<void> =>
      scope.sessions.loadSummary(sessionId);
    const loadMoreSessions = (): Promise<void> => scope.sessions.loadMore();
    const sidebarSessionByRoom = new Map<string, SessionId>();
    const pendingSummaryLoads = new Map<SessionId, Promise<void>>();
    const failedAutoSummaryLoads = new Set<SessionId>();
    const groupSidebarSession = createSnapshotStore<SessionId | undefined>(undefined);
    const workspaceSidebarExpanded = createSnapshotStore<boolean>(false);
    const sharedMemorySidebarActive = createSnapshotStore<boolean>(false);
    const getActiveGroupRoom = () => {
      const snap = groupStore.store.getSnapshot();
      const activeId = snap.activeRoomId ?? snap.rooms[0]?.roomId ?? null;
      return activeId === null ? undefined : snap.rooms.find((r) => r.roomId === activeId);
    };
    scope.effect(() => {
      const bridge = getAndroidNotificationPort();
      if (!bridge) return () => {};
      let last: string | undefined;
      const sync = () => {
        let target = "";
        if (document.visibilityState === "visible" && document.hasFocus()) {
          const room = getActiveGroupRoom();
          if (room && groupStore.isViewingRoom(room.roomId)) {
            target = `room:${room.roomId}`;
          } else if (
            !isMainViewCoveredByPanel(scope.layout.panelInfo.getSnapshot().activePanelId)
          ) {
            const session = mainSessionId(scope.sessions.list.getSnapshot());
            if (session) target = `session:${session}`;
          }
        }
        if (target === last) return;
        bridge.postMessage(target);
        last = target;
      };
      const offSessions = scope.sessions.list.subscribe(sync);
      const offPanel = scope.layout.panelInfo.subscribe(sync);
      const offGroups = groupStore.store.subscribe(sync);
      window.addEventListener("focus", sync);
      window.addEventListener("blur", sync);
      document.addEventListener("visibilitychange", sync);
      sync();
      return () => {
        offSessions();
        offPanel();
        offGroups();
        window.removeEventListener("focus", sync);
        window.removeEventListener("blur", sync);
        document.removeEventListener("visibilitychange", sync);
        bridge.postMessage("");
      };
    }, "ui-codexhost: Android notification visibility");
    const getSessionCwd = (sessionId: SessionId) =>
      scope.sessions.list.getSnapshot().byId[sessionId]?.cwd;
    const isSessionKnown = (sessionId: SessionId): boolean =>
      scope.sessions.list.getSnapshot().byId[sessionId] !== undefined ||
      scope.sessions.syncSummary?.(sessionId) === true;
    const ensureSessionSummary = async (sessionId: SessionId): Promise<void> => {
      if (isSessionKnown(sessionId)) {
        failedAutoSummaryLoads.delete(sessionId);
        return;
      }
      let pending = pendingSummaryLoads.get(sessionId);
      if (pending === undefined) {
        pending = scope.sessions.loadSummary(sessionId).finally(() => {
          if (pendingSummaryLoads.get(sessionId) === pending) {
            pendingSummaryLoads.delete(sessionId);
          }
        });
        pendingSummaryLoads.set(sessionId, pending);
      }
      await pending;
      if (isSessionKnown(sessionId)) {
        failedAutoSummaryLoads.delete(sessionId);
      }
    };
    const syncGroupSidebarSession = (): void => {
      const room = getActiveGroupRoom();
      const preferred = room === undefined ? undefined : sidebarSessionByRoom.get(room.roomId);
      const candidate = resolveGroupWorkspaceSessionId(room, getSessionCwd, preferred);
      if (room !== undefined && preferred !== undefined && candidate !== preferred) {
        sidebarSessionByRoom.delete(room.roomId);
      }
      let next: SessionId | undefined;
      if (candidate !== undefined) {
        if (isSessionKnown(candidate)) {
          failedAutoSummaryLoads.delete(candidate);
          next = candidate;
        } else if (
          scope.layout.panelInfo.getSnapshot().activePanelId === GROUP_CHAT_PANEL_ID &&
          !failedAutoSummaryLoads.has(candidate) &&
          !pendingSummaryLoads.has(candidate)
        ) {
          void ensureSessionSummary(candidate)
            .then(() => {
              if (!isSessionKnown(candidate)) {
                failedAutoSummaryLoads.add(candidate);
              }
              syncGroupSidebarSession();
            })
            .catch(() => {
              failedAutoSummaryLoads.add(candidate);
            });
        }
      }
      if (groupSidebarSession.getSnapshot() !== next) {
        groupSidebarSession.set(next);
      }
    };
    scope.effect(() => {
      const unsubGroups = groupStore.store.subscribe(syncGroupSidebarSession);
      const unsubSessions = scope.sessions.list.subscribe(syncGroupSidebarSession);
      const unsubPanel = scope.layout.panelInfo.subscribe(syncGroupSidebarSession);
      syncGroupSidebarSession();
      return () => {
        unsubGroups();
        unsubSessions();
        unsubPanel();
        sidebarSessionByRoom.clear();
        pendingSummaryLoads.clear();
        failedAutoSummaryLoads.clear();
        groupSidebarSession.set(undefined);
      };
    }, "ui-codexhost: sync group right sidebar backing session");
    scope.effect(
      () => scope.layout.registerPanelRightbarDefault(GROUP_CHAT_PANEL_ID, "min"),
      "ui-codexhost: default group right sidebar to minimum width",
    );
    scope.inject(["sidebarRight", "sidebarRightTabs"], (rightScope) => {
      registerGroupMemorySidebar(rightScope, groupStore, GROUPS_NS);
      rightScope.effect(
        () =>
          rightScope.sidebarRight.registerPanelSession(GROUP_CHAT_PANEL_ID, groupSidebarSession),
        "ui-codexhost: bind group chat right sidebar",
      );
      rightScope.effect(() => {
        const syncExpanded = (): void => {
          const isGroupPanel =
            scope.layout.panelInfo.getSnapshot().activePanelId === GROUP_CHAT_PANEL_ID;
          const expanded = rightScope.sidebarRight.expanded.getSnapshot();
          const next = isGroupPanel && expanded;
          if (workspaceSidebarExpanded.getSnapshot() !== next) {
            workspaceSidebarExpanded.set(next);
          }
          const nextMemoryActive =
            next && rightScope.sidebarRight.activeTab.getSnapshot()?.kind === GROUP_MEMORY_TAB_KIND;
          if (sharedMemorySidebarActive.getSnapshot() !== nextMemoryActive) {
            sharedMemorySidebarActive.set(nextMemoryActive);
          }
        };
        const unsubExpanded = rightScope.sidebarRight.expanded.subscribe(syncExpanded);
        const unsubActiveTab = rightScope.sidebarRight.activeTab.subscribe(syncExpanded);
        const unsubPanel = scope.layout.panelInfo.subscribe(syncExpanded);
        syncExpanded();
        return () => {
          unsubExpanded();
          unsubActiveTab();
          unsubPanel();
          workspaceSidebarExpanded.set(false);
          sharedMemorySidebarActive.set(false);
        };
      }, "ui-codexhost: mirror group right sidebar expansion");
    });

    const subscribeGroupNavigation = (listener: () => void): (() => void) => {
      const unsubPanel = scope.layout.panelInfo.subscribe(listener);
      const unsubGroup = groupStore.store.subscribe(listener);
      return () => {
        unsubPanel();
        unsubGroup();
      };
    };
    // A member Session supplies the workspace, never the destination of a group file quote.
    const groupText = scope.locale.bind(GROUPS_NS);
    scope.provide("previewPanelComposer", {
      subscribe: subscribeGroupNavigation,
      getSnapshot: () =>
        scope.layout.panelInfo.getSnapshot().activePanelId === GROUP_CHAT_PANEL_ID
          ? getActiveGroupRoom()?.roomId
          : null,
      add: (roomId, sessionId, draft) => {
        const room = getActiveGroupRoom();
        if (room?.roomId !== roomId || groupSidebarSession.getSnapshot() !== sessionId)
          return false;
        const added = groupStore.addFileAnnotation(roomId, draft);
        if (added) {
          groupStore.showNotice(groupText("selection.addedToGroup", { title: room.title }), {
            holdMs: 1800,
          });
        } else if (!draft.annotation) {
          groupStore.showNotice(groupText("selection.commentUnavailable"));
        }
        return added;
      },
    });
    const selectGroupSidebarSession = (roomId: string | undefined, sessionId: SessionId): void => {
      if (roomId !== undefined) sidebarSessionByRoom.set(roomId, sessionId);
      syncGroupSidebarSession();
    };
    const isGroupSidebarCancelled = (): boolean =>
      scope.layout.panelInfo.getSnapshot().activePanelId !== GROUP_CHAT_PANEL_ID;

    const openGroupFile: NonNullable<GroupChatPageFace["openFile"]> = async (path, options) => {
      const { openGroupWorkspaceFile } = await import("./groups/open-file.ts");
      return openGroupWorkspaceFile(
        {
          getActiveRoom: getActiveGroupRoom,
          getSessionCwd,
          ensureSessionSummary,
          selectGroupSidebarSession,
          getCurrentSidebarSessionId: (roomId) => sidebarSessionByRoom.get(roomId),
          jumpToMemberThread: (roomId, threadId) => {
            groupStore.jumpToMemberThread(roomId, threadId);
          },
          openNativeThread: (threadId) => {
            scope.uiWorkspace.openSession(threadId as SessionId);
          },
          workspaceFiles: scope.remote.workspaceFiles,
          openWorkspacePath: scope.remote.session.openWorkspacePath,
          getSidebarRight: () => scope.get("sidebarRight"),
          isNavigationCancelled: isGroupSidebarCancelled,
          subscribeNavigation: subscribeGroupNavigation,
        },
        path,
        options,
      );
    };
    const openGroupWorkspace: NonNullable<GroupChatPageFace["openWorkspaceSidebar"]> = async (
      mode,
    ) => {
      const { openGroupWorkspaceSidebar } = await import("./groups/open-file.ts");
      return openGroupWorkspaceSidebar(
        {
          getActiveRoom: getActiveGroupRoom,
          getSessionCwd,
          ensureSessionSummary,
          selectGroupSidebarSession,
          getCurrentSidebarSessionId: (roomId) => sidebarSessionByRoom.get(roomId),
          getSidebarRight: () => scope.get("sidebarRight"),
          isNavigationCancelled: isGroupSidebarCancelled,
          subscribeNavigation: subscribeGroupNavigation,
        },
        mode,
      );
    };
    const openGroupSharedMemory: NonNullable<GroupChatPageFace["openSharedMemory"]> = async (
      roomId,
    ) => {
      const { openGroupMemorySidebar } = await import("./groups/open-file.ts");
      return openGroupMemorySidebar(
        {
          getActiveRoom: getActiveGroupRoom,
          getSessionCwd,
          ensureSessionSummary,
          selectGroupSidebarSession,
          getCurrentSidebarSessionId: (id) => sidebarSessionByRoom.get(id),
          getSidebarRight: () => scope.get("sidebarRight"),
          isNavigationCancelled: isGroupSidebarCancelled,
          subscribeNavigation: subscribeGroupNavigation,
        },
        roomId,
      );
    };
    const openGroupWorkspaceGit: NonNullable<GroupChatPageFace["openWorkspaceGit"]> = async () => {
      const { openGroupGitSidebar } = await import("./groups/open-file.ts");
      await openGroupGitSidebar({
        getActiveRoom: getActiveGroupRoom,
        getSessionCwd,
        ensureSessionSummary,
        selectGroupSidebarSession,
        getCurrentSidebarSessionId: (id) => sidebarSessionByRoom.get(id),
        getSidebarRight: () => scope.get("sidebarRight"),
        isNavigationCancelled: isGroupSidebarCancelled,
        subscribeNavigation: subscribeGroupNavigation,
      });
    };

    const loadGroupModelCatalog = async () => {
      const response = await scope.remote.session.modelCatalog(undefined);
      if (!response.ok) throw new Error(response.error.message);
      return response.value;
    };
    const handoffGroupMember: NonNullable<GroupChatPageFace["handoffMember"]> = async ({
      roomId,
      member,
      targetHarnessId,
      targetModel,
      targetThinkingOptionId,
    }) => {
      const result = await handoffApi.handoff({
        sessionId: member.threadId,
        targetHarnessId,
        ...(targetModel === undefined ? {} : { targetModel }),
        ...(targetThinkingOptionId === undefined ? {} : { targetThinkingOptionId }),
        rebindGroupMembers: true,
        expectedGroupMember: {
          roomId,
          memberId: member.memberId,
        },
      });
      groupStore.handleThreadHandoff(
        member.threadId,
        result.sessionId,
        result.reboundGroups,
        result.handoff.targetHarnessId,
      );
      const targetId = result.sessionId as SessionId;
      if (scope.sessions.list.getSnapshot().byId[targetId] === undefined) {
        await scope.sessions.loadSummary(targetId).catch(() => undefined);
      }
      const rebound = Boolean(
        result.reboundGroups?.some(
          (entry) => entry.roomId === roomId && entry.memberId === member.memberId,
        ),
      );
      const matchingFailure =
        result.groupRebindFailures?.find(
          (failure) => failure.roomId === roomId && failure.memberId === member.memberId,
        ) ??
        result.groupRebindFailures?.find((failure) => failure.roomId === roomId) ??
        result.groupRebindFailures?.[0];
      if (rebound && result.groupRebindFailures && result.groupRebindFailures.length > 0) {
        const otherFailures = result.groupRebindFailures.filter(
          (failure) => !(failure.roomId === roomId && failure.memberId === member.memberId),
        );
        if (otherFailures.length > 0) {
          const detail = otherFailures
            .map((failure) =>
              failure.roomTitle ? `${failure.roomTitle}: ${failure.message}` : failure.message,
            )
            .join("; ");
          const activeLocale = ctx.locale.getLocale().active;
          const noticeText = activeLocale.startsWith("zh")
            ? `当前群席位已切换，但其他绑定该会话的群聊未能自动更新：${detail}`
            : `Updated this group seat, but other Group Chats bound to this session could not be updated automatically: ${detail}`;
          groupStore.showNotice(noticeText);
        }
      }
      return {
        targetSessionId: result.sessionId,
        rebound,
        ...(matchingFailure !== undefined ? { rebindError: matchingFailure.message } : {}),
      };
    };

    scope.slots.inject("main", () =>
      scope.slots.register(
        {
          name: "main",
          key: GROUP_CHAT_PANEL_ID,
          locale: GROUPS_NS,
          children: { "conversation.chat.preview": { kind: "single", scope: "session" } },
          inject: (): GroupChatPageFace => ({
            groupStore,
            sessions: scope.sessions,
            panelInfo: scope.layout.panelInfo,
            groupPanelId: GROUP_CHAT_PANEL_ID,
            sessionsList: scope.sessions.list,
            sessionStatus: scope.uiSession.sessionStatus,
            workspacesList: scope.workspaces.list,
            rolesStore: roles.store,
            loadRoles: () => roles.load(),
            harnessCatalog,
            searchSessions: searchLocalSessions,
            loadSessionSummary,
            loadMoreSessions,
            loadModelCatalog: loadGroupModelCatalog,
            handoffMember: handoffGroupMember,
            supportsMemberSidebarVisibility: true,
            openFile: openGroupFile,
            workspaceSidebarExpanded,
            openWorkspaceSidebar: openGroupWorkspace,
            openWorkspaceGit: openGroupWorkspaceGit,
            gitStore,
            sharedMemoryActive: sharedMemorySidebarActive,
            openSharedMemory: openGroupSharedMemory,
            voice,
            voiceT: t,
          }),
        },
        LazyGroupChatPage,
      ),
    );
    scope.slots.inject("conversation.header.notice", () =>
      scope.slots.register(
        {
          name: "conversation.header.notice",
          id: "codexhost.group-return",
          locale: GROUPS_NS,
          inject: (): ReturnToGroupBannerFace => ({
            groupStore,
            sessionsList: scope.sessions.list,
          }),
        },
        ReturnToGroupBanner,
      ),
    );
    scope.slots.inject("shell.overlay", () =>
      scope.slots.register(
        {
          name: "shell.overlay",
          id: "codexhost.group-overlays",
          locale: GROUPS_NS,
          inject: (): GroupOverlaysFace => ({
            groupStore,
            rolesStore: roles.store,
            loadRoles: () => roles.load(),
            harnessCatalog,
            workspacesList: scope.workspaces.list,
            sessionsList: scope.sessions.list,
            searchSessions: searchLocalSessions,
            loadSessionSummary,
            loadMoreSessions,
            archiveSession: (sessionId, options) =>
              scope.workspaces.archiveSession(sessionId, options),
          }),
        },
        LazyGroupOverlays,
      ),
    );
    pendingOpenRoom?.();
  });
  const hostIdOfSession = (sessionId: SessionId): string => {
    const row = ctx.sessions.list.getSnapshot().byId[sessionId];
    const fromRow =
      row?.projectionValues?.threadReference?.hostId ?? row?.projectionValues?.remoteHost?.hostId;
    if (fromRow) return fromRow;
    const raw = String(sessionId);
    if (raw.startsWith("web-remote:")) {
      try {
        const base64 = raw.slice("web-remote:".length).replaceAll("-", "+").replaceAll("_", "/");
        const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
        const bytes = Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
        const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
        if (Array.isArray(parsed) && typeof parsed[0] === "string" && parsed[0]) {
          return parsed[0];
        }
      } catch {
        // Malformed remote SessionId falls back to local.
      }
    }
    return "local";
  };
  const localTarget = (href: string) => {
    const threadId = localThreadId(href);
    if (threadId === undefined) return;
    const sessionId = threadId as SessionId;
    const row = ctx.sessions.list.getSnapshot().byId[sessionId];
    const reference = row === undefined ? undefined : threadReferenceOf(row);
    if (reference === undefined) return;
    return { sessionId, title: reference.title };
  };
  const makeChatLinkResolver = (defaultHostId: () => string) =>
    Object.assign(
      (href: string) => {
        const threadId = resolveThreadLinkSessionId(href, defaultHostId());
        if (threadId === undefined) return;
        const sessionId = threadId as SessionId;
        const destination = new URL(window.location.href);
        destination.searchParams.set("session", sessionId);
        return {
          href: destination.href,
          open: () => ctx.uiWorkspace.openSession(sessionId),
        };
      },
      {
        autoLinkPattern: THREAD_LINK_PATTERN,
        subscribe: (listener: () => void) => ctx.sessions.list.subscribe(listener),
      },
    );
  const defaultChatLinkResolver = makeChatLinkResolver(() => "local");
  ctx.provide("chatLinks", {
    saveAs: async (sessionId, filePath) => {
      const manager = downloads.peek() ?? (await downloads.load());
      manager?.start({ sessionId, filePath, saveAs: true });
    },
    describe: (href) => {
      const target = localTarget(href);
      if (target === undefined) return;
      return {
        title: target.title,
        icon: createElement(SessionHarnessIcon, {
          sessionId: target.sessionId,
          list: ctx.sessions.list,
        }),
      };
    },
    watchTarget: (sessionId, threadId, explicitHostId) => {
      const hostId = explicitHostId || hostIdOfSession(sessionId);
      const href = threadReferenceUri({ threadId, hostId, title: "" });
      const resolved = localThreadId(href);
      if (resolved === undefined) return;
      const targetSessionId = resolved as SessionId;
      const destination = new URL(window.location.href);
      destination.searchParams.set("session", targetSessionId);
      return {
        href,
        sessionUrl: destination.href,
        open: () => {
          ctx.uiWorkspace.openSession(targetSessionId);
        },
      };
    },
    resolve: defaultChatLinkResolver,
    resolveForSession: (sessionId) => makeChatLinkResolver(() => hostIdOfSession(sessionId)),
  });
  registerThreadReferenceDiscovery(ctx);
  registerDroppedFolders(ctx);
  const face = {
    openSession: (sessionId: string) => {
      ctx.uiWorkspace.openSession(sessionId as SessionId);
    },
  };
  ctx.slots.inject("main", () =>
    ctx.slots.register(
      {
        name: "main",
        key: PANEL_ID,
        locale: NS,
        inject: (): ImportPageFace => ({
          openSession: async (threadId, signal) => {
            const id = threadId as SessionId;
            if (ctx.sessions.list.getSnapshot().byId[id] === undefined)
              await ctx.sessions.loadSummary(id);
            signal.throwIfAborted();
            if (ctx.sessions.list.getSnapshot().byId[id] === undefined)
              throw new Error(t("catalogPending"));
            face.openSession(threadId);
          },
          onClose: () => ctx.layout.selectPanel(null),
        }),
      },
      LazyImportPage,
    ),
  );
  ctx.slots.inject("sidebar.panellist", () =>
    ctx.slots.register(
      {
        name: "sidebar.panellist",
        id: PANEL_ID,
        order: 10,
        label: () => t("panel"),
        locale: NS,
      },
      ImportIcon,
    ),
  );
  const { locale, colorScheme } = webExtensionAppearance(ctx);
  const plugins = createPluginsNavigation(document, () => ctx.layout.selectPanel(PLUGINS_PANEL_ID));
  ctx.effect(() => plugins.dispose, "ui-codexhost: plugin navigation snapshot");
  // Back/Forward revisit the plugin center and each extension page opened in it.
  ctx.effect(
    () =>
      ctx.uiWorkspace.registerPanelSubView?.(PLUGINS_PANEL_ID, {
        getKey: () => plugins.store.getSnapshot().selectedPage?.id ?? null,
        subscribe: (listener) => plugins.store.subscribe(listener),
        restore: (pageId) => {
          const page = plugins.store.getSnapshot().pages.find(({ id }) => id === pageId);
          plugins.selectPage(page ?? null);
        },
        // Pages list only enabled extensions that declare one.
        isValid: (pageId) => plugins.store.getSnapshot().pages.some(({ id }) => id === pageId),
        isReconciling: () => plugins.reconciling,
      }) ?? (() => {}),
    "ui-codexhost: plugin page history",
  );
  ctx.slots.inject("sidebar.primary.action", () =>
    ctx.slots.register(
      {
        name: "sidebar.primary.action",
        id: PLUGINS_PANEL_ID,
        order: 20,
        label: () => t("settings.extensions"),
        locale: NS,
        inject: (): PluginsActionFace => ({
          openPlugins: () => ctx.layout.selectPanel(PLUGINS_PANEL_ID),
          closePlugins: () => ctx.layout.selectPanel(null),
          navigation: plugins,
        }),
      },
      PluginsAction,
    ),
  );
  let openHostSettingsSection: ((id: string) => void) | undefined;
  ctx.inject(["settingsNavigation"], (scope) => {
    openHostSettingsSection = (id) => scope.settingsNavigation.openSection(id);
    scope.effect(() => () => {
      openHostSettingsSection = undefined;
    });
    scope.slots.inject("settings.launcher", () =>
      scope.slots.register(
        {
          name: "settings.launcher",
          locale: NS,
          inject: (): SettingsLauncherFace => ({
            connection: scope.get("connection") as ConnectionHandle,
            openSection: (id) => scope.settingsNavigation.openSection(id),
          }),
        },
        SettingsLauncher,
      ),
    );
    scope.slots.inject("shell.overlay", () =>
      scope.slots.register(
        {
          name: "shell.overlay",
          id: "codexhost.quota-floating-orb",
          locale: NS,
          inject: (): QuotaFloatingOrbFace => ({
            connection: scope.get("connection") as ConnectionHandle,
            openSection: (id) => scope.settingsNavigation.openSection(id),
            subscribeHarnessAccountsChanged: (listener) =>
              scope.remote.$on(HARNESS_ACCOUNTS_CHANGED_METHOD, listener),
          }),
        },
        LazyQuotaFloatingOrb,
      ),
    );
    scope.slots.inject("settings.general.item", () =>
      scope.slots.register(
        {
          name: "settings.general.item",
          id: "codexhost.ops-preferences",
          order: 28,
          locale: NS,
        },
        LazyOpsPreferencesRow,
      ),
    );
    scope.effect(
      () =>
        watchLocalRemoteAccessShortcut(() =>
          scope.slots.inject("sidebar.primary.action", () =>
            scope.slots.register(
              {
                name: "sidebar.primary.action",
                id: "codexhost-remote-access",
                order: 10,
                label: () => t("remoteAccess"),
                locale: NS,
                inject: (): RemoteAccessActionFace => ({
                  openSection: (id) => scope.settingsNavigation.openSection(id),
                }),
              },
              RemoteAccessAction,
            ),
          ),
        ),
      "ui-codexhost: local remote access shortcut",
    );
    scope.effect(
      () =>
        scope.settingsNavigation.registerSectionRedirect?.("codexhost-ui-extensions", () => {
          plugins.open();
        }) ?? (() => {}),
      "ui-codexhost: plugins section redirect",
    );
    scope.effect(() => {
      const onOpenRemotePeersSettings = (): void => {
        setConnectDevicesTab("peers");
        scope.settingsNavigation.openSection("codexhost-connect-devices");
      };
      window.addEventListener(OPEN_REMOTE_PEERS_SETTINGS_EVENT, onOpenRemotePeersSettings);
      return () => {
        window.removeEventListener(OPEN_REMOTE_PEERS_SETTINGS_EVENT, onOpenRemotePeersSettings);
      };
    }, "ui-codexhost: open remote peers settings event");
  });
  const remoteWorkspaceDialog = new RemoteWorkspaceDialogController();
  ctx.effect(() => {
    const onOpenAddRemoteWorkspace = (event: Event): void => {
      event.preventDefault();
      const detail = (event as CustomEvent<OpenAddRemoteWorkspaceDetail | undefined>).detail;
      remoteWorkspaceDialog.open({
        ...(detail?.hostId === undefined ? {} : { hostId: detail.hostId }),
        ...(detail?.preferRemote === undefined ? {} : { preferRemote: detail.preferRemote }),
        ...(detail?.sectionId === undefined ? {} : { sectionId: detail.sectionId }),
      });
    };
    window.addEventListener(OPEN_ADD_REMOTE_WORKSPACE_EVENT, onOpenAddRemoteWorkspace);
    return () => {
      window.removeEventListener(OPEN_ADD_REMOTE_WORKSPACE_EVENT, onOpenAddRemoteWorkspace);
    };
  }, "ui-codexhost: open remote workspace dialog event");
  ctx.slots.inject("shell.overlay", () =>
    ctx.slots.register(
      {
        name: "shell.overlay",
        id: "codexhost.remote-workspace-dialog",
        locale: NS,
        inject: (): RemoteWorkspaceDialogFace => ({
          controller: remoteWorkspaceDialog,
          workspaces: ctx.workspaces,
          ...(typeof ctx.uiWorkspace.listDirectory === "function"
            ? {
                listLocalDirectory: (path, signal) => ctx.uiWorkspace.listDirectory(path, signal),
              }
            : {}),
          ...(typeof ctx.uiWorkspace.createDirectory === "function"
            ? {
                createLocalDirectory: (path, name) => ctx.uiWorkspace.createDirectory(path, name),
              }
            : {}),
          startLocalSession: (workspaceId) => ctx.uiWorkspace.startSession(workspaceId),
        }),
      },
      LazyRemoteWorkspaceDialog,
    ),
  );
  const sshAuthController = new RemotePeerSshAuthController();
  ctx.effect(
    () =>
      ctx.remote.$on(REMOTE_PEERS_CHANGED_EVENT, () => {
        dispatchRemotePeersServerChanged();
      }),
    "ui-codexhost: remote peers server changed",
  );
  ctx.effect(
    () =>
      ctx.remote.$on(RELAY_MIGRATION_PROGRESS_EVENT, (payload) => {
        const parsed = parseRelayMigrationProgressPayload(payload);
        if (parsed !== null) dispatchRelayMigrationProgress(parsed);
      }),
    "ui-codexhost: relay v2 migration progress",
  );
  ctx.effect(
    () =>
      ctx.remote.$on(RELAY_V2_READY_EVENT, (payload) => {
        const parsed = parseRelayV2ReadyPayload(payload);
        if (parsed !== null) dispatchRelayV2Ready(parsed);
      }),
    "ui-codexhost: relay v2 ready notification",
  );
  ctx.effect(
    () =>
      ctx.remote.$on(REMOTE_PEER_SSH_AUTH_PROMPT_EVENT, (payload) => {
        const parsed = parseSshAuthPromptEvent(payload);
        if (parsed !== null) {
          sshAuthController.enqueue(parsed);
        }
      }),
    "ui-codexhost: remote peer ssh auth prompt",
  );
  ctx.effect(
    () =>
      ctx.on("connection/reset", () => {
        sshAuthController.clear();
      }),
    "ui-codexhost: clear stale ssh auth prompts on reconnect",
  );
  ctx.slots.inject("shell.overlay", () =>
    ctx.slots.register(
      {
        name: "shell.overlay",
        id: "codexhost.remote-peer-ssh-auth",
        locale: NS,
        inject: (): RemotePeerSshAuthModalFace => ({ controller: sshAuthController }),
      },
      LazyRemotePeerSshAuthModal,
    ),
  );
  ctx.slots.inject("conversation.input.left", () =>
    ctx.slots.register(
      {
        name: "conversation.input.left",
        id: "codexhost.remote-session-chip",
        order: 1,
        locale: NS,
        inject: (): RemoteSessionBannerFace => ({ workspaces: ctx.workspaces.list }),
      },
      RemoteSessionChip,
    ),
  );
  ctx.slots.inject("conversation.input.notice", () =>
    ctx.slots.register(
      {
        name: "conversation.input.notice",
        id: "codexhost.remote-session-banner",
        locale: NS,
        inject: (): RemoteSessionBannerFace => ({ workspaces: ctx.workspaces.list }),
      },
      RemoteSessionBanner,
    ),
  );
  ctx.slots.inject("settings.general.item", () =>
    ctx.slots.register(
      {
        name: "settings.general.item",
        id: "codexhost.notifications",
        order: 5,
        locale: NS,
      },
      LazyNotificationsRow,
    ),
  );
  ctx.slots.inject("settings.general.item", () =>
    ctx.slots.register(
      {
        name: "settings.general.item",
        id: "codexhost.voice",
        order: 21,
        locale: NS,
      },
      LazyVoiceSettingsRow,
    ),
  );
  ctx.slots.inject("settings.general.item", () =>
    ctx.slots.register(
      {
        name: "settings.general.item",
        id: "codexhost.projectless-workspace-root",
        order: 200,
        locale: NS,
        inject: (): ProjectlessWorkspaceRowFace => ({
          listDirs: async (path, signal) =>
            normalizeLocalDirectoryListing(await ctx.uiWorkspace.listDirectory(path, signal)),
          createDir: (path, name) => ctx.uiWorkspace.createDirectory(path, name),
        }),
      },
      LazyProjectlessWorkspaceRow,
    ),
  );
  const codexDesktopBridge = getCodexDesktopBridge();
  if (codexDesktopBridge !== undefined) {
    ctx.effect(() => {
      let active = true;
      let dispose: (() => void) | undefined;
      void codexDesktopBridge.isInstalled().then(
        (installed) => {
          if (!active || !installed) return;
          dispose = ctx.slots.inject("settings.general.item", () =>
            ctx.slots.register(
              {
                name: "settings.general.item",
                id: "codexhost.codex-desktop",
                order: 95,
                locale: NS,
                inject: (): CodexDesktopRowFace => ({ bridge: codexDesktopBridge }),
              },
              LazyCodexDesktopRow,
            ),
          );
        },
        () => {},
      );
      return () => {
        active = false;
        dispose?.();
      };
    }, "ui-codexhost: codex desktop setting");
  }
  ctx.slots.inject("sidebar.footer.action", () =>
    ctx.slots.register(
      {
        name: "sidebar.footer.action",
        id: "codexhost-sidebar-star-card",
        order: 5,
        locale: NS,
        inject: (): SidebarStarCardFace => ({ connection: ctx.connection }),
      },
      SidebarStarCard,
    ),
  );
  ctx.slots.inject("sidebar.footer.action", () =>
    ctx.slots.register(
      {
        name: "sidebar.footer.action",
        id: "codexhost-computer-switcher",
        order: 10,
        locale: NS,
        inject: (): ComputerSwitcherFace => ({
          connection: ctx.connection,
          openConnectDevices: () => {
            setConnectDevicesTab("peers");
            openHostSettingsSection?.("codexhost-connect-devices");
          },
        }),
      },
      ComputerSwitcher,
    ),
  );

  ctx.slots.inject("main", () =>
    ctx.slots.register(
      {
        name: "main",
        key: PLUGINS_PANEL_ID,
        locale: NS,
        inject: (): PluginsSectionFace => ({
          locale,
          colorScheme,
          navigation: plugins,
          onClose: () => ctx.layout.selectPanel(null),
        }),
      },
      LazyPluginsSection,
    ),
  );
  ctx.slots.inject("settings.section", () =>
    ctx.slots.register(
      {
        name: "settings.section",
        id: "codexhost-connect-devices",
        order: 20,
        group: "connectivity",
        icon: "remote",
        label: () => t("remoteAccess"),
        locale: NS,
      },
      LazyConnectDevicesSection,
    ),
  );
  HOST_SETTINGS_PAGES.forEach((entry) => {
    ctx.slots.inject("settings.section", () =>
      ctx.slots.register(
        {
          name: "settings.section",
          id: `codexhost-${entry.pageId}`,
          order: entry.order,
          group: entry.group,
          icon: entry.icon,
          ...("badge" in entry ? { badge: entry.badge } : {}),
          label: () => t(entry.label),
          locale: NS,
          inject: (): HostSettingsSectionFace => ({
            pageId: entry.pageId,
            locale,
            colorScheme,
            navigateToPage: (targetPageId) => {
              if (!openHostSettingsSection) return false;
              openHostSettingsSection(`codexhost-${targetPageId}`);
              return true;
            },
          }),
        },
        LazyHostSettingsSection,
      ),
    );
  });

  for (const [name, roleSize] of [
    ["sidebar.session.row.identity", 22],
    ["workspace.recent.shortcut.identity", 22],
    ["workspace.hero.recent.identity", 20],
  ] as const) {
    ctx.slots.inject(name, () =>
      ctx.slots.register(
        {
          name,
          id: "codexhost.harness",
          inject: () => ({ list: ctx.sessions.list, roleSize }),
        },
        SessionHarnessIcon,
      ),
    );
  }

  ctx.slots.inject("sidebar.session.row.titlePrefix", () =>
    ctx.slots.register(
      {
        name: "sidebar.session.row.titlePrefix",
        id: "codexhost.roleBadge",
        order: 20,
        inject: () => ({ list: ctx.sessions.list }),
      },
      SessionRoleBadge,
    ),
  );

  registerConversationHeaderNotices(ctx, NS);
  ctx.slots.inject("shell.overlay", () =>
    ctx.slots.register(
      {
        name: "shell.overlay",
        id: "codexhost.session-opening-overlay",
        locale: NS,
        inject: () => ({ navigation: ctx.uiWorkspace }),
      },
      SessionOpeningOverlayNotice,
    ),
  );
  ctx.slots.inject("conversation.input.dock", () =>
    ctx.slots.register(
      {
        name: "conversation.input.dock",
        id: "codexhost.watch-set-progress",
        order: 5,
        locale: WATCH_SETS_LOCALE_NS,
        inject: (): WatchSetProgressDockInjected => ({
          store: watchSetsStore,
          sessionsList: ctx.sessions.list,
          relatedStore,
          openRelatedAside: (target) => {
            if (relatedController !== undefined) relatedController.openAside(target);
            else void openRelated(target, ctx.layout.beginNavigation());
          },
          navigateRelated: (threadId) => {
            navigateRelated(threadId);
          },
          openSession: (sessionId) => {
            face.openSession(sessionId);
          },
        }),
      },
      WatchSetProgressDock,
    ),
  );
  ctx.slots.inject("conversation.input.dock", () =>
    ctx.slots.register(
      {
        name: "conversation.input.dock",
        id: "codexhost.native-goal",
        order: 10,
        locale: NS,
        inject: (sessionId: SessionId | undefined) => ({
          connection: ctx.get("connection") as ConnectionHandle,
          runGoal: async (line: string) => {
            if (!sessionId) throw new Error("No conversation selected");
            const result = await ctx.remote.commands.execute(sessionId, line, []);
            if (!result.ok) throw new Error(result.error.message);
            if (!result.value) throw new Error("Native goal command was not handled");
            if (result.value.result.kind === "error") throw new Error(result.value.result.text);
          },
        }),
      },
      NativeGoalBar,
    ),
  );
  ctx.slots.inject("conversation.composer.dock", () =>
    ctx.slots.register(
      {
        name: "conversation.composer.dock",
        id: "codexhost.usage",
        order: 2,
        locale: NS,
      },
      HostUsageDock,
    ),
  );

  ctx.effect(
    () =>
      ctx.remote.$on("codexhost/session-bound", (draftId, threadId) => {
        ctx.sessions.handoffSubmissions(draftId as SessionId, threadId as SessionId);
        if (
          (ctx.sessions.list.getSnapshot().byId[draftId as SessionId]?.retainedBy.mainView ?? 0) > 0
        )
          ctx.uiWorkspace.openSession(threadId as SessionId);
      }),
    "ui-codexhost: canonical CH identity",
  );

  // Deep links (`?session=<id>` or `?room=<id>`, used by notification clicks) and service-worker messages.
  ensureServiceWorker();
  resubmitNotifications();
  ctx.inject(["uiSession", "layout"], (scope) => {
    scope.effect(
      () =>
        scope.uiSession.registerMainViewCoverage(
          () => isMainViewCoveredByPanel(scope.layout.panelInfo.getSnapshot().activePanelId),
          (listener) => scope.layout.panelInfo.subscribe(listener),
        ),
      "ui-codexhost: suppress main auto-read while covered by a panel",
    );
  });
  const openNotification = ({ roomId, sessionId }: ShellNotificationClickPayload): void => {
    if (typeof roomId === "string" && roomId.length > 0) openGroupRoom(roomId);
    else if (typeof sessionId === "string" && sessionId.length > 0) navigateRelated(sessionId);
  };
  const shellNotifications = getShellNotificationBridge();
  if (shellNotifications !== undefined) {
    const mainViewSource = {
      session: (sessionId: string) => ctx.sessions.list.getSnapshot().byId[sessionId as SessionId],
      isFocused: () => document.visibilityState === "visible" && document.hasFocus(),
      isMainViewCovered: () =>
        isMainViewCoveredByPanel(ctx.layout.panelInfo.getSnapshot().activePanelId),
    };
    ctx.inject(["uiSession", "conversation"], (scope) => {
      const splitWorkspace = scope.conversation.splitWorkspace;
      const badgeSource: ShellBadgeSource = {
        ...mainViewSource,
        statuses: () => scope.uiSession.sessionStatus.getSnapshot(),
        isArchived: (sessionId) =>
          ctx.workspaces.list.getSnapshot().archivedSessionIds.includes(sessionId as SessionId),
        visibleSplitPaneSessions: () =>
          new Set<string>(
            (splitWorkspace?.getSnapshot().panes ?? []).flatMap((pane) =>
              pane.sessionId === undefined ? [] : [pane.sessionId],
            ),
          ),
      };
      const sync = startShellBadge(shellNotifications, badgeSource);
      scope.effect(
        () => splitWorkspace?.subscribe(sync) ?? (() => {}),
        "ui-codexhost: application badge visible split panes",
      );
      scope.effect(
        () => ctx.layout.panelInfo.subscribe(sync),
        "ui-codexhost: application badge main view coverage",
      );
      scope.effect(
        () => scope.uiSession.sessionStatus.subscribe(sync),
        "ui-codexhost: application badge session status",
      );
      scope.effect(
        () => ctx.sessions.list.subscribe(sync),
        "ui-codexhost: application badge session list",
      );
      scope.effect(
        () => ctx.workspaces.list.subscribe(sync),
        "ui-codexhost: application badge archive state",
      );
      scope.effect(
        () => scope.uiSession.onCompletionsRead(acknowledgeShellBadge),
        "ui-codexhost: clear badge notifications when marked read",
      );
      scope.effect(() => {
        window.addEventListener("focus", sync);
        window.addEventListener("blur", sync);
        document.addEventListener("visibilitychange", sync);
        return () => {
          window.removeEventListener("focus", sync);
          window.removeEventListener("blur", sync);
          document.removeEventListener("visibilitychange", sync);
          stopShellBadge();
        };
      }, "ui-codexhost: application badge window focus");
    });
    ctx.effect(
      () =>
        ctx.remote.$on("codexhost/notification", (message) => {
          void (async () => {
            const state = await shellNotifications.getState().catch(() => undefined);
            if (state === undefined || !state.enabled) return;
            const viewingTarget = isViewingNotificationTarget({
              visibilityState: document.visibilityState,
              hasFocus: document.hasFocus(),
              ...(message.sessionId === undefined ? {} : { sessionId: message.sessionId }),
              ...(message.roomId === undefined ? {} : { roomId: message.roomId }),
              // The badge tracker relies on the same predicate: a covered main view is not seen.
              isSessionInMainView: (sessionId) => isViewingMainSession(mainViewSource, sessionId),
              isRoomInMainView: (roomId) => activeGroupStore?.isViewingRoom(roomId) === true,
            });
            if (viewingTarget) return;
            // Dock badge counting does not require banner permission; record before gating banners.
            recordShellBadgeNotification(message.sessionId);
            if (state.permission !== "granted") return;
            await shellNotifications
              .send({
                kind: message.kind,
                title: message.title,
                body: message.body,
                ...(message.tag === undefined ? {} : { tag: message.tag }),
                ...(message.sessionId === undefined ? {} : { sessionId: message.sessionId }),
                ...(message.roomId === undefined ? {} : { roomId: message.roomId }),
              })
              .catch(() => undefined);
          })();
        }),
      "ui-codexhost: shell notifications delivery",
    );
    ctx.effect(
      () => shellNotifications.onClick(openNotification),
      "ui-codexhost: shell notification clicks",
    );
  }
  ctx.effect(
    () => watchAuthentication((ctx.get("connection") as ConnectionHandle).state),
    "ui-codexhost: enter sign-in when the token is revoked",
  );
  ctx.effect(
    () =>
      watchReleaseAnnouncement({
        connection: ctx.get("connection") as ConnectionHandle,
        locale,
        colorScheme,
      }),
    "ui-codexhost: release announcement",
  );
  const androidPort = getAndroidNotificationPort();
  androidPort?.postMessage("receipts:v2");
  const openAndroidTarget = (target: string, deliveryId: string): void => {
    const relay = deliveryId.startsWith("relay-");
    const receipt = (result: AndroidReceipt) => {
      if (relatedLifetime.signal.aborted) return;
      const legacy = !relay && (result === "opened" || result === "retry");
      androidPort?.postMessage((legacy ? "received" : result) + ":" + deliveryId);
    };
    const cancel = () => receipt("cancelled");
    if (target.startsWith("room:") && target.length > 5) {
      openGroupRoom(target.slice(5), relay ? cancel : undefined);
      receipt("received");
    } else if (target.startsWith("session:") && target.length > 8) {
      const navigation = ctx.layout.beginNavigation();
      navigateRelated(target.slice(8), navigation, undefined, (result) => {
        receipt(result);
        if (relay && (result === "received" || result === "retry")) {
          navigation.addEventListener("abort", cancel, { once: true });
        }
      });
    }
  };
  const openFromUrl = (): void => {
    const url = new URL(window.location.href);
    const parsed = parseRelatedDeepLink(url, isNativeShell());
    if (parsed.kind === "none") return;
    clearPendingShellHostRoute();
    if (parsed.kind === "new-session" || parsed.kind === "invalid-new-session") {
      for (const key of Object.values(NEW_SESSION_QUERY)) url.searchParams.delete(key);
      window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
      if (parsed.kind === "new-session") {
        const { harnessId, model, prompt } = parsed;
        const configured = harnessId !== undefined || model !== undefined || prompt !== undefined;
        void ctx.uiWorkspace.startSessionInFolder(
          parsed.path,
          configured
            ? {
                ...(prompt === undefined ? {} : { prompt }),
                initialModel: {
                  ...(harnessId === undefined ? {} : { harnessId }),
                  ...(model === undefined ? {} : { model }),
                },
              }
            : undefined,
        );
      }
      return;
    }
    const deliveryId = androidPort && url.searchParams.get("notificationClick");
    if (deliveryId) url.searchParams.delete("notificationClick");
    url.searchParams.delete("room");
    url.searchParams.delete("session");
    url.searchParams.delete("relatedKind");
    url.searchParams.delete("relatedChild");
    if (url.hash.startsWith("#")) {
      const hashParams = new URLSearchParams(url.hash.slice(1));
      if (hashParams.has("sidechat")) {
        hashParams.delete("sidechat");
        const remainingHash = hashParams.toString();
        url.hash = remainingHash.length > 0 ? `#${remainingHash}` : "";
      }
    }
    window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
    if (parsed.kind === "room") {
      if (deliveryId) openAndroidTarget("room:" + parsed.roomId, deliveryId);
      else openGroupRoom(parsed.roomId);
      return;
    }
    if (parsed.kind === "explicit-related") {
      navigateRelated(parsed.target);
      return;
    }
    if (parsed.kind === "invalid-related") {
      showRelatedUnavailable(false);
      return;
    }
    if (deliveryId) openAndroidTarget("session:" + parsed.sessionId, deliveryId);
    else navigateRelated(parsed.sessionId);
  };
  openFromUrl();
  const shellHostNavigation = getShellHostNavigationBridge();
  if (shellHostNavigation !== undefined) {
    ctx.effect(
      () =>
        watchShellHostNavigation({
          bridge: shellHostNavigation,
          connection: (ctx.get("connection") as ConnectionHandle).state,
          target: {
            openRoom: openGroupRoom,
            openRelated: (target) => navigateRelated(target),
            showRelatedUnavailable: () => showRelatedUnavailable(false),
            openSession: (sessionId) => navigateRelated(sessionId),
          },
        }),
      "ui-codexhost: shell host navigation",
    );
  }
  ctx.effect(() => {
    const port = androidPort;
    if (!port) return () => {};
    port.onmessage = ({ data }) => {
      const separator = data.indexOf(":", 6);
      if (data.startsWith("click:") && separator > 6) {
        openAndroidTarget(data.slice(separator + 1), data.slice(6, separator));
      } else if (data.startsWith("room:")) openNotification({ roomId: data.slice(5) });
      else if (data.startsWith("session:")) openNotification({ sessionId: data.slice(8) });
    };
    port.postMessage("listen");
    return () => {
      port.postMessage("unlisten");
      port.onmessage = null;
    };
  }, "ui-codexhost: Android notification clicks");
  const onMessage = (event: MessageEvent): void => {
    const data = event.data as { type?: string; sessionId?: string; roomId?: string } | undefined;
    if (data?.type === "codexhost/open-session") openNotification(data);
  };
  if (getShellNotificationBridge() === undefined && "serviceWorker" in navigator) {
    navigator.serviceWorker.addEventListener("message", onMessage);
    ctx.effect(
      () => () => {
        navigator.serviceWorker.removeEventListener("message", onMessage);
      },
      "ui-codexhost: service worker messages",
    );
  }
}

async function callCodexHostPreference<T>(
  method: "get" | "patch",
  args: Record<string, unknown>,
): Promise<T> {
  const response = await fetch(`api/codexhost/preferences/${method}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      type: "client-request",
      rpcId: randomUUID(),
      method: `codexhost/preferences/${method}`,
      payload: { args },
    }),
  });
  if (!response.ok) throw new Error("Shared Harness preferences are unavailable.");
  const envelope = (await response.json()) as {
    result?: { ok?: boolean; value?: T; error?: { message?: string } };
  };
  if (!envelope.result?.ok) {
    throw new Error(
      envelope.result?.error?.message ?? "Shared Harness preferences could not be saved.",
    );
  }
  return envelope.result.value as T;
}
