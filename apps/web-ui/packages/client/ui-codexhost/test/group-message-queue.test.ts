import { afterEach, describe, expect, it, vi } from "vitest";
import {
  formatGroupMemberMentionLink,
  type GroupMember,
  type GroupMessage,
  type GroupRoom,
} from "@codexhost/shared-contracts";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionStatusSnapshot } from "@deepseek-ai/dsh-client-ui-session/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { groupsApi } from "../src/client/groups/api.ts";
import zh from "../src/client/groups/locales/zh.json";
import {
  canSaveQueuedItemEdit,
  formatWaitingMembersSummary,
  resolveQueuedItemBadgeState,
} from "../src/client/groups/GroupQueueDock.tsx";
import {
  buildEditedQueuedMessage,
  deriveGroupPendingDeliveries,
  evaluateGroupMessageWaitState,
  GroupMessageQueueStore,
} from "../src/client/groups/message-queue.ts";
import { GroupStore } from "../src/client/groups/store.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

function makeMember(
  id: string,
  displayName: string,
  overrides: Partial<GroupMember> = {},
): GroupMember {
  return {
    memberId: id,
    threadId: `thread-${id}`,
    handle: id,
    displayName,
    harnessId: "codex",
    status: "active",
    joinedAtSeq: 0,
    lastDeliveredSeq: 0,
    lastRosterVersion: 1,
    lastMemoryVersion: 0,
    createdAt: "2026-12-08T00:00:00.000Z",
    ...overrides,
  };
}

function makeRoom(members: GroupMember[], overrides: Partial<GroupRoom> = {}): GroupRoom {
  return {
    roomId: "11111111-1111-4111-8111-111111111111",
    title: "Test Group",
    defaultCwd: "/workspace",
    unmentionedPolicy: "none",
    allowAgentMentions: true,
    maxAgentHops: 10,
    lastSeq: 1,
    rosterVersion: 1,
    memoryVersion: 0,
    humanEpoch: 1,
    relayPaused: false,
    pinned: false,
    createdAt: "2026-12-08T00:00:00.000Z",
    updatedAt: "2026-12-08T00:00:00.000Z",
    members,
    ...overrides,
  };
}

function makeMessage(seq: number, overrides: Partial<GroupMessage> = {}): GroupMessage {
  return {
    roomId: "11111111-1111-4111-8111-111111111111",
    seq,
    messageId: `msg-${seq}`,
    senderType: "user",
    content: `message #${seq}`,
    mentionedMemberIds: [],
    hopCount: 0,
    createdAt: "2026-12-08T00:00:00.000Z",
    ...overrides,
  };
}

const emptySessionList: SessionListState = {
  ids: [],
  byId: {},
  loaded: true,
  hasMore: false,
  loadingMore: false,
} as unknown as SessionListState;

function makeStatuses(
  entries: Record<
    string,
    { running?: boolean; pendingInteraction?: { kind: "approval" | "plan-review" | "question" } }
  >,
): SessionStatusSnapshot {
  const map = new Map<SessionId, unknown>();
  for (const [threadId, value] of Object.entries(entries)) {
    map.set(threadId as SessionId, value);
  }
  return map as unknown as SessionStatusSnapshot;
}

const zhT = ((key: keyof typeof zh, params?: Record<string, string>) => {
  let value = zh[key];
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      value = value.replaceAll(`{${k}}`, v);
    }
  }
  return value;
}) as unknown as TranslateNS<"codexhostGroups">;

