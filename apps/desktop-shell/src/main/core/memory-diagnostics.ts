import {
  MEMORY_DIAG_MAX_SNAPSHOTS,
  MEMORY_DIAG_SAMPLE_INTERVAL_MS,
} from "../../shared/contracts.js";
import { sanitizeDiagnosticToken } from "./startup-log.js";

const MAX_MEMORY_KIB = 1_024 * 1_024 * 1_024; // 1 TiB sanity ceiling for untrusted numeric inputs
const SNAPSHOT_ATTACH_WINDOW_MS = 10_000;

export type MemoryProcessKind =
  | "main"
  | "session"
  | "preview"
  | "extension"
  | "sidebar"
  | "gpu"
  | "network"
  | "browser"
  | "utility"
  | "other";

export interface WindowPidInventory {
  readonly mainPid: number | null;
  readonly sessionPids: readonly number[];
  readonly previewPids: readonly number[];
  readonly extensionPids: readonly number[];
  readonly sidebarPids: readonly number[];
}

export interface AppMetricMemoryLike {
  readonly workingSetSize?: number;
  readonly peakWorkingSetSize?: number;
  readonly privateBytes?: number;
}

export interface AppMetricLike {
  readonly pid: number;
  readonly type: string;
  readonly serviceName?: string;
  readonly name?: string;
  readonly memory?: AppMetricMemoryLike;
}

export interface ProcessMemoryMetricEntry {
  readonly pid: number;
  readonly kind: MemoryProcessKind;
  readonly processType: string;
  readonly serviceName?: string;
  readonly workingSetSizeKiB: number;
  readonly peakWorkingSetSizeKiB: number;
  /** Populated only when reported by the OS/Electron (Windows); omitted on macOS. */
  readonly privateBytesKiB?: number;
}

export interface RendererPrivateFootprintSample {
  readonly pid: number | null;
  /** Main renderer `process.getProcessMemoryInfo().private` (KiB; macOS `private_footprint_kb`). */
  readonly privateFootprintKiB: number;
  readonly residentSetKiB?: number;
  readonly sharedKiB?: number;
  readonly sampledAtMs: number;
}

export interface MemoryDiagnosticSnapshot {
  readonly timestampMs: number;
  readonly platform: NodeJS.Platform;
  readonly processes: readonly ProcessMemoryMetricEntry[];
  readonly totalWorkingSetSizeKiB: number;
  /** Separate from `workingSetSizeKiB`; populated via trusted `HOME_WEB_MAIN_ONLY` preload sampling. */
  readonly mainRendererPrivateFootprint?: RendererPrivateFootprintSample;
}

export interface MemoryDiagnosticsTimers {
  setInterval(callback: () => void, ms: number): ReturnType<typeof setInterval>;
  clearInterval(id: ReturnType<typeof setInterval>): void;
}

export interface MemoryDiagnosticsSamplerOptions {
  readonly getAppMetrics: () => readonly AppMetricLike[];
  readonly collectWindowPids: () => WindowPidInventory;
  readonly hasActiveWindows: () => boolean;
  readonly isStopping: () => boolean;
  readonly requestMainRendererSample?: () => void;
  readonly onSnapshot?: (snapshot: MemoryDiagnosticSnapshot) => void;
  readonly onRendererPrivateFootprint?: (sample: RendererPrivateFootprintSample) => void;
  readonly intervalMs?: number;
  readonly maxSnapshots?: number;
  readonly platform?: NodeJS.Platform;
  readonly now?: () => number;
  readonly timers?: MemoryDiagnosticsTimers;
}

function normalizeKiB(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > MAX_MEMORY_KIB) {
    return null;
  }
  return Math.round(value);
}

function isNetworkServiceMetric(metric: AppMetricLike): boolean {
  const serviceName = (metric.serviceName ?? "").toLowerCase();
  const name = (metric.name ?? "").toLowerCase();
  return (
    serviceName.includes("network") || name === "network service" || name.includes("networkservice")
  );
}

export function classifyProcessMetric(
  metric: AppMetricLike,
  pids: WindowPidInventory,
): MemoryProcessKind {
  const pid = metric.pid;
  if (pids.mainPid !== null && pid === pids.mainPid) {
    return "main";
  }
  if (pids.sessionPids.includes(pid)) {
    return "session";
  }
  if (pids.previewPids.includes(pid)) {
    return "preview";
  }
  if (pids.extensionPids.includes(pid)) {
    return "extension";
  }
  if (pids.sidebarPids.includes(pid)) {
    return "sidebar";
  }
  if (metric.type === "GPU") {
    return "gpu";
  }
  if (metric.type === "Utility" && isNetworkServiceMetric(metric)) {
    return "network";
  }
  if (metric.type === "Browser") {
    return "browser";
  }
  if (metric.type === "Utility") {
    return "utility";
  }
  return "other";
}

