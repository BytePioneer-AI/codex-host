// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import type { Context as ClientContext } from "@deepseek-ai/cordis";
import type {
  GroupRoom,
  HostExtensionRuntimeEntry,
  ThreadGroupsSnapshot,
  WebExtensionActiveSession,
} from "@codexhost/shared-contracts";
import { createWebExtensionApi } from "../src/client/native-extensions/api.ts";
import { startWebNativeExtensionHost } from "../src/client/native-extensions/host.ts";
import type { WebNativeExtensionRpcClient } from "../src/client/native-extensions/rpc.ts";

interface Store<T> {
  getSnapshot(): T;
  subscribe(listener: () => void): () => void;
  set(next: T): void;
  listenerCount(): number;
}

function createStore<T>(initial: T): Store<T> {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set(next) {
      state = next;
      for (const listener of [...listeners]) listener();
    },
    listenerCount: () => listeners.size,
  };
}

interface SessionSummaryFixture {
  id: string;
  displayTitle: string;
  cwd?: string;
  parentId?: string;
  running: boolean;
  blank: boolean;
  retainedBy: { mainView?: number };
  projectionValues?: { remoteHost?: unknown };
}

interface SessionListFixture {
  byId: Record<string, SessionSummaryFixture>;
  projectionsBySession?: Record<string, { values?: { remoteHost?: unknown } }>;
}

interface WorkspaceFixture {
  workspaceId: string;
  path: string;
  sessionIds: string[];
  remote?: { hostId: string };
}

function createEntry(): HostExtensionRuntimeEntry {
  return {
    id: "sample-ext",
    activationId: "00000000-0000-4000-8000-000000000001",
    digest: "a".repeat(64),
    installedAt: "2026-11-27T00:00:00.000Z",
    settingsRevision: 1,
    manifest: {
      manifestVersion: 2,
      id: "sample-ext",
      name: { en: "Sample", "zh-CN": "示例" },
      version: "1.0.0",
      description: { en: "Sample", "zh-CN": "示例" },
      web: { apiVersion: 1, entry: "web/index.mjs" },
    },
  };
}

function createMockRpc(): WebNativeExtensionRpcClient {
  return {
    snapshot: vi.fn(),
    settingsGet: vi.fn(),
    settingsSet: vi.fn(),
    backendInvoke: vi.fn(),
  };
}

function createMockCtx(services: Record<string, unknown>): ClientContext {
  return {
    get(name: string) {
      return services[name];
    },
  } as unknown as ClientContext;
}

describe("WebExtensionApi main panel navigation", () => {
  it("only selects live main panels owned by this activation", () => {
    let selected: string | undefined;
    const services = {
      slots: { inject: () => () => undefined },
      layout: {
        selectPanel(id: string) {
          selected = id;
        },
      },
    };
    const managed = createWebExtensionApi({
      ctx: createMockCtx(services),
      document,
      entry: createEntry(),
      rpc: createMockRpc(),
      onSettingsRevisionObserved: () => undefined,
    });
    const { register, openMain } = managed.api.panels;
    const panel = { id: "inbox", title: "Inbox", render: () => undefined };
    register({ ...panel, placement: "sidebar" });
    expect(openMain?.("inbox")).toBe(false);
    const remove = register({ ...panel, placement: "main" });
    expect(openMain?.("cx-ext-panel:other:main:inbox")).toBe(false);
    expect(selected).toBeUndefined();
    expect(openMain?.("inbox")).toBe(true);
    expect(selected).toBe("cx-ext-panel:sample-ext:main:inbox");
    remove();
    expect(openMain?.("inbox")).toBe(false);
    register({ ...panel, placement: "main" });
    managed.reclaim();
    expect(openMain?.("inbox")).toBe(false);
  });
});

