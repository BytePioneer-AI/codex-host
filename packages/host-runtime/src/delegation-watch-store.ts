import { randomBytes } from "node:crypto";
import { link, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { peerIdFromRemoteHostId } from "@codexhost/shared-contracts";

import { isSyntheticOrigin } from "./external-client-origin.js";
import type { ThreadWatchEntry, ThreadWatchOutcome } from "./delegation-types.js";

/**
 * A watch or mailbox message as kept on disk. Holds watch metadata and the text of mailbox
 * messages not yet delivered, never Thread transcripts.
 */
export interface PersistedWatch extends ThreadWatchEntry {
  id: string;
  timeoutMs: number;
  /** Epoch milliseconds; downtime counts against it. */
  deadline: number;
  deliveryDeadline?: number;
  /** A send was started and its outcome was not recorded; deliver again after a restart. */
  delivering?: boolean;
  /** The mailbox body was acknowledged; only its promised watch remains to be registered. */
  mailDelivered?: true;
  /** Why an `interrupted` outcome was decided after a restart, for the notification. */
  restartNote?: string;
  /** Last observed title, used as the notification link label. */
  title?: string;
  /** Recorded when the watched Thread stops, for client events. */
  harnessId?: string;
  refs?: string[];
  /** Mailbox message: watch the Turn that delivers it, notifying this Thread. */
  watchAfterDelivery?: { notifyThreadId: string; timeoutMs: number; deadline?: number };
}

export function activeWatchSubscriber(watch: PersistedWatch): string | undefined {
  if (
    watch.state === "undeliverable" ||
    (watch.state === "pendingDelivery" &&
      !watch.delivering &&
      !watch.mailDelivered &&
      watch.deliveryDeadline !== undefined &&
      Date.now() >= watch.deliveryDeadline)
  )
    return undefined;
  const subscriber =
    watch.message === undefined ? watch.notifyThreadId : watch.watchAfterDelivery?.notifyThreadId;
  return isSyntheticOrigin(subscriber) ? undefined : subscriber;
}

export interface DelegationWatchStore {
  readonly directory?: string;
  hasRecord?(id: string): Promise<boolean>;
  assertSourceOwned?(sourceThreadId: string, ownedIds: ReadonlySet<string>): Promise<void>;
  /** Takes over the records of Runtimes that have exited and returns them. */
  adopt(ids?: ReadonlySet<string>, reserved?: ReadonlySet<string>): Promise<PersistedWatch[]>;
  save(watch: PersistedWatch): Promise<void>;
  remove(id: string): Promise<void>;
}

interface Owner {
  pid: number;
  /** Boot time in seconds, so a pid reused after a reboot is not mistaken for the owner. */
  boot: number;
}

interface WatchFile {
  formatVersion: 1;
  owner: Owner;
  watch: PersistedWatch;
}

const RECORD_SUFFIX = ".json";
const CLAIM_MARKER = ".claim-";
const RECORD_NAME = /^(.+)\.json(?:\.claim-(\d+)(?:\.[a-f0-9]+)?)?$/u;
const BOOT_TOLERANCE_SECONDS = 5;
const WATCH_ID = /^[A-Za-z0-9-]{1,64}$/u;
const STATES = new Set(["watching", "pendingDelivery", "undeliverable"]);
const OUTCOMES = new Set<ThreadWatchOutcome>([
  "completed",
  "failed",
  "interrupted",
  "needsInput",
  "timedOut",
  "unreadable",
  "notFound",
]);

export function defaultDelegationWatchDirectory(environment: NodeJS.ProcessEnv): string {
  const dataDirectory = environment.CODEXHOST_DATA_DIR
    ? path.resolve(environment.CODEXHOST_DATA_DIR)
    : path.join(os.homedir(), ".codexhost");
  return path.join(dataDirectory, "delegation-watches");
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

function optionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function optionalNumber(value: unknown): boolean {
  return value === undefined || Number.isFinite(value);
}

function parseWatchFile(text: string): WatchFile {
  const value = JSON.parse(text) as Partial<WatchFile> | null;
  const owner = value?.owner;
  const watch = value?.watch as Partial<PersistedWatch> | undefined;
  if (
    value?.formatVersion !== 1 ||
    !owner ||
    !Number.isSafeInteger(owner.pid) ||
    !Number.isFinite(owner.boot) ||
    !watch ||
    typeof watch.id !== "string" ||
    !WATCH_ID.test(watch.id) ||
    (watch.hostId !== undefined &&
      (typeof watch.hostId !== "string" || peerIdFromRemoteHostId(watch.hostId) === undefined)) ||
    typeof watch.threadId !== "string" ||
    typeof watch.notifyThreadId !== "string" ||
    typeof watch.registeredAt !== "string" ||
    !STATES.has(watch.state as string) ||
    (watch.outcome !== undefined && !OUTCOMES.has(watch.outcome)) ||
    !optionalString(watch.turnId) ||
    !optionalString(watch.interactionId) ||
    !optionalString(watch.reason) ||
    !Number.isSafeInteger(watch.timeoutMs) ||
    !Number.isFinite(watch.deadline) ||
    !optionalNumber(watch.deliveryDeadline) ||
    (watch.delivering !== undefined && typeof watch.delivering !== "boolean") ||
    (watch.mailDelivered !== undefined &&
      (watch.mailDelivered !== true || typeof watch.message !== "string")) ||
    !optionalString(watch.restartNote) ||
    !optionalString(watch.title) ||
    !optionalString(watch.harnessId) ||
    (watch.refs !== undefined &&
      (!Array.isArray(watch.refs) || watch.refs.some((ref) => typeof ref !== "string"))) ||
    !optionalString(watch.message) ||
    !optionalString(watch.from) ||
    (watch.watchAfterDelivery !== undefined &&
      (typeof watch.watchAfterDelivery?.notifyThreadId !== "string" ||
        !Number.isSafeInteger(watch.watchAfterDelivery.timeoutMs) ||
        !optionalNumber(watch.watchAfterDelivery.deadline)))
  ) {
    throw new Error("unrecognized watch record");
  }
  return value as WatchFile;
}

/**
 * One file per watch, owned by the Runtime process that wrote it. Several
 * Runtimes may share the data directory; each writes only its own records, and
 * a starting Runtime adopts records whose owner has exited. Adoption claims a
 * record with an atomic rename, so only one Runtime takes it over.
 */
export class FileDelegationWatchStore implements DelegationWatchStore {
  readonly directory: string;
  readonly #diagnose: (error: unknown) => void;
  readonly #owner = currentOwner();

  constructor(directory: string, diagnose: (error: unknown) => void = () => undefined) {
    this.directory = directory;
    this.#diagnose = diagnose;
  }

  async #recordNames(): Promise<string[]> {
    try {
      return await readdir(this.directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  async adopt(
    ids?: ReadonlySet<string>,
    reserved?: ReadonlySet<string>,
  ): Promise<PersistedWatch[]> {
    const names = await this.#recordNames();
    const adopted: PersistedWatch[] = [];
    for (const name of names) {
      const match = RECORD_NAME.exec(name);
      const id = match?.[1];
      if (!id || reserved?.has(id) || (ids && !ids.has(id))) continue;
      // A claim left by an adopter that exited before finishing is adopted again.
      if (match[2] && processAlive(Number(match[2]))) continue;
      const watch = await this.#adoptFile(name, id).catch((error: unknown) => {
        if (ids) throw error;
        this.#diagnose(error);
        return undefined;
      });
      if (watch) adopted.push(watch);
    }
    return adopted;
  }

  async hasRecord(id: string): Promise<boolean> {
    return (await this.#recordNames()).some((name) => RECORD_NAME.exec(name)?.[1] === id);
  }

  async assertSourceOwned(sourceThreadId: string, ownedIds: ReadonlySet<string>): Promise<void> {
    for (const name of await this.#recordNames()) {
      if (!RECORD_NAME.test(name)) continue;
      let record: WatchFile;
      try {
        record = parseWatchFile(await readFile(path.join(this.directory, name), "utf8"));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      if (
        activeWatchSubscriber(record.watch) === sourceThreadId &&
        !ownedIds.has(record.watch.id)
      ) {
        throw new Error(
          `Watch ${record.watch.id} notifying ${sourceThreadId} is not owned by this Runtime`,
        );
      }
    }
  }

  async save(watch: PersistedWatch): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const file: WatchFile = { formatVersion: 1, owner: this.#owner, watch };
    const target = this.#recordPath(watch.id);
    const temporary = `${target}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify(file)}\n`, { mode: 0o600, flag: "wx" });
      await rename(temporary, target);
    } catch (error) {
      await rm(temporary, { force: true }).catch(this.#diagnose);
      throw error;
    }
  }

  async remove(id: string): Promise<void> {
    await rm(this.#recordPath(id), { force: true });
  }

  async #adoptFile(name: string, id: string): Promise<PersistedWatch | undefined> {
    const source = path.join(this.directory, name);
    const text = await readFile(source, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (text === undefined) return undefined;
    let parsed: WatchFile;
    try {
      parsed = parseWatchFile(text);
      if (parsed.watch.id !== id) throw new Error("watch ID does not match its filename");
    } catch (error) {
      await rename(source, `${source}.${Date.now()}.invalid`).catch(() => undefined);
      throw new Error(`Set aside unreadable watch record ${name}: ${String(error)}`);
    }
    if (name.endsWith(RECORD_SUFFIX) && ownerAlive(parsed.owner, this.#owner)) return undefined;
    // Unique per adopter, so two stores in one process never share a claim.
    const claim = `${this.#recordPath(parsed.watch.id)}${CLAIM_MARKER}${this.#owner.pid}.${randomBytes(4).toString("hex")}`;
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
    await this.save(parsed.watch);
    await rm(claim, { force: true });
    return parsed.watch;
  }

  #recordPath(id: string): string {
    return path.join(this.directory, `${id}${RECORD_SUFFIX}`);
  }
}
