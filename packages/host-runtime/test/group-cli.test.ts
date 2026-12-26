import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import {
  GROUPS_CREATE_METHOD,
  GROUPS_GET_METHOD,
  GROUPS_POST_MESSAGE_METHOD,
  GROUPS_READ_MESSAGES_METHOD,
  GROUPS_REMOVE_MEMBER_METHOD,
  GROUPS_UPDATE_MEMBER_METHOD,
  GROUPS_UPDATE_METHOD,
  GROUP_MEMORY_HARD_MAX_BYTES,
  ROLES_SAVE_METHOD,
  formatGroupMemberMentionLink,
  groupCliAckResultSchema,
  groupCliDeleteResultSchema,
  groupCliListResultSchema,
  groupCliRemoveMemberResultSchema,
  groupsAddMemberResultSchema,
  groupsCreateResultSchema,
  groupsGetResultSchema,
  groupsPostMessageResultSchema,
  groupsReadMemoryResultSchema,
  groupsReadMessagesResultSchema,
  groupsUpdateMemoryResultSchema,
  hostThreadIdSchema,
} from "@codexhost/shared-contracts";
import { expect, it, vi } from "vitest";
import { boundDelegationToken } from "../src/bearer-token.js";
import { cliCredentialsPath } from "../src/cli-credentials.js";
import { runDelegationCli } from "../src/delegation-cli.js";
import { DelegationControlRegistry } from "../src/delegation-control-registry.js";
import {
  GROUP_CLI_ACK,
  GROUP_CLI_DELETE,
  GROUP_CLI_MEMBER_ADD,
  GROUP_CLI_MEMBER_REBIND,
  GROUP_CLI_MEMBER_REMOVE,
  GROUP_CLI_MEMBER_RESET,
  GROUP_CLI_POST,
  GROUP_CLI_RESET,
  routeGroupCliRequest,
  runGroupCli,
} from "../src/group-cli.js";
import { startDelegationControlServer } from "../src/delegation-control-server.js";
import { externalClientRouter } from "../src/external-client-routes.js";
import {
  externalClientDescriptorPath,
  startExternalClientServer,
} from "../src/external-client-server.js";
import { ExternalClientRegistry } from "../src/external-clients.js";
import { acknowledgeGroupMemberFromCli } from "../src/group-room-cli-lifecycle.js";
import type { Wake } from "../src/group-wakes.js";
import {
  createFixture,
  messageParams,
  startExternalThread,
  startPiTurn,
  stopFixture,
} from "./app-server-host-fixture.js";

async function cli(environment: NodeJS.ProcessEnv, arguments_: string[], text?: string) {
  const output = new PassThrough();
  const diagnosticOutput = new PassThrough();
  const code = await runDelegationCli({
    arguments: arguments_,
    environment,
    output,
    diagnosticOutput,
    ...(text === undefined ? {} : { stdin: Readable.from([text]) }),
  });
  return {
    code,
    output: output.read()?.toString() ?? "",
    error: diagnosticOutput.read()?.toString() ?? "",
  };
}

it("keeps thread send and watch private when the leader posts through the managed CLI", async () => {
  const registry = new DelegationControlRegistry();
  const fixture = createFixture({
    onDelegationApi: (api) => registry.register(api, { harnessCatalog: true }),
  });
  const token = "test-control-token";
  const internal = await startDelegationControlServer({ api: registry, token });
  try {
    await fixture.ready;
    const created = await fixture.host.handleClientRequest(GROUPS_CREATE_METHOD, {
      defaultCwd: "/synthetic",
      leaderMemberIndex: 0,
      members: [
        { kind: "harness", harnessId: "pi", handle: "lead" },
        { kind: "harness", harnessId: "pi", handle: "reviewer" },
      ],
    });
    if ("error" in created) throw new Error(created.error.message);
    const { roomId, members } = groupsCreateResultSchema.parse(created.result).room;
    const threadId = members[0]!.threadId;
    const notifyThreadId = await startExternalThread(fixture, "codexhost/pi-native", 31);
    await registry.send({ threadId, callerThreadId: notifyThreadId, message: "private brief" });
    await registry.watch({ threadId, notifyThreadId, timeoutMs: 60_000 });
    const result = await cli(
      {
        CODEXHOST_RUNTIME_ENDPOINT: internal.endpoint,
        CODEXHOST_RUNTIME_TOKEN: boundDelegationToken(token, threadId),
      },
      ["group", "post", roomId, "--to", "@reviewer", "--message", "review", "--format", "json"],
    );
    expect(result.code, result.error).toBe(0);
    expect(JSON.parse(result.output)).toMatchObject({
      message: { seq: 1, source: "direct_turn" },
      awakenedMemberIds: [members[1]!.memberId],
    });
    const leader = fixture.adapter.sessions[0]!;
    leader.appendText("private receipt");
    leader.succeedTurn();
    await fixture.collector.waitFor(
      (event) =>
        event.method === "item/started" &&
        messageParams(event).threadId === notifyThreadId &&
        JSON.stringify(messageParams(event).item).includes(`(thread://${threadId}): completed`),
    );
    const read = await fixture.host.handleClientRequest(GROUPS_READ_MESSAGES_METHOD, { roomId });
    if ("error" in read) throw new Error(read.error.message);
    expect(groupsReadMessagesResultSchema.parse(read.result).messages).toMatchObject([
      { content: "review" },
    ]);
  } finally {
    await internal.close();
    registry.close();
    await stopFixture(fixture);
  }
});

it("posts through both credential paths, supports repeated --to and stdin, and reads public sequence ranges", async () => {
  const registry = new DelegationControlRegistry();
  const fixture = createFixture({
    onDelegationApi: (api) => registry.register(api, { harnessCatalog: true }),
  });
  const environment = {
    HOME: fixture.mappingStoreDirectory,
    CODEXHOST_DATA_DIR: fixture.mappingStoreDirectory,
  };
  const token = "test-control-token";
  const localToken = `chc_${"a".repeat(43)}`;
  const internal = await startDelegationControlServer({ api: registry, token });
  const local = await startExternalClientServer({
    port: 0,
    route: externalClientRouter({ api: registry }),
    descriptorPath: externalClientDescriptorPath(environment),
    clients: new ExternalClientRegistry(
      path.join(fixture.mappingStoreDirectory, "clients.json"),
      localToken,
    ),
    cliCredentials: { path: cliCredentialsPath(environment), token: localToken },
  });
  try {
    expect(local).toBeDefined();
    await fixture.ready;
    const created = await fixture.host.handleClientRequest(GROUPS_CREATE_METHOD, {
      defaultCwd: "/synthetic",
      members: [
        { kind: "harness", harnessId: "pi", handle: "alice" },
        { kind: "harness", harnessId: "pi", handle: "bob" },
      ],
    });
    if ("error" in created) throw new Error(created.error.message);
    const {
      roomId,
      members: [alice, bob],
    } = groupsCreateResultSchema.parse(created.result).room;
    const human = await cli(environment, [
      "group",
      "post",
      roomId,
      "--to",
      "@alice",
      "--to=@Bob",
      "--message",
      "Please coordinate",
      "--format",
      "compact",
    ]);
    expect(human.code, human.error).toBe(0);
    expect(human.output.trim().split("\n")).toHaveLength(1);
    expect(JSON.parse(human.output)).toMatchObject({
      message: { senderType: "user", seq: 1 },
      awakenedMemberIds: [alice!.memberId, bob!.memberId],
    });
    await vi.waitFor(async () => {
      const current = await fixture.host.handleClientRequest(GROUPS_GET_METHOD, { roomId });
      if ("error" in current) throw new Error(current.error.message);
      expect(groupsGetResultSchema.parse(current.result).room?.members[0]?.lastDeliveredSeq).toBe(
        1,
      );
    });
    const managed = {
      ...environment,
      CODEXHOST_RUNTIME_ENDPOINT: internal.endpoint,
      CODEXHOST_RUNTIME_TOKEN: boundDelegationToken(token, alice!.threadId),
      CODEXHOST_THREAD_ID: bob!.threadId, // A bound token, not the environment claim, supplies identity.
    };
    const memberWhileBusy = await cli(
      managed,
      ["group", "post", roomId, "--to", "@bob", "--message-file", "-"],
      "Update\n@all (ignored for agents)\n",
    );
    expect(memberWhileBusy.code, memberWhileBusy.error).toBe(0);
    expect(JSON.parse(memberWhileBusy.output)).toMatchObject({
      message: {
        senderType: "agent",
        senderHandle: "alice",
        hopCount: 0,
        sourceTurnId: expect.any(String),
        mentionedMemberIds: [bob!.memberId],
        content: "Update\n@all (ignored for agents)",
      },
      room: { humanEpoch: 1 },
      // Explicit @mention queues for busy-turn coalescing rather than silently dropping.
      awakenedMemberIds: [bob!.memberId],
    });
    // Complete @bob's initial room turn so @bob becomes idle, then verify @alice can wake @bob.
    fixture.adapter.sessions[1]!.appendText("bob done");
    fixture.adapter.sessions[1]!.succeedTurn();
    await vi.waitFor(async () => {
      const current = await fixture.host.handleClientRequest(GROUPS_GET_METHOD, { roomId });
      if ("error" in current) throw new Error(current.error.message);
      expect(groupsGetResultSchema.parse(current.result).room?.lastSeq).toBe(3);
    });
    const member = await cli(managed, [
      "group",
      "post",
      roomId,
      "--to",
      "@bob",
      "--message",
      "Follow-up when idle",
    ]);
    expect(member.code, member.error).toBe(0);
    expect(JSON.parse(member.output)).toMatchObject({
      message: {
        senderType: "agent",
        senderHandle: "alice",
        mentionedMemberIds: [bob!.memberId],
        content: "Follow-up when idle",
      },
      room: { humanEpoch: 1 },
      awakenedMemberIds: [bob!.memberId],
    });
    const read = await cli(managed, [
      "group",
      "read",
      roomId,
      "--from",
      "2",
      "--to",
      "2",
      "--limit",
      "1",
      "--format",
      "text",
    ]);
    expect(read).toMatchObject({
      code: 0,
      output: "[2] @alice (agent): Update\n@all (ignored for agents)\n",
    });
    // Complete @alice's initial turn so @alice has no activeTurn, then post via CLI while idle
    // and confirm cached reads through handleGroupRoomRequest pass jsonValueSchema.parse.
    fixture.adapter.sessions[0]!.appendText("alice done");
    fixture.adapter.sessions[0]!.succeedTurn();
    await vi.waitFor(async () => {
      const current = await fixture.host.handleClientRequest(GROUPS_GET_METHOD, { roomId });
      if ("error" in current) throw new Error(current.error.message);
      expect(
        groupsGetResultSchema
          .parse(current.result)
          .messages.some((message) => message.content === "alice done"),
      ).toBe(true);
    });
    const idleMemberPost = await cli(managed, [
      "group",
      "post",
      roomId,
      "--message",
      "Idle member status update",
    ]);
    expect(idleMemberPost.code, idleMemberPost.error).toBe(0);
    const currentAfterIdlePost = await fixture.host.handleClientRequest(GROUPS_GET_METHOD, {
      roomId,
    });
    if ("error" in currentAfterIdlePost) throw new Error(currentAfterIdlePost.error.message);
    const idleGetMessage = groupsGetResultSchema
      .parse(currentAfterIdlePost.result)
      .messages.find((message) => message.content === "Idle member status update");
    expect(idleGetMessage).toBeDefined();
    expect(Object.hasOwn(idleGetMessage!, "sourceTurnId")).toBe(false);

    const readAfterIdlePost = await fixture.host.handleClientRequest(GROUPS_READ_MESSAGES_METHOD, {
      roomId,
    });
    if ("error" in readAfterIdlePost) throw new Error(readAfterIdlePost.error.message);
    const idleReadMessage = groupsReadMessagesResultSchema
      .parse(readAfterIdlePost.result)
      .messages.find((message) => message.content === "Idle member status update");
    expect(idleReadMessage).toBeDefined();
    expect(Object.hasOwn(idleReadMessage!, "sourceTurnId")).toBe(false);
    const noIdentity = await cli(
      { ...managed, CODEXHOST_RUNTIME_TOKEN: token, CODEXHOST_THREAD_ID: "" },
      ["group", "post", roomId, "--message", "Cannot reset epoch"],
    );
    expect(noIdentity.code).not.toBe(0);
    expect(noIdentity.error).toContain("FORBIDDEN");
  } finally {
    await local?.close();
    await internal.close();
    await stopFixture(fixture);
  }
});

it("explains commands without a Host and rejects conflicting post input before connecting", async () => {
  expect(await cli({}, ["group", "--help"])).toMatchObject({
    code: 0,
    output: expect.stringContaining("codexhost group list"),
  });
  expect(await cli({}, ["group", "--help"])).toMatchObject({
    code: 0,
    output: expect.stringContaining("codexhost group member rebind"),
  });
  expect(await cli({}, ["group", "list", "--help"])).toMatchObject({
    code: 0,
    output: expect.stringContaining("--thread <threadId>"),
  });
  expect(await cli({}, ["group", "member", "--help"])).toMatchObject({
    code: 0,
    output: expect.stringContaining("codexhost group member rebind"),
  });
  expect(await cli({}, ["group", "member", "rebind", "--help"])).toMatchObject({
    code: 0,
    output: expect.stringContaining("--redeliver-from <seq>"),
  });
  expect(await cli({}, ["group", "post", "--help"])).toMatchObject({
    code: 0,
    output: expect.stringContaining("--notice"),
  });
  expect(await cli({}, ["group", "--help"])).toMatchObject({
    code: 0,
    output: expect.stringContaining("codexhost group memory read"),
  });
  expect(await cli({}, ["group", "memory", "--help"])).toMatchObject({
    code: 0,
    output: expect.stringContaining("codexhost group memory update"),
  });
  expect(await cli({}, ["group", "memory", "read", "--help"])).toMatchObject({
    code: 0,
    output: expect.stringContaining("1–256 KiB"),
  });
  expect(await cli({}, ["group", "memory", "update", "--help"])).toMatchObject({
    code: 0,
    output: expect.stringContaining("--expected-version"),
  });
  expect(await cli({}, ["group", "memory", "update", "--help"])).toMatchObject({
    code: 0,
    output: expect.stringContaining("1–256 KiB"),
  });
  expect(await cli({}, ["group", "memory", "update", "--help"])).toMatchObject({
    code: 0,
    output: expect.stringContaining("16 KiB"),
  });
  const clearWithContent = await cli({}, [
    "group",
    "memory",
    "update",
    "2fa2c08a-d0af-42e5-bc88-a391787ea685",
    "--clear",
    "--content",
    "conflict",
  ]);
  expect(clearWithContent.code).not.toBe(0);
  expect(clearWithContent.error).toContain("--clear cannot be combined");
  const invalid = await cli({}, [
    "group",
    "post",
    "2fa2c08a-d0af-42e5-bc88-a391787ea685",
    "--message",
    "text",
    "--message-file",
    "-",
  ]);
  expect(invalid.code).not.toBe(0);
  expect(invalid.error).toContain("mutually exclusive");
  const noticeWithTo = await cli({}, [
    "group",
    "post",
    "2fa2c08a-d0af-42e5-bc88-a391787ea685",
    "--notice",
    "--to",
    "@alice",
    "--message",
    "text",
  ]);
  expect(noticeWithTo.code).not.toBe(0);
  expect(noticeWithTo.error).toContain("cannot be combined with --to");
  const oversizedNotice = await cli({}, [
    "group",
    "post",
    "2fa2c08a-d0af-42e5-bc88-a391787ea685",
    "--notice",
    "--message",
    "x".repeat(2001),
  ]);
  expect(oversizedNotice.code).not.toBe(0);
  expect(oversizedNotice.error).toContain("2000");
});