describe("evaluateGroupMessageWaitState (unified dynamic-decrement model)", () => {
  const memberA = makeMember("a", "前端工程师");
  const memberB = makeMember("b", "架构师");
  const memberC = makeMember("c", "测试专家");
  const memberD = makeMember("d", "安全审计");

  it("never queues record-only messages with no resolved targets", () => {
    const room = makeRoom([memberA, memberB], { unmentionedPolicy: "none" });
    const statuses = makeStatuses({
      "thread-a": { running: true },
      "thread-b": { running: true },
    });
    const res = evaluateGroupMessageWaitState({
      room,
      content: "记一条背景笔记",
      sessionList: emptySessionList,
      sessionStatuses: statuses,
    });
    expect(res.shouldQueue).toBe(false);
    expect(res.waitingMembers).toHaveLength(0);
  });

  it("sends immediately when at least one target member is idle (1 idle + 3 busy)", () => {
    const room = makeRoom([memberA, memberB, memberC, memberD], {
      pendingWakes: [{ memberId: "d", triggerSeq: 5, hop: 0 }],
    });
    const statuses = makeStatuses({
      "thread-b": { running: true },
      "thread-c": { pendingInteraction: { kind: "approval" } },
    });
    const content = [
      formatGroupMemberMentionLink("前端工程师", "a"),
      formatGroupMemberMentionLink("架构师", "b"),
      formatGroupMemberMentionLink("测试专家", "c"),
      formatGroupMemberMentionLink("安全审计", "d"),
      "请一起评审",
    ].join(" ");
    const res = evaluateGroupMessageWaitState({
      room,
      content,
      sessionList: emptySessionList,
      sessionStatuses: statuses,
    });
    expect(res.shouldQueue).toBe(false);
    expect(res.readyMembers.map((m) => m.memberId)).toEqual(["a"]);
    expect(res.waitingMembers.map((w) => [w.member.memberId, w.reason])).toEqual([
      ["b", "running"],
      ["c", "needs-you"],
      ["d", "pending"],
    ]);
  });

  it("queues in State 1 only when all resolved target members are busy (including awakened barrier)", () => {
    const room = makeRoom([memberA, memberB, memberC, memberD], {
      pendingWakes: [{ memberId: "d", triggerSeq: 5, hop: 0 }],
    });
    const statuses = makeStatuses({
      "thread-b": { running: true },
      "thread-c": { pendingInteraction: { kind: "question" } },
    });
    const content = [
      formatGroupMemberMentionLink("前端工程师", "a"),
      formatGroupMemberMentionLink("架构师", "b"),
      formatGroupMemberMentionLink("测试专家", "c"),
      formatGroupMemberMentionLink("安全审计", "d"),
      "全员并发检查",
    ].join(" ");

    const allBusy = evaluateGroupMessageWaitState({
      room,
      content,
      sessionList: emptySessionList,
      sessionStatuses: statuses,
      recentlyAwakenedMemberIds: new Set(["a"]),
    });
    expect(allBusy.shouldQueue).toBe(true);
    expect(
      evaluateGroupMessageWaitState({
        room,
        content: formatGroupMemberMentionLink("!架构师", "b"),
        sessionList: emptySessionList,
        sessionStatuses: statuses,
      }).shouldQueue,
    ).toBe(false);
    expect(allBusy.readyMembers).toHaveLength(0);
    expect(allBusy.waitingMembers).toHaveLength(4);
    expect(formatWaitingMembersSummary(allBusy.waitingMembers, zhT)).toBe(
      "等待 @前端工程师 等 4 人",
    );

    // Once A is released from barrier and idle, the message becomes eligible to send immediately.
    const aIdle = evaluateGroupMessageWaitState({
      room,
      content,
      sessionList: emptySessionList,
      sessionStatuses: statuses,
    });
    expect(aIdle.shouldQueue).toBe(false);
    expect(aIdle.readyMembers.map((m) => m.memberId)).toEqual(["a"]);
  });

  it("evaluates queue wait state using replyToMemberId when unmentionedPolicy is none", () => {
    const room = makeRoom([memberA, memberB], { unmentionedPolicy: "none" });
    const busyB = evaluateGroupMessageWaitState({
      room,
      content: "补充一下刚才的问题",
      replyToMemberId: "b",
      sessionList: emptySessionList,
      sessionStatuses: makeStatuses({ "thread-b": { running: true } }),
    });
    expect(busyB.shouldQueue).toBe(true);
    expect(busyB.target.source).toBe("reply");
    expect(busyB.waitingMembers.map((w) => w.member.memberId)).toEqual(["b"]);

    const idleB = evaluateGroupMessageWaitState({
      room,
      content: "补充一下刚才的问题",
      replyToMemberId: "b",
      sessionList: emptySessionList,
      sessionStatuses: makeStatuses({ "thread-a": { running: true } }),
    });
    expect(idleB.shouldQueue).toBe(false);
    expect(idleB.readyMembers.map((m) => m.memberId)).toEqual(["b"]);
  });
});

