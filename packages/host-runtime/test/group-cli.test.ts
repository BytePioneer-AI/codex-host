import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import {
  GROUPS_CREATE_METHOD,
  GROUPS_GET_METHOD,
  groupsCreateResultSchema,
  groupsGetResultSchema,
} from "@codexhost/shared-contracts";
import { expect, it, vi } from "vitest";
import { boundDelegationToken } from "../src/bearer-token.js";
import { cliCredentialsPath } from "../src/cli-credentials.js";
import { runDelegationCli } from "../src/delegation-cli.js";
import { DelegationControlRegistry } from "../src/delegation-control-registry.js";
import { GROUP_CLI_POST, routeGroupCliRequest } from "../src/group-cli.js";
import { startDelegationControlServer } from "../src/delegation-control-server.js";
import { externalClientRouter } from "../src/external-client-routes.js";
import {
  externalClientDescriptorPath,
  startExternalClientServer,
} from "../src/external-client-server.js";
import { ExternalClientRegistry } from "../src/external-clients.js";
import { createFixture, stopFixture } from "./app-server-host-fixture.js";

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
    const member = await cli(
      managed,
      ["group", "post", roomId, "--to", "@bob", "--message-file", "-"],
      "Update\n@all (ignored for agents)\n",
    );
    expect(member.code, member.error).toBe(0);
    expect(JSON.parse(member.output)).toMatchObject({
      message: {
        senderType: "agent",
        senderHandle: "alice",
        hopCount: 0,
        sourceTurnId: expect.any(String),
        mentionedMemberIds: [bob!.memberId],
        content: "Update\n@all (ignored for agents)",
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
    output: expect.stringContaining("codexhost group read"),
  });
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
});

it("rejects unbound shared runtime token posting when multiple native Codex Threads are active", () => {
  const api = {
    read: vi.fn(),
    postFromCli: vi.fn(),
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
