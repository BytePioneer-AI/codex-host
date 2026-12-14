/**
 * Plugin registration for the global Command Palette:
 * - Bilingual locale dictionary
 * - `commandPalette.open` shortcut (Desktop Mod+K, Web Mod+Alt+K + Web Mod+K fallback)
 * - Left sidebar trigger button in `sidebar.primary.action`
 * - Centered Spotlight overlay mounted in `shell.overlay`
 */
import type { Context as ClientContext } from "@deepseek-ai/cordis";
import type { SessionSearchResultItem } from "@deepseek-ai/dsh-api-session-controller/client";
import type { WorkspaceId } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { ShortcutCommandId } from "@deepseek-ai/dsh-client-shortcuts/client";
import type { ObservableSnapshot } from "@deepseek-ai/dsh-client-store";
import type { MainPanelId } from "@deepseek-ai/dsh-client-ui-layout/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { PLUGINS_PANEL_ID } from "../plugins-navigation.ts";
import { COMMAND_PALETTE_LOCALE_NS, en, zh } from "./locales.ts";
import {
  COMMAND_PALETTE_MODAL_ID,
  shouldTriggerWebModK,
  type PaletteSettingSource,
} from "./model.ts";
import { createCommandPaletteController } from "./store.ts";
import {
  COMMAND_PALETTE_SIDEBAR_ID,
  CommandPaletteTrigger,
  type CommandPaletteTriggerFace,
} from "./CommandPaletteTrigger.tsx";
import type { CommandPaletteFace } from "./CommandPaletteModal.tsx";
import { LazyCommandPalette } from "./LazyCommandPalette.tsx";

export const COMMAND_PALETTE_SHORTCUT_ID = "commandPalette.open" as ShortcutCommandId;

export interface RegisterCommandPaletteOptions {
  readonly rolesPanelId: MainPanelId;
  readonly groupChatPanelId: MainPanelId;
  readonly importPanelId: MainPanelId;
}

function resolveSlotLabel(label: string | (() => string) | undefined): string {
  if (typeof label === "function") {
    try {
      return label();
    } catch {
      return "";
    }
  }
  return typeof label === "string" ? label : "";
}

