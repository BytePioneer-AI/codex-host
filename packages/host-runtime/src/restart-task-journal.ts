import { createHash, randomBytes } from "node:crypto";
import { link, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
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
  enqueuedAtMs: number;
}

export interface PersistedGroupWake {
  roomId: string;
  memberId: string;
  senderMemberId?: string | undefined;
  epoch: number;
  hop: number;
  relayGeneration: number;
  triggerSeq?: number | undefined;
  restartResumeAttempt?: number | undefined;
  restartPreviousDeliveredSeq?: number | undefined;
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
}

interface JournalFile {
  formatVersion: 1;
  owner: Owner;
  record: RestartTaskRecord;
}

const RECORD_SUFFIX = ".json";
const CLAIM_MARKER = ".claim-";
const BOOT_TOLERANCE_SECONDS = 5;
const RECORD_ID = /^[A-Za-z0-9_-]{1,128}$/u;

const sha256Prefix = (value: string) =>
  createHash("sha256").update(value, "utf8").digest("hex").slice(0, 32);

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

export function defaultRestartTaskJournalDirectory(environment: NodeJS.ProcessEnv): string {
  return path.join(codexhostDataDirectory(environment), "inflight-tasks");
}

function currentOwner(): Owner {
  return { pid: process.pid, boot: Math.round(Date.now() / 1_000 - os.uptime()) };
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function ownerAlive(owner: Owner, self: Owner): boolean {
  if (Math.abs(owner.boot - self.boot) > BOOT_TOLERANCE_SECONDS) return false;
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
    typeof value.roomId === "string" &&
    typeof value.memberId === "string" &&
    optionalString(value.senderMemberId) &&
    Number.isSafeInteger(value.epoch) &&
    Number.isSafeInteger(value.hop) &&
    (value.hop as number) >= 0 &&
    Number.isSafeInteger(value.relayGeneration) &&
    optionalNonNegativeInt(value.triggerSeq) &&
    optionalNonNegativeInt(value.restartResumeAttempt) &&
    optionalNonNegativeInt(value.restartPreviousDeliveredSeq)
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
    !Number.isFinite(owner.boot) ||
    !isValidRecord(value.record)
  ) {
    throw new Error("unrecognized inflight task record");
  }
  return value as JournalFile;
}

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
    const adopted: RestartTaskRecord[] = [];
    for (const name of names) {
      const claimAt = name.indexOf(CLAIM_MARKER);
      const isRecord = claimAt < 0 && name.endsWith(RECORD_SUFFIX);
      const claimer =
        claimAt >= 0 ? Number(name.slice(claimAt + CLAIM_MARKER.length).split(".")[0]) : NaN;
      if (!isRecord && !(Number.isSafeInteger(claimer) && !processAlive(claimer))) continue;
      const record = await this.#adoptFile(name, filter).catch((error: unknown) => {
        this.#diagnose(error);
        return undefined;
      });
      if (record) adopted.push(record);
    }
    return adopted;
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

  async #adoptFile(
    name: string,
    filter?: (record: RestartTaskRecord) => boolean,
  ): Promise<RestartTaskRecord | undefined> {
    const source = path.join(this.#directory, name);
    let text: string;
    let parsed: JournalFile;
    try {
      text = await readFile(source, "utf8");
      parsed = parseJournalFile(text);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      await rename(source, `${source}.${Date.now()}.invalid`).catch(() => undefined);
      throw new Error(`Set aside unreadable inflight task record ${name}: ${String(error)}`);
    }
    if (name.endsWith(RECORD_SUFFIX) && ownerAlive(parsed.owner, this.#owner)) return undefined;
    if (filter && !filter(parsed.record)) return undefined;
    const claim = `${this.#recordPath(parsed.record.id)}${CLAIM_MARKER}${this.#owner.pid}.${randomBytes(4).toString("hex")}`;
    try {
      await rename(source, claim);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    if ((await readFile(claim, "utf8").catch(() => undefined)) !== text) {
      await link(claim, source).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
      await rm(claim, { force: true });
      return undefined;
    }
    await this.save(parsed.record);
    await rm(claim, { force: true });
    return parsed.record;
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
  readonly #queuedIdsByThread = new Map<string, Set<string>>();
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
    const now = this.#now();
    for (const raw of records) {
      const record = structuredClone(raw);
      const expired = now - recordTimestampMs(record) > this.#maxAgeMs;
      const attemptExceeded =
        (record.kind === "standalone-flight" || record.kind === "group-flight") &&
        record.resumeAttemptCount >= this.#maxResumeAttempts;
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
        this.#queuedTimestamps.set(record.id, record.enqueuedAtMs);
      } else if (record.kind === "group-flight") {
        empty.groupFlights.push(record);
        this.#markResuming(record.threadId);
      } else {
        empty.groupPending.push(record);
      }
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

  removeStandaloneFlight(threadId: string): void {
    if (this.#closed) return;
    this.#standaloneFlights.delete(threadId);
    this.#removeFromStore(standaloneFlightRecordId(threadId));
  }

  syncStandaloneQueue(input: {
    threadId: string;
    harnessId: string;
    isOfficial: boolean;
    cwd: string;
    paused: boolean;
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
    if (input.paused || input.items.length === 0) {
      for (const id of previousIds) {
        this.#queuedTimestamps.delete(id);
        this.#removeFromStore(id);
      }
      this.#queuedIdsByThread.delete(input.threadId);
      return;
    }
    const nextIds = new Set<string>();
    const now = this.#now();
    input.items.forEach((item, queueIndex) => {
      const id = standaloneQueuedRecordId(input.threadId, item.id);
      nextIds.add(id);
      const enqueuedAtMs = this.#queuedTimestamps.get(id) ?? now;
      this.#queuedTimestamps.set(id, enqueuedAtMs);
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
        queueIndex,
        enqueuedAtMs,
      };
      this.#saveToStore(record);
    });
    for (const oldId of previousIds) {
      if (!nextIds.has(oldId)) {
        this.#queuedTimestamps.delete(oldId);
        this.#removeFromStore(oldId);
      }
    }
    this.#queuedIdsByThread.set(input.threadId, nextIds);
  }

  removeStandaloneQueued(threadId: string): void {
    if (this.#closed) return;
    const previousIds = this.#queuedIdsByThread.get(threadId);
    if (!previousIds) return;
    for (const id of previousIds) {
      this.#queuedTimestamps.delete(id);
      this.#removeFromStore(id);
    }
    this.#queuedIdsByThread.delete(threadId);
  }

  recordGroupPending(input: {
    roomId: string;
    memberId: string;
    wake: PersistedGroupWake;
    enqueuedAtMs?: number | undefined;
  }): void {
    if (this.#closed) return;
    const key = `${input.roomId}:${input.memberId}`;
    const existing = this.#groupPending.get(key);
    const record: GroupPendingRecord = {
      id: groupPendingRecordId(input.roomId, input.memberId),
      kind: "group-pending",
      roomId: input.roomId,
      memberId: input.memberId,
      wake: structuredClone(input.wake),
      enqueuedAtMs: input.enqueuedAtMs ?? existing?.enqueuedAtMs ?? this.#now(),
    };
    this.#groupPending.set(key, record);
    this.#saveToStore(record);
  }

  removeGroupPending(roomId: string, memberId: string): void {
    if (this.#closed) return;
    const key = `${roomId}:${memberId}`;
    this.#groupPending.delete(key);
    this.#removeFromStore(groupPendingRecordId(roomId, memberId));
  }

  removeGroupPendingByRoom(roomId: string): void {
    if (this.#closed) return;
    const prefix = `${roomId}:`;
    for (const [key, record] of this.#groupPending) {
      if (key.startsWith(prefix)) {
        this.#groupPending.delete(key);
        this.#removeFromStore(record.id);
      }
    }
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
    const record: GroupFlightRecord = {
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
    this.#groupFlights.set(key, record);
    this.#saveToStore(record);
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

  cancelByThread(threadId: string): void {
    if (this.#closed) return;
    this.#pendingResumes.delete(threadId);
    this.removeStandaloneFlight(threadId);
    for (const [key, flight] of this.#groupFlights) {
      if (flight.threadId === threadId) {
        this.#groupFlights.delete(key);
        this.#removeFromStore(flight.id);
      }
    }
  }

  /** Clears in-memory references without deleting persisted records so the next Host adopts them. */
  close(): void {
    this.#closed = true;
    this.#standaloneFlights.clear();
    this.#groupFlights.clear();
    this.#groupPending.clear();
    this.#queuedIdsByThread.clear();
    this.#queuedTimestamps.clear();
    this.#pendingResumes.clear();
  }

  async flush(): Promise<void> {
    await Promise.allSettled([...this.#writesById.values()]);
  }

  #saveToStore(record: RestartTaskRecord): void {
    const store = this.#store;
    if (!store) return;
    this.#enqueueWrite(record.id, () => store.save(structuredClone(record)));
  }

  #removeFromStore(id: string): void {
    const store = this.#store;
    if (!store) return;
    this.#enqueueWrite(id, () => store.remove(id));
  }

  #enqueueWrite(id: string, operation: () => Promise<void>): void {
    const previous = this.#writesById.get(id) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(operation)
      .catch((error: unknown) => this.#diagnose(error));
    this.#writesById.set(id, next);
    void next.finally(() => {
      if (this.#writesById.get(id) === next) this.#writesById.delete(id);
    });
  }
}
