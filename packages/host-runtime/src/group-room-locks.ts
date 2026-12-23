import { GroupWakeSuperseded } from "./group-native-turns.js";

interface RoomControl {
  controls: number;
  interrupt?: (control: Promise<unknown>) => void;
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

  run<T>(roomId: string, mode: "normal" | "control", work: () => Promise<T>): Promise<T> {
    const room: RoomControl = this.#rooms.get(roomId) ?? { controls: 0 };
    const result = (this.locks.get(roomId) ?? Promise.resolve()).catch(() => undefined).then(work);
    this.locks.set(roomId, result);
    this.#rooms.set(roomId, room);
    if (mode === "control") {
      // Only preempt the wait. Stop/pause, like every other write, still owns its turn in the lock.
      room.controls++;
      room.interrupt?.(result);
    }
    const clean = () => {
      if (mode === "control") room.controls--;
      if (this.locks.get(roomId) === result) {
        this.locks.delete(roomId);
        this.#rooms.delete(roomId);
      }
    };
    void result.then(clean, clean);
    return result;
  }

  /** The in-lock caller can return early, but Turn completion still needs the native receipt. */
  async steer(
    roomId: string,
    submit: (beforeSend: () => void) => Promise<SteerResult>,
    releaseWait: () => void,
    recoverRefusal: () => Promise<void>,
  ): Promise<SteerResult> {
    const room = this.#rooms.get(roomId);
    if (!room || room.controls > 0) return false;
    const interrupted = Promise.withResolvers<{ control: Promise<unknown> }>();
    let sent = false;
    const interrupt = (control: Promise<unknown>) => interrupted.resolve({ control });
    room.interrupt = interrupt;
    let receipt: Promise<SteerResult>;
    let control: Promise<unknown>;
    try {
      receipt = submit(() => {
        // Capability checks and transport queues can outlive the lock.
        if (room.interrupt !== interrupt || room.controls > 0) throw new GroupWakeSuperseded();
        sent = true;
      });
      const first = await Promise.race([receipt, interrupted.promise]);
      if (typeof first !== "object") return first;
      if (!sent) return false;
      control = first.control;
    } finally {
      delete room.interrupt;
    }

    releaseWait();
    const result = await receipt;
    if (result === false) {
      // A failed control left the queue intact. Restore only an explicitly refused input.
      try {
        await control;
      } catch {
        await recoverRefusal();
      }
    }
    return result;
  }
}
