// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GroupMessage, GroupRoom } from "@codexhost/shared-contracts";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { WorkspaceSnapshot } from "@deepseek-ai/dsh-api-workspace-controller/client";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import type { SessionStatusSnapshot } from "@deepseek-ai/dsh-client-ui-session/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import type { GitApi } from "../src/client/git/git-api.ts";
import { GitWorkbenchStore } from "../src/client/git/git-store.ts";
import { setGroupRpcTransport } from "../src/client/groups/api.ts";
import { GroupChatPage } from "../src/client/groups/GroupChatPage.tsx";
import { en as groupsEn, type GroupsLocaleKey } from "../src/client/groups/locales.ts";
import { GroupStore } from "../src/client/groups/store.ts";
import type { RolesPageCatalogState, RolesPageStoreState } from "../src/client/roles/RolesPage.tsx";
import { useGitSummaryStatus } from "../src/client/summary-island/useGitSummaryStatus.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function createTranslator(): TranslateNS<"codexhostGroups"> {
  const dict = groupsEn as Record<string, string>;
  return ((key: GroupsLocaleKey, params?: Record<string, string | number>) => {
    const template = dict[key] ?? key;
    if (!params) return template;
    return template.replace(/\{(\w+)\}/gu, (_match, name: string) =>
      name in params ? String(params[name]) : `{${name}}`,
    );
  }) as TranslateNS<"codexhostGroups">;
}

function makeRoom(roomId: string, title = "CH小队"): GroupRoom {
  return {
    roomId,
    title,
    defaultCwd: "/workspace/demo-repo",
    unmentionedPolicy: "last_speaker",
    allowAgentMentions: true,
    maxAgentHops: 5,
    rosterVersion: 1,
    lastSeq: 1,
    humanEpoch: 1,
    memoryVersion: 0,
    relayPaused: false,
    pinned: false,
    createdAt: "2026-06-01T10:00:00.000Z",
    updatedAt: "2026-06-01T10:05:00.000Z",
    members: [
      {
        memberId: "m-lead",
        threadId: "thread-lead-1",
        handle: "lead",
        displayName: "总控工程师",
        harnessId: "codex",
        status: "active",
        joinedAtSeq: 0,
        lastDeliveredSeq: 1,
        lastRosterVersion: 1,
        createdAt: "2026-06-01T10:00:00.000Z",
      },
    ],
  };
}

function makeMessage(roomId: string): GroupMessage {
  return {
    messageId: "msg-1",
    roomId,
    seq: 1,
    senderType: "user",
    senderName: "You",
    content: "Hello CH squad",
    createdAt: "2026-06-01T10:05:00.000Z",
  };
}

