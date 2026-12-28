import {
  UPDATE_CANCEL_RESTART_WHEN_IDLE_METHOD,
  UPDATE_PREFERENCES_GET_METHOD,
  UPDATE_PREFERENCES_SET_METHOD,
  UPDATE_RESTART_WHEN_IDLE_METHOD,
  updateCancelRestartWhenIdleParamsSchema,
  updateCancelRestartWhenIdleResultSchema,
  updateCheckParamsSchema,
  updateCheckResultSchema,
  updateEmptyParamsSchema,
  updatePreferencesSchema,
  updatePreferencesSetParamsSchema,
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
export const UPDATE_RECOVERY_GET_METHOD = "codexhost/update/recovery/get";
export const UPDATE_RECOVERY_DISMISS_METHOD = "codexhost/update/recovery/dismiss";
export {
  UPDATE_CANCEL_RESTART_WHEN_IDLE_METHOD,
  UPDATE_PREFERENCES_GET_METHOD,
  UPDATE_PREFERENCES_SET_METHOD,
  UPDATE_RESTART_WHEN_IDLE_METHOD,
};

export type UpdateRecoveryThreadStatus = "pending" | "resuming" | "resumed" | "failed" | "manual";

export interface UpdateRecoveryThread {
  readonly threadId: string;
  readonly harnessId: string;
  readonly title: string;
  readonly turnId: string | null;
  readonly parentThreadId: string | null;
  readonly wasWaitingForInteraction: boolean;
  readonly status: UpdateRecoveryThreadStatus;
  readonly error?: string;
}

export interface UpdateRecoverySnapshot {
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly createdAtMs: number;
  readonly autoResume: boolean;
  readonly dismissed: boolean;
  readonly threads: readonly UpdateRecoveryThread[];
}

export interface UpdateRecoveryDismissResult {
  readonly dismissed: boolean;
}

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

/** Tolerantly parses the post-restart recovery snapshot; returns null for absent or invalid data. */
export function parseUpdateRecoverySnapshot(raw: unknown): UpdateRecoverySnapshot | null {
  if (!isRecord(raw)) return null;
  if (
    typeof raw.fromVersion !== "string" ||
    typeof raw.toVersion !== "string" ||
    typeof raw.createdAtMs !== "number" ||
    !Number.isFinite(raw.createdAtMs) ||
    typeof raw.autoResume !== "boolean" ||
    typeof raw.dismissed !== "boolean" ||
    !Array.isArray(raw.threads)
  ) {
    return null;
  }
  const threads: UpdateRecoveryThread[] = [];
  for (const item of raw.threads) {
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
    fromVersion: raw.fromVersion,
    toVersion: raw.toVersion,
    createdAtMs: raw.createdAtMs,
    autoResume: raw.autoResume,
    dismissed: raw.dismissed,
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
        if (isRecord(result) && typeof result.dismissed === "boolean") {
          return { dismissed: result.dismissed };
        }
        return { dismissed: true };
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
