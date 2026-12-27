export * from "@codexhost/session-runtime/usage-projection";

const subagentInspectUnsupported = new WeakSet<object>();

function isInvalidUsageInspectParamsError(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "code" in error && error.code === -32602) {
    return true;
  }
  return error instanceof Error && error.message.includes("Invalid Thread Usage inspection params");
}

/**
 * Requests `codexhost/thread/usage/inspect` with `includeSubagents: true`, falling back once to
 * legacy params when talking to an older Host that strictly rejects the optional field.
 */
export async function inspectThreadUsageWithSubagents(
  requester: { request(method: string, params: Record<string, unknown>): Promise<unknown> },
  threadId: string,
): Promise<unknown> {
  if (subagentInspectUnsupported.has(requester)) {
    return requester.request("codexhost/thread/usage/inspect", { threadId });
  }
  try {
    return await requester.request("codexhost/thread/usage/inspect", {
      threadId,
      includeSubagents: true,
    });
  } catch (error) {
    if (!isInvalidUsageInspectParamsError(error)) throw error;
    const fallback = await requester.request("codexhost/thread/usage/inspect", { threadId });
    subagentInspectUnsupported.add(requester);
    return fallback;
  }
}
