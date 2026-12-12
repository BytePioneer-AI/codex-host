import { randomUUID } from "@deepseek-ai/dsh-util-crypto";
import { WATCH_SETS_LIST_METHOD } from "@codexhost/shared-contracts/constants";
import {
  watchSetsChangedEventSchema,
  watchSetsListResponseSchema,
  type WatchSetsChangedEvent,
  type WatchSetsListRequest,
  type WatchSetsListResponse,
} from "@codexhost/shared-contracts";

export class WatchSetsApiError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "WatchSetsApiError";
  }
}

/** Read-only RPC listing active and retention-window watch sets owned by a parent thread. */
export async function listWatchSets(
  request: WatchSetsListRequest,
  signal?: AbortSignal,
): Promise<WatchSetsListResponse> {
  const response = await fetch(`api/${WATCH_SETS_LIST_METHOD}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      type: "client-request",
      rpcId: randomUUID(),
      method: WATCH_SETS_LIST_METHOD,
      payload: { args: request },
    }),
    ...(signal === undefined ? {} : { signal }),
  });

  if (!response.ok) {
    const status = response.status;
    const code =
      status === 401 || status === 403
        ? "gateway/access-denied"
        : status === 408 || status === 429 || status >= 500
          ? "gateway/http"
          : "gateway/http-error";
    throw new WatchSetsApiError(`HTTP ${String(status)}`, code);
  }

  const envelope = (await response.json()) as {
    result?:
      | { ok: true; value: unknown }
      | { ok: false; error: { message: string; code: string; details?: unknown } };
  };

  if (!envelope.result) {
    throw new WatchSetsApiError("Invalid watch-sets RPC envelope.", "gateway/invalid-response");
  }
  if (!envelope.result.ok) {
    const { message, code, details } = envelope.result.error;
    throw new WatchSetsApiError(message, code, details);
  }

  return watchSetsListResponseSchema.parse(envelope.result.value);
}

/** Parse a `WATCH_SETS_CHANGED_EVENT` payload; undefined payloads act as a broadcast refresh. */
export function parseWatchSetsChangedEvent(raw: unknown): WatchSetsChangedEvent | undefined {
  if (raw === undefined || raw === null) return {};
  const parsed = watchSetsChangedEventSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}
