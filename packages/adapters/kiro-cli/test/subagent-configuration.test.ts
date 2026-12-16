import { expect, it } from "vitest";
import type { HostSubagentDelegationItem } from "@codexhost/harness-adapter";
import { nativeSessionRefSchema, nativeTurnRefSchema } from "@codexhost/shared-contracts";
import { testSubagentConfigurationContract } from "../../../../tests/fixtures/subagent-configuration-contract.js";
import { KiroAdapter } from "../src/kiro-adapter.js";
import { projectKiroToolCall } from "../src/projection.js";
import { kiroChildSnapshot } from "../src/subagents.js";

function delegation(config: Record<string, unknown>): HostSubagentDelegationItem {
  return projectKiroToolCall("call", {
    toolCallId: "call",
    status: "in_progress",
    rawInput: { prompt: "Check it", name: "Inspect", ...config },
    metadata: { kiro: { kind: "agent-subtask", agentSubtaskId: "child" } },
  }) as HostSubagentDelegationItem;
}

testSubagentConfigurationContract("kiro-cli", delegation);

it("materializes summary-only Kiro child history scoped to its verified parent", async () => {
  const item = delegation({ model: "native-child", reasoningEffort: "low" });
  const child = item.subagents[0];
  if (!child) throw new Error("Expected Kiro child");
  child.status = "completed";
  child.resultSummary = "Inspection complete";
  const adapter = new KiroAdapter(
    {},
    {
      locateSession: async (_input, sessionId) =>
        sessionId === "parent"
          ? {
              sessionDirectory: "/not-read",
              sessionMeta: { id: "parent", workspacePaths: ["/workspace"] },
              cwd: "/workspace",
            }
          : null,
      readSnapshot: async () => ({
        turns: [
          {
            nativeTurnRef: nativeTurnRefSchema.parse({
              harnessId: "kiro-cli",
              nativeSessionId: "parent",
              nativeTurnKey: "turn",
              formatVersion: 1,
            }),
            input: [],
            items: [{ item, outcome: { status: "succeeded" } }],
            outcome: { status: "succeeded" },
          },
        ],
      }),
    },
  );
  const parent = nativeSessionRefSchema.parse({
    harnessId: "kiro-cli",
    nativeSessionId: "parent",
    formatVersion: 1,
  });
  const snapshot = await adapter.subagents.readSnapshot({
    parent,
    nativeSubagentId: "child",
    cwd: "/workspace",
  });
  expect(snapshot).toMatchObject({
    ok: true,
    value: {
      turns: [
        {
          input: [{ text: "Check it" }],
          items: [{ item: { type: "agentMessage", text: "Inspection complete" } }],
          outcome: { status: "succeeded" },
        },
      ],
    },
  });
  expect(
    await adapter.subagents.readSnapshot({
      parent,
      nativeSubagentId: "unrelated-child",
      cwd: "/workspace",
    }),
  ).toMatchObject({ ok: false });
  expect(() => kiroChildSnapshot("parent", item, "unrelated-child")).toThrow("does not belong");
  child.status = "running";
  expect(kiroChildSnapshot("parent", item, "child").turns[0]?.outcome).toMatchObject({
    status: "unknown",
  });
  await adapter.close();
});

it("prefers Kiro's observed task metadata over requested input configuration", () => {
  const item = projectKiroToolCall("call", {
    toolCallId: "call",
    rawInput: { model: "requested", thinking: "high" },
    metadata: {
      kiro: {
        kind: "agent-subtask",
        agentSubtaskId: "child",
        model: "observed",
        reasoningEffort: "low",
      },
    },
  });
  expect(item).toMatchObject({ subagents: [{ model: "observed", reasoningEffort: "low" }] });
});
