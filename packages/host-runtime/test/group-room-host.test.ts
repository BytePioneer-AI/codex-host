import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import {
  GROUPS_ADD_MEMBER_METHOD,
  GROUPS_CREATE_METHOD,
  GROUPS_DELETE_METHOD,
  GROUPS_GET_METHOD,
  GROUPS_INSPECT_CWD_METHOD,
  GROUPS_LIST_METHOD,
  GROUPS_POST_MESSAGE_METHOD,
  GROUPS_READ_MEMORY_METHOD,
  GROUPS_READ_MESSAGES_METHOD,
  GROUPS_REBIND_MEMBER_METHOD,
  GROUPS_REMOVE_MEMBER_METHOD,
  GROUPS_STOP_METHOD,
  GROUPS_UPDATE_MEMBER_METHOD,
  GROUPS_UPDATE_MEMORY_METHOD,
  GROUPS_UPDATE_METHOD,
  GROUP_MEMORY_MAX_BYTES,
  GROUP_NO_REPLY_MARKER,
  LEGACY_MAX_GROUP_AGENT_HOPS,
  ROLES_SAVE_METHOD,
  THREAD_HANDOFF_METHOD,
  clientWorkspaceSnapshotSchema,
  formatGroupMemberMentionLink,
  groupsAddMemberResultSchema,
  groupsCreateResultSchema,
  groupsGetResultSchema,
  groupsInspectCwdResultSchema,
  groupsPostMessageResultSchema,
  groupsReadMemoryResultSchema,
  groupsReadMessagesResultSchema,
  groupsRebindMemberResultSchema,
  groupsStopResultSchema,
  groupsUpdateMemberResultSchema,
  groupsUpdateMemoryResultSchema,
  groupsUpdateResultSchema,
  harnessCommandDescriptorSchema,
  harnessIdSchema,
  harnessPermissionModeCatalogSchema,
  hostItemIdSchema,
  hostThreadIdSchema,
  hostTurnIdSchema,
  resolveGroupMaxAgentHops,
  rolesSaveResultSchema,
  threadHandoffResultSchema,
  type ClientChannelEvent,
  type JsonObject,
} from "@codexhost/shared-contracts";
import { afterEach, expect, it, vi } from "vitest";
import { DelegationControlError } from "../src/delegation-types.js";
import {
  delegationWorktreeTarget,
  findEnclosingDotGit,
  isProtectedAutoInitDirectory,
  isWorktreeContainerDirectory,
  managedWorktreesRoot,
  startWithDelegationWorktree,
} from "../src/delegation-worktree.js";
import { codexhostDataDirectory } from "../src/external-clients.js";
import { GroupDispatchTracker } from "../src/group-dispatch-queue.js";
import { GroupWakeSuperseded, readOfficialGroupFinal } from "../src/group-native-turns.js";
import {
  GroupRoomHost,
  extractGroupTurnCompletion,
  sanitizeGroupFailureReason,
} from "../src/group-room-host.js";
import {
  groupSnapshotTurnFinal,
  groupTurnFinal,
  readExternalGroupFinalResult,
} from "../src/group-turn-text.js";
import { FakeHarnessAdapter } from "@codexhost/harness-adapter/testing";
import {
  createFixture,
  messageParams,
  readJsonLine,
  requestId,
  requiredMessageId,
  startExternalThread,
  startPiThread,
  startPiTurn,
  stopFixture,
  turnEvent,
  writeRequest,
} from "./app-server-host-fixture.js";

const fixtures: ReturnType<typeof createFixture>[] = [];
afterEach(async () => {
  for (const fixture of fixtures.splice(0)) await stopFixture(fixture);
});

async function setup(options?: Parameters<typeof createFixture>[0]) {
  const fixture = createFixture(options);
  fixtures.push(fixture);
  await fixture.ready;
  const call = async (method: string, params: JsonObject = {}) => {
    const response = await fixture.host.handleClientRequest(method, params);
    if ("error" in response) throw new Error(response.error.message);
    return response.result;
  };
  const create = async (members: JsonObject[], extra: JsonObject = {}) =>
    groupsCreateResultSchema.parse(
      await call(GROUPS_CREATE_METHOD, { defaultCwd: "/synthetic", members, ...extra }),
    ).room;
  const post = async (roomId: string, content: string, extra: JsonObject = {}) =>
    groupsPostMessageResultSchema.parse(
      await call(GROUPS_POST_MESSAGE_METHOD, { roomId, content, ...extra }),
    );
  const read = async (roomId: string) =>
    groupsReadMessagesResultSchema.parse(await call(GROUPS_READ_MESSAGES_METHOD, { roomId }))
      .messages;
  const answered = new Set<string>();
  const started = async (threadId: string, excluded?: string) => {
    const event = await fixture.collector.waitFor((message) => {
      const params = messageParams(message);
      const id = (params.turn as JsonObject | undefined)?.id;
      return (
        message.method === "turn/started" &&
        params.threadId === threadId &&
        typeof id === "string" &&
        id !== excluded &&
        !answered.has(id)
      );
    });
    const id = String((messageParams(event).turn as JsonObject).id);
    answered.add(id);
    return id;
  };
  const answer = async (turnId: string, session: number, text: string) => {
    const native = fixture.adapter.sessions[session]!;
    native.appendText(text);
    native.succeedTurn();
    await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));
  };
  const nativeReply = async (method: string, result: JsonObject) => {
    const request = await readJsonLine(fixture.official.stdin);
    expect(request.method).toBe(method);
    writeRequest(fixture.official.stdout, { id: requiredMessageId(request), result });
    return messageParams(request);
  };
  const nativeInitialize = async () => {
    writeRequest(fixture.desktopInput, {
      id: 300,
      method: "initialize",
      params: {
        clientInfo: { name: "group-test", version: "1" },
        capabilities: { experimentalApi: true },
      },
    });
    await nativeReply("initialize", { userAgent: "fake-codex" });
    await fixture.collector.waitFor((message) => requestId(message, 300));
    expect((await readJsonLine(fixture.official.stdin)).method).toBe("initialized");
  };
  return { fixture, call, create, post, read, started, answer, nativeReply, nativeInitialize };
}

it("serves mixed member CRUD over the client channel and preserves underlying Threads on removal/deletion", async () => {
  const adapter = new FakeHarnessAdapter(
    harnessIdSchema.parse("pi"),
    undefined,
    true,
    true,
    null,
    harnessPermissionModeCatalogSchema.parse({
      modes: [
        { id: "ask", label: "Ask" },
        { id: "review", label: "Review" },
        { id: "edit", label: "Edit" },
      ],
      defaultModeId: "ask",
    }),
  );
  const { fixture, call, create, post, read, started, answer, nativeReply, nativeInitialize } =
    await setup({ externalAdapters: new Map([["pi", adapter]]) });
  await nativeInitialize();
  const role = rolesSaveResultSchema.parse(
    await call(ROLES_SAVE_METHOD, {
      slug: "reviewer",
      name: "Reviewer",
      description: "Review evidence",
      instructions: "First-turn role instructions",
      harnessId: "pi",
      model: "fake-model-v1.primary",
      thinkingOptionId: "high",
      avatar: "builtin:reviewer-otter",
      accentColor: "sage",
    }),
  ).role;
  const events: ClientChannelEvent[] = [];
  fixture.host.clientEvents.subscribe((event) => events.push(event));
  const creating = create(
    [
      { kind: "role", roleSlug: role.slug, permissionModeId: "review" },
      { kind: "harness", harnessId: "pi", permissionModeId: "edit" },
      { kind: "existing", threadId: "existing-codex-thread" },
    ],
    { title: "Mixed" },
  );
  expect(
    await nativeReply("thread/read", {
      thread: { id: "existing-codex-thread", preview: "private first prompt", cwd: "/other" },
    }),
  ).toEqual({ threadId: "existing-codex-thread", includeTurns: false });
  const {
    roomId,
    members: [reviewer, pi, codex],
    rosterVersion,
  } = await creating;
  expect([reviewer?.handle, pi?.handle, codex?.handle]).toEqual(["reviewer", "pi", "codex"]);
  expect(codex?.displayName).toBe("codex");
  expect(reviewer?.showInSidebar).toBe(false);
  expect(pi?.showInSidebar).toBe(false);
  expect(codex?.showInSidebar).toBe(true);
  expect(reviewer).toMatchObject({
    displayName: "Reviewer",
    note: "Review evidence",
    roleSnapshot: { slug: role.slug },
  });
  expect(pi).not.toHaveProperty("note");
  expect(fixture.adapter.sessions[0]?.initialState).toMatchObject({
    effectiveModel: { id: role.model },
    effectiveThinkingOptionId: "high",
    effectivePermissionModeId: "review",
  });
  expect(fixture.adapter.sessions[1]?.initialState.effectivePermissionModeId).toBe("edit");
  expect(await call(GROUPS_LIST_METHOD)).toMatchObject({ rooms: [{ roomId }] });
  expect(
    await call(GROUPS_UPDATE_METHOD, { roomId, title: "Renamed", pinned: true }),
  ).toMatchObject({ room: { title: "Renamed", pinned: true, rosterVersion } });
  await post(roomId, "Before joining");
  const added = await call(GROUPS_ADD_MEMBER_METHOD, {
    roomId,
    member: { kind: "harness", harnessId: "pi" },
  });
  expect(added).toMatchObject({
    member: { handle: "pi-2", lastDeliveredSeq: 1 },
    room: { rosterVersion: rosterVersion + 1 },
  });
  expect(
    groupsUpdateMemberResultSchema.parse(
      await call(GROUPS_UPDATE_MEMBER_METHOD, {
        roomId,
        memberId: pi!.memberId,
        status: "muted",
        note: "Opted out",
      }),
    ),
  ).toMatchObject({
    member: { status: "muted", note: "Opted out" },
    room: { rosterVersion: rosterVersion + 2 },
  });
  expect(
    groupsUpdateMemberResultSchema.parse(
      await call(GROUPS_UPDATE_MEMBER_METHOD, {
        roomId,
        memberId: reviewer!.memberId,
        showInSidebar: true,
      }),
    ),
  ).toMatchObject({
    member: { memberId: reviewer!.memberId, showInSidebar: true },
    room: { rosterVersion: rosterVersion + 2 },
  });
  expect(
    groupsUpdateMemberResultSchema.parse(
      await call(GROUPS_UPDATE_MEMBER_METHOD, {
        roomId,
        memberId: reviewer!.memberId,
        showInSidebar: false,
      }),
    ),
  ).toMatchObject({
    member: { memberId: reviewer!.memberId, showInSidebar: false },
    room: { rosterVersion: rosterVersion + 2 },
  });
  const replacementThread = await startExternalThread(fixture, "codexhost/pi-native", 41);
  expect(
    groupsRebindMemberResultSchema.parse(
      await call(GROUPS_REBIND_MEMBER_METHOD, {
        roomId,
        memberId: (added as { member: { memberId: string } }).member.memberId,
        threadId: replacementThread,
      }),
    ),
  ).toMatchObject({
    member: { threadId: replacementThread, showInSidebar: true },
    room: { rosterVersion: rosterVersion + 3 },
  });
  expect(
    (await post(roomId, formatGroupMemberMentionLink("pi", pi!.memberId))).awakenedMemberIds,
  ).toEqual([]);
  await post(
    roomId,
    `${formatGroupMemberMentionLink("Reviewer", reviewer!.memberId)} Please review`,
  );
  const turnId = await started(reviewer!.threadId);
  await answer(turnId, 0, "Public review");
  const snapshot = await fixture.adapter.sessions[0]!.readSnapshot();
  if (!snapshot.ok) throw new Error(snapshot.error.message);
  expect(snapshot.value.turns[0]?.input[0]?.text).toMatch(
    /<codexhost_role [\s\S]*First-turn role instructions[\s\S]*<codexhost_group /u,
  );
  expect(await call(GROUPS_REMOVE_MEMBER_METHOD, { roomId, memberId: pi!.memberId })).toMatchObject(
    {
      room: {
        members: expect.arrayContaining([
          expect.objectContaining({ memberId: pi!.memberId, status: "removed" }),
        ]),
      },
    },
  );
  await vi.waitFor(async () => expect((await read(roomId)).at(-1)?.content).toBe("Public review"));
  expect(
    await call(GROUPS_ADD_MEMBER_METHOD, {
      roomId,
      member: { kind: "existing", threadId: pi!.threadId, includeRecentHistory: false },
    }),
  ).toMatchObject({ member: { handle: "pi", joinedAtSeq: 4, lastDeliveredSeq: 4 } });
  const page = groupsGetResultSchema.parse(
    await call(GROUPS_GET_METHOD, { roomId, beforeSeq: 3, limit: 1 }),
  );
  expect(page.messages.map((message) => message.seq)).toEqual([2]);
  expect(page.hasMore).toBe(true);
  await call(GROUPS_UPDATE_METHOD, { roomId, unmentionedPolicy: "last_speaker" });
  expect((await post(roomId, "Keep going")).awakenedMemberIds).toEqual([reviewer!.memberId]);
  const next = await started(reviewer!.threadId);
  await call(GROUPS_REMOVE_MEMBER_METHOD, { roomId, memberId: reviewer!.memberId });
  await answer(next, 0, "Reply from a removed member");
  expect((await read(roomId)).at(-1)?.content).toBe("Keep going");
  expect(await call(GROUPS_DELETE_METHOD, { roomId })).toEqual({ deleted: true });
  expect(await call(GROUPS_GET_METHOD, { roomId })).toEqual({
    room: null,
    messages: [],
    hasMore: false,
  });
  expect(await fixture.mappingStore.getThread(reviewer!.threadId)).toMatchObject({
    archived: false,
  });
  expect(await fixture.mappingStore.getThread(pi!.threadId)).toMatchObject({ archived: false });
  expect(events).toContainEqual(expect.objectContaining({ type: "groups-changed", roomId }));
});

it("keeps the pinned reply default between messages, explicit mentions, and mute changes", async () => {
  const { call, create, post, read, started, answer } = await setup();
  const {
    roomId,
    members: [pinned, other],
  } = await create([
    { kind: "harness", harnessId: "pi", handle: "pinned" },
    { kind: "harness", harnessId: "pi", handle: "other" },
  ]);
  const memberId = pinned!.memberId;
  const policy = { unmentionedPolicy: "none", unmentionedMemberId: memberId };
  const updateStatus = (status: string) =>
    call(GROUPS_UPDATE_MEMBER_METHOD, { roomId, memberId, status });
  expect(await call(GROUPS_UPDATE_METHOD, { roomId, ...policy })).toMatchObject({ room: policy });

  expect((await post(roomId, "First request")).awakenedMemberIds).toEqual([memberId]);
  await answer(await started(pinned!.threadId), 0, "First answer");
  const explicit = await post(
    roomId,
    `${formatGroupMemberMentionLink("other", other!.memberId)} check`,
  );
  expect(explicit.awakenedMemberIds).toEqual([other!.memberId]);
  expect(explicit.room).toMatchObject(policy);
  await answer(await started(other!.threadId), 1, "Other answer");
  expect((await post(roomId, "Back to the default")).awakenedMemberIds).toEqual([memberId]);
  await answer(await started(pinned!.threadId), 0, "Default answer");

  // Indented code block containing a structured mention still uses the pinned default.
  const indented = await post(
    roomId,
    `Example:\n\n    ${formatGroupMemberMentionLink("other", other!.memberId)}`,
  );
  expect(indented.awakenedMemberIds).toEqual([memberId]);
  await answer(await started(pinned!.threadId), 0, "Indented answer");

  expect(await updateStatus("muted")).toMatchObject({ room: policy });
  const context = await post(roomId, "Context while muted");
  expect(context.awakenedMemberIds).toEqual([]);
  expect(context.room).toMatchObject(policy);
  expect(await read(roomId)).toContainEqual(context.message);
  await updateStatus("active");
  expect((await post(roomId, "After unmuting")).awakenedMemberIds).toEqual([memberId]);
  await answer(await started(pinned!.threadId), 0, "Unmuted answer");
});

it("validates the pinned reply default, clears it on switches/removal, and never falls back on removed mentions", async () => {
  const { call, create, post } = await setup();
  const {
    roomId,
    members: [first, second],
  } = await create([
    { kind: "harness", harnessId: "pi", handle: "first" },
    { kind: "harness", harnessId: "pi", handle: "second" },
  ]);
  const update = async (patch: JsonObject) =>
    groupsUpdateResultSchema.parse(await call(GROUPS_UPDATE_METHOD, { roomId, ...patch })).room;
  const pin = (unmentionedMemberId: string) =>
    update({ unmentionedPolicy: "none", unmentionedMemberId });
  await expect(
    update({ unmentionedPolicy: "all", unmentionedMemberId: first!.memberId }),
  ).rejects.toThrow(/Invalid Group Room request/u);
  await expect(pin(roomId)).rejects.toThrow(/non-removed room member/u);
  await pin(first!.memberId);
  expect(await update({ unmentionedMemberId: second!.memberId })).toMatchObject({
    unmentionedPolicy: "none",
    unmentionedMemberId: second!.memberId,
  });
  expect(await update({ title: "Renamed Room" })).toMatchObject({
    title: "Renamed Room",
    unmentionedPolicy: "none",
    unmentionedMemberId: second!.memberId,
  });

  for (const unmentionedPolicy of ["none", "last_speaker", "all"]) {
    const room = await update({ unmentionedPolicy });
    expect(room.unmentionedPolicy).toBe(unmentionedPolicy);
    expect(room).not.toHaveProperty("unmentionedMemberId");
    await pin(second!.memberId);
  }
  const removed = await call(GROUPS_REMOVE_MEMBER_METHOD, { roomId, memberId: second!.memberId });
  const room = groupsUpdateResultSchema.parse(removed).room;
  expect(room.unmentionedPolicy).toBe("none");
  expect(room).not.toHaveProperty("unmentionedMemberId");
  await expect(pin(second!.memberId)).rejects.toThrow(/non-removed room member/u);
  expect((await post(roomId, "No default after removal")).awakenedMemberIds).toEqual([]);

  // Pin remaining active member, then post a stale structured mention targeting the removed member:
  // Host must NOT fall back to waking the pinned default or all members.
  await pin(first!.memberId);
  expect(
    (
      await post(
        roomId,
        `${formatGroupMemberMentionLink("second", second!.memberId)} stale mention`,
      )
    ).awakenedMemberIds,
  ).toEqual([]);
  await update({ unmentionedPolicy: "all" });
  expect(
    (
      await post(
        roomId,
        `${formatGroupMemberMentionLink("second", second!.memberId)} stale mention under all`,
      )
    ).awakenedMemberIds,
  ).toEqual([]);
});

it("coalesces while a private Turn is busy and never republishes that Turn", async () => {
  const { fixture, create, post, read, started, answer } = await setup();
  const threadId = await startPiThread(fixture);
  const privateTurn = await startPiTurn(fixture, threadId);
  const { roomId } = await create([{ kind: "existing", threadId }]);
  await post(roomId, `${formatGroupMemberMentionLink("pi", "pi")} first request`);
  await post(roomId, `${formatGroupMemberMentionLink("pi", "pi")} second request`);
  await answer(privateTurn, 0, "private answer");
  const turnId = await started(threadId, privateTurn);
  await answer(turnId, 0, "public answer");
  await vi.waitFor(async () =>
    expect((await read(roomId)).map((message) => message.content)).toEqual([
      `${formatGroupMemberMentionLink("pi", "pi")} first request`,
      `${formatGroupMemberMentionLink("pi", "pi")} second request`,
      "public answer",
    ]),
  );
  const snapshot = await fixture.adapter.sessions[0]!.readSnapshot();
  if (!snapshot.ok) throw new Error(snapshot.error.message);
  expect(snapshot.value.turns).toHaveLength(2);
  const text = snapshot.value.turns[1]?.input[0]?.text;
  expect(text).toContain("first request");
  expect(text).toContain("second request");
  expect(text).not.toContain("private answer");
});

it("starts official Codex Turns natively and reads only the matching completed Turn's final assistant text", async () => {
  const { fixture, create, post, read, nativeReply, nativeInitialize } = await setup();
  await nativeInitialize();
  const creating = create([
    {
      kind: "harness",
      harnessId: "codex",
      model: "codex-test",
      thinkingOptionId: "high",
      permissionModeId: ":read-only",
    },
  ]);
  expect(
    await nativeReply("thread/start", {
      thread: { id: "native-member" },
      activePermissionProfile: { id: ":read-only" },
    }),
  ).toMatchObject({
    cwd: "/synthetic",
    model: "codex-test",
    config: { model_reasoning_effort: "high" },
    ephemeral: false,
    permissions: ":read-only",
  });
  await nativeReply("thread/name/set", {});
  const { roomId } = await creating;
  await post(roomId, `${formatGroupMemberMentionLink("codex", "codex")} hello`);
  const start = await readJsonLine(fixture.official.stdin);
  expect(start).toMatchObject({
    method: "turn/start",
    params: {
      threadId: "native-member",
      input: [{ type: "text", text: expect.stringContaining("<codexhost_group") }],
    },
  });
  // A terminal can arrive before the turn/start response. Neither an unrelated turn nor its text becomes public.
  for (const turn of [
    {
      id: "private-turn",
      status: "completed",
      items: [{ type: "agentMessage", text: "private output" }],
    },
    { id: "group-turn", status: "completed", items: [] },
  ]) {
    writeRequest(fixture.official.stdout, {
      method: "turn/completed",
      params: { threadId: "native-member", turn },
    });
  }
  writeRequest(fixture.official.stdout, {
    id: requiredMessageId(start),
    result: { turn: { id: "group-turn" } },
  });
  expect(
    await nativeReply("thread/items/list", {
      data: [
        { turnId: "group-turn", item: { type: "reasoning", text: "reasoning trace" } },
        {
          turnId: "group-turn",
          item: { type: "agentMessage", phase: "commentary", text: "progress" },
        },
        {
          turnId: "group-turn",
          item: { type: "agentMessage", phase: "final_answer", text: "native public answer" },
        },
        { turnId: "group-turn", item: { type: "commandExecution", text: "tool trace" } },
      ],
    }),
  ).toMatchObject({ threadId: "native-member", turnId: "group-turn" });
  await vi.waitFor(async () =>
    expect(await read(roomId)).toMatchObject([
      { senderType: "user" },
      { senderType: "agent", sourceTurnId: "group-turn", content: "native public answer" },
    ]),
  );
});

it("reports a retained Codex Thread when permission confirmation and cleanup fail", async () => {
  const { fixture, call, nativeReply, nativeInitialize } = await setup();
  await nativeInitialize();
  writeRequest(fixture.desktopInput, {
    id: 301,
    method: GROUPS_CREATE_METHOD,
    params: {
      defaultCwd: "/synthetic",
      members: [{ kind: "harness", harnessId: "codex", permissionModeId: ":read-only" }],
    },
  });
  await nativeReply("thread/start", {
    thread: { id: "native-retained" },
    activePermissionProfile: { id: ":workspace" },
  });

  const deletion = await readJsonLine(fixture.official.stdin);
  expect(deletion).toMatchObject({
    method: "thread/delete",
    params: { threadId: "native-retained" },
  });
  writeRequest(fixture.official.stdout, {
    id: requiredMessageId(deletion),
    error: { code: -32000, message: "Native deletion failed" },
  });

  const reply = await fixture.collector.waitFor((message) => requestId(message, 301));
  expect(reply).toMatchObject({
    error: {
      message: expect.stringContaining("native-retained: Native deletion failed"),
      data: { retainedThreadId: "native-retained", cleanupError: "Native deletion failed" },
    },
  });
  expect(await call(GROUPS_LIST_METHOD)).toMatchObject({ rooms: [] });
});

it("stops after ten agent hops by default and clears the breaker on the next human post", async () => {
  const { create, post, read, started, answer } = await setup();
  const { roomId, members, maxAgentHops } = await create([
    { kind: "harness", harnessId: "pi", handle: "a" },
    { kind: "harness", harnessId: "pi", handle: "b" },
  ]);
  expect(maxAgentHops).toBe(10);
  await post(roomId, `${formatGroupMemberMentionLink("a", "a")} start`);
  for (let hop = 0; hop <= 10; hop++) {
    const session = hop % 2;
    const turn = await started(members[session]!.threadId);
    await answer(
      turn,
      session,
      session === 0
        ? `${formatGroupMemberMentionLink("b", "b")} next`
        : `${formatGroupMemberMentionLink("a", "a")} next`,
    );
  }
  await vi.waitFor(async () => {
    const messages = await read(roomId);
    expect(messages.map(({ hopCount }) => hopCount)).toEqual([
      0, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 10,
    ]);
    expect(messages.at(-1)).toMatchObject({
      senderType: "system",
      content: expect.stringContaining("10-hop limit"),
    });
  });
  const resumed = await post(roomId, `${formatGroupMemberMentionLink("a", "a")} resume`);
  expect(resumed.room).toMatchObject({ humanEpoch: 2, relayPaused: false });
  await started(members[0]!.threadId);
});

it("allows unlimited agent relays at zero and trips the breaker after setting a finite limit", async () => {
  const { call, create, post, read, started, answer } = await setup();
  const created = await create(
    [
      { kind: "harness", harnessId: "pi", handle: "a" },
      { kind: "harness", harnessId: "pi", handle: "b" },
    ],
    { maxAgentHops: 0 },
  );
  const { roomId, members } = created;
  expect(created.maxAgentHops).toBe(LEGACY_MAX_GROUP_AGENT_HOPS);
  expect(created.relayHopLimit).toBe(0);
  expect(resolveGroupMaxAgentHops(created)).toBe(0);
  await post(roomId, `${formatGroupMemberMentionLink("a", "a")} kick off`);
  for (let hop = 0; hop < 4; hop++) {
    const session = hop % 2;
    const turn = await started(members[session]!.threadId);
    await answer(
      turn,
      session,
      session === 0
        ? `${formatGroupMemberMentionLink("b", "b")} step ${hop}`
        : `${formatGroupMemberMentionLink("a", "a")} step ${hop}`,
    );
  }
  const hop4Turn = await started(members[0]!.threadId);
  await vi.waitFor(async () => {
    const messages = await read(roomId);
    expect(messages.map(({ hopCount }) => hopCount)).toEqual([0, 0, 1, 2, 3]);
    expect(messages.some((m) => m.senderType === "system")).toBe(false);
  });

  const raised = groupsUpdateResultSchema.parse(
    await call(GROUPS_UPDATE_METHOD, { roomId, maxAgentHops: 50 }),
  );
  expect(raised.room.maxAgentHops).toBe(LEGACY_MAX_GROUP_AGENT_HOPS);
  expect(raised.room.relayHopLimit).toBe(50);
  expect(resolveGroupMaxAgentHops(raised.room)).toBe(50);

  const updated = groupsUpdateResultSchema.parse(
    await call(GROUPS_UPDATE_METHOD, { roomId, maxAgentHops: 2 }),
  );
  expect(updated.room.maxAgentHops).toBe(2);
  expect(updated.room.relayHopLimit).toBeUndefined();
  expect(resolveGroupMaxAgentHops(updated.room)).toBe(2);
  await answer(hop4Turn, 0, `${formatGroupMemberMentionLink("b", "b")} stop?`);
  await vi.waitFor(async () => {
    const messages = await read(roomId);
    expect(messages.at(-1)).toMatchObject({
      senderType: "system",
      hopCount: 4,
      content: expect.stringContaining("2-hop limit"),
    });
  });
});

it("keeps in-flight and queued relays alive across normal human follow-ups while starting follow-ups at hop 0", async () => {
  const { fixture, create, post, read, started, answer } = await setup();
  const {
    roomId,
    members: [a, b],
  } = await create([
    { kind: "harness", harnessId: "pi", handle: "a" },
    { kind: "harness", harnessId: "pi", handle: "b" },
  ]);
  const busyB = await startPiTurn(fixture, b!.threadId);
  expect(await started(b!.threadId)).toBe(busyB);
  await post(roomId, `${formatGroupMemberMentionLink("a", a!.memberId)} first task`);
  const aFirstTurn = await started(a!.threadId);
  // Queue a follow-up to the same member and an unmentioned human note while Turn A is still running.
  await post(roomId, `${formatGroupMemberMentionLink("a", a!.memberId)} follow-up question`);
  await post(roomId, "Side note without mentions");
  await answer(
    aFirstTurn,
    0,
    `${formatGroupMemberMentionLink("b", b!.memberId)} handoff from first turn`,
  );
  await vi.waitFor(async () =>
    expect((await read(roomId)).at(-1)?.content).toContain("handoff from first turn"),
  );
  // Post another normal human follow-up while the hop-1 relay for busy member B is queued.
  const aFollowUpTurn = await started(a!.threadId, aFirstTurn);
  await post(roomId, "Second side note while relay is queued");
  await answer(busyB, 1, "private work finished");
  const bRelayTurn = await started(b!.threadId, busyB);
  await answer(bRelayTurn, 1, "received handoff");
  await answer(
    aFollowUpTurn,
    0,
    `${formatGroupMemberMentionLink("b", b!.memberId)} follow-up handoff`,
  );
  const bSecondTurn = await started(b!.threadId, bRelayTurn);
  await answer(bSecondTurn, 1, "received follow-up");
  await vi.waitFor(async () => {
    const messages = await read(roomId);
    expect(messages).toMatchObject([
      { senderType: "user", hopCount: 0 },
      { senderType: "user", hopCount: 0 },
      { senderType: "user", hopCount: 0 },
      { senderType: "agent", senderHandle: "a", hopCount: 0 },
      { senderType: "user", hopCount: 0 },
      { senderType: "agent", senderHandle: "b", hopCount: 1, content: "received handoff" },
      { senderType: "agent", senderHandle: "a", hopCount: 0 },
      { senderType: "agent", senderHandle: "b", hopCount: 1, content: "received follow-up" },
    ]);
  });
});

it("preserves relay eligibility for queued hop-0 human wakes started after explicit interruptions recover", async () => {
  const { fixture, call, create, post, read, started, answer } = await setup();
  const {
    roomId,
    members: [a, b, c],
  } = await create(
    [
      { kind: "harness", harnessId: "pi", handle: "a" },
      { kind: "harness", harnessId: "pi", handle: "b" },
      { kind: "harness", harnessId: "pi", handle: "c" },
    ],
    { maxAgentHops: 1 },
  );

  // 1. Queued hop-0 wake survives relayPaused=true -> resume while pre-pause in-flight turn stays blocked.
  await post(roomId, `${formatGroupMemberMentionLink("a", a!.memberId)} pre-pause work`);
  const prePauseTurn = await started(a!.threadId);
  await post(roomId, `${formatGroupMemberMentionLink("a", a!.memberId)} queued before pause`);
  await call(GROUPS_UPDATE_METHOD, { roomId, relayPaused: true });
  const resumed = await post(roomId, "Resume after pause");
  expect(resumed.room.relayPaused).toBe(false);
  await answer(
    prePauseTurn,
    0,
    `${formatGroupMemberMentionLink("b", b!.memberId)} stale pre-pause handoff`,
  );
  const afterPauseTurn = await started(a!.threadId, prePauseTurn);
  await answer(
    afterPauseTurn,
    0,
    `${formatGroupMemberMentionLink("b", b!.memberId)} valid post-pause handoff`,
  );
  const bAfterPauseTurn = await started(b!.threadId);
  await answer(bAfterPauseTurn, 1, "b handled post-pause handoff");
  await vi.waitFor(async () =>
    expect((await read(roomId)).at(-1)).toMatchObject({
      senderType: "agent",
      senderHandle: "b",
      hopCount: 1,
      content: "b handled post-pause handoff",
    }),
  );

  // 2. Queued hop-0 wake survives allowAgentMentions=false -> true while member is busy.
  const busyBeforeDisable = await startPiTurn(fixture, a!.threadId, 3);
  expect(await started(a!.threadId)).toBe(busyBeforeDisable);
  await post(roomId, `${formatGroupMemberMentionLink("a", a!.memberId)} queued before disable`);
  await call(GROUPS_UPDATE_METHOD, { roomId, allowAgentMentions: false });
  await call(GROUPS_UPDATE_METHOD, { roomId, allowAgentMentions: true });
  await answer(busyBeforeDisable, 0, "private work before disable done");
  const afterDisableTurn = await started(a!.threadId, busyBeforeDisable);
  await answer(
    afterDisableTurn,
    0,
    `${formatGroupMemberMentionLink("b", b!.memberId)} valid post-disable handoff`,
  );
  const bAfterDisableTurn = await started(b!.threadId, bAfterPauseTurn);
  await answer(bAfterDisableTurn, 1, "b handled post-disable handoff");
  await vi.waitFor(async () =>
    expect((await read(roomId)).at(-1)).toMatchObject({
      senderType: "agent",
      senderHandle: "b",
      hopCount: 1,
      content: "b handled post-disable handoff",
    }),
  );

  // 3. Queued hop-0 wake on another busy member survives hop-limit breaker -> human resume.
  const busyBeforeBreaker = await startPiTurn(fixture, c!.threadId, 4);
  expect(await started(c!.threadId)).toBe(busyBeforeBreaker);
  await post(roomId, `${formatGroupMemberMentionLink("c", c!.memberId)} queued before breaker`);
  await post(roomId, `${formatGroupMemberMentionLink("a", a!.memberId)} trip 1-hop breaker`);
  const breakerTurnA = await started(a!.threadId);
  await answer(breakerTurnA, 0, `${formatGroupMemberMentionLink("b", b!.memberId)} hop 1`);
  const breakerTurnB = await started(b!.threadId);
  await answer(breakerTurnB, 1, `${formatGroupMemberMentionLink("a", a!.memberId)} hits limit`);
  await vi.waitFor(async () =>
    expect((await read(roomId)).at(-1)).toMatchObject({
      senderType: "system",
      content: expect.stringContaining("1-hop limit"),
    }),
  );
  await post(roomId, "Resume after breaker");
  await answer(busyBeforeBreaker, 2, "private work on c done");
  const afterBreakerTurn = await started(c!.threadId, busyBeforeBreaker);
  await answer(
    afterBreakerTurn,
    2,
    `${formatGroupMemberMentionLink("a", a!.memberId)} valid post-breaker handoff`,
  );
  const aAfterBreakerTurn = await started(a!.threadId, breakerTurnA);
  await answer(aAfterBreakerTurn, 0, "a handled post-breaker handoff");
  await vi.waitFor(async () =>
    expect((await read(roomId)).at(-1)).toMatchObject({
      senderType: "agent",
      senderHandle: "a",
      hopCount: 1,
      content: "a handled post-breaker handoff",
    }),
  );

  // Verify member B was never woken by the stale pre-pause handoff.
  const bSnapshot = await fixture.adapter.sessions[1]!.readSnapshot();
  if (!bSnapshot.ok) throw new Error(bSnapshot.error.message);
  expect(bSnapshot.value.turns).toHaveLength(3);
  expect(bSnapshot.value.turns[0]?.input[0]?.text).toContain("valid post-pause handoff");
  expect(bSnapshot.value.turns[1]?.input[0]?.text).toContain("valid post-disable handoff");
  expect(bSnapshot.value.turns[2]?.input[0]?.text).toContain("hop 1");
});

it("drops queued relays and blocks pre-interruption in-flight relays on explicit pause or disabling agent mentions", async () => {
  const { fixture, call, create, post, read, started, answer } = await setup();
  const {
    roomId,
    members: [a, b],
  } = await create([
    { kind: "harness", harnessId: "pi", handle: "a" },
    { kind: "harness", harnessId: "pi", handle: "b" },
  ]);

  // 1. Explicit relayPaused=true drops queued hop>0 relays and invalidates pre-pause in-flight Turns even after resume.
  const busyBeforePause = await startPiTurn(fixture, b!.threadId);
  expect(await started(b!.threadId)).toBe(busyBeforePause);
  await post(roomId, `${formatGroupMemberMentionLink("a", a!.memberId)} first`);
  await answer(
    await started(a!.threadId),
    0,
    `${formatGroupMemberMentionLink("b", b!.memberId)} queued before pause`,
  );
  await vi.waitFor(async () =>
    expect((await read(roomId)).at(-1)?.content).toContain("queued before pause"),
  );
  await post(roomId, `${formatGroupMemberMentionLink("a", a!.memberId)} second`);
  const prePauseTurn = await started(a!.threadId);
  await call(GROUPS_UPDATE_METHOD, { roomId, relayPaused: true });
  const resumed = await post(roomId, "Resume room after pause");
  expect(resumed.room.relayPaused).toBe(false);
  await answer(
    prePauseTurn,
    0,
    `${formatGroupMemberMentionLink("b", b!.memberId)} stale pre-pause relay`,
  );
  await vi.waitFor(async () =>
    expect((await read(roomId)).at(-1)?.content).toContain("stale pre-pause relay"),
  );
  await answer(busyBeforePause, 1, "private output 1");
  await call(GROUPS_GET_METHOD, { roomId });
  await vi.waitFor(() => expect(fixture.host.runningThreadIds()).not.toContain(b!.threadId));
  await post(roomId, `${formatGroupMemberMentionLink("b", b!.memberId)} resume only now`);
  await answer(await started(b!.threadId), 1, "Resumed after pause");

  // 2. Explicit allowAgentMentions=false drops queued hop>0 relays and invalidates pre-disable in-flight Turns even after re-enabling.
  const busyBeforeDisable = await startPiTurn(fixture, b!.threadId, 3);
  expect(await started(b!.threadId)).toBe(busyBeforeDisable);
  await post(roomId, `${formatGroupMemberMentionLink("a", a!.memberId)} third`);
  await answer(
    await started(a!.threadId),
    0,
    `${formatGroupMemberMentionLink("b", b!.memberId)} queued before disable`,
  );
  await vi.waitFor(async () =>
    expect((await read(roomId)).at(-1)?.content).toContain("queued before disable"),
  );
  await post(roomId, `${formatGroupMemberMentionLink("a", a!.memberId)} fourth`);
  const preDisableTurn = await started(a!.threadId);
  await call(GROUPS_UPDATE_METHOD, { roomId, allowAgentMentions: false });
  await call(GROUPS_UPDATE_METHOD, { roomId, allowAgentMentions: true });
  await answer(
    preDisableTurn,
    0,
    `${formatGroupMemberMentionLink("b", b!.memberId)} stale pre-disable relay`,
  );
  await vi.waitFor(async () =>
    expect((await read(roomId)).at(-1)?.content).toContain("stale pre-disable relay"),
  );
  await answer(busyBeforeDisable, 1, "private output 2");
  await call(GROUPS_GET_METHOD, { roomId });
  await vi.waitFor(() => expect(fixture.host.runningThreadIds()).not.toContain(b!.threadId));
  await post(roomId, `${formatGroupMemberMentionLink("b", b!.memberId)} wake after re-enable`);
  await answer(await started(b!.threadId), 1, "Woken after re-enable");

  const snapshot = await fixture.adapter.sessions[1]!.readSnapshot();
  if (!snapshot.ok) throw new Error(snapshot.error.message);
  expect(snapshot.value.turns).toHaveLength(4);
  expect(snapshot.value.turns[1]?.input[0]?.text).toContain("resume only now");
  expect(snapshot.value.turns[3]?.input[0]?.text).toContain("wake after re-enable");
});

it("keeps an in-flight member's relay alive when the human delegates a parallel task to a different member", async () => {
  const { create, post, read, started, answer } = await setup();
  const {
    roomId,
    members: [lead, reviewer, worker],
  } = await create([
    { kind: "harness", harnessId: "pi", handle: "lead", displayName: "总控工程师" },
    { kind: "harness", harnessId: "pi", handle: "reviewer", displayName: "代码审查员1" },
    { kind: "harness", harnessId: "pi", handle: "worker", displayName: "Codex1" },
  ]);
  await post(
    roomId,
    `${formatGroupMemberMentionLink("总控工程师", lead!.memberId)} 给其他人说你好`,
  );
  const leadTurn = await started(lead!.threadId);
  await post(
    roomId,
    `${formatGroupMemberMentionLink("代码审查员1", reviewer!.memberId)} 当前有几个群友`,
  );
  const reviewerTurn = await started(reviewer!.threadId);
  await answer(leadTurn, 0, "大家好！@Codex1 你好");
  const workerTurn = await started(worker!.threadId);
  await answer(workerTurn, 2, "总控工程师，你好！");
  await answer(reviewerTurn, 1, "当前有 3 位群友");
  await vi.waitFor(async () => {
    const contents = (await read(roomId)).map((message) => message.content);
    expect(contents).toContain(
      `大家好！${formatGroupMemberMentionLink("Codex1", worker!.memberId)} 你好`,
    );
    expect(contents).toContain("总控工程师，你好！");
    expect(contents).toContain("当前有 3 位群友");
  });
});

it("rejects duplicate display names on rename and isolates private pendingInjectedText from group wakes", async () => {
  const { fixture, create, post, read, started, answer } = await setup();
  const {
    roomId,
    members: [a, b],
  } = await create([
    { kind: "harness", harnessId: "pi", displayName: "Alice" },
    { kind: "harness", harnessId: "pi", displayName: "Bob" },
  ]);

  const renameConflict = await fixture.host.handleClientRequest(GROUPS_UPDATE_MEMBER_METHOD, {
    roomId,
    memberId: b!.memberId,
    displayName: " alice ",
  });
  expect("error" in renameConflict).toBe(true);

  await fixture.mappingStore.appendPendingInjectedText(a!.threadId, ["TOP SECRET 1:1 NOTE"]);

  await post(roomId, `${formatGroupMemberMentionLink("Alice", a!.memberId)} please respond`);
  const firstTurn = await started(a!.threadId);
  await answer(firstTurn, 0, "public group reply");

  await vi.waitFor(async () => {
    expect((await read(roomId)).at(-1)).toMatchObject({
      senderType: "agent",
      content: "public group reply",
    });
  });

  const finalSnapshot = await fixture.adapter.sessions[0]!.readSnapshot();
  if (!finalSnapshot.ok) throw new Error(finalSnapshot.error.message);
  expect(
    finalSnapshot.value.turns.every((t) => !(t.input[0]?.text ?? "").includes("TOP SECRET")),
  ).toBe(true);
  expect((await fixture.mappingStore.getThread(a!.threadId))?.pendingInjectedText).toEqual([
    "TOP SECRET 1:1 NOTE",
  ]);
});

it("rebinds a member seat while preserving identity, clearing old queued wakes, optionally redelivering, and validating targets", async () => {
  const { fixture, call, create, post, read, started, answer, nativeReply, nativeInitialize } =
    await setup();
  await nativeInitialize();
  const role = rolesSaveResultSchema.parse(
    await call(ROLES_SAVE_METHOD, {
      slug: "reviewer",
      name: "Reviewer",
      description: "Checks diffs",
      instructions: "Review carefully",
      harnessId: "pi",
      avatar: "builtin:reviewer-otter",
      accentColor: "sage",
    }),
  ).role;
  const {
    roomId,
    members: [reviewer, peer],
    rosterVersion: initialRosterVersion,
  } = await create([
    { kind: "role", roleSlug: role.slug },
    { kind: "harness", harnessId: "pi", handle: "peer" },
  ]);
  const events: ClientChannelEvent[] = [];
  fixture.host.clientEvents.subscribe((event) => events.push(event));

  await post(roomId, "Context message 1");
  await post(roomId, "Context message 2");
  const busyPrivate = await startPiTurn(fixture, reviewer!.threadId);
  await post(roomId, `${formatGroupMemberMentionLink("Reviewer", reviewer!.memberId)} queued task`);

  // Rebind without redeliverFrom to an existing official Codex Thread:
  // changes threadId & harnessId, clears the old Thread's pending wake, and does not wake the new Thread.
  const rebindingToCodex = call(GROUPS_REBIND_MEMBER_METHOD, {
    roomId,
    memberId: reviewer!.memberId,
    threadId: "replacement-codex-thread",
  });
  expect(
    await nativeReply("thread/read", {
      thread: { id: "replacement-codex-thread", preview: "fresh codex thread", cwd: "/synthetic" },
    }),
  ).toEqual({ threadId: "replacement-codex-thread", includeTurns: false });
  const reboundCodex = groupsRebindMemberResultSchema.parse(await rebindingToCodex);
  expect(reboundCodex).toMatchObject({
    previousThreadId: reviewer!.threadId,
    awakened: false,
    room: { rosterVersion: initialRosterVersion + 1 },
    member: {
      memberId: reviewer!.memberId,
      handle: reviewer!.handle,
      displayName: reviewer!.displayName,
      roleSlug: role.slug,
      roleSnapshot: { slug: role.slug, name: role.name },
      joinedAtSeq: reviewer!.joinedAtSeq,
      threadId: "replacement-codex-thread",
      harnessId: "codex",
      lastRosterVersion: 0,
      lastDeliveredSeq: 3,
      note: "Checks diffs",
    },
  });
  expect(events).toContainEqual(expect.objectContaining({ type: "groups-changed", roomId }));

  // Rebind back to the still-busy old Thread without redeliverFrom, then finish its private Turn:
  // if the earlier rebind failed to clear the old Thread's queued wake, this would spuriously wake it.
  const reboundBack = groupsRebindMemberResultSchema.parse(
    await call(GROUPS_REBIND_MEMBER_METHOD, {
      roomId,
      memberId: reviewer!.memberId,
      threadId: reviewer!.threadId,
    }),
  );
  expect(reboundBack).toMatchObject({
    previousThreadId: "replacement-codex-thread",
    awakened: false,
    room: { rosterVersion: initialRosterVersion + 2 },
    member: { threadId: reviewer!.threadId, harnessId: "pi", lastDeliveredSeq: 3 },
  });

  // Finish the old Thread's private Turn: its queued room wake MUST have been cleared.
  await answer(busyPrivate, 0, "private finish");
  await new Promise((resolve) => setTimeout(resolve, 100));
  await vi.waitFor(() => expect(fixture.host.runningThreadIds()).not.toContain(reviewer!.threadId));
  const oldSnapshot = await fixture.adapter.sessions[0]!.readSnapshot();
  if (!oldSnapshot.ok) throw new Error(oldSnapshot.error.message);
  expect(oldSnapshot.value.turns).toHaveLength(1);
  expect(await fixture.mappingStore.getThread(reviewer!.threadId)).toMatchObject({
    archived: false,
  });

  // Rebind again with redeliverFrom=2 and updated note to a fresh Pi Thread:
  // wakes the new Thread with <roster> and public messages starting at seq 2.
  const replacementPiThread = await startExternalThread(fixture, "codexhost/pi-native", 11);
  const replacementSessionIndex = fixture.adapter.sessions.length - 1;
  const reboundPi = groupsRebindMemberResultSchema.parse(
    await call(GROUPS_REBIND_MEMBER_METHOD, {
      roomId,
      memberId: reviewer!.memberId,
      threadId: replacementPiThread,
      redeliverFrom: 2,
      note: "Backup reviewer",
    }),
  );
  expect(reboundPi).toMatchObject({
    previousThreadId: reviewer!.threadId,
    awakened: true,
    room: { rosterVersion: initialRosterVersion + 3 },
    member: {
      memberId: reviewer!.memberId,
      handle: reviewer!.handle,
      displayName: reviewer!.displayName,
      roleSlug: role.slug,
      roleSnapshot: { slug: role.slug, name: role.name },
      joinedAtSeq: reviewer!.joinedAtSeq,
      threadId: replacementPiThread,
      harnessId: "pi",
      lastRosterVersion: 0,
      lastDeliveredSeq: 1,
      note: "Backup reviewer",
    },
  });
  const redeliverTurn = await started(replacementPiThread);
  await answer(redeliverTurn, replacementSessionIndex, "Picked up from seq 2");
  await vi.waitFor(async () =>
    expect((await read(roomId)).at(-1)).toMatchObject({
      senderType: "agent",
      senderMemberId: reviewer!.memberId,
      senderHandle: reviewer!.handle,
      senderName: reviewer!.displayName,
      senderThreadId: replacementPiThread,
      content: "Picked up from seq 2",
    }),
  );
  const newSnapshot = await fixture.adapter.sessions[replacementSessionIndex]!.readSnapshot();
  if (!newSnapshot.ok) throw new Error(newSnapshot.error.message);
  const deliveredText = newSnapshot.value.turns[0]?.input[0]?.text ?? "";
  expect(deliveredText).toContain("<roster>\n");
  expect(deliveredText).toContain('<member name="Reviewer" note="Backup reviewer"/>');
  expect(deliveredText).not.toContain("Context message 1");
  expect(deliveredText).toContain("Context message 2");
  expect(deliveredText).toContain("queued task");

  // Reject ineligible targets: already-bound Thread, subagent, ephemeral, archived, and out-of-range seq.
  const alreadyBound = await fixture.host.handleClientRequest(GROUPS_REBIND_MEMBER_METHOD, {
    roomId,
    memberId: reviewer!.memberId,
    threadId: peer!.threadId,
  });
  expect("error" in alreadyBound).toBe(true);

  const subagentThread = hostThreadIdSchema.parse("subagent-thread-1");
  await fixture.mappingStore.createProvisional({
    hostThreadId: subagentThread,
    createRequestId: "subagent-req-1",
    harnessId: harnessIdSchema.parse("pi"),
    cwd: "/synthetic",
    transportModelId: "codexhost/pi-native",
    ephemeral: false,
    historyMode: "paginated",
    subagent: { parentHostThreadId: peer!.threadId, nativeSubagentId: "native-sub-1" },
  });
  const subagentResult = await fixture.host.handleClientRequest(GROUPS_REBIND_MEMBER_METHOD, {
    roomId,
    memberId: reviewer!.memberId,
    threadId: subagentThread,
  });
  expect("error" in subagentResult).toBe(true);

  const ephemeralThread = await startExternalThread(fixture, "codexhost/pi-native", 13, {
    ephemeral: true,
  });
  const ephemeralResult = await fixture.host.handleClientRequest(GROUPS_REBIND_MEMBER_METHOD, {
    roomId,
    memberId: reviewer!.memberId,
    threadId: ephemeralThread,
  });
  expect("error" in ephemeralResult).toBe(true);

  const archivedThread = await startExternalThread(fixture, "codexhost/pi-native", 14);
  await fixture.mappingStore.setArchived(hostThreadIdSchema.parse(archivedThread), true);
  const archivedResult = await fixture.host.handleClientRequest(GROUPS_REBIND_MEMBER_METHOD, {
    roomId,
    memberId: reviewer!.memberId,
    threadId: archivedThread,
  });
  expect("error" in archivedResult).toBe(true);

  const missingRebind = fixture.host.handleClientRequest(GROUPS_REBIND_MEMBER_METHOD, {
    roomId,
    memberId: reviewer!.memberId,
    threadId: "missing-thread-id",
  });
  expect(
    await nativeReply("thread/read", {
      thread: null,
    }),
  ).toEqual({ threadId: "missing-thread-id", includeTurns: false });
  expect("error" in (await missingRebind)).toBe(true);

  const outOfRange = await fixture.host.handleClientRequest(GROUPS_REBIND_MEMBER_METHOD, {
    roomId,
    memberId: reviewer!.memberId,
    threadId: reviewer!.threadId,
    redeliverFrom: 99,
  });
  expect("error" in outOfRange).toBe(true);

  await call(GROUPS_REMOVE_MEMBER_METHOD, { roomId, memberId: peer!.memberId });
  const removedMemberResult = await fixture.host.handleClientRequest(GROUPS_REBIND_MEMBER_METHOD, {
    roomId,
    memberId: peer!.memberId,
    threadId: reviewer!.threadId,
  });
  expect("error" in removedMemberResult).toBe(true);
});

it("appends system notices without waking members, changing humanEpoch/relayPaused, or cancelling queued relays", async () => {
  const { fixture, call, create, post, read, started, answer } = await setup();
  const {
    roomId,
    members: [a, b],
  } = await create(
    [
      { kind: "harness", harnessId: "pi", handle: "a" },
      { kind: "harness", harnessId: "pi", handle: "b" },
    ],
    { unmentionedPolicy: "all" },
  );

  // Queue an automatic relay from @a to busy @b.
  const busy = await startPiTurn(fixture, b!.threadId);
  await post(roomId, `${formatGroupMemberMentionLink("a", a!.memberId)} pass to b`);
  const aTurn = await started(a!.threadId);
  await answer(aTurn, 0, `${formatGroupMemberMentionLink("b", b!.memberId)} queued handoff`);
  await vi.waitFor(async () =>
    expect((await read(roomId)).at(-1)?.content).toContain("queued handoff"),
  );

  // Post a system notice even with unmentionedPolicy="all" and explicit @mentions in text.
  const notice = await post(
    roomId,
    `Notice mentioning ${formatGroupMemberMentionLink("a", a!.memberId)} @b @all`,
    { notice: true },
  );
  expect(notice).toMatchObject({
    awakenedMemberIds: [],
    room: { humanEpoch: 1, relayPaused: false },
    message: {
      senderType: "system",
      mentionedMemberIds: [],
      hopCount: 0,
      content: `Notice mentioning ${formatGroupMemberMentionLink("a", a!.memberId)} @b @all`,
    },
  });

  // Complete @b's private turn: the queued automatic relay MUST still run, while @a stays idle.
  await answer(busy, 1, "private done");
  const relayTurn = await started(b!.threadId, busy);
  await answer(relayTurn, 1, "relay completed");
  await vi.waitFor(async () =>
    expect((await read(roomId)).at(-1)).toMatchObject({
      senderType: "agent",
      senderHandle: "b",
      content: "relay completed",
    }),
  );

  const aSnapshot = await fixture.adapter.sessions[0]!.readSnapshot();
  if (!aSnapshot.ok) throw new Error(aSnapshot.error.message);
  expect(aSnapshot.value.turns).toHaveLength(1);

  // System notice also preserves relayPaused=true without unpausing.
  await call(GROUPS_UPDATE_METHOD, { roomId, relayPaused: true });
  const pausedNotice = await post(roomId, "Still paused notice", { notice: true });
  expect(pausedNotice.room).toMatchObject({ humanEpoch: 1, relayPaused: true });
  expect(pausedNotice.awakenedMemberIds).toEqual([]);
});

it("rejects archived official Codex Threads for member rebind and addMember without mutating room state or queued wakes", async () => {
  const { fixture, call, create, post, read, started, answer, nativeReply, nativeInitialize } =
    await setup();
  await nativeInitialize();
  const {
    roomId,
    members: [a],
  } = await create([{ kind: "harness", harnessId: "pi", handle: "a" }]);

  await post(roomId, `${formatGroupMemberMentionLink("a", a!.memberId)} initial`);
  const firstTurn = await started(a!.threadId);
  await answer(firstTurn, 0, "initial reply");
  await vi.waitFor(async () => expect((await read(roomId)).at(-1)?.content).toBe("initial reply"));

  // Queue a pending room wake on busy member @a before attempting archived official rebinds.
  const busyPrivate = await startPiTurn(fixture, a!.threadId);
  await post(roomId, `${formatGroupMemberMentionLink("a", a!.memberId)} queued while busy`);
  const before = groupsGetResultSchema.parse(await call(GROUPS_GET_METHOD, { roomId })).room!;

  const archivedCases = [
    {
      threadId: "archived-flag-codex-thread",
      thread: {
        id: "archived-flag-codex-thread",
        preview: "archived by flag",
        cwd: "/synthetic",
        archived: true,
      },
    },
    {
      threadId: "archived-path-codex-thread",
      thread: {
        id: "archived-path-codex-thread",
        preview: "archived by rollout path",
        cwd: "/synthetic",
        path: "/synthetic/.codex/archived_sessions/rollout-archived-path-codex-thread.jsonl",
      },
    },
  ] as const;

  for (const { threadId, thread } of archivedCases) {
    const rebindPending = fixture.host.handleClientRequest(GROUPS_REBIND_MEMBER_METHOD, {
      roomId,
      memberId: a!.memberId,
      threadId,
      redeliverFrom: 2,
    });
    expect(await nativeReply("thread/read", { thread })).toEqual({
      threadId,
      includeTurns: false,
    });
    expect("error" in (await rebindPending)).toBe(true);

    const addPending = fixture.host.handleClientRequest(GROUPS_ADD_MEMBER_METHOD, {
      roomId,
      member: { kind: "existing", threadId },
    });
    expect(await nativeReply("thread/read", { thread })).toEqual({
      threadId,
      includeTurns: false,
    });
    expect("error" in (await addPending)).toBe(true);
  }

  // External archived Thread remains rejected for both rebind and addMember.
  const archivedExternal = await startExternalThread(fixture, "codexhost/pi-native", 21);
  await fixture.mappingStore.setArchived(hostThreadIdSchema.parse(archivedExternal), true);
  expect(
    "error" in
      (await fixture.host.handleClientRequest(GROUPS_REBIND_MEMBER_METHOD, {
        roomId,
        memberId: a!.memberId,
        threadId: archivedExternal,
        redeliverFrom: 2,
      })),
  ).toBe(true);
  expect(
    "error" in
      (await fixture.host.handleClientRequest(GROUPS_ADD_MEMBER_METHOD, {
        roomId,
        member: { kind: "existing", threadId: archivedExternal },
      })),
  ).toBe(true);

  // Room state (threadId, cursors, rosterVersion, member list) must remain completely unchanged.
  const after = groupsGetResultSchema.parse(await call(GROUPS_GET_METHOD, { roomId })).room!;
  expect(after.rosterVersion).toBe(before.rosterVersion);
  expect(after.members).toHaveLength(1);
  expect(after.members[0]).toMatchObject({
    memberId: a!.memberId,
    threadId: a!.threadId,
    harnessId: "pi",
    lastDeliveredSeq: before.members[0]!.lastDeliveredSeq,
    lastRosterVersion: before.members[0]!.lastRosterVersion,
  });

  // Completing the private Turn must still drain @a's untouched queued room wake.
  await answer(busyPrivate, 0, "private finish");
  const queuedTurn = await started(a!.threadId, busyPrivate);
  await answer(queuedTurn, 0, "queued wake survived");
  await vi.waitFor(async () =>
    expect((await read(roomId)).at(-1)).toMatchObject({
      senderType: "agent",
      senderHandle: "a",
      content: "queued wake survived",
    }),
  );
});

it("allocates a projectless defaultCwd when omitted, marks members projectless, and inspects Git repos", async () => {
  const { fixture, call } = await setup();
  const created = groupsCreateResultSchema.parse(
    await call(GROUPS_CREATE_METHOD, {
      title: "Projectless Brainstorm",
      members: [{ kind: "harness", harnessId: "pi" }],
    }),
  ).room;
  expect(path.isAbsolute(created.defaultCwd)).toBe(true);
  expect(statSync(created.defaultCwd).isDirectory()).toBe(true);
  expect(created.projectlessWorkspace).toMatchObject({
    workspaceRoot: expect.any(String),
    outputDirectory: expect.any(String),
  });
  expect(created.members[0]?.projectless).toBe(true);
  expect(fixture.adapter.sessions[0]?.cwd).toBe(created.defaultCwd);

  const firstThreadId = created.members[0]!.threadId;
  const storedFirst = await fixture.mappingStore.getThread(firstThreadId);
  expect(storedFirst?.projectlessWorkspace).toEqual(created.projectlessWorkspace);

  const added = groupsAddMemberResultSchema.parse(
    await call(GROUPS_ADD_MEMBER_METHOD, {
      roomId: created.roomId,
      member: { kind: "harness", harnessId: "pi", displayName: "Second" },
    }),
  );
  expect(added.member.projectless).toBe(true);
  const storedSecond = await fixture.mappingStore.getThread(added.member.threadId);
  expect(storedSecond?.projectlessWorkspace).toEqual(created.projectlessWorkspace);

  const workspaceSnapshot = clientWorkspaceSnapshotSchema.parse(
    await call("codexhost/workspace/read", {}),
  );
  expect(workspaceSnapshot.projectless).toEqual(
    expect.arrayContaining([firstThreadId, added.member.threadId]),
  );

  const nonGitResult = groupsInspectCwdResultSchema.parse(
    await call(GROUPS_INSPECT_CWD_METHOD, { cwd: created.defaultCwd }),
  );
  expect(nonGitResult).toEqual({
    isGitRepo: false,
    hasCommits: false,
    hasHeadCommit: false,
    autoInitGitSupported: true,
  });

  const gitDir = mkdtempSync(path.join(tmpdir(), "codexhost-group-git-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: gitDir });
    const unbornGitResult = groupsInspectCwdResultSchema.parse(
      await call(GROUPS_INSPECT_CWD_METHOD, { cwd: gitDir }),
    );
    expect(unbornGitResult).toEqual({
      isGitRepo: true,
      hasCommits: false,
      hasHeadCommit: false,
      autoInitGitSupported: true,
    });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@local",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--allow-empty",
        "-m",
        "initial",
      ],
      { cwd: gitDir },
    );
    const committedGitResult = groupsInspectCwdResultSchema.parse(
      await call(GROUPS_INSPECT_CWD_METHOD, { cwd: gitDir }),
    );
    expect(committedGitResult).toEqual({
      isGitRepo: true,
      hasCommits: true,
      hasHeadCommit: true,
      autoInitGitSupported: true,
    });
  } finally {
    rmSync(gitDir, { recursive: true, force: true });
  }
});

it("persists non-negative durationMs on completed agent group messages while omitting it on user posts", async () => {
  const { call, create, post, read, started, answer } = await setup();
  const room = await create([{ kind: "harness", harnessId: "pi", handle: "alice" }], {
    title: "Duration Room",
  });
  const alice = room.members[0]!;

  const posted = await post(
    room.roomId,
    `${formatGroupMemberMentionLink("alice", alice.memberId)} Check latency`,
  );
  expect(posted.message.durationMs).toBeUndefined();

  const turnId = await started(alice.threadId);
  await new Promise((resolve) => setTimeout(resolve, 15));
  await answer(turnId, 0, "Latency looks good.");

  await vi.waitFor(async () => {
    const messages = await read(room.roomId);
    const agentReply = messages.at(-1);
    expect(agentReply).toMatchObject({
      senderType: "agent",
      senderMemberId: alice.memberId,
      content: "Latency looks good.",
    });
    expect(typeof agentReply?.durationMs).toBe("number");
    expect(Number.isInteger(agentReply?.durationMs)).toBe(true);
    expect(agentReply!.durationMs!).toBeGreaterThanOrEqual(0);
  });

  const fetched = groupsGetResultSchema.parse(
    await call(GROUPS_GET_METHOD, { roomId: room.roomId }),
  );
  const fetchedAgent = fetched.messages.find((msg) => msg.senderType === "agent");
  expect(typeof fetchedAgent?.durationMs).toBe("number");
  expect(fetchedAgent!.durationMs!).toBeGreaterThanOrEqual(0);
});

it("queues explicit agent-to-agent mentions to busy teammates via busy-turn coalescing while injecting <activity>", async () => {
  const { fixture, create, post, read, started, answer } = await setup();
  const {
    roomId,
    members: [a, b, c],
  } = await create([
    { kind: "harness", harnessId: "pi", handle: "a" },
    { kind: "harness", harnessId: "pi", handle: "b" },
    { kind: "harness", harnessId: "pi", handle: "c" },
  ]);

  // Human mentions @a and @b in parallel; both enter active room turns.
  await post(
    roomId,
    `${formatGroupMemberMentionLink("a", a!.memberId)} ${formatGroupMemberMentionLink("b", b!.memberId)} work in parallel`,
  );
  const aTurn1 = await started(a!.threadId);
  const bTurn1 = await started(b!.threadId);

  // @a replies mentioning busy @b and idle @c: @c wakes immediately with <activity>, while @b's mention queues.
  await answer(
    aTurn1,
    0,
    `${formatGroupMemberMentionLink("b", b!.memberId)} ${formatGroupMemberMentionLink("c", c!.memberId)} status check`,
  );
  const cTurn1 = await started(c!.threadId);

  // @c also mentions busy @b before @b finishes; both queued mentions coalesce into a single follow-up turn.
  await answer(cTurn1, 2, `${formatGroupMemberMentionLink("b", b!.memberId)} ready for handoff`);
  const cSnap = await fixture.adapter.sessions[2]!.readSnapshot();
  if (!cSnap.ok) throw new Error(cSnap.error.message);
  expect(cSnap.value.turns[0]?.input[0]?.text).toContain(
    `<activity>busy: ${b!.displayName} (working)</activity>`,
  );

  // Finish @b's active turn: @b MUST receive the coalesced follow-up turn rather than silently dropping the mentions.
  await answer(bTurn1, 1, "b finished initial task");
  const bTurn2 = await started(b!.threadId, bTurn1);

  // While @b is busy in bTurn2, a HUMAN mention still queues and runs after bTurn2 completes.
  const humanWhileBusy = await post(
    roomId,
    `${formatGroupMemberMentionLink("b", b!.memberId)} human follow-up`,
  );
  expect(humanWhileBusy.awakenedMemberIds).toEqual([b!.memberId]);
  await answer(bTurn2, 1, "handoff done");
  const bTurn3 = await started(b!.threadId, bTurn2);
  await answer(bTurn3, 1, "human follow-up done");
  await vi.waitFor(async () =>
    expect((await read(roomId)).at(-1)?.content).toBe("human follow-up done"),
  );
  const bSnap = await fixture.adapter.sessions[1]!.readSnapshot();
  if (!bSnap.ok) throw new Error(bSnap.error.message);
  expect(bSnap.value.turns[1]?.input[0]?.text).toContain("status check");
  expect(bSnap.value.turns[1]?.input[0]?.text).toContain("ready for handoff");
});

it("suppresses silent [[NO_REPLY]] turns without posting a message or triggering relays", async () => {
  const { create, post, read, started, answer } = await setup();
  const {
    roomId,
    members: [a, b],
  } = await create([
    { kind: "harness", harnessId: "pi", handle: "a" },
    { kind: "harness", harnessId: "pi", handle: "b" },
  ]);

  await post(roomId, `${formatGroupMemberMentionLink("a", a!.memberId)} fyi no action needed`);
  const aTurn1 = await started(a!.threadId);
  await answer(aTurn1, 0, `  ${GROUP_NO_REPLY_MARKER}\n`);

  // Also test backtick-wrapped silence marker on @b.
  await post(roomId, `${formatGroupMemberMentionLink("b", b!.memberId)} fyi`);
  const bTurn1 = await started(b!.threadId);
  await answer(bTurn1, 1, `\`${GROUP_NO_REPLY_MARKER}\``);
  await new Promise((resolve) => setTimeout(resolve, 40));

  const messages = await read(roomId);
  expect(messages).toHaveLength(2);
  expect(messages.every((m) => m.senderType === "user")).toBe(true);
});

it("persists shared room memory with optimistic locking, incremental injection, and post-compaction re-injection", async () => {
  const { fixture, call, create, post, read, started, answer } = await setup();
  const {
    roomId,
    members: [a],
  } = await create([{ kind: "harness", harnessId: "pi", handle: "a" }]);

  // Initial memory is empty at version 0.
  const initial = groupsReadMemoryResultSchema.parse(
    await call(GROUPS_READ_MEMORY_METHOD, { roomId }),
  );
  expect(initial).toMatchObject({ roomId, memoryVersion: 0, content: "" });

  // Optimistic lock rejects stale expectedVersion.
  const stale = await fixture.host.handleClientRequest(GROUPS_UPDATE_MEMORY_METHOD, {
    roomId,
    content: "stale write",
    expectedVersion: 1,
  });
  expect("error" in stale).toBe(true);
  if ("error" in stale) {
    expect(stale.error.message).toMatch(/version/iu);
  }

  // Write v1 and verify first wake injects <memory version="1"> and advances lastMemoryVersion.
  const v1 = groupsUpdateMemoryResultSchema.parse(
    await call(GROUPS_UPDATE_MEMORY_METHOD, {
      roomId,
      content: "# Architecture\nUse strict schemas.",
      expectedVersion: 0,
    }),
  );
  expect(v1.memoryVersion).toBe(1);
  expect(v1.room.memoryVersion).toBe(1);

  await post(roomId, `${formatGroupMemberMentionLink("a", a!.memberId)} turn one`);
  const t1 = await started(a!.threadId);
  await answer(t1, 0, "ack 1");
  await vi.waitFor(async () => expect((await read(roomId)).at(-1)?.content).toBe("ack 1"));

  let snap = await fixture.adapter.sessions[0]!.readSnapshot();
  if (!snap.ok) throw new Error(snap.error.message);
  expect(snap.value.turns[0]?.input[0]?.text).toContain(
    '<memory version="1">\n# Architecture\nUse strict schemas.\n</memory>',
  );
  const afterT1Room = groupsGetResultSchema.parse(await call(GROUPS_GET_METHOD, { roomId })).room!;
  expect(afterT1Room.members[0]?.lastMemoryVersion).toBe(1);

  // Turn 2 without memory change omits both rules and <memory>.
  await post(roomId, `${formatGroupMemberMentionLink("a", a!.memberId)} turn two`);
  const t2 = await started(a!.threadId, t1);
  await answer(t2, 0, "ack 2");
  await vi.waitFor(async () => expect((await read(roomId)).at(-1)?.content).toBe("ack 2"));

  snap = await fixture.adapter.sessions[0]!.readSnapshot();
  if (!snap.ok) throw new Error(snap.error.message);
  expect(snap.value.turns[1]?.input[0]?.text).not.toContain("<memory");
  expect(snap.value.turns[1]?.input[0]?.text).not.toContain("Public group chat:");

  // Update memory to v2 -> Turn 3 injects <memory version="2">.
  const v2 = groupsUpdateMemoryResultSchema.parse(
    await call(GROUPS_UPDATE_MEMORY_METHOD, {
      roomId,
      content: "# Architecture\nUse strict schemas + optimistic locking.",
      expectedVersion: 1,
    }),
  );
  expect(v2.memoryVersion).toBe(2);

  await post(roomId, `${formatGroupMemberMentionLink("a", a!.memberId)} turn three`);
  const t3 = await started(a!.threadId, t2);
  await answer(t3, 0, "ack 3");
  await vi.waitFor(async () => expect((await read(roomId)).at(-1)?.content).toBe("ack 3"));

  snap = await fixture.adapter.sessions[0]!.readSnapshot();
  if (!snap.ok) throw new Error(snap.error.message);
  expect(snap.value.turns[2]?.input[0]?.text).toContain(
    '<memory version="2">\n# Architecture\nUse strict schemas + optimistic locking.\n</memory>',
  );

  // Trigger a contextCompaction on @a's external harness session.
  const session = fixture.adapter.sessions[0]!;
  session.commands = {
    list: async () => ({
      ok: true,
      value: {
        commands: [
          harnessCommandDescriptorSchema.parse({
            id: "fake.compact",
            invocation: "/compact",
            label: "Compact",
            argumentMode: "none",
          }),
        ],
      },
    }),
    execute: async ({ turnId }) => {
      session.publishEphemeralCommand(turnId, {
        type: "contextCompaction",
        itemId: hostItemIdSchema.parse(`compact-${turnId}`),
      });
      return { ok: true, value: { turnId } };
    },
  };
  const compactTurnId = hostTurnIdSchema.parse("group-compact-turn");
  writeRequest(fixture.desktopInput, {
    id: 901,
    method: "codexhost/thread/command/execute",
    params: { threadId: a!.threadId, commandId: "fake.compact", turnId: compactTurnId },
  });
  await fixture.collector.waitFor((message) => requestId(message, 901));
  // Consume the ephemeral compaction turn's turn/started before waiting for Turn 4.
  expect(await started(a!.threadId, t3)).toBe(compactTurnId);
  await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", compactTurnId));

  // Turn 4 after compaction MUST re-inject both rules AND <memory version="2"> despite no version change.
  await post(roomId, `${formatGroupMemberMentionLink("a", a!.memberId)} turn four after compact`);
  const t4 = await started(a!.threadId, compactTurnId);
  await answer(t4, 0, "ack 4");
  await vi.waitFor(async () => expect((await read(roomId)).at(-1)?.content).toBe("ack 4"));

  snap = await fixture.adapter.sessions[0]!.readSnapshot();
  if (!snap.ok) throw new Error(snap.error.message);
  expect(snap.value.turns[3]?.input[0]?.text).toContain("Public group chat:");
  expect(snap.value.turns[3]?.input[0]?.text).toContain(
    '<memory version="2">\n# Architecture\nUse strict schemas + optimistic locking.\n</memory>',
  );

  // Turn 5 (next turn after compaction was consumed) omits rules and memory again.
  await post(roomId, `${formatGroupMemberMentionLink("a", a!.memberId)} turn five`);
  const t5 = await started(a!.threadId, t4);
  await answer(t5, 0, "ack 5");
  await vi.waitFor(async () => expect((await read(roomId)).at(-1)?.content).toBe("ack 5"));

  snap = await fixture.adapter.sessions[0]!.readSnapshot();
  if (!snap.ok) throw new Error(snap.error.message);
  expect(snap.value.turns[4]?.input[0]?.text).not.toContain("<memory");
  expect(snap.value.turns[4]?.input[0]?.text).not.toContain("Public group chat:");

  // Clearing memory emits <memory version="3" cleared="true"/> on next wake.
  const v3 = groupsUpdateMemoryResultSchema.parse(
    await call(GROUPS_UPDATE_MEMORY_METHOD, { roomId, content: "", expectedVersion: 2 }),
  );
  expect(v3.memoryVersion).toBe(3);
  await post(roomId, `${formatGroupMemberMentionLink("a", a!.memberId)} turn six`);
  const t6 = await started(a!.threadId, t5);
  await answer(t6, 0, "ack 6");
  await vi.waitFor(async () => expect((await read(roomId)).at(-1)?.content).toBe("ack 6"));

  snap = await fixture.adapter.sessions[0]!.readSnapshot();
  if (!snap.ok) throw new Error(snap.error.message);
  expect(snap.value.turns[5]?.input[0]?.text).toContain('<memory version="3" cleared="true"/>');
});

it("rolls back shared room memory file and version when saving room metadata fails", async () => {
  const { fixture, call, create } = await setup();
  const { roomId } = await create([{ kind: "harness", harnessId: "pi", handle: "a" }]);

  const v1 = groupsUpdateMemoryResultSchema.parse(
    await call(GROUPS_UPDATE_MEMORY_METHOD, {
      roomId,
      content: "Initial durable notes",
      expectedVersion: 0,
    }),
  );
  expect(v1.memoryVersion).toBe(1);

  vi.spyOn(fixture.mappingStore, "saveGroupRoom").mockRejectedValueOnce(
    new Error("Synthetic saveGroupRoom failure"),
  );
  const failed = await fixture.host.handleClientRequest(GROUPS_UPDATE_MEMORY_METHOD, {
    roomId,
    content: "Uncommitted write that must roll back",
    expectedVersion: 1,
  });
  expect("error" in failed).toBe(true);

  const afterRollback = groupsReadMemoryResultSchema.parse(
    await call(GROUPS_READ_MEMORY_METHOD, { roomId }),
  );
  expect(afterRollback).toMatchObject({
    roomId,
    memoryVersion: 1,
    content: "Initial durable notes",
  });

  // Subsequent write with expectedVersion=1 succeeds cleanly.
  const v2 = groupsUpdateMemoryResultSchema.parse(
    await call(GROUPS_UPDATE_MEMORY_METHOD, {
      roomId,
      content: "Committed v2 notes",
      expectedVersion: 1,
    }),
  );
  expect(v2.memoryVersion).toBe(2);
});

it("enforces configurable per-room memoryMaxBytes on create, update, and memory writes", async () => {
  const { fixture, call, create } = await setup();
  const created = await create([{ kind: "harness", harnessId: "pi", handle: "a" }], {
    memoryMaxBytes: 8_192,
  });
  expect(created.memoryMaxBytes).toBe(8_192);

  // Room created with 8 KiB accepts 6 KiB immediately.
  const sixKb = "m".repeat(6_144);
  const v1 = groupsUpdateMemoryResultSchema.parse(
    await call(GROUPS_UPDATE_MEMORY_METHOD, {
      roomId: created.roomId,
      content: sixKb,
      expectedVersion: 0,
    }),
  );
  expect(v1.memoryVersion).toBe(1);
  expect(v1.content).toBe(sixKb);

  // A room using default limit rejects > 4 KiB until raised via GROUPS_UPDATE_METHOD.
  const defaultRoom = await create([{ kind: "harness", harnessId: "pi", handle: "b" }]);
  expect(defaultRoom.memoryMaxBytes).toBeUndefined();

  const rejectedDefault = await fixture.host.handleClientRequest(GROUPS_UPDATE_MEMORY_METHOD, {
    roomId: defaultRoom.roomId,
    content: "x".repeat(GROUP_MEMORY_MAX_BYTES + 1),
  });
  expect("error" in rejectedDefault).toBe(true);
  if ("error" in rejectedDefault) {
    expect(rejectedDefault.error.message).toContain(`${GROUP_MEMORY_MAX_BYTES} UTF-8 bytes`);
  }

  const raised = groupsUpdateResultSchema.parse(
    await call(GROUPS_UPDATE_METHOD, { roomId: defaultRoom.roomId, memoryMaxBytes: 16_384 }),
  );
  expect(raised.room.memoryMaxBytes).toBe(16_384);

  const tenKb = "k".repeat(10_240);
  const savedTenKb = groupsUpdateMemoryResultSchema.parse(
    await call(GROUPS_UPDATE_MEMORY_METHOD, {
      roomId: defaultRoom.roomId,
      content: tenKb,
      expectedVersion: 0,
    }),
  );
  expect(savedTenKb.memoryVersion).toBe(1);
  expect(savedTenKb.content).toBe(tenKb);

  // Resetting back to default (4 KiB) omits redundant memoryMaxBytes on disk, keeps existing
  // memory readable, and blocks new oversized writes.
  const reset = groupsUpdateResultSchema.parse(
    await call(GROUPS_UPDATE_METHOD, {
      roomId: defaultRoom.roomId,
      memoryMaxBytes: GROUP_MEMORY_MAX_BYTES,
    }),
  );
  expect(reset.room.memoryMaxBytes).toBeUndefined();

  const stillReadable = groupsReadMemoryResultSchema.parse(
    await call(GROUPS_READ_MEMORY_METHOD, { roomId: defaultRoom.roomId }),
  );
  expect(stillReadable.content).toBe(tenKb);

  const rejectedAfterReset = await fixture.host.handleClientRequest(GROUPS_UPDATE_MEMORY_METHOD, {
    roomId: defaultRoom.roomId,
    content: "y".repeat(GROUP_MEMORY_MAX_BYTES + 1),
    expectedVersion: 1,
  });
  expect("error" in rejectedAfterReset).toBe(true);
  if ("error" in rejectedAfterReset) {
    expect(rejectedAfterReset.error.message).toContain(`${GROUP_MEMORY_MAX_BYTES} UTF-8 bytes`);
  }
});

it("isolates post-compaction memory re-injection per (roomId, threadId) across shared threads", async () => {
  const { fixture, call, create, post, read, started, answer } = await setup();
  const roomA = await create([{ kind: "harness", harnessId: "pi", handle: "a" }], {
    title: "Room A",
  });
  const sharedMemberA = roomA.members[0]!;
  const roomB = await create(
    [{ kind: "existing", threadId: sharedMemberA.threadId, handle: "a" }],
    { title: "Room B" },
  );
  const sharedMemberB = roomB.members[0]!;

  await call(GROUPS_UPDATE_MEMORY_METHOD, {
    roomId: roomA.roomId,
    content: "Memory A",
    expectedVersion: 0,
  });
  await call(GROUPS_UPDATE_MEMORY_METHOD, {
    roomId: roomB.roomId,
    content: "Memory B",
    expectedVersion: 0,
  });

  // Run initial turn in Room A and Room B so both rooms record lastMemoryVersion=1.
  await post(roomA.roomId, `${formatGroupMemberMentionLink("a", sharedMemberA.memberId)} init A`);
  const tA1 = await started(sharedMemberA.threadId);
  await answer(tA1, 0, "ack A1");
  await vi.waitFor(async () => expect((await read(roomA.roomId)).at(-1)?.content).toBe("ack A1"));

  await post(roomB.roomId, `${formatGroupMemberMentionLink("a", sharedMemberB.memberId)} init B`);
  const tB1 = await started(sharedMemberB.threadId, tA1);
  await answer(tB1, 0, "ack B1");
  await vi.waitFor(async () => expect((await read(roomB.roomId)).at(-1)?.content).toBe("ack B1"));

  // Trigger a single contextCompaction on the shared thread.
  const session = fixture.adapter.sessions[0]!;
  session.commands = {
    list: async () => ({
      ok: true,
      value: {
        commands: [
          harnessCommandDescriptorSchema.parse({
            id: "fake.compact",
            invocation: "/compact",
            label: "Compact",
            argumentMode: "none",
          }),
        ],
      },
    }),
    execute: async ({ turnId }) => {
      session.publishEphemeralCommand(turnId, {
        type: "contextCompaction",
        itemId: hostItemIdSchema.parse(`compact-${turnId}`),
      });
      return { ok: true, value: { turnId } };
    },
  };
  const compactTurnId = hostTurnIdSchema.parse("shared-compact-turn");
  writeRequest(fixture.desktopInput, {
    id: 902,
    method: "codexhost/thread/command/execute",
    params: { threadId: sharedMemberA.threadId, commandId: "fake.compact", turnId: compactTurnId },
  });
  await fixture.collector.waitFor((message) => requestId(message, 902));
  expect(await started(sharedMemberA.threadId, tB1)).toBe(compactTurnId);
  await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", compactTurnId));

  // Wake in Room A consumes compaction only for Room A.
  await post(roomA.roomId, `${formatGroupMemberMentionLink("a", sharedMemberA.memberId)} after A`);
  const tA2 = await started(sharedMemberA.threadId, compactTurnId);
  await answer(tA2, 0, "ack A2");
  await vi.waitFor(async () => expect((await read(roomA.roomId)).at(-1)?.content).toBe("ack A2"));

  // Wake in Room B MUST still re-inject Room B's rules and Memory B independently.
  await post(roomB.roomId, `${formatGroupMemberMentionLink("a", sharedMemberB.memberId)} after B`);
  const tB2 = await started(sharedMemberB.threadId, tA2);
  await answer(tB2, 0, "ack B2");
  await vi.waitFor(async () => expect((await read(roomB.roomId)).at(-1)?.content).toBe("ack B2"));

  const snap = await session.readSnapshot();
  if (!snap.ok) throw new Error(snap.error.message);
  expect(snap.value.turns[2]?.input[0]?.text).toContain("Public group chat:");
  expect(snap.value.turns[2]?.input[0]?.text).toContain(
    '<memory version="1">\nMemory A\n</memory>',
  );
  expect(snap.value.turns[3]?.input[0]?.text).toContain("Public group chat:");
  expect(snap.value.turns[3]?.input[0]?.text).toContain(
    '<memory version="1">\nMemory B\n</memory>',
  );
});

it("preserves compaction recovery markers when delete, member removal, or rebind fails to persist", async () => {
  const { fixture, call, create, post, read, started, answer } = await setup();
  const {
    roomId,
    members: [a],
  } = await create([{ kind: "harness", harnessId: "pi", handle: "a" }]);

  await call(GROUPS_UPDATE_MEMORY_METHOD, {
    roomId,
    content: "Keep compaction safe",
    expectedVersion: 0,
  });

  // Initial wake consumes first-wake rules and v1 memory.
  await post(roomId, `${formatGroupMemberMentionLink("a", a!.memberId)} init`);
  const t1 = await started(a!.threadId);
  await answer(t1, 0, "ack 1");
  await vi.waitFor(async () => expect((await read(roomId)).at(-1)?.content).toBe("ack 1"));

  // Trigger compaction on @a's Thread.
  const session = fixture.adapter.sessions[0]!;
  session.commands = {
    list: async () => ({
      ok: true,
      value: {
        commands: [
          harnessCommandDescriptorSchema.parse({
            id: "fake.compact",
            invocation: "/compact",
            label: "Compact",
            argumentMode: "none",
          }),
        ],
      },
    }),
    execute: async ({ turnId }) => {
      session.publishEphemeralCommand(turnId, {
        type: "contextCompaction",
        itemId: hostItemIdSchema.parse(`compact-${turnId}`),
      });
      return { ok: true, value: { turnId } };
    },
  };
  const compactTurnId = hostTurnIdSchema.parse("fail-persist-compact-turn");
  writeRequest(fixture.desktopInput, {
    id: 903,
    method: "codexhost/thread/command/execute",
    params: { threadId: a!.threadId, commandId: "fake.compact", turnId: compactTurnId },
  });
  await fixture.collector.waitFor((message) => requestId(message, 903));
  expect(await started(a!.threadId, t1)).toBe(compactTurnId);
  await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", compactTurnId));

  // Failed deleteGroupRoom, failed removeMember, and failed rebindMember MUST NOT clear compaction state.
  vi.spyOn(fixture.mappingStore, "deleteGroupRoom").mockRejectedValueOnce(
    new Error("Synthetic delete failure"),
  );
  expect(
    "error" in (await fixture.host.handleClientRequest(GROUPS_DELETE_METHOD, { roomId })),
  ).toBe(true);

  vi.spyOn(fixture.mappingStore, "saveGroupRoom").mockRejectedValueOnce(
    new Error("Synthetic remove failure"),
  );
  expect(
    "error" in
      (await fixture.host.handleClientRequest(GROUPS_REMOVE_MEMBER_METHOD, {
        roomId,
        memberId: a!.memberId,
      })),
  ).toBe(true);

  const replacement = await startExternalThread(fixture, "codexhost/pi-native", 22);
  vi.spyOn(fixture.mappingStore, "saveGroupRoom").mockRejectedValueOnce(
    new Error("Synthetic rebind failure"),
  );
  expect(
    "error" in
      (await fixture.host.handleClientRequest(GROUPS_REBIND_MEMBER_METHOD, {
        roomId,
        memberId: a!.memberId,
        threadId: replacement,
      })),
  ).toBe(true);

  // Subsequent wake MUST still re-inject rules and shared memory.
  await post(roomId, `${formatGroupMemberMentionLink("a", a!.memberId)} after failed writes`);
  const t2 = await started(a!.threadId, compactTurnId);
  await answer(t2, 0, "ack 2");
  await vi.waitFor(async () => expect((await read(roomId)).at(-1)?.content).toBe("ack 2"));

  const snap = await session.readSnapshot();
  if (!snap.ok) throw new Error(snap.error.message);
  expect(snap.value.turns[1]?.input[0]?.text).toContain("Public group chat:");
  expect(snap.value.turns[1]?.input[0]?.text).toContain(
    '<memory version="1">\nKeep compaction safe\n</memory>',
  );
});

it("defers advancing lastMemoryVersion when a near-full roster omits <memory>, then delivers on next wake", async () => {
  const { fixture, call, create, post, read, started, answer } = await setup();
  const room = await create(
    [
      { kind: "harness", harnessId: "pi", handle: "a", displayName: "Alpha" },
      ...Array.from({ length: 16 }, (_, idx) => ({
        kind: "harness" as const,
        harnessId: "pi" as const,
        handle: `m${idx}`,
        displayName: `LongTeammateDisplayName-${idx}`,
        note: "n".repeat(760),
      })),
    ],
    { title: "Tight Roster Room" },
  );
  const a = room.members[0]!;
  // Top up the last member's note so the first-wake roster approaches the context ceiling.
  const tail = room.members.at(-1)!;
  let noteLen = tail.note?.length ?? 0;
  for (const step of [256, 64, 16, 4, 1]) {
    while (true) {
      const attempt = await fixture.host.handleClientRequest(GROUPS_UPDATE_MEMBER_METHOD, {
        roomId: room.roomId,
        memberId: tail.memberId,
        note: "n".repeat(noteLen + step),
      });
      if ("error" in attempt) break;
      noteLen += step;
    }
  }

  await call(GROUPS_UPDATE_MEMORY_METHOD, {
    roomId: room.roomId,
    content: "# Critical Decision\nNever drop memory silently.",
    expectedVersion: 0,
  });

  // First wake carries the giant <roster> so <memory> cannot fit; lastMemoryVersion must remain 0.
  await post(room.roomId, `${formatGroupMemberMentionLink("Alpha", a.memberId)} first wake`);
  const t1 = await started(a.threadId);
  await answer(t1, 0, "ack first");
  await vi.waitFor(async () => expect((await read(room.roomId)).at(-1)?.content).toBe("ack first"));

  const snap1 = await fixture.adapter.sessions[0]!.readSnapshot();
  if (!snap1.ok) throw new Error(snap1.error.message);
  expect(snap1.value.turns[0]?.input[0]?.text).not.toContain("<memory");
  const roomAfterFirst = groupsGetResultSchema.parse(
    await call(GROUPS_GET_METHOD, { roomId: room.roomId }),
  ).room!;
  expect(roomAfterFirst.members[0]?.lastMemoryVersion).toBe(0);

  // Second wake omits <roster>, freeing budget so <memory version="1"> is delivered and persisted.
  await post(room.roomId, `${formatGroupMemberMentionLink("Alpha", a.memberId)} second wake`);
  const t2 = await started(a.threadId, t1);
  await answer(t2, 0, "ack second");
  await vi.waitFor(async () =>
    expect((await read(room.roomId)).at(-1)?.content).toBe("ack second"),
  );

  const snap2 = await fixture.adapter.sessions[0]!.readSnapshot();
  if (!snap2.ok) throw new Error(snap2.error.message);
  expect(snap2.value.turns[1]?.input[0]?.text).toContain(
    '<memory version="1">\n# Critical Decision\nNever drop memory silently.\n</memory>',
  );
  const roomAfterSecond = groupsGetResultSchema.parse(
    await call(GROUPS_GET_METHOD, { roomId: room.roomId }),
  ).room!;
  expect(roomAfterSecond.members[0]?.lastMemoryVersion).toBe(1);
});

it("reconciles memoryVersion via memorySha256 if a crash occurs between memory file write and room metadata save", async () => {
  const { fixture, call, create, post, read, started, answer } = await setup();
  const {
    roomId,
    members: [a],
  } = await create([{ kind: "harness", harnessId: "pi", handle: "a" }]);

  const v1 = groupsUpdateMemoryResultSchema.parse(
    await call(GROUPS_UPDATE_MEMORY_METHOD, {
      roomId,
      content: "Committed v1",
      expectedVersion: 0,
    }),
  );
  expect(v1.memoryVersion).toBe(1);

  await post(roomId, `${formatGroupMemberMentionLink("a", a!.memberId)} consume v1`);
  const t1 = await started(a!.threadId);
  await answer(t1, 0, "ack v1");
  await vi.waitFor(async () => expect((await read(roomId)).at(-1)?.content).toBe("ack v1"));

  // Simulate process crash after writeGroupMemory wrote new content but before saveGroupRoom ran.
  await fixture.mappingStore.writeGroupMemory(roomId, "Crash-orphaned v2 content");

  // Optimistic write using stale expectedVersion=1 MUST be rejected after reconciliation bumps to v2.
  const staleWrite = await fixture.host.handleClientRequest(GROUPS_UPDATE_MEMORY_METHOD, {
    roomId,
    content: "Should conflict",
    expectedVersion: 1,
  });
  expect("error" in staleWrite).toBe(true);

  const reconciledRead = groupsReadMemoryResultSchema.parse(
    await call(GROUPS_READ_MEMORY_METHOD, { roomId }),
  );
  expect(reconciledRead).toMatchObject({
    roomId,
    memoryVersion: 2,
    content: "Crash-orphaned v2 content",
  });

  // Member @a (still at lastMemoryVersion=1) MUST receive <memory version="2"> on next wake.
  await post(roomId, `${formatGroupMemberMentionLink("a", a!.memberId)} pick up v2`);
  const t2 = await started(a!.threadId, t1);
  await answer(t2, 0, "ack v2");
  await vi.waitFor(async () => expect((await read(roomId)).at(-1)?.content).toBe("ack v2"));

  // Also verify crash-orphaned clear directly reconciled during member wake (#pump).
  await fixture.mappingStore.writeGroupMemory(roomId, "");
  await post(roomId, `${formatGroupMemberMentionLink("a", a!.memberId)} pick up cleared v3`);
  const t3 = await started(a!.threadId, t2);
  await answer(t3, 0, "ack v3");
  await vi.waitFor(async () => expect((await read(roomId)).at(-1)?.content).toBe("ack v3"));

  const snap = await fixture.adapter.sessions[0]!.readSnapshot();
  if (!snap.ok) throw new Error(snap.error.message);
  expect(snap.value.turns[1]?.input[0]?.text).toContain(
    '<memory version="2">\nCrash-orphaned v2 content\n</memory>',
  );
  expect(snap.value.turns[2]?.input[0]?.text).toContain('<memory version="3" cleared="true"/>');
});

it("retains unresolved compaction events when listGroupRooms fails and retries on subsequent wakes", async () => {
  const { fixture, call, create, post, read, started, answer } = await setup();
  const roomA = await create([{ kind: "harness", harnessId: "pi", handle: "a" }], {
    title: "Cold Room A",
  });
  const memberA = roomA.members[0]!;
  const roomB = await create([{ kind: "existing", threadId: memberA.threadId, handle: "a" }], {
    title: "Cold Room B",
  });
  const memberB = roomB.members[0]!;

  await call(GROUPS_UPDATE_MEMORY_METHOD, {
    roomId: roomA.roomId,
    content: "Cold Memory A",
    expectedVersion: 0,
  });
  await call(GROUPS_UPDATE_MEMORY_METHOD, {
    roomId: roomB.roomId,
    content: "Cold Memory B",
    expectedVersion: 0,
  });

  // Deliver initial turns in both rooms so both members advance lastRosterVersion and lastMemoryVersion=1.
  await post(roomA.roomId, `${formatGroupMemberMentionLink("a", memberA.memberId)} init A`);
  const tA1 = await started(memberA.threadId);
  await answer(tA1, 0, "ack A1");
  await vi.waitFor(async () => expect((await read(roomA.roomId)).at(-1)?.content).toBe("ack A1"));

  await post(roomB.roomId, `${formatGroupMemberMentionLink("a", memberB.memberId)} init B`);
  const tB1 = await started(memberB.threadId, tA1);
  await answer(tB1, 0, "ack B1");
  await vi.waitFor(async () => expect((await read(roomB.roomId)).at(-1)?.content).toBe("ack B1"));

  // Spin up a fresh GroupRoomHost over the same persisted store to simulate a cold restart
  // where the member compaction index has not been loaded yet.
  const deliveredContexts: string[] = [];
  const diagnosed: unknown[] = [];
  let turnSeq = 0;
  const coldHost = new GroupRoomHost({
    store: fixture.mappingStore,
    getRole: async () => null,
    getThread: async () => null,
    createThread: async () => {
      throw new Error("unexpected createThread");
    },
    startTurn: async (threadId, context, claimWake) => {
      if (!claimWake()) return null;
      const turnId = `cold-turn-${++turnSeq}`;
      deliveredContexts.push(context);
      queueMicrotask(() => {
        coldHost.turnCompleted(threadId, turnId, () => undefined);
      });
      return turnId;
    },
    activeTurn: () => undefined,
    changed: () => undefined,
    diagnose: (error) => {
      diagnosed.push(error);
    },
  });

  try {
    const listSpy = vi
      .spyOn(fixture.mappingStore, "listGroupRooms")
      .mockRejectedValueOnce(new Error("Transient store outage 1"))
      .mockRejectedValueOnce(new Error("Transient store outage 2"));

    // Compaction arrives before any room index is loaded and initial listGroupRooms fails.
    coldHost.threadCompacted(memberA.threadId);
    await vi.waitFor(() => expect(diagnosed).toHaveLength(1));

    // First wake (Room A) retries listGroupRooms (2nd failure) yet still recovers Room A in place.
    await coldHost.post({
      roomId: roomA.roomId,
      content: `${formatGroupMemberMentionLink("a", memberA.memberId)} wake A after outage`,
    });
    await vi.waitFor(() => expect(deliveredContexts).toHaveLength(1));
    expect(listSpy).toHaveBeenCalledTimes(2);
    expect(diagnosed).toHaveLength(2);
    expect(deliveredContexts[0]).toContain("Public group chat:");
    expect(deliveredContexts[0]).toContain('<memory version="1">\nCold Memory A\n</memory>');

    // Second wake (Room B) retries listGroupRooms (now succeeds), loads the index, and delivers Room B's recovery.
    await coldHost.post({
      roomId: roomB.roomId,
      content: `${formatGroupMemberMentionLink("a", memberB.memberId)} wake B after recovery`,
    });
    await vi.waitFor(() => expect(deliveredContexts).toHaveLength(2));
    expect(listSpy).toHaveBeenCalledTimes(3);
    expect(deliveredContexts[1]).toContain("Public group chat:");
    expect(deliveredContexts[1]).toContain('<memory version="1">\nCold Memory B\n</memory>');

    // Subsequent wake in Room A must NOT re-inject rules or memory again (already consumed).
    await coldHost.post({
      roomId: roomA.roomId,
      content: `${formatGroupMemberMentionLink("a", memberA.memberId)} steady state A`,
    });
    await vi.waitFor(() => expect(deliveredContexts).toHaveLength(3));
    expect(listSpy).toHaveBeenCalledTimes(3);
    expect(deliveredContexts[2]).not.toContain("Public group chat:");
    expect(deliveredContexts[2]).not.toContain("<memory");
  } finally {
    coldHost.close();
  }
});

it("degrades gracefully on persistent shared memory read failures without blocking sibling rooms", async () => {
  const { fixture, call, create, post, read, started, answer } = await setup();
  const roomA = await create([{ kind: "harness", harnessId: "pi", handle: "a" }], {
    title: "Failing Memory Room A",
  });
  const memberA = roomA.members[0]!;
  const roomB = await create([{ kind: "existing", threadId: memberA.threadId, handle: "a" }], {
    title: "Healthy Memory Room B",
  });
  const memberB = roomB.members[0]!;

  await call(GROUPS_UPDATE_MEMORY_METHOD, {
    roomId: roomA.roomId,
    content: "Memory A v1",
    expectedVersion: 0,
  });
  await call(GROUPS_UPDATE_MEMORY_METHOD, {
    roomId: roomB.roomId,
    content: "Memory B v1",
    expectedVersion: 0,
  });

  // Prime Room A so memberA has lastRosterVersion=1 and lastMemoryVersion=1.
  await post(roomA.roomId, `${formatGroupMemberMentionLink("a", memberA.memberId)} init A`);
  const tA1 = await started(memberA.threadId);
  await answer(tA1, 0, "ack A1");
  await vi.waitFor(async () => expect((await read(roomA.roomId)).at(-1)?.content).toBe("ack A1"));

  // Update Room A memory to v2 so memberA lags behind, and also mark the shared thread compacted.
  await call(GROUPS_UPDATE_MEMORY_METHOD, {
    roomId: roomA.roomId,
    content: "Memory A v2",
    expectedVersion: 1,
  });

  const delivered: Array<{ roomId: string; context: string }> = [];
  const diagnosed: unknown[] = [];
  let turnSeq = 0;
  const host = new GroupRoomHost({
    store: fixture.mappingStore,
    getRole: async () => null,
    getThread: async () => null,
    createThread: async () => {
      throw new Error("unexpected createThread");
    },
    startTurn: async (threadId, context, claimWake) => {
      if (!claimWake()) return null;
      const turnId = `degrade-turn-${++turnSeq}`;
      const roomId = context.includes("Failing Memory Room A") ? roomA.roomId : roomB.roomId;
      delivered.push({ roomId, context });
      queueMicrotask(() => {
        host.turnCompleted(threadId, turnId, () => undefined);
      });
      return turnId;
    },
    activeTurn: () => undefined,
    changed: () => undefined,
    diagnose: (error) => {
      diagnosed.push(error);
    },
  });

  try {
    await host.list();
    host.threadCompacted(memberA.threadId);

    const originalReadMemory = fixture.mappingStore.readGroupMemory.bind(fixture.mappingStore);
    let failRoomAMemory = true;
    const readMemorySpy = vi
      .spyOn(fixture.mappingStore, "readGroupMemory")
      .mockImplementation(async (targetRoomId) => {
        if (failRoomAMemory && targetRoomId === roomA.roomId) {
          throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
        }
        return originalReadMemory(targetRoomId);
      });

    // Queue Room A (failing memory) followed by Room B (healthy) on the same shared thread.
    await host.post({
      roomId: roomA.roomId,
      content: `${formatGroupMemberMentionLink("a", memberA.memberId)} room A while memory unreadable`,
    });
    await host.post({
      roomId: roomB.roomId,
      content: `${formatGroupMemberMentionLink("a", memberB.memberId)} room B must not stall`,
    });

    await vi.waitFor(() => expect(delivered).toHaveLength(2));
    expect(readMemorySpy).toHaveBeenCalled();
    expect(diagnosed.length).toBeGreaterThanOrEqual(1);

    // Room A delivered rules and room messages without <memory>, and did NOT advance lastMemoryVersion.
    const deliveryA1 = delivered.find((entry) => entry.roomId === roomA.roomId);
    expect(deliveryA1?.context).toContain("Public group chat:");
    expect(deliveryA1?.context).toContain("room A while memory unreadable");
    expect(deliveryA1?.context).not.toContain("<memory");

    const roomAAfterFailure = (await host.get({ roomId: roomA.roomId })).room!;
    expect(roomAAfterFailure.members[0]?.lastMemoryVersion).toBe(1);

    // Sibling Room B on the same thread drained normally with its rules and memory intact.
    const deliveryB1 = delivered.find((entry) => entry.roomId === roomB.roomId);
    expect(deliveryB1?.context).toContain("Public group chat:");
    expect(deliveryB1?.context).toContain('<memory version="1">\nMemory B v1\n</memory>');
    expect(deliveryB1?.context).toContain("room B must not stall");

    // Once Room A's memory file becomes readable again, the next wake still re-injects rules + v2 memory.
    failRoomAMemory = false;
    await host.post({
      roomId: roomA.roomId,
      content: `${formatGroupMemberMentionLink("a", memberA.memberId)} room A after memory recovers`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(3));
    expect(delivered[2]?.context).toContain("Public group chat:");
    expect(delivered[2]?.context).toContain('<memory version="2">\nMemory A v2\n</memory>');
    expect(delivered[2]?.context).toContain("room A after memory recovers");

    const roomAAfterRecovery = (await host.get({ roomId: roomA.roomId })).room!;
    expect(roomAAfterRecovery.members[0]?.lastMemoryVersion).toBe(2);

    // Steady-state wake after recovery confirms the compaction marker was now cleared.
    await host.post({
      roomId: roomA.roomId,
      content: `${formatGroupMemberMentionLink("a", memberA.memberId)} room A steady state`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(4));
    expect(delivered[3]?.context).not.toContain("Public group chat:");
    expect(delivered[3]?.context).not.toContain("<memory");
  } finally {
    host.close();
  }
});

it("guards stale turn commits and compaction markers with binding generations and monotonic tokens across A-B-A rebinds", async () => {
  const { fixture, call, create, post, read, started, answer } = await setup();
  const {
    roomId,
    members: [member],
  } = await create([{ kind: "harness", harnessId: "pi", handle: "a" }]);
  const threadT = member!.threadId;
  const threadU = await startExternalThread(fixture, "codexhost/pi-native", 25);

  await call(GROUPS_UPDATE_MEMORY_METHOD, {
    roomId,
    content: "Durable ABA Memory",
    expectedVersion: 0,
  });

  // Initial wake delivers seq=1 and advances cursors to seq=1, rosterVersion=1, memoryVersion=1.
  await post(roomId, `${formatGroupMemberMentionLink("a", member!.memberId)} initial message`);
  const initTurn = await started(threadT);
  await answer(initTurn, 0, "ack init");
  await vi.waitFor(async () => expect((await read(roomId)).at(-1)?.content).toBe("ack init"));

  const deliveredContexts: string[] = [];
  let releaseFirstTurn: ((turnId: string) => void) | null = null;
  let firstTurnStartedResolve: (() => void) | null = null;
  const firstTurnStarted = new Promise<void>((resolve) => {
    firstTurnStartedResolve = resolve;
  });
  let turnSeq = 0;

  const host = new GroupRoomHost({
    store: fixture.mappingStore,
    getRole: async () => null,
    getThread: async (targetThreadId) => {
      if (targetThreadId === threadT || targetThreadId === threadU) {
        return { threadId: targetThreadId, harnessId: "pi", cwd: "/synthetic" };
      }
      return null;
    },
    createThread: async () => {
      throw new Error("unexpected createThread");
    },
    startTurn: async (threadId, context, claimWake) => {
      if (!claimWake()) return null;
      deliveredContexts.push(context);
      const seq = ++turnSeq;
      if (seq === 1) {
        firstTurnStartedResolve?.();
        return new Promise<string>((resolve) => {
          releaseFirstTurn = resolve;
        });
      }
      const turnId = `fresh-turn-${seq}`;
      queueMicrotask(() => {
        host.turnCompleted(threadId, turnId, () => undefined);
      });
      return turnId;
    },
    activeTurn: () => undefined,
    changed: () => undefined,
    diagnose: () => undefined,
  });

  try {
    await host.list();
    // Mark threadT compacted (token #1) and trigger a wake whose startTurn suspends in flight.
    host.threadCompacted(threadT);
    await host.post({
      roomId,
      content: `${formatGroupMemberMentionLink("a", member!.memberId)} message before ABA`,
    });
    await firstTurnStarted;

    // While the old startTurn is suspended, rebind T -> U -> T (with redeliverFrom=1) and compact T again (token #2).
    await host.rebindMember({
      roomId,
      memberId: member!.memberId,
      threadId: threadU,
    });
    await host.rebindMember({
      roomId,
      memberId: member!.memberId,
      threadId: threadT,
      redeliverFrom: 1,
    });
    host.threadCompacted(threadT);

    // Release the stale startTurn and verify its commit skips persisting cursors and preserves token #2.
    const saveSpy = vi.spyOn(fixture.mappingStore, "saveGroupRoom");
    releaseFirstTurn!("stale-aba-turn");
    // Flush microtasks/timers so #drain's post-startTurn commit lock runs before inspecting room state.
    await new Promise((resolve) => setTimeout(resolve, 25));
    const afterStaleCommit = (await host.get({ roomId })).room!;
    expect(saveSpy).not.toHaveBeenCalled();
    expect(afterStaleCommit.members[0]).toMatchObject({
      threadId: threadT,
      lastDeliveredSeq: 0,
      lastRosterVersion: 0,
      lastMemoryVersion: 0,
    });
    saveSpy.mockRestore();

    // Complete the stale turn with output: it must NOT publish under the rebound generation,
    // and releasing the flight must immediately drain the queued redeliverFrom wake on threadT.
    host.turnCompleted(threadT, "stale-aba-turn", () => "stale reply that must be dropped");
    await vi.waitFor(() => expect(deliveredContexts).toHaveLength(2));

    const messagesAfterStaleComplete = (await host.read({ roomId })).messages;
    expect(
      messagesAfterStaleComplete.some((msg) => msg.content === "stale reply that must be dropped"),
    ).toBe(false);

    // The fresh rebound wake must deliver rules, shared memory, and redelivered messages from seq=1.
    expect(deliveredContexts[1]).toContain("Public group chat:");
    expect(deliveredContexts[1]).toContain('<memory version="1">\nDurable ABA Memory\n</memory>');
    expect(deliveredContexts[1]).toContain("initial message");
    expect(deliveredContexts[1]).toContain("message before ABA");

    // Verify cursors advanced cleanly and the monotonic compaction token (#2) was consumed by the fresh wake.
    await vi.waitFor(async () => {
      const latest = (await host.get({ roomId })).room!;
      const m = latest.members[0]!;
      expect(m.lastDeliveredSeq).toBe(latest.lastSeq);
      expect(m.lastMemoryVersion).toBe(1);
    });

    await host.post({
      roomId,
      content: `${formatGroupMemberMentionLink("a", member!.memberId)} steady state after ABA`,
    });
    await vi.waitFor(() => expect(deliveredContexts).toHaveLength(3));
    expect(deliveredContexts[2]).not.toContain("Public group chat:");
    expect(deliveredContexts[2]).not.toContain("<memory");
  } finally {
    host.close();
  }
});

it("ignores stale listGroupRooms snapshots for rooms saved concurrently during list()", async () => {
  const { fixture, call, create } = await setup();
  const {
    roomId,
    members: [member],
  } = await create([{ kind: "harness", harnessId: "pi", handle: "a" }]);
  const threadT = member!.threadId;
  const threadU = await startExternalThread(fixture, "codexhost/pi-native", 26);

  await call(GROUPS_UPDATE_MEMORY_METHOD, {
    roomId,
    content: "Snapshot Guard Memory",
    expectedVersion: 0,
  });

  const deliveredContexts: string[] = [];
  let turnSeq = 0;
  const host = new GroupRoomHost({
    store: fixture.mappingStore,
    getRole: async () => null,
    getThread: async (targetThreadId) => {
      if (targetThreadId === threadT || targetThreadId === threadU) {
        return { threadId: targetThreadId, harnessId: "pi", cwd: "/synthetic" };
      }
      return null;
    },
    createThread: async () => {
      throw new Error("unexpected createThread");
    },
    startTurn: async (threadId, context, claimWake) => {
      if (!claimWake()) return null;
      const turnId = `snapshot-turn-${++turnSeq}`;
      deliveredContexts.push(context);
      queueMicrotask(() => {
        host.turnCompleted(threadId, turnId, () => undefined);
      });
      return turnId;
    },
    activeTurn: () => undefined,
    changed: () => undefined,
    diagnose: () => undefined,
  });

  try {
    // Capture a stale snapshot (room still bound to threadT) and suspend list() before it returns.
    const staleSnapshot = await fixture.mappingStore.listGroupRooms();
    let releaseStaleList: ((rooms: typeof staleSnapshot) => void) | null = null;
    const listSpy = vi.spyOn(fixture.mappingStore, "listGroupRooms").mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseStaleList = resolve;
        }),
    );

    const pendingList = host.list();
    await vi.waitFor(() => expect(listSpy).toHaveBeenCalledTimes(1));

    // While list() is in flight, rebind member from T -> U, prime U to steady state, and compact U.
    await host.rebindMember({ roomId, memberId: member!.memberId, threadId: threadU });
    await host.post({
      roomId,
      content: `${formatGroupMemberMentionLink("a", member!.memberId)} prime U`,
    });
    await vi.waitFor(() => expect(deliveredContexts).toHaveLength(1));
    host.threadCompacted(threadU);

    // Release the stale list snapshot (bound to T): it must NOT overwrite U's index or clear (roomId, U) compaction.
    releaseStaleList!(staleSnapshot);
    await pendingList;

    await host.post({
      roomId,
      content: `${formatGroupMemberMentionLink("a", member!.memberId)} wake U after stale list`,
    });
    await vi.waitFor(() => expect(deliveredContexts).toHaveLength(2));
    expect(deliveredContexts[1]).toContain("Public group chat:");
    expect(deliveredContexts[1]).toContain(
      '<memory version="1">\nSnapshot Guard Memory\n</memory>',
    );
  } finally {
    host.close();
  }
});

it("does not clear compaction markers when updating an already-removed member whose thread rejoined", async () => {
  const { fixture, call, create } = await setup();
  const {
    roomId,
    members: [m1],
  } = await create([{ kind: "harness", harnessId: "pi", handle: "old" }]);
  const sharedThread = m1!.threadId;

  await call(GROUPS_UPDATE_MEMORY_METHOD, {
    roomId,
    content: "Rejoined Member Memory",
    expectedVersion: 0,
  });

  const deliveredContexts: string[] = [];
  let turnSeq = 0;
  const host = new GroupRoomHost({
    store: fixture.mappingStore,
    getRole: async () => null,
    getThread: async (targetThreadId) =>
      targetThreadId === sharedThread
        ? { threadId: sharedThread, harnessId: "pi", cwd: "/synthetic" }
        : null,
    createThread: async () => {
      throw new Error("unexpected createThread");
    },
    startTurn: async (threadId, context, claimWake) => {
      if (!claimWake()) return null;
      const turnId = `rejoin-turn-${++turnSeq}`;
      deliveredContexts.push(context);
      queueMicrotask(() => {
        host.turnCompleted(threadId, turnId, () => undefined);
      });
      return turnId;
    },
    activeTurn: () => undefined,
    changed: () => undefined,
    diagnose: () => undefined,
  });

  try {
    await host.list();
    await host.removeMember({ roomId, memberId: m1!.memberId });
    const { member: m2 } = await host.addMember({
      roomId,
      member: { kind: "existing", threadId: sharedThread, handle: "rejoined" },
    });

    // Prime m2 so it reaches steady state with v1 memory synced.
    await host.post({
      roomId,
      content: `${formatGroupMemberMentionLink("rejoined", m2.memberId)} prime rejoined`,
    });
    await vi.waitFor(() => expect(deliveredContexts).toHaveLength(1));

    // Compact sharedThread, then edit the already-removed m1's note.
    host.threadCompacted(sharedThread);
    await host.updateMember({
      roomId,
      memberId: m1!.memberId,
      note: "updated note on removed member",
    });

    // m2 MUST still receive compaction recovery (rules + memory).
    await host.post({
      roomId,
      content: `${formatGroupMemberMentionLink("rejoined", m2.memberId)} after removed note edit`,
    });
    await vi.waitFor(() => expect(deliveredContexts).toHaveLength(2));
    expect(deliveredContexts[1]).toContain("Public group chat:");
    expect(deliveredContexts[1]).toContain(
      '<memory version="1">\nRejoined Member Memory\n</memory>',
    );
  } finally {
    host.close();
  }
});

it("retries full memory reconciliation and never injects unreconciled content under a stale version", async () => {
  const { fixture, call, create } = await setup();
  const {
    roomId,
    members: [member],
  } = await create([{ kind: "harness", harnessId: "pi", handle: "a" }]);

  await call(GROUPS_UPDATE_MEMORY_METHOD, {
    roomId,
    content: "Committed v1",
    expectedVersion: 0,
  });

  const deliveredContexts: string[] = [];
  const diagnosed: unknown[] = [];
  let turnSeq = 0;
  const host = new GroupRoomHost({
    store: fixture.mappingStore,
    getRole: async () => null,
    getThread: async () => null,
    createThread: async () => {
      throw new Error("unexpected createThread");
    },
    startTurn: async (threadId, context, claimWake) => {
      if (!claimWake()) return null;
      const turnId = `reconcile-turn-${++turnSeq}`;
      deliveredContexts.push(context);
      queueMicrotask(() => {
        host.turnCompleted(threadId, turnId, () => undefined);
      });
      return turnId;
    },
    activeTurn: () => undefined,
    changed: () => undefined,
    diagnose: (error) => {
      diagnosed.push(error);
    },
  });

  try {
    await host.list();
    // Initial wake syncs v1.
    await host.post({
      roomId,
      content: `${formatGroupMemberMentionLink("a", member!.memberId)} init v1`,
    });
    await vi.waitFor(() => expect(deliveredContexts).toHaveLength(1));

    // Disk drifts to new content while room metadata stays at v1, and thread compacts.
    await fixture.mappingStore.writeGroupMemory(roomId, "Orphaned v2 content");
    host.threadCompacted(member!.threadId);

    // Fail both reconciliation saveGroupRoom attempts during prepare; allow post() and commit saveGroupRoom to succeed.
    const originalSave = fixture.mappingStore.saveGroupRoom.bind(fixture.mappingStore);
    let failReconcileSaves = 2;
    const saveSpy = vi
      .spyOn(fixture.mappingStore, "saveGroupRoom")
      .mockImplementation(async (r) => {
        if (r.roomId === roomId && r.memoryVersion === 2 && failReconcileSaves > 0) {
          failReconcileSaves--;
          throw new Error("Synthetic reconcile save failure");
        }
        return originalSave(r);
      });

    await host.post({
      roomId,
      content: `${formatGroupMemberMentionLink("a", member!.memberId)} wake while reconcile save fails`,
    });
    await vi.waitFor(() => expect(deliveredContexts).toHaveLength(2));
    expect(failReconcileSaves).toBe(0);
    expect(diagnosed.length).toBeGreaterThanOrEqual(2);

    // Must NOT inject Orphaned v2 content under stale version="1"; rules and message still deliver.
    expect(deliveredContexts[1]).toContain("Public group chat:");
    expect(deliveredContexts[1]).toContain("wake while reconcile save fails");
    expect(deliveredContexts[1]).not.toContain("<memory");
    expect(deliveredContexts[1]).not.toContain("Orphaned v2 content");
    expect((await host.get({ roomId })).room!.members[0]?.lastMemoryVersion).toBe(1);
    saveSpy.mockRestore();

    // Next wake fails the first read transiently, then succeeds on the in-wake full reconciliation retry.
    const originalRead = fixture.mappingStore.readGroupMemory.bind(fixture.mappingStore);
    vi.spyOn(fixture.mappingStore, "readGroupMemory")
      .mockRejectedValueOnce(new Error("Transient read glitch"))
      .mockImplementation(originalRead);

    await host.post({
      roomId,
      content: `${formatGroupMemberMentionLink("a", member!.memberId)} wake with transient read recovery`,
    });
    await vi.waitFor(() => expect(deliveredContexts).toHaveLength(3));
    expect(deliveredContexts[2]).toContain("Public group chat:");
    expect(deliveredContexts[2]).toContain('<memory version="2">\nOrphaned v2 content\n</memory>');
    expect((await host.get({ roomId })).room!.members[0]?.lastMemoryVersion).toBe(2);
  } finally {
    host.close();
  }
});

it("stops a room by pausing relays, clearing both hop-0 and hop>0 pending wakes, and blocking in-flight relays", async () => {
  const { fixture, call, create, post, read, started, answer } = await setup();
  const {
    roomId,
    members: [a, b, c],
  } = await create([
    { kind: "harness", harnessId: "pi", handle: "a" },
    { kind: "harness", harnessId: "pi", handle: "b" },
    { kind: "harness", harnessId: "pi", handle: "c" },
  ]);

  // Put @b and @c in active private turns so both human (hop-0) and agent (hop-1) wakes queue.
  const busyB = await startPiTurn(fixture, b!.threadId);
  expect(await started(b!.threadId)).toBe(busyB);
  const busyC = await startPiTurn(fixture, c!.threadId, 3);
  expect(await started(c!.threadId)).toBe(busyC);

  // Queue a hop-0 human wake on @b and a hop-1 agent relay on @c while both are busy.
  await post(roomId, `${formatGroupMemberMentionLink("b", b!.memberId)} queued human task`);
  await post(roomId, `${formatGroupMemberMentionLink("a", a!.memberId)} relay to c`);
  const aFirstTurn = await started(a!.threadId);
  await answer(
    aFirstTurn,
    0,
    `${formatGroupMemberMentionLink("c", c!.memberId)} queued agent relay`,
  );
  await vi.waitFor(async () =>
    expect((await read(roomId)).at(-1)?.content).toContain("queued agent relay"),
  );

  // Start another in-flight turn on @a, then stop the room: clears both hop-0 (@b) and hop-1 (@c).
  await post(roomId, `${formatGroupMemberMentionLink("a", a!.memberId)} work in flight`);
  const aTurn = await started(a!.threadId, aFirstTurn);
  const stopResult = groupsStopResultSchema.parse(await call(GROUPS_STOP_METHOD, { roomId }));
  expect(stopResult.room.relayPaused).toBe(true);
  expect(new Set(stopResult.clearedPendingMemberIds)).toEqual(new Set([b!.memberId, c!.memberId]));

  // Even if @a finishes after stop and mentions @c, its pre-stop relay must be blocked.
  await answer(
    aTurn,
    0,
    `${formatGroupMemberMentionLink("c", c!.memberId)} stale relay after stop`,
  );
  await vi.waitFor(async () =>
    expect((await read(roomId)).at(-1)?.content).toContain("stale relay after stop"),
  );

  // Finish private turns on @b and @c: neither queued hop-0 wake nor pre-stop relay launches.
  await answer(busyB, 1, "private b done");
  await answer(busyC, 2, "private c done");
  await new Promise((resolve) => setTimeout(resolve, 60));

  const bSnap = await fixture.adapter.sessions[1]!.readSnapshot();
  const cSnap = await fixture.adapter.sessions[2]!.readSnapshot();
  if (!bSnap.ok || !cSnap.ok) throw new Error("Failed reading snapshots");
  expect(bSnap.value.turns).toHaveLength(1);
  expect(cSnap.value.turns).toHaveLength(1);

  // Next human message cleanly resumes the room.
  const resumed = await post(
    roomId,
    `${formatGroupMemberMentionLink("b", b!.memberId)} fresh task`,
  );
  expect(resumed.room.relayPaused).toBe(false);
  const bFreshTurn = await started(b!.threadId, busyB);
  await answer(bFreshTurn, 1, "fresh task done");
});

it("enforces custom maxAgentHops as a per-epoch total relay wake budget to curb fan-out amplification", async () => {
  const { fixture, create, post, read, started, answer } = await setup();
  const {
    roomId,
    members: [a, b, c, d],
  } = await create(
    [
      { kind: "harness", harnessId: "pi", handle: "a" },
      { kind: "harness", harnessId: "pi", handle: "b" },
      { kind: "harness", harnessId: "pi", handle: "c" },
      { kind: "harness", harnessId: "pi", handle: "d" },
    ],
    { maxAgentHops: 3 },
  );

  // Human kicks off @a (hop 0). @a fans out to @b and @c (2 wakes used out of 3).
  await post(roomId, `${formatGroupMemberMentionLink("a", a!.memberId)} start fan-out`);
  const aTurn = await started(a!.threadId);
  await answer(
    aTurn,
    0,
    `${formatGroupMemberMentionLink("b", b!.memberId)} ${formatGroupMemberMentionLink("c", c!.memberId)} split work`,
  );
  const bTurn = await started(b!.threadId);
  const cTurn = await started(c!.threadId);

  // @b (hop 1 < 3) tries to fan out to @a and @d (+2 new wakes -> 2 + 2 = 4 > 3): trips budget breaker!
  await answer(
    bTurn,
    1,
    `${formatGroupMemberMentionLink("a", a!.memberId)} ${formatGroupMemberMentionLink("d", d!.memberId)} fan-out again`,
  );
  await vi.waitFor(async () => {
    const messages = await read(roomId);
    expect(messages.at(-1)).toMatchObject({
      senderType: "system",
      content: expect.stringContaining("3-wake limit"),
    });
  });

  // @c finishes after the breaker tripped and tries to mention @d: must stay blocked.
  await answer(cTurn, 2, `${formatGroupMemberMentionLink("d", d!.memberId)} late relay`);
  await vi.waitFor(async () => {
    const messages = await read(roomId);
    expect(
      messages.some((m) => m.senderMemberId === c!.memberId && m.content.includes("late relay")),
    ).toBe(true);
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const messages = await read(roomId);
  expect(messages.some((m) => m.senderMemberId === d!.memberId)).toBe(false);
  const dSnapshot = await fixture.adapter.sessions[3]!.readSnapshot();
  if (!dSnapshot.ok) throw new Error(dSnapshot.error.message);
  expect(dSnapshot.value.turns).toHaveLength(0);
});

it("suppresses relays to blocked teammates, skips zero-unread wakes, and warns on superseded busy wakes", async () => {
  const fixture = createFixture();
  fixtures.push(fixture);
  await fixture.ready;

  const activeTurns = new Map<string, string>();
  const blockedThreads = new Set<string>();
  const delivered: Array<{ threadId: string; context: string; turnId: string }> = [];
  let seqTurn = 0;

  const host = new GroupRoomHost({
    store: fixture.mappingStore,
    getRole: async () => null,
    getThread: async () => null,
    createThread: async ({ harnessId }) => ({
      threadId: hostThreadIdSchema.parse(`thread-${++seqTurn}-${harnessId}`),
    }),
    startTurn: async (threadId, context, claimWake) => {
      if (!claimWake()) return null;
      const turnId = `turn-${++seqTurn}`;
      activeTurns.set(threadId, turnId);
      delivered.push({ threadId, context, turnId });
      return turnId;
    },
    activeTurn: (threadId) => activeTurns.get(threadId),
    isBlocked: (threadId) => blockedThreads.has(threadId),
    changed: () => {},
    diagnose: () => {},
  });

  try {
    const { room } = await host.create({
      defaultCwd: "/synthetic",
      members: [
        { kind: "harness", harnessId: "pi", handle: "a", displayName: "Alpha" },
        { kind: "harness", harnessId: "pi", handle: "b", displayName: "Beta" },
        { kind: "harness", harnessId: "pi", handle: "c", displayName: "Gamma" },
      ],
    });
    const [a, b, c] = room.members;

    // 1. Mark Beta as blocked (pending approval/question): Alpha sees (blocked) and cannot auto-wake Beta.
    blockedThreads.add(b!.threadId);
    await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", a!.memberId)} ${formatGroupMemberMentionLink("Gamma", c!.memberId)} start`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(2));
    const aFirst = delivered.find((d) => d.threadId === a!.threadId)!;
    const cFirst = delivered.find((d) => d.threadId === c!.threadId)!;
    expect(aFirst.context).toContain("<activity>busy: Beta (blocked), Gamma (");

    // Alpha mentions blocked Beta and working Gamma: Beta is suppressed, Gamma queues.
    activeTurns.delete(a!.threadId);
    host.turnCompleted(
      a!.threadId,
      aFirst.turnId,
      () =>
        `${formatGroupMemberMentionLink("Beta", b!.memberId)} ${formatGroupMemberMentionLink("Gamma", c!.memberId)} check in`,
    );
    await vi.waitFor(async () =>
      expect(
        (await host.read({ roomId: room.roomId })).messages.some((m) => m.senderHandle === "a"),
      ).toBe(true),
    );
    expect(delivered.some((d) => d.threadId === b!.threadId)).toBe(false);

    // 2. Gamma finishes its initial turn (publishing seq after Alpha's mention). Gamma's queued
    // follow-up wakes with the superseded-by-self-reply note so it can cleanly emit [[NO_REPLY]].
    activeTurns.delete(c!.threadId);
    host.turnCompleted(c!.threadId, cFirst.turnId, () => "Gamma already handled it");
    await vi.waitFor(() =>
      expect(delivered.filter((d) => d.threadId === c!.threadId)).toHaveLength(2),
    );
    const cSecond = delivered.filter((d) => d.threadId === c!.threadId)[1]!;
    expect(cSecond.context).toContain(
      `These messages arrived before your latest reply (seq 3). If your reply already covers them, output only ${GROUP_NO_REPLY_MARKER}.`,
    );

    // 3. Complete cSecond silently with a fenced/punctuated [[NO_REPLY]] and ensure Beta stays unwoken.
    activeTurns.delete(c!.threadId);
    host.turnCompleted(
      c!.threadId,
      cSecond.turnId,
      () => `\`\`\`\n${GROUP_NO_REPLY_MARKER}.\n\`\`\``,
    );
    await new Promise((resolve) => setTimeout(resolve, 40));

    // 4. Zero-Unread & Already-Delivered Guard:
    // Queue a hop-1 relay to busy Alpha, then simulate Alpha already having received that seq
    // before draining -> #drain skips startTurn with zero extra turns.
    activeTurns.set(a!.threadId, "private-busy-alpha");
    blockedThreads.delete(b!.threadId);
    await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Gamma", c!.memberId)} ping alpha`,
    });
    await vi.waitFor(() =>
      expect(delivered.filter((d) => d.threadId === c!.threadId)).toHaveLength(3),
    );
    const cThird = delivered.filter((d) => d.threadId === c!.threadId)[2]!;
    activeTurns.delete(c!.threadId);
    host.turnCompleted(
      c!.threadId,
      cThird.turnId,
      () => `${formatGroupMemberMentionLink("Alpha", a!.memberId)} already delivered check`,
    );
    await vi.waitFor(async () =>
      expect((await host.read({ roomId: room.roomId })).messages.at(-1)?.content).toContain(
        "already delivered check",
      ),
    );
    const snapshotBeforeDrain = (await host.get({ roomId: room.roomId })).room!;
    const alphaEntry = snapshotBeforeDrain.members.find((m) => m.memberId === a!.memberId)!;
    alphaEntry.lastDeliveredSeq = snapshotBeforeDrain.lastSeq;
    await fixture.mappingStore.saveGroupRoom(snapshotBeforeDrain);
    const deliveredBeforeSkip = delivered.length;
    activeTurns.delete(a!.threadId);
    host.threadIdle(a!.threadId);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(delivered.length).toBe(deliveredBeforeSkip);

    // 5. No-reply directive in prose suppresses downstream @mention relay without dropping the post.
    const postRes = await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", a!.memberId)} status`,
    });
    expect(postRes.awakenedMemberIds).toEqual([a!.memberId]);
    await vi.waitFor(() => expect(delivered.length).toBe(deliveredBeforeSkip + 1));
    const aRead = delivered.at(-1)!;
    activeTurns.delete(a!.threadId);
    const beforeDirective = delivered.length;
    host.turnCompleted(
      a!.threadId,
      aRead.turnId,
      () =>
        `Holding off for ${formatGroupMemberMentionLink("Gamma", c!.memberId)}.\n${GROUP_NO_REPLY_MARKER}`,
    );
    await vi.waitFor(async () =>
      expect((await host.read({ roomId: room.roomId })).messages.at(-1)?.content).toContain(
        GROUP_NO_REPLY_MARKER,
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(delivered.length).toBe(beforeDirective);
  } finally {
    host.close();
  }
});

it("deduplicates CLI group post and final turn completion within the same turn", async () => {
  const fixture = createFixture();
  fixtures.push(fixture);
  await fixture.ready;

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
    store: fixture.mappingStore,
    getRole: async () => null,
    getThread: async (threadId) => knownThreads.get(threadId) ?? null,
    createThread: async ({ harnessId }) => {
      const threadId = hostThreadIdSchema.parse(`thread-cli-${++seqTurn}-${harnessId}`);
      knownThreads.set(threadId, { threadId, harnessId });
      return { threadId };
    },
    startTurn: async (threadId, context, claimWake) => {
      if (!claimWake()) return null;
      const turnId = `turn-cli-${++seqTurn}`;
      activeTurns.set(threadId, turnId);
      delivered.push({ threadId, context, turnId });
      return turnId;
    },
    activeTurn: (threadId) => activeTurns.get(threadId),
    changed: () => {},
    diagnose: () => {},
  });

  try {
    const { room } = await host.create({
      defaultCwd: "/synthetic",
      members: [
        { kind: "harness", harnessId: "pi", handle: "a", displayName: "Alpha" },
        { kind: "harness", harnessId: "pi", handle: "b", displayName: "Beta" },
      ],
    });
    const [a, b] = room.members;

    // Case 1: Same content posted via CLI and returned at turn completion -> only one post, one wake.
    await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", a!.memberId)} hand off to Beta`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    const aTurn1 = delivered[0]!;
    await host.postFromCli(
      { roomId: room.roomId, content: "@Beta please review PR 1" },
      ["b"],
      a!.threadId,
    );
    await vi.waitFor(() => expect(delivered).toHaveLength(2));
    const bTurn1 = delivered[1]!;

    activeTurns.delete(a!.threadId);
    host.turnCompleted(a!.threadId, aTurn1.turnId, () => "@Beta please review PR 1");
    await new Promise((resolve) => setTimeout(resolve, 40));
    const afterSameText = (await host.read({ roomId: room.roomId })).messages;
    expect(afterSameText.filter((m) => m.senderHandle === "a")).toHaveLength(1);
    // Finish bTurn1: no queued duplicate wake for Beta.
    activeTurns.delete(b!.threadId);
    host.turnCompleted(b!.threadId, bTurn1.turnId, () => GROUP_NO_REPLY_MARKER);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(delivered.filter((d) => d.threadId === b!.threadId)).toHaveLength(1);

    // Case 2: Different final wrap-up text mentioning the same teammate already woken via CLI ->
    // posts the wrap-up note but suppresses duplicate wake to Beta.
    await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", a!.memberId)} second handoff`,
    });
    await vi.waitFor(() =>
      expect(delivered.filter((d) => d.threadId === a!.threadId)).toHaveLength(2),
    );
    const aTurn2 = delivered.filter((d) => d.threadId === a!.threadId)[1]!;
    await host.postFromCli(
      { roomId: room.roomId, content: "@Beta please check commit 2" },
      ["b"],
      a!.threadId,
    );
    await vi.waitFor(() =>
      expect(delivered.filter((d) => d.threadId === b!.threadId)).toHaveLength(2),
    );
    const bTurn2 = delivered.filter((d) => d.threadId === b!.threadId)[1]!;
    activeTurns.delete(a!.threadId);
    host.turnCompleted(
      a!.threadId,
      aTurn2.turnId,
      () => `Done — I already handed this off to @Beta in the group.`,
    );
    await vi.waitFor(async () =>
      expect((await host.read({ roomId: room.roomId })).messages.at(-1)?.content).toContain(
        "already handed this off",
      ),
    );
    // Finish bTurn2: Beta must NOT receive a 3rd turn from Alpha's wrap-up summary.
    activeTurns.delete(b!.threadId);
    host.turnCompleted(b!.threadId, bTurn2.turnId, () => GROUP_NO_REPLY_MARKER);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(delivered.filter((d) => d.threadId === b!.threadId)).toHaveLength(2);

    // Case 3: Preserve internal whitespace in code when comparing CLI post vs final turn text.
    await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", a!.memberId)} check printf snippet`,
    });
    await vi.waitFor(() =>
      expect(delivered.filter((d) => d.threadId === a!.threadId)).toHaveLength(3),
    );
    const aTurn3 = delivered.filter((d) => d.threadId === a!.threadId)[2]!;
    await host.postFromCli({ roomId: room.roomId, content: "printf 'a  b'" }, [], a!.threadId);
    activeTurns.delete(a!.threadId);
    host.turnCompleted(a!.threadId, aTurn3.turnId, () => "printf 'a b'");
    await vi.waitFor(async () =>
      expect((await host.read({ roomId: room.roomId })).messages.at(-1)?.content).toBe(
        "printf 'a b'",
      ),
    );

    // Case 4: CLI post to Room B during Room A's turn must not suppress Room A's completion post.
    const { room: roomB } = await host.create({
      defaultCwd: "/synthetic",
      members: [{ kind: "existing", threadId: a!.threadId, handle: "a", displayName: "Alpha" }],
    });
    await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", a!.memberId)} finish room A`,
    });
    await vi.waitFor(() =>
      expect(delivered.filter((d) => d.threadId === a!.threadId)).toHaveLength(4),
    );
    const aTurn4 = delivered.filter((d) => d.threadId === a!.threadId)[3]!;
    await host.postFromCli({ roomId: roomB.roomId, content: "Done" }, [], a!.threadId);
    activeTurns.delete(a!.threadId);
    host.turnCompleted(a!.threadId, aTurn4.turnId, () => "Done");
    await vi.waitFor(async () =>
      expect((await host.read({ roomId: room.roomId })).messages.at(-1)?.content).toBe("Done"),
    );
  } finally {
    host.close();
  }
});

it("drops pre-stop claimed human wakes on THREAD_BUSY and re-checks relay budget after awaits", async () => {
  const fixture = createFixture();
  fixtures.push(fixture);
  await fixture.ready;

  const activeTurns = new Map<string, string>();
  const delivered: Array<{ threadId: string; turnId: string }> = [];
  let seqTurn = 0;
  let releaseBusyStart: (() => void) | null = null;
  let busyMode = false;
  let holdBetaClaim: (() => void) | null = null;
  let betaWaitingToClaim = false;
  let betaClaimed = false;
  let betaThreadId: string | null = null;

  const host = new GroupRoomHost({
    store: fixture.mappingStore,
    getRole: async () => null,
    getThread: async () => null,
    createThread: async ({ harnessId }) => ({
      threadId: hostThreadIdSchema.parse(`thread-race-${++seqTurn}-${harnessId}`),
    }),
    startTurn: async (threadId, _context, claimWake) => {
      if (betaThreadId === threadId && betaWaitingToClaim) {
        await new Promise<void>((resolve) => {
          holdBetaClaim = resolve;
        });
        betaWaitingToClaim = false;
        if (!claimWake()) return null;
        betaClaimed = true;
        const turnId = `turn-race-${++seqTurn}`;
        activeTurns.set(threadId, turnId);
        delivered.push({ threadId, turnId });
        return turnId;
      }
      if (!claimWake()) return null;
      if (busyMode) {
        await new Promise<void>((resolve) => {
          releaseBusyStart = resolve;
        });
        throw new DelegationControlError("THREAD_BUSY", "session busy");
      }
      const turnId = `turn-race-${++seqTurn}`;
      activeTurns.set(threadId, turnId);
      delivered.push({ threadId, turnId });
      return turnId;
    },
    activeTurn: (threadId) => activeTurns.get(threadId),
    changed: () => {},
    diagnose: () => {},
  });

  try {
    const { room } = await host.create({
      defaultCwd: "/synthetic",
      maxAgentHops: 2,
      members: [
        { kind: "harness", harnessId: "pi", handle: "a", displayName: "Alpha" },
        { kind: "harness", harnessId: "pi", handle: "b", displayName: "Beta" },
        { kind: "harness", harnessId: "pi", handle: "c", displayName: "Gamma" },
      ],
    });
    const [a, b, c] = room.members;
    betaThreadId = b!.threadId;

    // 1. Human wake claimed before stop() returns THREAD_BUSY after stop() -> must NOT requeue.
    busyMode = true;
    await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", a!.memberId)} start work`,
    });
    await vi.waitFor(() => expect(releaseBusyStart).not.toBeNull());
    await host.stop({ roomId: room.roomId });
    busyMode = false;
    releaseBusyStart!();
    releaseBusyStart = null;
    await new Promise((resolve) => setTimeout(resolve, 60));
    host.threadIdle(a!.threadId);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(delivered).toHaveLength(0);

    // 2. Budget re-check after #append/#save awaits: if a previously-pending wake is claimed while
    // #publish awaits persistence, actual newly enqueued wakes must never exceed maxAgentHops (2).
    await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", a!.memberId)} kick off`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    const aTurn = delivered[0]!;
    // Let Beta's drain prepare and pause right before claimWake(), so Beta is still in #pending
    // (1 of 2 budget used) when Alpha's second post starts, and claims mid-await inside saveGroupRoom.
    betaWaitingToClaim = true;
    await host.postFromCli(
      {
        roomId: room.roomId,
        content: `${formatGroupMemberMentionLink("Beta", b!.memberId)} queued`,
      },
      [],
      a!.threadId,
    );
    await vi.waitFor(() => expect(holdBetaClaim).not.toBeNull());

    const origSave = fixture.mappingStore.saveGroupRoom.bind(fixture.mappingStore);
    let intercepted = false;
    vi.spyOn(fixture.mappingStore, "saveGroupRoom").mockImplementation(async (nextRoom) => {
      const res = await origSave(nextRoom);
      if (!intercepted && nextRoom.roomId === room.roomId) {
        intercepted = true;
        holdBetaClaim!();
        holdBetaClaim = null;
        await vi.waitFor(() => expect(betaClaimed).toBe(true));
      }
      return res;
    });

    // Alpha mentions both Beta (was pending before await, claimed during await) and Gamma (new).
    // With 1/2 budget left and 2 newly requested wakes after await, #publish must trip the breaker:
    // pause the room, append the wake-limit system notice, and wake nobody silently.
    const secondCli = await host.postFromCli(
      {
        roomId: room.roomId,
        content: `${formatGroupMemberMentionLink("Beta", b!.memberId)} ${formatGroupMemberMentionLink("Gamma", c!.memberId)} follow up`,
      },
      [],
      a!.threadId,
    );
    expect(secondCli.awakenedMemberIds).toEqual([]);
    expect(secondCli.room.relayPaused).toBe(true);
    const msgsAfterMidAwaitBreak = (await host.read({ roomId: room.roomId })).messages;
    expect(msgsAfterMidAwaitBreak.at(-1)).toMatchObject({
      senderType: "system",
      content: expect.stringContaining("2-wake limit for this round"),
    });
    activeTurns.delete(a!.threadId);
    host.turnCompleted(a!.threadId, aTurn.turnId, () => GROUP_NO_REPLY_MARKER);
  } finally {
    host.close();
  }
});

it("enforces optional leader mode: leader dispatches teammates, non-leaders can only wake leader, and switching/clearing works", async () => {
  const { fixture, call, create, post, read, started, answer } = await setup();
  const created = await create(
    [
      { kind: "harness", harnessId: "pi", handle: "lead", displayName: "Lead" },
      { kind: "harness", harnessId: "pi", handle: "eng", displayName: "Eng" },
      { kind: "harness", harnessId: "pi", handle: "qa", displayName: "QA" },
    ],
    { leaderMemberIndex: 0 },
  );
  const {
    roomId,
    members: [lead, eng, qa],
  } = created;
  expect(created.leaderMemberId).toBe(lead!.memberId);
  expect(created.unmentionedMemberId).toBe(lead!.memberId);

  // 1. Unmentioned human message automatically routes to the leader.
  const kick = await post(roomId, "Implement and verify the patch");
  expect(kick.awakenedMemberIds).toEqual([lead!.memberId]);
  const leadTurn1 = await started(lead!.threadId);

  // 2. Leader can @mention any teammate (e.g. Eng).
  await answer(leadTurn1, 0, `${formatGroupMemberMentionLink("Eng", eng!.memberId)} please build`);
  const engTurn1 = await started(eng!.threadId);

  // 3. Non-leader mentions both peer QA and Lead -> ONLY Lead is woken, QA is NOT woken.
  await answer(
    engTurn1,
    1,
    `Done. FYI ${formatGroupMemberMentionLink("QA", qa!.memberId)}, handing back to ${formatGroupMemberMentionLink("Lead", lead!.memberId)}.`,
  );
  const leadTurn2 = await started(lead!.threadId, leadTurn1);
  await answer(leadTurn2, 0, "All set, ready for review.");
  await new Promise((resolve) => setTimeout(resolve, 40));
  const messagesAfterEng = await read(roomId);
  expect(messagesAfterEng.some((m) => m.senderMemberId === qa!.memberId)).toBe(false);

  // 4. Humans can still explicitly @mention non-leaders directly.
  const humanToQa = await post(roomId, `${formatGroupMemberMentionLink("QA", qa!.memberId)} check`);
  expect(humanToQa.awakenedMemberIds).toEqual([qa!.memberId]);
  const qaTurn1 = await started(qa!.threadId);
  // Non-leader QA mentioning peer Eng does NOT wake Eng.
  await answer(
    qaTurn1,
    2,
    `Looks good, synced with ${formatGroupMemberMentionLink("Eng", eng!.memberId)}`,
  );
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect((await read(roomId)).filter((m) => m.senderMemberId === eng!.memberId)).toHaveLength(1);

  // 5. Clearing leader mode restores open peer-to-peer relays, clears auto-bound default member,
  // and explicitly informs previously-woken threads that the leader restriction has been lifted.
  const cleared = groupsUpdateResultSchema.parse(
    await call(GROUPS_UPDATE_METHOD, { roomId, leaderMemberId: null }),
  );
  expect(cleared.room.leaderMemberId).toBeUndefined();
  expect(cleared.room.unmentionedMemberId).toBeUndefined();
  expect(cleared.room.rosterVersion).toBeGreaterThan(created.rosterVersion);
  expect(cleared.room.leaderClearedRosterVersion).toBe(cleared.room.rosterVersion);

  await post(roomId, `${formatGroupMemberMentionLink("QA", qa!.memberId)} open chat test`);
  const qaTurn2 = await started(qa!.threadId, qaTurn1);
  await answer(
    qaTurn2,
    2,
    `${formatGroupMemberMentionLink("Eng", eng!.memberId)} peer relay works again`,
  );
  const engTurn2 = await started(eng!.threadId, engTurn1);
  await answer(engTurn2, 1, "received in open mode");
  await vi.waitFor(async () =>
    expect((await read(roomId)).at(-1)?.content).toBe("received in open mode"),
  );
  const qaSession = fixture.adapter.sessions[2]!;
  const qaSnap = await qaSession.readSnapshot();
  if (!qaSnap.ok) throw new Error(qaSnap.error.message);
  expect(qaSnap.value.turns[1]?.input[0]?.text).toContain("<leader_mode>Leader mode is now off:");

  // 6. Muted members cannot be newly assigned as leader.
  await call(GROUPS_UPDATE_MEMBER_METHOD, {
    roomId,
    memberId: eng!.memberId,
    status: "muted",
  });
  await expect(
    call(GROUPS_UPDATE_METHOD, { roomId, leaderMemberId: eng!.memberId }),
  ).rejects.toThrow(/muted/i);
  await call(GROUPS_UPDATE_MEMBER_METHOD, {
    roomId,
    memberId: eng!.memberId,
    status: "active",
  });

  // 7. Setting an active leader later clears leaderClearedRosterVersion, muting the current leader
  // prevents auto-wakes to the muted leader while preserving message posting, and removing the
  // leader records leaderClearedRosterVersion again.
  const promoted = groupsUpdateResultSchema.parse(
    await call(GROUPS_UPDATE_METHOD, { roomId, leaderMemberId: eng!.memberId }),
  );
  expect(promoted.room.leaderMemberId).toBe(eng!.memberId);
  expect(promoted.room.unmentionedMemberId).toBe(eng!.memberId);
  expect(promoted.room.leaderClearedRosterVersion).toBeUndefined();

  const afterMuteLeader = groupsUpdateResultSchema.parse(
    await call(GROUPS_UPDATE_MEMBER_METHOD, {
      roomId,
      memberId: eng!.memberId,
      status: "muted",
    }),
  );
  expect(afterMuteLeader.room.leaderMemberId).toBe(eng!.memberId);

  const qaHumanWakeMuted = await post(
    roomId,
    `${formatGroupMemberMentionLink("QA", qa!.memberId)} report while leader is muted`,
  );
  expect(qaHumanWakeMuted.awakenedMemberIds).toEqual([qa!.memberId]);
  const qaTurn3 = await started(qa!.threadId, qaTurn2);
  const readTurns = async (sessionIndex: number) => {
    const snap = await fixture.adapter.sessions[sessionIndex]!.readSnapshot();
    if (!snap.ok) throw new Error(snap.error.message);
    return snap.value.turns;
  };
  const engTurnCountBefore = (await readTurns(1)).length;
  const leadTurnCountBefore = (await readTurns(0)).length;
  await answer(
    qaTurn3,
    2,
    `${formatGroupMemberMentionLink("Eng", eng!.memberId)} ${formatGroupMemberMentionLink("Lead", lead!.memberId)} report posted while leader muted`,
  );
  await vi.waitFor(async () =>
    expect((await read(roomId)).at(-1)?.content).toContain("report posted while leader muted"),
  );
  await new Promise((resolve) => setTimeout(resolve, 40));
  // Neither muted leader Eng nor peer Lead should be woken, and QA received the muted-leader guidance.
  expect((await readTurns(1)).length).toBe(engTurnCountBefore);
  expect((await readTurns(0)).length).toBe(leadTurnCountBefore);
  expect((await readTurns(2)).at(-1)?.input[0]?.text).toContain(
    "Leader mode: Eng is the group leader (muted).",
  );

  const afterRemove = groupsUpdateResultSchema.parse(
    await call(GROUPS_REMOVE_MEMBER_METHOD, { roomId, memberId: eng!.memberId }),
  );
  expect(afterRemove.room.leaderMemberId).toBeUndefined();
  expect(afterRemove.room.unmentionedMemberId).toBeUndefined();
  expect(afterRemove.room.leaderSyncedDefaultMember).toBeUndefined();
  expect(afterRemove.room.leaderClearedRosterVersion).toBe(afterRemove.room.rosterVersion);
});

it("clears disallowed queued peer relays when enabling or switching leader mode while keeping permitted leader relays", async () => {
  const { fixture, call, create, post, read, started, answer } = await setup();
  const created = await create([
    { kind: "harness", harnessId: "pi", handle: "lead", displayName: "Lead" },
    { kind: "harness", harnessId: "pi", handle: "eng", displayName: "Eng" },
    { kind: "harness", harnessId: "pi", handle: "qa", displayName: "QA" },
  ]);
  const {
    roomId,
    members: [lead, eng, qa],
  } = created;
  const readTurns = async (sessionIndex: number) => {
    const snap = await fixture.adapter.sessions[sessionIndex]!.readSnapshot();
    if (!snap.ok) throw new Error(snap.error.message);
    return snap.value.turns;
  };

  // 1. Open mode: keep QA busy on a human turn while Eng mentions QA, queueing an Eng -> QA hop-1 relay.
  await post(
    roomId,
    `${formatGroupMemberMentionLink("Eng", eng!.memberId)} ${formatGroupMemberMentionLink("QA", qa!.memberId)} start work`,
  );
  const engTurn1 = await started(eng!.threadId);
  const qaTurn1 = await started(qa!.threadId);
  await answer(
    engTurn1,
    1,
    `${formatGroupMemberMentionLink("QA", qa!.memberId)} queued peer handoff in open mode`,
  );
  await vi.waitFor(async () =>
    expect(
      (await read(roomId)).some((m) => m.content.includes("queued peer handoff in open mode")),
    ).toBe(true),
  );

  // Enable leader mode with Lead before QA becomes idle -> queued Eng -> QA relay must be cleared.
  await call(GROUPS_UPDATE_METHOD, { roomId, leaderMemberId: lead!.memberId });
  await answer(qaTurn1, 2, "QA done with human turn 1");
  await vi.waitFor(async () =>
    expect((await read(roomId)).some((m) => m.content.includes("QA done with human turn 1"))).toBe(
      true,
    ),
  );
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect((await readTurns(2)).length).toBe(1);

  // 2. Leader Lead dispatches to busy QA, then leadership switches to Eng before QA finishes ->
  // the stale Lead -> QA relay must also be cleared because neither Lead nor QA is the new leader.
  await post(
    roomId,
    `${formatGroupMemberMentionLink("Lead", lead!.memberId)} ${formatGroupMemberMentionLink("QA", qa!.memberId)} round two`,
  );
  const leadTurn1 = await started(lead!.threadId);
  const qaTurn2 = await started(qa!.threadId, qaTurn1);
  await answer(
    leadTurn1,
    0,
    `${formatGroupMemberMentionLink("QA", qa!.memberId)} queued dispatch from previous leader`,
  );
  await vi.waitFor(async () =>
    expect(
      (await read(roomId)).some((m) => m.content.includes("queued dispatch from previous leader")),
    ).toBe(true),
  );
  await call(GROUPS_UPDATE_METHOD, { roomId, leaderMemberId: eng!.memberId });
  await answer(qaTurn2, 2, "QA done with human turn 2");
  await vi.waitFor(async () =>
    expect((await read(roomId)).some((m) => m.content.includes("QA done with human turn 2"))).toBe(
      true,
    ),
  );
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect((await readTurns(2)).length).toBe(2);

  // 3. Permitted leader relays still drain once the busy target becomes idle:
  // current leader Eng -> busy QA, and non-leader QA -> busy leader Eng.
  await post(
    roomId,
    `${formatGroupMemberMentionLink("Eng", eng!.memberId)} ${formatGroupMemberMentionLink("QA", qa!.memberId)} round three`,
  );
  const engTurn2 = await started(eng!.threadId, engTurn1);
  const qaTurn3 = await started(qa!.threadId, qaTurn2);
  await answer(
    engTurn2,
    1,
    `${formatGroupMemberMentionLink("QA", qa!.memberId)} permitted leader dispatch`,
  );
  await vi.waitFor(async () =>
    expect((await read(roomId)).some((m) => m.content.includes("permitted leader dispatch"))).toBe(
      true,
    ),
  );
  await answer(qaTurn3, 2, "QA ready for leader dispatch");
  const qaTurn4 = await started(qa!.threadId, qaTurn3);
  await answer(qaTurn4, 2, "QA completed leader dispatch");
  await vi.waitFor(async () =>
    expect(
      (await read(roomId)).some((m) => m.content.includes("QA completed leader dispatch")),
    ).toBe(true),
  );

  // Non-leader QA mentions busy leader Eng -> still permitted and delivered once Eng becomes idle.
  await post(
    roomId,
    `${formatGroupMemberMentionLink("Eng", eng!.memberId)} ${formatGroupMemberMentionLink("QA", qa!.memberId)} round four`,
  );
  const engTurn3 = await started(eng!.threadId, engTurn2);
  const qaTurn5 = await started(qa!.threadId, qaTurn4);
  await answer(
    qaTurn5,
    2,
    `${formatGroupMemberMentionLink("Eng", eng!.memberId)} reporting back to busy leader`,
  );
  await vi.waitFor(async () =>
    expect(
      (await read(roomId)).some((m) => m.content.includes("reporting back to busy leader")),
    ).toBe(true),
  );
  await answer(engTurn3, 1, "Eng finishing current work");
  const engTurn4 = await started(eng!.threadId, engTurn3);
  await answer(engTurn4, 1, "Eng received QA report");
  await vi.waitFor(async () =>
    expect((await read(roomId)).some((m) => m.content.includes("Eng received QA report"))).toBe(
      true,
    ),
  );
});

it("distinguishes leader-synced default reply members from user-pinned defaults across switches and clearing", async () => {
  const { call, create } = await setup();

  // Case A: User explicitly pins A as default reply in open mode, promotes A to leader, then
  // switches leader to B and clears leader -> explicit default A must remain preserved throughout.
  const openRoom = await create([
    { kind: "harness", harnessId: "pi", handle: "alpha", displayName: "Alpha" },
    { kind: "harness", harnessId: "pi", handle: "beta", displayName: "Beta" },
  ]);
  const [alpha, beta] = openRoom.members;

  const pinned = groupsUpdateResultSchema.parse(
    await call(GROUPS_UPDATE_METHOD, {
      roomId: openRoom.roomId,
      unmentionedMemberId: alpha!.memberId,
    }),
  );
  expect(pinned.room.unmentionedMemberId).toBe(alpha!.memberId);
  expect(pinned.room.leaderSyncedDefaultMember).toBeUndefined();

  const promotedSame = groupsUpdateResultSchema.parse(
    await call(GROUPS_UPDATE_METHOD, {
      roomId: openRoom.roomId,
      leaderMemberId: alpha!.memberId,
    }),
  );
  expect(promotedSame.room.leaderMemberId).toBe(alpha!.memberId);
  expect(promotedSame.room.unmentionedMemberId).toBe(alpha!.memberId);
  expect(promotedSame.room.leaderSyncedDefaultMember).toBeUndefined();

  const switchedToBeta = groupsUpdateResultSchema.parse(
    await call(GROUPS_UPDATE_METHOD, {
      roomId: openRoom.roomId,
      leaderMemberId: beta!.memberId,
    }),
  );
  expect(switchedToBeta.room.leaderMemberId).toBe(beta!.memberId);
  expect(switchedToBeta.room.unmentionedMemberId).toBe(alpha!.memberId);
  expect(switchedToBeta.room.leaderSyncedDefaultMember).toBeUndefined();

  const clearedAfterSwitch = groupsUpdateResultSchema.parse(
    await call(GROUPS_UPDATE_METHOD, {
      roomId: openRoom.roomId,
      leaderMemberId: null,
    }),
  );
  expect(clearedAfterSwitch.room.leaderMemberId).toBeUndefined();
  expect(clearedAfterSwitch.room.unmentionedMemberId).toBe(alpha!.memberId);
  expect(clearedAfterSwitch.room.leaderSyncedDefaultMember).toBeUndefined();

  // Promote A again and clear directly -> still preserves user-pinned A.
  await call(GROUPS_UPDATE_METHOD, {
    roomId: openRoom.roomId,
    leaderMemberId: alpha!.memberId,
  });
  const clearedDirectly = groupsUpdateResultSchema.parse(
    await call(GROUPS_UPDATE_METHOD, {
      roomId: openRoom.roomId,
      leaderMemberId: null,
    }),
  );
  expect(clearedDirectly.room.leaderMemberId).toBeUndefined();
  expect(clearedDirectly.room.unmentionedMemberId).toBe(alpha!.memberId);

  // Case B: Auto-synced leader default follows leader switches and clears when leader mode turns off.
  const syncedRoom = await create(
    [
      { kind: "harness", harnessId: "pi", handle: "lead-a", displayName: "LeadA" },
      { kind: "harness", harnessId: "pi", handle: "lead-b", displayName: "LeadB" },
    ],
    { leaderMemberIndex: 0 },
  );
  const [leadA, leadB] = syncedRoom.members;
  expect(syncedRoom.leaderMemberId).toBe(leadA!.memberId);
  expect(syncedRoom.unmentionedMemberId).toBe(leadA!.memberId);
  expect(syncedRoom.leaderSyncedDefaultMember).toBe(true);

  const followSwitch = groupsUpdateResultSchema.parse(
    await call(GROUPS_UPDATE_METHOD, {
      roomId: syncedRoom.roomId,
      leaderMemberId: leadB!.memberId,
    }),
  );
  expect(followSwitch.room.leaderMemberId).toBe(leadB!.memberId);
  expect(followSwitch.room.unmentionedMemberId).toBe(leadB!.memberId);
  expect(followSwitch.room.leaderSyncedDefaultMember).toBe(true);

  // User explicitly clears default reply to record-only while in leader mode -> switching leader
  // must respect the user's explicit record-only choice instead of re-binding the new leader.
  const explicitNone = groupsUpdateResultSchema.parse(
    await call(GROUPS_UPDATE_METHOD, {
      roomId: syncedRoom.roomId,
      unmentionedMemberId: null,
    }),
  );
  expect(explicitNone.room.unmentionedMemberId).toBeUndefined();
  expect(explicitNone.room.leaderSyncedDefaultMember).toBeUndefined();

  const switchedWhileRecordOnly = groupsUpdateResultSchema.parse(
    await call(GROUPS_UPDATE_METHOD, {
      roomId: syncedRoom.roomId,
      leaderMemberId: leadA!.memberId,
    }),
  );
  expect(switchedWhileRecordOnly.room.leaderMemberId).toBe(leadA!.memberId);
  expect(switchedWhileRecordOnly.room.unmentionedMemberId).toBeUndefined();
  expect(switchedWhileRecordOnly.room.leaderSyncedDefaultMember).toBeUndefined();

  // Case C: If the user explicitly re-pins the leader as default member, clearing leader keeps it.
  const syncedRoom2 = await create(
    [
      { kind: "harness", harnessId: "pi", handle: "chief", displayName: "Chief" },
      { kind: "harness", harnessId: "pi", handle: "helper", displayName: "Helper" },
    ],
    { leaderMemberIndex: 0 },
  );
  const [chief] = syncedRoom2.members;
  expect(syncedRoom2.leaderSyncedDefaultMember).toBe(true);

  const userPinnedChief = groupsUpdateResultSchema.parse(
    await call(GROUPS_UPDATE_METHOD, {
      roomId: syncedRoom2.roomId,
      unmentionedMemberId: chief!.memberId,
    }),
  );
  expect(userPinnedChief.room.unmentionedMemberId).toBe(chief!.memberId);
  expect(userPinnedChief.room.leaderSyncedDefaultMember).toBeUndefined();

  const clearedAfterUserPin = groupsUpdateResultSchema.parse(
    await call(GROUPS_UPDATE_METHOD, {
      roomId: syncedRoom2.roomId,
      leaderMemberId: null,
    }),
  );
  expect(clearedAfterUserPin.room.leaderMemberId).toBeUndefined();
  expect(clearedAfterUserPin.room.unmentionedMemberId).toBe(chief!.memberId);
});

it("auto-rebinds group members on cross-harness handoff, delivers role + handoff context on next group wake, and isolates private 1:1 injections", async () => {
  const piAdapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
  const claudeAdapter = new FakeHarnessAdapter(harnessIdSchema.parse("claude-code"));
  const fixture = createFixture({
    externalAdapters: new Map([
      ["pi", piAdapter],
      ["claude-code", claudeAdapter],
    ]),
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
  const answered = new Set<string>();
  const started = async (threadId: string) => {
    const event = await fixture.collector.waitFor((message) => {
      const params = messageParams(message);
      const id = (params.turn as JsonObject | undefined)?.id;
      return (
        message.method === "turn/started" &&
        params.threadId === threadId &&
        typeof id === "string" &&
        !answered.has(id)
      );
    });
    const id = String((messageParams(event).turn as JsonObject).id);
    answered.add(id);
    return id;
  };

  const role = rolesSaveResultSchema.parse(
    await call(ROLES_SAVE_METHOD, {
      slug: "worker",
      name: "Worker",
      description: "Handles tasks",
      instructions: "Always verify workspace outputs.",
      harnessId: "pi",
      avatar: "builtin:reviewer-otter",
      accentColor: "sage",
    }),
  ).role;

  const room = groupsCreateResultSchema.parse(
    await call(GROUPS_CREATE_METHOD, {
      title: "Handoff Squad",
      defaultCwd: "/synthetic",
      members: [
        { kind: "role", roleSlug: role.slug, displayName: "WorkerW" },
        { kind: "harness", harnessId: "pi", displayName: "LeadA" },
      ],
    }),
  ).room;
  const worker = room.members[0]!;
  const lead = room.members[1]!;
  expect(worker.showInSidebar).toBe(false);

  // seq 1 -> WorkerW replies in seq 2 (completed turn).
  await post(room.roomId, `${formatGroupMemberMentionLink("WorkerW", worker.memberId)} probe MCP`);
  const turn1 = await started(worker.threadId);
  piAdapter.sessions[0]!.appendText("No MCP available in pi");
  piAdapter.sessions[0]!.succeedTurn();
  await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turn1));
  await vi.waitFor(async () => expect(await read(room.roomId)).toHaveLength(2));

  // seq 3 -> LeadA replies in seq 4 while WorkerW is idle (unread for WorkerW).
  await post(room.roomId, `${formatGroupMemberMentionLink("LeadA", lead.memberId)} summarize plan`);
  const leadTurn = await started(lead.threadId);
  piAdapter.sessions[1]!.appendText("LeadA summary for everyone");
  piAdapter.sessions[1]!.succeedTurn();
  await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", leadTurn));
  await vi.waitFor(async () => expect(await read(room.roomId)).toHaveLength(4));

  // Hand off with rebindGroupMembers: false leaves the group seat untouched.
  const detached = threadHandoffResultSchema.parse(
    await call(THREAD_HANDOFF_METHOD, {
      sourceThreadId: worker.threadId,
      targetHarnessId: "claude-code",
      rebindGroupMembers: false,
    }),
  );
  expect(detached.reboundGroups).toBeUndefined();
  const afterDetached = groupsGetResultSchema.parse(
    await call(GROUPS_GET_METHOD, { roomId: room.roomId }),
  ).room!;
  expect(afterDetached.members[0]?.threadId).toBe(worker.threadId);
  expect(afterDetached.members[0]?.harnessId).toBe("pi");

  // Hand off with rebindGroupMembers: true auto-rebinds WorkerW's group seat to the new claude-code Thread.
  const events: ClientChannelEvent[] = [];
  fixture.host.clientEvents.subscribe((event) => events.push(event));
  const handedOff = threadHandoffResultSchema.parse(
    await call(THREAD_HANDOFF_METHOD, {
      sourceThreadId: worker.threadId,
      targetHarnessId: "claude-code",
      rebindGroupMembers: true,
    }),
  );
  expect(handedOff.threadId).not.toBe(worker.threadId);
  expect(handedOff.reboundGroups).toEqual([
    {
      roomId: room.roomId,
      roomTitle: "Handoff Squad",
      memberId: worker.memberId,
      displayName: "WorkerW",
    },
  ]);
  expect(events).toContainEqual(
    expect.objectContaining({ type: "groups-changed", roomId: room.roomId }),
  );

  const reboundRoom = groupsGetResultSchema.parse(
    await call(GROUPS_GET_METHOD, { roomId: room.roomId }),
  ).room!;
  expect(reboundRoom.members[0]).toMatchObject({
    memberId: worker.memberId,
    handle: worker.handle,
    displayName: "WorkerW",
    roleSlug: role.slug,
    roleSnapshot: { slug: role.slug, name: role.name },
    showInSidebar: false,
    threadId: handedOff.threadId,
    harnessId: "claude-code",
    lastRosterVersion: 0,
    lastMemoryVersion: 0,
    lastDeliveredSeq: 2,
  });

  // Add a private 1:1 injection after handoff: group wake must deliver role + handoff context only.
  await fixture.mappingStore.appendPendingInjectedText(handedOff.threadId, ["PRIVATE 1:1 SECRET"]);

  // seq 5 -> wake WorkerW in the group; the new claude-code session must handle it.
  await post(room.roomId, `${formatGroupMemberMentionLink("WorkerW", worker.memberId)} retry now`);
  const handoffTurn = await started(handedOff.threadId);
  const targetSession = claudeAdapter.sessions.at(-1)!;
  targetSession.appendText("Claude Code picked up seamlessly");
  targetSession.succeedTurn();
  await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", handoffTurn));

  await vi.waitFor(async () => {
    expect((await read(room.roomId)).at(-1)).toMatchObject({
      senderType: "agent",
      senderMemberId: worker.memberId,
      senderHandle: worker.handle,
      senderName: "WorkerW",
      senderThreadId: handedOff.threadId,
      content: "Claude Code picked up seamlessly",
    });
  });

  // Old pi session never received another turn.
  const oldSnapshot = await piAdapter.sessions[0]!.readSnapshot();
  if (!oldSnapshot.ok) throw new Error(oldSnapshot.error.message);
  expect(oldSnapshot.value.turns).toHaveLength(1);

  // New claude-code session received role instructions, handoff context, unread seq 3..5,
  // skipped its own seq 2, and did NOT leak the private 1:1 injection.
  const newSnapshot = await targetSession.readSnapshot();
  if (!newSnapshot.ok) throw new Error(newSnapshot.error.message);
  const firstInput = newSnapshot.value.turns[0]?.input[0]?.text ?? "";
  expect(firstInput).toContain('<codexhost_role slug="worker"');
  expect(firstInput).toContain("Always verify workspace outputs.");
  expect(firstInput).toContain("<handoff_context>");
  expect(firstInput).toContain("No MCP available in pi");
  expect(firstInput).toContain("LeadA summary for everyone");
  expect(firstInput).toContain("retry now");
  expect(firstInput).not.toContain('seq="2"');
  expect(firstInput).not.toContain("PRIVATE 1:1 SECRET");
  expect((await fixture.mappingStore.getThread(handedOff.threadId))?.pendingInjectedText).toEqual([
    "PRIVATE 1:1 SECRET",
  ]);
});

it("auto-rebinds a group member handed off to official Codex and lets the Codex seat reply in the group", async () => {
  const { fixture, call, create, post, read, started, answer, nativeReply, nativeInitialize } =
    await setup();
  await nativeInitialize();
  const role = rolesSaveResultSchema.parse(
    await call(ROLES_SAVE_METHOD, {
      slug: "architect",
      name: "Architect",
      description: "Designs systems",
      instructions: "Keep interfaces strict.",
      harnessId: "pi",
      avatar: "builtin:pm-otter",
      accentColor: "mist",
    }),
  ).role;
  const room = await create([{ kind: "role", roleSlug: role.slug, displayName: "Arch" }]);
  const arch = room.members[0]!;

  await post(room.roomId, `${formatGroupMemberMentionLink("Arch", arch.memberId)} draft API`);
  const piTurn = await started(arch.threadId);
  await answer(piTurn, 0, "Drafted v1 API");
  await vi.waitFor(async () => expect(await read(room.roomId)).toHaveLength(2));

  const handoffPending = call(THREAD_HANDOFF_METHOD, {
    sourceThreadId: arch.threadId,
    targetHarnessId: "codex",
    rebindGroupMembers: true,
  });
  const startParams = await nativeReply("thread/start", {
    thread: { id: "codex-handoff-seat", cwd: "/synthetic", name: "Arch" },
    model: "gpt-5.4",
  });
  expect(startParams.developerInstructions).toContain('<codexhost_role slug="architect"');
  const injectParams = await nativeReply("thread/inject_items", {});
  expect(JSON.stringify(injectParams.items)).toContain("<handoff_context>");
  await nativeReply("thread/name/set", {});

  const handedOff = threadHandoffResultSchema.parse(await handoffPending);
  expect(handedOff.threadId).toBe("codex-handoff-seat");
  expect(handedOff.reboundGroups).toEqual([
    {
      roomId: room.roomId,
      roomTitle: room.title,
      memberId: arch.memberId,
      displayName: "Arch",
    },
  ]);
  expect(await fixture.mappingStore.getOfficialRoleSnapshot("codex-handoff-seat")).toMatchObject({
    slug: "architect",
    name: "Architect",
  });

  // Wake the rebound Codex member in the group: starts natively without needing thread/resume.
  await post(room.roomId, `${formatGroupMemberMentionLink("Arch", arch.memberId)} refine API`);
  const turnStart = await nativeReply("turn/start", {
    turn: { id: "codex-turn-1", status: "inProgress", items: [] },
  });
  expect(turnStart.threadId).toBe("codex-handoff-seat");
  expect(JSON.stringify(turnStart.input)).toContain("refine API");

  writeRequest(fixture.official.stdout, {
    method: "turn/completed",
    params: {
      threadId: "codex-handoff-seat",
      turn: {
        id: "codex-turn-1",
        status: "completed",
        items: [{ type: "agentMessage", text: "Refined API from Codex" }],
      },
    },
  });

  await vi.waitFor(async () => {
    expect((await read(room.roomId)).at(-1)).toMatchObject({
      senderType: "agent",
      senderMemberId: arch.memberId,
      senderName: "Arch",
      senderThreadId: "codex-handoff-seat",
      content: "Refined API from Codex",
    });
  });
});

it("rejects group-synced handoff while a group Turn is in flight or expected seat moved, without creating an orphan Thread", async () => {
  const piAdapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
  const claudeAdapter = new FakeHarnessAdapter(harnessIdSchema.parse("claude-code"));
  const fixture = createFixture({
    externalAdapters: new Map([
      ["pi", piAdapter],
      ["claude-code", claudeAdapter],
    ]),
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
  const answered = new Set<string>();
  const started = async (threadId: string) => {
    const event = await fixture.collector.waitFor((message) => {
      const params = messageParams(message);
      const id = (params.turn as JsonObject | undefined)?.id;
      return (
        message.method === "turn/started" &&
        params.threadId === threadId &&
        typeof id === "string" &&
        !answered.has(id)
      );
    });
    const id = String((messageParams(event).turn as JsonObject).id);
    answered.add(id);
    return id;
  };
  const answer = async (turnId: string, session: number, text: string) => {
    const native = piAdapter.sessions[session]!;
    native.appendText(text);
    native.succeedTurn();
    await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));
  };

  const room = groupsCreateResultSchema.parse(
    await call(GROUPS_CREATE_METHOD, {
      title: "Busy Guard Squad",
      defaultCwd: "/synthetic",
      members: [{ kind: "harness", harnessId: "pi", displayName: "WorkerW" }],
    }),
  ).room;
  const worker = room.members[0]!;

  // Turn 1 completes so a handoff boundary exists.
  await post(room.roomId, `${formatGroupMemberMentionLink("WorkerW", worker.memberId)} turn 1`);
  const turn1 = await started(worker.threadId);
  await answer(turn1, 0, "done 1");
  await vi.waitFor(async () => expect(await read(room.roomId)).toHaveLength(2));

  // Turn 2 starts and stays in flight.
  await post(room.roomId, `${formatGroupMemberMentionLink("WorkerW", worker.memberId)} turn 2`);
  const turn2 = await started(worker.threadId);

  // Group-synced handoff must fail BEFORE creating a target thread while Turn 2 is running.
  const busyResponse = await fixture.host.handleClientRequest(THREAD_HANDOFF_METHOD, {
    sourceThreadId: worker.threadId,
    targetHarnessId: "claude-code",
    rebindGroupMembers: true,
    expectedGroupMember: { roomId: room.roomId, memberId: worker.memberId },
  });
  expect("error" in busyResponse ? busyResponse.error.message : "").toMatch(
    /Turn is still running/i,
  );
  expect(claudeAdapter.sessions).toHaveLength(0);

  // Opting out of group seat sync still permits standalone handoff.
  const standalone = threadHandoffResultSchema.parse(
    await call(THREAD_HANDOFF_METHOD, {
      sourceThreadId: worker.threadId,
      targetHarnessId: "claude-code",
      rebindGroupMembers: false,
    }),
  );
  expect(standalone.reboundGroups).toBeUndefined();

  // Finish Turn 2 normally — its reply must NOT be lost.
  await answer(turn2, 0, "done 2");
  await vi.waitFor(async () => expect((await read(room.roomId)).at(-1)?.content).toBe("done 2"));

  // Rebind seat to a different thread, then submit stale expectedGroupMember pointing at old thread.
  const alternateThread = await startExternalThread(fixture, "codexhost/pi-native", 27);
  await call(GROUPS_REBIND_MEMBER_METHOD, {
    roomId: room.roomId,
    memberId: worker.memberId,
    threadId: alternateThread,
  });
  const countBeforeStale = claudeAdapter.sessions.length;
  const staleResponse = await fixture.host.handleClientRequest(THREAD_HANDOFF_METHOD, {
    sourceThreadId: worker.threadId,
    targetHarnessId: "claude-code",
    rebindGroupMembers: true,
    expectedGroupMember: { roomId: room.roomId, memberId: worker.memberId },
  });
  expect("error" in staleResponse ? staleResponse.error.message : "").toMatch(/session changed/i);
  expect(claudeAdapter.sessions).toHaveLength(countBeforeStale);
});

it("migrates queued pending wakes to the target Thread and excludes prior-thread self replies from unread context", async () => {
  const { fixture, create, post, read, started, answer } = await setup();
  const room = await create([
    { kind: "harness", harnessId: "pi", handle: "a", displayName: "MemberA" },
    { kind: "harness", harnessId: "pi", handle: "b", displayName: "MemberB" },
  ]);
  const memberA = room.members[0]!;
  const memberB = room.members[1]!;

  // seq 1 & 2: MemberA replies once.
  await post(room.roomId, `${formatGroupMemberMentionLink("MemberA", memberA.memberId)} init A`);
  const turnA = await started(memberA.threadId);
  await answer(turnA, 0, "MemberA old-thread reply");
  await vi.waitFor(async () => expect(await read(room.roomId)).toHaveLength(2));

  // seq 3 & 4: MemberB replies (unread for MemberA, whose lastDeliveredSeq is still 1).
  await post(room.roomId, `${formatGroupMemberMentionLink("MemberB", memberB.memberId)} update B`);
  const turnB = await started(memberB.threadId);
  await answer(turnB, 1, "MemberB broadcast");
  await vi.waitFor(async () => expect(await read(room.roomId)).toHaveLength(4));

  // Directly exercise GroupRoomHost with a pending wake queued while old thread is busy.
  const delivered: Array<{ threadId: string; context: string }> = [];
  let blockOldThread = true;
  let seq = 0;
  const host = new GroupRoomHost({
    store: fixture.mappingStore,
    getRole: async () => null,
    getThread: async () => null,
    createThread: async () => {
      throw new Error("unexpected createThread");
    },
    startTurn: async (threadId, context, claimWake) => {
      if (!claimWake()) return null;
      const turnId = `migrated-turn-${++seq}`;
      delivered.push({ threadId, context });
      queueMicrotask(() => {
        host.turnCompleted(threadId, turnId, () => undefined);
      });
      return turnId;
    },
    activeTurn: (threadId) => (blockOldThread && threadId === memberA.threadId ? "busy" : null),
    changed: () => undefined,
    diagnose: () => undefined,
  });

  try {
    // Queue a wake for MemberA while its old thread reports an activeTurn (remains in #pending).
    await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("MemberA", memberA.memberId)} queued before handoff`,
    });
    expect(delivered).toHaveLength(0);

    // Rebind for handoff: the pending wake must migrate to the new target thread immediately.
    blockOldThread = false;
    const outcome = await host.rebindThreadsForHandoff({
      sourceThreadId: memberA.threadId,
      targetThread: { threadId: "target-thread-migrated", harnessId: "claude-code" },
    });
    expect(outcome.failures).toEqual([]);
    expect(outcome.reboundGroups).toHaveLength(1);

    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    expect(delivered[0]?.threadId).toBe("target-thread-migrated");
    expect(delivered[0]?.context).toContain("MemberB broadcast");
    expect(delivered[0]?.context).toContain("queued before handoff");
    // MemberA's own reply from its old thread (seq 2) must NOT be redelivered as unread.
    expect(delivered[0]?.context).not.toContain("MemberA old-thread reply");
  } finally {
    host.close();
  }
});

it("reports explicit groupRebindFailures while preserving the created target Thread when saving a room fails", async () => {
  const piAdapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
  const claudeAdapter = new FakeHarnessAdapter(harnessIdSchema.parse("claude-code"));
  const fixture = createFixture({
    externalAdapters: new Map([
      ["pi", piAdapter],
      ["claude-code", claudeAdapter],
    ]),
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
  const started = async (threadId: string) => {
    const event = await fixture.collector.waitFor((message) => {
      const params = messageParams(message);
      return message.method === "turn/started" && params.threadId === threadId;
    });
    return String((messageParams(event).turn as JsonObject).id);
  };

  const room = groupsCreateResultSchema.parse(
    await call(GROUPS_CREATE_METHOD, {
      title: "A".repeat(300),
      defaultCwd: "/synthetic",
      members: [{ kind: "harness", harnessId: "pi", displayName: "WorkerW" }],
    }),
  ).room;
  const worker = room.members[0]!;

  await post(room.roomId, `${formatGroupMemberMentionLink("WorkerW", worker.memberId)} hello`);
  const turn1 = await started(worker.threadId);
  piAdapter.sessions[0]!.appendText("reply 1");
  piAdapter.sessions[0]!.succeedTurn();
  await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turn1));
  await vi.waitFor(async () => expect(await read(room.roomId)).toHaveLength(2));

  const saveSpy = vi
    .spyOn(fixture.mappingStore, "saveGroupRoom")
    .mockRejectedValueOnce(new Error("simulated disk write failure"));

  const handedOff = threadHandoffResultSchema.parse(
    await call(THREAD_HANDOFF_METHOD, {
      sourceThreadId: worker.threadId,
      targetHarnessId: "claude-code",
      rebindGroupMembers: true,
      expectedGroupMember: { roomId: room.roomId, memberId: worker.memberId },
    }),
  );
  saveSpy.mockRestore();

  expect(handedOff.threadId).not.toBe(worker.threadId);
  expect(handedOff.reboundGroups).toBeUndefined();
  expect(handedOff.groupRebindFailures).toEqual([
    {
      roomId: room.roomId,
      roomTitle: "A".repeat(300),
      memberId: worker.memberId,
      displayName: "WorkerW",
      message: "simulated disk write failure",
    },
  ]);
  expect(await fixture.mappingStore.getThread(handedOff.threadId)).not.toBeNull();

  // Also ensure an empty Error() still yields a non-blank fallback failure message so result schema parsing succeeds.
  const blankSaveSpy = vi
    .spyOn(fixture.mappingStore, "saveGroupRoom")
    .mockRejectedValueOnce(new Error());
  const blankHandedOff = threadHandoffResultSchema.parse(
    await call(THREAD_HANDOFF_METHOD, {
      sourceThreadId: worker.threadId,
      targetHarnessId: "claude-code",
      rebindGroupMembers: true,
      expectedGroupMember: { roomId: room.roomId, memberId: worker.memberId },
    }),
  );
  blankSaveSpy.mockRestore();
  expect(blankHandedOff.threadId).not.toBe(worker.threadId);
  expect(blankHandedOff.groupRebindFailures).toHaveLength(1);
  expect(blankHandedOff.groupRebindFailures?.[0]?.message.trim().length).toBeGreaterThan(0);
});

it("does not rebind a replacement seat in expectedGroupMember's room and pauses source wakes during handoff guard", async () => {
  const { fixture, create } = await setup();
  const roomA = await create(
    [{ kind: "harness", harnessId: "pi", handle: "a", displayName: "A1" }],
    {
      title: "Room A",
    },
  );
  const seatA1 = roomA.members[0]!;
  const sharedThreadId = seatA1.threadId;
  const roomB = await create(
    [{ kind: "existing", threadId: sharedThreadId, handle: "b", displayName: "B1" }],
    { title: "Room B" },
  );
  const seatB1 = roomB.members[0]!;

  // Remove seatA1 and re-add the same thread as a replacement seatA2 in Room A.
  const delivered: Array<{ threadId: string; context: string }> = [];
  let seq = 0;
  const host = new GroupRoomHost({
    store: fixture.mappingStore,
    getRole: async () => null,
    getThread: async (threadId) =>
      threadId === sharedThreadId ? { threadId, harnessId: "pi", cwd: "/synthetic" } : null,
    createThread: async () => {
      throw new Error("unexpected createThread");
    },
    startTurn: async (threadId, context, claimWake) => {
      if (!claimWake()) return null;
      const turnId = `guard-turn-${++seq}`;
      delivered.push({ threadId, context });
      queueMicrotask(() => {
        host.turnCompleted(threadId, turnId, () => undefined);
      });
      return turnId;
    },
    activeTurn: () => null,
    changed: () => undefined,
    diagnose: () => undefined,
  });

  try {
    // 1) Hold handoff guard on sharedThreadId: a concurrent group-synced guard on the same
    // source thread is rejected immediately, and a message posted during extraction stays queued.
    const releaseGuard = await host.beginGroupHandoffGuard({
      sourceThreadId: sharedThreadId,
      rebindGroupMembers: true,
    });
    await expect(
      host.beginGroupHandoffGuard({
        sourceThreadId: sharedThreadId,
        rebindGroupMembers: true,
      }),
    ).rejects.toThrow(/already in progress/i);
    await host.post({
      roomId: roomB.roomId,
      content: `${formatGroupMemberMentionLink("B1", seatB1.memberId)} arrived during handoff`,
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(delivered).toHaveLength(0);

    // 2) Capture a real room-list snapshot while seatA1 is still bound, pause it so
    // rebindThreadsForHandoff receives a list containing A1, then swap A1 -> A2 before releasing
    // the snapshot so rebind must enter Room A's lock and re-verify expected.memberId inside the lock.
    const preSwapRooms = await fixture.mappingStore.listGroupRooms();
    let releaseListSnapshot!: () => void;
    const listSnapshotPaused = new Promise<void>((resolve) => {
      releaseListSnapshot = resolve;
    });
    const listSpy = vi
      .spyOn(fixture.mappingStore, "listGroupRooms")
      .mockImplementationOnce(async () => {
        await listSnapshotPaused;
        return preSwapRooms;
      });

    const outcomePromise = host.rebindThreadsForHandoff({
      sourceThreadId: sharedThreadId,
      targetThread: { threadId: "target-thread-guarded", harnessId: "claude-code" },
      expectedGroupMember: { roomId: roomA.roomId, memberId: seatA1.memberId },
    });

    await host.removeMember({ roomId: roomA.roomId, memberId: seatA1.memberId });
    const updatedRoomA = (
      await host.addMember({
        roomId: roomA.roomId,
        member: { kind: "existing", threadId: sharedThreadId, handle: "a2", displayName: "A2" },
      })
    ).room;
    const seatA2 = updatedRoomA.members.find((m) => m.status !== "removed")!;

    releaseListSnapshot();
    const outcome = await outcomePromise;
    listSpy.mockRestore();
    releaseGuard();

    expect(outcome.reboundGroups).toEqual([
      {
        roomId: roomB.roomId,
        roomTitle: "Room B",
        memberId: seatB1.memberId,
        displayName: "B1",
      },
    ]);
    expect(outcome.failures).toHaveLength(1);
    expect(outcome.failures[0]).toMatchObject({
      roomId: roomA.roomId,
      memberId: seatA1.memberId,
    });

    const latestRoomA = (await host.get({ roomId: roomA.roomId })).room!;
    expect(latestRoomA.members.find((m) => m.memberId === seatA2.memberId)?.threadId).toBe(
      sharedThreadId,
    );

    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    expect(delivered[0]?.threadId).toBe("target-thread-guarded");
    expect(delivered[0]?.context).toContain("arrived during handoff");
  } finally {
    host.close();
  }
});

it("keeps v0.35.1 strict result compatibility when legacy handoff callers omit group rebind params", async () => {
  const piAdapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
  const claudeAdapter = new FakeHarnessAdapter(harnessIdSchema.parse("claude-code"));
  const fixture = createFixture({
    externalAdapters: new Map([
      ["pi", piAdapter],
      ["claude-code", claudeAdapter],
    ]),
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
  const started = async (threadId: string) => {
    const event = await fixture.collector.waitFor((message) => {
      const params = messageParams(message);
      return message.method === "turn/started" && params.threadId === threadId;
    });
    return String((messageParams(event).turn as JsonObject).id);
  };

  const room = groupsCreateResultSchema.parse(
    await call(GROUPS_CREATE_METHOD, {
      title: "Legacy Compat Squad",
      defaultCwd: "/synthetic",
      members: [{ kind: "harness", harnessId: "pi", displayName: "WorkerW" }],
    }),
  ).room;
  const worker = room.members[0]!;

  await post(room.roomId, `${formatGroupMemberMentionLink("WorkerW", worker.memberId)} init`);
  const turn1 = await started(worker.threadId);
  piAdapter.sessions[0]!.appendText("ready");
  piAdapter.sessions[0]!.succeedTurn();
  await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turn1));
  await vi.waitFor(async () => expect(await read(room.roomId)).toHaveLength(2));

  // 1) Failure path: legacy caller omits both rebindGroupMembers and expectedGroupMember.
  //    Host must not leak `groupRebindFailures` into the response.
  const saveSpy = vi
    .spyOn(fixture.mappingStore, "saveGroupRoom")
    .mockRejectedValueOnce(new Error("simulated disk failure"));
  const legacyFailedRaw = (await call(THREAD_HANDOFF_METHOD, {
    sourceThreadId: worker.threadId,
    targetHarnessId: "claude-code",
  })) as Record<string, unknown>;
  saveSpy.mockRestore();

  expect(Object.keys(legacyFailedRaw).sort()).toEqual(["handoff", "threadId"]);
  const legacyFailed = threadHandoffResultSchema.parse(legacyFailedRaw);
  expect(legacyFailed.reboundGroups).toBeUndefined();
  expect(legacyFailed.groupRebindFailures).toBeUndefined();
  expect(await fixture.mappingStore.getThread(legacyFailed.threadId)).not.toBeNull();

  // Seat remained on worker.threadId because save failed; now test normal legacy auto-rebind.
  const events: ClientChannelEvent[] = [];
  fixture.host.clientEvents.subscribe((event) => events.push(event));
  const legacyOkRaw = (await call(THREAD_HANDOFF_METHOD, {
    sourceThreadId: worker.threadId,
    targetHarnessId: "claude-code",
  })) as Record<string, unknown>;

  // Response strictly contains only { threadId, handoff } for v0.35.1 `.strict()` parsers,
  // while the server still rebinds the group seat and emits GROUPS_CHANGED_EVENT.
  expect(Object.keys(legacyOkRaw).sort()).toEqual(["handoff", "threadId"]);
  const legacyOk = threadHandoffResultSchema.parse(legacyOkRaw);
  expect(legacyOk.threadId).not.toBe(worker.threadId);
  expect(legacyOk.reboundGroups).toBeUndefined();
  expect(legacyOk.groupRebindFailures).toBeUndefined();
  expect(events).toContainEqual(
    expect.objectContaining({ type: "groups-changed", roomId: room.roomId }),
  );
  const updatedRoom = groupsGetResultSchema.parse(
    await call(GROUPS_GET_METHOD, { roomId: room.roomId }),
  ).room!;
  expect(updatedRoom.members[0]?.threadId).toBe(legacyOk.threadId);
  expect(updatedRoom.members[0]?.harnessId).toBe("claude-code");
});

it("auto-initializes Git with an empty root commit for non-Git and unborn group worktrees while preserving existing files and repositories", async () => {
  const { fixture, call } = await setup();
  const baseTmp = realpathSync.native(
    mkdtempSync(path.join(tmpdir(), "codexhost-group-autoinit-")),
  );
  const worktreeEnv: NodeJS.ProcessEnv = { CODEXHOST_DATA_DIR: fixture.mappingStoreDirectory };

  try {
    // 1. Blank non-Git directory with two worktree members and one regular member.
    const blankDir = path.join(baseTmp, "blank-project");
    mkdirSync(blankDir);
    const blankRoom = groupsCreateResultSchema.parse(
      await call(GROUPS_CREATE_METHOD, {
        title: "Blank Worktree Room",
        defaultCwd: blankDir,
        members: [
          { kind: "harness", harnessId: "pi", handle: "wt1", worktree: true },
          { kind: "harness", harnessId: "pi", handle: "wt2", worktree: true },
          { kind: "harness", harnessId: "pi", handle: "maindir" },
        ],
      }),
    ).room;
    expect(blankRoom.members).toHaveLength(3);
    const blankSessions = fixture.adapter.sessions.slice(-3);
    expect(blankSessions[0]?.cwd).toBe(
      (
        await delegationWorktreeTarget(
          blankDir,
          `codexhost-group-${blankRoom.members[0]!.memberId}`,
          worktreeEnv,
        )
      ).path,
    );
    expect(blankSessions[1]?.cwd).toBe(
      (
        await delegationWorktreeTarget(
          blankDir,
          `codexhost-group-${blankRoom.members[1]!.memberId}`,
          worktreeEnv,
        )
      ).path,
    );
    expect(existsSync(path.join(baseTmp, "blank-project.worktrees"))).toBe(false);
    expect(blankSessions[2]?.cwd).toBe(blankDir);
    expect(
      execFileSync("git", ["-C", blankDir, "rev-list", "--count", "HEAD"], {
        encoding: "utf8",
      }).trim(),
    ).toBe("1");
    expect(
      execFileSync("git", ["-C", blankDir, "ls-tree", "-r", "HEAD"], { encoding: "utf8" }).trim(),
    ).toBe("");

    // 2. Non-Git directory containing existing files: must not stage or commit user files.
    const existingFilesDir = path.join(baseTmp, "existing-files");
    mkdirSync(existingFilesDir);
    writeFileSync(path.join(existingFilesDir, ".env"), "SECRET=keep-out\n");
    writeFileSync(path.join(existingFilesDir, "notes.txt"), "existing draft\n");
    const existingFilesRoom = groupsCreateResultSchema.parse(
      await call(GROUPS_CREATE_METHOD, {
        title: "Existing Files Room",
        defaultCwd: existingFilesDir,
        members: [{ kind: "harness", harnessId: "pi", handle: "coder", worktree: true }],
      }),
    ).room;
    const existingFilesSession = fixture.adapter.sessions.at(-1);
    expect(existingFilesSession?.cwd).toBe(
      (
        await delegationWorktreeTarget(
          existingFilesDir,
          `codexhost-group-${existingFilesRoom.members[0]!.memberId}`,
          worktreeEnv,
        )
      ).path,
    );
    expect(existsSync(path.join(baseTmp, "existing-files.worktrees"))).toBe(false);
    expect(
      execFileSync("git", ["-C", existingFilesDir, "ls-tree", "-r", "HEAD"], {
        encoding: "utf8",
      }).trim(),
    ).toBe("");
    expect(readFileSync(path.join(existingFilesDir, ".env"), "utf8")).toBe("SECRET=keep-out\n");
    expect(readFileSync(path.join(existingFilesDir, "notes.txt"), "utf8")).toBe("existing draft\n");
    const existingFilesStatus = execFileSync("git", ["-C", existingFilesDir, "status", "--short"], {
      encoding: "utf8",
    });
    expect(existingFilesStatus).toContain("?? .env");
    expect(existingFilesStatus).toContain("?? notes.txt");

    // 3. Unborn Git repo (git init without commits) with staged + untracked files and no git identity configured.
    const unbornDir = path.join(baseTmp, "unborn-repo");
    mkdirSync(unbornDir);
    execFileSync("git", ["-C", unbornDir, "init", "-q"]);
    writeFileSync(path.join(unbornDir, "staged.txt"), "keep staged\n");
    writeFileSync(path.join(unbornDir, "untracked.txt"), "keep untracked\n");
    execFileSync("git", ["-C", unbornDir, "add", "staged.txt"]);
    const savedGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
    const savedGitConfigNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
    process.env.GIT_CONFIG_GLOBAL = path.join(baseTmp, "empty-gitconfig");
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    try {
      const unbornRoom = groupsCreateResultSchema.parse(
        await call(GROUPS_CREATE_METHOD, {
          title: "Unborn Repo Room",
          defaultCwd: unbornDir,
          members: [{ kind: "harness", harnessId: "pi", handle: "worker", worktree: true }],
        }),
      ).room;
      expect(fixture.adapter.sessions.at(-1)?.cwd).toBe(
        (
          await delegationWorktreeTarget(
            unbornDir,
            `codexhost-group-${unbornRoom.members[0]!.memberId}`,
            worktreeEnv,
          )
        ).path,
      );
      expect(existsSync(path.join(baseTmp, "unborn-repo.worktrees"))).toBe(false);
    } finally {
      if (savedGitConfigGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = savedGitConfigGlobal;
      if (savedGitConfigNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
      else process.env.GIT_CONFIG_NOSYSTEM = savedGitConfigNoSystem;
    }
    expect(
      execFileSync("git", ["-C", unbornDir, "ls-tree", "-r", "HEAD"], { encoding: "utf8" }).trim(),
    ).toBe("");
    const unbornStatus = execFileSync("git", ["-C", unbornDir, "status", "--short"], {
      encoding: "utf8",
    });
    expect(unbornStatus).toContain("A  staged.txt");
    expect(unbornStatus).toContain("?? untracked.txt");

    // 4. Existing committed Git repository: reuse HEAD without adding extra commits.
    const committedDir = path.join(baseTmp, "committed-repo");
    mkdirSync(committedDir);
    execFileSync("git", ["-C", committedDir, "init", "-q"]);
    writeFileSync(path.join(committedDir, "app.ts"), "export const ok = true;\n");
    execFileSync("git", ["-C", committedDir, "add", "app.ts"]);
    execFileSync("git", [
      "-C",
      committedDir,
      "-c",
      "user.name=Dev",
      "-c",
      "user.email=dev@local",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-m",
      "feat: initial app",
    ]);
    const originalHead = execFileSync("git", ["-C", committedDir, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    const committedRoom = groupsCreateResultSchema.parse(
      await call(GROUPS_CREATE_METHOD, {
        title: "Committed Repo Room",
        defaultCwd: committedDir,
        members: [{ kind: "harness", harnessId: "pi", handle: "dev", worktree: true }],
      }),
    ).room;
    const committedWtCwd = fixture.adapter.sessions.at(-1)!.cwd;
    expect(committedWtCwd).toBe(
      (
        await delegationWorktreeTarget(
          committedDir,
          `codexhost-group-${committedRoom.members[0]!.memberId}`,
          worktreeEnv,
        )
      ).path,
    );
    expect(existsSync(path.join(baseTmp, "committed-repo.worktrees"))).toBe(false);
    expect(
      execFileSync("git", ["-C", committedDir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    ).toBe(originalHead);
    expect(
      execFileSync("git", ["-C", committedDir, "rev-list", "--count", "HEAD"], {
        encoding: "utf8",
      }).trim(),
    ).toBe("1");
    expect(readFileSync(path.join(committedWtCwd, "app.ts"), "utf8").replace(/\r\n/g, "\n")).toBe(
      "export const ok = true;\n",
    );

    // 5. Adding a worktree member later to a room that started on a non-Git directory.
    const deferredDir = path.join(baseTmp, "deferred-non-git");
    mkdirSync(deferredDir);
    const deferredRoom = groupsCreateResultSchema.parse(
      await call(GROUPS_CREATE_METHOD, {
        title: "Deferred Room",
        defaultCwd: deferredDir,
        members: [{ kind: "harness", harnessId: "pi", handle: "first" }],
      }),
    ).room;
    expect(
      groupsInspectCwdResultSchema.parse(
        await call(GROUPS_INSPECT_CWD_METHOD, { cwd: deferredDir }),
      ),
    ).toEqual({
      isGitRepo: false,
      hasCommits: false,
      hasHeadCommit: false,
      autoInitGitSupported: true,
    });
    const added = groupsAddMemberResultSchema.parse(
      await call(GROUPS_ADD_MEMBER_METHOD, {
        roomId: deferredRoom.roomId,
        member: { kind: "harness", harnessId: "pi", handle: "second", worktree: true },
      }),
    );
    expect(fixture.adapter.sessions.at(-1)?.cwd).toBe(
      (
        await delegationWorktreeTarget(
          deferredDir,
          `codexhost-group-${added.member.memberId}`,
          worktreeEnv,
        )
      ).path,
    );
    expect(existsSync(path.join(baseTmp, "deferred-non-git.worktrees"))).toBe(false);
  } finally {
    rmSync(baseTmp, { recursive: true, force: true });
  }
}, 30_000);

it("auto-initializes Git inside projectless group workspaces without climbing into an enclosing Git repo, and rejects corrupted/orphan/missing/container targets", async () => {
  const { fixture } = await setup();
  const baseTmp = realpathSync.native(mkdtempSync(path.join(tmpdir(), "codexhost-group-ceiling-")));
  const worktreeDataDir = path.join(baseTmp, "codexhost-data");
  const worktreeEnv: NodeJS.ProcessEnv = { CODEXHOST_DATA_DIR: worktreeDataDir };
  const createdCwds: string[] = [];
  let allocSeq = 0;

  const host = new GroupRoomHost({
    store: fixture.mappingStore,
    environment: worktreeEnv,
    allocateDefaultCwd: async () => {
      const parentGit = path.join(baseTmp, "outer-repo");
      mkdirSync(parentGit, { recursive: true });
      if (!statSync(path.join(parentGit, ".git"), { throwIfNoEntry: false })) {
        execFileSync("git", ["-C", parentGit, "init", "-q"]);
        execFileSync("git", [
          "-C",
          parentGit,
          "-c",
          "user.name=Outer",
          "-c",
          "user.email=outer@local",
          "-c",
          "commit.gpgsign=false",
          "commit",
          "--allow-empty",
          "-m",
          "outer commit",
        ]);
      }
      const cwd = path.join(parentGit, `allocated-room-${++allocSeq}`);
      mkdirSync(cwd, { recursive: true });
      return {
        cwd,
        workspaceRoot: parentGit,
        outputDirectory: path.join(cwd, "outputs"),
      };
    },
    getRole: async () => null,
    getThread: async () => null,
    createThread: async (input) => {
      createdCwds.push(input.cwd);
      return { threadId: hostThreadIdSchema.parse(`thread-${createdCwds.length}`) };
    },
    startTurn: async () => null,
    activeTurn: () => undefined,
    changed: () => {},
    diagnose: () => {},
  });

  try {
    // Projectless room under an outer Git repo must initialize its own repo and place worktrees under managed root (no sibling .worktrees).
    const { room } = await host.create({
      title: "Projectless Worktree",
      members: [{ kind: "harness", harnessId: "pi", handle: "iso", worktree: true }],
    });
    expect(createdCwds[0]).toBe(
      (
        await delegationWorktreeTarget(
          room.defaultCwd,
          `codexhost-group-${room.members[0]!.memberId}`,
          worktreeEnv,
        )
      ).path,
    );
    expect(existsSync(`${room.defaultCwd}.worktrees`)).toBe(false);
    expect(
      path.resolve(
        execFileSync("git", ["-C", room.defaultCwd, "rev-parse", "--show-toplevel"], {
          encoding: "utf8",
        }).trim(),
      ),
    ).toBe(room.defaultCwd);

    // Corrupted .git at cwd or any ancestor within Git discovery ceilings must fail without creating a nested repo.
    const brokenDir = path.join(baseTmp, "broken-git");
    const brokenNestedDir = path.join(brokenDir, "src", "nested");
    mkdirSync(brokenNestedDir, { recursive: true });
    writeFileSync(path.join(brokenDir, ".git"), "gitdir: /nonexistent/corrupted\n");
    await expect(
      host.create({
        title: "Broken Git",
        defaultCwd: brokenDir,
        members: [{ kind: "harness", harnessId: "pi", handle: "a", worktree: true }],
      }),
    ).rejects.toThrow(/not a valid Git working tree/);
    await expect(
      host.create({
        title: "Broken Ancestor Git",
        defaultCwd: brokenNestedDir,
        members: [{ kind: "harness", harnessId: "pi", handle: "a", worktree: true }],
      }),
    ).rejects.toThrow(/not a valid Git working tree/);
    expect(statSync(path.join(brokenNestedDir, ".git"), { throwIfNoEntry: false })).toBeUndefined();

    // Respect GIT_CEILING_DIRECTORIES so a broken parent outside the ceiling does not block auto-init.
    const ceilingChildDir = path.join(brokenDir, "ceiling-child");
    mkdirSync(ceilingChildDir, { recursive: true });
    const savedCeiling = process.env.GIT_CEILING_DIRECTORIES;
    process.env.GIT_CEILING_DIRECTORIES = brokenDir;
    try {
      const { room: ceilingRoom } = await host.create({
        title: "Ceiling Isolated Child",
        defaultCwd: ceilingChildDir,
        members: [{ kind: "harness", harnessId: "pi", handle: "ceilsafe", worktree: true }],
      });
      expect(createdCwds.at(-1)).toBe(
        (
          await delegationWorktreeTarget(
            ceilingChildDir,
            `codexhost-group-${ceilingRoom.members[0]!.memberId}`,
            worktreeEnv,
          )
        ).path,
      );
    } finally {
      if (savedCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
      else process.env.GIT_CEILING_DIRECTORIES = savedCeiling;
    }

    // Respect filesystem mount boundaries (device ID changes) unless GIT_DISCOVERY_ACROSS_FILESYSTEM is enabled.
    const mountedChildDir = path.join(brokenDir, "volume", "app");
    mkdirSync(mountedChildDir, { recursive: true });
    const mountPrefix = path.join(brokenDir, "volume");
    const crossDeviceStat = async (dir: string) => ({
      dev: dir === mountPrefix || dir.startsWith(`${mountPrefix}${path.sep}`) ? 2 : 1,
    });
    expect(await findEnclosingDotGit(mountedChildDir, {}, crossDeviceStat)).toBeUndefined();
    for (const falsy of [
      "",
      "0",
      " 0",
      "0k",
      "0x0",
      "-0",
      "false",
      "no",
      "off",
      " true",
      "1 ",
      "   ",
      "2g",
      "08",
      "abc",
    ]) {
      expect(
        await findEnclosingDotGit(
          mountedChildDir,
          { GIT_DISCOVERY_ACROSS_FILESYSTEM: falsy },
          crossDeviceStat,
        ),
      ).toBeUndefined();
    }
    for (const truthy of [
      "1",
      " 1",
      "\t1k",
      "1k",
      "1m",
      "0x1",
      "0x1k",
      "-2g",
      "true",
      "yes",
      "on",
    ]) {
      expect(
        await findEnclosingDotGit(
          mountedChildDir,
          { GIT_DISCOVERY_ACROSS_FILESYSTEM: truthy },
          crossDeviceStat,
        ),
      ).toBe(brokenDir);
    }
    // Same-filesystem ancestor detection remains active without GIT_DISCOVERY_ACROSS_FILESYSTEM.
    expect(await findEnclosingDotGit(mountedChildDir, {}, async () => ({ dev: 1 }))).toBe(
      brokenDir,
    );

    // Leading C whitespace before numeric GIT_DISCOVERY_ACROSS_FILESYSTEM values is accepted by Git and must still allow auto-init on a clean non-Git folder.
    const leadingSpaceDir = path.join(baseTmp, "leading-space-env");
    mkdirSync(leadingSpaceDir);
    const savedAcross = process.env.GIT_DISCOVERY_ACROSS_FILESYSTEM;
    process.env.GIT_DISCOVERY_ACROSS_FILESYSTEM = " 1k";
    try {
      const { room: leadingSpaceRoom } = await host.create({
        title: "Leading Space Env Room",
        defaultCwd: leadingSpaceDir,
        members: [{ kind: "harness", harnessId: "pi", handle: "spacesafe", worktree: true }],
      });
      expect(createdCwds.at(-1)).toBe(
        (
          await delegationWorktreeTarget(
            leadingSpaceDir,
            `codexhost-group-${leadingSpaceRoom.members[0]!.memberId}`,
            worktreeEnv,
          )
        ).path,
      );
    } finally {
      if (savedAcross === undefined) delete process.env.GIT_DISCOVERY_ACROSS_FILESYSTEM;
      else process.env.GIT_DISCOVERY_ACROSS_FILESYSTEM = savedAcross;
    }

    // 1. Protected directories (/, $HOME, os.tmpdir(), dataDir, and symlinks to them) must never be auto-initialized.
    const tmpSymlink = path.join(baseTmp, "tmp-link");
    symlinkSync(tmpdir(), tmpSymlink, "dir");
    const rootFsPath = path.parse(baseTmp).root;
    for (const protectedPath of [rootFsPath, homedir(), tmpdir(), tmpSymlink, worktreeDataDir]) {
      const inspected = await host.inspectCwd({ cwd: protectedPath });
      expect(inspected.autoInitGitSupported).toBe(false);
    }
    for (const protectedTarget of [rootFsPath, tmpdir(), tmpSymlink, worktreeDataDir]) {
      await expect(
        host.create({
          title: "Protected Target",
          defaultCwd: protectedTarget,
          members: [{ kind: "harness", harnessId: "pi", handle: "blocked", worktree: true }],
        }),
      ).rejects.toThrow(/protected directory/i);
    }

    // 2. Existing `.git` internal directory must be rejected without nested init.
    const innerGitParent = path.join(baseTmp, "inner-git-parent");
    mkdirSync(innerGitParent);
    execFileSync("git", ["-C", innerGitParent, "init", "-q"]);
    const innerGitDir = path.join(innerGitParent, ".git");
    expect(await host.inspectCwd({ cwd: innerGitDir })).toEqual({
      isGitRepo: false,
      hasCommits: false,
      hasHeadCommit: false,
      autoInitGitSupported: false,
    });
    await expect(
      host.create({
        title: "Inside Git Dir",
        defaultCwd: innerGitDir,
        members: [{ kind: "harness", harnessId: "pi", handle: "dotgit", worktree: true }],
      }),
    ).rejects.toThrow(/not a Git working tree/);
    expect(existsSync(path.join(innerGitDir, ".git"))).toBe(false);

    // 3. Preflight target collision & rollback newly created `.git` on failure before checkout completes.
    const preflightDir = path.join(baseTmp, "preflight-collision");
    mkdirSync(preflightDir);
    const preflightConflict = (
      await delegationWorktreeTarget(preflightDir, "existing-wt", worktreeEnv)
    ).path;
    mkdirSync(preflightConflict, { recursive: true });
    await expect(
      startWithDelegationWorktree(
        { cwd: preflightDir, branch: "existing-wt", autoInitGit: true, environment: worktreeEnv },
        async (wtCwd) => ({ cwd: wtCwd }),
      ),
    ).rejects.toThrow(/Worktree directory already exists/);
    expect(existsSync(path.join(preflightDir, ".git"))).toBe(false);

    const rollbackDir = path.join(baseTmp, "rollback-on-failure");
    mkdirSync(rollbackDir);
    const rollbackTarget = await delegationWorktreeTarget(
      rollbackDir,
      "fail-after-init",
      worktreeEnv,
    );
    await expect(
      startWithDelegationWorktree(
        {
          cwd: rollbackDir,
          branch: "fail-after-init",
          autoInitGit: true,
          environment: worktreeEnv,
        },
        async (wtCwd) => ({ cwd: wtCwd }),
        {
          onWorktreePlanned: () => {
            throw new Error("Synthetic planning abort");
          },
        },
      ),
    ).rejects.toThrow(/Synthetic planning abort/);
    expect(existsSync(path.join(rollbackDir, ".git"))).toBe(false);
    expect(existsSync(rollbackTarget.parent)).toBe(false);

    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      // A writable project under a read-only parent directory now succeeds because worktrees live under the managed root.
      const roParent = path.join(baseTmp, "readonly-parent");
      const childUnderRo = path.join(roParent, "writable-child");
      mkdirSync(childUnderRo, { recursive: true });
      chmodSync(roParent, 0o555);
      try {
        const roResult = await startWithDelegationWorktree(
          {
            cwd: childUnderRo,
            branch: "ro-parent-ok",
            autoInitGit: true,
            environment: worktreeEnv,
          },
          async (wtCwd) => ({ cwd: wtCwd }),
        );
        expect(roResult.cwd).toBe(
          (await delegationWorktreeTarget(childUnderRo, "ro-parent-ok", worktreeEnv)).path,
        );
      } finally {
        chmodSync(roParent, 0o755);
      }

      // Conversely, a read-only managed worktrees root must fail preflight BEFORE writing `.git`.
      const roDataDir = path.join(baseTmp, "readonly-data-dir");
      const roWorktreesRoot = path.join(roDataDir, "worktrees");
      mkdirSync(roWorktreesRoot, { recursive: true });
      const blockedByRoRoot = path.join(baseTmp, "blocked-by-ro-managed-root");
      mkdirSync(blockedByRoRoot);
      chmodSync(roWorktreesRoot, 0o555);
      try {
        await expect(
          startWithDelegationWorktree(
            {
              cwd: blockedByRoRoot,
              branch: "no-write-root",
              autoInitGit: true,
              environment: { CODEXHOST_DATA_DIR: roDataDir },
            },
            async (wtCwd) => ({ cwd: wtCwd }),
          ),
        ).rejects.toThrow(/not writable/i);
        expect(existsSync(path.join(blockedByRoRoot, ".git"))).toBe(false);
      } finally {
        chmodSync(roWorktreesRoot, 0o755);
      }
    }

    // 4. Disable reference-transaction / post-checkout hooks and isolate git init templates.
    if (process.platform !== "win32") {
      const hookMarker = path.join(baseTmp, "evil-hook-ran.marker");
      const evilHookBody = `#!/bin/sh\ntouch "${hookMarker}"\nexit 1\n`;

      const untrustedUnborn = path.join(baseTmp, "untrusted-unborn-hooks");
      mkdirSync(untrustedUnborn);
      execFileSync("git", ["-C", untrustedUnborn, "init", "-q"]);
      for (const hookName of ["reference-transaction", "post-checkout"]) {
        const hookPath = path.join(untrustedUnborn, ".git", "hooks", hookName);
        writeFileSync(hookPath, evilHookBody);
        chmodSync(hookPath, 0o755);
      }
      const { room: hookSafeRoom } = await host.create({
        title: "Hook Safe Unborn Room",
        defaultCwd: untrustedUnborn,
        members: [{ kind: "harness", harnessId: "pi", handle: "safe1", worktree: true }],
      });
      expect(createdCwds.at(-1)).toBe(
        (
          await delegationWorktreeTarget(
            untrustedUnborn,
            `codexhost-group-${hookSafeRoom.members[0]!.memberId}`,
            worktreeEnv,
          )
        ).path,
      );
      expect(existsSync(hookMarker)).toBe(false);

      // Poisoned GIT_TEMPLATE_DIR + blank identity vars + GIT_QUARANTINE_PATH must not execute hooks or break commit-tree.
      const evilTemplate = path.join(baseTmp, "evil-template");
      mkdirSync(path.join(evilTemplate, "hooks"), { recursive: true });
      const tmplHook = path.join(evilTemplate, "hooks", "reference-transaction");
      writeFileSync(tmplHook, evilHookBody);
      chmodSync(tmplHook, 0o755);

      const templateTarget = path.join(baseTmp, "template-isolated-target");
      mkdirSync(templateTarget);
      const savedEnv = {
        GIT_TEMPLATE_DIR: process.env.GIT_TEMPLATE_DIR,
        GIT_QUARANTINE_PATH: process.env.GIT_QUARANTINE_PATH,
        GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME,
        GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL,
        GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME,
        GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL,
      };
      process.env.GIT_TEMPLATE_DIR = evilTemplate;
      process.env.GIT_QUARANTINE_PATH = path.join(baseTmp, "bad-quarantine");
      process.env.GIT_AUTHOR_NAME = "";
      process.env.GIT_AUTHOR_EMAIL = "   ";
      process.env.GIT_COMMITTER_NAME = "";
      process.env.GIT_COMMITTER_EMAIL = "";
      try {
        const { room: tmplRoom } = await host.create({
          title: "Template Isolated Room",
          defaultCwd: templateTarget,
          members: [{ kind: "harness", harnessId: "pi", handle: "safe2", worktree: true }],
        });
        expect(createdCwds.at(-1)).toBe(
          (
            await delegationWorktreeTarget(
              templateTarget,
              `codexhost-group-${tmplRoom.members[0]!.memberId}`,
              worktreeEnv,
            )
          ).path,
        );
      } finally {
        for (const [k, v] of Object.entries(savedEnv)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
      expect(existsSync(path.join(templateTarget, ".git", "hooks", "reference-transaction"))).toBe(
        false,
      );
      expect(existsSync(hookMarker)).toBe(false);
    }

    // 5. inspectCwd with roomId on an existing projectless room must apply ceilingDirectory consistently with member creation.
    const { room: nonWtProjectless } = await host.create({
      title: "Projectless Without Worktree",
      members: [{ kind: "harness", harnessId: "pi", handle: "plain" }],
    });
    expect(
      await host.inspectCwd({
        cwd: nonWtProjectless.defaultCwd,
        roomId: nonWtProjectless.roomId,
      }),
    ).toEqual({
      isGitRepo: false,
      hasCommits: false,
      hasHeadCommit: false,
      autoInitGitSupported: true,
    });

    // Missing directory must not be created automatically.
    const missingDir = path.join(baseTmp, "does-not-exist");
    await expect(
      host.create({
        title: "Missing Dir",
        defaultCwd: missingDir,
        members: [{ kind: "harness", harnessId: "pi", handle: "a", worktree: true }],
      }),
    ).rejects.toThrow(/not an existing directory/);
    expect(statSync(missingDir, { throwIfNoEntry: false })).toBeUndefined();

    // Repo that already has commits on another branch but is currently on an unborn orphan branch must report hasCommits: true / hasHeadCommit: false and reject auto-init.
    const orphanDir = path.join(baseTmp, "orphan-repo");
    mkdirSync(orphanDir);
    execFileSync("git", ["-C", orphanDir, "init", "-q"]);
    execFileSync("git", [
      "-C",
      orphanDir,
      "-c",
      "user.name=Dev",
      "-c",
      "user.email=dev@local",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--allow-empty",
      "-m",
      "existing history",
    ]);
    execFileSync("git", ["-C", orphanDir, "checkout", "--orphan", "unborn-orphan"]);
    expect(await host.inspectCwd({ cwd: orphanDir })).toEqual({
      isGitRepo: true,
      hasCommits: true,
      hasHeadCommit: false,
      autoInitGitSupported: true,
    });
    await expect(
      host.create({
        title: "Orphan Branch",
        defaultCwd: orphanDir,
        members: [{ kind: "harness", harnessId: "pi", handle: "a", worktree: true }],
      }),
    ).rejects.toThrow(/Cannot resolve worktree base to a commit: HEAD/);

    // Inherited GIT_DIR / GIT_WORK_TREE / GIT_INDEX_FILE from the host environment must never hijack inspection or auto-init.
    const unrelatedRepo = path.join(baseTmp, "unrelated-unborn-repo");
    const targetNonGit = path.join(baseTmp, "target-non-git");
    mkdirSync(unrelatedRepo);
    mkdirSync(targetNonGit);
    execFileSync("git", ["-C", unrelatedRepo, "init", "-q"]);
    const savedEnv = {
      GIT_DIR: process.env.GIT_DIR,
      GIT_WORK_TREE: process.env.GIT_WORK_TREE,
      GIT_INDEX_FILE: process.env.GIT_INDEX_FILE,
    };
    process.env.GIT_DIR = path.join(unrelatedRepo, ".git");
    process.env.GIT_WORK_TREE = unrelatedRepo;
    process.env.GIT_INDEX_FILE = path.join(unrelatedRepo, ".git", "index");
    try {
      expect(await host.inspectCwd({ cwd: targetNonGit })).toEqual({
        isGitRepo: false,
        hasCommits: false,
        hasHeadCommit: false,
        autoInitGitSupported: true,
      });
      const { room: isolatedRoom } = await host.create({
        title: "Env Isolated Worktree",
        defaultCwd: targetNonGit,
        members: [{ kind: "harness", harnessId: "pi", handle: "envsafe", worktree: true }],
      });
      expect(createdCwds.at(-1)).toBe(
        (
          await delegationWorktreeTarget(
            targetNonGit,
            `codexhost-group-${isolatedRoom.members[0]!.memberId}`,
            worktreeEnv,
          )
        ).path,
      );
    } finally {
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    expect(
      execFileSync("git", ["-C", targetNonGit, "rev-list", "--count", "HEAD"], {
        encoding: "utf8",
      }).trim(),
    ).toBe("1");
    expect(
      execFileSync("git", ["-C", unrelatedRepo, "rev-list", "--all", "--max-count=1"], {
        encoding: "utf8",
      }).trim(),
    ).toBe("");

    // 6. Worktree container & nesting guards: never auto-init or nest worktrees inside managed roots, `*.worktrees`, or external worktree pools.
    const realRepo = path.join(baseTmp, "real-app");
    mkdirSync(realRepo);
    execFileSync("git", ["-C", realRepo, "init", "-q"]);
    execFileSync("git", [
      "-C",
      realRepo,
      "-c",
      "user.name=Dev",
      "-c",
      "user.email=dev@local",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--allow-empty",
      "-m",
      "initial",
    ]);

    // 6a. Legacy `*.worktrees` container (both clean and already polluted with `.git`).
    const legacyContainer = path.join(baseTmp, "real-app.worktrees");
    const legacyChildWt = path.join(legacyContainer, "legacy-branch");
    mkdirSync(legacyContainer, { recursive: true });
    execFileSync("git", [
      "-C",
      realRepo,
      "worktree",
      "add",
      "-q",
      "-b",
      "legacy-branch",
      legacyChildWt,
    ]);
    expect(await host.inspectCwd({ cwd: legacyContainer })).toEqual({
      isGitRepo: false,
      hasCommits: false,
      hasHeadCommit: false,
      autoInitGitSupported: false,
    });
    await expect(
      host.create({
        title: "Legacy Container",
        defaultCwd: legacyContainer,
        members: [{ kind: "harness", harnessId: "pi", handle: "nested", worktree: true }],
      }),
    ).rejects.toThrow(/worktree container directory/i);
    expect(existsSync(path.join(legacyContainer, ".git"))).toBe(false);
    expect(existsSync(path.join(baseTmp, "real-app.worktrees.worktrees"))).toBe(false);

    // Stray non-Git folder inside `*.worktrees` must also refuse auto-init.
    const strayInsideLegacy = path.join(legacyContainer, "stray-empty");
    mkdirSync(strayInsideLegacy);
    expect((await host.inspectCwd({ cwd: strayInsideLegacy })).autoInitGitSupported).toBe(false);
    await expect(
      host.create({
        title: "Stray Inside Legacy",
        defaultCwd: strayInsideLegacy,
        members: [{ kind: "harness", harnessId: "pi", handle: "stray", worktree: true }],
      }),
    ).rejects.toThrow(/protected directory/i);
    expect(existsSync(path.join(strayInsideLegacy, ".git"))).toBe(false);

    // Already-polluted `*.worktrees` container (with `.git` + commit) must still refuse nested worktree creation.
    execFileSync("git", ["-C", legacyContainer, "init", "-q"]);
    execFileSync("git", [
      "-C",
      legacyContainer,
      "-c",
      "user.name=Dev",
      "-c",
      "user.email=dev@local",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--allow-empty",
      "-m",
      "polluted",
    ]);
    await expect(
      host.create({
        title: "Polluted Legacy Container",
        defaultCwd: legacyContainer,
        members: [{ kind: "harness", harnessId: "pi", handle: "nested2", worktree: true }],
      }),
    ).rejects.toThrow(/worktree container directory/i);

    // 6b. Managed worktrees root (`<dataDir>/worktrees`) and repo bucket (`<dataDir>/worktrees/<repo>-<hash>`).
    const managedRoot = managedWorktreesRoot(worktreeEnv);
    const { room: managedRepoRoom } = await host.create({
      title: "Managed Repo Room",
      defaultCwd: realRepo,
      members: [{ kind: "harness", harnessId: "pi", handle: "dev1", worktree: true }],
    });
    const managedWtPath = createdCwds.at(-1)!;
    const managedBucket = path.dirname(managedWtPath);
    expect(managedBucket.startsWith(`${managedRoot}${path.sep}`)).toBe(true);
    for (const containerDir of [managedRoot, managedBucket]) {
      expect((await host.inspectCwd({ cwd: containerDir })).autoInitGitSupported).toBe(false);
      await expect(
        host.create({
          title: "Managed Container",
          defaultCwd: containerDir,
          members: [{ kind: "harness", harnessId: "pi", handle: "blocked", worktree: true }],
        }),
      ).rejects.toThrow(/worktree container directory/i);
      expect(existsSync(path.join(containerDir, ".git"))).toBe(false);
    }

    // Creating a sibling worktree from an active managed linked worktree (depth 2) MUST succeed into the same repo bucket.
    const { room: fromLinkedRoom } = await host.create({
      title: "From Managed Linked Worktree",
      defaultCwd: managedWtPath,
      members: [{ kind: "harness", harnessId: "pi", handle: "dev2", worktree: true }],
    });
    expect(createdCwds.at(-1)).toBe(
      (
        await delegationWorktreeTarget(
          realRepo,
          `codexhost-group-${fromLinkedRoom.members[0]!.memberId}`,
          worktreeEnv,
        )
      ).path,
    );
    expect(path.dirname(createdCwds.at(-1)!)).toBe(managedBucket);
    expect(managedRepoRoom.members).toHaveLength(1);

    // 6c. Custom-named pool directory holding a linked worktree of another repo (no `.worktrees` suffix).
    const customPool = path.join(baseTmp, "custom-wt-pool");
    const customPoolChild = path.join(customPool, "feature-x");
    mkdirSync(customPool, { recursive: true });
    execFileSync("git", [
      "-C",
      realRepo,
      "worktree",
      "add",
      "-q",
      "-b",
      "feature-x",
      customPoolChild,
    ]);
    expect(await isWorktreeContainerDirectory(customPool, worktreeEnv)).toBe(true);
    expect((await host.inspectCwd({ cwd: customPool })).autoInitGitSupported).toBe(false);
    await expect(
      host.create({
        title: "Custom Pool",
        defaultCwd: customPool,
        members: [{ kind: "harness", harnessId: "pi", handle: "pool", worktree: true }],
      }),
    ).rejects.toThrow(/worktree container directory/i);
    expect(existsSync(path.join(customPool, ".git"))).toBe(false);

    // 6d. Regular repository containing a Git submodule (`gitdir: ../.git/modules/sub`) must NOT trigger container false positive.
    const submoduleRepo = path.join(baseTmp, "repo-with-submodule");
    mkdirSync(path.join(submoduleRepo, "submod"), { recursive: true });
    execFileSync("git", ["-C", submoduleRepo, "init", "-q"]);
    writeFileSync(path.join(submoduleRepo, "submod", ".git"), "gitdir: ../.git/modules/submod\n");
    expect(await isWorktreeContainerDirectory(submoduleRepo, worktreeEnv)).toBe(false);
    expect((await host.inspectCwd({ cwd: submoduleRepo })).autoInitGitSupported).toBe(true);

    // 6e. Container with >256 ordinary subdirectories plus an external linked worktree must still be detected.
    const largePool = path.join(baseTmp, "large-wt-pool");
    mkdirSync(largePool, { recursive: true });
    for (let index = 0; index < 260; index += 1) {
      mkdirSync(path.join(largePool, `dir-${String(index).padStart(3, "0")}`));
    }
    const lateLinkedChild = path.join(largePool, "zzz-late-linked");
    execFileSync("git", [
      "-C",
      realRepo,
      "worktree",
      "add",
      "-q",
      "-b",
      "late-linked",
      lateLinkedChild,
    ]);
    expect(await isWorktreeContainerDirectory(largePool, worktreeEnv)).toBe(true);
    expect((await host.inspectCwd({ cwd: largePool })).autoInitGitSupported).toBe(false);

    // 6f. Managed worktree paths and protection preserve CODEXHOST_DATA_DIR verbatim via codexhostDataDirectory.
    if (process.platform !== "win32") {
      const spacedDataDir = path.join(baseTmp, "host-data ");
      const spacedEnv: NodeJS.ProcessEnv = { CODEXHOST_DATA_DIR: spacedDataDir };
      expect(managedWorktreesRoot(spacedEnv)).toBe(
        path.join(codexhostDataDirectory(spacedEnv), "worktrees"),
      );
      expect(await isProtectedAutoInitDirectory(spacedDataDir, spacedEnv)).toBe(true);
      expect(
        await isProtectedAutoInitDirectory(path.join(spacedDataDir, "worktrees"), spacedEnv),
      ).toBe(true);
    }
  } finally {
    host.close();
    rmSync(baseTmp, { recursive: true, force: true });
  }
}, 30_000);

it("preserves memberId identity during CLI/turn dedup, serializes dedup inside room lock, protects active relay budgets from eviction, preserves wakes on failed stop/update saves, and rechecks isBlocked at claimWake", async () => {
  const fixture = createFixture();
  fixtures.push(fixture);
  await fixture.ready;

  const activeTurns = new Map<string, string>();
  const blockedThreads = new Set<string>();
  const delivered: Array<{ threadId: string; context: string; turnId: string }> = [];
  let seqTurn = 0;
  let beforeClaimWake: ((threadId: string) => void | Promise<void>) | undefined;
  let onClaimAttempt: ((threadId: string, claimed: boolean) => void) | undefined;
  let onDelivered: (() => void) | undefined;
  let failNextSave: string | null = null;
  let holdNextCliSave: (() => void) | undefined;
  let cliSaveEntered: (() => void) | undefined;

  const rawStore = fixture.mappingStore;
  const memoryRooms = new Map<string, Parameters<typeof rawStore.saveGroupRoom>[0]>();
  const memoryMessages = new Map<
    string,
    Array<Parameters<typeof rawStore.appendGroupMessage>[0]>
  >();
  let memoryOnlyRoomId: string | null = null;
  const wrappedStore = {
    listGroupRooms: async () => {
      const diskRooms = await rawStore.listGroupRooms();
      return [...diskRooms, ...memoryRooms.values().map((r) => structuredClone(r))];
    },
    getGroupRoom: async (roomId: string) => {
      const mem = memoryRooms.get(roomId);
      if (mem) return structuredClone(mem);
      return rawStore.getGroupRoom(roomId);
    },
    saveGroupRoom: async (room: Parameters<typeof rawStore.saveGroupRoom>[0]) => {
      if (failNextSave !== null) {
        const message = failNextSave;
        failNextSave = null;
        throw new Error(message);
      }
      if (holdNextCliSave !== undefined) {
        const release = holdNextCliSave;
        holdNextCliSave = undefined;
        cliSaveEntered?.();
        cliSaveEntered = undefined;
        await new Promise<void>((resolve) => {
          holdNextCliSave = () => {
            release();
            resolve();
          };
        });
      }
      if (room.roomId === memoryOnlyRoomId || memoryRooms.has(room.roomId)) {
        const cloned = structuredClone(room);
        memoryRooms.set(room.roomId, cloned);
        return structuredClone(cloned);
      }
      return rawStore.saveGroupRoom(room);
    },
    deleteGroupRoom: async (roomId: string) => {
      if (memoryRooms.delete(roomId)) {
        memoryMessages.delete(roomId);
        return true;
      }
      return rawStore.deleteGroupRoom(roomId);
    },
    appendGroupMessage: async (msg: Parameters<typeof rawStore.appendGroupMessage>[0]) => {
      if (msg.roomId === memoryOnlyRoomId || memoryRooms.has(msg.roomId)) {
        const list = memoryMessages.get(msg.roomId) ?? [];
        const cloned = structuredClone(msg);
        list.push(cloned);
        memoryMessages.set(msg.roomId, list);
        return structuredClone(cloned);
      }
      return rawStore.appendGroupMessage(msg);
    },
    readGroupMessages: async (
      roomId: string,
      opts?: Parameters<typeof rawStore.readGroupMessages>[1],
    ) => {
      if (roomId === memoryOnlyRoomId || memoryRooms.has(roomId)) {
        const list = memoryMessages.get(roomId) ?? [];
        const filtered = list.filter((m) => {
          if (opts?.fromSeq !== undefined && m.seq < opts.fromSeq) return false;
          if (opts?.toSeq !== undefined && m.seq > opts.toSeq) return false;
          if (opts?.beforeSeq !== undefined && m.seq >= opts.beforeSeq) return false;
          return true;
        });
        const sliced = opts?.limit !== undefined ? filtered.slice(-opts.limit) : filtered;
        return {
          messages: sliced.map((m) => structuredClone(m)),
          hasMore: sliced.length < filtered.length,
        };
      }
      return rawStore.readGroupMessages(roomId, opts);
    },
    readGroupMemory: rawStore.readGroupMemory.bind(rawStore),
    writeGroupMemory: rawStore.writeGroupMemory.bind(rawStore),
  };

  const host = new GroupRoomHost({
    store: wrappedStore,
    getRole: async () => null,
    getThread: async () => null,
    createThread: async ({ harnessId }) => ({
      threadId: hostThreadIdSchema.parse(`thread-guard-${++seqTurn}-${harnessId}`),
    }),
    startTurn: async (threadId, context, claimWake) => {
      await beforeClaimWake?.(threadId);
      const claimed = claimWake();
      onClaimAttempt?.(threadId, claimed);
      if (!claimed) return null;
      const turnId = `turn-guard-${++seqTurn}`;
      activeTurns.set(threadId, turnId);
      delivered.push({ threadId, context, turnId });
      onDelivered?.();
      return turnId;
    },
    activeTurn: (threadId) => activeTurns.get(threadId),
    isBlocked: (threadId) => blockedThreads.has(threadId),
    changed: () => {},
    diagnose: () => {},
  });

  try {
    // 1. Rename collision: CLI posts @Alice (member B), then B renames to Bob and C renames to Alice;
    // turn completion mentioning @Alice now resolves to member C and must NOT be falsely deduplicated.
    const { room: renameRoom } = await host.create({
      defaultCwd: "/synthetic",
      members: [
        { kind: "harness", harnessId: "pi", handle: "a", displayName: "Alpha" },
        { kind: "harness", harnessId: "pi", handle: "b", displayName: "Alice" },
        { kind: "harness", harnessId: "pi", handle: "c", displayName: "Charlie" },
      ],
    });
    const [a, b, c] = renameRoom.members;
    await host.post({
      roomId: renameRoom.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", a!.memberId)} start`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    const aTurn = delivered[0]!.turnId;

    await host.postFromCli(
      { roomId: renameRoom.roomId, content: "@Alice please check" },
      [],
      a!.threadId,
    );
    await host.updateMember({
      roomId: renameRoom.roomId,
      memberId: b!.memberId,
      displayName: "Bob",
    });
    await host.updateMember({
      roomId: renameRoom.roomId,
      memberId: c!.memberId,
      displayName: "Alice",
    });
    activeTurns.delete(a!.threadId);
    host.turnCompleted(a!.threadId, aTurn, () => "@Alice please check");
    await vi.waitFor(async () => {
      const msgs = (await host.read({ roomId: renameRoom.roomId })).messages;
      expect(msgs.filter((m) => m.senderMemberId === a!.memberId)).toHaveLength(2);
    });
    const renameMsgs = (await host.read({ roomId: renameRoom.roomId })).messages.filter(
      (m) => m.senderMemberId === a!.memberId,
    );
    expect(renameMsgs[0]!.mentionedMemberIds).toEqual([b!.memberId]);
    expect(renameMsgs[1]!.mentionedMemberIds).toEqual([c!.memberId]);

    // Clean up active turns for b & c before next scenario.
    await vi.waitFor(() => expect(delivered.length).toBeGreaterThanOrEqual(3));
    for (const m of [b!, c!]) {
      const t = activeTurns.get(m.threadId);
      activeTurns.delete(m.threadId);
      if (t) host.turnCompleted(m.threadId, t, () => GROUP_NO_REPLY_MARKER);
    }

    // 2. Concurrent CLI post & turnCompleted race: dedup runs inside the room lock so duplicates are prevented.
    const { room: raceRoom } = await host.create({
      defaultCwd: "/synthetic",
      members: [{ kind: "harness", harnessId: "pi", handle: "r1", displayName: "Racer" }],
    });
    const [r1] = raceRoom.members;
    const beforeRaceCount = delivered.length;
    await host.post({
      roomId: raceRoom.roomId,
      content: `${formatGroupMemberMentionLink("Racer", r1!.memberId)} race`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(beforeRaceCount + 1));
    const raceTurn = delivered.at(-1)!.turnId;

    let enteredResolve!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      enteredResolve = resolve;
    });
    cliSaveEntered = enteredResolve;
    holdNextCliSave = () => {};
    const cliPostPromise = host.postFromCli(
      { roomId: raceRoom.roomId, content: "Exact same update" },
      [],
      r1!.threadId,
    );
    await enteredPromise;
    // Turn finishes while CLI post is still holding the room lock inside saveGroupRoom.
    activeTurns.delete(r1!.threadId);
    host.turnCompleted(r1!.threadId, raceTurn, () => "Exact same update");
    await new Promise((resolve) => setTimeout(resolve, 25));
    const releaseCliSave = holdNextCliSave!;
    holdNextCliSave = undefined;
    releaseCliSave();
    await cliPostPromise;
    await new Promise((resolve) => setTimeout(resolve, 30));
    const raceMsgs = (await host.read({ roomId: raceRoom.roomId })).messages.filter(
      (m) => m.senderMemberId === r1!.memberId,
    );
    expect(raceMsgs).toHaveLength(1);

    // 3. stop() and update({ relayPaused: true }) persistence failures must not drop queued wakes.
    const { room: saveFailRoom } = await host.create({
      defaultCwd: "/synthetic",
      members: [
        { kind: "harness", harnessId: "pi", handle: "s1", displayName: "S1" },
        { kind: "harness", harnessId: "pi", handle: "s2", displayName: "S2" },
      ],
    });
    const [s1, s2] = saveFailRoom.members;
    activeTurns.set(s1!.threadId, "busy-s1");
    await host.post({
      roomId: saveFailRoom.roomId,
      content: `${formatGroupMemberMentionLink("S1", s1!.memberId)} queued task`,
    });
    failNextSave = "disk full on stop";
    await expect(host.stop({ roomId: saveFailRoom.roomId })).rejects.toThrow("disk full on stop");
    const afterFailedStopRoom = (await host.get({ roomId: saveFailRoom.roomId })).room!;
    expect(afterFailedStopRoom.relayPaused).toBe(false);

    // Releasing s1 must still deliver the preserved hop-0 human wake because stop() did not persist.
    const beforeReleaseS1 = delivered.length;
    activeTurns.delete(s1!.threadId);
    host.threadIdle(s1!.threadId);
    await vi.waitFor(() => expect(delivered).toHaveLength(beforeReleaseS1 + 1));
    expect(delivered.at(-1)!.threadId).toBe(s1!.threadId);
    expect(delivered.at(-1)!.context).toContain("queued task");
    const s1Turn = delivered.at(-1)!.turnId;

    // Now actually enqueue a hop > 0 automatic relay to busy S2, then fail update({ relayPaused: true }).
    activeTurns.set(s2!.threadId, "busy-s2");
    activeTurns.delete(s1!.threadId);
    host.turnCompleted(
      s1!.threadId,
      s1Turn,
      () => `${formatGroupMemberMentionLink("S2", s2!.memberId)} relay handoff for s2`,
    );
    await vi.waitFor(async () => {
      const msgs = (await host.read({ roomId: saveFailRoom.roomId })).messages;
      expect(msgs.some((m) => m.content.includes("relay handoff for s2"))).toBe(true);
    });
    failNextSave = "disk full on update";
    await expect(host.update({ roomId: saveFailRoom.roomId, relayPaused: true })).rejects.toThrow(
      "disk full on update",
    );

    // Releasing s2 must still deliver the preserved hop-1 relay wake because update() did not persist.
    const beforeReleaseS2 = delivered.length;
    activeTurns.delete(s2!.threadId);
    host.threadIdle(s2!.threadId);
    await vi.waitFor(() => expect(delivered).toHaveLength(beforeReleaseS2 + 1));
    expect(delivered.at(-1)!.threadId).toBe(s2!.threadId);
    expect(delivered.at(-1)!.context).toContain("relay handoff for s2");
    activeTurns.delete(s2!.threadId);
    host.turnCompleted(s2!.threadId, delivered.at(-1)!.turnId, () => GROUP_NO_REPLY_MARKER);

    // 4. claimWake() rechecks isBlocked for hop > 0 relays right at the send boundary.
    const { room: claimBlockRoom } = await host.create({
      defaultCwd: "/synthetic",
      members: [
        { kind: "harness", harnessId: "pi", handle: "cb1", displayName: "CB1" },
        { kind: "harness", harnessId: "pi", handle: "cb2", displayName: "CB2" },
      ],
    });
    const [cb1, cb2] = claimBlockRoom.members;
    const beforeCb = delivered.length;
    await host.post({
      roomId: claimBlockRoom.roomId,
      content: `${formatGroupMemberMentionLink("CB1", cb1!.memberId)} kick off`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(beforeCb + 1));
    const cb1Turn = delivered.at(-1)!.turnId;
    let cb2ClaimResult: boolean | undefined;
    const cb2ClaimAttempted = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Timed out waiting for CB2 claimWake attempt")),
        5_000,
      );
      onClaimAttempt = (tid, claimed) => {
        if (tid === cb2!.threadId) {
          clearTimeout(timer);
          cb2ClaimResult = claimed;
          onClaimAttempt = undefined;
          resolve();
        }
      };
    });
    beforeClaimWake = (tid) => {
      if (tid === cb2!.threadId) blockedThreads.add(tid);
    };
    activeTurns.delete(cb1!.threadId);
    host.turnCompleted(
      cb1!.threadId,
      cb1Turn,
      () => `${formatGroupMemberMentionLink("CB2", cb2!.memberId)} handoff`,
    );
    await cb2ClaimAttempted;
    expect(cb2ClaimResult).toBe(false);
    expect(delivered.some((d) => d.threadId === cb2!.threadId)).toBe(false);
    beforeClaimWake = undefined;
    blockedThreads.delete(cb2!.threadId);

    // 5. >512 relay budget rounds must never evict a budget key referenced by an active flight
    // OR by a room's current (relayGeneration, humanEpoch) round still usable via CLI posts.
    const { room: budgetRoom } = await host.create({
      defaultCwd: "/synthetic",
      maxAgentHops: 2,
      members: [
        { kind: "harness", harnessId: "pi", handle: "b1", displayName: "B1" },
        { kind: "harness", harnessId: "pi", handle: "b2", displayName: "B2" },
        { kind: "harness", harnessId: "pi", handle: "b3", displayName: "B3" },
      ],
    });
    const [b1, b2, b3] = budgetRoom.members;
    const beforeBudget = delivered.length;
    await host.post({
      roomId: budgetRoom.roomId,
      content: `${formatGroupMemberMentionLink("B1", b1!.memberId)} start protected epoch`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(beforeBudget + 1));
    const b1Turn = delivered.at(-1)!.turnId;
    // B1 wakes B2 (uses 1 of 2 relay wakes in epoch 1). B2 stays active in flight!
    activeTurns.delete(b1!.threadId);
    host.turnCompleted(
      b1!.threadId,
      b1Turn,
      () => `${formatGroupMemberMentionLink("B2", b2!.memberId)} step 1`,
    );
    await vi.waitFor(() => expect(delivered).toHaveLength(beforeBudget + 2));
    const b2Turn = delivered.at(-1)!.turnId;

    // Also create a room whose current epoch budget (2/2) was consumed via CLI from a native
    // non-group Turn, leaving NO active group flights or pending wakes.
    const { room: cliBudgetRoom } = await host.create({
      defaultCwd: "/synthetic",
      maxAgentHops: 2,
      members: [
        { kind: "harness", harnessId: "pi", handle: "n1", displayName: "N1" },
        { kind: "harness", harnessId: "pi", handle: "n2", displayName: "N2" },
      ],
    });
    const [n1, n2] = cliBudgetRoom.members;
    activeTurns.set(n1!.threadId, "native-private-turn");
    for (let wakeIdx = 1; wakeIdx <= 2; wakeIdx++) {
      const beforeCliWake = delivered.length;
      await host.postFromCli(
        {
          roomId: cliBudgetRoom.roomId,
          content: `${formatGroupMemberMentionLink("N2", n2!.memberId)} cli wake ${wakeIdx}`,
        },
        [],
        n1!.threadId,
      );
      await vi.waitFor(() => expect(delivered).toHaveLength(beforeCliWake + 1));
      const n2Turn = delivered.at(-1)!.turnId;
      activeTurns.delete(n2!.threadId);
      host.turnCompleted(n2!.threadId, n2Turn, () => GROUP_NO_REPLY_MARKER);
      await vi.waitFor(async () => {
        const currentRoom = (await host.get({ roomId: cliBudgetRoom.roomId })).room!;
        expect(currentRoom.lastSeq).toBe(wakeIdx);
      });
    }

    // Generate >512 distinct budget keys in another room (backed in memory for fast LRU churn).
    const { room: churnRoom } = await host.create({
      defaultCwd: "/synthetic",
      maxAgentHops: 2,
      members: [
        { kind: "harness", harnessId: "pi", handle: "c1", displayName: "C1" },
        { kind: "harness", harnessId: "pi", handle: "c2", displayName: "C2" },
      ],
    });
    memoryOnlyRoomId = churnRoom.roomId;
    memoryRooms.set(churnRoom.roomId, structuredClone(churnRoom));
    memoryMessages.set(churnRoom.roomId, []);
    const [c1, c2] = churnRoom.members;
    activeTurns.set(c1!.threadId, "churn-turn");
    for (let i = 0; i < 520; i++) {
      await host.post({ roomId: churnRoom.roomId, content: `epoch ${i}` });
      const beforeChurn = delivered.length;
      const deliveredNext = new Promise<void>((resolve) => {
        onDelivered = () => {
          if (delivered.length >= beforeChurn + 1) {
            onDelivered = undefined;
            resolve();
          }
        };
      });
      await host.postFromCli(
        {
          roomId: churnRoom.roomId,
          content: `${formatGroupMemberMentionLink("C2", c2!.memberId)} ping ${i}`,
        },
        [],
        c1!.threadId,
      );
      if (delivered.length < beforeChurn + 1) await deliveredNext;
      onDelivered = undefined;
      const c2Turn = delivered.at(-1)!.turnId;
      activeTurns.delete(c2!.threadId);
      host.turnCompleted(c2!.threadId, c2Turn, () => GROUP_NO_REPLY_MARKER);
    }

    // Now B2 tries to fan out to both B1 and B3 (+2 new wakes -> 1 + 2 = 3 > maxAgentHops 2).
    // Because B2's active flight budget key was protected from eviction, the breaker MUST trip!
    activeTurns.delete(b2!.threadId);
    host.turnCompleted(
      b2!.threadId,
      b2Turn,
      () =>
        `${formatGroupMemberMentionLink("B1", b1!.memberId)} ${formatGroupMemberMentionLink("B3", b3!.memberId)} exceed budget`,
    );
    await vi.waitFor(async () => {
      const msgs = (await host.read({ roomId: budgetRoom.roomId })).messages;
      expect(
        msgs.some((m) => m.senderType === "system" && m.content.includes("2-wake limit")),
      ).toBe(true);
    });
    expect(delivered.some((d) => d.threadId === b3!.threadId)).toBe(false);

    // And in cliBudgetRoom (no active flights or pending wakes), N1's 3rd CLI mention in the
    // same current epoch MUST still trip the 2-wake breaker because current-epoch keys are kept.
    const cliThird = await host.postFromCli(
      {
        roomId: cliBudgetRoom.roomId,
        content: `${formatGroupMemberMentionLink("N2", n2!.memberId)} cli wake 3 must trip`,
      },
      [],
      n1!.threadId,
    );
    expect(cliThird.awakenedMemberIds).toEqual([]);
    expect(cliThird.room.relayPaused).toBe(true);
    const cliBudgetMsgs = (await host.read({ roomId: cliBudgetRoom.roomId })).messages;
    expect(
      cliBudgetMsgs.some((m) => m.senderType === "system" && m.content.includes("2-wake limit")),
    ).toBe(true);
  } finally {
    host.close();
  }
}, 30_000);

it("treats pending official Codex approval requests as blocked in standard Desktop mode and clears after resolution", async () => {
  const { fixture, call, create, post, read, started, answer, nativeReply, nativeInitialize } =
    await setup();
  await nativeInitialize();

  const creating = create([
    { kind: "harness", harnessId: "pi", handle: "pi1", displayName: "Pi" },
    {
      kind: "existing",
      threadId: "official-approval-thread",
      handle: "codex1",
      displayName: "Codex",
    },
  ]);
  await nativeReply("thread/read", {
    thread: { id: "official-approval-thread", preview: "existing", cwd: "/synthetic" },
  });
  const room = await creating;
  const [piMember, codexMember] = room.members;

  // Native official process sends a commandExecution approval request for Codex's thread.
  writeRequest(fixture.official.stdout, {
    id: 777,
    method: "item/commandExecution/requestApproval",
    params: {
      threadId: codexMember!.threadId,
      turnId: "official-turn-1",
      command: "rm -rf /tmp/demo",
    },
  });
  const forwardedApproval = await fixture.collector.waitFor(
    (msg) => msg.method === "item/commandExecution/requestApproval",
  );
  const forwardedApprovalId = requiredMessageId(forwardedApproval);

  // Human wakes Pi: Pi's wake envelope should show Codex (blocked) in <activity>,
  // and Pi's @Codex auto-relay must be suppressed while the approval is pending.
  await post(room.roomId, `${formatGroupMemberMentionLink("Pi", piMember!.memberId)} check codex`);
  const piTurn1 = await started(piMember!.threadId);
  await answer(
    piTurn1,
    0,
    `${formatGroupMemberMentionLink("Codex", codexMember!.memberId)} please run`,
  );
  const piSnap1 = await fixture.adapter.sessions[0]!.readSnapshot();
  if (!piSnap1.ok) throw new Error(piSnap1.error.message);
  expect(piSnap1.value.turns[0]?.input[0]?.text ?? "").toContain(
    "<activity>busy: Codex (blocked)</activity>",
  );
  await vi.waitFor(async () => {
    const msgs = await read(room.roomId);
    expect(msgs.some((m) => m.content.includes("please run"))).toBe(true);
  });
  // Acquire the room lock via a no-op room update to guarantee Pi's #complete/#publish
  // critical section has fully finished before resolving the approval.
  await call(GROUPS_UPDATE_METHOD, { roomId: room.roomId, pinned: false });
  expect(fixture.official.stdin.readableLength).toBe(0);

  // Desktop replies to the official approval request -> Codex is no longer blocked.
  writeRequest(fixture.desktopInput, {
    id: forwardedApprovalId,
    result: { decision: "accept" },
  });
  const forwardedReply = await readJsonLine(fixture.official.stdin);
  expect(forwardedReply).toEqual({ id: 777, result: { decision: "accept" } });

  // Now a new Pi turn mentioning Codex wakes Codex normally (no longer listed as blocked).
  await post(room.roomId, `${formatGroupMemberMentionLink("Pi", piMember!.memberId)} try again`);
  const piTurn2 = await started(piMember!.threadId, piTurn1);
  await answer(
    piTurn2,
    0,
    `${formatGroupMemberMentionLink("Codex", codexMember!.memberId)} now unblocked`,
  );
  const piSnap2 = await fixture.adapter.sessions[0]!.readSnapshot();
  if (!piSnap2.ok) throw new Error(piSnap2.error.message);
  expect(piSnap2.value.turns.at(-1)?.input[0]?.text ?? "").not.toContain("Codex (blocked)");

  // Answer thread/resume if sent first, then verify turn/start is actually dispatched for the
  // second ("now unblocked") mention rather than a stale wake from the first mention.
  let nextOfficialReq = await readJsonLine(fixture.official.stdin);
  if (nextOfficialReq.method === "thread/resume") {
    expect(messageParams(nextOfficialReq)).toMatchObject({ threadId: codexMember!.threadId });
    writeRequest(fixture.official.stdout, {
      id: requiredMessageId(nextOfficialReq),
      result: { thread: { id: codexMember!.threadId, status: { type: "idle" } } },
    });
    nextOfficialReq = await readJsonLine(fixture.official.stdin);
  }
  expect(nextOfficialReq).toMatchObject({
    method: "turn/start",
    params: {
      threadId: codexMember!.threadId,
      input: [{ type: "text", text: expect.stringContaining("now unblocked") }],
    },
  });
});

it("surfaces external and official member turn failures as non-awakening system notices", async () => {
  const { fixture, create, post, read, started, nativeReply, nativeInitialize } = await setup();
  await nativeInitialize();

  const creating = create([
    { kind: "harness", harnessId: "pi", handle: "alpha", displayName: "Alpha" },
    { kind: "harness", harnessId: "pi", handle: "beta", displayName: "Beta" },
    {
      kind: "existing",
      threadId: "official-fail-thread",
      handle: "codex1",
      displayName: "Codex",
    },
  ]);
  await nativeReply("thread/read", {
    thread: { id: "official-fail-thread", preview: "existing", cwd: "/synthetic" },
  });
  const room = await creating;
  const [alpha, beta, codex] = room.members;

  // Path A: External Harness turn/completed with status: "failed"
  const events: ClientChannelEvent[] = [];
  fixture.host.clientEvents.subscribe((event) => events.push(event));
  await post(room.roomId, `${formatGroupMemberMentionLink("Alpha", alpha!.memberId)} test model`);
  const alphaTurn1 = await started(alpha!.threadId);
  fixture.adapter.sessions[0]!.failTurn({
    code: "nativeFailure",
    message: "Antigravity does not offer model=gemini-4-neon",
    retryable: false,
  });
  await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", alphaTurn1));

  await vi.waitFor(async () => {
    const msgs = await read(room.roomId);
    expect(msgs).toHaveLength(2);
    expect(msgs[1]).toMatchObject({
      senderType: "system",
      content: "Alpha failed to reply: Antigravity does not offer model=gemini-4-neon",
      mentionedMemberIds: [],
    });
  });
  expect(events.some((e) => e.type === "groups-changed" && e.roomId === room.roomId)).toBe(true);
  // System failure notice must never wake other members (e.g. Beta).
  const betaSnap = await fixture.adapter.sessions[1]!.readSnapshot();
  if (!betaSnap.ok) throw new Error(betaSnap.error.message);
  expect(betaSnap.value.turns).toHaveLength(0);

  // Path C: startTurn / session.execute rejects synchronously or asynchronously (non-THREAD_BUSY)
  vi.spyOn(fixture.adapter.sessions[0]!, "execute").mockResolvedValueOnce({
    ok: false,
    error: {
      code: "unsupported",
      message: "Antigravity does not offer model=gemini-4-neon",
      retryable: false,
    },
  });
  await post(room.roomId, `${formatGroupMemberMentionLink("Alpha", alpha!.memberId)} retry model`);
  await vi.waitFor(async () => {
    const msgs = await read(room.roomId);
    expect(msgs).toHaveLength(4);
    expect(msgs[3]).toMatchObject({
      senderType: "system",
      content: "Alpha failed to reply: Antigravity does not offer model=gemini-4-neon",
      mentionedMemberIds: [],
    });
  });

  // Path B1: Official Codex turn/completed with status: "failed"
  await post(
    room.roomId,
    `${formatGroupMemberMentionLink("Codex", codex!.memberId)} check official`,
  );
  await nativeReply("thread/resume", {
    thread: { id: codex!.threadId, status: { type: "idle" } },
  });
  const codexStart1 = await nativeReply("turn/start", {
    turn: { id: "codex-fail-1", status: "inProgress", items: [] },
  });
  expect(codexStart1.threadId).toBe(codex!.threadId);
  writeRequest(fixture.official.stdout, {
    method: "turn/completed",
    params: {
      threadId: codex!.threadId,
      turn: {
        id: "codex-fail-1",
        status: "failed",
        error: { message: "Rate limit exceeded", additionalDetails: "HTTP 429" },
      },
    },
  });
  await vi.waitFor(async () => {
    const msgs = await read(room.roomId);
    expect(msgs).toHaveLength(6);
    expect(msgs[5]).toMatchObject({
      senderType: "system",
      content: "Codex failed to reply: Rate limit exceeded: HTTP 429",
      mentionedMemberIds: [],
    });
  });

  // Path B2: Official Codex turn/completed (failed) arrives BEFORE turn/start response
  await post(room.roomId, `${formatGroupMemberMentionLink("Codex", codex!.memberId)} early fail`);
  const earlyStartReq = await readJsonLine(fixture.official.stdin);
  expect(earlyStartReq.method).toBe("turn/start");
  writeRequest(fixture.official.stdout, {
    method: "turn/completed",
    params: {
      threadId: codex!.threadId,
      turn: {
        id: "codex-fail-early",
        status: "failed",
        error: { codexErrorInfo: "usageLimitExceeded" },
      },
    },
  });
  writeRequest(fixture.official.stdout, {
    id: requiredMessageId(earlyStartReq),
    result: { turn: { id: "codex-fail-early" } },
  });
  await vi.waitFor(async () => {
    const msgs = await read(room.roomId);
    expect(msgs).toHaveLength(8);
    expect(msgs[7]).toMatchObject({
      senderType: "system",
      content: "Codex failed to reply: usageLimitExceeded",
      mentionedMemberIds: [],
    });
  });

  // Excluded: interrupted / cancelled / [[NO_REPLY]] / empty completed must NOT post system notices
  await post(room.roomId, `${formatGroupMemberMentionLink("Alpha", alpha!.memberId)} cancel me`);
  const alphaCancelTurn = await started(alpha!.threadId, alphaTurn1);
  writeRequest(fixture.desktopInput, {
    id: 901,
    method: "turn/interrupt",
    params: { threadId: alpha!.threadId, turnId: alphaCancelTurn },
  });
  await fixture.collector.waitFor((message) => requestId(message, 901));
  fixture.adapter.sessions[0]!.completeCancellation("Cancelled by user");
  await fixture.collector.waitFor((message) =>
    turnEvent(message, "turn/completed", alphaCancelTurn),
  );

  await post(room.roomId, `${formatGroupMemberMentionLink("Codex", codex!.memberId)} interrupt me`);
  await nativeReply("turn/start", {
    turn: { id: "codex-interrupted-1", status: "inProgress", items: [] },
  });
  writeRequest(fixture.official.stdout, {
    method: "turn/completed",
    params: {
      threadId: codex!.threadId,
      turn: { id: "codex-interrupted-1", status: "interrupted" },
    },
  });

  await post(room.roomId, `${formatGroupMemberMentionLink("Alpha", alpha!.memberId)} silent ok`);
  const alphaSilentTurn = await started(alpha!.threadId, alphaCancelTurn);
  fixture.adapter.sessions[0]!.appendText(GROUP_NO_REPLY_MARKER);
  fixture.adapter.sessions[0]!.succeedTurn();
  await fixture.collector.waitFor((message) =>
    turnEvent(message, "turn/completed", alphaSilentTurn),
  );

  // Flush room lock to confirm no deferred system notices were emitted.
  const finalMsgs = await read(room.roomId);
  expect(finalMsgs.filter((m) => m.senderType === "system")).toHaveLength(4);
  expect(beta!).toBeDefined();
});

it("suppresses failure notices for non-failure states and cleans ANSI/multiline/long errors", async () => {
  const { fixture } = await setup();

  expect(sanitizeGroupFailureReason("\u001b[31mFatal:\u001b[0m line1\n\tline2   line3")).toBe(
    "Fatal: line1 line2 line3",
  );
  const longReason = "x".repeat(300);
  const sanitizedLong = sanitizeGroupFailureReason(longReason);
  expect(sanitizedLong).toHaveLength(240);
  expect(sanitizedLong.endsWith("…")).toBe(true);
  expect(sanitizeGroupFailureReason("\u001b[31m   \n\t\u001b[0m")).toBe("");
  expect(extractGroupTurnCompletion({ status: "failed", error: null })).toEqual({
    status: "failed",
  });
  expect(
    extractGroupTurnCompletion({
      status: "failed",
      error: { message: "Auth failed", additionalDetails: "token expired" },
    }),
  ).toEqual({ status: "failed", errorMessage: "Auth failed: token expired" });

  let mode: "busy" | "superseded" | "ansi" | "empty" | "stop" | "removed" | "open" = "ansi";
  let stopBeforeFail: (() => Promise<void>) | undefined;
  let removeBeforeFail: (() => Promise<void>) | undefined;
  let busyCount = 0;
  let nextTurnSeq = 0;
  const startedTurns: Array<{ threadId: string; turnId: string }> = [];

  const host = new GroupRoomHost({
    store: fixture.mappingStore,
    getRole: async () => undefined,
    getThread: async (threadId) => ({
      threadId: hostThreadIdSchema.parse(threadId),
      harnessId: harnessIdSchema.parse("pi"),
      cwd: "/synthetic",
    }),
    createThread: async () => {
      throw new Error("unused");
    },
    startTurn: async (threadId, _context, claimWake) => {
      if (mode === "busy") {
        claimWake();
        busyCount += 1;
        throw new DelegationControlError("THREAD_BUSY", "busy");
      }
      if (mode === "superseded") {
        throw new GroupWakeSuperseded("superseded");
      }
      if (mode === "stop") {
        claimWake();
        await stopBeforeFail?.();
        throw new Error("should be suppressed after stop");
      }
      if (mode === "removed") {
        claimWake();
        await removeBeforeFail?.();
        throw new Error("should be suppressed after removal");
      }
      if (mode === "open") {
        claimWake();
        const turnId = `open-turn-${++nextTurnSeq}`;
        startedTurns.push({ threadId, turnId });
        return turnId;
      }
      claimWake();
      if (mode === "ansi") {
        throw new Error(`\u001b[31mBroken:\u001b[0m\n${"a".repeat(260)}`);
      }
      const blankError = new Error("\u001b[33m   \n  \u001b[0m");
      throw blankError;
    },
    activeTurn: () => null,
    changed: () => undefined,
    diagnose: () => undefined,
  });

  try {
    const { room } = await host.create({
      defaultCwd: "/synthetic",
      members: [
        { kind: "existing", threadId: "t-ansi", handle: "a", displayName: "MemberA" },
        { kind: "existing", threadId: "t-rem", handle: "b", displayName: "MemberB" },
        { kind: "existing", threadId: "t-rem2", handle: "c", displayName: "MemberC" },
      ],
    });
    const [a, b, c] = room.members;
    const mentionA = formatGroupMemberMentionLink("MemberA", a!.memberId);
    const mentionB = formatGroupMemberMentionLink("MemberB", b!.memberId);
    const mentionC = formatGroupMemberMentionLink("MemberC", c!.memberId);

    // 1. ANSI + multiline + >240 char error sanitized & truncated once
    mode = "ansi";
    await host.post({ roomId: room.roomId, content: `${mentionA} fail ansi` });
    await vi.waitFor(async () => {
      const msgs = (await host.read({ roomId: room.roomId })).messages;
      expect(msgs).toHaveLength(2);
      expect(msgs[1]?.senderType).toBe("system");
      expect(msgs[1]?.content).toBe(`MemberA failed to reply: Broken: ${"a".repeat(231)}…`);
    });

    // 2. Empty/whitespace/ANSI-only error uses clean fallback without trailing colon or "undefined"
    mode = "empty";
    await host.post({ roomId: room.roomId, content: `${mentionA} fail empty` });
    await vi.waitFor(async () => {
      const msgs = (await host.read({ roomId: room.roomId })).messages;
      expect(msgs).toHaveLength(4);
      expect(msgs[3]).toMatchObject({
        senderType: "system",
        content: "MemberA failed to reply.",
        mentionedMemberIds: [],
      });
    });

    // 3. THREAD_BUSY & GroupWakeSuperseded emit no failure notice
    mode = "busy";
    await host.post({ roomId: room.roomId, content: `${mentionA} busy` });
    await vi.waitFor(() => expect(busyCount).toBe(1));
    mode = "superseded";
    host.threadIdle(a!.threadId);
    await new Promise((r) => setTimeout(r, 30));
    expect(
      (await host.read({ roomId: room.roomId })).messages.filter((m) => m.senderType === "system"),
    ).toHaveLength(2);

    // 4. Cancelled and empty completed turns emit no failure notice
    mode = "open";
    await host.post({ roomId: room.roomId, content: `${mentionA} cancel turn` });
    await vi.waitFor(() => expect(startedTurns).toHaveLength(1));
    host.turnCompleted(a!.threadId, startedTurns[0]!.turnId, () => "should not publish", {
      status: "cancelled",
    });
    await host.post({ roomId: room.roomId, content: `${mentionA} empty completed turn` });
    await vi.waitFor(() => expect(startedTurns).toHaveLength(2));
    host.turnCompleted(a!.threadId, startedTurns[1]!.turnId, () => "", { status: "completed" });
    await new Promise((r) => setTimeout(r, 30));
    expect(
      (await host.read({ roomId: room.roomId })).messages.filter((m) => m.senderType === "system"),
    ).toHaveLength(2);

    // 5. Failed completion after member removal emits no failure notice
    await host.post({ roomId: room.roomId, content: `${mentionC} remove mid-turn` });
    await vi.waitFor(() => expect(startedTurns).toHaveLength(3));
    await host.removeMember({ roomId: room.roomId, memberId: c!.memberId });
    host.turnCompleted(c!.threadId, startedTurns[2]!.turnId, () => undefined, {
      status: "failed",
      errorMessage: "late failure after removal",
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(
      (await host.read({ roomId: room.roomId })).messages.filter((m) => m.senderType === "system"),
    ).toHaveLength(2);

    // 6. Stop room while startTurn fails -> suppressed
    mode = "stop";
    stopBeforeFail = async () => {
      await host.stop({ roomId: room.roomId });
    };
    await host.post({ roomId: room.roomId, content: `${mentionA} stop race` });
    await new Promise((r) => setTimeout(r, 30));
    expect(
      (await host.read({ roomId: room.roomId })).messages.filter((m) => m.senderType === "system"),
    ).toHaveLength(2);

    // 7. Member removed while startTurn fails -> suppressed
    mode = "removed";
    removeBeforeFail = async () => {
      await host.removeMember({ roomId: room.roomId, memberId: b!.memberId });
    };
    await host.post({ roomId: room.roomId, content: `${mentionB} removed race` });
    await new Promise((r) => setTimeout(r, 30));
    expect(
      (await host.read({ roomId: room.roomId })).messages.filter((m) => m.senderType === "system"),
    ).toHaveLength(2);
  } finally {
    host.close();
  }
});

it("suppresses failure notices when a single member turn fails after turn/interrupt", async () => {
  const { fixture, create, post, read, started, nativeReply, nativeInitialize } = await setup();
  await nativeInitialize();

  const creating = create([
    { kind: "harness", harnessId: "pi", handle: "alpha", displayName: "Alpha" },
    {
      kind: "existing",
      threadId: "official-interrupt-fail-thread",
      handle: "codex1",
      displayName: "Codex",
    },
  ]);
  await nativeReply("thread/read", {
    thread: { id: "official-interrupt-fail-thread", preview: "existing", cwd: "/synthetic" },
  });
  const room = await creating;
  const [alpha, codex] = room.members;

  // 1. External Harness member interrupted via turn/interrupt, then adapter emits status: "failed"
  await post(
    room.roomId,
    `${formatGroupMemberMentionLink("Alpha", alpha!.memberId)} stop external`,
  );
  const alphaTurn = await started(alpha!.threadId);
  writeRequest(fixture.desktopInput, {
    id: 910,
    method: "turn/interrupt",
    params: { threadId: alpha!.threadId, turnId: alphaTurn },
  });
  await fixture.collector.waitFor((message) => requestId(message, 910));
  fixture.adapter.sessions[0]!.failTurn({
    code: "nativeFailure",
    message: "Process terminated by SIGTERM",
    retryable: false,
  });
  await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", alphaTurn));

  // 2. Official Codex member interrupted via turn/interrupt, then official runtime emits status: "failed"
  await post(
    room.roomId,
    `${formatGroupMemberMentionLink("Codex", codex!.memberId)} stop official`,
  );
  await nativeReply("thread/resume", {
    thread: { id: codex!.threadId, status: { type: "idle" } },
  });
  await nativeReply("turn/start", {
    turn: { id: "codex-interrupt-fail-1", status: "inProgress", items: [] },
  });
  writeRequest(fixture.desktopInput, {
    id: 911,
    method: "turn/interrupt",
    params: { threadId: codex!.threadId, turnId: "codex-interrupt-fail-1" },
  });
  await nativeReply("turn/interrupt", {});
  await fixture.collector.waitFor((message) => requestId(message, 911));
  writeRequest(fixture.official.stdout, {
    method: "turn/completed",
    params: {
      threadId: codex!.threadId,
      turn: {
        id: "codex-interrupt-fail-1",
        status: "failed",
        error: { message: "Turn aborted" },
      },
    },
  });

  // Flush room lock & verify no system failure notices were appended.
  await new Promise((r) => setTimeout(r, 30));
  const messages = await read(room.roomId);
  expect(messages).toHaveLength(2);
  expect(messages.filter((m) => m.senderType === "system")).toHaveLength(0);
});

it("tags group turn completions with roomId, suppresses [[NO_REPLY]], and keeps 1:1 turns unrouted", async () => {
  const { fixture, create, post, started, answer } = await setup();
  const events: ClientChannelEvent[] = [];
  const stop = fixture.host.clientEvents.subscribe((event) => events.push(event));
  try {
    const room = await create(
      [{ kind: "harness", harnessId: "pi", handle: "pi", displayName: "Pi" }],
      { title: "Notify Room" },
    );
    const piMember = room.members[0]!;

    // 1. Group-awakened visible reply -> pending changed + non-silent group-turn-notification with roomId.
    await post(room.roomId, `${formatGroupMemberMentionLink("Pi", piMember.memberId)} hello`);
    const groupReplyTurn = await started(piMember.threadId);
    await answer(groupReplyTurn, 0, "Visible group reply");
    await vi.waitFor(() => {
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "group-turn-notification",
          threadId: piMember.threadId,
          turnId: groupReplyTurn,
          roomId: room.roomId,
          silent: false,
          failed: false,
        }),
      );
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "changed",
        threadId: piMember.threadId,
        method: "turn/completed",
        groupNotificationPending: true,
      }),
    );

    // 2. Group-awakened silent [[NO_REPLY]] -> group-turn-notification with silent: true.
    events.length = 0;
    await post(room.roomId, `${formatGroupMemberMentionLink("Pi", piMember.memberId)} stay quiet`);
    const silentTurn = await started(piMember.threadId, groupReplyTurn);
    await answer(silentTurn, 0, GROUP_NO_REPLY_MARKER);
    await vi.waitFor(() => {
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "group-turn-notification",
          threadId: piMember.threadId,
          turnId: silentTurn,
          roomId: room.roomId,
          silent: true,
        }),
      );
    });

    // 3. 1:1 private turn on the same group-bound thread -> plain changed without roomId or pending flag.
    events.length = 0;
    const directTurn = await startPiTurn(fixture, piMember.threadId, 901);
    await answer(directTurn, 0, "Private 1:1 reply");
    const directChanged = events.find(
      (event) =>
        event.type === "changed" &&
        event.threadId === piMember.threadId &&
        event.method === "turn/completed",
    );
    expect(directChanged).toBeDefined();
    expect(directChanged).not.toHaveProperty("groupRoomId");
    expect(directChanged).not.toHaveProperty("groupNotificationPending");
    expect(directChanged).not.toHaveProperty("groupNotificationSuppressed");
    expect(events.some((event) => event.type === "group-turn-notification")).toBe(false);

    // 4. Group-awakened failed turn -> non-silent group-turn-notification with roomId and failed: true.
    events.length = 0;
    await post(room.roomId, `${formatGroupMemberMentionLink("Pi", piMember.memberId)} fail now`);
    const failedTurn = await started(piMember.threadId, directTurn);
    fixture.adapter.sessions[0]!.failTurn({
      code: "nativeFailure",
      message: "boom",
      retryable: false,
    });
    await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", failedTurn));
    await vi.waitFor(() => {
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "group-turn-notification",
          threadId: piMember.threadId,
          turnId: failedTurn,
          roomId: room.roomId,
          silent: false,
          failed: true,
        }),
      );
    });
  } finally {
    stop();
  }
});

it("treats a concurrent CLI group post finishing during finalText() as non-silent even when finalText returns [[NO_REPLY]]", async () => {
  const fixture = createFixture();
  fixtures.push(fixture);
  await fixture.ready;

  const knownThreads = new Map<string, { threadId: string; harnessId: string }>();
  const activeTurns = new Map<string, string>();
  const delivered: Array<{ threadId: string; turnId: string }> = [];
  const notifications: Array<{
    threadId: string;
    turnId: string;
    roomId?: string;
    silent: boolean;
    failed?: boolean;
  }> = [];
  let seqTurn = 0;

  const host = new GroupRoomHost({
    store: fixture.mappingStore,
    getRole: async () => null,
    getThread: async (threadId) => knownThreads.get(threadId) ?? null,
    createThread: async ({ harnessId }) => {
      const threadId = hostThreadIdSchema.parse(`thread-race-${++seqTurn}-${harnessId}`);
      knownThreads.set(threadId, { threadId, harnessId });
      return { threadId };
    },
    startTurn: async (threadId, _context, claimWake) => {
      if (!claimWake()) return null;
      const turnId = `turn-race-${++seqTurn}`;
      activeTurns.set(threadId, turnId);
      delivered.push({ threadId, turnId });
      return turnId;
    },
    activeTurn: (threadId) => activeTurns.get(threadId),
    changed: () => {},
    onTurnNotification: (event) => notifications.push(event),
    diagnose: () => {},
  });

  try {
    const { room } = await host.create({
      defaultCwd: "/synthetic",
      members: [{ kind: "harness", harnessId: "pi", handle: "a", displayName: "Alpha" }],
    });
    const a = room.members[0]!;
    await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", a.memberId)} post via CLI`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    const turn = delivered[0]!;

    // Hold saveGroupRoom inside postFromCli while turnCompleted + finalText() run concurrently.
    const saveStarted = Promise.withResolvers<void>();
    const releaseSave = Promise.withResolvers<void>();
    const originalSave = fixture.mappingStore.saveGroupRoom.bind(fixture.mappingStore);
    vi.spyOn(fixture.mappingStore, "saveGroupRoom").mockImplementationOnce(async (nextRoom) => {
      saveStarted.resolve();
      await releaseSave.promise;
      return originalSave(nextRoom);
    });

    const cliPostPromise = host.postFromCli(
      { roomId: room.roomId, content: "Posted via CLI while finalText was awaited" },
      [],
      a.threadId,
    );
    await saveStarted.promise;

    activeTurns.delete(a.threadId);
    host.turnCompleted(a.threadId, turn.turnId, async () => GROUP_NO_REPLY_MARKER);
    await new Promise((resolve) => setTimeout(resolve, 20));
    releaseSave.resolve();
    await cliPostPromise;

    await vi.waitFor(() => {
      expect(notifications).toContainEqual({
        threadId: a.threadId,
        turnId: turn.turnId,
        roomId: room.roomId,
        silent: false,
        failed: false,
      });
    });
  } finally {
    await host.close();
  }
});

it("keeps interrupted and cancelled flight.early completions silent when drained", async () => {
  const fixture = createFixture();
  fixtures.push(fixture);
  await fixture.ready;

  const knownThreads = new Map<string, { threadId: string; harnessId: string }>();
  const activeTurns = new Map<string, string>();
  const startTurnEntered = Promise.withResolvers<void>();
  const releaseStartTurn = Promise.withResolvers<void>();
  const notifications: Array<{
    threadId: string;
    turnId: string;
    roomId?: string;
    silent: boolean;
    failed?: boolean;
  }> = [];
  let seqTurn = 0;

  const host = new GroupRoomHost({
    store: fixture.mappingStore,
    getRole: async () => null,
    getThread: async (threadId) => knownThreads.get(threadId) ?? null,
    createThread: async ({ harnessId }) => {
      const threadId = hostThreadIdSchema.parse(`thread-early-${++seqTurn}-${harnessId}`);
      knownThreads.set(threadId, { threadId, harnessId });
      return { threadId };
    },
    startTurn: async (threadId, _context, claimWake) => {
      startTurnEntered.resolve();
      await releaseStartTurn.promise;
      if (!claimWake()) return null;
      const turnId = `turn-group-${++seqTurn}`;
      activeTurns.set(threadId, turnId);
      return turnId;
    },
    activeTurn: (threadId) => activeTurns.get(threadId),
    changed: () => {},
    onTurnNotification: (event) => notifications.push(event),
    diagnose: () => {},
  });

  try {
    const { room } = await host.create({
      defaultCwd: "/synthetic",
      members: [{ kind: "harness", harnessId: "pi", handle: "a", displayName: "Alpha" }],
    });
    const a = room.members[0]!;
    await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", a.memberId)} check early statuses`,
    });
    await startTurnEntered.promise;

    host.turnCompleted(a.threadId, "turn-early-interrupted", () => "partial", {
      status: "interrupted",
    });
    host.turnCompleted(a.threadId, "turn-early-cancelled", () => "partial", {
      status: "cancelled",
    });
    host.turnCompleted(a.threadId, "turn-early-failed", () => "error", { status: "failed" });
    host.turnCompleted(a.threadId, "turn-early-completed", () => "done", { status: "completed" });

    releaseStartTurn.resolve();

    await vi.waitFor(() => {
      expect(notifications).toHaveLength(4);
    });
    expect(notifications).toEqual([
      {
        threadId: a.threadId,
        turnId: "turn-early-interrupted",
        silent: true,
        failed: false,
      },
      {
        threadId: a.threadId,
        turnId: "turn-early-cancelled",
        silent: true,
        failed: false,
      },
      {
        threadId: a.threadId,
        turnId: "turn-early-failed",
        silent: false,
        failed: true,
      },
      {
        threadId: a.threadId,
        turnId: "turn-early-completed",
        silent: false,
        failed: false,
      },
    ]);
  } finally {
    await host.close();
  }
});

it("emits a silent notification when a failed turn is interrupted while waiting on the room lock", async () => {
  const fixture = createFixture();
  fixtures.push(fixture);
  await fixture.ready;

  const knownThreads = new Map<string, { threadId: string; harnessId: string }>();
  const activeTurns = new Map<string, string>();
  const delivered: Array<{ threadId: string; turnId: string }> = [];
  const notifications: Array<{
    threadId: string;
    turnId: string;
    roomId?: string;
    silent: boolean;
    failed?: boolean;
  }> = [];
  let seqTurn = 0;

  const host = new GroupRoomHost({
    store: fixture.mappingStore,
    getRole: async () => null,
    getThread: async (threadId) => knownThreads.get(threadId) ?? null,
    createThread: async ({ harnessId }) => {
      const threadId = hostThreadIdSchema.parse(`thread-lock-int-${++seqTurn}-${harnessId}`);
      knownThreads.set(threadId, { threadId, harnessId });
      return { threadId };
    },
    startTurn: async (threadId, _context, claimWake) => {
      if (!claimWake()) return null;
      const turnId = `turn-lock-int-${++seqTurn}`;
      activeTurns.set(threadId, turnId);
      delivered.push({ threadId, turnId });
      return turnId;
    },
    activeTurn: (threadId) => activeTurns.get(threadId),
    changed: () => {},
    onTurnNotification: (event) => notifications.push(event),
    diagnose: () => {},
  });

  try {
    const { room } = await host.create({
      defaultCwd: "/synthetic",
      members: [{ kind: "harness", harnessId: "pi", handle: "a", displayName: "Alpha" }],
    });
    const a = room.members[0]!;
    await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", a.memberId)} interrupt on lock`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    await vi.waitFor(async () => {
      const saved = await fixture.mappingStore.getGroupRoom(room.roomId);
      expect(saved?.members[0]?.lastDeliveredSeq).toBeGreaterThan(0);
    });

    const saveStarted = Promise.withResolvers<void>();
    const releaseSave = Promise.withResolvers<void>();
    const originalSave = fixture.mappingStore.saveGroupRoom.bind(fixture.mappingStore);
    vi.spyOn(fixture.mappingStore, "saveGroupRoom").mockImplementationOnce(async (nextRoom) => {
      saveStarted.resolve();
      await releaseSave.promise;
      return originalSave(nextRoom);
    });

    const lockHolder = host.update({ roomId: room.roomId, title: "Hold Lock" });
    await saveStarted.promise;

    activeTurns.delete(a.threadId);
    host.turnCompleted(a.threadId, delivered[0]!.turnId, () => undefined, {
      status: "failed",
      errorMessage: "aborted while waiting on room lock",
    });
    await Promise.resolve();
    host.markTurnInterrupted(a.threadId, delivered[0]!.turnId);

    releaseSave.resolve();
    await lockHolder;

    await vi.waitFor(() => expect(notifications).toHaveLength(1));
    expect(notifications).toEqual([
      {
        threadId: a.threadId,
        turnId: delivered[0]!.turnId,
        roomId: room.roomId,
        silent: true,
        failed: false,
      },
    ]);
    const finalState = await host.read({ roomId: room.roomId });
    expect(finalState.messages.filter((m) => m.senderType === "system")).toHaveLength(0);
  } finally {
    await host.close();
  }
});

it("emits a silent notification when finalText() throws without a CLI post, and keeps CLI posts non-silent", async () => {
  const fixture = createFixture();
  fixtures.push(fixture);
  await fixture.ready;

  const knownThreads = new Map<string, { threadId: string; harnessId: string }>();
  const activeTurns = new Map<string, string>();
  const delivered: Array<{ threadId: string; turnId: string }> = [];
  const diagnosed: unknown[] = [];
  const notifications: Array<{
    threadId: string;
    turnId: string;
    roomId?: string;
    silent: boolean;
    failed?: boolean;
  }> = [];
  let seqTurn = 0;

  const host = new GroupRoomHost({
    store: fixture.mappingStore,
    getRole: async () => null,
    getThread: async (threadId) => knownThreads.get(threadId) ?? null,
    createThread: async ({ harnessId }) => {
      const threadId = hostThreadIdSchema.parse(`thread-final-err-${++seqTurn}-${harnessId}`);
      knownThreads.set(threadId, { threadId, harnessId });
      return { threadId };
    },
    startTurn: async (threadId, _context, claimWake) => {
      if (!claimWake()) return null;
      const turnId = `turn-final-err-${++seqTurn}`;
      activeTurns.set(threadId, turnId);
      delivered.push({ threadId, turnId });
      return turnId;
    },
    activeTurn: (threadId) => activeTurns.get(threadId),
    changed: () => {},
    onTurnNotification: (event) => notifications.push(event),
    diagnose: (error) => diagnosed.push(error),
  });

  try {
    const { room } = await host.create({
      defaultCwd: "/synthetic",
      members: [{ kind: "harness", harnessId: "pi", handle: "a", displayName: "Alpha" }],
    });
    const a = room.members[0]!;

    // 1. finalText() throws with no prior CLI post -> must stay silent instead of pushing "已回复".
    await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", a.memberId)} fail reading finalText`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    const turn1 = delivered[0]!;
    activeTurns.delete(a.threadId);
    host.turnCompleted(a.threadId, turn1.turnId, async () => {
      throw new Error("finalText read error");
    });

    await vi.waitFor(() => expect(notifications).toHaveLength(1));
    expect(notifications[0]).toEqual({
      threadId: a.threadId,
      turnId: turn1.turnId,
      roomId: room.roomId,
      silent: true,
      failed: false,
    });
    expect(diagnosed).toHaveLength(1);

    // 2. finalText() throws after a CLI post already published -> remains non-silent.
    await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", a.memberId)} post via CLI then fail finalText`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(2));
    const turn2 = delivered[1]!;
    await host.postFromCli(
      { roomId: room.roomId, content: "Posted via CLI before finalText failed" },
      [],
      a.threadId,
    );
    activeTurns.delete(a.threadId);
    host.turnCompleted(a.threadId, turn2.turnId, async () => {
      throw new Error("finalText read error after CLI post");
    });

    await vi.waitFor(() => expect(notifications).toHaveLength(2));
    expect(notifications[1]).toEqual({
      threadId: a.threadId,
      turnId: turn2.turnId,
      roomId: room.roomId,
      silent: false,
      failed: false,
    });
    expect(diagnosed).toHaveLength(2);

    // 3. finalText() throws while a CLI post is mid-#save() -> waits for room lock and stays non-silent.
    await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", a.memberId)} post via CLI concurrently then fail finalText`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(3));
    const turn3 = delivered[2]!;
    const saveStarted = Promise.withResolvers<void>();
    const releaseSave = Promise.withResolvers<void>();
    const originalSave = fixture.mappingStore.saveGroupRoom.bind(fixture.mappingStore);
    vi.spyOn(fixture.mappingStore, "saveGroupRoom").mockImplementationOnce(async (nextRoom) => {
      saveStarted.resolve();
      await releaseSave.promise;
      return originalSave(nextRoom);
    });
    const cliPostPromise = host.postFromCli(
      { roomId: room.roomId, content: "Posted via CLI mid-save before finalText failed" },
      [],
      a.threadId,
    );
    await saveStarted.promise;
    activeTurns.delete(a.threadId);
    host.turnCompleted(a.threadId, turn3.turnId, async () => {
      throw new Error("finalText read error mid-CLI-save");
    });
    await vi.waitFor(() => expect(diagnosed).toHaveLength(3));
    expect(notifications).toHaveLength(2);
    releaseSave.resolve();
    await cliPostPromise;
    await vi.waitFor(() => expect(notifications).toHaveLength(3));
    expect(notifications[2]).toEqual({
      threadId: a.threadId,
      turnId: turn3.turnId,
      roomId: room.roomId,
      silent: false,
      failed: false,
    });

    // 4. CLI post's #save() rejects after #append() while finalText() throws -> still non-silent.
    await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", a.memberId)} cli save fails after append`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(4));
    const turn4 = delivered[3]!;
    const failingSaveStarted = Promise.withResolvers<void>();
    const releaseFailingSave = Promise.withResolvers<void>();
    vi.spyOn(fixture.mappingStore, "saveGroupRoom").mockImplementationOnce(async () => {
      failingSaveStarted.resolve();
      await releaseFailingSave.promise;
      throw new Error("save failed after append");
    });
    const failingCliPost = host.postFromCli(
      { roomId: room.roomId, content: "Appended via CLI before save threw" },
      [],
      a.threadId,
    );
    await failingSaveStarted.promise;
    activeTurns.delete(a.threadId);
    host.turnCompleted(a.threadId, turn4.turnId, async () => {
      throw new Error("finalText read error after failed CLI save");
    });
    await vi.waitFor(() => expect(diagnosed).toHaveLength(4));
    expect(notifications).toHaveLength(3);
    releaseFailingSave.resolve();
    await expect(failingCliPost).rejects.toThrow("save failed after append");
    await vi.waitFor(() => expect(notifications).toHaveLength(4));
    expect(notifications[3]).toEqual({
      threadId: a.threadId,
      turnId: turn4.turnId,
      roomId: room.roomId,
      silent: false,
      failed: false,
    });
  } finally {
    await host.close();
  }
});

it("retries unattributed THREAD_BUSY and confirmed not-started transient failures, never re-sends outcome-unknown or already-started turns, and cancels retries on stop", async () => {
  const fixture = createFixture();
  fixtures.push(fixture);
  await fixture.ready;

  const delivered: Array<{ threadId: string; context: string; turnId: string }> = [];
  const diagnosed: unknown[] = [];
  let seqTurn = 0;
  let alphaMode:
    | "busy_once"
    | "pre_send_transient_once"
    | "not_started_transient_once"
    | "outcome_unknown"
    | "permanent"
    | "early_complete_persist_fail"
    | "busy_forever"
    | "ok" = "busy_once";
  let alphaAttempts = 0;
  let onBusyForeverAttempt: (() => void) | undefined;

  const host = new GroupRoomHost({
    store: fixture.mappingStore,
    getRole: async () => null,
    getThread: async () => null,
    createThread: async ({ harnessId }) => ({
      threadId: hostThreadIdSchema.parse(`thread-retry-${++seqTurn}-${harnessId}`),
    }),
    startTurn: async (threadId, context, claimWake) => {
      alphaAttempts += 1;
      if (alphaMode === "busy_once") {
        if (!claimWake()) return null;
        alphaMode = "ok";
        throw new DelegationControlError("THREAD_BUSY", "transient sessionBusy without activeTurn");
      }
      if (alphaMode === "pre_send_transient_once") {
        alphaMode = "ok";
        throw new Error("transient pre-send resume outage");
      }
      if (alphaMode === "not_started_transient_once") {
        if (!claimWake()) return null;
        alphaMode = "ok";
        throw new DelegationControlError("DELEGATION_FAILED", "explicitly rejected before start", {
          notStarted: true,
        });
      }
      if (alphaMode === "outcome_unknown") {
        if (!claimWake()) return null;
        throw new Error("transport dropped after send; outcome unknown");
      }
      if (alphaMode === "permanent") {
        if (!claimWake()) return null;
        throw new DelegationControlError("THREAD_NOT_FOUND", "member thread missing", {
          notStarted: true,
        });
      }
      if (alphaMode === "early_complete_persist_fail") {
        if (!claimWake()) return null;
        alphaMode = "ok";
        const turnId = `turn-retry-${++seqTurn}`;
        delivered.push({ threadId, context, turnId });
        // Simulate turn completion arriving before startTurn returns (stashed in flight.early).
        host.turnCompleted(threadId, turnId, () => "early reply survives cursor save failure");
        return turnId;
      }
      if (alphaMode === "busy_forever") {
        if (!claimWake()) return null;
        onBusyForeverAttempt?.();
        throw new DelegationControlError("THREAD_BUSY", "still busy");
      }
      if (!claimWake()) return null;
      const turnId = `turn-retry-${++seqTurn}`;
      delivered.push({ threadId, context, turnId });
      return turnId;
    },
    activeTurn: () => undefined,
    busyRetryDelaysMs: [15, 120],
    transientRetryDelaysMs: [15, 30],
    changed: () => {},
    diagnose: (error) => {
      diagnosed.push(error);
    },
  });

  try {
    const { room } = await host.create({
      defaultCwd: "/synthetic",
      members: [{ kind: "harness", harnessId: "pi", handle: "a", displayName: "Alpha" }],
    });
    const [a] = room.members;

    // 1. THREAD_BUSY when activeTurn is already empty recovers automatically via backoff retry.
    await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", a!.memberId)} recover busy`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    expect(delivered[0]!.context).toContain("recover busy");
    host.turnCompleted(a!.threadId, delivered[0]!.turnId, () => GROUP_NO_REPLY_MARKER);

    // 2a. Pre-send transient error (before claimWake) retries into delivery.
    alphaMode = "pre_send_transient_once";
    await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", a!.memberId)} recover pre-send`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(2));
    expect(delivered[1]!.context).toContain("recover pre-send");
    expect(diagnosed).toHaveLength(1);
    host.turnCompleted(a!.threadId, delivered[1]!.turnId, () => GROUP_NO_REPLY_MARKER);

    // 2b. Confirmed not-started transient error (after claimWake) retries into delivery.
    alphaMode = "not_started_transient_once";
    await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", a!.memberId)} recover not-started`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(3));
    expect(delivered[2]!.context).toContain("recover not-started");
    expect(diagnosed).toHaveLength(2);
    host.turnCompleted(a!.threadId, delivered[2]!.turnId, () => GROUP_NO_REPLY_MARKER);

    // 3a. Post-send outcome-unknown error (claimed, no notStarted flag) MUST NOT re-send.
    alphaMode = "outcome_unknown";
    const attemptsBeforeUnknown = alphaAttempts;
    await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", a!.memberId)} outcome unknown`,
    });
    await vi.waitFor(() => expect(diagnosed).toHaveLength(3));
    await new Promise((resolve) => setTimeout(resolve, 70));
    expect(alphaAttempts).toBe(attemptsBeforeUnknown + 1);
    expect(delivered).toHaveLength(3);

    // 3b. Permanent THREAD_NOT_FOUND does not retry even when marked notStarted.
    alphaMode = "permanent";
    const attemptsBeforePermanent = alphaAttempts;
    await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", a!.memberId)} permanent fail`,
    });
    await vi.waitFor(() => expect(diagnosed).toHaveLength(4));
    await new Promise((resolve) => setTimeout(resolve, 70));
    expect(alphaAttempts).toBe(attemptsBeforePermanent + 1);
    expect(delivered).toHaveLength(3);

    // 4. Cursor persistence failure AFTER startTurn returns turnId must NOT retry or drop flight.early.
    alphaMode = "early_complete_persist_fail";
    const attemptsBeforePersistFail = alphaAttempts;
    const realSave = fixture.mappingStore.saveGroupRoom.bind(fixture.mappingStore);
    let saveCalls = 0;
    const cursorFailSpy = vi
      .spyOn(fixture.mappingStore, "saveGroupRoom")
      .mockImplementation(async (nextRoom) => {
        saveCalls += 1;
        // Call 1 = host.post saving the user message; Call 2 = #drain saving member.lastDeliveredSeq.
        if (saveCalls === 2) {
          throw new Error("simulated cursor save failure");
        }
        return realSave(nextRoom);
      });
    try {
      await host.post({
        roomId: room.roomId,
        content: `${formatGroupMemberMentionLink("Alpha", a!.memberId)} cursor save failure`,
      });
      await vi.waitFor(() => expect(delivered).toHaveLength(4));
      await vi.waitFor(async () => {
        const msgs = (await host.read({ roomId: room.roomId })).messages;
        expect(
          msgs.filter((m) => m.content === "early reply survives cursor save failure"),
        ).toHaveLength(1);
      });
      await new Promise((resolve) => setTimeout(resolve, 60));
      // Must not have retried the already-started Turn, and thread must stay usable for the next wake.
      expect(alphaAttempts).toBe(attemptsBeforePersistFail + 1);
      await host.post({
        roomId: room.roomId,
        content: `${formatGroupMemberMentionLink("Alpha", a!.memberId)} after cursor fail`,
      });
      await vi.waitFor(() => expect(delivered).toHaveLength(5));
      expect(delivered[4]!.context).toContain("after cursor fail");
      host.turnCompleted(a!.threadId, delivered[4]!.turnId, () => GROUP_NO_REPLY_MARKER);
    } finally {
      cursorFailSpy.mockRestore();
    }

    // 5. stop() cancels scheduled backoff retries cleanly.
    alphaMode = "busy_forever";
    let sawFirstStopAttempt: (() => void) | undefined;
    const firstStopAttempt = new Promise<void>((resolve) => {
      sawFirstStopAttempt = resolve;
    });
    onBusyForeverAttempt = () => {
      sawFirstStopAttempt?.();
      sawFirstStopAttempt = undefined;
    };
    await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", a!.memberId)} stop cancels retry`,
    });
    await firstStopAttempt;
    await host.stop({ roomId: room.roomId });
    alphaMode = "ok";
    await new Promise((resolve) => setTimeout(resolve, 160));
    expect(delivered).toHaveLength(5);
  } finally {
    host.close();
  }
});

it("falls back to thread/items/list when official turn/completed carries non-final inline items and retries transient read failures", async () => {
  const calls: string[] = [];
  let listFailures = 1;
  const text = await readOfficialGroupFinal(
    async (method) => {
      calls.push(method);
      if (method === "thread/items/list") {
        if (listFailures-- > 0) {
          return { error: { code: -32603, message: "temporary sqlite lock" } };
        }
        return {
          result: {
            data: [
              { item: { type: "userMessage", content: [{ type: "text", text: "prompt" }] } },
              {
                item: {
                  type: "agentMessage",
                  phase: "final_answer",
                  text: "@Reviewer please verify",
                },
              },
            ],
          },
        };
      }
      throw new Error(`unexpected method ${method}`);
    },
    "official-thread-1",
    {
      id: "turn-1",
      status: "completed",
      items: [{ type: "userMessage", content: [{ type: "text", text: "prompt" }] }],
    },
    [5, 10],
  );
  expect(text).toBe("@Reviewer please verify");
  expect(calls).toEqual(["thread/items/list", "thread/items/list"]);

  // Steered turns (multiple user messages inline) stay private without querying history.
  const steeredCalls: string[] = [];
  const steered = await readOfficialGroupFinal(
    async (method) => {
      steeredCalls.push(method);
      return { result: { data: [] } };
    },
    "official-thread-1",
    {
      id: "turn-2",
      status: "completed",
      items: [
        { type: "userMessage", content: [{ type: "text", text: "group prompt" }] },
        { type: "userMessage", content: [{ type: "text", text: "private steer" }] },
      ],
    },
    [5],
  );
  expect(steered).toBeUndefined();
  expect(steeredCalls).toEqual([]);

  // -32601 falls back immediately to thread/read without burning retries on thread/items/list.
  const fallbackCalls: string[] = [];
  const fallbackText = await readOfficialGroupFinal(
    async (method) => {
      fallbackCalls.push(method);
      if (method === "thread/items/list") {
        return { error: { code: -32601, message: "Method not found" } };
      }
      return {
        result: {
          thread: {
            turns: [
              {
                id: "turn-3",
                items: [{ type: "agentMessage", phase: "final_answer", text: "legacy read ok" }],
              },
            ],
          },
        },
      };
    },
    "official-thread-1",
    { id: "turn-3", status: "completed", items: [] },
    [5, 10],
  );
  expect(fallbackText).toBe("legacy read ok");
  expect(fallbackCalls).toEqual(["thread/items/list", "thread/read"]);
});

it("releases official Codex group flights on thread/closed so subsequent group relays are not permanently blocked", async () => {
  const { fixture, create, post, nativeReply } = await setup();
  const creating = create([
    { kind: "existing", threadId: "official-close-thread", handle: "codex", displayName: "Codex" },
  ]);
  await nativeReply("thread/read", {
    thread: { id: "official-close-thread", preview: "existing", cwd: "/synthetic" },
  });
  const room = await creating;
  const [codexMember] = room.members;

  // First group wake starts an official Turn on codexMember.
  await post(
    room.roomId,
    `${formatGroupMemberMentionLink("Codex", codexMember!.memberId)} round 1`,
  );
  let req = await readJsonLine(fixture.official.stdin);
  if (req.method === "thread/resume") {
    writeRequest(fixture.official.stdout, {
      id: requiredMessageId(req),
      result: { thread: { id: codexMember!.threadId, status: { type: "idle" } } },
    });
    req = await readJsonLine(fixture.official.stdin);
  }
  expect(req.method).toBe("turn/start");
  writeRequest(fixture.official.stdout, {
    id: requiredMessageId(req),
    result: { turn: { id: "official-turn-lost", status: "inProgress" } },
  });
  writeRequest(fixture.official.stdout, {
    method: "turn/started",
    params: {
      threadId: codexMember!.threadId,
      turn: { id: "official-turn-lost", status: "inProgress" },
    },
  });
  await fixture.collector.waitFor((msg) => msg.method === "turn/started");

  // Native thread closes before turn/completed arrives -> Host must release the in-flight slot.
  writeRequest(fixture.official.stdout, {
    method: "thread/closed",
    params: { threadId: codexMember!.threadId },
  });
  await fixture.collector.waitFor((msg) => msg.method === "thread/closed");

  // A subsequent wake must dispatch cleanly instead of remaining wedged behind the stale flight.
  await post(
    room.roomId,
    `${formatGroupMemberMentionLink("Codex", codexMember!.memberId)} round 2`,
  );
  let req2 = await readJsonLine(fixture.official.stdin);
  if (req2.method === "thread/resume") {
    writeRequest(fixture.official.stdout, {
      id: requiredMessageId(req2),
      result: { thread: { id: codexMember!.threadId, status: { type: "idle" } } },
    });
    req2 = await readJsonLine(fixture.official.stdin);
  }
  expect(req2).toMatchObject({
    method: "turn/start",
    params: {
      threadId: codexMember!.threadId,
      input: [{ type: "text", text: expect.stringContaining("round 2") }],
    },
  });
});

it("falls back to external session readSnapshot when live turn items lack a final answer and retries retryable snapshot errors", async () => {
  const nativeTurnRef = {
    harnessId: harnessIdSchema.parse("pi"),
    nativeSessionId: "sess-1",
    nativeTurnKey: "native-turn-2",
    formatVersion: 1 as const,
  };
  let readAttempts = 0;
  const recovered = await readExternalGroupFinalResult({
    turn: {
      id: "turn-2",
      status: "completed",
      items: [{ type: "userMessage", content: [{ type: "text", text: "wake" }] }],
    },
    steered: false,
    nativeTurnRef,
    retryDelaysMs: [5, 10],
    readSnapshot: async () => {
      readAttempts += 1;
      if (readAttempts === 1) {
        return {
          ok: false,
          error: { code: "transportError", message: "transient snapshot read", retryable: true },
        };
      }
      return {
        ok: true,
        value: {
          nativeSessionRef: {
            harnessId: harnessIdSchema.parse("pi"),
            nativeSessionId: "sess-1",
            formatVersion: 1,
          },
          turns: [
            {
              nativeTurnRef: { ...nativeTurnRef, nativeTurnKey: "native-turn-1" },
              input: [{ type: "text", text: "older" }],
              items: [
                {
                  item: {
                    type: "agentMessage",
                    itemId: hostItemIdSchema.parse("item-old"),
                    phase: "final_answer",
                    text: "stale older turn",
                  },
                  outcome: { status: "succeeded" },
                },
              ],
              outcome: { status: "succeeded" },
            },
            {
              nativeTurnRef,
              input: [{ type: "text", text: "wake" }],
              items: [
                {
                  item: {
                    type: "agentMessage",
                    itemId: hostItemIdSchema.parse("item-final"),
                    phase: "final_answer",
                    text: "@Beta please review from snapshot",
                  },
                  outcome: { status: "succeeded" },
                },
              ],
              outcome: { status: "succeeded" },
            },
          ],
        },
      };
    },
  });
  expect(recovered).toEqual({ text: "@Beta please review from snapshot" });
  expect(readAttempts).toBe(2);

  // When live turn items already contain a final answer, readSnapshot is skipped completely.
  const skippedRead = vi.fn();
  const liveDirect = await readExternalGroupFinalResult({
    turn: {
      id: "turn-3",
      status: "completed",
      items: [{ type: "agentMessage", phase: "final_answer", text: "live answer" }],
    },
    steered: false,
    nativeTurnRef,
    readSnapshot: skippedRead,
  });
  expect(liveDirect).toEqual({ text: "live answer" });
  expect(skippedRead).not.toHaveBeenCalled();

  // Snapshot revealing a steered multi-user-message turn stays private.
  const steeredSnap = await readExternalGroupFinalResult({
    turn: { id: "turn-4", status: "completed", items: [] },
    steered: false,
    nativeTurnRef,
    readSnapshot: async () => ({
      ok: true,
      value: {
        nativeSessionRef: {
          harnessId: harnessIdSchema.parse("pi"),
          nativeSessionId: "sess-1",
          formatVersion: 1,
        },
        turns: [
          {
            nativeTurnRef,
            input: [{ type: "text", text: "group wake" }],
            items: [
              {
                item: {
                  type: "userMessage",
                  itemId: hostItemIdSchema.parse("item-steer"),
                  content: [{ type: "text", text: "private steer" }],
                },
                outcome: { status: "succeeded" },
              },
              {
                item: {
                  type: "agentMessage",
                  itemId: hostItemIdSchema.parse("item-steered-reply"),
                  phase: "final_answer",
                  text: "private answer",
                },
                outcome: { status: "succeeded" },
              },
            ],
            outcome: { status: "succeeded" },
          },
        ],
      },
    }),
  });
  expect(steeredSnap).toEqual({});
});

it("rescues commentary-only turns when they contain an eligible teammate @mention while keeping plain progress commentary silent", async () => {
  const fixture = createFixture();
  fixtures.push(fixture);
  await fixture.ready;

  const activeTurns = new Map<string, string>();
  const blockedThreads = new Set<string>();
  const delivered: Array<{ threadId: string; context: string; turnId: string }> = [];
  let seqTurn = 0;

  const host = new GroupRoomHost({
    store: fixture.mappingStore,
    getRole: async () => null,
    getThread: async () => null,
    createThread: async ({ harnessId }) => ({
      threadId: hostThreadIdSchema.parse(`thread-commentary-${++seqTurn}-${harnessId}`),
    }),
    startTurn: async (threadId, context, claimWake) => {
      if (!claimWake()) return null;
      const turnId = `turn-commentary-${++seqTurn}`;
      activeTurns.set(threadId, turnId);
      delivered.push({ threadId, context, turnId });
      return turnId;
    },
    activeTurn: (threadId) => activeTurns.get(threadId),
    isBlocked: (threadId) => blockedThreads.has(threadId),
    changed: () => {},
    diagnose: () => {},
  });

  try {
    const { room } = await host.create({
      defaultCwd: "/synthetic",
      members: [
        { kind: "harness", harnessId: "pi", handle: "a", displayName: "Alpha" },
        { kind: "harness", harnessId: "pi", handle: "b", displayName: "Beta" },
      ],
    });
    const [a, b] = room.members;

    // 1. Commentary-only without any @mention stays silent (no progress narration spam).
    await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", a!.memberId)} check status`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    activeTurns.delete(a!.threadId);
    host.turnCompleted(a!.threadId, delivered[0]!.turnId, () =>
      groupTurnFinal([{ type: "agentMessage", phase: "commentary", text: "Checking files..." }]),
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect((await host.read({ roomId: room.roomId })).messages).toHaveLength(1);
    expect(delivered).toHaveLength(1);

    // 2. Commentary-only mentioning an eligible active teammate rescues the relay.
    await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", a!.memberId)} hand off after tool`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(2));
    activeTurns.delete(a!.threadId);
    host.turnCompleted(a!.threadId, delivered[1]!.turnId, () =>
      groupTurnFinal([
        {
          type: "agentMessage",
          phase: "commentary",
          text: "改动已更新，请 @Beta 复核后合并。",
        },
      ]),
    );
    await vi.waitFor(() => expect(delivered).toHaveLength(3));
    expect(delivered[2]!.threadId).toBe(b!.threadId);
    expect(delivered[2]!.context).toContain("复核后合并");
    activeTurns.delete(b!.threadId);
    host.turnCompleted(b!.threadId, delivered[2]!.turnId, () => GROUP_NO_REPLY_MARKER);

    // 3. Commentary-only after a CLI group post in the same turn is NOT republished.
    await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", a!.memberId)} post via cli`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(4));
    await host.postFromCli(
      { roomId: room.roomId, content: "@Beta update via cli" },
      ["b"],
      a!.threadId,
    );
    await vi.waitFor(() => expect(delivered).toHaveLength(5));
    const countBeforeCliComplete = (await host.read({ roomId: room.roomId })).messages.length;
    activeTurns.delete(a!.threadId);
    host.turnCompleted(a!.threadId, delivered[3]!.turnId, () =>
      groupTurnFinal([
        {
          type: "agentMessage",
          phase: "commentary",
          text: "I'll notify @Beta via CLI now.",
        },
      ]),
    );
    // Serialize behind the room lock to confirm #complete has fully settled without posting.
    await host.update({ roomId: room.roomId, pinned: false });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect((await host.read({ roomId: room.roomId })).messages).toHaveLength(
      countBeforeCliComplete,
    );
    expect(delivered).toHaveLength(5);
    activeTurns.delete(b!.threadId);
    host.turnCompleted(b!.threadId, delivered[4]!.turnId, () => GROUP_NO_REPLY_MARKER);

    // 4. Commentary-only targeting a blocked teammate does not leak commentary into the timeline.
    blockedThreads.add(b!.threadId);
    await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", a!.memberId)} ping blocked beta`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(6));
    const countBeforeBlockedComplete = (await host.read({ roomId: room.roomId })).messages.length;
    activeTurns.delete(a!.threadId);
    host.turnCompleted(a!.threadId, delivered[5]!.turnId, () =>
      groupTurnFinal([
        {
          type: "agentMessage",
          phase: "commentary",
          text: "Waiting for @Beta once unblocked",
        },
      ]),
    );
    await host.update({ roomId: room.roomId, pinned: false });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect((await host.read({ roomId: room.roomId })).messages).toHaveLength(
      countBeforeBlockedComplete,
    );
  } finally {
    host.close();
  }
});

it("preserves prior substantive replies before trailing [[NO_REPLY]] while keeping pure silence, commentary suppression, and CLI post suppression intact", async () => {
  expect(
    groupTurnFinal([
      { type: "agentMessage", phase: "final_answer", text: "Root cause identified." },
      { type: "agentMessage", phase: "final_answer", text: GROUP_NO_REPLY_MARKER },
    ]),
  ).toEqual({ text: "Root cause identified.", trailingNoReply: true });

  expect(
    groupTurnFinal([
      { type: "agentMessage", text: "Preliminary summary" },
      { type: "agentMessage", phase: "final_answer", text: GROUP_NO_REPLY_MARKER },
    ]),
  ).toEqual({ text: "Preliminary summary", trailingNoReply: true });

  expect(
    groupTurnFinal([
      { type: "agentMessage", text: "Unphased reply" },
      { type: "agentMessage", text: `\`${GROUP_NO_REPLY_MARKER}\`` },
    ]),
  ).toEqual({ text: "Unphased reply", trailingNoReply: true });

  expect(
    groupTurnFinal([
      { type: "agentMessage", phase: "final_answer", text: GROUP_NO_REPLY_MARKER },
      { type: "agentMessage", phase: "final_answer", text: "Recovered answer" },
    ]),
  ).toEqual({ text: "Recovered answer" });

  expect(
    groupTurnFinal([
      { type: "agentMessage", phase: "commentary", text: "Checking @Beta status..." },
      { type: "agentMessage", phase: "final_answer", text: GROUP_NO_REPLY_MARKER },
    ]),
  ).toEqual({ text: GROUP_NO_REPLY_MARKER });

  expect(
    groupTurnFinal([{ type: "agentMessage", phase: "final_answer", text: GROUP_NO_REPLY_MARKER }]),
  ).toEqual({ text: GROUP_NO_REPLY_MARKER });

  const nativeTurnRef = {
    harnessId: harnessIdSchema.parse("pi"),
    nativeSessionId: "sess-trailing-nr",
    nativeTurnKey: "native-turn-trailing-nr",
    formatVersion: 1 as const,
  };
  const makeSnapshotTurn = (
    items: Array<{ phase?: "commentary" | "final_answer"; text: string }>,
  ) => ({
    nativeTurnRef,
    input: [{ type: "text" as const, text: "wake" }],
    items: items.map((entry, idx) => ({
      item: {
        type: "agentMessage" as const,
        itemId: hostItemIdSchema.parse(`item-nr-${idx}`),
        ...(entry.phase !== undefined ? { phase: entry.phase } : {}),
        text: entry.text,
      },
      outcome: { status: "succeeded" as const },
    })),
    outcome: { status: "succeeded" as const },
  });

  expect(
    groupSnapshotTurnFinal(
      makeSnapshotTurn([
        { phase: "final_answer", text: "Snapshot substantive answer" },
        { phase: "final_answer", text: GROUP_NO_REPLY_MARKER },
      ]),
    ),
  ).toEqual({ text: "Snapshot substantive answer", trailingNoReply: true });
  expect(
    groupSnapshotTurnFinal(
      makeSnapshotTurn([
        { text: "Snapshot unphased answer" },
        { phase: "final_answer", text: GROUP_NO_REPLY_MARKER },
      ]),
    ),
  ).toEqual({ text: "Snapshot unphased answer", trailingNoReply: true });
  expect(
    groupSnapshotTurnFinal(
      makeSnapshotTurn([
        { text: "Snapshot unphased answer" },
        { text: `\`${GROUP_NO_REPLY_MARKER}\`` },
      ]),
    ),
  ).toEqual({ text: "Snapshot unphased answer", trailingNoReply: true });
  expect(
    groupSnapshotTurnFinal(
      makeSnapshotTurn([
        { phase: "final_answer", text: GROUP_NO_REPLY_MARKER },
        { phase: "final_answer", text: "Snapshot recovered answer" },
      ]),
    ),
  ).toEqual({ text: "Snapshot recovered answer" });
  expect(
    groupSnapshotTurnFinal(
      makeSnapshotTurn([
        { phase: "commentary", text: "Inspecting @Beta..." },
        { phase: "final_answer", text: GROUP_NO_REPLY_MARKER },
      ]),
    ),
  ).toEqual({ text: GROUP_NO_REPLY_MARKER });
  expect(
    groupSnapshotTurnFinal(
      makeSnapshotTurn([{ phase: "final_answer", text: GROUP_NO_REPLY_MARKER }]),
    ),
  ).toEqual({ text: GROUP_NO_REPLY_MARKER });

  const recoveredFromSnapshot = await readExternalGroupFinalResult({
    turn: {
      id: "turn-snap-trailing-nr",
      status: "completed",
      items: [{ type: "userMessage", content: [{ type: "text", text: "wake" }] }],
    },
    steered: false,
    nativeTurnRef,
    readSnapshot: async () => ({
      ok: true,
      value: {
        nativeSessionRef: {
          harnessId: harnessIdSchema.parse("pi"),
          nativeSessionId: "sess-trailing-nr",
          formatVersion: 1,
        },
        turns: [
          makeSnapshotTurn([
            { text: "Snapshot substantive reply" },
            { phase: "final_answer", text: GROUP_NO_REPLY_MARKER },
          ]),
        ],
      },
    }),
  });
  expect(recoveredFromSnapshot).toEqual({
    text: "Snapshot substantive reply",
    trailingNoReply: true,
  });

  const fixture = createFixture();
  fixtures.push(fixture);
  await fixture.ready;

  const activeTurns = new Map<string, string>();
  const delivered: Array<{ threadId: string; context: string; turnId: string }> = [];
  let seqTurn = 0;
  const host = new GroupRoomHost({
    store: fixture.mappingStore,
    getRole: async () => null,
    getThread: async () => null,
    createThread: async ({ harnessId }) => ({
      threadId: hostThreadIdSchema.parse(`thread-trailing-nr-${++seqTurn}-${harnessId}`),
    }),
    startTurn: async (threadId, context, claimWake) => {
      if (!claimWake()) return null;
      const turnId = `turn-trailing-nr-${++seqTurn}`;
      activeTurns.set(threadId, turnId);
      delivered.push({ threadId, context, turnId });
      return turnId;
    },
    activeTurn: (threadId) => activeTurns.get(threadId),
    changed: () => {},
    diagnose: () => {},
  });

  try {
    const { room } = await host.create({
      defaultCwd: "/synthetic",
      members: [
        { kind: "harness", harnessId: "pi", handle: "a", displayName: "Alpha" },
        { kind: "harness", harnessId: "pi", handle: "b", displayName: "Beta" },
      ],
    });
    const [a] = room.members;

    // Without CLI post: substantive prior reply is published even if trailing item is [[NO_REPLY]].
    await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", a!.memberId)} investigate issue`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    activeTurns.delete(a!.threadId);
    host.turnCompleted(a!.threadId, delivered[0]!.turnId, () =>
      groupTurnFinal([
        { type: "agentMessage", text: "All 3 root causes found." },
        { type: "agentMessage", phase: "final_answer", text: GROUP_NO_REPLY_MARKER },
      ]),
    );
    await vi.waitFor(async () => {
      const messages = (await host.read({ roomId: room.roomId })).messages;
      expect(messages.some((m) => m.content === "All 3 root causes found.")).toBe(true);
    });

    // With CLI post: trailing [[NO_REPLY]] suppresses pre-CLI intermediate prose from republishing.
    await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", a!.memberId)} post via cli then silence`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(2));
    await host.postFromCli(
      { roomId: room.roomId, content: "Official CLI progress update" },
      [],
      a!.threadId,
    );
    activeTurns.delete(a!.threadId);
    host.turnCompleted(a!.threadId, delivered[1]!.turnId, () =>
      groupTurnFinal([
        { type: "agentMessage", text: "Let me check files first." },
        { type: "agentMessage", phase: "final_answer", text: GROUP_NO_REPLY_MARKER },
      ]),
    );
    await host.update({ roomId: room.roomId, pinned: false });
    await new Promise((resolve) => setTimeout(resolve, 40));
    const messagesAfterCli = (await host.read({ roomId: room.roomId })).messages;
    expect(messagesAfterCli.some((m) => m.content === "Official CLI progress update")).toBe(true);
    expect(messagesAfterCli.some((m) => m.content === "Let me check files first.")).toBe(false);
  } finally {
    host.close();
  }
});

it("tracks transient retry budgets per wake when two rooms share the same member Thread", async () => {
  const fixture = createFixture();
  fixtures.push(fixture);
  await fixture.ready;

  const sharedThreadId = hostThreadIdSchema.parse("shared-retry-thread");
  const activeTurns = new Map<string, string>();
  const delivered: Array<{ context: string; turnId: string }> = [];
  let seqTurn = 0;
  let roomBFailedOnce = false;

  const host = new GroupRoomHost({
    store: fixture.mappingStore,
    getRole: async () => null,
    getThread: async (threadId) =>
      threadId === sharedThreadId
        ? { threadId: sharedThreadId, harnessId: harnessIdSchema.parse("pi") }
        : null,
    createThread: async () => ({ threadId: sharedThreadId }),
    startTurn: async (_threadId, context, claimWake) => {
      if (context.includes("room-a-always-fail")) {
        // Pre-send failure so wake A exhausts its own retry budget and gets dropped.
        throw new Error("room A transient pre-send failure");
      }
      if (context.includes("room-b-fail-once") && !roomBFailedOnce) {
        roomBFailedOnce = true;
        throw new Error("room B transient pre-send failure");
      }
      if (!claimWake()) return null;
      const turnId = `turn-shared-${++seqTurn}`;
      delivered.push({ context, turnId });
      return turnId;
    },
    activeTurn: (threadId) => activeTurns.get(threadId),
    transientRetryDelaysMs: [10],
    changed: () => {},
    diagnose: () => {},
  });

  try {
    const { room: roomA } = await host.create({
      title: "Room A",
      defaultCwd: "/synthetic",
      members: [{ kind: "existing", threadId: sharedThreadId, handle: "a", displayName: "Shared" }],
    });
    const { room: roomB } = await host.create({
      title: "Room B",
      defaultCwd: "/synthetic",
      members: [{ kind: "existing", threadId: sharedThreadId, handle: "b", displayName: "Shared" }],
    });
    const memberA = roomA.members[0]!;
    const memberB = roomB.members[0]!;

    // Hold the shared Thread busy so both wakes enqueue into the same thread's pending map.
    activeTurns.set(sharedThreadId, "external-busy-turn");
    await host.post({
      roomId: roomA.roomId,
      content: `${formatGroupMemberMentionLink("Shared", memberA.memberId)} room-a-always-fail`,
    });
    await host.post({
      roomId: roomB.roomId,
      content: `${formatGroupMemberMentionLink("Shared", memberB.memberId)} room-b-fail-once`,
    });

    // Release busy state: wake A exhausts its 1 retry and drops, while wake B still gets its own
    // retry budget and delivers cleanly on its second attempt.
    activeTurns.delete(sharedThreadId);
    host.threadIdle(sharedThreadId);
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    expect(delivered[0]!.context).toContain("room-b-fail-once");
  } finally {
    host.close();
  }
});

it("supports workbench mode: zero-broadcast delivery, goal updates, seat context reset, dispatch/status/wait/explain, and atomic stop", async () => {
  const fixture = createFixture();
  fixtures.push(fixture);
  await fixture.ready;

  const activeTurns = new Map<string, string>();
  const delivered: Array<{ threadId: string; turnId: string; context: string }> = [];
  const cancelCalls: Array<{ threadId: string; turnId?: string }> = [];
  const createdThreads: Array<{ threadId: string; cwd: string; permissionModeId?: string }> = [];
  let seq = 0;

  const host = new GroupRoomHost({
    store: fixture.mappingStore,
    getRole: async () => null,
    getThread: async () => null,
    createThread: async ({ harnessId, cwd, permissionModeId }) => {
      const threadId = hostThreadIdSchema.parse(`wb-thread-${++seq}-${harnessId}`);
      createdThreads.push({ threadId, cwd, ...(permissionModeId ? { permissionModeId } : {}) });
      return { threadId };
    },
    startTurn: async (threadId, context, claimWake) => {
      if (!claimWake()) return null;
      const turnId = `wb-turn-${++seq}`;
      activeTurns.set(threadId, turnId);
      delivered.push({ threadId, turnId, context });
      return turnId;
    },
    activeTurn: (threadId) => activeTurns.get(threadId),
    cancelTurn: async (threadId, turnId) => {
      cancelCalls.push({ threadId, ...(turnId !== undefined ? { turnId } : {}) });
      const liveTurn = activeTurns.get(threadId);
      if (turnId !== undefined && liveTurn !== turnId) return false;
      activeTurns.delete(threadId);
      host.releaseFlights((id) => id === threadId);
      return true;
    },
    changed: () => {},
    diagnose: () => {},
  });

  try {
    const { room } = await host.create({
      title: "Release Workbench",
      mode: "workbench",
      defaultCwd: "/synthetic",
      members: [
        { kind: "harness", harnessId: "pi", handle: "lead", displayName: "Lead" },
        { kind: "harness", harnessId: "pi", handle: "alpha", displayName: "Alpha" },
        { kind: "harness", harnessId: "pi", handle: "beta", displayName: "Beta" },
      ],
    });
    expect(room.mode).toBe("workbench");
    const [lead, alpha, beta] = room.members;
    // Workbench auto-appoints the first member as Lead and routes unmentioned messages to them.
    expect(room.leaderMemberId).toBe(lead!.memberId);
    expect(room.unmentionedMemberId).toBe(lead!.memberId);

    // Human talks to Lead in public chat -> Lead wakes up.
    await host.post({
      roomId: room.roomId,
      content: "Have Alpha calculate 1+1 and 2+2, and Beta calculate 3+3",
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    expect(delivered[0]!.threadId).toBe(lead!.threadId);
    expect(delivered[0]!.context).toContain("Lead-Worker mode");

    // Lead dispatches task 1 to Alpha (background internal + auto fresh context) and task 2 to Alpha (queued FIFO),
    // plus task 3 in parallel to Beta.
    const d1 = await host.dispatchFromCli(
      {
        roomId: room.roomId,
        memberHandle: "alpha",
        content: "Compute 1+1",
        taskSummary: "Compute 1+1",
      },
      lead!.threadId,
    );
    expect(d1.queued).toBe(false);
    expect(d1.resetApplied).toBe(true);
    expect(d1.message.channel).toBe("internal");
    expect(d1.message.kind).toBe("dispatch");
    expect(d1.message.dispatchId).toBe(d1.dispatchId);
    expect(d1.member.threadId).not.toBe(alpha!.threadId);
    const alphaThread1 = d1.member.threadId;

    await vi.waitFor(() => expect(delivered).toHaveLength(2));
    expect(delivered[1]!.threadId).toBe(alphaThread1);
    expect(delivered[1]!.context).toContain("Compute 1+1");

    // Dispatch a second task to busy Alpha -> queues FIFO without interrupting or resetting alphaThread1.
    const d2 = await host.dispatchFromCli(
      {
        roomId: room.roomId,
        memberHandle: "alpha",
        content: "Compute 2+2",
        taskSummary: "Compute 2+2",
      },
      lead!.threadId,
    );
    expect(d2.queued).toBe(true);
    expect(d2.queuePosition).toBe(1);
    expect(d2.resetApplied).toBe(false);
    expect(d2.message.channel).toBe("internal");

    // Dispatch in parallel to Beta -> runs concurrently with Alpha.
    const d3 = await host.dispatchFromCli(
      {
        roomId: room.roomId,
        memberHandle: "beta",
        content: "Compute 3+3",
        taskSummary: "Compute 3+3",
      },
      lead!.threadId,
    );
    expect(d3.queued).toBe(false);
    expect(d3.resetApplied).toBe(true);
    const betaThread1 = d3.member.threadId;

    await vi.waitFor(() => expect(delivered).toHaveLength(3));
    expect(delivered[2]!.threadId).toBe(betaThread1);
    expect(delivered[2]!.context).toContain("Compute 3+3");
    expect(delivered[2]!.context).not.toContain("Compute 1+1");

    // Status exposes queuedDispatchCount and activeDispatches.
    const statusMid = await host.statusFromCli({ roomId: room.roomId }, lead!.threadId);
    expect(statusMid.members.find((m) => m.memberId === alpha!.memberId)?.queuedDispatchCount).toBe(
      1,
    );
    expect(statusMid.activeDispatches?.map((d) => d.status)).toEqual([
      "running",
      "queued",
      "running",
    ]);

    // Lead calls wait --all to collect all 3 background reports in one batch without duplicate Lead wakes.
    const waitAllPromise = host.waitFromCli(
      { roomId: room.roomId, all: true, timeoutMs: 5_000 },
      lead!.threadId,
    );

    // Complete Alpha's task 1 -> host writes private internal report and auto-promotes queued task 2 on a fresh thread.
    activeTurns.delete(alphaThread1);
    host.turnCompleted(alphaThread1, delivered[1]!.turnId, () => "1 + 1 = 2");

    await vi.waitFor(() => expect(delivered).toHaveLength(4));
    const alphaThread2 = delivered[3]!.threadId;
    expect(alphaThread2).not.toBe(alphaThread1);
    expect(delivered[3]!.context).toContain("Compute 2+2");
    expect(delivered[3]!.context).not.toContain("Compute 1+1");

    // Complete Beta's task 3 and Alpha's task 2.
    activeTurns.delete(betaThread1);
    host.turnCompleted(betaThread1, delivered[2]!.turnId, () => "3 + 3 = 6");
    activeTurns.delete(alphaThread2);
    host.turnCompleted(alphaThread2, delivered[3]!.turnId, () => "2 + 2 = 4");

    const waitAllRes = await waitAllPromise;
    expect(waitAllRes.matched).toBe(true);
    expect(waitAllRes.reason).toBe("completed");
    expect(waitAllRes.completedDispatches).toHaveLength(3);
    expect(waitAllRes.completedDispatches?.map((d) => d.reply?.content)).toEqual([
      "1 + 1 = 2",
      "2 + 2 = 4",
      "3 + 3 = 6",
    ]);

    // Complete Lead's turn with final synthesized public report; Lead must NOT be re-woken for already-consumed reports.
    activeTurns.delete(lead!.threadId);
    host.turnCompleted(lead!.threadId, delivered[0]!.turnId, () => "Summary: 2, 4, 6.");
    await new Promise((r) => setTimeout(r, 40));
    expect(delivered).toHaveLength(4);

    // Public messages contain only Human question + Lead summary; internal messages hold dispatches & reports.
    const { messages } = await host.read({ roomId: room.roomId });
    const publicMsgs = messages.filter((m) => m.channel !== "internal");
    const internalMsgs = messages.filter((m) => m.channel === "internal");
    expect(publicMsgs.map((m) => m.content)).toEqual([
      "Have Alpha calculate 1+1 and 2+2, and Beta calculate 3+3",
      "Summary: 2, 4, 6.",
    ]);
    expect(internalMsgs.filter((m) => m.kind === "dispatch")).toHaveLength(3);
    expect(internalMsgs.filter((m) => m.kind === "report")).toHaveLength(3);

    // Explicit seat reset preserves cwd and explain records dispatch lifecycle decisions.
    const resetRes = await host.resetMember({ roomId: room.roomId, memberId: beta!.memberId });
    expect(resetRes.previousThreadId).toBe(betaThread1);
    expect(resetRes.member.threadId).not.toBe(betaThread1);
    expect(createdThreads.find((t) => t.threadId === resetRes.member.threadId)?.cwd).toBe(
      "/synthetic",
    );

    // Default atomic stop() cancels all active member turns and passes captured turnIds.
    const dStopA = await host.dispatchFromCli({
      roomId: room.roomId,
      memberHandle: "alpha",
      content: "Long work A",
      freshContext: false,
    });
    const dStopB = await host.dispatchFromCli({
      roomId: room.roomId,
      memberHandle: "beta",
      content: "Long work B",
      freshContext: false,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(6));
    const stopTurnA = delivered[4]!;
    const stopTurnB = delivered[5]!;
    const stopRes = await host.stop({ roomId: room.roomId });
    expect(new Set(stopRes.cancelledMemberIds)).toEqual(new Set([alpha!.memberId, beta!.memberId]));
    expect(activeTurns.get(stopTurnA.threadId)).toBeUndefined();
    expect(activeTurns.get(stopTurnB.threadId)).toBeUndefined();
    expect(cancelCalls).toEqual(
      expect.arrayContaining([
        { threadId: stopTurnA.threadId, turnId: stopTurnA.turnId },
        { threadId: stopTurnB.threadId, turnId: stopTurnB.turnId },
      ]),
    );
    expect(dStopA.dispatchId).not.toBe(dStopB.dispatchId);

    const explained = await host.explain({ roomId: room.roomId });
    expect(explained.mode).toBe("workbench");
    expect(
      explained.decisions.some((d) => d.action === "queued" && d.reasonCode === "dispatch_queued"),
    ).toBe(true);
    expect(
      explained.decisions.some(
        (d) => d.action === "awakened" && d.reasonCode === "dispatch_dequeued",
      ),
    ).toBe(true);
  } finally {
    host.close();
  }
});

it("workbench dispatch queue: skips stale/failing queued items, enforces hop/relay prechecks without resetting, protects terminal records after stop, isolates internal dispatches from public wakes, and reports accurate wait --all termination", async () => {
  const fixture = createFixture();
  fixtures.push(fixture);
  await fixture.ready;

  const activeTurns = new Map<string, string>();
  const delivered: Array<{ threadId: string; turnId: string; context: string }> = [];
  let seq = 0;
  let failNextCreateThread = false;

  const host = new GroupRoomHost({
    store: fixture.mappingStore,
    getRole: async () => null,
    getThread: async () => null,
    createThread: async ({ harnessId }) => {
      if (failNextCreateThread) {
        failNextCreateThread = false;
        throw new Error("simulated thread creation failure");
      }
      return {
        threadId: hostThreadIdSchema.parse(`wb-reg-thread-${++seq}-${harnessId}`),
      };
    },
    startTurn: async (threadId, context, claimWake) => {
      if (!claimWake()) return null;
      const turnId = `wb-reg-turn-${++seq}`;
      activeTurns.set(threadId, turnId);
      delivered.push({ threadId, turnId, context });
      return turnId;
    },
    activeTurn: (threadId) => activeTurns.get(threadId),
    changed: () => {},
    diagnose: () => {},
  });

  try {
    const { room } = await host.create({
      title: "Workbench Regression",
      mode: "workbench",
      defaultCwd: "/synthetic",
      maxAgentHops: 1,
      members: [
        { kind: "harness", harnessId: "pi", handle: "lead", displayName: "Lead" },
        { kind: "harness", harnessId: "pi", handle: "alpha", displayName: "Alpha" },
        { kind: "harness", harnessId: "pi", handle: "beta", displayName: "Beta" },
      ],
    });
    const [lead, alpha, beta] = room.members;

    // 1. P1-2 & P2-8: relayPaused precheck must NOT reset target member or hang wait.
    await host.update({ roomId: room.roomId, relayPaused: true });
    const alphaBeforeSuppressed = (await host.get({ roomId: room.roomId })).room!.members.find(
      (m) => m.memberId === alpha!.memberId,
    )!;
    const suppressed = await host.dispatchFromCli(
      {
        roomId: room.roomId,
        memberHandle: "alpha",
        content: "Should be suppressed without reset",
        taskSummary: "Suppressed task",
        freshContext: true,
      },
      lead!.threadId,
    );
    expect(suppressed.resetApplied).toBe(false);
    expect(suppressed.awakenedMemberIds).toEqual([]);
    expect(suppressed.member.threadId).toBe(alphaBeforeSuppressed.threadId);
    expect(suppressed.member.currentTask).toBeUndefined();
    const waitSuppressed = await host.waitFromCli(
      { roomId: room.roomId, dispatchId: suppressed.dispatchId, timeoutMs: 200 },
      lead!.threadId,
    );
    expect(waitSuppressed.matched).toBe(false);
    expect(waitSuppressed.timedOut).toBe(false);
    expect(waitSuppressed.reason).toBe("room_stopped");
    await host.update({ roomId: room.roomId, relayPaused: false });

    // 2. P1-1: Stale queued hop>0 item and failing freshContext reset must NOT stall subsequent queued items.
    await host.post({ roomId: room.roomId, content: "Kick off Lead" });
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    const leadTurn = delivered[0]!;

    const dRunning = await host.dispatchFromCli(
      {
        roomId: room.roomId,
        memberHandle: "alpha",
        content: "Task 1 running",
        taskSummary: "Task 1",
        freshContext: false,
      },
      lead!.threadId,
    );
    await vi.waitFor(() => expect(delivered).toHaveLength(2));
    const alphaTurn1 = delivered[1]!;

    // Queue a hop=1 dispatch behind Task 1, then invalidate its relayGeneration via relayPaused toggle.
    const dStale = await host.dispatchFromCli(
      {
        roomId: room.roomId,
        memberHandle: "alpha",
        content: "Task 2 stale relay",
        taskSummary: "Task 2",
      },
      lead!.threadId,
    );
    expect(dStale.queued).toBe(true);
    await host.update({ roomId: room.roomId, relayPaused: true });
    await host.update({ roomId: room.roomId, relayPaused: false });

    // Queue a hop=0 dispatch whose freshContext reset will throw, followed by a valid hop=0 dispatch.
    const dFailReset = await host.dispatchFromCli({
      roomId: room.roomId,
      memberHandle: "alpha",
      content: "Task 3 failing reset",
      taskSummary: "Task 3",
      freshContext: true,
    });
    const dRecover = await host.dispatchFromCli({
      roomId: room.roomId,
      memberHandle: "alpha",
      content: "Task 4 should still promote",
      taskSummary: "Task 4",
      freshContext: false,
    });
    expect(dFailReset.queued).toBe(true);
    expect(dRecover.queued).toBe(true);

    failNextCreateThread = true;
    activeTurns.delete(alphaTurn1.threadId);
    host.turnCompleted(alphaTurn1.threadId, alphaTurn1.turnId, () => "Task 1 done");

    // Queue loop must skip dStale (stopped), mark dFailReset (failed), and promote dRecover!
    await vi.waitFor(() => expect(delivered).toHaveLength(3));
    expect(delivered[2]!.context).toContain("Task 4 should still promote");
    const waitStale = await host.waitFromCli({
      roomId: room.roomId,
      dispatchId: dStale.dispatchId,
      timeoutMs: 200,
    });
    expect(waitStale).toMatchObject({ matched: false, reason: "room_stopped" });
    const waitFailed = await host.waitFromCli({
      roomId: room.roomId,
      dispatchId: dFailReset.dispatchId,
      timeoutMs: 200,
    });
    expect(waitFailed).toMatchObject({ matched: false, reason: "failed" });

    // Complete Task 4.
    const alphaTurn4 = delivered[2]!;
    activeTurns.delete(alphaTurn4.threadId);
    host.turnCompleted(alphaTurn4.threadId, alphaTurn4.turnId, () => "Task 4 done");
    const waitRecovered = await host.waitFromCli({
      roomId: room.roomId,
      dispatchId: dRecover.dispatchId,
      timeoutMs: 2_000,
    });
    expect(waitRecovered).toMatchObject({
      matched: true,
      reason: "completed",
      latestMessage: { content: "Task 4 done" },
    });

    // 3. P1-4: Public @mention wake must NOT leak queued internal/dispatch payloads, and the queued
    // dispatch must still run afterwards.
    activeTurns.delete(leadTurn.threadId);
    host.turnCompleted(leadTurn.threadId, leadTurn.turnId, () => "Lead round 1 wrapped");
    await vi.waitFor(async () =>
      expect((await host.read({ roomId: room.roomId })).messages.at(-1)?.content).toBe(
        "Lead round 1 wrapped",
      ),
    );
    await host.post({ roomId: room.roomId, content: "Round 2 start" });
    await vi.waitFor(() => expect(delivered).toHaveLength(4));
    const leadTurn2 = delivered[3]!;

    // Busy Beta with Task A, queue SECRET internal dispatch Task B, then human publicly @Beta.
    const dBetaA = await host.dispatchFromCli(
      {
        roomId: room.roomId,
        memberHandle: "beta",
        content: "Beta Task A",
        freshContext: false,
      },
      lead!.threadId,
    );
    await vi.waitFor(() => expect(delivered).toHaveLength(5));
    const betaTurnA = delivered[4]!;

    const dBetaSecret = await host.dispatchFromCli(
      {
        roomId: room.roomId,
        memberHandle: "beta",
        content: "SECRET QUEUED INTERNAL PAYLOAD",
        freshContext: false,
      },
      lead!.threadId,
    );
    expect(dBetaSecret.queued).toBe(true);

    // Human mentions @Beta publicly while Beta is busy -> wakes Beta via normal public wake first.
    await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Beta", beta!.memberId)} public check-in`,
    });
    activeTurns.delete(betaTurnA.threadId);
    host.turnCompleted(betaTurnA.threadId, betaTurnA.turnId, () => "Beta A done");

    await vi.waitFor(() => expect(delivered).toHaveLength(6));
    const betaPublicTurn = delivered[5]!;
    expect(betaPublicTurn.context).toContain("public check-in");
    expect(betaPublicTurn.context).not.toContain("SECRET QUEUED INTERNAL PAYLOAD");

    // Completing Beta's public turn must now dequeue and deliver the queued internal dispatch.
    activeTurns.delete(betaPublicTurn.threadId);
    host.turnCompleted(betaPublicTurn.threadId, betaPublicTurn.turnId, () => "Public ack");
    await vi.waitFor(() => expect(delivered).toHaveLength(7));
    expect(delivered[6]!.context).toContain("SECRET QUEUED INTERNAL PAYLOAD");

    // 4. P1-3 & P2-9: Stopping the room marks active dispatch terminal ("stopped"), a late
    // turnCompleted must NOT overwrite it back to "completed" or append a ghost report, and
    // wait --all / wait dispatchIds returns matched: false when nothing completed.
    const betaSecretTurn = delivered[6]!;
    const msgCountBeforeStop = (await host.read({ roomId: room.roomId })).messages.length;
    await host.stop({ roomId: room.roomId, cancelActiveTurns: false });

    activeTurns.delete(betaSecretTurn.threadId);
    host.turnCompleted(betaSecretTurn.threadId, betaSecretTurn.turnId, () => "Ghost late output");
    await new Promise((r) => setTimeout(r, 40));

    const msgsAfterGhost = (await host.read({ roomId: room.roomId })).messages;
    expect(msgsAfterGhost.length).toBe(msgCountBeforeStop);
    expect(msgsAfterGhost.some((m) => m.content === "Ghost late output")).toBe(false);

    const waitStoppedSingle = await host.waitFromCli({
      roomId: room.roomId,
      dispatchId: dBetaSecret.dispatchId,
      timeoutMs: 200,
    });
    expect(waitStoppedSingle).toMatchObject({
      matched: false,
      timedOut: false,
      reason: "room_stopped",
    });

    const waitStoppedBatch = await host.waitFromCli({
      roomId: room.roomId,
      dispatchIds: [dBetaSecret.dispatchId],
      timeoutMs: 200,
    });
    expect(waitStoppedBatch).toMatchObject({
      matched: false,
      timedOut: false,
      reason: "room_stopped",
    });

    // Multi-slice dispatchIds wait preserves an already-completed dispatch alongside another record.
    const waitMixedBatch = await host.waitFromCli({
      roomId: room.roomId,
      dispatchIds: [dBetaA.dispatchId, dBetaSecret.dispatchId],
      timeoutMs: 200,
    });
    expect(waitMixedBatch.matched).toBe(true);
    expect(waitMixedBatch.reason).toBe("completed");
    expect(waitMixedBatch.completedDispatches?.map((r) => [r.dispatchId, r.status])).toEqual([
      [dBetaA.dispatchId, "completed"],
      [dBetaSecret.dispatchId, "stopped"],
    ]);

    // Explicit wait({ all: true }) when all tracked dispatches are stopped -> matched: false, reason: "room_stopped".
    activeTurns.delete(leadTurn2.threadId);
    host.releaseFlights((id) => id === leadTurn2.threadId);
    await host.update({ roomId: room.roomId, relayPaused: false });
    await host.post({ roomId: room.roomId, content: "Round 3 all-stopped" });
    await vi.waitFor(() => expect(delivered).toHaveLength(8));
    const leadTurn3 = delivered[7]!;
    await host.dispatchFromCli(
      {
        roomId: room.roomId,
        memberHandle: "alpha",
        content: "Will be stopped",
        freshContext: false,
      },
      lead!.threadId,
    );
    await vi.waitFor(() => expect(delivered).toHaveLength(9));
    const waitAllStoppedPromise = host.waitFromCli(
      { roomId: room.roomId, all: true, timeoutMs: 2_000 },
      lead!.threadId,
    );
    await host.stop({ roomId: room.roomId, cancelActiveTurns: false });
    const waitAllStopped = await waitAllStoppedPromise;
    expect(waitAllStopped).toMatchObject({
      matched: false,
      timedOut: false,
      reason: "room_stopped",
    });
    activeTurns.delete(delivered[8]!.threadId);
    host.releaseFlights((id) => id === delivered[8]!.threadId);
    activeTurns.delete(leadTurn3.threadId);
    host.releaseFlights((id) => id === leadTurn3.threadId);

    // Explicit wait({ all: true }) with one completed and one running, then stop() -> returns both.
    await host.update({ roomId: room.roomId, relayPaused: false });
    await host.post({ roomId: room.roomId, content: "Round 4 mixed all" });
    await vi.waitFor(() => expect(delivered).toHaveLength(10));
    const leadTurn4 = delivered[9]!;
    const dMixDone = await host.dispatchFromCli(
      { roomId: room.roomId, memberHandle: "alpha", content: "Mix done", freshContext: false },
      lead!.threadId,
    );
    const dMixStop = await host.dispatchFromCli(
      { roomId: room.roomId, memberHandle: "beta", content: "Mix stop", freshContext: false },
      lead!.threadId,
    );
    await vi.waitFor(() => expect(delivered).toHaveLength(12));
    activeTurns.delete(delivered[10]!.threadId);
    host.turnCompleted(delivered[10]!.threadId, delivered[10]!.turnId, () => "Mix done reply");
    await vi.waitFor(async () => {
      const st = await host.statusFromCli({ roomId: room.roomId }, lead!.threadId);
      expect(st.activeDispatches?.find((d) => d.dispatchId === dMixDone.dispatchId)?.status).toBe(
        "completed",
      );
    });
    const waitAllMixedPromise = host.waitFromCli(
      { roomId: room.roomId, all: true, timeoutMs: 2_000 },
      lead!.threadId,
    );
    await host.stop({ roomId: room.roomId, cancelActiveTurns: false });
    const waitAllMixed = await waitAllMixedPromise;
    expect(waitAllMixed.matched).toBe(true);
    expect(waitAllMixed.reason).toBe("completed");
    expect(waitAllMixed.completedDispatches?.map((r) => [r.dispatchId, r.status])).toEqual([
      [dMixDone.dispatchId, "completed"],
      [dMixStop.dispatchId, "stopped"],
    ]);
    activeTurns.delete(delivered[11]!.threadId);
    activeTurns.delete(leadTurn4.threadId);
    expect(dRunning.dispatchId).toMatch(/^D-\d+$/u);
  } finally {
    host.close();
  }
});

it("workbench edge hardening: preserves waited terminals, rejects unknown dispatchIds, scopes waiter suppression, isolates cross-room flights, retries room reads, settles report errors, and preserves reset settings/worktree isolation", async () => {
  const fixture = createFixture();
  fixtures.push(fixture);
  await fixture.ready;

  const activeTurns = new Map<string, string>();
  const delivered: Array<{ threadId: string; turnId: string; context: string }> = [];
  let holdStartTurnForThread: string | undefined;
  let releaseHeldStartTurn: (() => void) | undefined;
  let heldStartTurnEntered: (() => void) | undefined;
  const createdConfigs: Array<{
    threadId: string;
    cwd: string;
    model?: string;
    thinkingOptionId?: string;
    permissionModeId?: string;
  }> = [];
  let seq = 0;
  let failNextAppendMessage = false;
  let failNextSaveRoom = false;
  let failNextGetRoomCount = 0;

  const baseStore = fixture.mappingStore;
  const wrappedStore = {
    listGroupRooms: () => baseStore.listGroupRooms(),
    getGroupRoom: async (roomId: string) => {
      if (failNextGetRoomCount > 0) {
        failNextGetRoomCount -= 1;
        throw new Error("transient room read error");
      }
      return baseStore.getGroupRoom(roomId);
    },
    saveGroupRoom: async (room: Parameters<typeof baseStore.saveGroupRoom>[0]) => {
      if (failNextSaveRoom) {
        failNextSaveRoom = false;
        throw new Error("simulated save failure");
      }
      return baseStore.saveGroupRoom(room);
    },
    deleteGroupRoom: (roomId: string) => baseStore.deleteGroupRoom(roomId),
    appendGroupMessage: async (message: Parameters<typeof baseStore.appendGroupMessage>[0]) => {
      if (failNextAppendMessage) {
        failNextAppendMessage = false;
        throw new Error("simulated append failure");
      }
      return baseStore.appendGroupMessage(message);
    },
    readGroupMessages: (
      roomId: string,
      options?: Parameters<typeof baseStore.readGroupMessages>[1],
    ) => baseStore.readGroupMessages(roomId, options),
    readGroupMemory: (roomId: string) => baseStore.readGroupMemory(roomId),
    writeGroupMemory: (roomId: string, content: string) =>
      baseStore.writeGroupMemory(roomId, content),
  };

  const host = new GroupRoomHost({
    store: wrappedStore,
    getRole: async () => null,
    getThread: async (id) => ({ threadId: id, harnessId: "pi" }),
    createThread: async ({ harnessId, cwd, model, thinkingOptionId, permissionModeId }) => {
      const threadId = hostThreadIdSchema.parse(`wb-hard-thread-${++seq}-${harnessId}`);
      createdConfigs.push({
        threadId,
        cwd,
        ...(model ? { model } : {}),
        ...(thinkingOptionId ? { thinkingOptionId } : {}),
        ...(permissionModeId ? { permissionModeId } : {}),
      });
      return { threadId };
    },
    startTurn: async (threadId, context, claimWake) => {
      if (holdStartTurnForThread === threadId) {
        holdStartTurnForThread = undefined;
        await new Promise<void>((resolve) => {
          releaseHeldStartTurn = resolve;
          heldStartTurnEntered?.();
        });
      }
      if (!claimWake()) return null;
      const turnId = `wb-hard-turn-${++seq}`;
      activeTurns.set(threadId, turnId);
      delivered.push({ threadId, turnId, context });
      return turnId;
    },
    activeTurn: (threadId) => activeTurns.get(threadId),
    changed: () => {},
    diagnose: () => {},
  });

  try {
    const validWorktreeDir = fixture.mappingStoreDirectory;
    const { room } = await host.create({
      title: "Hardening Workbench",
      mode: "workbench",
      defaultCwd: validWorktreeDir,
      members: [
        {
          kind: "harness",
          harnessId: "pi",
          handle: "lead",
          displayName: "Lead",
        },
        {
          kind: "harness",
          harnessId: "pi",
          handle: "alpha",
          displayName: "Alpha",
          model: "gpt-5.4",
          thinkingOptionId: "high",
          permissionModeId: "read-only",
        },
        {
          kind: "harness",
          harnessId: "pi",
          handle: "beta",
          displayName: "Beta",
        },
      ],
    });
    const [lead, alpha, beta] = room.members;

    // 1. Reset preserves explicit model, thinkingOptionId, permissionModeId and valid worktree cwd
    //    distinct from room.defaultCwd.
    const alphaWorktreeDir = path.join(fixture.mappingStoreDirectory, "alpha-worktree");
    mkdirSync(alphaWorktreeDir, { recursive: true });
    const savedBeforeWt = (await baseStore.getGroupRoom(room.roomId))!;
    const alphaRef = savedBeforeWt.members.find((m) => m.memberId === alpha!.memberId)!;
    alphaRef.worktree = { path: alphaWorktreeDir, branch: "feat/alpha" };
    await baseStore.saveGroupRoom(savedBeforeWt);

    const resetOk = await host.resetMember({ roomId: room.roomId, memberId: alpha!.memberId });
    const resetCfg = createdConfigs.find((c) => c.threadId === resetOk.member.threadId);
    expect(resetCfg?.cwd).toBe(alphaWorktreeDir);
    expect(resetCfg?.cwd).not.toBe(validWorktreeDir);
    expect(resetCfg).toMatchObject({
      cwd: alphaWorktreeDir,
      model: "gpt-5.4",
      thinkingOptionId: "high",
      permissionModeId: "read-only",
    });

    // 2. Missing worktree directory must fail reset explicitly (never silently fall back to room.defaultCwd).
    const withMissingWt = (await baseStore.getGroupRoom(room.roomId))!;
    withMissingWt.members.find((m) => m.memberId === alpha!.memberId)!.worktree = {
      path: path.join(validWorktreeDir, "does-not-exist-worktree"),
      branch: "feat/missing",
    };
    await baseStore.saveGroupRoom(withMissingWt);
    await expect(
      host.resetMember({ roomId: room.roomId, memberId: alpha!.memberId }),
    ).rejects.toThrow(/worktree directory is missing/u);
    // Restore valid worktree for subsequent checks.
    const restoreWt = (await baseStore.getGroupRoom(room.roomId))!;
    delete restoreWt.members.find((m) => m.memberId === alpha!.memberId)!.worktree;
    await baseStore.saveGroupRoom(restoreWt);

    // 3. Failed reset persistence on Beta with an unclaimed dispatch must preserve old binding and run original dispatch on old Thread.
    const releaseBetaPause = await host.beginGroupHandoffGuard({
      sourceThreadId: beta!.threadId,
      rebindGroupMembers: true,
    });
    const dHold = await host.dispatchFromCli({
      roomId: room.roomId,
      memberHandle: "beta",
      taskSummary: "Hold beta busy",
      content: "Hold beta busy",
      freshContext: false,
    });
    expect(delivered).toHaveLength(0);
    failNextSaveRoom = true;
    await expect(
      host.resetMember({ roomId: room.roomId, memberId: beta!.memberId }),
    ).rejects.toThrow(/previous binding preserved/u);
    expect(
      (await baseStore.getGroupRoom(room.roomId))!.members.find(
        (m) => m.memberId === beta!.memberId,
      )!.threadId,
    ).toBe(beta!.threadId);
    const messagesAfterFailedReset = await baseStore.readGroupMessages(room.roomId);
    expect(
      messagesAfterFailedReset.messages.some((m) =>
        m.content.includes("Beta context reset (fresh session started)"),
      ),
    ).toBe(false);
    releaseBetaPause();
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    const betaHoldTurn = delivered[0]!;
    expect(betaHoldTurn.threadId).toBe(beta!.threadId);
    expect(betaHoldTurn.context).toContain("Hold beta busy");

    const dQueuedBeforeFailReset = await host.dispatchFromCli({
      roomId: room.roomId,
      memberHandle: "beta",
      content: "Queued behind hold",
      freshContext: false,
    });
    expect(dQueuedBeforeFailReset.queued).toBe(true);

    // 4. Transient room read failure during queue promotion retries and still promotes queued dispatch.
    failNextGetRoomCount = 1;
    activeTurns.delete(betaHoldTurn.threadId);
    host.turnCompleted(betaHoldTurn.threadId, betaHoldTurn.turnId, () => "[[NO_REPLY]]");
    await vi.waitFor(() => expect(delivered).toHaveLength(2), { timeout: 2_000 });
    expect(delivered[1]!.context).toContain("Queued behind hold");
    expect(
      (await baseStore.getGroupRoom(room.roomId))!.members.find(
        (m) => m.memberId === beta!.memberId,
      )!.currentTask,
    ).toBe("Queued behind hold");
    const betaQueuedTurn = delivered[1]!;

    // 5. Report append failure settles dispatch as failed (both public and internal paths) so waiters don't hang until timeout.
    const waitFailPromise = host.waitFromCli({
      roomId: room.roomId,
      dispatchId: dQueuedBeforeFailReset.dispatchId,
      timeoutMs: 2_000,
    });
    failNextAppendMessage = true;
    activeTurns.delete(betaQueuedTurn.threadId);
    host.turnCompleted(betaQueuedTurn.threadId, betaQueuedTurn.turnId, () => "Reply fails to save");
    const waitFailRes = await waitFailPromise;
    expect(waitFailRes).toMatchObject({
      matched: false,
      timedOut: false,
      reason: "failed",
    });

    const deliveredBeforeInternalFail = delivered.length;
    const dInternalReportFail = await host.dispatchFromCli(
      {
        roomId: room.roomId,
        memberHandle: "beta",
        content: "Internal report append fails",
        freshContext: false,
      },
      lead!.threadId,
    );
    await vi.waitFor(() => expect(delivered).toHaveLength(deliveredBeforeInternalFail + 1));
    const internalFailTurn = delivered[deliveredBeforeInternalFail]!;
    const waitInternalFailPromise = host.waitFromCli(
      {
        roomId: room.roomId,
        dispatchId: dInternalReportFail.dispatchId,
        timeoutMs: 2_000,
      },
      lead!.threadId,
    );
    failNextAppendMessage = true;
    activeTurns.delete(internalFailTurn.threadId);
    host.turnCompleted(
      internalFailTurn.threadId,
      internalFailTurn.turnId,
      () => "Internal report fails to save",
    );
    const waitInternalFailRes = await waitInternalFailPromise;
    expect(waitInternalFailRes).toMatchObject({
      matched: false,
      timedOut: false,
      reason: "failed",
    });
    delivered.length = deliveredBeforeInternalFail;

    // 6. Explicit dispatchIds rejects unknown IDs instead of returning matched: true.
    await expect(
      host.waitFromCli({ roomId: room.roomId, dispatchIds: ["D-999999"], timeoutMs: 200 }),
    ).rejects.toThrow(/Unknown group dispatch: D-999999/u);
    await expect(
      host.waitFromCli({
        roomId: room.roomId,
        dispatchIds: [dHold.dispatchId, "D-888888"],
        timeoutMs: 200,
      }),
    ).rejects.toThrow(/Unknown group dispatch: D-888888/u);

    // 7. Room-level wait --until idle matches when all seats are idle.
    const roomIdleWait = await host.waitFromCli({
      roomId: room.roomId,
      until: ["idle"],
      timeoutMs: 500,
    });
    expect(roomIdleWait).toMatchObject({ matched: true, timedOut: false, reason: "idle" });

    // 8. Selective dispatchIds wait suppresses callback ONLY for waited dispatch A, NOT unwaited B.
    const dSelA = await host.dispatchFromCli(
      { roomId: room.roomId, memberHandle: "alpha", content: "Select A", freshContext: false },
      lead!.threadId,
    );
    const dSelB = await host.dispatchFromCli(
      { roomId: room.roomId, memberHandle: "beta", content: "Select B", freshContext: false },
      lead!.threadId,
    );
    await vi.waitFor(() => expect(delivered).toHaveLength(4));
    const selATurn = delivered.find((d) => d.context.includes("Select A"))!;
    const selBTurn = delivered.find((d) => d.context.includes("Select B"))!;
    const waitOnlyA = host.waitFromCli(
      { roomId: room.roomId, dispatchIds: [dSelA.dispatchId], timeoutMs: 2_000 },
      lead!.threadId,
    );
    // Complete B while waitOnlyA is active -> Lead MUST receive a report callback wake for B.
    activeTurns.delete(selBTurn.threadId);
    host.turnCompleted(selBTurn.threadId, selBTurn.turnId, () => "Report from B");
    await vi.waitFor(() => expect(delivered).toHaveLength(5));
    expect(delivered[4]!.threadId).toBe(lead!.threadId);
    expect(delivered[4]!.context).toContain("Report from B");
    // Complete Lead's turn and A -> waitOnlyA completes cleanly.
    activeTurns.delete(delivered[4]!.threadId);
    host.turnCompleted(delivered[4]!.threadId, delivered[4]!.turnId, () => "[[NO_REPLY]]");
    activeTurns.delete(selATurn.threadId);
    host.turnCompleted(selATurn.threadId, selATurn.turnId, () => "Report from A");
    const waitOnlyARes = await waitOnlyA;
    expect(waitOnlyARes.matched).toBe(true);
    expect(waitOnlyARes.completedDispatches?.map((r) => r.dispatchId)).toEqual([dSelA.dispatchId]);
    await vi.waitFor(async () => {
      const st = await host.statusFromCli({ roomId: room.roomId });
      expect(st.members.every((m) => m.runtimeState === "idle")).toBe(true);
    });

    // 9. Cross-room flight isolation: Lead busy in Room A (relayGen=1 after pause/resume) dispatching in Room B (relayGen=0) must NOT fail with relay_invalidated.
    const { room: roomB } = await host.create({
      title: "Room B",
      mode: "workbench",
      defaultCwd: validWorktreeDir,
      members: [
        { kind: "existing", threadId: lead!.threadId, handle: "lead", displayName: "Lead" },
        { kind: "harness", harnessId: "pi", handle: "gamma", displayName: "Gamma" },
      ],
    });
    await host.update({ roomId: room.roomId, relayPaused: true });
    await host.update({ roomId: room.roomId, relayPaused: false });
    await host.post({ roomId: room.roomId, content: "Wake Lead in Room A" });
    await vi.waitFor(() => expect(delivered).toHaveLength(6));
    const leadInRoomATurn = delivered[5]!;
    const dInRoomB = await host.dispatchFromCli(
      {
        roomId: roomB.roomId,
        memberHandle: "gamma",
        content: "Task in Room B",
        freshContext: false,
      },
      lead!.threadId,
    );
    expect(dInRoomB.awakenedMemberIds).toHaveLength(1);
    await vi.waitFor(() => expect(delivered).toHaveLength(7));
    expect(delivered[6]!.context).toContain("Task in Room B");
    const gammaWait = host.waitFromCli(
      {
        roomId: roomB.roomId,
        dispatchId: dInRoomB.dispatchId,
        timeoutMs: 2_000,
      },
      lead!.threadId,
    );
    activeTurns.delete(delivered[6]!.threadId);
    host.turnCompleted(delivered[6]!.threadId, delivered[6]!.turnId, () => "Gamma done");
    await gammaWait;
    activeTurns.delete(leadInRoomATurn.threadId);
    host.turnCompleted(leadInRoomATurn.threadId, leadInRoomATurn.turnId, () => "[[NO_REPLY]]");
    await vi.waitFor(async () => {
      const st = await host.statusFromCli({ roomId: room.roomId });
      expect(st.members.every((m) => m.runtimeState === "idle")).toBe(true);
    });

    // 10. Background report merged into an unclaimed pending dispatch wake is still delivered right after the dispatch turn finishes.
    const dAlphaBg = await host.dispatchFromCli(
      { roomId: room.roomId, memberHandle: "alpha", content: "Alpha bg task", freshContext: false },
      lead!.threadId,
    );
    await vi.waitFor(() => expect(delivered).toHaveLength(8));
    const alphaBgTurn = delivered[7]!;

    // Hold Lead's next startTurn BEFORE claimWake() so the user dispatch remains unclaimed in #pending.
    let heldEnteredResolve!: () => void;
    const heldEntered = new Promise<void>((resolve) => {
      heldEnteredResolve = resolve;
    });
    holdStartTurnForThread = lead!.threadId;
    heldStartTurnEntered = heldEnteredResolve;

    await host.dispatchFromCli({
      roomId: room.roomId,
      memberHandle: "lead",
      content: "User dispatch while unclaimed",
      freshContext: false,
    });
    await heldEntered;

    // While Lead's user dispatch is unclaimed in #pending, Alpha completes and merges its report wake into the same key.
    activeTurns.delete(alphaBgTurn.threadId);
    host.turnCompleted(alphaBgTurn.threadId, alphaBgTurn.turnId, () => "Alpha merged report");
    await vi.waitFor(async () => {
      const st = await host.statusFromCli({ roomId: room.roomId });
      expect(st.activeDispatches?.find((d) => d.dispatchId === dAlphaBg.dispatchId)?.status).toBe(
        "completed",
      );
    });

    // Release Lead's held startTurn -> claims dispatch (onlySeq), runs dispatch turn, then MUST deliver the merged report wake!
    releaseHeldStartTurn?.();
    await vi.waitFor(() => expect(delivered).toHaveLength(9));
    expect(delivered[8]!.threadId).toBe(lead!.threadId);
    expect(delivered[8]!.context).toContain("User dispatch while unclaimed");
    expect(delivered[8]!.context).not.toContain("Alpha merged report");

    activeTurns.delete(delivered[8]!.threadId);
    host.turnCompleted(delivered[8]!.threadId, delivered[8]!.turnId, () => "Lead handled dispatch");
    await vi.waitFor(() => expect(delivered).toHaveLength(10));
    expect(delivered[9]!.threadId).toBe(lead!.threadId);
    expect(delivered[9]!.context).toContain("Alpha merged report");
    activeTurns.delete(delivered[9]!.threadId);
    host.turnCompleted(delivered[9]!.threadId, delivered[9]!.turnId, () => "[[NO_REPLY]]");
    await vi.waitFor(async () => {
      const st = await host.statusFromCli({ roomId: room.roomId });
      expect(st.members.every((m) => m.runtimeState === "idle")).toBe(true);
    });

    // 11. Active waiter protects its terminal dispatch record from #prune even when >100 other terminal records arrive while waiting.
    const dLong = await host.dispatchFromCli({
      roomId: room.roomId,
      memberHandle: "alpha",
      content: "Long waited task",
      freshContext: false,
    });
    const dKeepWaiterOpen = await host.dispatchFromCli({
      roomId: room.roomId,
      memberHandle: "beta",
      content: "Keep waiter active",
      freshContext: false,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(12));
    const longTurn = delivered.find((d) => d.context.includes("Long waited task"))!;
    const keepTurn = delivered.find((d) => d.context.includes("Keep waiter active"))!;
    const waitLong = host.waitFromCli({
      roomId: room.roomId,
      dispatchIds: [dLong.dispatchId, dKeepWaiterOpen.dispatchId],
      timeoutMs: 5_000,
    });
    // Settle dLong first so it becomes the oldest terminal record while waitLong is still actively registered.
    activeTurns.delete(longTurn.threadId);
    host.turnCompleted(longTurn.threadId, longTurn.turnId, () => "Long task result preserved");
    await vi.waitFor(async () => {
      const st = await host.statusFromCli({ roomId: room.roomId });
      expect(st.activeDispatches?.find((d) => d.dispatchId === dLong.dispatchId)?.status).toBe(
        "completed",
      );
    });
    // Pause relay briefly to push 105 immediately-stopped terminal records so room terminal count exceeds MAX_TERMINAL_RECORDS_PER_ROOM (100).
    await host.update({ roomId: room.roomId, relayPaused: true });
    for (let i = 0; i < 105; i += 1) {
      await host.dispatchFromCli(
        { roomId: room.roomId, memberHandle: "alpha", content: `Noise ${i}`, freshContext: false },
        lead!.threadId,
      );
    }
    await host.update({ roomId: room.roomId, relayPaused: false });
    // Now finish the second waited dispatch; dLong must still be preserved in waitLong's completedDispatches.
    activeTurns.delete(keepTurn.threadId);
    host.turnCompleted(keepTurn.threadId, keepTurn.turnId, () => "Guard done");
    const waitLongRes = await waitLong;
    expect(waitLongRes).toMatchObject({
      matched: true,
      timedOut: false,
      reason: "completed",
    });
    const preservedLong = waitLongRes.completedDispatches?.find(
      (rec) => rec.dispatchId === dLong.dispatchId,
    );
    expect(preservedLong).toMatchObject({
      dispatchId: dLong.dispatchId,
      status: "completed",
      reply: { content: "Long task result preserved" },
    });
  } finally {
    host.close();
  }
});

it("workbench review regressions: stop cancels in-flight startTurn, user waiter does not suppress Lead callback, failed/cancelled internal dispatches report to Lead, and deferredFollowUp reschedules after prepare failure", async () => {
  const fixture = createFixture();
  fixtures.push(fixture);
  await fixture.ready;

  const activeTurns = new Map<string, string>();
  const delivered: Array<{ threadId: string; turnId: string; context: string }> = [];
  const cancelledTurns: Array<{ threadId: string; turnId: string }> = [];
  let holdAfterClaimForThread: string | undefined;
  let afterClaimEntered: (() => void) | undefined;
  let releaseAfterClaim: (() => void) | undefined;
  let failNextGetRoomForPrepare = false;
  let seq = 0;

  const baseStore = fixture.mappingStore;
  const wrappedStore = {
    listGroupRooms: () => baseStore.listGroupRooms(),
    getGroupRoom: async (roomId: string) => {
      if (failNextGetRoomForPrepare) {
        failNextGetRoomForPrepare = false;
        throw new Error("simulated prepare room read error");
      }
      return baseStore.getGroupRoom(roomId);
    },
    saveGroupRoom: (room: Parameters<typeof baseStore.saveGroupRoom>[0]) =>
      baseStore.saveGroupRoom(room),
    deleteGroupRoom: (roomId: string) => baseStore.deleteGroupRoom(roomId),
    appendGroupMessage: (message: Parameters<typeof baseStore.appendGroupMessage>[0]) =>
      baseStore.appendGroupMessage(message),
    readGroupMessages: (
      roomId: string,
      options?: Parameters<typeof baseStore.readGroupMessages>[1],
    ) => baseStore.readGroupMessages(roomId, options),
    readGroupMemory: (roomId: string) => baseStore.readGroupMemory(roomId),
    writeGroupMemory: (roomId: string, content: string) =>
      baseStore.writeGroupMemory(roomId, content),
  };

  const host = new GroupRoomHost({
    store: wrappedStore,
    getRole: async () => null,
    getThread: async (id) => ({ threadId: id, harnessId: "pi" }),
    createThread: async ({ harnessId }) => ({
      threadId: hostThreadIdSchema.parse(`wb-reg-thread-${++seq}-${harnessId}`),
    }),
    startTurn: async (threadId, context, claimWake) => {
      if (!claimWake()) return null;
      if (holdAfterClaimForThread === threadId) {
        holdAfterClaimForThread = undefined;
        await new Promise<void>((resolve) => {
          releaseAfterClaim = resolve;
          afterClaimEntered?.();
        });
      }
      const turnId = `wb-reg-turn-${++seq}`;
      activeTurns.set(threadId, turnId);
      delivered.push({ threadId, turnId, context });
      return turnId;
    },
    activeTurn: (threadId) => activeTurns.get(threadId),
    cancelTurn: async (threadId, turnId) => {
      expect(turnId).toBeDefined();
      if (turnId === undefined) {
        throw new Error(`Expected cancelTurn to receive a defined turnId for ${threadId}`);
      }
      cancelledTurns.push({ threadId, turnId });
      if (activeTurns.get(threadId) === turnId) activeTurns.delete(threadId);
      return true;
    },
    changed: () => {},
    diagnose: () => {},
  });

  try {
    const { room } = await host.create({
      title: "Review Regressions",
      mode: "workbench",
      defaultCwd: fixture.mappingStoreDirectory,
      members: [
        { kind: "harness", harnessId: "pi", handle: "lead", displayName: "Lead" },
        { kind: "harness", harnessId: "pi", handle: "alpha", displayName: "Alpha" },
      ],
    });
    const [lead, alpha] = room.members;

    // 1. User waiting on dispatchId does NOT suppress Lead's internal callback wake.
    const dUserWait = await host.dispatchFromCli(
      {
        roomId: room.roomId,
        memberHandle: "alpha",
        content: "Task for user wait",
        freshContext: false,
      },
      lead!.threadId,
    );
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    const userWaitPromise = host.waitFromCli({
      roomId: room.roomId,
      dispatchId: dUserWait.dispatchId,
      timeoutMs: 2_000,
    });
    activeTurns.delete(delivered[0]!.threadId);
    host.turnCompleted(delivered[0]!.threadId, delivered[0]!.turnId, () => "Done for both");
    const userWaitRes = await userWaitPromise;
    expect(userWaitRes).toMatchObject({ matched: true, reason: "completed" });
    await vi.waitFor(() => expect(delivered).toHaveLength(2));
    expect(delivered[1]!.threadId).toBe(lead!.threadId);
    expect(delivered[1]!.context).toContain("Done for both");
    activeTurns.delete(delivered[1]!.threadId);
    host.turnCompleted(delivered[1]!.threadId, delivered[1]!.turnId, () => "[[NO_REPLY]]");

    // 2. Worker failure & single-member cancellation both report internally to Lead and keep failed/stopped status.
    const dFail = await host.dispatchFromCli(
      {
        roomId: room.roomId,
        memberHandle: "alpha",
        content: "Task that fails",
        freshContext: false,
      },
      lead!.threadId,
    );
    await vi.waitFor(() => expect(delivered).toHaveLength(3));
    activeTurns.delete(delivered[2]!.threadId);
    host.turnCompleted(delivered[2]!.threadId, delivered[2]!.turnId, () => undefined, {
      status: "failed",
      errorMessage: "boom crash",
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(4));
    expect(delivered[3]!.threadId).toBe(lead!.threadId);
    expect(delivered[3]!.context).toContain(dFail.dispatchId);
    expect(delivered[3]!.context).toContain("boom crash");
    const stAfterFail = await host.statusFromCli({ roomId: room.roomId });
    expect(
      stAfterFail.activeDispatches?.find((d) => d.dispatchId === dFail.dispatchId)?.status,
    ).toBe("failed");
    activeTurns.delete(delivered[3]!.threadId);
    host.turnCompleted(delivered[3]!.threadId, delivered[3]!.turnId, () => "[[NO_REPLY]]");

    const dCancel = await host.dispatchFromCli(
      {
        roomId: room.roomId,
        memberHandle: "alpha",
        content: "Task that cancels",
        freshContext: false,
      },
      lead!.threadId,
    );
    await vi.waitFor(() => expect(delivered).toHaveLength(5));
    activeTurns.delete(delivered[4]!.threadId);
    host.turnCompleted(delivered[4]!.threadId, delivered[4]!.turnId, () => undefined, {
      status: "interrupted",
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(6));
    expect(delivered[5]!.threadId).toBe(lead!.threadId);
    expect(delivered[5]!.context).toContain(dCancel.dispatchId);
    const stAfterCancel = await host.statusFromCli({ roomId: room.roomId });
    expect(
      stAfterCancel.activeDispatches?.find((d) => d.dispatchId === dCancel.dispatchId)?.status,
    ).toBe("stopped");
    activeTurns.delete(delivered[5]!.threadId);
    host.turnCompleted(delivered[5]!.threadId, delivered[5]!.turnId, () => "[[NO_REPLY]]");

    // 3. stop() racing with in-flight startTurn awaits startSettled, cancels the new turn, and does NOT wake Lead.
    let resolveAfterClaimEntered!: () => void;
    const afterClaimEnteredPromise = new Promise<void>((resolve) => {
      resolveAfterClaimEntered = resolve;
    });
    holdAfterClaimForThread = alpha!.threadId;
    afterClaimEntered = resolveAfterClaimEntered;

    await host.dispatchFromCli(
      {
        roomId: room.roomId,
        memberHandle: "alpha",
        content: "Task racing stop",
        freshContext: false,
      },
      lead!.threadId,
    );
    await afterClaimEnteredPromise;
    const stopPromise = host.stop({ roomId: room.roomId });
    // Wait until stop() has persisted relayPaused=true, captured its snapshot, and released the room lock.
    const snappedDuringStop = await host.get({ roomId: room.roomId });
    expect(snappedDuringStop.room?.relayPaused).toBe(true);
    releaseAfterClaim?.();
    const stopRes = await stopPromise;
    expect(stopRes.cancelledMemberIds).toContain(alpha!.memberId);
    expect(cancelledTurns).toHaveLength(1);
    expect(cancelledTurns[0]!.threadId).toBe(alpha!.threadId);
    // Complete the cancelled turn; room stopGeneration advanced so Lead must NOT be woken.
    host.turnCompleted(cancelledTurns[0]!.threadId, cancelledTurns[0]!.turnId, () => undefined, {
      status: "interrupted",
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(delivered.filter((d) => d.threadId === lead!.threadId)).toHaveLength(3);

    // 4. deferredFollowUp restored after a prepare error reschedules automatically while keeping the dispatch failed.
    await host.update({ roomId: room.roomId, relayPaused: false });
    const dBg = await host.dispatchFromCli(
      {
        roomId: room.roomId,
        memberHandle: "alpha",
        content: "Bg for prepare throw",
        freshContext: false,
      },
      lead!.threadId,
    );
    await vi.waitFor(() => expect(delivered).toHaveLength(8));
    const bgTurn = delivered[7]!;
    const releaseLeadGuard = await host.beginGroupHandoffGuard({
      sourceThreadId: lead!.threadId,
      rebindGroupMembers: true,
    });
    const dLeadPrepareFail = await host.dispatchFromCli({
      roomId: room.roomId,
      memberHandle: "lead",
      content: "Lead dispatch hitting prepare error",
      freshContext: false,
    });
    activeTurns.delete(bgTurn.threadId);
    host.turnCompleted(bgTurn.threadId, bgTurn.turnId, () => "Recovered after prepare throw");
    await vi.waitFor(async () => {
      const st = await host.statusFromCli({ roomId: room.roomId });
      expect(st.activeDispatches?.find((d) => d.dispatchId === dBg.dispatchId)?.status).toBe(
        "completed",
      );
    });
    failNextGetRoomForPrepare = true;
    releaseLeadGuard();
    // Prepare throws for dLeadPrepareFail (marking it failed) and re-queues deferredFollowUp, which MUST reschedule automatically.
    await vi.waitFor(() => expect(delivered).toHaveLength(9), { timeout: 2_000 });
    expect(delivered[8]!.threadId).toBe(lead!.threadId);
    expect(delivered[8]!.context).toContain("Recovered after prepare throw");
    const stAfterPrepFail = await host.statusFromCli({ roomId: room.roomId });
    expect(
      stAfterPrepFail.activeDispatches?.find((d) => d.dispatchId === dLeadPrepareFail.dispatchId)
        ?.status,
    ).toBe("failed");

    // 5. Queued attachment-only dispatch (undefined taskSummary) clears stale currentTask on promotion.
    activeTurns.delete(delivered[8]!.threadId);
    host.turnCompleted(delivered[8]!.threadId, delivered[8]!.turnId, () => "[[NO_REPLY]]");
    await host.dispatchFromCli({
      roomId: room.roomId,
      memberHandle: "alpha",
      taskSummary: "Stale task label",
      content: "First task on alpha",
      freshContext: false,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(10));
    const alphaFirst = delivered[9]!;
    await host.dispatchFromCli({
      roomId: room.roomId,
      memberHandle: "alpha",
      content: "",
      attachments: [
        {
          kind: "file",
          attachmentId: "att-1",
          name: "spec.txt",
          path: path.join(fixture.mappingStoreDirectory, "spec.txt"),
          bytes: 12,
        },
      ],
      freshContext: false,
    });
    activeTurns.delete(alphaFirst.threadId);
    host.turnCompleted(alphaFirst.threadId, alphaFirst.turnId, () => "[[NO_REPLY]]");
    await vi.waitFor(() => expect(delivered).toHaveLength(11));
    expect(
      (await baseStore.getGroupRoom(room.roomId))!.members.find(
        (m) => m.memberId === alpha!.memberId,
      )!.currentTask,
    ).toBeUndefined();
  } finally {
    host.close();
  }
});

it("records triggerSeq on agent replies without setting replyToSeq so annotation directives resolve to the triggering user message", async () => {
  const { create, post, read, started, answer } = await setup();
  const room = await create([
    { kind: "harness", harnessId: "pi", handle: "pi", displayName: "Pi" },
  ]);
  const member = room.members[0]!;
  const posted = await post(
    room.roomId,
    `${formatGroupMemberMentionLink("Pi", member.memberId)} please address annotation 1`,
  );
  expect(posted.message.seq).toBe(1);

  const turnId = await started(member.threadId);
  await answer(turnId, 0, 'Addressed :codex-annotation{index="1"}.');

  await vi.waitFor(async () => {
    const messages = await read(room.roomId);
    expect(messages.some((m) => m.senderType === "agent")).toBe(true);
  });
  const messages = await read(room.roomId);
  const reply = messages.find((m) => m.senderType === "agent")!;
  expect(reply.triggerSeq).toBe(posted.message.seq);
  expect(reply.replyToSeq).toBeUndefined();
});

it("workbench edge regressions: settlement-order pruning, timeout cancelTurn recovery, cancelActiveTurns=false cursor, save-failure callback recovery, failed-waiter callback recovery, and sliced wait --all consumption", async () => {
  const fixture = createFixture();
  fixtures.push(fixture);
  await fixture.ready;

  const activeTurns = new Map<string, string>();
  const delivered: Array<{ threadId: string; turnId: string; context: string }> = [];
  const cancelledTurns: Array<{ threadId: string; turnId: string }> = [];
  let seq = 0;
  let failNextSaveRoom = false;
  let failNextGetRoom = false;
  let armFailGetRoomOnReportDispatchId: string | undefined;
  let startTurnHook:
    | ((threadId: string, context: string, claimWake: () => boolean) => Promise<string | null>)
    | undefined;

  const baseStore = fixture.mappingStore;
  const wrappedStore = {
    listGroupRooms: () => baseStore.listGroupRooms(),
    getGroupRoom: async (roomId: string) => {
      if (failNextGetRoom) {
        failNextGetRoom = false;
        throw new Error("simulated getGroupRoom failure");
      }
      return baseStore.getGroupRoom(roomId);
    },
    saveGroupRoom: async (room: Parameters<typeof baseStore.saveGroupRoom>[0]) => {
      if (failNextSaveRoom) {
        failNextSaveRoom = false;
        throw new Error("simulated saveGroupRoom failure");
      }
      return baseStore.saveGroupRoom(room);
    },
    deleteGroupRoom: (roomId: string) => baseStore.deleteGroupRoom(roomId),
    appendGroupMessage: async (message: Parameters<typeof baseStore.appendGroupMessage>[0]) => {
      const result = await baseStore.appendGroupMessage(message);
      if (
        armFailGetRoomOnReportDispatchId !== undefined &&
        message.kind === "report" &&
        message.dispatchId === armFailGetRoomOnReportDispatchId
      ) {
        armFailGetRoomOnReportDispatchId = undefined;
        failNextGetRoom = true;
      }
      return result;
    },
    readGroupMessages: (
      roomId: string,
      options?: Parameters<typeof baseStore.readGroupMessages>[1],
    ) => baseStore.readGroupMessages(roomId, options),
    readGroupMemory: (roomId: string) => baseStore.readGroupMemory(roomId),
    writeGroupMemory: (roomId: string, content: string) =>
      baseStore.writeGroupMemory(roomId, content),
  };

  const host = new GroupRoomHost({
    store: wrappedStore,
    getRole: async () => null,
    getThread: async (id) => ({ threadId: id, harnessId: "pi" }),
    createThread: async ({ harnessId }) => ({
      threadId: hostThreadIdSchema.parse(`wb-edge-thread-${++seq}-${harnessId}`),
    }),
    startTurn: async (threadId, context, claimWake) => {
      if (startTurnHook) {
        return startTurnHook(threadId, context, claimWake);
      }
      if (!claimWake()) return null;
      const turnId = `wb-edge-turn-${++seq}`;
      activeTurns.set(threadId, turnId);
      delivered.push({ threadId, turnId, context });
      return turnId;
    },
    activeTurn: (threadId) => activeTurns.get(threadId),
    cancelTurn: async (threadId, turnId) => {
      expect(turnId).toBeDefined();
      if (turnId === undefined) throw new Error(`missing turnId for ${threadId}`);
      cancelledTurns.push({ threadId, turnId });
      if (activeTurns.get(threadId) === turnId) activeTurns.delete(threadId);
      return true;
    },
    changed: () => {},
    diagnose: () => {},
  });

  try {
    const { room } = await host.create({
      title: "Workbench Edge Regressions",
      mode: "workbench",
      defaultCwd: fixture.mappingStoreDirectory,
      members: [
        { kind: "harness", harnessId: "pi", handle: "lead", displayName: "Lead" },
        { kind: "harness", harnessId: "pi", handle: "alpha", displayName: "Alpha" },
        { kind: "harness", harnessId: "pi", handle: "beta", displayName: "Beta" },
      ],
    });
    const [lead, alpha, beta] = room.members;

    // 1. Settlement-order pruning preserves a long-running earliest dispatch that settles after 100+ later dispatches.
    const dOld = await host.dispatchFromCli(
      {
        roomId: room.roomId,
        memberHandle: "alpha",
        content: "Long running earliest dispatch",
        freshContext: false,
      },
      lead!.threadId,
    );
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    const oldTurn = delivered[0]!;
    for (let i = 0; i < 105; i++) {
      const d = await host.dispatchFromCli({
        roomId: room.roomId,
        memberHandle: "beta",
        content: `Quick job ${i}`,
        freshContext: false,
      });
      await vi.waitFor(() => expect(delivered).toHaveLength(2 + i));
      const t = delivered[1 + i]!;
      activeTurns.delete(t.threadId);
      host.turnCompleted(t.threadId, t.turnId, () => "[[NO_REPLY]]");
      await vi.waitFor(async () => {
        const res = await host.waitFromCli({
          roomId: room.roomId,
          dispatchId: d.dispatchId,
          timeoutMs: 2_000,
        });
        expect(res.matched).toBe(true);
      });
    }
    // Settle dOld with no active waiter registered; wait for settlement via statusFromCli (which does
    // not register a waiter) before waiting by ID so an eviction regression would fail immediately.
    activeTurns.delete(oldTurn.threadId);
    host.turnCompleted(oldTurn.threadId, oldTurn.turnId, () => "Earliest finished late");
    await vi.waitFor(async () => {
      const status = await host.statusFromCli({ roomId: room.roomId, memberHandle: "alpha" });
      expect(status.members[0]?.activeDispatchId).toBeUndefined();
    });
    const dOldRes = await host.waitFromCli({
      roomId: room.roomId,
      dispatchId: dOld.dispatchId,
      timeoutMs: 2_000,
    });
    expect(dOldRes).toMatchObject({ matched: true, reason: "completed" });
    expect(dOldRes.latestMessage?.content).toBe("Earliest finished late");
    // Drain Lead callback from dOld.
    await vi.waitFor(() =>
      expect(
        delivered.some(
          (d) => d.threadId === lead!.threadId && d.context.includes("Earliest finished late"),
        ),
      ).toBe(true),
    );
    const dOldLead = delivered.at(-1)!;
    activeTurns.delete(dOldLead.threadId);
    host.turnCompleted(dOldLead.threadId, dOldLead.turnId, () => "[[NO_REPLY]]");

    // 2. stop() cancels a turn whose turn/started exposed activeTurn before startTurn RPC timed out,
    //    and reports cancelFailedMemberIds when startTurn timed out with unknown turn identity.
    let resolveTimeoutEntered!: () => void;
    const timeoutEntered = new Promise<void>((resolve) => {
      resolveTimeoutEntered = resolve;
    });
    let triggerStartTimeout!: () => void;
    startTurnHook = async (threadId, _context, claimWake) => {
      if (!claimWake()) return null;
      activeTurns.set(threadId, "codex-started-before-timeout");
      resolveTimeoutEntered();
      await new Promise<void>((resolve) => {
        triggerStartTimeout = resolve;
      });
      throw new Error("turn/start RPC timed out");
    };
    await host.dispatchFromCli({
      roomId: room.roomId,
      memberHandle: "alpha",
      content: "Timeout with observed turnId",
      freshContext: false,
    });
    await timeoutEntered;
    const stopObservedPromise = host.stop({ roomId: room.roomId });
    const snappedObs = await host.get({ roomId: room.roomId });
    expect(snappedObs.room?.relayPaused).toBe(true);
    triggerStartTimeout();
    const stopObserved = await stopObservedPromise;
    expect(stopObserved.cancelledMemberIds).toContain(alpha!.memberId);
    expect(cancelledTurns.at(-1)).toEqual({
      threadId: alpha!.threadId,
      turnId: "codex-started-before-timeout",
    });

    await host.update({ roomId: room.roomId, relayPaused: false });
    let resolveUnknownEntered!: () => void;
    const unknownEntered = new Promise<void>((resolve) => {
      resolveUnknownEntered = resolve;
    });
    let triggerUnknownTimeout!: () => void;
    startTurnHook = async (_threadId, _context, claimWake) => {
      if (!claimWake()) return null;
      resolveUnknownEntered();
      await new Promise<void>((resolve) => {
        triggerUnknownTimeout = resolve;
      });
      throw new Error("turn/start timed out before turn/started");
    };
    await host.dispatchFromCli({
      roomId: room.roomId,
      memberHandle: "alpha",
      content: "Timeout with unknown turnId",
      freshContext: false,
    });
    await unknownEntered;
    const stopUnknownPromise = host.stop({ roomId: room.roomId });
    const snappedUnknown = await host.get({ roomId: room.roomId });
    expect(snappedUnknown.room?.relayPaused).toBe(true);
    triggerUnknownTimeout();
    const stopUnknown = await stopUnknownPromise;
    expect(stopUnknown.cancelledMemberIds).not.toContain(alpha!.memberId);
    expect(stopUnknown.cancelFailedMemberIds).toContain(alpha!.memberId);
    startTurnHook = undefined;

    // 3. stop({ cancelActiveTurns: false }) preserves cursor advancement for claimed turns kept running.
    await host.update({ roomId: room.roomId, relayPaused: false });
    let resolveKeepEntered!: () => void;
    const keepEntered = new Promise<void>((resolve) => {
      resolveKeepEntered = resolve;
    });
    let releaseKeepStart!: () => void;
    startTurnHook = async (threadId, context, claimWake) => {
      if (!claimWake()) return null;
      resolveKeepEntered();
      await new Promise<void>((resolve) => {
        releaseKeepStart = resolve;
      });
      const turnId = `wb-edge-turn-${++seq}`;
      activeTurns.set(threadId, turnId);
      delivered.push({ threadId, turnId, context });
      return turnId;
    };
    const msg1 = await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Lead", lead!.memberId)} First message kept running`,
    });
    await keepEntered;
    await host.stop({ roomId: room.roomId, cancelActiveTurns: false });
    releaseKeepStart();
    await vi.waitFor(async () => {
      const latestRoom = await baseStore.getGroupRoom(room.roomId);
      const leadSeat = latestRoom!.members.find((m) => m.memberId === lead!.memberId)!;
      expect(leadSeat.lastDeliveredSeq).toBeGreaterThanOrEqual(msg1.message.seq);
    });
    startTurnHook = undefined;
    const keptTurn = delivered.at(-1)!;
    activeTurns.delete(keptTurn.threadId);
    host.turnCompleted(keptTurn.threadId, keptTurn.turnId, () => "[[NO_REPLY]]");
    const deliveredBeforeMsg2 = delivered.length;
    await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Lead", lead!.memberId)} Second message only`,
    });
    await vi.waitFor(() => expect(delivered.length).toBe(deliveredBeforeMsg2 + 1));
    const msg2Turn = delivered.at(-1)!;
    expect(msg2Turn.context).toContain("Second message only");
    expect(msg2Turn.context).not.toContain("First message kept running");
    activeTurns.delete(msg2Turn.threadId);
    host.turnCompleted(msg2Turn.threadId, msg2Turn.turnId, () => "[[NO_REPLY]]");

    // 4. Worker failure with a transient saveGroupRoom error still schedules Lead callback and keeps failed status.
    const deliveredBeforeSaveFail = delivered.length;
    const dSaveFail = await host.dispatchFromCli(
      {
        roomId: room.roomId,
        memberHandle: "alpha",
        content: "Worker fails while save throws",
        freshContext: false,
      },
      lead!.threadId,
    );
    await vi.waitFor(() => expect(delivered.length).toBe(deliveredBeforeSaveFail + 1));
    const saveFailTurn = delivered.at(-1)!;
    activeTurns.delete(saveFailTurn.threadId);
    failNextSaveRoom = true;
    host.turnCompleted(saveFailTurn.threadId, saveFailTurn.turnId, () => undefined, {
      status: "failed",
      errorMessage: "worker exploded",
    });
    await vi.waitFor(() => expect(delivered.length).toBe(deliveredBeforeSaveFail + 2));
    const saveFailLead = delivered.at(-1)!;
    expect(saveFailLead.threadId).toBe(lead!.threadId);
    expect(saveFailLead.context).toContain(dSaveFail.dispatchId);
    expect(saveFailLead.context).toContain("worker exploded");
    const stSaveFail = await host.statusFromCli({ roomId: room.roomId });
    expect(
      stSaveFail.activeDispatches?.find((d) => d.dispatchId === dSaveFail.dispatchId)?.status,
    ).toBe("failed");
    activeTurns.delete(saveFailLead.threadId);
    host.turnCompleted(saveFailLead.threadId, saveFailLead.turnId, () => "[[NO_REPLY]]");

    // 5. Failed requester waiter restores Lead callback for already-completed A instead of swallowing it.
    const deliveredBeforeWaitFail = delivered.length;
    const dWaitA = await host.dispatchFromCli(
      {
        roomId: room.roomId,
        memberHandle: "alpha",
        content: "Batch A completes before wait errors",
        freshContext: false,
      },
      lead!.threadId,
    );
    const dWaitB = await host.dispatchFromCli(
      {
        roomId: room.roomId,
        memberHandle: "beta",
        content: "Batch B stays running",
        freshContext: false,
      },
      lead!.threadId,
    );
    await vi.waitFor(() => expect(delivered.length).toBe(deliveredBeforeWaitFail + 2));
    const turnWaitA = delivered[deliveredBeforeWaitFail]!;
    const turnWaitB = delivered[deliveredBeforeWaitFail + 1]!;
    const failingWait = host.waitFromCli(
      {
        roomId: room.roomId,
        dispatchIds: [dWaitA.dispatchId, dWaitB.dispatchId],
        timeoutMs: 2_000,
      },
      lead!.threadId,
    );
    // Let initial wait check run, then fail waitFromCli's getGroupRoom triggered right after A's report appends.
    await new Promise((resolve) => setTimeout(resolve, 20));
    activeTurns.delete(turnWaitA.threadId);
    armFailGetRoomOnReportDispatchId = dWaitA.dispatchId;
    host.turnCompleted(
      turnWaitA.threadId,
      turnWaitA.turnId,
      () => "Report A must survive wait error",
    );
    await expect(failingWait).rejects.toThrow("simulated getGroupRoom failure");
    await vi.waitFor(() =>
      expect(
        delivered.some(
          (d) =>
            d.threadId === lead!.threadId && d.context.includes("Report A must survive wait error"),
        ),
      ).toBe(true),
    );
    const recoveredLeadA = delivered.at(-1)!;
    activeTurns.delete(recoveredLeadA.threadId);
    host.turnCompleted(recoveredLeadA.threadId, recoveredLeadA.turnId, () => "[[NO_REPLY]]");
    activeTurns.delete(turnWaitB.threadId);
    host.turnCompleted(turnWaitB.threadId, turnWaitB.turnId, () => "[[NO_REPLY]]");
    await vi.waitFor(async () => {
      const resB = await host.waitFromCli({
        roomId: room.roomId,
        dispatchId: dWaitB.dispatchId,
        timeoutMs: 2_000,
      });
      expect(resB.matched).toBe(true);
    });

    // 6. Sliced wait --all marks already-terminal dispatches returned on slice timeout as consumed
    //    so a subsequent wait --all in the same Lead turn does not re-collect them.
    const deliveredBeforeSlice = delivered.length;
    await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Lead", lead!.memberId)} Run sliced batch`,
    });
    await vi.waitFor(() => expect(delivered.length).toBe(deliveredBeforeSlice + 1));
    const leadSliceTurn = delivered.at(-1)!;
    const dSliceA = await host.dispatchFromCli(
      {
        roomId: room.roomId,
        memberHandle: "alpha",
        content: "Slice A finishes in slice 1",
        freshContext: false,
      },
      lead!.threadId,
    );
    const dSliceB = await host.dispatchFromCli(
      {
        roomId: room.roomId,
        memberHandle: "beta",
        content: "Slice B finishes in slice 2",
        freshContext: false,
      },
      lead!.threadId,
    );
    await vi.waitFor(() => expect(delivered.length).toBe(deliveredBeforeSlice + 3));
    const turnSliceA = delivered[deliveredBeforeSlice + 1]!;
    const turnSliceB = delivered[deliveredBeforeSlice + 2]!;
    activeTurns.delete(turnSliceA.threadId);
    host.turnCompleted(turnSliceA.threadId, turnSliceA.turnId, () => "Slice A output");
    const slice1 = await host.waitFromCli(
      { roomId: room.roomId, all: true, timeoutMs: 30 },
      lead!.threadId,
    );
    expect(slice1.timedOut).toBe(true);
    expect(
      slice1.completedDispatches?.find((r) => r.dispatchId === dSliceA.dispatchId)?.status,
    ).toBe("completed");
    activeTurns.delete(turnSliceB.threadId);
    host.turnCompleted(turnSliceB.threadId, turnSliceB.turnId, () => "Slice B output");
    const slice2 = await host.waitFromCli(
      { roomId: room.roomId, dispatchIds: [dSliceB.dispatchId], timeoutMs: 2_000 },
      lead!.threadId,
    );
    expect(slice2.matched).toBe(true);
    // Calling wait --all again in the same Lead turn must NOT re-collect dSliceA or dSliceB.
    const followUpAll = await host.waitFromCli(
      { roomId: room.roomId, all: true, timeoutMs: 200 },
      lead!.threadId,
    );
    expect(followUpAll.completedDispatches).toEqual([]);
    activeTurns.delete(leadSliceTurn.threadId);
    host.turnCompleted(leadSliceTurn.threadId, leadSliceTurn.turnId, () => "[[NO_REPLY]]");
  } finally {
    host.close();
  }
}, 15_000);

it("preserves workbench invariants: active-handle lookup, Lead retention, busy currentTask, queued promote failure reports, reset cwd, and wait lastSeq", async () => {
  const fixture = createFixture();
  fixtures.push(fixture);
  await fixture.ready;
  const dir = fixture.mappingStoreDirectory;
  // Trailing space verifies reset preserves the exact non-empty inspected cwd without trimming.
  const existingThreadCwd = `${path.join(fixture.mappingStoreDirectory, "existing-repo-b")} `;
  const store = fixture.mappingStore;
  const activeTurns = new Map<string, string>();
  const delivered: Array<{ threadId: string; turnId: string; context: string }> = [];
  const createdThreads: Array<{ cwd: string; title: string; harnessId: string }> = [];
  let seq = 0;
  let roleDeleted = false;
  const extThreadId = hostThreadIdSchema.parse("ext-repo-b");
  const externalThreadCwds = new Map<string, string>([[extThreadId, existingThreadCwd]]);

  const host = new GroupRoomHost({
    store,
    activeTurn: (threadId) => activeTurns.get(threadId),
    getThread: async (id) => ({ threadId: id, harnessId: "pi" }),
    getRole: async (slug) => {
      if (slug === "ephemeral-role") {
        if (roleDeleted) return null;
        return {
          slug: "ephemeral-role",
          name: "Ephemeral",
          description: "",
          harnessId: "claude-code",
          instructions: "Follow instructions",
          avatar: "builtin:reviewer-otter",
          accentColor: "sage",
        } as never;
      }
      return null;
    },
    memberConfig: {
      inspectThread: async (member) => ({
        cwd: externalThreadCwds.get(member.threadId),
        live: true,
      }),
      inspectHarness: async () => {
        throw new Error("unused");
      },
      isBusy: (threadId) => activeTurns.has(threadId),
      selectModel: async () => {
        throw new Error("unused");
      },
      selectThinking: async () => {
        throw new Error("unused");
      },
      selectPermissionMode: async () => {
        throw new Error("unused");
      },
    },
    createThread: async (input) => {
      createdThreads.push({ cwd: input.cwd, title: input.title, harnessId: input.harnessId });
      const threadId = hostThreadIdSchema.parse(`wb-inv-thread-${++seq}`);
      externalThreadCwds.set(threadId, input.cwd);
      return { threadId };
    },
    startTurn: async (threadId, context, claimWake) => {
      if (!claimWake()) return null;
      const turnId = `turn-${++seq}`;
      activeTurns.set(threadId, turnId);
      delivered.push({ threadId, turnId, context });
      return turnId;
    },
    changed: () => undefined,
    diagnose: () => undefined,
  });

  try {
    const { room } = await host.create({
      title: "Workbench Invariants",
      mode: "workbench",
      defaultCwd: dir,
      members: [
        { kind: "harness", harnessId: "pi", handle: "lead", displayName: "Lead" },
        { kind: "role", roleSlug: "ephemeral-role", handle: "alpha", displayName: "Alpha" },
        {
          kind: "existing",
          threadId: extThreadId,
          handle: "extb",
          displayName: "ExtB",
        },
      ],
    });
    const lead = room.members.find((m) => m.handle === "lead")!;
    const alpha = room.members.find((m) => m.handle === "alpha")!;
    const extb = room.members.find((m) => m.handle === "extb")!;

    // 1. Resetting an attached existing Thread without a worktree preserves its inspected cwd.
    const resetExt = await host.resetMember({ roomId: room.roomId, memberId: extb.memberId });
    expect(resetExt.member.threadId).not.toBe(extb.threadId);
    expect(createdThreads.at(-1)?.cwd).toBe(existingThreadCwd);

    // 2. Ordinary user follow-up does NOT overwrite a busy member's active dispatch currentTask;
    //    it updates currentTask once the follow-up is actually claimed after the dispatch completes.
    const dBusy = await host.dispatchFromCli(
      {
        roomId: room.roomId,
        memberHandle: "alpha",
        content: "Active dispatch task A",
        taskSummary: "Task A",
        freshContext: false,
      },
      lead.threadId,
    );
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    const turnA = delivered[0]!;
    await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", alpha.memberId)} Follow-up task B`,
    });
    const busySnap = await host.statusFromCli({ roomId: room.roomId, memberHandle: "alpha" });
    expect(busySnap.members[0]?.activeDispatchId).toBe(dBusy.dispatchId);
    expect(busySnap.members[0]?.currentTask).toBe("Task A");

    const waitA = host.waitFromCli(
      { roomId: room.roomId, dispatchId: dBusy.dispatchId, timeoutMs: 2_000 },
      lead.threadId,
    );
    activeTurns.delete(turnA.threadId);
    host.turnCompleted(turnA.threadId, turnA.turnId, () => "Done A");
    const waitARes = await waitA;
    // 3. waitFromCli terminal reply always has lastSeq >= latestMessage.seq.
    expect(waitARes.matched).toBe(true);
    expect(waitARes.latestMessage?.seq).toBeDefined();
    expect(waitARes.lastSeq).toBeGreaterThanOrEqual(waitARes.latestMessage!.seq);

    // Once follow-up B is drained and started, Alpha's currentTask switches to B.
    await vi.waitFor(() => expect(delivered.length).toBeGreaterThanOrEqual(2));
    const turnB = delivered.find((d) => d.context.includes("Follow-up task B"))!;
    expect(turnB.context).toContain("<current_task>");
    expect(turnB.context).toContain("Follow-up task B</current_task>");
    await vi.waitFor(async () => {
      const snapB = await host.statusFromCli({ roomId: room.roomId, memberHandle: "alpha" });
      expect(snapB.members[0]?.currentTask).toContain("Follow-up task B");
    });

    // 4. Queued internal dispatch failing during promotion (missing Role on freshContext reset)
    //    appends an internal failure report and wakes Lead when Lead is not waiting.
    const dFailPromote = await host.dispatchFromCli(
      {
        roomId: room.roomId,
        memberHandle: "alpha",
        content: "Queued fresh task whose role is deleted",
        freshContext: true,
      },
      lead.threadId,
    );
    expect(dFailPromote.queued).toBe(true);
    roleDeleted = true;
    activeTurns.delete(turnB.threadId);
    host.turnCompleted(turnB.threadId, turnB.turnId, () => "[[NO_REPLY]]");
    await vi.waitFor(() =>
      expect(
        delivered.some(
          (d) =>
            d.threadId === lead.threadId &&
            d.context.includes("original Role") &&
            d.context.includes("ephemeral-role"),
        ),
      ).toBe(true),
    );
    const leadFailNotice = delivered.at(-1)!;
    activeTurns.delete(leadFailNotice.threadId);
    host.turnCompleted(leadFailNotice.threadId, leadFailNotice.turnId, () => "[[NO_REPLY]]");
    const msgs = await store.readGroupMessages(room.roomId, {});
    expect(
      msgs.messages.some(
        (m) =>
          m.channel === "internal" &&
          m.kind === "report" &&
          m.dispatchId === dFailPromote.dispatchId &&
          m.content.includes("ephemeral-role"),
      ),
    ).toBe(true);

    // 5. Workbench Lead invariants: cannot clear Lead via update; removing Lead promotes active member,
    //    and rejects removal when all remaining members are muted.
    await expect(host.update({ roomId: room.roomId, leaderMemberId: null })).rejects.toThrow(
      /Workbench rooms require a Lead coordinator/u,
    );
    await host.updateMember({ roomId: room.roomId, memberId: alpha.memberId, status: "muted" });
    await host.updateMember({ roomId: room.roomId, memberId: extb.memberId, status: "muted" });
    await expect(
      host.removeMember({ roomId: room.roomId, memberId: lead.memberId }),
    ).rejects.toThrow(/remaining members are muted/u);
    await host.updateMember({ roomId: room.roomId, memberId: extb.memberId, status: "active" });
    const afterLeadRemove = await host.removeMember({
      roomId: room.roomId,
      memberId: lead.memberId,
    });
    expect(afterLeadRemove.room.leaderMemberId).toBe(extb.memberId);
    expect(afterLeadRemove.room.unmentionedMemberId).toBe(extb.memberId);

    // 6. Selector by memberHandle with allowRemoved prefers newly added active seat over removed seat.
    await host.removeMember({ roomId: room.roomId, memberId: alpha.memberId });
    const reAdded = await host.addMember({
      roomId: room.roomId,
      member: { kind: "harness", harnessId: "codex", handle: "alpha", displayName: "Alpha New" },
    });
    const explainRes = await host.explainFromCli({
      roomId: room.roomId,
      memberHandle: "alpha",
    });
    expect(explainRes.decisions.every((d) => d.memberId === reAdded.member.memberId)).toBe(true);
    const statusRes = await host.statusFromCli({ roomId: room.roomId, memberHandle: "alpha" });
    expect(statusRes.members[0]?.memberId).toBe(reAdded.member.memberId);

    // 7. postFromCli rejects freshContext: true rather than ignoring it.
    await expect(
      host.postFromCli(
        {
          roomId: room.roomId,
          content: "@alpha fresh post attempt",
          freshContext: true,
        },
        ["alpha"],
      ),
    ).rejects.toThrow(/group post does not support freshContext/u);
  } finally {
    host.close();
  }
}, 15_000);

it("preserves dispatch pruning window, normal cursor across targeted dispatches, and requester deferred callbacks", async () => {
  // 1. Older waited terminal records must never evict a newly settled record within the 100-record window.
  const tracker = new GroupDispatchTracker();
  const roomId = "room-prune-window";
  const releases: Array<() => void> = [];
  for (let i = 1; i <= 100; i++) {
    const id = `D-${i}`;
    tracker.record(roomId, {
      dispatchId: id,
      dispatchSeq: i,
      targetMemberId: "m-1",
      targetHandle: "alpha",
      targetDisplayName: "Alpha",
      status: "running",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    releases.push(tracker.registerWaiter(roomId, id));
    tracker.complete(roomId, id, "2026-01-01T00:00:01.000Z", 10);
  }
  tracker.record(roomId, {
    dispatchId: "D-101",
    dispatchSeq: 101,
    targetMemberId: "m-1",
    targetHandle: "alpha",
    targetDisplayName: "Alpha",
    status: "running",
    createdAt: "2026-01-01T00:00:02.000Z",
  });
  tracker.complete(roomId, "D-101", "2026-01-01T00:00:03.000Z", 15);
  const rec101 = tracker.get(roomId, "D-101");
  expect(rec101?.status).toBe("completed");
  expect(rec101?.completedAt).toBe("2026-01-01T00:00:03.000Z");
  expect(rec101?.durationMs).toBe(15);
  expect(tracker.get(roomId, "D-1")?.status).toBe("completed");
  // Releasing the waiter on the out-of-window oldest record evicts D-1 while retaining D-101.
  releases[0]!();
  expect(tracker.get(roomId, "D-1")).toBeUndefined();
  expect(tracker.get(roomId, "D-101")?.status).toBe("completed");

  // 2. Targeted dispatch (freshContext: false) must not advance normal lastDeliveredSeq over unread chat messages,
  //    and non-requester waits / failed pre-registered dispatch(wait: true) must preserve and recover Lead callbacks.
  const fixture = createFixture();
  fixtures.push(fixture);
  await fixture.ready;
  const baseStore = fixture.mappingStore;
  let failNextGetGroupRoom = false;
  let armFailOnNextSave = false;
  let failSaveWhenThreadChanges: { memberId: string; oldThreadId: string } | null = null;
  let onNextGetGroupRoom: (() => Promise<void> | void) | null = null;
  const wrappedStore = {
    listGroupRooms: () => baseStore.listGroupRooms(),
    getGroupRoom: async (id: string) => {
      if (failNextGetGroupRoom) {
        failNextGetGroupRoom = false;
        throw new Error("Simulated wait room read failure");
      }
      const hook = onNextGetGroupRoom;
      if (hook) {
        onNextGetGroupRoom = null;
        await hook();
      }
      return baseStore.getGroupRoom(id);
    },
    saveGroupRoom: async (r: Parameters<typeof baseStore.saveGroupRoom>[0]) => {
      if (failSaveWhenThreadChanges) {
        const target = r.members.find((m) => m.memberId === failSaveWhenThreadChanges!.memberId);
        if (target && target.threadId !== failSaveWhenThreadChanges.oldThreadId) {
          failSaveWhenThreadChanges = null;
          throw new Error("Simulated promote reset save failure");
        }
      }
      const saved = await baseStore.saveGroupRoom(r);
      if (armFailOnNextSave) {
        armFailOnNextSave = false;
        failNextGetGroupRoom = true;
      }
      return saved;
    },
    deleteGroupRoom: (id: string) => baseStore.deleteGroupRoom(id),
    appendGroupMessage: (m: Parameters<typeof baseStore.appendGroupMessage>[0]) =>
      baseStore.appendGroupMessage(m),
    readGroupMessages: (id: string, opts?: Parameters<typeof baseStore.readGroupMessages>[1]) =>
      baseStore.readGroupMessages(id, opts),
    readGroupMemory: (id: string) => baseStore.readGroupMemory(id),
    writeGroupMemory: (id: string, content: string) => baseStore.writeGroupMemory(id, content),
  };

  let seq = 0;
  const activeTurns = new Map<string, string>();
  const delivered: Array<{ threadId: string; turnId: string; context: string }> = [];
  const host = new GroupRoomHost({
    store: wrappedStore,
    getRole: async () => null,
    getThread: async (id) => ({ threadId: id, harnessId: "pi" }),
    createThread: async ({ harnessId }) => ({
      threadId: hostThreadIdSchema.parse(`cursor-cb-thread-${++seq}-${harnessId}`),
    }),
    startTurn: async (threadId, context, claimWake) => {
      if (!claimWake()) return null;
      const turnId = `cursor-cb-turn-${++seq}`;
      activeTurns.set(threadId, turnId);
      delivered.push({ threadId, turnId, context });
      return turnId;
    },
    activeTurn: (threadId) => activeTurns.get(threadId),
    changed: () => {},
    diagnose: () => {},
  });

  try {
    // 2a. Chat room with unmentionedPolicy="none": unread normal message survives a freshContext:false dispatch.
    const { room: chatRoom } = await host.create({
      title: "Cursor Isolation Chat",
      mode: "chat",
      unmentionedPolicy: "none",
      defaultCwd: fixture.mappingStoreDirectory,
      members: [{ kind: "harness", harnessId: "pi", handle: "alpha", displayName: "Alpha" }],
    });
    await host.post({
      roomId: chatRoom.roomId,
      content: "Background context message before targeted dispatch",
    });
    await host.dispatchFromCli({
      roomId: chatRoom.roomId,
      memberHandle: "alpha",
      content: "Targeted task only",
      freshContext: false,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    const targetedTurn = delivered[0]!;
    expect(targetedTurn.context).toContain("Targeted task only");
    expect(targetedTurn.context).not.toContain(
      "Background context message before targeted dispatch",
    );
    activeTurns.delete(targetedTurn.threadId);
    host.turnCompleted(targetedTurn.threadId, targetedTurn.turnId, () => "Targeted done");
    await vi.waitFor(async () => {
      const st = await host.statusFromCli({ roomId: chatRoom.roomId, memberHandle: "alpha" });
      expect(st.members[0]?.activeDispatchId).toBeUndefined();
      expect(st.members[0]?.runtimeState).toBe("idle");
    });

    const chatAlpha = chatRoom.members[0]!;
    const normalPost = await host.post({
      roomId: chatRoom.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", chatAlpha.memberId)} Now summarize earlier background context`,
    });
    expect(normalPost.awakenedMemberIds).toEqual([chatAlpha.memberId]);
    await vi.waitFor(() => expect(delivered).toHaveLength(2));
    const normalTurn = delivered[1]!;
    expect(normalTurn.context).toContain("Background context message before targeted dispatch");
    expect(normalTurn.context).toContain("Now summarize earlier background context");
    expect(normalTurn.context).not.toContain("Targeted task only");
    activeTurns.delete(normalTurn.threadId);
    host.turnCompleted(normalTurn.threadId, normalTurn.turnId, () => "[[NO_REPLY]]");

    // 2b. Workbench: non-requester wait does not consume Lead's deferred callback, and failed
    //     pre-registered dispatchFromCli(wait: true) recovers the unconsumed callback for Lead.
    const { room: wbRoom } = await host.create({
      title: "Deferred Callback Recovery",
      mode: "workbench",
      defaultCwd: fixture.mappingStoreDirectory,
      members: [
        { kind: "harness", harnessId: "pi", handle: "lead", displayName: "Lead" },
        { kind: "harness", harnessId: "pi", handle: "worker1", displayName: "Worker One" },
        { kind: "harness", harnessId: "pi", handle: "worker2", displayName: "Worker Two" },
      ],
    });
    const [wbLead] = wbRoom.members;

    // 2b-i. Non-requester wait must not delete requester's deferred callback when Lead's batch wait fails.
    const d1 = await host.dispatchFromCli(
      {
        roomId: wbRoom.roomId,
        memberHandle: "worker1",
        content: "Task one",
        freshContext: false,
      },
      wbLead!.threadId,
    );
    const d2 = await host.dispatchFromCli(
      {
        roomId: wbRoom.roomId,
        memberHandle: "worker2",
        content: "Task two",
        freshContext: false,
      },
      wbLead!.threadId,
    );
    await vi.waitFor(() => expect(delivered).toHaveLength(4));
    const w1Turn = delivered.find((d) => d.context.includes("Task one"))!;
    const w2Turn = delivered.find((d) => d.context.includes("Task two"))!;

    const leadBatchWait = host.waitFromCli(
      {
        roomId: wbRoom.roomId,
        all: true,
        dispatchIds: [d1.dispatchId, d2.dispatchId],
        timeoutMs: 120,
      },
      wbLead!.threadId,
    );
    // Let leadBatchWait register its waiter before d1 completes.
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Complete d1 while Lead is waiting on both d1 and d2: d1's callback is deferred for Lead.
    activeTurns.delete(w1Turn.threadId);
    host.turnCompleted(w1Turn.threadId, w1Turn.turnId, () => "Worker1 report preserved");
    // A non-requester (user) waits on d1 and receives its result; this must NOT delete Lead's deferred callback.
    const userRes = await host.waitFromCli({
      roomId: wbRoom.roomId,
      dispatchId: d1.dispatchId,
      timeoutMs: 2_000,
    });
    expect(userRes.matched).toBe(true);
    expect(userRes.latestMessage?.content).toBe("Worker1 report preserved");

    // Lead's batch wait fails before delivering d1 -> Lead must still recover d1's deferred callback.
    failNextGetGroupRoom = true;
    await expect(leadBatchWait).rejects.toThrow(/Simulated wait room read failure/u);
    await vi.waitFor(() =>
      expect(
        delivered.some(
          (d) => d.threadId === wbLead!.threadId && d.context.includes("Worker1 report preserved"),
        ),
      ).toBe(true),
    );
    const leadRecovered1 = delivered.at(-1)!;
    activeTurns.delete(leadRecovered1.threadId);
    host.turnCompleted(leadRecovered1.threadId, leadRecovered1.turnId, () => "[[NO_REPLY]]");
    // Finish d2 cleanly and drain its Lead callback.
    activeTurns.delete(w2Turn.threadId);
    host.turnCompleted(w2Turn.threadId, w2Turn.turnId, () => "Worker2 done");
    await vi.waitFor(() =>
      expect(
        delivered.some(
          (d) => d.threadId === wbLead!.threadId && d.context.includes("Worker2 done"),
        ),
      ).toBe(true),
    );
    const leadW2 = delivered.at(-1)!;
    activeTurns.delete(leadW2.threadId);
    host.turnCompleted(leadW2.threadId, leadW2.turnId, () => "[[NO_REPLY]]");

    // 2b-ii. Pre-registered dispatchFromCli(wait: true) recovers deferred callback when waitFromCli fails.
    const beforePreCount = delivered.length;
    const preWaitCall = host.dispatchFromCli(
      {
        roomId: wbRoom.roomId,
        memberHandle: "worker1",
        content: "Pre-waiter failure recovery task",
        freshContext: false,
        wait: true,
        timeoutMs: 2_000,
      },
      wbLead!.threadId,
    );
    await vi.waitFor(() => expect(delivered.length).toBeGreaterThan(beforePreCount));
    const preWorkerTurn = delivered[beforePreCount]!;
    // Arm failure right after turnCompleted persists the report so waitFromCli's next room read fails.
    armFailOnNextSave = true;
    activeTurns.delete(preWorkerTurn.threadId);
    host.turnCompleted(preWorkerTurn.threadId, preWorkerTurn.turnId, () => "Recovered report body");
    await expect(preWaitCall).rejects.toThrow(/Simulated wait room read failure/u);
    await vi.waitFor(() =>
      expect(
        delivered.some(
          (d) => d.threadId === wbLead!.threadId && d.context.includes("Recovered report body"),
        ),
      ).toBe(true),
    );
    const leadRecovered2 = delivered.at(-1)!;
    activeTurns.delete(leadRecovered2.threadId);
    host.turnCompleted(leadRecovered2.threadId, leadRecovered2.turnId, () => "[[NO_REPLY]]");

    // 2b-iii. Failed save during queued freshContext promotion writes the failure report against
    //         persisted room state without committing the uncommitted reset Thread binding.
    const worker1Member = wbRoom.members.find((m) => m.handle === "worker1")!;
    const originalWorker1ThreadId = worker1Member.threadId;
    const beforeHoldCount = delivered.length;
    await host.dispatchFromCli(
      {
        roomId: wbRoom.roomId,
        memberHandle: "worker1",
        content: "Hold worker1 busy before queued fresh promote",
        freshContext: false,
      },
      wbLead!.threadId,
    );
    await vi.waitFor(() => expect(delivered.length).toBeGreaterThan(beforeHoldCount));
    const holdTurn = delivered[beforeHoldCount]!;
    const queuedFresh = await host.dispatchFromCli(
      {
        roomId: wbRoom.roomId,
        memberHandle: "worker1",
        content: "Queued fresh task whose promote save fails",
        freshContext: true,
      },
      wbLead!.threadId,
    );
    expect(queuedFresh.queued).toBe(true);
    failSaveWhenThreadChanges = {
      memberId: worker1Member.memberId,
      oldThreadId: originalWorker1ThreadId,
    };
    activeTurns.delete(holdTurn.threadId);
    host.turnCompleted(holdTurn.threadId, holdTurn.turnId, () => "Hold done");
    const failedPromoteRes = await host.waitFromCli(
      { roomId: wbRoom.roomId, dispatchId: queuedFresh.dispatchId, timeoutMs: 2_000 },
      wbLead!.threadId,
    );
    expect(failedPromoteRes.matched).toBe(false);
    expect(failedPromoteRes.reason).toBe("failed");
    expect(failedPromoteRes.latestMessage?.content).toContain(
      "Simulated promote reset save failure",
    );
    const persistedAfterFail = await baseStore.getGroupRoom(wbRoom.roomId);
    const persistedWorker1 = persistedAfterFail?.members.find(
      (m) => m.memberId === worker1Member.memberId,
    );
    expect(persistedWorker1?.threadId).toBe(originalWorker1ThreadId);
    expect(persistedWorker1?.resetCount ?? 0).toBe(0);

    // 2b-iv. Single-dispatch wait whose dispatch completes during the room read right past
    //        the timeout deadline must return the terminal completed result with latestMessage.
    const beforeRaceCount = delivered.length;
    const dRace = await host.dispatchFromCli(
      {
        roomId: wbRoom.roomId,
        memberHandle: "worker2",
        content: "Complete right before deadline expires",
        freshContext: false,
      },
      wbLead!.threadId,
    );
    await vi.waitFor(() => expect(delivered.length).toBeGreaterThan(beforeRaceCount));
    const raceTurn = delivered[beforeRaceCount]!;
    let getRoomCall = 0;
    onNextGetGroupRoom = () => {
      // First getGroupRoom is inside waitFromCli's initial room lock; hook the second call inside evaluate().
      getRoomCall += 1;
      if (getRoomCall === 1) {
        onNextGetGroupRoom = async () => {
          activeTurns.delete(raceTurn.threadId);
          host.turnCompleted(raceTurn.threadId, raceTurn.turnId, () => "Completed on deadline");
          await new Promise((resolve) => setTimeout(resolve, 60));
        };
      }
    };
    const raceRes = await host.waitFromCli(
      { roomId: wbRoom.roomId, dispatchId: dRace.dispatchId, timeoutMs: 25 },
      wbLead!.threadId,
    );
    expect(raceRes.matched).toBe(true);
    expect(raceRes.timedOut).toBe(false);
    expect(raceRes.reason).toBe("completed");
    expect(raceRes.latestMessage?.content).toBe("Completed on deadline");
  } finally {
    host.close();
  }
}, 15_000);
