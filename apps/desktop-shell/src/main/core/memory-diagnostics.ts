import {
  MEMORY_DIAG_MAX_SNAPSHOTS,
  MEMORY_DIAG_SAMPLE_INTERVAL_MS,
} from "../../shared/contracts.js";
import { sanitizeDiagnosticToken } from "./startup-log.js";

const MAX_MEMORY_KIB = 1_024 * 1_024 * 1_024; // 1 TiB sanity ceiling for untrusted numeric inputs
const SNAPSHOT_ATTACH_WINDOW_MS = 10_000;
export const DEFAULT_FOOTPRINT_JUMP_THRESHOLD_KIB = 131_072; // 128 MiB
const FOOTPRINT_JUMP_COOLDOWN_MS = 60_000;
const MAX_HIBERNATE_BLOCKERS = 16;

export type MemoryDiagnosticWindowState =
  "focused" | "unfocused" | "minimized" | "occluded" | "hidden" | "hibernated" | "none";

export type MemoryDiagnosticHibernateState = "idle" | "armed" | "hibernated";

export type MemoryDiagnosticEventReason = "interval" | "footprint-jump" | "hibernate-destroyed";

export interface MemoryDiagnosticHibernateContext {
  readonly state: MemoryDiagnosticHibernateState;
  readonly blockers: readonly string[];
}

export interface MemoryFootprintJumpEvent {
  readonly timestampMs: number;
  readonly previousKiB: number;
  readonly currentKiB: number;
  readonly deltaKiB: number;
  readonly snapshot: MemoryDiagnosticSnapshot;
}

const VALID_WINDOW_STATES = new Set<MemoryDiagnosticWindowState>([
  "focused",
  "unfocused",
  "minimized",
  "occluded",
  "hidden",
  "hibernated",
  "none",
]);

const VALID_HIBERNATE_STATES = new Set<MemoryDiagnosticHibernateState>([
  "idle",
  "armed",
  "hibernated",
]);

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
  /** Optional V8 JS heap used from `performance.memory.usedJSHeapSize` (KiB). */
  readonly jsHeapUsedKiB?: number;
  readonly sampledAtMs: number;
}

export interface MemoryDiagnosticSnapshot {
  readonly timestampMs: number;
  readonly platform: NodeJS.Platform;
  readonly processes: readonly ProcessMemoryMetricEntry[];
  readonly totalWorkingSetSizeKiB: number;
  /** Separate from `workingSetSizeKiB`; populated via trusted `HOME_WEB_MAIN_ONLY` preload sampling. */
  readonly mainRendererPrivateFootprint?: RendererPrivateFootprintSample;
  readonly windowState?: MemoryDiagnosticWindowState;
  readonly hibernateState?: MemoryDiagnosticHibernateState;
  readonly hibernateBlockers?: readonly string[];
  readonly eventReason?: MemoryDiagnosticEventReason;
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
  readonly getWindowState?: () => MemoryDiagnosticWindowState;
  readonly getHibernateContext?: () => MemoryDiagnosticHibernateContext | null;
  readonly footprintJumpThresholdKiB?: number;
  readonly onFootprintJump?: (event: MemoryFootprintJumpEvent) => void;
  readonly idleIntervalMs?: number;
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

function normalizeWindowState(value: unknown): MemoryDiagnosticWindowState | undefined {
  return typeof value === "string" && VALID_WINDOW_STATES.has(value as MemoryDiagnosticWindowState)
    ? (value as MemoryDiagnosticWindowState)
    : undefined;
}

function normalizeHibernateState(value: unknown): MemoryDiagnosticHibernateState | undefined {
  return typeof value === "string" &&
    VALID_HIBERNATE_STATES.has(value as MemoryDiagnosticHibernateState)
    ? (value as MemoryDiagnosticHibernateState)
    : undefined;
}

function sanitizeHibernateBlockers(raw: readonly unknown[] | undefined): readonly string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of raw) {
    if (result.length >= MAX_HIBERNATE_BLOCKERS) {
      break;
    }
    if (typeof item !== "string") {
      continue;
    }
    const token = sanitizeDiagnosticToken(item);
    if (!token || seen.has(token)) {
      continue;
    }
    seen.add(token);
    result.push(token);
  }
  return result;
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
    windowState?: MemoryDiagnosticWindowState;
    hibernateState?: MemoryDiagnosticHibernateState;
    hibernateContext?: MemoryDiagnosticHibernateContext | null;
    eventReason?: MemoryDiagnosticEventReason;
    mainRendererPrivateFootprint?: RendererPrivateFootprintSample;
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

  const windowState = normalizeWindowState(options.windowState);
  const hibernateState =
    normalizeHibernateState(options.hibernateState) ??
    normalizeHibernateState(options.hibernateContext?.state);
  const hibernateBlockers =
    options.hibernateContext !== undefined && options.hibernateContext !== null
      ? sanitizeHibernateBlockers(options.hibernateContext.blockers)
      : undefined;

  return {
    timestampMs: options.timestampMs,
    platform: options.platform,
    processes,
    totalWorkingSetSizeKiB,
    ...(options.mainRendererPrivateFootprint !== undefined
      ? { mainRendererPrivateFootprint: options.mainRendererPrivateFootprint }
      : {}),
    ...(windowState !== undefined ? { windowState } : {}),
    ...(hibernateState !== undefined ? { hibernateState } : {}),
    ...(hibernateBlockers !== undefined ? { hibernateBlockers } : {}),
    eventReason: options.eventReason ?? "interval",
  };
}

