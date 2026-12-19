let sdk: Promise<typeof import("@anthropic-ai/claude-agent-sdk")> | undefined;

export function loadClaudeSdk() {
  return (sdk ??= import("@anthropic-ai/claude-agent-sdk"));
}
