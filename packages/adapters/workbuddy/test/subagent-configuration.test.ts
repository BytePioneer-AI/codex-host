import type { HostSubagentDelegationItem } from "@codexhost/harness-adapter";
import { snapshotFromHistory } from "@codexhost/adapter-codebuddy";
import { nativeSessionRefSchema } from "@codexhost/shared-contracts";
import { testSubagentConfigurationContract } from "../../../../tests/fixtures/subagent-configuration-contract.js";
import { WORKBUDDY_RUNTIME_PROFILE } from "../src/common.js";

function delegation(config: Record<string, unknown>): HostSubagentDelegationItem {
  const rows = [
    { id: "user", type: "message", role: "user", content: "delegate" },
    {
      id: "call",
      parentId: "user",
      type: "function_call",
      callId: "spawn",
      name: "Agent",
      arguments: JSON.stringify({ description: "Inspect", prompt: "Check it", ...config }),
    },
    {
      id: "result",
      parentId: "call",
      type: "function_call_result",
      callId: "spawn",
      status: "completed",
      output: { type: "text", text: "Done" },
      providerData: { toolResult: { subAgent: { sessionId: "agent-child" } } },
    },
  ];
  const snapshot = snapshotFromHistory(
    rows.map((row) => JSON.stringify(row)).join("\n"),
    nativeSessionRefSchema.parse({
      harnessId: "workbuddy",
      nativeSessionId: "parent",
      formatVersion: 1,
    }),
    "/workspace",
    WORKBUDDY_RUNTIME_PROFILE,
  );
  const item = snapshot.turns[0]?.items[0]?.item;
  if (item?.type !== "subagentDelegation") throw new Error("Expected WorkBuddy delegation");
  return item;
}

testSubagentConfigurationContract("workbuddy", delegation);
