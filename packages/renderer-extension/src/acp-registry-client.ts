import {
  ACP_REGISTRY_INSTALL_START_METHOD,
  ACP_REGISTRY_INSTALL_STATUS_METHOD,
  ACP_REGISTRY_LIST_METHOD,
  ACP_REGISTRY_UNINSTALL_METHOD,
  CUSTOM_ACP_AGENTS_LIST_METHOD,
  CUSTOM_ACP_AGENTS_REMOVE_METHOD,
  CUSTOM_ACP_AGENTS_UPSERT_METHOD,
  acpRegistryInstallStartParamsSchema,
  acpRegistryInstallStatusParamsSchema,
  acpRegistryInstallTaskSchema,
  acpRegistryListParamsSchema,
  acpRegistryListResultSchema,
  acpRegistryUninstallParamsSchema,
  acpRegistryUninstallResultSchema,
  customAcpAgentsListParamsSchema,
  customAcpAgentsListResultSchema,
  customAcpAgentsRemoveParamsSchema,
  customAcpAgentsRemoveResultSchema,
  customAcpAgentsUpsertParamsSchema,
  customAcpAgentsUpsertResultSchema,
  type AcpRegistryInstallStartParams,
  type AcpRegistryInstallStatusParams,
  type AcpRegistryInstallTask,
  type AcpRegistryListParams,
  type AcpRegistryListResult,
  type AcpRegistryUninstallParams,
  type AcpRegistryUninstallResult,
  type CustomAcpAgentsListResult,
  type CustomAcpAgentsRemoveParams,
  type CustomAcpAgentsRemoveResult,
  type CustomAcpAgentsUpsertParams,
  type CustomAcpAgentsUpsertResult,
} from "@codexhost/shared-contracts";

export type AcpAgentsRpcRequester = (
  method: string,
  params: unknown,
  hostId: string,
  signal?: AbortSignal,
) => Promise<unknown>;

export interface RendererAcpAgentsClient {
  listRegistry(
    params?: AcpRegistryListParams,
    signal?: AbortSignal,
  ): Promise<AcpRegistryListResult>;
  startInstall(
    params: AcpRegistryInstallStartParams,
    signal?: AbortSignal,
  ): Promise<AcpRegistryInstallTask>;
  getInstallStatus(
    params: AcpRegistryInstallStatusParams,
    signal?: AbortSignal,
  ): Promise<AcpRegistryInstallTask>;
  uninstallRegistry(
    params: AcpRegistryUninstallParams,
    signal?: AbortSignal,
  ): Promise<AcpRegistryUninstallResult>;
  listCustomAgents(signal?: AbortSignal): Promise<CustomAcpAgentsListResult>;
  upsertCustomAgent(
    params: CustomAcpAgentsUpsertParams,
    signal?: AbortSignal,
  ): Promise<CustomAcpAgentsUpsertResult>;
  removeCustomAgent(
    params: CustomAcpAgentsRemoveParams,
    signal?: AbortSignal,
  ): Promise<CustomAcpAgentsRemoveResult>;
}

/**
 * Typed client for the 7 Host ACP Registry and Custom ACP Agent RPCs.
 * Scoped to a single Host ID (defaults to `"local"`).
 */
export function createRendererAcpAgentsClient(
  request: AcpAgentsRpcRequester,
  hostId = "local",
): RendererAcpAgentsClient {
  return {
    async listRegistry(params = {}, signal) {
      const parsedParams = acpRegistryListParamsSchema.parse(params);
      const result = await request(ACP_REGISTRY_LIST_METHOD, parsedParams, hostId, signal);
      return acpRegistryListResultSchema.parse(result);
    },
    async startInstall(params, signal) {
      const parsedParams = acpRegistryInstallStartParamsSchema.parse(params);
      const result = await request(ACP_REGISTRY_INSTALL_START_METHOD, parsedParams, hostId, signal);
      return acpRegistryInstallTaskSchema.parse(result);
    },
    async getInstallStatus(params, signal) {
      const parsedParams = acpRegistryInstallStatusParamsSchema.parse(params);
      const result = await request(
        ACP_REGISTRY_INSTALL_STATUS_METHOD,
        parsedParams,
        hostId,
        signal,
      );
      return acpRegistryInstallTaskSchema.parse(result);
    },
    async uninstallRegistry(params, signal) {
      const parsedParams = acpRegistryUninstallParamsSchema.parse(params);
      const result = await request(ACP_REGISTRY_UNINSTALL_METHOD, parsedParams, hostId, signal);
      return acpRegistryUninstallResultSchema.parse(result);
    },
    async listCustomAgents(signal) {
      const parsedParams = customAcpAgentsListParamsSchema.parse({});
      const result = await request(CUSTOM_ACP_AGENTS_LIST_METHOD, parsedParams, hostId, signal);
      return customAcpAgentsListResultSchema.parse(result);
    },
    async upsertCustomAgent(params, signal) {
      const parsedParams = customAcpAgentsUpsertParamsSchema.parse(params);
      const result = await request(CUSTOM_ACP_AGENTS_UPSERT_METHOD, parsedParams, hostId, signal);
      return customAcpAgentsUpsertResultSchema.parse(result);
    },
    async removeCustomAgent(params, signal) {
      const parsedParams = customAcpAgentsRemoveParamsSchema.parse(params);
      const result = await request(CUSTOM_ACP_AGENTS_REMOVE_METHOD, parsedParams, hostId, signal);
      return customAcpAgentsRemoveResultSchema.parse(result);
    },
  };
}