it("supports group list, member rebind, session reset, and system notices with read/dispatch/agent scoping", async () => {
  const registry = new DelegationControlRegistry();
  const fixture = createFixture({
    onDelegationApi: (api) => registry.register(api, { harnessCatalog: true }),
  });
  const environment = {
    HOME: fixture.mappingStoreDirectory,
    CODEXHOST_DATA_DIR: fixture.mappingStoreDirectory,
  };
  const token = "test-control-token";
  const localToken = `chc_${"a".repeat(43)}`;
  const clients = new ExternalClientRegistry(
    path.join(fixture.mappingStoreDirectory, "clients.json"),
    localToken,
  );
  const readClient = await clients.add("observer", "read");
  const dispatchClient = await clients.add("operator", "dispatch");
  const internal = await startDelegationControlServer({ api: registry, token });
  const local = await startExternalClientServer({
    port: 0,
    route: externalClientRouter({ api: registry }),
    descriptorPath: externalClientDescriptorPath(environment),
    clients,
    cliCredentials: { path: cliCredentialsPath(environment), token: localToken },
  });
  try {
    expect(local).toBeDefined();
    await fixture.ready;
    const savedRole = await fixture.host.handleClientRequest(ROLES_SAVE_METHOD, {
      slug: "reviewer",
      name: "Reviewer",
      description: "Checks diffs",
      instructions: "Review carefully",
      harnessId: "pi",
      avatar: "builtin:reviewer-otter",
      accentColor: "sage",
    });
    if ("error" in savedRole) throw new Error(savedRole.error.message);

    const createdRoom1 = await fixture.host.handleClientRequest(GROUPS_CREATE_METHOD, {
      title: "Design Room",
      defaultCwd: "/synthetic",
      members: [
        { kind: "role", roleSlug: "reviewer", handle: "alice" },
        { kind: "harness", harnessId: "pi", handle: "bob" },
        { kind: "harness", harnessId: "pi", handle: "gone" },
      ],
    });
    if ("error" in createdRoom1) throw new Error(createdRoom1.error.message);
    const room1 = groupsCreateResultSchema.parse(createdRoom1.result).room;
    const [alice, bob, gone] = room1.members;
    const removedGone = await fixture.host.handleClientRequest(GROUPS_REMOVE_MEMBER_METHOD, {
      roomId: room1.roomId,
      memberId: gone!.memberId,
    });
    if ("error" in removedGone) throw new Error(removedGone.error.message);

    const createdRoom2 = await fixture.host.handleClientRequest(GROUPS_CREATE_METHOD, {
      title: "Ops Room",
      defaultCwd: "/synthetic",
      members: [
        { kind: "existing", threadId: bob!.threadId, handle: "bob" },
        { kind: "harness", harnessId: "pi", handle: "carol" },
      ],
    });
    if ("error" in createdRoom2) throw new Error(createdRoom2.error.message);
    const room2 = groupsCreateResultSchema.parse(createdRoom2.result).room;
    const carol = room2.members[1]!;

    const readEnv = { ...environment, CODEXHOST_CLIENT_TOKEN: readClient.token };
    const dispatchEnv = { ...environment, CODEXHOST_CLIENT_TOKEN: dispatchClient.token };
    const aliceAgentEnv = {
      ...environment,
      CODEXHOST_RUNTIME_ENDPOINT: internal.endpoint,
      CODEXHOST_RUNTIME_TOKEN: boundDelegationToken(token, alice!.threadId),
      CODEXHOST_THREAD_ID: carol.threadId,
    };

    // Read-scope external client can list all rooms (without message bodies) and filter by --thread.
    const allRooms = await cli(readEnv, ["group", "list"]);
    expect(allRooms.code, allRooms.error).toBe(0);
    expect(JSON.parse(allRooms.output)).toMatchObject({
      rooms: expect.arrayContaining([
        expect.objectContaining({ roomId: room1.roomId, title: "Design Room", memberCount: 2 }),
        expect.objectContaining({ roomId: room2.roomId, title: "Ops Room", memberCount: 2 }),
      ]),
    });
    expect(JSON.parse(allRooms.output).rooms[0]).not.toHaveProperty("member");
    expect(JSON.parse(allRooms.output).rooms[0]).not.toHaveProperty("messages");

    const aliceRooms = await cli(readEnv, [
      "group",
      "list",
      "--thread",
      `codex://threads/${alice!.threadId}`,
      "--format",
      "json",
    ]);
    expect(aliceRooms.code, aliceRooms.error).toBe(0);
    expect(JSON.parse(aliceRooms.output)).toEqual({
      rooms: [
        expect.objectContaining({
          roomId: room1.roomId,
          title: "Design Room",
          memberCount: 2,
          member: {
            memberId: alice!.memberId,
            threadId: alice!.threadId,
            handle: "alice",
            displayName: "Reviewer",
            status: "active",
            harnessId: "pi",
            roleSlug: "reviewer",
            roleName: "Reviewer",
          },
        }),
      ],
    });

    const aliceText = await cli(readEnv, [
      "group",
      "list",
      "--thread",
      alice!.threadId,
      "--format",
      "text",
    ]);
    expect(aliceText.code, aliceText.error).toBe(0);
    expect(aliceText.output).toContain(room1.roomId);
    expect(aliceText.output).toContain("@alice");
    expect(aliceText.output).toContain("role=Reviewer");

    // Removed membership is excluded from --thread listing.
    const goneRooms = await cli(readEnv, ["group", "list", "--thread", gone!.threadId]);
    expect(goneRooms.code, goneRooms.error).toBe(0);
    expect(JSON.parse(goneRooms.output)).toEqual({ rooms: [] });

    // Agent caller only sees rooms it belongs to, even when passing another member's --thread.
    const agentOwnList = await cli(aliceAgentEnv, ["group", "list"]);
    expect(agentOwnList.code, agentOwnList.error).toBe(0);
    expect(JSON.parse(agentOwnList.output).rooms.map((r: { roomId: string }) => r.roomId)).toEqual([
      room1.roomId,
    ]);

    const agentWithTeammate = await cli(aliceAgentEnv, [
      "group",
      "list",
      "--thread",
      bob!.threadId,
    ]);
    expect(agentWithTeammate.code, agentWithTeammate.error).toBe(0);
    expect(
      JSON.parse(agentWithTeammate.output).rooms.map((r: { roomId: string }) => r.roomId),
    ).toEqual([room1.roomId]);

    const agentWithOther = await cli(aliceAgentEnv, ["group", "list", "--thread", carol.threadId]);
    expect(agentWithOther.code, agentWithOther.error).toBe(0);
    expect(JSON.parse(agentWithOther.output)).toEqual({ rooms: [] });

    // Post one message so --redeliver-from 1 is valid, then test system notice permissions & behavior.
    const seedPost = await cli(dispatchEnv, [
      "group",
      "post",
      room1.roomId,
      "--message",
      "Initial context",
    ]);
    expect(seedPost.code, seedPost.error).toBe(0);

    const agentNotice = await cli(aliceAgentEnv, [
      "group",
      "post",
      room1.roomId,
      "--notice",
      "--message",
      "Agent cannot post notice",
    ]);
    expect(agentNotice.code).not.toBe(0);
    expect(agentNotice.error).toContain("FORBIDDEN");

    const readNotice = await cli(readEnv, [
      "group",
      "post",
      room1.roomId,
      "--notice",
      "--message",
      "Read client cannot post notice",
    ]);
    expect(readNotice.code).not.toBe(0);
    expect(readNotice.error).toContain("FORBIDDEN");

    const dispatchNotice = await cli(dispatchEnv, [
      "group",
      "post",
      room1.roomId,
      "--notice",
      "--message",
      "Seat rotated to backup thread",
      "--format",
      "text",
    ]);
    expect(dispatchNotice.code, dispatchNotice.error).toBe(0);
    expect(dispatchNotice.output).toBe("[2] system (system): Seat rotated to backup thread\n");

    // Rebind permissions: read client gets FORBIDDEN; dispatch client succeeds by @handle and memberId.
    const backupThread = await startExternalThread(fixture, "codexhost/pi-native", 11);
    const backupThread2 = await startExternalThread(fixture, "codexhost/pi-native", 12);

    const readRebind = await cli(readEnv, [
      "group",
      "member",
      "rebind",
      room1.roomId,
      "--member",
      "@alice",
      "--thread",
      backupThread,
    ]);
    expect(readRebind.code).not.toBe(0);
    expect(readRebind.error).toContain("FORBIDDEN");

    const rebindByHandle = await cli(dispatchEnv, [
      "group",
      "member",
      "rebind",
      room1.roomId,
      "--member",
      "@Alice",
      "--thread",
      `codex://threads/${backupThread}`,
      "--redeliver-from",
      "1",
      "--note",
      "Backup seat",
      "--format",
      "text",
    ]);
    expect(rebindByHandle.code, rebindByHandle.error).toBe(0);
    expect(rebindByHandle.output).toContain(`@alice [${alice!.memberId}]`);
    expect(rebindByHandle.output).toContain(`${alice!.threadId} -> ${backupThread}`);
    expect(rebindByHandle.output).toContain("awakened=true");

    const rebindById = await cli(dispatchEnv, [
      "group",
      "member",
      "rebind",
      room1.roomId,
      "--member",
      alice!.memberId,
      "--thread",
      backupThread2,
      "--format",
      "compact",
    ]);
    expect(rebindById.code, rebindById.error).toBe(0);
    expect(JSON.parse(rebindById.output)).toMatchObject({
      previousThreadId: backupThread,
      awakened: false,
      member: {
        memberId: alice!.memberId,
        handle: "alice",
        threadId: backupThread2,
        formerThreadIds: [alice!.threadId, backupThread],
        lastRosterVersion: 0,
      },
    });
    const formerCallerList = await cli(aliceAgentEnv, ["group", "list", "--thread", backupThread2]);
    expect(formerCallerList.code, formerCallerList.error).toBe(0);
    expect(JSON.parse(formerCallerList.output)).toEqual({ rooms: [] });
    const formerTargetList = await cli(readEnv, ["group", "list", "--thread", alice!.threadId]);
    expect(formerTargetList.code, formerTargetList.error).toBe(0);
    expect(JSON.parse(formerTargetList.output)).toEqual({ rooms: [] });
    const formerPost = await cli(aliceAgentEnv, [
      "group",
      "post",
      room1.roomId,
      "--message",
      "old",
    ]);
    expect(formerPost.code).not.toBe(0);
    expect(formerPost.error).toContain("FORBIDDEN");

    // Session reset permissions: read client gets FORBIDDEN for both single-seat and room-wide
    // reset; managed agents (even former/outsider threads) and dispatch clients succeed.
    const readReset = await cli(readEnv, [
      "group",
      "member",
      "reset",
      room1.roomId,
      "--member",
      "@alice",
    ]);
    expect(readReset.code).not.toBe(0);
    expect(readReset.error).toContain("FORBIDDEN");
    const readResetAll = await cli(readEnv, ["group", "reset", room1.roomId]);
    expect(readResetAll.code).not.toBe(0);
    expect(readResetAll.error).toContain("FORBIDDEN");
    const agentReset = await cli(aliceAgentEnv, [
      "group",
      "member",
      "reset",
      room1.roomId,
      "--member",
      alice!.memberId,
    ]);
    expect(agentReset.code, agentReset.error).toBe(0);
    const agentResetAll = await cli(aliceAgentEnv, ["group", "reset", room1.roomId]);
    expect(agentResetAll.code, agentResetAll.error).toBe(0);
    // Keep bob's room1 thread aligned for the later room1 memory tests below.
    const bobAfterAgentReset = (
      await (async () => {
        const got = await fixture.host.handleClientRequest(GROUPS_GET_METHOD, {
          roomId: room1.roomId,
        });
        if ("error" in got) throw new Error(got.error.message);
        return groupsGetResultSchema.parse(got.result).room!;
      })()
    ).members.find((m) => m.memberId === bob!.memberId)!;
    const restoreBob = await cli(aliceAgentEnv, [
      "group",
      "member",
      "rebind",
      room1.roomId,
      "--member",
      "@bob",
      "--thread",
      bob!.threadId,
    ]);
    expect(restoreBob.code, restoreBob.error).toBe(0);
    expect(bobAfterAgentReset.threadId).not.toBe(bob!.threadId);

    // Malformed reset arguments are rejected before the CLI contacts the Host.
    for (const [args, message] of [
      [["group", "member", "reset", room1.roomId], "requires --member"],
      [
        ["group", "member", "reset", room1.roomId, "--member", "@alice", "--thread", backupThread],
        "Unknown option '--thread'",
      ],
      [
        ["group", "member", "reset", room1.roomId, "--member", "not a handle"],
        "--member requires @handle, @display name or member UUID",
      ],
      [["group", "reset", room1.roomId, "extra"], "Provide one Group Room UUID"],
      [["group", "reset", "not-a-uuid"], "Provide one Group Room UUID"],
    ] as const) {
      const rejected = await cli({}, [...args]);
      expect(rejected.code, rejected.output).not.toBe(0);
      expect(rejected.error).toContain(message);
    }

    const roomNow = async (roomId: string) => {
      const got = await fixture.host.handleClientRequest(GROUPS_GET_METHOD, { roomId });
      if ("error" in got) throw new Error(got.error.message);
      return groupsGetResultSchema.parse(got.result).room!;
    };
    const beforeReset = await roomNow(room1.roomId);
    const aliceBefore = beforeReset.members.find((m) => m.memberId === alice!.memberId)!;
    const resetByHandle = await cli(dispatchEnv, [
      "group",
      "member",
      "reset",
      room1.roomId,
      "--member",
      "@Alice",
      "--format",
      "text",
    ]);
    expect(resetByHandle.code, resetByHandle.error).toBe(0);
    const afterHandleReset = await roomNow(room1.roomId);
    const aliceAfter = afterHandleReset.members.find((m) => m.memberId === alice!.memberId)!;
    expect(aliceAfter.threadId).not.toBe(aliceBefore.threadId);
    expect(aliceAfter.lastDeliveredSeq).toBe(aliceBefore.lastDeliveredSeq);
    expect(resetByHandle.output).toBe(
      `Reset @alice [${alice!.memberId}] in ${room1.roomId}: ${aliceBefore.threadId} -> ${aliceAfter.threadId} (pi, rosterVersion=${afterHandleReset.rosterVersion}, lastDeliveredSeq=${aliceAfter.lastDeliveredSeq})\n`,
    );

    // @bob's Thread sits in both rooms: resetting its room2 seat leaves the room1 seat untouched.
    const [bobSeat2, carolSeat2] = room2.members;
    const resetById = await cli(dispatchEnv, [
      "group",
      "member",
      "reset",
      room2.roomId,
      "--member",
      bobSeat2!.memberId,
      "--format",
      "compact",
    ]);
    expect(resetById.code, resetById.error).toBe(0);
    const bobReset = JSON.parse(resetById.output);
    expect(bobReset).toMatchObject({
      previousThreadId: bob!.threadId,
      member: { memberId: bobSeat2!.memberId, handle: "bob", lastRosterVersion: 0 },
    });
    expect(bobReset.member.threadId).not.toBe(bob!.threadId);
    expect(
      (await roomNow(room1.roomId)).members.find((m) => m.memberId === bob!.memberId)?.threadId,
    ).toBe(bob!.threadId);

    const afterSeatReset = await roomNow(room2.roomId);
    const resetAll = await cli(dispatchEnv, ["group", "reset", room2.roomId, "--format", "text"]);
    expect(resetAll.code, resetAll.error).toBe(0);
    expect(resetAll.output.split("\n")[0]).toBe(`Reset 2 member session(s) in ${room2.roomId}`);
    for (const seat of [bobSeat2!, carolSeat2!]) {
      expect(resetAll.output).toContain(`reset: @${seat.displayName} [${seat.memberId}]`);
    }
    const afterResetAll = await roomNow(room2.roomId);
    expect(afterResetAll.rosterVersion).toBe(afterSeatReset.rosterVersion + 2);
    expect(afterResetAll.members.map((m) => m.threadId)).not.toContain(bobReset.member.threadId);

    // Shared room memory CLI: read/dispatch/agent scoping, optimistic locking, stdin, and --clear.
    const initialMem = await cli(readEnv, ["group", "memory", "read", room1.roomId]);
    expect(initialMem.code, initialMem.error).toBe(0);
    expect(JSON.parse(initialMem.output)).toMatchObject({
      roomId: room1.roomId,
      memoryVersion: 0,
      content: "",
    });

    const readClientWrite = await cli(readEnv, [
      "group",
      "memory",
      "update",
      room1.roomId,
      "--content",
      "read client forbidden",
    ]);
    expect(readClientWrite.code).not.toBe(0);
    expect(readClientWrite.error).toContain("FORBIDDEN");

    // The credential is valid, but its thread never held a seat in room1 and has left room2.
    const carolAgentEnv = {
      ...environment,
      CODEXHOST_RUNTIME_ENDPOINT: internal.endpoint,
      CODEXHOST_RUNTIME_TOKEN: boundDelegationToken(token, carol.threadId),
    };
    for (const { roomId } of [room1, room2]) {
      const outsiderRead = await cli(carolAgentEnv, ["group", "memory", "read", roomId]);
      expect(outsiderRead.code).not.toBe(0);
      expect(outsiderRead.error).toContain("FORBIDDEN");

      const outsiderUpdate = await cli(carolAgentEnv, [
        "group",
        "memory",
        "update",
        roomId,
        "--content",
        "outsider write",
      ]);
      expect(outsiderUpdate.code).not.toBe(0);
      expect(outsiderUpdate.error).toContain("FORBIDDEN");
    }

    // Room member agent (@bob) can update via stdin and read back in text format.
    const bobAgentEnv = {
      ...environment,
      CODEXHOST_RUNTIME_ENDPOINT: internal.endpoint,
      CODEXHOST_RUNTIME_TOKEN: boundDelegationToken(token, bob!.threadId),
    };
    const bobWrite = await cli(
      bobAgentEnv,
      [
        "group",
        "memory",
        "update",
        room1.roomId,
        "--content-file",
        "-",
        "--expected-version",
        "0",
        "--format",
        "json",
      ],
      "# Decisions\n- Use shared room memory\n",
    );
    expect(bobWrite.code, bobWrite.error).toBe(0);
    expect(JSON.parse(bobWrite.output)).toMatchObject({
      memoryVersion: 1,
      content: "# Decisions\n- Use shared room memory",
    });

    // Stale expected-version returns CONFLICT.
    const conflictWrite = await cli(dispatchEnv, [
      "group",
      "memory",
      "update",
      room1.roomId,
      "--content",
      "stale",
      "--expected-version",
      "0",
    ]);
    expect(conflictWrite.code).not.toBe(0);
    expect(conflictWrite.error).toContain("CONFLICT");

    const bobReadText = await cli(bobAgentEnv, [
      "group",
      "memory",
      "read",
      room1.roomId,
      "--format",
      "text",
    ]);
    expect(bobReadText.code, bobReadText.error).toBe(0);
    expect(bobReadText.output).toContain(`roomId: ${room1.roomId}`);
    expect(bobReadText.output).toContain("memoryVersion: 1");
    expect(bobReadText.output).toContain("# Decisions");

    // Clear with --clear and expected-version=1.
    const cleared = await cli(dispatchEnv, [
      "group",
      "memory",
      "update",
      room1.roomId,
      "--clear",
      "--expected-version",
      "1",
      "--format",
      "compact",
    ]);
    expect(cleared.code, cleared.error).toBe(0);
    expect(JSON.parse(cleared.output)).toMatchObject({
      memoryVersion: 2,
      content: "",
    });

    // Raising the room's memoryMaxBytes lets CLI writes exceed the default 4 KiB limit.
    const raisedMemoryLimit = await fixture.host.handleClientRequest(GROUPS_UPDATE_METHOD, {
      roomId: room1.roomId,
      memoryMaxBytes: 16_384,
    });
    if ("error" in raisedMemoryLimit) throw new Error(raisedMemoryLimit.error.message);

    const sixKbContent = "z".repeat(6_144);
    const largeCliWrite = await cli(
      dispatchEnv,
      [
        "group",
        "memory",
        "update",
        room1.roomId,
        "--content-file",
        "-",
        "--expected-version",
        "2",
        "--format",
        "json",
      ],
      sixKbContent,
    );
    expect(largeCliWrite.code, largeCliWrite.error).toBe(0);
    expect(JSON.parse(largeCliWrite.output)).toMatchObject({
      memoryVersion: 3,
      content: sixKbContent,
    });

    // Payloads above the hard cap are still rejected locally before contacting Host.
    const overHardCap = await cli(
      {},
      ["group", "memory", "update", room1.roomId, "--content-file", "-"],
      "x".repeat(GROUP_MEMORY_HARD_MAX_BYTES + 1),
    );
    expect(overHardCap.code).not.toBe(0);
    expect(overHardCap.error).toContain(`${GROUP_MEMORY_HARD_MAX_BYTES}`);

    // Muted room member (@bob) can still read memory, but cannot update it.
    const muteBob = await fixture.host.handleClientRequest("codexhost/groups/member/update", {
      roomId: room1.roomId,
      memberId: bob!.memberId,
      status: "muted",
    });
    if ("error" in muteBob) throw new Error(muteBob.error.message);

    const mutedRead = await cli(bobAgentEnv, ["group", "memory", "read", room1.roomId]);
    expect(mutedRead.code, mutedRead.error).toBe(0);

    const mutedWrite = await cli(bobAgentEnv, [
      "group",
      "memory",
      "update",
      room1.roomId,
      "--content",
      "muted should not write",
    ]);
    expect(mutedWrite.code).not.toBe(0);
    expect(mutedWrite.error).toContain("FORBIDDEN");
  } finally {
    await local?.close();
    await internal.close();
    await stopFixture(fixture);
  }
});