describe("deriveGroupPendingDeliveries (State 2 live projection)", () => {
  const memberA = makeMember("a", "前端工程师", { lastDeliveredSeq: 10 });
  const memberB = makeMember("b", "架构师", { lastDeliveredSeq: 8 });
  const memberC = makeMember("c", "测试专家", { lastDeliveredSeq: 8 });
  const memberD = makeMember("d", "安全审计", { lastDeliveredSeq: 8 });

  const msg10 = makeMessage(10, {
    content: `${formatGroupMemberMentionLink("前端工程师", "a")} ${formatGroupMemberMentionLink("架构师", "b")} ${formatGroupMemberMentionLink("测试专家", "c")} ${formatGroupMemberMentionLink("安全审计", "d")} 请核对发布清单`,
    mentionedMemberIds: ["a", "b", "c", "d"],
  });
  const msg12 = makeMessage(12, {
    content: `${formatGroupMemberMentionLink("安全审计", "d")} 顺便复核权限边界`,
    mentionedMemberIds: ["d"],
  });

  it("dynamically decrements waiting members from 3 -> 2 -> 1 -> empty as pendingWakes drain", () => {
    const statuses = makeStatuses({
      "thread-b": { running: true },
      "thread-c": { pendingInteraction: { kind: "approval" } },
      "thread-d": { running: true },
    });

    const threeWaiting = deriveGroupPendingDeliveries({
      room: makeRoom([memberA, memberB, memberC, memberD], {
        pendingWakes: [
          { memberId: "b", triggerSeq: 10, hop: 0 },
          { memberId: "c", triggerSeq: 10, hop: 0 },
          { memberId: "d", triggerSeq: 10, hop: 0 },
        ],
      }),
      messages: [msg10],
      sessionList: emptySessionList,
      sessionStatuses: statuses,
    });
    expect(threeWaiting).toHaveLength(1);
    expect(threeWaiting[0]?.message?.seq).toBe(10);
    expect(threeWaiting[0]?.isRelay).toBe(false);
    expect(formatWaitingMembersSummary(threeWaiting[0]!.waitingMembers, zhT)).toBe(
      "等待 @架构师 等 3 人",
    );
    expect(threeWaiting[0]!.waitingMembers.map((w) => [w.member.memberId, w.reason])).toEqual([
      ["b", "running"],
      ["c", "needs-you"],
      ["d", "running"],
    ]);

    const twoWaiting = deriveGroupPendingDeliveries({
      room: makeRoom([memberA, memberB, memberC, memberD], {
        pendingWakes: [
          { memberId: "c", triggerSeq: 10, hop: 0 },
          { memberId: "d", triggerSeq: 10, hop: 0 },
        ],
      }),
      messages: [msg10],
      sessionList: emptySessionList,
      sessionStatuses: statuses,
    });
    expect(formatWaitingMembersSummary(twoWaiting[0]!.waitingMembers, zhT)).toBe(
      "等待 @测试专家、@安全审计",
    );

    const oneWaiting = deriveGroupPendingDeliveries({
      room: makeRoom([memberA, memberB, memberC, memberD], {
        pendingWakes: [{ memberId: "d", triggerSeq: 10, hop: 0 }],
      }),
      messages: [msg10],
      sessionList: emptySessionList,
      sessionStatuses: statuses,
    });
    expect(formatWaitingMembersSummary(oneWaiting[0]!.waitingMembers, zhT)).toBe("等待 @安全审计");

    const empty = deriveGroupPendingDeliveries({
      room: makeRoom([memberA, memberB, memberC, memberD]),
      messages: [msg10],
      sessionList: emptySessionList,
      sessionStatuses: statuses,
    });
    expect(empty).toHaveLength(0);
  });

  it("groups pendingWakes by triggerSeq across separate posted messages and falls back safely when unmatched", () => {
    const statuses = makeStatuses({
      "thread-b": { running: true },
      "thread-d": { running: true },
    });
    const deliveries = deriveGroupPendingDeliveries({
      room: makeRoom([memberA, memberB, memberC, memberD], {
        pendingWakes: [
          { memberId: "d", triggerSeq: 12, hop: 0 },
          { memberId: "b", triggerSeq: 10, hop: 0 },
        ],
      }),
      messages: [msg10, msg12],
      sessionList: emptySessionList,
      sessionStatuses: statuses,
    });
    expect(deliveries.map((item) => item.triggerSeq)).toEqual([10, 12]);
    expect(deliveries[0]!.waitingMembers.map((w) => w.member.memberId)).toEqual(["b"]);
    expect(deliveries[1]!.waitingMembers.map((w) => w.member.memberId)).toEqual(["d"]);

    // Missing triggerSeq matches the latest unread user message mentioning that member.
    const inferred = deriveGroupPendingDeliveries({
      room: makeRoom([memberA, memberB], {
        pendingWakes: [{ memberId: "b", hop: 0 }],
      }),
      messages: [msg10],
      sessionList: emptySessionList,
      sessionStatuses: statuses,
    });
    expect(inferred).toHaveLength(1);
    expect(inferred[0]!.message?.seq).toBe(10);

    // Agent relay wake sets isRelay=true.
    const agentMsg = makeMessage(15, {
      senderType: "agent",
      senderMemberId: "a",
      senderName: "前端工程师",
      content: `${formatGroupMemberMentionLink("架构师", "b")} 请评审 PR`,
      mentionedMemberIds: ["b"],
      hopCount: 1,
    });
    const relay = deriveGroupPendingDeliveries({
      room: makeRoom([memberA, memberB], {
        pendingWakes: [{ memberId: "b", triggerSeq: 15, hop: 1 }],
      }),
      messages: [agentMsg],
      sessionList: emptySessionList,
      sessionStatuses: statuses,
    });
    expect(relay[0]?.isRelay).toBe(true);

    // Muted and removed members are excluded from State 2 pending deliveries.
    const mutedB = makeMember("b", "架构师", { status: "muted" });
    const skippedMuted = deriveGroupPendingDeliveries({
      room: makeRoom([memberA, mutedB], {
        pendingWakes: [{ memberId: "b", triggerSeq: 10, hop: 0 }],
      }),
      messages: [msg10],
      sessionList: emptySessionList,
      sessionStatuses: statuses,
    });
    expect(skippedMuted).toHaveLength(0);
  });
});

