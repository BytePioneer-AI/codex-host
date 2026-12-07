import {
  GROUPS_CREATE_METHOD,
  GROUPS_POST_MESSAGE_METHOD,
  GROUPS_READ_MESSAGES_METHOD,
  GROUP_NO_REPLY_MARKER,
  formatGroupMemberMentionLink,
  groupsCreateResultSchema,
  groupsPostMessageResultSchema,
  groupsReadMessagesResultSchema,
  harnessIdSchema,
  hostItemIdSchema,
  hostThreadIdSchema,
  hostTurnIdSchema,
  type JsonObject,
} from "@codexhost/shared-contracts";
import { afterEach, expect, it, vi } from "vitest";
import { AUTOMATIC_THREAD_DELIVERY, type DelegationControlApi } from "../src/delegation-types.js";
import { GroupRoomHost } from "../src/group-room-host.js";
import {
  createFixture,
  messageParams,
  readJsonLine,
  requestId,
  requiredMessageId,
  stopFixture,
  turnEvent,
  writeRequest,
} from "./app-server-host-fixture.js";

const fixtures: ReturnType<typeof createFixture>[] = [];
afterEach(async () => {
  for (const fixture of fixtures.splice(0)) await stopFixture(fixture);
});

function createGroupUnitHost(store: ReturnType<typeof createFixture>["mappingStore"]) {
  const activeTurns = new Map<string, string>();
  const knownThreads = new Map<
    string,
    {
      threadId: ReturnType<typeof hostThreadIdSchema.parse>;
      harnessId: ReturnType<typeof harnessIdSchema.parse>;
    }
  >();
  const delivered: Array<{ threadId: string; context: string; turnId: string }> = [];
  let seqTurn = 0;

  const host = new GroupRoomHost({
    store,
    getRole: async () => null,
    getThread: async (threadId) => knownThreads.get(threadId) ?? null,
    createThread: async ({ harnessId }) => {
      const threadId = hostThreadIdSchema.parse(`thread-sticky-${++seqTurn}-${harnessId}`);
      knownThreads.set(threadId, { threadId, harnessId });
      return { threadId };
    },
    startTurn: async (threadId, context, claimWake) => {
      if (!claimWake()) return null;
      const turnId = `turn-sticky-${++seqTurn}`;
      activeTurns.set(threadId, turnId);
      delivered.push({ threadId, context, turnId });
      return turnId;
    },
    activeTurn: (threadId) => activeTurns.get(threadId),
    changed: () => {},
    diagnose: () => {},
  });

  return { host, activeTurns, knownThreads, delivered };
}