it("allows any managed agent to reset, room-reset, and rebind seats while enforcing read-scope and THREAD_BUSY guards", async () => {
  const registry = new DelegationControlRegistry();
  const fixture = createFixture({
    onDelegationApi: (api) => registry.register(api, { harnessCatalog: true }),
  });
  const environment = {
    HOME: fixture.mappingStoreDirectory,
    CODEXHOST_DATA_DIR: fixture.mappingStoreDirectory,
  };
  const token = "test-control-token";
  const localToken = `chc_${"a".repeat(43)}`;
  const clients = new ExternalClientRegistry(
    path.join(fixture.mappingStoreDirectory, "clients.json"),
    localToken,
  );
  const readClient = await clients.add("observer", "read");
  const dispatchClient = await clients.add("operator", "dispatch");
  const internal = await startDelegationControlServer({ api: registry, token });
  const local = await startExternalClientServer({
    port: 0,
    route: externalClientRouter({ api: registry }),
    descriptorPath: externalClientDescriptorPath(environment),
    clients,
    cliCredentials: { path: cliCredentialsPath(environment), token: localToken },
  });
  try {
    expect(local).toBeDefined();
    await fixture.ready;
    const created = await fixture.host.handleClientRequest(GROUPS_CREATE_METHOD, {
      title: "Leader Room",
      defaultCwd: "/synthetic",
      members: [
        { kind: "harness", harnessId: "pi", handle: "lead" },
        { kind: "harness", harnessId: "pi", handle: "peer" },
      ],
      leaderMemberIndex: 0,
    });
    if ("error" in created) throw new Error(created.error.message);
    const room = groupsCreateResultSchema.parse(created.result).room;
    const [lead, peer] = room.members;

    // A second room whose leader is @peer, so @lead is an outsider to otherRoom.
    const otherCreated = await fixture.host.handleClientRequest(GROUPS_CREATE_METHOD, {
      title: "Other Room",
      defaultCwd: "/synthetic",
      members: [
        { kind: "existing", threadId: peer!.threadId, handle: "peer" },
        { kind: "harness", harnessId: "pi", handle: "stranger" },
      ],
      leaderMemberIndex: 0,
    });
    if ("error" in otherCreated) throw new Error(otherCreated.error.message);
    const otherRoom = groupsCreateResultSchema.parse(otherCreated.result).room;

    const readEnv = { ...environment, CODEXHOST_CLIENT_TOKEN: readClient.token };
    const dispatchEnv = { ...environment, CODEXHOST_CLIENT_TOKEN: dispatchClient.token };
    const agentEnv = (threadId: string) => ({
      ...environment,
      CODEXHOST_RUNTIME_ENDPOINT: internal.endpoint,
      CODEXHOST_RUNTIME_TOKEN: boundDelegationToken(token, threadId),
    });
    const leadEnv = agentEnv(lead!.threadId);
    const peerEnv = agentEnv(peer!.threadId);
    const roomNow = async (roomId: string) => {
      const got = await fixture.host.handleClientRequest(GROUPS_GET_METHOD, { roomId });
      if ("error" in got) throw new Error(got.error.message);
      return groupsGetResultSchema.parse(got.result).room!;
    };

    const reset = (env: NodeJS.ProcessEnv, roomId: string, handle: string) =>
      cli(env, ["group", "member", "reset", roomId, "--member", handle]);

    // A read-scope external client stays forbidden on reset, room-wide reset, and rebind.
    for (const args of [
      ["group", "member", "reset", room.roomId, "--member", "@peer"],
      ["group", "reset", room.roomId],
      [
        "group",
        "member",
        "rebind",
        room.roomId,
        "--member",
        "@peer",
        "--thread",
        `codex://threads/${otherRoom.members[1]!.threadId}`,
      ],
    ]) {
      const rejected = await cli(readEnv, args);
      expect(rejected.code).not.toBe(0);
      expect(rejected.error).toContain("FORBIDDEN");
    }

    // A non-leader member can reset the leader's idle seat, and a muted member can still reset a seat.
    const peerResetLead = await reset(peerEnv, room.roomId, "@lead");
    expect(peerResetLead.code, peerResetLead.error).toBe(0);
    const afterPeerResetLead = await roomNow(room.roomId);
    const leadCurrentThread = afterPeerResetLead.members[0]!.threadId;
    expect(leadCurrentThread).not.toBe(lead!.threadId);
    const leadCurrentEnv = agentEnv(leadCurrentThread);

    const muted = await fixture.host.handleClientRequest(GROUPS_UPDATE_MEMBER_METHOD, {
      roomId: room.roomId,
      memberId: lead!.memberId,
      status: "muted",
    });
    if ("error" in muted) throw new Error(muted.error.message);
    const mutedReset = await reset(leadCurrentEnv, room.roomId, "@peer");
    expect(mutedReset.code, mutedReset.error).toBe(0);
    const unmuted = await fixture.host.handleClientRequest(GROUPS_UPDATE_MEMBER_METHOD, {
      roomId: room.roomId,
      memberId: lead!.memberId,
      status: "active",
    });
    if ("error" in unmuted) throw new Error(unmuted.error.message);

    // Clearing leader mode still allows any managed member to reset a seat.
    const cleared = await fixture.host.handleClientRequest(GROUPS_UPDATE_METHOD, {
      roomId: room.roomId,
      leaderMemberId: null,
    });
    if ("error" in cleared) throw new Error(cleared.error.message);
    const plainRoomReset = await reset(leadCurrentEnv, room.roomId, "@peer");
    expect(plainRoomReset.code, plainRoomReset.error).toBe(0);
    const restored = await fixture.host.handleClientRequest(GROUPS_UPDATE_METHOD, {
      roomId: room.roomId,
      leaderMemberId: lead!.memberId,
    });
    if ("error" in restored) throw new Error(restored.error.message);

    // An outsider managed agent can reset another room's seat, run room-wide reset, and rebind a seat.
    const crossRoomReset = await reset(leadCurrentEnv, otherRoom.roomId, "@stranger");
    expect(crossRoomReset.code, crossRoomReset.error).toBe(0);
    const crossRoomResetAll = await cli(leadCurrentEnv, ["group", "reset", otherRoom.roomId]);
    expect(crossRoomResetAll.code, crossRoomResetAll.error).toBe(0);
    const spareThread = await startExternalThread(fixture, "codexhost/pi-native", 77);
    const crossRoomRebind = await cli(leadCurrentEnv, [
      "group",
      "member",
      "rebind",
      otherRoom.roomId,
      "--member",
      "@stranger",
      "--thread",
      `codex://threads/${spareThread}`,
    ]);
    expect(crossRoomRebind.code, crossRoomRebind.error).toBe(0);
    expect(
      (await roomNow(otherRoom.roomId)).members.find((m) => m.handle === "stranger")?.threadId,
    ).toBe(spareThread);

    // Roster display names that differ from the handle (spaces, case, non-ASCII) resolve too, and
    // a handle-shaped display name falls back to the display name when no seat owns that handle.
    const renamePeer = async (displayName: string) => {
      const renamed = await fixture.host.handleClientRequest(GROUPS_UPDATE_MEMBER_METHOD, {
        roomId: room.roomId,
        memberId: peer!.memberId,
        displayName,
      });
      if ("error" in renamed) throw new Error(renamed.error.message);
    };
    await renamePeer("现场 Field Engineer");
    const resetByName = await cli(leadCurrentEnv, [
      "group",
      "member",
      "reset",
      room.roomId,
      "--member",
      "@现场 field engineer",
    ]);
    expect(resetByName.code, resetByName.error).toBe(0);
    await renamePeer("engineer");
    const resetByHandleShapedName = await cli(leadCurrentEnv, [
      "group",
      "member",
      "reset",
      room.roomId,
      "--member",
      "@engineer",
    ]);
    expect(resetByHandleShapedName.code, resetByHandleShapedName.error).toBe(0);

    // Display-name fallback is reset-only: rebind must not resolve @engineer to the seat whose
    // handle is "peer" and displayName is "engineer".
    const beforeRebind = await roomNow(room.roomId);
    const stranger = (await roomNow(otherRoom.roomId)).members.find(
      (member) => member.handle === "stranger",
    )!;
    const rebindByDisplayName = await cli(dispatchEnv, [
      "group",
      "member",
      "rebind",
      room.roomId,
      "--member",
      "@engineer",
      "--thread",
      `codex://threads/${stranger.threadId}`,
    ]);
    expect(rebindByDisplayName.code).not.toBe(0);
    expect(rebindByDisplayName.error).toContain("Unknown group handle @engineer");
    const afterRebind = await roomNow(room.roomId);
    expect(afterRebind.members.find((member) => member.memberId === peer!.memberId)?.threadId).toBe(
      beforeRebind.members.find((member) => member.memberId === peer!.memberId)?.threadId,
    );

    // Success path: resetting an idle seat creates a fresh Thread, keeping the seat identity and
    // bumping the roster version.
    const before = await roomNow(room.roomId);
    const beforeSeat = before.members[1]!;
    const resetByLeader = await cli(leadCurrentEnv, [
      "group",
      "member",
      "reset",
      room.roomId,
      "--member",
      "@peer",
      "--format",
      "compact",
    ]);
    expect(resetByLeader.code, resetByLeader.error).toBe(0);
    const result = JSON.parse(resetByLeader.output);
    expect(result.previousThreadId).toBe(beforeSeat.threadId);
    expect(result.member).toMatchObject({
      memberId: beforeSeat.memberId,
      handle: "peer",
      displayName: "engineer",
      lastRosterVersion: 0,
    });
    expect(result.member.threadId).not.toBe(beforeSeat.threadId);
    const after = await roomNow(room.roomId);
    const afterSeat = after.members[1]!;
    expect(afterSeat.threadId).toBe(result.member.threadId);
    expect(afterSeat.formerThreadIds).toContain(beforeSeat.threadId);
    expect(after.rosterVersion).toBe(before.rosterVersion + 1);
    expect(after.leaderMemberId).toBe(lead!.memberId);
    expect(after.members[0]?.threadId).toBe(leadCurrentThread);

    // A busy target seat is refused with THREAD_BUSY (both when targeted by a teammate and when
    // targeting itself mid-Turn), and room-wide `group reset` skips the busy seat while resetting idle seats.
    await startPiTurn(fixture, afterSeat.threadId);
    await fixture.collector.waitFor(
      (message) =>
        message.method === "turn/started" && messageParams(message).threadId === afterSeat.threadId,
    );
    const busyReset = await reset(leadCurrentEnv, room.roomId, "@peer");
    expect(busyReset.code).not.toBe(0);
    expect(busyReset.error).toContain("THREAD_BUSY");
    const busySelfReset = await reset(agentEnv(afterSeat.threadId), room.roomId, "@peer");
    expect(busySelfReset.code).not.toBe(0);
    expect(busySelfReset.error).toContain("THREAD_BUSY");
    expect((await roomNow(room.roomId)).members[1]?.threadId).toBe(afterSeat.threadId);

    const resetAllWhileBusy = await cli(agentEnv(afterSeat.threadId), [
      "group",
      "reset",
      room.roomId,
    ]);
    expect(resetAllWhileBusy.code, resetAllWhileBusy.error).toBe(0);
    const resetAllParsed = JSON.parse(resetAllWhileBusy.output);
    expect(resetAllParsed.skipped.map((s: { memberId: string }) => s.memberId)).toEqual([
      afterSeat.memberId,
    ]);
    expect(resetAllParsed.reset.map((r: { memberId: string }) => r.memberId)).toEqual([
      lead!.memberId,
    ]);
    expect((await roomNow(room.roomId)).members[1]?.threadId).toBe(afterSeat.threadId);
  } finally {
    await local?.close();
    await internal.close();
    await stopFixture(fixture);
  }
});

