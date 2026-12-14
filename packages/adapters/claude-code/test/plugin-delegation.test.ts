import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { FakeHarnessAdapter } from "@codexhost/harness-adapter/testing";
import { startHarnessBrokerServer } from "@codexhost/harness-broker";
import { harnessIdSchema } from "@codexhost/shared-contracts";
import { createHarnessAdapter } from "../src/plugin.js";

const hosts = [
  { host: "managed remote", managedRemoteHost: true, environment: {} },
  {
    host: "SSH shared",
    managedRemoteHost: false,
    environment: { CODEXHOST_UPDATE_SERVICE: "1", SSH_CONNECTION: "10.0.0.1 50000 10.0.0.2 22" },
  },
];

it.each(hosts)("routes $host Claude inspection and sessions through Aqua", async (host) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cx-claude-delegation-"));
  const descriptorPath = path.join(root, "broker.json");
  const native = new FakeHarnessAdapter(harnessIdSchema.parse("claude-code"));
  const inspect = vi.spyOn(native, "inspect");
  const open = vi.spyOn(native, "open");
  const server = await startHarnessBrokerServer({
    adapter: native,
    descriptorPath,
    socketPath:
      process.platform === "win32"
        ? `\\\\.\\pipe\\cx-claude-${randomUUID()}`
        : path.join(root, "b.sock"),
  });
  const adapter = await createHarnessAdapter({
    platform: "darwin",
    managedRemoteHost: host.managedRemoteHost,
    brokerDescriptorPath: descriptorPath,
    environment: {
      ...host.environment,
      CODEXHOST_CLAUDE_COMMAND: path.join(root, "missing-claude"),
    },
  });
  const scoped = {
    CODEXHOST_CLI_PATH: "/synthetic/codexhost",
    CODEXHOST_CLI_NODE_PATH: "/synthetic/node",
    CODEXHOST_RUNTIME_ENDPOINT: "http://127.0.0.1:43123",
    CODEXHOST_RUNTIME_TOKEN: "synthetic-runtime-token",
    CODEXHOST_THREAD_ID: "parent",
  };
  try {
    const request = { cwd: root, refresh: true, credentialAccess: "retry" as const };
    await expect(adapter.inspect(request)).resolves.toMatchObject({ status: "ready" });
    expect(inspect).toHaveBeenCalledWith(request);
    const result = await adapter.open({
      kind: "create",
      cwd: root,
      environment: { ...scoped, HOME: "/foreign", PATH: "/foreign", NATIVE_SECRET: "excluded" },
    });
    expect(result.ok).toBe(true);
    expect(open.mock.calls[0]?.[0].environment).toEqual(scoped);
  } finally {
    await adapter.close();
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});
