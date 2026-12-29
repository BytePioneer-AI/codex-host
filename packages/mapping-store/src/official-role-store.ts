import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { threadRoleSnapshotSchema, type ThreadRoleSnapshot } from "@codexhost/shared-contracts";
import { z } from "zod";

import { createLockFile } from "./lock-file.js";
import { injectedTurnPrefixSchema, type InjectedTurnPrefix } from "./records.js";
import { readStartupBatches } from "./startup-reads.js";

const officialInjectedTurnPrefixesFileSchema = z.object({
  formatVersion: z.literal(1),
  threadId: z.string().min(1),
  prefixes: z.array(injectedTurnPrefixSchema),
});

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

/**
 * File-backed persistence for official Codex Role sidecars under `<mapping-store>/`:
 * - `official-role-snapshots/<encodedThreadId>.json`
 * - `pending-official-role-instructions/<encodedThreadId>.txt`
 * - `official-injected-turn-prefixes/<encodedThreadId>.json` (fixed-size hash/offset metadata only)
 */
export class OfficialRoleStore {
  readonly #snapshotsDir: string;
  readonly #pendingDir: string;
  readonly #prefixesDir: string;
  readonly #snapshots = new Map<string, ThreadRoleSnapshot>();
  readonly #pending = new Map<string, string>();
  readonly #prefixesByThread = new Map<string, Map<string, InjectedTurnPrefix>>();
  readonly #prefixesByTurnId = new Map<string, { threadId: string; prefix: InjectedTurnPrefix }>();
  readonly #prefixChains = new Map<string, Promise<void>>();

  constructor(
    directory: string,
    private readonly freeze: <T>(value: T) => T,
    private readonly diagnose?: (message: string) => void,
  ) {
    this.#snapshotsDir = path.join(directory, "official-role-snapshots");
    this.#pendingDir = path.join(directory, "pending-official-role-instructions");
    this.#prefixesDir = path.join(directory, "official-injected-turn-prefixes");
  }

  #snapshotPath(threadId: string): string {
    return path.join(this.#snapshotsDir, `${encodeURIComponent(threadId)}.json`);
  }

  #prefixPath(threadId: string): string {
    return path.join(this.#prefixesDir, `${encodeURIComponent(threadId)}.json`);
  }

  async initialize(): Promise<void> {
    this.clear();
    await this.#loadSnapshots();
    await this.#loadPending();
    await this.#loadPrefixes();
  }

  clear(): void {
    this.#snapshots.clear();
    this.#pending.clear();
    this.#prefixesByThread.clear();
    this.#prefixesByTurnId.clear();
  }