describe("buildEditedQueuedMessage and GroupMessageQueueStore", () => {
  const memberA = makeMember("a", "前端工程师");
  const memberB = makeMember("b", "架构师");

  it("preserves untouched mention spans while rebuilding serialized content", () => {
    const initialText = "@架构师 看看性能";
    const span = {
      start: 0,
      end: 4,
      token: "@架构师",
      label: "架构师",
      target: "b",
    };
    const rebuilt = buildEditedQueuedMessage(
      { draft: { text: initialText, spans: [span] }, annotations: [] },
      "@架构师 看看性能和内存占用",
      [memberA, memberB],
    );
    expect(rebuilt.draft.spans).toEqual([span]);
    expect(rebuilt.content).toContain("group-member://b");
    expect(rebuilt.content).toContain("性能和内存占用");

    const withArtifactBlock = buildEditedQueuedMessage(
      {
        draft: { text: initialText, spans: [span] },
        annotations: [],
        artifactAnnotationBlock: "<artifact-annotations>\n[c1] Fix chart\n</artifact-annotations>",
      },
      "@架构师 看看更新后的说明",
      [memberA, memberB],
    );
    expect(withArtifactBlock.content).toContain("更新后的说明");
    expect(withArtifactBlock.content).toContain("<artifact-annotations>");
    expect(withArtifactBlock.content).toContain("[c1] Fix chart");
  });

  it("supports enqueue, move, reorder, edit, delete, concurrency lock, error retention, and awakened barrier", async () => {
    const store = new GroupMessageQueueStore();
    const roomId = "11111111-1111-4111-8111-111111111111";
    const first = store.enqueue(roomId, {
      draft: { text: "@架构师 第一条", spans: [] },
      bodyContent: "@架构师 第一条",
      content: "@架构师 第一条",
    });
    const second = store.enqueue(roomId, {
      draft: { text: "@架构师 第二条", spans: [] },
      bodyContent: "@架构师 第二条",
      content: "@架构师 第二条",
    });
    expect(store.getSnapshot(roomId).items.map((i) => i.id)).toEqual([first.id, second.id]);

    expect(store.moveItem(roomId, second.id, "up")).toBe(true);
    expect(store.getSnapshot(roomId).items.map((i) => i.id)).toEqual([second.id, first.id]);

    expect(store.reorder(roomId, [first.id, second.id])).toBe(true);
    expect(store.getSnapshot(roomId).items.map((i) => i.id)).toEqual([first.id, second.id]);

    // Concurrency lock prevents overlapping dispatch; failure retains item with inline error.
    let rejectSend!: (err: Error) => void;
    const sendPromise = store.dispatchItem(
      roomId,
      first.id,
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectSend = reject;
        }),
    );
    const duplicate = await store.dispatchItem(roomId, first.id, async () => undefined);
    expect(duplicate).toBe(false);
    expect(store.isDispatching(roomId)).toBe(true);
    rejectSend(new Error("network down"));
    expect(await sendPromise).toBe(false);
    expect(store.getSnapshot(roomId).items[0]?.error).toBe("network down");

    // Successful dispatch removes the item.
    const ok = await store.dispatchItem(roomId, first.id, async () => undefined);
    expect(ok).toBe(true);
    expect(store.getSnapshot(roomId).items.map((i) => i.id)).toEqual([second.id]);

    // Awakened barrier ignores pendingWakes for seenBusy and only releases after real running->idle.
    store.markMembersAwakened(roomId, ["a"]);
    expect(store.getRecentlyAwakenedMemberIds(roomId)?.has("a")).toBe(true);
    const roomWithPending = makeRoom([memberA, memberB], {
      pendingWakes: [{ memberId: "a", triggerSeq: 2, hop: 0 }],
    });
    store.reconcileAwakenedBarrier(roomId, roomWithPending, emptySessionList, makeStatuses({}));
    expect(store.getRecentlyAwakenedMemberIds(roomId)?.has("a")).toBe(true);
    const room = makeRoom([memberA, memberB]);
    store.reconcileAwakenedBarrier(roomId, room, emptySessionList, makeStatuses({}));
    expect(store.getRecentlyAwakenedMemberIds(roomId)?.has("a")).toBe(true);

    store.reconcileAwakenedBarrier(
      roomId,
      room,
      emptySessionList,
      makeStatuses({ "thread-a": { running: true } }),
    );
    expect(store.getRecentlyAwakenedMemberIds(roomId)?.has("a")).toBe(true);
    store.reconcileAwakenedBarrier(roomId, room, emptySessionList, makeStatuses({}));
    expect(store.getRecentlyAwakenedMemberIds(roomId)).toBeUndefined();

    // Pause / resume and auto-clear pause when the last queued item is removed.
    store.pauseRoom(roomId);
    expect(store.getSnapshot(roomId).paused).toBe(true);
    store.resumeRoom(roomId);
    expect(store.getSnapshot(roomId).paused).toBe(false);
    store.pauseRoom(roomId);
    expect(store.getSnapshot(roomId).paused).toBe(true);
    expect(store.removeItem(roomId, second.id)).toBe(true);
    expect(store.getSnapshot(roomId).items).toHaveLength(0);
    expect(store.getSnapshot(roomId).paused).toBe(false);
    vi.useRealTimers();
    store.dispose();
  });

  it("integrates GroupStore.postMessage awakenedBarrier and GroupStore.stopRoom auto-dispatch pause", async () => {
    const roomId = "11111111-1111-4111-8111-111111111111";
    const room = makeRoom([memberA, memberB], {
      pendingWakes: [{ memberId: "b", triggerSeq: 2, hop: 0 }],
    });
    const postedMsg = makeMessage(2, {
      content: `${formatGroupMemberMentionLink("前端工程师", "a")} ${formatGroupMemberMentionLink("架构师", "b")} 核对`,
      mentionedMemberIds: ["a", "b"],
    });
    vi.spyOn(groupsApi, "postMessage").mockResolvedValue({
      room,
      message: postedMsg,
      awakenedMemberIds: ["a", "b"],
    });
    vi.spyOn(groupsApi, "stop").mockResolvedValue({
      room: { ...room, relayPaused: true, pendingWakes: undefined },
      clearedPendingMemberIds: ["b"],
    });

    const groupStore = new GroupStore({
      selectGroupPanel: () => {},
      closeGroupPanelIfActive: () => {},
      openNativeThread: () => {},
      isGroupPanelActive: () => true,
      markMemberSessionsRead: () => {},
    });
    try {
      await groupStore.postMessage({ roomId, content: postedMsg.content });
      // Only immediately awakened idle member A enters awakenedBarrier; busy B stays in pendingWakes.
      const barrier = groupStore.messageQueue.getRecentlyAwakenedMemberIds(roomId);
      expect(barrier?.has("a")).toBe(true);
      expect(barrier?.has("b")).toBe(false);

      // Enqueue a State 1 item, then stopRoom pauses auto-dispatch synchronously while keeping the item.
      groupStore.messageQueue.enqueue(roomId, {
        draft: { text: "@架构师 后续再看", spans: [] },
        bodyContent: "@架构师 后续再看",
        content: "@架构师 后续再看",
      });
      const stopPromise = groupStore.stopRoom(roomId);
      expect(groupStore.messageQueue.getSnapshot(roomId).paused).toBe(true);
      expect(groupStore.messageQueue.getSnapshot(roomId).items).toHaveLength(1);
      await stopPromise;
      expect(groupStore.messageQueue.getSnapshot(roomId).paused).toBe(true);
    } finally {
      groupStore.dispose();
    }
  });
});

