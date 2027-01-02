import {
  groupMemberThreadKey,
  isGroupMessageVisibleToMember,
  type GroupMember,
  type GroupMessage,
  type GroupRoom,
  type GroupSteerStatus,
} from "@codexhost/shared-contracts";
import { packGroupContextWithImages } from "./group-context-packer.js";
import { GroupWakeSuperseded } from "./group-native-turns.js";
import type { GroupRoomLocks, LocalSteerLock } from "./group-room-locks.js";

/**
 * Bound how long an interactive post / steerWake RPC waits for a slow local steer receipt before
 * returning the already-persisted publication while letting confirmation finish in the background.
 * Kept safely below both the 60s remote peer forwarding timeout (`peer-host-client.ts`) and the
 * 120s HostClientChannel / AppServerHost control request timeout so a multi-minute tool step
 * cannot turn a saved message into a client-side RPC failure and duplicate retry.
 */
export const GROUP_STEER_RPC_WAIT_MS = 45_000;

export type GroupSteerReservation = NonNullable<ReturnType<typeof reserveGroupSteer>>;

export interface SettledLocalGroupSteers {
  readonly room?: GroupRoom;
  readonly roomDeleted?: boolean;
  readonly statuses: GroupSteerStatus[];
}

export interface PendingLocalSteer<TFlight, TWake> {
  readonly roomId: string;
  readonly member: GroupMember;
  readonly message: GroupMessage;
  readonly wake: TWake;
  readonly flight: TFlight;
  readonly bindingGeneration: number;
  readonly stopGeneration: number;
  readonly reservation: GroupSteerReservation;
  readonly lockHandle: LocalSteerLock;
  readonly resultIndex?: number;
}

/** Reserve only the selected message. The caller persists this before native dispatch. */
export function reserveGroupSteer(
  room: GroupRoom,
  member: GroupMember,
  message: GroupMessage,
  flight: { turnId?: string | undefined; isPrivate?: boolean | undefined },
  expectedTurnId?: string,
) {
  const { turnId } = flight;
  if (
    !turnId ||
    (expectedTurnId !== undefined && expectedTurnId !== turnId) ||
    Boolean(flight.isPrivate) !== (message.visibleToMemberIds !== undefined) ||
    member.steeredSeqs?.includes(message.seq)
  )
    return;
  const { context, imagePaths, packedMessageCount } = packGroupContextWithImages(room, member, [
    message,
  ]);
  if (packedMessageCount !== 1) return;
  member.steeredSeqs = [...(member.steeredSeqs ?? []), message.seq];
  return {
    turnId,
    context,
    imagePaths,
    memberId: member.memberId,
    viaPeer: member.hostId !== undefined,
  };
}

export function releaseGroupSteer(member: GroupMember, seq: number): boolean {
  if (!member.steeredSeqs?.includes(seq)) return false;
  const other = member.steeredSeqs.filter((n) => n !== seq);
  if (other.length) member.steeredSeqs = other;
  else delete member.steeredSeqs;
  return true;
}

/**
 * Advance `member.lastDeliveredSeq` contiguously across confirmed steered messages and any
 * intervening messages that cannot be delivered to `member` (system notices, own messages, or
 * private whispers invisible to `member`), stopping before the first unread deliverable message
 * so earlier queued messages are never skipped.
 */
export async function advanceConfirmedSteerCursor(
  room: GroupRoom,
  member: GroupMember,
  confirmedSeqs: ReadonlySet<number>,
  readMessages: (
    roomId: string,
    query: { fromSeq: number; toSeq: number },
  ) => Promise<{ messages: GroupMessage[] }>,
): Promise<boolean> {
  let maxConfirmedSeq = member.lastDeliveredSeq;
  for (const seq of confirmedSeqs) {
    if (seq > maxConfirmedSeq) maxConfirmedSeq = seq;
  }
  const targetSeq = Math.min(maxConfirmedSeq, room.lastSeq);
  if (targetSeq <= member.lastDeliveredSeq) return false;
  const memberKey = groupMemberThreadKey(member.hostId, member.threadId);
  const { messages } = await readMessages(room.roomId, {
    fromSeq: member.lastDeliveredSeq + 1,
    toSeq: targetSeq,
  });
  const bySeq = new Map(messages.map((msg) => [msg.seq, msg]));
  let cursor = member.lastDeliveredSeq;
  for (let seq = member.lastDeliveredSeq + 1; seq <= targetSeq; seq++) {
    const msg = bySeq.get(seq);
    if (!msg) break;
    const isOwnMessage =
      msg.senderMemberId === member.memberId ||
      (msg.senderThreadId !== undefined &&
        groupMemberThreadKey(msg.senderHostId, msg.senderThreadId) === memberKey);
    if (
      confirmedSeqs.has(seq) ||
      msg.senderType === "system" ||
      isOwnMessage ||
      !isGroupMessageVisibleToMember(msg, member.memberId)
    ) {
      cursor = seq;
      continue;
    }
    break;
  }
  if (cursor <= member.lastDeliveredSeq) return false;
  member.lastDeliveredSeq = cursor;
  return true;
}