function createSettingsAndPanelsSnapshot(
  ctx: ClientContext,
  options: RegisterCommandPaletteOptions,
): ObservableSnapshot<readonly PaletteSettingSource[]> {
  const t = ctx.locale.bind(COMMAND_PALETTE_LOCALE_NS);
  let cached: readonly PaletteSettingSource[] = [];
  let cachedKey = "";

  const compute = (): readonly PaletteSettingSource[] => {
    const sectionsVersion = ctx.slots.getVersion("settings.section");
    const localeRevision = ctx.locale.getSnapshot().revision;
    const sidebarRight = ctx.get("sidebarRight");
    const sidebarRightTabs = ctx.get("sidebarRightTabs");
    const readySessionId = sidebarRight?.ready.getSnapshot() ?? "";
    const guideEntries = sidebarRightTabs?.guide() ?? [];
    const guideSignature = guideEntries.map((entry) => `${entry.kind}:${entry.id}`).join(",");
    const nextKey = `${sectionsVersion}|${localeRevision}|${readySessionId}|${guideSignature}`;
    if (nextKey === cachedKey) return cached;
    cachedKey = nextKey;

    const entries: PaletteSettingSource[] = [];

    // 1. Registered settings sections (General, Connections, Accounts, Usage, Updates, etc.)
    const sectionRows = ctx.slots
      .entries("settings.section")
      .map((entry) => ({
        id: entry.options.id ?? "",
        order: entry.options.order ?? 0,
        label: resolveSlotLabel(entry.options.label),
        group: entry.options.group,
      }))
      .filter((row) => row.id !== "" && row.label !== "")
      .sort((a, b) => a.order - b.order);

    for (const row of sectionRows) {
      entries.push({
        id: row.id,
        title: row.label,
        category: "settings",
        sectionId: row.id,
        keywords: [row.id, row.group ?? "", "settings", "设置"],
      });
    }

    // 2. Primary feature panels (Roles, Group Chats, Import Sessions, Extensions)
    entries.push(
      {
        id: options.rolesPanelId,
        title: t("panel.roles"),
        category: "panel",
        panelId: options.rolesPanelId,
        keywords: ["roles", "agents", "persona", "角色"],
      },
      {
        id: options.groupChatPanelId,
        title: t("panel.groups"),
        category: "panel",
        panelId: options.groupChatPanelId,
        keywords: ["groups", "group chat", "rooms", "群聊"],
      },
      {
        id: options.importPanelId,
        title: t("panel.import"),
        category: "panel",
        panelId: options.importPanelId,
        keywords: ["import", "sessions", "native", "导入"],
      },
      {
        id: PLUGINS_PANEL_ID,
        title: t("panel.extensions"),
        category: "panel",
        panelId: PLUGINS_PANEL_ID,
        keywords: ["plugins", "extensions", "扩展", "插件"],
      },
    );

    // 3. Available right sidebar tabs for the active session (Git, Files, Terminal, Browser, etc.)
    if (readySessionId !== "" && guideEntries.length > 0) {
      const seenKinds = new Set<string>();
      for (const guide of guideEntries) {
        if (seenKinds.has(guide.kind)) continue;
        seenKinds.add(guide.kind);
        const title = guide.title().trim();
        if (title === "") continue;
        const subtitle = guide.description?.().trim();
        entries.push({
          id: `${guide.kind}:${guide.id}`,
          title,
          ...(subtitle ? { subtitle } : {}),
          category: "sidebar-tab",
          tabKind: guide.kind,
          keywords: [guide.kind, guide.id, "sidebar", "panel", "右栏"],
        });
      }
    }

    cached = entries;
    return cached;
  };

  const listeners = new Set<() => void>();
  const notify = (): void => {
    for (const listener of [...listeners]) listener();
  };

  ctx.inject(["sidebarRight", "sidebarRightTabs"], (rightScope) => {
    rightScope.effect(() => {
      const offReady = rightScope.sidebarRight.ready.subscribe(notify);
      const offTabs = rightScope.sidebarRightTabs.subscribe(notify);
      notify();
      return () => {
        offReady();
        offTabs();
        notify();
      };
    }, "ui-codexhost: command palette sidebar-right tabs");
  });

  return {
    getSnapshot: compute,
    subscribe: (listener) => {
      listeners.add(listener);
      const offSections = ctx.slots.subscribe("settings.section", listener);
      const offLocale = ctx.locale.subscribe(listener);
      return () => {
        listeners.delete(listener);
        offSections();
        offLocale();
      };
    },
  };
}

