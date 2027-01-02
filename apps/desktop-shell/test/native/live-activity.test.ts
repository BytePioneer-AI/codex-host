import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseCodexHostUrl } from "../../src/main/core/cli.js";
import {
  createLiveActivityController,
  createMacosLiveActivityBackend,
  normalizeLiveActivityPhase,
  resolveRunningStartedAt,
  type LiveActivityBackend,
} from "../../src/main/native/live-activity.js";
import {
  createMacosBridge,
  type MacosBridgeBinding,
  type MacosLiveActivityPayload,
} from "../../src/main/native/macos-bridge.js";
import {
  createNotificationController,
  createUnsupportedNotificationPlatform,
  loadNotificationRecord,
} from "../../src/main/native/notifications.js";

function createFakeBinding(overrides: Partial<MacosBridgeBinding> = {}): MacosBridgeBinding {
  return {
    installNotificationDelegate: vi.fn(),
    getNotificationPermission: vi.fn(async () => "granted"),
    requestNotificationPermission: vi.fn(async () => "granted"),
    showNotification: vi.fn(async () => {}),
    isWindowOccluded: vi.fn(() => false),
    observeWindowOcclusion: vi.fn(() => () => {}),
    ...overrides,
  };
}

describe("macOS Live Activity controller", () => {
  it("normalizes phases and tracks runningStartedAt continuity", () => {
    expect(normalizeLiveActivityPhase("RUNNING")).toBe("running");
    expect(normalizeLiveActivityPhase("needs_you")).toBe("needs_you");
    expect(normalizeLiveActivityPhase("unknown")).toBe("idle");

    const started = resolveRunningStartedAt({
      previousHostId: "local",
      previousPhase: "running",
      previousSessionId: "s1",
      previousRoomId: "",
      previousRunningStartedAt: 1_700_000_000,
      hostId: "local",
      phase: "running",
      sessionId: "s1",
      roomId: "",
      nowSeconds: 1_700_000_050,
    });
    expect(started).toBe(1_700_000_000);

    const switched = resolveRunningStartedAt({
      previousHostId: "local",
      previousPhase: "running",
      previousSessionId: "s1",
      previousRoomId: "",
      previousRunningStartedAt: 1_700_000_000,
      hostId: "local",
      phase: "running",
      sessionId: "s2",
      roomId: "",
      nowSeconds: 1_700_000_050,
    });
    expect(switched).toBe(1_700_000_050);

    expect(
      resolveRunningStartedAt({
        previousHostId: "local",
        previousPhase: "running",
        previousSessionId: "s1",
        previousRoomId: "",
        previousRunningStartedAt: 1_700_000_000,
        hostId: "local",
        phase: "needs_you",
        sessionId: "s1",
        roomId: "",
        nowSeconds: 1_700_000_050,
      }),
    ).toBe(0);
  });

  it("syncs active phases, deduplicates unchanged snapshots, and handles terminal/idle transitions", async () => {
    let clock = 1_700_000_100;
    const synced: MacosLiveActivityPayload[] = [];
    const endCalls: boolean[] = [];
    let systemEnabled = true;

    const backend: LiveActivityBackend = {
      supported: true,
      areSystemActivitiesEnabled: () => systemEnabled,
      sync: async (payload) => {
        synced.push(payload);
      },
      endAll: async (immediate = true) => {
        endCalls.push(immediate);
      },
    };

    const controller = createLiveActivityController({
      backend,
      defaultHostName: () => "MacBook",
      nowSeconds: () => clock,
    });

    // Terminal state without an active activity does not spawn one.
    await controller.sync({ phase: "completed", runningCount: 0, pendingCount: 0 }, true);
    expect(synced).toHaveLength(0);

    // First running snapshot creates the activity.
    await controller.sync(
      {
        phase: "running",
        title: ` ${"A".repeat(150)} `,
        subtitle: "Working",
        runningCount: 2,
        pendingCount: -5,
        sessionId: "s1",
      },
      true,
    );
    expect(synced).toHaveLength(1);
    expect(synced[0]).toEqual({
      hostId: "local",
      hostName: "MacBook",
      phase: "running",
      title: "A".repeat(120),
      subtitle: "Working",
      runningCount: 2,
      pendingCount: 0,
      sessionId: "s1",
      roomId: "",
      updatedAt: 1_700_000_100,
      runningStartedAt: 1_700_000_100,
    });

    // Identical state at a later timestamp is deduplicated.
    clock += 15;
    await controller.sync(
      {
        phase: "running",
        title: "A".repeat(120),
        subtitle: "Working",
        runningCount: 2,
        pendingCount: 0,
        sessionId: "s1",
      },
      true,
    );
    expect(synced).toHaveLength(1);

    // Updating running count keeps original runningStartedAt.
    clock += 10;
    await controller.sync(
      {
        phase: "running",
        title: "A".repeat(120),
        subtitle: "3 tasks running",
        runningCount: 3,
        pendingCount: 0,
        sessionId: "s1",
      },
      true,
    );
    expect(synced).toHaveLength(2);
    expect(synced[1]?.runningStartedAt).toBe(1_700_000_100);

    // Transition to completed delivers final state with runningStartedAt=0.
    clock += 20;
    await controller.sync(
      {
        phase: "completed",
        title: "Build finished",
        subtitle: "Completed",
        runningCount: 0,
        pendingCount: 0,
        sessionId: "s1",
      },
      true,
    );
    expect(synced).toHaveLength(3);
    expect(synced[2]).toMatchObject({
      phase: "completed",
      title: "Build finished",
      runningStartedAt: 0,
    });

    // Subsequent ordinary idle after completed does NOT dismiss the 90s completed card early.
    await controller.sync({ phase: "idle", runningCount: 0, pendingCount: 0 }, true);
    expect(endCalls).toEqual([]);

    // New needs_you activity starts, then disabling ends all immediately.
    await controller.sync(
      {
        phase: "needs_you",
        title: "Approve tool",
        subtitle: "Waiting for you",
        runningCount: 0,
        pendingCount: 1,
        sessionId: "s2",
      },
      true,
    );
    expect(synced).toHaveLength(4);

    systemEnabled = false;
    await controller.sync(
      {
        phase: "needs_you",
        title: "Approve tool",
        subtitle: "Waiting for you",
        runningCount: 0,
        pendingCount: 1,
        sessionId: "s2",
      },
      true,
    );
    expect(endCalls).toEqual([true]);

    // Dispose ends any active activity.
    systemEnabled = true;
    await controller.sync(
      { phase: "running", title: "Run", runningCount: 1, pendingCount: 0, sessionId: "s3" },
      true,
    );
    controller.dispose();
    expect(endCalls).toEqual([true, true]);
  });

  it.each(["completed", "error"] as const)(
    "retries %s after an unconfirmed running sync and preserves the final card",
    async (phase) => {
      const sync = vi.fn<LiveActivityBackend["sync"]>().mockResolvedValue(undefined);
      const endAll = vi.fn(async () => {});
      const controller = createLiveActivityController({
        backend: { supported: true, areSystemActivitiesEnabled: () => true, sync, endAll },
      });
      const terminal = { phase, runningCount: 0, pendingCount: 0 };
      await controller.sync(terminal, true);
      expect(sync).not.toHaveBeenCalled();

      sync.mockRejectedValueOnce(new Error("running timeout"));
      await expect(
        controller.sync({ phase: "running", runningCount: 1, pendingCount: 0 }, true),
      ).rejects.toThrow("running timeout");
      sync.mockRejectedValueOnce(new Error("terminal timeout"));
      await expect(controller.sync(terminal, true)).rejects.toThrow("terminal timeout");
      await controller.sync(terminal, true);
      expect(sync.mock.calls.map(([state]) => state.phase)).toEqual(["running", phase, phase]);
      await controller.sync({ phase: "idle", runningCount: 0, pendingCount: 0 }, true);
      expect(endAll).not.toHaveBeenCalled();
      controller.dispose();
      expect(endAll).toHaveBeenCalledWith(true);
    },
  );

  it("retries idle cleanup after both the first sync and the first cleanup time out", async () => {
    const endAll = vi
      .fn<LiveActivityBackend["endAll"]>()
      .mockRejectedValueOnce(new Error("cleanup timeout"))
      .mockResolvedValue(undefined);
    const controller = createLiveActivityController({
      backend: {
        supported: true,
        areSystemActivitiesEnabled: () => true,
        sync: async () => {
          throw new Error("sync timeout");
        },
        endAll,
      },
    });
    const idle = { phase: "idle", runningCount: 0, pendingCount: 0 } as const;
    await expect(
      controller.sync({ phase: "running", runningCount: 1, pendingCount: 0 }, true),
    ).rejects.toThrow("sync timeout");
    await expect(controller.sync(idle, true)).rejects.toThrow("cleanup timeout");
    await controller.sync(idle, true);
    await controller.sync(idle, true);
    expect(endAll.mock.calls).toEqual([[true], [true]]);
  });

  it("ends an unconfirmed first sync on dispose", async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const endAll = vi.fn(async () => {});
    const controller = createLiveActivityController({
      backend: {
        supported: true,
        areSystemActivitiesEnabled: () => true,
        sync: () => pending,
        endAll,
      },
    });
    const sync = controller.sync({ phase: "needs_you", runningCount: 0, pendingCount: 1 }, true);
    await Promise.resolve();
    controller.dispose();
    expect(endAll).toHaveBeenCalledWith(true);
    finish();
    await sync;
  });

  it("does not commit dedupe state when native sync rejects, allowing identical retry", async () => {
    let failNext = true;
    const synced: MacosLiveActivityPayload[] = [];
    const controller = createLiveActivityController({
      backend: {
        supported: true,
        areSystemActivitiesEnabled: () => true,
        sync: async (payload) => {
          if (failNext) {
            failNext = false;
            throw new Error("ActivityKit temporarily unavailable");
          }
          synced.push(payload);
        },
        endAll: async () => {},
      },
      defaultHostName: () => "MacBook",
      nowSeconds: () => 1_700_000_200,
    });

    const snapshot = {
      phase: "running" as const,
      title: "Retryable task",
      subtitle: "Running",
      runningCount: 1,
      pendingCount: 0,
      sessionId: "s-retry",
    };

    await expect(controller.sync(snapshot, true)).rejects.toThrow("temporarily unavailable");
    expect(synced).toHaveLength(0);

    // Retrying the exact same snapshot succeeds after transient failure clears.
    await controller.sync(snapshot, true);
    expect(synced).toHaveLength(1);
    expect(synced[0]).toMatchObject({ title: "Retryable task", sessionId: "s-retry" });
  });

  it("degrades safely when the native addon predates Live Activity exports", async () => {
    const legacyBridge = createMacosBridge(createFakeBinding());
    expect(legacyBridge.isLiveActivitySupported()).toBe(false);
    expect(legacyBridge.areLiveActivitiesEnabled()).toBe(false);
    await expect(legacyBridge.endAllLiveActivities(true)).resolves.toBeUndefined();

    const syncLiveActivity = vi.fn(async () => {});
    const endAllLiveActivities = vi.fn(async () => {});
    const modernBridge = createMacosBridge(
      createFakeBinding({
        isLiveActivitySupported: () => true,
        areLiveActivitiesEnabled: () => true,
        syncLiveActivity,
        endAllLiveActivities,
      }),
    );
    const backend = createMacosLiveActivityBackend(modernBridge);
    expect(backend.supported).toBe(true);
    expect(backend.areSystemActivitiesEnabled()).toBe(true);
    await backend.endAll(true);
    expect(endAllLiveActivities).toHaveBeenCalledWith(true);
  });
});

