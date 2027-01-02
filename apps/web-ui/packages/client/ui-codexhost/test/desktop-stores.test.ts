// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  GROUP_ATTACHMENT_RPC_MAX_BYTES,
  GROUPS_OPEN_LOCAL_FILE_METHOD,
  GROUPS_READ_ATTACHMENT_IMAGE_METHOD,
  GROUPS_UPDATE_MEMBER_METHOD,
  GROUPS_UPLOAD_ATTACHMENT_METHOD,
  type GroupRoom,
} from "@codexhost/shared-contracts";
import {
  groupAvatarUrl,
  harnessIconSources,
  harnessIconSourcesVersion,
  markPreOptimizedImageFile,
  subscribeHarnessIconSources,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  GROUPS_GET_METHOD,
  GROUPS_LIST_INTERACTIONS_METHOD,
  GROUPS_LIST_METHOD,
  GROUPS_RESPOND_INTERACTION_METHOD,
} from "@codexhost/shared-contracts/group-chat";
import { encodeClientInteractionResult } from "../src/client/desktop-surfaces/interactions.ts";
import { createDesktopStores } from "../src/client/desktop-surfaces/stores.ts";
import { isPendingQuestionLike } from "../src/client/shared/PendingInteractionBody.tsx";
import {
  GroupRequestError,
  bytesToBase64,
  isGroupAttachmentsEnabled,
  setGroupRpcTransport,
  uploadGroupAttachment,
} from "../src/client/groups/api.ts";
import {
  clearGroupAttachmentImageCache,
  configureGroupAttachmentImageCacheLimits,
  getGroupAttachmentImageCacheStats,
  loadGroupAttachmentImage,
  loadGroupAttachmentOriginalImage,
  peekGroupAttachmentImage,
  retainGroupAttachmentImage,
} from "../src/client/groups/attachment-images.ts";
import { GroupTimelineRow } from "../src/client/groups/GroupTimelineRow.tsx";
import {
  clearControlledImageThumbnailCache,
  resetControlledImageViewportObservers,
  sharedPersistentThumbnailStore,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { AgentMessageMarkdown } from "../src/client/groups/GroupMessageMarkdown.tsx";
import { resolveHarnessDefaultModelLabel } from "../src/client/groups/GroupEditorModal.tsx";
import { isRoleAvatarUploadEnabled } from "../src/client/roles/api.ts";
import type {
  DesktopHarnessCatalogListener,
  DesktopHarnessIcon,
  DesktopHarnessOption,
  DesktopSurfacesAdapter,
} from "../src/client/desktop-surfaces/types.ts";

describe("createDesktopStores harnessCatalog lifecycle", () => {
  afterEach(() => {
    clearGroupAttachmentImageCache();
    clearControlledImageThumbnailCache();
    resetControlledImageViewportObservers();
    configureGroupAttachmentImageCacheLimits();
    setGroupRpcTransport(undefined);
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

  it("hydrates interactive group questions via groups/interactions/list with unique keys and clears pending on respond", async () => {
    vi.stubGlobal("__DESKTOP_CODEX_ICON_DATA_URL__", "");
    vi.stubGlobal("__DESKTOP_BUILTIN_ROLE_AVATARS__", {});

    const roomId = "11111111-1111-4111-8111-111111111111";
    const memberId = "22222222-2222-4222-8222-222222222222";
    const threadId = "thread-q1";
    const room = {
      roomId,
      title: "Design Room",
      defaultCwd: "/workspace",
      unmentionedPolicy: "none",
      allowAgentMentions: true,
      maxAgentHops: 10,
      lastSeq: 1,
      rosterVersion: 1,
      memoryVersion: 0,
      humanEpoch: 1,
      relayPaused: false,
      pinned: false,
      createdAt: "2026-12-08T00:00:00.000Z",
      updatedAt: "2026-12-08T00:00:00.000Z",
      members: [
        {
          memberId,
          threadId,
          handle: "designer",
          displayName: "Designer",
          harnessId: "codex",
          status: "active",
          joinedAtSeq: 0,
          lastDeliveredSeq: 0,
          lastRosterVersion: 1,
          lastMemoryVersion: 0,
          createdAt: "2026-12-08T00:00:00.000Z",
        },
      ],
    };

    let currentInteractions: unknown[] = [
      {
        memberId,
        threadId,
        epoch: "epoch-1",
        interaction: {
          requestId: "req-1",
          threadId,
          kind: "question",
          interaction: {
            type: "question",
            title: "Layout Choice",
            questions: [
              {
                type: "choice",
                id: "q1",
                prompt: "Which layout?",
                multiple: true,
                allowOther: true,
                options: [
                  { value: "A", label: "Compact", description: "Tight spacing" },
                  { value: "B", label: "Airy" },
                ],
              },
            ],
          },
          request: { method: "request_user_input_async", params: {} },
        },
      },
    ];

    const respondCalls: Array<Record<string, unknown>> = [];
    const rpc = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === GROUPS_LIST_METHOD) return { rooms: [room] };
      if (method === GROUPS_GET_METHOD) return { room, messages: [], hasMore: false };
      if (method === GROUPS_LIST_INTERACTIONS_METHOD) {
        return { roomId, interactions: currentInteractions };
      }
      if (method === GROUPS_RESPOND_INTERACTION_METHOD) {
        respondCalls.push(params ?? {});
        currentInteractions = [];
        return { resolved: true };
      }
      return { roles: [] };
    }) as DesktopSurfacesAdapter["rpc"];

    const listThreads = vi.fn(async () => [
      {
        id: threadId,
        title: "Designer",
        cwd: "/workspace",
        updatedAt: 1,
        running: false,
        pendingInteractionKind: "question" as const,
      },
    ]);

    const { adapter } = makeAdapter({ rpc, listThreads });
    const stores = createDesktopStores(adapter, { enablePolling: false });
    const release = stores.enterInteractiveSurface();
    try {
      await stores.groupStore.loadRooms();
      stores.groupStore.openRoom(roomId);
      stores.setGroupPanelActive(true);

      await vi.waitFor(() => {
        const pending = stores.sessionStatus
          .getSnapshot()
          .get(threadId as never)?.pendingInteraction;
        expect(isPendingQuestionLike(pending)).toBe(true);
      });

      const firstPending = stores.sessionStatus
        .getSnapshot()
        .get(threadId as never)?.pendingInteraction;
      expect(isPendingQuestionLike(firstPending)).toBe(true);
      if (!isPendingQuestionLike(firstPending)) return;
      expect(firstPending.key).toBe(`desktop:${threadId}:epoch-1:req-1`);
      expect(firstPending.questions[0]).toMatchObject({
        id: "q1",
        header: "Layout Choice",
        question: "Which layout?",
        multiSelect: true,
        allowOther: true,
      });

      await firstPending.answer({
        answers: [{ id: "q1", selected: ["Compact"], custom: "Extra note" }],
      });
      expect(respondCalls).toEqual([
        {
          roomId,
          memberId,
          requestId: "req-1",
          epoch: "epoch-1",
          result: { answers: { q1: { answers: ["Compact", "Extra note"] } } },
        },
      ]);
      // Strict RPC serializers (e.g. Codex Desktop capnweb) reject null-prototype objects.
      const encodedAnswers = (respondCalls[0]?.result as { answers?: unknown } | undefined)
        ?.answers;
      expect(Object.getPrototypeOf(encodedAnswers)).toBe(Object.prototype);
      // Must be cleared immediately without flashing back to a non-interactive stub.
      expect(
        stores.sessionStatus.getSnapshot().get(threadId as never)?.pendingInteraction,
      ).toBeUndefined();

      // A consecutive question on the same thread gets a distinct key.
      currentInteractions = [
        {
          memberId,
          threadId,
          epoch: "epoch-1",
          interaction: {
            requestId: "req-2",
            threadId,
            kind: "question",
            interaction: {
              type: "question",
              questions: [{ type: "text", id: "q2", prompt: "Second question?" }],
            },
            request: { method: "item/tool/requestUserInput", params: {} },
          },
        },
      ];
      await stores.refreshThreadsAndWorkspaces();
      await vi.waitFor(() => {
        const nextPending = stores.sessionStatus
          .getSnapshot()
          .get(threadId as never)?.pendingInteraction;
        expect(isPendingQuestionLike(nextPending) && nextPending.key).toBe(
          `desktop:${threadId}:epoch-1:req-2`,
        );
      });
    } finally {
      release();
      stores.dispose();
    }
  });

  it("encodes Desktop interaction results as strict Object.prototype plain objects without __proto__ pollution", () => {
    const assertPlainObjectTree = (value: unknown): void => {
      if (value === null || typeof value !== "object") return;
      if (Array.isArray(value)) {
        for (const item of value) assertPlainObjectTree(item);
        return;
      }
      if (Object.getPrototypeOf(value) !== Object.prototype) {
        let repr: string;
        try {
          repr = `${String(value)}`;
        } catch {
          repr = "(couldn't stringify value)";
        }
        throw new TypeError(`Cannot serialize value: ${repr}`);
      }
      for (const key of Object.keys(value)) {
        assertPlainObjectTree((value as Record<string, unknown>)[key]);
      }
    };

    const questionInteraction = {
      requestId: "req-proto",
      threadId: "thread-proto",
      kind: "question" as const,
      interaction: {
        type: "question" as const,
        questions: [
          {
            type: "choice" as const,
            id: "__proto__",
            prompt: "Proto key?",
            multiple: false,
            allowOther: false,
            options: [{ value: "A", label: "A" }],
          },
          {
            type: "text" as const,
            id: "constructor",
            prompt: "Constructor key?",
          },
        ],
      },
      request: { method: "request_user_input_async", params: {} },
    };

    const encodedQuestion = encodeClientInteractionResult(questionInteraction, {
      answers: [
        { id: "__proto__", selected: ["A"] },
        { id: "constructor", selected: [], custom: "safe" },
      ],
    });
    expect(() => assertPlainObjectTree(encodedQuestion)).not.toThrow();
    const answersMap = encodedQuestion.answers as Record<string, { answers: string[] }>;
    expect(Object.getPrototypeOf(answersMap)).toBe(Object.prototype);
    expect(Object.hasOwn(answersMap, "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(answersMap, "__proto__")).toMatchObject({
      value: { answers: ["A"] },
      enumerable: true,
      writable: true,
      configurable: true,
    });
    expect(answersMap.constructor).toEqual({ answers: ["safe"] });
    expect(Object.hasOwn(Object.prototype, "answers")).toBe(false);

    // Dismissals and approval results must also stay strictly plain-object serializable.
    expect(() =>
      assertPlainObjectTree(encodeClientInteractionResult(questionInteraction, null)),
    ).not.toThrow();
    expect(() =>
      assertPlainObjectTree(
        encodeClientInteractionResult(
          {
            ...questionInteraction,
            request: { method: "mcpServer/elicitation/request", params: {} },
          },
          null,
        ),
      ),
    ).not.toThrow();
    expect(() =>
      assertPlainObjectTree(
        encodeClientInteractionResult(
          {
            requestId: "req-approve",
            threadId: "thread-proto",
            kind: "approval",
            interaction: {
              type: "approval",
              title: "Run command",
              actions: [
                { id: "accept", label: "Allow", effect: "allowOnce" },
                { id: "decline", label: "Deny", effect: "deny" },
              ],
            },
            request: { method: "item/commandExecution/requestApproval", params: {} },
          },
          { answers: [{ id: "approval", selected: ["Allow"] }] },
        ),
      ),
    ).not.toThrow();
  });

  it("gracefully falls back to legacy non-interactive stubs when Host returns -32601 for groups/interactions/list", async () => {
    vi.stubGlobal("__DESKTOP_CODEX_ICON_DATA_URL__", "");
    vi.stubGlobal("__DESKTOP_BUILTIN_ROLE_AVATARS__", {});

    const roomId = "33333333-3333-4333-8333-333333333333";
    const threadId = "thread-legacy";
    const room = {
      roomId,
      title: "Legacy Room",
      defaultCwd: "/workspace",
      unmentionedPolicy: "none",
      allowAgentMentions: true,
      maxAgentHops: 10,
      lastSeq: 1,
      rosterVersion: 1,
      memoryVersion: 0,
      humanEpoch: 1,
      relayPaused: false,
      pinned: false,
      createdAt: "2026-12-08T00:00:00.000Z",
      updatedAt: "2026-12-08T00:00:00.000Z",
      members: [],
    };
    let listInteractionsCalls = 0;
    const rpc = vi.fn(async (method: string) => {
      if (method === GROUPS_LIST_METHOD) return { rooms: [room] };
      if (method === GROUPS_GET_METHOD) return { room, messages: [], hasMore: false };
      if (method === GROUPS_LIST_INTERACTIONS_METHOD) {
        listInteractionsCalls += 1;
        const err = new Error("Method not found") as Error & { code: number };
        err.code = -32601;
        throw err;
      }
      return { roles: [] };
    }) as DesktopSurfacesAdapter["rpc"];

    const listThreads = vi.fn(async () => [
      {
        id: threadId,
        title: "Legacy Member",
        cwd: "/workspace",
        updatedAt: 1,
        running: false,
        pendingInteractionKind: "question" as const,
      },
    ]);

    const { adapter } = makeAdapter({ rpc, listThreads });
    const stores = createDesktopStores(adapter, { enablePolling: false });
    const release = stores.enterInteractiveSurface();
    try {
      await stores.groupStore.loadRooms();
      stores.groupStore.openRoom(roomId);
      stores.setGroupPanelActive(true);

      await vi.waitFor(() => {
        expect(listInteractionsCalls).toBe(1);
      });
      await stores.refreshThreadsAndWorkspaces();
      // Should not retry the unsupported RPC after -32601 and must keep the legacy stub intact.
      expect(listInteractionsCalls).toBe(1);
      const stub = stores.sessionStatus.getSnapshot().get(threadId as never)?.pendingInteraction;
      expect(stub).toMatchObject({
        key: `desktop:${threadId}:question`,
        kind: "question",
      });
      expect(isPendingQuestionLike(stub)).toBe(false);
    } finally {
      release();
      stores.dispose();
    }
  });

  it("preserves native Codex approval stubs and remote member stubs when groups/interactions/list returns empty", async () => {
    vi.stubGlobal("__DESKTOP_CODEX_ICON_DATA_URL__", "");
    vi.stubGlobal("__DESKTOP_BUILTIN_ROLE_AVATARS__", {});

    const roomId = "44444444-4444-4444-8444-444444444444";
    const codexApprovalThread = "thread-codex-approval";
    const codexQuestionThread = "thread-codex-question";
    const externalApprovalThread = "thread-external-approval";
    const remoteQuestionThread = "thread-remote-question";
    const room = {
      roomId,
      title: "Mixed Stub Room",
      defaultCwd: "/workspace",
      unmentionedPolicy: "none",
      allowAgentMentions: true,
      maxAgentHops: 10,
      lastSeq: 1,
      rosterVersion: 1,
      memoryVersion: 0,
      humanEpoch: 1,
      relayPaused: false,
      pinned: false,
      createdAt: "2026-12-08T00:00:00.000Z",
      updatedAt: "2026-12-08T00:00:00.000Z",
      members: [
        {
          memberId: "m-codex-approval",
          threadId: codexApprovalThread,
          handle: "codex-a",
          displayName: "Codex A",
          harnessId: "codex",
          status: "active",
          joinedAtSeq: 0,
          lastDeliveredSeq: 0,
          lastRosterVersion: 1,
          createdAt: "2026-12-08T00:00:00.000Z",
        },
        {
          memberId: "m-codex-question",
          threadId: codexQuestionThread,
          handle: "codex-q",
          displayName: "Codex Q",
          harnessId: "codex",
          status: "active",
          joinedAtSeq: 0,
          lastDeliveredSeq: 0,
          lastRosterVersion: 1,
          createdAt: "2026-12-08T00:00:00.000Z",
        },
        {
          memberId: "m-ext-approval",
          threadId: externalApprovalThread,
          handle: "claude",
          displayName: "Claude",
          harnessId: "claude-code",
          status: "active",
          joinedAtSeq: 0,
          lastDeliveredSeq: 0,
          lastRosterVersion: 1,
          createdAt: "2026-12-08T00:00:00.000Z",
        },
        {
          memberId: "m-remote-question",
          threadId: remoteQuestionThread,
          hostId: "remote-peer:peer-1",
          handle: "remote",
          displayName: "Remote",
          harnessId: "claude-code",
          status: "active",
          joinedAtSeq: 0,
          lastDeliveredSeq: 0,
          lastRosterVersion: 1,
          createdAt: "2026-12-08T00:00:00.000Z",
        },
      ],
    };

    const rpc = vi.fn(async (method: string) => {
      if (method === GROUPS_LIST_METHOD) return { rooms: [room] };
      if (method === GROUPS_GET_METHOD) return { room, messages: [], hasMore: false };
      if (method === GROUPS_LIST_INTERACTIONS_METHOD) return { roomId, interactions: [] };
      return { roles: [] };
    }) as DesktopSurfacesAdapter["rpc"];

    const listThreads = vi.fn(async () => [
      {
        id: codexApprovalThread,
        title: "Codex A",
        cwd: "/workspace",
        updatedAt: 1,
        running: true,
        pendingInteractionKind: "approval" as const,
      },
      {
        id: codexQuestionThread,
        title: "Codex Q",
        cwd: "/workspace",
        updatedAt: 1,
        running: true,
        pendingInteractionKind: "question" as const,
      },
      {
        id: externalApprovalThread,
        title: "Claude",
        cwd: "/workspace",
        updatedAt: 1,
        running: true,
        pendingInteractionKind: "approval" as const,
      },
      {
        id: remoteQuestionThread,
        title: "Remote",
        cwd: "/workspace",
        updatedAt: 1,
        running: true,
        pendingInteractionKind: "question" as const,
      },
    ]);

    const { adapter } = makeAdapter({ rpc, listThreads });
    const stores = createDesktopStores(adapter, { enablePolling: false });
    const release = stores.enterInteractiveSurface();
    try {
      await stores.groupStore.loadRooms();
      stores.groupStore.openRoom(roomId);
      stores.setGroupPanelActive(true);

      await vi.waitFor(() => {
        expect(rpc).toHaveBeenCalledWith(GROUPS_LIST_INTERACTIONS_METHOD, { roomId });
      });
      await stores.refreshThreadsAndWorkspaces();

      const snap = stores.sessionStatus.getSnapshot();
      // Native Codex approval stub and remote member stub remain visible.
      expect(snap.get(codexApprovalThread as never)?.pendingInteraction).toMatchObject({
        key: `desktop:${codexApprovalThread}:approval`,
        kind: "approval",
      });
      expect(snap.get(remoteQuestionThread as never)?.pendingInteraction).toMatchObject({
        key: `desktop:${remoteQuestionThread}:question`,
        kind: "question",
      });
      // Authoritatively-covered local question / external approval stubs are suppressed.
      expect(snap.get(codexQuestionThread as never)?.pendingInteraction).toBeUndefined();
      expect(snap.get(externalApprovalThread as never)?.pendingInteraction).toBeUndefined();
    } finally {
      release();
      stores.dispose();
    }
  });

  it("registers and cleans up the inlined built-in group avatar URL resolver on Desktop", () => {
    vi.stubGlobal("__DESKTOP_CODEX_ICON_DATA_URL__", "");
    vi.stubGlobal("__DESKTOP_BUILTIN_ROLE_AVATARS__", {});
    vi.stubGlobal("__DESKTOP_BUILTIN_GROUP_AVATARS__", {
      "otter-core-dev": "data:image/webp;base64,OTTER",
      "studio-core-dev": "data:image/webp;base64,STUDIO",
    });

    const { adapter } = makeAdapter();
    const stores = createDesktopStores(adapter, { enablePolling: false });
    try {
      expect(groupAvatarUrl("builtin:otter-core-dev")).toBe("data:image/webp;base64,OTTER");
      expect(groupAvatarUrl("builtin:studio-core-dev")).toBe("data:image/webp;base64,STUDIO");
      expect(groupAvatarUrl("builtin:unknown-preset")).toBe("");
      expect(groupAvatarUrl("mosaic")).toBe("");
    } finally {
      stores.dispose();
    }

    // After disposal, URL resolution falls back to the standard Web relative path.
    expect(groupAvatarUrl("builtin:otter-core-dev")).toBe(
      "group-avatars/builtin/otter-core-dev.webp?v=1",
    );
  });

  it("enables group attachments while keeping role avatar upload disabled, and routes Desktop openFile to GROUPS_OPEN_LOCAL_FILE_METHOD", async () => {
    vi.stubGlobal("__DESKTOP_CODEX_ICON_DATA_URL__", "");
    vi.stubGlobal("__DESKTOP_BUILTIN_ROLE_AVATARS__", {});

    const room: GroupRoom = {
      roomId: "11111111-1111-4111-8111-111111111111",
      title: "Desktop Room",
      defaultCwd: "/workspace/default",
      unmentionedPolicy: "none",
      allowAgentMentions: true,
      maxAgentHops: 5,
      rosterVersion: 1,
      memoryVersion: 0,
      humanEpoch: 0,
      relayPaused: false,
      pinned: false,
      createdAt: "2026-06-01T10:00:00.000Z",
      updatedAt: "2026-06-01T10:00:00.000Z",
      lastSeq: 1,
      members: [],
    };
    const rpc = vi.fn(async (method: string) => {
      if (method === "codexhost/roles/list") return { roles: [] };
      if (method === GROUPS_OPEN_LOCAL_FILE_METHOD) return { opened: true };
      return {};
    }) as DesktopSurfacesAdapter["rpc"];

    const { adapter } = makeAdapter({
      rpc,
      listThreads: vi.fn(async () => [
        {
          id: "thread-member-1",
          title: "Member",
          cwd: "/workspace/member-wt",
          updatedAt: 1,
          running: false,
        },
      ]),
    });
    const stores = createDesktopStores(adapter, { enablePolling: false });
    try {
      expect(isGroupAttachmentsEnabled()).toBe(true);
      expect(isRoleAvatarUploadEnabled()).toBe(false);

      stores.groupStore.store.update((draft) => {
        draft.rooms = [room];
        draft.activeRoomId = room.roomId;
        draft.listStatus = "ready";
      });
      await stores.refreshThreadsAndWorkspaces();

      // Relative path resolves against member thread cwd and passes line number.
      await stores.openFile("src/app.ts", { threadId: "thread-member-1", line: 42 });
      expect(rpc).toHaveBeenCalledWith(GROUPS_OPEN_LOCAL_FILE_METHOD, {
        roomId: room.roomId,
        path: "/workspace/member-wt/src/app.ts",
        mode: "open",
        line: 42,
      });

      // Reveal mode routes to mode: "reveal" and uses room.defaultCwd fallback.
      await stores.openFile("docs/plan.md", { reveal: true });
      expect(rpc).toHaveBeenLastCalledWith(GROUPS_OPEN_LOCAL_FILE_METHOD, {
        roomId: room.roomId,
        path: "/workspace/default/docs/plan.md",
        mode: "reveal",
      });

      // Unsafe paths are rejected before RPC dispatch.
      await expect(stores.openFile("\\\\server\\share\\secret.txt")).rejects.toThrow(
        /Unsupported file path/u,
      );

      // Older Host returning -32601 produces a readable GroupRequestError.
      vi.mocked(rpc).mockRejectedValueOnce(
        Object.assign(new Error("Method not found"), { code: -32601 }),
      );
      await expect(stores.openFile("/workspace/default/readme.md")).rejects.toMatchObject({
        name: "GroupRequestError",
        code: "method_unavailable",
      });

      // Remote member files in a local room must never hit the local Host open RPC.
      const callsBeforeRemote = vi.mocked(rpc).mock.calls.length;
      const remoteMemberThreadId = `web-remote:${btoa('["remote-peer:p1","sess-1"]')
        .replace(/\+/gu, "-")
        .replace(/\//gu, "_")
        .replace(/=+$/u, "")}`;
      stores.groupStore.store.update((draft) => {
        draft.rooms = [
          {
            ...room,
            members: [
              {
                memberId: "m-remote",
                threadId: "member-remote-thread",
                hostId: "remote-peer:p1",
                handle: "remote",
                displayName: "Remote",
                harnessId: "codex",
                status: "active",
                joinedAtSeq: 0,
                lastDeliveredSeq: 0,
                lastRosterVersion: 1,
                createdAt: "2026-06-01T10:00:00.000Z",
              },
            ],
          },
        ];
      });
      await expect(
        stores.openFile("/remote/app.ts", { threadId: remoteMemberThreadId }),
      ).rejects.toThrow(/local member/u);
      await expect(
        stores.openFile("/remote/app.ts", { threadId: "member-remote-thread" }),
      ).rejects.toThrow(/local member/u);
      expect(vi.mocked(rpc).mock.calls.length).toBe(callsBeforeRemote);
    } finally {
      stores.dispose();
    }
  });

  it("uploads group attachments over Desktop RPC with 10 MiB guard, AbortSignal, -32601 fallback, and preserves Web HTTP upload", async () => {
    const roomId = "11111111-1111-4111-8111-111111111111";
    const rpcCalls: Array<{ method: string; args: Record<string, unknown> }> = [];
    const expectedAttachment = {
      kind: "image" as const,
      attachmentId: "web-image:deadbeef.png",
      name: "snap.png",
      path: "/data/web/attachments/images/deadbeef.png",
      bytes: 4,
      mediaType: "image/png",
      width: 1,
      height: 1,
    };

    setGroupRpcTransport(async <TResult>(method: string, args: Record<string, unknown>) => {
      rpcCalls.push({ method, args });
      return { attachment: expectedAttachment } as TResult;
    });

    const pngBytes = new Uint8Array([137, 80, 78, 71]);
    const imageFile = new File([pngBytes], "snap.png", { type: "image/png" });
    const uploaded = await uploadGroupAttachment(roomId, imageFile);
    expect(uploaded).toEqual(expectedAttachment);
    expect(rpcCalls).toEqual([
      {
        method: GROUPS_UPLOAD_ATTACHMENT_METHOD,
        args: {
          roomId,
          name: "snap.png",
          mediaType: "image/png",
          dataBase64: "iVBORw==",
        },
      },
    ]);

    // Forged `.png` with empty File.type omits `mediaType` so Host can safely downgrade non-images.
    rpcCalls.length = 0;
    const untypedFile = new File([new Uint8Array([104, 105])], "fake.png", { type: "" });
    await uploadGroupAttachment(roomId, untypedFile);
    expect(rpcCalls[0]?.args).toEqual({
      roomId,
      name: "fake.png",
      dataBase64: "aGk=",
    });

    // Pre-optimized annotator exports (> 4 MiB, <= 10 MiB) bypass re-encoding completely.
    rpcCalls.length = 0;
    const createBitmapSpy = vi.fn();
    vi.stubGlobal("createImageBitmap", createBitmapSpy);
    try {
      const largeAnnotatedBytes = new Uint8Array(40_000);
      for (let i = 0; i < largeAnnotatedBytes.length; i += 1) {
        largeAnnotatedBytes[i] = i & 0xff;
      }
      expect(bytesToBase64(largeAnnotatedBytes)).toBe(
        Buffer.from(largeAnnotatedBytes).toString("base64"),
      );
      const annotatedFile = markPreOptimizedImageFile(
        new File([pngBytes], "annotated-hd.png", { type: "image/png" }),
      );
      Object.defineProperty(annotatedFile, "size", { value: 5 * 1024 * 1024 });
      await uploadGroupAttachment(roomId, annotatedFile);
      expect(createBitmapSpy).not.toHaveBeenCalled();
      expect(rpcCalls).toHaveLength(1);
      expect(rpcCalls[0]?.args.name).toBe("annotated-hd.png");
    } finally {
      vi.unstubAllGlobals();
    }

    // Unmarked high-megapixel photo (< 4 MiB, 4000x3000 = 12 MP) still enforces the 6.6 MP budget in group chat.
    rpcCalls.length = 0;
    const drawnGroupSizes: Array<{ w: number; h: number }> = [];
    const closeBitmap = vi.fn();
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => ({ width: 4000, height: 3000, close: closeBitmap })),
    );
    class FakeGroupOffscreenCanvas {
      constructor(
        public width: number,
        public height: number,
      ) {}
      getContext() {
        return {
          imageSmoothingEnabled: false,
          imageSmoothingQuality: "low",
          drawImage: (_img: unknown, _x: number, _y: number, w: number, h: number) => {
            drawnGroupSizes.push({ w, h });
          },
        };
      }
      async convertToBlob(opts?: { type?: string }) {
        return new Blob([new Uint8Array(64)], { type: opts?.type ?? "image/jpeg" });
      }
    }
    vi.stubGlobal("OffscreenCanvas", FakeGroupOffscreenCanvas);
    try {
      const highResUnder4MiB = new File([new Uint8Array(512)], "camera-12mp.jpg", {
        type: "image/jpeg",
      });
      await uploadGroupAttachment(roomId, highResUnder4MiB);
      expect(closeBitmap).toHaveBeenCalledTimes(1);
      expect(drawnGroupSizes).toHaveLength(1);
      expect(drawnGroupSizes[0]!.w * drawnGroupSizes[0]!.h).toBeLessThanOrEqual(6_650_000);
      expect(rpcCalls).toHaveLength(1);
      expect(rpcCalls[0]?.args.mediaType).toBe("image/jpeg");

      // High-resolution transparent WebP (< 4 MiB, 4000x3000) stays WebP rather than dropping alpha to JPEG.
      rpcCalls.length = 0;
      drawnGroupSizes.length = 0;
      const highResWebp = new File([new Uint8Array(512)], "transparent-12mp.webp", {
        type: "image/webp",
      });
      await uploadGroupAttachment(roomId, highResWebp);
      expect(drawnGroupSizes).toHaveLength(1);
      expect(drawnGroupSizes[0]!.w * drawnGroupSizes[0]!.h).toBeLessThanOrEqual(6_650_000);
      expect(rpcCalls).toHaveLength(1);
      expect(rpcCalls[0]?.args.mediaType).toBe("image/webp");
      expect(rpcCalls[0]?.args.name).toBe("transparent-12mp.webp");
    } finally {
      vi.unstubAllGlobals();
    }

    // Oversized file (> 10 MiB) is rejected before reading or sending RPC.
    rpcCalls.length = 0;
    const oversized = new File(["x"], "huge.bin", { type: "application/octet-stream" });
    Object.defineProperty(oversized, "size", { value: GROUP_ATTACHMENT_RPC_MAX_BYTES + 1 });
    await expect(uploadGroupAttachment(roomId, oversized)).rejects.toSatisfy((error: unknown) => {
      return (
        error instanceof GroupRequestError &&
        error.code === "attachment_too_large" &&
        /10 MiB/u.test(error.message)
      );
    });
    expect(rpcCalls).toHaveLength(0);

    // Pre-aborted and in-flight AbortSignal cancel cleanly.
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      uploadGroupAttachment(roomId, imageFile, { signal: preAborted.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });

    const deferred = Promise.withResolvers<unknown>();
    const transportEntered = Promise.withResolvers<void>();
    setGroupRpcTransport(() => {
      transportEntered.resolve();
      return deferred.promise as Promise<never>;
    });
    const midFlight = new AbortController();
    const pendingUpload = uploadGroupAttachment(roomId, imageFile, { signal: midFlight.signal });
    await transportEntered.promise;
    midFlight.abort();
    await expect(pendingUpload).rejects.toMatchObject({ name: "AbortError" });
    deferred.reject(new Error("late failure after abort"));

    // Older Host returning -32601 yields a clear GroupRequestError.
    setGroupRpcTransport(async () => {
      throw Object.assign(new Error("Method not found"), { code: -32601 });
    });
    await expect(uploadGroupAttachment(roomId, imageFile)).rejects.toMatchObject({
      name: "GroupRequestError",
      code: "method_unavailable",
    });

    // Transport swapped while reading bytes still invokes the transport captured at upload start.
    const readStarted = Promise.withResolvers<void>();
    const allowReadFinish = Promise.withResolvers<ArrayBuffer>();
    const slowFile = new File([pngBytes], "slow.png", { type: "image/png" });
    vi.spyOn(slowFile, "arrayBuffer").mockImplementation(() => {
      readStarted.resolve();
      return allowReadFinish.promise;
    });
    const originalTransport = vi.fn(
      async <TResult>() => ({ attachment: expectedAttachment }) as TResult,
    );
    const replacementTransport = vi.fn(
      async <TResult>() => ({ attachment: expectedAttachment }) as TResult,
    );
    setGroupRpcTransport(originalTransport);
    const slowUpload = uploadGroupAttachment(roomId, slowFile);
    await readStarted.promise;
    setGroupRpcTransport(replacementTransport);
    allowReadFinish.resolve(pngBytes.buffer.slice(0));
    await expect(slowUpload).resolves.toEqual(expectedAttachment);
    expect(originalTransport).toHaveBeenCalledTimes(1);
    expect(replacementTransport).not.toHaveBeenCalled();

    // Clearing the custom transport restores the Web HTTP streaming upload path untouched.
    setGroupRpcTransport(undefined);
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, value: expectedAttachment }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(uploadGroupAttachment(roomId, imageFile)).resolves.toEqual(expectedAttachment);
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining(`api/codexhost/groups/upload?roomId=${roomId}`),
      expect.objectContaining({
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/octet-stream" },
      }),
    );
  });

  it("caches RPC attachment images with deduplication, pinned LRU eviction, object URL revocation, and transport cleanup", async () => {
    const roomId = "11111111-1111-4111-8111-111111111111";
    let objectUrlSeq = 0;
    const revokedUrls: string[] = [];
    vi.stubGlobal("URL", {
      ...URL,
      createObjectURL: vi.fn(() => `blob:desktop-img-${String(++objectUrlSeq)}`),
      revokeObjectURL: vi.fn((url: string) => {
        revokedUrls.push(url);
      }),
    });

    const firstDeferred = Promise.withResolvers<{
      mediaType: string;
      dataBase64: string;
      bytes: number;
    }>();
    const rpc = vi.fn((method: string, args: Record<string, unknown>) => {
      expect(method).toBe(GROUPS_READ_ATTACHMENT_IMAGE_METHOD);
      if (args.attachmentId === "web-image:aaa.png") {
        return firstDeferred.promise;
      }
      return Promise.resolve({
        mediaType: "image/png",
        dataBase64: "iVBORw==",
        bytes: 4,
      });
    });
    setGroupRpcTransport(rpc as never);
    configureGroupAttachmentImageCacheLimits({ maxEntries: 2, maxBytes: 1024 });

    // Concurrent requests for the same attachmentId issue only one RPC.
    const sourceA = { roomId, attachmentId: "web-image:aaa.png" } as const;
    const releaseA = retainGroupAttachmentImage(sourceA);
    const p1 = loadGroupAttachmentImage(sourceA);
    const p2 = loadGroupAttachmentImage(sourceA);
    expect(rpc).toHaveBeenCalledTimes(1);
    firstDeferred.resolve({ mediaType: "image/png", dataBase64: "iVBORw==", bytes: 4 });
    const [url1, url2] = await Promise.all([p1, p2]);
    expect(url1).toBe("blob:desktop-img-1");
    expect(url2).toBe(url1);
    expect(peekGroupAttachmentImage(sourceA)).toBe(url1);

    // Loading two more images by path and attachmentId evicts unpinned entries while keeping pinned sourceA alive.
    const sourceB = { roomId, path: "/workspace/default/b.png" } as const;
    const sourceC = { roomId, attachmentId: "web-image:ccc.png" } as const;
    const urlB = await loadGroupAttachmentImage(sourceB);
    expect(urlB).toBe("blob:desktop-img-2");
    const urlC = await loadGroupAttachmentImage(sourceC);
    expect(urlC).toBe("blob:desktop-img-3");

    // sourceA was pinned so sourceB (oldest unpinned) was evicted and revoked.
    expect(revokedUrls).toEqual([urlB]);
    expect(peekGroupAttachmentImage(sourceA)).toBe(url1);
    expect(peekGroupAttachmentImage(sourceB)).toBeUndefined();
    expect(peekGroupAttachmentImage(sourceC)).toBe(urlC);
    expect(getGroupAttachmentImageCacheStats().entries).toBe(2);

    // Releasing sourceA and swapping transport revokes all remaining object URLs.
    releaseA();
    setGroupRpcTransport(undefined);
    expect(revokedUrls).toEqual([urlB, url1, urlC]);
    expect(getGroupAttachmentImageCacheStats().entries).toBe(0);

    // -32601 from an older Host latches unavailable so subsequent renders do not storm RPC.
    const unsupportedRpc = vi.fn(async () => {
      throw Object.assign(new Error("Method not found"), { code: -32601 });
    });
    setGroupRpcTransport(unsupportedRpc as never);
    await expect(
      loadGroupAttachmentImage({ roomId, attachmentId: "web-image:legacy-1.png" }),
    ).rejects.toThrow();
    await expect(
      loadGroupAttachmentImage({ roomId, attachmentId: "web-image:legacy-2.png" }),
    ).rejects.toThrow();
    expect(unsupportedRpc).toHaveBeenCalledTimes(1);
  });

  it("re-renders memoized AgentMessageMarkdown images when an uncached RPC read resolves and renders immediately on cache hits", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const roomId = "11111111-1111-4111-8111-111111111111";
    let objectUrlSeq = 0;
    vi.stubGlobal("URL", {
      ...URL,
      createObjectURL: vi.fn(() => `blob:md-rpc-img-${String(++objectUrlSeq)}`),
      revokeObjectURL: vi.fn(),
    });

    const deferred = Promise.withResolvers<{
      mediaType: string;
      dataBase64: string;
      bytes: number;
    }>();
    const rpc = vi.fn((method: string, args: Record<string, unknown>) => {
      expect(method).toBe(GROUPS_READ_ATTACHMENT_IMAGE_METHOD);
      expect(args).toEqual({ roomId, path: "/workspace/default/shot.png" });
      return deferred.promise;
    });
    setGroupRpcTransport(rpc as never);

    const mdLabels = {
      copy: "Copy",
      copied: "Copied",
      linkWarning: "External link",
      openLink: "Open",
      cancel: "Cancel",
      tableScrollLeft: "Scroll left",
      tableScrollRight: "Scroll right",
      mathCopyTex: "Copy TeX",
      mathCopiedTex: "Copied TeX",
    };
    const imageLabels = {
      open: "Open image",
      loading: "Loading image",
      failed: "Failed to load image",
      dialog: "Image preview",
      close: "Close",
    };
    const makeMarkdown = () =>
      createElement(AgentMessageMarkdown, {
        content: "![shot](/workspace/default/shot.png)",
        roomId,
        defaultCwd: "/workspace/default",
        isRemoteRoom: false,
        remoteFilePreview: false,
        remoteProxySessionId: undefined,
        threadId: "thread-1",
        cwd: "/workspace/default",
        canOpenFiles: true,
        hideLocalFileActions: false,
        mdLabels: mdLabels as never,
        imageLabels,
        expandCodeLabel: (count: number) => `Expand ${String(count)}`,
        collapseCodeLabel: "Collapse",
        onOpenExternalLink: () => {},
        onOpenFileLink: () => {},
        onOpenContextMenu: () => {},
      });

    const container1 = document.createElement("div");
    const root1 = createRoot(container1);
    const container2 = document.createElement("div");
    const root2 = createRoot(container2);
    try {
      await act(async () => {
        root1.render(makeMarkdown());
      });
      expect(rpc).toHaveBeenCalledTimes(1);
      expect(container1.querySelector("img")).toBeNull();

      await act(async () => {
        deferred.resolve({ mediaType: "image/png", dataBase64: "iVBORw==", bytes: 4 });
        await deferred.promise;
      });
      await vi.waitFor(() => {
        expect(container1.querySelector("img")?.getAttribute("src")).toBe("blob:md-rpc-img-1");
      });

      // A second mount hits the cache synchronously on first render with no extra RPC.
      await act(async () => {
        root2.render(makeMarkdown());
      });
      expect(container2.querySelector("img")?.getAttribute("src")).toBe("blob:md-rpc-img-1");
      expect(rpc).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => {
        root1.unmount();
        root2.unmount();
      });
    }
  });

  it("serializes rapid showInSidebar member visibility toggles and rolls back to the last confirmed value", async () => {
    vi.stubGlobal("__DESKTOP_CODEX_ICON_DATA_URL__", "");
    vi.stubGlobal("__DESKTOP_BUILTIN_ROLE_AVATARS__", {});
    const roomId = "11111111-1111-4111-8111-111111111111";
    const memberId = "22222222-2222-4222-8222-222222222222";
    const baseRoom: GroupRoom = {
      roomId,
      title: "Visibility Room",
      defaultCwd: "/workspace/default",
      unmentionedPolicy: "none",
      allowAgentMentions: true,
      maxAgentHops: 5,
      rosterVersion: 1,
      memoryVersion: 0,
      humanEpoch: 0,
      relayPaused: false,
      pinned: false,
      createdAt: "2026-06-01T10:00:00.000Z",
      updatedAt: "2026-06-01T10:00:00.000Z",
      lastSeq: 1,
      members: [
        {
          memberId,
          threadId: "thread-m1",
          handle: "m1",
          displayName: "M1",
          harnessId: "codex",
          status: "active",
          showInSidebar: true,
          joinedAtSeq: 0,
          lastDeliveredSeq: 0,
          lastRosterVersion: 1,
          lastMemoryVersion: 0,
          createdAt: "2026-06-01T10:00:00.000Z",
        },
      ],
    };
    const roomWithVisibility = (showInSidebar: boolean): GroupRoom => ({
      ...baseRoom,
      members: [{ ...baseRoom.members[0]!, showInSidebar }],
    });

    const dispatched: Array<{
      showInSidebar: boolean;
      deferred: PromiseWithResolvers<unknown>;
    }> = [];
    const { adapter } = makeAdapter();
    const stores = createDesktopStores(adapter, { enablePolling: false });
    setGroupRpcTransport((method, args) => {
      if (method === GROUPS_UPDATE_MEMBER_METHOD) {
        const deferred = Promise.withResolvers<unknown>();
        dispatched.push({
          showInSidebar: Boolean(args.showInSidebar),
          deferred,
        });
        return deferred.promise as Promise<never>;
      }
      return Promise.resolve({} as never);
    });
    const getVisible = () =>
      stores.groupStore.store
        .getSnapshot()
        .rooms.find((r) => r.roomId === roomId)
        ?.members.find((m) => m.memberId === memberId)?.showInSidebar;
    try {
      stores.groupStore.store.update((draft) => {
        draft.rooms = [baseRoom];
        draft.listStatus = "ready";
      });

      const p1 = stores.groupStore.updateMember({ roomId, memberId, showInSidebar: false });
      expect(getVisible()).toBe(false);
      const p2 = stores.groupStore.updateMember({ roomId, memberId, showInSidebar: true });
      expect(getVisible()).toBe(true);
      const p3 = stores.groupStore.updateMember({ roomId, memberId, showInSidebar: false });
      expect(getVisible()).toBe(false);

      // Only the first request is in flight until it settles.
      expect(dispatched.map((d) => d.showInSidebar)).toEqual([false]);

      dispatched[0]!.deferred.resolve({ room: roomWithVisibility(false) });
      await p1;
      expect(getVisible()).toBe(false); // Optimistic latest remains false.
      await vi.waitFor(() => expect(dispatched).toHaveLength(2));
      expect(dispatched[1]!.showInSidebar).toBe(true);

      dispatched[1]!.deferred.resolve({ room: roomWithVisibility(true) });
      await p2;
      expect(getVisible()).toBe(false); // Optimistic latest remains false.
      await vi.waitFor(() => expect(dispatched).toHaveLength(3));
      expect(dispatched[2]!.showInSidebar).toBe(false);

      // Third request fails: rollback restores true (last confirmed server state).
      dispatched[2]!.deferred.reject(new Error("boom"));
      await expect(p3).rejects.toThrow("boom");
      expect(getVisible()).toBe(true);
    } finally {
      stores.dispose();
    }
  });

  it("downsamples Group RPC attachment previews while leasing full-resolution originals for lightbox and deferring revoke of pinned URLs on clear", async () => {
    const roomId = "11111111-1111-4111-8111-111111111111";
    let seq = 0;
    const createdBlobs: Blob[] = [];
    const revoked: string[] = [];
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn((blob: Blob) => {
      createdBlobs.push(blob);
      return `blob:grp-rpc-${String(++seq)}`;
    });
    URL.revokeObjectURL = vi.fn((url: string) => {
      revoked.push(url);
    });
    try {
      vi.stubGlobal("devicePixelRatio", 2);
      vi.stubGlobal(
        "createImageBitmap",
        vi.fn(async (_src: ImageBitmapSource, opts?: ImageBitmapOptions) => ({
          width: opts?.resizeWidth ?? 2400,
          height: Math.round((1600 * (opts?.resizeWidth ?? 2400)) / 2400),
          close: vi.fn(),
        })),
      );
      class MockCanvas {
        constructor(
          readonly width: number,
          readonly height: number,
        ) {}
        getContext(kind: string) {
          return kind === "2d" ? { drawImage: vi.fn() } : null;
        }
        async convertToBlob() {
          return new Blob([new Uint8Array(77)], { type: "image/webp" });
        }
      }
      vi.stubGlobal("OffscreenCanvas", MockCanvas);

      const rpc = vi.fn(async () => ({
        mediaType: "image/png",
        dataBase64: "iVBORw0KGgo=",
        bytes: 120_000,
      }));
      setGroupRpcTransport(rpc as never);

      const source = { roomId, attachmentId: "web-image:big.png" } as const;
      const releasePin = retainGroupAttachmentImage(source);
      const thumbUrl = await loadGroupAttachmentImage(source);
      expect(thumbUrl).toBe("blob:grp-rpc-1");
      expect(createdBlobs[0]?.type).toBe("image/webp");
      expect(createdBlobs[0]?.size).toBe(77);

      // Lightbox original lease fetches full-resolution original PNG and revokes ONLY on release().
      const originalLease = await loadGroupAttachmentOriginalImage(source);
      expect(rpc).toHaveBeenCalledTimes(2);
      expect(originalLease.url).toBe("blob:grp-rpc-2");
      expect(createdBlobs[1]?.type).toBe("image/png");
      originalLease.release();
      expect(revoked).toEqual(["blob:grp-rpc-2"]);

      // Sustained hidden evicts unpinned cached entries while keeping pinned entries intact.
      const unpinnedSource = { roomId, attachmentId: "web-image:unpinned.png" } as const;
      const unpinnedUrl = await loadGroupAttachmentImage(unpinnedSource);
      expect(unpinnedUrl).toBe("blob:grp-rpc-3");
      window.dispatchEvent(new Event("codexhost:window-hidden-sustained"));
      expect(revoked).toEqual(["blob:grp-rpc-2", "blob:grp-rpc-3"]);
      expect(peekGroupAttachmentImage(source)).toBe("blob:grp-rpc-1");
      expect(peekGroupAttachmentImage(unpinnedSource)).toBeUndefined();

      // Clearing the cache while thumbnail is still pinned marks it pendingRevoke instead of revoking early.
      clearGroupAttachmentImageCache();
      expect(revoked).toEqual(["blob:grp-rpc-2", "blob:grp-rpc-3"]);
      releasePin();
      expect(revoked).toEqual(["blob:grp-rpc-2", "blob:grp-rpc-3", "blob:grp-rpc-1"]);
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  it("recovers immediately when a new loadGroupAttachmentImage starts right after the last subscriber aborts and deduplicates concurrent original RPC loads", async () => {
    const roomId = "11111111-1111-4111-8111-111111111111";
    let seq = 0;
    const revoked: string[] = [];
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => `blob:grp-dedupe-${String(++seq)}`);
    URL.revokeObjectURL = vi.fn((url: string) => {
      revoked.push(url);
    });
    try {
      const firstPreview = Promise.withResolvers<{
        mediaType: string;
        dataBase64: string;
        bytes: number;
      }>();
      const secondPreview = Promise.withResolvers<{
        mediaType: string;
        dataBase64: string;
        bytes: number;
      }>();
      const origDeferred = Promise.withResolvers<{
        mediaType: string;
        dataBase64: string;
        bytes: number;
      }>();
      let previewCalls = 0;
      let originalCalls = 0;
      const rpc = vi.fn(
        (_method: string, args: Record<string, unknown>, opts?: { signal?: AbortSignal }) => {
          if (args.attachmentId === "web-image:abort-race.png") {
            previewCalls += 1;
            const current = previewCalls === 1 ? firstPreview : secondPreview;
            opts?.signal?.addEventListener(
              "abort",
              () => {
                const err = new Error("Aborted");
                err.name = "AbortError";
                current.reject(err);
              },
              { once: true },
            );
            return current.promise;
          }
          originalCalls += 1;
          return origDeferred.promise;
        },
      );
      setGroupRpcTransport(rpc as never);

      // 1. P1-01: abort last subscriber and synchronously re-acquire -> must start fresh RPC and resolve.
      const raceSource = { roomId, attachmentId: "web-image:abort-race.png" } as const;
      const ctrl = new AbortController();
      const p1 = loadGroupAttachmentImage(raceSource, { signal: ctrl.signal });
      expect(previewCalls).toBe(1);
      ctrl.abort();
      const p2 = loadGroupAttachmentImage(raceSource);
      expect(previewCalls).toBe(2);

      await expect(p1).rejects.toMatchObject({ name: "AbortError" });
      secondPreview.resolve({ mediaType: "image/png", dataBase64: "iVBORw==", bytes: 4 });
      await expect(p2).resolves.toBe("blob:grp-dedupe-1");

      // 2. P1-03: concurrent original reads share 1 RPC + 1 ObjectURL and revoke only when every caller releases.
      const coldSource = { roomId, attachmentId: "web-image:cold-orig.png" } as const;
      const o1 = loadGroupAttachmentOriginalImage(coldSource);
      const o2 = loadGroupAttachmentOriginalImage(coldSource);
      expect(originalCalls).toBe(1);
      origDeferred.resolve({ mediaType: "image/png", dataBase64: "iVBORw==", bytes: 4 });
      const [lease1, lease2] = await Promise.all([o1, o2]);
      expect(lease1.url).toBe("blob:grp-dedupe-2");
      expect(lease2.url).toBe("blob:grp-dedupe-2");
      lease1.release();
      expect(revoked).toEqual([]);
      lease2.release();
      expect(revoked).toEqual(["blob:grp-dedupe-2"]);

      // 3. P0-01: Group RPC reads wait on sharedImageDecodeQueue raw-byte budget before firing RPC.
      const { sharedImageDecodeQueue } = await import("@deepseek-ai/dsh-client-ui-primitives");
      const blocker = await sharedImageDecodeQueue.acquireRawByteBudget(16 * 1024 * 1024);
      const gatedCallsBefore = rpc.mock.calls.length;
      const gatedPromise = loadGroupAttachmentImage({
        roomId,
        attachmentId: "web-image:budget-gated.png",
      });
      await Promise.resolve();
      expect(rpc.mock.calls.length).toBe(gatedCallsBefore);
      blocker.release();
      const gatedUrl = await gatedPromise;
      expect(gatedUrl).toBe("blob:grp-dedupe-3");
      expect(sharedImageDecodeQueue.stats().reservedRawBytes).toBe(0);
      expect(sharedImageDecodeQueue.stats().activeDownloads).toBe(0);
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  it("downsamples Group HTTP attachment images on viewport intersection while passing original HTTP URL to lightbox preview", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let seq = 0;
    const revoked: string[] = [];
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    const origBaseUriDesc = Object.getOwnPropertyDescriptor(document, "baseURI");
    Object.defineProperty(document, "baseURI", {
      value: "http://localhost:4400/",
      configurable: true,
    });
    URL.createObjectURL = vi.fn(() => `blob:grp-http-${String(++seq)}`);
    URL.revokeObjectURL = vi.fn((url: string) => {
      revoked.push(url);
    });
    vi.stubGlobal("devicePixelRatio", 2);
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async (_src: ImageBitmapSource, opts?: ImageBitmapOptions) => ({
        width: opts?.resizeWidth ?? 2000,
        height: Math.round((1200 * (opts?.resizeWidth ?? 2000)) / 2000),
        close: vi.fn(),
      })),
    );
    class MockCanvas {
      constructor(
        readonly width: number,
        readonly height: number,
      ) {}
      getContext(kind: string) {
        return kind === "2d" ? { drawImage: vi.fn() } : null;
      }
      async convertToBlob() {
        return new Blob([new Uint8Array(64)], { type: "image/webp" });
      }
    }
    vi.stubGlobal("OffscreenCanvas", MockCanvas);

    let ioCallback: ((entries: IntersectionObserverEntry[]) => void) | null = null;
    class MockIO {
      constructor(cb: (entries: IntersectionObserverEntry[]) => void) {
        ioCallback = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("IntersectionObserver", MockIO);

    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "image/png" }),
      blob: async () => new Blob([new Uint8Array(1000)], { type: "image/png" }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    const onPreviewImage = vi.fn();
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    const msg = {
      roomId: "room-http-1",
      seq: 1,
      senderType: "user" as const,
      content: "check image",
      createdAt: "2026-06-01T10:00:00.000Z",
      attachments: [
        {
          kind: "image" as const,
          attachmentId: "web-image:http-shot.png",
          name: "http-shot.png",
          path: "/tmp/http-shot.png",
          bytes: 120_000,
        },
      ],
    };

    try {
      await act(async () => {
        root.render(
          createElement(GroupTimelineRow, {
            msg: msg as never,
            memberVisual: undefined,
            fallbackAccent: "#888",
            resolvedThreadId: undefined,
            harnessLabel: "Codex",
            messageCwd: "/tmp",
            replyToSender: undefined,
            replyToExcerpt: undefined,
            defaultCwd: "/tmp",
            isRemoteRoom: false,
            remoteFilePreview: false,
            remoteProxySessionId: undefined,
            canOpenFiles: true,
            effectiveHideLocalFileActions: false,
            mdLabels: {
              code: { copyLabel: "Copy", copiedLabel: "Copied" },
              footnotes: "Footnotes",
            },
            annotationLabels: {} as never,
            imageLabels: {
              open: "Open",
              loading: "Loading",
              failed: "Failed",
              dialog: "Preview",
              close: "Close",
            },
            expandCodeLabel: () => "Expand",
            collapseCodeLabel: "Collapse",
            onJumpThread: () => {},
            onReply: () => {},
            onOpenExternalLink: () => {},
            onOpenFileLink: () => {},
            onOpenAttachmentContextMenu: () => {},
            onOpenContextMenu: () => {},
            onPreviewImage,
            onImageLoad: () => {},
            t: ((key: string) => key) as never,
          }),
        );
      });

      // Off-screen HTTP attachment must NOT fetch yet.
      expect(fetchMock).not.toHaveBeenCalled();
      const btn = container.querySelector('button[title="http-shot.png"]') as HTMLButtonElement;
      expect(btn).not.toBeNull();
      expect(btn.querySelector("img")?.getAttribute("src")).toBeNull();

      // Entering viewport triggers bounded fetch + downsample -> inline <img> renders thumbnail ObjectURL.
      await act(async () => {
        ioCallback?.([
          { target: btn, isIntersecting: true } as unknown as IntersectionObserverEntry,
        ]);
      });
      await vi.waitFor(() => {
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(btn.querySelector("img")?.getAttribute("src")).toBe("blob:grp-http-1");
      });

      // Clicking image MUST open lightbox with the ORIGINAL HTTP URL, not the thumbnail ObjectURL!
      await act(async () => {
        btn.click();
      });
      expect(onPreviewImage).toHaveBeenCalledWith(
        expect.objectContaining({
          url: "api/codexhost/groups/image?id=web-image%3Ahttp-shot.png",
          name: "http-shot.png",
        }),
      );
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
      if (origBaseUriDesc) {
        Object.defineProperty(document, "baseURI", origBaseUriDesc);
      } else {
        delete (document as { baseURI?: unknown }).baseURI;
      }
    }
  });

  it("clears group attachment previews and persisted thumbnail bytes on codexhost:sign-out", async () => {
    const origCreate = URL.createObjectURL;
    URL.createObjectURL = vi.fn(() => "blob:signout-preview");
    const clearStore = vi
      .spyOn(sharedPersistentThumbnailStore, "clear")
      .mockResolvedValue(undefined);
    setGroupRpcTransport((() =>
      Promise.resolve({ mediaType: "image/png", dataBase64: "iVBORw==", bytes: 4 })) as never);
    try {
      const source = { roomId: "room-signout", attachmentId: "web-image:signout.png" } as const;
      await loadGroupAttachmentImage(source);
      expect(getGroupAttachmentImageCacheStats().entries).toBe(1);

      window.dispatchEvent(new Event("codexhost:sign-out"));
      expect(getGroupAttachmentImageCacheStats().entries).toBe(0);
      expect(clearStore).toHaveBeenCalledTimes(1);
    } finally {
      URL.createObjectURL = origCreate;
    }
  });
});
