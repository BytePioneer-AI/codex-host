import type { HostSubagentDelegationItem } from "@codexhost/harness-adapter";
import { hostItemIdSchema } from "@codexhost/shared-contracts";
import { testSubagentConfigurationContract } from "../../../../tests/fixtures/subagent-configuration-contract.js";
import { subagent } from "../src/projection.js";

function delegation(config: Record<string, unknown>): HostSubagentDelegationItem {
  const child = subagent(
    { childSessionId: "child" },
    { description: "Inspect", ...config },
    "Task",
  );
  if (!child) throw new Error("Expected child");
  return {
    type: "subagentDelegation",
    itemId: hostItemIdSchema.parse("call"),
    operation: "spawn",
    prompt: "Check it",
    subagents: [child],
  };
}

testSubagentConfigurationContract("zcode", delegation);
