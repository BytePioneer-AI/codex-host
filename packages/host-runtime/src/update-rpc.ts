import os from "node:os";
import path from "node:path";

import { HarnessPreferencesStore } from "@codexhost/harness-plugin-files";
import type { JsonRpcRequest, JsonValue } from "@codexhost/protocol-core";
import {
  REMOTE_SSH_SETUP_METHOD,
  REMOTE_UPDATE_METHOD,
  RUNTIME_STATUS_METHOD,
  UPDATE_CANCEL_RESTART_WHEN_IDLE_METHOD,
  UPDATE_PREFERENCES_GET_METHOD,
  UPDATE_PREFERENCES_SET_METHOD,
  UPDATE_RECOVERY_DISMISS_METHOD,
  UPDATE_RECOVERY_GET_METHOD,
  UPDATE_RESTART_WHEN_IDLE_METHOD,
  jsonValueSchema,
  remoteSshSetupParamsSchema,
  remoteUpdateParamsSchema,
  updateCancelRestartWhenIdleParamsSchema,
  updateCancelRestartWhenIdleResultSchema,
  updateCheckParamsSchema,
  updateCheckResultSchema,
  updateEmptyParamsSchema,
  updatePreferencesSchema,
  updatePreferencesSetParamsSchema,
  updateRecoveryDismissResultSchema,
  updateRecoveryStateSchema,
  updateReleaseHistoryParamsSchema,
  updateReleaseHistoryResultSchema,
  updateRestartWhenIdleParamsSchema,
  updateRestartWhenIdleResultSchema,
  updateStartParamsSchema,
  updateStartResultSchema,
  updateStatusResultSchema,
  type HarnessPreferenceSnapshot,
  type UpdateRecoveryDismissResult,
  type UpdateRecoveryState,
  type UpdateRunningTask,
} from "@codexhost/shared-contracts";
import { formatUpdateError } from "@codexhost/update-manager";

import { errorMessage, rpcEnvelope, rpcError } from "./desktop-rpc.js";
import type { RuntimeMaintenance } from "./runtime-maintenance.js";
import type { HostUpdateCoordinator } from "./update-coordinator.js";

/** Returns true for remote runtime version management and SSH setup RPC methods. */
export function isRuntimeMaintenanceMethod(method: string): boolean {
  return (
    method === RUNTIME_STATUS_METHOD ||
    method === REMOTE_UPDATE_METHOD ||
    method === REMOTE_SSH_SETUP_METHOD
  );
}

/** Dispatches remote runtime status, update, and SSH setup RPC requests. */
export async function handleRuntimeMaintenanceRequest(
  maintenance: RuntimeMaintenance | undefined,
  request: JsonRpcRequest,
): Promise<JsonValue> {
  try {
    if (!maintenance) throw new Error("Runtime version management is unavailable in this build");
    const result =
      request.method === RUNTIME_STATUS_METHOD
        ? await maintenance.status()
        : request.method === REMOTE_SSH_SETUP_METHOD
          ? await maintenance.setupSsh(remoteSshSetupParamsSchema.parse(request.params))
          : await maintenance.start(remoteUpdateParamsSchema.parse(request.params).version);
    return rpcEnvelope(request, { result: jsonValueSchema.parse(result) });
  } catch (error) {
    return rpcError(request, -32090, errorMessage(error));
  }
}

/** Resolves the persisted background staging preference from the shared Host preferences store. */
export async function readUpdateBackgroundStagingPreference(
  environment: NodeJS.ProcessEnv,
): Promise<boolean> {
  const directory = path.resolve(
    environment.CODEXHOST_DATA_DIR ?? path.join(environment.HOME ?? os.homedir(), ".codexhost"),
  );
  const store = new HarnessPreferencesStore(directory);
  const snapshot = await store.get("external");
  return snapshot.values.updateBackgroundStaging !== false;
}

export interface HostUpdateRecoveryStateSource {
  getState(): UpdateRecoveryState;
  dismiss(): UpdateRecoveryDismissResult;
}

