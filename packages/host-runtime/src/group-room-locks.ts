import { GroupWakeSuperseded } from "./group-native-turns.js";

interface RoomControl {
  controls: number;
  interrupt?: () => void;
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
      room.interrupt?.();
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

  /** Called under the room lock, after reserving the sequence and checking Turn ownership. */
  async steer(
    roomId: string,
    submit: (beforeSend: () => void) => Promise<SteerResult>,
  ): Promise<SteerResult> {
    const room = this.#rooms.get(roomId);
    if (!room || room.controls > 0) return false;
    const interrupted = Promise.withResolvers<SteerResult>();
    let sent = false;
    const interrupt = () => interrupted.resolve(sent ? "unconfirmed" : false);
    room.interrupt = interrupt;
    try {
      const receipt = submit(() => {
        // An async capability check can outlive the lock. Never send a released reservation.
        if (room.interrupt !== interrupt || room.controls > 0) throw new GroupWakeSuperseded();
        sent = true;
      });
      return await Promise.race([receipt, interrupted.promise]);
    } finally {
      delete room.interrupt;
    }
  }
}
