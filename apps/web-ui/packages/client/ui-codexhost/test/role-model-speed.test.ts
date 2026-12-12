import type { ModelProviderGroup } from "@deepseek-ai/dsh-api-remotes/client";
import { roleModelToSelectionKey, selectionKeyToRoleModel } from "@codexhost/shared-contracts";
import { describe, expect, it } from "vitest";
import {
  composeRoleModelKey,
  roleBaseModels,
  roleModelDisplayLabel,
  splitRoleModelKey,
  type RoleModelSpeed,
} from "../src/client/roles/role-model-speed.ts";

const TIER = "\u001f";
const models: ModelProviderGroup["models"] = [
  {
    id: "gpt-5.4",
    name: "GPT-5.4",
    fastModel: `gpt-5.4${TIER}priority`,
    ultrafastModel: `gpt-5.4${TIER}ultrafast`,
  },
  { id: `gpt-5.4${TIER}ultrafast`, name: "GPT-5.4 Ultrafast" },
  { id: "pi-model", name: "Pi Model", fastModel: "pi-model-fast" },
  { id: "plain", name: "Plain" },
];

describe("role model speed", () => {
  it.each<[string, string, RoleModelSpeed, string]>([
    ["gpt-5.4", "gpt-5.4", "standard", "GPT-5.4"],
    ["gpt-5.4~fast", "gpt-5.4", "fast", "GPT-5.4 · Fast"],
    ["gpt-5.4~ultrafast", "gpt-5.4", "ultrafast", "GPT-5.4 · Ultrafast"],
    ["pi-model-fast", "pi-model", "fast", "Pi Model · Fast"],
    ["plain", "plain", "standard", "Plain"],
  ])("round-trips the saved Role model %s", (saved, baseKey, speed, label) => {
    const key = roleModelToSelectionKey(saved);
    expect(splitRoleModelKey(models, key)).toEqual({ baseKey, speed });
    expect(roleModelDisplayLabel(models, key)).toBe(label);
    expect(selectionKeyToRoleModel(composeRoleModelKey(models, { baseKey, speed }))).toBe(saved);
  });

  it("keeps the speed of a tiered model missing from the catalog", () => {
    const key = roleModelToSelectionKey("retired~fast");
    expect(splitRoleModelKey(models, key)).toEqual({ baseKey: "retired", speed: "fast" });
    expect(roleModelDisplayLabel(models, key)).toBeUndefined();
    expect(
      selectionKeyToRoleModel(composeRoleModelKey(models, { baseKey: "retired", speed: "fast" })),
    ).toBe("retired~fast");
  });

  it("offers Ultrafast rows only through the speed control", () => {
    expect(roleBaseModels(models).map((model) => model.id)).toEqual([
      "gpt-5.4",
      "pi-model",
      "plain",
    ]);
  });
});