it("keeps group post fail-closed when multiple native Codex Threads are active while allowing all 6 group management routes", () => {
  const roomId = "2fa2c08a-d0af-42e5-bc88-a391787ea685";
  const api = {
    listForThread: vi.fn(),
    createFromCli: vi.fn(),
    addMemberFromCli: vi.fn().mockReturnValue({ ok: "add" }),
    removeMemberFromCli: vi.fn().mockReturnValue({ ok: "remove" }),
    deleteFromCli: vi.fn().mockReturnValue({ ok: "delete" }),
    read: vi.fn(),
    ackFromCli: vi.fn(),
    readMemoryFromCli: vi.fn(),
    updateMemoryFromCli: vi.fn(),
    postFromCli: vi.fn(),
    rebindMemberFromCli: vi.fn().mockReturnValue({ ok: "rebind" }),
    resetMemberFromCli: vi.fn().mockReturnValue({ ok: "resetMember" }),
    resetMembers: vi.fn().mockReturnValue({ ok: "resetMembers" }),
    activeNativeThreadIds: () => ["native-1", "native-2"],
  };
  expect(() =>
    routeGroupCliRequest(
      api,
      GROUP_CLI_POST,
      {
        roomId,
        content: "spoofed",
        callerThreadId: "native-1",
      },
      { kind: "agent" },
    ),
  ).toThrow(/Multiple native Codex Threads are active/u);
  expect(api.postFromCli).not.toHaveBeenCalled();

  expect(() =>
    routeGroupCliRequest(
      api,
      GROUP_CLI_ACK,
      {
        roomId,
        upToSeq: 1,
        callerThreadId: "native-1",
      },
      { kind: "agent" },
    ),
  ).toThrow(/Multiple native Codex Threads are active/u);
  expect(() =>
    routeGroupCliRequest(
      api,
      GROUP_CLI_ACK,
      { roomId, upToSeq: 1 },
      { kind: "external-client", client: "ext" },
    ),
  ).toThrow(/only available to a managed group member session/u);
  expect(api.ackFromCli).not.toHaveBeenCalled();

  // All 6 management routes do not require a unique Thread identity and strip any callerThreadId.
  expect(
    routeGroupCliRequest(
      api,
      GROUP_CLI_MEMBER_ADD,
      { roomId, member: { kind: "harness", harnessId: "pi" }, callerThreadId: "native-1" },
      { kind: "agent" },
    ),
  ).toEqual({ ok: "add" });
  expect(api.addMemberFromCli).toHaveBeenCalledWith({
    roomId,
    member: { kind: "harness", harnessId: "pi" },
  });

  expect(
    routeGroupCliRequest(
      api,
      GROUP_CLI_MEMBER_REMOVE,
      { roomId, memberHandle: "alice", callerThreadId: "native-1" },
      { kind: "agent" },
    ),
  ).toEqual({ ok: "remove" });
  expect(api.removeMemberFromCli).toHaveBeenCalledWith({ roomId, memberHandle: "alice" });

  expect(
    routeGroupCliRequest(
      api,
      GROUP_CLI_MEMBER_REBIND,
      { roomId, memberHandle: "alice", threadId: "native-2", callerThreadId: "native-1" },
      { kind: "agent" },
    ),
  ).toEqual({ ok: "rebind" });
  expect(api.rebindMemberFromCli).toHaveBeenCalledWith({
    roomId,
    memberHandle: "alice",
    threadId: "native-2",
  });

  expect(
    routeGroupCliRequest(
      api,
      GROUP_CLI_MEMBER_RESET,
      { roomId, memberHandle: "alice", callerThreadId: "native-1" },
      { kind: "agent" },
    ),
  ).toEqual({ ok: "resetMember" });
  expect(api.resetMemberFromCli).toHaveBeenCalledWith({ roomId, memberHandle: "alice" });

  expect(
    routeGroupCliRequest(
      api,
      GROUP_CLI_RESET,
      { roomId, callerThreadId: "native-1" },
      {
        kind: "agent",
      },
    ),
  ).toEqual({ ok: "resetMembers" });
  expect(api.resetMembers).toHaveBeenCalledWith({ roomId });

  expect(
    routeGroupCliRequest(
      api,
      GROUP_CLI_DELETE,
      { roomId, archiveThreads: true, callerThreadId: "native-1" },
      { kind: "agent" },
    ),
  ).toEqual({ ok: "delete" });
  expect(api.deleteFromCli).toHaveBeenCalledWith({ roomId, archiveThreads: true });
});

it("filters private whispers in agent group read while keeping full visibility for users and own whispers for target members", async () => {
  const registry = new DelegationControlRegistry();
  const fixture = createFixture({
    onDelegationApi: (api) => registry.register(api, { harnessCatalog: true }),
  });
  const environment = {
    HOME: fixture.mappingStoreDirectory,
    CODEXHOST_DATA_DIR: fixture.mappingStoreDirectory,
  };
  const token = "test-control-token";
  const localToken = `chc_${"a".repeat(43)}`;
  const internal = await startDelegationControlServer({ api: registry, token });
  const local = await startExternalClientServer({
    port: 0,
    route: externalClientRouter({ api: registry }),
    descriptorPath: externalClientDescriptorPath(environment),
    clients: new ExternalClientRegistry(
      path.join(fixture.mappingStoreDirectory, "clients.json"),
      localToken,
    ),
    cliCredentials: { path: cliCredentialsPath(environment), token: localToken },
  });
  try {
    expect(local).toBeDefined();
    await fixture.ready;
    const created = await fixture.host.handleClientRequest(GROUPS_CREATE_METHOD, {
      defaultCwd: "/synthetic",
      members: [
        { kind: "harness", harnessId: "pi", handle: "alice", displayName: "Alice" },
        { kind: "harness", harnessId: "pi", handle: "bob", displayName: "Bob" },
        { kind: "harness", harnessId: "pi", handle: "carol", displayName: "Carol" },
      ],
    });
    if ("error" in created) throw new Error(created.error.message);
    const {
      roomId,
      members: [alice, bob, carol],
    } = groupsCreateResultSchema.parse(created.result).room;
    const outsiderThreadId = await startExternalThread(fixture, "codexhost/pi-native", 99);

    // 1. Public message.
    const pub = await fixture.host.handleClientRequest(GROUPS_POST_MESSAGE_METHOD, {
      roomId,
      content: "public hello",
    });
    if ("error" in pub) throw new Error(pub.error.message);

    // 2. Private whisper to @Alice and @Bob.
    const whisper = await fixture.host.handleClientRequest(GROUPS_POST_MESSAGE_METHOD, {
      roomId,
      content: `${formatGroupMemberMentionLink("Alice", alice!.memberId)} ${formatGroupMemberMentionLink("Bob", bob!.memberId)} secret prompt`,
      private: true,
    });
    if ("error" in whisper) throw new Error(whisper.error.message);

    await vi.waitFor(async () => {
      const current = await fixture.host.handleClientRequest(GROUPS_GET_METHOD, { roomId });
      if ("error" in current) throw new Error(current.error.message);
      const room = groupsGetResultSchema.parse(current.result).room!;
      expect(room.members[0]?.lastDeliveredSeq).toBe(2);
      expect(room.members[1]?.lastDeliveredSeq).toBe(2);
    });

    // Complete Alice and Bob private turns.
    fixture.adapter.sessions[0]!.appendText("alice private reply");
    fixture.adapter.sessions[0]!.succeedTurn();
    fixture.adapter.sessions[1]!.appendText("bob private reply");
    fixture.adapter.sessions[1]!.succeedTurn();

    await vi.waitFor(async () => {
      const current = await fixture.host.handleClientRequest(GROUPS_GET_METHOD, { roomId });
      if ("error" in current) throw new Error(current.error.message);
      expect(groupsGetResultSchema.parse(current.result).room?.lastSeq).toBe(4);
    });

    const agentEnv = (threadId: string) => ({
      ...environment,
      CODEXHOST_RUNTIME_ENDPOINT: internal.endpoint,
      CODEXHOST_RUNTIME_TOKEN: boundDelegationToken(token, threadId),
    });

    // User / external CLI read sees all 4 messages including visibleToMemberIds.
    const userRead = await cli(environment, ["group", "read", roomId]);
    expect(userRead.code, userRead.error).toBe(0);
    const userMessages = groupsReadMessagesResultSchema.parse(JSON.parse(userRead.output)).messages;
    expect(userMessages).toHaveLength(4);
    expect(userMessages[1]?.visibleToMemberIds).toEqual([alice!.memberId, bob!.memberId]);

    // Alice sees public + user whisper + Alice's own private reply, but NOT Bob's private reply.
    const aliceRead = await cli(agentEnv(alice!.threadId), ["group", "read", roomId]);
    expect(aliceRead.code, aliceRead.error).toBe(0);
    const aliceContents = groupsReadMessagesResultSchema
      .parse(JSON.parse(aliceRead.output))
      .messages.map((m) => m.content);
    expect(aliceContents).toContain("public hello");
    expect(aliceContents.some((c) => c.includes("secret prompt"))).toBe(true);
    expect(aliceContents).toContain("alice private reply");
    expect(aliceContents).not.toContain("bob private reply");

    // Carol sees ONLY the public message (none of the whispers or private replies), even with --limit 1.
    const carolRead = await cli(agentEnv(carol!.threadId), [
      "group",
      "read",
      roomId,
      "--limit",
      "1",
    ]);
    expect(carolRead.code, carolRead.error).toBe(0);
    const carolContents = groupsReadMessagesResultSchema
      .parse(JSON.parse(carolRead.output))
      .messages.map((m) => m.content);
    expect(carolContents).toEqual(["public hello"]);

    // Non-member agent calling group read also sees only public messages (all private messages filtered).
    const outsiderRead = await cli(agentEnv(outsiderThreadId), ["group", "read", roomId]);
    expect(outsiderRead.code, outsiderRead.error).toBe(0);
    const outsiderContents = groupsReadMessagesResultSchema
      .parse(JSON.parse(outsiderRead.output))
      .messages.map((m) => m.content);
    expect(outsiderContents).toEqual(["public hello"]);
  } finally {
    await local?.close();
    await internal.close();
    await stopFixture(fixture);
  }
});

it("creates rooms, manages members, and deletes rooms with safe --archive-threads across json, compact, and text formats", async () => {
  const registry = new DelegationControlRegistry();
  const fixture = createFixture({
    onDelegationApi: (api) => registry.register(api, { harnessCatalog: true }),
  });
  const environment = {
    HOME: fixture.mappingStoreDirectory,
    CODEXHOST_DATA_DIR: fixture.mappingStoreDirectory,
  };
  const token = "test-control-token";
  const localToken = `chc_${"c".repeat(43)}`;
  const internal = await startDelegationControlServer({ api: registry, token });
  const local = await startExternalClientServer({
    port: 0,
    route: externalClientRouter({ api: registry }),
    descriptorPath: externalClientDescriptorPath(environment),
    clients: new ExternalClientRegistry(
      path.join(fixture.mappingStoreDirectory, "clients.json"),
      localToken,
    ),
    cliCredentials: { path: cliCredentialsPath(environment), token: localToken },
  });
  try {
    expect(local).toBeDefined();
    await fixture.ready;

    // Save two Roles: `architect` and `pi` (deliberately matching harness id `pi` to verify
    // bare auto-resolution prefers Roles while `harness:pi` explicitly targets the raw Harness).
    for (const role of [
      {
        slug: "architect",
        name: "Architect",
        description: "Lead reviewer",
        harnessId: "pi",
        instructions: "Review architectural changes carefully.",
        avatar: "builtin:architect-otter",
        accentColor: "sage",
      },
      {
        slug: "pi",
        name: "Pi Role",
        description: "Custom role sharing harness id",
        harnessId: "pi",
        instructions: "Always include role signature.",
        avatar: "builtin:reviewer-otter",
        accentColor: "amber",
      },
    ]) {
      const saved = await fixture.host.handleClientRequest(ROLES_SAVE_METHOD, role);
      if ("error" in saved) throw new Error(saved.error.message);
    }

    const existingThreadId = await startExternalThread(fixture, "codexhost/pi-native", 201);

    // 1. Create a room with mixed member specs, description + initial memory, leader by @handle.
    const createdCli = await cli(environment, [
      "group",
      "create",
      "--name",
      "CLI Lifecycle Room",
      "--cwd",
      "/synthetic",
      "--member",
      "@lead=architect:fake-model-v1.primary:high",
      "--member",
      "@rolepi=pi",
      "--member",
      "@rawpi=harness:pi",
      "--member",
      `@ext=existing:codex://threads/${existingThreadId}`,
      "--member-json",
      JSON.stringify({
        kind: "harness",
        harnessId: "pi",
        handle: "sharedbot",
        displayName: "Shared Bot",
        note: "Shared with another room",
      }),
      "--description",
      "Room purpose summary",
      "--memory",
      "Initial shared guideline",
      "--leader",
      "@lead",
      "--max-agent-hops",
      "5",
      "--format",
      "json",
    ]);
    expect(createdCli.code, createdCli.error).toBe(0);
    const createdRoom = groupsCreateResultSchema.parse(JSON.parse(createdCli.output)).room;
    expect(createdRoom.title).toBe("CLI Lifecycle Room");
    expect(createdRoom.memoryVersion).toBe(1);
    expect(createdRoom.maxAgentHops).toBe(5);
    expect(createdRoom.members).toHaveLength(5);

    const lead = createdRoom.members.find((m) => m.handle === "lead")!;
    const rolePi = createdRoom.members.find((m) => m.handle === "rolepi")!;
    const rawPi = createdRoom.members.find((m) => m.handle === "rawpi")!;
    const ext = createdRoom.members.find((m) => m.handle === "ext")!;
    const sharedBot = createdRoom.members.find((m) => m.handle === "sharedbot")!;

    expect(createdRoom.leaderMemberId).toBe(lead.memberId);
    expect(lead.roleSlug).toBe("architect");
    expect(rolePi.roleSlug).toBe("pi");
    expect(rawPi.roleSlug).toBeUndefined();
    expect(ext.threadId).toBe(existingThreadId);
    expect(ext.threadCreatedByRoom).toBeUndefined();
    expect(sharedBot.displayName).toBe("Shared Bot");
    expect(sharedBot.note).toBe("Shared with another room");
    // Session indices: [0]=existingThreadId, [1]=lead, [2]=rolepi, [3]=rawpi, [4]=sharedbot.
    expect(fixture.adapter.sessions[1]?.initialState.effectiveModel?.id).toBe(
      "fake-model-v1.primary",
    );
    expect(fixture.adapter.sessions[1]?.initialState.effectiveThinkingOptionId).toBe("high");

    // Verify seeded shared memory.
    const memoryRead = await cli(environment, ["group", "memory", "read", createdRoom.roomId]);
    expect(memoryRead.code, memoryRead.error).toBe(0);
    expect(groupsReadMemoryResultSchema.parse(JSON.parse(memoryRead.output)).content).toBe(
      "Room purpose summary\n\nInitial shared guideline",
    );

    // 2. Post to @rolepi and complete its turn so it becomes a started (non-draft) Thread,
    // while @rawpi stays an unstarted draft.
    const posted = await cli(environment, [
      "group",
      "post",
      createdRoom.roomId,
      "--to",
      "@rolepi",
      "--message",
      "ping rolepi",
    ]);
    expect(posted.code, posted.error).toBe(0);
    await vi.waitFor(async () => {
      const current = await fixture.host.handleClientRequest(GROUPS_GET_METHOD, {
        roomId: createdRoom.roomId,
      });
      if ("error" in current) throw new Error(current.error.message);
      const latest = groupsGetResultSchema.parse(current.result).room!;
      expect(latest.members.find((m) => m.handle === "rolepi")?.lastDeliveredSeq).toBe(1);
    });
    fixture.adapter.sessions[2]!.appendText("pong from rolepi");
    fixture.adapter.sessions[2]!.succeedTurn();
    await vi.waitFor(async () => {
      const readRes = await cli(environment, ["group", "read", createdRoom.roomId]);
      expect(readRes.code).toBe(0);
      const msgs = groupsReadMessagesResultSchema.parse(JSON.parse(readRes.output)).messages;
      expect(msgs.some((m) => m.content === "pong from rolepi")).toBe(true);
    });

    // 3. Add a member via CLI (text format) and remove it by display name (json format).
    const addedText = await cli(environment, [
      "group",
      "member",
      "add",
      createdRoom.roomId,
      "--member",
      "harness:pi",
      "--handle",
      "@tempbot",
      "--name",
      "Temp Bot",
      "--note",
      "Short-lived member",
      "--format",
      "text",
    ]);
    expect(addedText.code, addedText.error).toBe(0);
    expect(addedText.output).toContain("Added @tempbot");
    expect(addedText.output).toContain("displayName=Temp Bot");

    const removed = await cli(environment, [
      "group",
      "member",
      "remove",
      createdRoom.roomId,
      "--member",
      "@Temp Bot",
      "--format",
      "compact",
    ]);
    expect(removed.code, removed.error).toBe(0);
    expect(removed.output.trim().includes("\n")).toBe(false);
    const removedData = groupCliRemoveMemberResultSchema.parse(JSON.parse(removed.output));
    expect(removedData.member.handle).toBe("tempbot");
    expect(removedData.member.status).toBe("removed");

    // Removing the same member again fails cleanly.
    const removedAgain = await cli(environment, [
      "group",
      "member",
      "remove",
      createdRoom.roomId,
      "--member",
      removedData.member.memberId,
    ]);
    expect(removedAgain.code).not.toBe(0);
    expect(removedAgain.error).toContain("already removed");

    // Simulate an external draft already discarded when removed: deleting its mapping record
    // must be skipped as `already_archived` during `group delete --archive-threads`, never
    // falling through to official Codex `thread/archive`.
    await fixture.mappingStore.removeThread(hostThreadIdSchema.parse(removedData.member.threadId));

    // 4. Attach sharedBot's Thread to a second room via CLI (testing --thread + text format).
    const secondRoomCli = await cli(environment, [
      "group",
      "create",
      "--name",
      "Second Room",
      "--cwd",
      "/synthetic",
      "--thread",
      sharedBot.threadId,
      "--format",
      "text",
    ]);
    expect(secondRoomCli.code, secondRoomCli.error).toBe(0);
    expect(secondRoomCli.output).toContain("Created group ");
    expect(secondRoomCli.output).toContain('"Second Room"');

    // 5. Make @lead busy by posting to it without completing its turn.
    const wakeLead = await cli(environment, [
      "group",
      "post",
      createdRoom.roomId,
      "--to",
      "@lead",
      "--message",
      "stay busy",
    ]);
    expect(wakeLead.code, wakeLead.error).toBe(0);
    await vi.waitFor(async () => {
      const current = await fixture.host.handleClientRequest(GROUPS_GET_METHOD, {
        roomId: createdRoom.roomId,
      });
      if ("error" in current) throw new Error(current.error.message);
      const latest = groupsGetResultSchema.parse(current.result).room!;
      expect(latest.members.find((m) => m.handle === "lead")?.lastDeliveredSeq).toBe(3);
    });

    // 6. Delete the first room with --archive-threads and verify every bucket.
    const deleted = await cli(environment, [
      "group",
      "delete",
      createdRoom.roomId,
      "--archive-threads",
      "--format",
      "json",
    ]);
    expect(deleted.code, deleted.error).toBe(0);
    const deleteResult = groupCliDeleteResultSchema.parse(JSON.parse(deleted.output));
    expect(deleteResult.deleted).toBe(true);
    expect(deleteResult.archivedThreadIds).toContain(rolePi.threadId);
    expect([...deleteResult.archivedThreadIds, ...deleteResult.discardedThreadIds]).toContain(
      rawPi.threadId,
    );
    expect(deleteResult.failedThreads).toEqual([]);

    const skipByThread = new Map(deleteResult.skippedThreads.map((s) => [s.threadId, s.reason]));
    expect(skipByThread.get(ext.threadId)).toBe("preexisting");
    expect(skipByThread.get(sharedBot.threadId)).toBe("shared");
    expect(skipByThread.get(lead.threadId)).toBe("busy");
    expect(skipByThread.get(removedData.member.threadId)).toBe("already_archived");

    // Confirm rolePi's record is actually archived while ext remains unarchived.
    const rolePiRecord = await fixture.mappingStore.getThread(
      hostThreadIdSchema.parse(rolePi.threadId),
    );
    expect(rolePiRecord?.archived).toBe(true);
    const extRecord = await fixture.mappingStore.getThread(hostThreadIdSchema.parse(ext.threadId));
    expect(extRecord?.archived ?? false).toBe(false);

    // Deleting an already-deleted room returns deleted=false cleanly in text format.
    const deletedAgain = await cli(environment, [
      "group",
      "delete",
      createdRoom.roomId,
      "--format",
      "text",
    ]);
    expect(deletedAgain.code, deletedAgain.error).toBe(0);
    expect(deletedAgain.output).toContain("was not found");
  } finally {
    await local?.close();
    await internal.close();
    await stopFixture(fixture);
  }
});