describe("resolveQueuedItemBadgeState", () => {
  const memberA = makeMember("a", "前端工程师");

  it("shows ready green state only for an error-free, unpaused, online, non-editing head item with idle targets", () => {
    expect(
      resolveQueuedItemBadgeState({
        index: 0,
        hasError: false,
        paused: false,
        isEditing: false,
        remotePeerOffline: false,
        waitingMembers: [],
        t: zhT,
      }),
    ).toEqual({ tone: "ready", label: "即将发送…" });

    expect(
      resolveQueuedItemBadgeState({
        index: 1,
        hasError: false,
        paused: false,
        isEditing: false,
        remotePeerOffline: false,
        waitingMembers: [],
        t: zhT,
      }),
    ).toEqual({ tone: "queued-behind", label: "等待前序消息" });

    expect(
      resolveQueuedItemBadgeState({
        index: 0,
        hasError: true,
        paused: false,
        isEditing: false,
        remotePeerOffline: false,
        waitingMembers: [],
        t: zhT,
      }),
    ).toEqual({ tone: "error", label: "发送失败" });

    expect(
      resolveQueuedItemBadgeState({
        index: 0,
        hasError: false,
        paused: true,
        isEditing: false,
        remotePeerOffline: false,
        waitingMembers: [],
        t: zhT,
      }),
    ).toEqual({ tone: "paused", label: "已暂停" });

    expect(
      resolveQueuedItemBadgeState({
        index: 0,
        hasError: false,
        paused: false,
        isEditing: false,
        remotePeerOffline: true,
        waitingMembers: [],
        t: zhT,
      }),
    ).toEqual({ tone: "offline", label: "远端离线" });

    expect(
      resolveQueuedItemBadgeState({
        index: 0,
        hasError: false,
        paused: false,
        isEditing: false,
        remotePeerOffline: false,
        waitingMembers: [{ member: memberA, reason: "running" }],
        t: zhT,
      }),
    ).toEqual({ tone: "waiting", label: "等待 @前端工程师" });
  });
});

