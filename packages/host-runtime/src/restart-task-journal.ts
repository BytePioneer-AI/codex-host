import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, readlinkSync } from "node:fs";
import {
  link,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { JsonObject } from "@codexhost/protocol-core";

import { codexhostDataDirectory } from "./external-clients.js";

export const DEFAULT_RESTART_MAX_AGE_MS = 30 * 60 * 1_000;
export const DEFAULT_MAX_RESUME_ATTEMPTS = 1;

export const RESTART_CONTINUATION_PROMPT =
  "The Host restarted while your previous turn was still running. First check the current workspace and context state, avoid repeating completed side-effectful operations, and continue completing the previous task.";

export const GROUP_RESTART_CONTINUATION_NOTE =
  "The Host restarted while you were executing your previous turn. Continue only your own previous interrupted turn's task from your conversation history: first check the current workspace and context state, avoid repeating completed side-effectful operations, ignore unrelated tasks directed at other teammates, and report the result.";

export interface StandaloneFlightRecord {
  id: string;
  kind: "standalone-flight";
  threadId: string;
  harnessId: string;
  isOfficial: boolean;
  cwd: string;
  turnId?: string;
  startedAtMs: number;
  resumeAttemptCount: number;
  waitingForInteraction?: boolean;
}

export type PersistedExternalQueuePausedReason = "interrupted" | "outcome-unknown" | "failed";

export interface StandaloneQueuedRecord {
  id: string;
  kind: "standalone-queued";
  threadId: string;
  harnessId: string;
  isOfficial: boolean;
  cwd: string;
  input: JsonObject[] | string;
  queueItemId?: string;
  clientUserMessageId?: string;
  presentationInput?: JsonObject[] | null;
  sourceHostId?: string | null;
  queueIndex?: number;
  submittedTurnId?: string;
  pausedReason?: PersistedExternalQueuePausedReason;
  automaticStartBlocked?: boolean;
  enqueuedAtMs: number;
}

export interface PersistedGroupWake {
  wakeId?: string | undefined;
  roomId: string;
  memberId: string;
  senderMemberId?: string | undefined;
  epoch: number;
  hop: number;
  relayGeneration: number;
  triggerSeq?: number | undefined;
  restartResumeAttempt?: number | undefined;
  restartPreviousDeliveredSeq?: number | undefined;
  resumedFromWakeId?: string | undefined;
}

export interface GroupFlightRecord {
  id: string;
  kind: "group-flight";
  roomId: string;
  memberId: string;
  threadId: string;
  harnessId: string;
  turnId?: string;
  previousDeliveredSeq: number;
  wake: PersistedGroupWake;
  startedAtMs: number;
  resumeAttemptCount: number;
  waitingForInteraction?: boolean;
}

export interface GroupPendingRecord {
  id: string;
  kind: "group-pending";
  roomId: string;
  memberId: string;
  wake: PersistedGroupWake;
  enqueuedAtMs: number;
}

export type RestartTaskRecord =
  StandaloneFlightRecord | StandaloneQueuedRecord | GroupFlightRecord | GroupPendingRecord;

export interface AdoptedRestartTasks {
  standaloneFlights: StandaloneFlightRecord[];
  standaloneQueued: StandaloneQueuedRecord[];
  groupFlights: GroupFlightRecord[];
  groupPending: GroupPendingRecord[];
  supersededGroupThreadIds?: ReadonlyMap<string, string>;
}

export interface RestartTaskJournalStore {
  adopt(filter?: (record: RestartTaskRecord) => boolean): Promise<RestartTaskRecord[]>;
  save(record: RestartTaskRecord): Promise<void>;
  remove(id: string): Promise<void>;
  hasGroupFlightForThread?(threadId: string): Promise<boolean>;
}

interface Owner {
  pid: number;
  boot: number;
  host?: string;
  bootId?: string;
  pidNs?: string;
}

interface JournalFile {
  formatVersion: 1;
  owner: Owner;
  record: RestartTaskRecord;
}

const RECORD_SUFFIX = ".json";
const CLAIM_MARKER = ".claim-";
const RECORD_ID = /^[A-Za-z0-9_-]{1,128}$/u;
const PAUSED_REASONS = new Set<string>(["interrupted", "outcome-unknown", "failed"]);

const sha256Prefix = (value: string) =>
  createHash("sha256").update(value, "utf8").digest("hex").slice(0, 32);

function readProcessHostIdentity(): {
  host: string;
  bootId: string | undefined;
  pidNs: string | undefined;
} {
  const host = os.hostname();
  let bootId: string | undefined;
  let pidNs: string | undefined;
  if (process.platform === "linux") {
    try {
      bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || undefined;
    } catch {
      bootId = undefined;
    }
    try {
      pidNs = readlinkSync("/proc/self/ns/pid") || undefined;
    } catch {
      pidNs = undefined;
    }
  } else if (process.platform === "darwin") {
    try {
      bootId =
        execFileSync("sysctl", ["-n", "kern.bootsessionuuid"], {
          encoding: "utf8",
          timeout: 1_000,
        }).trim() || undefined;
    } catch {
      bootId = undefined;
    }
  }
  return { host, bootId, pidNs };
}

const PROCESS_HOST_IDENTITY = readProcessHostIdentity();

function ownerNamespaceTag(owner: Owner): string {
  return sha256Prefix(`${owner.host ?? ""}\0${owner.pidNs ?? ""}`).slice(0, 10);
}

function ownerBootTag(owner: Owner): string {
  return owner.bootId ? sha256Prefix(owner.bootId).slice(0, 10) : "noboot";
}

export function standaloneFlightRecordId(threadId: string): string {
  return `sf-${sha256Prefix(threadId)}`;
}

export function standaloneQueuedRecordId(threadId: string, itemId: string): string {
  return `sq-${sha256Prefix(`${threadId}\0${itemId}`)}`;
}

export function groupFlightRecordId(roomId: string, memberId: string): string {
  return `gf-${sha256Prefix(`${roomId}\0${memberId}`)}`;
}

export function groupPendingRecordId(roomId: string, memberId: string): string {
  return `gp-${sha256Prefix(`${roomId}\0${memberId}`)}`;
}

export function groupResumePendingRecordId(roomId: string, memberId: string): string {
  return `gpr-${sha256Prefix(`${roomId}\0${memberId}`)}`;
}

export function defaultRestartTaskJournalDirectory(environment: NodeJS.ProcessEnv): string {
  return path.join(codexhostDataDirectory(environment), "inflight-tasks");
}

function currentOwner(): Owner {
  return {
    pid: process.pid,
    boot: Math.round(Date.now() / 1_000 - os.uptime()),
    host: PROCESS_HOST_IDENTITY.host,
    ...(PROCESS_HOST_IDENTITY.bootId !== undefined ? { bootId: PROCESS_HOST_IDENTITY.bootId } : {}),
    ...(PROCESS_HOST_IDENTITY.pidNs !== undefined ? { pidNs: PROCESS_HOST_IDENTITY.pidNs } : {}),
  };
}

function processAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function sameHostAndPidNamespace(owner: Owner, self: Owner): boolean {
  if (owner.host !== undefined && self.host !== undefined && owner.host !== self.host) {
    return false;
  }
  if (owner.pidNs !== undefined && self.pidNs !== undefined && owner.pidNs !== self.pidNs) {
    return false;
  }
  if (owner.host !== undefined && owner.pidNs !== self.pidNs) {
    return false;
  }
  return true;
}

function ownerAlive(owner: Owner, self: Owner): boolean {
  if (!sameHostAndPidNamespace(owner, self)) {
    return true;
  }
  if (owner.bootId !== undefined && self.bootId !== undefined && owner.bootId !== self.bootId) {
    return false;
  }
  return owner.pid === self.pid || processAlive(owner.pid);
}

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function optionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === "boolean";
}