  async #loadPending(): Promise<void> {
    const entries = await readdir(this.#pendingDir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [] as string[];
      throw error;
    });
    const reads = readStartupBatches(
      entries.filter((entry) => entry.endsWith(".txt")),
      async (entry) => ({
        entry,
        instructions: await readFile(path.join(this.#pendingDir, entry), "utf8"),
      }),
    );
    for await (const { entry, instructions } of reads) this.#pending.set(entry, instructions);
  }

  getPendingInstructions(threadId: string): string | undefined {
    return this.#pending.get(`${encodeURIComponent(threadId)}.txt`);
  }

  async savePendingInstructions(threadId: string, text: string): Promise<void> {
    const entry = `${encodeURIComponent(threadId)}.txt`;
    await mkdir(this.#pendingDir, { recursive: true });
    await createLockFile(path.join(this.#pendingDir, entry), text);
    this.#pending.set(entry, text);
  }

  async removePendingInstructions(threadId: string): Promise<void> {
    const entry = `${encodeURIComponent(threadId)}.txt`;
    if (!this.#pending.has(entry)) return;
    await rm(path.join(this.#pendingDir, entry), { force: true });
    this.#pending.delete(entry);
  }

  async #loadSnapshots(): Promise<void> {
    const entries = await readdir(this.#snapshotsDir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [] as string[];
      throw error;
    });
    const reads = readStartupBatches(
      entries.filter((entry) => entry.endsWith(".json")),
      async (entry) => {
        let threadId: string;
        try {
          threadId = decodeURIComponent(entry.slice(0, -".json".length));
        } catch {
          return null;
        }
        const file = path.join(this.#snapshotsDir, entry);
        const text = await readFile(file, "utf8").catch(() => null);
        if (text === null) return null;
        try {
          return {
            threadId,
            snapshot: this.freeze(threadRoleSnapshotSchema.parse(JSON.parse(text))),
          };
        } catch (error) {
          this.diagnose?.(`${file}: ${String(error)}`);
          return null;
        }
      },
    );
    for await (const entry of reads) {
      if (entry) this.#snapshots.set(entry.threadId, entry.snapshot);
    }
  }

  getSnapshot(threadId: string): ThreadRoleSnapshot | null {
    const snapshot = this.#snapshots.get(threadId);
    return snapshot ? { ...snapshot } : null;
  }

  async saveSnapshot(threadId: string, snapshot: ThreadRoleSnapshot): Promise<void> {
    const parsed = this.freeze(threadRoleSnapshotSchema.parse(snapshot));
    const file = this.#snapshotPath(threadId);
    await mkdir(this.#snapshotsDir, { recursive: true });
    // Publish exclusively, with no replace path for an existing snapshot.
    await createLockFile(file, `${JSON.stringify(parsed)}\n`);
    this.#snapshots.set(threadId, parsed);
  }

  async removeSnapshot(threadId: string): Promise<void> {
    await this.removePendingInstructions(threadId);
    await this.removeInjectedTurnPrefixes(threadId);
    this.#snapshots.delete(threadId);
    await rm(this.#snapshotPath(threadId), { force: true });
  }

  listSnapshots(): Map<string, ThreadRoleSnapshot> {
    const snapshots = new Map<string, ThreadRoleSnapshot>();
    for (const [threadId, snapshot] of this.#snapshots) {
      snapshots.set(threadId, { ...snapshot });
    }
    return snapshots;
  }

  async #loadPrefixes(): Promise<void> {
    const entries = await readdir(this.#prefixesDir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [] as string[];
      throw error;
    });
    const reads = readStartupBatches(
      entries.filter((entry) => entry.endsWith(".json")),
      async (entry) => {
        const file = path.join(this.#prefixesDir, entry);
        const text = await readFile(file, "utf8").catch(() => null);
        if (text === null) return null;
        try {
          return officialInjectedTurnPrefixesFileSchema.parse(JSON.parse(text));
        } catch (error) {
          this.diagnose?.(`${file}: ${String(error)}`);
          return null;
        }
      },
    );
    for await (const parsed of reads) {
      if (!parsed || parsed.prefixes.length === 0) continue;
      const byTurn = new Map<string, InjectedTurnPrefix>();
      for (const prefix of parsed.prefixes) {
        const frozen = Object.freeze({ ...prefix });
        byTurn.set(frozen.hostTurnId, frozen);
        this.#prefixesByTurnId.set(frozen.hostTurnId, {
          threadId: parsed.threadId,
          prefix: frozen,
        });
      }
      this.#prefixesByThread.set(parsed.threadId, byTurn);
    }
  }

  hasInjectedTurnPrefixes(threadId?: string): boolean {
    if (threadId === undefined) return this.#prefixesByThread.size > 0;
    const byTurn = this.#prefixesByThread.get(threadId);
    return byTurn !== undefined && byTurn.size > 0;
  }

  getInjectedTurnPrefix(threadId: string, turnId: string): InjectedTurnPrefix | undefined {
    const prefix = this.#prefixesByThread.get(threadId)?.get(turnId);
    return prefix ? { ...prefix } : undefined;
  }

  getInjectedTurnPrefixByTurnId(
    turnId: string,
  ): { threadId: string; prefix: InjectedTurnPrefix } | undefined {
    const entry = this.#prefixesByTurnId.get(turnId);
    return entry ? { threadId: entry.threadId, prefix: { ...entry.prefix } } : undefined;
  }

  #enqueuePrefixWrite(threadId: string, task: () => Promise<void>): Promise<void> {
    const previous = this.#prefixChains.get(threadId) ?? Promise.resolve();
    const run = previous.then(task, task);
    const tail = run.catch(() => undefined);
    this.#prefixChains.set(threadId, tail);
    void tail.finally(() => {
      if (this.#prefixChains.get(threadId) === tail) this.#prefixChains.delete(threadId);
    });
    return run;
  }

  async recordInjectedTurnPrefix(threadId: string, prefix: InjectedTurnPrefix): Promise<void> {
    const parsed = Object.freeze({ ...injectedTurnPrefixSchema.parse(prefix) });
    let byTurn = this.#prefixesByThread.get(threadId);
    if (!byTurn) {
      byTurn = new Map();
      this.#prefixesByThread.set(threadId, byTurn);
    }
    byTurn.set(parsed.hostTurnId, parsed);
    this.#prefixesByTurnId.set(parsed.hostTurnId, { threadId, prefix: parsed });
    await this.#enqueuePrefixWrite(threadId, async () => {
      const current = this.#prefixesByThread.get(threadId);
      if (!current || current.size === 0) return;
      await mkdir(this.#prefixesDir, { recursive: true });
      const payload = {
        formatVersion: 1 as const,
        threadId,
        prefixes: [...current.values()],
      };
      await atomicWrite(this.#prefixPath(threadId), `${JSON.stringify(payload)}\n`);
    });
  }

  async removeInjectedTurnPrefixes(threadId: string): Promise<void> {
    const existing = this.#prefixesByThread.get(threadId);
    if (existing) {
      for (const turnId of existing.keys()) this.#prefixesByTurnId.delete(turnId);
      this.#prefixesByThread.delete(threadId);
    }
    await this.#enqueuePrefixWrite(threadId, async () => {
      if (this.#prefixesByThread.has(threadId)) return;
      await rm(this.#prefixPath(threadId), { force: true });
    });
  }
}