describe("private whisper queue and postMessage passthrough", () => {
  const memberA = makeMember("a", "前端工程师");
  const memberB = makeMember("b", "架构师");
  const room = makeRoom([memberA, memberB]);

  it("preserves private flag on queued items across edits and dispatch, while omitting it on public items", async () => {
    const queue = new GroupMessageQueueStore();
    try {
      const whisper = queue.enqueue(room.roomId, {
        draft: { text: "@前端工程师 私下确认一下", spans: [] },
        content: `${formatGroupMemberMentionLink("前端工程师", "a")} 私下确认一下`,
        bodyContent: `${formatGroupMemberMentionLink("前端工程师", "a")} 私下确认一下`,
        private: true,
      });
      const publicItem = queue.enqueue(room.roomId, {
        draft: { text: "@架构师 公开讨论", spans: [] },
        content: `${formatGroupMemberMentionLink("架构师", "b")} 公开讨论`,
        bodyContent: `${formatGroupMemberMentionLink("架构师", "b")} 公开讨论`,
      });

      expect(whisper.private).toBe(true);
      expect(publicItem.private).toBeUndefined();

      const edited = buildEditedQueuedMessage(whisper, "@前端工程师 更新私聊内容", room.members);
      expect(queue.updateItem(room.roomId, whisper.id, edited)).toBe(true);
      expect(queue.getSnapshot(room.roomId).items[0]?.private).toBe(true);

      const dispatched: Array<{ readonly content: string; readonly private?: boolean }> = [];
      await queue.dispatchItem(room.roomId, whisper.id, async (item) => {
        dispatched.push({
          content: item.content,
          ...(item.private === true ? { private: true } : {}),
        });
      });
      await queue.dispatchItem(room.roomId, publicItem.id, async (item) => {
        dispatched.push({
          content: item.content,
          ...(item.private === true ? { private: true } : {}),
        });
      });

      expect(dispatched).toEqual([
        {
          content: `${formatGroupMemberMentionLink("前端工程师", "a")} 更新私聊内容`,
          private: true,
        },
        {
          content: `${formatGroupMemberMentionLink("架构师", "b")} 公开讨论`,
        },
      ]);
    } finally {
      queue.dispose();
    }
  });

  it("forwards private: true through GroupStore.postMessage and retains visibleToMemberIds", async () => {
    const privateReply = makeMessage(2, {
      content: `${formatGroupMemberMentionLink("前端工程师", "a")} 悄悄说`,
      mentionedMemberIds: ["a"],
      visibleToMemberIds: ["a"],
    });
    const postSpy = vi.spyOn(groupsApi, "postMessage").mockResolvedValue({
      room: { ...room, lastSeq: 2 },
      message: privateReply,
      awakenedMemberIds: ["a"],
    });
    const store = new GroupStore({
      selectGroupPanel: () => {},
      closeGroupPanelIfActive: () => {},
      openNativeThread: () => {},
      isGroupPanelActive: () => true,
      markMemberSessionsRead: () => {},
    });
    try {
      const posted = await store.postMessage({
        roomId: room.roomId,
        content: privateReply.content,
        private: true,
      });
      expect(postSpy).toHaveBeenCalledWith({
        roomId: room.roomId,
        content: privateReply.content,
        private: true,
      });
      expect(posted.message.visibleToMemberIds).toEqual(["a"]);
      expect(
        store.store.getSnapshot().messagesByRoom[room.roomId]?.[0]?.visibleToMemberIds,
      ).toEqual(["a"]);
    } finally {
      store.dispose();
    }
  });

  it("blocks saving inline edits on private queued items when @mention is removed or @all is added", () => {
    const queue = new GroupMessageQueueStore();
    try {
      const whisper = queue.enqueue(room.roomId, {
        draft: { text: "@前端工程师 初始私聊", spans: [] },
        content: `${formatGroupMemberMentionLink("前端工程师", "a")} 初始私聊`,
        bodyContent: `${formatGroupMemberMentionLink("前端工程师", "a")} 初始私聊`,
        private: true,
      });
      const publicItem = queue.enqueue(room.roomId, {
        draft: { text: "@前端工程师 初始公开", spans: [] },
        content: `${formatGroupMemberMentionLink("前端工程师", "a")} 初始公开`,
        bodyContent: `${formatGroupMemberMentionLink("前端工程师", "a")} 初始公开`,
      });
      const replyWhisper = queue.enqueue(room.roomId, {
        draft: { text: "私聊回复", spans: [] },
        content: "私聊回复",
        bodyContent: "私聊回复",
        replyToSeq: 7,
        replyToMemberId: "b",
        private: true,
      });
      const quoteOnlyItem = queue.enqueue(room.roomId, {
        draft: { text: "仅引用背景", spans: [] },
        content: "仅引用背景",
        bodyContent: "仅引用背景",
        replyToSeq: 7,
        replyWake: false,
      });
      expect(replyWhisper.replyToMemberId).toBe("b");
      expect(quoteOnlyItem.replyWake).toBe(false);
      expect(quoteOnlyItem.replyToMemberId).toBeUndefined();

      const roomWithDefault = makeRoom([memberA, memberB], { unmentionedMemberId: "a" });
      const evalEdit = (item: typeof whisper, nextText: string) => {
        const rebuilt = buildEditedQueuedMessage(item, nextText, roomWithDefault.members);
        return evaluateGroupMessageWaitState({
          room: roomWithDefault,
          content: rebuilt.content,
          replyToMemberId: item.replyToMemberId,
          sessionList: emptySessionList,
          sessionStatuses: makeStatuses({}),
        }).target;
      };

      expect(
        canSaveQueuedItemEdit({
          item: whisper,
          editText: "@前端工程师 更新私聊",
          target: evalEdit(whisper, "@前端工程师 更新私聊"),
        }),
      ).toBe(true);
      expect(
        canSaveQueuedItemEdit({
          item: replyWhisper,
          editText: "仅靠引用回复保持私聊有效",
          target: evalEdit(replyWhisper, "仅靠引用回复保持私聊有效"),
        }),
      ).toBe(true);
      expect(
        canSaveQueuedItemEdit({
          item: whisper,
          editText: "删掉了所有提及",
          target: evalEdit(whisper, "删掉了所有提及"),
        }),
      ).toBe(false);
      expect(
        canSaveQueuedItemEdit({
          item: whisper,
          editText: "@前端工程师 @all 混入全员",
          target: evalEdit(whisper, "@前端工程师 @all 混入全员"),
        }),
      ).toBe(false);
      expect(
        canSaveQueuedItemEdit({
          item: publicItem,
          editText: "公开消息去掉提及也允许保存",
          target: evalEdit(publicItem, "公开消息去掉提及也允许保存"),
        }),
      ).toBe(true);
    } finally {
      queue.dispose();
    }
  });
});
