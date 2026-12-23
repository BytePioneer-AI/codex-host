import {
  groupMemberThreadKey,
  groupUtf8ByteLength,
  harnessIdSchema,
  isGroupMessageVisibleToMember,
  resolveGroupMemoryMaxBytes,
  roleSlugSchema,
  type GroupCliAddMemberParams,
  type GroupCliCreateParams,
  type GroupCliDeleteFailedThread,
  type GroupCliDeleteParams,
  type GroupCliDeleteResult,
  type GroupCliDeleteSkippedThread,
  type GroupCliListEntry,
  type GroupCliListMember,
  type GroupCliListResult,
  type GroupCliMemberInput,
  type GroupCliRemoveMemberParams,
  type GroupCliRemoveMemberResult,
  type GroupCliResetMemberParams,
  type GroupCreateMemberInput,
  type GroupMember,
  type GroupMessage,
  type GroupRoom,
  type GroupsCreateParams,
  type GroupsPostMessageParams,
  type GroupsReadMessagesParams,
  type GroupsUpdateMemoryParams,
  type GroupsUpdateMemoryResult,
  type HarnessId,
  type HostThreadId,
  type RemotePeerHostId,
} from "@codexhost/shared-contracts";
import { DelegationControlError } from "./delegation-types.js";
import type { GroupRoomStore } from "./group-room-host.js";

const invalid = (message: string) => new DelegationControlError("INVALID_ARGUMENT", message);
const memberThreadKey = (member: Pick<GroupMember, "hostId" | "threadId">) =>
  groupMemberThreadKey(member.hostId, member.threadId);

export function nonBlankGroupErrorMessage(error: unknown, fallback: string): string {
  const raw = error instanceof Error ? error.message : String(error);
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : fallback;
}

/**
 * Serializes local Thread binding writes (create/addMember) against cross-room shared checks
 * and archive/discard cleanup. Always acquired after any single room lock, in sorted Thread ID
 * order, so lock acquisition is acyclic.
 */
export class ThreadBindingLock {
  readonly #locks = new Map<string, Promise<void>>();

  run<T>(threadIds: readonly string[], work: () => Promise<T>): Promise<T> {
    const sorted = [...new Set(threadIds)].sort();
    const acquire = (index: number): Promise<T> => {
      const threadId = sorted[index];
      if (threadId === undefined) return work();
      const previous = this.#locks.get(threadId) ?? Promise.resolve();
      let release!: () => void;
      const current = new Promise<void>((resolve) => {
        release = resolve;
      });
      const tail = previous.then(() => current);
      this.#locks.set(threadId, tail);
      return previous
        .then(() => acquire(index + 1))
        .finally(() => {
          release();
          if (this.#locks.get(threadId) === tail) {
            this.#locks.delete(threadId);
          }
        });
    };
    return acquire(0);
  }
}

export function listGroupRoomsForThread(
  rooms: readonly GroupRoom[],
  threadId?: string,
  callerThreadId?: string,
): GroupCliListResult {
  const entries: GroupCliListEntry[] = [];
  for (const room of rooms) {
    const boundMembers = room.members.filter((m) => m.status !== "removed");
    const isCallerCreator =
      callerThreadId !== undefined && room.createdByThreadId === callerThreadId;
    if (
      callerThreadId &&
      !isCallerCreator &&
      !boundMembers.some((m) => m.hostId === undefined && m.threadId === callerThreadId)
    )
      continue;
    const targetThreadId = threadId ?? callerThreadId;
    let memberEntry: GroupCliListMember | undefined;
    if (targetThreadId !== undefined) {
      const match = boundMembers.find(
        (m) => m.hostId === undefined && m.threadId === targetThreadId,
      );
      if (!match) {
        if (threadId !== undefined || !isCallerCreator) continue;
      } else {
        const roleSlug = match.roleSlug ?? match.roleSnapshot?.slug;
        const roleName = match.roleSnapshot?.name;
        memberEntry = {
          memberId: match.memberId,
          threadId: match.threadId,
          handle: match.handle,
          displayName: match.displayName,
          status: match.status,
          harnessId: match.harnessId,
          ...(roleSlug !== undefined ? { roleSlug } : {}),
          ...(roleName !== undefined ? { roleName } : {}),
        };
      }
    }
    entries.push({
      roomId: room.roomId,
      title: room.title,
      memberCount: boundMembers.length,
      updatedAt: room.updatedAt,
      ...(memberEntry !== undefined ? { member: memberEntry } : {}),
    });
  }
  return { rooms: entries };
}

