import { randomBytes } from "node:crypto";
import { link, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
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
  save(record: PersistedWatchSet): Promise<void>;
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
 * a starting Runtime adopts records whose owner has exited. Adoption claims a
 * record with an atomic rename, so only one Runtime takes it over.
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

  async save(watch: PersistedWatchSet): Promise<void> {
    await mkdir(this.#directory, { recursive: true, mode: 0o700 });
    await this.#writeOwned(this.#recordPath(watch.watchSetId), watch);
  }

  async #writeOwned(target: string, watchSet: PersistedWatchSet) {
    const file: WatchSetFile = { formatVersion: 1, owner: this.#owner, watchSet };
    const temporary = `${target}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify(file)}\n`, { mode: 0o600, flag: "wx" });
      await rename(temporary, target);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  async remove(id: string): Promise<void> {
    await rm(this.#recordPath(id), { force: true });
  }

  async #adoptFile(name: string): Promise<PersistedWatchSet | undefined> {
    const source = path.join(this.#directory, name);
    let text: string;
    let parsed: WatchSetFile;
    try {
      text = await readFile(source, "utf8");
      parsed = parseWatchSetFile(text);
      if (name.split(CLAIM_MARKER)[0] !== parsed.watchSet.watchSetId + RECORD_SUFFIX)
        throw new Error("Watch set identifier does not match record name");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      await rename(source, `${source}.${Date.now()}.invalid`).catch(() => undefined);
      throw new Error(`Set aside unreadable watch record ${name}: ${String(error)}`);
    }
    if (name.endsWith(RECORD_SUFFIX) && ownerAlive(parsed.owner, this.#owner)) return undefined;
    // Unique per adopter, so two stores in one process never share a claim.
    const claim = `${this.#recordPath(parsed.watchSet.watchSetId)}${CLAIM_MARKER}${this.#owner.pid}.${randomBytes(4).toString("hex")}`;
    try {
      await rename(source, claim);
    } catch (error) {
      // Another Runtime claimed it first.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    // Between the read and the rename another Runtime may have adopted the
    // record and saved it again under its own owner. The rename then took that
    // live record, so hand it back instead of adopting it a second time. `link`
    // does not replace a record its owner has written since.
    if ((await readFile(claim, "utf8").catch(() => undefined)) !== text) {
      await link(claim, source).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
      await rm(claim, { force: true });
      return undefined;
    }
    // Publish the newly owned claim in one rename. A crash leaves a claim or a
    // canonical record, never an old claim that can later resurrect a delivered set.
    await this.#writeOwned(claim, parsed.watchSet);
    await rename(claim, this.#recordPath(parsed.watchSet.watchSetId));
    return parsed.watchSet;
  }

  #recordPath(id: string): string {
    return path.join(this.#directory, `${id}${RECORD_SUFFIX}`);
  }
}
