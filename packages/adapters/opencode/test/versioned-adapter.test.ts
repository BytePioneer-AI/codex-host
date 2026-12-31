import { afterEach, describe, expect, it, vi } from "vitest";
import {
  harnessModelCatalogSchema,
  harnessModelRefSchema,
  harnessThinkingOptionIdSchema,
  nativeSessionRefSchema,
} from "@codexhost/shared-contracts";
import { detectOpenCode } from "../src/version.js";
import { OpenCodeAdapter } from "../src/versioned-adapter.js";
import { OpenCodeAdapter as V1Adapter } from "../src/opencode-adapter.js";
import { V2Adapter } from "../src/v2/adapter.js";

vi.mock("../src/version.js", () => ({ detectOpenCode: vi.fn() }));
afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(detectOpenCode).mockReset();
});

describe("OpenCode plugin version routing", () => {
  it("selects the installed protocol on every inspection and closes transient adapters", async () => {
    vi.mocked(detectOpenCode)
      .mockResolvedValueOnce({ major: 1, executable: "/test/v1" })
      .mockResolvedValueOnce({ major: 2, executable: "/test/v2" });
    const result = {
      status: "notInstalled" as const,
      error: { code: "notInstalled" as const, message: "test", retryable: false },
    };
    const legacy = vi.spyOn(V1Adapter.prototype, "inspect").mockResolvedValue(result);
    const modern = vi.spyOn(V2Adapter.prototype, "inspect").mockResolvedValue(result);
    const close1 = vi.spyOn(V1Adapter.prototype, "close").mockResolvedValue();
    const close2 = vi.spyOn(V2Adapter.prototype, "close").mockResolvedValue();
    const adapter = new OpenCodeAdapter();
    await adapter.inspect();
    await adapter.inspect({ refresh: true });
    expect(legacy).toHaveBeenCalledTimes(1);
    expect(modern).toHaveBeenCalledTimes(1);
    expect(close1).toHaveBeenCalledTimes(1);
    expect(close2).toHaveBeenCalledTimes(1);
    await adapter.close();
  });

  it("caches ready inspections per cwd, deduplicates in-flight probes, refreshes on demand, and clears on close", async () => {
    vi.mocked(detectOpenCode).mockResolvedValue({ major: 2, executable: "/test/v2" });
    const ready = (modelId: string) => ({
      status: "ready" as const,
      catalog: harnessModelCatalogSchema.parse({
        models: [{ ref: { id: modelId }, label: modelId }],
        defaultModel: { id: modelId },
        thinkingOptions: [],
      }),
      capabilities: {
        configuration: {
          selectModel: true,
          selectThinkingOption: false,
          selectPermissionMode: true,
          permissionModeScope: "live" as const,
        },
        history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
      },
    });
    const gate = Promise.withResolvers<ReturnType<typeof ready>>();
    let inspectCalls = 0;
    const modern = vi.spyOn(V2Adapter.prototype, "inspect").mockImplementation(async (input) => {
      inspectCalls += 1;
      if (inspectCalls === 1) return gate.promise;
      return ready(input?.cwd === "/repo-b" ? "model-b" : "model-refreshed");
    });
    const close2 = vi.spyOn(V2Adapter.prototype, "close").mockResolvedValue();

    const adapter = new OpenCodeAdapter();
    // Concurrent inspections for the same cwd share one in-flight probe.
    const firstA = adapter.inspect({ cwd: "/repo-a" });
    const secondA = adapter.inspect({ cwd: "/repo-a" });
    gate.resolve(ready("model-a"));
    const [res1, res2] = await Promise.all([firstA, secondA]);
    expect(res1).toEqual(res2);
    expect(modern).toHaveBeenCalledTimes(1);
    expect(close2).toHaveBeenCalledTimes(1);

    // Subsequent read for /repo-a hits cache without spawning another adapter.
    const cachedA = await adapter.inspect({ cwd: "/repo-a" });
    expect(cachedA).toEqual(res1);
    expect(modern).toHaveBeenCalledTimes(1);

    // Distinct cwd probes independently and caches separately.
    const resB = await adapter.inspect({ cwd: "/repo-b" });
    expect(resB.status === "ready" && resB.catalog.models[0]?.ref.id).toBe("model-b");
    expect(modern).toHaveBeenCalledTimes(2);

    // refresh: true bypasses and replaces cached inspections.
    const refreshedA = await adapter.inspect({ cwd: "/repo-a", refresh: true });
    expect(refreshedA.status === "ready" && refreshedA.catalog.models[0]?.ref.id).toBe(
      "model-refreshed",
    );
    expect(modern).toHaveBeenCalledTimes(3);

    await adapter.close();
    const afterClose = await adapter.inspect({ cwd: "/repo-a" });
    expect(afterClose.status).toBe("error");
  });

  it.each([1, 2] as const)(
    "does not migrate a saved Session when CLI v%s is selected",
    async (major) => {
      vi.mocked(detectOpenCode).mockResolvedValue({ major, executable: "/test/opencode" });
      const nativeRef = nativeSessionRefSchema.parse({
        harnessId: "opencode",
        nativeSessionId: "saved",
        formatVersion: 1,
        locator: {
          directory: "/workspace",
          executionPolicy: "default",
          ...(major === 1 ? { protocol: 2 } : {}),
        },
      });
      const legacy = vi.spyOn(V1Adapter.prototype, "open");
      const modern = vi.spyOn(V2Adapter.prototype, "open");
      const adapter = new OpenCodeAdapter();
      const result = await adapter.open({
        kind: "resume",
        nativeRef,
        cwd: "/workspace",
        environment: { CODEXHOST_OPENCODE_COMMAND: "/test/opencode" },
      });
      expect(result).toMatchObject({
        ok: false,
        error: { message: expect.stringContaining("does not migrate histories") },
      });
      expect(legacy).not.toHaveBeenCalled();
      expect(modern).not.toHaveBeenCalled();
      expect(detectOpenCode).toHaveBeenCalledWith(
        expect.objectContaining({
          environment: expect.objectContaining({ CODEXHOST_OPENCODE_COMMAND: "/test/opencode" }),
        }),
      );
      await adapter.close();
    },
  );

  it("exposes consistent normalizeStoredThinkingOptionId on versioned, v1, and v2 adapters", async () => {
    const modelA = harnessModelRefSchema.parse({ id: "provider/model-a" });
    const modelB = harnessModelRefSchema.parse({ id: "provider/model-b" });
    const catalog = harnessModelCatalogSchema.parse({
      models: [
        {
          ref: modelA,
          label: "Provider / Model A",
          supportedThinkingOptionIds: ["ocv.default", "default", "high", "ocv.esc:ocv.default"],
        },
        {
          ref: modelB,
          label: "Provider / Model B",
          supportedThinkingOptionIds: ["ocv.default", "low"],
        },
      ],
      defaultModel: modelA,
      thinkingOptions: [
        { id: "ocv.default", label: "Default" },
        { id: "default", label: "default" },
        { id: "high", label: "high" },
        { id: "low", label: "low" },
        { id: "ocv.esc:ocv.default", label: "ocv.default" },
      ],
      defaultThinkingOptionId: "ocv.default",
    });
    const adapters = [new OpenCodeAdapter(), new V1Adapter(), new V2Adapter({})];
    try {
      for (const adapter of adapters) {
        expect(
          adapter.normalizeStoredThinkingOptionId(
            harnessThinkingOptionIdSchema.parse("ocv.default"),
            catalog,
            modelA,
          ),
        ).toBe("ocv.default");
        expect(
          adapter.normalizeStoredThinkingOptionId(
            harnessThinkingOptionIdSchema.parse("ocv.ZGVmYXVsdA"),
            catalog,
            modelA,
          ),
        ).toBe("default");
        expect(
          adapter.normalizeStoredThinkingOptionId(
            harnessThinkingOptionIdSchema.parse("ocv.aGlnaA"),
            catalog,
            modelA,
          ),
        ).toBe("high");
        expect(
          adapter.normalizeStoredThinkingOptionId(
            harnessThinkingOptionIdSchema.parse("ocv.b2N2LmRlZmF1bHQ"),
            catalog,
            modelA,
          ),
        ).toBe("ocv.esc:ocv.default");
        expect(
          adapter.normalizeStoredThinkingOptionId(
            harnessThinkingOptionIdSchema.parse("ocv.aGlnaA"),
            catalog,
            modelB,
          ),
        ).toBeUndefined();
        expect(
          adapter.normalizeStoredThinkingOptionId(
            harnessThinkingOptionIdSchema.parse("ocv.ZGVmYXVsdA"),
            catalog,
            modelB,
          ),
        ).toBeUndefined();
      }
    } finally {
      await Promise.all(adapters.map((adapter) => adapter.close()));
    }
  });
});