describe("GroupChatPage", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;
  let store: GroupStore | null = null;
  const originalResizeObserver = globalThis.ResizeObserver;
  const originalMatchMedia = window.matchMedia;

  beforeEach(() => {
    if (typeof globalThis.ResizeObserver === "undefined") {
      globalThis.ResizeObserver = class ResizeObserver {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
      };
    }
    if (typeof window.matchMedia !== "function") {
      window.matchMedia = vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }));
    }
  });

  afterEach(async () => {
    if (root !== null) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    container?.remove();
    container = null;
    store?.dispose();
    store = null;
    setGroupRpcTransport(undefined);
    globalThis.ResizeObserver = originalResizeObserver;
    window.matchMedia = originalMatchMedia;
  });

  it("renders cleanly when active room transitions undefined -> loaded -> undefined -> loaded", async () => {
    const room = makeRoom("room-ch");
    const messages = [makeMessage(room.roomId)];
    let resolveList!: (value: { rooms: GroupRoom[]; failedHostIds: string[] }) => void;
    const listPromise = new Promise<{ rooms: GroupRoom[]; failedHostIds: string[] }>((resolve) => {
      resolveList = resolve;
    });
    let resolveGet!: (value: {
      room: GroupRoom;
      messages: GroupMessage[];
      hasMore: boolean;
    }) => void;
    const getPromise = new Promise<{ room: GroupRoom; messages: GroupMessage[]; hasMore: boolean }>(
      (resolve) => {
        resolveGet = resolve;
      },
    );

    setGroupRpcTransport(async (method) => {
      if (method === "codexhost/groups/list") return (await listPromise) as never;
      if (method === "codexhost/groups/get") return (await getPromise) as never;
      if (method === "codexhost/groups/read-memory") {
        return { roomId: room.roomId, memoryVersion: 0, content: "", maxBytes: 32768 } as never;
      }
      throw new Error(`Unexpected RPC ${method}`);
    });

    store = new GroupStore({
      selectGroupPanel: vi.fn(),
      closeGroupPanelIfActive: vi.fn(),
      openNativeThread: vi.fn(),
      isGroupPanelActive: () => true,
      markMemberSessionsRead: vi.fn(),
    });
    store.store.update((draft) => {
      draft.activeRoomId = room.roomId;
      draft.listStatus = "loading";
    });

    const sessionsList = createSnapshotStore<SessionListState>({
      phase: "ready",
      byId: {},
      order: [],
      hasMore: false,
      loadingMore: false,
    });
    const sessionStatus = createSnapshotStore<SessionStatusSnapshot>(new Map());
    const workspacesList = createSnapshotStore<WorkspaceSnapshot>({
      phase: "ready",
      items: [],
      archivedSessionIds: [],
      canStartProjectless: true,
    });
    const rolesStore = createSnapshotStore<RolesPageStoreState>({
      status: "ready",
      roles: [],
      error: null,
    });
    const harnessCatalog = createSnapshotStore<RolesPageCatalogState>({
      status: "ready",
      value: { groups: [], notInstalled: [], failures: [] },
      error: null,
    });

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    // Render 1: room is undefined (loading state before groups/list resolves).
    await act(async () => {
      root!.render(
        createElement(GroupChatPage, {
          groupStore: store!,
          sessionsList,
          sessionStatus,
          workspacesList,
          rolesStore,
          loadRoles: async () => [],
          harnessCatalog,
          t: createTranslator(),
        }),
      );
    });
    expect(container.querySelector('[data-group-chat-page=""]')).not.toBeNull();

    // Render 2: room loads (undefined -> GroupRoom). Previously threw React Error #310
    // because a useMemo hook was called after `if (room === undefined) return ...`.
    await act(async () => {
      resolveList({ rooms: [room], failedHostIds: [] });
      resolveGet({ room, messages, hasMore: false });
      await Promise.all([listPromise, getPromise]);
      await Promise.resolve();
    });
    expect(container.querySelector(`[data-group-chat-page="${room.roomId}"]`)).not.toBeNull();
    expect(container.textContent).toContain("CH小队");
    expect(container.querySelector("[data-group-timeline-scroll]")).not.toBeNull();
    expect(container.querySelector("textarea")).not.toBeNull();

    // Render 3: room temporarily disappears (GroupRoom -> undefined), then returns.
    await act(async () => {
      store!.store.update((draft) => {
        draft.rooms = [];
        draft.listStatus = "ready";
      });
    });
    expect(container.querySelector('[data-group-chat-page=""]')).not.toBeNull();

    await act(async () => {
      store!.store.update((draft) => {
        draft.rooms = [room];
      });
    });
    expect(container.querySelector(`[data-group-chat-page="${room.roomId}"]`)).not.toBeNull();
  });
});

