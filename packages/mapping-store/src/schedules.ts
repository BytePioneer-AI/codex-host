import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, rm, unlink } from "node:fs/promises";
import path from "node:path";

import {
  SCHEDULE_MAX_TERMINAL_RUNS,
  scheduleIdSchema,
  scheduleRecordSchema,
  scheduleRunRecordSchema,
  type ScheduleRecord,
  type ScheduleRunRecord,
  type ScheduleRunStatus,
} from "@codexhost/shared-contracts";

export interface ListScheduleRunsOptions {
  readonly limit?: number | undefined;
}

const SKIP_STATUSES: ReadonlySet<ScheduleRunStatus> = new Set([
  "skipped_missed",
  "skipped_busy",
  "skipped_target_gone",
]);

function isActiveRun(run: ScheduleRunRecord): boolean {
  return run.status === "running" || (run.status === "queued" && run.finishedAt === undefined);
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code: unknown }).code === "ENOENT"
  );
}

async function atomicWrite(file: string, text: string): Promise<void> {
  const temp = `${file}.tmp-${randomUUID()}`;
  const handle = await open(temp, "wx", 0o600);
  try {
    try {
      await handle.writeFile(text, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

function pruneRuns(
  runs: readonly ScheduleRunRecord[],
  maxTerminal = SCHEDULE_MAX_TERMINAL_RUNS,
): ScheduleRunRecord[] {
  let terminalCount = 0;
  for (const run of runs) {
    if (!isActiveRun(run)) terminalCount += 1;
  }
  if (terminalCount <= maxTerminal) return [...runs];
  let toDrop = terminalCount - maxTerminal;
  const kept: ScheduleRunRecord[] = [];
  for (const run of runs) {
    if (toDrop > 0 && !isActiveRun(run)) {
      toDrop -= 1;
      continue;
    }
    kept.push(run);
  }
  return kept;
}

function formatRunsJsonl(runs: readonly ScheduleRunRecord[]): string {
  if (runs.length === 0) return "";
  return `${runs.map((run) => JSON.stringify(run)).join("\n")}\n`;
}

/**
 * File-backed persistence for schedules and per-schedule run logs under `<mapping-store>/schedules/`.
 * Single-writer locking is owned by `MappingStore`; per-schedule writes are additionally serialized
 * via per-ID Promise chains and written atomically via `wx/fsync/rename`.
 */
export class SchedulesStore {
  readonly #scheduleChains = new Map<string, Promise<void>>();
  readonly #maxTerminalRuns: number;

  constructor(
    private readonly directory: string,
    private readonly diagnose?: (message: string) => void,
    options?: { readonly maxTerminalRuns?: number },
  ) {
    this.#maxTerminalRuns = options?.maxTerminalRuns ?? SCHEDULE_MAX_TERMINAL_RUNS;
  }

  /** Clean leftover temporary files if the directory already exists; never creates an empty directory. */
  async initialize(): Promise<void> {
    let entries: string[];
    try {
      entries = await readdir(this.directory);
    } catch (error) {
      if (isEnoent(error)) return;
      throw error;
    }
    await Promise.all(
      entries
        .filter((name) => name.includes(".tmp-"))
        .map((name) => rm(path.join(this.directory, name), { force: true })),
    );
  }

  async listIds(): Promise<string[]> {
    let entries: string[];
    try {
      entries = await readdir(this.directory);
    } catch (error) {
      if (isEnoent(error)) return [];
      throw error;
    }
    return entries
      .filter((name) => name.endsWith(".json"))
      .map((name) => name.slice(0, -".json".length))
      .filter((id) => scheduleIdSchema.safeParse(id).success);
  }

  async list(): Promise<ScheduleRecord[]> {
    const ids = await this.listIds();
    if (ids.length === 0) return [];
    const loaded = await Promise.all(ids.map((id) => this.get(id)));
    return loaded
      .filter((record): record is ScheduleRecord => record !== null)
      .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  }

  async get(scheduleId: string): Promise<ScheduleRecord | null> {
    const parsedId = scheduleIdSchema.safeParse(scheduleId);
    if (!parsedId.success) return null;
    const file = this.#definitionPath(parsedId.data);
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (error) {
      if (isEnoent(error)) return null;
      throw error;
    }
    try {
      return structuredClone(scheduleRecordSchema.parse(JSON.parse(text)));
    } catch (error) {
      this.diagnose?.(
        `Ignored malformed schedule record ${file}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  async save(record: ScheduleRecord): Promise<ScheduleRecord> {
    const parsed = scheduleRecordSchema.parse(record);
    return this.#enqueueSchedule(parsed.id, async () => {
      await mkdir(this.directory, { recursive: true });
      const serialized = `${JSON.stringify(parsed, null, 2)}\n`;
      const canonical = JSON.parse(serialized) as ScheduleRecord;
      await atomicWrite(this.#definitionPath(canonical.id), serialized);
      return canonical;
    });
  }

  async delete(scheduleId: string): Promise<boolean> {
    const parsedId = scheduleIdSchema.safeParse(scheduleId);
    if (!parsedId.success) return false;
    return this.#enqueueSchedule(parsedId.data, async () => {
      const deleted = await unlink(this.#definitionPath(parsedId.data)).then(
        () => true,
        (error: unknown) => {
          if (isEnoent(error)) return false;
          throw error;
        },
      );
      await rm(this.#runsPath(parsedId.data), { force: true });
      return deleted;
    });
  }

  async listRuns(
    scheduleId: string,
    options: ListScheduleRunsOptions = {},
  ): Promise<ScheduleRunRecord[]> {
    const parsedId = scheduleIdSchema.safeParse(scheduleId);
    if (!parsedId.success) return [];
    const runs = await this.#readRunsChronological(parsedId.data);
    const newestFirst = runs.reverse();
    if (options.limit !== undefined) {
      const limit = Math.max(0, Math.floor(options.limit));
      return newestFirst.slice(0, limit).map((run) => structuredClone(run));
    }
    return newestFirst.map((run) => structuredClone(run));
  }

  async appendRun(run: ScheduleRunRecord): Promise<ScheduleRunRecord> {
    const parsed = scheduleRunRecordSchema.parse(run);
    return this.#enqueueSchedule(parsed.scheduleId, async () => {
      await mkdir(this.directory, { recursive: true });
      const file = this.#runsPath(parsed.scheduleId);
      const existing = await this.#readRunsChronological(parsed.scheduleId);
      const canonical = JSON.parse(JSON.stringify(parsed)) as ScheduleRunRecord;
      const next = [...existing, canonical];
      const pruned = pruneRuns(next, this.#maxTerminalRuns);
      if (pruned.length < next.length) {
        await atomicWrite(file, formatRunsJsonl(pruned));
      } else {
        const line = `${JSON.stringify(canonical)}\n`;
        const handle = await open(file, "a", 0o600);
        try {
          await handle.writeFile(line, "utf8");
          await handle.sync();
        } finally {
          await handle.close();
        }
      }
      return structuredClone(canonical);
    });
  }

  async updateRun(run: ScheduleRunRecord): Promise<ScheduleRunRecord> {
    const parsed = scheduleRunRecordSchema.parse(run);
    return this.#enqueueSchedule(parsed.scheduleId, async () => {
      await mkdir(this.directory, { recursive: true });
      const file = this.#runsPath(parsed.scheduleId);
      const existing = await this.#readRunsChronological(parsed.scheduleId);
      const canonical = JSON.parse(JSON.stringify(parsed)) as ScheduleRunRecord;
      const index = existing.findIndex((entry) => entry.runId === canonical.runId);
      if (index >= 0) {
        existing[index] = canonical;
      } else {
        existing.push(canonical);
      }
      const pruned = pruneRuns(existing, this.#maxTerminalRuns);
      await atomicWrite(file, formatRunsJsonl(pruned));
      return structuredClone(canonical);
    });
  }

  /**
   * Append a `skipped_*` run, or coalesce it in place into the immediately preceding run when both
   * share the same `skipped_*` status and identical reason (`error` and `summary`).
   * Pass `replaceRunId` to drop an earlier placeholder (e.g. `queued`) before coalescing.
   */
  async appendOrCoalesceSkipRun(
    run: ScheduleRunRecord,
    options?: { readonly replaceRunId?: string | undefined },
  ): Promise<ScheduleRunRecord> {
    const parsed = scheduleRunRecordSchema.parse(run);
    if (!SKIP_STATUSES.has(parsed.status)) {
      return this.appendRun(parsed);
    }
    return this.#enqueueSchedule(parsed.scheduleId, async () => {
      await mkdir(this.directory, { recursive: true });
      const file = this.#runsPath(parsed.scheduleId);
      let existing = await this.#readRunsChronological(parsed.scheduleId);
      const removedPlaceholder = options?.replaceRunId !== undefined;
      if (options?.replaceRunId !== undefined) {
        existing = existing.filter((entry) => entry.runId !== options.replaceRunId);
      }
      const last = existing.at(-1);
      if (
        last &&
        last.status === parsed.status &&
        (last.error ?? "") === (parsed.error ?? "") &&
        (last.summary ?? "") === (parsed.summary ?? "")
      ) {
        const merged: ScheduleRunRecord = scheduleRunRecordSchema.parse({
          ...last,
          runNumber: parsed.runNumber,
          scheduledFor: parsed.scheduledFor,
          finishedAt: parsed.finishedAt ?? parsed.startedAt,
          occurrenceCount: (last.occurrenceCount ?? 1) + (parsed.occurrenceCount ?? 1),
          ...(parsed.deliveryRef !== undefined ? { deliveryRef: parsed.deliveryRef } : {}),
        });
        existing[existing.length - 1] = merged;
        const pruned = pruneRuns(existing, this.#maxTerminalRuns);
        await atomicWrite(file, formatRunsJsonl(pruned));
        return structuredClone(merged);
      }
      const canonical = JSON.parse(
        JSON.stringify({
          ...parsed,
          occurrenceCount: parsed.occurrenceCount ?? 1,
        }),
      ) as ScheduleRunRecord;
      const next = [...existing, canonical];
      const pruned = pruneRuns(next, this.#maxTerminalRuns);
      if (removedPlaceholder || pruned.length < next.length) {
        await atomicWrite(file, formatRunsJsonl(pruned));
      } else {
        const line = `${JSON.stringify(canonical)}\n`;
        const handle = await open(file, "a", 0o600);
        try {
          await handle.writeFile(line, "utf8");
          await handle.sync();
        } finally {
          await handle.close();
        }
      }
      return structuredClone(canonical);
    });
  }

  /** Transition all leftover active (`running` or unstarted `queued`) runs to `interrupted` on Host startup. */
  async markRunningInterrupted(
    finishedAtMs: number,
    reason = "Interrupted by Host restart",
  ): Promise<ScheduleRunRecord[]> {
    const ids = await this.listIds();
    if (ids.length === 0) return [];
    const interrupted: ScheduleRunRecord[] = [];
    for (const scheduleId of ids) {
      await this.#enqueueSchedule(scheduleId, async () => {
        const existing = await this.#readRunsChronological(scheduleId);
        let changed = false;
        const next = existing.map((run) => {
          if (!isActiveRun(run)) return run;
          changed = true;
          const updated: ScheduleRunRecord = {
            ...run,
            status: "interrupted",
            finishedAt: finishedAtMs,
            error: run.error ?? reason,
          };
          interrupted.push(structuredClone(updated));
          return updated;
        });
        if (!changed) return;
        const pruned = pruneRuns(next, this.#maxTerminalRuns);
        await atomicWrite(this.#runsPath(scheduleId), formatRunsJsonl(pruned));
      });
    }
    return interrupted;
  }

  /** Wait for all queued per-schedule persistence chains to settle before releasing the store lock. */
  async flush(): Promise<void> {
    while (this.#scheduleChains.size > 0) {
      await Promise.all([...this.#scheduleChains.values()]);
    }
  }

  async #readRunsChronological(scheduleId: string): Promise<ScheduleRunRecord[]> {
    const file = this.#runsPath(scheduleId);
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (error) {
      if (isEnoent(error)) return [];
      throw error;
    }
    const runs: ScheduleRunRecord[] = [];
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]?.trim();
      if (!line) continue;
      try {
        const parsed = scheduleRunRecordSchema.safeParse(JSON.parse(line));
        if (parsed.success) {
          runs.push(parsed.data);
        } else {
          this.diagnose?.(`Ignored invalid schedule run at ${file}:${i + 1}`);
        }
      } catch (error) {
        this.diagnose?.(
          `Ignored malformed schedule run JSON at ${file}:${i + 1}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return runs;
  }

  #definitionPath(scheduleId: string): string {
    return path.join(this.directory, `${scheduleId}.json`);
  }

  #runsPath(scheduleId: string): string {
    return path.join(this.directory, `${scheduleId}.runs.jsonl`);
  }

  #enqueueSchedule<T>(scheduleId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.#scheduleChains.get(scheduleId) ?? Promise.resolve();
    const next = previous.then(operation);
    const settled = next.then(
      () => {
        if (this.#scheduleChains.get(scheduleId) === settled) {
          this.#scheduleChains.delete(scheduleId);
        }
      },
      () => {
        if (this.#scheduleChains.get(scheduleId) === settled) {
          this.#scheduleChains.delete(scheduleId);
        }
      },
    );
    this.#scheduleChains.set(scheduleId, settled);
    return next;
  }
}
