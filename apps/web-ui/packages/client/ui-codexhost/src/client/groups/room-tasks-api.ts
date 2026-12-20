/** Local room Tasks RPC through the existing Host gateway. */
import { callHostRpc } from "../api.ts";
import {
  ROOM_TASKS_METHOD,
  roomTasksParamsSchema,
  roomTasksResultSchema,
  type RoomTasksParams,
  type RoomTasksResult,
} from "@codexhost/shared-contracts";
import { classifyRoomTasksFailure } from "./room-tasks-model.ts";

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
  return classifyRoomTasksFailure(error) === "unsupported";
}
