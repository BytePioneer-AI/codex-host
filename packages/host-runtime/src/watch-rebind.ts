import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type * as NodeSqlite from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import {
  threadHandoffReboundWatchSchema,
  threadHandoffInFlightWatchSchema,
  threadHandoffWatchRebindFailureSchema,
} from "@codexhost/shared-contracts";
import { z } from "zod";

const itemSchema = threadHandoffReboundWatchSchema
  .omit({ status: true })
  .extend({ inFlight: z.boolean().optional(), outcome: z.string().max(128).optional() });
export type WatchRebindItem = z.infer<typeof itemSchema>;
type ItemStatus = "rebound" | "alreadyRebound" | "inFlight";
export interface WatchRebindParticipant {
  readonly providerId: string;
  snapshotForSource(sourceThreadId: string): WatchRebindItem[];
  applyItem(
    item: WatchRebindItem,
    sourceThreadId: string,
    targetThreadId: string,
    handoffId: string,
  ): Promise<ItemStatus>;
  /** Take over snapshot records whose owner exited during the initial startup scan. */
  adoptForReplay?(
    items: readonly WatchRebindItem[],
    intent?: Pick<WatchRebindIntent, "sourceThreadId" | "targetThreadId">,
  ): Promise<void>;
  releaseSource?(sourceThreadId: string): void;
}

const intentSchema = z.object({
  formatVersion: z.literal(1),
  handoffId: z.uuid(),
  sourceThreadId: z.string().min(1),
  targetThreadId: z.string().min(1).optional(),
  phase: z.enum(["preparing", "target_created", "applying", "completed", "aborted"]),
  items: z.array(itemSchema),
  results: z.object({
    reboundWatches: z.array(threadHandoffReboundWatchSchema),
    inFlightWatches: z.array(threadHandoffInFlightWatchSchema),
    watchRebindFailures: z.array(threadHandoffWatchRebindFailureSchema),
  }),
});

export type WatchRebindIntent = z.infer<typeof intentSchema>;

/** A subscription that was consumed or no longer matches the snapshot cannot be rebound. */
export class WatchRebindConflict extends Error {}

const RETRYABLE_FAILURE = "WATCH_REBIND_RETRYABLE";
const RETRY_DELAY_MS = 5_000;

interface PendingApplication {
  intent: WatchRebindIntent;
  release: () => void;
  attempt?: Promise<WatchRebindIntent["results"]>;
  timer?: ReturnType<typeof setTimeout>;
}

function subscriptionKey(item: {
  provider?: string | undefined;
  kind?: string | undefined;
  id?: string | undefined;
}) {
  return JSON.stringify([item.provider, item.kind, item.id]);
}

function unfinished(intent: WatchRebindIntent) {
  return intent.phase !== "completed" && intent.phase !== "aborted";
}

class WatchRebindBusy extends Error {
  constructor() {
    super("Watch handoff busy: another handoff owns this source Thread");
  }
}

/** An OS-backed write lock releases immediately if its Host exits, even during target creation. */
function tryFileLock(file: string): (() => void) | undefined {
  const sqlite = process.getBuiltinModule("node:sqlite") as typeof NodeSqlite;
  const db = new sqlite.DatabaseSync(file);
  try {
    db.exec("BEGIN IMMEDIATE");
    return () => db.close();
  } catch (error) {
    db.close();
    if ((error as { errcode?: number }).errcode === 5) return undefined;
    throw error;
  }
}

export class WatchRebindCoordinator {
  readonly #directory: string | undefined;
  readonly #participants = new Map<string, WatchRebindParticipant>();
  readonly #pending = new Map<string, PendingApplication>();
  #closed = false;
  readonly #claims = new Set<string>();
  readonly #memory = new Map<string, WatchRebindIntent>();

  constructor(watchesDir?: string) {
    this.#directory = watchesDir && path.join(watchesDir, "handoff-intents");
  }

