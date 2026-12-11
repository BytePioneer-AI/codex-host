import type { JsonObject } from "@codexhost/protocol-core";
import { openNativeRollout } from "./native-rollout.js";

/** Older native histories have only the JSONL envelope timestamp on their terminal event. */
export async function nativeHandoffTurnTimes(
  codexHome: string,
  threadId: string,
  rolloutPath: unknown,
  turns: JsonObject[],
  cutoffMs?: number,
): Promise<JsonObject[]> {
  const missing = new Set(
    turns
      .filter(
        (turn) =>
          typeof turn.completedAtMs !== "number" &&
          (typeof turn.completedAt !== "number" ||
            turn.completedAt === Math.floor((cutoffMs ?? -1000) / 1000)),
      )
      .map((turn) => turn.id),
  );
  if (!missing.size || typeof rolloutPath !== "string") return turns;
  const times = new Map<string, number>();
  try {
    const rollout = await openNativeRollout(codexHome, threadId, rolloutPath);
    if (!rollout) return turns;
    try {
      for await (const line of rollout.file.readLines({
        start: rollout.bodyOffset,
        autoClose: false,
      })) {
        if (!line.includes('"task_complete"') && !line.includes('"turn_aborted"')) continue;
        const row = JSON.parse(line);
        const payload = row?.payload;
        if (
          row?.type !== "event_msg" ||
          (payload?.type !== "task_complete" && payload?.type !== "turn_aborted") ||
          !missing.has(payload.turn_id)
        )
          continue;
        const ms = Date.parse(row.timestamp);
        if (Number.isSafeInteger(ms)) times.set(payload.turn_id, ms);
      }
    } finally {
      await rollout.file.close();
    }
  } catch {
    // Partial or inaccessible rollouts leave unproven times for the boundary check.
  }
  return turns.map((turn) => {
    const time = typeof turn.id === "string" ? times.get(turn.id) : undefined;
    return time === undefined ? turn : { ...turn, completedAtMs: time };
  });
}
