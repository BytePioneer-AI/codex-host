import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import {
  GROUPS_CREATE_METHOD,
  GROUPS_GET_METHOD,
  GROUPS_READ_MESSAGES_METHOD,
  GROUPS_REMOVE_MEMBER_METHOD,
  GROUPS_UPDATE_METHOD,
  GROUP_MEMORY_HARD_MAX_BYTES,
  ROLES_SAVE_METHOD,
  groupsCreateResultSchema,
  groupsGetResultSchema,
  groupsReadMessagesResultSchema,
} from "@codexhost/shared-contracts";
import { expect, it, vi } from "vitest";
import { boundDelegationToken } from "../src/bearer-token.js";
import { cliCredentialsPath } from "../src/cli-credentials.js";
import { runDelegationCli } from "../src/delegation-cli.js";
import { DelegationControlRegistry } from "../src/delegation-control-registry.js";
import { GROUP_CLI_POST, routeGroupCliRequest, runGroupCli } from "../src/group-cli.js";
import { startDelegationControlServer } from "../src/delegation-control-server.js";
import { externalClientRouter } from "../src/external-client-routes.js";
import {
  externalClientDescriptorPath,
  startExternalClientServer,
} from "../src/external-client-server.js";
import { ExternalClientRegistry } from "../src/external-clients.js";
import { createFixture, startExternalThread, stopFixture } from "./app-server-host-fixture.js";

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

it("supports group list, member rebind, and system notices with read/dispatch/agent scoping", async () => {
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

    // Rebind permissions: read client and agent get FORBIDDEN; dispatch client succeeds by @handle and memberId.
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

    const agentRebind = await cli(aliceAgentEnv, [
      "group",
      "member",
      "rebind",
      room1.roomId,
      "--member",
      "@alice",
      "--thread",
      backupThread,
    ]);
    expect(agentRebind.code).not.toBe(0);
    expect(agentRebind.error).toContain("FORBIDDEN");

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
        lastRosterVersion: 0,
      },
    });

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

    // Non-member agent (@carol in room2) cannot read or update room1 memory.
    const carolAgentEnv = {
      ...environment,
      CODEXHOST_RUNTIME_ENDPOINT: internal.endpoint,
      CODEXHOST_RUNTIME_TOKEN: boundDelegationToken(token, carol.threadId),
    };
    const outsiderRead = await cli(carolAgentEnv, ["group", "memory", "read", room1.roomId]);
    expect(outsiderRead.code).not.toBe(0);
    expect(outsiderRead.error).toContain("FORBIDDEN");

    const outsiderUpdate = await cli(carolAgentEnv, [
      "group",
      "memory",
      "update",
      room1.roomId,
      "--content",
      "outsider write",
    ]);
    expect(outsiderUpdate.code).not.toBe(0);
    expect(outsiderUpdate.error).toContain("FORBIDDEN");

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

it("rejects unbound shared runtime token posting when multiple native Codex Threads are active", () => {
  const api = {
    listForThread: vi.fn(),
    read: vi.fn(),
    readMemoryFromCli: vi.fn(),
    updateMemoryFromCli: vi.fn(),
    listMemoryItemsFromCli: vi.fn(),
    getMemoryItemFromCli: vi.fn(),
    addMemoryItemFromCli: vi.fn(),
    reinforceMemoryItemFromCli: vi.fn(),
    transitionMemoryItemFromCli: vi.fn(),
    consolidateMemoryFromCli: vi.fn(),
    readMemoryHistoryFromCli: vi.fn(),
    rollbackMemoryFromCli: vi.fn(),
    planMemoryPromotionFromCli: vi.fn(),
    applyMemoryPromotionFromCli: vi.fn(),
    reflectFromCli: vi.fn(),
    postFromCli: vi.fn(),
    rebindMemberFromCli: vi.fn(),
    resetMemberFromCli: vi.fn(),
    dispatchFromCli: vi.fn(),
    statusFromCli: vi.fn(),
    waitFromCli: vi.fn(),
    explainFromCli: vi.fn(),
    activeNativeThreadIds: () => ["native-1", "native-2"],
  };
  expect(() =>
    routeGroupCliRequest(
      api,
      GROUP_CLI_POST,
      {
        roomId: "2fa2c08a-d0af-42e5-bc88-a391787ea685",
        content: "spoofed",
        callerThreadId: "native-1",
      },
      { kind: "agent" },
    ),
  ).toThrow(/Multiple native Codex Threads are active/u);
  expect(api.postFromCli).not.toHaveBeenCalled();
});