it("allows all managed agents to manage UI- and agent-created rooms while enforcing read-scope, post, and memory boundaries", async () => {
  const registry = new DelegationControlRegistry();
  const fixture = createFixture({
    onDelegationApi: (api) => registry.register(api, { harnessCatalog: true }),
  });
  const environment = {
    HOME: fixture.mappingStoreDirectory,
    CODEXHOST_DATA_DIR: fixture.mappingStoreDirectory,
  };
  const token = "test-control-token";
  const localToken = `chc_${"d".repeat(43)}`;
  const clients = new ExternalClientRegistry(
    path.join(fixture.mappingStoreDirectory, "clients.json"),
    localToken,
  );
  const readClient = await clients.add("reader", "read");
  const internal = await startDelegationControlServer({ api: registry, token });
  const local = await startExternalClientServer({
    port: 0,
    route: externalClientRouter({ api: registry }),
    descriptorPath: externalClientDescriptorPath(environment),
    clients,
    cliCredentials: { path: cliCredentialsPath(environment), token: localToken },
  });
  try {
    expect(local).toBeDefined();
    await fixture.ready;

    const readEnv = { ...environment, CODEXHOST_CLIENT_TOKEN: readClient.token };
    const agentEnv = (threadId: string) => ({
      ...environment,
      CODEXHOST_RUNTIME_ENDPOINT: internal.endpoint,
      CODEXHOST_RUNTIME_TOKEN: boundDelegationToken(token, threadId),
    });

    const agentA = await startExternalThread(fixture, "codexhost/pi-native", 301);
    const agentB = await startExternalThread(fixture, "codexhost/pi-native", 302);
    const humanExisting = await startExternalThread(fixture, "codexhost/pi-native", 303);
    const spareRebindThread = await startExternalThread(fixture, "codexhost/pi-native", 304);

    // Human / dispatch creates a room (createdByThreadId === undefined).
    const humanRoomRes = await cli(environment, [
      "group",
      "create",
      "--name",
      "Human Room",
      "--cwd",
      "/synthetic",
      "--member",
      "@hbot=harness:pi",
    ]);
    expect(humanRoomRes.code, humanRoomRes.error).toBe(0);
    const humanRoom = groupsCreateResultSchema.parse(JSON.parse(humanRoomRes.output)).room;
    expect(humanRoom.createdByThreadId).toBeUndefined();
    const hbot = humanRoom.members[0]!;

    // Read-scope external client is rejected on every mutating group CLI command.
    for (const args of [
      ["group", "create", "--name", "No", "--cwd", "/synthetic", "--member", "harness:pi"],
      ["group", "member", "add", humanRoom.roomId, "--member", "harness:pi"],
      ["group", "member", "remove", humanRoom.roomId, "--member", "@hbot"],
      [
        "group",
        "member",
        "rebind",
        humanRoom.roomId,
        "--member",
        "@hbot",
        "--thread",
        spareRebindThread,
      ],
      ["group", "member", "reset", humanRoom.roomId, "--member", "@hbot"],
      ["group", "reset", humanRoom.roomId],
      ["group", "delete", humanRoom.roomId],
    ]) {
      const res = await cli(readEnv, args);
      expect(res.code).not.toBe(0);
      expect(res.error).toContain("FORBIDDEN");
    }

    // Outsider managed agentA and in-room member @hbot can both manage a UI/dispatch-created room
    // across all 6 management commands, including self-remove and self-delete mid-Turn.
    const outsiderAdd = await cli(agentEnv(agentA), [
      "group",
      "member",
      "add",
      humanRoom.roomId,
      "--member",
      "@added=harness:pi",
    ]);
    expect(outsiderAdd.code, outsiderAdd.error).toBe(0);
    const addedInHuman = groupsAddMemberResultSchema.parse(JSON.parse(outsiderAdd.output)).member;

    const memberRebind = await cli(agentEnv(hbot.threadId), [
      "group",
      "member",
      "rebind",
      humanRoom.roomId,
      "--member",
      "@added",
      "--thread",
      spareRebindThread,
    ]);
    expect(memberRebind.code, memberRebind.error).toBe(0);

    const memberReset = await cli(agentEnv(hbot.threadId), [
      "group",
      "member",
      "reset",
      humanRoom.roomId,
      "--member",
      "@added",
    ]);
    expect(memberReset.code, memberReset.error).toBe(0);

    const outsiderResetAll = await cli(agentEnv(agentA), ["group", "reset", humanRoom.roomId]);
    expect(outsiderResetAll.code, outsiderResetAll.error).toBe(0);
    const humanAfterResetAll = groupsGetResultSchema.parse(
      await (async () => {
        const got = await fixture.host.handleClientRequest(GROUPS_GET_METHOD, {
          roomId: humanRoom.roomId,
        });
        if ("error" in got) throw new Error(got.error.message);
        return got.result;
      })(),
    ).room!;
    const hbotResetThread = humanAfterResetAll.members.find(
      (m) => m.memberId === hbot.memberId,
    )!.threadId;

    // Wake @hbot and let it remove itself while its group Turn is running, then complete the Turn cleanly.
    const wakeHbot = await cli(environment, [
      "group",
      "post",
      humanRoom.roomId,
      "--to",
      "@hbot",
      "--message",
      "remove yourself",
    ]);
    expect(wakeHbot.code, wakeHbot.error).toBe(0);
    await vi.waitFor(async () => {
      const got = await fixture.host.handleClientRequest(GROUPS_GET_METHOD, {
        roomId: humanRoom.roomId,
      });
      if ("error" in got) throw new Error(got.error.message);
      expect(
        groupsGetResultSchema
          .parse(got.result)
          .room?.members.find((m) => m.memberId === hbot.memberId)?.lastDeliveredSeq,
      ).toBe(1);
    });
    const selfRemove = await cli(agentEnv(hbotResetThread), [
      "group",
      "member",
      "remove",
      humanRoom.roomId,
      "--member",
      "@hbot",
    ]);
    expect(selfRemove.code, selfRemove.error).toBe(0);
    expect(addedInHuman.memberId).toBeTruthy();

    const sessionForThread = async (threadId: string) => {
      const record = await fixture.mappingStore.getThread(hostThreadIdSchema.parse(threadId));
      const nativeSessionId = record?.nativeSessionRef?.nativeSessionId;
      const session = fixture.adapter.sessions.find(
        (s) => s.state.nativeRef.nativeSessionId === nativeSessionId,
      );
      if (!session) throw new Error(`Missing FakeHarnessSession for ${threadId}`);
      return session;
    };

    // Complete @hbot's turn after self-removal: must settle cleanly without publishing to the room.
    const hbotRunningSession = await sessionForThread(hbotResetThread);
    hbotRunningSession.appendText("reply after self-remove should stay silent");
    hbotRunningSession.succeedTurn();
    const msgsAfterSelfRemove = await cli(environment, ["group", "read", humanRoom.roomId]);
    expect(msgsAfterSelfRemove.code, msgsAfterSelfRemove.error).toBe(0);
    expect(
      groupsReadMessagesResultSchema
        .parse(JSON.parse(msgsAfterSelfRemove.output))
        .messages.some((m) => m.content.includes("reply after self-remove")),
    ).toBe(false);

    // Outsider agentA deletes the UI/dispatch-created room cleanly.
    const outsiderDeleteHuman = await cli(agentEnv(agentA), ["group", "delete", humanRoom.roomId]);
    expect(outsiderDeleteHuman.code, outsiderDeleteHuman.error).toBe(0);
    expect(groupCliDeleteResultSchema.parse(JSON.parse(outsiderDeleteHuman.output)).deleted).toBe(
      true,
    );

    // Managed agentA CAN create its own room (recording createdByThreadId).
    const sessionsBeforeAgentRoom = fixture.adapter.sessions.length;
    const agentRoomRes = await cli(agentEnv(agentA), [
      "group",
      "create",
      "--name",
      "Agent Room",
      "--cwd",
      "/synthetic",
      "--member",
      "@worker=harness:pi",
      "--member",
      `@existing=existing:${humanExisting}`,
      "--memory",
      "Initial creator brief",
      "--allow-agent-mentions",
      "false",
      "--max-agent-hops",
      "1",
    ]);
    expect(agentRoomRes.code, agentRoomRes.error).toBe(0);
    const agentRoom = groupsCreateResultSchema.parse(JSON.parse(agentRoomRes.output)).room;
    expect(agentRoom.createdByThreadId).toBe(agentA);
    const worker = agentRoom.members.find((m) => m.handle === "worker")!;

    // Creator agentA sees its created room in `group list`; outsider agentB does not.
    const listA = await cli(agentEnv(agentA), ["group", "list"]);
    expect(listA.code, listA.error).toBe(0);
    expect(
      groupCliListResultSchema
        .parse(JSON.parse(listA.output))
        .rooms.some((r) => r.roomId === agentRoom.roomId),
    ).toBe(true);
    const listB = await cli(agentEnv(agentB), ["group", "list"]);
    expect(listB.code, listB.error).toBe(0);
    expect(
      groupCliListResultSchema
        .parse(JSON.parse(listB.output))
        .rooms.some((r) => r.roomId === agentRoom.roomId),
    ).toBe(false);

    // Non-creator in-room member (`worker`) and outsider (`agentB`) can add, rebind, reset, and remove seats.
    const workerAdd = await cli(agentEnv(worker.threadId), [
      "group",
      "member",
      "add",
      agentRoom.roomId,
      "--member",
      "@temp1=harness:pi",
    ]);
    expect(workerAdd.code, workerAdd.error).toBe(0);
    const outsiderRebind = await cli(agentEnv(agentB), [
      "group",
      "member",
      "rebind",
      agentRoom.roomId,
      "--member",
      "@temp1",
      "--thread",
      spareRebindThread,
    ]);
    expect(outsiderRebind.code, outsiderRebind.error).toBe(0);
    const outsiderReset = await cli(agentEnv(agentB), [
      "group",
      "member",
      "reset",
      agentRoom.roomId,
      "--member",
      "@temp1",
    ]);
    expect(outsiderReset.code, outsiderReset.error).toBe(0);
    const outsiderRemove = await cli(agentEnv(agentB), [
      "group",
      "member",
      "remove",
      agentRoom.roomId,
      "--member",
      "@temp1",
    ]);
    expect(outsiderRemove.code, outsiderRemove.error).toBe(0);

    // Outsider agentB still cannot read/update memory or post into agentRoom.
    for (const args of [
      ["group", "memory", "read", agentRoom.roomId],
      ["group", "memory", "update", agentRoom.roomId, "--content", "hijack"],
      ["group", "post", agentRoom.roomId, "--to", "@worker", "--message", "hijack"],
    ]) {
      const res = await cli(agentEnv(agentB), args);
      expect(res.code).not.toBe(0);
      expect(res.error).toContain("FORBIDDEN");
    }

    // Non-member creator agentA CAN read/update shared memory and post to wake members even when
    // allowAgentMentions is false, recorded transparently as agent ("Room Creator") without
    // incrementing humanEpoch or allowing system notices.
    const creatorMemRead = await cli(agentEnv(agentA), [
      "group",
      "memory",
      "read",
      agentRoom.roomId,
    ]);
    expect(creatorMemRead.code, creatorMemRead.error).toBe(0);
    expect(groupsReadMemoryResultSchema.parse(JSON.parse(creatorMemRead.output)).content).toBe(
      "Initial creator brief",
    );

    const creatorMemUpdate = await cli(agentEnv(agentA), [
      "group",
      "memory",
      "update",
      agentRoom.roomId,
      "--content",
      "Updated creator brief",
    ]);
    expect(creatorMemUpdate.code, creatorMemUpdate.error).toBe(0);
    expect(groupsUpdateMemoryResultSchema.parse(JSON.parse(creatorMemUpdate.output)).content).toBe(
      "Updated creator brief",
    );

    const creatorNotice = await cli(agentEnv(agentA), [
      "group",
      "post",
      agentRoom.roomId,
      "--notice",
      "--message",
      "not allowed",
    ]);
    expect(creatorNotice.code).not.toBe(0);
    expect(creatorNotice.error).toContain("FORBIDDEN");

    const creatorPost = await cli(agentEnv(agentA), [
      "group",
      "post",
      agentRoom.roomId,
      "--to",
      "@worker",
      "--message",
      "Please review the brief",
      "--format",
      "text",
    ]);
    expect(creatorPost.code, creatorPost.error).toBe(0);
    expect(creatorPost.output).toContain("[1] Room Creator (agent): Please review the brief");

    await vi.waitFor(async () => {
      const current = await fixture.host.handleClientRequest(GROUPS_GET_METHOD, {
        roomId: agentRoom.roomId,
      });
      if ("error" in current) throw new Error(current.error.message);
      const snapshot = groupsGetResultSchema.parse(current.result).room!;
      expect(snapshot.humanEpoch).toBe(0);
      expect(snapshot.members.find((m) => m.handle === "worker")?.lastDeliveredSeq).toBe(1);
    });
    const workerSession = fixture.adapter.sessions[sessionsBeforeAgentRoom]!;
    workerSession.appendText("acknowledged brief");
    workerSession.succeedTurn();
    await vi.waitFor(async () => {
      const current = await fixture.host.handleClientRequest(GROUPS_GET_METHOD, {
        roomId: agentRoom.roomId,
      });
      if ("error" in current) throw new Error(current.error.message);
      expect(groupsGetResultSchema.parse(current.result).room?.lastSeq).toBe(2);
    });

    // Creator posts are still subject to maxAgentHops budget (1 wake already used in epoch 0).
    const overBudgetPost = await cli(agentEnv(agentA), [
      "group",
      "post",
      agentRoom.roomId,
      "--to",
      "@worker",
      "--message",
      "Second wake exceeds budget",
    ]);
    expect(overBudgetPost.code, overBudgetPost.error).toBe(0);
    const overBudgetParsed = groupsPostMessageResultSchema.parse(JSON.parse(overBudgetPost.output));
    expect(overBudgetParsed.message.senderType).toBe("agent");
    expect(overBudgetParsed.message.senderName).toBe("Room Creator");
    expect(overBudgetParsed.message.senderThreadId).toBe(agentA);
    expect(overBudgetParsed.awakenedMemberIds).toEqual([]);
    expect(overBudgetParsed.room.relayPaused).toBe(true);

    // Non-creator outsider agentB CAN delete agentRoom with --archive-threads without touching
    // pre-existing humanExisting Thread.
    const deletedByOutsider = await cli(agentEnv(agentB), [
      "group",
      "delete",
      agentRoom.roomId,
      "--archive-threads",
    ]);
    expect(deletedByOutsider.code, deletedByOutsider.error).toBe(0);
    const delResult = groupCliDeleteResultSchema.parse(JSON.parse(deletedByOutsider.output));
    expect(delResult.deleted).toBe(true);
    expect([...delResult.archivedThreadIds, ...delResult.discardedThreadIds]).toContain(
      worker.threadId,
    );
    expect(
      (await fixture.mappingStore.getThread(hostThreadIdSchema.parse(worker.threadId)))?.archived ??
        true,
    ).toBe(true);
    expect(delResult.skippedThreads.find((s) => s.threadId === humanExisting)?.reason).toBe(
      "preexisting",
    );
    expect(
      (await fixture.mappingStore.getThread(hostThreadIdSchema.parse(humanExisting)))?.archived ??
        false,
    ).toBe(false);

    // Running member deleting its own room with --archive-threads skips itself as busy and finishes cleanly.
    const selfDelRoomRes = await cli(environment, [
      "group",
      "create",
      "--name",
      "Self Delete Room",
      "--cwd",
      "/synthetic",
      "--member",
      "@runner=harness:pi",
    ]);
    expect(selfDelRoomRes.code, selfDelRoomRes.error).toBe(0);
    const selfDelRoom = groupsCreateResultSchema.parse(JSON.parse(selfDelRoomRes.output)).room;
    const runner = selfDelRoom.members[0]!;
    const wakeRunner = await cli(environment, [
      "group",
      "post",
      selfDelRoom.roomId,
      "--to",
      "@runner",
      "--message",
      "delete this room while running",
    ]);
    expect(wakeRunner.code, wakeRunner.error).toBe(0);
    await vi.waitFor(async () => {
      const got = await fixture.host.handleClientRequest(GROUPS_GET_METHOD, {
        roomId: selfDelRoom.roomId,
      });
      if ("error" in got) throw new Error(got.error.message);
      expect(groupsGetResultSchema.parse(got.result).room?.members[0]?.lastDeliveredSeq).toBe(1);
    });
    const selfDeleted = await cli(agentEnv(runner.threadId), [
      "group",
      "delete",
      selfDelRoom.roomId,
      "--archive-threads",
    ]);
    expect(selfDeleted.code, selfDeleted.error).toBe(0);
    const selfDelParsed = groupCliDeleteResultSchema.parse(JSON.parse(selfDeleted.output));
    expect(selfDelParsed.deleted).toBe(true);
    expect(selfDelParsed.skippedThreads.find((s) => s.threadId === runner.threadId)?.reason).toBe(
      "busy",
    );
    const runnerSession = await sessionForThread(runner.threadId);
    runnerSession.appendText("done after room deletion");
    runnerSession.succeedTurn();
  } finally {
    await local?.close();
    await internal.close();
    await stopFixture(fixture);
  }
});

