import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import type { JsonObject } from "@codexhost/protocol-core";
import { OfficialRuntimeScope } from "../src/codex-runtime/official-runtime-scope.js";
import { startClientChannelServer } from "../src/client-channel-server.js";
import { sharedNativeBackend, nativeRelaySession } from "../src/native-relay.js";
import { createRemoteOfficialAppServerConnection } from "../src/remote-official-connection.js";
import { createFixture, stopFixture, JsonLineCollector } from "./app-server-host-fixture.js";

function nativeFixture(permanentHome = "/test") {
  const stdin = new PassThrough(),
    stdout = new PassThrough();
  const exit = Promise.withResolvers<{ code: number; signal: null }>();
  const close = vi.fn(() => {
    stdout.end();
  });
  const scope = new OfficialRuntimeScope({
    permanentHome,
    diagnosticOutput: new PassThrough(),
    createBackend: () => ({
      closed: exit.promise,
      start: async () => {},
      connect: async () => ({
        stdin,
        stdout,
        stderr: new PassThrough(),
        closed: new Promise(() => {}),
        close,
      }),
      stop: async () => {
        exit.resolve({ code: 0, signal: null });
      },
    }),
  });
  const frames = new JsonLineCollector(stdin);
  return { scope, stdin, stdout, frames, close };
}

function localRelay() {
  const backend = nativeFixture();
  const input = new PassThrough(),
    output = new PassThrough();
  const relay = nativeRelaySession(backend.scope, {
    input,
    output,
    diagnosticOutput: new PassThrough(),
  });
  const replies = new JsonLineCollector(output);
  const running = relay.run();
  input.write('{"id":1,"method":"initialize","params":{}}\n');
  return { ...backend, input, output, replies, relay, running };
}

it("releases the client when the viewer leaves during initialization", async () => {
  const f = localRelay();
  try {
    await f.frames.waitFor((v) => v.method === "initialize");
    f.relay.disconnect();
    f.relay.close();
    await expect(f.running).resolves.toBe(0);
    expect(f.close).toHaveBeenCalledTimes(1);
    expect(f.scope.owner.running).toBe(true);
  } finally {
    f.relay.close();
    await f.scope.close();
  }
});

it("keeps the native owner available when the viewer's output fails", async () => {
  const f = localRelay();
  try {
    const init = await f.frames.waitFor((v) => v.method === "initialize");
    f.stdout.write(JSON.stringify({ id: init.id, result: {} }) + "\n");
    await f.replies.waitFor((v) => v.id === 1);
    vi.spyOn(f.output, "write").mockImplementationOnce(() => {
      throw new Error("Viewer closed");
    });
    f.stdout.write('{"method":"thread/closed","params":{"threadId":"test"}}\n');
    await expect(f.running).resolves.toBe(0);
    expect(f.close).toHaveBeenCalledTimes(1);
    expect(f.scope.gate.phase).toBe("ready");
  } finally {
    f.relay.close();
    await f.scope.close();
  }
});

it("continues the relay after a retired reply and returns request errors to their caller", async () => {
  const f = localRelay();
  try {
    const init = await f.frames.waitFor((v) => v.method === "initialize");
    f.stdout.write(JSON.stringify({ id: init.id, result: {} }) + "\n");
    await f.replies.waitFor((v) => v.id === 1);
    f.stdout.write('{"id":7,"method":"item/permissions/requestApproval","params":{}}\n');
    const prompt = await f.replies.waitFor((v) => v.method === "item/permissions/requestApproval");
    f.stdout.write('{"method":"serverRequest/resolved","params":{"requestId":7}}\n');
    await f.replies.waitFor((v) => v.method === "serverRequest/resolved");
    f.input.write(JSON.stringify({ id: prompt.id, result: {} }) + "\n");
    f.input.write('{"id":2,"method":"initialize","params":{}}\n');
    expect(await f.replies.waitFor((v) => v.id === 2)).toMatchObject({ error: { code: -32001 } });
    f.input.write('{"id":3,"method":"thread/list","params":{}}\n');
    await f.frames.waitFor((v) => v.id === 3);
    expect(f.frames.messages.some((v) => v.id === 7)).toBe(false);
  } finally {
    f.relay.close();
    await f.running;
    await f.scope.close();
  }
});

