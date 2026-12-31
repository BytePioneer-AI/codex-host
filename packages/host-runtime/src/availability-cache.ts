import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { harnessInspectionSchema, type HarnessInspection } from "@codexhost/shared-contracts";

import { isLoadTimeoutInspection } from "./harness-plugin-placeholder.js";

/** Budget for one Adapter probe once it holds a slot; queue time is not counted. */
export const AVAILABILITY_INSPECT_TIMEOUT_MS = 15_000;
export const AVAILABILITY_INSPECT_CONCURRENCY = 4;
export const AVAILABILITY_REVALIDATION_COOLDOWN_MS = 5_000;
export const DEFAULT_AVAILABILITY_CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const DEFAULT_FLUSH_DELAY_MS = 100;
// A declared budget above the 32-bit timer limit would fire at once instead of waiting.
const MAX_PROBE_TIMEOUT_MS = 2_147_483_647;

/** One Adapter availability call; `refresh` asks the Adapter to bypass its own caches. */
export type AvailabilityProbe = (refresh: boolean) => Promise<unknown>;

export interface AvailabilityRequest {
  harnessId: string;
  cwd?: string | undefined;
  refresh?: boolean | undefined;
  /** Any credential access request bypasses the cache. */
  credentialAccess?: string | undefined;
  /**
   * Budget for this Harness's probe, taken from the Adapter's own declaration. A Harness whose
   * probe starts a native CLI needs longer than the default before its answer is worth caching.
   */
  timeoutMs?: number | undefined;
}

interface ProbeRun {
  result: Promise<unknown>;
  timeoutMs: number;
  /** Settles when the probe exceeds its budget; the probe itself keeps running. */
  overdue: Promise<void>;
  forced: boolean;
  forceKey: string;
  generation: number | undefined;
}

const OVERDUE = Symbol("overdue");

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDurable(inspection: HarnessInspection): boolean {
  if (inspection.status === "ready") return true;
  return !inspection.error.retryable && !isLoadTimeoutInspection(inspection);
}

function sameAvailability(left: HarnessInspection, right: HarnessInspection): boolean {
  if (left.status === "ready" || right.status === "ready") return isDeepStrictEqual(left, right);
  return (
    left.status === right.status &&
    left.error.code === right.error.code &&
    left.error.retryable === right.error.retryable
  );
}

interface CachedAvailabilityEntry {
  updatedAtMs: number;
  inspection: HarnessInspection;
}

interface PersistedAvailabilityCacheV1 {
  schemaVersion: 1;
  entries: Record<string, CachedAvailabilityEntry>;
}

export interface HarnessAvailabilityCacheOptions {
  ttlMs?: number;
  now?: () => number;
  flushDelayMs?: number;
  /** Upper bound for this instance's probe budgets. */
  timeoutMs?: number;
}

/**
 * Disk-backed Stale-While-Revalidate cache and probe owner for `purpose: "availability"`
 * Harness inspections. One instance may serve several Host connections: probes are
 * coalesced here and every changed answer reaches all subscribers.
 * Disk errors are swallowed so cache I/O never fails Host RPCs.
 */
export class HarnessAvailabilityCache {
  readonly #filePath: string;
  readonly #ttlMs: number;
  readonly #now: () => number;
  readonly #flushDelayMs: number;
  readonly #timeoutLimitMs: number | undefined;
  readonly #entries = new Map<string, CachedAvailabilityEntry & { probed?: true }>();
  /** Latest probe per Harness and cwd; only it may write the cache. */
  readonly #probes = new Map<string, ProbeRun>();
  readonly #generations = new Map<string, number>();
  readonly #listeners = new Set<(harnessId: string) => void>();
  readonly #waitingForSlot: Array<() => void> = [];
  #activeProbes = 0;
  #loadPromise: Promise<void> | undefined;
  #loaded = false;
  readonly #invalidatedBeforeLoad = new Set<string>();
  #flushTimer: ReturnType<typeof setTimeout> | undefined;
  #writeChain: Promise<void> = Promise.resolve();

