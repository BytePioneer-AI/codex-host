import { GroupWakeSuperseded } from "./group-native-turns.js";

interface RoomControl {
  controls: number;
  interrupt?: (stopped: Promise<boolean>) => void;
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
    const room: RoomControl = this.#rooms.get(roomId) ?? { controls: 0 };
    const result = (this.locks.get(roomId) ?? Promise.resolve()).catch(() => undefined).then(work);
    this.locks.set(roomId, result);
    this.#rooms.set(roomId, room);
    if (mode !== "normal") {
      // Only preempt the wait. Stop/pause, like every other write, still owns its turn in the lock.
      room.controls++;
      room.interrupt?.(
        result.then(
          () => mode === "stop",
          () => false,
        ),
      );
    }
    const clean = () => {
      if (mode !== "normal") room.controls--;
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
    submit: (beforeSend: (viaPeer: boolean) => void) => Promise<SteerResult>,
    releaseWait: () => void,
    recoverRefusal: () => Promise<void>,
  ): Promise<SteerResult> {
    const room = this.#rooms.get(roomId);
    if (!room || room.controls > 0) return false;
    const interrupted = Promise.withResolvers<{ stopped: Promise<boolean> }>();
    let sent = false;
    const interrupt = (stopped: Promise<boolean>) => interrupted.resolve({ stopped });
    room.interrupt = interrupt;
    let receipt: Promise<SteerResult>;
    let stopped: Promise<boolean>;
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
      if (typeof first !== "object") return first;
      if (!sent) return false;
      stopped = first.stopped;
    } finally {
      delete room.interrupt;
    }

    releaseWait();
    const result = await receipt;
    // Pausing retains human messages. A successful Stop clears every trigger.
    if (result === false && !(await stopped)) await recoverRefusal();
    return result;
  }
}
