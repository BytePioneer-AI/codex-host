import type { JsonRpcRequest, JsonValue } from "@codexhost/protocol-core";
import {
  jsonValueSchema,
  updateCheckParamsSchema,
  updateCheckResultSchema,
  updateEmptyParamsSchema,
  updateReleaseHistoryParamsSchema,
  updateReleaseHistoryResultSchema,
  updateStartResultSchema,
  updateStatusResultSchema,
} from "@codexhost/shared-contracts";
import { formatUpdateError } from "@codexhost/update-manager";

import { rpcEnvelope, rpcError } from "./desktop-rpc.js";
import type { HostUpdateCoordinator } from "./update-coordinator.js";

/** Dispatches `codexhost/update/*` RPC requests against the local update coordinator. */
export async function handleHostUpdateRequest(
  coordinator: HostUpdateCoordinator | undefined,
  request: JsonRpcRequest,
  runningThreadCount: () => number,
): Promise<JsonValue> {
  const rawParams = request.params === undefined ? {} : request.params;
  if (request.method === "codexhost/update/check") {
    const params = updateCheckParamsSchema.safeParse(rawParams);
    if (!params.success) return rpcError(request, -32602, "Invalid update check params");
    if (!coordinator) return rpcEnvelope(request, { result: null });
    try {
      const checked = await coordinator.check({ force: params.data.force === true });
      const runningTaskCount = checked.runningTaskCount ?? runningThreadCount();
      const result = updateCheckResultSchema.parse({
        ...checked,
        releaseNotesUrl: checked.releaseNotesUrl || null,
        ...(runningTaskCount > 0 ? { runningTaskCount } : {}),
      });
      return rpcEnvelope(request, { result: jsonValueSchema.parse(result) });
    } catch (error) {
      return rpcError(
        request,
        -32091,
        formatUpdateError(error, { fallback: "Update operation failed" }),
      );
    }
  }
  if (request.method === "codexhost/update/releases") {
    const params = updateReleaseHistoryParamsSchema.safeParse(rawParams);
    if (!params.success) return rpcError(request, -32602, "Invalid release history params");
    if (!coordinator?.releases) {
      const empty = updateReleaseHistoryResultSchema.parse({
        releases: [],
        fetchedAt: null,
        degraded: true,
      });
      return rpcEnvelope(request, { result: jsonValueSchema.parse(empty) });
    }
    try {
      const history = await coordinator.releases({
        ...(params.data.force !== undefined ? { force: params.data.force } : {}),
        ...(params.data.limit !== undefined ? { limit: params.data.limit } : {}),
      });
      const result = updateReleaseHistoryResultSchema.parse(history);
      return rpcEnvelope(request, { result: jsonValueSchema.parse(result) });
    } catch (error) {
      return rpcError(
        request,
        -32091,
        formatUpdateError(error, { fallback: "Release history request failed" }),
      );
    }
  }
  const params = updateEmptyParamsSchema.safeParse(rawParams);
  if (!params.success) return rpcError(request, -32602, "Update params must be empty");
  if (!coordinator) return rpcError(request, -32090, "Application updates are unavailable");
  try {
    if (request.method === "codexhost/update/status") {
      const result = updateStatusResultSchema.parse(await coordinator.status());
      return rpcEnvelope(request, { result: jsonValueSchema.parse(result) });
    }
    const result = updateStartResultSchema.parse(await coordinator.start());
    return rpcEnvelope(request, { result: jsonValueSchema.parse(result) });
  } catch (error) {
    return rpcError(
      request,
      -32091,
      formatUpdateError(error, { fallback: "Update operation failed" }),
    );
  }
}
