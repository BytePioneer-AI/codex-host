import { randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { roomTasksResultSchema, type RoomTask } from "@codexhost/shared-contracts";

import { DelegationControlError } from "./delegation-types.js";

/** On-disk layout written by this release. A newer layout is served read-only, never rewritten. */
export const ROOM_TASK_STORE_FORMAT = 1;

export interface RoomTaskState {
  roomId: string;
  revision: number;
  tasks: RoomTask[];
  /** The file was written by a newer release; this release must not overwrite it. */
  newerFormat: boolean;
}

/**
 * One JSON file per room, published by temp file + rename so a crash leaves either the old or the
 * new revision. Every operation on a room runs inside `withRoom`, which serializes callers in this
 * process; the shared Host is the single writer for its data directory.
 */
export class RoomTaskStore {
  readonly #queues = new Map<string, Promise<unknown>>();

  constructor(private readonly directory: string) {}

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
        return { roomId, revision: 0, tasks: [], newerFormat: false };
      }
      throw error;
    }
    // A corrupt file is an error, not an empty list: resetting it would drop history and revisions.
    const file = JSON.parse(text) as { formatVersion?: unknown } & Record<string, unknown>;
    const format = file.formatVersion;
    if (typeof format !== "number" || !Number.isInteger(format) || format < 1) {
      throw new DelegationControlError("INTERNAL_ERROR", "Room task store has no valid format");
    }
    if (format > ROOM_TASK_STORE_FORMAT) {
      const revision = typeof file.revision === "number" ? file.revision : 0;
      // Only the fields this release understands are surfaced; the file stays untouched.
      const parsed = roomTasksResultSchema.safeParse({
        roomId,
        revision,
        readOnly: true,
        tasks: file.tasks,
      });
      return {
        roomId,
        revision,
        tasks: parsed.success ? parsed.data.tasks : [],
        newerFormat: true,
      };
    }
    const parsed = roomTasksResultSchema.parse({
      roomId: file.roomId,
      revision: file.revision,
      readOnly: false,
      tasks: file.tasks,
    });
    if (parsed.roomId !== roomId) {
      throw new DelegationControlError("INTERNAL_ERROR", "Room task store belongs to another room");
    }
    return { roomId, revision: parsed.revision, tasks: parsed.tasks, newerFormat: false };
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
      formatVersion: ROOM_TASK_STORE_FORMAT,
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
