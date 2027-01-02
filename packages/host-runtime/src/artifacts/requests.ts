import { ArtifactsStoreError } from "@codexhost/mapping-store";
import type { JsonRpcRequest } from "@codexhost/protocol-core";
import {
  ARTIFACTS_AGENT_POLICY_APPLY_METHOD,
  ARTIFACTS_AGENT_POLICY_SCAN_METHOD,
  ARTIFACTS_COMMENTS_CREATE_DRAFT_METHOD,
  ARTIFACTS_COMMENTS_DELETE_DRAFT_METHOD,
  ARTIFACTS_COMMENTS_LIST_METHOD,
  ARTIFACTS_COMMENTS_MARK_SENT_METHOD,
  ARTIFACTS_COMMENTS_REPLY_METHOD,
  ARTIFACTS_COMMENTS_RESOLVE_METHOD,
  ARTIFACTS_COMMENTS_UPDATE_DRAFT_METHOD,
  ARTIFACTS_CREATE_USER_METHOD,
  ARTIFACTS_DELETE_METHOD,
  ARTIFACTS_DIFF_VERSIONS_METHOD,
  ARTIFACTS_GET_MANIFEST_METHOD,
  ARTIFACTS_GET_METHOD,
  ARTIFACTS_IMPORT_WORKSPACE_BATCH_METHOD,
  ARTIFACTS_LIST_BY_SOURCE_UI_CARDS_METHOD,
  ARTIFACTS_LIST_EVENTS_FOR_SCOPE_METHOD,
  ARTIFACTS_LIST_METHOD,
  ARTIFACTS_LIST_VERSIONS_METHOD,
  ARTIFACTS_OPEN_LOCAL_METHOD,
  ARTIFACTS_PROMOTE_FROM_UI_CARD_METHOD,
  ARTIFACTS_PURGE_DELETED_METHOD,
  ARTIFACTS_READ_FILE_METHOD,
  ARTIFACTS_RENAME_METHOD,
  ARTIFACTS_RESTORE_DELETED_METHOD,
  ARTIFACTS_RESTORE_VERSION_METHOD,
  ARTIFACTS_SCAN_SESSIONS_METHOD,
  ARTIFACTS_SHARES_LIST_METHOD,
  ARTIFACTS_SHARES_REMOVE_METHOD,
  ARTIFACTS_SHARES_UPSERT_METHOD,
  ARTIFACTS_UPDATE_USER_EDIT_METHOD,
  ARTIFACTS_WORKSPACE_SYNC_METHOD,
  ARTIFACT_ERROR_CODES,
  artifactAgentPolicyApplyParamsSchema,
  artifactAgentPolicyScanParamsSchema,
  artifactCommentsCreateDraftParamsSchema,
  artifactCommentsDeleteDraftParamsSchema,
  artifactCommentsListParamsSchema,
  artifactCommentsMarkSentParamsSchema,
  artifactCommentsReplyParamsSchema,
  artifactCommentsResolveParamsSchema,
  artifactCommentsUpdateDraftParamsSchema,
  artifactCreateUserParamsSchema,
  artifactDeleteParamsSchema,
  artifactDiffVersionsParamsSchema,
  artifactGetManifestParamsSchema,
  artifactGetParamsSchema,
  artifactImportWorkspaceBatchParamsSchema,
  artifactListBySourceUiCardsParamsSchema,
  artifactListEventsForScopeParamsSchema,
  artifactListParamsSchema,
  artifactListVersionsParamsSchema,
  artifactOpenLocalParamsSchema,
  artifactPromoteFromUiCardParamsSchema,
  artifactPurgeDeletedParamsSchema,
  artifactReadFileParamsSchema,
  artifactRenameParamsSchema,
  artifactRestoreDeletedParamsSchema,
  artifactRestoreVersionParamsSchema,
  artifactScanSessionsParamsSchema,
  artifactSharesListParamsSchema,
  artifactSharesRemoveParamsSchema,
  artifactSharesUpsertParamsSchema,
  artifactUpdateUserEditParamsSchema,
  artifactWorkspaceSyncParamsSchema,
  jsonValueSchema,
} from "@codexhost/shared-contracts";

import { DelegationControlError } from "../delegation-types.js";
import { rpcEnvelope, rpcError } from "../desktop-rpc.js";
import { applyAgentPolicies, scanAgentPolicies } from "./agent-policy.js";
import { importWorkspaceBatch, scanHistoricalSessionDeliverables } from "./session-scanner.js";
import type { ArtifactsService } from "./service.js";