export function registerCommandPalette(
  ctx: ClientContext,
  options: RegisterCommandPaletteOptions,
): void {
  ctx.effect(
    () => ctx.locale.register(COMMAND_PALETTE_LOCALE_NS, { zh, en }),
    "ui-codexhost: command palette dictionaries",
  );

  const t = ctx.locale.bind(COMMAND_PALETTE_LOCALE_NS);
  const controller = createCommandPaletteController();

  ctx.inject(["shortcuts"], (scope) => {
    scope.effect(
      () =>
        scope.shortcuts.register({
          id: COMMAND_PALETTE_SHORTCUT_ID,
          label: () => t("shortcut.open"),
          aliases: ["command palette", "quick open", "search", "commands", "jump"],
          defaults: {
            "desktop:macos": { code: "KeyK", modifiers: ["primary"] },
            "desktop:windows": { code: "KeyK", modifiers: ["primary"] },
            "desktop:linux": { code: "KeyK", modifiers: ["primary"] },
            "web:macos": { code: "KeyK", modifiers: ["primary", "alt"] },
            "web:windows": { code: "KeyK", modifiers: ["primary", "alt"] },
          },
          regions: ["page", "editable"],
          modals: [COMMAND_PALETTE_MODAL_ID],
          resolve: () => ({
            status: "handled",
            run: () => {
              controller.toggle("all");
            },
          }),
        }),
      "ui-codexhost: command palette shortcut",
    );

    if (scope.shortcuts.runtime === "web") {
      scope.effect(
        () =>
          scope.shortcuts.observeFixedInput((input) => {
            if (input.type !== "keydown") return;
            if (!shouldTriggerWebModK(input.gesture, input.context, scope.shortcuts.platform)) {
              return;
            }
            input.consume();
            controller.toggle("all");
          }),
        "ui-codexhost: command palette web Mod+K",
      );
    }

    scope.slots.inject("sidebar.primary.action", () =>
      scope.slots.register(
        {
          name: "sidebar.primary.action",
          id: COMMAND_PALETTE_SIDEBAR_ID,
          order: 1,
          label: () => t("trigger.label"),
          locale: COMMAND_PALETTE_LOCALE_NS,
          inject: (): CommandPaletteTriggerFace => ({
            controller,
            platform: scope.shortcuts.platform,
          }),
        },
        CommandPaletteTrigger,
      ),
    );

    const settingsEntries = createSettingsAndPanelsSnapshot(scope, options);

    const searchMessages = async (
      query: string,
      signal: AbortSignal,
    ): Promise<{
      readonly items: readonly SessionSearchResultItem[];
      readonly hasMore: boolean;
    }> => {
      const result = await scope.sessions.search(query, signal);
      if (!result.ok) throw new Error(result.error.message);
      return result.value;
    };

    const openSession = (sessionId: SessionId): void => {
      const archived = scope.workspaces.list.getSnapshot().archivedSessionIds.includes(sessionId);
      if (archived) {
        void scope.uiWorkspace
          .unarchiveSession(sessionId)
          .then(() => {
            scope.layout.selectPanel(null);
            scope.uiWorkspace.openSession(sessionId);
          })
          .catch((error: unknown) => {
            console.warn("command-palette: unarchive session failed:", error);
          });
        return;
      }
      scope.layout.selectPanel(null);
      scope.uiWorkspace.openSession(sessionId);
    };

    const startSessionInWorkspace = (workspaceId: WorkspaceId): void => {
      scope.layout.selectPanel(null);
      scope.uiWorkspace.startSession(workspaceId);
    };

    const openSettingsSection = (sectionId: string): void => {
      scope.get("settingsNavigation")?.openSection(sectionId);
    };

    const openMainPanel = (panelId: string): void => {
      scope.layout.selectPanel(panelId as MainPanelId);
    };

    const openRightSidebarTab = (kind: string): void => {
      const sidebar = scope.get("sidebarRight");
      const sessionId = sidebar?.ready.getSnapshot();
      if (sidebar === undefined || sessionId === undefined) return;
      const existing = sidebar.tabsIn?.(sessionId) ?? [];
      const soleGuide =
        existing.length === 1 && existing[0]?.kind === "guide" ? existing[0] : undefined;
      sidebar.openTabIn(sessionId, kind, {
        ...(soleGuide !== undefined ? { replaceTab: soleGuide.id } : {}),
      });
    };

    const invokeShortcutCommand = (commandId: ShortcutCommandId): void => {
      scope.shortcuts.invokeCommand(commandId);
    };

    scope.slots.inject("shell.overlay", () =>
      scope.slots.register(
        {
          name: "shell.overlay",
          id: "codexhost.command-palette",
          locale: COMMAND_PALETTE_LOCALE_NS,
          inject: (): CommandPaletteFace => ({
            controller,
            sessionsList: scope.sessions.list,
            workspacesList: scope.workspaces.list,
            shortcutsCatalog: scope.shortcuts.catalog,
            settingsEntries,
            searchMessages,
            openSession,
            startSessionInWorkspace,
            openSettingsSection,
            openMainPanel,
            openRightSidebarTab,
            invokeShortcutCommand,
          }),
        },
        LazyCommandPalette,
      ),
    );
  });
}