export async function readGroupMessagesForCaller(
  room: GroupRoom,
  { roomId, fromSeq, toSeq, limit }: GroupsReadMessagesParams,
  callerThreadId: string | undefined,
  store: Pick<GroupRoomStore, "readGroupMessages">,
  getFlight: (threadKey: string) => { readonly isPrivate?: boolean } | undefined,
): Promise<{ roomId: string; messages: GroupMessage[]; totalSeq: number }> {
  if (fromSeq !== undefined && toSeq !== undefined && fromSeq > toSeq)
    throw invalid("fromSeq must not exceed toSeq");
  if (callerThreadId === undefined) {
    const { messages } = await store.readGroupMessages(roomId, {
      ...(fromSeq === undefined ? {} : { fromSeq }),
      ...(toSeq === undefined ? {} : { toSeq }),
      ...(limit === undefined ? {} : { limit }),
    });
    return { roomId, messages, totalSeq: room.lastSeq };
  }
  const callerMember = room.members.find(
    (m) => m.hostId === undefined && m.threadId === callerThreadId && m.status !== "removed",
  );
  const callerMemberId = callerMember?.memberId;
  const callerFlight = callerMember ? getFlight(memberThreadKey(callerMember)) : undefined;
  const hideUndeliveredPrivate = Boolean(
    callerMember !== undefined && callerFlight !== undefined && !callerFlight.isPrivate,
  );
  const { messages } = await store.readGroupMessages(roomId, {
    ...(fromSeq === undefined ? {} : { fromSeq }),
    ...(toSeq === undefined ? {} : { toSeq }),
  });
  const visible = messages.filter((msg) => {
    if (!isGroupMessageVisibleToMember(msg, callerMemberId)) return false;
    if (
      hideUndeliveredPrivate &&
      msg.visibleToMemberIds !== undefined &&
      msg.seq > callerMember!.lastDeliveredSeq
    ) {
      return false;
    }
    return true;
  });
  return {
    roomId,
    messages: limit !== undefined && visible.length > limit ? visible.slice(-limit) : visible,
    totalSeq: room.lastSeq,
  };
}

export function assertGroupCliMemoryReadAccess(room: GroupRoom, callerThreadId?: string): void {
  if (!callerThreadId) return;
  const isMember = room.members.some(
    (m) => m.hostId === undefined && m.threadId === callerThreadId && m.status !== "removed",
  );
  const isCreator =
    room.createdByThreadId !== undefined && room.createdByThreadId === callerThreadId;
  if (!isMember && !isCreator) {
    throw new DelegationControlError(
      "FORBIDDEN",
      "The calling Thread is not a member of this room",
    );
  }
}

export function assertGroupCliMemoryWriteAccess(room: GroupRoom, callerThreadId?: string): void {
  if (!callerThreadId) return;
  const member = room.members.find(
    (m) => m.hostId === undefined && m.threadId === callerThreadId && m.status !== "removed",
  );
  if (member) {
    if (member.status !== "active") {
      throw new DelegationControlError(
        "FORBIDDEN",
        "Muted group members cannot update shared room memory",
      );
    }
  } else if (room.createdByThreadId !== callerThreadId) {
    throw new DelegationControlError(
      "FORBIDDEN",
      "The calling Thread is not a member of this room",
    );
  }
}

export interface CliMemberResolveDeps {
  readonly getRole: (slug: string) => Promise<{ readonly slug: string } | null | undefined>;
  readonly getRemoteRole?:
    | ((hostId: RemotePeerHostId, slug: string) => Promise<{ readonly slug: string } | null>)
    | undefined;
  readonly knownHarnesses?: (() => readonly string[]) | undefined;
}

