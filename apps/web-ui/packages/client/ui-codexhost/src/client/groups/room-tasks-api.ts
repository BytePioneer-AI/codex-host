/** Local room Tasks RPC through the existing Host gateway. */
import { callHostRpc, HostRpcError } from "../api.ts";
import {
  ROOM_TASKS_METHOD,
  roomTasksParamsSchema,
  roomTasksResultSchema,
  type RoomTasksParams,
  type RoomTasksResult,
} from "@codexhost/shared-contracts";

const LIST_TIMEOUT_MS = 15_000;
const ACTION_TIMEOUT_MS = 30_000;

export async function callRoomTasks(params: RoomTasksParams): Promise<RoomTasksResult> {
  const parsed = roomTasksParamsSchema.parse(params);
  const timeoutMs =
    parsed.action === "list" || parsed.action === "refresh" ? LIST_TIMEOUT_MS : ACTION_TIMEOUT_MS;
  const value = await callHostRpc<unknown>(
    ROOM_TASKS_METHOD,
    parsed as Record<string, unknown>,
    AbortSignal.timeout(timeoutMs),
    "Room tasks request failed",
    parsed.action === "list" ? "low" : "high",
  );
  return roomTasksResultSchema.parse(value);
}

export function isRoomTasksUnsupportedError(error: unknown): boolean {
  if (error instanceof HostRpcError) {
    if (error.code === -32601 || error.code === 404) return true;
    if (/not found|method unavailable|unknown method|HTTP 404/iu.test(error.message)) return true;
  }
  return false;
}
