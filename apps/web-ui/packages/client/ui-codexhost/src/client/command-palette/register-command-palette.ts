/**
 * Plugin registration for Global Search:
 * - Bilingual locale dictionary
 * - `commandPalette.open` shortcut (Desktop Mod+K, Web Mod+Alt+K + Web Mod+K fallback)
 * - Sidebar search magnifying-glass hook via `uiWorkspace.setGlobalSearchHandler`
 * - Centered Spotlight overlay mounted in `shell.overlay`
 */
import type { Context as ClientContext } from "@deepseek-ai/cordis";
import type { WorkspaceId } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { ShortcutCommandId } from "@deepseek-ai/dsh-client-shortcuts/client";
import type { ObservableSnapshot } from "@deepseek-ai/dsh-client-store";
import type { MainPanelId } from "@deepseek-ai/dsh-client-ui-layout/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { randomUUID } from "@deepseek-ai/dsh-util-crypto";
import { fileAddressFor } from "@deepseek-ai/dsh-util-workspace-path";
import { PLUGINS_PANEL_ID } from "../plugins-navigation.ts";
import { COMMAND_PALETTE_LOCALE_NS, loaders as localeLoaders } from "./locales.ts";
import {
  COMMAND_PALETTE_MODAL_ID,
  buildPaletteSettingKeywords,
  shouldTriggerWebModK,
  type PaletteSettingSource,
} from "./model.ts";
import { createCommandPaletteController } from "./store.ts";
import type {
  CommandPaletteFace,
  MessageBodySearchHit,
  WorkspaceFileCandidate,
} from "./CommandPaletteModal.tsx";
import { LazyCommandPalette } from "./LazyCommandPalette.tsx";

export const COMMAND_PALETTE_SHORTCUT_ID = "commandPalette.open" as ShortcutCommandId;

export interface RegisterCommandPaletteOptions {
  readonly rolesPanelId: MainPanelId;
  readonly groupChatPanelId: MainPanelId;
  readonly schedulesPanelId: MainPanelId;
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

function resolveSlotKeywords(
  keywords: readonly string[] | (() => readonly string[]) | undefined,
): readonly string[] {
  if (typeof keywords === "function") {
    try {
      return keywords();
    } catch {
      return [];
    }
  }
  return Array.isArray(keywords) ? keywords : [];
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

    // 1. Registered settings sections (General, Accounts & Usage, Connections, Updates, etc.)
    const sectionRows = ctx.slots
      .entries("settings.section")
      .map((entry) => ({
        id: entry.options.id ?? "",
        order: entry.options.order ?? 0,
        label: resolveSlotLabel(entry.options.label),
        group: entry.options.group,
        keywords: resolveSlotKeywords(entry.options.keywords),
      }))
      .filter((row) => row.id !== "" && row.label !== "")
      .sort((a, b) => a.order - b.order);

    const localizedSettingsLabel = t("scope.settings");
    for (const row of sectionRows) {
      entries.push({
        id: row.id,
        title: row.label,
        category: "settings",
        sectionId: row.id,
        keywords: buildPaletteSettingKeywords(row, localizedSettingsLabel),
      });
    }

    // 2. Primary feature pages (Roles, Group Chats, Import Sessions, Extensions)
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
        id: options.schedulesPanelId,
        title: t("panel.schedules"),
        category: "panel",
        panelId: options.schedulesPanelId,
        keywords: [
          "schedules",
          "cron",
          "timer",
          "recurring",
          "automation",
          "定时",
          "定时任务",
          "计划任务",
        ],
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
      const localizedSidebarTabLabel = t("badge.sidebarTab");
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
          keywords: [
            guide.kind,
            guide.id,
            "sidebar",
            "panel",
            ...(localizedSidebarTabLabel && localizedSidebarTabLabel !== "badge.sidebarTab"
              ? [localizedSidebarTabLabel]
              : []),
          ],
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
    }, "ui-codexhost: global search sidebar-right tabs");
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

async function fetchMessageBodySearch(
  query: string,
  signal: AbortSignal,
): Promise<{
  readonly items: readonly MessageBodySearchHit[];
  readonly hasMore: boolean;
}> {
  const response = await fetch("api/session/search", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    signal,
    body: JSON.stringify({
      type: "client-request",
      rpcId: randomUUID(),
      method: "session/search",
      payload: { args: { request: { query, scope: "messages" } } },
    }),
  });
  if (!response.ok) throw new Error(`HTTP ${String(response.status)}`);
  const envelope = (await response.json()) as {
    result?:
      | {
          ok: true;
          value: {
            items?: readonly MessageBodySearchHit[];
            hasMore?: boolean;
          };
        }
      | { ok: false; error?: { message?: string } };
  };
  if (!envelope.result || !envelope.result.ok) {
    throw new Error(envelope.result?.error?.message ?? "Message search failed");
  }
  const rawItems = Array.isArray(envelope.result.value?.items) ? envelope.result.value.items : [];
  return {
    items: rawItems.filter(
      (item): item is MessageBodySearchHit =>
        typeof item?.sessionId === "string" && typeof item?.snippet === "string",
    ),
    hasMore: envelope.result.value?.hasMore === true,
  };
}