async function verifySharedNativeRelay(
  version: "updated" | "older",
  coldStart = false,
  home: "same" | "alias" | "different" | "missing" = "same",
) {
  const root = await mkdtemp(path.join(tmpdir(), "native-relay-"));
  const nativeHome = await realpath(root);
  const codexHome = home === "same" ? root : path.join(root, "ssh-home");
  if (home === "alias") await symlink(nativeHome, codexHome, "dir");
  if (home === "different") await mkdir(codexHome);
  const fixture = createFixture();
  await fixture.ready;
  const { stdin, stdout, scope, frames } = nativeFixture(nativeHome);
  stdin.on("data", () => {
    const request = frames.messages.at(-1);
    if (request?.method === "initialize")
      stdout.write(JSON.stringify({ id: request.id, result: { userAgent: "shared" } }) + "\n");
    if (request?.method === "turn/start")
      stdout.write(
        JSON.stringify({
          id: request.id,
          result: { turn: { id: "turn", status: "inProgress" } },
        }) + "\n",
      );
  });
  let stopping = false;
  const server = await startClientChannelServer({
    environment: { CODEXHOST_DATA_DIR: root },
    owner: "service",
    ...(home === "missing" ? {} : { nativeCodexHome: scope.permanentHome }),
    target: fixture.host,
    nativeSession: (streams) => nativeRelaySession(scope, streams),
    shutdown: {
      runningTasks: () => 0,
      stop: () => {
        stopping = true;
      },
      isStopping: () => stopping,
    },
  });
  const launcher = path.join(root, "launcher");
  const remote = sharedNativeBackend({
    launcher,
    runtime: path.join(root, "host-runtime.mjs"),
    dataDirectory: root,
    codexHome,
  });
  const ssh = new OfficialRuntimeScope({
    permanentHome: codexHome,
    createBackend: () => remote,
    diagnosticOutput: new PassThrough(),
  });
  const replies: JsonObject[] = [];
  const client = ssh.attach(async ({ value }) => {
    replies.push(value as JsonObject);
  });
  try {
    if (coldStart) {
      // Only the launcher can publish the authenticated endpoint on a headless machine.
      await rename(server.descriptorPath, path.join(root, "pending"));
      await writeFile(
        launcher,
        `#!/bin/sh
set -eu
[ "$1 $2" = "host ensure" ]
cd "$(dirname "$0")"
mv pending "client-hosts/${path.basename(server.descriptorPath)}"
`,
        { mode: 0o700 },
      );
    }
    if (version === "older") {
      await writeFile(
        server.descriptorPath,
        JSON.stringify({ ...server.descriptor, capabilities: {} }),
      );
    }
    if (home === "different" || home === "missing") {
      await expect(ssh.start()).rejects.toMatchObject({
        cause: { message: expect.stringContaining("Codex home") },
      });
      expect(ssh.gate.phase).toBe("unavailable");
      expect(scope.owner.running).toBe(false);
      return;
    }
    await ssh.start();
    expect(ssh.owner.supportsThreadReferenceContext).toBe(version === "updated");
    expect(await client.initialize({})).toMatchObject({ result: { userAgent: "shared" } });
    const hostId = "remote-ssh-discovered:WSL-NL2SQL";
    await client.request("turn/start", {
      threadId: "same",
      input: [],
      codexhostSourceHostId: hostId,
    });
    expect(scope.owner.executionHostId("same")).toBe(version === "updated" ? hostId : undefined);
    expect((await frames.waitFor((v) => v.method === "turn/start")).params).toEqual({
      threadId: "same",
      input: [],
    });
    stdout.write(
      '{"id":42,"method":"item/permissions/requestApproval","params":{"threadId":"same"}}\n',
    );
    await expect.poll(() => replies.length).toBe(1);
    await client.send({ id: replies[0]?.id ?? null, result: { decision: "decline" } });
    await expect
      .poll(() => frames.messages)
      .toContainEqual({ id: 42, result: { decision: "decline" } });
    client.close();
    await ssh.close();
    expect(scope.owner.running).toBe(true);
    await expect.poll(() => scope.owner.executionHostId("same")).toBeUndefined();
    stopping = true;
    const endpoint = `ws://127.0.0.1:${server.descriptor.port}`;
    const options = { capabilityToken: server.descriptor.token };
    await expect(
      createRemoteOfficialAppServerConnection(endpoint + "/v1/native", options),
    ).rejects.toThrow("HTTP 503");
    await expect(
      createRemoteOfficialAppServerConnection(endpoint + "/missing", options),
    ).rejects.toThrow("HTTP 404");
  } finally {
    client.close();
    await ssh.close();
    await server.close();
    await stopFixture(fixture);
    await rm(root, { recursive: true, force: true });
    await scope.close();
  }
}

it.each(["updated", "older"] as const)(
  "relays native requests through an %s Shared Host",
  (version) => verifySharedNativeRelay(version),
);

it.skipIf(process.platform === "win32")(
  "starts the shared owner before relaying the first SSH request",
  () => verifySharedNativeRelay("updated", true),
);

it.each(["different", "missing"] as const)(
  "refuses an existing shared Host with a %s Codex home before opening native sessions",
  (home) => verifySharedNativeRelay("updated", false, home),
);

it.skipIf(process.platform === "win32")("accepts a symlink to the shared Codex home", () =>
  verifySharedNativeRelay("updated", false, "alias"),
);