it("auto-posts non-flight background turns to the most recent sticky room and honors silence, failures, multi-room switching, clearStickyReply, stop, and member invalidation", async () => {
  const fixture = createFixture();
  fixtures.push(fixture);
  await fixture.ready;

  const { host, activeTurns, knownThreads, delivered } = createGroupUnitHost(fixture.mappingStore);

  try {
    const { room: roomA } = await host.create({
      defaultCwd: "/synthetic",
      members: [
        { kind: "harness", harnessId: "pi", handle: "alpha", displayName: "Alpha" },
        { kind: "harness", harnessId: "pi", handle: "beta", displayName: "Beta" },
      ],
    });
    const [alphaA, betaA] = roomA.members;

    const { room: roomB } = await host.create({
      defaultCwd: "/synthetic",
      members: [
        { kind: "existing", threadId: alphaA!.threadId, handle: "alpha", displayName: "Alpha" },
      ],
    });
    const [alphaB] = roomB.members;

    // 1. Room A wakes Alpha -> normal flight finishes -> binds sticky to Room A.
    await host.post({
      roomId: roomA.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", alphaA!.memberId)} monitor task`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    const initialTurn = delivered[0]!;
    activeTurns.delete(alphaA!.threadId);
    host.turnCompleted(alphaA!.threadId, initialTurn.turnId, () => "Started background monitor");
    await vi.waitFor(async () =>
      expect((await host.read({ roomId: roomA.roomId })).messages).toHaveLength(2),
    );

    // 2. Subsequent non-flight background turn auto-posts to Room A and wakes @Beta (hopCount: 0 -> hop 1).
    host.turnCompleted(alphaA!.threadId, "bg-turn-1", () => "Watch finished! @Beta please review", {
      status: "completed",
    });
    // Duplicate turnCompleted for the same turnId must be strictly idempotent.
    host.turnCompleted(alphaA!.threadId, "bg-turn-1", () => "Watch finished! @Beta please review", {
      status: "completed",
    });
    await vi.waitFor(async () =>
      expect((await host.read({ roomId: roomA.roomId })).messages).toHaveLength(3),
    );
    const bgMsg = (await host.read({ roomId: roomA.roomId })).messages.at(-1)!;
    expect(bgMsg).toMatchObject({
      senderType: "agent",
      senderMemberId: alphaA!.memberId,
      sourceTurnId: "bg-turn-1",
      hopCount: 0,
      mentionedMemberIds: [betaA!.memberId],
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(2));
    expect(delivered[1]!.threadId).toBe(betaA!.threadId);
    activeTurns.delete(betaA!.threadId);
    host.turnCompleted(betaA!.threadId, delivered[1]!.turnId, () => GROUP_NO_REPLY_MARKER);

    // 3. Non-flight [[NO_REPLY]], failed, interrupted, and cancelled background turns stay silent (no failure notices).
    host.turnCompleted(alphaA!.threadId, "bg-silent", () => GROUP_NO_REPLY_MARKER, {
      status: "completed",
    });
    host.turnCompleted(alphaA!.threadId, "bg-failed", () => "should not post", {
      status: "failed",
      errorMessage: "background timer fault",
    });
    host.turnCompleted(alphaA!.threadId, "bg-interrupted", () => "should not post", {
      status: "interrupted",
    });
    host.turnCompleted(alphaA!.threadId, "bg-cancelled", () => "should not post", {
      status: "cancelled",
    });
    await new Promise((r) => setTimeout(r, 40));
    expect((await host.read({ roomId: roomA.roomId })).messages).toHaveLength(3);
    expect((await host.read({ roomId: roomB.roomId })).messages).toHaveLength(0);

    // 4. Room B wakes Alpha -> sticky switches cleanly from Room A to Room B.
    await host.post({
      roomId: roomB.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", alphaB!.memberId)} switch to room B`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(3));
    const roomBTurn = delivered[2]!;
    activeTurns.delete(alphaA!.threadId);
    host.turnCompleted(alphaA!.threadId, roomBTurn.turnId, () => "On Room B now");
    await vi.waitFor(async () =>
      expect((await host.read({ roomId: roomB.roomId })).messages).toHaveLength(2),
    );

    host.turnCompleted(alphaA!.threadId, "bg-turn-room-b", () => "Room B background update", {
      status: "completed",
    });
    await vi.waitFor(async () =>
      expect((await host.read({ roomId: roomB.roomId })).messages).toHaveLength(3),
    );
    expect((await host.read({ roomId: roomB.roomId })).messages.at(-1)?.content).toBe(
      "Room B background update",
    );
    expect((await host.read({ roomId: roomA.roomId })).messages).toHaveLength(3);

    // 5. clearStickyReply detaches Alpha -> private 1:1 reply must NOT leak into Room A or Room B.
    host.clearStickyReply(alphaA!.threadId);
    host.turnCompleted(alphaA!.threadId, "private-turn-1", () => "Secret 1:1 reply", {
      status: "completed",
    });
    await new Promise((r) => setTimeout(r, 40));
    expect((await host.read({ roomId: roomA.roomId })).messages).toHaveLength(3);
    expect((await host.read({ roomId: roomB.roomId })).messages).toHaveLength(3);

    // 6. Re-bind to Room A, then stop Room A -> old background turn must be blocked by stopGeneration.
    await host.post({
      roomId: roomA.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", alphaA!.memberId)} start round 2`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(4));
    activeTurns.delete(alphaA!.threadId);
    host.turnCompleted(alphaA!.threadId, delivered[3]!.turnId, () => "Working on round 2");
    await vi.waitFor(async () =>
      expect((await host.read({ roomId: roomA.roomId })).messages).toHaveLength(5),
    );

    await host.stop({ roomId: roomA.roomId });
    host.turnCompleted(alphaA!.threadId, "bg-after-stop", () => "Stale post after stop", {
      status: "completed",
    });
    await new Promise((r) => setTimeout(r, 40));
    expect((await host.read({ roomId: roomA.roomId })).messages).toHaveLength(5);

    // 7. Re-bind to Room A, then mute -> blocked; rebind -> old thread blocked.
    await host.post({
      roomId: roomA.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", alphaA!.memberId)} start round 3`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(5));
    activeTurns.delete(alphaA!.threadId);
    host.turnCompleted(alphaA!.threadId, delivered[4]!.turnId, () => "Round 3 ack");
    await vi.waitFor(async () =>
      expect((await host.read({ roomId: roomA.roomId })).messages).toHaveLength(7),
    );

    await host.updateMember({
      roomId: roomA.roomId,
      memberId: alphaA!.memberId,
      status: "muted",
    });
    host.turnCompleted(alphaA!.threadId, "bg-while-muted", () => "Should not post while muted", {
      status: "completed",
    });
    await new Promise((r) => setTimeout(r, 40));
    expect((await host.read({ roomId: roomA.roomId })).messages).toHaveLength(7);

    // Unmute, re-bind via wake, then rebindMember to a fresh thread -> old thread must not post.
    await host.updateMember({
      roomId: roomA.roomId,
      memberId: alphaA!.memberId,
      status: "active",
    });
    await host.post({
      roomId: roomA.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", alphaA!.memberId)} round 4`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(6));
    activeTurns.delete(alphaA!.threadId);
    host.turnCompleted(alphaA!.threadId, delivered[5]!.turnId, () => "Round 4 ack");
    await vi.waitFor(async () =>
      expect((await host.read({ roomId: roomA.roomId })).messages).toHaveLength(9),
    );

    const replacementThreadId = hostThreadIdSchema.parse("thread-rebound-new");
    knownThreads.set(replacementThreadId, {
      threadId: replacementThreadId,
      harnessId: harnessIdSchema.parse("pi"),
    });
    await host.rebindMember({
      roomId: roomA.roomId,
      memberId: alphaA!.memberId,
      threadId: replacementThreadId,
    });
    host.turnCompleted(alphaA!.threadId, "bg-after-rebind", () => "Stale old thread output", {
      status: "completed",
    });
    await new Promise((r) => setTimeout(r, 40));
    expect((await host.read({ roomId: roomA.roomId })).messages).toHaveLength(9);
  } finally {
    host.close();
  }
});

it("deduplicates background turnCompleted when postFromCli already posted for the same turnId", async () => {
  const fixture = createFixture();
  fixtures.push(fixture);
  await fixture.ready;

  const { host, activeTurns, delivered } = createGroupUnitHost(fixture.mappingStore);

  try {
    const { room: roomA } = await host.create({
      defaultCwd: "/synthetic",
      members: [{ kind: "harness", harnessId: "pi", handle: "alpha", displayName: "Alpha" }],
    });
    const [alpha] = roomA.members;
    const { room: roomB } = await host.create({
      defaultCwd: "/synthetic",
      members: [
        { kind: "existing", threadId: alpha!.threadId, handle: "alpha", displayName: "Alpha" },
      ],
    });

    // Bind sticky to Room A.
    await host.post({
      roomId: roomA.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", alpha!.memberId)} run job`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    activeTurns.delete(alpha!.threadId);
    host.turnCompleted(alpha!.threadId, delivered[0]!.turnId, () => "Job started");
    await vi.waitFor(async () =>
      expect((await host.read({ roomId: roomA.roomId })).messages).toHaveLength(2),
    );

    // Case 1: Background turn posts to Room A via CLI (same turnId), then turnCompleted fires with wrap-up text -> no double-post.
    activeTurns.set(alpha!.threadId, "bg-cli-turn-1");
    await host.postFromCli(
      { roomId: roomA.roomId, content: "Background job finished via CLI" },
      [],
      alpha!.threadId,
    );
    activeTurns.delete(alpha!.threadId);
    host.turnCompleted(
      alpha!.threadId,
      "bg-cli-turn-1",
      () => "I already posted the result to the group.",
      { status: "completed" },
    );
    await new Promise((r) => setTimeout(r, 40));
    const roomAMsgs = (await host.read({ roomId: roomA.roomId })).messages;
    expect(roomAMsgs).toHaveLength(3);
    expect(roomAMsgs[2]?.content).toBe("Background job finished via CLI");
    expect(roomAMsgs[2]?.sourceTurnId).toBe("bg-cli-turn-1");

    // Case 2: CLI post to Room B during a Room-A-sticky background turn does NOT suppress Room A auto-reply.
    activeTurns.set(alpha!.threadId, "bg-cli-turn-2");
    await host.postFromCli(
      { roomId: roomB.roomId, content: "Cross-room heads-up" },
      [],
      alpha!.threadId,
    );
    activeTurns.delete(alpha!.threadId);
    host.turnCompleted(alpha!.threadId, "bg-cli-turn-2", () => "Room A still gets its update", {
      status: "completed",
    });
    await vi.waitFor(async () =>
      expect((await host.read({ roomId: roomA.roomId })).messages).toHaveLength(4),
    );
    expect((await host.read({ roomId: roomA.roomId })).messages[3]?.content).toBe(
      "Room A still gets its update",
    );
  } finally {
    host.close();
  }
});

it("applies restart fallback only for un-detached single-room pure group members (showInSidebar === false)", async () => {
  const fixture = createFixture();
  fixtures.push(fixture);
  await fixture.ready;

  const first = createGroupUnitHost(fixture.mappingStore);
  const existingThreadId = hostThreadIdSchema.parse("thread-existing-sidebar");
  first.knownThreads.set(existingThreadId, {
    threadId: existingThreadId,
    harnessId: harnessIdSchema.parse("pi"),
  });

  let room1Id: string;
  let pureThreadId: string;
  let detachedPureThreadId: string;
  let sharedPureThreadId: string;

  try {
    const { room: room1 } = await first.host.create({
      defaultCwd: "/synthetic",
      members: [
        { kind: "harness", harnessId: "pi", handle: "pure1", displayName: "PureOne" },
        { kind: "harness", harnessId: "pi", handle: "pure2", displayName: "PureTwo" },
        { kind: "harness", harnessId: "pi", handle: "shared", displayName: "Shared" },
        {
          kind: "existing",
          threadId: existingThreadId,
          handle: "attached",
          displayName: "Attached",
        },
      ],
    });
    room1Id = room1.roomId;
    pureThreadId = room1.members[0]!.threadId;
    detachedPureThreadId = room1.members[1]!.threadId;
    sharedPureThreadId = room1.members[2]!.threadId;

    // Attach sharedPureThreadId to a second room so it belongs to 2 rooms.
    await first.host.create({
      defaultCwd: "/synthetic",
      members: [
        { kind: "existing", threadId: sharedPureThreadId, handle: "shared", displayName: "Shared" },
      ],
    });

    // Wake all members in room1 once so lastDeliveredSeq > 0.
    await first.host.post({ roomId: room1Id, content: "initialize", mentionAll: true });
    await vi.waitFor(() => expect(first.delivered).toHaveLength(4));
    for (const item of first.delivered) {
      first.activeTurns.delete(item.threadId);
      first.host.turnCompleted(item.threadId, item.turnId, () => GROUP_NO_REPLY_MARKER);
    }
    await vi.waitFor(async () => {
      const current = (await first.host.get({ roomId: room1Id })).room!;
      expect(current.members.every((m) => m.lastDeliveredSeq === 1)).toBe(true);
    });
  } finally {
    first.host.close();
  }

  // Simulate Host restart: fresh GroupRoomHost over the same persisted store (empty in-memory maps).
  const restarted = createGroupUnitHost(fixture.mappingStore);
  try {
    // 1. Single-room pure member (showInSidebar === false) falls back cleanly after restart.
    restarted.host.turnCompleted(pureThreadId, "post-restart-bg-1", () => "Survived restart!", {
      status: "completed",
    });
    await vi.waitFor(async () =>
      expect((await restarted.host.read({ roomId: room1Id })).messages).toHaveLength(2),
    );
    expect((await restarted.host.read({ roomId: room1Id })).messages[1]).toMatchObject({
      senderThreadId: pureThreadId,
      sourceTurnId: "post-restart-bg-1",
      content: "Survived restart!",
    });

    // 2. User opens pure2 via 1:1 after restart (clearStickyReply) -> MUST NOT fall back or leak!
    restarted.host.clearStickyReply(detachedPureThreadId);
    restarted.host.turnCompleted(
      detachedPureThreadId,
      "post-restart-1to1",
      () => "Private 1:1 reply after restart",
      { status: "completed" },
    );

    // 3. Multi-room member & attached existing 1:1 thread (showInSidebar: true) MUST NOT fall back!
    restarted.host.turnCompleted(sharedPureThreadId, "post-restart-multi", () => "Ambiguous", {
      status: "completed",
    });
    restarted.host.turnCompleted(existingThreadId, "post-restart-existing", () => "Private 1:1", {
      status: "completed",
    });

    await new Promise((r) => setTimeout(r, 40));
    expect((await restarted.host.read({ roomId: room1Id })).messages).toHaveLength(2);
  } finally {
    restarted.host.close();
  }
});

it("preserves sticky across AUTOMATIC_THREAD_DELIVERY and clears sticky on direct UI turn/start or manual thread send for both External and Official members", async () => {
  let delegationApi: DelegationControlApi | null = null;
  const fixture = createFixture({
    onDelegationApi: (api) => {
      delegationApi = api;
      return () => {
        delegationApi = null;
      };
    },
  });
  fixtures.push(fixture);
  await fixture.ready;

  const call = async (method: string, params: JsonObject = {}) => {
    const response = await fixture.host.handleClientRequest(method, params);
    if ("error" in response) throw new Error(response.error.message);
    return response.result;
  };
  const post = async (roomId: string, content: string) =>
    groupsPostMessageResultSchema.parse(
      await call(GROUPS_POST_MESSAGE_METHOD, { roomId, content }),
    );
  const read = async (roomId: string) =>
    groupsReadMessagesResultSchema.parse(await call(GROUPS_READ_MESSAGES_METHOD, { roomId }))
      .messages;

  const officialRequests: JsonObject[] = [];
  const nextOfficialRequest = async (expectedMethod: string) => {
    for (;;) {
      const request = await readJsonLine(fixture.official.stdin);
      officialRequests.push(request);
      if (request.method === expectedMethod) return request;
    }
  };
  const nativeReply = async (expectedMethod: string, result: JsonObject) => {
    const request = await nextOfficialRequest(expectedMethod);
    writeRequest(fixture.official.stdout, { id: requiredMessageId(request), result });
    return request;
  };

  // Initialize official Codex mock.
  writeRequest(fixture.desktopInput, {
    id: 1,
    method: "initialize",
    params: { clientInfo: { name: "desktop", version: "1" }, capabilities: {} },
  });
  await nativeReply("initialize", { userAgent: "codex-fake" });
  await fixture.collector.waitFor((message) => requestId(message, 1));
  writeRequest(fixture.desktopInput, { method: "initialized", params: {} });

  const officialThreadId = "official-sticky-member";
  const creating = call(GROUPS_CREATE_METHOD, {
    defaultCwd: "/synthetic",
    members: [
      { kind: "harness", harnessId: "pi", handle: "ext", displayName: "ExtMember" },
      {
        kind: "existing",
        threadId: officialThreadId,
        handle: "codex",
        displayName: "CodexMember",
      },
    ],
  });
  await nativeReply("thread/read", {
    thread: { id: officialThreadId, preview: "existing", cwd: "/synthetic" },
  });
  const room = groupsCreateResultSchema.parse(await creating).room;
  const [extMember, officialMember] = room.members;
  const extSession = fixture.adapter.sessions[0]!;

  // --- A. External Harness member ---
  // 1. Group wake binds sticky to room.
  await post(
    room.roomId,
    `${formatGroupMemberMentionLink("ExtMember", extMember!.memberId)} start work`,
  );
  const extGroupStart = await fixture.collector.waitFor((message) => {
    const params = messageParams(message);
    return message.method === "turn/started" && params.threadId === extMember!.threadId;
  });
  const extGroupTurnId = String((messageParams(extGroupStart).turn as JsonObject).id);
  extSession.appendText("Ext initial reply");
  extSession.succeedTurn();
  await fixture.collector.waitFor((message) =>
    turnEvent(message, "turn/completed", extGroupTurnId),
  );
  await vi.waitFor(async () => expect(await read(room.roomId)).toHaveLength(2));

  // 2. AUTOMATIC_THREAD_DELIVERY (watch callback) must preserve sticky and auto-post back to group.
  const autoExtSend = await delegationApi!.send({
    [AUTOMATIC_THREAD_DELIVERY]: true,
    threadId: extMember!.threadId,
    message: "[watch callback] child finished",
  });
  extSession.appendText("Ext watch callback summary");
  extSession.succeedTurn();
  await fixture.collector.waitFor((message) =>
    turnEvent(message, "turn/completed", autoExtSend.turnId),
  );
  await vi.waitFor(async () => expect(await read(room.roomId)).toHaveLength(3));
  expect((await read(room.roomId)).at(-1)).toMatchObject({
    senderMemberId: extMember!.memberId,
    sourceTurnId: autoExtSend.turnId,
    content: "Ext watch callback summary",
  });

  // 3a. Autonomous streaming background turn (Claude Code / Pi path: turn.autonomous.started).
  const autonomousTurnId = hostTurnIdSchema.parse("autonomous-bg-turn-1");
  const autonomousItemId = hostItemIdSchema.parse("autonomous-bg-item-1");
  extSession.emitEvent({
    type: "turn.autonomous.started",
    turnId: autonomousTurnId,
    input: [{ type: "text", text: "<SYSTEM_MESSAGE>timer wake</SYSTEM_MESSAGE>" }],
  });
  extSession.emitEvent({ type: "turn.started", turnId: autonomousTurnId });
  const autonomousItem = {
    type: "agentMessage" as const,
    itemId: autonomousItemId,
    text: "Ext autonomous timer news",
  };
  extSession.emitEvent({
    type: "item.started",
    turnId: autonomousTurnId,
    item: autonomousItem,
  });
  extSession.emitEvent({
    type: "item.completed",
    turnId: autonomousTurnId,
    snapshot: {
      item: autonomousItem,
      outcome: { status: "succeeded" },
    },
  });
  extSession.emitEvent({
    type: "turn.completed",
    turnId: autonomousTurnId,
    nativeTurnRef: {
      harnessId: extSession.harnessId,
      nativeSessionId: extSession.state.nativeRef!.nativeSessionId,
      nativeTurnKey: "pi-autonomous-1",
      formatVersion: 1,
    },
    outcome: { status: "succeeded" },
  });
  await vi.waitFor(async () => expect(await read(room.roomId)).toHaveLength(4));
  expect((await read(room.roomId)).at(-1)).toMatchObject({
    senderMemberId: extMember!.memberId,
    sourceTurnId: autonomousTurnId,
    content: "Ext autonomous timer news",
  });

  // 3b. Autonomous settled snapshot turn (Antigravity path: turn.autonomous.completed).
  extSession.emitEvent({
    type: "turn.autonomous.completed",
    snapshot: {
      nativeTurnRef: {
        harnessId: extSession.harnessId,
        nativeSessionId: extSession.state.nativeRef!.nativeSessionId,
        nativeTurnKey: "agy-wake-1",
        formatVersion: 1,
      },
      input: [],
      items: [
        {
          item: {
            type: "agentMessage",
            itemId: hostItemIdSchema.parse("agy-wake-reply-1"),
            text: "AGY timer wake summary",
          },
          outcome: { status: "succeeded" },
        },
      ],
      outcome: { status: "unknown", reason: "Native stop reason is not recorded" },
    },
  });
  await vi.waitFor(async () => expect(await read(room.roomId)).toHaveLength(5));
  const agyWakeMessage = (await read(room.roomId)).at(-1);
  expect(agyWakeMessage).toMatchObject({
    senderMemberId: extMember!.memberId,
    content: "AGY timer wake summary",
  });
  const agyWakeTurnId = agyWakeMessage?.sourceTurnId;

  // 4. Manual (non-automatic) thread send clears sticky -> reply stays private!
  const manualExtSend = await delegationApi!.send({
    threadId: extMember!.threadId,
    message: "Direct manual thread send",
  });
  extSession.appendText("Private manual send reply");
  extSession.succeedTurn();
  await fixture.collector.waitFor((message) =>
    turnEvent(message, "turn/completed", manualExtSend.turnId),
  );
  await new Promise((r) => setTimeout(r, 40));
  expect(await read(room.roomId)).toHaveLength(5);

  // 5. Re-bind via group wake, then direct UI turn/start clears sticky -> private 1:1 reply NEVER leaks!
  await post(
    room.roomId,
    `${formatGroupMemberMentionLink("ExtMember", extMember!.memberId)} rebind sticky`,
  );
  const extGroupStart2 = await fixture.collector.waitFor((message) => {
    const params = messageParams(message);
    const id = (params.turn as JsonObject | undefined)?.id;
    return (
      message.method === "turn/started" &&
      params.threadId === extMember!.threadId &&
      typeof id === "string" &&
      id !== extGroupTurnId &&
      id !== autoExtSend.turnId &&
      id !== autonomousTurnId &&
      id !== manualExtSend.turnId &&
      id !== (agyWakeTurnId ?? "")
    );
  });
  const extGroupTurnId2 = String((messageParams(extGroupStart2).turn as JsonObject).id);
  extSession.appendText("Ext rebound");
  extSession.succeedTurn();
  await fixture.collector.waitFor((message) =>
    turnEvent(message, "turn/completed", extGroupTurnId2),
  );
  await vi.waitFor(async () => expect(await read(room.roomId)).toHaveLength(7));

  writeRequest(fixture.desktopInput, {
    id: 201,
    method: "turn/start",
    params: { threadId: extMember!.threadId, input: [{ type: "text", text: "1:1 chat in UI" }] },
  });
  const uiReply = await fixture.collector.waitFor((message) => requestId(message, 201));
  const uiTurnId = String(((uiReply.result as JsonObject).turn as JsonObject).id);
  extSession.appendText("Private UI 1:1 reply");
  extSession.succeedTurn();
  await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", uiTurnId));
  await new Promise((r) => setTimeout(r, 40));
  expect(await read(room.roomId)).toHaveLength(7);

  // 6. Queued 1:1 follow-up during an active group turn: group turn finishes via flight,
  //    then queued 1:1 turn auto-starts and clears sticky -> private queued reply NEVER leaks!
  await post(
    room.roomId,
    `${formatGroupMemberMentionLink("ExtMember", extMember!.memberId)} active group turn`,
  );
  const extGroupStart3 = await fixture.collector.waitFor((message) => {
    const params = messageParams(message);
    const id = (params.turn as JsonObject | undefined)?.id;
    return (
      message.method === "turn/started" &&
      params.threadId === extMember!.threadId &&
      typeof id === "string" &&
      id !== extGroupTurnId &&
      id !== autoExtSend.turnId &&
      id !== autonomousTurnId &&
      id !== manualExtSend.turnId &&
      id !== (agyWakeTurnId ?? "") &&
      id !== extGroupTurnId2 &&
      id !== uiTurnId
    );
  });
  const extGroupTurnId3 = String((messageParams(extGroupStart3).turn as JsonObject).id);
  const queuedReply = await call("turn/start", {
    threadId: extMember!.threadId,
    input: [{ type: "text", text: "Queued 1:1 follow-up" }],
    delivery: "queue",
  });
  expect(queuedReply).toMatchObject({ queued: true });
  extSession.appendText("Group turn 3 reply");
  extSession.succeedTurn();
  await fixture.collector.waitFor((message) =>
    turnEvent(message, "turn/completed", extGroupTurnId3),
  );
  await vi.waitFor(async () => expect(await read(room.roomId)).toHaveLength(9));
  const queuedStart = await fixture.collector.waitFor((message) => {
    const params = messageParams(message);
    const id = (params.turn as JsonObject | undefined)?.id;
    return (
      message.method === "turn/started" &&
      params.threadId === extMember!.threadId &&
      typeof id === "string" &&
      id !== extGroupTurnId &&
      id !== autoExtSend.turnId &&
      id !== autonomousTurnId &&
      id !== manualExtSend.turnId &&
      id !== (agyWakeTurnId ?? "") &&
      id !== extGroupTurnId2 &&
      id !== uiTurnId &&
      id !== extGroupTurnId3
    );
  });
  const queuedTurnId = String((messageParams(queuedStart).turn as JsonObject).id);
  extSession.appendText("Private queued 1:1 reply");
  extSession.succeedTurn();
  await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", queuedTurnId));
  await new Promise((r) => setTimeout(r, 40));
  expect(await read(room.roomId)).toHaveLength(9);

  // --- B. Official Codex member ---
  // 1. Group wake binds sticky to room.
  await post(
    room.roomId,
    `${formatGroupMemberMentionLink("CodexMember", officialMember!.memberId)} check codex`,
  );
  await nativeReply("thread/resume", {
    thread: { id: officialThreadId, status: { type: "idle" } },
  });
  await nativeReply("turn/start", {
    turn: { id: "official-group-turn-1", status: "inProgress", items: [] },
  });
  writeRequest(fixture.official.stdout, {
    method: "turn/completed",
    params: {
      threadId: officialThreadId,
      turn: {
        id: "official-group-turn-1",
        status: "completed",
        items: [{ type: "agentMessage", text: "Codex group ack" }],
      },
    },
  });
  await vi.waitFor(async () => expect(await read(room.roomId)).toHaveLength(11));

  // 2. AUTOMATIC_THREAD_DELIVERY to Official Codex preserves sticky -> auto-posts to group!
  const autoOfficialSendPromise = delegationApi!.send({
    [AUTOMATIC_THREAD_DELIVERY]: true,
    threadId: officialThreadId,
    message: "[watch callback] codex child done",
  });
  await nativeReply("thread/read", {
    thread: { id: officialThreadId, status: { type: "idle" }, turns: [] },
  });
  await nativeReply("thread/resume", {
    thread: { id: officialThreadId, status: { type: "idle" } },
  });
  await nativeReply("turn/start", {
    turn: { id: "official-watch-turn-1", status: "inProgress", items: [] },
  });
  await autoOfficialSendPromise;
  writeRequest(fixture.official.stdout, {
    method: "turn/completed",
    params: {
      threadId: officialThreadId,
      turn: {
        id: "official-watch-turn-1",
        status: "completed",
        items: [{ type: "agentMessage", text: "Codex watch callback summary" }],
      },
    },
  });
  await vi.waitFor(async () => expect(await read(room.roomId)).toHaveLength(12));
  expect((await read(room.roomId)).at(-1)).toMatchObject({
    senderMemberId: officialMember!.memberId,
    sourceTurnId: "official-watch-turn-1",
    content: "Codex watch callback summary",
  });

  // 3. Direct UI turn/start to Official Codex clears sticky -> private 1:1 reply NEVER leaks!
  writeRequest(fixture.desktopInput, {
    id: 202,
    method: "turn/start",
    params: { threadId: officialThreadId, input: [{ type: "text", text: "Private codex 1:1" }] },
  });
  await nativeReply("turn/start", {
    turn: { id: "official-private-turn-1", status: "inProgress", items: [] },
  });
  await fixture.collector.waitFor((message) => requestId(message, 202));
  writeRequest(fixture.official.stdout, {
    method: "turn/completed",
    params: {
      threadId: officialThreadId,
      turn: {
        id: "official-private-turn-1",
        status: "completed",
        items: [{ type: "agentMessage", text: "Private codex reply must stay out of group" }],
      },
    },
  });
  await new Promise((r) => setTimeout(r, 40));
  expect(await read(room.roomId)).toHaveLength(12);

  // 4. Re-bind Official Codex via group wake, then manual (non-automatic) delegation send clears sticky!
  await post(
    room.roomId,
    `${formatGroupMemberMentionLink("CodexMember", officialMember!.memberId)} rebind codex`,
  );
  await nativeReply("turn/start", {
    turn: { id: "official-group-turn-2", status: "inProgress", items: [] },
  });
  writeRequest(fixture.official.stdout, {
    method: "turn/completed",
    params: {
      threadId: officialThreadId,
      turn: {
        id: "official-group-turn-2",
        status: "completed",
        items: [{ type: "agentMessage", text: "Codex rebound" }],
      },
    },
  });
  await vi.waitFor(async () => expect(await read(room.roomId)).toHaveLength(14));

  const manualOfficialSendPromise = delegationApi!.send({
    threadId: officialThreadId,
    message: "Manual direct codex thread send",
  });
  await nativeReply("thread/read", {
    thread: { id: officialThreadId, status: { type: "idle" }, turns: [] },
  });
  await nativeReply("thread/resume", {
    thread: { id: officialThreadId, status: { type: "idle" } },
  });
  await nativeReply("turn/start", {
    turn: { id: "official-manual-send-1", status: "inProgress", items: [] },
  });
  await manualOfficialSendPromise;
  writeRequest(fixture.official.stdout, {
    method: "turn/completed",
    params: {
      threadId: officialThreadId,
      turn: {
        id: "official-manual-send-1",
        status: "completed",
        items: [{ type: "agentMessage", text: "Manual codex send must stay private" }],
      },
    },
  });
  await new Promise((r) => setTimeout(r, 40));
  expect(await read(room.roomId)).toHaveLength(14);
});
