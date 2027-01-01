import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { expect, it, vi } from "vitest";
import {
  HarnessOutputChannel,
  type HarnessAdapter,
  type HarnessOutput,
  type HarnessSession,
  type HarnessSessionCapabilities,
} from "@codexhost/harness-adapter";
import { FakeHarnessAdapter, FakeHarnessSession } from "@codexhost/harness-adapter/testing";
import { harnessIdSchema, hostTurnIdSchema } from "@codexhost/shared-contracts";
import { BrokeredHarnessAdapter, startHarnessBrokerServer } from "../src/index.js";
import * as framing from "../src/framing.js";

it("keeps steering conservative on brokers that do not advertise capability reads", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cx-caps-"));
  const descriptorPath = path.join(root, "broker.json");
  const socketPath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\cx-caps-${randomUUID()}`
      : path.join(root, "b.sock");
  const native = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
  native.supportsSteer = true;
  const write = framing.writeBrokerFrame;
  // Older open responses have capabilities but no declaration of the new read method.
  const frames = vi
    .spyOn(framing, "writeBrokerFrame")
    .mockImplementation((socket, value) =>
      write(
        socket,
        JSON.parse(
          JSON.stringify(value, (key, field) => (key === "readCapabilities" ? undefined : field)),
        ),
      ),
    );
  const server = await startHarnessBrokerServer({ descriptorPath, socketPath, adapter: native });
  const broker = new BrokeredHarnessAdapter({ harnessId: "pi", descriptorPath });
  try {
    const opened = await broker.open({ kind: "create", cwd: root });
    if (!opened.ok) throw new Error(opened.error.message);
    expect(opened.value.capabilities.steer).toBe(true);
    await expect(opened.value.readCapabilities?.()).resolves.toMatchObject({ steer: false });
    expect(frames).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ method: "session.readCapabilities" }),
    );
    await expect(opened.value.readSnapshot()).resolves.toMatchObject({ ok: true });
    await opened.value.close();
  } finally {
    await broker.close();
    await server.close();
    frames.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

it.each([false, true])(
  "bridges session.stopBackgroundWork only when native Session and broker support it (brokerAdvertises=%s)",
  async (brokerAdvertises) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cx-stop-bg-"));
    const descriptorPath = path.join(root, "broker.json");
    const socketPath =
      process.platform === "win32"
        ? `\\\\.\\pipe\\cx-stop-bg-${randomUUID()}`
        : path.join(root, "b.sock");
    const stopBackgroundWork = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, value: undefined })
      .mockResolvedValueOnce({
        ok: false,
        error: { code: "nativeFailure", message: "kill failed", retryable: true },
      });
    let firstSessionId: string | undefined;
    const createNative = () => {
      const adapter = new FakeHarnessAdapter(harnessIdSchema.parse("claude-code"));
      const originalOpen = adapter.open.bind(adapter);
      vi.spyOn(adapter, "open").mockImplementation(async (input) => {
        if (input.kind === "resume") {
          const resumed = new FakeHarnessSession(
            adapter.harnessId,
            adapter.catalog,
            undefined,
            input.nativeRef,
            { turns: [] },
            true,
            root,
          );
          if (input.nativeRef.nativeSessionId === firstSessionId) {
            Object.assign(resumed, { stopBackgroundWork });
          }
          adapter.sessions.push(resumed);
          return { ok: true, value: resumed };
        }
        const opened = await originalOpen(input);
        if (!opened.ok) return opened;
        const sessionId = opened.value.initialState.nativeRef?.nativeSessionId;
        if (firstSessionId === undefined && input.kind === "create") firstSessionId = sessionId;
        if (sessionId && sessionId === firstSessionId) {
          Object.assign(opened.value, { stopBackgroundWork });
        }
        return opened;
      });
      return adapter;
    };
    let advertiseStop = brokerAdvertises;
    const write = framing.writeBrokerFrame;
    const frames = vi
      .spyOn(framing, "writeBrokerFrame")
      .mockImplementation((socket, value) =>
        write(
          socket,
          advertiseStop
            ? value
            : JSON.parse(
                JSON.stringify(value, (key, field) =>
                  key === "stopBackgroundWork" ? undefined : field,
                ),
              ),
        ),
      );
    let server = await startHarnessBrokerServer({
      descriptorPath,
      socketPath,
      adapter: createNative(),
    });
    const broker = new BrokeredHarnessAdapter({ harnessId: "claude-code", descriptorPath });
    try {
      const first = await broker.open({ kind: "create", cwd: root });
      if (!first.ok) throw new Error(first.error.message);
      const second = await broker.open({ kind: "create", cwd: root });
      if (!second.ok) throw new Error(second.error.message);

      if (brokerAdvertises) {
        expect(first.value.stopBackgroundWork).toBeTypeOf("function");
        await expect(first.value.stopBackgroundWork?.()).resolves.toEqual({
          ok: true,
          value: undefined,
        });
        await expect(first.value.stopBackgroundWork?.()).resolves.toMatchObject({
          ok: false,
          error: { code: "nativeFailure", message: "kill failed", retryable: true },
        });
        expect(stopBackgroundWork).toHaveBeenCalledTimes(2);
        await first.value.close();
        await expect(first.value.stopBackgroundWork?.()).resolves.toMatchObject({
          ok: false,
          error: { code: "unavailable", retryable: false },
        });
        expect(stopBackgroundWork).toHaveBeenCalledTimes(2);
        expect(second.value.stopBackgroundWork).toBeUndefined();
      } else {
        expect(first.value.stopBackgroundWork).toBeUndefined();
        expect(second.value.stopBackgroundWork).toBeUndefined();
        expect(frames).not.toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ method: "session.stopBackgroundWork" }),
        );
        // Rolling upgrade: recovering onto a newer broker installs stopBackgroundWork.
        await server.close();
        advertiseStop = true;
        server = await startHarnessBrokerServer({
          descriptorPath,
          socketPath,
          adapter: createNative(),
        });
        await expect(first.value.readSnapshot()).resolves.toMatchObject({ ok: true });
        expect(first.value.stopBackgroundWork).toBeTypeOf("function");
        await expect(first.value.stopBackgroundWork?.()).resolves.toEqual({
          ok: true,
          value: undefined,
        });
        expect(stopBackgroundWork).toHaveBeenCalledTimes(1);
        // Downgrade recovery removes the optional method again.
        await server.close();
        advertiseStop = false;
        server = await startHarnessBrokerServer({
          descriptorPath,
          socketPath,
          adapter: createNative(),
        });
        await expect(first.value.readSnapshot()).resolves.toMatchObject({ ok: true });
        expect(first.value.stopBackgroundWork).toBeUndefined();
        expect("stopBackgroundWork" in first.value).toBe(false);
        await first.value.close();
      }
      await second.value.close();
    } finally {
      await broker.close();
      await server.close();
      frames.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  },
);

it("round-trips history.liveOnly capabilities and turn.completed without nativeTurnRef, and refuses broker reopen/resume after fault", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cx-liveonly-"));
  const descriptorPath = path.join(root, "broker.json");
  const socketPath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\cx-liveonly-${randomUUID()}`
      : path.join(root, "b.sock");
  const harnessId = harnessIdSchema.parse("generic-acp-broker");
  const capabilities: HarnessSessionCapabilities = {
    configuration: {
      selectModel: false,
      selectThinkingOption: false,
      selectPermissionMode: false,
      permissionModeScope: "live",
    },
    history: {
      fork: false,
      forkAcrossCwd: false,
      rollbackLastTurn: false,
      liveOnly: true,
    },
  };
  const channel = new HarnessOutputChannel<HarnessOutput>();
  const openSpy = vi.fn();
  const nativeSession: HarnessSession = {
    harnessId,
    capabilities,
    initialState: {
      nativeRef: { harnessId, nativeSessionId: "acp-live-1", formatVersion: 1 },
    },
    initialUsage: null,
    outputs: channel.outputs,
    async readCapabilities() {
      return capabilities;
    },
    async readSnapshot() {
      return {
        ok: false,
        error: { code: "unsupported", message: "No snapshot", retryable: false },
      };
    },
    async execute(command) {
      if (command.type === "turn.start") {
        queueMicrotask(() => {
          channel.emit({ kind: "event", event: { type: "turn.started", turnId: command.turnId } });
          channel.emit({
            kind: "event",
            event: {
              type: "turn.completed",
              turnId: command.turnId,
              outcome: { status: "succeeded" },
            },
          });
        });
        return { ok: true, value: { accepted: true, turnId: command.turnId } as never };
      }
      return {
        ok: false,
        error: { code: "unsupported", message: "Unsupported", retryable: false },
      };
    },
    async close() {
      channel.end();
    },
  };
  const nativeAdapter: HarnessAdapter = {
    harnessId,
    async inspect() {
      return {
        status: "ready",
        catalog: {
          models: [{ ref: { id: "default" }, label: "Default" }],
          defaultModel: { id: "default" },
          thinkingOptions: [],
        },
        capabilities,
      };
    },
    async open(input) {
      openSpy(input.kind);
      if (input.kind !== "create") {
        return {
          ok: false,
          error: { code: "sessionNotFound", message: "Cannot resume live-only", retryable: false },
        };
      }
      return { ok: true, value: nativeSession };
    },
    async close() {
      await nativeSession.close();
    },
  };

  const server = await startHarnessBrokerServer({
    descriptorPath,
    socketPath,
    adapter: nativeAdapter,
  });
  const broker = new BrokeredHarnessAdapter({ harnessId, descriptorPath });
  try {
    const inspected = await broker.inspect({ cwd: root });
    expect(inspected).toMatchObject({
      status: "ready",
      capabilities: { history: { liveOnly: true, fork: false, rollbackLastTurn: false } },
    });

    const opened = await broker.open({ kind: "create", cwd: root });
    if (!opened.ok) throw new Error(opened.error.message);
    expect(opened.value.capabilities.history).toEqual(capabilities.history);
    await expect(opened.value.readCapabilities?.()).resolves.toMatchObject({
      history: capabilities.history,
    });

    const received: HarnessOutput[] = [];
    const reader = (async () => {
      for await (const output of opened.value.outputs) {
        received.push(output);
      }
    })();

    const turnId = hostTurnIdSchema.parse("turn-live-only-1");
    await expect(
      opened.value.execute({
        type: "turn.start",
        turnId,
        input: [{ type: "text", text: "hello" }],
      }),
    ).resolves.toMatchObject({ ok: true });

    await vi.waitFor(() => {
      expect(received).toContainEqual({
        kind: "event",
        event: {
          type: "turn.completed",
          turnId,
          outcome: { status: "succeeded" },
        },
      });
    });

    // After fault, turn.start must fail immediately without calling open("resume").
    channel.emit({
      kind: "event",
      event: {
        type: "session.faulted",
        error: { code: "processExited", message: "ACP process exited", retryable: false },
      },
    });
    await vi.waitFor(() => {
      expect(received).toContainEqual(
        expect.objectContaining({
          kind: "event",
          event: expect.objectContaining({ type: "session.faulted" }),
        }),
      );
    });

    const secondStart = await opened.value.execute({
      type: "turn.start",
      turnId: hostTurnIdSchema.parse("turn-live-only-2"),
      input: [{ type: "text", text: "after fault" }],
    });
    expect(secondStart).toMatchObject({
      ok: false,
      error: { code: "unavailable", retryable: false },
    });
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(openSpy).toHaveBeenCalledWith("create");

    await opened.value.close();
    await reader;
  } finally {
    await broker.close();
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});
