import type { GroupRoom } from "@codexhost/shared-contracts";

export interface IdleSeat {
  roomId: string;
  memberId: string;
  threadId: string;
  turnId: string;
  generation: number;
  throughSeq: number;
  settings: NonNullable<GroupRoom["idleCompaction"]>;
}

export interface NativeIdleCompaction {
  contextPercent(threadId: string, turnId: string): number | undefined;
  start(
    threadId: string,
    turnId: string,
    claim: () => boolean,
  ): Promise<{ turnId?: string } | null>;
}

interface Attempt {
  seat: IdleSeat;
  timer: ReturnType<typeof setTimeout>;
  sent?: boolean;
  accepted?: boolean;
  started?: string;
  compacted?: string;
  completed?: string;
  invalid?: boolean;
}

export function matchesIdleSeat(room: GroupRoom, seat: IdleSeat): boolean {
  return (
    room.roomId === seat.roomId &&
    !room.remote &&
    !room.relayPaused &&
    room.idleCompaction?.minutes === seat.settings.minutes &&
    room.idleCompaction.percent === seat.settings.percent &&
    room.members.some(
      (member) =>
        member.memberId === seat.memberId &&
        member.threadId === seat.threadId &&
        member.threadCreatedByRoom === true &&
        member.dedicatedGroupThread === true &&
        member.hostId === undefined &&
        member.harnessId === "codex" &&
        member.status === "active",
    )
  );
}

export class GroupIdleCompaction {
  readonly #attempts = new Map<string, Attempt>();

  constructor(
    private readonly host: {
      native?: NativeIdleCompaction | undefined;
      eligible(seat: IdleSeat): boolean;
      exclusive(seat: IdleSeat): Promise<boolean>;
      confirmed(seat: IdleSeat): Promise<void>;
      release(threadId: string): void;
      diagnose(error: unknown): void;
    },
  ) {}

  schedule(seat: IdleSeat) {
    if (!this.host.native || this.#attempts.has(seat.threadId) || !this.host.eligible(seat)) return;
    const timer = setTimeout(() => {
      void this.#run(attempt).catch((error: unknown) => {
        this.#finish(attempt);
        this.host.diagnose(error);
      });
    }, seat.settings.minutes * 60_000);
    timer.unref();
    const attempt: Attempt = { seat, timer };
    this.#attempts.set(seat.threadId, attempt);
  }

  reconcile(room: GroupRoom) {
    for (const attempt of this.#attempts.values()) {
      const { seat } = attempt;
      if (
        room.roomId === seat.roomId
          ? !matchesIdleSeat(room, seat)
          : room.members.some(
              (member) =>
                member.hostId === undefined &&
                member.threadId === seat.threadId &&
                member.status !== "removed",
            )
      ) {
        this.invalidate(seat.threadId);
      }
    }
  }

  busy(threadId: string) {
    return this.#attempts.get(threadId)?.sent === true;
  }

  cancelTimer(threadId: string) {
    const attempt = this.#attempts.get(threadId);
    if (attempt && !attempt.sent) this.#finish(attempt);
  }

  invalidate(threadId: string) {
    const attempt = this.#attempts.get(threadId);
    if (!attempt) return;
    attempt.invalid = true;
    this.cancelTimer(threadId);
  }

  started(threadId: string, turnId: string) {
    const attempt = this.#attempts.get(threadId);
    if (!attempt?.sent) {
      this.cancelTimer(threadId);
      return false;
    }
    if (attempt.started && attempt.started !== turnId) attempt.invalid = true;
    else attempt.started = turnId;
    return attempt.started === turnId;
  }

  compacted(threadId: string, turnId?: string) {
    const attempt = this.#attempts.get(threadId);
    if (!attempt?.sent) return this.cancelTimer(threadId);
    if (!turnId || turnId !== attempt.started) return;
    attempt.compacted = turnId;
    this.#settle(attempt);
  }

  completed(threadId: string, turnId: string, success: boolean): boolean {
    const attempt = this.#attempts.get(threadId);
    if (!attempt?.sent || attempt.started !== turnId) return false;
    if (!success) this.#finish(attempt);
    else {
      attempt.completed = turnId;
      this.#settle(attempt);
    }
    return true;
  }

  close() {
    for (const attempt of this.#attempts.values()) clearTimeout(attempt.timer);
    this.#attempts.clear();
  }

  async #run(attempt: Attempt) {
    const { seat } = attempt;
    const { threadId, turnId } = seat;
    const native = this.host.native;
    if (!native) return this.#finish(attempt);
    const eligible = () => {
      const percent = native.contextPercent(threadId, turnId);
      return (
        this.#attempts.get(threadId) === attempt &&
        this.host.eligible(seat) &&
        percent !== undefined &&
        Number.isFinite(percent) &&
        percent >= seat.settings.percent &&
        percent <= 100
      );
    };
    attempt.timer = setTimeout(() => this.#finish(attempt), 120_000);
    attempt.timer.unref();
    if (!eligible() || !(await this.host.exclusive(seat)) || !eligible())
      return this.#finish(attempt);
    const result = await native.start(threadId, turnId, () => {
      if (!eligible() || attempt.sent) return false;
      attempt.sent = true;
      return true;
    });
    if (this.#attempts.get(threadId) !== attempt) return;
    if (!result || !attempt.sent) return this.#finish(attempt);
    if (result.turnId) this.started(threadId, result.turnId);
    attempt.accepted = true;
    this.#settle(attempt);
  }

  #settle(attempt: Attempt) {
    if (
      !attempt.accepted ||
      !attempt.completed ||
      !attempt.compacted ||
      this.#attempts.get(attempt.seat.threadId) !== attempt
    )
      return;
    if (!attempt.invalid) void this.host.confirmed(attempt.seat).catch(this.host.diagnose);
    this.#finish(attempt);
  }

  #finish(attempt: Attempt) {
    const { threadId } = attempt.seat;
    if (this.#attempts.get(threadId) !== attempt) return;
    clearTimeout(attempt.timer);
    this.#attempts.delete(threadId);
    if (attempt.sent) this.host.release(threadId);
  }
}