export function buildMemoryDiagnosticSnapshot(
  metrics: readonly AppMetricLike[],
  pids: WindowPidInventory,
  options: {
    timestampMs: number;
    platform: NodeJS.Platform;
  },
): MemoryDiagnosticSnapshot {
  const processes: ProcessMemoryMetricEntry[] = [];
  let totalWorkingSetSizeKiB = 0;

  for (const metric of metrics) {
    if (
      !metric ||
      typeof metric.pid !== "number" ||
      !Number.isInteger(metric.pid) ||
      metric.pid <= 0
    ) {
      continue;
    }
    const workingSetSizeKiB = normalizeKiB(metric.memory?.workingSetSize) ?? 0;
    const peakWorkingSetSizeKiB = normalizeKiB(metric.memory?.peakWorkingSetSize) ?? 0;
    const privateBytesKiB = normalizeKiB(metric.memory?.privateBytes);
    const serviceName = sanitizeDiagnosticToken(metric.serviceName ?? metric.name);
    const processType = sanitizeDiagnosticToken(metric.type) || "Unknown";

    totalWorkingSetSizeKiB += workingSetSizeKiB;
    processes.push({
      pid: metric.pid,
      kind: classifyProcessMetric(metric, pids),
      processType,
      ...(serviceName ? { serviceName } : {}),
      workingSetSizeKiB,
      peakWorkingSetSizeKiB,
      ...(privateBytesKiB !== null ? { privateBytesKiB } : {}),
    });
  }

  return {
    timestampMs: options.timestampMs,
    platform: options.platform,
    processes,
    totalWorkingSetSizeKiB,
  };
}

export interface NormalizedRendererMemoryInput {
  readonly privateFootprintKiB: number;
  readonly residentSetKiB?: number;
  readonly sharedKiB?: number;
}

export function normalizeRendererMemorySample(raw: unknown): NormalizedRendererMemoryInput | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  const privateFootprintKiB = normalizeKiB(record.private ?? record.privateFootprintKiB);
  if (privateFootprintKiB === null) {
    return null;
  }
  const residentSetKiB = normalizeKiB(record.residentSet ?? record.residentSetKiB);
  const sharedKiB = normalizeKiB(record.shared ?? record.sharedKiB);
  return {
    privateFootprintKiB,
    ...(residentSetKiB !== null ? { residentSetKiB } : {}),
    ...(sharedKiB !== null ? { sharedKiB } : {}),
  };
}

/**
 * Low-overhead, strictly read-only memory diagnostics sampler.
 *
 * - Polls `app.getAppMetrics()` at a low cadence (default 120s) only while at least one
 *   managed window is active; automatically stops when hidden/closed or quitting.
 * - Keeps a bounded ring buffer of snapshots (default 60) to avoid unbounded memory growth.
 * - Stores main-renderer `process.getProcessMemoryInfo().private` (reported from the trusted
 *   `HOME_WEB_MAIN_ONLY` preload on macOS) in a separate field from `workingSetSizeKiB`.
 * - Never performs destructive actions (no reload, cache clear, or window teardown).
 */
export class MemoryDiagnosticsSampler {
  private readonly intervalMs: number;
  private readonly maxSnapshots: number;
  private readonly platform: NodeJS.Platform;
  private readonly now: () => number;
  private readonly timers: MemoryDiagnosticsTimers;
  private readonly snapshots: MemoryDiagnosticSnapshot[] = [];

  private timerId: ReturnType<typeof setInterval> | null = null;
  private disposed = false;
  private lastRendererRequestMs: number | null = null;
  private lastRendererSampleMs: number | null = null;
  private latestRendererSample: RendererPrivateFootprintSample | null = null;

  constructor(private readonly options: MemoryDiagnosticsSamplerOptions) {
    this.intervalMs =
      typeof options.intervalMs === "number" &&
      Number.isFinite(options.intervalMs) &&
      options.intervalMs > 0
        ? Math.trunc(options.intervalMs)
        : MEMORY_DIAG_SAMPLE_INTERVAL_MS;
    this.maxSnapshots =
      typeof options.maxSnapshots === "number" &&
      Number.isInteger(options.maxSnapshots) &&
      options.maxSnapshots > 0
        ? options.maxSnapshots
        : MEMORY_DIAG_MAX_SNAPSHOTS;
    this.platform = options.platform ?? process.platform;
    this.now = options.now ?? Date.now;
    this.timers = options.timers ?? {
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
    };
  }

