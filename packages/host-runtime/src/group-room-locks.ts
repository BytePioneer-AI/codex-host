import { GroupWakeSuperseded } from "./group-native-turns.js";

interface RoomControl {
  controls: number;
  interrupt?: () => void;
  readonly recoveries: Set<{ memberId: string }>;
}

type SteerResult = boolean | "unconfirmed";

type LockMap = Map<string, Promise<unknown>>;

// Remote Control clients already share their write queue. Scope interruption to exactly
// that queue: clients of a different Host can have identical room IDs.
const sharedControls = new WeakMap<LockMap, Map<string, RoomControl>>();

export class GroupRoomLocks {
  readonly #rooms: Map<string, RoomControl>;

  constructor(private readonly locks: LockMap = new Map()) {
    this.#rooms = sharedControls.get(locks) ?? new Map();
    sharedControls.set(locks, this.#rooms);
  }

  run<T>(roomId: string, mode: "normal" | "pause" | "stop", work: () => Promise<T>): Promise<T> {
    const room: RoomControl = this.#rooms.get(roomId) ?? { controls: 0, recoveries: new Set() };
    const result = (this.locks.get(roomId) ?? Promise.resolve()).catch(() => undefined).then(work);
    this.locks.set(roomId, result);
    this.#rooms.set(roomId, room);
    if (mode !== "normal") {
      // Only preempt the wait. Stop/pause, like every other write, still owns its turn in the lock.
      room.controls++;
      room.interrupt?.();
    }
    const clean = (success: boolean) => {
      if (mode !== "normal") room.controls--;
      if (success && mode === "stop") room.recoveries.clear();
      if (this.locks.get(roomId) === result) this.locks.delete(roomId);
      this.#discardIdle(roomId, room);
    };
    void result.then(
      () => clean(true),
      () => clean(false),
    );
    return result;
  }

  #discardIdle(roomId: string, room: RoomControl) {
    if (!room.recoveries.size && !this.locks.has(roomId) && this.#rooms.get(roomId) === room)
      this.#rooms.delete(roomId);
  }

  /** Cancel only potential retries. A late acceptance still contributes to reply validation. */
  cancelRecoveries(roomId: string, memberIds: ReadonlySet<string> | null) {
    const pending = this.#rooms.get(roomId)?.recoveries;
    if (!pending) return;
    for (const entry of pending) {
      if (memberIds === null || memberIds.has(entry.memberId)) pending.delete(entry);
    }
  }

  /** The in-lock caller can return early, but Turn completion still needs the native receipt. */
  async steer(
    roomId: string,
    memberId: string,
    submit: (beforeSend: (viaPeer: boolean) => void) => Promise<SteerResult>,
    releaseWait: () => void,
    recoverRefusal: () => Promise<void>,
  ): Promise<SteerResult> {
    const room = this.#rooms.get(roomId);
    if (!room || room.controls > 0) return false;
    const interrupted = Promise.withResolvers<"interrupted">();
    let sent = false;
    const interrupt = () => interrupted.resolve("interrupted");
    room.interrupt = interrupt;
    let receipt: Promise<SteerResult>;
    try {
      receipt = submit((viaPeer) => {
        // Capability checks and transport queues can outlive the lock.
        if (room.interrupt !== interrupt || room.controls > 0) throw new GroupWakeSuperseded();
        sent = true;
        // The Web bridge still has to check the remote Turn. It cannot tell the room
        // exactly when its peer write starts, so keep that handoff ordered with controls.
        if (viaPeer) delete room.interrupt;
      });
      const first = await Promise.race([receipt, interrupted.promise]);
      if (first !== "interrupted") return first;
      if (!sent) return false;
    } finally {
      delete room.interrupt;
    }

    const retry = { memberId };
    room.recoveries.add(retry);
    releaseWait();
    try {
      const result = await receipt;
      if (result === false) {
        // Check under the same lock as queue cancellation and Stop. Either can win
        // after refusal arrives but before restoration acquires the room.
        await this.run(roomId, "normal", async () => {
          if (room.recoveries.delete(retry)) await recoverRefusal();
        });
      }
      return result;
    } finally {
      room.recoveries.delete(retry);
      this.#discardIdle(roomId, room);
    }
  }
}
