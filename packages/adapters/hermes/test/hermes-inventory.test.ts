import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  INVENTORY_PROBE_SCRIPT,
  catalogModelsFromInventory,
  inventoryPythonCandidates,
  venvPythonFromShim,
} from "../src/hermes-inventory.js";
import { harnessModelRefSchema } from "@codexhost/shared-contracts";
import { normalizeStoredHermesModelRef, projectHermesModelState } from "../src/hermes-models.js";

describe("Hermes model catalog", () => {
  it("labels each model as Provider / model", () => {
    const catalog = catalogModelsFromInventory({
      models: [
        { modelId: "zai:glm-5-turbo", label: "glm-5-turbo", provider: "Z.AI" },
        {
          modelId: "minimax-oauth:MiniMax-M3",
          label: "MiniMax-M3",
          provider: "MiniMax",
        },
      ],
      currentModelId: "zai:glm-5-turbo",
    });

    expect(catalog.models.map(({ label }) => label)).toEqual([
      "Z.AI / glm-5-turbo",
      "MiniMax / MiniMax-M3",
    ]);
    expect(catalog.defaultModel).not.toBeNull();
  });

  it("matches the configured custom provider alias without selecting another provider's model", () => {
    const catalog = catalogModelsFromInventory({
      models: [
        { modelId: "other:gpt-5.6-sol", label: "gpt-5.6-sol", provider: "Other" },
        {
          modelId: "custom:pi-openai:gpt-5.6-sol",
          modelIdAliases: ["custom:pi-openai:gpt-5.6-sol", "pi openai:gpt-5.6-sol"],
          label: "gpt-5.6-sol",
          provider: "Pi OpenAI",
        },
      ],
      currentModelId: "custom:pi-openai:gpt-5.6-sol",
    });
    const id = "custom:pi-openai:gpt-5.6-sol";
    expect(catalog.defaultModel).toEqual({ id });
    const saved = harnessModelRefSchema.parse({ id: Buffer.from(id).toString("base64url") });
    expect(
      normalizeStoredHermesModelRef(saved, { models: catalog.models, thinkingOptions: [] }),
    ).toEqual({ id });
    expect(catalog.models.map(({ ref }) => ref)).toContainEqual(catalog.defaultModel);
    expect(catalog.models.map(({ ref }) => ref)).toContainEqual({ id });
  });

  it("never substitutes a historical alias for the native route", () => {
    const catalog = catalogModelsFromInventory({
      models: [
        {
          modelId: "custom:sol-gateway:Model:Beta",
          modelIdAliases: ["custom:custom:sol-gateway:Model:Beta"],
          label: "Model:Beta",
          provider: "Sol Gateway",
        },
      ],
      currentModelId: "custom:custom:sol-gateway:Model:Beta",
    });
    expect(catalog.defaultModel).toEqual({ id: "custom:sol-gateway:Model:Beta" });
  });

  it("rejects ambiguous defaults instead of choosing the last provider", () => {
    expect(() =>
      catalogModelsFromInventory({
        models: ["first", "second"].map((provider) => ({
          modelId: `${provider}:Model`,
          modelIdAliases: ["legacy:Model"],
          label: "Model",
          provider,
        })),
        currentModelId: "legacy:Model",
      }),
    ).toThrow("multiple Provider routes");
  });

  it("reports a missing configured model without selecting the first model", () => {
    expect(() =>
      catalogModelsFromInventory({
        models: [{ modelId: "zai:Model", label: "Model", provider: "Z.AI" }],
        currentModelId: "other:Model",
      }),
    ).toThrow("absent from its available catalog");
  });

  it("deduplicates native routes without merging providers with the same model", () => {
    const model = { modelId: "first:Model", label: "Model", provider: "First" };
    const catalog = catalogModelsFromInventory({
      models: [model, model, { ...model, modelId: "second:Model", provider: "Second" }],
      currentModelId: "first:Model",
    });
    expect(catalog.models).toHaveLength(2);
  });

  it("does not invent a default when Hermes reports no configured model", () => {
    const catalog = catalogModelsFromInventory({
      models: [{ modelId: "zai:glm-5-turbo", label: "glm-5-turbo", provider: "Z.AI" }],
      currentModelId: null,
    });

    expect(catalog.defaultModel).toBeNull();
  });

  it("hides a virtual MoA preset whose backing providers are unavailable", () => {
    const catalog = catalogModelsFromInventory({
      models: [
        {
          modelId: "moa:default",
          label: "default",
          provider: "Mixture of Agents",
          available: false,
        },
        { modelId: "zai:glm-5-turbo", label: "glm-5-turbo", provider: "Z.AI" },
      ],
      currentModelId: "zai:glm-5-turbo",
    });

    expect(catalog.models.map(({ label }) => label)).toEqual(["Z.AI / glm-5-turbo"]);
  });
});

