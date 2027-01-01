import { afterEach, describe, expect, it, vi } from "vitest";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import {
  computeMobileForegroundState,
  createMobileForegroundSource,
  startMobileNotificationsBridge,
  type MobileConnectionState,
  type MobileForegroundSource,
  type MobileNotificationsApi,
  type MobileSessionStatusEntry,
  type MobileSessionSummary,
} from "../src/client/mobile-notifications-bridge.ts";
import {
  getMobileNotificationsBridge,
  isNativeShell,
  shouldHandleServiceWorkerSessionOpen,
  type ApnsRegistrationSyncPayload,
  type MobileForegroundState,
  type MobileNotificationReceipt,
  type MobileNotificationsBridge,
} from "../src/client/shell-notifications.ts";

function makeFakeMobileBridge() {
  const regListeners = new Set<(payload: ApnsRegistrationSyncPayload) => void>();
  const testListeners = new Set<(req: { deviceId: string }) => void>();
  type ClickListener = Parameters<MobileNotificationsBridge["onNotificationClick"]>[0];
  const clickListeners = new Set<ClickListener>();
  const testResults: Array<{ ok: boolean; sent: number; reason?: string }> = [];
  const foregroundStates: MobileForegroundState[] = [];

  const bridge: MobileNotificationsBridge = {
    version: 1,
    openSettings: vi.fn(),
    onRegistrationChange: vi.fn((listener) => {
      regListeners.add(listener);
      return () => regListeners.delete(listener);
    }),
    onTestRequest: vi.fn((listener) => {
      testListeners.add(listener);
      return () => testListeners.delete(listener);
    }),
    reportTestResult: vi.fn((result) => {
      testResults.push(result);
    }),
    onNotificationClick: vi.fn((listener) => {
      clickListeners.add(listener);
      return () => clickListeners.delete(listener);
    }),
    updateForegroundState: vi.fn((state) => {
      foregroundStates.push(state);
    }),
  };

  return {
    bridge,
    testResults,
    foregroundStates,
    emitRegistration(payload: ApnsRegistrationSyncPayload) {
      for (const listener of regListeners) listener(payload);
    },
    emitTest(deviceId: string) {
      for (const listener of testListeners) listener({ deviceId });
    },
    emitClick(...args: Parameters<ClickListener>) {
      for (const listener of clickListeners) listener(...args);
    },
  };
}