/** Dispatches `codexhost/update/*` RPC requests against the local update coordinator. */
export async function handleHostUpdateRequest(
  coordinator: HostUpdateCoordinator | undefined,
  request: JsonRpcRequest,
  runningThreadCount: () => number,
  preferences?: HarnessPreferencesStore,
  onPreferencesSaved?: (snapshot: HarnessPreferenceSnapshot) => void,
  runningTasks?: () => readonly UpdateRunningTask[],
  recovery?: HostUpdateRecoveryStateSource,
): Promise<JsonValue> {
  const rawParams = request.params === undefined ? {} : request.params;
  if (request.method === UPDATE_RECOVERY_GET_METHOD) {
    const params = updateEmptyParamsSchema.safeParse(rawParams);
    if (!params.success) return rpcError(request, -32602, "Update params must be empty");
    const state = updateRecoveryStateSchema.parse(recovery?.getState() ?? { recovery: null });
    return rpcEnvelope(request, { result: jsonValueSchema.parse(state) });
  }
  if (request.method === UPDATE_RECOVERY_DISMISS_METHOD) {
    const params = updateEmptyParamsSchema.safeParse(rawParams);
    if (!params.success) return rpcError(request, -32602, "Update params must be empty");
    const result = updateRecoveryDismissResultSchema.parse(
      recovery?.dismiss() ?? { dismissed: false },
    );
    return rpcEnvelope(request, { result: jsonValueSchema.parse(result) });
  }
  if (request.method === UPDATE_PREFERENCES_GET_METHOD) {
    const params = updateEmptyParamsSchema.safeParse(rawParams);
    if (!params.success) return rpcError(request, -32602, "Update params must be empty");
    try {
      const snapshot = preferences ? await preferences.get("external") : undefined;
      const result = updatePreferencesSchema.parse({
        backgroundStagingEnabled: snapshot?.values.updateBackgroundStaging !== false,
      });
      return rpcEnvelope(request, { result: jsonValueSchema.parse(result) });
    } catch (error) {
      return rpcError(
        request,
        -32091,
        formatUpdateError(error, { fallback: "Could not read update preferences" }),
      );
    }
  }
  if (request.method === UPDATE_PREFERENCES_SET_METHOD) {
    const params = updatePreferencesSetParamsSchema.safeParse(rawParams);
    if (!params.success) return rpcError(request, -32602, "Invalid update preferences params");
    if (!preferences) return rpcError(request, -32090, "Update preferences are unavailable");
    try {
      const saved = await preferences.patch({
        scope: "external",
        operations: [
          {
            kind: "updateBackgroundStaging",
            enabled: params.data.backgroundStagingEnabled,
          },
        ],
      });
      const backgroundStagingEnabled = saved.values.updateBackgroundStaging !== false;
      if (onPreferencesSaved) onPreferencesSaved(saved);
      else coordinator?.setBackgroundStagingEnabled?.(backgroundStagingEnabled);
      const result = updatePreferencesSchema.parse({ backgroundStagingEnabled });
      return rpcEnvelope(request, { result: jsonValueSchema.parse(result) });
    } catch (error) {
      return rpcError(
        request,
        -32091,
        formatUpdateError(error, { fallback: "Could not save update preferences" }),
      );
    }
  }
  if (request.method === "codexhost/update/check") {
    const params = updateCheckParamsSchema.safeParse(rawParams);
    if (!params.success) return rpcError(request, -32602, "Invalid update check params");
    if (!coordinator) return rpcEnvelope(request, { result: null });
    try {
      const checked = await coordinator.check({ force: params.data.force === true });
      const tasks = checked.runningTasks ?? runningTasks?.();
      const runningTaskCount =
        checked.runningTaskCount ?? Math.max(runningThreadCount(), tasks?.length ?? 0);
      const result = updateCheckResultSchema.parse({
        ...checked,
        releaseNotesUrl: checked.releaseNotesUrl || null,
        ...(runningTaskCount > 0 ? { runningTaskCount } : {}),
        ...(tasks && tasks.length > 0 ? { runningTasks: [...tasks] } : {}),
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
  if (request.method === "codexhost/update/start") {
    const params = updateStartParamsSchema.safeParse(rawParams);
    if (!params.success) return rpcError(request, -32602, "Invalid update start params");
    if (!coordinator) return rpcError(request, -32090, "Application updates are unavailable");
    try {
      const startArgs =
        params.data.autoResume === undefined && params.data.restartTarget === undefined
          ? undefined
          : {
              ...(params.data.autoResume !== undefined
                ? { autoResume: params.data.autoResume }
                : {}),
              ...(params.data.restartTarget !== undefined
                ? { restartTarget: params.data.restartTarget }
                : {}),
            };
      const result = updateStartResultSchema.parse(await coordinator.start(startArgs));
      return rpcEnvelope(request, { result: jsonValueSchema.parse(result) });
    } catch (error) {
      return rpcError(
        request,
        -32091,
        formatUpdateError(error, { fallback: "Update operation failed" }),
      );
    }
  }
  if (request.method === UPDATE_RESTART_WHEN_IDLE_METHOD) {
    const params = updateRestartWhenIdleParamsSchema.safeParse(rawParams);
    if (!params.success) return rpcError(request, -32602, "Invalid restartWhenIdle params");
    if (!coordinator?.restartWhenIdle) {
      return rpcError(request, -32090, "Application updates are unavailable");
    }
    try {
      const result = updateRestartWhenIdleResultSchema.parse(
        await coordinator.restartWhenIdle(params.data),
      );
      return rpcEnvelope(request, { result: jsonValueSchema.parse(result) });
    } catch (error) {
      return rpcError(
        request,
        -32091,
        formatUpdateError(error, { fallback: "Update operation failed" }),
      );
    }
  }
  if (request.method === UPDATE_CANCEL_RESTART_WHEN_IDLE_METHOD) {
    const params = updateCancelRestartWhenIdleParamsSchema.safeParse(rawParams);
    if (!params.success) return rpcError(request, -32602, "Update params must be empty");
    if (!coordinator?.cancelRestartWhenIdle) {
      return rpcError(request, -32090, "Application updates are unavailable");
    }
    try {
      const result = updateCancelRestartWhenIdleResultSchema.parse(
        await coordinator.cancelRestartWhenIdle(),
      );
      return rpcEnvelope(request, { result: jsonValueSchema.parse(result) });
    } catch (error) {
      return rpcError(
        request,
        -32091,
        formatUpdateError(error, { fallback: "Update operation failed" }),
      );
    }
  }
  const params = updateEmptyParamsSchema.safeParse(rawParams);
  if (!params.success) return rpcError(request, -32602, "Update params must be empty");
  if (!coordinator) return rpcError(request, -32090, "Application updates are unavailable");
  try {
    const statusResult = await coordinator.status();
    const tasks = statusResult.runningTasks ?? runningTasks?.();
    const runningTaskCount =
      statusResult.runningTaskCount ?? (tasks && tasks.length > 0 ? tasks.length : undefined);
    const result = updateStatusResultSchema.parse({
      ...statusResult,
      ...(runningTaskCount !== undefined && runningTaskCount > 0 ? { runningTaskCount } : {}),
      ...(tasks && tasks.length > 0 ? { runningTasks: [...tasks] } : {}),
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