it("supports workbench CLI commands: dispatch (--fresh --wait), status, wait, explain, and member reset", async () => {
  expect(await cli({}, ["group", "dispatch", "--help"])).toMatchObject({
    code: 0,
    output: expect.stringContaining("--fresh"),
  });
  expect(await cli({}, ["group", "status", "--help"])).toMatchObject({
    code: 0,
    output: expect.stringContaining("codexhost group status"),
  });
  expect(await cli({}, ["group", "wait", "--help"])).toMatchObject({
    code: 0,
    output: expect.stringContaining("--until"),
  });
  expect(await cli({}, ["group", "explain", "--help"])).toMatchObject({
    code: 0,
    output: expect.stringContaining("codexhost group explain"),
  });
  expect(await cli({}, ["group", "member", "reset", "--help"])).toMatchObject({
    code: 0,
    output: expect.stringContaining("codexhost group member reset"),
  });

  const registry = new DelegationControlRegistry();
  const fixture = createFixture({
    onDelegationApi: (api) => registry.register(api, { harnessCatalog: true }),
  });
  const environment = {
    HOME: fixture.mappingStoreDirectory,
    CODEXHOST_DATA_DIR: fixture.mappingStoreDirectory,
  };
  const token = "test-control-token-wb";
  const localToken = `chc_${"b".repeat(43)}`;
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
    await fixture.ready;
    const created = await fixture.host.handleClientRequest(GROUPS_CREATE_METHOD, {
      title: "CLI Workbench",
      mode: "workbench",
      defaultCwd: fixture.mappingStoreDirectory,
      members: [
        { kind: "harness", harnessId: "pi", handle: "dev", displayName: "Dev" },
        { kind: "harness", harnessId: "pi", handle: "qa", displayName: "QA" },
      ],
    });
    if ("error" in created) throw new Error(created.error.message);
    const { room } = groupsCreateResultSchema.parse(created.result);
    const dev = room.members.find((m) => m.handle === "dev")!;

    // Reset seat via CLI and verify new threadId & resetCount.
    const resetOut = await cli(environment, [
      "group",
      "member",
      "reset",
      room.roomId,
      "--member",
      "@dev",
      "--format",
      "json",
    ]);
    expect(resetOut.code, resetOut.error).toBe(0);
    const resetParsed = JSON.parse(resetOut.output);
    expect(resetParsed.previousThreadId).toBe(dev.threadId);
    expect(resetParsed.member.threadId).not.toBe(dev.threadId);
    expect(resetParsed.member.contextResetCount).toBe(1);

    // Dispatch with --fresh and --wait; complete the fake session turn concurrently.
    const beforeSessionCount = fixture.adapter.sessions.length;
    const dispatchPromise = cli(environment, [
      "group",
      "dispatch",
      room.roomId,
      "--to",
      "@dev",
      "--task",
      "Write smoke test",
      "--message",
      "Please write smoke test",
      "--fresh",
      "--wait",
      "--timeout-ms",
      "5000",
      "--format",
      "json",
    ]);
    await vi.waitFor(async () => {
      const current = await fixture.host.handleClientRequest(GROUPS_GET_METHOD, {
        roomId: room.roomId,
      });
      if ("error" in current) throw new Error(current.error.message);
      const latestDev = groupsGetResultSchema
        .parse(current.result)
        .room?.members.find((m) => m.handle === "dev");
      expect(latestDev?.lastRosterVersion).toBeGreaterThan(0);
      expect(latestDev?.lastDeliveredSeq).toBe(1);
      expect(fixture.adapter.sessions.length).toBeGreaterThan(beforeSessionCount);
    });
    const activeSession = fixture.adapter.sessions.at(-1)!;
    activeSession.appendText("Smoke test done");
    activeSession.succeedTurn();

    const dispatchOut = await dispatchPromise;
    expect(dispatchOut.code, dispatchOut.error).toBe(0);
    const dispatchParsed = JSON.parse(dispatchOut.output);
    expect(dispatchParsed.resetApplied).toBe(true);
    expect(dispatchParsed.queued).toBe(false);
    expect(dispatchParsed.dispatchId).toMatch(/^D-\d+$/u);
    expect(dispatchParsed.member.contextResetCount).toBe(2);
    expect(dispatchParsed.reply).toMatchObject({ content: "Smoke test done" });
    expect(dispatchParsed.waitResult).toMatchObject({
      matched: true,
      reason: "completed",
      latestMessage: { content: "Smoke test done" },
    });

    // Status and explain both work cleanly in text and json formats, and JSON status omits reply bodies.
    const statusOut = await cli(environment, ["group", "status", room.roomId, "--format", "text"]);
    expect(statusOut.code, statusOut.error).toBe(0);
    expect(statusOut.output).toContain("mode: workbench");
    expect(statusOut.output).toContain("@dev [idle]");

    const statusJsonOut = await cli(environment, [
      "group",
      "status",
      room.roomId,
      "--format",
      "json",
    ]);
    expect(statusJsonOut.code, statusJsonOut.error).toBe(0);
    const statusJson = JSON.parse(statusJsonOut.output);
    expect(statusJson.activeDispatches?.length).toBeGreaterThan(0);
    for (const rec of statusJson.activeDispatches ?? []) {
      expect(rec).not.toHaveProperty("reply");
    }
    expect(statusJsonOut.output).not.toContain("Smoke test done");

    // Space-separated boolean flag values (--fresh false --wait false) are consumed rather than treated as positionals.
    const spaceBoolDispatch = await cli(environment, [
      "group",
      "dispatch",
      room.roomId,
      "--to",
      "@qa",
      "--message",
      "Space boolean test",
      "--fresh",
      "false",
      "--wait",
      "false",
      "--format",
      "json",
    ]);
    expect(spaceBoolDispatch.code, spaceBoolDispatch.error).toBe(0);
    expect(JSON.parse(spaceBoolDispatch.output).resetApplied).toBe(false);

    // Blank --dispatch must be rejected instead of falling back to room-level wait.
    const blankDispatchWait = await cli(environment, [
      "group",
      "wait",
      room.roomId,
      "--dispatch=   ",
    ]);
    expect(blankDispatchWait.code).not.toBe(0);
    expect(blankDispatchWait.error).toContain("--dispatch must not be blank");

    // --until message cannot be combined with dispatch-scoped wait or dispatch --wait.
    await expect(
      runGroupCli({
        command: "wait",
        arguments: [room.roomId, "--dispatch", "D-1", "--until", "message"],
        stdin: undefined,
        callerThreadId: undefined,
        request: async () => {
          throw new Error("should not reach host");
        },
      }),
    ).rejects.toThrow(/--until message cannot be combined/u);
    await expect(
      runGroupCli({
        command: "wait",
        arguments: [room.roomId, "--all", "--until", "message"],
        stdin: undefined,
        callerThreadId: undefined,
        request: async () => {
          throw new Error("should not reach host");
        },
      }),
    ).rejects.toThrow(/--until message cannot be combined/u);
    await expect(
      runGroupCli({
        command: "dispatch",
        arguments: [
          room.roomId,
          "--to",
          "@dev",
          "--message",
          "test",
          "--wait",
          "--until",
          "message",
        ],
        stdin: undefined,
        callerThreadId: undefined,
        request: async () => {
          throw new Error("should not reach host");
        },
      }),
    ).rejects.toThrow(/--until message is not supported with group dispatch --wait/u);

    // Multi-slice group wait preserves the initial afterSeq baseline across slices (does not advance to slice lastSeq).
    const afterSeqSlices: Array<Record<string, unknown>> = [];
    const slicedMessageOut = await runGroupCli({
      command: "wait",
      arguments: [room.roomId, "--until", "message", "--timeout-ms", "400000", "--format", "json"],
      stdin: undefined,
      callerThreadId: undefined,
      request: async (_method, params) => {
        afterSeqSlices.push(params as Record<string, unknown>);
        if (afterSeqSlices.length === 1) {
          return {
            roomId: room.roomId,
            matched: false,
            timedOut: true,
            reason: "timeout",
            lastSeq: 12,
            afterSeq: 10,
          };
        }
        return {
          roomId: room.roomId,
          matched: true,
          timedOut: false,
          reason: "message",
          lastSeq: 13,
          afterSeq: 10,
        };
      },
    });
    expect(afterSeqSlices).toHaveLength(2);
    expect(afterSeqSlices[0]?.afterSeq).toBeUndefined();
    expect(afterSeqSlices[1]?.afterSeq).toBe(10);
    expect(JSON.parse(slicedMessageOut)).toMatchObject({ matched: true, reason: "message" });

    // Multi-slice group wait --all preserves dispatches completed in earlier slices and only retries pending IDs.
    const allSlices: Array<Record<string, unknown>> = [];
    const nowIso = new Date().toISOString();
    const slicedAllOut = await runGroupCli({
      command: "wait",
      arguments: [room.roomId, "--all", "--timeout-ms", "400000", "--format", "json"],
      stdin: undefined,
      callerThreadId: undefined,
      request: async (_method, params) => {
        allSlices.push(params as Record<string, unknown>);
        if (allSlices.length === 1) {
          return {
            roomId: room.roomId,
            matched: false,
            timedOut: true,
            reason: "timeout",
            lastSeq: 20,
            completedDispatches: [
              {
                dispatchId: "D-1",
                dispatchSeq: 18,
                targetMemberId: dev.memberId,
                targetHandle: "dev",
                targetDisplayName: "Dev",
                status: "completed",
                createdAt: nowIso,
                completedAt: nowIso,
              },
              {
                dispatchId: "D-2",
                dispatchSeq: 19,
                targetMemberId: dev.memberId,
                targetHandle: "dev",
                targetDisplayName: "Dev",
                status: "running",
                createdAt: nowIso,
              },
            ],
          };
        }
        return {
          roomId: room.roomId,
          matched: true,
          timedOut: false,
          reason: "completed",
          lastSeq: 21,
          completedDispatches: [
            {
              dispatchId: "D-2",
              dispatchSeq: 19,
              targetMemberId: dev.memberId,
              targetHandle: "dev",
              targetDisplayName: "Dev",
              status: "completed",
              createdAt: nowIso,
              completedAt: nowIso,
            },
          ],
        };
      },
    });
    expect(allSlices).toHaveLength(2);
    expect(allSlices[0]).toMatchObject({ all: true });
    expect(allSlices[1]).toMatchObject({ dispatchIds: ["D-2"] });
    expect(allSlices[1]).not.toHaveProperty("all");
    expect(
      JSON.parse(slicedAllOut).completedDispatches.map(
        (rec: { dispatchId: string }) => rec.dispatchId,
      ),
    ).toEqual(["D-1", "D-2"]);

    // Multi-slice wait --all computes merged reason priority across all settled dispatches
    // so a later slice's room_stopped does not override an earlier slice's failed dispatch.
    let failedStopCalls = 0;
    const failedThenStoppedOut = await runGroupCli({
      command: "wait",
      arguments: [room.roomId, "--all", "--timeout-ms", "400000", "--format", "json"],
      stdin: undefined,
      callerThreadId: undefined,
      request: async () => {
        failedStopCalls += 1;
        if (failedStopCalls === 1) {
          return {
            roomId: room.roomId,
            matched: false,
            timedOut: true,
            reason: "timeout",
            lastSeq: 22,
            completedDispatches: [
              {
                dispatchId: "D-10",
                dispatchSeq: 21,
                targetMemberId: dev.memberId,
                targetHandle: "dev",
                targetDisplayName: "Dev",
                status: "failed",
                createdAt: nowIso,
                completedAt: nowIso,
                error: "first worker failed",
              },
              {
                dispatchId: "D-11",
                dispatchSeq: 22,
                targetMemberId: dev.memberId,
                targetHandle: "dev",
                targetDisplayName: "Dev",
                status: "running",
                createdAt: nowIso,
              },
            ],
          };
        }
        return {
          roomId: room.roomId,
          matched: false,
          timedOut: false,
          reason: "room_stopped",
          lastSeq: 23,
          completedDispatches: [
            {
              dispatchId: "D-11",
              dispatchSeq: 22,
              targetMemberId: dev.memberId,
              targetHandle: "dev",
              targetDisplayName: "Dev",
              status: "stopped",
              createdAt: nowIso,
              completedAt: nowIso,
            },
          ],
        };
      },
    });
    expect(JSON.parse(failedThenStoppedOut)).toMatchObject({
      matched: false,
      timedOut: false,
      reason: "failed",
    });

    // Single failed dispatch without latestMessage still renders its error detail in text format.
    const failedTextOut = await runGroupCli({
      command: "wait",
      arguments: [room.roomId, "--dispatch", "D-99", "--format", "text"],
      stdin: undefined,
      callerThreadId: undefined,
      request: async () => ({
        roomId: room.roomId,
        matched: false,
        timedOut: false,
        reason: "failed",
        lastSeq: 10,
        dispatchId: "D-99",
        completedDispatches: [
          {
            dispatchId: "D-99",
            dispatchSeq: 10,
            targetMemberId: dev.memberId,
            targetHandle: "dev",
            targetDisplayName: "Dev",
            status: "failed",
            createdAt: new Date().toISOString(),
            completedAt: new Date().toISOString(),
            error: "Adapter crashed during execution",
          },
        ],
      }),
    });
    expect(failedTextOut).toContain("reason=failed");
    expect(failedTextOut).toContain("[error] Adapter crashed during execution");

    const explainOut = await cli(environment, [
      "group",
      "explain",
      room.roomId,
      "--format",
      "json",
    ]);
    expect(explainOut.code, explainOut.error).toBe(0);
    const explainParsed = JSON.parse(explainOut.output);
    expect(explainParsed.mode).toBe("workbench");
    expect(explainParsed.decisions.length).toBeGreaterThan(0);
  } finally {
    await local.close();
    await internal.close();
    await stopFixture(fixture);
  }
});
