import type * as ClaudeAgentSdk from "@anthropic-ai/claude-agent-sdk";

let sdk: Promise<typeof ClaudeAgentSdk> | undefined;

export function loadClaudeSdk() {
  return (sdk ??= import("@anthropic-ai/claude-agent-sdk"));
}
