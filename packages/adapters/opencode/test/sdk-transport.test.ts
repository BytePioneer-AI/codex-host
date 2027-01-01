import { EventEmitter } from "node:events";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";

import type { Event } from "@opencode-ai/sdk/v2";
import type { OpencodeClient } from "@opencode-ai/sdk/v2/client";
import { describe, expect, it, vi } from "vitest";

import type { OpenCodeTransportListener } from "../src/protocol.js";
import {
  managedOpenCodeEnvironment,
  OpenCodeServerConnection,
  SdkOpenCodeTransport,
  type OpenCodeServerDependencies,
} from "../src/sdk-transport.js";

class FakeChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  pid = 91_337;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
}

function clientWith(overrides: Record<string, unknown> = {}): OpencodeClient {
  return {
    global: {
      health: async () => ({ data: { healthy: true, version: "1.18.25" }, error: undefined }),
    },
    ...overrides,
  } as unknown as OpencodeClient;
}

describe("OpenCode SDK transport", () => {
  it("keeps default permissions native and scopes unattended permissions to the supplied Server env", () => {
    const input = {
      PATH: "/synthetic/bin",
      CODEXHOST_THREAD_ID: "thread-child",
      CODEXHOST_RUNTIME_ENDPOINT: "http://127.0.0.1:1234",
      CODEXHOST_RUNTIME_TOKEN: "runtime-secret",
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: "provider/model", permission: "ask" }),
    };
    const defaultEnvironment = managedOpenCodeEnvironment(input, "default");
    expect(defaultEnvironment).toEqual(input);
    expect(defaultEnvironment).not.toBe(input);

    const unattendedEnvironment = managedOpenCodeEnvironment(input, "unattended-full-access");
    expect(unattendedEnvironment).toMatchObject({
      PATH: "/synthetic/bin",
      CODEXHOST_THREAD_ID: "thread-child",
      CODEXHOST_RUNTIME_ENDPOINT: "http://127.0.0.1:1234",
      CODEXHOST_RUNTIME_TOKEN: "runtime-secret",
    });
    expect(JSON.parse(unattendedEnvironment.OPENCODE_CONFIG_CONTENT ?? "{}")).toEqual({
      model: "provider/model",
      permission: "allow",
    });
    expect(input.OPENCODE_CONFIG_CONTENT).toContain('"ask"');
  });

  it("rejects malformed config before enabling unattended execution", () => {
    expect(() =>
      managedOpenCodeEnvironment({ OPENCODE_CONFIG_CONTENT: "not-json" }, "unattended-full-access"),
    ).toThrowError(/valid JSON OPENCODE_CONFIG_CONTENT/);
  });

  it("starts an authenticated loopback Server and restarts after an unexpected exit", async () => {
    const children: FakeChild[] = [];
    const clientOptions: Array<{
      baseUrl: string;
      directory?: string;
      headers: Record<string, string>;
    }> = [];
    const spawnCalls: Array<{
      command: string;
      args: string[];
      env: NodeJS.ProcessEnv;
      cwd?: string;
    }> = [];
    const dependencies: OpenCodeServerDependencies = {
      createClient: (options) => {
        clientOptions.push(options);
        return clientWith();
      },
      randomPassword: () => "synthetic-password",
      spawn: (command, args, options) => {
        spawnCalls.push({
          command,
          args,
          env: options.env,
          ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        });
        const child = new FakeChild();
        child.pid += children.length;
        children.push(child);
        queueMicrotask(() => {
          child.stdout.write(
            `opencode server listening on http://127.0.0.1:${4_000 + children.length}\n`,
          );
        });
        return child as unknown as ChildProcessWithoutNullStreams;
      },
      sleep: async () => undefined,
      assignPort: async () => 4_000 + children.length + 1,
    };
    const connection = new OpenCodeServerConnection(
      {
        command: process.execPath,
        environment: { PATH: process.env.PATH, USERPROFILE: tmpdir() },
      },
      dependencies,
    );

    await connection.client("/first");
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]).toMatchObject({
      command: process.execPath,
      args: ["serve", "--hostname=127.0.0.1", "--port=4001"],
      cwd: tmpdir(),
      env: {
        OPENCODE_SERVER_USERNAME: "codexhost",
        OPENCODE_SERVER_PASSWORD: "synthetic-password",
      },
    });
    expect(clientOptions.at(-1)).toMatchObject({
      baseUrl: "http://127.0.0.1:4001",
      directory: "/first",
      headers: {
        Authorization: `Basic ${Buffer.from("codexhost:synthetic-password").toString("base64")}`,
      },
    });

    const first = children[0] as FakeChild;
    first.exitCode = 1;
    first.emit("exit", 1, null);
    await connection.client("/second");
    expect(spawnCalls).toHaveLength(2);
    expect(clientOptions.at(-1)).toMatchObject({
      baseUrl: "http://127.0.0.1:4002",
      directory: "/second",
    });

    const second = children[1] as FakeChild;
    second.exitCode = 0;
    await connection.close();
  });

  it("fails before spawn when no writable startup directory is available", async () => {
    const spawn = vi.fn();
    const connection = new OpenCodeServerConnection(
      { command: process.execPath, environment: { PATH: process.env.PATH } },
      {
        createClient: () => clientWith(),
        randomPassword: () => "synthetic-password",
        resolveServerCwd: () => undefined,
        spawn,
        sleep: async () => undefined,
      },
    );

    await expect(connection.client()).rejects.toMatchObject({
      code: "unavailable",
      message: "OpenCode Server requires a writable startup directory",
    });
    expect(spawn).not.toHaveBeenCalled();
  });

  it("uses an absolute writable home instead of a relative profile directory", async () => {
    const serverCwd = fs.mkdtempSync(path.join(tmpdir(), "codexhost-opencode-server-"));
    const child = new FakeChild();
    let spawnedCwd: string | undefined;
    const connection = new OpenCodeServerConnection(
      {
        command: process.execPath,
        environment: { PATH: process.env.PATH, USERPROFILE: ".", HOME: serverCwd },
      },
      {
        createClient: () => clientWith(),
        randomPassword: () => "synthetic-password",
        spawn: (_command, _args, options) => {
          spawnedCwd = options.cwd;
          queueMicrotask(() => {
            child.stdout.write("opencode server listening on http://127.0.0.1:4011\n");
          });
          return child as unknown as ChildProcessWithoutNullStreams;
        },
        sleep: async () => undefined,
      },
    );

    try {
      await expect(connection.client("/workspace")).resolves.toBeDefined();
      expect(spawnedCwd).toBe(serverCwd);
      child.exitCode = 0;
      await connection.close();
    } finally {
      fs.rmSync(serverCwd, { recursive: true, force: true });
    }
  });

  it("allows a later retry after startup fails before a child is available", async () => {
    let attempts = 0;
    const child = new FakeChild();
    const dependencies: OpenCodeServerDependencies = {
      createClient: () => clientWith(),
      randomPassword: () => "synthetic-password",
      spawn: () => {
        attempts += 1;
        if (attempts === 1) throw Object.assign(new Error("missing"), { code: "ENOENT" });
        queueMicrotask(() => {
          child.stdout.write("opencode server listening on http://127.0.0.1:4010\n");
        });
        return child as unknown as ChildProcessWithoutNullStreams;
      },
      sleep: async () => undefined,
    };
    const connection = new OpenCodeServerConnection(
      { command: process.execPath, environment: { PATH: process.env.PATH } },
      dependencies,
    );

    await expect(connection.client()).rejects.toMatchObject({ code: "notInstalled" });
    await expect(connection.client()).resolves.toBeDefined();
    expect(attempts).toBe(2);
    child.exitCode = 0;
    await connection.close();
  });

  it("retries on a new loopback port when the native Server exits before binding", async () => {
    const ports: number[] = [];
    const children: FakeChild[] = [];
    const dependencies: OpenCodeServerDependencies = {
      createClient: () => clientWith(),
      randomPassword: () => "synthetic-password",
      assignPort: async () => 4_500 + ports.length + 1,
      spawn: (_command, args) => {
        ports.push(Number(args.at(-1)?.replace("--port=", "")));
        const child = new FakeChild();
        child.pid += children.length;
        children.push(child);
        if (children.length === 1) {
          // The assigned port was claimed before the native bind.
          child.exitCode = 1;
          queueMicrotask(() => child.emit("exit", 1, null));
        } else {
          queueMicrotask(() =>
            child.stdout.write("opencode server listening on http://127.0.0.1:4502\n"),
          );
        }
        return child as unknown as ChildProcessWithoutNullStreams;
      },
      sleep: async () => undefined,
    };
    const connection = new OpenCodeServerConnection(
      {
        command: process.execPath,
        environment: { PATH: process.env.PATH, USERPROFILE: tmpdir() },
      },
      dependencies,
    );

    await expect(connection.client("/workspace")).resolves.toBeDefined();
    expect(ports).toEqual([4_501, 4_502]);
    const second = children[1] as FakeChild;
    second.exitCode = 0;
    await connection.close();
  });

  it("checks SDK result errors while accepting the prompt_async 204 payload", async () => {
    const promptAsync = vi
      .fn()
      .mockResolvedValueOnce({ data: undefined, error: undefined })
      .mockResolvedValueOnce({ data: undefined, error: { message: "synthetic rejection" } });
    const connection = {
      stderrTail: "",
      client: async () => clientWith({ session: { promptAsync } }),
      close: async () => undefined,
    };
    const transport = new SdkOpenCodeTransport(connection, "/synthetic", { commandTimeoutMs: 100 });
    const input = { sessionID: "session-1", text: "hello" };

    await expect(transport.promptAsync(input)).resolves.toBeUndefined();
    expect(promptAsync).toHaveBeenNthCalledWith(
      1,
      expect.not.objectContaining({ messageID: expect.anything() }),
    );
    await expect(transport.promptAsync(input)).rejects.toMatchObject({ code: "unavailable" });
  });

  it("updates Session metadata through the SDK", async () => {
    const update = vi.fn().mockResolvedValue({ data: { id: "session-1" }, error: undefined });
    const connection = {
      stderrTail: "",
      client: async () => clientWith({ session: { update } }),
      close: async () => undefined,
    };
    const transport = new SdkOpenCodeTransport(connection, "/synthetic", { commandTimeoutMs: 100 });

    await expect(
      transport.updateSessionMetadata("session-1", { "codexhost.selection.v1": { modelID: "m" } }),
    ).resolves.toMatchObject({ id: "session-1" });
    expect(update).toHaveBeenCalledWith({
      sessionID: "session-1",
      metadata: { "codexhost.selection.v1": { modelID: "m" } },
    });
  });

  it("creates and updates Session permissions through the SDK", async () => {
    const create = vi.fn().mockResolvedValue({ data: { id: "session-1" }, error: undefined });
    const update = vi.fn().mockResolvedValue({ data: { id: "session-1" }, error: undefined });
    const connection = {
      stderrTail: "",
      client: async () => clientWith({ session: { create, update } }),
      close: async () => undefined,
    };
    const transport = new SdkOpenCodeTransport(connection, "/synthetic", { commandTimeoutMs: 100 });
    const ask = [{ permission: "*", pattern: "*", action: "ask" }] as const;
    const allow = [{ permission: "*", pattern: "*", action: "allow" }] as const;

    await transport.createSession({ permission: [...ask] });
    await transport.updateSessionPermission("session-1", [...allow]);
    expect(create).toHaveBeenCalledWith({ permission: ask });
    expect(update).toHaveBeenCalledWith({ sessionID: "session-1", permission: allow });
  });

  it("lists commands and skills and executes native commands through the SDK", async () => {
    const commandList = vi.fn().mockResolvedValue({
      data: [{ name: "review", description: "Review diff", template: "$ARGUMENTS", hints: [] }],
      error: undefined,
    });
    const skillList = vi.fn().mockResolvedValue({
      data: [{ name: "my-skill", description: "Skill", location: "/s", content: "..." }],
      error: undefined,
    });
    const sessionCommand = vi.fn().mockResolvedValue({
      data: {
        info: { id: "assistant-1", parentID: "user-1", role: "assistant" },
        parts: [],
      },
      error: undefined,
    });
    const connection = {
      stderrTail: "",
      client: async () =>
        clientWith({
          command: { list: commandList },
          app: { skills: skillList },
          session: { command: sessionCommand },
        }),
      close: async () => undefined,
    };
    const transport = new SdkOpenCodeTransport(connection, "/synthetic", { commandTimeoutMs: 100 });

    await expect(transport.commands()).resolves.toEqual([
      expect.objectContaining({ name: "review" }),
    ]);
    await expect(transport.skills()).resolves.toEqual([
      expect.objectContaining({ name: "my-skill" }),
    ]);
    await expect(
      transport.executeCommand({
        sessionID: "session-1",
        command: "review",
        arguments: "security",
        model: { providerID: "provider-1", modelID: "model-1" },
        variant: "high",
      }),
    ).resolves.toMatchObject({ info: { id: "assistant-1", parentID: "user-1" } });
    expect(sessionCommand).toHaveBeenCalledWith({
      sessionID: "session-1",
      command: "review",
      arguments: "security",
      model: "provider-1/model-1",
      variant: "high",
    });
  });

  it("fails closed when a data-bearing SDK response omits data", async () => {
    const connection = {
      stderrTail: "",
      client: async () =>
        clientWith({
          global: { health: async () => ({ data: undefined, error: undefined }) },
        }),
      close: async () => undefined,
    };
    const transport = new SdkOpenCodeTransport(connection, "/synthetic", { commandTimeoutMs: 100 });

    await expect(transport.health()).rejects.toMatchObject({ code: "protocolError" });
  });

  it("reconnects the SSE stream and emits a new server.connected boundary", async () => {
    let subscriptions = 0;
    const event = {
      subscribe: async (_input: unknown, options: { signal: AbortSignal }) => {
        subscriptions += 1;
        const ordinal = subscriptions;
        return {
          stream: (async function* (): AsyncGenerator<Event> {
            yield { id: `connected-${ordinal}`, type: "server.connected", properties: {} };
            if (ordinal === 1) return;
            await new Promise<void>((resolve) => {
              options.signal.addEventListener("abort", () => resolve(), { once: true });
            });
          })(),
        };
      },
    };
    const connection = {
      stderrTail: "",
      client: async () => clientWith({ event }),
      close: async () => undefined,
    };
    const transport = new SdkOpenCodeTransport(connection, "/synthetic", {
      commandTimeoutMs: 100,
      reconnectAttempts: 2,
      reconnectDelayMs: 1,
    });
    const events: Event[] = [];
    const listener: OpenCodeTransportListener = {
      onEvent: (next) => events.push(next),
      onFault: vi.fn(),
    };

    await transport.subscribe(listener);
    await vi.waitFor(() =>
      expect(events.map(({ id }) => id)).toEqual(["connected-1", "connected-2"]),
    );
    expect(subscriptions).toBe(2);
    expect(listener.onFault).not.toHaveBeenCalled();
    await transport.close();
  });
});
