import { isRecord } from "./collab-tool-normalize.ts";
import { requestOf } from "./store.ts";
import { RpcError } from "./transport.ts";

/** Route and validate the same request, including legacy Typert envelopes. */
export function relatedThreadRequestOf(args: unknown): Record<string, unknown> {
  const request = isRecord(args) ? requestOf<unknown>(args) : undefined;
  if (!isRecord(request)) {
    throw new RpcError("related-thread/invalid-request", "Invalid related Thread request.");
  }
  return request;
}