export async function resolveCliMemberInput(
  input: GroupCliMemberInput,
  deps: CliMemberResolveDeps,
): Promise<GroupCreateMemberInput> {
  if (input.kind !== "auto") return input;
  const { kind: _kind, target, ...rest } = input;
  const trimmed = target.trim();
  if (roleSlugSchema.safeParse(trimmed).success) {
    const role =
      rest.hostId !== undefined
        ? deps.getRemoteRole
          ? await deps.getRemoteRole(rest.hostId, trimmed)
          : null
        : await deps.getRole(trimmed);
    if (role) {
      return { kind: "role", roleSlug: role.slug, ...rest };
    }
  }
  const parsedHarness = harnessIdSchema.safeParse(trimmed);
  if (
    parsedHarness.success &&
    (rest.hostId !== undefined ||
      !deps.knownHarnesses ||
      deps.knownHarnesses().includes(parsedHarness.data))
  ) {
    return { kind: "harness", harnessId: parsedHarness.data, ...rest };
  }
  throw new DelegationControlError(
    "ROLE_NOT_FOUND",
    `Unknown role or harness '${trimmed}'; use role:<slug>, harness:<id>, or existing:<threadId>`,
  );
}

export async function createGroupRoomFromCli(
  input: GroupCliCreateParams,
  callerThreadId: HostThreadId | undefined,
  deps: CliMemberResolveDeps & {
    readonly create: (
      params: GroupsCreateParams,
      options?: { readonly createdByThreadId?: HostThreadId; readonly leaderHandle?: string },
    ) => Promise<{ room: GroupRoom }>;
    readonly updateMemory: (params: GroupsUpdateMemoryParams) => Promise<GroupsUpdateMemoryResult>;
  },
): Promise<{ room: GroupRoom }> {
  const { initialMemory, leaderHandle, members: rawMembers, ...rest } = input;
  if (initialMemory !== undefined) {
    const limit = resolveGroupMemoryMaxBytes(
      input.memoryMaxBytes !== undefined ? { memoryMaxBytes: input.memoryMaxBytes } : undefined,
    );
    const actual = groupUtf8ByteLength(initialMemory);
    if (actual > limit) {
      throw invalid(`Shared room memory (${actual} bytes) exceeds the ${limit}-byte room limit`);
    }
  }
  const members: GroupCreateMemberInput[] = [];
  for (const member of rawMembers) {
    members.push(await resolveCliMemberInput(member, deps));
  }
  const created = await deps.create(
    { ...rest, members },
    {
      ...(callerThreadId !== undefined ? { createdByThreadId: callerThreadId } : {}),
      ...(leaderHandle !== undefined ? { leaderHandle } : {}),
    },
  );
  if (initialMemory !== undefined && initialMemory.trim().length > 0) {
    try {
      const updated = await deps.updateMemory({
        roomId: created.room.roomId,
        content: initialMemory,
      });
      return { room: updated.room };
    } catch (error) {
      const code = error instanceof DelegationControlError ? error.code : "INTERNAL_ERROR";
      const message = nonBlankGroupErrorMessage(error, "Failed to save initial shared room memory");
      throw new DelegationControlError(
        code,
        `Room ${created.room.roomId} was created, but initial shared room memory failed: ${message}. Retry with group memory update instead of group create.`,
        {
          ...(error instanceof DelegationControlError ? error.details : undefined),
          roomId: created.room.roomId,
        },
      );
    }
  }
  return created;
}

export interface DeleteGroupRoomCliDeps {
  readonly store: Pick<GroupRoomStore, "getGroupRoom" | "listGroupRooms" | "listGroupRoomsStrict">;
  readonly lockRoom: <T>(roomId: string, work: () => Promise<T>) => Promise<T>;
  readonly deleteRoomLocked: (roomId: string) => Promise<{ deleted: boolean }>;
  readonly diagnose: (error: unknown) => void;
  readonly isSeatBusy: (member: GroupMember) => boolean;
  readonly withThreadBindingLock: <T>(
    threadIds: readonly string[],
    work: () => Promise<T>,
  ) => Promise<T>;
  readonly threadStillBoundElsewhere: (threadKey: string, strict: boolean) => Promise<boolean>;
  readonly archiveThread?:
    | ((
        threadId: HostThreadId,
        harnessId: HarnessId,
      ) => Promise<{
        archived: boolean;
        discarded?: boolean;
        alreadyArchived?: boolean;
        busy?: boolean;
        shared?: boolean;
      }>)
    | undefined;
}

