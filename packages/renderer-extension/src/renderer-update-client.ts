import {
  UPDATE_CANCEL_RESTART_WHEN_IDLE_METHOD,
  UPDATE_PREFERENCES_GET_METHOD,
  UPDATE_PREFERENCES_SET_METHOD,
  UPDATE_RECOVERY_DISMISS_METHOD,
  UPDATE_RECOVERY_GET_METHOD,
  UPDATE_RESTART_WHEN_IDLE_METHOD,
  updateCancelRestartWhenIdleParamsSchema,
  updateCancelRestartWhenIdleResultSchema,
  updateCheckParamsSchema,
  updateCheckResultSchema,
  updateEmptyParamsSchema,
  updatePreferencesSchema,
  updatePreferencesSetParamsSchema,
  updateRecoveryDismissResultSchema,
  updateReleaseHistoryParamsSchema,
  updateReleaseHistoryResultSchema,
  updateRestartWhenIdleParamsSchema,
  updateRestartWhenIdleResultSchema,
  updateStartParamsSchema,
  updateStartResultSchema,
  updateStatusResultSchema,
  type UpdateCancelRestartWhenIdleResult,
  type UpdateCheckParams,
  type UpdateCheckResult,
  type UpdatePreferences,
  type UpdatePreferencesSetParams,
  type UpdateRecoveryDismissResult,
  type UpdateRecoveryRecord,
  type UpdateRecoveryThreadState,
  type UpdateRecoveryThreadStatus,
  type UpdateReleaseHistoryParams,
  type UpdateReleaseHistoryResult,
  type UpdateRestartWhenIdleParams,
  type UpdateRestartWhenIdleResult,
  type UpdateStartParams,
  type UpdateStartResult,
  type UpdateStatusResult,
} from "@codexhost/shared-contracts";

export const UPDATE_CHECK_METHOD = "codexhost/update/check";
export const UPDATE_RELEASES_METHOD = "codexhost/update/releases";
export const UPDATE_START_METHOD = "codexhost/update/start";
export const UPDATE_STATUS_METHOD = "codexhost/update/status";
export {
  UPDATE_CANCEL_RESTART_WHEN_IDLE_METHOD,
  UPDATE_PREFERENCES_GET_METHOD,
  UPDATE_PREFERENCES_SET_METHOD,
  UPDATE_RECOVERY_DISMISS_METHOD,
  UPDATE_RECOVERY_GET_METHOD,
  UPDATE_RESTART_WHEN_IDLE_METHOD,
};

export type { UpdateRecoveryDismissResult, UpdateRecoveryThreadStatus };
export type UpdateRecoveryThread = UpdateRecoveryThreadState;
export type UpdateRecoverySnapshot = UpdateRecoveryRecord;