  constructor(filePath: string, options: HarnessAvailabilityCacheOptions = {}) {
    this.#filePath = filePath;
    this.#ttlMs = options.ttlMs ?? DEFAULT_AVAILABILITY_CACHE_TTL_MS;
    this.#now = options.now ?? Date.now;
    this.#flushDelayMs = options.flushDelayMs ?? DEFAULT_FLUSH_DELAY_MS;
    this.#timeoutLimitMs = options.timeoutMs;
  }

  /** Called with the Harness id whenever a probe changes or drops its cached answer. */
  subscribe(listener: (harnessId: string) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** Drops any cached answer and cancels cache writes from in-flight probes for `harnessId`. */
  async invalidate(harnessId: string): Promise<void> {
    this.#generations.set(harnessId, (this.#generations.get(harnessId) ?? 0) + 1);
    this.#forget(harnessId);
    if (!this.#loaded) {
      this.#invalidatedBeforeLoad.add(harnessId);
    }
    await this.#ensureLoaded();
    this.#forget(harnessId);
  }

  /**
   * Answers one availability inspection. A cached answer is served at once and, once the
   * cooldown has passed, revalidated in the background with an Adapter refresh. A probe
   * that exceeds its budget yields a retryable timeout to its callers but keeps running
   * and still publishes its answer.
   */
  async inspect(request: AvailabilityRequest, probe: AvailabilityProbe): Promise<unknown> {
    const { harnessId, cwd } = request;
    const generation = this.#generations.get(harnessId);
    const isAdmitted = () => this.#generations.get(harnessId) === generation;
    const key = `${harnessId}\u0000${cwd ?? ""}`;
    const force = request.refresh === true || request.credentialAccess !== undefined;
    const forceKey = `${request.refresh === true ? "1" : "0"}\u0000${request.credentialAccess ?? ""}`;
    let refresh = request.refresh === true;
    if (cwd === undefined && !force) {
      const cached = await this.get(harnessId);
      if (!isAdmitted()) throw new Error("Harness availability check was invalidated");
      // An expired answer means the Adapter's own cache may be just as stale.
      refresh = this.#entries.has(harnessId);
      if (cached) {
        if (!cached.fresh && !this.#probes.has(key))
          this.#startProbe(key, request, () => probe(true), isAdmitted, generation);
        return cached.inspection;
      }
    }
    const existing = this.#probes.get(key);
    let run: ProbeRun;
    if (existing && existing.generation !== generation) {
      const prior = await this.#waitForExisting(existing);
      if (!isAdmitted()) throw new Error("Harness availability check was invalidated");
      if (prior === "overdue") return this.#timeoutInspection(harnessId, existing.timeoutMs);
      return this.inspect(request, probe);
    } else if (existing && (!force || (existing.forced && existing.forceKey === forceKey))) {
      run = existing;
    } else if (existing) {
      // Never overlap a second underlying probe for the same key. A timed-out probe
      // may still be running, so only its actual settlement releases ownership.
      const prior = await this.#waitForExisting(existing);
      if (!isAdmitted()) throw new Error("Harness availability check was invalidated");
      if (prior === "overdue") return this.#timeoutInspection(harnessId, existing.timeoutMs);
      return this.inspect(request, probe);
    } else {
      run = this.#startProbe(key, request, () => probe(refresh), isAdmitted, generation);
    }
    const outcome = await Promise.race([run.result, run.overdue.then(() => OVERDUE)]);
    if (outcome !== OVERDUE) return outcome;
    return this.#timeoutInspection(harnessId, run.timeoutMs);
  }

  async #waitForExisting(existing: ProbeRun): Promise<"settled" | "overdue"> {
    return Promise.race([
      existing.result.then(
        () => "settled" as const,
        () => "settled" as const,
      ),
      existing.overdue.then(() => "overdue" as const),
    ]);
  }

  #timeoutInspection(harnessId: string, timeoutMs: number): HarnessInspection {
    return {
      status: "unavailable",
      error: {
        code: "timeout",
        message: `Harness '${harnessId}' availability check timed out after ${timeoutMs}ms`,
        retryable: true,
      },
    };
  }

