import type { GroupAssignment, GroupRoom, GroupDecisionCommand } from "@codexhost/shared-contracts";
import { DelegationControlError } from "./delegation-types.js";
import type { GroupRoomStore } from "./group-room-host.js";
import type { seatMember } from "./group-room-members.js";

function activeOwner(room: GroupRoom, task: GroupAssignment) {
  return room.members.find(
    (m) =>
      !m.hostId &&
      m.status === "active" &&
      m.memberId === task.ownerId &&
      m.threadId === task.ownerThreadId,
  );
}

export function hasDecisionLeader(room: GroupRoom) {
  return room.members.some(
    (m) => m.memberId === room.leaderMemberId && !m.hostId && m.status === "active",
  );
}

export function decisionState(room: GroupRoom, task: GroupAssignment) {
  if (task.status === "accepted") return "complete";
  if (!activeOwner(room, task)) return "handoff";
  if (task.status === "submitted") return "review";
  if (!task.decision) return "assigned";
  return task.decision.answer ? "answered" : "pending";
}

export function decisionSummary(room: GroupRoom) {
  const tasks = (room.assignments ?? []).map((task) => {
    const owner = activeOwner(room, task);
    const next = decisionState(room, task);
    return { ...task, owner: owner?.handle, next };
  });
  return {
    roomId: room.roomId,
    tasks,
    summary: {
      leaderRequired: !hasDecisionLeader(room),
      pending: tasks.filter((t) => t.next === "pending").length,
      review: tasks.filter((t) => t.next === "review").length,
      handoff: tasks.filter((t) => t.next === "handoff").length,
    },
  };
}

const conflict = (message: string) => new DelegationControlError("CONFLICT", message);
const forbidden = () =>
  new DelegationControlError("FORBIDDEN", "请由当前群领队分配或答复，由本次负责人提问");

// The caller holds the room lock through the subsequent save.
export async function changeDecision(
  room: GroupRoom,
  caller: string,
  command: GroupDecisionCommand,
  store: GroupRoomStore,
  selectMember: typeof seatMember,
) {
  const actor = room.members.find(
    (m) => !m.hostId && m.status === "active" && m.threadId === caller,
  );
  const { sourceSeq, expectedVersion } = command;
  const tasks = room.assignments ?? [];
  const task = tasks.find((t) => t.sourceSeq === sourceSeq);
  if (
    !actor ||
    (command.action === "ask"
      ? !task || actor !== activeOwner(room, task)
      : actor.memberId !== room.leaderMemberId)
  )
    throw forbidden();
  if (task && task.status !== "assigned") throw conflict("任务已提交或验收，请核对最新任务状态");
  const prior = task?.decision;
  // A retry can carry the original version even after the leader has replied.
  if (
    command.action === "ask" &&
    task &&
    prior?.question === command.message &&
    expectedVersion >= prior.askedAtVersion &&
    expectedVersion <= task.version
  )
    return false;
  if ((task?.version ?? 0) !== expectedVersion) throw conflict("版本已变化，请重新读取群决策");
  if (command.action === "route") {
    if (!task && tasks.length >= 100) throw conflict("已达到群任务上限");
    const owner = selectMember(room, command.member, { allowDisplayName: true });
    if (owner.hostId || owner.status !== "active") throw conflict("需要活跃的本机成员");
    const [source] = (
      await store.readGroupMessages(room.roomId, { fromSeq: sourceSeq, toSeq: sourceSeq, limit: 1 })
    ).messages;
    if (
      !source ||
      source.seq !== sourceSeq ||
      source.visibleToMemberIds !== undefined ||
      source.senderType === "system" ||
      source.interactionAnswer
    )
      throw conflict("只能关联公开的普通群消息");
    const [tail] = (await store.readGroupMessages(room.roomId, { limit: 1 })).messages;
    room.assignments = [
      ...tasks.filter((t) => t !== task),
      {
        sourceSeq,
        ownerId: owner.memberId,
        ownerThreadId: owner.threadId,
        attempt: (task?.attempt ?? 0) + 1,
        version: expectedVersion + 1,
        afterSeq: Math.max(room.lastSeq, tail?.seq ?? 0),
        status: "assigned",
      },
    ];
    return true;
  }
  if (!task || !activeOwner(room, task)) throw conflict("请先为公开消息分配当前负责人");
  if (command.action === "ask") {
    if (!hasDecisionLeader(room)) throw conflict("请先在群设置中恢复活跃的本机领队");
    if (prior && !prior.answer) throw conflict("已有问题待领队答复");
    task.decision = { question: command.message, askedAtVersion: expectedVersion };
  } else {
    if (!prior || prior.answer) throw conflict("没有待答问题");
    prior.answer = command.message;
  }
  task.version++;
  return true;
}