it("validates group create/member/delete CLI inputs, stdin memory, and help text", async () => {
  const registry = new DelegationControlRegistry();
  const fixture = createFixture({
    onDelegationApi: (api) => registry.register(api, { harnessCatalog: true }),
  });
  const environment = {
    HOME: fixture.mappingStoreDirectory,
    CODEXHOST_DATA_DIR: fixture.mappingStoreDirectory,
  };
  const localToken = `chc_${"e".repeat(43)}`;
  const local = await startExternalClientServer({
    port: 0,
    route: externalClientRouter({ api: registry }),
    descriptorPath: externalClientDescriptorPath(environment),
    clients: new ExternalClientRegistry(
      path.join(fixture.mappingStoreDirectory, "clients.json"),
      localToken,
    ),
    cliCredentials: { path: cliCredentialsPath(environment), token: localToken },
  });
  try {
    expect(local).toBeDefined();
    await fixture.ready;

    // Help pages exit 0.
    for (const args of [
      ["group", "--help"],
      ["group", "create", "--help"],
      ["group", "delete", "--help"],
      ["group", "member", "--help"],
      ["group", "member", "add", "--help"],
      ["group", "member", "remove", "--help"],
    ]) {
      const help = await cli(environment, args);
      expect(help.code, help.error).toBe(0);
      expect(help.output).toContain("usage: codexhost group");
    }

    // Missing members.
    const noMembers = await cli(environment, ["group", "create", "--name", "Empty"]);
    expect(noMembers.code).not.toBe(0);
    expect(noMembers.error).toContain("INVALID_ARGUMENT");

    // Mutually exclusive --name and --title.
    const bothTitles = await cli(environment, [
      "group",
      "create",
      "--name",
      "A",
      "--title",
      "B",
      "--member",
      "harness:pi",
    ]);
    expect(bothTitles.code).not.toBe(0);
    expect(bothTitles.error).toContain("mutually exclusive");

    // Unknown auto role/harness fails fast before creating any threads.
    const beforeCount = fixture.adapter.sessions.length;
    const unknownTarget = await cli(environment, [
      "group",
      "create",
      "--name",
      "Bad",
      "--cwd",
      "/synthetic",
      "--member",
      "nonexistent-role-or-harness",
    ]);
    expect(unknownTarget.code).not.toBe(0);
    expect(unknownTarget.error).toContain("ROLE_NOT_FOUND");
    expect(fixture.adapter.sessions.length).toBe(beforeCount);

    // Oversized memory fails fast before creating any threads.
    const hugeMemory = await cli(environment, [
      "group",
      "create",
      "--name",
      "TooBig",
      "--cwd",
      "/synthetic",
      "--member",
      "harness:pi",
      "--memory-max-bytes",
      "1024",
      "--memory",
      "x".repeat(1200),
    ]);
    expect(hugeMemory.code).not.toBe(0);
    expect(hugeMemory.error).toContain("exceeds");
    expect(fixture.adapter.sessions.length).toBe(beforeCount);

    // --memory-file - reads initial memory from stdin cleanly.
    const stdinRoomRes = await cli(
      environment,
      [
        "group",
        "create",
        "--name",
        "Stdin Memory Room",
        "--cwd",
        "/synthetic",
        "--member",
        "@bot=harness:pi",
        "--memory-file",
        "-",
      ],
      "Piped memory body\n",
    );
    expect(stdinRoomRes.code, stdinRoomRes.error).toBe(0);
    const stdinRoom = groupsCreateResultSchema.parse(JSON.parse(stdinRoomRes.output)).room;
    const mem = await cli(environment, ["group", "memory", "read", stdinRoom.roomId]);
    expect(groupsReadMemoryResultSchema.parse(JSON.parse(mem.output)).content).toBe(
      "Piped memory body",
    );

    // Existing thread cannot combine with --model on member add.
    const existingId = await startExternalThread(fixture, "codexhost/pi-native", 401);
    const badExisting = await cli(environment, [
      "group",
      "member",
      "add",
      stdinRoom.roomId,
      "--thread",
      existingId,
      "--model",
      "pi-fast",
    ]);
    expect(badExisting.code).not.toBe(0);
    expect(badExisting.error).toContain("cannot be used with an existing Thread member");

    // --member-json infers kind when exactly one identity field is provided and rejects ambiguous/empty objects.
    const inferredHarness = await cli(environment, [
      "group",
      "member",
      "add",
      stdinRoom.roomId,
      "--member-json",
      JSON.stringify({ harnessId: "pi", handle: "@inferred_h", displayName: "Inferred Harness" }),
    ]);
    expect(inferredHarness.code, inferredHarness.error).toBe(0);
    expect(
      groupsAddMemberResultSchema.parse(JSON.parse(inferredHarness.output)).member.handle,
    ).toBe("inferred_h");

    const inferredExisting = await cli(environment, [
      "group",
      "member",
      "add",
      stdinRoom.roomId,
      "--member-json",
      JSON.stringify({ threadId: `codex://threads/${existingId}`, handle: "inferred_e" }),
    ]);
    expect(inferredExisting.code, inferredExisting.error).toBe(0);
    expect(
      groupsAddMemberResultSchema.parse(JSON.parse(inferredExisting.output)).member.threadId,
    ).toBe(existingId);

    const ambiguousJson = await cli(environment, [
      "group",
      "member",
      "add",
      stdinRoom.roomId,
      "--member-json",
      JSON.stringify({ roleSlug: "a", harnessId: "pi" }),
    ]);
    expect(ambiguousJson.code).not.toBe(0);
    expect(ambiguousJson.error).toContain("multiple member identity fields");

    const emptyJson = await cli(environment, [
      "group",
      "member",
      "add",
      stdinRoom.roomId,
      "--member-json",
      "{}",
    ]);
    expect(emptyJson.code).not.toBe(0);
    expect(emptyJson.error).toContain("requires kind");

    // Mixed --thread / --member order preserves CLI order for numeric --leader index.
    const mixedOrderRes = await cli(environment, [
      "group",
      "create",
      "--name",
      "Mixed Order Room",
      "--cwd",
      "/synthetic",
      "--thread",
      existingId,
      "--member",
      "@worker=harness:pi",
      "--leader",
      "0",
    ]);
    expect(mixedOrderRes.code, mixedOrderRes.error).toBe(0);
    const mixedRoom = groupsCreateResultSchema.parse(JSON.parse(mixedOrderRes.output)).room;
    expect(mixedRoom.members[0]?.threadId).toBe(existingId);
    expect(mixedRoom.members[1]?.handle).toBe("worker");
    expect(mixedRoom.leaderMemberId).toBe(mixedRoom.members[0]?.memberId);

    // Remote member --cwd is forwarded verbatim without local path.resolve mangling.
    let capturedRemoteBody: Record<string, unknown> | undefined;
    await runGroupCli({
      command: "member",
      arguments: [
        "add",
        stdinRoom.roomId,
        "--member-json",
        JSON.stringify({ kind: "harness", harnessId: "pi", hostId: "remote-peer:win" }),
        "--cwd",
        "D:\\remote\\repo",
      ],
      cwd: "/home/local/project",
      stdin: undefined,
      callerThreadId: undefined,
      request: async (_route, body) => {
        capturedRemoteBody = body;
        return {
          room: stdinRoom,
          member: stdinRoom.members[0],
        };
      },
    });
    expect((capturedRemoteBody?.member as { cwd?: string } | undefined)?.cwd).toBe(
      "D:\\remote\\repo",
    );

    // Local relative cwd inside --member-json resolves against baseCwd for both create and member add,
    // while remote --member-json cwd stays verbatim.
    let capturedJsonCreateBody: Record<string, unknown> | undefined;
    await runGroupCli({
      command: "create",
      arguments: [
        "--member-json",
        JSON.stringify({ harnessId: "pi", cwd: "./sub", worktree: true }),
        "--member-json",
        JSON.stringify({ harnessId: "pi", hostId: "remote-peer:win", cwd: "D:\\remote\\sub" }),
      ],
      cwd: "/home/local/project",
      stdin: undefined,
      callerThreadId: undefined,
      request: async (_route, body) => {
        capturedJsonCreateBody = body;
        return { room: stdinRoom };
      },
    });
    expect(
      (capturedJsonCreateBody?.members as Array<{ cwd?: string }> | undefined)?.map((m) => m.cwd),
    ).toEqual([path.resolve("/home/local/project", "./sub"), "D:\\remote\\sub"]);

    let capturedLocalJsonAddBody: Record<string, unknown> | undefined;
    await runGroupCli({
      command: "member",
      arguments: [
        "add",
        stdinRoom.roomId,
        "--member-json",
        JSON.stringify({ harnessId: "pi", cwd: "./sub", worktree: true }),
      ],
      cwd: "/home/local/project",
      stdin: undefined,
      callerThreadId: undefined,
      request: async (_route, body) => {
        capturedLocalJsonAddBody = body;
        return {
          room: stdinRoom,
          member: stdinRoom.members[0],
        };
      },
    });
    expect((capturedLocalJsonAddBody?.member as { cwd?: string } | undefined)?.cwd).toBe(
      path.resolve("/home/local/project", "./sub"),
    );

    // Help text must not contain leftover Git conflict markers.
    const helpRes = await cli(environment, ["delegate", "--help"]);
    expect(helpRes.code, helpRes.error).toBe(0);
    expect(helpRes.output).not.toContain("<<<<<<<");
    expect(helpRes.output).not.toContain(">>>>>>>");
  } finally {
    await local?.close();
    await stopFixture(fixture);
  }
});

