import { describe, expect, it, vi } from "vitest";

import {
  DEFAULT_FOOTPRINT_JUMP_THRESHOLD_KIB,
  MemoryDiagnosticsSampler,
  buildMemoryDiagnosticSnapshot,
  classifyProcessMetric,
  normalizeRendererMemorySample,
  type AppMetricLike,
  type MemoryDiagnosticHibernateContext,
  type MemoryDiagnosticWindowState,
  type MemoryFootprintJumpEvent,
  type WindowPidInventory,
} from "../../src/main/core/memory-diagnostics.js";
import { APP_ORIGIN, LOADING_PATH, ONBOARDING_PATH } from "../../src/main/core/security.js";
import type { PreloadBootstrapConfig } from "../../src/main/core/types.js";
import {
  bootstrapPreload,
  createIsolatedTransport,
  type MainPreloadElectronDeps,
  type MainPreloadWindowLike,
} from "../../src/preload/main-preload.js";
import {
  IPC_MEMORY_DIAG_REQUEST,
  MEMORY_DIAG_MAX_SNAPSHOTS,
  MEMORY_DIAG_SAMPLE_INTERVAL_MS,
  ZOOM_LADDER,
} from "../../src/shared/contracts.js";

function createBootstrapConfig(
  overrides: Partial<PreloadBootstrapConfig> = {},
): PreloadBootstrapConfig {
  return {
    appOrigin: APP_ORIGIN,
    onboarding: ONBOARDING_PATH,
    loading: LOADING_PATH,
    isWindows: false,
    isMacos: true,
    isMainWindow: true,
    supportsNativeDownloads: true,
    supportsSidebarBrowser: true,
    sidebarBrowserVersion: 2,
    zoomLadder: ZOOM_LADDER,
    initialZoomPercent: 100,
    bootId: "boot-mem-1",
    homeOrigin: "http://127.0.0.1:4400",
    homeOriginNonce: "nonce-mem",
    ...overrides,
  };
}

