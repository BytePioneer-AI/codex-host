import { randomBytes } from "node:crypto";
import { renameSync } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import lockfile from "proper-lockfile";
import { z } from "zod";
import {
  THREAD_WATCH_ALL_SETTLE_REASONS,
  threadWatchAllMemberSchema,
} from "@codexhost/shared-contracts";
import { codexhostDataDirectory } from "./external-clients.js";

const recordSchema = z
  .object({
    watchSetId: z.string().regex(/^[a-zA-Z0-9-]{1,64}$/u),
    requestId: z.string().min(1).optional(),
    notifyThreadId: z.string().min(1),
    revision: z.number().int().positive(),
    members: z
      .array(
        threadWatchAllMemberSchema.safeExtend({
          requestedTurnId: z.string().min(1).optional(),
        }),
      )
      .min(1)
      .max(64),
    deadline: z.number().finite(),
    deliveryDeadline: z.number().finite().optional(),
    deliveryState: z.enum([
      "watching",
      "pendingDelivery",
      "inFlight",
      "deliveryUnknown",
      "undeliverable",
      "delivered",
      "settled",
      "revoked",
    ]),
    reason: z.enum(THREAD_WATCH_ALL_SETTLE_REASONS).optional(),
    deliveryError: z.string().optional(),
  })
  .refine((record) => {
    if (record.deliveryState === "watching") return !record.reason;
    if (record.deliveryState === "revoked") return true;
    return record.reason !== undefined && record.deliveryDeadline !== undefined;
  }, "Invalid settlement or delivery deadline");
export type PersistedWatchSet = z.infer<typeof recordSchema>;
export interface DelegationWatchSetStore {
  adopt(): Promise<PersistedWatchSet[]>;
  /** Initial registration checks its deadline immediately before atomic publication. */
  save(record: PersistedWatchSet, beforePublish?: () => void): Promise<void>;
  remove(id: string): Promise<void>;
}
const fileSchema = z.object({
  formatVersion: z.literal(1),
  owner: z.object({ pid: z.number().int().positive(), boot: z.number().finite() }),
  watchSet: recordSchema,
});
type WatchSetFile = z.infer<typeof fileSchema>;
type Owner = WatchSetFile["owner"];
const CLAIM_MARKER = ".claim-";
const RECORD_SUFFIX = ".json";
const BOOT_TOLERANCE_SECONDS = 5;
function parseWatchSetFile(text: string): WatchSetFile {
  return fileSchema.parse(JSON.parse(text));
}
export function defaultDelegationWatchSetDirectory(environment: NodeJS.ProcessEnv): string {
  return path.join(codexhostDataDirectory(environment), "delegation-watch-sets");
}
function currentOwner(): Owner {
  return { pid: process.pid, boot: Math.round(Date.now() / 1_000 - os.uptime()) };
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to another user.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function ownerAlive(owner: Owner, self: Owner): boolean {
  if (Math.abs(owner.boot - self.boot) > BOOT_TOLERANCE_SECONDS) return false;
  return owner.pid === self.pid || processAlive(owner.pid);
}

/**
 * One file per watch, owned by the Runtime process that wrote it. Several
 * Runtimes may share the data directory; each writes only its own records, and
 * a starting Runtime checks ownership and publishes its claim under a per-record lock.
 */
export class FileDelegationWatchSetStore implements DelegationWatchSetStore {
  readonly #directory: string;
  readonly #diagnose: (error: unknown) => void;
  readonly #owner = currentOwner();

  constructor(directory: string, diagnose: (error: unknown) => void = () => undefined) {
    this.#directory = directory;
    this.#diagnose = diagnose;
  }

  async adopt(): Promise<PersistedWatchSet[]> {
    let names: string[];
    try {
      names = await readdir(this.#directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const adopted: PersistedWatchSet[] = [];
    for (const name of names) {
      if (name.endsWith(".tmp") || name.endsWith(".invalid")) continue;
      const claimAt = name.indexOf(CLAIM_MARKER);
      const isRecord = claimAt < 0 && name.endsWith(RECORD_SUFFIX);
      // A claim left by an adopter that exited before finishing is adopted again.
      const claimer =
        claimAt >= 0 ? Number(name.slice(claimAt + CLAIM_MARKER.length).split(".")[0]) : NaN;
      if (!isRecord && !(Number.isSafeInteger(claimer) && !processAlive(claimer))) continue;
      const watch = await this.#adoptFile(name).catch((error: unknown) => {
        this.#diagnose(error);
        return undefined;
      });
      if (watch) adopted.push(watch);
    }
    return adopted;
  }

  async save(watch: PersistedWatchSet, beforePublish?: () => void): Promise<void> {
    await mkdir(this.#directory, { recursive: true, mode: 0o700 });
    await this.#writeOwned(this.#recordPath(watch.watchSetId), watch, beforePublish);
  }

  async #writeOwned(target: string, watchSet: PersistedWatchSet, beforePublish?: () => void) {
    const file: WatchSetFile = { formatVersion: 1, owner: this.#owner, watchSet };
    const temporary = `${target}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify(file)}\n`, { mode: 0o600, flag: "wx" });
      if (beforePublish) {
        // Publish in the same event-loop turn as the deadline check.
        beforePublish();
        renameSync(temporary, target);
      } else await rename(temporary, target);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  }

  async remove(id: string): Promise<void> {
    const canonical = this.#recordPath(id);
    try {
      const release = await this.#lock(canonical);
      try {
        await rm(canonical, { force: true });
      } finally {
        await release();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  async #adoptFile(name: string): Promise<PersistedWatchSet | undefined> {
    const source = path.join(this.#directory, name);
    const canonical = path.join(this.#directory, name.split(CLAIM_MARKER)[0]!);
    const release = await this.#lock(canonical);
    try {
      const text = await readFile(source, "utf8");
      let parsed: WatchSetFile;
      try {
        parsed = parseWatchSetFile(text);
        if (this.#recordPath(parsed.watchSet.watchSetId) !== canonical)
          throw new Error("Watch set identifier does not match record name");
      } catch (error) {
        await rename(source, source + "." + Date.now() + ".invalid");
        throw error;
      }
      if (source === canonical && ownerAlive(parsed.owner, this.#owner)) return;
      if (source !== canonical) {
        // Legacy orphan claims must never overwrite a newer canonical record.
        try {
          await readFile(canonical);
          await rm(source);
          return;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        await rename(source, canonical);
      }
      await this.#writeOwned(canonical, parsed.watchSet);
      return parsed.watchSet;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    } finally {
      await release();
    }
  }

  #lock(canonical: string) {
    return lockfile.lock(canonical, {
      realpath: false,
      lockfilePath: canonical + ".lock",
      retries: { retries: 30, minTimeout: 50, maxTimeout: 500 },
    });
  }

  #recordPath(id: string): string {
    return path.join(this.#directory, `${id}${RECORD_SUFFIX}`);
  }
}
