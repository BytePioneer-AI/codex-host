import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  catalogModelForRef,
  isKnownHarnessDefaultModel,
  sameHarnessModelRef,
  decodeHarnessPluginRoute,
  encodeHarnessPluginRoute,
  harnessPluginRouteSchema,
  HARNESS_MODEL_REF_MAX_LENGTH,
  HARNESS_THINKING_OPTION_ID_MAX_LENGTH,
  THREAD_OWNERSHIP_LIST_MAX_LENGTH,
  harnessInspectParamsSchema,
  harnessInspectionSchema,
  harnessModelCatalogSchema,
  harnessModelRefSchema,
  harnessModelSelectionStateSchema,
  harnessThinkingOptionIdSchema,
  harnessWebUiOpenParamsSchema,
  harnessWebUiOpenResultSchema,
  threadInspectionParamsSchema,
  threadInspectionSchema,
  threadModelSelectParamsSchema,
  threadThinkingSelectParamsSchema,
  threadOwnershipListParamsSchema,
  threadOwnershipListResultSchema,
  wireHarnessInspection,
  wireHistoryCapabilities,
} from "@codexhost/shared-contracts";

const firstRef = { id: "pi-model-v1.cHJvdmlkZXI6bW9kZWw" };
const secondRef = { id: "pi-model-v1.b3RoZXI6bW9kZWw" };

function readyInspection() {
  return {
    status: "ready",
    catalog: {
      models: [
        {
          ref: firstRef,
          label: "provider / model",
          resolvedModelLabel: "runtime/model-v1",
          supportedThinkingOptionIds: ["off", "high"],
        },
        { ref: secondRef, label: "other / model" },
      ],
      defaultModel: firstRef,
      thinkingOptions: [
        { id: "off", label: "Off" },
        { id: "high", label: "High" },
      ],
      defaultThinkingOptionId: "high",
    },
    capabilities: {
      configuration: {
        selectModel: true,
        selectThinkingOption: true,
        selectPermissionMode: false,
        permissionModeScope: "live",
      },
      history: { fork: true, forkAcrossCwd: true, rollbackLastTurn: true },
    },
  };
}