describe("WebExtensionApi session context and composer-dock region", () => {
  it("returns null when sessions service is absent or no session is retained by mainView", () => {
    const absent = createWebExtensionApi({
      ctx: createMockCtx({}),
      document,
      entry: createEntry(),
      rpc: createMockRpc(),
      onSettingsRevisionObserved: () => undefined,
    });
    expect(absent.api.session.getActive()).toBeNull();
    const stopAbsent = absent.api.session.onChange(() => undefined);
    stopAbsent();
    absent.reclaim();

    const sessionsStore = createStore<SessionListFixture>({
      byId: {
        s1: {
          id: "s1",
          displayTitle: "Background thread",
          cwd: "/repo/a",
          running: false,
          blank: false,
          retainedBy: {},
        },
      },
    });
    const managed = createWebExtensionApi({
      ctx: createMockCtx({ sessions: { list: sessionsStore } }),
      document,
      entry: createEntry(),
      rpc: createMockRpc(),
      onSettingsRevisionObserved: () => undefined,
    });
    expect(managed.api.session.getActive()).toBeNull();
    managed.reclaim();
  });

  it("reads local, worktree, workspace-fallback, blank, and remote active session snapshots", () => {
    const sessionsStore = createStore<SessionListFixture>({
      byId: {
        local: {
          id: "local",
          displayTitle: "Worktree thread",
          cwd: "/repo/worktrees/feat",
          running: true,
          blank: false,
          retainedBy: { mainView: 1 },
        },
      },
    });
    const workspacesStore = createStore<{ items: WorkspaceFixture[] }>({
      items: [
        {
          workspaceId: "ws-1",
          path: "/repo/main",
          sessionIds: ["local", "blank-1", "parent-remote"],
        },
        {
          workspaceId: "ws-remote",
          path: "/remote/repo",
          sessionIds: ["remote-via-ws"],
          remote: { hostId: "peer-1" },
        },
      ],
    });
    const subagentParents: Record<string, { parentSessionId: string }> = {
      "child-of-remote": { parentSessionId: "parent-remote" },
      "child-of-worktree": { parentSessionId: "local" },
      "child-of-projectless": { parentSessionId: "parent-projectless" },
    };
    const managed = createWebExtensionApi({
      ctx: createMockCtx({
        sessions: {
          list: sessionsStore,
          subagentAddress: (id: string) => subagentParents[id],
        },
        workspaces: { list: workspacesStore },
      }),
      document,
      entry: createEntry(),
      rpc: createMockRpc(),
      onSettingsRevisionObserved: () => undefined,
    });

    // Worktree summary.cwd takes precedence over workspace.path; snapshot is cloned.
    const first = managed.api.session.getActive();
    expect(first).toEqual({
      id: "local",
      title: "Worktree thread",
      cwd: "/repo/worktrees/feat",
      workspaceId: "ws-1",
      isBlank: false,
      isRemote: false,
      running: true,
    });
    if (first !== null) {
      (first as { cwd: string | null }).cwd = "/mutated";
    }
    expect(managed.api.session.getActive()?.cwd).toBe("/repo/worktrees/feat");

    // Blank session falls back to owning workspace.path when summary.cwd is omitted.
    sessionsStore.set({
      byId: {
        "blank-1": {
          id: "blank-1",
          displayTitle: "New session",
          running: false,
          blank: true,
          retainedBy: { mainView: 1 },
        },
      },
    });
    expect(managed.api.session.getActive()).toEqual({
      id: "blank-1",
      title: "New session",
      cwd: "/repo/main",
      workspaceId: "ws-1",
      isBlank: true,
      isRemote: false,
      running: false,
    });

    // Projectless blank session reports null cwd and workspaceId.
    sessionsStore.set({
      byId: {
        "blank-free": {
          id: "blank-free",
          displayTitle: "Blank",
          running: false,
          blank: true,
          retainedBy: { mainView: 1 },
        },
      },
    });
    expect(managed.api.session.getActive()).toEqual({
      id: "blank-free",
      title: "Blank",
      cwd: null,
      workspaceId: null,
      isBlank: true,
      isRemote: false,
      running: false,
    });

    // Remote session detected via web-remote prefix, remote workspace, or parent projection.
    sessionsStore.set({
      byId: {
        "web-remote:peer:t1": {
          id: "web-remote:peer:t1",
          displayTitle: "Remote thread",
          cwd: "/srv/app",
          running: false,
          blank: false,
          retainedBy: { mainView: 1 },
        },
      },
    });
    expect(managed.api.session.getActive()?.isRemote).toBe(true);

    sessionsStore.set({
      byId: {
        "remote-via-ws": {
          id: "remote-via-ws",
          displayTitle: "Remote workspace thread",
          running: false,
          blank: false,
          retainedBy: { mainView: 1 },
        },
      },
    });
    expect(managed.api.session.getActive()).toMatchObject({
      cwd: "/remote/repo",
      workspaceId: "ws-remote",
      isRemote: true,
    });

    sessionsStore.set({
      byId: {
        "parent-remote": {
          id: "parent-remote",
          displayTitle: "Parent",
          running: false,
          blank: false,
          retainedBy: {},
        },
        "child-of-remote": {
          id: "child-of-remote",
          displayTitle: "Child subagent",
          running: true,
          blank: false,
          retainedBy: { mainView: 1 },
        },
      },
      projectionsBySession: {
        "parent-remote": { values: { remoteHost: { hostId: "peer-2" } } },
      },
    });
    expect(managed.api.session.getActive()).toMatchObject({
      id: "child-of-remote",
      workspaceId: "ws-1",
      isRemote: true,
    });

    // Subagent without its own cwd inherits its parent's worktree cwd instead of the main workspace path.
    sessionsStore.set({
      byId: {
        local: {
          id: "local",
          displayTitle: "Worktree parent",
          cwd: "/repo/worktrees/feat",
          running: false,
          blank: false,
          retainedBy: {},
        },
        "child-of-worktree": {
          id: "child-of-worktree",
          displayTitle: "Worktree subagent",
          running: true,
          blank: false,
          retainedBy: { mainView: 1 },
        },
      },
    });
    expect(managed.api.session.getActive()).toEqual({
      id: "child-of-worktree",
      title: "Worktree subagent",
      cwd: "/repo/worktrees/feat",
      workspaceId: "ws-1",
      isBlank: false,
      isRemote: false,
      running: true,
    });

    // Subagent under a projectless parent inherits its parent's cwd even without a workspace.
    sessionsStore.set({
      byId: {
        "parent-projectless": {
          id: "parent-projectless",
          displayTitle: "Projectless parent",
          cwd: "/tmp/standalone",
          running: false,
          blank: false,
          retainedBy: {},
        },
        "child-of-projectless": {
          id: "child-of-projectless",
          displayTitle: "Projectless subagent",
          running: false,
          blank: false,
          retainedBy: { mainView: 1 },
        },
      },
    });
    expect(managed.api.session.getActive()).toEqual({
      id: "child-of-projectless",
      title: "Projectless subagent",
      cwd: "/tmp/standalone",
      workspaceId: null,
      isBlank: false,
      isRemote: false,
      running: false,
    });

    managed.reclaim();
  });

  it("subscribes lazily, deduplicates unchanged snapshots, isolates errors, and cleans up on reclaim", () => {
    const sessionsStore = createStore<SessionListFixture>({
      byId: {
        s1: {
          id: "s1",
          displayTitle: "Thread 1",
          cwd: "/repo/one",
          running: false,
          blank: false,
          retainedBy: { mainView: 1 },
        },
      },
    });
    const workspacesStore = createStore<{ items: WorkspaceFixture[] }>({
      items: [{ workspaceId: "ws-1", path: "/repo/one", sessionIds: ["s1"] }],
    });
    const panelInfoStore = createStore<{ activePanelId: string | null }>({
      activePanelId: null,
    });
    const managed = createWebExtensionApi({
      ctx: createMockCtx({
        sessions: { list: sessionsStore },
        workspaces: { list: workspacesStore },
        layout: { panelInfo: panelInfoStore },
      }),
      document,
      entry: createEntry(),
      rpc: createMockRpc(),
      onSettingsRevisionObserved: () => undefined,
    });

    // No underlying store subscription until a listener is registered.
    expect(sessionsStore.listenerCount()).toBe(0);
    expect(workspacesStore.listenerCount()).toBe(0);
    expect(panelInfoStore.listenerCount()).toBe(0);

    const events: Array<WebExtensionActiveSession | null> = [];
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const stopBad = managed.api.session.onChange(() => {
      throw new Error("boom");
    });
    const stopGood = managed.api.session.onChange((session) => {
      events.push(session);
    });

    // Does not replay initial value; subscribes once to each store.
    expect(events).toHaveLength(0);
    expect(sessionsStore.listenerCount()).toBe(1);
    expect(workspacesStore.listenerCount()).toBe(1);
    expect(panelInfoStore.listenerCount()).toBe(1);

    // Unrelated catalog update does not trigger listeners.
    sessionsStore.set({
      byId: {
        ...sessionsStore.getSnapshot().byId,
        bg: {
          id: "bg",
          displayTitle: "Other",
          cwd: "/repo/other",
          running: true,
          blank: false,
          retainedBy: {},
        },
      },
    });
    expect(events).toHaveLength(0);

    // Running state change emits once and isolates the throwing listener.
    sessionsStore.set({
      byId: {
        s1: {
          id: "s1",
          displayTitle: "Thread 1",
          cwd: "/repo/one",
          running: true,
          blank: false,
          retainedBy: { mainView: 1 },
        },
      },
    });
    expect(events).toHaveLength(1);
    expect(events[0]?.running).toBe(true);
    expect(errorSpy).toHaveBeenCalledTimes(1);

    // Workspace update assigning a workspaceId emits cleanly.
    workspacesStore.set({
      items: [{ workspaceId: "ws-2", path: "/repo/one", sessionIds: ["s1"] }],
    });
    expect(events).toHaveLength(2);
    expect(events[1]?.workspaceId).toBe("ws-2");

    // Opening a global main panel (e.g. Plugins) hides the conversation: getActive() becomes null
    // and onChange emits null, then re-emits the session when returning to the conversation.
    panelInfoStore.set({ activePanelId: "codexhost-plugins" });
    expect(managed.api.session.getActive()).toBeNull();
    expect(events).toHaveLength(3);
    expect(events[2]).toBeNull();

    panelInfoStore.set({ activePanelId: null });
    expect(managed.api.session.getActive()?.id).toBe("s1");
    expect(events).toHaveLength(4);
    expect(events[3]?.id).toBe("s1");

    // Clearing mainView emits null.
    sessionsStore.set({ byId: {} });
    expect(events).toHaveLength(5);
    expect(events[4]).toBeNull();

    // Unsubscribing all listeners detaches store subscriptions.
    stopBad();
    stopGood();
    expect(sessionsStore.listenerCount()).toBe(0);
    expect(workspacesStore.listenerCount()).toBe(0);
    expect(panelInfoStore.listenerCount()).toBe(0);

    // Re-subscribe then reclaim: store subscriptions detach and API guards reject calls.
    managed.api.session.onChange(() => undefined);
    expect(sessionsStore.listenerCount()).toBe(1);
    expect(panelInfoStore.listenerCount()).toBe(1);
    managed.reclaim();
    expect(sessionsStore.listenerCount()).toBe(0);
    expect(workspacesStore.listenerCount()).toBe(0);
    expect(panelInfoStore.listenerCount()).toBe(0);
    expect(() => managed.api.session.getActive()).toThrow(/unloading|aborted/iu);
    expect(() => managed.api.session.onChange(() => undefined)).toThrow(/unloading|aborted/iu);
    errorSpy.mockRestore();
  });

  it("mounts into composer-dock within the main conversation region without targeting embedded sidebar docks", () => {
    document.body.innerHTML = `
      <div data-cx-region="app">
        <aside data-cx-region="sidebar">
          <div data-cx-region="composer-dock" id="embedded-dock"></div>
        </aside>
        <main data-cx-region="conversation">
          <div data-cx-region="composer-dock" id="main-dock"><span id="existing"></span></div>
        </main>
      </div>
    `;
    const managed = createWebExtensionApi({
      ctx: createMockCtx({}),
      document,
      entry: createEntry(),
      rpc: createMockRpc(),
      onSettingsRevisionObserved: () => undefined,
    });

    const mount = managed.api.dom.mount("composer-dock", "prepend");
    expect(mount).toBeDefined();
    expect(mount?.container.parentElement?.id).toBe("main-dock");
    expect(mount?.container.nextElementSibling?.id).toBe("existing");
    managed.reclaim();
    expect(document.getElementById("main-dock")?.children).toHaveLength(1);

    // When conversation is not mounted in the app shell (e.g. Plugins or other global main panels),
    // do not mount into embedded docks.
    document.body.innerHTML = `
      <div data-cx-region="app">
        <aside data-cx-region="sidebar">
          <div data-cx-region="composer-dock" id="embedded-dock"></div>
        </aside>
      </div>
    `;
    const managedNoConv = createWebExtensionApi({
      ctx: createMockCtx({}),
      document,
      entry: createEntry(),
      rpc: createMockRpc(),
      onSettingsRevisionObserved: () => undefined,
    });
    expect(managedNoConv.api.dom.mount("composer-dock", "prepend")).toBeUndefined();
    managedNoConv.reclaim();

    // In standalone DOM without an app shell wrapper, composer-dock resolves directly.
    document.body.innerHTML = `<div data-cx-region="composer-dock" id="standalone-dock"></div>`;
    const managedStandalone = createWebExtensionApi({
      ctx: createMockCtx({}),
      document,
      entry: createEntry(),
      rpc: createMockRpc(),
      onSettingsRevisionObserved: () => undefined,
    });
    const standaloneMount = managedStandalone.api.dom.mount("composer-dock");
    expect(standaloneMount?.container.parentElement?.id).toBe("standalone-dock");
    managedStandalone.reclaim();
  });

  it("marks, unmarks, and restores DOM attributes on reclaim without pinning removed nodes", () => {
    const connected = document.createElement("div");
    connected.setAttribute("data-cx-ext-sample-ext-badge", "original");
    document.body.appendChild(connected);
    const detached = document.createElement("span");

    const managed = createWebExtensionApi({
      ctx: createMockCtx({}),
      document,
      entry: createEntry(),
      rpc: createMockRpc(),
      onSettingsRevisionObserved: () => undefined,
    });

    managed.api.dom.mark(connected, "badge");
    managed.api.dom.mark(detached, "pill");
    expect(connected.getAttribute("data-cx-ext-sample-ext-badge")).toBe("");
    expect(detached.hasAttribute("data-cx-ext-sample-ext-pill")).toBe(true);

    managed.api.dom.unmark(detached, "pill");
    expect(detached.hasAttribute("data-cx-ext-sample-ext-pill")).toBe(false);

    managed.api.dom.mark(detached, "pill");
    managed.reclaim();
    expect(connected.getAttribute("data-cx-ext-sample-ext-badge")).toBe("original");
    expect(detached.hasAttribute("data-cx-ext-sample-ext-pill")).toBe(false);
    connected.remove();
  });

  it("restores detached marked elements on reclaim even when WeakRef is unavailable", () => {
    const originalWeakRef = globalThis.WeakRef;
    Object.defineProperty(globalThis, "WeakRef", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    try {
      const detached = document.createElement("span");
      const managed = createWebExtensionApi({
        ctx: createMockCtx({}),
        document,
        entry: createEntry(),
        rpc: createMockRpc(),
        onSettingsRevisionObserved: () => undefined,
      });

      managed.api.dom.mark(detached, "pill");
      expect(detached.hasAttribute("data-cx-ext-sample-ext-pill")).toBe(true);

      managed.reclaim();
      expect(detached.hasAttribute("data-cx-ext-sample-ext-pill")).toBe(false);
    } finally {
      Object.defineProperty(globalThis, "WeakRef", {
        value: originalWeakRef,
        configurable: true,
        writable: true,
      });
    }
  });
});

function createWebGroupRoom(
  roomId: string,
  title: string,
  members: Array<{
    memberId: string;
    threadId: string;
    displayName: string;
    status?: "active" | "muted" | "removed";
    showInSidebar?: boolean;
    hostId?: string;
    formerThreadIds?: string[];
  }>,
  leaderMemberId?: string,
): GroupRoom {
  const ts = "2026-02-01T00:00:00.000Z";
  return {
    roomId,
    title,
    defaultCwd: "/repo",
    unmentionedPolicy: "none",
    ...(leaderMemberId !== undefined ? { leaderMemberId } : {}),
    allowAgentMentions: true,
    maxAgentHops: 10,
    lastSeq: 0,
    rosterVersion: 1,
    memoryVersion: 0,
    humanEpoch: 1,
    relayPaused: false,
    pinned: false,
    createdAt: ts,
    updatedAt: ts,
    members: members.map((m, idx) => ({
      memberId: m.memberId,
      threadId: m.threadId,
      ...(m.hostId !== undefined ? { hostId: m.hostId } : {}),
      ...(m.formerThreadIds !== undefined ? { formerThreadIds: m.formerThreadIds } : {}),
      harnessId: "codex",
      handle: `member-${idx}`,
      displayName: m.displayName,
      status: m.status ?? "active",
      ...(m.showInSidebar !== undefined ? { showInSidebar: m.showInSidebar } : {}),
      joinedAtSeq: 0,
      lastDeliveredSeq: 0,
      lastRosterVersion: 1,
      lastMemoryVersion: 0,
      createdAt: ts,
    })),
  };
}

describe("WebExtensionApi threads.watchGroups", () => {
  it("clones snapshots, isolates sync/async errors, and cleans up on unsubscribe and reclaim", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const relayListeners = new Set<(snapshot: ThreadGroupsSnapshot) => void>();
    const stopRelay = vi.fn();
    const watchThreadGroups = vi.fn((listener: (snapshot: ThreadGroupsSnapshot) => void) => {
      relayListeners.add(listener);
      return () => {
        relayListeners.delete(listener);
        stopRelay();
      };
    });
    const emitGroups = (snapshot: ThreadGroupsSnapshot): void => {
      for (const listener of [...relayListeners]) listener(snapshot);
    };
    const managed = createWebExtensionApi({
      ctx: createMockCtx({}),
      document,
      entry: createEntry(),
      rpc: createMockRpc(),
      watchThreadGroups,
      onSettingsRevisionObserved: () => undefined,
    });

    const received: ThreadGroupsSnapshot[] = [];
    expect(() =>
      managed.api.threads!.watchGroups!("not-a-fn" as unknown as (s: ThreadGroupsSnapshot) => void),
    ).toThrow(/requires a function/iu);

    const stopBadSync = managed.api.threads!.watchGroups!(() => {
      throw new Error("sync boom");
    });
    const stopBadAsync = managed.api.threads!.watchGroups!(async () => {
      throw new Error("async boom");
    });
    const stopGood = managed.api.threads!.watchGroups!((snapshot) => {
      received.push(snapshot);
      const mutable = snapshot.groups["r1"] as { title: string };
      mutable.title = "Mutated";
    });

    const sourceSnapshot: ThreadGroupsSnapshot = {
      groups: { r1: { roomId: "r1", title: "Alpha", updatedAtMs: 1_000 } },
      memberships: {
        t1: [
          {
            roomId: "r1",
            memberId: "m1",
            displayName: "Agent 1",
            status: "active",
            showInSidebar: false,
            isLeader: true,
          },
        ],
      },
    };
    emitGroups(sourceSnapshot);
    await Promise.resolve();

    expect(received).toHaveLength(1);
    expect(sourceSnapshot.groups["r1"]?.title).toBe("Alpha");
    expect(errorSpy).toHaveBeenCalledTimes(2);

    stopBadSync();
    stopBadAsync();
    stopGood();
    expect(stopRelay).toHaveBeenCalledTimes(3);

    // Unsubscribe stops further deliveries; reclaim aborts API calls and releases tracked watchers.
    emitGroups(sourceSnapshot);
    expect(received).toHaveLength(1);

    const stopAfterReclaim = managed.api.threads!.watchGroups!(() => undefined);
    expect(stopAfterReclaim).toBeTypeOf("function");
    managed.reclaim();
    expect(stopRelay).toHaveBeenCalledTimes(4);
    expect(() => managed.api.threads!.watchGroups!(() => undefined)).toThrow(/unloading|aborted/iu);
    errorSpy.mockRestore();
  });

  it("shares one on-demand groupsList subscription in Web host, pushes updates, and aborts on dispose", async () => {
    let rooms: GroupRoom[] = [
      createWebGroupRoom(
        "11111111-1111-4111-8111-111111111111",
        "Design",
        [
          {
            memberId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            threadId: "t-multi",
            displayName: "Planner",
            showInSidebar: false,
          },
        ],
        "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      ),
      createWebGroupRoom("22222222-2222-4222-8222-222222222222", "Review", [
        {
          memberId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          threadId: "t-multi",
          displayName: "Reviewer",
          status: "muted",
        },
      ]),
    ];
    let triggerEvent: (() => void) | undefined;
    const groupsList = vi.fn(async () => ({ rooms }));
    const entryA = createEntry();
    const entryB = { ...createEntry(), id: "second-ext" };
    let enabledEntries: HostExtensionRuntimeEntry[] = [entryA, entryB];
    const rpc: WebNativeExtensionRpcClient = {
      snapshot: vi.fn(async () => ({ revision: 1, extensions: enabledEntries })),
      settingsGet: vi.fn(),
      settingsSet: vi.fn(),
      backendInvoke: vi.fn(),
      groupsList,
    };

    const snapsA: ThreadGroupsSnapshot[] = [];
    const snapsB: ThreadGroupsSnapshot[] = [];
    let stopA: (() => void) | undefined;
    let stopB: (() => void) | undefined;

    const host = startWebNativeExtensionHost({
      ctx: createMockCtx({}),
      document,
      rpc,
      importModule: async (url) => {
        if (url.includes("second-ext")) {
          return {
            activate(
              api: Parameters<typeof createWebExtensionApi>[0] extends never
                ? never
                : {
                    threads?: {
                      watchGroups?: (cb: (s: ThreadGroupsSnapshot) => void) => () => void;
                    };
                  },
            ) {
              stopB = api.threads?.watchGroups?.((s) => snapsB.push(s));
            },
          };
        }
        return {
          activate(api: {
            threads?: { watchGroups?: (cb: (s: ThreadGroupsSnapshot) => void) => () => void };
          }) {
            stopA = api.threads?.watchGroups?.((s) => {
              snapsA.push(s);
              (s.groups["11111111-1111-4111-8111-111111111111"] as { title: string }).title =
                "Dirty A";
            });
          },
        };
      },
      subscribeEvents: (onChanged) => {
        triggerEvent = onChanged;
        return () => undefined;
      },
      pollIntervalMs: 60_000,
    });

    await vi.waitFor(() => {
      expect(snapsA).toHaveLength(1);
      expect(snapsB).toHaveLength(1);
    });
    expect(groupsList).toHaveBeenCalledTimes(1);
    expect(snapsB[0]?.groups["11111111-1111-4111-8111-111111111111"]?.title).toBe("Design");
    expect(snapsB[0]?.memberships["t-multi"]).toHaveLength(2);

    // Live group update coalesces and broadcasts to active subscribers.
    rooms = [
      ...rooms,
      createWebGroupRoom("33333333-3333-4333-8333-333333333333", "Ship", [
        {
          memberId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
          threadId: "t-new",
          displayName: "Shipper",
        },
      ]),
    ];
    triggerEvent?.();
    await vi.waitFor(() => {
      expect(snapsA).toHaveLength(2);
      expect(snapsB).toHaveLength(2);
    });
    expect(snapsB[1]?.memberships["t-new"]).toHaveLength(1);

    // Unsubscribing all extension listeners resets relay; events no longer fetch groupsList.
    stopA?.();
    stopB?.();
    groupsList.mockClear();
    triggerEvent?.();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(groupsList).not.toHaveBeenCalled();

    // Disabling all extensions reclaims active subscriptions cleanly.
    const callsBeforeDisable = (rpc.snapshot as ReturnType<typeof vi.fn>).mock.calls.length;
    enabledEntries = [];
    triggerEvent?.();
    await vi.waitFor(() =>
      expect((rpc.snapshot as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(
        callsBeforeDisable,
      ),
    );

    host.dispose();
  });
});
