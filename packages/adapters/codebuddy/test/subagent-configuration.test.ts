import type { HostSubagentDelegationItem } from "@codexhost/harness-adapter";
import { testSubagentConfigurationContract } from "../../../../tests/fixtures/subagent-configuration-contract.js";
import { codeBuddyDelegation } from "../src/subagent-tool.js";

function delegation(config: Record<string, unknown>): HostSubagentDelegationItem {
  return codeBuddyDelegation(
    "call",
    { description: "Inspect", prompt: "Check it", ...config },
    "running",
    "agent-child",
  );
}

testSubagentConfigurationContract("codebuddy", delegation);
