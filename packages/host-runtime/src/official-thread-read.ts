import type { JsonObject } from "@codexhost/protocol-core";

/** Native Codex uses descriptive JSON-RPC errors for missing Threads. */
export function isOfficialThreadMissing(message: unknown): boolean {
  return (
    typeof message === "string" &&
    /no rollout found for thread id|thread not found|invalid thread id/i.test(message)
  );
}

const object = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// Aborted preparation can leave a Turn without the initial developer context.
export async function hasCompletedOfficialTurn(
  request: (method: string, params: JsonObject) => Promise<JsonObject>,
  threadId: string,
): Promise<boolean> {
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const { result } = await request("thread/turns/list", {
      threadId,
      limit: 20,
      sortDirection: "asc",
      itemsView: "notLoaded",
      ...(cursor ? { cursor } : {}),
    });
    if (!object(result) || !Array.isArray(result.data))
      throw new Error("Could not verify native Role Thread history");
    for (const turn of result.data) {
      const status = object(turn) ? turn.status : undefined;
      if (status === "completed") return true;
      if (status !== "interrupted" && status !== "failed" && status !== "inProgress")
        throw new Error("Invalid native Role Turn status");
    }
    if (result.nextCursor == null) return false;
    if (typeof result.nextCursor !== "string" || !result.nextCursor || seen.has(result.nextCursor))
      throw new Error("Invalid native Role history cursor");
    cursor = result.nextCursor;
    seen.add(cursor);
  }
}