export async function deleteGroupRoomFromCli(
  input: GroupCliDeleteParams,
  callerThreadId: string | undefined,
  deps: DeleteGroupRoomCliDeps,
): Promise<GroupCliDeleteResult> {
  const { roomId, archiveThreads } = input;
  const outcome = await deps.lockRoom(roomId, async () => {
    const room = await deps.store.getGroupRoom(roomId);
    if (callerThreadId !== undefined) {
      if (!room || room.createdByThreadId !== callerThreadId) {
        throw new DelegationControlError(
          "FORBIDDEN",
          "Only the room creator or a dispatch client can delete this group room",
        );
      }
    }
    if (!room) {
      return { deleted: false, snapshot: null as GroupRoom | null };
    }
    const { deleted } = await deps.deleteRoomLocked(roomId);
    return { deleted, snapshot: room };
  });
  const archivedThreadIds: HostThreadId[] = [];
  const discardedThreadIds: HostThreadId[] = [];
  const skippedThreads: GroupCliDeleteSkippedThread[] = [];
  const failedThreads: GroupCliDeleteFailedThread[] = [];
  if (!outcome.deleted || !outcome.snapshot || archiveThreads !== true) {
    return {
      roomId,
      deleted: outcome.deleted,
      archivedThreadIds,
      discardedThreadIds,
      skippedThreads,
      failedThreads,
    };
  }

  // Deduplicate local and remote members by composite identity. If a local Thread appeared
  // as both room-created and pre-existing in the room history, fail closed as preexisting.
  const candidates = new Map<string, { member: GroupMember; createdByRoom: boolean }>();
  for (const member of outcome.snapshot.members) {
    const key = memberThreadKey(member);
    const prev = candidates.get(key);
    if (!prev) {
      candidates.set(key, {
        member,
        createdByRoom: member.threadCreatedByRoom === true,
      });
    } else {
      if (member.threadCreatedByRoom !== true) prev.createdByRoom = false;
      if (prev.member.status === "removed" && member.status !== "removed") {
        prev.member = member;
      }
    }
  }

  let sharedThreadIds: Set<string> | null = null;
  try {
    const remainingRooms = deps.store.listGroupRoomsStrict
      ? await deps.store.listGroupRoomsStrict()
      : await deps.store.listGroupRooms();
    sharedThreadIds = new Set<string>();
    for (const other of remainingRooms) {
      for (const m of other.members) {
        if (m.status !== "removed" && m.hostId === undefined) {
          sharedThreadIds.add(m.threadId);
        }
      }
    }
  } catch (error) {
    deps.diagnose(error);
  }

  const toArchive: GroupMember[] = [];
  for (const { member, createdByRoom } of candidates.values()) {
    if (member.hostId !== undefined) {
      skippedThreads.push({
        threadId: member.threadId,
        displayName: member.displayName,
        reason: "remote",
      });
      continue;
    }
    if (!createdByRoom) {
      skippedThreads.push({
        threadId: member.threadId,
        displayName: member.displayName,
        reason: "preexisting",
      });
      continue;
    }
    if (sharedThreadIds === null) {
      failedThreads.push({
        threadId: member.threadId,
        displayName: member.displayName,
        message: "Could not verify whether the member Thread is shared with other rooms",
      });
      continue;
    }
    if (sharedThreadIds.has(member.threadId)) {
      skippedThreads.push({
        threadId: member.threadId,
        displayName: member.displayName,
        reason: "shared",
      });
      continue;
    }
    if (deps.isSeatBusy(member)) {
      skippedThreads.push({
        threadId: member.threadId,
        displayName: member.displayName,
        reason: "busy",
      });
      continue;
    }
    if (!deps.archiveThread) {
      skippedThreads.push({
        threadId: member.threadId,
        displayName: member.displayName,
        reason: "unsupported",
      });
      continue;
    }
    toArchive.push(member);
  }

  const settled = await Promise.allSettled(
    toArchive.map(async (member) => ({
      member,
      result: await deps.withThreadBindingLock([member.threadId], async () => {
        if (await deps.threadStillBoundElsewhere(memberThreadKey(member), true)) {
          return { archived: false, shared: true };
        }
        if (deps.isSeatBusy(member)) {
          return { archived: false, busy: true };
        }
        return deps.archiveThread!(member.threadId, member.harnessId);
      }),
    })),
  );
  for (const [index, entry] of settled.entries()) {
    const member = toArchive[index]!;
    if (entry.status === "rejected") {
      failedThreads.push({
        threadId: member.threadId,
        displayName: member.displayName,
        message: nonBlankGroupErrorMessage(entry.reason, "Failed to archive member Thread"),
      });
      continue;
    }
    const { result } = entry.value;
    if (result.discarded) {
      discardedThreadIds.push(member.threadId);
    } else if (result.archived) {
      archivedThreadIds.push(member.threadId);
    } else if (result.shared) {
      skippedThreads.push({
        threadId: member.threadId,
        displayName: member.displayName,
        reason: "shared",
      });
    } else if (result.busy) {
      skippedThreads.push({
        threadId: member.threadId,
        displayName: member.displayName,
        reason: "busy",
      });
    } else if (result.alreadyArchived) {
      skippedThreads.push({
        threadId: member.threadId,
        displayName: member.displayName,
        reason: "already_archived",
      });
    }
  }

  return {
    roomId,
    deleted: true,
    archivedThreadIds,
    discardedThreadIds,
    skippedThreads,
    failedThreads,
  };
}