function optionalNonNegativeInt(value: unknown): boolean {
  return value === undefined || (Number.isSafeInteger(value) && (value as number) >= 0);
}

function isValidWake(value: unknown): value is PersistedGroupWake {
  if (!isPlainObject(value)) return false;
  return (
    optionalString(value.wakeId) &&
    typeof value.roomId === "string" &&
    typeof value.memberId === "string" &&
    optionalString(value.senderMemberId) &&
    Number.isSafeInteger(value.epoch) &&
    Number.isSafeInteger(value.hop) &&
    (value.hop as number) >= 0 &&
    Number.isSafeInteger(value.relayGeneration) &&
    optionalNonNegativeInt(value.triggerSeq) &&
    optionalNonNegativeInt(value.restartResumeAttempt) &&
    optionalNonNegativeInt(value.restartPreviousDeliveredSeq) &&
    optionalString(value.resumedFromWakeId)
  );
}

function isValidInput(value: unknown): value is JsonObject[] | string {
  if (typeof value === "string") return true;
  return Array.isArray(value) && value.every(isPlainObject);
}

function isValidRecord(value: unknown): value is RestartTaskRecord {
  if (!isPlainObject(value)) return false;
  if (typeof value.id !== "string" || !RECORD_ID.test(value.id)) return false;
  switch (value.kind) {
    case "standalone-flight":
      return (
        typeof value.threadId === "string" &&
        typeof value.harnessId === "string" &&
        typeof value.isOfficial === "boolean" &&
        typeof value.cwd === "string" &&
        optionalString(value.turnId) &&
        Number.isFinite(value.startedAtMs) &&
        Number.isSafeInteger(value.resumeAttemptCount) &&
        (value.resumeAttemptCount as number) >= 0 &&
        optionalBoolean(value.waitingForInteraction)
      );
    case "standalone-queued":
      return (
        typeof value.threadId === "string" &&
        typeof value.harnessId === "string" &&
        typeof value.isOfficial === "boolean" &&
        typeof value.cwd === "string" &&
        isValidInput(value.input) &&
        optionalString(value.queueItemId) &&
        optionalString(value.clientUserMessageId) &&
        (value.presentationInput === undefined ||
          value.presentationInput === null ||
          (Array.isArray(value.presentationInput) &&
            value.presentationInput.every(isPlainObject))) &&
        (value.sourceHostId === undefined ||
          value.sourceHostId === null ||
          typeof value.sourceHostId === "string") &&
        optionalNonNegativeInt(value.queueIndex) &&
        optionalString(value.submittedTurnId) &&
        (value.pausedReason === undefined ||
          (typeof value.pausedReason === "string" && PAUSED_REASONS.has(value.pausedReason))) &&
        optionalBoolean(value.automaticStartBlocked) &&
        Number.isFinite(value.enqueuedAtMs)
      );
    case "group-flight":
      return (
        typeof value.roomId === "string" &&
        typeof value.memberId === "string" &&
        typeof value.threadId === "string" &&
        typeof value.harnessId === "string" &&
        optionalString(value.turnId) &&
        Number.isSafeInteger(value.previousDeliveredSeq) &&
        (value.previousDeliveredSeq as number) >= 0 &&
        isValidWake(value.wake) &&
        Number.isFinite(value.startedAtMs) &&
        Number.isSafeInteger(value.resumeAttemptCount) &&
        (value.resumeAttemptCount as number) >= 0 &&
        optionalBoolean(value.waitingForInteraction)
      );
    case "group-pending":
      return (
        typeof value.roomId === "string" &&
        typeof value.memberId === "string" &&
        isValidWake(value.wake) &&
        Number.isFinite(value.enqueuedAtMs)
      );
    default:
      return false;
  }
}

function parseJournalFile(text: string): JournalFile {
  const value = JSON.parse(text) as Partial<JournalFile> | null;
  const owner = value?.owner;
  if (
    value?.formatVersion !== 1 ||
    !owner ||
    !Number.isSafeInteger(owner.pid) ||
    owner.pid <= 0 ||
    !Number.isFinite(owner.boot) ||
    !optionalString(owner.host) ||
    !optionalString(owner.bootId) ||
    !optionalString(owner.pidNs) ||
    !isValidRecord(value.record)
  ) {
    throw new Error("unrecognized inflight task record");
  }
  return value as JournalFile;
}

interface DiskAdoptLockMetadata {
  owner?: Owner;
  token?: string;
}

function parseDiskAdoptLock(text: string): { owner?: Owner; token?: string } {
  try {
    const parsed = JSON.parse(text) as DiskAdoptLockMetadata | null;
    const candidate = parsed?.owner;
    const owner =
      candidate &&
      Number.isSafeInteger(candidate.pid) &&
      candidate.pid > 0 &&
      Number.isFinite(candidate.boot) &&
      optionalString(candidate.host) &&
      optionalString(candidate.bootId) &&
      optionalString(candidate.pidNs)
        ? candidate
        : undefined;
    const token =
      typeof parsed?.token === "string" && /^[0-9a-f]{16,64}$/u.test(parsed.token)
        ? parsed.token
        : undefined;
    return { ...(owner ? { owner } : {}), ...(token ? { token } : {}) };
  } catch {
    return {};
  }
}

const IN_PROCESS_ADOPT_LOCKS = new Map<string, Promise<void>>();
const ADOPT_LOCK_SUFFIX = ".adopt-lock";
const ADOPT_LOCK_MAX_WAIT_ATTEMPTS = 50;
const ADOPT_LOCK_RETRY_MS = 20;
const ADOPT_LOCK_PARTIAL_STALE_MS = 5_000;

/**
 * Atomic single-file persistence for inflight and queued tasks across Host restarts.
 * Each record carries its owning process identity so a newly started Host adopts only
 * records left behind by exited Runtime processes.
 */
export class FileRestartTaskJournalStore implements RestartTaskJournalStore {
  readonly #directory: string;
  readonly #diagnose: (error: unknown) => void;
  readonly #owner: Owner;

  constructor(
    directory: string,
    diagnose: (error: unknown) => void = () => undefined,
    owner: Owner = currentOwner(),
  ) {
    this.#directory = directory;
    this.#diagnose = diagnose;
    this.#owner = owner;
  }