it("archives and discards official Codex room members on a normal Desktop Host via --archive-threads", async () => {
  const registry = new DelegationControlRegistry();
  const fixture = createFixture({
    onDelegationApi: (api) => registry.register(api, { harnessCatalog: true }),
  });
  const environment = {
    HOME: fixture.mappingStoreDirectory,
    CODEXHOST_DATA_DIR: fixture.mappingStoreDirectory,
  };
  const localToken = `chc_${"g".repeat(43)}`;
  let local: Awaited<ReturnType<typeof startExternalClientServer>> | undefined;
  let officialStartedCount = 0;
  let officialBuf = "";
  const archivedCalls: string[] = [];
  fixture.official.stdin.on("data", (chunk: Buffer | string) => {
    officialBuf += chunk.toString();
    let newline = officialBuf.indexOf("\n");
    while (newline >= 0) {
      const line = officialBuf.slice(0, newline);
      officialBuf = officialBuf.slice(newline + 1);
      if (line.trim()) {
        const msg = JSON.parse(line) as {
          id?: string | number;
          method?: string;
          params?: Record<string, unknown>;
        };
        if (msg.id !== undefined && msg.method === "thread/start") {
          officialStartedCount += 1;
          const id = `codex-room-member-${officialStartedCount}`;
          fixture.official.stdout.write(
            `${JSON.stringify({
              id: msg.id,
              result: {
                thread: {
                  id,
                  preview: "",
                  ephemeral: false,
                  modelProvider: "openai",
                  createdAt: 1,
                  updatedAt: 1,
                  status: { type: "idle" },
                  path: null,
                  cwd: typeof msg.params?.cwd === "string" ? msg.params.cwd : "/synthetic",
                  cliVersion: "0.0.0",
                  source: "appServer",
                  agentNickname: null,
                  agentRole: null,
                  gitInfo: null,
                  name: null,
                  turns: [],
                },
                model: "gpt-5.4",
                modelProvider: "openai",
                serviceTier: null,
                cwd: typeof msg.params?.cwd === "string" ? msg.params.cwd : "/synthetic",
                approvalPolicy: "on-request",
                approvalsReviewer: "user",
                sandbox: { type: "workspaceWrite" },
                reasoningEffort: null,
              },
            })}\n`,
          );
        } else if (msg.id !== undefined && msg.method === "thread/name/set") {
          fixture.official.stdout.write(`${JSON.stringify({ id: msg.id, result: {} })}\n`);
        } else if (msg.id !== undefined && msg.method === "thread/archive") {
          const tid = String(msg.params?.threadId ?? "");
          archivedCalls.push(tid);
          const result = tid === "codex-room-member-2" ? { deleted: true } : {};
          fixture.official.stdout.write(`${JSON.stringify({ id: msg.id, result })}\n`);
        }
      }
      newline = officialBuf.indexOf("\n");
    }
  });
  try {
    local = await startExternalClientServer({
      port: 0,
      route: externalClientRouter({ api: registry }),
      descriptorPath: externalClientDescriptorPath(environment),
      clients: new ExternalClientRegistry(
        path.join(fixture.mappingStoreDirectory, "clients.json"),
        localToken,
      ),
      cliCredentials: { path: cliCredentialsPath(environment), token: localToken },
    });
    await fixture.ready;

    const createdRes = await cli(environment, [
      "group",
      "create",
      "--name",
      "Codex Members Room",
      "--cwd",
      "/synthetic",
      "--member",
      "@codex1=harness:codex",
      "--member",
      "@codex2=harness:codex",
    ]);
    expect(createdRes.code, createdRes.error).toBe(0);
    const createdRoom = groupsCreateResultSchema.parse(JSON.parse(createdRes.output)).room;
    expect(createdRoom.members.map((m) => m.threadId)).toEqual([
      "codex-room-member-1",
      "codex-room-member-2",
    ]);

    const deletedRes = await cli(environment, [
      "group",
      "delete",
      createdRoom.roomId,
      "--archive-threads",
    ]);
    expect(deletedRes.code, deletedRes.error).toBe(0);
    const deleted = groupCliDeleteResultSchema.parse(JSON.parse(deletedRes.output));
    expect(deleted.deleted).toBe(true);
    expect(deleted.failedThreads).toEqual([]);
    expect(deleted.archivedThreadIds).toEqual(["codex-room-member-1"]);
    expect(deleted.discardedThreadIds).toEqual(["codex-room-member-2"]);
    expect(archivedCalls.sort()).toEqual(["codex-room-member-1", "codex-room-member-2"]);
  } finally {
    await local?.close();
    await stopFixture(fixture);
  }
});

it("lets a busy member pull newer group messages and explicitly ack both agent and human queued wakes without duplicate delivery", async () => {
  const registry = new DelegationControlRegistry();
  const fixture = createFixture({
    onDelegationApi: (api) => registry.register(api, { harnessCatalog: true }),
  });
  const token = "test-control-token";
  const internal = await startDelegationControlServer({ api: registry, token });
  try {
    await fixture.ready;
    const created = await fixture.host.handleClientRequest(GROUPS_CREATE_METHOD, {
      defaultCwd: "/synthetic",
      members: [
        { kind: "harness", harnessId: "pi", handle: "alice", displayName: "Alice" },
        { kind: "harness", harnessId: "pi", handle: "bob", displayName: "Bob" },
      ],
    });
    if ("error" in created) throw new Error(created.error.message);
    const { roomId, members } = groupsCreateResultSchema.parse(created.result).room;
    const alice = members[0]!;
    const bob = members[1]!;

    const roomNow = async () => {
      const res = await fixture.host.handleClientRequest(GROUPS_GET_METHOD, { roomId });
      if ("error" in res) throw new Error(res.error.message);
      return groupsGetResultSchema.parse(res.result).room!;
    };
    const seenTurns = new Set<string>();
    const waitTurnStarted = async (threadId: string) => {
      const event = await fixture.collector.waitFor((message) => {
        if (message.method !== "turn/started") return false;
        const params = messageParams(message);
        const turnId = (params.turn as { id?: unknown } | undefined)?.id;
        return params.threadId === threadId && typeof turnId === "string" && !seenTurns.has(turnId);
      });
      const turnId = String((messageParams(event).turn as { id: string }).id);
      seenTurns.add(turnId);
      return turnId;
    };
    const waitTurnCompleted = async (threadId: string, turnId: string) => {
      await fixture.collector.waitFor((message) => {
        if (message.method !== "turn/completed") return false;
        const params = messageParams(message);
        return (
          params.threadId === threadId &&
          (params.turn as { id?: unknown } | undefined)?.id === turnId
        );
      });
    };
    const sessionTurns = async (session: (typeof fixture.adapter.sessions)[number]) => {
      const snap = await session.readSnapshot();
      if (!snap.ok) throw new Error(snap.error.message);
      return snap.value.turns;
    };

    const aliceSession = fixture.adapter.sessions[0]!;
    const bobSession = fixture.adapter.sessions[1]!;

    // Start Bob's Turn 1 (seq 1).
    const post1 = await fixture.host.handleClientRequest(GROUPS_POST_MESSAGE_METHOD, {
      roomId,
      content: `${formatGroupMemberMentionLink("Bob", bob.memberId)} start task`,
    });
    if ("error" in post1) throw new Error(post1.error.message);
    const bobTurn1 = await waitTurnStarted(bob.threadId);

    // While Bob is busy, Alice replies mentioning @Bob (agent->agent, hop=1, seq 3).
    const post2 = await fixture.host.handleClientRequest(GROUPS_POST_MESSAGE_METHOD, {
      roomId,
      content: `${formatGroupMemberMentionLink("Alice", alice.memberId)} coordinate with Bob`,
    });
    if ("error" in post2) throw new Error(post2.error.message);
    const aliceTurn1 = await waitTurnStarted(alice.threadId);
    aliceSession.appendText("@Bob please also verify X");
    aliceSession.succeedTurn();
    await waitTurnCompleted(alice.threadId, aliceTurn1);
    await vi.waitFor(async () => expect((await roomNow()).lastSeq).toBe(3));

    // Also queue a human mention to Bob without steering (human->agent, hop=0, seq 4).
    const post4 = await fixture.host.handleClientRequest(GROUPS_POST_MESSAGE_METHOD, {
      roomId,
      content: `${formatGroupMemberMentionLink("Bob", bob.memberId)} also verify Y`,
    });
    if ("error" in post4) throw new Error(post4.error.message);
    await vi.waitFor(async () =>
      expect((await roomNow()).pendingWakes?.some((w) => w.memberId === bob.memberId)).toBe(true),
    );

    const bobEnv = {
      CODEXHOST_RUNTIME_ENDPOINT: internal.endpoint,
      CODEXHOST_RUNTIME_TOKEN: boundDelegationToken(token, bob.threadId),
    };

    // Bob actively reads group messages and sees both pending wake seqs [3, 4].
    const readJson = await cli(bobEnv, ["group", "read", roomId, "--format", "json"]);
    expect(readJson.code, readJson.error).toBe(0);
    const readResult = groupsReadMessagesResultSchema.parse(JSON.parse(readJson.output));
    expect(readResult.messages.map((m) => m.seq)).toEqual([1, 2, 3, 4]);
    expect(readResult.pendingWakeSeqs).toEqual([3, 4]);

    const readText = await cli(bobEnv, ["group", "read", roomId, "--format", "text"]);
    expect(readText.code, readText.error).toBe(0);
    expect(readText.output).toContain("pending wakes for you: #3, #4");
    expect(readText.output).toContain(`group ack ${roomId} --seq 3 --seq 4`);

    // Paginated read (--limit 1) only recommends explicit --seq for messages displayed on that page.
    const readTextLimited = await cli(bobEnv, [
      "group",
      "read",
      roomId,
      "--limit",
      "1",
      "--format",
      "text",
    ]);
    expect(readTextLimited.code, readTextLimited.error).toBe(0);
    expect(readTextLimited.output).toContain(`group ack ${roomId} --seq 4`);
    expect(readTextLimited.output).not.toContain(`--up-to 4`);

    // Partial ack up to seq 3 clears agent->agent wake #3 while retaining human wake #4.
    const ack3Res = await cli(bobEnv, ["group", "ack", roomId, "--up-to", "3", "--format", "json"]);
    expect(ack3Res.code, ack3Res.error).toBe(0);
    const ack3 = groupCliAckResultSchema.parse(JSON.parse(ack3Res.output));
    expect(ack3).toEqual({
      roomId,
      memberId: bob.memberId,
      acknowledgedSeqs: [2, 3],
      clearedWakeSeqs: [3],
      remainingPendingWakeSeqs: [4],
      lastDeliveredSeq: 3,
    });
    expect((await roomNow()).pendingWakes).toEqual([
      expect.objectContaining({ memberId: bob.memberId, triggerSeq: 4, hop: 0 }),
    ]);

    // Explicit ack up to seq 4 also clears human wake #4.
    const ack4Res = await cli(bobEnv, ["group", "ack", roomId, "--up-to", "4", "--format", "json"]);
    expect(ack4Res.code, ack4Res.error).toBe(0);
    const ack4 = groupCliAckResultSchema.parse(JSON.parse(ack4Res.output));
    expect(ack4).toEqual({
      roomId,
      memberId: bob.memberId,
      acknowledgedSeqs: [4],
      clearedWakeSeqs: [4],
      remainingPendingWakeSeqs: [],
      lastDeliveredSeq: 4,
    });
    expect((await roomNow()).pendingWakes).toBeUndefined();

    // Bob finishes Turn 1: Host must NOT start a duplicate Turn 2 for seq 3 or seq 4.
    bobSession.appendText("Handled task plus X and Y");
    bobSession.succeedTurn();
    await waitTurnCompleted(bob.threadId, bobTurn1);
    await vi.waitFor(async () => expect((await roomNow()).lastSeq).toBe(5));
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(await sessionTurns(bobSession)).toHaveLength(1);

    // Next message (seq 6) wakes Bob with only seq 6 (no re-delivery of acked seq 3 or 4).
    const post6 = await fixture.host.handleClientRequest(GROUPS_POST_MESSAGE_METHOD, {
      roomId,
      content: `${formatGroupMemberMentionLink("Bob", bob.memberId)} next step Z`,
    });
    if ("error" in post6) throw new Error(post6.error.message);
    const bobTurn2 = await waitTurnStarted(bob.threadId);
    bobSession.appendText("Done Z");
    bobSession.succeedTurn();
    await waitTurnCompleted(bob.threadId, bobTurn2);
    const turns = await sessionTurns(bobSession);
    expect(turns).toHaveLength(2);
    const turn2Input = turns[1]!.input[0]?.text ?? "";
    expect(turn2Input).toContain("next step Z");
    expect(turn2Input).not.toContain("please also verify X");
    expect(turn2Input).not.toContain("also verify Y");
  } finally {
    await internal.close();
    await stopFixture(fixture);
  }
});

it("preserves hidden undelivered private whispers during a public turn and supports selective --seq ack", async () => {
  const registry = new DelegationControlRegistry();
  const fixture = createFixture({
    onDelegationApi: (api) => registry.register(api, { harnessCatalog: true }),
  });
  const token = "test-control-token";
  const internal = await startDelegationControlServer({ api: registry, token });
  try {
    await fixture.ready;
    const created = await fixture.host.handleClientRequest(GROUPS_CREATE_METHOD, {
      defaultCwd: "/synthetic",
      members: [
        { kind: "harness", harnessId: "pi", handle: "alice", displayName: "Alice" },
        { kind: "harness", harnessId: "pi", handle: "bob", displayName: "Bob" },
      ],
    });
    if ("error" in created) throw new Error(created.error.message);
    const { roomId, members } = groupsCreateResultSchema.parse(created.result).room;
    const alice = members[0]!;
    const bob = members[1]!;

    const roomNow = async () => {
      const res = await fixture.host.handleClientRequest(GROUPS_GET_METHOD, { roomId });
      if ("error" in res) throw new Error(res.error.message);
      return groupsGetResultSchema.parse(res.result).room!;
    };
    const seenTurns = new Set<string>();
    const waitTurnStarted = async (threadId: string) => {
      const event = await fixture.collector.waitFor((message) => {
        if (message.method !== "turn/started") return false;
        const params = messageParams(message);
        const turnId = (params.turn as { id?: unknown } | undefined)?.id;
        return params.threadId === threadId && typeof turnId === "string" && !seenTurns.has(turnId);
      });
      const turnId = String((messageParams(event).turn as { id: string }).id);
      seenTurns.add(turnId);
      return turnId;
    };
    const waitTurnCompleted = async (threadId: string, turnId: string) => {
      await fixture.collector.waitFor((message) => {
        if (message.method !== "turn/completed") return false;
        const params = messageParams(message);
        return (
          params.threadId === threadId &&
          (params.turn as { id?: unknown } | undefined)?.id === turnId
        );
      });
    };
    const sessionTurns = async (session: (typeof fixture.adapter.sessions)[number]) => {
      const snap = await session.readSnapshot();
      if (!snap.ok) throw new Error(snap.error.message);
      return snap.value.turns;
    };
    const bobSession = fixture.adapter.sessions[1]!;

    // Start Bob's public Turn 1 (seq 1).
    await fixture.host.handleClientRequest(GROUPS_POST_MESSAGE_METHOD, {
      roomId,
      content: `${formatGroupMemberMentionLink("Bob", bob.memberId)} public task`,
    });
    const bobTurn1 = await waitTurnStarted(bob.threadId);

    // While Bob runs a public turn, enqueue:
    // - seq 2: private whisper to Bob (hidden during public turn)
    // - seq 3: public follow-up 1
    // - seq 4: private whisper to Alice only (invisible to Bob; must not leak)
    // - seq 5: public follow-up 2
    await fixture.host.handleClientRequest(GROUPS_POST_MESSAGE_METHOD, {
      roomId,
      content: `${formatGroupMemberMentionLink("Bob", bob.memberId)} secret whisper`,
      targetMemberIds: [bob.memberId],
      private: true,
    });
    await fixture.host.handleClientRequest(GROUPS_POST_MESSAGE_METHOD, {
      roomId,
      content: `${formatGroupMemberMentionLink("Bob", bob.memberId)} public follow-up 1`,
    });
    await fixture.host.handleClientRequest(GROUPS_POST_MESSAGE_METHOD, {
      roomId,
      content: `${formatGroupMemberMentionLink("Alice", alice.memberId)} alice private note`,
      targetMemberIds: [alice.memberId],
      private: true,
    });
    await fixture.host.handleClientRequest(GROUPS_POST_MESSAGE_METHOD, {
      roomId,
      content: `${formatGroupMemberMentionLink("Bob", bob.memberId)} public follow-up 2`,
    });

    const bobEnv = {
      CODEXHOST_RUNTIME_ENDPOINT: internal.endpoint,
      CODEXHOST_RUNTIME_TOKEN: boundDelegationToken(token, bob.threadId),
    };

    // group read must hide Bob's undelivered whisper (#2) and Alice's whisper (#4).
    const readRes = await cli(bobEnv, ["group", "read", roomId, "--format", "json"]);
    expect(readRes.code, readRes.error).toBe(0);
    const read = groupsReadMessagesResultSchema.parse(JSON.parse(readRes.output));
    expect(read.messages.map((m) => m.seq)).toEqual([1, 3, 5]);
    expect(read.pendingWakeSeqs).toEqual([3, 5]);

    // Selective --seq 5 ack clears wake #5 without touching #3 or hidden #2.
    const ack5Res = await cli(bobEnv, ["group", "ack", roomId, "--seq", "5", "--format", "json"]);
    expect(ack5Res.code, ack5Res.error).toBe(0);
    const ack5 = groupCliAckResultSchema.parse(JSON.parse(ack5Res.output));
    expect(ack5).toEqual({
      roomId,
      memberId: bob.memberId,
      acknowledgedSeqs: [5],
      clearedWakeSeqs: [5],
      remainingPendingWakeSeqs: [3],
      lastDeliveredSeq: 1,
    });

    // --up-to 5 clears #3, leaves hidden private whisper #2 queued, and holds lastDeliveredSeq at 1.
    const ackUpTo5Res = await cli(bobEnv, [
      "group",
      "ack",
      roomId,
      "--up-to",
      "5",
      "--format",
      "json",
    ]);
    expect(ackUpTo5Res.code, ackUpTo5Res.error).toBe(0);
    const ackUpTo5 = groupCliAckResultSchema.parse(JSON.parse(ackUpTo5Res.output));
    expect(ackUpTo5).toEqual({
      roomId,
      memberId: bob.memberId,
      acknowledgedSeqs: [3],
      clearedWakeSeqs: [3],
      remainingPendingWakeSeqs: [],
      lastDeliveredSeq: 1,
    });

    // When Bob finishes the public turn, Host drains ONLY the hidden private whisper #2
    // and skips already-acknowledged #3 and #5.
    bobSession.appendText("Public reply");
    bobSession.succeedTurn();
    await waitTurnCompleted(bob.threadId, bobTurn1);
    const bobTurn2 = await waitTurnStarted(bob.threadId);
    bobSession.appendText("Private reply");
    bobSession.succeedTurn();
    await waitTurnCompleted(bob.threadId, bobTurn2);

    const turns = await sessionTurns(bobSession);
    expect(turns).toHaveLength(2);
    const turn2Input = turns[1]!.input[0]?.text ?? "";
    expect(turn2Input).toContain("secret whisper");
    expect(turn2Input).not.toContain("public follow-up 1");
    expect(turn2Input).not.toContain("public follow-up 2");
    expect(turn2Input).not.toContain("alice private note");

    await vi.waitFor(async () => {
      const updatedBob = (await roomNow()).members.find((m) => m.memberId === bob.memberId)!;
      expect(updatedBob.lastDeliveredSeq).toBeGreaterThanOrEqual(5);
      expect(updatedBob.acknowledgedSeqs).toBeUndefined();
    });
  } finally {
    await internal.close();
    await stopFixture(fixture);
  }
});