describe("useGitSummaryStatus", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;
  let gitStore: GitWorkbenchStore | null = null;

  afterEach(async () => {
    if (root !== null) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    container?.remove();
    container = null;
    gitStore?.dispose();
    gitStore = null;
  });

  it("refreshes cached session Git status on revisit, focus recovery, and short turn completion", async () => {
    let nowMs = 10_000;
    let sessionABranch = "main";
    let sessionAAdditions = 10;

    const api: GitApi = {
      repos: vi.fn(async ({ sessionId }) => ({
        workspaceRoot: `/repo/${sessionId}`,
        defaultRepoRoot: `/repo/${sessionId}`,
        repos: [
          {
            repoRoot: `/repo/${sessionId}`,
            name: sessionId,
            kind: "current" as const,
            branch: sessionId === "session-a" ? sessionABranch : "main",
          },
        ],
      })),
      status: vi.fn(async ({ sessionId }) => ({
        isGitRepo: true,
        repoRoot: `/repo/${sessionId}`,
        branch: sessionId === "session-a" ? sessionABranch : "main",
        ahead: 0,
        behind: 0,
        staged: [],
        unstaged: [],
        conflicted: [],
        stagedTotals: { additions: 0, deletions: 0 },
        unstagedTotals: {
          additions: sessionId === "session-a" ? sessionAAdditions : 0,
          deletions: 0,
        },
        canWrite: true,
      })),
      diff: vi.fn(),
      branches: vi.fn(),
      commits: vi.fn(),
      commitFiles: vi.fn(),
      stage: vi.fn(),
      unstage: vi.fn(),
      discard: vi.fn(),
      commit: vi.fn(),
      push: vi.fn(),
      pull: vi.fn(),
      checkout: vi.fn(),
      addRepo: vi.fn(),
      removeRepo: vi.fn(),
    };

    gitStore = new GitWorkbenchStore({ api, now: () => nowMs, throttleMs: 1500, storage: null });

    let latestBranch: string | undefined;
    let latestAdditions = 0;

    function Harness({
      sessionId,
      enabled,
      refreshToken,
    }: {
      readonly sessionId: SessionId;
      readonly enabled: boolean;
      readonly refreshToken?: boolean;
    }) {
      const { state } = useGitSummaryStatus({
        gitStore: gitStore!,
        sessionId,
        enabled,
        refreshToken,
      });
      latestBranch = state.status?.branch;
      latestAdditions = state.status?.unstagedTotals?.additions ?? 0;
      return null;
    }

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    // 1. Initial load for session-a
    await act(async () => {
      root!.render(
        createElement(Harness, {
          sessionId: "session-a" as SessionId,
          enabled: true,
          refreshToken: false,
        }),
      );
      await Promise.resolve();
    });
    expect(latestBranch).toBe("main");
    expect(latestAdditions).toBe(10);

    // 2. Switch to session-b, modify session-a externally, then return to session-a with unchanged refreshToken
    await act(async () => {
      root!.render(
        createElement(Harness, {
          sessionId: "session-b" as SessionId,
          enabled: true,
          refreshToken: false,
        }),
      );
      await Promise.resolve();
    });

    nowMs += 2000;
    sessionABranch = "feat/fresh";
    sessionAAdditions = 42;

    await act(async () => {
      root!.render(
        createElement(Harness, {
          sessionId: "session-a" as SessionId,
          enabled: true,
          refreshToken: false,
        }),
      );
      await Promise.resolve();
    });
    expect(latestBranch).toBe("feat/fresh");
    expect(latestAdditions).toBe(42);

    // 3. Focus recovery refreshes while active
    nowMs += 2000;
    sessionAAdditions = 77;
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();
    });
    expect(latestAdditions).toBe(77);

    // 4. Short turn completion (running: true -> false within throttle window) still refreshes
    nowMs += 300;
    await act(async () => {
      root!.render(
        createElement(Harness, {
          sessionId: "session-a" as SessionId,
          enabled: true,
          refreshToken: true,
        }),
      );
      await Promise.resolve();
    });
    nowMs += 300;
    sessionAAdditions = 105;
    await act(async () => {
      root!.render(
        createElement(Harness, {
          sessionId: "session-a" as SessionId,
          enabled: true,
          refreshToken: false,
        }),
      );
      await Promise.resolve();
    });
    expect(latestAdditions).toBe(105);
  });
});