describe("memory-diagnostics process attribution and platform metrics", () => {
  it("attributes PIDs across main/session/preview/extension/sidebar/gpu/network and handles macOS vs Windows privateBytes", () => {
    const pids: WindowPidInventory = {
      mainPid: 1001,
      sessionPids: [1002],
      previewPids: [1003],
      extensionPids: [1004],
      sidebarPids: [1005],
    };
    const macMetrics: AppMetricLike[] = [
      {
        pid: 1000,
        type: "Browser",
        memory: { workingSetSize: 80_000, peakWorkingSetSize: 90_000 },
      },
      { pid: 1001, type: "Tab", memory: { workingSetSize: 210_000, peakWorkingSetSize: 250_000 } },
      { pid: 1002, type: "Tab", memory: { workingSetSize: 120_000, peakWorkingSetSize: 130_000 } },
      { pid: 1003, type: "Tab", memory: { workingSetSize: 40_000, peakWorkingSetSize: 55_000 } },
      { pid: 1004, type: "Tab", memory: { workingSetSize: 30_000, peakWorkingSetSize: 35_000 } },
      { pid: 1005, type: "Tab", memory: { workingSetSize: 95_000, peakWorkingSetSize: 110_000 } },
      { pid: 1006, type: "GPU", memory: { workingSetSize: 150_000, peakWorkingSetSize: 180_000 } },
      {
        pid: 1007,
        type: "Utility",
        serviceName: "network.mojom.NetworkService",
        memory: { workingSetSize: 35_000, peakWorkingSetSize: 42_000 },
      },
      {
        pid: 1008,
        type: "Utility",
        serviceName: "audio.mojom.AudioService",
        memory: { workingSetSize: 12_000, peakWorkingSetSize: 15_000 },
      },
    ];

    expect(classifyProcessMetric(macMetrics[1]!, pids)).toBe("main");
    expect(classifyProcessMetric(macMetrics[2]!, pids)).toBe("session");
    expect(classifyProcessMetric(macMetrics[3]!, pids)).toBe("preview");
    expect(classifyProcessMetric(macMetrics[4]!, pids)).toBe("extension");
    expect(classifyProcessMetric(macMetrics[5]!, pids)).toBe("sidebar");
    expect(classifyProcessMetric(macMetrics[6]!, pids)).toBe("gpu");
    expect(classifyProcessMetric(macMetrics[7]!, pids)).toBe("network");
    expect(classifyProcessMetric(macMetrics[8]!, pids)).toBe("utility");

    // macOS: privateBytes is absent and must NOT be fabricated or conflated with workingSetSize
    const macSnapshot = buildMemoryDiagnosticSnapshot(macMetrics, pids, {
      timestampMs: 1_000,
      platform: "darwin",
    });
    expect(macSnapshot.platform).toBe("darwin");
    expect(macSnapshot.totalWorkingSetSizeKiB).toBe(772_000);
    for (const proc of macSnapshot.processes) {
      expect(proc.privateBytesKiB).toBeUndefined();
      expect("privateBytesKiB" in proc).toBe(false);
    }

    // Windows: privateBytes is preserved when present
    const winSnapshot = buildMemoryDiagnosticSnapshot(
      [
        {
          pid: 1001,
          type: "Tab",
          memory: {
            workingSetSize: 200_000,
            peakWorkingSetSize: 240_000,
            privateBytes: 165_000,
          },
        },
      ],
      pids,
      { timestampMs: 2_000, platform: "win32" },
    );
    expect(winSnapshot.processes[0]).toMatchObject({
      pid: 1001,
      kind: "main",
      workingSetSizeKiB: 200_000,
      peakWorkingSetSizeKiB: 240_000,
      privateBytesKiB: 165_000,
    });
  });

  it("enforces bounded 60-entry ring buffer, active-window timer gating, PID changes, and separate mainRendererPrivateFootprint", () => {
    let nowMs = 1_000_000;
    let active = false;
    let stopping = false;
    let mainPid = 2001;
    let intervalFn: (() => void) | null = null;
    const clearIntervalSpy = vi.fn(() => {
      intervalFn = null;
    });
    const setIntervalSpy = vi.fn((fn: () => void) => {
      intervalFn = fn;
      return 42 as unknown as ReturnType<typeof setInterval>;
    });
    const requestSampleSpy = vi.fn();
    const snapshotSink = vi.fn();
    const rendererSampleSink = vi.fn();

    const sampler = new MemoryDiagnosticsSampler({
      getAppMetrics: () => [
        {
          pid: mainPid,
          type: "Tab",
          memory: { workingSetSize: 300_000, peakWorkingSetSize: 320_000 },
        },
        { pid: 2099, type: "GPU", memory: { workingSetSize: 90_000, peakWorkingSetSize: 95_000 } },
      ],
      collectWindowPids: () => ({
        mainPid,
        sessionPids: [],
        previewPids: [],
        extensionPids: [],
        sidebarPids: [],
      }),
      hasActiveWindows: () => active,
      isStopping: () => stopping,
      requestMainRendererSample: requestSampleSpy,
      onSnapshot: snapshotSink,
      onRendererPrivateFootprint: rendererSampleSink,
      platform: "darwin",
      now: () => nowMs,
      timers: {
        setInterval: setIntervalSpy,
        clearInterval: clearIntervalSpy,
      },
    });

    // Inactive -> does not start timer
    sampler.syncActiveState();
    expect(sampler.isRunning()).toBe(false);
    expect(setIntervalSpy).not.toHaveBeenCalled();

    // Active -> starts 120s timer
    active = true;
    sampler.syncActiveState();
    expect(sampler.isRunning()).toBe(true);
    expect(setIntervalSpy).toHaveBeenCalledWith(
      expect.any(Function),
      MEMORY_DIAG_SAMPLE_INTERVAL_MS,
    );

    // Tick samples metrics and triggers main renderer private-footprint request
    intervalFn!();
    expect(requestSampleSpy).toHaveBeenCalledTimes(1);
    const first = sampler.getLatestSnapshot()!;
    expect(first.processes[0]).toMatchObject({
      pid: 2001,
      kind: "main",
      workingSetSizeKiB: 300_000,
    });
    expect(first.processes[0]!.privateBytesKiB).toBeUndefined();
    expect(first.mainRendererPrivateFootprint).toBeUndefined();

    // Preload reports renderer's own process.getProcessMemoryInfo().private (KiB) separately
    nowMs += 50;
    const recorded = sampler.recordRendererMemorySample({ private: 185_432, shared: 14_000 }, 2001);
    expect(recorded).toEqual({
      pid: 2001,
      privateFootprintKiB: 185_432,
      sharedKiB: 14_000,
      sampledAtMs: nowMs,
    });
    expect(sampler.getLatestSnapshot()!.mainRendererPrivateFootprint).toEqual(recorded);
    // workingSetSizeKiB remains untouched and separate
    expect(sampler.getLatestSnapshot()!.processes[0]!.workingSetSizeKiB).toBe(300_000);
    expect(rendererSampleSink).toHaveBeenCalledTimes(1);

    // Duplicate sample within < 120s is throttled
    nowMs += 30_000;
    expect(sampler.recordRendererMemorySample({ private: 199_999 }, 2001)).toBeNull();
    expect(normalizeRendererMemorySample({ private: -1 })).toBeNull();
    expect(normalizeRendererMemorySample({ private: Number.NaN })).toBeNull();

    // Simulate PID change (e.g., renderer restart) and fill beyond 60 snapshots
    mainPid = 3005;
    for (let i = 0; i < MEMORY_DIAG_MAX_SNAPSHOTS + 15; i += 1) {
      nowMs += MEMORY_DIAG_SAMPLE_INTERVAL_MS;
      sampler.sampleNow();
    }
    expect(sampler.getSnapshots()).toHaveLength(MEMORY_DIAG_MAX_SNAPSHOTS);
    expect(sampler.getLatestSnapshot()!.processes[0]).toMatchObject({
      pid: 3005,
      kind: "main",
    });

    // Hiding all windows stops the timer automatically
    active = false;
    sampler.syncActiveState();
    expect(sampler.isRunning()).toBe(false);
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);

    // Stopping / error resilience: getAppMetrics throwing does not crash
    const throwingSampler = new MemoryDiagnosticsSampler({
      getAppMetrics: () => {
        throw new Error("metrics unavailable");
      },
      collectWindowPids: () => ({
        mainPid: null,
        sessionPids: [],
        previewPids: [],
        extensionPids: [],
        sidebarPids: [],
      }),
      hasActiveWindows: () => true,
      isStopping: () => false,
    });
    expect(throwingSampler.sampleNow()).toBeNull();
    expect(throwingSampler.getSnapshots()).toHaveLength(0);

    // Dispose prevents any subsequent start/sampling
    stopping = true;
    sampler.dispose();
    active = true;
    sampler.syncActiveState();
    expect(sampler.isRunning()).toBe(false);
    expect(sampler.sampleNow()).toBeNull();
  });

  it("records window/hibernate context, skips occluded/hidden ticks until idleIntervalMs, triggers footprint-jump independently, and logs hibernate-destroyed", () => {
    let nowMs = 2_000_000;
    let windowState: MemoryDiagnosticWindowState = "focused";
    let hibernateContext: MemoryDiagnosticHibernateContext | null = {
      state: "armed",
      blockers: [
        "active-downloads",
        "memory-draft",
        "active-downloads", // duplicate
        "https://secret.example/chat?token=abc",
        "/Users/alice/private/file.txt",
        ...Array.from({ length: 20 }, (_, i) => `blocker-${String(i)}`),
      ],
    };
    let intervalFn: (() => void) | null = null;
    const snapshots: ReturnType<MemoryDiagnosticsSampler["getSnapshots"]>[number][] = [];
    const jumpEvents: MemoryFootprintJumpEvent[] = [];

    const sampler = new MemoryDiagnosticsSampler({
      getAppMetrics: () => [
        {
          pid: 4001,
          type: "Tab",
          memory: { workingSetSize: 220_000, peakWorkingSetSize: 240_000 },
        },
      ],
      collectWindowPids: () => ({
        mainPid: 4001,
        sessionPids: [],
        previewPids: [],
        extensionPids: [],
        sidebarPids: [],
      }),
      hasActiveWindows: () => true,
      isStopping: () => false,
      getWindowState: () => windowState,
      getHibernateContext: () => hibernateContext,
      onSnapshot: (snap) => snapshots.push(snap),
      onFootprintJump: (event) => jumpEvents.push(event),
      intervalMs: 120_000,
      maxSnapshots: 4,
      platform: "darwin",
      now: () => nowMs,
      timers: {
        setInterval: (fn) => {
          intervalFn = fn;
          return 99 as unknown as ReturnType<typeof setInterval>;
        },
        clearInterval: () => {
          intervalFn = null;
        },
      },
    });

    sampler.syncActiveState();
    // Initial focused tick captures context, sanitized blockers capped at 16, and default eventReason.
    intervalFn!();
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]!.eventReason).toBe("interval");
    expect(snapshots[0]!.windowState).toBe("focused");
    expect(snapshots[0]!.hibernateState).toBe("armed");
    expect(snapshots[0]!.hibernateBlockers).toHaveLength(16);
    expect(snapshots[0]!.hibernateBlockers).toContain("active-downloads");
    expect(snapshots[0]!.hibernateBlockers).toContain("memory-draft");
    expect(snapshots[0]!.hibernateBlockers?.some((b) => b.includes("token="))).toBe(false);
    expect(snapshots[0]!.hibernateBlockers?.some((b) => b.includes("/Users/alice"))).toBe(false);

    // Occluded/hidden skips ticks until idleIntervalMs (default 5 * 120s = 600s).
    windowState = "occluded";
    for (let i = 1; i <= 4; i += 1) {
      nowMs += 120_000;
      intervalFn!();
      expect(snapshots).toHaveLength(1);
    }
    // At 600s elapsed, one idle-cadence snapshot is taken.
    nowMs += 120_000;
    intervalFn!();
    expect(snapshots).toHaveLength(2);
    expect(snapshots[1]!.windowState).toBe("occluded");

    // Returning to hidden skips again, then restoring to focused immediately resumes on syncActiveState.
    windowState = "hidden";
    nowMs += 120_000;
    intervalFn!();
    expect(snapshots).toHaveLength(2);
    windowState = "focused";
    sampler.syncActiveState();
    expect(snapshots).toHaveLength(3);
    expect(snapshots[2]!.windowState).toBe("focused");

    // Baseline renderer sample with optional jsHeapUsedKiB.
    nowMs += 1_000;
    const baseSample = sampler.recordRendererMemorySample(
      { private: 200_000, shared: 10_000, jsHeapUsedKiB: 48_123 },
      4001,
    );
    expect(baseSample).toMatchObject({
      pid: 4001,
      privateFootprintKiB: 200_000,
      jsHeapUsedKiB: 48_123,
    });

    // Jump >= 128 MiB arrives within 30s (< 0.8 * 120s): accepted via independent jump channel!
    nowMs += 30_000;
    const jumpSample = sampler.recordRendererMemorySample(
      { private: 200_000 + DEFAULT_FOOTPRINT_JUMP_THRESHOLD_KIB, jsHeapUsedKiB: 160_000 },
      4001,
    );
    expect(jumpSample).not.toBeNull();
    expect(jumpEvents).toHaveLength(1);
    expect(jumpEvents[0]).toMatchObject({
      timestampMs: nowMs,
      previousKiB: 200_000,
      currentKiB: 200_000 + DEFAULT_FOOTPRINT_JUMP_THRESHOLD_KIB,
      deltaKiB: DEFAULT_FOOTPRINT_JUMP_THRESHOLD_KIB,
    });
    expect(jumpEvents[0]!.snapshot.eventReason).toBe("footprint-jump");
    expect(jumpEvents[0]!.snapshot.mainRendererPrivateFootprint).toEqual(jumpSample);

    // Another huge jump 20s later is suppressed by 60s jump cooldown (prevents spam).
    nowMs += 20_000;
    expect(
      sampler.recordRendererMemorySample(
        { private: 200_000 + DEFAULT_FOOTPRINT_JUMP_THRESHOLD_KIB * 3 },
        4001,
      ),
    ).toBeNull();
    expect(jumpEvents).toHaveLength(1);

    // Next normal periodic sample at 120s after baseline (only 70s after the jump) is NOT disrupted by minAcceptGapMs.
    nowMs += 70_000;
    const nextPeriodic = sampler.recordRendererMemorySample({ private: 340_000 }, 4001);
    expect(nextPeriodic).not.toBeNull();
    expect(jumpEvents).toHaveLength(1);

    // PID change across renderer restart does not emit a false footprint jump.
    nowMs += 120_000;
    expect(sampler.recordRendererMemorySample({ private: 600_000 }, 5555)).not.toBeNull();
    expect(jumpEvents).toHaveLength(1);

    // recordHibernateDestroyed appends hibernate-destroyed snapshot and respects maxSnapshots ring buffer.
    hibernateContext = { state: "hibernated", blockers: [] };
    nowMs += 10_000;
    const hibernatedSnap = sampler.recordHibernateDestroyed();
    expect(hibernatedSnap).not.toBeNull();
    expect(hibernatedSnap!.eventReason).toBe("hibernate-destroyed");
    expect(hibernatedSnap!.windowState).toBe("hibernated");
    expect(hibernatedSnap!.hibernateState).toBe("hibernated");
    expect(sampler.getLatestSnapshot()).toEqual(hibernatedSnap);
    expect(sampler.getSnapshots()).toHaveLength(4); // bounded by maxSnapshots: 4

    // jsHeapUsedKiB normalization enforces non-negative finite 1 TiB bounds.
    expect(normalizeRendererMemorySample({ private: 100, jsHeapUsedKiB: 256.4 })).toEqual({
      privateFootprintKiB: 100,
      jsHeapUsedKiB: 256,
    });
    expect(normalizeRendererMemorySample({ private: 100, jsHeapUsedKiB: -1 })).toEqual({
      privateFootprintKiB: 100,
    });
    expect(
      normalizeRendererMemorySample({ private: 100, jsHeapUsedKiB: 1_024 * 1_024 * 1_024 + 1 }),
    ).toEqual({
      privateFootprintKiB: 100,
    });

    sampler.dispose();
  });
});