export function addGroupMemberFromCli<T>(
  input: GroupCliAddMemberParams,
  callerThreadId: string | undefined,
  deps: CliMemberResolveDeps & {
    readonly lockRoom: <R>(roomId: string, work: () => Promise<R>) => Promise<R>;
    readonly getRoom: (roomId: string) => Promise<GroupRoom>;
    readonly addMemberLocked: (room: GroupRoom, member: GroupCreateMemberInput) => Promise<T>;
  },
): Promise<T> {
  return deps.lockRoom(input.roomId, async () => {
    const room = await deps.getRoom(input.roomId);
    if (callerThreadId !== undefined && room.createdByThreadId !== callerThreadId) {
      throw new DelegationControlError(
        "FORBIDDEN",
        "Only the room creator or a dispatch client can add group members",
      );
    }
    const resolved = await resolveCliMemberInput(input.member, deps);
    return deps.addMemberLocked(room, resolved);
  });
}

export function removeGroupMemberFromCli(
  input: GroupCliRemoveMemberParams,
  callerThreadId: string | undefined,
  deps: {
    readonly lockRoom: <R>(roomId: string, work: () => Promise<R>) => Promise<R>;
    readonly getRoom: (roomId: string) => Promise<GroupRoom>;
    readonly selectSeatMember: (
      room: GroupRoom,
      target: GroupCliRemoveMemberParams,
      options: { allowDisplayName: true; removedMessage: string },
    ) => GroupMember;
    readonly removeMemberLocked: (
      room: GroupRoom,
      memberId: string,
    ) => Promise<GroupCliRemoveMemberResult>;
  },
): Promise<GroupCliRemoveMemberResult> {
  return deps.lockRoom(input.roomId, async () => {
    const room = await deps.getRoom(input.roomId);
    if (callerThreadId !== undefined && room.createdByThreadId !== callerThreadId) {
      throw new DelegationControlError(
        "FORBIDDEN",
        "Only the room creator or a dispatch client can remove group members",
      );
    }
    const member = deps.selectSeatMember(room, input, {
      allowDisplayName: true,
      removedMessage: "Group member is already removed",
    });
    return deps.removeMemberLocked(room, member.memberId);
  });
}

export interface GroupCliPostFlightLike {
  readonly turnId?: string | undefined;
  readonly completing?: boolean | undefined;
  readonly steered?: boolean | undefined;
  readonly wake: { readonly roomId: string };
}