export function registerCommandPalette(
  ctx: ClientContext,
  options: RegisterCommandPaletteOptions,
): void {
  ctx.effect(
    () => ctx.locale.registerLazy(COMMAND_PALETTE_LOCALE_NS, localeLoaders),
    "ui-codexhost: global search dictionaries",
  );

  const t = ctx.locale.bind(COMMAND_PALETTE_LOCALE_NS);
  const controller = createCommandPaletteController();

  ctx.effect(
    () => ctx.uiWorkspace.setGlobalSearchHandler?.(() => controller.open("all")) ?? (() => {}),
    "ui-codexhost: global search sidebar button hook",
  );

  ctx.inject(["shortcuts"], (scope) => {
    scope.effect(
      () =>
        scope.shortcuts.register({
          id: COMMAND_PALETTE_SHORTCUT_ID,
          label: () => t("shortcut.open"),
          aliases: ["global search", "quick search", "search", "jump", "find"],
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
      "ui-codexhost: global search shortcut",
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
        "ui-codexhost: global search web Mod+K",
      );
    }

    const settingsEntries = createSettingsAndPanelsSnapshot(scope, options);

    const searchMessages = async (
      query: string,
      signal: AbortSignal,
    ): Promise<{
      readonly items: readonly MessageBodySearchHit[];
      readonly hasMore: boolean;
    }> => fetchMessageBodySearch(query, signal);

    let fileReferencesApi:
      | {
          readonly list: (
            sessionId: SessionId,
            query: string,
            signal?: AbortSignal,
          ) => Promise<{ ok: true; value: readonly WorkspaceFileCandidate[] } | { ok: false }>;
        }
      | undefined;

    scope.inject(["remote.fileReferences"], (fileScope) => {
      fileReferencesApi = fileScope.remote.fileReferences;
      fileScope.effect(
        () => () => {
          fileReferencesApi = undefined;
        },
        "ui-codexhost: global search workspace file references",
      );
    });

    const searchWorkspaceFiles = async (
      sessionId: SessionId,
      query: string,
      signal: AbortSignal,
    ): Promise<readonly WorkspaceFileCandidate[]> => {
      const remoteFiles = fileReferencesApi ?? scope.remote?.fileReferences;
      if (remoteFiles === undefined) {
        throw new Error("Workspace file search is unavailable");
      }
      const result = await remoteFiles.list(sessionId, query, signal);
      if (!result.ok) {
        throw new Error("Workspace file search failed");
      }
      return result.value;
    };

    const openSession = (
      sessionId: SessionId,
      archivedHint = false,
      onNavigated?: () => void,
    ): void => {
      const archived =
        archivedHint || scope.workspaces.list.getSnapshot().archivedSessionIds.includes(sessionId);
      if (archived) {
        const navigation = scope.layout.beginNavigation();
        void scope.uiWorkspace
          .unarchiveSession(sessionId)
          .then(() => {
            if (navigation.aborted) return;
            scope.uiWorkspace.openSession(sessionId);
            onNavigated?.();
          })
          .catch((error: unknown) => {
            if (navigation.aborted) return;
            const message = error instanceof Error ? error.message : String(error);
            controller.showNotice(t("toast.unarchiveFailed", { message }));
          });
        return;
      }
      scope.uiWorkspace.openSession(sessionId);
      onNavigated?.();
    };

    const revealMessage: NonNullable<CommandPaletteFace["revealMessage"]> = (request) => {
      scope.get("conversation")?.revealMessage?.(request);
    };

    const openWorkspaceFile = (
      sessionId: SessionId,
      path: string,
      kind: "file" | "directory",
    ): void => {
      const sidebar = scope.get("sidebarRight");
      if (sidebar === undefined) {
        scope.layout.selectPanel(null);
        return;
      }
      const openNow = (): void => {
        const cwd = scope.sessions.list.getSnapshot().byId[sessionId]?.cwd;
        if (kind === "directory") {
          sidebar.openTabIn(sessionId, "files", { params: { directory: path } });
          return;
        }
        sidebar.openResourceIn(sessionId, fileAddressFor(sessionId, cwd, path));
      };
      if (sidebar.mounted.getSnapshot() === sessionId) {
        scope.layout.selectPanel(null);
        openNow();
        return;
      }
      scope.uiWorkspace.openSession(sessionId);
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        off();
        window.clearTimeout(timer);
      };
      const off = sidebar.mounted.subscribe(() => {
        if (sidebar.mounted.getSnapshot() !== sessionId) return;
        finish();
        openNow();
      });
      const timer = window.setTimeout(() => {
        finish();
      }, 2000);
    };

    const startSessionInWorkspace = (workspaceId: WorkspaceId): void => {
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
            settingsEntries,
            searchMessages,
            searchWorkspaceFiles,
            openSession,
            revealMessage,
            openWorkspaceFile,
            startSessionInWorkspace,
            openSettingsSection,
            openMainPanel,
            openRightSidebarTab,
          }),
        },
        LazyCommandPalette,
      ),
    );
  });
}