describe("Harness Model runtime contracts", () => {
  it("resolves an advertised Fast ref to the same Model without adding a menu row", () => {
    const fast = { ...firstRef, serviceTier: "priority" };
    const catalog = harnessModelCatalogSchema.parse({
      models: [{ ref: firstRef, fastModel: fast, label: "Model" }],
      defaultModel: fast,
      thinkingOptions: [],
    });
    expect(catalog.models).toHaveLength(1);
    expect(catalogModelForRef(catalog, harnessModelRefSchema.parse(fast))).toBe(catalog.models[0]);
    expect(sameHarnessModelRef(harnessModelRefSchema.parse(firstRef), catalog.defaultModel)).toBe(
      false,
    );
    expect(
      catalogModelForRef(
        catalog,
        harnessModelRefSchema.parse({ ...firstRef, serviceTier: "ultrafast" }),
      ),
    ).toBeUndefined();
    for (const fastModel of [firstRef, { ...secondRef, serviceTier: "priority" }]) {
      expect(
        harnessModelCatalogSchema.safeParse({
          ...catalog,
          defaultModel: firstRef,
          models: [{ ref: firstRef, fastModel, label: "Model" }],
        }).success,
      ).toBe(false);
    }
    expect(
      harnessModelCatalogSchema.safeParse({
        ...catalog,
        models: [
          { ref: firstRef, fastModel: secondRef, label: "Model" },
          { ref: secondRef, label: "Other" },
        ],
      }).success,
    ).toBe(false);
  });
  it("exposes only a credential-free Harness Web UI action", () => {
    expect(
      harnessInspectionSchema.parse({
        ...readyInspection(),
        webUi: { open: true },
      }),
    ).toMatchObject({ webUi: { open: true } });
    expect(harnessWebUiOpenParamsSchema.parse({ harnessId: "deepseek-harness" })).toEqual({
      harnessId: "deepseek-harness",
    });
    expect(harnessWebUiOpenResultSchema.parse({})).toEqual({});
    expect(
      harnessWebUiOpenResultSchema.safeParse({ url: "http://127.0.0.1/?token=secret" }).success,
    ).toBe(false);
  });

  it("accepts a strict browser-safe ready inspection", () => {
    expect(harnessInspectionSchema.parse(readyInspection())).toEqual(readyInspection());
    expect(
      harnessModelSelectionStateSchema.parse({
        effectiveModel: firstRef,
        resolvedModelLabel: "runtime/model-v1",
        effectiveThinkingOptionId: "high",
        availableThinkingOptions: [
          { id: "off", label: "Off" },
          { id: "high", label: "High" },
        ],
      }),
    ).toMatchObject({
      effectiveModel: firstRef,
      resolvedModelLabel: "runtime/model-v1",
      effectiveThinkingOptionId: "high",
    });
    expect(JSON.parse(JSON.stringify(harnessInspectionSchema.parse(readyInspection())))).toEqual(
      readyInspection(),
    );
  });

  it("rejects native configuration and unknown fields", () => {
    expect(
      harnessInspectionSchema.safeParse({
        ...readyInspection(),
        capabilities: {
          configuration: {
            selectModel: true,
            selectThinkingOption: true,
            selectPermissionMode: false,
          },
          history: { fork: true },
        },
      }).success,
    ).toBe(false);
    expect(
      harnessInspectionSchema.safeParse({
        ...readyInspection(),
        capabilities: {
          configuration: {
            selectModel: true,
            selectThinkingOption: true,
            selectPermissionMode: false,
          },
          history: { fork: false, forkAcrossCwd: true, rollbackLastTurn: false },
        },
      }).success,
    ).toBe(false);
    expect(
      harnessInspectionSchema.safeParse({
        ...readyInspection(),
        catalog: {
          ...readyInspection().catalog,
          models: [
            {
              ref: firstRef,
              label: "provider / model",
              provider: { baseUrl: "https://private.invalid", apiKey: "secret" },
            },
          ],
        },
      }).success,
    ).toBe(false);
    expect(
      harnessModelSelectionStateSchema.safeParse({
        effectiveModel: firstRef,
        nativeState: { modelId: "private" },
      }).success,
    ).toBe(false);
    expect(
      threadModelSelectParamsSchema.safeParse({
        threadId: "thread-1",
        model: firstRef,
        resolvedModelLabel: "runtime/model-v1",
      }).success,
    ).toBe(false);
    for (const resolvedModelLabel of ["", "   ", "x".repeat(257)]) {
      expect(
        harnessModelSelectionStateSchema.safeParse({
          effectiveModel: firstRef,
          resolvedModelLabel,
        }).success,
      ).toBe(false);
    }
  });

  it("preserves non-empty native Model IDs without control characters", () => {
    for (const id of ["provider@model", "provider/model", "provider:model", " 模型 A ", "   "])
      expect(harnessModelRefSchema.parse({ id })).toEqual({ id });
    for (const id of ["", "model\n", "model\u0085", "x".repeat(HARNESS_MODEL_REF_MAX_LENGTH + 1)]) {
      expect(harnessModelRefSchema.safeParse({ id }).success).toBe(false);
    }
    expect(harnessModelRefSchema.parse(firstRef)).toEqual(firstRef);
    for (const id of ["xhigh", "thinking option", "thinking/option"]) {
      expect(harnessThinkingOptionIdSchema.parse(id)).toBe(id);
    }
    for (const id of [
      "",
      "   ",
      "thinking\noption",
      "thinking\u0085",
      "thinking\uD800",
      "x".repeat(HARNESS_THINKING_OPTION_ID_MAX_LENGTH + 1),
    ]) {
      expect(harnessThinkingOptionIdSchema.safeParse(id).success).toBe(false);
    }
  });

  it("rejects duplicate refs and a default outside the catalog", () => {
    expect(
      harnessModelCatalogSchema.safeParse({
        models: [
          { ref: firstRef, label: "first" },
          { ref: firstRef, label: "duplicate" },
        ],
        defaultModel: firstRef,
        thinkingOptions: [],
      }).success,
    ).toBe(false);
    expect(
      harnessModelCatalogSchema.safeParse({
        models: [{ ref: firstRef, label: "first" }],
        defaultModel: secondRef,
        thinkingOptions: [],
      }).success,
    ).toBe(false);
    expect(
      harnessModelCatalogSchema.safeParse({
        models: [
          {
            ref: firstRef,
            label: "first",
            supportedThinkingOptionIds: ["missing"],
          },
        ],
        defaultModel: firstRef,
        thinkingOptions: [{ id: "off", label: "Off" }],
        defaultThinkingOptionId: "missing",
      }).success,
    ).toBe(false);
    expect(
      harnessModelCatalogSchema.safeParse({
        models: [
          {
            ref: firstRef,
            label: "first",
            supportedThinkingOptionIds: ["off", "off"],
          },
        ],
        thinkingOptions: [{ id: "off", label: "Off" }],
      }).success,
    ).toBe(false);
    expect(
      harnessModelCatalogSchema.parse({
        models: [{ ref: firstRef, label: "first" }],
        thinkingOptions: [],
        thinkingOptionsScope: "activeModel",
      }).thinkingOptionsScope,
    ).toBe("activeModel");
    expect(
      harnessModelCatalogSchema.safeParse({
        models: [{ ref: firstRef, label: "first" }],
        thinkingOptions: [],
        thinkingOptionsScope: "unknown",
      }).success,
    ).toBe(false);
    expect(
      harnessModelSelectionStateSchema.safeParse({
        effectiveThinkingOptionId: "high",
        availableThinkingOptions: [{ id: "off", label: "Off" }],
      }).success,
    ).toBe(false);
  });

  it("keeps inspection and Thread selection params method-specific", () => {
    expect(
      harnessInspectParamsSchema.parse({
        harnessId: "pi",
        cwd: "/synthetic",
        refresh: true,
      }),
    ).toEqual({ harnessId: "pi", cwd: "/synthetic", refresh: true });
    expect(harnessInspectParamsSchema.parse({ harnessId: "claude-code" })).toEqual({
      harnessId: "claude-code",
    });
    expect(threadModelSelectParamsSchema.parse({ threadId: "thread-1", model: firstRef })).toEqual({
      threadId: "thread-1",
      model: firstRef,
    });
    expect(
      threadThinkingSelectParamsSchema.parse({
        threadId: "thread-1",
        thinkingOptionId: "high",
      }),
    ).toEqual({ threadId: "thread-1", thinkingOptionId: "high" });

    expect(
      harnessInspectParamsSchema.safeParse({
        harnessId: "pi",
        model: firstRef,
      }).success,
    ).toBe(false);
    expect(
      harnessInspectParamsSchema.safeParse({
        harnessId: "pi",
        method: "get_available_models",
      }).success,
    ).toBe(false);
    expect(
      threadModelSelectParamsSchema.safeParse({
        threadId: "thread-1",
        model: firstRef,
        provider: "private-provider",
      }).success,
    ).toBe(false);
  });

  it.each(["模型 @/: A ", "模".repeat(512), "\ud800".repeat(512)])(
    "round-trips the entire plugin route through Thread inspection (%#)",
    (id) => {
      const route = harnessPluginRouteSchema.parse({
        harnessId: "a".repeat(128),
        model: { id, serviceTier: "ultrafast" },
        thinkingOptionId: "h".repeat(128),
        permissionModeId: "p".repeat(128),
        prewarm: true,
      });
      const inspection = threadInspectionSchema.parse({
        owner: "external",
        harnessId: route.harnessId,
        transportModelId: encodeHarnessPluginRoute(route),
        effectiveModel: route.model,
        history: { fork: true, forkAcrossCwd: true, rollbackLastTurn: false },
        locked: true,
      });
      expect(
        inspection.owner === "external" && decodeHarnessPluginRoute(inspection.transportModelId),
      ).toEqual(route);
    },
  );

  it("validates fixed Thread ownership inspection without Native details", () => {
    expect(threadInspectionParamsSchema.parse({ threadId: "thread-1" })).toEqual({
      threadId: "thread-1",
    });
    expect(
      threadInspectionSchema.parse({
        owner: "external",
        harnessId: "pi",
        transportModelId: "codexhost/pi-native",
        effectiveModel: firstRef,
        resolvedModelLabel: "runtime/model-v1",
        effectiveThinkingOptionId: "high",
        availableThinkingOptions: [
          { id: "off", label: "Off" },
          { id: "high", label: "High" },
        ],
        history: { fork: true, forkAcrossCwd: true, rollbackLastTurn: false },
        locked: true,
      }),
    ).toMatchObject({ owner: "external", harnessId: "pi", locked: true });
    expect(threadInspectionSchema.parse({ owner: "codex", locked: true })).toEqual({
      owner: "codex",
      locked: true,
    });
    expect(
      threadInspectionSchema.safeParse({
        owner: "external",
        harnessId: "pi",
        transportModelId: "codexhost/pi-native",
        history: { fork: true, forkAcrossCwd: true, rollbackLastTurn: false },
        locked: true,
        nativeSessionRef: { nativeSessionId: "secret" },
      }).success,
    ).toBe(false);
  });

  it("validates strict bounded Thread ownership lists", () => {
    const params = { threadIds: ["official-thread", "pi-thread", "claude-thread"] };
    const result = {
      threads: [
        { threadId: "official-thread", owner: "codex" as const },
        { threadId: "pi-thread", owner: "external" as const, harnessId: "pi" },
        {
          threadId: "claude-thread",
          owner: "external" as const,
          harnessId: "claude-code",
        },
      ],
    };

    expect(threadOwnershipListParamsSchema.parse(params)).toEqual(params);
    expect(
      threadOwnershipListParamsSchema.parse({ ...params, includeRoleSnapshots: true }),
    ).toEqual({ ...params, includeRoleSnapshots: true });
    expect(threadOwnershipListResultSchema.parse(result)).toEqual(result);
    const roleSnapshot = {
      slug: "reviewer",
      name: "Code Reviewer",
      avatar: "builtin:reviewer-otter" as const,
      accentColor: "mist" as const,
    };
    const withRoles = {
      threads: [
        { threadId: "official-thread", owner: "codex" as const, roleSnapshot },
        {
          threadId: "pi-thread",
          owner: "external" as const,
          harnessId: "pi",
          roleSnapshot,
        },
      ],
    };
    expect(threadOwnershipListResultSchema.parse(withRoles)).toEqual(withRoles);
    for (const invalid of [
      { threadIds: [] },
      { threadIds: ["thread-1", "thread-1"] },
      {
        threadIds: Array.from(
          { length: THREAD_OWNERSHIP_LIST_MAX_LENGTH + 1 },
          (_, index) => `thread-${index}`,
        ),
      },
      { threadIds: ["thread-1"], nativeMethod: "get_entries" },
    ]) {
      expect(threadOwnershipListParamsSchema.safeParse(invalid).success).toBe(false);
    }
    expect(
      threadOwnershipListResultSchema.safeParse({
        threads: [
          {
            threadId: "pi-thread",
            owner: "external",
            harnessId: "pi",
            nativeSessionRef: { nativeSessionId: "private" },
          },
        ],
      }).success,
    ).toBe(false);
    expect(
      threadOwnershipListResultSchema.safeParse({
        threads: [
          { threadId: "thread-1", owner: "codex" },
          { threadId: "thread-1", owner: "codex" },
        ],
      }).success,
    ).toBe(false);
  });

  it("validates normalized inspection failures without arbitrary diagnostics", () => {
    expect(
      harnessInspectionSchema.parse({
        status: "notInstalled",
        error: {
          code: "notInstalled",
          message: "Pi is not installed",
          retryable: false,
        },
      }),
    ).toMatchObject({ status: "notInstalled", error: { code: "notInstalled" } });
    expect(
      harnessInspectionSchema.safeParse({
        status: "error",
        error: {
          code: "nativeFailure",
          message: "Private failure",
          retryable: false,
          nativePayload: { apiKey: "secret" },
        },
      }).success,
    ).toBe(false);
  });

  it("validates history.liveOnly and forbids combining it with fork or rollback", () => {
    const liveOnlyInspection = {
      ...readyInspection(),
      capabilities: {
        ...readyInspection().capabilities,
        history: {
          fork: false,
          forkAcrossCwd: false,
          rollbackLastTurn: false,
          liveOnly: true,
        },
      },
    };
    expect(harnessInspectionSchema.parse(liveOnlyInspection)).toEqual(liveOnlyInspection);
    expect(
      threadInspectionSchema.parse({
        owner: "external",
        harnessId: "generic-acp",
        transportModelId: "codexhost/generic-acp-native",
        history: {
          fork: false,
          forkAcrossCwd: false,
          rollbackLastTurn: false,
          liveOnly: true,
        },
        locked: true,
      }),
    ).toMatchObject({ history: { liveOnly: true } });

    expect(
      harnessInspectionSchema.parse({
        ...readyInspection(),
        capabilities: {
          ...readyInspection().capabilities,
          history: {
            fork: true,
            forkAcrossCwd: true,
            rollbackLastTurn: true,
            liveOnly: false,
          },
        },
      }),
    ).toMatchObject({ capabilities: { history: { liveOnly: false } } });

    for (const invalidHistory of [
      { fork: true, forkAcrossCwd: false, rollbackLastTurn: false, liveOnly: true },
      { fork: true, forkAcrossCwd: true, rollbackLastTurn: false, liveOnly: true },
      { fork: false, forkAcrossCwd: false, rollbackLastTurn: true, liveOnly: true },
      { fork: false, forkAcrossCwd: true, rollbackLastTurn: false, liveOnly: true },
    ]) {
      expect(
        harnessInspectionSchema.safeParse({
          ...readyInspection(),
          capabilities: {
            ...readyInspection().capabilities,
            history: invalidHistory,
          },
        }).success,
      ).toBe(false);
    }

    // Wire projection strips internal `liveOnly` so v0.71.0 strict clients can parse responses.
    const v071StrictHistorySchema = z
      .object({
        fork: z.boolean(),
        forkAcrossCwd: z.boolean(),
        rollbackLastTurn: z.boolean(),
      })
      .strict();
    const wireInspection = wireHarnessInspection(harnessInspectionSchema.parse(liveOnlyInspection));
    expect(wireInspection.status).toBe("ready");
    if (wireInspection.status === "ready") {
      expect(v071StrictHistorySchema.parse(wireInspection.capabilities.history)).toEqual({
        fork: false,
        forkAcrossCwd: false,
        rollbackLastTurn: false,
      });
      expect("liveOnly" in wireInspection.capabilities.history).toBe(false);
    }
    expect(
      v071StrictHistorySchema.parse(
        wireHistoryCapabilities({
          fork: false,
          forkAcrossCwd: false,
          rollbackLastTurn: false,
          liveOnly: true,
        }),
      ),
    ).toEqual({
      fork: false,
      forkAcrossCwd: false,
      rollbackLastTurn: false,
    });
  });

  it("identifies concrete pre-session default models and excludes black-box or placeholder defaults", () => {
    expect(isKnownHarnessDefaultModel("codex", "gpt-5.4")).toBe(true);
    expect(isKnownHarnessDefaultModel("codex", "gpt-5.4\u001fpriority")).toBe(true);
    expect(isKnownHarnessDefaultModel("pi", "provider/model-v1")).toBe(true);
    expect(isKnownHarnessDefaultModel("deepseek-harness", "deepseek-v4-pro")).toBe(true);
    expect(isKnownHarnessDefaultModel("claude-code", "default")).toBe(false);
    expect(isKnownHarnessDefaultModel("claude-code", "Default")).toBe(false);
    expect(isKnownHarnessDefaultModel("claude-code", "default\u001fpriority")).toBe(false);
    expect(isKnownHarnessDefaultModel("antigravity", "gemini-4-neon")).toBe(false);
    expect(isKnownHarnessDefaultModel("codex", undefined)).toBe(false);
    expect(isKnownHarnessDefaultModel("codex", "   ")).toBe(false);
  });
});
