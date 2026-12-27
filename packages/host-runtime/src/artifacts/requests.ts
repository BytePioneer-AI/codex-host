import { ArtifactsStoreError } from "@codexhost/mapping-store";
import type { JsonRpcRequest } from "@codexhost/protocol-core";
import {
  ARTIFACTS_DELETE_METHOD,
  ARTIFACTS_DIFF_VERSIONS_METHOD,
  ARTIFACTS_GET_MANIFEST_METHOD,
  ARTIFACTS_GET_METHOD,
  ARTIFACTS_LIST_EVENTS_FOR_SCOPE_METHOD,
  ARTIFACTS_LIST_METHOD,
  ARTIFACTS_LIST_VERSIONS_METHOD,
  ARTIFACTS_PURGE_DELETED_METHOD,
  ARTIFACTS_READ_FILE_METHOD,
  ARTIFACTS_RENAME_METHOD,
  ARTIFACTS_RESTORE_DELETED_METHOD,
  ARTIFACTS_RESTORE_VERSION_METHOD,
  ARTIFACTS_UPDATE_USER_EDIT_METHOD,
  ARTIFACT_ERROR_CODES,
  artifactDeleteParamsSchema,
  artifactDiffVersionsParamsSchema,
  artifactGetManifestParamsSchema,
  artifactGetParamsSchema,
  artifactListEventsForScopeParamsSchema,
  artifactListParamsSchema,
  artifactListVersionsParamsSchema,
  artifactPurgeDeletedParamsSchema,
  artifactReadFileParamsSchema,
  artifactRenameParamsSchema,
  artifactRestoreDeletedParamsSchema,
  artifactRestoreVersionParamsSchema,
  artifactUpdateUserEditParamsSchema,
  jsonValueSchema,
} from "@codexhost/shared-contracts";

import { DelegationControlError } from "../delegation-types.js";
import { rpcEnvelope, rpcError } from "../desktop-rpc.js";
import type { ArtifactsService } from "./service.js";

export type ArtifactsRpc = Pick<
  ArtifactsService,
  | "list"
  | "get"
  | "getManifest"
  | "readFile"
  | "listVersions"
  | "diffVersions"
  | "updateUserEdit"
  | "rename"
  | "restoreVersion"
  | "delete"
  | "restoreDeleted"
  | "purgeDeleted"
  | "listEventsForScope"
>;

function endpoint<T>(
  schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } },
  invoke: (artifacts: ArtifactsRpc, value: T) => Promise<unknown>,
) {
  return (artifacts: ArtifactsRpc, params: unknown) => {
    const parsed = schema.safeParse(params);
    if (!parsed.success) {
      throw new DelegationControlError("INVALID_ARGUMENT", "Invalid Artifact request");
    }
    return invoke(artifacts, parsed.data);
  };
}

const handlers = {
  [ARTIFACTS_LIST_METHOD]: endpoint(artifactListParamsSchema, (artifacts, params) =>
    artifacts.list(params),
  ),
  [ARTIFACTS_GET_METHOD]: endpoint(artifactGetParamsSchema, (artifacts, params) =>
    artifacts.get(params),
  ),
  [ARTIFACTS_GET_MANIFEST_METHOD]: endpoint(artifactGetManifestParamsSchema, (artifacts, params) =>
    artifacts.getManifest(params),
  ),
  [ARTIFACTS_READ_FILE_METHOD]: endpoint(artifactReadFileParamsSchema, (artifacts, params) =>
    artifacts.readFile(params),
  ),
  [ARTIFACTS_LIST_VERSIONS_METHOD]: endpoint(
    artifactListVersionsParamsSchema,
    (artifacts, params) => artifacts.listVersions(params),
  ),
  [ARTIFACTS_DIFF_VERSIONS_METHOD]: endpoint(
    artifactDiffVersionsParamsSchema,
    (artifacts, params) => artifacts.diffVersions(params),
  ),
  [ARTIFACTS_UPDATE_USER_EDIT_METHOD]: endpoint(
    artifactUpdateUserEditParamsSchema,
    (artifacts, params) => artifacts.updateUserEdit(params),
  ),
  [ARTIFACTS_RENAME_METHOD]: endpoint(artifactRenameParamsSchema, (artifacts, params) =>
    artifacts.rename(params),
  ),
  [ARTIFACTS_RESTORE_VERSION_METHOD]: endpoint(
    artifactRestoreVersionParamsSchema,
    (artifacts, params) => artifacts.restoreVersion(params),
  ),
  [ARTIFACTS_DELETE_METHOD]: endpoint(artifactDeleteParamsSchema, (artifacts, params) =>
    artifacts.delete(params.artifactId),
  ),
  [ARTIFACTS_RESTORE_DELETED_METHOD]: endpoint(
    artifactRestoreDeletedParamsSchema,
    (artifacts, params) => artifacts.restoreDeleted(params.artifactId),
  ),
  [ARTIFACTS_PURGE_DELETED_METHOD]: endpoint(
    artifactPurgeDeletedParamsSchema,
    (artifacts, params) => artifacts.purgeDeleted(params.artifactId),
  ),
  [ARTIFACTS_LIST_EVENTS_FOR_SCOPE_METHOD]: endpoint(
    artifactListEventsForScopeParamsSchema,
    (artifacts, params) => artifacts.listEventsForScope(params),
  ),
};

export function isArtifactsMethod(method: string): method is keyof typeof handlers {
  return Object.hasOwn(handlers, method);
}

function artifactsStoreRpcCode(error: ArtifactsStoreError): number {
  switch (error.code) {
    case ARTIFACT_ERROR_CODES.INVALID_PATH:
    case ARTIFACT_ERROR_CODES.UNSUPPORTED_MEDIA_TYPE:
      return -32602;
    case ARTIFACT_ERROR_CODES.NOT_FOUND:
      return -32004;
    default:
      return -32000;
  }
}

export async function handleArtifactsRequest(request: JsonRpcRequest, artifacts: ArtifactsRpc) {
  const { method } = request;
  if (!isArtifactsMethod(method)) return rpcError(request, -32601, "Unknown Artifact method");
  try {
    return rpcEnvelope(request, {
      result: jsonValueSchema.parse(await handlers[method](artifacts, request.params ?? {})),
    });
  } catch (error) {
    if (error instanceof DelegationControlError) {
      const code = error.code === "INVALID_ARGUMENT" ? -32602 : -32000;
      if (error.details !== undefined) {
        return rpcEnvelope(request, {
          error: {
            code,
            message: error.message,
            data: jsonValueSchema.parse(error.details),
          },
        });
      }
      return rpcError(request, code, error.message);
    }
    if (error instanceof ArtifactsStoreError) {
      return rpcEnvelope(request, {
        error: {
          code: artifactsStoreRpcCode(error),
          message: error.message,
          data: jsonValueSchema.parse({
            code: error.code,
            ...(error.details ?? {}),
          }),
        },
      });
    }
    throw error;
  }
}
