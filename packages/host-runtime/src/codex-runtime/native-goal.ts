import type { JsonObject } from "@codexhost/protocol-core";
import {
  nativeCodexGoalRequestSchema,
  nativeCodexGoalResultSchema,
} from "@codexhost/shared-contracts";
import type { NativeClientReply } from "../native-client-channel.js";

function goalError(message: string, code = -32602): NativeClientReply {
  return { error: { code, message } };
}

function isEditableThread(value: unknown, threadId: string) {
  if (!value || typeof value !== "object" || !("thread" in value)) return false;
  const thread = value.thread as Record<string, unknown> | null;
  return (
    thread?.id === threadId &&
    !thread.parentThreadId &&
    thread.canAcceptDirectInput !== false &&
    thread.ephemeral !== true &&
    thread.archived !== true &&
    !(typeof thread.path === "string" && /[\\/]archived_sessions[\\/][^\\/]+$/u.test(thread.path))
  );
}

export async function requestNativeGoal(
  params: JsonObject,
  request: (method: string, params: JsonObject) => Promise<NativeClientReply>,
  resume: (threadId: string) => Promise<NativeClientReply>,
): Promise<NativeClientReply> {
  const input = nativeCodexGoalRequestSchema.safeParse(params);
  if (!input.success)
    return goalError(
      input.error.issues.find((issue) => issue.code === "custom")?.message ??
        "Invalid Codex goal parameters",
    );
  const { threadId, action } = input.data;
  if (action !== "get") {
    // Native thread/read exposes the archived rollout path even when it omits an archive flag.
    const read = await request("thread/read", { threadId, includeTurns: false });
    if ("error" in read) return read;
    if (!isEditableThread(read.result, threadId))
      return goalError("Goal changes require a saved, editable Codex Thread.", -32078);
  }
  const current = await request("thread/goal/get", { threadId });
  if ("error" in current) return current;
  const parsed = nativeCodexGoalResultSchema.safeParse(current.result);
  if (!parsed.success || (parsed.data.goal && parsed.data.goal.threadId !== threadId))
    return goalError("Codex returned an invalid goal snapshot", -32603);
  if (action === "get") return { result: parsed.data };
  const goal = parsed.data.goal;
  if (action === "create" && goal && goal.status !== "complete")
    return goalError("A goal already exists. Use /goal edit <objective> or /goal clear.");
  if (!goal && action !== "create" && action !== "clear")
    return goalError("No goal is set for this Thread.");

  const base = { threadId, origin: "user" };
  if (action === "create" || action === "resume") {
    const opened = await resume(threadId);
    if ("error" in opened) return opened;
  }
  if (action === "clear" || (action === "create" && goal)) {
    const reply = await request("thread/goal/clear", base);
    if ("error" in reply) return reply;
    if (!(
      typeof reply.result === "object" &&
      reply.result &&
      "cleared" in reply.result &&
      typeof reply.result.cleared === "boolean"
    ))
      return goalError("Codex did not confirm the goal was cleared. Read /goal to check.", -32603);
    if (action === "clear") return { result: { goal: null } };
  }
  const reply = await request("thread/goal/set", {
    ...base,
    ...("objective" in input.data ? { objective: input.data.objective } : {}),
    status:
      action === "pause"
        ? "paused"
        : action === "edit" && goal && goal.status !== "complete" && goal.status !== "budgetLimited"
          ? goal.status
          : "active",
  });
  if ("error" in reply) return reply;
  const applied = nativeCodexGoalResultSchema.safeParse(reply.result);
  if (!applied.success || applied.data.goal?.threadId !== threadId)
    return goalError("Codex did not confirm the goal update. Read /goal to check.", -32603);
  return { result: applied.data };
}