export function unconfirmedSteerNotice(member: GroupMember, seq: number) {
  return {
    senderType: "system" as const,
    content:
      "Could not confirm delivery of #" +
      seq +
      " to " +
      member.displayName +
      ". Check the member's Turn before resending.",
    mentionedMemberIds: [],
    visibleToMemberIds: [member.memberId],
    hopCount: 0,
  };
}

type Result = boolean | "unconfirmed";

/** One Flight can outlive several interruptions. Only actual native acknowledgements
 * authorize additional user inputs when extracting a public group reply. */
export class GroupSteerReceipts {
  // Native history is ordered by input, even when a later receipt arrives first.
  readonly #inputs = new Set<Promise<string | undefined>>();

  async send(
    locks: GroupRoomLocks,
    roomId: string,
    reservation: NonNullable<ReturnType<typeof reserveGroupSteer>>,
    current: () => boolean,
    submit: (beforeSend: () => void) => Promise<Result>,
    recoverRefusal: () => Promise<void>,
    diagnose: (error: unknown) => void,
    onLateConfirmed?: () => Promise<void>,
  ): Promise<Result> {
    const input = Promise.withResolvers<string | undefined>();
    this.#inputs.add(input.promise);
    const released = Promise.withResolvers<"unconfirmed">();
    let releasedEarly = false;
    const receipt = locks
      .steer(
        roomId,
        reservation.memberId,
        (beforeSend) =>
          submit(() => {
            if (!current()) throw new GroupWakeSuperseded();
            beforeSend(reservation.viaPeer);
          }),
        () => {
          releasedEarly = true;
          released.resolve("unconfirmed");
        },
        recoverRefusal,
      )
      .catch((error: unknown) => {
        diagnose(error);
        return false;
      })
      .then((result) => {
        if (result !== true) this.#inputs.delete(input.promise);
        input.resolve(result === true ? reservation.context : undefined);
        if (result === true && releasedEarly && onLateConfirmed) {
          void onLateConfirmed().catch(diagnose);
        }
        return result;
      });
    return Promise.race([receipt, released.promise]);
  }

  async sendLocal(
    locks: GroupRoomLocks,
    handle: LocalSteerLock,
    reservation: NonNullable<ReturnType<typeof reserveGroupSteer>>,
    current: () => boolean,
    submit: (beforeSend: () => void) => Promise<Result>,
    recoverRefusal: () => Promise<void>,
    diagnose: (error: unknown) => void,
    onLateConfirmed?: () => Promise<void>,
  ): Promise<Result> {
    const input = Promise.withResolvers<string | undefined>();
    this.#inputs.add(input.promise);
    const released = Promise.withResolvers<"unconfirmed">();
    let releasedEarly = false;
    const receipt = locks
      .awaitLocalSteer(
        handle,
        reservation.memberId,
        (beforeSend) =>
          submit(() => {
            if (!current()) throw new GroupWakeSuperseded();
            beforeSend();
          }),
        () => {
          releasedEarly = true;
          released.resolve("unconfirmed");
        },
        recoverRefusal,
      )
      .catch((error: unknown) => {
        diagnose(error);
        return false;
      })
      .then((result) => {
        if (result !== true) this.#inputs.delete(input.promise);
        input.resolve(result === true ? reservation.context : undefined);
        if (result === true && releasedEarly && onLateConfirmed) {
          void onLateConfirmed().catch(diagnose);
        }
        return result;
      });
    return Promise.race([receipt, released.promise]);
  }