export function prepareGroupCliPost<TFlight extends GroupCliPostFlightLike>(
  room: GroupRoom,
  input: GroupsPostMessageParams,
  handles: readonly string[],
  threadId: string | undefined,
  deps: {
    readonly getFlight: (threadKey: string) => TFlight | undefined;
    readonly isDirectInputDetached: (threadKey: string) => boolean;
    readonly isHandoffPaused: (threadKey: string) => boolean;
    readonly hasActiveTurn: (threadKey: string) => boolean;
  },
):
  | { readonly kind: "notice" }
  | {
      readonly kind: "message";
      readonly params: GroupsPostMessageParams;
      readonly member: GroupMember | undefined;
      readonly flight: TFlight | undefined;
      readonly directTurn: boolean;
      readonly creatorThreadId: HostThreadId | undefined;
    } {
  if (input.notice) {
    if (threadId)
      throw new DelegationControlError("FORBIDDEN", "Group members cannot post system notices");
    if (handles.length > 0) throw invalid("--notice cannot be combined with --to");
    return { kind: "notice" };
  }
  const member = threadId
    ? room.members.find(
        (m) => m.hostId === undefined && m.threadId === threadId && m.status !== "removed",
      )
    : undefined;
  const isCreator =
    threadId !== undefined &&
    room.createdByThreadId !== undefined &&
    room.createdByThreadId === threadId;
  if (threadId && !member && !isCreator)
    throw new DelegationControlError(
      "FORBIDDEN",
      "The calling Thread is not a member of this room",
    );
  const threadKey = member ? memberThreadKey(member) : undefined;
  const flight = threadKey !== undefined ? deps.getFlight(threadKey) : undefined;
  const hasActiveRoomFlight =
    flight !== undefined &&
    flight.turnId !== undefined &&
    !flight.completing &&
    !flight.steered &&
    flight.wake.roomId === room.roomId;
  const directTurn =
    threadKey !== undefined && !hasActiveRoomFlight && deps.isDirectInputDetached(threadKey);
  if (directTurn) {
    // A 1:1 steer on a group Turn does not grant a new public dispatch.
    if (
      member?.status !== "active" ||
      member.memberId !== room.leaderMemberId ||
      flight ||
      deps.isHandoffPaused(threadKey) ||
      !deps.hasActiveTurn(threadKey)
    ) {
      throw new DelegationControlError(
        "FORBIDDEN",
        "This Thread is currently in a 1:1 direct chat session and cannot post to the group room. Reply directly in the 1:1 conversation instead; wait for an @mention in the group or a group-initiated turn before posting to the group.",
      );
    }
    if (room.relayPaused)
      throw new DelegationControlError(
        "FORBIDDEN",
        "Group relay is paused. Wait for a human to resume relay before posting from 1:1.",
      );
  }
  const targets = handles
    .filter((handle) => handle !== "all")
    .map((handle) => {
      const target = room.members.find((m) => m.handle === handle && m.status !== "removed");
      if (!target) throw invalid(`Unknown group handle @${handle}`);
      return target.memberId;
    });
  return {
    kind: "message",
    params: {
      ...input,
      ...(handles.length ? { targetMemberIds: targets } : {}),
      ...(!threadId && handles.includes("all") ? { mentionAll: true } : {}),
    },
    member,
    flight,
    directTurn,
    creatorThreadId:
      !member && isCreator && room.createdByThreadId !== undefined
        ? room.createdByThreadId
        : undefined,
  };
}

export function authorizeGroupCliLeaderReset(
  room: GroupRoom,
  input: GroupCliResetMemberParams,
  callerThreadId: string,
  selectSeatMember: (
    room: GroupRoom,
    target: GroupCliResetMemberParams,
    options: { allowDisplayName: true },
  ) => GroupMember,
): void {
  const caller = room.members.find(
    (m) => m.hostId === undefined && m.threadId === callerThreadId && m.status !== "removed",
  );
  if (!caller) {
    throw new DelegationControlError(
      "FORBIDDEN",
      "The calling Thread is not a member of this room",
    );
  }
  if (room.leaderMemberId === undefined || room.leaderMemberId !== caller.memberId) {
    throw new DelegationControlError(
      "FORBIDDEN",
      "Only the active group leader can reset teammate sessions",
    );
  }
  if (caller.status !== "active") {
    throw new DelegationControlError(
      "FORBIDDEN",
      "Muted group leaders cannot reset teammate sessions",
    );
  }
  const member = selectSeatMember(room, input, { allowDisplayName: true });
  if (
    member.memberId === caller.memberId ||
    (member.hostId === undefined && member.threadId === callerThreadId)
  ) {
    throw new DelegationControlError("FORBIDDEN", "The group leader cannot reset its own session");
  }
}
