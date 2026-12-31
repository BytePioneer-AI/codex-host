import { describe, expect, it } from "vitest";
import type { JsonObject } from "@codexhost/shared-contracts";
import {
  hasCustomCodexRelayConfig,
  inspectOfficialCodexTarget,
  readOfficialCodexPermissionModes,
} from "../src/codex-runtime/official-model-inspection.js";
import { OfficialAdmissionError } from "../src/codex-runtime/official-work-gate.js";

describe("hasCustomCodexRelayConfig", () => {
  it("recognizes custom model_provider with non-OpenAI base_url and top-level openai_base_url", () => {
    expect(
      hasCustomCodexRelayConfig({
        model_provider: "magpie",
        model_providers: {
          magpie: { base_url: "https://relay.magpie.example/v1", requires_openai_auth: true },
        },
      }),
    ).toBe(true);
    expect(
      hasCustomCodexRelayConfig({
        openai_base_url: "https://custom-gateway.example/v1",
      }),
    ).toBe(true);
    expect(
      hasCustomCodexRelayConfig({
        model_provider: "openai",
        model_providers: {
          openai: { base_url: "https://api.openai.com/v1" },
        },
      }),
    ).toBe(false);
    expect(
      hasCustomCodexRelayConfig({
        model_provider: "custom",
        model_providers: {
          custom: { base_url: "https://api.openai.com/v1" },
        },
      }),
    ).toBe(false);
    expect(hasCustomCodexRelayConfig({ model: "gpt-5.4" })).toBe(false);
  });
});

describe("inspectOfficialCodexTarget", () => {
  it("falls back to config.toml model when model/list errors on a custom relay", async () => {
    const methods: string[] = [];
    const result = await inspectOfficialCodexTarget({
      input: { harnessId: "codex", cwd: "/tmp/project" },
      requestOfficial: async (method) => {
        methods.push(method);
        if (method === "model/list") {
          return { error: { code: -32000, message: "404 Not Found: /models unsupported" } };
        }
        if (method === "account/read") {
          return { result: { requiresOpenaiAuth: true, account: null } };
        }
        if (method === "config/read") {
          return {
            result: {
              config: {
                model: "gpt-5.4",
                model_provider: "magpie",
                model_providers: {
                  magpie: {
                    base_url: "https://magpie.example/v1",
                    requires_openai_auth: true,
                  },
                },
              },
            },
          };
        }
        return {};
      },
    });

    expect(methods).toEqual(["model/list", "account/read", "config/read"]);
    expect(result.inspection).toMatchObject({
      status: "ready",
      catalog: {
        models: [{ ref: { id: "gpt-5.4" }, label: "gpt-5.4" }],
        defaultModel: { id: "gpt-5.4" },
      },
      capabilities: {
        configuration: { selectModel: true },
      },
    });
  });

  it("falls back to config.toml model when model/list times out", async () => {
    const result = await inspectOfficialCodexTarget({
      input: { harnessId: "codex" },
      modelListTimeoutMs: 25,
      requestOfficial: async (method) => {
        if (method === "model/list") {
          return new Promise<JsonObject>(() => {});
        }
        if (method === "account/read") {
          return { result: { requiresOpenaiAuth: false, account: null } };
        }
        if (method === "config/read") {
          return {
            result: {
              config: {
                model: "gpt-5.3-codex",
                openai_base_url: "https://relay.example/v1",
              },
            },
          };
        }
        return {};
      },
    });

    expect(result.inspection).toMatchObject({
      status: "ready",
      catalog: {
        models: [{ ref: { id: "gpt-5.3-codex" }, label: "gpt-5.3-codex" }],
        defaultModel: { id: "gpt-5.3-codex" },
      },
    });
  });

  it("surfaces a readable failure when model/list fails and config.toml has no model", async () => {
    await expect(
      inspectOfficialCodexTarget({
        input: { harnessId: "codex" },
        requestOfficial: async (method) => {
          if (method === "model/list") {
            return { error: { code: -32000, message: "Upstream relay rejected /models" } };
          }
          if (method === "account/read") {
            return { result: { requiresOpenaiAuth: false, account: null } };
          }
          if (method === "config/read") {
            return {
              result: {
                config: {
                  model_provider: "magpie",
                  model_providers: { magpie: { base_url: "https://magpie.example/v1" } },
                },
              },
            };
          }
          return {};
        },
      }),
    ).rejects.toMatchObject({
      code: "DELEGATION_FAILED",
      message: "Upstream relay rejected /models",
    });
  });

  it("still blocks unauthenticated default official OpenAI even when config.toml specifies model", async () => {
    const result = await inspectOfficialCodexTarget({
      input: { harnessId: "codex" },
      requestOfficial: async (method) => {
        if (method === "model/list") {
          return { error: { code: -32000, message: "Unauthorized" } };
        }
        if (method === "account/read") {
          return { result: { requiresOpenaiAuth: true, account: null } };
        }
        if (method === "config/read") {
          return {
            result: {
              config: {
                model: "gpt-5.4",
              },
            },
          };
        }
        return {};
      },
    });

    expect(result.inspection).toMatchObject({
      status: "unavailable",
      error: {
        code: "authenticationRequired",
        retryable: false,
      },
    });
  });

  it("rethrows OfficialAdmissionError so notInstalled classification is preserved", async () => {
    await expect(
      inspectOfficialCodexTarget({
        input: { harnessId: "codex" },
        requestOfficial: async () => {
          throw new OfficialAdmissionError("unavailable");
        },
      }),
    ).rejects.toBeInstanceOf(OfficialAdmissionError);
  });
});

describe("readOfficialCodexPermissionModes", () => {
  it("degrades to an empty list when permissionProfile/list fails or times out", async () => {
    await expect(
      readOfficialCodexPermissionModes({
        requestOfficial: async () => ({ error: { code: -32601, message: "Method not found" } }),
      }),
    ).resolves.toEqual([]);

    await expect(
      readOfficialCodexPermissionModes({
        auxRequestTimeoutMs: 25,
        requestOfficial: async () => new Promise<JsonObject>(() => {}),
      }),
    ).resolves.toEqual([]);
  });
});