function makeFakeConnection(initial = "connecting") {
  let current: string | undefined = initial;
  const listeners = new Set<() => void>();
  const connection: MobileConnectionState = {
    getSnapshot: () => current,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return {
    connection,
    set(next: string) {
      current = next;
      for (const listener of listeners) listener();
    },
  };
}

describe("getMobileNotificationsBridge", () => {
  it("validates version === 1 and required methods and marks native shell", () => {
    const emptyWin = {} as unknown as Window;
    expect(getMobileNotificationsBridge(emptyWin)).toBeUndefined();
    expect(isNativeShell(emptyWin)).toBe(false);

    const wrongVersion = {
      __codexhostMobileNotifications: { ...makeFakeMobileBridge().bridge, version: 2 },
    } as unknown as Window;
    expect(getMobileNotificationsBridge(wrongVersion)).toBeUndefined();

    const { bridge } = makeFakeMobileBridge();
    const validWin = { __codexhostMobileNotifications: bridge } as unknown as Window;
    expect(getMobileNotificationsBridge(validWin)).toBe(bridge);
    expect(isNativeShell(validWin)).toBe(true);
  });
});

describe("startMobileNotificationsBridge", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("replays APNs registration when connection becomes connected and on reconnect, and handles unregister", async () => {
    const fake = makeFakeMobileBridge();
    const conn = makeFakeConnection("connecting");
    const api: MobileNotificationsApi = {
      register: vi.fn(async () => ({ registered: true as const, devices: 1 })),
      unregister: vi.fn(async () => ({ registered: false as const, devices: 0 })),
      test: vi.fn(async () => ({ sent: 1 })),
    };

    const dispose = startMobileNotificationsBridge({
      bridge: fake.bridge,
      connection: conn.connection,
      openNotification: vi.fn(),
      api,
    });

    const payload: ApnsRegistrationSyncPayload = {
      deviceId: "iphone-1",
      alertToken: "aa".repeat(32),
      pushToStartToken: "bb".repeat(32),
      environment: "production",
      preferences: {
        enabled: true,
        needsAttention: true,
        taskFinished: true,
        hideTitles: false,
        liveActivityEnabled: true,
      },
    };

    // Emitted before connection is ready -> deferred
    fake.emitRegistration(payload);
    expect(api.register).not.toHaveBeenCalled();

    // Connection opens -> replays registration
    conn.set("connected");
    await Promise.resolve();
    expect(api.register).toHaveBeenCalledTimes(1);
    expect(api.register).toHaveBeenCalledWith({
      deviceId: "iphone-1",
      alertToken: "aa".repeat(32),
      pushToStartToken: "bb".repeat(32),
      environment: "production",
      preferences: payload.preferences,
    });

    // Drop and reconnect -> replays latest registration again
    conn.set("disconnected");
    conn.set("connected");
    await Promise.resolve();
    expect(api.register).toHaveBeenCalledTimes(2);

    // Explicit unregister calls apnsUnregister
    fake.emitRegistration({ action: "unregister", deviceId: "iphone-1" });
    await Promise.resolve();
    expect(api.unregister).toHaveBeenCalledWith("iphone-1");

    dispose();
  });

  it("handles test push requests and reports success and error results back to native shell", async () => {
    const fake = makeFakeMobileBridge();
    const conn = makeFakeConnection("connected");
    const api: MobileNotificationsApi = {
      register: vi.fn(async () => ({ registered: true as const, devices: 1 })),
      unregister: vi.fn(async () => ({ registered: false as const, devices: 0 })),
      test: vi
        .fn()
        .mockResolvedValueOnce({ sent: 1 })
        .mockResolvedValueOnce({ sent: 0, reason: "device_not_found" })
        .mockRejectedValueOnce(new Error("network offline")),
    };

    const dispose = startMobileNotificationsBridge({
      bridge: fake.bridge,
      connection: conn.connection,
      openNotification: vi.fn(),
      api,
    });

    fake.emitTest("iphone-1");
    await Promise.resolve();
    fake.emitTest("iphone-missing");
    await Promise.resolve();
    fake.emitTest("iphone-err");
    await Promise.resolve();

    expect(fake.testResults).toEqual([
      { ok: true, sent: 1 },
      { ok: false, sent: 0, reason: "device_not_found" },
      { ok: false, sent: 0, reason: "network offline" },
    ]);

    dispose();
  });

  it("queues notification clicks until connected and forwards roomId or sessionId", () => {
    const fake = makeFakeMobileBridge();
    const conn = makeFakeConnection("connecting");
    const openNotification = vi.fn();

    const dispose = startMobileNotificationsBridge({
      bridge: fake.bridge,
      connection: conn.connection,
      openNotification,
    });

    fake.emitClick({ sessionId: "sess-42" });
    expect(openNotification).not.toHaveBeenCalled();

    conn.set("connected");
    expect(openNotification).toHaveBeenCalledWith({ sessionId: "sess-42" });

    fake.emitClick({ roomId: "room-7" });
    expect(openNotification).toHaveBeenCalledWith({ roomId: "room-7" });

    dispose();
  });

  it("keeps a tap through a broken probe until its target is visible, ignoring stale attempts", () => {
    const fake = makeFakeMobileBridge();
    const conn = makeFakeConnection("connected");
    const receipts: string[] = [];
    const targets: string[] = [];
    let report: (result: MobileNotificationReceipt) => void = () => {
      throw new Error("No notification target was dispatched");
    };
    let shown = "old";
    let refresh = () => {};
    const dispose = startMobileNotificationsBridge({
      bridge: fake.bridge,
      connection: conn.connection,
      openNotification: ({ sessionId, roomId }, receipt) => {
        if (!receipt) throw new Error("Missing notification receipt");
        targets.push((sessionId ?? roomId)!);
        report = receipt;
      },
      foregroundSource: {
        statuses: () => [],
        sessions: () => ({ [shown]: { id: shown, retainedBy: { mainView: 1 } } }),
        isArchived: () => false,
        isMainViewCovered: () => false,
        isVisible: () => true,
        activeRoomId: () => null,
        subscribe: (listener) => {
          refresh = listener;
          return () => {};
        },
      },
      throttleMs: 0,
    });
    fake.emitClick({ sessionId: "wanted" }, (result) => receipts.push(result));
    const firstProbe = report;
    conn.set("disconnected");
    conn.set("connected");
    // The failed probe can report after the connection is already back.
    firstProbe("retry");
    firstProbe("cancelled");
    report("received");
    refresh();
    expect(receipts).toEqual([]);
    shown = "wanted";
    refresh();
    conn.set("disconnected");
    conn.set("connected");
    expect(receipts).toEqual(["opened"]);
    expect(targets).toEqual(["wanted", "wanted"]);

    fake.emitClick({ roomId: "room" }, (result) => receipts.push("room:" + result));
    const roomProbe = report;
    roomProbe("received");
    fake.emitClick({ sessionId: "child" }, (result) => receipts.push("child:" + result));
    roomProbe("cancelled");
    report("opened");
    fake.emitClick({ sessionId: "removed" }, (result) => receipts.push("removed:" + result));
    report("cancelled");
    expect(receipts).toEqual(["opened", "child:opened", "removed:cancelled"]);
    dispose();
  });

  it("includes unread rooms that mount after the mobile subscription, excluding only the visible room", () => {
    let focused = true;
    vi.stubGlobal("window", new EventTarget());
    vi.stubGlobal(
      "document",
      Object.assign(new EventTarget(), {
        visibilityState: "visible",
        hasFocus: () => focused,
      }),
    );
    const rooms = createSnapshotStore<readonly { roomId: string; unread: boolean }[]>([]);
    const group = {
      store: createSnapshotStore({ activeRoomId: "selected", rooms: [{ roomId: "selected" }] }),
      isViewingRoom: (id: string) => id === "selected",
    };
    let mounted = false;
    const source = createMobileForegroundSource({
      sessionStatus: createSnapshotStore(
        new Map([
          ["task", { running: false, pendingInteraction: undefined, completionUnread: true }],
        ]),
      ),
      sessionsList: createSnapshotStore({ byId: { task: { id: "task", retainedBy: {} } } }),
      workspacesList: createSnapshotStore({ archivedSessionIds: [] }),
      panelInfo: createSnapshotStore({ activePanelId: "group" }),
      isMainViewCoveredByPanel: () => true,
      getGroupStore: () => (mounted ? group : undefined),
      rooms,
    });
    const counts: number[] = [];
    const stop = source.subscribe(() =>
      counts.push(computeMobileForegroundState(source, false).state.unreadCount),
    );
    try {
      mounted = true;
      rooms.set([
        { roomId: "selected", unread: true },
        { roomId: "team", unread: true },
        { roomId: "read", unread: false },
      ]);
      focused = false;
      window.dispatchEvent(new Event("blur"));
      rooms.set([]);
      expect(counts).toEqual([2, 3, 1]);
    } finally {
      stop();
      vi.unstubAllGlobals();
    }
  });

  it("streams throttled foreground state with phase arbitration and deduplication", () => {
    vi.useFakeTimers();
    const fake = makeFakeMobileBridge();
    const conn = makeFakeConnection("connected");

    const listeners = new Set<() => void>();
    let visible = true;
    let activeRoomId: string | null = null;
    let sessions: Record<string, MobileSessionSummary> = {
      "sess-1": {
        id: "sess-1",
        displayTitle: "Main Task",
        running: false,
        blank: false,
        updatedAt: 100,
        retainedBy: { mainView: 1 },
      },
      "sess-2": {
        id: "sess-2",
        displayTitle: "Background Task",
        running: true,
        blank: false,
        updatedAt: 200,
        retainedBy: {},
      },
    };
    let statuses = new Map<string, MobileSessionStatusEntry>([
      ["sess-1", { running: false, pendingInteraction: undefined, completionUnread: false }],
      ["sess-2", { running: true, pendingInteraction: undefined, completionUnread: false }],
    ]);

    const foregroundSource: MobileForegroundSource = {
      statuses: () => statuses,
      sessions: () => sessions,
      isArchived: () => false,
      activeRoomId: () => activeRoomId,
      isMainViewCovered: () => false,
      isVisible: () => visible,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    const notify = () => {
      for (const listener of listeners) listener();
    };

    const dispose = startMobileNotificationsBridge({
      bridge: fake.bridge,
      connection: conn.connection,
      openNotification: vi.fn(),
      foregroundSource,
      throttleMs: 250,
    });

    // Initial emission: running background task while viewing sess-1
    expect(fake.foregroundStates).toHaveLength(1);
    expect(fake.foregroundStates[0]).toEqual({
      activeSessionId: "sess-1",
      activeRoomId: null,
      unreadCount: 0,
      runningCount: 1,
      pendingCount: 0,
      phase: "running",
      title: "Background Task",
      subtitle: "运行中",
      sessionId: "sess-2",
    });

    // Burst change: sess-2 requests approval -> throttled until 250ms elapses
    statuses = new Map([
      ["sess-1", { running: false, pendingInteraction: undefined, completionUnread: false }],
      ["sess-2", { running: true, pendingInteraction: { id: 1 }, completionUnread: false }],
    ]);
    notify();
    expect(fake.foregroundStates).toHaveLength(1);

    vi.advanceTimersByTime(250);
    expect(fake.foregroundStates).toHaveLength(2);
    expect(fake.foregroundStates[1]).toEqual({
      activeSessionId: "sess-1",
      activeRoomId: null,
      unreadCount: 1,
      runningCount: 1,
      pendingCount: 1,
      phase: "needs_you",
      title: "Background Task",
      subtitle: "等待处理",
      sessionId: "sess-2",
    });

    // All tasks complete -> transitions to completed
    vi.advanceTimersByTime(300);
    sessions = {
      ...sessions,
      "sess-2": { ...sessions["sess-2"]!, running: false },
    };
    statuses = new Map([
      ["sess-1", { running: false, pendingInteraction: undefined, completionUnread: false }],
      ["sess-2", { running: false, pendingInteraction: undefined, completionUnread: true }],
    ]);
    notify();
    expect(fake.foregroundStates).toHaveLength(3);
    expect(fake.foregroundStates[2]).toEqual({
      activeSessionId: "sess-1",
      activeRoomId: null,
      unreadCount: 1,
      runningCount: 0,
      pendingCount: 0,
      phase: "completed",
      subtitle: "已完成",
    });

    // Going hidden clears activeSessionId
    vi.advanceTimersByTime(300);
    visible = false;
    activeRoomId = "room-1";
    notify();
    expect(fake.foregroundStates[3]?.activeSessionId).toBeNull();
    expect(fake.foregroundStates[3]?.activeRoomId).toBeNull();

    dispose();
  });

  it("serializes concurrent registration syncs so older payloads cannot overtake newer ones", async () => {
    const fake = makeFakeMobileBridge();
    const conn = makeFakeConnection("connected");
    const resolvers: Array<() => void> = [];
    const seenTokens: string[] = [];
    const api: MobileNotificationsApi = {
      register: vi.fn((payload) => {
        seenTokens.push(payload.alertToken ?? "");
        return new Promise((resolve) => {
          resolvers.push(() => resolve({ registered: true as const, devices: 1 }));
        });
      }),
      unregister: vi.fn(async () => ({ registered: false as const, devices: 0 })),
      test: vi.fn(async () => ({ sent: 1 })),
    };

    const dispose = startMobileNotificationsBridge({
      bridge: fake.bridge,
      connection: conn.connection,
      openNotification: vi.fn(),
      api,
    });

    const prefs = {
      enabled: true,
      needsAttention: true,
      taskFinished: true,
      hideTitles: false,
      liveActivityEnabled: true,
    };
    fake.emitRegistration({
      deviceId: "iphone-1",
      alertToken: "11".repeat(32),
      environment: "production",
      preferences: prefs,
    });
    fake.emitRegistration({
      deviceId: "iphone-1",
      alertToken: "22".repeat(32),
      environment: "production",
      preferences: prefs,
    });
    fake.emitRegistration({
      deviceId: "iphone-1",
      alertToken: "33".repeat(32),
      environment: "production",
      preferences: prefs,
    });

    // Only the first request is sent while it is in flight.
    expect(seenTokens).toEqual(["11".repeat(32)]);
    resolvers.shift()?.();
    await Promise.resolve();
    await Promise.resolve();

    // After completion, only the latest payload is sent (skipping superseded intermediate one).
    expect(seenTokens).toEqual(["11".repeat(32), "33".repeat(32)]);
    resolvers.shift()?.();
    await Promise.resolve();

    dispose();
  });

  it("uses localized foreground subtitles and re-emits when locale changes", () => {
    const fake = makeFakeMobileBridge();
    const conn = makeFakeConnection("connected");
    let locale: "en" | "zh" = "en";
    const localeListeners = new Set<() => void>();

    const foregroundSource: MobileForegroundSource = {
      statuses: () =>
        new Map<string, MobileSessionStatusEntry>([
          ["sess-1", { running: true, pendingInteraction: undefined, completionUnread: false }],
        ]),
      sessions: () => ({
        "sess-1": {
          id: "sess-1",
          displayTitle: "Build",
          running: true,
          blank: false,
          updatedAt: 100,
          retainedBy: {},
        },
      }),
      isArchived: () => false,
      activeRoomId: () => null,
      isMainViewCovered: () => false,
      isVisible: () => true,
      subscribe: () => () => {},
    };

    const dispose = startMobileNotificationsBridge({
      bridge: fake.bridge,
      connection: conn.connection,
      openNotification: vi.fn(),
      foregroundSource,
      getForegroundCopy: () =>
        locale === "en"
          ? {
              needsYou: "Waiting for you",
              running: "Running",
              runningCount: (c) => `${String(c)} tasks running`,
              completed: "Completed",
            }
          : {
              needsYou: "等待处理",
              running: "运行中",
              runningCount: (c) => `${String(c)} 个任务运行中`,
              completed: "已完成",
            },
      subscribeLocale: (listener) => {
        localeListeners.add(listener);
        return () => localeListeners.delete(listener);
      },
    });

    expect(fake.foregroundStates[0]?.subtitle).toBe("Running");
    locale = "zh";
    for (const listener of localeListeners) listener();
    expect(fake.foregroundStates[1]?.subtitle).toBe("运行中");

    dispose();
  });

  it("forwards server hostId from apnsRegister response to bridge.reportRegistrationSync", async () => {
    const fake = makeFakeMobileBridge();
    const syncResults: Array<{
      ok: boolean;
      reason?: string;
      hostId?: string;
      action?: "register" | "unregister";
      requestId?: string;
    }> = [];
    fake.bridge.reportRegistrationSync = vi.fn((res) => {
      syncResults.push(res);
    });
    const conn = makeFakeConnection("connected");
    const api: MobileNotificationsApi = {
      register: vi.fn(async () => ({
        registered: true as const,
        devices: 1,
        hostId: "direct-server-host-id",
      })),
      unregister: vi.fn(async () => ({ registered: false as const, devices: 0 })),
      test: vi.fn(async () => ({ sent: 1 })),
    };

    const dispose = startMobileNotificationsBridge({
      bridge: fake.bridge,
      connection: conn.connection,
      openNotification: vi.fn(),
      api,
    });

    fake.emitRegistration({
      deviceId: "iphone-direct",
      alertToken: "aa".repeat(32),
      environment: "production",
      preferences: {
        enabled: true,
        needsAttention: true,
        taskFinished: true,
        hideTitles: false,
        liveActivityEnabled: false,
      },
    });
    await Promise.resolve();

    expect(syncResults).toEqual([
      { ok: true, action: "register", hostId: "direct-server-host-id" },
    ]);

    fake.emitRegistration({
      action: "unregister",
      deviceId: "iphone-direct",
      requestId: "unreg-req-1",
    });
    await Promise.resolve();

    expect(syncResults[1]).toEqual({
      ok: true,
      action: "unregister",
      requestId: "unreg-req-1",
    });
    dispose();
  });
});

describe("shouldHandleServiceWorkerSessionOpen", () => {
  it("rejects mismatched or hostless messages inside Relay v2 shell while allowing exact hostId", () => {
    const relayWin = {
      __CODEXHOST_RELAY_V2__: { hostId: "host-b" },
    } as unknown as Window;

    expect(
      shouldHandleServiceWorkerSessionOpen(
        { type: "codexhost/open-session", hostId: "host-b" },
        { targetWindow: relayWin },
      ),
    ).toBe(true);
    expect(
      shouldHandleServiceWorkerSessionOpen(
        { type: "codexhost/open-session", hostId: "host-a" },
        { targetWindow: relayWin },
      ),
    ).toBe(false);
    expect(
      shouldHandleServiceWorkerSessionOpen(
        { type: "codexhost/open-session" },
        { targetWindow: relayWin },
      ),
    ).toBe(false);
    expect(
      shouldHandleServiceWorkerSessionOpen(
        { type: "codexhost/open-session", hostId: "host-b", hostBindingMissing: true },
        { targetWindow: relayWin },
      ),
    ).toBe(false);
  });

  it("allows legacy hostless messages on direct standalone origins but blocks mismatched hostId", () => {
    const directWin = {} as unknown as Window;
    expect(
      shouldHandleServiceWorkerSessionOpen(
        { type: "codexhost/open-session" },
        { targetWindow: directWin },
      ),
    ).toBe(true);
    expect(
      shouldHandleServiceWorkerSessionOpen(
        { type: "codexhost/open-session", hostId: "host-a" },
        { targetWindow: directWin, currentHostId: "host-b" },
      ),
    ).toBe(false);
    expect(
      shouldHandleServiceWorkerSessionOpen(
        { type: "codexhost/open-session", hostId: "host-a" },
        { targetWindow: directWin, currentHostId: "host-a" },
      ),
    ).toBe(true);
  });
});

describe("computeMobileForegroundState group member muting (#3441)", () => {
  it("excludes routine group member completionUnread and in-flight room unread while keeping pending interactions and settled rooms", () => {
    const groupMembers = new Set(["member-a", "member-b"]);
    let muted = true;
    const room = { roomId: "room-1", unread: true, running: true };
    const statuses = new Map<string, MobileSessionStatusEntry>([
      ["member-a", { running: false, pendingInteraction: undefined, completionUnread: true }],
      ["member-b", { running: true, pendingInteraction: undefined, completionUnread: false }],
    ]);
    const sessions: Record<string, MobileSessionSummary> = {
      "member-a": { id: "member-a", displayTitle: "Worker A", retainedBy: {} },
      "member-b": { id: "member-b", displayTitle: "Worker B", running: true, retainedBy: {} },
    };
    const source: MobileForegroundSource = {
      rooms: () => [room],
      statuses: () => statuses,
      sessions: () => sessions,
      isArchived: () => false,
      isGroupMemberSession: (id) => groupMembers.has(id),
      muteGroupMemberNotifications: () => muted,
      activeRoomId: () => null,
      isMainViewCovered: () => false,
      isVisible: () => true,
      subscribe: () => () => {},
    };

    // During an active group run, member-a's routine completionUnread and running room do not add to unreadCount.
    const duringRun = computeMobileForegroundState(source, false);
    expect(duringRun.state.runningCount).toBe(1);
    expect(duringRun.state.unreadCount).toBe(0);

    // An approval/question on a member DOES count toward pendingCount and unreadCount.
    statuses.set("member-a", {
      running: false,
      pendingInteraction: { kind: "approval" },
      completionUnread: false,
    });
    const waiting = computeMobileForegroundState(source, true);
    expect(waiting.state.pendingCount).toBe(1);
    expect(waiting.state.unreadCount).toBe(1);

    // Once the room settles (`running: false`), the room counts once while member-a's routine completionUnread stays muted.
    statuses.set("member-a", {
      running: false,
      pendingInteraction: undefined,
      completionUnread: true,
    });
    statuses.set("member-b", {
      running: false,
      pendingInteraction: undefined,
      completionUnread: true,
    });
    sessions["member-b"] = { ...sessions["member-b"]!, running: false };
    room.running = false;
    const settled = computeMobileForegroundState(source, true);
    expect(settled.state.runningCount).toBe(0);
    expect(settled.state.unreadCount).toBe(1);

    // Disabling mute restores full member + room unread count.
    muted = false;
    const unmuted = computeMobileForegroundState(source, true);
    expect(unmuted.state.unreadCount).toBe(3);
  });

  it("preserves failed background group member unread and in-flight room failure alerts when muted (#3441)", () => {
    const groupMembers = new Set(["member-a", "member-b"]);
    const failedSessions = new Set<string>();
    const failedRooms = new Set<string>();
    const room = { roomId: "room-1", unread: true, running: true };
    const statuses = new Map<string, MobileSessionStatusEntry>([
      ["member-a", { running: false, pendingInteraction: undefined, completionUnread: true }],
      ["member-b", { running: true, pendingInteraction: undefined, completionUnread: false }],
    ]);
    const sessions: Record<string, MobileSessionSummary> = {
      "member-a": { id: "member-a", displayTitle: "Worker A", retainedBy: {} },
      "member-b": { id: "member-b", displayTitle: "Worker B", running: true, retainedBy: {} },
    };
    const source: MobileForegroundSource = {
      rooms: () => [room],
      statuses: () => statuses,
      sessions: () => sessions,
      isArchived: () => false,
      isGroupMemberSession: (id) => groupMembers.has(id),
      muteGroupMemberNotifications: () => true,
      isFailedSession: (id) => failedSessions.has(id),
      isFailedRoom: (id) => failedRooms.has(id),
      activeRoomId: () => null,
      isMainViewCovered: () => false,
      isVisible: () => true,
      subscribe: () => () => {},
    };

    expect(computeMobileForegroundState(source, false).state.unreadCount).toBe(0);

    // Failed background member counts in unreadCount even while muted.
    failedSessions.add("member-a");
    expect(computeMobileForegroundState(source, false).state.unreadCount).toBe(1);

    // Failed in-flight room also counts in unreadCount even while room.running is true.
    failedSessions.clear();
    failedRooms.add("room-1");
    expect(computeMobileForegroundState(source, false).state.unreadCount).toBe(1);
  });
});