export interface NormalizedRendererMemoryInput {
  readonly privateFootprintKiB: number;
  readonly residentSetKiB?: number;
  readonly sharedKiB?: number;
  readonly jsHeapUsedKiB?: number;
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
  const jsHeapUsedKiB = normalizeKiB(record.jsHeapUsedKiB);
  return {
    privateFootprintKiB,
    ...(residentSetKiB !== null ? { residentSetKiB } : {}),
    ...(sharedKiB !== null ? { sharedKiB } : {}),
    ...(jsHeapUsedKiB !== null ? { jsHeapUsedKiB } : {}),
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
  private readonly idleIntervalMs: number;
  private readonly maxSnapshots: number;
  private readonly footprintJumpThresholdKiB: number;
  private readonly platform: NodeJS.Platform;
  private readonly now: () => number;
  private readonly timers: MemoryDiagnosticsTimers;
  private readonly snapshots: MemoryDiagnosticSnapshot[] = [];

  private timerId: ReturnType<typeof setInterval> | null = null;
  private disposed = false;
  private lastSampleMs: number | null = null;
  private skippedPeriodicWhileIdle = false;
  private lastRendererRequestMs: number | null = null;
  private lastRendererSampleMs: number | null = null;
  private lastFootprintJumpMs: number | null = null;
  private latestRendererSample: RendererPrivateFootprintSample | null = null;

  constructor(private readonly options: MemoryDiagnosticsSamplerOptions) {
    this.intervalMs =
      typeof options.intervalMs === "number" &&
      Number.isFinite(options.intervalMs) &&
      options.intervalMs > 0
        ? Math.trunc(options.intervalMs)
        : MEMORY_DIAG_SAMPLE_INTERVAL_MS;
    this.idleIntervalMs =
      typeof options.idleIntervalMs === "number" &&
      Number.isFinite(options.idleIntervalMs) &&
      options.idleIntervalMs > 0
        ? Math.trunc(options.idleIntervalMs)
        : this.intervalMs * 5;
    this.maxSnapshots =
      typeof options.maxSnapshots === "number" &&
      Number.isInteger(options.maxSnapshots) &&
      options.maxSnapshots > 0
        ? options.maxSnapshots
        : MEMORY_DIAG_MAX_SNAPSHOTS;
    this.footprintJumpThresholdKiB =
      typeof options.footprintJumpThresholdKiB === "number" &&
      Number.isFinite(options.footprintJumpThresholdKiB) &&
      options.footprintJumpThresholdKiB > 0
        ? Math.round(options.footprintJumpThresholdKiB)
        : DEFAULT_FOOTPRINT_JUMP_THRESHOLD_KIB;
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
    if (this.skippedPeriodicWhileIdle && this.options.getWindowState) {
      const windowState = this.safeGetWindowState();
      if (
        (windowState === "focused" || windowState === "unfocused") &&
        (this.lastSampleMs === null || this.now() - this.lastSampleMs >= this.intervalMs)
      ) {
        this.skippedPeriodicWhileIdle = false;
        this.sampleNow();
      }
    }
    if (this.timerId !== null) {
      return;
    }
    const handle = this.timers.setInterval(() => {
      if (this.disposed || this.options.isStopping() || !this.safeHasActiveWindows()) {
        this.stop();
        return;
      }
      if (this.shouldSkipPeriodicSample()) {
        this.skippedPeriodicWhileIdle = true;
        return;
      }
      this.skippedPeriodicWhileIdle = false;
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

    const collected = this.collectMetrics();
    if (!collected) {
      return null;
    }

    const timestampMs = this.now();
    this.lastSampleMs = timestampMs;
    this.skippedPeriodicWhileIdle = false;

    const snapshot = buildMemoryDiagnosticSnapshot(collected.metrics, collected.pids, {
      timestampMs,
      platform: this.platform,
      windowState: this.safeGetWindowState(),
      hibernateContext: this.safeGetHibernateContext(),
      eventReason: "interval",
    });

    this.pushSnapshot(snapshot);
    this.notifySnapshot(snapshot);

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

  recordHibernateDestroyed(): MemoryDiagnosticSnapshot | null {
    if (this.disposed || this.options.isStopping()) {
      return null;
    }

    const collected = this.collectMetrics();
    if (!collected) {
      return null;
    }

    const timestampMs = this.now();
    this.skippedPeriodicWhileIdle = false;

    const snapshot = buildMemoryDiagnosticSnapshot(collected.metrics, collected.pids, {
      timestampMs,
      platform: this.platform,
      windowState: "hibernated",
      hibernateState: "hibernated",
      hibernateContext: this.safeGetHibernateContext(),
      eventReason: "hibernate-destroyed",
    });

    this.pushSnapshot(snapshot);
    this.notifySnapshot(snapshot);
    return snapshot;
  }

  recordRendererMemorySample(
    rawSample: unknown,
    rendererPid: number | null,
  ): RendererPrivateFootprintSample | null {
    if (this.disposed || this.options.isStopping()) {
      return null;
    }
    const normalized = normalizeRendererMemorySample(rawSample);
    if (!normalized) {
      return null;
    }

    const nowMs = this.now();
    const samplePid =
      typeof rendererPid === "number" && Number.isInteger(rendererPid) && rendererPid > 0
        ? rendererPid
        : null;
    const previousSample = this.latestRendererSample;
    const sameRendererProcess =
      previousSample !== null &&
      (previousSample.pid === null || samplePid === null || previousSample.pid === samplePid);
    const deltaKiB = sameRendererProcess
      ? normalized.privateFootprintKiB - previousSample.privateFootprintKiB
      : 0;
    const isFootprintJump = sameRendererProcess && deltaKiB >= this.footprintJumpThresholdKiB;
    const jumpCooldownElapsed =
      this.lastFootprintJumpMs === null ||
      nowMs - this.lastFootprintJumpMs >= FOOTPRINT_JUMP_COOLDOWN_MS;
    const canEmitJump = isFootprintJump && jumpCooldownElapsed;

    const minAcceptGapMs = Math.max(1, Math.floor(this.intervalMs * 0.8));
    const withinNormalThrottle =
      this.lastRendererSampleMs !== null && nowMs - this.lastRendererSampleMs < minAcceptGapMs;
    if (withinNormalThrottle && !canEmitJump) {
      return null;
    }

    if (!withinNormalThrottle) {
      this.lastRendererSampleMs = nowMs;
    }

    const sample: RendererPrivateFootprintSample = {
      pid: samplePid,
      privateFootprintKiB: normalized.privateFootprintKiB,
      ...(normalized.residentSetKiB !== undefined
        ? { residentSetKiB: normalized.residentSetKiB }
        : {}),
      ...(normalized.sharedKiB !== undefined ? { sharedKiB: normalized.sharedKiB } : {}),
      ...(normalized.jsHeapUsedKiB !== undefined
        ? { jsHeapUsedKiB: normalized.jsHeapUsedKiB }
        : {}),
      sampledAtMs: nowMs,
    };
    this.latestRendererSample = sample;

    if (!withinNormalThrottle) {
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
    }

    if (canEmitJump && previousSample !== null) {
      this.lastFootprintJumpMs = nowMs;
      const collected = this.collectMetrics();
      const jumpSnapshot = buildMemoryDiagnosticSnapshot(
        collected?.metrics ?? [],
        collected?.pids ?? {
          mainPid: samplePid,
          sessionPids: [],
          previewPids: [],
          extensionPids: [],
          sidebarPids: [],
        },
        {
          timestampMs: nowMs,
          platform: this.platform,
          windowState: this.safeGetWindowState(),
          hibernateContext: this.safeGetHibernateContext(),
          eventReason: "footprint-jump",
          mainRendererPrivateFootprint: sample,
        },
      );
      this.pushSnapshot(jumpSnapshot);
      this.notifySnapshot(jumpSnapshot);
      try {
        this.options.onFootprintJump?.({
          timestampMs: nowMs,
          previousKiB: previousSample.privateFootprintKiB,
          currentKiB: sample.privateFootprintKiB,
          deltaKiB,
          snapshot: jumpSnapshot,
        });
      } catch {
        // Ignore diagnostic sink failures.
      }
    }

    try {
      this.options.onRendererPrivateFootprint?.(sample);
    } catch {
      // Ignore diagnostic sink failures.
    }

    return sample;
  }

  private collectMetrics(): { metrics: readonly AppMetricLike[]; pids: WindowPidInventory } | null {
    try {
      return {
        metrics: this.options.getAppMetrics(),
        pids: this.options.collectWindowPids(),
      };
    } catch {
      return null;
    }
  }

  private notifySnapshot(snapshot: MemoryDiagnosticSnapshot): void {
    try {
      this.options.onSnapshot?.(snapshot);
    } catch {
      // Diagnostic consumers must never disrupt sampling or app lifecycle.
    }
  }

  private shouldSkipPeriodicSample(): boolean {
    if (!this.options.getWindowState) {
      return false;
    }
    const windowState = this.safeGetWindowState();
    if (windowState !== "occluded" && windowState !== "hidden") {
      return false;
    }
    return this.lastSampleMs !== null && this.now() - this.lastSampleMs < this.idleIntervalMs;
  }

  private safeGetWindowState(): MemoryDiagnosticWindowState | undefined {
    if (!this.options.getWindowState) {
      return undefined;
    }
    try {
      return normalizeWindowState(this.options.getWindowState());
    } catch {
      return undefined;
    }
  }

  private safeGetHibernateContext(): MemoryDiagnosticHibernateContext | null | undefined {
    if (!this.options.getHibernateContext) {
      return undefined;
    }
    try {
      return this.options.getHibernateContext();
    } catch {
      return undefined;
    }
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
