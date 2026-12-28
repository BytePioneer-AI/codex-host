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

it("does not smear activeModel Extra/xhigh onto Antigravity models capped at High or without thinking", () => {
  const inspection = harnessInspectionSchema.parse({
    status: "ready",
    catalog: {
      models: [
        {
          ref: { id: "gemini-4-neon" },
          label: "Gemini Neon",
          supportedThinkingOptionIds: ["low", "medium", "high", "xhigh"],
        },
        {
          ref: { id: "gemini-4-carbon" },
          label: "Gemini Carbon",
          supportedThinkingOptionIds: ["low", "medium", "high"],
        },
        {
          ref: { id: "gemini-pro-orchestrator-neon" },
          label: "Orchestrator (Neon)",
          supportedThinkingOptionIds: [],
        },
        {
          ref: { id: "custom-proxy" },
          label: "Custom Proxy",
        },
      ],
      defaultModel: { id: "gemini-4-neon" },
      thinkingOptions: [
        { id: "low", label: "Low" },
        { id: "medium", label: "Medium" },
        { id: "high", label: "High" },
        { id: "xhigh", label: "XHigh" },
      ],
      defaultThinkingOptionId: "xhigh",
      thinkingOptionsScope: "activeModel",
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
  const group = groupOf("antigravity", "Antigravity", inspection);
  const neon = group.models.find((m) => m.id === "gemini-4-neon");
  const carbon = group.models.find((m) => m.id === "gemini-4-carbon");
  const orchestrator = group.models.find((m) => m.id === "gemini-pro-orchestrator-neon");
  const proxy = group.models.find((m) => m.id === "custom-proxy");

  assert.deepEqual(neon?.reasoning, {
    efforts: [
      { id: "low", name: "Low" },
      { id: "medium", name: "Medium" },
      { id: "high", name: "High" },
      { id: "xhigh", name: "XHigh" },
    ],
    defaultEffort: "xhigh",
  });
  assert.deepEqual(carbon?.reasoning, {
    efforts: [
      { id: "low", name: "Low" },
      { id: "medium", name: "Medium" },
      { id: "high", name: "High" },
    ],
  });
  assert.equal(orchestrator?.reasoning, undefined);
  assert.deepEqual(proxy?.reasoning, {
    efforts: [
      { id: "low", name: "Low" },
      { id: "medium", name: "Medium" },
      { id: "high", name: "High" },
      { id: "xhigh", name: "XHigh" },
    ],
    defaultEffort: "xhigh",
  });
});