export type ArtifactsRpc = Pick<
  ArtifactsService,
  | "list"
  | "get"
  | "getManifest"
  | "readFile"
  | "listVersions"
  | "diffVersions"
  | "createUser"
  | "updateUserEdit"
  | "rename"
  | "restoreVersion"
  | "delete"
  | "restoreDeleted"
  | "purgeDeleted"
  | "listEventsForScope"
  | "promoteFromUiCard"
  | "listBySourceUiCards"
  | "listComments"
  | "createCommentDraft"
  | "updateCommentDraft"
  | "deleteCommentDraft"
  | "markCommentsSent"
  | "replyComment"
  | "resolveComment"
  | "workspaceSync"
  | "listShares"
  | "upsertShare"
  | "removeShare"
  | "openLocal"
  | "getScannerContext"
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
  [ARTIFACTS_CREATE_USER_METHOD]: endpoint(artifactCreateUserParamsSchema, (artifacts, params) =>
    artifacts.createUser(params),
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
  [ARTIFACTS_PROMOTE_FROM_UI_CARD_METHOD]: endpoint(
    artifactPromoteFromUiCardParamsSchema,
    (artifacts, params) => artifacts.promoteFromUiCard(params),
  ),
  [ARTIFACTS_LIST_BY_SOURCE_UI_CARDS_METHOD]: endpoint(
    artifactListBySourceUiCardsParamsSchema,
    (artifacts, params) => artifacts.listBySourceUiCards(params),
  ),
  [ARTIFACTS_COMMENTS_LIST_METHOD]: endpoint(
    artifactCommentsListParamsSchema,
    (artifacts, params) => artifacts.listComments(params),
  ),
  [ARTIFACTS_COMMENTS_CREATE_DRAFT_METHOD]: endpoint(
    artifactCommentsCreateDraftParamsSchema,
    (artifacts, params) => artifacts.createCommentDraft(params),
  ),
  [ARTIFACTS_COMMENTS_UPDATE_DRAFT_METHOD]: endpoint(
    artifactCommentsUpdateDraftParamsSchema,
    (artifacts, params) => artifacts.updateCommentDraft(params),
  ),
  [ARTIFACTS_COMMENTS_DELETE_DRAFT_METHOD]: endpoint(
    artifactCommentsDeleteDraftParamsSchema,
    (artifacts, params) => artifacts.deleteCommentDraft(params),
  ),
  [ARTIFACTS_COMMENTS_MARK_SENT_METHOD]: endpoint(
    artifactCommentsMarkSentParamsSchema,
    (artifacts, params) => artifacts.markCommentsSent(params),
  ),
  [ARTIFACTS_COMMENTS_REPLY_METHOD]: endpoint(
    artifactCommentsReplyParamsSchema,
    (artifacts, params) => artifacts.replyComment(params),
  ),
  [ARTIFACTS_COMMENTS_RESOLVE_METHOD]: endpoint(
    artifactCommentsResolveParamsSchema,
    (artifacts, params) => artifacts.resolveComment(params),
  ),
  [ARTIFACTS_WORKSPACE_SYNC_METHOD]: endpoint(
    artifactWorkspaceSyncParamsSchema,
    (artifacts, params) => artifacts.workspaceSync(params),
  ),
  [ARTIFACTS_SHARES_LIST_METHOD]: endpoint(artifactSharesListParamsSchema, (artifacts, params) =>
    artifacts.listShares(params),
  ),
  [ARTIFACTS_SHARES_UPSERT_METHOD]: endpoint(
    artifactSharesUpsertParamsSchema,
    (artifacts, params) => artifacts.upsertShare(params),
  ),
  [ARTIFACTS_SHARES_REMOVE_METHOD]: endpoint(
    artifactSharesRemoveParamsSchema,
    (artifacts, params) => artifacts.removeShare(params),
  ),
  [ARTIFACTS_OPEN_LOCAL_METHOD]: endpoint(artifactOpenLocalParamsSchema, (artifacts, params) =>
    artifacts.openLocal(params),
  ),
  [ARTIFACTS_AGENT_POLICY_SCAN_METHOD]: endpoint(artifactAgentPolicyScanParamsSchema, async () =>
    scanAgentPolicies(),
  ),
  [ARTIFACTS_AGENT_POLICY_APPLY_METHOD]: endpoint(
    artifactAgentPolicyApplyParamsSchema,
    async (_artifacts, params) => applyAgentPolicies(params),
  ),
  [ARTIFACTS_SCAN_SESSIONS_METHOD]: endpoint(
    artifactScanSessionsParamsSchema,
    async (artifacts, params) => {
      const ctx = artifacts.getScannerContext();
      const sessions = ctx.listScannableSessions ? await ctx.listScannableSessions() : [];
      return scanHistoricalSessionDeliverables({
        sessions,
        store: ctx.store,
        sinceDays: params.sinceDays,
        ...(ctx.now ? { now: ctx.now } : {}),
      });
    },
  ),
  [ARTIFACTS_IMPORT_WORKSPACE_BATCH_METHOD]: endpoint(
    artifactImportWorkspaceBatchParamsSchema,
    async (artifacts, params) => {
      const ctx = artifacts.getScannerContext();
      return importWorkspaceBatch({
        items: params.items,
        store: ctx.store,
        emitChanged: ctx.emitChanged,
      });
    },
  ),
};

export function isArtifactsMethod(method: string): method is keyof typeof handlers {
  return Object.hasOwn(handlers, method);
}

function artifactsStoreRpcCode(error: ArtifactsStoreError): number {
  switch (error.code) {
    case ARTIFACT_ERROR_CODES.INVALID_PATH:
    case ARTIFACT_ERROR_CODES.UNSUPPORTED_MEDIA_TYPE:
    case ARTIFACT_ERROR_CODES.PROMOTE_UNSUPPORTED:
    case ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_FORBIDDEN_PATH:
      return -32602;
    case ARTIFACT_ERROR_CODES.NOT_FOUND:
    case ARTIFACT_ERROR_CODES.COMMENT_NOT_FOUND:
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
