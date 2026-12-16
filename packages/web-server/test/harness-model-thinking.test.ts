import assert from "node:assert/strict";
import { it } from "node:test";
import { harnessInspectionSchema } from "@codexhost/shared-contracts";
import { groupOf } from "../src/harnesses.ts";

it("does not offer other Models' Thinking options for a complete catalog", () => {
  for (const scope of [undefined, "catalog", "activeModel"] as const) {
    const inspection = harnessInspectionSchema.parse({
      status: "ready",
      catalog: {
        models: [
          { ref: { id: "auto" }, label: "Auto" },
          { ref: { id: "fixed" }, label: "Fixed", supportedThinkingOptionIds: [] },
          { ref: { id: "tunable" }, label: "Tunable", supportedThinkingOptionIds: ["high"] },
        ],
        thinkingOptions: [
          { id: "low", label: "Low" },
          { id: "high", label: "High" },
        ],
        defaultThinkingOptionId: "high",
        thinkingOptionsScope: scope,
      },
      capabilities: {
        configuration: {
          selectModel: true,
          selectThinkingOption: true,
          selectPermissionMode: false,
        },
        history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
      },
    });
    assert.equal(inspection.status, "ready");
    const [auto, fixed, tunable] = groupOf("example", "Example", inspection).models;
    assert.deepEqual(
      auto?.reasoning,
      scope === "activeModel"
        ? {
            efforts: [
              { id: "low", name: "Low" },
              { id: "high", name: "High" },
            ],
            defaultEffort: "high",
          }
        : undefined,
    );
    assert.equal(fixed?.reasoning, undefined);
    assert.deepEqual(tunable?.reasoning, {
      efforts: [{ id: "high", name: "High" }],
      defaultEffort: "high",
    });
  }
});