  register(participant: WatchRebindParticipant) {
    if (this.#participants.has(participant.providerId))
      throw new Error("Duplicate watch rebind provider: " + participant.providerId);
    this.#participants.set(participant.providerId, participant);
  }

  async restoreUnderLock(restore: () => Promise<void>) {
    if (!this.#directory) return restore();
    await mkdir(this.#directory, { recursive: true, mode: 0o700 });
    const file = path.join(this.#directory, "adoption.lock");
    let release;
    while (!(release = tryFileLock(file))) await delay(50);
    try {
      await restore();
    } finally {
      release();
    }
  }

  #checkOpen() {
    if (this.#closed) throw new Error("Host Runtime is closing");
  }

  async #claim(source: string) {
    this.#checkOpen();
    if (this.#claims.has(source)) throw new WatchRebindBusy();
    this.#claims.add(source);
    let unlock: (() => void) | undefined;
    try {
      if (this.#directory) {
        await mkdir(this.#directory, { recursive: true, mode: 0o700 });
        const key = createHash("sha256").update(source).digest("hex");
        unlock = tryFileLock(path.join(this.#directory, key + ".lock"));
        if (!unlock) throw new WatchRebindBusy();
      }
    } catch (error) {
      this.#claims.delete(source);
      throw error;
    }
    return () => {
      this.#claims.delete(source);
      unlock?.();
    };
  }

  async #save(intent: WatchRebindIntent) {
    if (!this.#directory) {
      this.#memory.set(intent.handoffId, structuredClone(intent));
      return;
    }
    const file = path.join(this.#directory, intent.handoffId + ".json");
    const temp = file + "." + randomUUID() + ".tmp";
    try {
      await writeFile(temp, JSON.stringify(intent), { flag: "wx", mode: 0o600 });
      if (intent.phase === "completed") this.#checkOpen();
      await rename(temp, file);
    } finally {
      await rm(temp, { force: true });
    }
  }

  async read(handoffId: string): Promise<WatchRebindIntent | undefined> {
    if (!z.uuid().safeParse(handoffId).success) throw new Error("Invalid watch handoff ID");
    if (!this.#directory) return structuredClone(this.#memory.get(handoffId));
    try {
      const data = intentSchema.parse(
        JSON.parse(await readFile(path.join(this.#directory, handoffId + ".json"), "utf8")),
      );
      if (data.handoffId !== handoffId)
        throw new Error("Invalid watch handoff intent: " + handoffId);
      return data;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  async *#openIntents() {
    if (!this.#directory) {
      for (const intent of this.#memory.values())
        if (unfinished(intent)) yield structuredClone(intent);
      return;
    }
    const files = await readdir(this.#directory);
    for (const file of files) {
      if (!file.endsWith(".json")) continue;
      const intent = await this.read(file.slice(0, -5));
      if (intent && unfinished(intent)) yield intent;
    }
  }

  async recover() {
    for await (const entry of this.#openIntents()) {
      let release;
      try {
        release = await this.#claim(entry.sourceThreadId);
      } catch (error) {
        if (error instanceof WatchRebindBusy) continue;
        throw error;
      }
      let applying = false;
      try {
        const intent = await this.read(entry.handoffId);
        if (!intent || !unfinished(intent)) continue;
        for (const participant of this.#participants.values()) {
          await participant.adoptForReplay?.(
            intent.items.filter((item) => item.provider === participant.providerId),
            intent,
          );
        }
        if (intent.phase === "preparing") {
          intent.phase = "aborted";
          await this.#save(intent);
        } else {
          applying = true;
          await this.#startApplication(intent, release);
        }
      } finally {
        if (!applying) release();
      }
    }
  }

  async begin(
    sourceThreadId: string,
    checkOwnership?: (items: readonly WatchRebindItem[]) => Promise<void>,
  ) {
    const release = await this.#claim(sourceThreadId);
    try {
      for await (const prior of this.#openIntents()) {
        if (prior.sourceThreadId === sourceThreadId) throw new WatchRebindBusy();
      }
      const items = [...this.#participants.values()].flatMap((participant) =>
        participant.snapshotForSource(sourceThreadId).map((raw) => {
          const item = itemSchema.parse(raw);
          if (item.provider !== participant.providerId)
            throw new Error("Watch snapshot provider mismatch");
          return item;
        }),
      );
      if (new Set(items.map(subscriptionKey)).size !== items.length)
        throw new Error("Duplicate subscription in watch handoff snapshot");
      await checkOwnership?.(items);
      const intent: WatchRebindIntent = {
        formatVersion: 1,
        handoffId: randomUUID(),
        sourceThreadId,
        phase: "preparing",
        items,
        results: { reboundWatches: [], inFlightWatches: [], watchRebindFailures: [] },
      };
      await this.#save(intent);
      let closed = false;
      let applying = false;
      return {
        handoffId: intent.handoffId,
        items: structuredClone(items),
        targetCreated: async (targetThreadId: string) => {
          if (
            closed ||
            intent.phase !== "preparing" ||
            !targetThreadId ||
            targetThreadId === sourceThreadId
          )
            throw new Error("Invalid watch handoff target");
          const next = { ...intent, targetThreadId, phase: "target_created" as const };
          await this.#save(next);
          Object.assign(intent, next);
        },
        apply: async () => {
          if (closed || intent.phase !== "target_created")
            throw new Error("Watch handoff target has not been confirmed");
          applying = true;
          return this.#startApplication(intent, release);
        },
        close: async () => {
          if (closed) return;
          closed = true;
          try {
            if (intent.phase === "preparing") {
              intent.phase = "aborted";
              await this.#save(intent);
            }
          } finally {
            if (!applying) this.#releaseSource(sourceThreadId, release);
          }
        },
      };
    } catch (error) {
      this.#releaseSource(sourceThreadId, release);
      throw error;
    }
  }

  #releaseSource(sourceThreadId: string, release: () => void) {
    try {
      for (const participant of this.#participants.values())
        participant.releaseSource?.(sourceThreadId);
    } finally {
      release();
    }
  }

  #startApplication(intent: WatchRebindIntent, release: () => void) {
    this.#pending.set(intent.handoffId, { intent, release });
    return this.resume(intent.handoffId);
  }

  /** Retry this Runtime's confirmed target. Concurrent retries share one application. */
  async resume(handoffId: string): Promise<WatchRebindIntent["results"]> {
    const pending = this.#pending.get(handoffId);
    if (!pending) {
      const intent = await this.read(handoffId);
      if (intent?.phase === "completed") return intent.results;
      throw new Error("No pending watch handoff owned by this Runtime: " + handoffId);
    }
    if (pending.attempt) return pending.attempt;
    clearTimeout(pending.timer);
    pending.attempt = this.#apply(pending.intent)
      .catch((error: unknown) => {
        const progress = structuredClone(pending.intent.results);
        progress.watchRebindFailures.push({
          code: this.#closed ? "WATCH_REBIND_INTERRUPTED" : "INTENT_WRITE_FAILED",
          message: this.#closed
            ? "Host Runtime is closing; the watch handoff will resume on startup"
            : `Could not checkpoint watch handoff ${handoffId}: ${String(error)}`,
        });
        return progress;
      })
      .finally(() => {
        delete pending.attempt;
        if (pending.intent.phase === "completed" || this.#closed) {
          this.#finish(pending);
        } else {
          pending.timer = setTimeout(() => void this.resume(handoffId), RETRY_DELAY_MS);
          pending.timer.unref();
        }
      });
    return pending.attempt;
  }

  #finish(pending: PendingApplication) {
    clearTimeout(pending.timer);
    this.#pending.delete(pending.intent.handoffId);
    if (this.#closed) pending.release();
    else this.#releaseSource(pending.intent.sourceThreadId, pending.release);
  }

  close() {
    this.#closed = true;
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      if (!pending.attempt) this.#finish(pending);
    }
  }

  async #apply(intent: WatchRebindIntent) {
    this.#checkOpen();
    const { targetThreadId, sourceThreadId, handoffId, results } = intent;
    if (!targetThreadId || targetThreadId === sourceThreadId)
      throw new Error("Missing or invalid watch handoff target");
    intent.phase = "applying";
    await this.#save(intent);
    results.watchRebindFailures = results.watchRebindFailures.filter(
      (failure) => failure.code !== RETRYABLE_FAILURE,
    );
    const done = new Set(
      [...results.reboundWatches, ...results.inFlightWatches, ...results.watchRebindFailures].map(
        subscriptionKey,
      ),
    );
    for (const item of intent.items) {
      this.#checkOpen();
      if (done.has(subscriptionKey(item))) continue;
      const { id, provider, kind, threadId, hostId } = item;
      const identity = { id, provider, kind, threadId, ...(hostId ? { hostId } : {}) };
      try {
        const participant = this.#participants.get(provider);
        if (!participant)
          throw new WatchRebindConflict("Unknown watch rebind provider: " + provider);
        const status = await participant.applyItem(item, sourceThreadId, targetThreadId, handoffId);
        this.#checkOpen();
        if (status === "inFlight") {
          results.inFlightWatches.push({
            ...identity,
            reason: "Delivery to the source Thread was already in progress",
          });
        } else {
          results.reboundWatches.push({ ...identity, previousState: item.previousState, status });
        }
      } catch (error) {
        this.#checkOpen();
        results.watchRebindFailures.push({
          ...identity,
          ...(error instanceof WatchRebindConflict ? {} : { code: RETRYABLE_FAILURE }),
          message:
            (error instanceof Error ? error.message : String(error)).trim() ||
            "Watch rebind failed",
        });
      }
      await this.#save(intent);
    }
    this.#checkOpen();
    if (!results.watchRebindFailures.some((failure) => failure.code === RETRYABLE_FAILURE)) {
      await this.#save({ ...intent, phase: "completed" });
      intent.phase = "completed";
    }
    return structuredClone(results);
  }
}
