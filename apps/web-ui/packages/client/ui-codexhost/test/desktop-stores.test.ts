// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  harnessIconSources,
  harnessIconSourcesVersion,
  subscribeHarnessIconSources,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { createDesktopStores } from "../src/client/desktop-surfaces/stores.ts";
import {
  canUploadGroupAttachments,
  hasCustomGroupRpcTransport,
  isGroupAttachmentsEnabled,
  isGroupRemoteMediaEnabled,
  isGroupWorkspaceMediaEnabled,
} from "../src/client/groups/api.ts";
import { resolveHarnessDefaultModelLabel } from "../src/client/groups/GroupEditorModal.tsx";
import type {
  DesktopHarnessCatalogListener,
  DesktopHarnessIcon,
  DesktopHarnessOption,
  DesktopSurfacesAdapter,
} from "../src/client/desktop-surfaces/types.ts";

describe("createDesktopStores harnessCatalog lifecycle", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function makeAdapter(overrides: Partial<DesktopSurfacesAdapter> = {}) {
    const listeners = new Set<DesktopHarnessCatalogListener>();
    const subscribeHarnessCatalog = vi.fn((listener: DesktopHarnessCatalogListener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    });
    const onOpenGroupModal = vi.fn();
    const adapter: DesktopSurfacesAdapter = {
      locale: "en-US",
      colorScheme: "light",
      subscribeLocale: () => () => {},
      subscribeColorScheme: () => () => {},
      rpc: vi.fn(async () => ({ roles: [] })) as DesktopSurfacesAdapter["rpc"],
      subscribeGroupsChanged: () => () => {},
      listThreads: vi.fn(async () => []),
      subscribeHarnessCatalog,
      getWorkspaceRoots: () => [],
      openNativeThread: vi.fn(async () => {}),
      openRoleDraft: vi.fn(async () => {}),
      onOpenGroupModal,
      ...overrides,
    };
    return { adapter, listeners, subscribeHarnessCatalog, onOpenGroupModal };
  }

  it("enables Host attachment transfer while keeping Web-only workspace and remote media routes off", () => {
    vi.stubGlobal("__DESKTOP_CODEX_ICON_DATA_URL__", "");
    vi.stubGlobal("__DESKTOP_BUILTIN_ROLE_AVATARS__", {});

    const { adapter } = makeAdapter();
    const stores = createDesktopStores(adapter, { enablePolling: false });
    try {
      expect(hasCustomGroupRpcTransport()).toBe(true);
      expect(isGroupAttachmentsEnabled()).toBe(true);
      expect(canUploadGroupAttachments({})).toBe(true);
      expect(canUploadGroupAttachments({ remote: { attachments: true } })).toBe(false);
      expect(isGroupWorkspaceMediaEnabled()).toBe(false);
      expect(isGroupRemoteMediaEnabled()).toBe(false);
    } finally {
      stores.dispose();
    }
    expect(hasCustomGroupRpcTransport()).toBe(false);
    expect(isGroupWorkspaceMediaEnabled()).toBe(true);
    expect(isGroupRemoteMediaEnabled()).toBe(true);
  });

  it("defers catalog subscription until retained, streams updates, resets on client loss, and retries on modal reopen", async () => {
    vi.stubGlobal("__DESKTOP_CODEX_ICON_DATA_URL__", "data:image/svg+xml,<svg/>");
    vi.stubGlobal("__DESKTOP_BUILTIN_ROLE_AVATARS__", {});

    const { adapter, listeners, subscribeHarnessCatalog } = makeAdapter();
    const stores = createDesktopStores(adapter, { enablePolling: false });
    try {
      // Creating stores for the sidebar must not subscribe to Harness catalog discovery.
      expect(subscribeHarnessCatalog).not.toHaveBeenCalled();

      const release = stores.retainHarnessCatalog();
      expect(subscribeHarnessCatalog).toHaveBeenCalledTimes(1);
      const listener = [...listeners][0]!;

      const firstRequest = Promise.withResolvers<readonly DesktopHarnessOption[]>();
      const claudeIconStyle = {
        vector: {
          viewBox: "-0.6 -0.6 25.2 25.2",
          color: "#d97757",
          paths: [{ d: "M1 1h10v10H1z" }],
        },
      };
      listener.onRequest(firstRequest.promise);
      listener.onProgress(firstRequest.promise, [
        { id: "codex", name: "Codex", installed: true },
        {
          id: "claude-code",
          name: "Claude Code",
          installed: true,
          iconDataUrl: "data:image/png;base64,AAA",
          iconStyle: claudeIconStyle,
          models: [{ id: "claude-opus", label: "Claude Opus" }],
        },
      ]);

      expect(stores.harnessCatalog.getSnapshot()).toMatchObject({
        status: "loading",
        value: {
          groups: [{ id: "codex" }, { id: "claude-code", models: [{ id: "claude-opus" }] }],
        },
      });
      expect(harnessIconSources("claude-code")).toEqual({
        src: "data:image/png;base64,AAA",
        presentationUrl: "",
        presentation: claudeIconStyle,
      });

      // Reset clears options and Harness icons immediately (e.g. Host disconnect).
      listener.onReset();
      expect(stores.harnessCatalog.getSnapshot()).toMatchObject({
        status: "loading",
        value: { groups: [{ id: "codex" }] },
      });
      expect(harnessIconSources("claude-code").src).toBe("/harness-icons/claude-code");

      // Late completion of a pre-reset request must be ignored.
      firstRequest.resolve([
        { id: "codex", name: "Codex", installed: true },
        { id: "stale", name: "Stale", installed: true },
      ]);
      await Promise.resolve();
      expect(stores.harnessCatalog.getSnapshot().value?.groups.map(({ id }) => id)).toEqual([
        "codex",
      ]);

      // Opening the Create Group modal while already retained refreshes the subscription once.
      stores.groupStore.openCreateModal();
      expect(subscribeHarnessCatalog).toHaveBeenCalledTimes(2);
      expect(listeners.size).toBe(1);

      const secondRequest = Promise.resolve<readonly DesktopHarnessOption[]>([
        { id: "codex", name: "Codex", installed: true },
        { id: "zcode", name: "ZCode", installed: true },
      ]);
      [...listeners][0]!.onRequest(secondRequest);
      await vi.waitFor(() => {
        expect(stores.harnessCatalog.getSnapshot()).toMatchObject({
          status: "ready",
          value: { groups: [{ id: "codex" }, { id: "zcode" }] },
        });
      });

      release();
      expect(listeners.size).toBe(0);
    } finally {
      stores.dispose();
    }
  });

  it("does not double-subscribe when opening Create Group modal from an unretained sidebar", () => {
    vi.stubGlobal("__DESKTOP_CODEX_ICON_DATA_URL__", "");
    vi.stubGlobal("__DESKTOP_BUILTIN_ROLE_AVATARS__", {});

    let releaseModal: (() => void) | undefined;
    const { adapter, subscribeHarnessCatalog } = makeAdapter({
      onOpenGroupModal: () => {
        releaseModal = stores.retainHarnessCatalog();
      },
    });
    const stores = createDesktopStores(adapter, { enablePolling: false });
    try {
      stores.groupStore.openCreateModal();
      expect(subscribeHarnessCatalog).toHaveBeenCalledTimes(1);
    } finally {
      releaseModal?.();
      stores.dispose();
    }
  });

  it("keeps ready status during refreshRoles and ignores stale out-of-order responses", async () => {
    vi.stubGlobal("__DESKTOP_CODEX_ICON_DATA_URL__", "");
    vi.stubGlobal("__DESKTOP_BUILTIN_ROLE_AVATARS__", {});

    const initialRole = {
      slug: "architect",
      name: "Architect",
      description: "v1",
      avatar: "builtin:otter-01",
      accentColor: "stone",
      harnessId: "codex",
      instructions: "v1",
      filePath: "/tmp/roles/architect.md",
      updatedAt: 1,
    };
    const latestRole = { ...initialRole, name: "Architect v2", updatedAt: 2 };
    const staleRole = { ...initialRole, name: "Architect stale", updatedAt: 3 };

    const pending: Array<PromiseWithResolvers<{ roles: (typeof initialRole)[] }>> = [];
    const rpc = vi.fn(() => {
      const deferred = Promise.withResolvers<{ roles: (typeof initialRole)[] }>();
      pending.push(deferred);
      return deferred.promise;
    }) as DesktopSurfacesAdapter["rpc"];

    const { adapter } = makeAdapter({ rpc });
    const stores = createDesktopStores(adapter, { enablePolling: false });
    try {
      // Initial load settles to ready.
      expect(stores.rolesStore.getSnapshot().status).toBe("loading");
      pending[0]!.resolve({ roles: [initialRole] });
      await vi.waitFor(() => {
        expect(stores.rolesStore.getSnapshot().status).toBe("ready");
      });

      const observedStatuses: string[] = [];
      const unsub = stores.rolesStore.subscribe(() => {
        observedStatuses.push(stores.rolesStore.getSnapshot().status);
      });

      // Trigger two overlapping refreshes: slow first, fast second.
      const slowRefresh = stores.refreshRoles();
      expect(stores.rolesStore.getSnapshot().status).toBe("ready");
      const fastRefresh = stores.refreshRoles();
      expect(stores.rolesStore.getSnapshot().status).toBe("ready");

      pending[2]!.resolve({ roles: [latestRole] });
      await fastRefresh;
      expect(stores.rolesStore.getSnapshot()).toMatchObject({
        status: "ready",
        roles: [latestRole],
      });

      // Stale response resolving late must not overwrite the newer ready list.
      pending[1]!.resolve({ roles: [staleRole] });
      await slowRefresh;
      expect(stores.rolesStore.getSnapshot()).toMatchObject({
        status: "ready",
        roles: [latestRole],
      });
      expect(observedStatuses).not.toContain("loading");

      // A stale failure must also not flip the newer ready state to error.
      const failingSlow = stores.refreshRoles();
      const succeedingFast = stores.refreshRoles();
      pending[4]!.resolve({ roles: [latestRole] });
      await succeedingFast;
      pending[3]!.reject(new Error("stale timeout"));
      await expect(failingSlow).rejects.toThrow("stale timeout");
      expect(stores.rolesStore.getSnapshot()).toMatchObject({
        status: "ready",
        error: null,
        roles: [latestRole],
      });

      unsub();
    } finally {
      stores.dispose();
    }
  });

  it("propagates concrete per-Harness default models on Desktop and excludes black-box defaults", async () => {
    vi.stubGlobal("__DESKTOP_CODEX_ICON_DATA_URL__", "");
    vi.stubGlobal("__DESKTOP_BUILTIN_ROLE_AVATARS__", {});

    const { adapter, listeners } = makeAdapter();
    const stores = createDesktopStores(adapter, { enablePolling: false });
    const release = stores.retainHarnessCatalog();
    try {
      const listener = [...listeners][0]!;
      const request = Promise.resolve<readonly DesktopHarnessOption[]>([
        {
          id: "codex",
          name: "Codex",
          installed: true,
          models: [
            {
              id: "gpt-5.4",
              label: "GPT-5.4",
              fastModel: "gpt-5.4\u001fpriority",
              ultrafastModel: "gpt-5.4\u001fultrafast",
            },
            { id: "o3", label: "o3", isDefault: true },
          ],
        },
        {
          id: "pi",
          name: "Pi",
          installed: true,
          models: [{ id: "sonnet-4", label: "Claude Sonnet 4", isDefault: true }],
        },
        {
          id: "claude-code",
          name: "Claude Code",
          installed: true,
          models: [
            { id: "default", label: "Default", isDefault: true },
            { id: "opus", label: "Claude Opus" },
          ],
        },
        {
          id: "antigravity",
          name: "Antigravity CLI",
          installed: true,
          models: [{ id: "gemini-3.1-pro", label: "Gemini 3.1 Pro", isDefault: true }],
        },
      ]);
      listener.onRequest(request);
      await vi.waitFor(() => {
        expect(stores.harnessCatalog.getSnapshot().status).toBe("ready");
      });

      const groups = stores.harnessCatalog.getSnapshot().value?.groups ?? [];
      const byId = new Map(groups.map((group) => [group.id, group]));
      expect(byId.get("codex")).toMatchObject({
        defaultModelId: "o3",
        defaultModelLabel: "o3",
      });
      expect(byId.get("codex")?.models[0]).toMatchObject({
        fastModel: "gpt-5.4\u001fpriority",
        ultrafastModel: "gpt-5.4\u001fultrafast",
      });
      expect(byId.get("pi")).toMatchObject({
        defaultModelId: "sonnet-4",
        defaultModelLabel: "Claude Sonnet 4",
      });
      expect(byId.get("claude-code")?.defaultModelId).toBeUndefined();
      expect(byId.get("claude-code")?.defaultModelLabel).toBeUndefined();
      expect(byId.get("antigravity")?.defaultModelId).toBeUndefined();
      expect(byId.get("antigravity")?.defaultModelLabel).toBeUndefined();

      expect(resolveHarnessDefaultModelLabel(byId.get("codex")!)).toBe("o3");
      expect(resolveHarnessDefaultModelLabel(byId.get("pi")!)).toBe("Claude Sonnet 4");
      expect(resolveHarnessDefaultModelLabel(byId.get("claude-code")!)).toBeUndefined();
      expect(resolveHarnessDefaultModelLabel(byId.get("antigravity")!)).toBeUndefined();
    } finally {
      release();
      stores.dispose();
    }
  });

  it("prefers a later plugin icon over a retained catalog icon and keeps catalog-only icons readable", async () => {
    vi.stubGlobal("__DESKTOP_CODEX_ICON_DATA_URL__", "");
    vi.stubGlobal("__DESKTOP_BUILTIN_ROLE_AVATARS__", {});

    const { adapter, listeners } = makeAdapter();
    let currentIcons: DesktopHarnessIcon[] = [];
    const iconListeners = new Set<() => void>();
    adapter.getHarnessIcons = () => currentIcons;
    adapter.subscribeHarnessIcons = (listener) => {
      iconListeners.add(listener);
      return () => iconListeners.delete(listener);
    };
    const stores = createDesktopStores(adapter, { enablePolling: false });
    try {
      const release = stores.retainHarnessCatalog();
      [...listeners][0]!.onRequest(
        Promise.resolve([
          { id: "harness-a", name: "A", installed: true, iconDataUrl: "data:image/png;base64,A" },
          { id: "harness-c", name: "C", installed: true, iconDataUrl: "data:image/png;base64,C" },
        ] as readonly DesktopHarnessOption[]),
      );
      await vi.waitFor(() => {
        expect(harnessIconSources("harness-a").src).toBe("data:image/png;base64,A");
      });
      release();
      expect(listeners.size).toBe(0);

      currentIcons = [{ id: "harness-a", iconDataUrl: "data:image/png;base64,B" }];
      for (const listener of iconListeners) listener();

      expect(harnessIconSources("harness-a").src).toBe("data:image/png;base64,B");
      expect(harnessIconSources("harness-c").src).toBe("data:image/png;base64,C");
    } finally {
      stores.dispose();
    }
  });

  it("publishes plugin Harness icons and vector presentation to sidebar stores without retaining the catalog", () => {
    vi.stubGlobal("__DESKTOP_CODEX_ICON_DATA_URL__", "data:image/png;base64,CODEX");
    vi.stubGlobal("__DESKTOP_BUILTIN_ROLE_AVATARS__", {});

    const claudeStyle = {
      vector: {
        viewBox: "0 0 24 24",
        color: "#d97757",
        paths: [{ d: "M0 0h24v24H0z" }],
      },
    } as const;
    let currentIcons: DesktopHarnessIcon[] = [
      { id: "zcode", iconDataUrl: "data:image/svg+xml;base64,ZCODE" },
    ];
    const iconListeners = new Set<() => void>();
    const { adapter, subscribeHarnessCatalog } = makeAdapter({
      getHarnessIcons: () => currentIcons,
      subscribeHarnessIcons: (listener) => {
        iconListeners.add(listener);
        return () => iconListeners.delete(listener);
      },
    });
    const notifications: number[] = [];
    const unsubscribeSources = subscribeHarnessIconSources(() => {
      notifications.push(harnessIconSourcesVersion());
    });
    const stores = createDesktopStores(adapter, { enablePolling: false });
    try {
      expect(subscribeHarnessCatalog).not.toHaveBeenCalled();
      expect(harnessIconSources("codex")).toEqual({
        src: "data:image/png;base64,CODEX",
        presentationUrl: "",
      });
      expect(harnessIconSources("zcode")).toEqual({
        src: "data:image/svg+xml;base64,ZCODE",
        presentationUrl: "",
      });
      expect(harnessIconSources("claude-code").src).toBe("/harness-icons/claude-code");

      const beforeCount = notifications.length;
      currentIcons = [
        { id: "zcode", iconDataUrl: "data:image/svg+xml;base64,ZCODE" },
        {
          id: "claude-code",
          iconDataUrl: "data:image/svg+xml;base64,CLAUDE",
          iconStyle: claudeStyle,
        },
      ];
      for (const listener of iconListeners) listener();

      expect(notifications.length).toBeGreaterThan(beforeCount);
      expect(harnessIconSources("claude-code")).toEqual({
        src: "data:image/svg+xml;base64,CLAUDE",
        presentationUrl: "",
        presentation: claudeStyle,
      });
      expect(subscribeHarnessCatalog).not.toHaveBeenCalled();
    } finally {
      stores.dispose();
      unsubscribeSources();
      expect(iconListeners.size).toBe(0);
    }
  });

  it("loads model catalog, executes member handoff with seat rebind, interrupts member turns, and syncs group panel read state", async () => {
    vi.stubGlobal("__DESKTOP_CODEX_ICON_DATA_URL__", "");
    vi.stubGlobal("__DESKTOP_BUILTIN_ROLE_AVATARS__", {});

    const rpc = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "codexhost/roles/list") return { roles: [] };
      if (method === "thread/read") {
        if (params?.threadId === "t-paginated") {
          throw Object.assign(new Error("Paginated External Threads require thread/turns/list"), {
            code: -32602,
          });
        }
        return { thread: { turns: [{ id: "turn-from-read", status: "inProgress" }] } };
      }
      if (method === "thread/turns/list") {
        return { data: [{ id: "turn-from-list", status: "running" }] };
      }
      if (method === "turn/interrupt") return {};
      return {};
    }) as DesktopSurfacesAdapter["rpc"];

    const handoffThread = vi.fn(async () => ({
      threadId: "t-new" as never,
      handoff: {
        sourceThreadId: "t-old" as never,
        sourceHarnessId: "codex" as never,
        targetHarnessId: "claude-code" as never,
        totalTurns: 2,
        boundaryTurnNumber: 2,
        includedTurnNumbers: [1, 2],
        omittedTurns: 0,
        preview: "handoff",
        createdAtMs: 1,
      },
      reboundGroups: [
        {
          roomId: "11111111-1111-4111-8111-111111111111",
          roomTitle: "Room A",
          memberId: "22222222-2222-4222-8222-222222222222",
          displayName: "Codex",
        },
      ],
    }));

    const { adapter, listeners } = makeAdapter({ rpc, handoffThread });
    const stores = createDesktopStores(adapter, { enablePolling: false });
    try {
      const catalogPromise = stores.loadModelCatalog();
      expect(listeners.size).toBe(1);
      [...listeners][0]!.onRequest(
        Promise.resolve([
          {
            id: "codex",
            name: "Codex",
            installed: true,
            models: [{ id: "gpt-5.4", label: "GPT-5.4", isDefault: true }],
          },
        ]),
      );
      const catalog = await catalogPromise;
      expect(catalog.groups.map((g) => g.id)).toEqual(["codex"]);

      const handoffSpy = vi.spyOn(stores.groupStore, "handleThreadHandoff");
      const handoffResult = await stores.handoffMember!({
        roomId: "11111111-1111-4111-8111-111111111111",
        member: {
          memberId: "22222222-2222-4222-8222-222222222222",
          threadId: "t-old",
          handle: "codex",
          displayName: "Codex",
          harnessId: "codex",
          status: "active",
          joinedAtSeq: 0,
          lastDeliveredSeq: 0,
          lastRosterVersion: 1,
          lastMemoryVersion: 0,
          createdAt: "2026-01-01T00:00:00.000Z",
        } as never,
        targetHarnessId: "claude-code",
        targetHarnessLabel: "Claude Code",
        targetModel: "claude-opus",
      });
      expect(handoffThread).toHaveBeenCalledWith({
        sourceThreadId: "t-old",
        targetHarnessId: "claude-code",
        targetModel: "claude-opus",
        rebindGroupMembers: true,
        expectedGroupMember: {
          roomId: "11111111-1111-4111-8111-111111111111",
          memberId: "22222222-2222-4222-8222-222222222222",
        },
      });
      expect(handoffResult).toEqual({ targetSessionId: "t-new", rebound: true });
      expect(handoffSpy).toHaveBeenCalledWith(
        "t-old",
        "t-new",
        expect.arrayContaining([
          expect.objectContaining({ roomId: "11111111-1111-4111-8111-111111111111" }),
        ]),
        "claude-code",
      );

      // Direct turnId interrupt (from steerTargets) skips thread/read.
      await expect(
        stores.stopMemberTurn({
          roomId: "r-1",
          memberId: "m-1",
          threadId: "t-direct",
          expectedTurnId: "turn-direct",
        }),
      ).resolves.toBe(true);
      expect(rpc).toHaveBeenCalledWith("turn/interrupt", {
        threadId: "t-direct",
        turnId: "turn-direct",
      });

      // Fallback via thread/read for official/non-paginated thread.
      await expect(
        stores.stopMemberTurn({ roomId: "r-1", memberId: "m-1", threadId: "t-official" }),
      ).resolves.toBe(true);
      expect(rpc).toHaveBeenCalledWith("turn/interrupt", {
        threadId: "t-official",
        turnId: "turn-from-read",
      });

      // Fallback via thread/turns/list for paginated external thread.
      await expect(
        stores.stopMemberTurn({ roomId: "r-1", memberId: "m-1", threadId: "t-paginated" }),
      ).resolves.toBe(true);
      expect(rpc).toHaveBeenCalledWith("turn/interrupt", {
        threadId: "t-paginated",
        turnId: "turn-from-list",
      });

      // Panel active transitions notify groupStore.handleGroupPanelActive exactly once per change.
      const panelActiveSpy = vi.spyOn(stores.groupStore, "handleGroupPanelActive");
      stores.setGroupPanelActive(true);
      stores.setGroupPanelActive(true);
      stores.setGroupPanelActive(false);
      expect(panelActiveSpy.mock.calls).toEqual([[true], [false]]);
    } finally {
      stores.dispose();
    }
  });
});