describe("preload narrow HOME_WEB_MAIN_ONLY memory sampling path", () => {
  function setupPreloadHarness(
    url: string,
    configOverrides: Partial<PreloadBootstrapConfig> = {},
    options: {
      getProcessMemoryInfo?: () => Promise<{ private?: unknown; shared?: unknown }>;
      now?: () => number;
      usedJSHeapSize?: unknown;
    } = {},
  ) {
    const parsed = new URL(url);
    const targetWindow: MainPreloadWindowLike = {
      top: null as unknown,
      location: {
        protocol: parsed.protocol,
        host: parsed.host,
        pathname: parsed.pathname,
      },
      ...(options.usedJSHeapSize !== undefined
        ? { performance: { memory: { usedJSHeapSize: options.usedJSHeapSize } } }
        : {}),
    };
    (targetWindow as { top: unknown }).top = targetWindow;

    const listeners = new Map<string, Array<(event: unknown, payload: unknown) => void>>();
    const invokeCalls: Array<{ channel: string; args: unknown[] }> = [];
    const deps: MainPreloadElectronDeps = {
      contextBridge: { exposeInMainWorld: vi.fn() },
      ipcRenderer: {
        sendSync: () => createBootstrapConfig(configOverrides),
        invoke: vi.fn(async (channel: string, ...args: unknown[]) => {
          invokeCalls.push({ channel, args });
          return undefined;
        }),
        on: (channel, listener) => {
          const list = listeners.get(channel) ?? [];
          list.push(listener);
          listeners.set(channel, list);
        },
      },
      webFrame: { executeJavaScript: vi.fn(async () => {}) },
      webUtils: { getPathForFile: () => "" },
      getProcessMemoryInfo:
        options.getProcessMemoryInfo ?? (async () => ({ private: 245_000, shared: 10_000 })),
      now: options.now,
    };

    bootstrapPreload(deps, targetWindow);
    return {
      deps,
      invokeCalls,
      emitIpc(channel: string, payload?: unknown) {
        for (const listener of listeners.get(channel) ?? []) {
          listener({}, payload);
        }
      },
    };
  }

  it("samples process.getProcessMemoryInfo().private on trusted macOS main home window with >=120s throttle and blocks Main World direct invoke", async () => {
    let nowMs = 500_000;
    const getMemSpy = vi.fn(async () => ({ private: 262_144, shared: 8_192 }));
    const harness = setupPreloadHarness(
      "http://127.0.0.1:4400/",
      {},
      {
        getProcessMemoryInfo: getMemSpy,
        now: () => nowMs,
      },
    );

    // Main World transport cannot invoke preload-only memory_diagnostic_report
    const transport = createIsolatedTransport(harness.deps);
    await expect(
      transport.invoke("memory_diagnostic_report", { sample: { private: 1 } }),
    ).rejects.toThrow(/Blocked unknown desktop shell command/);

    // First request succeeds
    harness.emitIpc(IPC_MEMORY_DIAG_REQUEST);
    await vi.waitFor(() => {
      expect(harness.invokeCalls).toHaveLength(1);
    });
    expect(harness.invokeCalls[0]).toEqual({
      channel: "codexhost:cmd:memory_diagnostic_report",
      args: [{ sample: { private: 262_144, shared: 8_192 } }],
    });

    // Second request within < 120s is ignored
    nowMs += 60_000;
    harness.emitIpc(IPC_MEMORY_DIAG_REQUEST);
    await Promise.resolve();
    expect(getMemSpy).toHaveBeenCalledTimes(1);

    // After >= 120s, next request succeeds
    nowMs += 60_000;
    harness.emitIpc(IPC_MEMORY_DIAG_REQUEST);
    await vi.waitFor(() => {
      expect(harness.invokeCalls).toHaveLength(2);
    });
  });

  it("never samples on remote origins, secondary session windows, non-macOS, or when getProcessMemoryInfo throws", async () => {
    // Remote peer origin
    const remote = setupPreloadHarness("https://remote-peer.example.com/");
    remote.emitIpc(IPC_MEMORY_DIAG_REQUEST);
    await Promise.resolve();
    expect(remote.invokeCalls).toHaveLength(0);

    // Secondary session window (isMainWindow: false)
    const session = setupPreloadHarness("http://127.0.0.1:4400/", { isMainWindow: false });
    session.emitIpc(IPC_MEMORY_DIAG_REQUEST);
    await Promise.resolve();
    expect(session.invokeCalls).toHaveLength(0);

    // Non-macOS
    const linux = setupPreloadHarness("http://127.0.0.1:4400/", { isMacos: false });
    linux.emitIpc(IPC_MEMORY_DIAG_REQUEST);
    await Promise.resolve();
    expect(linux.invokeCalls).toHaveLength(0);

    // getProcessMemoryInfo throwing is caught silently
    const failing = setupPreloadHarness(
      "http://127.0.0.1:4400/",
      {},
      {
        getProcessMemoryInfo: async () => {
          throw new Error("sandbox error");
        },
      },
    );
    failing.emitIpc(IPC_MEMORY_DIAG_REQUEST);
    await Promise.resolve();
    await Promise.resolve();
    expect(failing.invokeCalls).toHaveLength(0);
  });

  it("attaches numeric jsHeapUsedKiB when performance.memory.usedJSHeapSize is present and omits invalid values", async () => {
    const withHeap = setupPreloadHarness(
      "http://127.0.0.1:4400/",
      {},
      {
        getProcessMemoryInfo: async () => ({ private: 262_144 }),
        usedJSHeapSize: 48 * 1024 * 1024,
      },
    );
    withHeap.emitIpc(IPC_MEMORY_DIAG_REQUEST);
    await vi.waitFor(() => {
      expect(withHeap.invokeCalls).toHaveLength(1);
    });
    expect(withHeap.invokeCalls[0]).toEqual({
      channel: "codexhost:cmd:memory_diagnostic_report",
      args: [{ sample: { private: 262_144, jsHeapUsedKiB: 49_152 } }],
    });

    const invalidHeap = setupPreloadHarness(
      "http://127.0.0.1:4400/",
      {},
      {
        getProcessMemoryInfo: async () => ({ private: 262_144 }),
        usedJSHeapSize: Number.NaN,
      },
    );
    invalidHeap.emitIpc(IPC_MEMORY_DIAG_REQUEST);
    await vi.waitFor(() => {
      expect(invalidHeap.invokeCalls).toHaveLength(1);
    });
    expect(invalidHeap.invokeCalls[0]).toEqual({
      channel: "codexhost:cmd:memory_diagnostic_report",
      args: [{ sample: { private: 262_144 } }],
    });
  });
});
