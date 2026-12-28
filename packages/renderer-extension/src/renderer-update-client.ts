import {
  UPDATE_PREFERENCES_GET_METHOD,
  UPDATE_PREFERENCES_SET_METHOD,
  updateCheckParamsSchema,
  updateCheckResultSchema,
  updateEmptyParamsSchema,
  updatePreferencesSchema,
  updatePreferencesSetParamsSchema,
  updateReleaseHistoryParamsSchema,
  updateReleaseHistoryResultSchema,
  updateStartResultSchema,
  updateStatusResultSchema,
  type UpdateCheckParams,
  type UpdateCheckResult,
  type UpdatePreferences,
  type UpdatePreferencesSetParams,
  type UpdateReleaseHistoryParams,
  type UpdateReleaseHistoryResult,
  type UpdateStartResult,
  type UpdateStatusResult,
} from "@codexhost/shared-contracts";

export const UPDATE_CHECK_METHOD = "codexhost/update/check";
export const UPDATE_RELEASES_METHOD = "codexhost/update/releases";
export const UPDATE_START_METHOD = "codexhost/update/start";
export const UPDATE_STATUS_METHOD = "codexhost/update/status";
export { UPDATE_PREFERENCES_GET_METHOD, UPDATE_PREFERENCES_SET_METHOD };

export interface RendererUpdateRpcMethods {
  checkUpdate(params?: UpdateCheckParams): Promise<UpdateCheckResult | null>;
  listReleaseHistory(params?: UpdateReleaseHistoryParams): Promise<UpdateReleaseHistoryResult>;
  startUpdate(): Promise<UpdateStartResult>;
  readUpdateStatus(): Promise<UpdateStatusResult>;
  readUpdatePreferences(): Promise<UpdatePreferences>;
  setUpdatePreferences(params: UpdatePreferencesSetParams): Promise<UpdatePreferences>;
}

export interface RendererModelUpdateMethods extends Partial<RendererUpdateRpcMethods> {
  checkUpdate: RendererUpdateRpcMethods["checkUpdate"];
  listReleaseHistory?: RendererUpdateRpcMethods["listReleaseHistory"];
  startUpdate: RendererUpdateRpcMethods["startUpdate"];
  readUpdateStatus: RendererUpdateRpcMethods["readUpdateStatus"];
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
    async startUpdate(): Promise<UpdateStartResult> {
      const result = await sendRequest(UPDATE_START_METHOD, updateEmptyParamsSchema.parse({}));
      return updateStartResultSchema.parse(result);
    },
    async readUpdateStatus(): Promise<UpdateStatusResult> {
      const result = await sendRequest(UPDATE_STATUS_METHOD, updateEmptyParamsSchema.parse({}));
      return updateStatusResultSchema.parse(result);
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