  async get(
    harnessId: string,
  ): Promise<{ inspection: HarnessInspection; fresh: boolean } | undefined> {
    await this.#ensureLoaded();
    const entry = this.#entries.get(harnessId);
    if (!entry) return undefined;
    const age = this.#now() - entry.updatedAtMs;
    const fresh = entry.probed === true && age < AVAILABILITY_REVALIDATION_COOLDOWN_MS;
    // Expired entries stay in memory as the baseline for change notifications.
    if (isDurable(entry.inspection) ? age > this.#ttlMs : !fresh) return undefined;
    return { inspection: structuredClone(entry.inspection), fresh };
  }

  #startProbe(
    key: string,
    request: AvailabilityRequest,
    call: () => Promise<unknown>,
    isAdmitted: () => boolean,
    generation: number | undefined,
  ): ProbeRun {
    const { harnessId, timeoutMs: declaredTimeoutMs } = request;
    const cacheable = request.cwd === undefined;
    const forced = request.refresh === true || request.credentialAccess !== undefined;
    const forceKey = `${request.refresh === true ? "1" : "0"}\u0000${request.credentialAccess ?? ""}`;
    const timeoutMs =
      declaredTimeoutMs !== undefined && Number.isFinite(declaredTimeoutMs) && declaredTimeoutMs > 0
        ? Math.min(declaredTimeoutMs, this.#timeoutLimitMs ?? Infinity, MAX_PROBE_TIMEOUT_MS)
        : Math.min(this.#timeoutLimitMs ?? AVAILABILITY_INSPECT_TIMEOUT_MS, MAX_PROBE_TIMEOUT_MS);
    const overdue = Promise.withResolvers<void>();
    let overdueReported = false;
    const isLatest = () => this.#probes.get(key) === run;
    const isCurrent = () => isAdmitted() && isLatest();
    const result = (async () => {
      let release: (() => void) | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        if (!isAdmitted()) throw new Error("Harness availability check was invalidated");
        release = await this.#acquireSlot();
        if (!isAdmitted()) throw new Error("Harness availability check was invalidated");
        timer = setTimeout(() => {
          overdueReported = true;
          release?.();
          release = undefined;
          overdue.resolve();
        }, timeoutMs);
        timer.unref?.();
        const value = await call();
        if (!isAdmitted()) throw new Error("Harness availability check was invalidated");
        if (cacheable && isCurrent()) {
          const changed = await this.set(harnessId, value, isCurrent);
          // Callers that already received a timeout learn about the late answer.
          if ((changed || overdueReported) && isCurrent()) this.#notify(harnessId);
        }
        return value;
      } catch (error) {
        // A failed revalidation must not leave a stale answer that clients do not poll.
        if (cacheable && isCurrent() && this.#forget(harnessId)) this.#notify(harnessId);
        throw error;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        release?.();
        if (isLatest()) this.#probes.delete(key);
      }
    })();
    // Background callers observe failures through the change notification.
    result.catch(() => undefined);
    const run: ProbeRun = {
      result,
      overdue: overdue.promise,
      timeoutMs,
      forced,
      forceKey,
      generation,
    };
    if (isAdmitted()) this.#probes.set(key, run);
    return run;
  }

  async #acquireSlot(): Promise<() => void> {
    if (this.#activeProbes >= AVAILABILITY_INSPECT_CONCURRENCY) {
      await new Promise<void>((resolve) => this.#waitingForSlot.push(resolve));
    } else {
      this.#activeProbes += 1;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.#waitingForSlot.shift();
      if (next) next();
      else this.#activeProbes -= 1;
    };
  }

  #forget(harnessId: string): boolean {
    const previous = this.#entries.get(harnessId);
    if (!previous) return false;
    this.#entries.delete(harnessId);
    if (isDurable(previous.inspection)) this.#scheduleFlush();
    return true;
  }

  #notify(harnessId: string): void {
    for (const listener of [...this.#listeners]) {
      try {
        listener(harnessId);
      } catch {
        // One connection's failure must not keep the change from the others.
      }
    }
  }

  async set(
    harnessId: string,
    value: unknown,
    isCurrent: () => boolean = () => true,
  ): Promise<boolean> {
    const parsed = harnessInspectionSchema.safeParse(value);
    if (!parsed.success) return false;
    await this.#ensureLoaded();
    if (!isCurrent()) return false;
    const previous = this.#entries.get(harnessId)?.inspection;
    const inspection = parsed.data;
    this.#entries.set(harnessId, {
      updatedAtMs: this.#now(),
      inspection,
      probed: true,
    });
    if (isDurable(inspection) || (previous && isDurable(previous))) this.#scheduleFlush();
    return previous !== undefined && !sameAvailability(previous, inspection);
  }

  /** Flushes any pending debounced writes to disk immediately. */
  async flush(): Promise<void> {
    if (this.#flushTimer !== undefined) {
      clearTimeout(this.#flushTimer);
      this.#flushTimer = undefined;
      this.#queueWrite();
    }
    await this.#writeChain;
  }

  #ensureLoaded(): Promise<void> {
    this.#loadPromise ??= this.#loadFromDisk();
    return this.#loadPromise;
  }

  async #loadFromDisk(): Promise<void> {
    let droppedLegacyLoadTimeout = false;
    try {
      const raw = await readFile(this.#filePath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (!isPlainRecord(parsed) || parsed.schemaVersion !== 1 || !isPlainRecord(parsed.entries)) {
        return;
      }
      for (const [harnessId, entry] of Object.entries(parsed.entries)) {
        if (!isPlainRecord(entry)) continue;
        if (typeof entry.updatedAtMs !== "number" || !Number.isFinite(entry.updatedAtMs)) {
          continue;
        }
        const parsedInspection = harnessInspectionSchema.safeParse(entry.inspection);
        if (!parsedInspection.success) continue;
        if (isLoadTimeoutInspection(parsedInspection.data)) {
          droppedLegacyLoadTimeout = true;
          continue;
        }
        if (!isDurable(parsedInspection.data)) continue;
        if (this.#invalidatedBeforeLoad.has(harnessId)) continue;
        this.#entries.set(harnessId, {
          updatedAtMs: entry.updatedAtMs,
          inspection: parsedInspection.data,
        });
      }
    } catch {
      /* Missing, unreadable, or corrupt cache falls back cleanly to live inspection. */
    } finally {
      this.#loaded = true;
      if (this.#invalidatedBeforeLoad.size > 0) {
        this.#invalidatedBeforeLoad.clear();
        this.#scheduleFlush();
      }
      if (droppedLegacyLoadTimeout) this.#scheduleFlush();
    }
  }

  #scheduleFlush(): void {
    if (this.#flushDelayMs <= 0) {
      this.#queueWrite();
      return;
    }
    if (this.#flushTimer !== undefined) {
      clearTimeout(this.#flushTimer);
    }
    this.#flushTimer = setTimeout(() => {
      this.#flushTimer = undefined;
      this.#queueWrite();
    }, this.#flushDelayMs);
    this.#flushTimer.unref?.();
  }

  #queueWrite(): void {
    this.#writeChain = this.#writeChain.then(() => this.#writeToDisk());
  }

  async #writeToDisk(): Promise<void> {
    const entries = new Map<string, CachedAvailabilityEntry>();
    for (const [harnessId, { updatedAtMs, inspection }] of this.#entries) {
      if (isDurable(inspection)) entries.set(harnessId, { updatedAtMs, inspection });
    }
    const payload: PersistedAvailabilityCacheV1 = {
      schemaVersion: 1,
      entries: Object.fromEntries(entries),
    };
    const temporary = `${this.#filePath}.${randomUUID()}.tmp`;
    try {
      await mkdir(path.dirname(this.#filePath), { recursive: true });
      await writeFile(temporary, JSON.stringify(payload), { mode: 0o600, flag: "wx" });
      await rename(temporary, this.#filePath);
    } catch {
      /* Cache I/O is best-effort and must never fail Host operations. */
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }
}