describe("Hermes inventory process", () => {
  it("resolves the interpreter next to the official Windows launcher", () => {
    expect(
      inventoryPythonCandidates(
        "C:\\Users\\test\\.hermes\\hermes-agent\\venv\\Scripts\\hermes.exe",
        "win32",
      )[0],
    ).toBe("C:\\Users\\test\\.hermes\\hermes-agent\\venv\\Scripts\\python.exe");
  });

  it("resolves the standalone Windows installation layout", () => {
    expect(inventoryPythonCandidates("C:\\hermes\\bin\\hermes.exe", "win32")).toContain(
      "C:\\hermes\\hermes-agent\\venv\\Scripts\\python.exe",
    );
  });

  it("follows the bound virtualenv from a Windows command shim", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "hermes-windows-shim-"));
    const shim = path.join(directory, "hermes.cmd");
    try {
      await writeFile(
        shim,
        '@echo off\r\n"D:\\Apps\\Hermes\\hermes-agent\\venv\\Scripts\\hermes.exe" %*\r\n',
      );
      await expect(venvPythonFromShim(shim, "win32")).resolves.toBe(
        "D:\\Apps\\Hermes\\hermes-agent\\venv\\Scripts\\python.exe",
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("Hermes Session Model projection", () => {
  it.each([undefined, "unknown:model"])(
    "does not invent an effective Model for currentModelId=%s",
    (currentModelId) => {
      expect(
        projectHermesModelState({
          availableModels: [{ modelId: "zai:glm-5-turbo", name: "GLM 5 Turbo" }],
          ...(currentModelId ? { currentModelId } : {}),
        }),
      ).toEqual({ effectiveModel: null, resolvedModelLabel: null });
    },
  );

  it("aligns the native provider separator with the inventory catalog label", () => {
    expect(
      projectHermesModelState({
        availableModels: [{ modelId: "zai:glm-5.3", name: "Z.AI · GLM · glm-5.3" }],
        currentModelId: "zai:glm-5.3",
      }),
    ).toEqual({
      effectiveModel: { id: "zai:glm-5.3" },
      resolvedModelLabel: "Z.AI / GLM / glm-5.3",
    });
  });
});

const python = ["python3", "python"].find(
  (command) =>
    spawnSync(command, ["-I", "-c", "import sys; assert sys.version_info >= (3, 9)"], {
      stdio: "ignore",
      timeout: 3000,
      windowsHide: true,
    }).status === 0,
);

describe("Hermes inventory probe reasoning effort resolution", () => {
  it.skipIf(!python)(
    "resolves explicit, profile supported/setup (including empty), and generic route efforts without remote cache warming",
    () => {
      const harness = `
import json, sys, types

explicit_calls = []

agent_pkg = types.ModuleType("agent")
reasoning_mod = types.ModuleType("agent.reasoning_effort")
reasoning_mod.OPENAI_COMPAT_WIRE_EFFORTS = ("none", "minimal", "low", "medium", "high", "xhigh", "max")

def explicit_route_efforts(slug, model, base_url, cfg):
    explicit_calls.append((slug, model, base_url))
    if slug == "custom-explicit" and model == "m1":
        return ("none", "low", "high")
    return ()

def route_supported_efforts(slug, model, api_mode=None, base_url=None):
    if slug == "openai-codex":
        return ("low", "medium", "high", "xhigh", "max")
    return reasoning_mod.OPENAI_COMPAT_WIRE_EFFORTS

reasoning_mod.explicit_route_efforts = explicit_route_efforts
reasoning_mod.route_supported_efforts = route_supported_efforts
agent_pkg.reasoning_effort = reasoning_mod
sys.modules["agent"] = agent_pkg
sys.modules["agent.reasoning_effort"] = reasoning_mod

providers_mod = types.ModuleType("providers")

class Profile:
    def __init__(self, supported=None, setup=None):
        self._supported = supported
        self.setup_reasoning_efforts = setup
    def supported_reasoning_efforts(self, model):
        return self._supported(model) if callable(self._supported) else None

google_levels = {
    "gemini-4-hydrogen": ("low", "medium", "high", "xhigh"),
    "gemini-4-neon": ("low", "medium", "high", "xhigh"),
    "gemini-4-carbon": ("low", "medium", "high"),
    "gemini-3.5-flash-lite": ("minimal", "low", "medium", "high"),
    "gemini-flash-lite-latest": ("minimal", "low", "medium", "high"),
}

profiles = {
    "google-ai-ultra": Profile(setup=lambda m: google_levels.get(m)),
    "strict-none": Profile(supported=lambda m: (), setup=lambda m: ("low", "high")),
    "strict-pair": Profile(supported=lambda m: ("low", "high")),
    "setup-none": Profile(setup=lambda m: ()),
    "custom-explicit": Profile(supported=lambda m: ("medium",)),
}
providers_mod.get_provider_profile = lambda slug: profiles.get(slug)
sys.modules["providers"] = providers_mod

cli_pkg = types.ModuleType("hermes_cli")
inv_mod = types.ModuleType("hermes_cli.inventory")
inv_mod.load_picker_context = lambda: types.SimpleNamespace(
    current_provider="google-ai-ultra",
    current_model="gemini-4-neon",
    user_providers={},
    custom_providers=[],
)
inv_mod.build_models_payload = lambda ctx, **kwargs: {
    "providers": [
        {
            "slug": "google-ai-ultra",
            "name": "Google AI Ultra plan",
            "models": [
                "gemini-4-hydrogen",
                "gemini-4-neon",
                "gemini-4-carbon",
                "gemini-3.5-flash-lite",
                "gemini-flash-lite-latest",
            ],
        },
        {"slug": "custom-explicit", "name": "Explicit", "api_url": "http://localhost:8000", "models": ["m1"]},
        {"slug": "strict-none", "name": "StrictNone", "models": ["plain"]},
        {"slug": "strict-pair", "name": "StrictPair", "models": ["m2"]},
        {"slug": "setup-none", "name": "SetupNone", "models": ["plain"]},
        {"slug": "openai-codex", "name": "Codex", "models": ["gpt-6-astra"]},
        {"slug": "openrouter", "name": "OpenRouter", "models": ["model-x"]},
        {"slug": "custom", "name": "Custom", "models": ["direct"]},
    ]
}
cfg_mod = types.ModuleType("hermes_cli.config")
cfg_mod.load_config_readonly = lambda: {}
cfg_mod.load_config = lambda: {}
prov_mod = types.ModuleType("hermes_cli.providers")
models_mod = types.ModuleType("hermes_cli.models")
main_mod = types.ModuleType("hermes_cli.main")
main_mod._has_any_provider_configured = lambda: True

cli_pkg.inventory = inv_mod
cli_pkg.config = cfg_mod
cli_pkg.providers = prov_mod
cli_pkg.models = models_mod
cli_pkg.main = main_mod
sys.modules["hermes_cli"] = cli_pkg
sys.modules["hermes_cli.inventory"] = inv_mod
sys.modules["hermes_cli.config"] = cfg_mod
sys.modules["hermes_cli.providers"] = prov_mod
sys.modules["hermes_cli.models"] = models_mod
sys.modules["hermes_cli.main"] = main_mod

exec(${JSON.stringify(INVENTORY_PROBE_SCRIPT)}, {})
print("explicit_calls=" + json.dumps(explicit_calls))
`;
      const result = spawnSync(python!, ["-I", "-c", harness], {
        encoding: "utf8",
        timeout: 10_000,
        windowsHide: true,
      });
      expect(result.status, result.stderr).toBe(0);
      const lines = result.stdout.split(/\r?\n/u);
      const inventoryLine = lines.find((line) => line.startsWith("codexhost_inventory="));
      const callsLine = lines.find((line) => line.startsWith("explicit_calls="));
      expect(inventoryLine).toBeDefined();
      const parsed = JSON.parse(inventoryLine!.slice("codexhost_inventory=".length)) as {
        models: Array<{ modelId: string; reasoningEfforts?: string[] }>;
      };
      const byId = Object.fromEntries(
        parsed.models.map((row) => [row.modelId, row.reasoningEfforts]),
      );
      expect(byId).toEqual({
        "google-ai-ultra:gemini-4-hydrogen": ["low", "medium", "high", "xhigh"],
        "google-ai-ultra:gemini-4-neon": ["low", "medium", "high", "xhigh"],
        "google-ai-ultra:gemini-4-carbon": ["low", "medium", "high"],
        "google-ai-ultra:gemini-3.5-flash-lite": ["minimal", "low", "medium", "high"],
        "google-ai-ultra:gemini-flash-lite-latest": ["minimal", "low", "medium", "high"],
        "custom-explicit:m1": ["none", "low", "high"],
        "strict-none:plain": [],
        "strict-pair:m2": ["low", "high"],
        "setup-none:plain": [],
        "openai-codex:gpt-6-astra": ["low", "medium", "high", "xhigh", "max"],
        "openrouter:model-x": ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
        "custom:direct": ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
      });
      const calls = JSON.parse(callsLine!.slice("explicit_calls=".length)) as Array<
        [string, string, string | null]
      >;
      expect(calls.some(([slug]) => slug === "custom")).toBe(false);
    },
  );
});
