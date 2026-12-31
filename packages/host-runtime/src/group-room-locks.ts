import type { GroupRoom } from "@codexhost/shared-contracts";
import { GroupWakeSuperseded } from "./group-native-turns.js";

interface ActiveLocalSteer {
  readonly memberId: string;
  readonly seq: number;
  readonly stopEpoch: number;
  sent: boolean;
  recoveryCancelled: boolean;
  invalidated: boolean;
  rebound: boolean;
  deleted: boolean;
  readonly interrupt: () => void;
}

interface RoomControl {
  controls: number;
  stopEpoch: number;
  readonly interrupts: Set<() => void>;
  readonly activeLocalSteers: Set<ActiveLocalSteer>;
  readonly recoveries: Set<{ memberId: string }>;
}

export interface LocalSteerLock {
  readonly roomId: string;
  readonly memberId: string;
  readonly seq: number;
  readonly stopEpoch: number;
  readonly interrupted: Promise<"interrupted">;
  isInterrupted(): boolean;
  wasStopped(): boolean;
  wasRebound(): boolean;
  wasDeleted(): boolean;
  isRecoveryCancelled(): boolean;
  markSent(): void;
  releaseInterrupt(): void;
  finish(): void;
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
    const room: RoomControl = this.#rooms.get(roomId) ?? {
      controls: 0,
      stopEpoch: 0,
      interrupts: new Set(),
      activeLocalSteers: new Set(),
      recoveries: new Set(),
    };
    const result = (this.locks.get(roomId) ?? Promise.resolve()).catch(() => undefined).then(work);
    this.locks.set(roomId, result);
    this.#rooms.set(roomId, room);
    if (mode !== "normal") {
      // Only preempt the wait. Stop/pause, like every other write, still owns its turn in the lock.
      room.controls++;
      for (const interrupt of [...room.interrupts]) interrupt();
    }
    const clean = (success: boolean) => {
      if (mode !== "normal") room.controls--;
      if (success && mode === "stop") {
        room.stopEpoch++;
        room.recoveries.clear();
      }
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
    if (
      !room.recoveries.size &&
      !room.interrupts.size &&
      !room.activeLocalSteers.size &&
      !this.locks.has(roomId) &&
      this.#rooms.get(roomId) === room
    )
      this.#rooms.delete(roomId);
  }

  /** Cancel only potential retries. A late acceptance still contributes to reply validation. */
  cancelRecoveries(roomId: string, memberIds: ReadonlySet<string> | null) {
    const room = this.#rooms.get(roomId);
    if (!room) return;
    for (const entry of room.recoveries) {
      if (memberIds === null || memberIds.has(entry.memberId)) room.recoveries.delete(entry);
    }
    for (const entry of room.activeLocalSteers) {
      if (memberIds === null || memberIds.has(entry.memberId)) entry.recoveryCancelled = true;
    }
  }

  /**
   * Revoke unsent local steers and cancel recovery eligibility when a room is deleted or a member
   * is deactivated or rebound across any client sharing this room lock queue. Already-sent native
   * requests remain able to settle their receipts for reply validation.
   */
  invalidateLocalSteers(
    roomId: string,
    memberIds: ReadonlySet<string> | null,
    options?: {
      readonly rebind?: boolean;
      readonly deleted?: boolean;
      readonly cancelRecovery?: boolean;
    },
  ) {
    const room = this.#rooms.get(roomId);
    if (!room) return;
    for (const entry of room.recoveries) {
      if (memberIds === null || memberIds.has(entry.memberId)) room.recoveries.delete(entry);
    }
    const cancelRecovery = options?.cancelRecovery !== false;
    for (const entry of [...room.activeLocalSteers]) {
      if (memberIds !== null && !memberIds.has(entry.memberId)) continue;
      entry.invalidated = true;
      if (cancelRecovery) entry.recoveryCancelled = true;
      if (options?.rebind) entry.rebound = true;
      if (options?.deleted) entry.deleted = true;
      if (!entry.sent) entry.interrupt();
    }
  }

  /** Hide in-flight unconfirmed local steer reservations from wire snapshots without mutating disk state. */
  maskPendingSteerSeqs(room: GroupRoom): GroupRoom {
    const active = this.#rooms.get(room.roomId)?.activeLocalSteers;
    if (!active || active.size === 0) return room;
    let maskedByMember: Map<string, Set<number>> | undefined;
    for (const entry of active) {
      let seqs = maskedByMember?.get(entry.memberId);
      if (!seqs) {
        seqs = new Set<number>();
        (maskedByMember ??= new Map()).set(entry.memberId, seqs);
      }
      seqs.add(entry.seq);
    }
    if (!maskedByMember) return room;
    let changed = false;
    const members = room.members.map((member) => {
      const hidden = maskedByMember.get(member.memberId);
      if (!hidden || !member.steeredSeqs?.length) return member;
      const visible = member.steeredSeqs.filter((seq) => !hidden.has(seq));
      if (visible.length === member.steeredSeqs.length) return member;
      changed = true;
      if (visible.length > 0) return { ...member, steeredSeqs: visible };
      const { steeredSeqs: _omitted, ...rest } = member;
      return rest;
    });
    return changed ? { ...room, members } : room;
  }

  /** Register a local steer wait while holding the room lock so stop/pause/mutations cannot miss it after lock release. */
  beginLocalSteer(roomId: string, memberId: string, seq: number): LocalSteerLock | null {
    const room = this.#rooms.get(roomId);
    if (!room || room.controls > 0) return null;
    const interrupted = Promise.withResolvers<"interrupted">();
    let fired = false;
    const interrupt = () => {
      if (fired) return;
      fired = true;
      room.interrupts.delete(interrupt);
      interrupted.resolve("interrupted");
    };
    const entry: ActiveLocalSteer = {
      memberId,
      seq,
      stopEpoch: room.stopEpoch,
      sent: false,
      recoveryCancelled: false,
      invalidated: false,
      rebound: false,
      deleted: false,
      interrupt,
    };
    room.interrupts.add(interrupt);
    room.activeLocalSteers.add(entry);
    return {
      roomId,
      memberId,
      seq,
      stopEpoch: entry.stopEpoch,
      interrupted: interrupted.promise,
      isInterrupted: () => fired || entry.invalidated || room.controls > 0,
      wasStopped: () => room.stopEpoch !== entry.stopEpoch,
      wasRebound: () => entry.rebound,
      wasDeleted: () => entry.deleted,
      isRecoveryCancelled: () => entry.recoveryCancelled || room.stopEpoch !== entry.stopEpoch,
      markSent: () => {
        entry.sent = true;
      },
      releaseInterrupt: () => {
        room.interrupts.delete(interrupt);
      },
      finish: () => {
        room.interrupts.delete(interrupt);
        room.activeLocalSteers.delete(entry);
        this.#discardIdle(roomId, room);
      },
    };
  }

  /** Wait for a local steer confirmation outside the room lock so concurrent room operations stay unblocked. */
  async awaitLocalSteer(
    handle: LocalSteerLock,
    memberId: string,
    submit: (beforeSend: () => void) => Promise<SteerResult>,
    releaseWait: () => void,
    recoverRefusal: () => Promise<void>,
  ): Promise<SteerResult> {
    const room = this.#rooms.get(handle.roomId);
    if (!room || handle.isInterrupted()) {
      handle.releaseInterrupt();
      return false;
    }
    let sent = false;
    let receipt: Promise<SteerResult>;
    try {
      receipt = submit(() => {
        if (handle.isInterrupted()) throw new GroupWakeSuperseded();
        handle.markSent();
        sent = true;
      });
      const first = await Promise.race([receipt, handle.interrupted]);
      if (first !== "interrupted") return first;
      if (!sent) return false;
    } finally {
      handle.releaseInterrupt();
    }

    const retry = { memberId };
    if (!handle.isRecoveryCancelled()) {
      room.recoveries.add(retry);
    }
    releaseWait();
    try {
      const result = await receipt;
      if (result === false) {
        // Check under the same lock as queue cancellation and Stop. Either can win
        // after refusal arrives but before restoration acquires the room.
        await this.run(handle.roomId, "normal", async () => {
          if (room.recoveries.delete(retry)) await recoverRefusal();
        });
      }
      return result;
    } finally {
      room.recoveries.delete(retry);
      this.#discardIdle(handle.roomId, room);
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
    const stopEpochAtStart = room.stopEpoch;
    const interrupted = Promise.withResolvers<"interrupted">();
    let fired = false;
    let sent = false;
    const interrupt = () => {
      if (fired) return;
      fired = true;
      room.interrupts.delete(interrupt);
      interrupted.resolve("interrupted");
    };
    room.interrupts.add(interrupt);
    let receipt: Promise<SteerResult>;
    try {
      receipt = submit((viaPeer) => {
        // Capability checks and transport queues can outlive the lock.
        if (fired || !room.interrupts.has(interrupt) || room.controls > 0)
          throw new GroupWakeSuperseded();
        sent = true;
        // The Web bridge still has to check the remote Turn. It cannot tell the room
        // exactly when its peer write starts, so keep that handoff ordered with controls.
        if (viaPeer) room.interrupts.delete(interrupt);
      });
      const first = await Promise.race([receipt, interrupted.promise]);
      if (first !== "interrupted") return first;
      if (!sent) return false;
    } finally {
      room.interrupts.delete(interrupt);
    }

    const retry = { memberId };
    if (room.stopEpoch === stopEpochAtStart) {
      room.recoveries.add(retry);
    }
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