describe("notification controller Live Activity persistence", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "codexhost-la-notif-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("persists liveActivityEnabled and exposes availability in getState", async () => {
    const sync = vi.fn(async () => {});
    const endAll = vi.fn(async () => {});
    const liveActivity = createLiveActivityController({
      backend: {
        supported: true,
        areSystemActivitiesEnabled: () => true,
        sync,
        endAll,
      },
      defaultHostName: () => "Mac",
      nowSeconds: () => 1_700_000_000,
    });

    const controller = createNotificationController(
      {
        dataDir: dir,
        activateMainWindow: vi.fn(),
        emitToMainRenderer: vi.fn(),
      },
      {
        platform: createUnsupportedNotificationPlatform(),
        applyBadge: vi.fn(),
        openExternal: vi.fn(async () => {}),
        liveActivity,
      },
    );

    expect(await controller.getState()).toMatchObject({
      liveActivitySupported: true,
      liveActivityEnabled: true,
      liveActivitySystemEnabled: true,
    });

    await controller.updateLiveActivity?.({
      phase: "running",
      title: "Refactor",
      runningCount: 1,
      pendingCount: 0,
      sessionId: "s1",
    });
    expect(sync).toHaveBeenCalledTimes(1);

    const failure = new Error("cleanup timeout");
    endAll.mockRejectedValueOnce(failure);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await controller.setLiveActivityEnabled?.(false)).toBe(false);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("Live Activit"), failure);
    } finally {
      warn.mockRestore();
    }
    // Persisted before setLiveActivityEnabled resolves (no separate whenPersisted wait needed).
    expect(endAll).toHaveBeenCalledWith(true);
    expect(loadNotificationRecord(dir).liveActivityEnabled).toBe(false);
    expect(await controller.getState()).toMatchObject({
      liveActivitySupported: true,
      liveActivityEnabled: false,
      liveActivitySystemEnabled: true,
    });
    controller.dispose();
  });
});

describe("codexhost://open Live Activity deep links", () => {
  it("parses sessionId, roomId, and empty open links into validated host routes", () => {
    expect(parseCodexHostUrl("codexhost://open?hostId=local&sessionId=sess-123&roomId=")).toEqual({
      ok: true,
      route: "/?session=sess-123",
    });
    expect(
      parseCodexHostUrl("codexhost://open?hostId=local&sessionId=sess-123&roomId=room-9"),
    ).toEqual({
      ok: true,
      route: "/?room=room-9",
    });
    expect(parseCodexHostUrl("codexhost://open")).toEqual({
      ok: true,
      route: "/",
    });
    expect(parseCodexHostUrl("codexhost://open?sessionId=bad%0Aid")).toMatchObject({ ok: false });
  });
});
