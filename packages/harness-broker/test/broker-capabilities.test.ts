import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { expect, it, vi } from "vitest";
import { FakeHarnessAdapter, FakeHarnessSession } from "@codexhost/harness-adapter/testing";
import { harnessIdSchema } from "@codexhost/shared-contracts";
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