const VALID_RECOVERY_STATUSES = new Set<UpdateRecoveryThreadStatus>([
  "pending",
  "resuming",
  "resumed",
  "failed",
  "manual",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Tolerantly parses the post-restart recovery RPC state `{ recovery }`; returns null when absent or invalid. */
export function parseUpdateRecoverySnapshot(raw: unknown): UpdateRecoverySnapshot | null {
  if (!isRecord(raw) || !("recovery" in raw)) return null;
  const candidate = raw.recovery;
  if (!isRecord(candidate)) return null;
  if (
    typeof candidate.fromVersion !== "string" ||
    typeof candidate.toVersion !== "string" ||
    typeof candidate.createdAtMs !== "number" ||
    !Number.isFinite(candidate.createdAtMs) ||
    typeof candidate.autoResume !== "boolean" ||
    typeof candidate.dismissed !== "boolean" ||
    !Array.isArray(candidate.threads)
  ) {
    return null;
  }
  const threads: UpdateRecoveryThread[] = [];
  for (const item of candidate.threads) {
    if (!isRecord(item)) continue;
    if (
      typeof item.threadId !== "string" ||
      item.threadId.length === 0 ||
      typeof item.harnessId !== "string" ||
      typeof item.title !== "string" ||
      typeof item.status !== "string" ||
      !VALID_RECOVERY_STATUSES.has(item.status as UpdateRecoveryThreadStatus)
    ) {
      continue;
    }
    threads.push({
      threadId: item.threadId,
      harnessId: item.harnessId,
      title: item.title,
      turnId: typeof item.turnId === "string" ? item.turnId : null,
      parentThreadId: typeof item.parentThreadId === "string" ? item.parentThreadId : null,
      wasWaitingForInteraction: Boolean(item.wasWaitingForInteraction),
      status: item.status as UpdateRecoveryThreadStatus,
      ...(typeof item.error === "string" && item.error.length > 0 ? { error: item.error } : {}),
    });
  }
  return {
    fromVersion: candidate.fromVersion,
    toVersion: candidate.toVersion,
    createdAtMs: candidate.createdAtMs,
    autoResume: candidate.autoResume,
    dismissed: candidate.dismissed,
    threads,
  };
}

export interface RendererUpdateRpcMethods {
  checkUpdate(params?: UpdateCheckParams): Promise<UpdateCheckResult | null>;
  listReleaseHistory(params?: UpdateReleaseHistoryParams): Promise<UpdateReleaseHistoryResult>;
  startUpdate(params?: UpdateStartParams): Promise<UpdateStartResult>;
  readUpdateStatus(): Promise<UpdateStatusResult>;
  restartWhenIdle(params?: UpdateRestartWhenIdleParams): Promise<UpdateRestartWhenIdleResult>;
  cancelRestartWhenIdle(): Promise<UpdateCancelRestartWhenIdleResult>;
  readUpdateRecovery(): Promise<UpdateRecoverySnapshot | null>;
  dismissUpdateRecovery(): Promise<UpdateRecoveryDismissResult>;
  readUpdatePreferences(): Promise<UpdatePreferences>;
  setUpdatePreferences(params: UpdatePreferencesSetParams): Promise<UpdatePreferences>;
}

export interface RendererModelUpdateMethods extends Partial<RendererUpdateRpcMethods> {
  checkUpdate: RendererUpdateRpcMethods["checkUpdate"];
  listReleaseHistory?: RendererUpdateRpcMethods["listReleaseHistory"];
  startUpdate: RendererUpdateRpcMethods["startUpdate"];
  readUpdateStatus: RendererUpdateRpcMethods["readUpdateStatus"];
  restartWhenIdle?: RendererUpdateRpcMethods["restartWhenIdle"];
  cancelRestartWhenIdle?: RendererUpdateRpcMethods["cancelRestartWhenIdle"];
  readUpdateRecovery?: RendererUpdateRpcMethods["readUpdateRecovery"];
  dismissUpdateRecovery?: RendererUpdateRpcMethods["dismissUpdateRecovery"];
  readUpdatePreferences?: RendererUpdateRpcMethods["readUpdatePreferences"];
  setUpdatePreferences?: RendererUpdateRpcMethods["setUpdatePreferences"];
}

export function createRendererUpdateRpcMethods(
  sendRequest: (method: string, params: unknown) => Promise<unknown>,
): RendererUpdateRpcMethods {
  return {
    async checkUpdate(params?: UpdateCheckParams): Promise<UpdateCheckResult | null> {
      const result = await sendRequest(
        UPDATE_CHECK_METHOD,
        updateCheckParamsSchema.parse(params ?? {}),
      );
      return updateCheckResultSchema.nullable().parse(result);
    },
    async listReleaseHistory(
      params?: UpdateReleaseHistoryParams,
    ): Promise<UpdateReleaseHistoryResult> {
      const result = await sendRequest(
        UPDATE_RELEASES_METHOD,
        updateReleaseHistoryParamsSchema.parse(params ?? {}),
      );
      return updateReleaseHistoryResultSchema.parse(result);
    },
    async startUpdate(params?: UpdateStartParams): Promise<UpdateStartResult> {
      const result = await sendRequest(
        UPDATE_START_METHOD,
        updateStartParamsSchema.parse(params ?? {}),
      );
      return updateStartResultSchema.parse(result);
    },
    async readUpdateStatus(): Promise<UpdateStatusResult> {
      const result = await sendRequest(UPDATE_STATUS_METHOD, updateEmptyParamsSchema.parse({}));
      return updateStatusResultSchema.parse(result);
    },
    async restartWhenIdle(
      params?: UpdateRestartWhenIdleParams,
    ): Promise<UpdateRestartWhenIdleResult> {
      const result = await sendRequest(
        UPDATE_RESTART_WHEN_IDLE_METHOD,
        updateRestartWhenIdleParamsSchema.parse(params ?? {}),
      );
      return updateRestartWhenIdleResultSchema.parse(result);
    },
    async cancelRestartWhenIdle(): Promise<UpdateCancelRestartWhenIdleResult> {
      const result = await sendRequest(
        UPDATE_CANCEL_RESTART_WHEN_IDLE_METHOD,
        updateCancelRestartWhenIdleParamsSchema.parse({}),
      );
      return updateCancelRestartWhenIdleResultSchema.parse(result);
    },
    async readUpdateRecovery(): Promise<UpdateRecoverySnapshot | null> {
      try {
        const result = await sendRequest(
          UPDATE_RECOVERY_GET_METHOD,
          updateEmptyParamsSchema.parse({}),
        );
        return parseUpdateRecoverySnapshot(result);
      } catch {
        return null;
      }
    },
    async dismissUpdateRecovery(): Promise<UpdateRecoveryDismissResult> {
      try {
        const result = await sendRequest(
          UPDATE_RECOVERY_DISMISS_METHOD,
          updateEmptyParamsSchema.parse({}),
        );
        const parsed = updateRecoveryDismissResultSchema.safeParse(result);
        if (parsed.success) return parsed.data;
        if (isRecord(result) && typeof result.dismissed === "boolean") {
          return { dismissed: result.dismissed };
        }
        return { dismissed: false };
      } catch {
        return { dismissed: false };
      }
    },
    async readUpdatePreferences(): Promise<UpdatePreferences> {
      const result = await sendRequest(
        UPDATE_PREFERENCES_GET_METHOD,
        updateEmptyParamsSchema.parse({}),
      );
      return updatePreferencesSchema.parse(result);
    },
    async setUpdatePreferences(params: UpdatePreferencesSetParams): Promise<UpdatePreferences> {
      const result = await sendRequest(
        UPDATE_PREFERENCES_SET_METHOD,
        updatePreferencesSetParamsSchema.parse(params),
      );
      return updatePreferencesSchema.parse(result);
    },
  };
}
