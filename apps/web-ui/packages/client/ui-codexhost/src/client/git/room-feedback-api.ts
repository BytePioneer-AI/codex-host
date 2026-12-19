/** Local room feedback RPC through the existing Host gateway. */
import { callHostRpc, HostRpcError } from "../api.ts";
import {
  ROOM_FEEDBACK_METHOD,
  roomFeedbackParamsSchema,
  roomFeedbackResultSchema,
  type RoomFeedbackParams,
  type RoomFeedbackResult,
} from "@codexhost/shared-contracts";

const PREVIEW_TIMEOUT_MS = 20_000;
const SEND_TIMEOUT_MS = 30_000;

export async function callRoomFeedback(params: RoomFeedbackParams): Promise<RoomFeedbackResult> {
  const parsed = roomFeedbackParamsSchema.parse(params);
  const timeoutMs = parsed.action === "preview" ? PREVIEW_TIMEOUT_MS : SEND_TIMEOUT_MS;
  const value = await callHostRpc<unknown>(
    ROOM_FEEDBACK_METHOD,
    parsed as Record<string, unknown>,
    AbortSignal.timeout(timeoutMs),
    "Room feedback request failed",
    "high",
  );
  return roomFeedbackResultSchema.parse(value);
}

export function isRoomFeedbackUnsupportedError(error: unknown): boolean {
  if (error instanceof HostRpcError) {
    if (error.code === -32601 || error.code === 404) return true;
    if (/not found|method unavailable|unknown method|HTTP 404/iu.test(error.message)) return true;
  }
  return false;
}