  reserveExternalInput(text: string): (confirmed: boolean) => void {
    const input = Promise.withResolvers<string | undefined>();
    this.#inputs.add(input.promise);
    let settled = false;
    return (confirmed) => {
      if (settled) return;
      settled = true;
      if (!confirmed) this.#inputs.delete(input.promise);
      input.resolve(confirmed ? text : undefined);
    };
  }

  async confirmed(): Promise<readonly string[] | undefined> {
    const inputs = (await Promise.all(this.#inputs)).filter((text) => text !== undefined);
    return inputs.length ? inputs : undefined;
  }
}

export interface GroupSteerFlightLike {
  turnId?: string | undefined;
  isPrivate?: boolean | undefined;
  stopGeneration: number;
  bindingGeneration: number;
  steering?: GroupSteerReceipts | undefined;
  confirmedSteerSeqs?: Set<number> | undefined;
}

export interface GroupSteerOutcomeOps<
  TFlight extends GroupSteerFlightLike,
  TWake extends { roomId: string; memberId: string; hop: number; relayGeneration: number },
> {
  readonly locks: GroupRoomLocks;
  readonly isClosed: () => boolean;
  readonly lockRoom: <T>(roomId: string, work: () => Promise<T>) => Promise<T>;
  readonly getRoom: (roomId: string) => Promise<GroupRoom | null>;
  readonly roomDeletedError: (roomId: string) => Error;
  readonly isCurrent: (roomId: string, member: GroupMember, flight: TFlight) => boolean;
  readonly bindingGeneration: (roomId: string, memberId: string) => number;
  readonly stopGeneration: (roomId: string) => number;
  readonly relayValid: (roomId: string, relayGeneration: number) => boolean;
  readonly eligible: (
    threadId: string,
    wake: TWake,
  ) => Promise<{ room: GroupRoom; member: GroupMember } | null>;
  readonly steerTurn?:
    | ((
        member: GroupMember,
        turnId: string,
        context: string,
        imagePaths: readonly string[],
        beforeSend: () => void,
      ) => Promise<Result>)
    | undefined;
  readonly steerRpcWaitMs?: number | undefined;
  readonly onConfirmed: (flight: TFlight, wake: TWake, seq: number) => void;
  readonly readMessages: (
    roomId: string,
    query: { fromSeq: number; toSeq: number },
  ) => Promise<{ messages: GroupMessage[] }>;
  readonly appendNotice: (
    room: GroupRoom,
    entry: ReturnType<typeof unconfirmedSteerNotice>,
  ) => Promise<unknown>;
  readonly saveStrict: (room: GroupRoom) => Promise<unknown>;
  readonly savePosted: (room: GroupRoom) => Promise<unknown>;
  readonly notifyChanged: (roomId: string) => void;
  readonly withRuntimeState: (room: GroupRoom) => GroupRoom;
  readonly requeue: (member: GroupMember, wake: TWake) => void;
  readonly diagnose: (error: unknown) => void;
}

async function applyLateConfirmedSteer<
  TFlight extends GroupSteerFlightLike,
  TWake extends { roomId: string; memberId: string; hop: number; relayGeneration: number },
>(
  roomId: string,
  sourceMember: GroupMember,
  seq: number,
  flight: TFlight,
  wake: TWake,
  bindingGeneration: number,
  lockHandle: LocalSteerLock | undefined,
  ops: GroupSteerOutcomeOps<TFlight, TWake>,
): Promise<void> {
  if (ops.isClosed()) return;
  const expectedThreadKey = groupMemberThreadKey(sourceMember.hostId, sourceMember.threadId);
  await ops.lockRoom(roomId, async () => {
    if (ops.isClosed()) return;
    let room: GroupRoom | null;
    try {
      room = await ops.getRoom(roomId);
    } catch (error) {
      ops.diagnose(error);
      return;
    }
    if (!room) return;
    const member = room.members.find(
      (m) => m.memberId === sourceMember.memberId && m.status !== "removed",
    );
    const sameBinding =
      member !== undefined &&
      groupMemberThreadKey(member.hostId, member.threadId) === expectedThreadKey &&
      ops.bindingGeneration(roomId, sourceMember.memberId) === bindingGeneration &&
      !(lockHandle?.wasRebound() ?? false) &&
      Boolean(member.steeredSeqs?.includes(seq));
    ops.onConfirmed(flight, wake, seq);
    (flight.confirmedSteerSeqs ??= new Set()).add(seq);
    if (!sameBinding) return;
    try {
      const advanced = await advanceConfirmedSteerCursor(
        room,
        member,
        flight.confirmedSteerSeqs,
        ops.readMessages,
      );
      if (advanced) await ops.savePosted(room);
    } catch (error) {
      ops.diagnose(error);
    }
    ops.notifyChanged(roomId);
  });
}

export async function runLockedWithLocalSteers<
  T,
  TFlight extends GroupSteerFlightLike,
  TWake extends { roomId: string; memberId: string; hop: number; relayGeneration: number },
>(
  roomId: string,
  ops: GroupSteerOutcomeOps<TFlight, TWake>,
  work: (pending: PendingLocalSteer<TFlight, TWake>[]) => Promise<T>,
  onSettled?: (
    result: T,
    settled: SettledLocalGroupSteers | null,
    pending: readonly PendingLocalSteer<TFlight, TWake>[],
    latestRoom?: GroupRoom,
  ) => T,
): Promise<T> {
  const waitMs = ops.steerRpcWaitMs ?? GROUP_STEER_RPC_WAIT_MS;
  // Measure the RPC wait budget from request entry so time spent waiting on the room lock or
  // inline peer steers still leaves headroom before the 120s outer Host/Web RPC timeout.
  const deadlineMs =
    Number.isFinite(waitMs) && waitMs >= 0 ? Date.now() + waitMs : Number.POSITIVE_INFINITY;
  const pending: PendingLocalSteer<TFlight, TWake>[] = [];
  const result = await ops.lockRoom(roomId, async () => {
    try {
      return await work(pending);
    } catch (error) {
      for (const item of pending) item.lockHandle.finish();
      throw error;
    }
  });
  if (pending.length === 0) return result;
  const settling = settleLocalGroupSteers(pending, ops);
  let settled: SettledLocalGroupSteers | null;
  if (Number.isFinite(deadlineMs)) {
    const remainingMs = Math.max(0, deadlineMs - Date.now());
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      settled = await Promise.race([
        settling,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), remainingMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    if (settled === null) {
      void settling.catch(ops.diagnose);
    }
  } else {
    settled = await settling;
  }
  let latestRoom: GroupRoom | undefined;
  if (
    settled === null &&
    !ops.isClosed() &&
    !pending.some((item) => item.lockHandle.wasDeleted())
  ) {
    // Read the persisted room directly without re-acquiring the room lock so a slow
    // concurrent remote steer holding the lock cannot extend this RPC past steerRpcWaitMs.
    let loaded: GroupRoom | null | undefined;
    try {
      loaded = await ops.getRoom(roomId);
    } catch (error) {
      ops.diagnose(error);
    }
    if (loaded === null) throw ops.roomDeletedError(roomId);
    if (loaded) latestRoom = loaded;
  }
  return onSettled ? onSettled(result, settled, pending, latestRoom) : result;
}

export function runLockedPostWithLocalSteers<
  T extends {
    room: GroupRoom;
    steerResults?: Array<{ memberId: string; status: GroupSteerStatus }>;
  },
  TFlight extends GroupSteerFlightLike,
  TWake extends { roomId: string; memberId: string; hop: number; relayGeneration: number },
>(
  roomId: string,
  ops: GroupSteerOutcomeOps<TFlight, TWake>,
  work: (pending: PendingLocalSteer<TFlight, TWake>[]) => Promise<T>,
): Promise<T> {
  return runLockedWithLocalSteers(roomId, ops, work, (result, settled, pending, latestRoom) =>
    applySettledPostSteers(
      roomId,
      result,
      settled,
      pending,
      ops.withRuntimeState,
      ops.roomDeletedError,
      latestRoom,
    ),
  );
}

export async function runLockedWithBackgroundLocalSteers<
  T,
  TFlight extends GroupSteerFlightLike,
  TWake extends { roomId: string; memberId: string; hop: number; relayGeneration: number },
>(
  roomId: string,
  ops: GroupSteerOutcomeOps<TFlight, TWake>,
  work: (pending: PendingLocalSteer<TFlight, TWake>[]) => Promise<T>,
): Promise<T> {
  const pending: PendingLocalSteer<TFlight, TWake>[] = [];
  const result = await ops.lockRoom(roomId, async () => {
    try {
      return await work(pending);
    } catch (error) {
      for (const item of pending) item.lockHandle.finish();
      throw error;
    }
  });
  if (pending.length > 0) void settleLocalGroupSteers(pending, ops).catch(ops.diagnose);
  return result;
}

export function applySettledPostSteers<
  T extends {
    room: GroupRoom;
    steerResults?: Array<{ memberId: string; status: GroupSteerStatus }>;
  },
  TFlight,
  TWake,
>(
  roomId: string,
  result: T,
  settled: SettledLocalGroupSteers | null,
  pending: readonly PendingLocalSteer<TFlight, TWake>[],
  withRuntimeState: (room: GroupRoom) => GroupRoom,
  roomDeletedError: (roomId: string) => Error,
  latestRoom?: GroupRoom,
): T {
  if (settled?.roomDeleted || pending.some((item) => item.lockHandle.wasDeleted())) {
    throw roomDeletedError(roomId);
  }
  if (settled === null) {
    const refreshed = latestRoom ? { ...result, room: withRuntimeState(latestRoom) } : result;
    if (!refreshed.steerResults) return refreshed;
    const pendingIndexes = new Set(
      pending
        .map((item) => item.resultIndex)
        .filter((index): index is number => index !== undefined),
    );
    const remaining = refreshed.steerResults.filter((_, index) => !pendingIndexes.has(index));
    if (remaining.length > 0) return { ...refreshed, steerResults: remaining };
    const { steerResults: _omitted, ...withoutSteerResults } = refreshed;
    return withoutSteerResults as T;
  }
  if (result.steerResults) {
    pending.forEach((item, index) => {
      if (item.resultIndex !== undefined && result.steerResults?.[item.resultIndex]) {
        result.steerResults[item.resultIndex]!.status = settled.statuses[index] ?? "queued";
      }
    });
  }
  return settled.room ? { ...result, room: withRuntimeState(settled.room) } : result;
}

export function createGroupSteerWakeResult<TFlight, TWake>(
  roomId: string,
  initial: { room: GroupRoom; steered: boolean; status?: GroupSteerStatus },
  settled: SettledLocalGroupSteers | null,
  pending: readonly PendingLocalSteer<TFlight, TWake>[],
  withRuntimeState: (room: GroupRoom) => GroupRoom,
  roomDeletedError: (roomId: string) => Error,
  latestRoom?: GroupRoom,
): { room: GroupRoom; steered: boolean; status: GroupSteerStatus } {
  if (settled?.roomDeleted || pending.some((item) => item.lockHandle.wasDeleted())) {
    throw roomDeletedError(roomId);
  }
  if (settled === null) {
    return {
      room: latestRoom ? withRuntimeState(latestRoom) : initial.room,
      steered: false,
      status: "queued",
    };
  }
  const status = settled.statuses[0] ?? "queued";
  return {
    room: settled.room ? withRuntimeState(settled.room) : initial.room,
    steered: status === "inserted",
    status,
  };
}

export async function restoreRefusedGroupSteer<
  TFlight extends { stopGeneration: number; bindingGeneration: number },
  TWake extends { roomId: string; memberId: string; hop: number; relayGeneration: number },
>(
  threadId: string,
  fallbackMember: GroupMember,
  flight: TFlight,
  wake: TWake,
  seq: number,
  ops: {
    readonly isClosed: () => boolean;
    readonly stopGeneration: (roomId: string) => number;
    readonly bindingGeneration: (roomId: string, memberId: string) => number;
    readonly relayValid: (roomId: string, relayGeneration: number) => boolean;
    readonly eligible: (
      threadId: string,
      wake: TWake,
    ) => Promise<{ room: GroupRoom; member: GroupMember } | null>;
    readonly savePosted: (room: GroupRoom) => Promise<unknown>;
    readonly requeue: (member: GroupMember, wake: TWake) => void;
    readonly diagnose: (error: unknown) => void;
  },
): Promise<void> {
  const { roomId, memberId } = wake;
  if (
    ops.isClosed() ||
    flight.stopGeneration !== ops.stopGeneration(roomId) ||
    flight.bindingGeneration !== ops.bindingGeneration(roomId, memberId)
  )
    return;
  let target: { room: GroupRoom; member: GroupMember } | null;
  try {
    target = await ops.eligible(threadId, wake);
  } catch (error) {
    ops.diagnose(error);
    // Transient metadata read error after definite non-delivery: preserve deliverability via
    // pending trigger (which overrides the stale steeredSeqs reservation), while still honoring
    // close, stop, rebind, and relay generation boundaries.
    if (
      !ops.isClosed() &&
      flight.stopGeneration === ops.stopGeneration(roomId) &&
      flight.bindingGeneration === ops.bindingGeneration(roomId, memberId) &&
      (wake.hop === 0 || ops.relayValid(roomId, wake.relayGeneration))
    ) {
      ops.requeue(fallbackMember, wake);
    }
    return;
  }
  if (!target || target.member.lastDeliveredSeq >= seq) return;
  if (!releaseGroupSteer(target.member, seq)) return;
  // The pending trigger overrides an unsaved reservation when draining the next wake.
  await ops.savePosted(target.room);
  ops.requeue(target.member, wake);
}

export function runGroupSteerWake<
  TFlight extends GroupSteerFlightLike,
  TWake extends {
    roomId: string;
    memberId: string;
    hop: number;
    relayGeneration: number;
    triggerSeq?: number | undefined;
    previous?: TWake | undefined;
  },
>(
  params: {
    readonly roomId: string;
    readonly memberId: string;
    readonly triggerSeq: number;
    readonly expectedTurnId?: string | undefined;
  },
  ops: GroupSteerOutcomeOps<TFlight, TWake> & {
    readonly requireRoom: (roomId: string) => Promise<GroupRoom>;
    readonly invalidMember: () => Error;
    readonly pendingWake: (threadId: string, roomId: string, memberId: string) => TWake | undefined;
    readonly steerableFlight: (roomId: string, member: GroupMember) => TFlight | undefined;
    readonly clearPending: (roomId: string, match: (wake: TWake) => boolean) => void;
    readonly keepWake: (threadId: string, wake: TWake) => void;
  },
): Promise<{ room: GroupRoom; steered: boolean; status?: GroupSteerStatus }> {
  const { roomId, memberId, triggerSeq, expectedTurnId } = params;
  return runLockedWithLocalSteers(
    roomId,
    ops,
    async (pendingSteers) => {
      const room = await ops.requireRoom(roomId);
      const member = room.members.find((m) => m.memberId === memberId && m.status === "active");
      if (!member) throw ops.invalidMember();
      const threadId = groupMemberThreadKey(member.hostId, member.threadId);
      const wake = ops.pendingWake(threadId, roomId, memberId);
      if (!wake || wake.triggerSeq !== triggerSeq || !(await ops.eligible(threadId, wake))) {
        return { room: ops.withRuntimeState(room), steered: false as boolean };
      }
      const { messages } = await ops.readMessages(roomId, {
        fromSeq: triggerSeq,
        toSeq: triggerSeq,
      });
      const message = messages.find((m) => m.seq === triggerSeq);
      if (!message) return { room: ops.withRuntimeState(room), steered: false as boolean };
      const status = await tryGroupSteer(
        room,
        member,
        message,
        wake,
        ops.steerableFlight(roomId, member),
        ops,
        expectedTurnId,
        pendingSteers,
      );
      ops.clearPending(roomId, (current) => current === wake);
      if (wake.previous) ops.keepWake(threadId, wake.previous);
      if (status === "queued") ops.requeue(member, wake);
      return {
        room: ops.withRuntimeState(room),
        steered: status === "inserted",
        ...(status !== "pending" ? { status } : {}),
      };
    },
    (initial, settled, pending, latestRoom) =>
      createGroupSteerWakeResult(
        roomId,
        initial,
        settled,
        pending,
        ops.withRuntimeState,
        ops.roomDeletedError,
        latestRoom,
      ),
  );
}

export async function tryGroupSteer<
  TFlight extends GroupSteerFlightLike,
  TWake extends { roomId: string; memberId: string; hop: number; relayGeneration: number },
>(
  room: GroupRoom,
  member: GroupMember,
  message: GroupMessage,
  wake: TWake,
  flight: TFlight | undefined,
  ops: GroupSteerOutcomeOps<TFlight, TWake>,
  expectedTurnId?: string,
  pendingLocalSteers?: PendingLocalSteer<TFlight, TWake>[],
  resultIndex?: number,
): Promise<GroupSteerStatus | "pending"> {
  const { steerTurn } = ops;
  if (!flight || !steerTurn) return "queued";
  const reserved = reserveGroupSteer(room, member, message, flight, expectedTurnId);
  if (!reserved) return "queued";
  const { turnId, context, imagePaths } = reserved;
  try {
    await ops.saveStrict(room);
  } catch (error) {
    releaseGroupSteer(member, message.seq);
    ops.diagnose(error);
    return "queued";
  }
  const current = () => ops.isCurrent(room.roomId, member, flight);
  const bindingGeneration = ops.bindingGeneration(room.roomId, member.memberId);
  if (!reserved.viaPeer && pendingLocalSteers) {
    const lockHandle = current()
      ? ops.locks.beginLocalSteer(room.roomId, member.memberId, message.seq)
      : null;
    if (lockHandle) {
      pendingLocalSteers.push({
        roomId: room.roomId,
        member,
        message,
        wake,
        flight,
        bindingGeneration,
        stopGeneration: ops.stopGeneration(room.roomId),
        reservation: reserved,
        lockHandle,
        ...(resultIndex !== undefined ? { resultIndex } : {}),
      });
      return "pending";
    }
    releaseGroupSteer(member, message.seq);
    await ops.savePosted(room);
    return "queued";
  }
  const result = current()
    ? await (flight.steering ??= new GroupSteerReceipts()).send(
        ops.locks,
        room.roomId,
        reserved,
        current,
        (beforeSend) => steerTurn(member, turnId, context, imagePaths, beforeSend),
        () =>
          restoreRefusedGroupSteer(
            groupMemberThreadKey(member.hostId, member.threadId),
            member,
            flight,
            wake,
            message.seq,
            ops,
          ),
        ops.diagnose,
        () =>
          applyLateConfirmedSteer(
            room.roomId,
            member,
            message.seq,
            flight,
            wake,
            bindingGeneration,
            undefined,
            ops,
          ),
      )
    : false;
  return applyGroupSteerOutcome(
    room,
    member,
    member,
    message.seq,
    flight,
    wake,
    result,
    true,
    false,
    false,
    ops,
  );
}

export async function settleLocalGroupSteers<
  TFlight extends GroupSteerFlightLike,
  TWake extends { roomId: string; memberId: string; hop: number; relayGeneration: number },
>(
  pending: readonly PendingLocalSteer<TFlight, TWake>[],
  ops: GroupSteerOutcomeOps<TFlight, TWake>,
): Promise<SettledLocalGroupSteers> {
  const steerTurn = ops.steerTurn;
  const statuses = new Array<GroupSteerStatus>(pending.length);
  let latestRoom: GroupRoom | undefined;
  let roomDeleted = false;
  await Promise.all(
    pending.map(async (item, index) => {
      const expectedThreadKey = groupMemberThreadKey(item.member.hostId, item.member.threadId);
      const current = () => ops.isCurrent(item.roomId, item.member, item.flight);
      let result: Result = false;
      if (steerTurn && current()) {
        const { turnId, context, imagePaths } = item.reservation;
        result = await (item.flight.steering ??= new GroupSteerReceipts()).sendLocal(
          ops.locks,
          item.lockHandle,
          item.reservation,
          current,
          (beforeSend) => steerTurn(item.member, turnId, context, imagePaths, beforeSend),
          () =>
            restoreRefusedGroupSteer(
              expectedThreadKey,
              item.member,
              item.flight,
              item.wake,
              item.message.seq,
              ops,
            ),
          ops.diagnose,
          () =>
            applyLateConfirmedSteer(
              item.roomId,
              item.member,
              item.message.seq,
              item.flight,
              item.wake,
              item.bindingGeneration,
              item.lockHandle,
              ops,
            ),
        );
      } else {
        item.lockHandle.releaseInterrupt();
      }
      const committed = await ops.lockRoom(item.roomId, async () => {
        const fallback: GroupSteerStatus =
          result === true ? "inserted" : result === "unconfirmed" ? "unconfirmed" : "queued";
        try {
          let room: GroupRoom | null;
          try {
            room = await ops.getRoom(item.roomId);
          } catch (error) {
            ops.diagnose(error);
            // On definite non-delivery, keep the message deliverable even if reloading room
            // metadata transiently failed; the pending trigger overrides its stale reservation.
            if (
              result === false &&
              !ops.isClosed() &&
              !item.lockHandle.isRecoveryCancelled() &&
              !item.lockHandle.wasRebound() &&
              !item.lockHandle.wasDeleted() &&
              ops.bindingGeneration(item.roomId, item.member.memberId) === item.bindingGeneration &&
              ops.stopGeneration(item.roomId) === item.stopGeneration &&
              (item.wake.hop === 0 || ops.relayValid(item.roomId, item.wake.relayGeneration))
            ) {
              ops.requeue(item.member, item.wake);
            }
            return { status: fallback };
          }
          if (!room) {
            return { status: fallback, deleted: true as const };
          }
          const member = room.members.find(
            (m) => m.memberId === item.member.memberId && m.status !== "removed",
          );
          const sameBinding =
            member !== undefined &&
            groupMemberThreadKey(member.hostId, member.threadId) === expectedThreadKey &&
            ops.bindingGeneration(item.roomId, item.member.memberId) === item.bindingGeneration &&
            !item.lockHandle.wasRebound();
          const recoveryCancelled = item.lockHandle.isRecoveryCancelled();
          const canRequeue =
            !recoveryCancelled &&
            ops.stopGeneration(item.roomId) === item.stopGeneration &&
            (item.wake.hop === 0 ||
              (!room.relayPaused &&
                room.allowAgentMentions &&
                ops.relayValid(item.roomId, item.wake.relayGeneration)));
          const status = await applyGroupSteerOutcome(
            room,
            member,
            item.member,
            item.message.seq,
            item.flight,
            item.wake,
            result,
            sameBinding,
            canRequeue,
            recoveryCancelled,
            ops,
          );
          return { status, room };
        } finally {
          item.lockHandle.finish();
        }
      });
      if (committed.room && committed.status === "inserted") {
        ops.notifyChanged(item.roomId);
      }
      statuses[index] = committed.status;
      if (committed.deleted) roomDeleted = true;
      if (committed.room) latestRoom = committed.room;
    }),
  );
  return {
    ...(latestRoom ? { room: latestRoom } : {}),
    ...(roomDeleted ? { roomDeleted: true } : {}),
    statuses,
  };
}

export async function applyGroupSteerOutcome<
  TFlight extends GroupSteerFlightLike,
  TWake extends { roomId: string; memberId: string; hop: number; relayGeneration: number },
>(
  room: GroupRoom,
  member: GroupMember | undefined,
  fallbackMember: GroupMember,
  seq: number,
  flight: TFlight,
  wake: TWake,
  result: Result,
  sameBinding: boolean,
  canRequeue: boolean,
  recoveryCancelled: boolean,
  ops: GroupSteerOutcomeOps<TFlight, TWake>,
): Promise<GroupSteerStatus> {
  if (result === true) {
    ops.onConfirmed(flight, wake, seq);
    (flight.confirmedSteerSeqs ??= new Set()).add(seq);
    if (member && sameBinding) {
      try {
        const advanced = await advanceConfirmedSteerCursor(
          room,
          member,
          flight.confirmedSteerSeqs,
          ops.readMessages,
        );
        if (advanced) await ops.savePosted(room);
      } catch (error) {
        ops.diagnose(error);
      }
    }
    return "inserted";
  }
  if (result === "unconfirmed") {
    try {
      await ops.appendNotice(room, unconfirmedSteerNotice(member ?? fallbackMember, seq));
      await ops.saveStrict(room);
    } catch (error) {
      ops.diagnose(error);
    }
    return "unconfirmed";
  }
  // Only a proven non-delivery releases the reservation. When recovery was cancelled
  // (e.g. via cancelWake or stop), keep the reservation so later ordinary wakes do not
  // replay the cancelled steer (consistent with pause -> cancelWake -> refusal).
  if (member && sameBinding && !recoveryCancelled) {
    if (releaseGroupSteer(member, seq)) await ops.savePosted(room);
    if (canRequeue && member.status === "active") ops.requeue(member, wake);
  }
  return "queued";
}
