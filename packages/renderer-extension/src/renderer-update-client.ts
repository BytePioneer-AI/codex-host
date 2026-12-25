import {
  updateCheckParamsSchema,
  updateCheckResultSchema,
  updateEmptyParamsSchema,
  updateReleaseHistoryParamsSchema,
  updateReleaseHistoryResultSchema,
  updateStartResultSchema,
  updateStatusResultSchema,
  type UpdateCheckParams,
  type UpdateCheckResult,
  type UpdateReleaseHistoryParams,
  type UpdateReleaseHistoryResult,
  type UpdateStartResult,
  type UpdateStatusResult,
} from "@codexhost/shared-contracts";

export const UPDATE_CHECK_METHOD = "codexhost/update/check";
export const UPDATE_RELEASES_METHOD = "codexhost/update/releases";
export const UPDATE_START_METHOD = "codexhost/update/start";
export const UPDATE_STATUS_METHOD = "codexhost/update/status";

export interface RendererUpdateRpcMethods {
  checkUpdate(params?: UpdateCheckParams): Promise<UpdateCheckResult | null>;
  listReleaseHistory(params?: UpdateReleaseHistoryParams): Promise<UpdateReleaseHistoryResult>;
  startUpdate(): Promise<UpdateStartResult>;
  readUpdateStatus(): Promise<UpdateStatusResult>;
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
  };
}
