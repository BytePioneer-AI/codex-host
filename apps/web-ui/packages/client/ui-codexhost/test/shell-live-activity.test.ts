import { afterEach, describe, expect, it, vi } from "vitest";
import * as foreground from "../src/client/mobile-notifications-bridge.ts";
import type {
  MobileForegroundSource,
  MobileSessionStatusEntry,
  MobileSessionSummary,
} from "../src/client/mobile-notifications-bridge.ts";
import { ShellLiveActivityTracker } from "../src/client/shell-live-activity.ts";
import type {
  ShellLiveActivityState,
  ShellNotificationBridge,
  ShellNotificationState,
} from "../src/client/shell-notifications.ts";

function createTestSource(initial: {
  statuses: [string, MobileSessionStatusEntry][];
  sessions: Record<string, MobileSessionSummary>;
}): {
  source: MobileForegroundSource;
  setStatuses: (next: [string, MobileSessionStatusEntry][]) => void;
  notify: () => void;
} {
  let statuses = initial.statuses;
  const listeners = new Set<() => void>();
  return {
    source: {
      statuses: () => statuses,
      sessions: () => initial.sessions,
      isArchived: () => false,
      activeRoomId: () => null,
      isMainViewCovered: () => false,
      isVisible: () => true,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    setStatuses: (next) => {
      statuses = next;
    },
    notify: () => {
      for (const listener of listeners) listener();
    },
  };
}

function createRunningTracker(
  updateLiveActivity: (state: ShellLiveActivityState) => Promise<void>,
) {
  const running = { running: true, pendingInteraction: undefined, completionUnread: false };
  const { source, setStatuses } = createTestSource({
    statuses: [["s1", running]],
    sessions: { s1: { id: "s1", displayTitle: "Build", retainedBy: {} } },
  });
  const tracker = new ShellLiveActivityTracker({
    source,
    throttleMs: 0,
    bridge: {
      getState: async () => ({
        enabled: true,
        permission: "granted",
        liveActivitySupported: true,
        liveActivitySystemEnabled: true,
      }),
      updateLiveActivity,
    },
  });
  return { tracker, setStatuses, running };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("ShellLiveActivityTracker", () => {
  it("pushes transitions, preserves completion target, and resends on system auth or re-enable", async () => {
    let state: ShellNotificationState = {
      enabled: false,
      permission: "granted",
      liveActivitySupported: true,
      liveActivityEnabled: true,
      liveActivitySystemEnabled: false,
    };
    const updates: ShellLiveActivityState[] = [];
    const bridge: Pick<ShellNotificationBridge, "getState" | "updateLiveActivity"> = {
      getState: vi.fn(async () => state),
      updateLiveActivity: vi.fn(async (payload) => {
        updates.push(payload);
      }),
    };

    const { source, setStatuses } = createTestSource({
      statuses: [["s1", { running: true, pendingInteraction: undefined, completionUnread: false }]],
      sessions: {
        s1: {
          id: "s1",
          displayTitle: "Implement macOS Live Activities",
          running: true,
          updatedAt: 100,
          retainedBy: {},
        },
      },
    });

    const tracker = new ShellLiveActivityTracker({
      bridge,
      source,
      throttleMs: 0,
      getCopy: () => ({
        needsYou: "Waiting for you",
        running: "Running",
        runningCount: (count) => `${String(count)} tasks running`,
        completed: "Completed",
      }),
    });

    // While system authorization is disabled, nothing is pushed.
    await tracker.refreshSettings();
    expect(updates).toHaveLength(0);

    // Granting macOS system authorization immediately pushes the running snapshot.
    state = { ...state, liveActivitySystemEnabled: true };
    await tracker.refreshSettings();
    expect(updates).toEqual([
      {
        phase: "running",
        runningCount: 1,
        pendingCount: 0,
        title: "Implement macOS Live Activities",
        subtitle: "Running",
        sessionId: "s1",
      },
    ]);

    // Identical state is deduplicated.
    tracker.scheduleSync();
    expect(updates).toHaveLength(1);

    // Rapid explicit re-enable (forceResend) resends even without observing disabled in between.
    await tracker.refreshSettings({ forceResend: true });
    expect(updates).toHaveLength(2);

    // Transition to needs_you.
    setStatuses([
      ["s1", { running: true, pendingInteraction: { id: "p1" }, completionUnread: false }],
    ]);
    tracker.scheduleSync();
    expect(updates).toHaveLength(3);
    expect(updates[2]).toMatchObject({
      phase: "needs_you",
      pendingCount: 1,
      runningCount: 1,
      subtitle: "Waiting for you",
    });

    // Transition to completed preserves the last active task's title and sessionId.
    setStatuses([
      ["s1", { running: false, pendingInteraction: undefined, completionUnread: true }],
    ]);
    tracker.scheduleSync();
    expect(updates).toHaveLength(4);
    expect(updates[3]).toEqual({
      phase: "completed",
      runningCount: 0,
      pendingCount: 0,
      title: "Implement macOS Live Activities",
      subtitle: "Completed",
      sessionId: "s1",
    });

    // Turning off stops updates; turning back on with an active task resends the snapshot.
    state = { ...state, liveActivityEnabled: false };
    await tracker.refreshSettings();
    setStatuses([
      ["s1", { running: true, pendingInteraction: undefined, completionUnread: false }],
    ]);
    tracker.scheduleSync();
    expect(updates).toHaveLength(4);

    state = { ...state, liveActivityEnabled: true };
    await tracker.refreshSettings();
    expect(updates).toHaveLength(5);
    expect(updates[4]).toMatchObject({
      phase: "running",
      title: "Implement macOS Live Activities",
      sessionId: "s1",
    });

    tracker.dispose();
  });

  it("retries identical snapshots after a rejected bridge update and throttles bursts", async () => {
    vi.useFakeTimers();
    let failFirst = true;
    const updates: ShellLiveActivityState[] = [];
    const { source, setStatuses } = createTestSource({
      statuses: [["s1", { running: true, pendingInteraction: undefined, completionUnread: false }]],
      sessions: {
        s1: { id: "s1", displayTitle: "Task 1", running: true, updatedAt: 1, retainedBy: {} },
        s2: { id: "s2", displayTitle: "Task 2", running: false, updatedAt: 2, retainedBy: {} },
      },
    });

    const tracker = new ShellLiveActivityTracker({
      bridge: {
        getState: async () => ({
          enabled: true,
          permission: "granted",
          liveActivitySupported: true,
          liveActivityEnabled: true,
          liveActivitySystemEnabled: true,
        }),
        updateLiveActivity: async (payload) => {
          if (failFirst) {
            failFirst = false;
            throw new Error("transient bridge failure");
          }
          updates.push(payload);
        },
      },
      source,
    });

    await tracker.refreshSettings();
    await Promise.resolve();
    expect(updates).toHaveLength(0);

    // Retry after default 300ms throttle window succeeds for the identical snapshot.
    vi.advanceTimersByTime(300);
    tracker.scheduleSync();
    await Promise.resolve();
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ phase: "running", runningCount: 1, sessionId: "s1" });

    // Burst changes inside the 300ms window flush the latest snapshot when the window ends.
    setStatuses([
      ["s1", { running: true, pendingInteraction: undefined, completionUnread: false }],
      ["s2", { running: true, pendingInteraction: undefined, completionUnread: false }],
    ]);
    tracker.scheduleSync();
    setStatuses([
      ["s2", { running: true, pendingInteraction: { id: "p2" }, completionUnread: false }],
    ]);
    tracker.scheduleSync();
    expect(updates).toHaveLength(1);

    vi.advanceTimersByTime(300);
    await Promise.resolve();
    expect(updates).toHaveLength(2);
    expect(updates[1]).toMatchObject({ phase: "needs_you", pendingCount: 1, sessionId: "s2" });

    tracker.dispose();
  });

  it("sends running again when needs_you is still in flight", async () => {
    const pending = Promise.withResolvers<void>();
    const phases: ShellLiveActivityState["phase"][] = [];
    const { tracker, setStatuses, running } = createRunningTracker((payload) => {
      phases.push(payload.phase);
      return payload.phase === "needs_you" ? pending.promise : Promise.resolve();
    });
    await tracker.refreshSettings();
    setStatuses([["s1", { ...running, pendingInteraction: { id: "p1" } }]]);
    tracker.scheduleSync();
    setStatuses([["s1", running]]);
    tracker.scheduleSync();
    pending.resolve();
    await pending.promise;
    expect(phases).toEqual(["running", "needs_you", "running"]);
    tracker.dispose();
  });

  it("retries the original completion target until the bridge confirms it", async () => {
    const compute = foreground.computeMobileForegroundState;
    const snapshot = vi
      .spyOn(foreground, "computeMobileForegroundState")
      .mockImplementationOnce((...args) => {
        const result = compute(...args);
        return { ...result, state: { ...result.state, roomId: "r1" } };
      });
    const updates: ShellLiveActivityState[] = [];
    const { tracker, setStatuses } = createRunningTracker(async (payload) => {
      updates.push(payload);
      if (updates.length === 2) throw new Error("bridge timeout");
    });
    try {
      await tracker.refreshSettings();
      setStatuses([]);
      tracker.scheduleSync();
      await Promise.resolve();
      tracker.scheduleSync();
      await Promise.resolve();
      tracker.scheduleSync();
      expect(updates[1]).toMatchObject({
        phase: "completed",
        title: "Build",
        sessionId: "s1",
        roomId: "r1",
      });
      expect(updates[2]).toEqual(updates[1]);
      expect(updates[3]?.phase).toBe("idle");
    } finally {
      snapshot.mockRestore();
      tracker.dispose();
    }
  });

  it("stays idle when Live Activities are unsupported", async () => {
    const updateLiveActivity = vi.fn(async () => {});
    const { source } = createTestSource({
      statuses: [["s1", { running: true, pendingInteraction: undefined, completionUnread: false }]],
      sessions: {
        s1: { id: "s1", displayTitle: "Task", running: true, updatedAt: 1, retainedBy: {} },
      },
    });

    const tracker = new ShellLiveActivityTracker({
      bridge: {
        getState: async () => ({ enabled: true, permission: "granted" }),
        updateLiveActivity,
      },
      source,
      throttleMs: 0,
    });

    await tracker.refreshSettings();
    tracker.scheduleSync();
    expect(updateLiveActivity).not.toHaveBeenCalled();
    tracker.dispose();
  });
});
