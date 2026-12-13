import type { HostSubagentDelegationItem } from "@codexhost/harness-adapter";
import { testSubagentConfigurationContract } from "../../../../tests/fixtures/subagent-configuration-contract.js";
import { cursorDelegation } from "../src/subagents.js";

function delegation(config: Record<string, unknown>): HostSubagentDelegationItem {
  return cursorDelegation("child", { description: "Inspect", prompt: "Check it", ...config });
}

testSubagentConfigurationContract("cursor-cli", delegation);
