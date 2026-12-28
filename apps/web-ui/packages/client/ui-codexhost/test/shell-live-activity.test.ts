import { describe, expect, it, vi } from "vitest";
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

describe("ShellLiveActivityTracker", () => {
  it("pushes running, needs_you, and completed snapshots only when supported and enabled", async () => {
    let state: ShellNotificationState = {
      enabled: false,
      permission: "granted",
      liveActivitySupported: true,
      liveActivityEnabled: true,
      liveActivitySystemEnabled: true,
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

    // Transition to needs_you.
    setStatuses([
      ["s1", { running: true, pendingInteraction: { id: "p1" }, completionUnread: false }],
    ]);
    tracker.scheduleSync();
    expect(updates).toHaveLength(2);
    expect(updates[1]).toMatchObject({
      phase: "needs_you",
      pendingCount: 1,
      runningCount: 1,
      subtitle: "Waiting for you",
    });

    // Transition to completed.
    setStatuses([
      ["s1", { running: false, pendingInteraction: undefined, completionUnread: true }],
    ]);
    tracker.scheduleSync();
    expect(updates).toHaveLength(3);
    expect(updates[2]).toMatchObject({
      phase: "completed",
      runningCount: 0,
      pendingCount: 0,
      subtitle: "Completed",
    });

    // Turning off stops updates.
    state = { ...state, liveActivityEnabled: false };
    await tracker.refreshSettings();
    setStatuses([
      ["s1", { running: true, pendingInteraction: undefined, completionUnread: false }],
    ]);
    tracker.scheduleSync();
    expect(updates).toHaveLength(3);

    tracker.dispose();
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
