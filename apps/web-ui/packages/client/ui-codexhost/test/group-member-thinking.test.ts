import { describe, expect, it } from "vitest";
import {
  harnessModelRefSchema,
  harnessThinkingOptionIdSchema,
  type GroupMemberConfigSnapshot,
  type HarnessModelCatalog,
} from "@codexhost/shared-contracts";
import type { ModelProviderGroup } from "@deepseek-ai/dsh-api-remotes/client";
import { resolveThinkingEfforts } from "../src/client/groups/GroupEditorModal.tsx";
import { resolveThinkingOptionsForSnapshot } from "../src/client/groups/GroupMemberManagement.tsx";
import { resolveRoleThinkingEfforts } from "../src/client/roles/RoleEditorDrawer.tsx";

const modelRef = (id: string) => harnessModelRefSchema.parse({ id });
const effortId = (id: string) => harnessThinkingOptionIdSchema.parse(id);

function makeSnapshot(
  catalog: HarnessModelCatalog,
  overrides: Partial<GroupMemberConfigSnapshot> = {},
): GroupMemberConfigSnapshot {
  return {
    memberId: "11111111-1111-4111-8111-111111111111",
    threadId: "thread-1",
    harnessId: "antigravity",
    catalog,
    ...overrides,
  };
}

describe("group & role thinking option scoping", () => {
  const staticCatalog: HarnessModelCatalog = {
    models: [
      { ref: modelRef("orchestrator-neon"), label: "Orchestrator (Neon)" },
      {
        ref: modelRef("gemini-3.1-pro"),
        label: "Gemini 3.1 Pro",
        supportedThinkingOptionIds: [effortId("low"), effortId("high")],
      },
    ],
    defaultModel: modelRef("orchestrator-neon"),
    thinkingOptions: [
      { id: effortId("low"), label: "Low" },
      { id: effortId("high"), label: "High" },
    ],
    defaultThinkingOptionId: effortId("high"),
  };

  it("does not fall back to catalog.thinkingOptions for models without supportedThinkingOptionIds unless scope is activeModel", () => {
    expect(
      resolveThinkingOptionsForSnapshot(
        makeSnapshot(staticCatalog, { effectiveModel: modelRef("orchestrator-neon") }),
      ),
    ).toEqual([]);

    expect(
      resolveThinkingOptionsForSnapshot(
        makeSnapshot(staticCatalog, { effectiveModel: modelRef("gemini-3.1-pro") }),
      ),
    ).toEqual([
      { id: effortId("low"), label: "Low" },
      { id: effortId("high"), label: "High" },
    ]);

    expect(
      resolveThinkingOptionsForSnapshot(
        makeSnapshot(
          { ...staticCatalog, thinkingOptionsScope: "activeModel" },
          { effectiveModel: modelRef("orchestrator-neon") },
        ),
      ),
    ).toEqual([
      { id: effortId("low"), label: "Low" },
      { id: effortId("high"), label: "High" },
    ]);

    // Explicit empty live availableThinkingOptions overrides activeModel catalog options.
    expect(
      resolveThinkingOptionsForSnapshot(
        makeSnapshot(
          { ...staticCatalog, thinkingOptionsScope: "activeModel" },
          {
            effectiveModel: modelRef("orchestrator-neon"),
            availableThinkingOptions: [],
          },
        ),
      ),
    ).toEqual([]);
  });

  it("does not borrow another model's efforts when default or chosen model has no efforts", () => {
    const group: ModelProviderGroup = {
      id: "antigravity",
      name: "Antigravity",
      models: [
        { id: "orchestrator-neon", name: "Orchestrator (Neon)" },
        {
          id: "gemini-3.1-pro",
          name: "Gemini 3.1 Pro",
          reasoning: {
            efforts: [
              { id: "low", name: "Low" },
              { id: "high", name: "High" },
            ],
            defaultEffort: "high",
          },
        },
      ],
    };

    expect(resolveThinkingEfforts(group, "")).toEqual([]);
    expect(resolveThinkingEfforts(group, "orchestrator-neon")).toEqual([]);
    expect(resolveThinkingEfforts(group, "gemini-3.1-pro")).toEqual([
      { id: "low", name: "Low" },
      { id: "high", name: "High" },
    ]);

    expect(resolveRoleThinkingEfforts(group.models, "")).toEqual([]);
    expect(resolveRoleThinkingEfforts(group.models, "orchestrator-neon")).toEqual([]);
    expect(resolveRoleThinkingEfforts(group.models, "gemini-3.1-pro")).toEqual([
      { id: "low", name: "Low" },
      { id: "high", name: "High" },
    ]);
  });
});