  async adopt(filter?: (record: RestartTaskRecord) => boolean): Promise<RestartTaskRecord[]> {
    let names: string[];
    try {
      names = await readdir(this.#directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const candidateIds = new Set<string>();
    for (const name of names) {
      const claimAt = name.indexOf(CLAIM_MARKER);
      if (claimAt < 0) {
        if (!name.endsWith(RECORD_SUFFIX)) continue;
        const id = name.slice(0, -RECORD_SUFFIX.length);
        if (RECORD_ID.test(id)) candidateIds.add(id);
        continue;
      }
      if (name.endsWith(".invalid")) continue;
      const prefix = name.slice(0, claimAt);
      if (!prefix.endsWith(RECORD_SUFFIX)) continue;
      const id = prefix.slice(0, -RECORD_SUFFIX.length);
      if (RECORD_ID.test(id)) candidateIds.add(id);
    }

    const adopted: RestartTaskRecord[] = [];
    for (const id of candidateIds) {
      try {
        await this.#withAdoptLock(id, async () => {
          const record = await this.#adoptTaskById(id, filter);
          if (record) adopted.push(record);
        });
      } catch (error) {
        this.#diagnose(error);
      }
    }
    return adopted;
  }

  async #withAdoptLock(id: string, operation: () => Promise<void>): Promise<void> {
    const lockPath = path.resolve(`${this.#recordPath(id)}${ADOPT_LOCK_SUFFIX}`);
    const previous = IN_PROCESS_ADOPT_LOCKS.get(lockPath) ?? Promise.resolve();
    let releaseInProcess!: () => void;
    const current = new Promise<void>((resolve) => {
      releaseInProcess = resolve;
    });
    IN_PROCESS_ADOPT_LOCKS.set(lockPath, current);
    await previous.catch(() => undefined);
    try {
      const token = await this.#acquireDiskAdoptLock(lockPath);
      if (!token) return;
      try {
        await operation();
      } finally {
        await this.#releaseDiskAdoptLock(lockPath, token);
      }
    } finally {
      if (IN_PROCESS_ADOPT_LOCKS.get(lockPath) === current) {
        IN_PROCESS_ADOPT_LOCKS.delete(lockPath);
      }
      releaseInProcess();
    }
  }

  async #createExclusiveLockFile(
    lockPath: string,
    payload: string,
    token: string,
  ): Promise<boolean> {
    const tmpPath = `${lockPath}.tmp.${token}`;
    try {
      const handle = await open(tmpPath, "wx", 0o600);
      try {
        await handle.writeFile(payload, "utf8");
      } finally {
        await handle.close();
      }
      try {
        await link(tmpPath, lockPath);
        return true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "EEXIST") return false;
        if (code !== "EPERM" && code !== "EXDEV" && code !== "ENOTSUP") throw error;
        try {
          const fallback = await open(lockPath, "wx", 0o600);
          try {
            await fallback.writeFile(payload, "utf8");
          } finally {
            await fallback.close();
          }
          return true;
        } catch (fallbackError) {
          if ((fallbackError as NodeJS.ErrnoException).code === "EEXIST") return false;
          throw fallbackError;
        }
      }
    } finally {
      await rm(tmpPath, { force: true }).catch(() => undefined);
    }
  }

  async #acquireDiskAdoptLock(lockPath: string): Promise<string | undefined> {
    for (let attempt = 0; attempt < ADOPT_LOCK_MAX_WAIT_ATTEMPTS; attempt += 1) {
      const token = randomBytes(16).toString("hex");
      const payload = `${JSON.stringify({ owner: this.#owner, token })}\n`;
      if (await this.#createExclusiveLockFile(lockPath, payload, token)) {
        return token;
      }
      const info = await stat(lockPath).catch((statError) => {
        if ((statError as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw statError;
      });
      if (!info) continue;
      let text: string;
      try {
        text = await readFile(lockPath, "utf8");
      } catch (readError) {
        if ((readError as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw readError;
      }
      const { owner: lockOwner, token: lockToken } = parseDiskAdoptLock(text);
      if (lockOwner) {
        if (!ownerAlive(lockOwner, this.#owner)) {
          await this.#clearStaleAdoptLock(lockPath, {
            dev: info.dev,
            ino: info.ino,
            mtimeMs: info.mtimeMs,
            ...(lockToken !== undefined ? { token: lockToken } : {}),
            hasOwner: true,
          });
          continue;
        }
        await new Promise((resolve) => setTimeout(resolve, ADOPT_LOCK_RETRY_MS));
        continue;
      }
      if (Date.now() - info.mtimeMs > ADOPT_LOCK_PARTIAL_STALE_MS) {
        await this.#clearStaleAdoptLock(lockPath, {
          dev: info.dev,
          ino: info.ino,
          mtimeMs: info.mtimeMs,
          ...(lockToken !== undefined ? { token: lockToken } : {}),
          hasOwner: false,
        });
        continue;
      }
      await new Promise((resolve) => setTimeout(resolve, ADOPT_LOCK_RETRY_MS));
    }
    return undefined;
  }

  async #releaseDiskAdoptLock(lockPath: string, token: string): Promise<void> {
    try {
      const text = await readFile(lockPath, "utf8");
      const { token: currentToken } = parseDiskAdoptLock(text);
      if (currentToken !== token) return;
      await rm(lockPath, { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      this.#diagnose(error);
    }
  }

  async #clearStaleAdoptLock(
    lockPath: string,
    expected: {
      dev: number;
      ino: number;
      mtimeMs: number;
      token?: string;
      hasOwner: boolean;
    },
  ): Promise<void> {
    const reclaimKey =
      expected.token ?? `ino-${expected.dev}-${expected.ino}-${Math.trunc(expected.mtimeMs)}`;
    const reclaimPath = `${lockPath}.reclaim.${reclaimKey}`;
    const reclaimToken = randomBytes(8).toString("hex");
    const acquiredReclaim = await this.#createExclusiveLockFile(
      reclaimPath,
      `${JSON.stringify({ owner: this.#owner, token: reclaimToken })}\n`,
      reclaimToken,
    );
    if (!acquiredReclaim) {
      const reclaimText = await readFile(reclaimPath, "utf8").catch(() => null);
      const reclaimInfo = await stat(reclaimPath).catch(() => null);
      if (reclaimText !== null) {
        const { owner: reclaimOwner } = parseDiskAdoptLock(reclaimText);
        const deadOwner = reclaimOwner ? !ownerAlive(reclaimOwner, this.#owner) : false;
        const stalePartial =
          !reclaimOwner &&
          reclaimInfo !== null &&
          Date.now() - reclaimInfo.mtimeMs > ADOPT_LOCK_PARTIAL_STALE_MS;
        if (deadOwner || stalePartial) {
          await rm(reclaimPath, { force: true }).catch(() => undefined);
          return;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, ADOPT_LOCK_RETRY_MS));
      return;
    }
    try {
      const currentInfo = await stat(lockPath).catch((error) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      });
      if (!currentInfo) return;
      const currentText = await readFile(lockPath, "utf8").catch((error) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      });
      if (currentText === null) return;
      const currentParsed = parseDiskAdoptLock(currentText);
      const matches =
        expected.token !== undefined
          ? currentParsed.token === expected.token &&
            currentInfo.dev === expected.dev &&
            currentInfo.ino === expected.ino
          : currentParsed.token === undefined &&
            (currentParsed.owner !== undefined) === expected.hasOwner &&
            currentInfo.dev === expected.dev &&
            currentInfo.ino === expected.ino &&
            currentInfo.mtimeMs === expected.mtimeMs;
      if (!matches) return;
      const stale = `${lockPath}.stale.${randomBytes(4).toString("hex")}`;
      await rename(lockPath, stale).catch((error) => {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      });
      await rm(stale, { force: true }).catch(() => undefined);
    } finally {
      await rm(reclaimPath, { force: true }).catch(() => undefined);
    }
  }

  async #adoptTaskById(
    id: string,
    filter?: (record: RestartTaskRecord) => boolean,
  ): Promise<RestartTaskRecord | undefined> {
    let names: string[];
    try {
      names = await readdir(this.#directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    const formalName = `${id}${RECORD_SUFFIX}`;
    const claimPrefix = `${formalName}${CLAIM_MARKER}`;
    let hasFormal = false;
    const claims: string[] = [];
    for (const name of names) {
      if (name === formalName) {
        hasFormal = true;
      } else if (name.startsWith(claimPrefix) && !name.endsWith(".invalid")) {
        claims.push(name);
      }
    }
    const deadClaims = claims.filter((claimName) => this.#isClaimerDead(claimName));
    if (hasFormal) {
      const result = await this.#adoptFile(formalName, true, filter).catch((error: unknown) => {
        this.#diagnose(error);
        return { outcome: "errored" as const };
      });
      // Only remove leftover dead claims when the formal file was confirmed valid
      // (live, filtered, or newly adopted), never if the formal file was corrupt.
      if (result.outcome !== "errored") {
        await Promise.all(
          deadClaims.map((claimName) =>
            rm(path.join(this.#directory, claimName), { force: true }).catch(() => undefined),
          ),
        );
      }
      return result.outcome === "adopted" ? result.record : undefined;
    }

    if (claims.some((claimName) => !this.#isClaimerDead(claimName))) {
      return undefined;
    }
    let adoptedRecord: RestartTaskRecord | undefined;
    for (const claimName of deadClaims) {
      if (adoptedRecord) {
        await rm(path.join(this.#directory, claimName), { force: true }).catch(() => undefined);
        continue;
      }
      const result = await this.#adoptFile(claimName, false, filter).catch((error: unknown) => {
        this.#diagnose(error);
        return { outcome: "errored" as const };
      });
      if (result.outcome === "adopted") {
        adoptedRecord = result.record;
      }
    }
    return adoptedRecord;
  }

  async save(record: RestartTaskRecord): Promise<void> {
    if (!RECORD_ID.test(record.id)) throw new Error(`Invalid task journal ID: ${record.id}`);
    await mkdir(this.#directory, { recursive: true, mode: 0o700 });
    const file: JournalFile = { formatVersion: 1, owner: this.#owner, record };
    const target = this.#recordPath(record.id);
    const temporary = `${target}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify(file)}\n`, { mode: 0o600, flag: "wx" });
      await rename(temporary, target);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  async remove(id: string): Promise<void> {
    if (!RECORD_ID.test(id)) return;
    await rm(this.#recordPath(id), { force: true });
  }

  async hasGroupFlightForThread(threadId: string): Promise<boolean> {
    let names: string[];
    try {
      names = await readdir(this.#directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
    for (const name of names) {
      if (
        !name.startsWith("gf-") ||
        (!name.endsWith(RECORD_SUFFIX) &&
          (!name.includes(CLAIM_MARKER) || name.endsWith(".invalid")))
      ) {
        continue;
      }
      try {
        const parsed = parseJournalFile(await readFile(path.join(this.#directory, name), "utf8"));
        if (parsed.record.kind === "group-flight" && parsed.record.threadId === threadId) {
          return true;
        }
      } catch {
        // Ignore vanished or invalid files while probing active group flights.
      }
    }
    return false;
  }

  #isClaimerDead(claimName: string): boolean {
    const claimAt = claimName.indexOf(CLAIM_MARKER);
    if (claimAt < 0) return false;
    const tag = claimName.slice(claimAt + CLAIM_MARKER.length).split(".")[0] ?? "";
    const parts = tag.split("-");
    const claimerPid = Number(parts[0]);
    if (!Number.isSafeInteger(claimerPid) || claimerPid <= 0) return false;
    if (parts.length >= 3) {
      const nsTag = parts[1];
      const bootTag = parts[2];
      if (nsTag !== ownerNamespaceTag(this.#owner)) return false;
      const selfBootTag = ownerBootTag(this.#owner);
      if (bootTag !== "noboot" && selfBootTag !== "noboot" && bootTag !== selfBootTag) {
        return true;
      }
      return claimerPid !== this.#owner.pid && !processAlive(claimerPid);
    }
    return claimerPid !== this.#owner.pid && !processAlive(claimerPid);
  }

  async #adoptFile(
    name: string,
    isFormal: boolean,
    filter?: (record: RestartTaskRecord) => boolean,
  ): Promise<{ outcome: "adopted"; record: RestartTaskRecord } | { outcome: "skipped" }> {
    const source = path.join(this.#directory, name);
    let text: string;
    let parsed: JournalFile;
    try {
      text = await readFile(source, "utf8");
      parsed = parseJournalFile(text);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { outcome: "skipped" };
      await rename(source, `${source}.${Date.now()}.invalid`).catch(() => undefined);
      throw new Error(`Set aside unreadable inflight task record ${name}: ${String(error)}`);
    }
    if (isFormal && ownerAlive(parsed.owner, this.#owner)) return { outcome: "skipped" };
    if (filter && !filter(parsed.record)) return { outcome: "skipped" };
    const claim = `${this.#recordPath(parsed.record.id)}${CLAIM_MARKER}${this.#owner.pid}-${ownerNamespaceTag(this.#owner)}-${ownerBootTag(this.#owner)}.${randomBytes(4).toString("hex")}`;
    try {
      await rename(source, claim);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { outcome: "skipped" };
      throw error;
    }
    if ((await readFile(claim, "utf8").catch(() => undefined)) !== text) {
      await link(claim, source).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
      await rm(claim, { force: true });
      return { outcome: "skipped" };
    }
    if (!isFormal) {
      const formalAppeared = await stat(this.#recordPath(parsed.record.id))
        .then(() => true)
        .catch(() => false);
      if (formalAppeared) {
        await rm(claim, { force: true }).catch(() => undefined);
        return { outcome: "skipped" };
      }
    }
    try {
      await this.save(parsed.record);
    } catch (error) {
      // Restore the original source without clobbering any newer formal record so adoption can retry.
      await link(claim, source)
        .then(() => rm(claim, { force: true }))
        .catch((linkError: NodeJS.ErrnoException) => {
          if (linkError.code === "EEXIST") {
            return rm(claim, { force: true }).catch(() => undefined);
          }
          return undefined;
        });
      throw error;
    }
    await rm(claim, { force: true });
    return { outcome: "adopted", record: parsed.record };
  }

  #recordPath(id: string): string {
    return path.join(this.#directory, `${id}${RECORD_SUFFIX}`);
  }
}

function recordTimestampMs(record: RestartTaskRecord): number {
  return record.kind === "standalone-flight" || record.kind === "group-flight"
    ? record.startedAtMs
    : record.enqueuedAtMs;
}

export function isSameGroupWakeClaim(
  flight: GroupFlightRecord,
  pending: GroupPendingRecord,
): boolean {
  if (flight.roomId !== pending.roomId || flight.memberId !== pending.memberId) return false;
  if (flight.wake.wakeId !== undefined && pending.wake.wakeId !== undefined) {
    return flight.wake.wakeId === pending.wake.wakeId;
  }
  if (isGroupFlightSupersededByResumedPending(flight, pending)) return false;
  return (
    pending.enqueuedAtMs <= flight.startedAtMs &&
    flight.wake.epoch === pending.wake.epoch &&
    flight.wake.hop === pending.wake.hop &&
    flight.wake.senderMemberId === pending.wake.senderMemberId &&
    (pending.wake.triggerSeq === undefined || pending.wake.triggerSeq === flight.wake.triggerSeq)
  );
}

export function isGroupFlightSupersededByResumedPending(
  flight: GroupFlightRecord,
  pending: GroupPendingRecord,
): boolean {
  if (flight.roomId !== pending.roomId || flight.memberId !== pending.memberId) return false;
  if (
    pending.wake.restartResumeAttempt === undefined ||
    pending.wake.restartResumeAttempt <= flight.resumeAttemptCount
  ) {
    return false;
  }
  if (flight.wake.wakeId !== undefined && pending.wake.resumedFromWakeId !== undefined) {
    return pending.wake.resumedFromWakeId === flight.wake.wakeId;
  }
  return (
    flight.wake.epoch === pending.wake.epoch &&
    flight.wake.hop === pending.wake.hop &&
    flight.wake.senderMemberId === pending.wake.senderMemberId
  );
}

export class RestartTaskJournal {
  readonly #store: RestartTaskJournalStore | undefined;
  readonly #maxAgeMs: number;
  readonly #maxResumeAttempts: number;
  readonly #now: () => number;
  readonly #diagnose: (error: unknown) => void;
  readonly #writesById = new Map<string, Promise<void>>();
  readonly #standaloneFlights = new Map<string, StandaloneFlightRecord>();
  readonly #groupFlights = new Map<string, GroupFlightRecord>();
  readonly #groupPending = new Map<string, GroupPendingRecord>();
  readonly #groupPendingSeq = new Map<string, number>();
  readonly #groupResumePending = new Map<string, GroupPendingRecord>();
  readonly #groupResumePendingSeq = new Map<string, number>();
  readonly #queuedIdsByThread = new Map<string, Set<string>>();
  readonly #queuedRecordsById = new Map<string, StandaloneQueuedRecord>();
  readonly #confirmedSubmittedTurnIds = new Map<string, string>();
  readonly #queuedTimestamps = new Map<string, number>();
  readonly #pendingResumes = new Map<string, number>();
  #closed = false;

  constructor(
    options: {
      store?: RestartTaskJournalStore | undefined;
      maxAgeMs?: number | undefined;
      maxResumeAttempts?: number | undefined;
      now?: (() => number) | undefined;
      diagnose?: ((error: unknown) => void) | undefined;
    } = {},
  ) {
    this.#store = options.store;
    this.#maxAgeMs = options.maxAgeMs ?? DEFAULT_RESTART_MAX_AGE_MS;
    this.#maxResumeAttempts = options.maxResumeAttempts ?? DEFAULT_MAX_RESUME_ATTEMPTS;
    this.#now = options.now ?? (() => Date.now());
    this.#diagnose = options.diagnose ?? (() => undefined);
  }

  get closed(): boolean {
    return this.#closed;
  }

  canResumeAttempt(resumeAttemptCount: number): boolean {
    return resumeAttemptCount < this.#maxResumeAttempts;
  }

  async adopt(filter?: (record: RestartTaskRecord) => boolean): Promise<AdoptedRestartTasks> {
    const empty: AdoptedRestartTasks = {
      standaloneFlights: [],
      standaloneQueued: [],
      groupFlights: [],
      groupPending: [],
    };
    if (this.#closed || !this.#store) return empty;
    const records = await this.#store.adopt(filter);
    if (this.#closed) return empty;
    const groupFlightsByKey = new Map<string, GroupFlightRecord>();
    const groupResumePendingByKey = new Map<string, GroupPendingRecord>();
    const groupFollowUpPendingByKey = new Map<string, GroupPendingRecord>();
    for (const raw of records) {
      if (raw.kind === "group-flight") {
        groupFlightsByKey.set(`${raw.roomId}:${raw.memberId}`, raw);
      } else if (raw.kind === "group-pending") {
        const key = `${raw.roomId}:${raw.memberId}`;
        if (raw.wake.restartResumeAttempt !== undefined) {
          groupResumePendingByKey.set(key, raw);
        } else {
          groupFollowUpPendingByKey.set(key, raw);
        }
      }
    }
    const supersededGroupThreadIds = new Map<string, string>();
    const now = this.#now();
    for (const raw of records) {
      const record = structuredClone(raw);
      if (record.kind === "group-flight") {
        const key = `${record.roomId}:${record.memberId}`;
        const pending = groupResumePendingByKey.get(key) ?? groupFollowUpPendingByKey.get(key);
        if (pending && isGroupFlightSupersededByResumedPending(record, pending)) {
          if (now - recordTimestampMs(pending) <= this.#maxAgeMs) {
            this.#markResuming(record.threadId);
            supersededGroupThreadIds.set(key, record.threadId);
          }
          this.#removeFromStore(record.id);
          continue;
        }
      }
      if (record.kind === "group-pending") {
        const flight = groupFlightsByKey.get(`${record.roomId}:${record.memberId}`);
        if (
          flight &&
          !isGroupFlightSupersededByResumedPending(flight, record) &&
          isSameGroupWakeClaim(flight, record)
        ) {
          this.#removeFromStore(record.id);
          continue;
        }
      }
      const expired = now - recordTimestampMs(record) > this.#maxAgeMs;
      const attemptExceeded =
        record.kind === "standalone-flight" && record.resumeAttemptCount >= this.#maxResumeAttempts;
      const waitingInteraction =
        (record.kind === "standalone-flight" || record.kind === "group-flight") &&
        record.waitingForInteraction === true;
      if (expired || attemptExceeded || waitingInteraction) {
        this.#removeFromStore(record.id);
        continue;
      }
      if (record.kind === "standalone-flight") {
        empty.standaloneFlights.push(record);
        this.#markResuming(record.threadId);
      } else if (record.kind === "standalone-queued") {
        empty.standaloneQueued.push(record);
        let ids = this.#queuedIdsByThread.get(record.threadId);
        if (!ids) {
          ids = new Set();
          this.#queuedIdsByThread.set(record.threadId, ids);
        }
        ids.add(record.id);
        this.#queuedRecordsById.set(record.id, structuredClone(record));
        if (record.submittedTurnId !== undefined) {
          this.#confirmedSubmittedTurnIds.set(record.id, record.submittedTurnId);
        }
        this.#queuedTimestamps.set(record.id, record.enqueuedAtMs);
      } else if (record.kind === "group-flight") {
        empty.groupFlights.push(record);
        this.#groupFlights.set(`${record.roomId}:${record.memberId}`, structuredClone(record));
        this.#markResuming(record.threadId);
      } else {
        empty.groupPending.push(record);
        const key = `${record.roomId}:${record.memberId}`;
        if (record.wake.restartResumeAttempt !== undefined) {
          this.#groupResumePending.set(key, structuredClone(record));
        } else {
          this.#groupPending.set(key, structuredClone(record));
        }
      }
    }
    empty.groupPending.sort(
      (left, right) =>
        Number(right.wake.restartResumeAttempt !== undefined) -
          Number(left.wake.restartResumeAttempt !== undefined) ||
        left.enqueuedAtMs - right.enqueuedAtMs,
    );
    if (supersededGroupThreadIds.size > 0) {
      empty.supersededGroupThreadIds = supersededGroupThreadIds;
    }
    return empty;
  }

  isResuming(threadId: string): boolean {
    return !this.#closed && (this.#pendingResumes.get(threadId) ?? 0) > 0;
  }

  finishResuming(threadId: string): void {
    const count = this.#pendingResumes.get(threadId) ?? 0;
    if (count <= 1) this.#pendingResumes.delete(threadId);
    else this.#pendingResumes.set(threadId, count - 1);
  }

  #markResuming(threadId: string): void {
    this.#pendingResumes.set(threadId, (this.#pendingResumes.get(threadId) ?? 0) + 1);
  }

  recordStandaloneFlight(input: {
    threadId: string;
    harnessId: string;
    isOfficial: boolean;
    cwd: string;
    turnId?: string | undefined;
    startedAtMs?: number | undefined;
    resumeAttemptCount?: number | undefined;
    waitingForInteraction?: boolean | undefined;
  }): void {
    if (this.#closed) return;
    const existing = this.#standaloneFlights.get(input.threadId);
    const sameTurn =
      input.turnId !== undefined && existing !== undefined && existing.turnId === input.turnId;
    const record: StandaloneFlightRecord = {
      id: standaloneFlightRecordId(input.threadId),
      kind: "standalone-flight",
      threadId: input.threadId,
      harnessId: input.harnessId,
      isOfficial: input.isOfficial,
      cwd: input.cwd || (sameTurn ? existing.cwd : ""),
      ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
      startedAtMs: input.startedAtMs ?? (sameTurn ? existing.startedAtMs : this.#now()),
      resumeAttemptCount: input.resumeAttemptCount ?? (sameTurn ? existing.resumeAttemptCount : 0),
      ...((input.waitingForInteraction ?? (sameTurn ? existing.waitingForInteraction : false))
        ? { waitingForInteraction: true }
        : {}),
    };
    this.#standaloneFlights.set(input.threadId, record);
    this.#saveToStore(record);
  }

  updateStandaloneFlightTurnId(threadId: string, turnId: string): void {
    if (this.#closed) return;
    const existing = this.#standaloneFlights.get(threadId);
    if (!existing || existing.turnId === turnId) return;
    const updated: StandaloneFlightRecord = { ...existing, turnId };
    this.#standaloneFlights.set(threadId, updated);
    this.#saveToStore(updated);
  }

  removeStandaloneFlight(threadId: string, expectedTurnId?: string): void {
    if (this.#closed) return;
    if (expectedTurnId !== undefined) {
      const existing = this.#standaloneFlights.get(threadId);
      if (!existing || existing.turnId !== expectedTurnId) return;
    }
    this.#standaloneFlights.delete(threadId);
    this.#removeFromStore(standaloneFlightRecordId(threadId));
  }

  syncStandaloneQueue(input: {
    threadId: string;
    harnessId: string;
    isOfficial: boolean;
    cwd: string;
    paused?: boolean;
    pausedReason?: PersistedExternalQueuePausedReason | null | undefined;
    automaticStartBlockedIds?: ReadonlySet<string> | undefined;
    items: ReadonlyArray<{
      id: string;
      clientUserMessageId: string;
      input: JsonObject[];
      presentationInput: JsonObject[] | null;
      sourceHostId: string | null;
    }>;
  }): void {
    if (this.#closed) return;
    const previousIds = this.#queuedIdsByThread.get(input.threadId) ?? new Set<string>();
    if (input.items.length === 0) {
      for (const id of previousIds) {
        this.#queuedTimestamps.delete(id);
        this.#queuedRecordsById.delete(id);
        this.#confirmedSubmittedTurnIds.delete(id);
        this.#removeFromStore(id);
      }
      this.#queuedIdsByThread.delete(input.threadId);
      return;
    }
    const pausedReason =
      input.pausedReason !== undefined
        ? input.pausedReason
        : input.paused
          ? ("interrupted" as const)
          : null;
    const nextIds = new Set<string>();
    const now = this.#now();
    input.items.forEach((item, queueIndex) => {
      const id = standaloneQueuedRecordId(input.threadId, item.id);
      nextIds.add(id);
      const enqueuedAtMs = this.#queuedTimestamps.get(id) ?? now;
      this.#queuedTimestamps.set(id, enqueuedAtMs);
      const confirmedSubmittedTurnId = this.#confirmedSubmittedTurnIds.get(id);
      const automaticStartBlocked = input.automaticStartBlockedIds?.has(item.id) === true;
      const record: StandaloneQueuedRecord = {
        id,
        kind: "standalone-queued",
        threadId: input.threadId,
        harnessId: input.harnessId,
        isOfficial: input.isOfficial,
        cwd: input.cwd,
        input: structuredClone(item.input),
        queueItemId: item.id,
        clientUserMessageId: item.clientUserMessageId,
        ...(item.presentationInput !== null
          ? { presentationInput: structuredClone(item.presentationInput) }
          : {}),
        ...(item.sourceHostId !== null ? { sourceHostId: item.sourceHostId } : {}),
        ...(confirmedSubmittedTurnId !== undefined
          ? { submittedTurnId: confirmedSubmittedTurnId }
          : {}),
        ...(pausedReason !== null ? { pausedReason } : {}),
        ...(automaticStartBlocked ? { automaticStartBlocked: true } : {}),
        queueIndex,
        enqueuedAtMs,
      };
      this.#queuedRecordsById.set(id, record);
      this.#saveStandaloneQueuedFromState(id);
    });
    for (const oldId of previousIds) {
      if (!nextIds.has(oldId)) {
        this.#queuedTimestamps.delete(oldId);
        this.#queuedRecordsById.delete(oldId);
        this.#confirmedSubmittedTurnIds.delete(oldId);
        this.#removeFromStore(oldId);
      }
    }
    this.#queuedIdsByThread.set(input.threadId, nextIds);
  }

  async markStandaloneQueuedSubmitted(
    threadId: string,
    itemId: string,
    turnId: string,
  ): Promise<void> {
    if (this.#closed) return;
    const id = standaloneQueuedRecordId(threadId, itemId);
    if (!this.#queuedRecordsById.has(id)) return;
    const store = this.#store;
    if (!store) {
      this.#confirmedSubmittedTurnIds.set(id, turnId);
      const current = this.#queuedRecordsById.get(id);
      if (current) this.#queuedRecordsById.set(id, { ...current, submittedTurnId: turnId });
      return;
    }
    await this.#enqueueWrite(
      id,
      async () => {
        if (this.#closed) return;
        const current = this.#queuedRecordsById.get(id);
        if (!current) return;
        const toSave: StandaloneQueuedRecord = { ...current, submittedTurnId: turnId };
        await store.save(structuredClone(toSave));
        if (this.#closed) return;
        this.#confirmedSubmittedTurnIds.set(id, turnId);
        const latest = this.#queuedRecordsById.get(id);
        if (latest) {
          this.#queuedRecordsById.set(id, { ...latest, submittedTurnId: turnId });
        }
      },
      true,
    );
  }

  clearStandaloneQueuedSubmitted(threadId: string, itemId: string, turnId: string): void {
    if (this.#closed) return;
    const id = standaloneQueuedRecordId(threadId, itemId);
    const existing = this.#queuedRecordsById.get(id);
    const confirmed = this.#confirmedSubmittedTurnIds.get(id);
    if (!existing || (confirmed !== turnId && existing.submittedTurnId !== turnId)) return;
    if (confirmed === turnId) this.#confirmedSubmittedTurnIds.delete(id);
    const updated: StandaloneQueuedRecord = { ...existing };
    delete updated.submittedTurnId;
    this.#queuedRecordsById.set(id, updated);
    this.#saveStandaloneQueuedFromState(id);
  }

  removeStandaloneQueued(threadId: string): void {
    if (this.#closed) return;
    const previousIds = this.#queuedIdsByThread.get(threadId);
    if (!previousIds) return;
    for (const id of previousIds) {
      this.#queuedTimestamps.delete(id);
      this.#queuedRecordsById.delete(id);
      this.#confirmedSubmittedTurnIds.delete(id);
      this.#removeFromStore(id);
    }
    this.#queuedIdsByThread.delete(threadId);
  }

  recordGroupPending(
    input: {
      roomId: string;
      memberId: string;
      wake: PersistedGroupWake;
      enqueuedAtMs?: number | undefined;
    },
    required = false,
  ): Promise<void> | undefined {
    if (this.#closed) return undefined;
    const key = `${input.roomId}:${input.memberId}`;
    const isResume = input.wake.restartResumeAttempt !== undefined;
    const map = isResume ? this.#groupResumePending : this.#groupPending;
    const seqMap = isResume ? this.#groupResumePendingSeq : this.#groupPendingSeq;
    seqMap.set(key, (seqMap.get(key) ?? 0) + 1);
    const existing = map.get(key);
    const record: GroupPendingRecord = {
      id: isResume
        ? (existing?.id ?? groupResumePendingRecordId(input.roomId, input.memberId))
        : (existing?.id ?? groupPendingRecordId(input.roomId, input.memberId)),
      kind: "group-pending",
      roomId: input.roomId,
      memberId: input.memberId,
      wake: structuredClone(input.wake),
      enqueuedAtMs: input.enqueuedAtMs ?? existing?.enqueuedAtMs ?? this.#now(),
    };
    map.set(key, record);
    const write = this.#saveToStore(record, required);
    if (!required || !write) return write;
    return write.catch((error: unknown) => {
      if (!this.#closed && map.get(key) === record) {
        if (existing) map.set(key, existing);
        else map.delete(key);
      }
      throw error;
    });
  }

  removeGroupPending(roomId: string, memberId: string, isResume?: boolean): void {
    if (this.#closed) return;
    const key = `${roomId}:${memberId}`;
    if (isResume !== true) {
      const existing = this.#groupPending.get(key);
      this.#groupPendingSeq.set(key, (this.#groupPendingSeq.get(key) ?? 0) + 1);
      this.#groupPending.delete(key);
      this.#removeFromStore(existing?.id ?? groupPendingRecordId(roomId, memberId));
    }
    if (isResume !== false) {
      const existingResume = this.#groupResumePending.get(key);
      this.#groupResumePendingSeq.set(key, (this.#groupResumePendingSeq.get(key) ?? 0) + 1);
      this.#groupResumePending.delete(key);
      this.#removeFromStore(existingResume?.id ?? groupResumePendingRecordId(roomId, memberId));
    }
  }

  removeGroupPendingByRoom(roomId: string): void {
    if (this.#closed) return;
    const prefix = `${roomId}:`;
    for (const [key, record] of this.#groupPending) {
      if (key.startsWith(prefix)) {
        this.#groupPendingSeq.set(key, (this.#groupPendingSeq.get(key) ?? 0) + 1);
        this.#groupPending.delete(key);
        this.#removeFromStore(record.id);
      }
    }
    for (const [key, record] of this.#groupResumePending) {
      if (key.startsWith(prefix)) {
        this.#groupResumePendingSeq.set(key, (this.#groupResumePendingSeq.get(key) ?? 0) + 1);
        this.#groupResumePending.delete(key);
        this.#removeFromStore(record.id);
      }
    }
  }

  promoteGroupPendingToFlight(input: {
    roomId: string;
    memberId: string;
    threadId: string;
    harnessId: string;
    turnId?: string | undefined;
    previousDeliveredSeq: number;
    wake: PersistedGroupWake;
    startedAtMs?: number | undefined;
    resumeAttemptCount?: number | undefined;
    waitingForInteraction?: boolean | undefined;
  }): void {
    if (this.#closed) return;
    const key = `${input.roomId}:${input.memberId}`;
    const isResume = input.wake.restartResumeAttempt !== undefined;
    const existingResume = this.#groupResumePending.get(key);
    const existingFollowUp = this.#groupPending.get(key);
    const removeResume =
      isResume ||
      (existingResume !== undefined && existingResume.wake.wakeId === input.wake.wakeId);
    const removeFollowUp =
      !isResume ||
      (existingFollowUp !== undefined && existingFollowUp.wake.wakeId === input.wake.wakeId);
    let resumeSeq: number | undefined;
    if (removeResume) {
      resumeSeq = (this.#groupResumePendingSeq.get(key) ?? 0) + 1;
      this.#groupResumePendingSeq.set(key, resumeSeq);
      this.#groupResumePending.delete(key);
    }
    let followUpSeq: number | undefined;
    if (removeFollowUp) {
      followUpSeq = (this.#groupPendingSeq.get(key) ?? 0) + 1;
      this.#groupPendingSeq.set(key, followUpSeq);
      this.#groupPending.delete(key);
    }
    const record = this.#buildGroupFlightRecord(input);
    this.#groupFlights.set(key, record);
    const write = this.#saveToStore(record, true);
    if (!write) return;
    void write.then(
      () => {
        if (this.#closed) return;
        if (removeResume && this.#groupResumePendingSeq.get(key) === resumeSeq) {
          this.#removeFromStore(
            existingResume?.id ?? groupResumePendingRecordId(input.roomId, input.memberId),
          );
        }
        if (removeFollowUp && this.#groupPendingSeq.get(key) === followUpSeq) {
          this.#removeFromStore(
            existingFollowUp?.id ?? groupPendingRecordId(input.roomId, input.memberId),
          );
        }
      },
      (error: unknown) => this.#diagnose(error),
    );
  }

  recordGroupFlight(input: {
    roomId: string;
    memberId: string;
    threadId: string;
    harnessId: string;
    turnId?: string | undefined;
    previousDeliveredSeq: number;
    wake: PersistedGroupWake;
    startedAtMs?: number | undefined;
    resumeAttemptCount?: number | undefined;
    waitingForInteraction?: boolean | undefined;
  }): void {
    if (this.#closed) return;
    const key = `${input.roomId}:${input.memberId}`;
    const record = this.#buildGroupFlightRecord(input);
    this.#groupFlights.set(key, record);
    this.#saveToStore(record);
  }

  #buildGroupFlightRecord(input: {
    roomId: string;
    memberId: string;
    threadId: string;
    harnessId: string;
    turnId?: string | undefined;
    previousDeliveredSeq: number;
    wake: PersistedGroupWake;
    startedAtMs?: number | undefined;
    resumeAttemptCount?: number | undefined;
    waitingForInteraction?: boolean | undefined;
  }): GroupFlightRecord {
    return {
      id: groupFlightRecordId(input.roomId, input.memberId),
      kind: "group-flight",
      roomId: input.roomId,
      memberId: input.memberId,
      threadId: input.threadId,
      harnessId: input.harnessId,
      ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
      previousDeliveredSeq: input.previousDeliveredSeq,
      wake: structuredClone(input.wake),
      startedAtMs: input.startedAtMs ?? this.#now(),
      resumeAttemptCount: input.resumeAttemptCount ?? 0,
      ...(input.waitingForInteraction ? { waitingForInteraction: true } : {}),
    };
  }

  updateGroupFlightTurnId(roomId: string, memberId: string, turnId: string): void {
    if (this.#closed) return;
    const key = `${roomId}:${memberId}`;
    const existing = this.#groupFlights.get(key);
    if (!existing || existing.turnId === turnId) return;
    const updated: GroupFlightRecord = { ...existing, turnId };
    this.#groupFlights.set(key, updated);
    this.#saveToStore(updated);
  }

  removeGroupFlight(roomId: string, memberId: string): void {
    if (this.#closed) return;
    const key = `${roomId}:${memberId}`;
    this.#groupFlights.delete(key);
    this.#removeFromStore(groupFlightRecordId(roomId, memberId));
  }

  removeGroupFlightsByRoom(roomId: string): void {
    if (this.#closed) return;
    const prefix = `${roomId}:`;
    for (const [key, record] of this.#groupFlights) {
      if (key.startsWith(prefix)) {
        this.#groupFlights.delete(key);
        this.#removeFromStore(record.id);
      }
    }
  }

  async hasGroupFlightForThread(threadId: string): Promise<boolean> {
    if (this.#closed) return false;
    for (const flight of this.#groupFlights.values()) {
      if (flight.threadId === threadId) return true;
    }
    if (this.#store?.hasGroupFlightForThread) {
      return await this.#store.hasGroupFlightForThread(threadId);
    }
    return false;
  }

  setWaitingForInteraction(threadId: string, waiting: boolean): void {
    if (this.#closed) return;
    const standalone = this.#standaloneFlights.get(threadId);
    if (standalone && Boolean(standalone.waitingForInteraction) !== waiting) {
      const updated: StandaloneFlightRecord = { ...standalone };
      if (waiting) updated.waitingForInteraction = true;
      else delete updated.waitingForInteraction;
      this.#standaloneFlights.set(threadId, updated);
      this.#saveToStore(updated);
    }
    for (const [key, flight] of this.#groupFlights) {
      if (flight.threadId !== threadId) continue;
      if (Boolean(flight.waitingForInteraction) === waiting) continue;
      const updated: GroupFlightRecord = { ...flight };
      if (waiting) updated.waitingForInteraction = true;
      else delete updated.waitingForInteraction;
      this.#groupFlights.set(key, updated);
      this.#saveToStore(updated);
    }
  }

  cancelByThread(threadId: string, expectedTurnId?: string): void {
    if (this.#closed) return;
    let removedAny = expectedTurnId === undefined;
    const standalone = this.#standaloneFlights.get(threadId);
    if (
      expectedTurnId === undefined ||
      (standalone !== undefined && standalone.turnId === expectedTurnId)
    ) {
      this.#standaloneFlights.delete(threadId);
      this.#removeFromStore(standaloneFlightRecordId(threadId));
      removedAny = true;
    }
    for (const [key, flight] of this.#groupFlights) {
      if (flight.threadId !== threadId) continue;
      if (expectedTurnId !== undefined && flight.turnId !== expectedTurnId) continue;
      this.#groupFlights.delete(key);
      this.#removeFromStore(flight.id);
      removedAny = true;
    }
    if (removedAny) {
      this.#pendingResumes.delete(threadId);
    }
  }

  /** Clears in-memory references without deleting persisted records so the next Host adopts them. */
  close(): void {
    this.#closed = true;
    this.#standaloneFlights.clear();
    this.#groupFlights.clear();
    this.#groupPending.clear();
    this.#groupPendingSeq.clear();
    this.#groupResumePending.clear();
    this.#groupResumePendingSeq.clear();
    this.#queuedIdsByThread.clear();
    this.#queuedRecordsById.clear();
    this.#confirmedSubmittedTurnIds.clear();
    this.#queuedTimestamps.clear();
    this.#pendingResumes.clear();
  }

  async flush(): Promise<void> {
    await Promise.allSettled([...this.#writesById.values()]);
  }

  #saveStandaloneQueuedFromState(id: string): void {
    const store = this.#store;
    if (!store) return;
    void this.#enqueueWrite(id, async () => {
      if (this.#closed) return;
      const current = this.#queuedRecordsById.get(id);
      if (!current) return;
      const confirmedTurnId = this.#confirmedSubmittedTurnIds.get(id);
      const toSave: StandaloneQueuedRecord = { ...current };
      if (confirmedTurnId !== undefined) toSave.submittedTurnId = confirmedTurnId;
      else delete toSave.submittedTurnId;
      await store.save(structuredClone(toSave));
    });
  }

  #saveToStore(record: RestartTaskRecord, required = false): Promise<void> | undefined {
    const store = this.#store;
    if (!store) return undefined;
    return this.#enqueueWrite(record.id, () => store.save(structuredClone(record)), required);
  }

  #removeFromStore(id: string): void {
    const store = this.#store;
    if (!store) return;
    this.#enqueueWrite(id, () => store.remove(id));
  }

  #enqueueWrite(id: string, operation: () => Promise<void>, required = false): Promise<void> {
    const previous = this.#writesById.get(id) ?? Promise.resolve();
    const raw = previous.catch(() => undefined).then(operation);
    const settled = raw.catch((error: unknown) => this.#diagnose(error));
    this.#writesById.set(id, settled);
    void settled.finally(() => {
      if (this.#writesById.get(id) === settled) this.#writesById.delete(id);
    });
    return required ? raw : settled;
  }
}
