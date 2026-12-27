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

/**
 * Read an official Thread's status and only its newest Turn headers without pulling
 * full Turn item payloads (multi-megabyte multimodal rollouts) across JSON-RPC stdio.
 * Falls back to `thread/read { includeTurns: true }` only when `thread/turns/list` is
 * unavailable/malformed or an ephemeral Thread requires Turn inspection.
 */
export async function readOfficialThreadWithRecentTurns(
  request: (method: string, params: JsonObject) => Promise<JsonObject>,
  threadId: string,
  options: { readonly turnLimit: number; readonly includeIdleTurns?: boolean },
): Promise<JsonObject> {
  const light = await request("thread/read", {
    threadId,
    includeTurns: false,
  });
  if (object(light.error) || !object(light.result)) return light;
  const thread = object(light.result.thread) ? light.result.thread : null;
  if (!thread) return light;
  const existingTurns = Array.isArray(thread.turns) ? thread.turns : [];
  const statusType = object(thread.status) ? thread.status.type : undefined;
  if (
    existingTurns.length > 0 ||
    statusType === undefined ||
    (statusType === "notLoaded" && options.includeIdleTurns !== true)
  ) {
    return light;
  }
  const needsRecentTurns =
    statusType === "active" ||
    statusType === "systemError" ||
    (options.includeIdleTurns === true && (statusType === "idle" || statusType === "notLoaded"));
  if (!needsRecentTurns || options.turnLimit <= 0) {
    return light;
  }
  if (thread.ephemeral === true) {
    return request("thread/read", { threadId, includeTurns: true });
  }
  const page = await request("thread/turns/list", {
    threadId,
    limit: options.turnLimit,
    sortDirection: "desc",
    itemsView: "notLoaded",
  });
  if (object(page.error)) {
    const message = typeof page.error.message === "string" ? page.error.message : "";
    if (message.includes("is not materialized yet")) {
      return light;
    }
    if (isOfficialThreadMissing(message)) {
      return page;
    }
    return request("thread/read", { threadId, includeTurns: true });
  }
  if (!object(page.result) || !Array.isArray(page.result.data)) {
    return request("thread/read", { threadId, includeTurns: true });
  }
  const descTurns = page.result.data.filter((turn): turn is JsonObject => object(turn));
  const ascTurns = descTurns.slice().reverse();
  return {
    ...light,
    result: {
      ...light.result,
      thread: {
        ...thread,
        turns: ascTurns,
      },
    },
  };
}
