import type { GroupAssignment, GroupRoom, GroupTaskCommand } from "@codexhost/shared-contracts";
import { DelegationControlError } from "./delegation-types.js";
import type { GroupRoomStore } from "./group-room-host.js";
import {
  assertGroupCliMemoryReadAccess,
  assertGroupCliMemoryWriteAccess,
} from "./group-room-cli-lifecycle.js";
export function taskSummary(room: GroupRoom, caller?: string) {
  assertGroupCliMemoryReadAccess(room, caller);
  const tasks = (room.assignments ?? []).map((task) => {
    const owner = room.members.find(
      (m) =>
        m.memberId === task.ownerId &&
        !m.hostId &&
        m.threadId === task.ownerThreadId &&
        m.status === "active",
    );
    const next =
      task.status === "accepted"
        ? "complete"
        : !owner
          ? "handoff"
          : task.status === "submitted"
            ? "leader"
            : "owner";
    return { ...task, next, owner: owner?.handle };
  });
  return {
    roomId: room.roomId,
    tasks,
    summary: {
      total: tasks.length,
      accepted: tasks.filter((t) => t.next === "complete").length,
      leader: tasks.filter((t) => t.next === "leader").length,
      handoff: tasks.filter((t) => t.next === "handoff").length,
    },
  };
}

const conflict = (message: string) => new DelegationControlError("CONFLICT", message);
const forbidden = () =>
  new DelegationControlError("FORBIDDEN", "此操作需要当前群领队或对应任务负责人");

async function publicMessage(store: GroupRoomStore, room: GroupRoom, seq: number) {
  const { messages } = await store.readGroupMessages(room.roomId, {
    fromSeq: seq,
    toSeq: seq,
    limit: 1,
  });
  const msg = messages[0];
  if (
    !msg ||
    msg.seq !== seq ||
    msg.visibleToMemberIds !== undefined ||
    msg.senderType === "system" ||
    msg.interactionAnswer
  )
    throw conflict("只能关联公开的普通群消息");
  return msg;
}

// Called under the room lock. Only an explicit public reply can become evidence.
export async function changeAssignment(
  room: GroupRoom,
  command: GroupTaskCommand,
  caller: string | undefined,
  store: GroupRoomStore,
) {
  assertGroupCliMemoryWriteAccess(room, caller);
  const active = room.members.filter((m) => !m.hostId && m.status === "active");
  const actor = active.find((m) => m.threadId === caller);
  const { sourceSeq, action, expectedVersion } = command;
  const tasks = room.assignments ?? [];
  const task = tasks.find((t) => t.sourceSeq === sourceSeq);
  if (action === "submit") {
    if (!actor || actor.memberId !== task?.ownerId || actor.threadId !== task.ownerThreadId)
      throw forbidden();
  } else if (caller !== undefined && (!actor || actor.memberId !== room.leaderMemberId))
    throw forbidden();
  if ((task?.version ?? 0) !== expectedVersion || task?.status === "accepted")
    throw conflict("任务版本已变化或已验收，请先读取最新状态");
  if (command.action === "assign" || command.action === "handoff") {
    if (Boolean(task) !== (action === "handoff"))
      throw conflict("新任务使用 assign，交接已有任务使用 handoff");
    if (!task && tasks.length >= 100) throw conflict("已达到群任务上限");
    const owner = active.find((m) => m.handle === command.member);
    if (!owner) throw conflict("需要活跃的本机成员");
    await publicMessage(store, room, sourceSeq);
    // An append can survive a crash before the room metadata is saved.
    const tail = (await store.readGroupMessages(room.roomId, { limit: 1 })).messages[0];
    const next: GroupAssignment = {
      sourceSeq,
      ownerId: owner.memberId,
      ownerThreadId: owner.threadId,
      attempt: (task?.attempt ?? 0) + 1,
      version: expectedVersion + 1,
      afterSeq: Math.max(room.lastSeq, tail?.seq ?? 0),
      status: "assigned",
    };
    room.assignments = [...tasks.filter((t) => t !== task), next];
    return true;
  }
  if (
    !task ||
    !active.some((m) => m.memberId === task.ownerId && m.threadId === task.ownerThreadId)
  )
    throw conflict("任务不存在或席位已变化，需要重新交接");
  if (command.action === "submit" && task.status === "assigned") {
    const reply = await publicMessage(store, room, command.evidenceSeq);
    if (
      reply.seq <= task.afterSeq ||
      reply.senderType !== "agent" ||
      reply.senderHostId ||
      reply.senderMemberId !== task.ownerId ||
      reply.senderThreadId !== task.ownerThreadId ||
      !reply.sourceTurnId ||
      (reply.replyToSeq !== sourceSeq && reply.triggerSeq !== sourceSeq)
    )
      throw conflict("交付证据必须是本次指派后负责人针对原消息的公开回复");
    task.evidenceSeq = reply.seq;
    task.turnId = reply.sourceTurnId;
    task.status = "submitted";
  } else if (
    command.action === "accept" &&
    task.status === "submitted" &&
    task.turnId &&
    task.evidenceSeq
  ) {
    task.status = "accepted";
  } else throw conflict("当前任务状态不支持此操作");
  task.version++;
  return true;
}