  isRunning(): boolean {
    return this.timerId !== null;
  }

  getSnapshots(): readonly MemoryDiagnosticSnapshot[] {
    return [...this.snapshots];
  }

  getLatestSnapshot(): MemoryDiagnosticSnapshot | null {
    return this.snapshots.at(-1) ?? null;
  }

  getLatestMainRendererPrivateFootprint(): RendererPrivateFootprintSample | null {
    return this.latestRendererSample;
  }

  syncActiveState(): void {
    if (this.disposed || this.options.isStopping() || !this.safeHasActiveWindows()) {
      this.stop();
      return;
    }
    if (this.timerId !== null) {
      return;
    }
    const handle = this.timers.setInterval(() => {
      if (this.disposed || this.options.isStopping() || !this.safeHasActiveWindows()) {
        this.stop();
        return;
      }
      this.sampleNow();
    }, this.intervalMs);
    if (handle && typeof (handle as { unref?: () => void }).unref === "function") {
      (handle as { unref: () => void }).unref();
    }
    this.timerId = handle;
  }

  stop(): void {
    if (this.timerId !== null) {
      this.timers.clearInterval(this.timerId);
      this.timerId = null;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
  }

  sampleNow(): MemoryDiagnosticSnapshot | null {
    if (this.disposed || this.options.isStopping()) {
      return null;
    }

    let metrics: readonly AppMetricLike[];
    let pids: WindowPidInventory;
    try {
      metrics = this.options.getAppMetrics();
      pids = this.options.collectWindowPids();
    } catch {
      return null;
    }

    const timestampMs = this.now();
    const snapshot = buildMemoryDiagnosticSnapshot(metrics, pids, {
      timestampMs,
      platform: this.platform,
    });

    this.pushSnapshot(snapshot);

    try {
      this.options.onSnapshot?.(snapshot);
    } catch {
      // Diagnostic consumers must never disrupt sampling or app lifecycle.
    }

    if (
      this.options.requestMainRendererSample &&
      (this.lastRendererRequestMs === null ||
        timestampMs - this.lastRendererRequestMs >= this.intervalMs)
    ) {
      this.lastRendererRequestMs = timestampMs;
      try {
        this.options.requestMainRendererSample();
      } catch {
        // Ignore closed/unavailable renderer during request.
      }
    }

    return snapshot;
  }

  recordRendererMemorySample(
    rawSample: unknown,
    rendererPid: number | null,
  ): RendererPrivateFootprintSample | null {
    if (this.disposed || this.options.isStopping()) {
      return null;
    }
    const nowMs = this.now();
    const minAcceptGapMs = Math.max(1, Math.floor(this.intervalMs * 0.8));
    if (this.lastRendererSampleMs !== null && nowMs - this.lastRendererSampleMs < minAcceptGapMs) {
      return null;
    }
    const normalized = normalizeRendererMemorySample(rawSample);
    if (!normalized) {
      return null;
    }

    this.lastRendererSampleMs = nowMs;
    const sample: RendererPrivateFootprintSample = {
      pid:
        typeof rendererPid === "number" && Number.isInteger(rendererPid) && rendererPid > 0
          ? rendererPid
          : null,
      privateFootprintKiB: normalized.privateFootprintKiB,
      ...(normalized.residentSetKiB !== undefined
        ? { residentSetKiB: normalized.residentSetKiB }
        : {}),
      ...(normalized.sharedKiB !== undefined ? { sharedKiB: normalized.sharedKiB } : {}),
      sampledAtMs: nowMs,
    };
    this.latestRendererSample = sample;

    const latest = this.snapshots.at(-1);
    if (
      latest &&
      latest.mainRendererPrivateFootprint === undefined &&
      Math.abs(nowMs - latest.timestampMs) <= SNAPSHOT_ATTACH_WINDOW_MS
    ) {
      this.snapshots[this.snapshots.length - 1] = {
        ...latest,
        mainRendererPrivateFootprint: sample,
      };
    }

    try {
      this.options.onRendererPrivateFootprint?.(sample);
    } catch {
      // Ignore diagnostic sink failures.
    }

    return sample;
  }

  private pushSnapshot(snapshot: MemoryDiagnosticSnapshot): void {
    while (this.snapshots.length >= this.maxSnapshots) {
      this.snapshots.shift();
    }
    this.snapshots.push(snapshot);
  }

  private safeHasActiveWindows(): boolean {
    try {
      return this.options.hasActiveWindows();
    } catch {
      return false;
    }
  }
}
