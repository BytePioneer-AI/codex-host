import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import net, { type Server, type Socket } from "node:net";
import os from "node:os";
import path from "node:path";

import { randomUUID } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  HarnessOutputChannel,
  type HarnessAdapter,
  type HarnessOutput,
  type HarnessSession,
  type HostCommand,
} from "@codexhost/harness-adapter";
import { FakeHarnessAdapter, FakeHarnessSession } from "@codexhost/harness-adapter/testing";
import {
  harnessIdSchema,
  harnessModelRefSchema,
  harnessThinkingOptionIdSchema,
  harnessPermissionModeIdSchema,
  harnessPermissionModeCatalogSchema,
  hostTurnIdSchema,
} from "@codexhost/shared-contracts";
import {
  BrokeredHarnessAdapter,
  HARNESS_BROKER_MAX_PENDING_REQUESTS,
  startHarnessBrokerServer,
} from "../src/index.js";

const roots: string[] = [];

function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("macOS Aqua Harness broker", () => {
  it.each(["catalog", "retry-permission"])(
    "commits reopened Thinking only with a successful Session (%s)",
    async (scenario) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "cx-broker-thinking-"));
      roots.push(root);
      const harnessId = harnessIdSchema.parse("claude-code");
      const fixture = new FakeHarnessAdapter(harnessId);
      const inspection = await fixture.inspect();
      if (inspection.status !== "ready") {
        throw new Error("Fixture unavailable");
      }
      const nativeRef = {
        harnessId,
        nativeSessionId: "thinking-session",
        formatVersion: 1 as const,
      };
      const sessions: Array<{
        channel: HarnessOutputChannel<HarnessOutput>;
        state: HarnessSession["initialState"];
      }> = [];
      const native: HarnessAdapter = {
        harnessId,
        inspect: (input) => fixture.inspect(input),
        open: async () => {
          const attempt = sessions.length;
          const ids =
            scenario === "catalog" && attempt > 0
              ? ["high", "max"]
              : scenario === "retry-permission" && attempt === 1
                ? ["low"]
                : ["low", "high"];
          const state: HarnessSession["initialState"] = {
            nativeRef,
            effectiveModel: fixture.catalog.defaultModel!,
            effectiveThinkingOptionId: harnessThinkingOptionIdSchema.parse(
              ids.includes("high") ? "high" : "low",
            ),
            availableThinkingOptions: ids.map((id) => ({
              id: harnessThinkingOptionIdSchema.parse(id),
              label: id,
            })),
            effectivePermissionModeId: harnessPermissionModeIdSchema.parse("default"),
          };
          const channel = new HarnessOutputChannel<HarnessOutput>();
          sessions.push({ channel, state });
          return {
            ok: true,
            value: {
              harnessId,
              capabilities: {
                ...inspection.capabilities,
                configuration: {
                  ...inspection.capabilities.configuration,
                  selectThinkingOption: true,
                  selectPermissionMode: true,
                },
              },
              initialState: structuredClone(state),
              initialUsage: null,
              outputs: channel.outputs,
              execute: async (command) => {
                if (command.type === "thinking.select") {
                  if (!ids.includes(command.thinkingOptionId)) {
                    return {
                      ok: false,
                      error: {
                        code: "invalidRequest",
                        message: "Thinking withdrawn",
                        retryable: false,
                      },
                    };
                  }
                  state.effectiveThinkingOptionId = command.thinkingOptionId;
                }
                if (
                  command.type === "permissionMode.select" &&
                  scenario === "retry-permission" &&
                  attempt === 1
                ) {
                  return {
                    ok: false,
                    error: {
                      code: "invalidRequest",
                      message: "Permission rejected",
                      retryable: false,
                    },
                  };
                }
                return {
                  ok: true,
                  value:
                    command.type === "turn.start"
                      ? { turnId: command.turnId }
                      : { completed: true },
                };
              },
              readSnapshot: async () => ({ ok: true, value: { turns: [], state } }),
              close: async () => channel.end(),
            },
          };
        },
        close: async () => {},
      };
      const descriptorPath = path.join(root, "broker.json");
      const socketPath =
        process.platform === "win32"
          ? "\\\\.\\pipe\\cx-thinking-" + randomUUID()
          : path.join(root, "broker.sock");
      const server = await startHarnessBrokerServer({
        descriptorPath,
        socketPath,
        adapter: native,
      });
      const adapter = new BrokeredHarnessAdapter({ harnessId, descriptorPath });
      try {
        const opened = await adapter.open({ kind: "resume", cwd: root, nativeRef });
        if (!opened.ok) {
          throw new Error(opened.error.message);
        }
        const outputs = opened.value.outputs[Symbol.asyncIterator]();
        sessions[0]!.channel.emit({
          kind: "event",
          event: {
            type: "session.faulted",
            error: { code: "unavailable", message: "Connection lost", retryable: true },
          },
        });
        await outputs.next();
        const command = {
          type: "turn.start" as const,
          turnId: hostTurnIdSchema.parse("reopen-thinking"),
          input: [{ type: "text" as const, text: "resume" }],
        };
        const started = await opened.value.execute(command);
        if (scenario === "retry-permission") {
          expect(started).toMatchObject({ ok: false });
          expect(await opened.value.execute(command)).toMatchObject({ ok: true });
          expect(sessions[2]!.state.effectiveThinkingOptionId).toBe("high");
          expect(opened.value.initialState.effectiveThinkingOptionId).toBe("high");
        } else {
          expect(started).toMatchObject({ ok: true });
          expect(opened.value.initialState.availableThinkingOptions?.map(({ id }) => id)).toEqual([
            "high",
            "max",
          ]);
        }
      } finally {
        await adapter.close();
        await server.close();
      }
    },
  );
  it("explains how to restore a broker that is not running", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cx-broker-missing-"));
    roots.push(root);
    const client = new BrokeredHarnessAdapter({
      harnessId: "cursor-cli",
      descriptorPath: path.join(root, "missing.json"),
    });

    const inspection = await client.inspect();

    expect(inspection.status).toBe("unavailable");
    const message = inspection.status === "unavailable" ? inspection.error.message : "";
    expect(message).toContain("cursor-cli Aqua Harness broker on this Mac could not be started");
    expect(message).toContain("codexhost broker install --harness cursor-cli");
    await client.close();
  });

  it("forwards availability inspection purpose and rejects unsupported fields", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cx-broker-inspect-"));
    roots.push(root);
    const descriptorPath = path.join(root, "broker.json");
    const socketPath =
      process.platform === "win32"
        ? `\\\\.\\pipe\\cx-broker-${randomUUID()}`
        : path.join(root, "b.sock");
    const native = new FakeHarnessAdapter(harnessIdSchema.parse("claude-code"));
    const inspect = vi.spyOn(native, "inspect");
    const server = await startHarnessBrokerServer({ descriptorPath, socketPath, adapter: native });
    const client = new BrokeredHarnessAdapter({ descriptorPath });
    try {
      const input = {
        cwd: root,
        model: harnessModelRefSchema.parse({ id: "selected-model" }),
        refresh: true,
        purpose: "availability" as const,
      };
      await expect(client.inspect(input)).resolves.toMatchObject({ status: "ready" });
      expect(inspect).toHaveBeenLastCalledWith(input);
      await expect(client.inspect({ cwd: root })).resolves.toMatchObject({ status: "ready" });
      expect(inspect).toHaveBeenLastCalledWith({ cwd: root });
      await expect(
        // @ts-expect-error Invalid wire values must still be rejected at runtime.
        client.inspect({ purpose: "unsupported" }),
      ).resolves.toMatchObject({ status: "unavailable" });
      await expect(
        // @ts-expect-error Unknown wire fields must not reach the native Adapter.
        client.inspect({ unknown: true }),
      ).resolves.toMatchObject({ status: "unavailable" });
      expect(inspect).toHaveBeenCalledTimes(2);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("discovers a newly started broker and reconnects on demand after its generation changes", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cx-broker-restart-"));
    roots.push(root);
    const descriptorPath = path.join(root, "broker.json");
    const socketPath =
      process.platform === "win32"
        ? `\\\\.\\pipe\\cx-broker-${randomUUID()}`
        : path.join(root, "b.sock");
    const client = new BrokeredHarnessAdapter({ harnessId: "codebuddy", descriptorPath });
    expect((await client.inspect()).status).toBe("unavailable");
    let server = await startHarnessBrokerServer({
      descriptorPath,
      socketPath,
      adapter: new FakeHarnessAdapter(harnessIdSchema.parse("codebuddy")),
    });
    try {
      expect((await client.inspect()).status).toBe("ready");
      await server.close();
      await new Promise((resolve) => setTimeout(resolve, 20));
      server = await startHarnessBrokerServer({
        descriptorPath,
        socketPath,
        adapter: new FakeHarnessAdapter(harnessIdSchema.parse("codebuddy")),
      });
      expect((await client.inspect({ refresh: true })).status).toBe("ready");
    } finally {
      await client.close();
      await server.close();
    }
  });
  it.each(["codebuddy", "workbuddy", "cursor-cli"])(
    "isolates %s identity and forwards only opted-in delegation environment",
    async (id) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-broker-multi-"));
      roots.push(root);
      const descriptorPath = path.join(root, "broker.json");
      const socketPath =
        process.platform === "win32"
          ? `\\\\.\\pipe\\codexhost-broker-${randomUUID()}`
          : path.join(root, "broker.sock");
      const native = new FakeHarnessAdapter(harnessIdSchema.parse(id));
      const open = vi.spyOn(native, "open");
      const server = await startHarnessBrokerServer({
        descriptorPath,
        socketPath,
        adapter: native,
      });
      const client = new BrokeredHarnessAdapter({
        descriptorPath,
        harnessId: id,
        forwardDelegationEnvironment: true,
      });
      const wrong = new BrokeredHarnessAdapter({ descriptorPath });
      try {
        expect(server.descriptor.harnessId).toBe(id);
        expect(await wrong.inspect()).toMatchObject({ status: "unavailable" });
        const created = await client.open({
          kind: "create",
          cwd: "/synthetic",
          environment: {
            CODEXHOST_THREAD_ID: "parent",
            CODEXHOST_RUNTIME_TOKEN: "scoped-test-token",
            PATH: "/untrusted",
            HOME: "/another-user",
          },
        });
        expect(created.ok).toBe(true);
        if (!created.ok) throw Error(created.error.message);
        expect(created.value.harnessId).toBe(id);
        expect(open.mock.calls[0]?.[0]).toMatchObject({
          environment: {
            CODEXHOST_THREAD_ID: "parent",
            CODEXHOST_RUNTIME_TOKEN: "scoped-test-token",
          },
        });
        expect(open.mock.calls[0]?.[0].environment).not.toHaveProperty("PATH");
        expect(open.mock.calls[0]?.[0].environment).not.toHaveProperty("HOME");
        const rejected = await client.open({
          kind: "resume",
          cwd: "/synthetic",
          nativeRef: {
            harnessId: harnessIdSchema.parse("another-harness"),
            nativeSessionId: "foreign",
            formatVersion: 1,
          },
        });
        expect(rejected).toMatchObject({ ok: false, error: { code: "protocolError" } });
        expect(open).toHaveBeenCalledTimes(1);
        const stream = created.value.outputs[Symbol.asyncIterator]();
        await client.close();
        await expect(stream.next()).resolves.toMatchObject({ done: true });
      } finally {
        await client.close();
        await wrong.close();
        await server.close();
      }
    },
  );
  it.skipIf(process.platform === "win32")(
    "refuses to replace a non-socket entry at the broker socket path",
    async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-harness-broker-"));
      roots.push(root);
      const descriptorPath = path.join(root, "broker-v1.json");
      const socketPath = path.join(root, "broker.sock");
      await writeFile(socketPath, "user-owned-content", "utf8");
      const native = new FakeHarnessAdapter(harnessIdSchema.parse("claude-code"));

      await expect(
        startHarnessBrokerServer({ descriptorPath, socketPath, adapter: native }),
      ).rejects.toThrow("must not replace a non-socket entry");
      await expect(readFile(socketPath, "utf8")).resolves.toBe("user-owned-content");
      await native.close();
    },
  );

  it("round-trips inspect, open, execute, streamed output, and close", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-harness-broker-"));
    roots.push(root);
    const descriptorPath = path.join(root, "broker-v1.json");
    const socketPath =
      process.platform === "win32"
        ? `\\\\.\\pipe\\codexhost-harness-broker-${process.pid}-${randomUUID()}`
        : path.join(root, "broker.sock");
    const account = {
      email: "broker@example.com",
      credits: { usedPercent: 20, periodType: "five_hour" as const },
    };
    const native = Object.assign(new FakeHarnessAdapter(harnessIdSchema.parse("claude-code")), {
      inspectAccount: vi.fn(async () => account),
      normalizeStoredModelRef: ((ref, catalog) =>
        ref.id === "legacy-model" ? catalog.models[1]?.ref : undefined) satisfies NonNullable<
        HarnessAdapter["normalizeStoredModelRef"]
      >,
    });
    const nativeOpen = vi.spyOn(native, "open");
    const server = await startHarnessBrokerServer({ descriptorPath, socketPath, adapter: native });
    const adapter = new BrokeredHarnessAdapter({ descriptorPath });

    await expect(adapter.inspect({ cwd: root })).resolves.toMatchObject({
      status: "ready",
    });
    await expect(
      adapter.normalizeStoredModelRef(
        harnessModelRefSchema.parse({ id: "legacy-model" }),
        native.catalog,
      ),
    ).resolves.toEqual(native.catalog.models[1]?.ref);
    await expect(
      adapter.normalizeStoredModelRef(
        harnessModelRefSchema.parse({ id: "unavailable" }),
        native.catalog,
      ),
    ).resolves.toBeUndefined();
    await expect(adapter.inspectAccount()).resolves.toEqual(account);
    expect(native.inspectAccount).toHaveBeenCalledWith();
    expect(nativeOpen).not.toHaveBeenCalled();
    const opened = await adapter.open({
      kind: "create",
      cwd: root,
      environment: { ANTHROPIC_API_KEY: "must-not-cross-the-broker" },
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) throw new Error(opened.error.message);
    const output = opened.value.outputs[Symbol.asyncIterator]();
    const accepted = await opened.value.execute({
      type: "turn.start",
      turnId: hostTurnIdSchema.parse("broker-turn-1"),
      input: [{ type: "text", text: "ping" }],
    });
    expect(accepted).toEqual({ ok: true, value: { turnId: "broker-turn-1" } });
    await expect(output.next()).resolves.toMatchObject({
      done: false,
      value: { kind: "event", event: { type: "turn.started", turnId: "broker-turn-1" } },
    });
    await expect(output.next()).resolves.toMatchObject({
      done: false,
      value: { kind: "event", event: { type: "item.started", turnId: "broker-turn-1" } },
    });

    expect(native.sessions).toHaveLength(1);
    expect(native.sessions[0]?.cwd).toBe(root);
    expect(nativeOpen).toHaveBeenCalledWith({ kind: "create", cwd: root });
    const sourceRef = opened.value.initialState.nativeRef;
    if (!sourceRef) throw new Error("Fixture Session has no native identity");
    const rollback = {
      kind: "rollbackLastTurn" as const,
      cwd: root,
      sourceRef: { ...sourceRef, nativeSessionId: "separate-id" },
      model: harnessModelRefSchema.parse({ id: "custom-model" }),
      thinkingOptionId: harnessThinkingOptionIdSchema.parse("high"),
      permissionModeId: harnessPermissionModeIdSchema.parse("default"),
    };
    nativeOpen.mockResolvedValueOnce({
      ok: false,
      error: {
        code: "unsupported",
        message: "Synthetic rollback",
        retryable: false,
      },
    });
    await expect(adapter.open(rollback)).resolves.toMatchObject({
      ok: false,
      error: { code: "unsupported" },
    });
    expect(nativeOpen).toHaveBeenLastCalledWith(rollback);
    await opened.value.close();
    await adapter.close();
    await server.close();
  });

  it.each(["claude-code", "cursor-cli", "codebuddy", "workbuddy"])(
    "round-trips %s Session discovery, fresh resolution, and native resume",
    async (harnessId) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-harness-broker-"));
      roots.push(root);
      const descriptorPath = path.join(root, "broker-v1.json");
      const socketPath =
        process.platform === "win32"
          ? `\\\\.\\pipe\\codexhost-harness-broker-${process.pid}-${randomUUID()}`
          : path.join(root, "broker.sock");
      const nativeBase = new FakeHarnessAdapter(harnessIdSchema.parse(harnessId));
      const seeded = await nativeBase.open({ kind: "create", cwd: root });
      if (!seeded.ok || !seeded.value.initialState.nativeRef) {
        throw new Error("fixture failed to seed a resumable native Session");
      }
      const nativeRef = seeded.value.initialState.nativeRef;
      const candidate = {
        nativeSessionId: nativeRef.nativeSessionId,
        title: "Remote Claude Session",
        updatedAt: 1_767_225_600_000,
        cwd: root,
        running: null,
      } as const;
      const candidates = [
        candidate,
        ...Array.from({ length: 204 }, (_, index) => ({
          ...candidate,
          nativeSessionId: `native-claude-session-${index}`,
          title: `Remote Claude Session ${index}`,
        })),
      ];
      const listCandidates = vi.fn(async () => ({ ok: true as const, value: candidates }));
      const resolveCandidate = vi.fn(async () => ({
        ok: true as const,
        value: { candidate, nativeRef },
      }));
      const native = Object.assign(nativeBase, {
        sessionImport: { listCandidates, resolveCandidate },
      });
      const nativeOpen = vi.spyOn(native, "open");
      const server = await startHarnessBrokerServer({
        descriptorPath,
        socketPath,
        adapter: native,
      });
      const adapter = new BrokeredHarnessAdapter({
        descriptorPath,
        harnessId,
        sessionImport: true,
      });
      const imports = adapter.sessionImport;
      if (!imports?.resolveCandidate) throw new Error("Session import capability missing");

      const listed = await imports.listCandidates();
      expect(listed.ok).toBe(true);
      if (listed.ok) {
        expect(listed.value).toHaveLength(205);
        expect(listed.value[0]).toEqual(candidate);
        expect(listed.value.at(-1)?.nativeSessionId).toBe("native-claude-session-203");
      }
      await expect(imports.resolveCandidate(nativeRef.nativeSessionId)).resolves.toEqual({
        ok: true,
        value: { candidate, nativeRef },
      });
      expect(listCandidates).toHaveBeenCalledOnce();
      expect(resolveCandidate).toHaveBeenCalledWith(nativeRef.nativeSessionId);

      const opened = await adapter.open({ kind: "resume", cwd: root, nativeRef });
      expect(opened.ok).toBe(true);
      expect(nativeOpen).toHaveBeenCalledWith({ kind: "resume", cwd: root, nativeRef });
      if (opened.ok) await opened.value.close();
      await adapter.close();
      await server.close();
    },
  );

  it.each(["unsupported", "foreign-harness", "foreign-session"])(
    "rejects %s import resolution without opening a native Session",
    async (reason) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-import-invalid-"));
      roots.push(root);
      const descriptorPath = path.join(root, "broker-v1.json");
      const socketPath =
        process.platform === "win32"
          ? `\\\\.\\pipe\\codexhost-import-${process.pid}-${randomUUID()}`
          : path.join(root, "broker.sock");
      const native = Object.assign(
        new FakeHarnessAdapter(harnessIdSchema.parse("claude-code")),
        reason === "unsupported"
          ? {}
          : {
              sessionImport: {
                listCandidates: async () => ({ ok: true as const, value: [] }),
                resolveCandidate: async () => ({
                  ok: true as const,
                  value: {
                    candidate: {
                      nativeSessionId: "requested",
                      cwd: root,
                      title: null,
                      updatedAt: 1,
                      running: null,
                    },
                    nativeRef: {
                      harnessId: harnessIdSchema.parse(
                        reason === "foreign-harness" ? "pi" : "claude-code",
                      ),
                      nativeSessionId: reason === "foreign-session" ? "other" : "requested",
                      formatVersion: 1 as const,
                    },
                  },
                }),
              },
            },
      );
      const opened = vi.spyOn(native, "open");
      const server = await startHarnessBrokerServer({
        descriptorPath,
        socketPath,
        adapter: native,
      });
      const adapter = new BrokeredHarnessAdapter({ descriptorPath, sessionImport: true });
      try {
        await expect(adapter.sessionImport?.resolveCandidate?.("requested")).resolves.toMatchObject(
          {
            ok: false,
            error: { code: reason === "unsupported" ? "unsupported" : "protocolError" },
          },
        );
        expect(opened).not.toHaveBeenCalled();
      } finally {
        await adapter.close();
        await server.close();
      }
    },
  );

  it("isolates accepted socket errors without stopping the broker", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-harness-broker-"));
    roots.push(root);
    const descriptorPath = path.join(root, "broker-v1.json");
    const socketPath =
      process.platform === "win32"
        ? `\\\\.\\pipe\\codexhost-harness-broker-${process.pid}-${randomUUID()}`
        : path.join(root, "broker.sock");
    const native = new FakeHarnessAdapter(harnessIdSchema.parse("claude-code"));
    const createServer = vi.spyOn(net, "createServer");
    const broker = await startHarnessBrokerServer({ descriptorPath, socketPath, adapter: native });
    const nativeServer = createServer.mock.results.at(-1)?.value as Server | undefined;
    if (!nativeServer) throw new Error("fixture did not observe the native broker server");
    let peer: Socket | undefined;
    let firstAdapter: BrokeredHarnessAdapter | undefined;
    let secondAdapter: BrokeredHarnessAdapter | undefined;

    try {
      const accepted = new Promise<Socket>((resolve) => nativeServer.once("connection", resolve));
      firstAdapter = new BrokeredHarnessAdapter({ descriptorPath });
      const opened = await firstAdapter.open({ kind: "create", cwd: root });
      peer = await accepted;
      expect(opened.ok).toBe(true);
      if (!opened.ok) throw new Error(opened.error.message);
      const nativeSession = native.sessions[0];
      const nativeRef = opened.value.initialState.nativeRef;
      if (!nativeSession || !nativeRef) throw new Error("fixture failed to open a native Session");
      const nativeClose = vi.spyOn(nativeSession, "close");
      const peerClosed = new Promise<void>((resolve) => peer?.once("close", resolve));

      expect(() =>
        peer?.emit(
          "error",
          Object.assign(new Error("synthetic connection reset"), { code: "ECONNRESET" }),
        ),
      ).not.toThrow();
      await peerClosed;
      await vi.waitFor(() => expect(nativeClose).toHaveBeenCalledOnce());

      secondAdapter = new BrokeredHarnessAdapter({ descriptorPath });
      await expect(secondAdapter.inspect({ cwd: root })).resolves.toMatchObject({
        status: "ready",
      });
      const resumed = await secondAdapter.open({ kind: "resume", cwd: root, nativeRef });
      expect(resumed.ok).toBe(true);
      if (resumed.ok) await resumed.value.close();
    } finally {
      await firstAdapter?.close();
      await secondAdapter?.close();
      peer?.destroy();
      await broker.close();
      createServer.mockRestore();
    }
  });

  it.each([
    ["token", (descriptor: Record<string, unknown>) => ({ ...descriptor, token: "0".repeat(64) })],
    ["protocol", (descriptor: Record<string, unknown>) => ({ ...descriptor, protocolVersion: 2 })],
    [
      "generation",
      (descriptor: Record<string, unknown>) => ({ ...descriptor, generation: randomUUID() }),
    ],
  ])("fails closed for a descriptor with the wrong %s", async (_field, mutate) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-harness-broker-"));
    roots.push(root);
    const descriptorPath = path.join(root, "broker-v1.json");
    const socketPath =
      process.platform === "win32"
        ? `\\\\.\\pipe\\codexhost-harness-broker-${process.pid}-${randomUUID()}`
        : path.join(root, "broker.sock");
    const native = new FakeHarnessAdapter(harnessIdSchema.parse("claude-code"));
    const server = await startHarnessBrokerServer({ descriptorPath, socketPath, adapter: native });
    const descriptor = JSON.parse(await readFile(descriptorPath, "utf8")) as Record<
      string,
      unknown
    >;
    await writeFile(descriptorPath, `${JSON.stringify(mutate(descriptor))}\n`, "utf8");
    const adapter = new BrokeredHarnessAdapter({ descriptorPath });

    const inspection = await adapter.inspect();
    expect(inspection).toMatchObject({
      status: "unavailable",
      error: { code: "unavailable", stage: "harnessBroker" },
    });
    if (inspection.status === "unavailable") {
      expect(inspection.error.message).not.toContain(String(descriptor.token));
      expect(inspection.error.message).not.toContain("0".repeat(64));
    }
    await adapter.close();
    await server.close();
  });

  it("fail-closes before processing a packed frame batch beyond the server queue cap", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-harness-broker-"));
    roots.push(root);
    const descriptorPath = path.join(root, "broker-v1.json");
    const socketPath =
      process.platform === "win32"
        ? `\\\\.\\pipe\\codexhost-harness-broker-${process.pid}-${randomUUID()}`
        : path.join(root, "broker.sock");
    const native = new FakeHarnessAdapter(harnessIdSchema.parse("claude-code"));
    const inspect = vi.spyOn(native, "inspect");
    const server = await startHarnessBrokerServer({ descriptorPath, socketPath, adapter: native });
    const socket = net.createConnection(socketPath);
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    const frames = [
      {
        version: 1,
        generation: server.descriptor.generation,
        sequence: 1,
        kind: "hello",
        token: server.descriptor.token,
      },
      ...Array.from({ length: HARNESS_BROKER_MAX_PENDING_REQUESTS + 1 }, (_, index) => ({
        version: 1,
        generation: server.descriptor.generation,
        sequence: index + 2,
        kind: "request",
        id: randomUUID(),
        method: "adapter.inspect",
        params: {},
      })),
    ];
    socket.write(`${frames.map((frame) => JSON.stringify(frame)).join("\n")}\n`);

    await closed;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(inspect).not.toHaveBeenCalled();
    await server.close();
  });

  it("rejects a second writer before opening the same native Session", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-harness-broker-"));
    roots.push(root);
    const descriptorPath = path.join(root, "broker-v1.json");
    const socketPath =
      process.platform === "win32"
        ? `\\\\.\\pipe\\codexhost-harness-broker-${process.pid}-${randomUUID()}`
        : path.join(root, "broker.sock");
    const native = new FakeHarnessAdapter(harnessIdSchema.parse("claude-code"));
    const otherCwd = path.join(root, "other-cwd");
    await mkdir(otherCwd);
    const nativeOpen = vi.spyOn(native, "open");
    const server = await startHarnessBrokerServer({ descriptorPath, socketPath, adapter: native });
    const firstAdapter = new BrokeredHarnessAdapter({ descriptorPath });
    const first = await firstAdapter.open({ kind: "create", cwd: root });
    if (!first.ok || !first.value.initialState.nativeRef) throw new Error("fixture failed to open");
    const secondAdapter = new BrokeredHarnessAdapter({ descriptorPath });

    await expect(
      secondAdapter.open({
        kind: "resume",
        cwd: otherCwd,
        nativeRef: first.value.initialState.nativeRef,
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "sessionBusy" } });
    expect(nativeOpen).toHaveBeenCalledTimes(1);

    await first.value.close();
    await firstAdapter.close();
    await secondAdapter.close();
    await server.close();
  });

  it("reserves a known native writer before awaiting the native open", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-harness-broker-"));
    roots.push(root);
    const otherCwd = path.join(root, "other-cwd");
    await mkdir(otherCwd);
    const descriptorPath = path.join(root, "broker-v1.json");
    const socketPath =
      process.platform === "win32"
        ? `\\\\.\\pipe\\codexhost-harness-broker-${process.pid}-${randomUUID()}`
        : path.join(root, "broker.sock");
    const native = new FakeHarnessAdapter(harnessIdSchema.parse("claude-code"));
    const seeded = await native.open({ kind: "create", cwd: root });
    const nativeRef = seeded.ok ? seeded.value.initialState.nativeRef : undefined;
    if (!nativeRef) throw new Error("fixture failed to seed a Native Session");
    const originalOpen = native.open.bind(native);
    const openStarted = deferred();
    const releaseOpen = deferred();
    const nativeOpen = vi.spyOn(native, "open").mockImplementation(async (input) => {
      if (input.kind === "resume") {
        openStarted.resolve();
        await releaseOpen.promise;
      }
      return originalOpen(input);
    });
    const server = await startHarnessBrokerServer({ descriptorPath, socketPath, adapter: native });
    const firstAdapter = new BrokeredHarnessAdapter({ descriptorPath });
    const secondAdapter = new BrokeredHarnessAdapter({ descriptorPath });

    const firstOpen = firstAdapter.open({ kind: "resume", cwd: root, nativeRef });
    await openStarted.promise;
    const secondOpen = secondAdapter.open({ kind: "resume", cwd: otherCwd, nativeRef });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(nativeOpen).toHaveBeenCalledTimes(1);
    releaseOpen.resolve();

    const first = await firstOpen;
    if (!first.ok) throw new Error(first.error.message);
    await expect(secondOpen).resolves.toMatchObject({
      ok: false,
      error: { code: "sessionBusy" },
    });
    expect(nativeOpen).toHaveBeenCalledTimes(1);

    await first.value.close();
    await firstAdapter.close();
    await secondAdapter.close();
    await server.close();
  });

  it("fail-closes delayed create writes until the bootstrap turn claims native identity", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-harness-broker-"));
    roots.push(root);
    const otherCwd = path.join(root, "other-cwd");
    await mkdir(otherCwd);
    const descriptorPath = path.join(root, "broker-v1.json");
    const socketPath =
      process.platform === "win32"
        ? `\\\\.\\pipe\\codexhost-harness-broker-${process.pid}-${randomUUID()}`
        : path.join(root, "broker.sock");
    const harnessId = harnessIdSchema.parse("claude-code");
    const fixture = new FakeHarnessAdapter(harnessId);
    const model = fixture.catalog.defaultModel ?? fixture.catalog.models[0]?.ref;
    if (!model) throw new Error("fixture Model is unavailable");
    const nativeRef = {
      harnessId,
      nativeSessionId: "delayed-create-native-session",
      formatVersion: 1 as const,
    };
    const channel = new HarnessOutputChannel<HarnessOutput>();
    const baseline = new FakeHarnessSession(
      harnessId,
      fixture.catalog,
      model,
      nativeRef,
      { turns: [] },
      true,
      root,
    );
    const execute = vi.fn(async (command: HostCommand) => {
      if (command.type === "turn.start") {
        channel.emit({
          kind: "event",
          event: {
            type: "session.state.changed",
            state: { nativeRef, effectiveModel: model },
          },
        });
        channel.emit({ kind: "event", event: { type: "turn.started", turnId: command.turnId } });
        return { ok: true, value: { turnId: command.turnId } };
      }
      if (command.type === "turn.cancel") {
        return { ok: true, value: { cancellationRequested: true } };
      }
      if (command.type === "interaction.respond") {
        return { ok: true, value: { accepted: true } };
      }
      return { ok: true, value: { completed: true } };
    });
    const nativeSession: HarnessSession = {
      harnessId,
      capabilities: baseline.capabilities,
      initialState: {},
      initialUsage: null,
      outputs: channel.outputs,
      execute: execute as HarnessSession["execute"],
      readSnapshot: async () => ({ ok: true, value: { turns: [], state: { nativeRef } } }),
      close: async () => channel.end(),
    };
    const openStarted = deferred();
    const releaseOpen = deferred();
    const open = vi.fn(async () => {
      openStarted.resolve();
      await releaseOpen.promise;
      return { ok: true as const, value: nativeSession };
    });
    const native: HarnessAdapter = {
      harnessId,
      inspect: (input) => fixture.inspect(input),
      open,
      close: () => nativeSession.close(),
    };
    const server = await startHarnessBrokerServer({ descriptorPath, socketPath, adapter: native });
    const firstAdapter = new BrokeredHarnessAdapter({ descriptorPath });
    const firstOpen = firstAdapter.open({ kind: "create", cwd: root });
    await openStarted.promise;
    const secondAdapter = new BrokeredHarnessAdapter({ descriptorPath });
    const resumeWhileNativeOpenIsPending = secondAdapter.open({
      kind: "resume",
      cwd: otherCwd,
      nativeRef,
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(open).toHaveBeenCalledTimes(1);
    releaseOpen.resolve();
    const first = await firstOpen;
    if (!first.ok) throw new Error(first.error.message);
    expect(first.value.initialState.nativeRef).toBeUndefined();
    const output = first.value.outputs[Symbol.asyncIterator]();
    await expect(first.value.execute({ type: "model.select", model })).resolves.toMatchObject({
      ok: false,
      error: { code: "sessionBusy", stage: "harnessBroker.identity" },
    });
    expect(execute).not.toHaveBeenCalled();

    await expect(resumeWhileNativeOpenIsPending).resolves.toMatchObject({
      ok: false,
      error: { code: "sessionBusy" },
    });
    await expect(secondAdapter.open({ kind: "create", cwd: otherCwd })).resolves.toMatchObject({
      ok: false,
      error: { code: "sessionBusy" },
    });
    expect(open).toHaveBeenCalledTimes(1);

    await expect(
      first.value.execute({
        type: "turn.start",
        turnId: hostTurnIdSchema.parse("bootstrap-identity-turn"),
        input: [{ type: "text", text: "claim identity" }],
      }),
    ).resolves.toEqual({ ok: true, value: { turnId: "bootstrap-identity-turn" } });
    await expect(output.next()).resolves.toMatchObject({
      value: {
        kind: "event",
        event: { type: "session.state.changed", state: { nativeRef } },
      },
    });
    await expect(
      secondAdapter.open({ kind: "resume", cwd: otherCwd, nativeRef }),
    ).resolves.toMatchObject({ ok: false, error: { code: "sessionBusy" } });
    expect(open).toHaveBeenCalledTimes(1);
    await expect(first.value.execute({ type: "model.select", model })).resolves.toEqual({
      ok: true,
      value: { completed: true },
    });

    await first.value.close();
    await firstAdapter.close();
    await secondAdapter.close();
    await server.close();
  });

  it("drops delayed output from the retired generation without closing its replacement", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-harness-broker-"));
    roots.push(root);
    const descriptorPath = path.join(root, "broker-v1.json");
    const socketPath =
      process.platform === "win32"
        ? `\\\\.\\pipe\\codexhost-harness-broker-${process.pid}-${randomUUID()}`
        : path.join(root, "broker.sock");
    const harnessId = harnessIdSchema.parse("claude-code");
    const fixture = new FakeHarnessAdapter(harnessId);
    const nativeRef = {
      harnessId,
      nativeSessionId: "generation-race-native-session",
      formatVersion: 1 as const,
    };
    const staleGate = deferred();
    const sessions: FakeHarnessSession[] = [];
    const open = vi.fn(async () => {
      const session = new FakeHarnessSession(
        harnessId,
        fixture.catalog,
        undefined,
        nativeRef,
        { turns: [] },
        true,
        root,
      );
      if (sessions.length === 0) {
        const originalOutputs = session.outputs;
        const delayedOutputs: AsyncIterable<HarnessOutput> = {
          async *[Symbol.asyncIterator]() {
            for await (const output of originalOutputs) yield output;
            await staleGate.promise;
            yield {
              kind: "event",
              event: {
                type: "session.faulted",
                error: {
                  code: "nativeFailure",
                  message: "stale output from retired native child",
                  retryable: true,
                },
              },
            };
          },
        };
        Object.defineProperty(session, "outputs", { value: delayedOutputs, configurable: true });
      }
      sessions.push(session);
      return { ok: true as const, value: session };
    });
    const native: HarnessAdapter = {
      harnessId,
      inspect: (input) => fixture.inspect(input),
      open,
      close: async () =>
        Promise.all(sessions.map((session) => session.close())).then(() => undefined),
    };
    const server = await startHarnessBrokerServer({ descriptorPath, socketPath, adapter: native });
    const adapter = new BrokeredHarnessAdapter({ descriptorPath });
    const opened = await adapter.open({ kind: "create", cwd: root });
    if (!opened.ok) throw new Error(opened.error.message);
    const output = opened.value.outputs[Symbol.asyncIterator]();
    const firstNativeSession = sessions[0];
    if (!firstNativeSession) throw new Error("first native Session is unavailable");
    firstNativeSession.fault({
      code: "authenticationRequired",
      message: "native login changed",
      retryable: true,
    });
    await expect(output.next()).resolves.toMatchObject({
      value: { kind: "event", event: { type: "session.faulted" } },
    });

    const secondTurn = opened.value.execute({
      type: "turn.start",
      turnId: hostTurnIdSchema.parse("generation-race-second-turn"),
      input: [{ type: "text", text: "explicit reopen" }],
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(open).toHaveBeenCalledTimes(1);
    staleGate.resolve();
    await expect(secondTurn).resolves.toMatchObject({ ok: true });
    expect(open).toHaveBeenCalledTimes(2);
    const replacement = sessions[1];
    if (!replacement) throw new Error("replacement native Session is unavailable");
    replacement.succeedTurn();

    await expect(
      opened.value.execute({
        type: "turn.start",
        turnId: hostTurnIdSchema.parse("generation-race-third-turn"),
        input: [{ type: "text", text: "replacement remains active" }],
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(open).toHaveBeenCalledTimes(2);

    await opened.value.close();
    await adapter.close();
    await server.close();
  });

  it.each([
    { derived: false, updated: false },
    { derived: false, updated: true },
    { derived: true, updated: false },
    { derived: true, updated: true },
    { derived: false, updated: true, nativeContext: "missing" },
    { derived: true, updated: true, nativeContext: "read-only" },
    { derived: false, updated: true, nativeContext: "missing-selectable" },
    { derived: true, updated: true, nativeContext: "reduced" },
    { derived: false, updated: true, nativeContext: "rejected" },
    { derived: false, updated: false, nativeContext: "refreshed" },
    { derived: true, updated: false, nativeContext: "withdrawn-on-thinking" },
    { derived: true, updated: false, nativeContext: "thinking-withdrawn" },
    { derived: true, updated: false, nativeContext: "thinking-withdrawn-on-model" },
    { derived: true, updated: false, nativeContext: "thinking-withdrawn-on-resume" },
    {
      derived: true,
      updated: false,
      nativeContext: "thinking-withdrawn-on-resume",
      thinkingRemainsSelectable: true,
    },
    { derived: false, updated: false, nativeContext: "snapshot-unavailable" },
    {
      derived: false,
      updated: false,
      nativeContext: "snapshot-unavailable",
      snapshotRejects: true,
    },
  ])(
    "restores native context after a fault derived=$derived updated=$updated nativeContext=$nativeContext thinkingRemainsSelectable=$thinkingRemainsSelectable",
    async ({
      derived,
      updated,
      nativeContext = "selectable",
      snapshotRejects = false,
      thinkingRemainsSelectable = false,
    }) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "cx-broker-context-"));
      roots.push(root);
      const descriptorPath = path.join(root, "broker.json");
      const socketPath =
        process.platform === "win32"
          ? "\\\\.\\pipe\\cx-context-" + randomUUID()
          : path.join(root, "broker.sock");
      const harnessId = harnessIdSchema.parse("workbuddy");
      const fixture = new FakeHarnessAdapter(harnessId);
      const model = fixture.catalog.defaultModel!;
      const nativeRef = {
        harnessId,
        nativeSessionId: "context-session",
        formatVersion: 1 as const,
        ...(derived ? { locator: { codebuddyDerived: 1 } } : {}),
      };
      const sessions: Array<{
        state: HarnessSession["initialState"];
        channel: HarnessOutputChannel<HarnessOutput>;
      }> = [];
      const inspection = await fixture.inspect();
      if (inspection.status !== "ready") {
        throw new Error("Fixture is unavailable");
      }
      const native: HarnessAdapter = {
        harnessId,
        inspect: (input) => fixture.inspect(input),
        open: async () => {
          const channel = new HarnessOutputChannel<HarnessOutput>();
          const reopening = sessions.length > 0;
          const selectContextWindow =
            !reopening ||
            [
              "selectable",
              "missing-selectable",
              "reduced",
              "rejected",
              "refreshed",
              "withdrawn-on-thinking",
              "thinking-withdrawn",
              "thinking-withdrawn-on-model",
              "thinking-withdrawn-on-resume",
              "snapshot-unavailable",
            ].includes(nativeContext);
          let contextOptions = [300000, 600000, 1000000];
          if (reopening) {
            if (["read-only", "reduced"].includes(nativeContext)) {
              contextOptions = [300000];
            } else if (nativeContext === "refreshed") {
              contextOptions = [300000, 600000];
            }
          }
          const state: HarnessSession["initialState"] = {
            nativeRef,
            effectiveModel: reopening ? fixture.catalog.models[1]!.ref : model,
            ...(nativeContext === "withdrawn-on-thinking" ||
            (nativeContext.startsWith("thinking-withdrawn") && !reopening) ||
            nativeContext === "thinking-withdrawn-on-model"
              ? { effectiveThinkingOptionId: harnessThinkingOptionIdSchema.parse("high") }
              : {}),
            ...(nativeContext.startsWith("thinking-withdrawn")
              ? {
                  availableThinkingOptions:
                    reopening &&
                    !thinkingRemainsSelectable &&
                    ["thinking-withdrawn", "thinking-withdrawn-on-resume"].includes(nativeContext)
                      ? []
                      : [{ id: harnessThinkingOptionIdSchema.parse("high"), label: "High" }],
                }
              : {}),
            ...(reopening && ["missing", "missing-selectable"].includes(nativeContext)
              ? {}
              : {
                  contextWindow: {
                    currentValue: reopening ? 300000 : 600000,
                    options: contextOptions.map((value) => ({ value, label: String(value) })),
                  },
                }),
          };
          sessions.push({ state, channel });
          const execute = async (command: HostCommand) => {
            if (
              command.type === "thinking.select" &&
              nativeContext.startsWith("thinking-withdrawn")
            ) {
              return {
                ok: false as const,
                error: {
                  code: "invalidRequest" as const,
                  message: "Thinking option withdrawn",
                  retryable: false,
                },
              };
            }
            if (command.type === "model.select") {
              if (
                command.contextWindowTokens !== undefined &&
                (!selectContextWindow ||
                  (reopening && nativeContext === "rejected") ||
                  state.effectiveModel?.id !== command.model.id ||
                  !state.contextWindow?.options.some(
                    (option) => option.value === command.contextWindowTokens,
                  ))
              ) {
                return {
                  ok: false as const,
                  error: {
                    code: "invalidRequest" as const,
                    message: "Context belongs to the selected Model",
                    retryable: false,
                  },
                };
              }
              state.effectiveModel = command.model;
              if (reopening && nativeContext === "thinking-withdrawn-on-model") {
                delete state.effectiveThinkingOptionId;
                state.availableThinkingOptions = [];
              }
              if (state.contextWindow) {
                state.contextWindow.currentValue = command.contextWindowTokens ?? 300000;
              }
              channel.emit({ kind: "event", event: { type: "session.state.changed", state } });
            }
            if (
              command.type === "thinking.select" &&
              reopening &&
              nativeContext === "withdrawn-on-thinking"
            ) {
              delete state.contextWindow;
              channel.emit({ kind: "event", event: { type: "session.state.changed", state } });
            }
            return {
              ok: true as const,
              value:
                command.type === "turn.start" ? { turnId: command.turnId } : { completed: true },
            };
          };
          return {
            ok: true as const,
            value: {
              harnessId,
              capabilities: {
                ...inspection.capabilities,
                configuration: {
                  ...inspection.capabilities.configuration,
                  ...(selectContextWindow ? { selectContextWindow: true as const } : {}),
                },
              },
              initialState: structuredClone(state),
              initialUsage: null,
              outputs: channel.outputs,
              execute: execute as HarnessSession["execute"],
              readSnapshot: async () => {
                if (reopening && nativeContext === "snapshot-unavailable") {
                  if (snapshotRejects) {
                    throw new Error("Native configuration read failed");
                  }
                  return {
                    ok: false as const,
                    error: {
                      code: "unavailable" as const,
                      message: "Native configuration is unavailable",
                      retryable: true,
                    },
                  };
                }
                return { ok: true as const, value: { turns: [], state } };
              },
              close: async () => channel.end(),
            },
          };
        },
        close: async () => {},
      };
      const server = await startHarnessBrokerServer({
        descriptorPath,
        socketPath,
        adapter: native,
      });
      const adapter = new BrokeredHarnessAdapter({ harnessId, descriptorPath });
      try {
        const opened = await adapter.open({ kind: "resume", cwd: root, nativeRef });
        if (!opened.ok) {
          throw new Error(opened.error.message);
        }
        const outputs = opened.value.outputs[Symbol.asyncIterator]();
        if (
          nativeContext.startsWith("thinking-withdrawn") &&
          nativeContext !== "thinking-withdrawn-on-resume"
        ) {
          const state = sessions[0]!.state;
          delete state.effectiveThinkingOptionId;
          state.availableThinkingOptions = [];
          sessions[0]!.channel.emit({
            kind: "event",
            event: { type: "session.state.changed", state },
          });
          await outputs.next();
        }
        if (updated) {
          await expect(
            opened.value.execute({
              type: "model.select",
              model,
              contextWindowTokens: 1000000,
            }),
          ).resolves.toMatchObject({ ok: true });
          await outputs.next();
        }
        sessions[0]!.channel.emit({
          kind: "event",
          event: {
            type: "session.faulted",
            error: { code: "unavailable", message: "Native connection lost", retryable: true },
          },
        });
        await outputs.next();
        const started = await opened.value.execute({
          type: "turn.start",
          turnId: hostTurnIdSchema.parse("context-reopened-turn"),
          input: [{ type: "text", text: "resume" }],
        });
        if (nativeContext === "rejected" || thinkingRemainsSelectable) {
          expect(started).toMatchObject({ ok: false, error: { code: "invalidRequest" } });
          return;
        }
        if (nativeContext === "snapshot-unavailable") {
          expect(started).toMatchObject({ ok: false, error: { code: "unavailable" } });
          return;
        }
        expect(started).toMatchObject({ ok: true });
        expect(sessions[1]?.state.effectiveModel).toEqual(model);
        const expectedContextWindow = [
          "selectable",
          "refreshed",
          "thinking-withdrawn",
          "thinking-withdrawn-on-model",
          "thinking-withdrawn-on-resume",
        ].includes(nativeContext)
          ? updated
            ? 1000000
            : 600000
          : ["missing", "missing-selectable", "withdrawn-on-thinking"].includes(nativeContext)
            ? undefined
            : 300000;
        expect(sessions[1]?.state.contextWindow?.currentValue).toBe(expectedContextWindow);
        expect(opened.value.initialState.contextWindow).toEqual(sessions[1]?.state.contextWindow);
        if (nativeContext.startsWith("thinking-withdrawn")) {
          expect(opened.value.initialState.effectiveThinkingOptionId).toBeUndefined();
          expect(opened.value.initialState.availableThinkingOptions).toEqual([]);
        }
        expect(await opened.value.readSnapshot()).toMatchObject({
          ok: true,
          value: { state: sessions[1]?.state },
        });
      } finally {
        await adapter.close();
        await server.close();
      }
    },
  );

  it("reopens once after a terminal authentication failure and restores selection", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-harness-broker-"));
    roots.push(root);
    const descriptorPath = path.join(root, "broker-v1.json");
    const socketPath =
      process.platform === "win32"
        ? `\\\\.\\pipe\\codexhost-harness-broker-${process.pid}-${randomUUID()}`
        : path.join(root, "broker.sock");
    const harnessId = harnessIdSchema.parse("claude-code");
    const permissionModes = harnessPermissionModeCatalogSchema.parse({
      modes: [
        { id: "ask", label: "Ask", description: "Ask before native actions" },
        { id: "bypass", label: "Bypass", description: "Use native bypass mode" },
      ],
      defaultModeId: "ask",
    });
    const fixture = new FakeHarnessAdapter(harnessId, undefined, true, true, null, permissionModes);
    const nativeRef = {
      harnessId,
      nativeSessionId: "native-session-preserved",
      formatVersion: 1 as const,
    };
    const sessions: FakeHarnessSession[] = [];
    const open = vi.fn(async () => {
      const session = new FakeHarnessSession(
        harnessId,
        fixture.catalog,
        undefined,
        nativeRef,
        { turns: [] },
        true,
        root,
        true,
        undefined,
        null,
        permissionModes,
        permissionModes.defaultModeId,
      );
      sessions.push(session);
      return { ok: true as const, value: session };
    });
    const native: HarnessAdapter = {
      harnessId,
      inspect: (input) => fixture.inspect(input),
      open,
      close: async () =>
        Promise.all(sessions.map((session) => session.close())).then(() => undefined),
    };
    const server = await startHarnessBrokerServer({ descriptorPath, socketPath, adapter: native });
    const adapter = new BrokeredHarnessAdapter({ descriptorPath });
    const opened = await adapter.open({ kind: "create", cwd: root });
    if (!opened.ok) throw new Error(opened.error.message);
    const outputs = opened.value.outputs[Symbol.asyncIterator]();
    const selectedModel = fixture.catalog.models[1];
    const selectedThinking = fixture.catalog.thinkingOptions[1];
    const selectedPermission = permissionModes.modes[1];
    const firstNativeSession = sessions[0];
    if (!selectedModel || !selectedThinking || !selectedPermission || !firstNativeSession) {
      throw new Error("fixture selection is unavailable");
    }
    await opened.value.execute({ type: "model.select", model: selectedModel.ref });
    await opened.value.execute({
      type: "thinking.select",
      thinkingOptionId: selectedThinking.id,
    });
    await opened.value.execute({
      type: "permissionMode.select",
      permissionModeId: selectedPermission.id,
    });
    const failedTurnId = hostTurnIdSchema.parse("broker-auth-failed-turn");
    await opened.value.execute({
      type: "turn.start",
      turnId: failedTurnId,
      input: [{ type: "text", text: "first turn sees expired OAuth" }],
    });
    firstNativeSession.failTurn({
      code: "authenticationRequired",
      message: "OAuth session expired and could not be refreshed",
      retryable: true,
    });
    let observedAuthenticationTerminal = false;
    for (let index = 0; index < 10 && !observedAuthenticationTerminal; index += 1) {
      const next = await outputs.next();
      observedAuthenticationTerminal =
        !next.done &&
        next.value.kind === "event" &&
        next.value.event.type === "turn.completed" &&
        next.value.event.turnId === failedTurnId &&
        next.value.event.outcome.status === "failed" &&
        next.value.event.outcome.error.code === "authenticationRequired";
    }
    expect(observedAuthenticationTerminal).toBe(true);

    await expect(
      opened.value.execute({
        type: "turn.start",
        turnId: hostTurnIdSchema.parse("broker-reopen-turn"),
        input: [{ type: "text", text: "resume after login" }],
      }),
    ).resolves.toEqual({ ok: true, value: { turnId: "broker-reopen-turn" } });
    expect(open).toHaveBeenCalledTimes(2);
    expect(sessions[1]?.state.nativeRef).toEqual(nativeRef);
    expect(sessions[1]?.state.effectiveModel).toEqual(selectedModel.ref);
    expect(sessions[1]?.state.effectiveThinkingOptionId).toBe(selectedThinking.id);
    expect(sessions[1]?.state.effectivePermissionModeId).toBe(selectedPermission.id);
    expect(opened.value.initialState.nativeRef).toEqual(nativeRef);

    await opened.value.close();
    await adapter.close();
    await server.close();
  });

  it("reads live capabilities and forwards steer without treating a lost reply as rejection", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-harness-broker-"));
    roots.push(root);
    const descriptorPath = path.join(root, "broker-v1.json");
    const socketPath =
      process.platform === "win32"
        ? `\\\\.\\pipe\\codexhost-harness-broker-${process.pid}-${randomUUID()}`
        : path.join(root, "broker.sock");
    const native = new FakeHarnessAdapter(harnessIdSchema.parse("claude-code"));
    native.supportsSteer = true;
    const server = await startHarnessBrokerServer({ descriptorPath, socketPath, adapter: native });
    const adapter = new BrokeredHarnessAdapter({ descriptorPath });
    try {
      const opened = await adapter.open({ kind: "create", cwd: root });
      expect(opened.ok).toBe(true);
      if (!opened.ok) throw new Error(opened.error.message);
      expect(opened.value.capabilities.steer).toBe(true);
      const session = native.sessions[0];
      if (!session) throw new Error("Native Session was not opened");
      session.capabilities.steer = false;
      await expect(opened.value.readCapabilities?.()).resolves.toMatchObject({ steer: false });
      session.capabilities.steer = true;
      await expect(opened.value.readCapabilities?.()).resolves.toMatchObject({ steer: true });
      const turnId = hostTurnIdSchema.parse("broker-steer-turn");
      await expect(
        opened.value.execute({
          type: "turn.start",
          turnId,
          input: [{ type: "text", text: "ping" }],
        }),
      ).resolves.toEqual({ ok: true, value: { turnId } });
      await expect(
        opened.value.execute({
          type: "turn.steer",
          turnId,
          input: [{ type: "text", text: "now" }],
        }),
      ).resolves.toEqual({ ok: true, value: { accepted: true } });
      expect(native.sessions[0]?.steers).toEqual([
        {
          type: "turn.steer",
          turnId,
          input: [{ type: "text", text: "now" }],
        },
      ]);
      const execute = session.execute.bind(session);
      vi.spyOn(session, "execute").mockImplementationOnce(async (command: HostCommand) => {
        if (command.type !== "turn.steer") throw new Error("expected steer");
        await execute(command);
        throw new Error("lost native receipt");
      });
      await expect(
        opened.value.execute({
          type: "turn.steer",
          turnId,
          input: [{ type: "text", text: "receipt lost" }],
        }),
      ).rejects.toThrow("lost native receipt");
      expect(session.steers).toHaveLength(2);
      await opened.value.close();
      await expect(opened.value.readCapabilities?.()).rejects.toThrow();
    } finally {
      await adapter.close();
      await server.close();
    }
  });

  it("forwards adapter.readSnapshot when supported and returns unsupported when absent", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-harness-broker-"));
    roots.push(root);
    const descriptorPath = path.join(root, "broker-v1.json");
    const socketPath =
      process.platform === "win32"
        ? `\\\\.\\pipe\\codexhost-harness-broker-${process.pid}-${randomUUID()}`
        : path.join(root, "broker.sock");
    const harnessId = harnessIdSchema.parse("claude-code");
    const native = new FakeHarnessAdapter(harnessId);
    const open = vi.spyOn(native, "open");
    const nativeRef = {
      harnessId,
      nativeSessionId: "cold-session-1",
      formatVersion: 1 as const,
    };
    const createServer = vi.spyOn(net, "createServer");
    const server = await startHarnessBrokerServer({ descriptorPath, socketPath, adapter: native });
    const nativeServer = createServer.mock.results.at(-1)?.value as Server;
    createServer.mockRestore();
    let peer: Socket | undefined;
    nativeServer.on("connection", (socket: Socket) => {
      peer = socket;
    });
    const adapter = new BrokeredHarnessAdapter({ descriptorPath });
    try {
      await expect(adapter.readSnapshot({ nativeRef, cwd: root })).resolves.toMatchObject({
        ok: false,
        error: { code: "unsupported" },
      });
      const snapshot = { turns: [] };
      const readSnapshot = vi.fn(async () => ({ ok: true as const, value: snapshot }));
      native.readSnapshot = readSnapshot;
      await expect(
        adapter.readSnapshot({
          nativeRef,
          cwd: root,
          environment: { CODEXHOST_THREAD_ID: "cold-thread" },
        }),
      ).resolves.toEqual({
        ok: true,
        value: snapshot,
      });
      expect(readSnapshot).toHaveBeenCalledWith({
        nativeRef,
        cwd: root,
        environment: { CODEXHOST_THREAD_ID: "cold-thread" },
      });
      readSnapshot.mockImplementationOnce(async () => {
        peer?.destroy();
        return { ok: true as const, value: snapshot };
      });
      await expect(adapter.readSnapshot({ nativeRef, cwd: root })).resolves.toEqual({
        ok: true,
        value: snapshot,
      });
      expect(open).not.toHaveBeenCalled();
    } finally {
      await adapter.close();
      await server.close();
    }
  });
});
