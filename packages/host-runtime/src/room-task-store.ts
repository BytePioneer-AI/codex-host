import { randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { roomTaskSchema, roomTasksResultSchema, type RoomTask } from "@codexhost/shared-contracts";

import { DelegationControlError } from "./delegation-types.js";

/** Switch to v2 on first archival so a v1 writer cannot silently discard the archive. */
export const ROOM_TASK_STORE_FORMAT = 2;
const archiveSchema = roomTaskSchema.array();

export interface RoomTaskState {
  roomId: string;
  revision: number;
  tasks: RoomTask[];
  archivedTasks: RoomTask[];
  /** The file was written by a newer release; this release must not overwrite it. */
  newerFormat: boolean;
}

/**
 * One JSON file per room, published by temp file + rename so a crash leaves either the old or the
 * new revision. Every operation on a room runs inside `withRoom`, which serializes callers in this
 * process; the shared Host is the single writer for its data directory.
 */
// Several Hosts in one process (Remote Control sessions) open the same directory, so the
// queues belong to the directory rather than to one store instance.
const QUEUES = new Map<string, Map<string, Promise<unknown>>>();
/** Not a room ID (those are UUIDs): serializes claim changes with cross-room claim checks. */
const CLAIMS = "\u0000claims";

export class RoomTaskStore {
  readonly #queues: Map<string, Promise<unknown>>;

  constructor(private readonly directory: string) {
    const resolved = path.resolve(directory);
    const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    let queues = QUEUES.get(key);
    if (!queues) QUEUES.set(key, (queues = new Map()));
    this.#queues = queues;
  }

  /** Runs `operation` while no other claim change or cross-room claim check runs. */
  withClaims<T>(operation: () => Promise<T>): Promise<T> {
    return this.withRoom(CLAIMS, operation);
  }

  // The packaged launcher filters inherited environment settings. A local marker also
  // works across restarts without broadening the launcher's environment allowlist.
  async readOnly(): Promise<boolean> {
    try {
      await lstat(path.join(this.directory, "READ_ONLY"));
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== "ENOENT";
    }
  }

  withRoom<T>(roomId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.#queues.get(roomId) ?? Promise.resolve();
    const next = previous.then(operation, operation);
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    this.#queues.set(roomId, settled);
    void settled.then(() => {
      if (this.#queues.get(roomId) === settled) this.#queues.delete(roomId);
    });
    return next;
  }

  async load(roomId: string): Promise<RoomTaskState> {
    let text: string;
    try {
      text = await readFile(this.#file(roomId), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { roomId, revision: 0, tasks: [], archivedTasks: [], newerFormat: false };
      }
      throw error;
    }
    // A corrupt file is an error, not an empty list: resetting it would drop history and revisions.
    const file = JSON.parse(text) as { formatVersion?: unknown } & Record<string, unknown>;
    const format = file.formatVersion;
    if (typeof format !== "number" || !Number.isInteger(format) || format < 1) {
      throw new DelegationControlError("INTERNAL_ERROR", "Room task store has no valid format");
    }
    const hasArchive = format === ROOM_TASK_STORE_FORMAT && file.archivedTasks !== undefined;
    const newerFormat = format !== 1 && !hasArchive;
    const parsed = roomTasksResultSchema.safeParse({
      roomId: file.roomId,
      revision: file.revision,
      readOnly: newerFormat,
      tasks: file.tasks,
    });
    if (!parsed.success) {
      if (newerFormat) {
        throw new DelegationControlError("UNSUPPORTED", "Room tasks require a newer release");
      }
      throw parsed.error;
    }
    if (parsed.data.roomId !== roomId) {
      throw new DelegationControlError("INTERNAL_ERROR", "Room task store belongs to another room");
    }
    return {
      roomId,
      revision: parsed.data.revision,
      tasks: parsed.data.tasks,
      archivedTasks: hasArchive ? archiveSchema.parse(file.archivedTasks) : [],
      newerFormat,
    };
  }

  async save(state: RoomTaskState): Promise<void> {
    if (state.newerFormat) {
      throw new DelegationControlError("FORBIDDEN", "Room tasks were written by a newer release");
    }
    // Validate before publishing so an invalid state never reaches disk.
    roomTasksResultSchema.parse({
      roomId: state.roomId,
      revision: state.revision,
      readOnly: false,
      tasks: state.tasks,
    });
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const target = this.#file(state.roomId);
    const temporary = `${target}.${randomBytes(6).toString("hex")}.tmp`;
    const body = {
      ...(state.archivedTasks.length
        ? {
            formatVersion: ROOM_TASK_STORE_FORMAT,
            archivedTasks: archiveSchema.parse(state.archivedTasks),
          }
        : { formatVersion: 1 }),
      roomId: state.roomId,
      revision: state.revision,
      tasks: state.tasks,
    };
    try {
      await writeFile(temporary, `${JSON.stringify(body)}\n`, { mode: 0o600, flag: "wx" });
      await rename(temporary, target);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  #file(roomId: string): string {
    // Room IDs are validated UUIDs by the params schema before reaching the store.
    if (!/^[0-9a-f-]{36}$/iu.test(roomId)) {
      throw new DelegationControlError("INVALID_ARGUMENT", "Room tasks require a local room ID");
    }
    return path.join(this.directory, `${roomId}.json`);
  }
}
