import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

import { harnessModelRefSchema } from "@codexhost/shared-contracts";
import { readMenu } from "../src/desktop-hub.js";
import { DesktopModels } from "../src/model-catalog.js";

function hub(levels: string[]) {
  const family = (displayName: string, options: string[]) => ({
    displayName,
    supportedThinkingLevels: options.map((thinkingSuffix) => ({
      thinkingSuffix,
      thinkingDisplayName: thinkingSuffix,
    })),
  });
  return {
    clientModelConfigs: [
      ...levels.map((level) => "neon-" + level + "-effort"),
      "carbon-high",
      "gemini-pro-orchestrator-neon",
      "gemini-pro-orchestrator",
    ].map((modelId) => ({
      modelId,
      label: modelId,
      modelOrAlias: { model: "MODEL_" + modelId.toUpperCase().replaceAll("-", "_") },
    })),
    groupedModels: { neon: family("Neon", levels), carbon: family("Carbon", ["high"]) },
    orchestratorModelRoles: { orchestrators: ["neon", "carbon"], executors: ["neon"] },
  };
}

it("restores the second saved coordinator as the single Desktop Orchestrator", async () => {
  const home = await mkdtemp(join(tmpdir(), "codexhost-menu-"));
  try {
    const dir = join(home, ".gemini", "antigravity");
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "antigravity_state.pbtxt"),
      "last_selected_agent_model: MODEL_GEMINI_PRO_ORCHESTRATOR\n",
    );
    const { menu, requestedModel } = await readMenu(home, async () => hub(["high"]));
    const models = new DesktopModels(menu);
    expect(models.catalog.defaultModel).toEqual({ id: "orchestrator" });
    expect(models.resolve()?.planner).toBe("neon-high-effort");
    expect(requestedModel).toBe("MODEL_GEMINI_PRO_ORCHESTRATOR_NEON");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it.each([
  { levels: ["low", "high", "xhigh"], expected: "high" },
  { levels: ["low", "medium", "xhigh"], expected: "xhigh" },
])("prefers $expected in the first available Desktop role family", async ({ levels, expected }) => {
  const { menu, executor } = await readMenu(process.cwd(), async () => hub(levels));
  const models = new DesktopModels(menu);
  const ref = harnessModelRefSchema.parse({ id: "orchestrator" });
  expect(models.resolve(ref)?.planner).toBe("neon-" + expected + "-effort");
  expect(executor).toBe("MODEL_NEON_" + expected.toUpperCase() + "_EFFORT");
});

it.each(["empty flags", "offline"])(
  "retains ordinary models with %s role discovery",
  async (mode) => {
    const { clientModelConfigs, groupedModels } = hub(["high"]);
    const { menu } = await readMenu(process.cwd(), async (method) => {
      if (method === "GetCascadeModelConfigData") return { clientModelConfigs, groupedModels };
      if (mode === "offline") throw Error("Mendel unavailable");
      return { experimentConfig: {} };
    });
    const models = new DesktopModels(menu);
    expect(models.catalog).toMatchObject({
      partial: true,
      models: [{ ref: { id: "neon" } }, { ref: { id: "carbon" } }],
    });
    expect(models.resolve()?.id).toBe("neon-high-effort");
  },
);

it("also recognizes High from a Sidecar that supplied only planner IDs", () => {
  const models = new DesktopModels({
    selected: "orchestrator",
    rows: ["low", "high"].map((level) => ({
      base: "orchestrator",
      label: "Orchestrator",
      id: "orchestrator",
      level: "neon-" + level + "-effort",
      effort: "Neon " + level,
    })),
  });
  expect(models.resolve()?.planner).toBe("neon-high-effort");
});
