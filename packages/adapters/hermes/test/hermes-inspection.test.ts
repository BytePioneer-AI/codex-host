import { afterEach, expect, it, vi } from "vitest";
import { harnessInspectionSchema } from "@codexhost/shared-contracts";
import { HermesAdapter } from "../src/hermes-adapter.js";
import { HermesGatewayTransport } from "../src/gateway-transport.js";
import * as inventory from "../src/hermes-inventory.js";
import * as command from "../src/command.js";

afterEach(() => vi.restoreAllMocks());
it("surfaces native runtime failures and does not silently create an ACP session", async () => {
  vi.spyOn(HermesGatewayTransport, "probe").mockRejectedValue(
    new Error("managed dependency activation failed"),
  );
  const read = vi.spyOn(inventory, "readHermesModelInventory");
  const a = new HermesAdapter({ command: process.execPath });
  try {
    expect(await a.inspect()).toMatchObject({
      status: "error",
      error: { message: "managed dependency activation failed" },
    });
    expect(read).not.toHaveBeenCalled();
    expect(await a.open({ kind: "create", cwd: process.cwd() })).toMatchObject({
      ok: false,
      error: {
        code: "unavailable",
        message: expect.stringContaining("managed dependency activation failed"),
      },
    });
  } finally {
    await a.close();
  }
});

it("reports an absent Hermes executable without attempting an ACP chat connection", async () => {
  vi.spyOn(command, "resolveHermesExecutable").mockImplementation(() => {
    throw new command.HermesExecutableError("Hermes CLI is not installed");
  });
  const a = new HermesAdapter();
  try {
    expect(await a.inspect()).toMatchObject({
      status: "notInstalled",
      error: { code: "HERMES_NOT_FOUND" },
    });
    expect(await a.open({ kind: "create", cwd: process.cwd() })).toMatchObject({
      ok: false,
      error: { code: "notInstalled" },
    });
  } finally {
    await a.close();
  }
});

const first = {
  models: [{ modelId: "test:first", label: "first", provider: "Test" }],
  currentModelId: "test:first",
};
function adapter() {
  vi.spyOn(HermesGatewayTransport, "probe").mockResolvedValue("/unused/python");
  return new HermesAdapter({ command: process.execPath });
}

it("advertises only the Thinking options declared by each native Model route", async () => {
  vi.spyOn(inventory, "readHermesModelInventory").mockResolvedValue({
    ...first,
    models: [
      { ...first.models[0]!, reasoningEfforts: ["none", "low", "high", "high", "unmapped"] },
      { modelId: "other:first", label: "first", provider: "Other", reasoningEfforts: ["high"] },
      { modelId: "test:fixed", label: "fixed", provider: "Test", reasoningEfforts: [] },
      { modelId: "test:unknown", label: "unknown", provider: "Test" },
    ],
  });
  const a = adapter();
  try {
    const inspection = harnessInspectionSchema.parse(await a.inspect());
    if (inspection.status !== "ready") throw new Error("Expected a ready Hermes catalog");
    expect(inspection.catalog.thinkingOptionsScope).toBeUndefined();
    expect(inspection.catalog.models).toEqual([
      {
        ref: { id: "test:first" },
        label: "Test / first",
        supportedThinkingOptionIds: ["none", "low", "high"],
      },
      { ref: { id: "other:first" }, label: "Other / first", supportedThinkingOptionIds: ["high"] },
      { ref: { id: "test:fixed" }, label: "Test / fixed", supportedThinkingOptionIds: [] },
      { ref: { id: "test:unknown" }, label: "Test / unknown" },
    ]);
  } finally {
    await a.close();
  }
});

it("keeps the last native catalog on timeout and replaces it after recovery", async () => {
  const read = vi
    .spyOn(inventory, "readHermesModelInventory")
    .mockResolvedValueOnce(first)
    .mockRejectedValueOnce(new inventory.HermesInventoryTimeoutError())
    .mockResolvedValueOnce({
      models: [{ modelId: "test:second", label: "second", provider: "Test" }],
      currentModelId: "test:second",
    });
  const a = adapter();
  try {
    const initial = await a.inspect();
    expect(initial.status).toBe("ready");
    expect(await a.inspect({ refresh: true })).toEqual(initial);
    expect(await a.inspect({ refresh: true })).toMatchObject({
      status: "ready",
      catalog: { models: [{ label: "Test / second" }] },
    });
    expect(read).toHaveBeenCalledTimes(3);
  } finally {
    await a.close();
  }
});

it("does not hide a first-load timeout or a non-timeout failure", async () => {
  vi.spyOn(inventory, "readHermesModelInventory")
    .mockRejectedValueOnce(new inventory.HermesInventoryTimeoutError())
    .mockResolvedValueOnce(first)
    .mockRejectedValueOnce(new inventory.HermesInventoryError("malformed output"));
  const a = adapter();
  try {
    expect(await a.inspect()).toMatchObject({
      status: "error",
      error: { message: "Hermes model inventory probe timed out" },
    });
    expect((await a.inspect({ refresh: true })).status).toBe("ready");
    expect(await a.inspect({ refresh: true })).toMatchObject({
      status: "error",
      error: { message: "malformed output" },
    });
  } finally {
    await a.close();
  }
});

it("reports missing Provider configuration and recovers after setup", async () => {
  vi.spyOn(inventory, "readHermesModelInventory")
    .mockResolvedValueOnce({ models: [], currentModelId: null, configured: false })
    .mockResolvedValueOnce({ ...first, configured: true });
  const a = adapter();
  try {
    expect(await a.inspect()).toMatchObject({
      status: "unavailable",
      error: {
        code: "configurationRequired",
        message: expect.stringContaining("hermes setup"),
        retryable: false,
      },
    });
    expect(await a.inspect({ refresh: true })).toMatchObject({ status: "ready" });
  } finally {
    await a.close();
  }
});

it("does not infer missing configuration from an empty catalog on older Hermes", async () => {
  vi.spyOn(inventory, "readHermesModelInventory").mockResolvedValue({
    models: [],
    currentModelId: null,
  });
  const a = adapter();
  try {
    expect(await a.inspect()).toMatchObject({ status: "ready" });
  } finally {
    await a.close();
  }
});

it("clears the previous inventory when native configuration is removed", async () => {
  vi.spyOn(inventory, "readHermesModelInventory")
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce({ models: [], currentModelId: null, configured: false })
    .mockRejectedValueOnce(new inventory.HermesInventoryTimeoutError());
  const a = adapter();
  try {
    expect((await a.inspect()).status).toBe("ready");
    expect(await a.inspect({ refresh: true })).toMatchObject({
      error: { code: "configurationRequired" },
    });
    expect(await a.inspect({ refresh: true })).toMatchObject({
      error: { code: "HERMES_UNAVAILABLE" },
    });
  } finally {
    await a.close();
  }
});

it("coalesces concurrent inventory reads, including refresh requests", async () => {
  let resolve!: (value: inventory.HermesInventory) => void;
  const read = vi.spyOn(inventory, "readHermesModelInventory").mockReturnValue(
    new Promise((done) => {
      resolve = done;
    }),
  );
  const a = adapter();
  try {
    const pending = [a.inspect(), a.inspect({ refresh: true }), a.inspect()];
    await vi.waitFor(() => expect(read).toHaveBeenCalled());
    const calls = read.mock.calls.length;
    resolve(first);
    expect((await Promise.all(pending)).every((r) => r.status === "ready")).toBe(true);
    expect(calls).toBe(1);
  } finally {
    await a.close();
  }
});