it("enforces self-only auth, scope limits, and range bounds on group ack", async () => {
  const registry = new DelegationControlRegistry();
  const fixture = createFixture({
    onDelegationApi: (api) => registry.register(api, { harnessCatalog: true }),
  });
  const token = "test-control-token";
  const localToken = "test-local-token";
  const internal = await startDelegationControlServer({ api: registry, token });
  const environment = { CODEXHOST_DATA_DIR: fixture.mappingStoreDirectory };
  let local: Awaited<ReturnType<typeof startExternalClientServer>> | undefined;
  try {
    const clients = new ExternalClientRegistry(
      path.join(fixture.mappingStoreDirectory, "clients.json"),
      localToken,
    );
    const readClient = await clients.add("reader", "read");
    const dispatchClient = await clients.add("dispatcher", "dispatch");
    local = await startExternalClientServer({
      port: 0,
      route: externalClientRouter({ api: registry }),
      descriptorPath: externalClientDescriptorPath(environment),
      clients,
      cliCredentials: { path: cliCredentialsPath(environment), token: localToken },
    });
    await fixture.ready;

    const created = await fixture.host.handleClientRequest(GROUPS_CREATE_METHOD, {
      defaultCwd: "/synthetic",
      members: [
        { kind: "harness", harnessId: "pi", handle: "alice", displayName: "Alice" },
        { kind: "harness", harnessId: "pi", handle: "bob", displayName: "Bob" },
      ],
    });
    if ("error" in created) throw new Error(created.error.message);
    const { roomId, members } = groupsCreateResultSchema.parse(created.result).room;
    const alice = members[0]!;
    const bob = members[1]!;
    const outsiderThreadId = await startExternalThread(fixture, "codexhost/pi-native", 77);

    // Start Bob's Turn 1 and queue seq 2 for Bob.
    await fixture.host.handleClientRequest(GROUPS_POST_MESSAGE_METHOD, {
      roomId,
      content: `${formatGroupMemberMentionLink("Bob", bob.memberId)} busy turn`,
    });
    await fixture.collector.waitFor(
      (message) =>
        message.method === "turn/started" && messageParams(message).threadId === bob.threadId,
    );
    await fixture.host.handleClientRequest(GROUPS_POST_MESSAGE_METHOD, {
      roomId,
      content: `${formatGroupMemberMentionLink("Bob", bob.memberId)} queued for bob`,
    });

    const roomNow = async () => {
      const res = await fixture.host.handleClientRequest(GROUPS_GET_METHOD, { roomId });
      if ("error" in res) throw new Error(res.error.message);
      return groupsGetResultSchema.parse(res.result).room!;
    };

    // Alice acknowledging up to seq 2 only affects Alice, never clears Bob's queued wake.
    const aliceEnv = {
      CODEXHOST_RUNTIME_ENDPOINT: internal.endpoint,
      CODEXHOST_RUNTIME_TOKEN: boundDelegationToken(token, alice.threadId),
    };
    const aliceAck = await cli(aliceEnv, [
      "group",
      "ack",
      roomId,
      "--up-to",
      "2",
      "--format",
      "json",
    ]);
    expect(aliceAck.code, aliceAck.error).toBe(0);
    expect(groupCliAckResultSchema.parse(JSON.parse(aliceAck.output)).memberId).toBe(
      alice.memberId,
    );
    expect((await roomNow()).pendingWakes).toEqual([
      expect.objectContaining({ memberId: bob.memberId, triggerSeq: 2 }),
    ]);

    // Non-member managed agent gets FORBIDDEN.
    const outsiderEnv = {
      CODEXHOST_RUNTIME_ENDPOINT: internal.endpoint,
      CODEXHOST_RUNTIME_TOKEN: boundDelegationToken(token, outsiderThreadId),
    };
    const outsiderAck = await cli(outsiderEnv, ["group", "ack", roomId, "--up-to", "2"]);
    expect(outsiderAck.code).toBe(1);
    expect(outsiderAck.error).toContain("FORBIDDEN");

    // External clients (both read and dispatch scopes) cannot call group ack.
    for (const clientToken of [readClient.token, dispatchClient.token]) {
      const extAck = await cli(
        {
          ...environment,
          CODEXHOST_CLIENT_TOKEN: clientToken,
        },
        ["group", "ack", roomId, "--up-to", "2"],
      );
      expect(extAck.code).toBe(1);
      expect(extAck.error).toContain("FORBIDDEN");
    }

    // Muted member gets FORBIDDEN.
    await fixture.host.handleClientRequest(GROUPS_UPDATE_MEMBER_METHOD, {
      roomId,
      memberId: alice.memberId,
      status: "muted",
    });
    const mutedAck = await cli(aliceEnv, ["group", "ack", roomId, "--up-to", "2"]);
    expect(mutedAck.code).toBe(1);
    expect(mutedAck.error).toContain("FORBIDDEN");

    // Invalid bounds & mutually exclusive flags are rejected.
    const bobEnv = {
      CODEXHOST_RUNTIME_ENDPOINT: internal.endpoint,
      CODEXHOST_RUNTIME_TOKEN: boundDelegationToken(token, bob.threadId),
    };
    const futureAck = await cli(bobEnv, ["group", "ack", roomId, "--up-to", "99"]);
    expect(futureAck.code).toBe(1);
    expect(futureAck.error).toContain("INVALID_ARGUMENT");

    const bothFlags = await cli(bobEnv, ["group", "ack", roomId, "--up-to", "2", "--seq", "2"]);
    expect(bothFlags.code).toBe(1);
    expect(bothFlags.error).toContain("INVALID_ARGUMENT");

    const missingFlags = await cli(bobEnv, ["group", "ack", roomId]);
    expect(missingFlags.code).toBe(1);
    expect(missingFlags.error).toContain("INVALID_ARGUMENT");
  } finally {
    await local?.close();
    await internal.close();
    await stopFixture(fixture);
  }
});

it("clears queued priority steer wakes via group ack and rolls back state if room save fails", async () => {
  const registry = new DelegationControlRegistry();
  const fixture = createFixture({
    onDelegationApi: (api) => registry.register(api, { harnessCatalog: true }),
  });
  const token = "test-control-token";
  const internal = await startDelegationControlServer({ api: registry, token });
  try {
    await fixture.ready;
    const created = await fixture.host.handleClientRequest(GROUPS_CREATE_METHOD, {
      defaultCwd: "/synthetic",
      members: [{ kind: "harness", harnessId: "pi", handle: "bob", displayName: "Bob" }],
    });
    if ("error" in created) throw new Error(created.error.message);
    const { roomId, members } = groupsCreateResultSchema.parse(created.result).room;
    const bob = members[0]!;
    const bobSession = fixture.adapter.sessions[0]!;

    const roomNow = async () => {
      const res = await fixture.host.handleClientRequest(GROUPS_GET_METHOD, { roomId });
      if ("error" in res) throw new Error(res.error.message);
      return groupsGetResultSchema.parse(res.result).room!;
    };

    // Start Bob's Turn 1 (seq 1).
    await fixture.host.handleClientRequest(GROUPS_POST_MESSAGE_METHOD, {
      roomId,
      content: `${formatGroupMemberMentionLink("Bob", bob.memberId)} initial task`,
    });
    const turn1Event = await fixture.collector.waitFor(
      (message) =>
        message.method === "turn/started" && messageParams(message).threadId === bob.threadId,
    );
    const bobTurn1 = String((messageParams(turn1Event).turn as { id: string }).id);

    // Human posts a steer follow-up (seq 2); pi fake session has steer=false, so Host queues a
    // priority wake while Turn 1 is still active (cancellation not yet completed).
    const post2 = await fixture.host.handleClientRequest(GROUPS_POST_MESSAGE_METHOD, {
      roomId,
      content: `${formatGroupMemberMentionLink("Bob", bob.memberId)} urgent correction`,
      steer: { memberId: bob.memberId },
    });
    if ("error" in post2) throw new Error(post2.error.message);
    await vi.waitFor(async () =>
      expect((await roomNow()).pendingWakes).toEqual([
        expect.objectContaining({ memberId: bob.memberId, triggerSeq: 2 }),
      ]),
    );

    const bobEnv = {
      CODEXHOST_RUNTIME_ENDPOINT: internal.endpoint,
      CODEXHOST_RUNTIME_TOKEN: boundDelegationToken(token, bob.threadId),
    };

    // Simulate a persistence failure during saveGroupRoom: ack must fail and roll back both
    // member cursor and pendingWakes.
    const saveSpy = vi
      .spyOn(fixture.mappingStore, "saveGroupRoom")
      .mockRejectedValueOnce(new Error("Synthetic disk full"));
    const failedAck = await cli(bobEnv, ["group", "ack", roomId, "--up-to", "2"]);
    expect(failedAck.code).toBe(1);
    expect(failedAck.error).toContain("Synthetic disk full");
    saveSpy.mockRestore();

    const roomAfterFailure = await roomNow();
    expect(roomAfterFailure.members[0]?.lastDeliveredSeq).toBe(1);
    expect(roomAfterFailure.pendingWakes).toEqual([
      expect.objectContaining({ memberId: bob.memberId, triggerSeq: 2 }),
    ]);

    // Retrying ack succeeds and clears the queued wake cleanly.
    const okAck = await cli(bobEnv, ["group", "ack", roomId, "--up-to", "2", "--format", "text"]);
    expect(okAck.code, okAck.error).toBe(0);
    expect(okAck.output).toContain("Acknowledged [2]");
    expect(okAck.output).toContain("clearedWakes=[2]");
    expect((await roomNow()).pendingWakes).toBeUndefined();

    // Completing the interrupted Turn 1 does not trigger a duplicate Turn 2 for the acked
    // priority wake.
    bobSession.completeCancellation();
    await fixture.collector.waitFor(
      (message) =>
        message.method === "turn/completed" &&
        messageParams(message).threadId === bob.threadId &&
        (messageParams(message).turn as { id?: unknown } | undefined)?.id === bobTurn1,
    );
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect((await roomNow()).lastSeq).toBe(2);
    const snap = await bobSession.readSnapshot();
    expect(snap.ok && snap.value.turns.length === 1).toBe(true);
  } finally {
    await internal.close();
    await stopFixture(fixture);
  }
});

it("preserves concurrent wakes and retries from another room sharing the same thread during group ack save", async () => {
  const roomAId = "11111111-1111-4111-8111-111111111111";
  const roomBId = "22222222-2222-4222-8222-222222222222";
  const memberAId = "33333333-3333-4333-8333-333333333333";
  const memberBId = "44444444-4444-4444-8444-444444444444";
  const sharedThreadId = hostThreadIdSchema.parse("shared-thread-1");
  const makeRoomA = () => ({
    roomId: roomAId,
    title: "Room A",
    defaultCwd: "/synthetic",
    unmentionedPolicy: "none" as const,
    allowAgentMentions: true,
    maxAgentHops: 10,
    lastSeq: 2,
    rosterVersion: 1,
    memoryVersion: 0,
    humanEpoch: 0,
    relayPaused: false,
    pinned: false,
    createdAt: "2026-12-26T00:00:00.000Z",
    updatedAt: "2026-12-26T00:00:00.000Z",
    members: [
      {
        memberId: memberAId,
        threadId: sharedThreadId,
        harnessId: "pi" as const,
        handle: "bob",
        displayName: "Bob",
        status: "active" as const,
        joinedAtSeq: 0,
        lastDeliveredSeq: 1,
        lastRosterVersion: 1,
        lastMemoryVersion: 0,
        createdAt: "2026-12-26T00:00:00.000Z",
      },
    ],
  });
  const store = {
    readGroupMessages: vi.fn(async () => ({
      messages: [
        {
          roomId: roomAId,
          seq: 2,
          senderType: "user" as const,
          senderName: "user",
          content: "@Bob check",
          mentions: [memberAId],
          hopCount: 0,
          createdAt: "2026-12-26T00:00:00.000Z",
        },
      ],
      hasMore: false,
    })),
  };
  const wakeA: Wake = {
    roomId: roomAId,
    memberId: memberAId,
    hop: 0,
    relayGeneration: 0,
    triggerSeq: 2,
  };
  const wakeB: Wake = {
    roomId: roomBId,
    memberId: memberBId,
    hop: 0,
    relayGeneration: 0,
    triggerSeq: 1,
  };

  // 1. Save failure during Room A ack must restore Room A and keep Room B's concurrent wake.
  const pendingFail = new Map<string, Map<string, Wake>>([
    [sharedThreadId, new Map([[`${roomAId}:${memberAId}`, wakeA]])],
  ]);
  const clearRetryFail = vi.fn();
  const roomAFail = makeRoomA();
  await expect(
    acknowledgeGroupMemberFromCli(roomAFail, { roomId: roomAId, upToSeq: 2 }, sharedThreadId, {
      store,
      pending: pendingFail,
      getFlight: () => undefined,
      save: async () => {
        pendingFail.get(sharedThreadId)?.set(`${roomBId}:${memberBId}`, wakeB);
        throw new Error("save failed");
      },
      clearTransientRetryForWake: vi.fn(),
      clearRetry: clearRetryFail,
      notifyChanged: vi.fn(),
    }),
  ).rejects.toThrow("save failed");
  expect(roomAFail.members[0]?.lastDeliveredSeq).toBe(1);
  expect(pendingFail.get(sharedThreadId)?.get(`${roomAId}:${memberAId}`)).toEqual(wakeA);
  expect(pendingFail.get(sharedThreadId)?.get(`${roomBId}:${memberBId}`)).toEqual(wakeB);
  expect(clearRetryFail).not.toHaveBeenCalled();

  // 2. Save success during Room A ack must clear Room A's wake without clearing Room B's wake
  // or cancelling the shared thread's retry timer.
  const pendingSuccess = new Map<string, Map<string, Wake>>([
    [sharedThreadId, new Map([[`${roomAId}:${memberAId}`, wakeA]])],
  ]);
  const clearRetrySuccess = vi.fn();
  const clearTransientSuccess = vi.fn();
  const notifyChangedSuccess = vi.fn();
  const roomASuccess = makeRoomA();
  const result = await acknowledgeGroupMemberFromCli(
    roomASuccess,
    { roomId: roomAId, upToSeq: 2 },
    sharedThreadId,
    {
      store,
      pending: pendingSuccess,
      getFlight: () => undefined,
      save: async (saved) => {
        pendingSuccess.get(sharedThreadId)?.set(`${roomBId}:${memberBId}`, wakeB);
        return saved;
      },
      clearTransientRetryForWake: clearTransientSuccess,
      clearRetry: clearRetrySuccess,
      notifyChanged: notifyChangedSuccess,
    },
  );
  expect(result.clearedWakeSeqs).toEqual([2]);
  expect(pendingSuccess.get(sharedThreadId)?.has(`${roomAId}:${memberAId}`)).toBe(false);
  expect(pendingSuccess.get(sharedThreadId)?.get(`${roomBId}:${memberBId}`)).toEqual(wakeB);
  expect(clearTransientSuccess).toHaveBeenCalledWith(sharedThreadId, `${roomAId}:${memberAId}`);
  expect(clearRetrySuccess).not.toHaveBeenCalled();
  expect(notifyChangedSuccess).toHaveBeenCalledWith(roomAId);
});
