import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  fastGate: Promise.withResolvers<void>(),
  spawn: vi.fn(),
}));

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: mocks.spawn,
}));

vi.mock("../src/pi-fast-mode.js", () => ({
  ensurePiFastExtension: vi.fn(async () => {
    await mocks.fastGate.promise;
    return undefined;
  }),
  PI_FAST_ACK: "codexhost-fast-mode:",
  PI_FAST_COMMAND: "codexhost-fast-mode",
}));

vi.mock("../src/pi-gotgenes-extension.js", () => ({
  ensureGotgenesExtension: vi.fn(async () => undefined),
  GOTGENES_WIDGET: "codexhost-subagents",
}));

import { PiRpcSession } from "../src/pi-rpc-session.js";

describe("Pi RPC startup cancellation", () => {
  it("does not spawn after close while async startup preparation is pending", async () => {
    const rpc = new PiRpcSession({
      cwd: process.cwd(),
      commandTimeoutMs: 100,
      closeTimeoutMs: 20,
    });
    const starting = rpc.start();
    await rpc.close();
    mocks.fastGate.resolve();
    await expect(starting).rejects.toThrow("closed during startup");
    expect(mocks.spawn).not.toHaveBeenCalled();
  });
});
