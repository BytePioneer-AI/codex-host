import { ArtifactsStoreError, type ArtifactPatchInput } from "@codexhost/mapping-store";
import {
  ARTIFACT_COMMENT_MAX_CHARS,
  ARTIFACT_ERROR_CODES,
  artifactAgentPolicyApplyParamsSchema,
  artifactCommentIdSchema,
  artifactIdSchema,
  artifactImportWorkspaceBatchParamsSchema,
  artifactKindSchema,
  artifactListParamsSchema,
  artifactListVersionsParamsSchema,
  artifactReadFileParamsSchema,
  artifactScanSessionsParamsSchema,
  hostThreadIdSchema,
  type HostThreadId,
} from "@codexhost/shared-contracts";

import { DelegationControlError, type DelegationCallerAuthContext } from "../delegation-types.js";
import { applyAgentPolicies, scanAgentPolicies } from "./agent-policy.js";
import { importWorkspaceBatch, scanHistoricalSessionDeliverables } from "./session-scanner.js";
import type {
  ArtifactsService,
  CliArtifactDiskFileInput,
  CliArtifactInlineFileInput,
} from "./service.js";

export const ARTIFACTS_CLI_CREATE = "/v1/artifacts/create";
export const ARTIFACTS_CLI_UPDATE = "/v1/artifacts/update";
export const ARTIFACTS_CLI_READ = "/v1/artifacts/read";
export const ARTIFACTS_CLI_LIST = "/v1/artifacts/list";
export const ARTIFACTS_CLI_VERSIONS = "/v1/artifacts/versions";
export const ARTIFACTS_CLI_RESTORE = "/v1/artifacts/restore";
export const ARTIFACTS_CLI_DELETE = "/v1/artifacts/delete";
export const ARTIFACTS_CLI_COMMENTS_LIST = "/v1/artifacts/comments/list";
export const ARTIFACTS_CLI_COMMENTS_REPLY = "/v1/artifacts/comments/reply";
export const ARTIFACTS_CLI_COMMENTS_RESOLVE = "/v1/artifacts/comments/resolve";
export const ARTIFACTS_CLI_POLICY_SCAN = "/v1/artifacts/policy/scan";
export const ARTIFACTS_CLI_POLICY_APPLY = "/v1/artifacts/policy/apply";
export const ARTIFACTS_CLI_SESSIONS_SCAN = "/v1/artifacts/sessions/scan";
export const ARTIFACTS_CLI_SESSIONS_IMPORT = "/v1/artifacts/sessions/import";

const ARTIFACTS_POST_ROUTES = new Set<string>([
  ARTIFACTS_CLI_CREATE,
  ARTIFACTS_CLI_UPDATE,
  ARTIFACTS_CLI_READ,
  ARTIFACTS_CLI_LIST,
  ARTIFACTS_CLI_VERSIONS,
  ARTIFACTS_CLI_RESTORE,
  ARTIFACTS_CLI_DELETE,
  ARTIFACTS_CLI_COMMENTS_LIST,
  ARTIFACTS_CLI_COMMENTS_REPLY,
  ARTIFACTS_CLI_COMMENTS_RESOLVE,
  ARTIFACTS_CLI_POLICY_SCAN,
  ARTIFACTS_CLI_POLICY_APPLY,
  ARTIFACTS_CLI_SESSIONS_SCAN,
  ARTIFACTS_CLI_SESSIONS_IMPORT,
]);

export type ArtifactsCliApi = Pick<
  ArtifactsService,
  | "createFromCli"
  | "updateFromCli"
  | "readFile"
  | "get"
  | "list"
  | "listVersions"
  | "restoreFromCli"
  | "deleteFromCli"
  | "listCommentsFromCli"
  | "replyCommentFromCli"
  | "resolveCommentFromCli"
  | "getScannerContext"
>;

function invalid(message: string, details?: Record<string, unknown>): DelegationControlError {
  return new DelegationControlError("INVALID_ARGUMENT", message, details);
}

function forbidden(message: string): DelegationControlError {
  return new DelegationControlError("FORBIDDEN", message);
}

function resolveManagedThreadId(
  rawThreadId: unknown,
  callerAuth?: DelegationCallerAuthContext,
): HostThreadId {
  if (!callerAuth || callerAuth.kind !== "agent") {
    throw forbidden("Artifacts CLI is only available inside a CodexHost-managed session");
  }
  const candidate =
    typeof rawThreadId === "string" && rawThreadId.trim().length > 0
      ? rawThreadId.trim()
      : callerAuth.boundThreadId;
  if (!candidate) {
    throw forbidden("Artifacts CLI requires a valid managed CODEXHOST_THREAD_ID");
  }
  if (callerAuth.boundThreadId && callerAuth.boundThreadId !== candidate) {
    throw forbidden("threadId does not match the authenticated CodexHost session");
  }
  const parsed = hostThreadIdSchema.safeParse(candidate);
  if (!parsed.success) {
    throw invalid("threadId is invalid");
  }
  return parsed.data;
}

function wrapArtifactsError(error: unknown): never {
  if (error instanceof DelegationControlError) throw error;
  if (error instanceof ArtifactsStoreError) {
    const details = { code: error.code, ...(error.details ?? {}) };
    if (
      error.code === ARTIFACT_ERROR_CODES.NOT_FOUND ||
      error.code === ARTIFACT_ERROR_CODES.COMMENT_NOT_FOUND
    ) {
      throw new DelegationControlError("THREAD_NOT_FOUND", error.message, details);
    }
    if (
      error.code === ARTIFACT_ERROR_CODES.VERSION_CONFLICT ||
      error.code === ARTIFACT_ERROR_CODES.DELETED ||
      error.code === ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_CONFLICT
    ) {
      throw new DelegationControlError("CONFLICT", error.message, details);
    }
    throw new DelegationControlError("INVALID_ARGUMENT", error.message, details);
  }
  throw error;
}

function parseInlineFiles(raw: unknown): CliArtifactInlineFileInput[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw invalid("inlineFiles must be an array");
  return raw.map((entry, idx) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw invalid(`inlineFiles[${idx}] must be an object`);
    }
    const obj = entry as Record<string, unknown>;
    if (typeof obj.path !== "string" || typeof obj.content !== "string") {
      throw invalid(`inlineFiles[${idx}] requires string 'path' and 'content'`);
    }
    if (obj.encoding !== undefined && obj.encoding !== "utf8" && obj.encoding !== "base64") {
      throw invalid(`inlineFiles[${idx}].encoding must be 'utf8' or 'base64'`);
    }
    if (obj.mediaType !== undefined && typeof obj.mediaType !== "string") {
      throw invalid(`inlineFiles[${idx}].mediaType must be a string`);
    }
    return {
      path: obj.path,
      content: obj.content,
      ...(obj.encoding !== undefined ? { encoding: obj.encoding } : {}),
      ...(obj.mediaType !== undefined ? { mediaType: obj.mediaType } : {}),
    };
  });
}

function parseDiskFiles(raw: unknown): CliArtifactDiskFileInput[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw invalid("diskFiles must be an array");
  return raw.map((entry, idx) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw invalid(`diskFiles[${idx}] must be an object`);
    }
    const obj = entry as Record<string, unknown>;
    if (typeof obj.path !== "string" || typeof obj.diskPath !== "string") {
      throw invalid(`diskFiles[${idx}] requires string 'path' and 'diskPath'`);
    }
    if (obj.mediaType !== undefined && typeof obj.mediaType !== "string") {
      throw invalid(`diskFiles[${idx}].mediaType must be a string`);
    }
    return {
      path: obj.path,
      diskPath: obj.diskPath,
      ...(obj.mediaType !== undefined ? { mediaType: obj.mediaType } : {}),
    };
  });
}

function parsePatches(raw: unknown): ArtifactPatchInput[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw invalid("patches must be an array");
  return raw.map((entry, idx) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw invalid(`patches[${idx}] must be an object`);
    }
    const obj = entry as Record<string, unknown>;
    if (typeof obj.old !== "string" || typeof obj.new !== "string") {
      throw invalid(`patches[${idx}] requires string 'old' and 'new'`);
    }
    if (obj.path !== undefined && typeof obj.path !== "string") {
      throw invalid(`patches[${idx}].path must be a string`);
    }
    return {
      ...(obj.path !== undefined ? { path: obj.path } : {}),
      old: obj.old,
      new: obj.new,
    };
  });
}

function parseRemovePaths(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || !raw.every((item) => typeof item === "string")) {
    throw invalid("removePaths must be an array of strings");
  }
  return raw;
}

export function isArtifactsControlPostRoute(route: string | undefined): boolean {
  return route !== undefined && ARTIFACTS_POST_ROUTES.has(route);
}

export async function routeArtifactsPostRequest(
  artifacts: ArtifactsCliApi | undefined,
  route: string,
  body: Record<string, unknown>,
  callerAuth?: DelegationCallerAuthContext,
): Promise<unknown> {
  if (!artifacts) {
    throw new DelegationControlError(
      "UNSUPPORTED",
      "Artifacts are unavailable on this Host Runtime",
    );
  }
  const threadId = resolveManagedThreadId(body.threadId, callerAuth);

  try {
    if (route === ARTIFACTS_CLI_CREATE) {
      if (typeof body.title !== "string" || body.title.trim().length === 0) {
        throw invalid("title is required");
      }
      const kind =
        body.kind !== undefined
          ? artifactKindSchema.safeParse(body.kind)
          : { success: true as const, data: "document" as const };
      if (!kind.success) throw invalid("kind must be 'document', 'diagram', or 'web'");
      if (body.entryPath !== undefined && typeof body.entryPath !== "string") {
        throw invalid("entryPath must be a string");
      }
      if (body.diskDir !== undefined && typeof body.diskDir !== "string") {
        throw invalid("diskDir must be a string");
      }
      if (body.note !== undefined && typeof body.note !== "string") {
        throw invalid("note must be a string");
      }
      if (body.roomId !== undefined && typeof body.roomId !== "string") {
        throw invalid("roomId must be a string");
      }
      if (body.workspaceSyncPath !== undefined && typeof body.workspaceSyncPath !== "string") {
        throw invalid("workspaceSyncPath must be a string");
      }
      if (body.bindWorkspace !== undefined && typeof body.bindWorkspace !== "boolean") {
        throw invalid("bindWorkspace must be a boolean");
      }
      if (body.sourceDiskPath !== undefined && typeof body.sourceDiskPath !== "string") {
        throw invalid("sourceDiskPath must be a string");
      }
      const inlineFiles = parseInlineFiles(body.inlineFiles);
      const diskFiles = parseDiskFiles(body.diskFiles);
      const detail = await artifacts.createFromCli({
        threadId,
        kind: kind.data,
        title: body.title,
        ...(body.entryPath !== undefined ? { entryPath: body.entryPath } : {}),
        ...(inlineFiles !== undefined ? { inlineFiles } : {}),
        ...(diskFiles !== undefined ? { diskFiles } : {}),
        ...(body.diskDir !== undefined ? { diskDir: body.diskDir } : {}),
        ...(body.workspaceSyncPath !== undefined
          ? { workspaceSyncPath: body.workspaceSyncPath }
          : {}),
        ...(body.bindWorkspace !== undefined ? { bindWorkspace: body.bindWorkspace } : {}),
        ...(body.sourceDiskPath !== undefined ? { sourceDiskPath: body.sourceDiskPath } : {}),
        ...(body.note !== undefined ? { note: body.note } : {}),
        ...(body.roomId !== undefined ? { roomId: body.roomId } : {}),
        ...(typeof body.turnId === "string" ? { turnId: body.turnId } : {}),
        ...(typeof body.anchorAfterItemId === "string"
          ? { anchorAfterItemId: body.anchorAfterItemId }
          : {}),
      });
      return detail;
    }

    if (route === ARTIFACTS_CLI_UPDATE) {
      const parsedId = artifactIdSchema.safeParse(body.artifactId);
      if (!parsedId.success) throw invalid("artifactId is invalid");
      if (
        typeof body.baseVersion !== "number" ||
        !Number.isInteger(body.baseVersion) ||
        body.baseVersion < 1
      ) {
        throw invalid("baseVersion must be a positive integer");
      }
      if (body.title !== undefined && typeof body.title !== "string") {
        throw invalid("title must be a string");
      }
      if (body.entryPath !== undefined && typeof body.entryPath !== "string") {
        throw invalid("entryPath must be a string");
      }
      if (body.diskDir !== undefined && typeof body.diskDir !== "string") {
        throw invalid("diskDir must be a string");
      }
      if (body.note !== undefined && typeof body.note !== "string") {
        throw invalid("note must be a string");
      }
      if (body.roomId !== undefined && typeof body.roomId !== "string") {
        throw invalid("roomId must be a string");
      }
      const patches = parsePatches(body.patches);
      const inlineFiles = parseInlineFiles(body.inlineFiles);
      const diskFiles = parseDiskFiles(body.diskFiles);
      const removePaths = parseRemovePaths(body.removePaths);
      return await artifacts.updateFromCli({
        threadId,
        artifactId: parsedId.data,
        baseVersion: body.baseVersion,
        ...(body.title !== undefined ? { title: body.title } : {}),
        ...(body.entryPath !== undefined ? { entryPath: body.entryPath } : {}),
        ...(patches !== undefined ? { patches } : {}),
        ...(inlineFiles !== undefined ? { inlineFiles } : {}),
        ...(diskFiles !== undefined ? { diskFiles } : {}),
        ...(body.diskDir !== undefined ? { diskDir: body.diskDir } : {}),
        ...(removePaths !== undefined ? { removePaths } : {}),
        ...(body.note !== undefined ? { note: body.note } : {}),
        ...(body.roomId !== undefined ? { roomId: body.roomId } : {}),
        ...(typeof body.turnId === "string" ? { turnId: body.turnId } : {}),
        ...(typeof body.anchorAfterItemId === "string"
          ? { anchorAfterItemId: body.anchorAfterItemId }
          : {}),
      });
    }

    if (route === ARTIFACTS_CLI_READ) {
      const parsed = artifactReadFileParamsSchema.safeParse({
        artifactId: body.artifactId,
        ...(body.version !== undefined ? { version: body.version } : {}),
        ...(body.path !== undefined ? { path: body.path } : {}),
        ...(body.encoding !== undefined ? { encoding: body.encoding } : {}),
        ...(body.offset !== undefined ? { offset: body.offset } : {}),
        ...(body.limit !== undefined ? { limit: body.limit } : {}),
      });
      if (!parsed.success) throw invalid("Invalid artifact read parameters");
      const detail = await artifacts.get({
        artifactId: parsed.data.artifactId,
        ...(parsed.data.version !== undefined ? { version: parsed.data.version } : {}),
      });
      const file = await artifacts.readFile(parsed.data);
      return {
        artifact: detail.artifact,
        version: detail.version,
        file,
      };
    }

    if (route === ARTIFACTS_CLI_LIST) {
      const parsed = artifactListParamsSchema.safeParse({
        ...(body.kind !== undefined ? { kind: body.kind } : {}),
        ...(body.query !== undefined ? { query: body.query } : {}),
        ...(body.originThreadId !== undefined ? { originThreadId: body.originThreadId } : {}),
        ...(body.originRoomId !== undefined ? { originRoomId: body.originRoomId } : {}),
        ...(body.sortBy !== undefined ? { sortBy: body.sortBy } : {}),
        ...(body.limit !== undefined ? { limit: body.limit } : {}),
        ...(body.cursor !== undefined ? { cursor: body.cursor } : {}),
      });
      if (!parsed.success) throw invalid("Invalid artifact list parameters");
      return await artifacts.list(parsed.data);
    }

    if (route === ARTIFACTS_CLI_VERSIONS) {
      const parsed = artifactListVersionsParamsSchema.safeParse({
        artifactId: body.artifactId,
      });
      if (!parsed.success) throw invalid("artifactId is invalid");
      return await artifacts.listVersions(parsed.data);
    }

    if (route === ARTIFACTS_CLI_RESTORE) {
      const parsedId = artifactIdSchema.safeParse(body.artifactId);
      if (!parsedId.success) throw invalid("artifactId is invalid");
      if (
        typeof body.targetVersion !== "number" ||
        !Number.isInteger(body.targetVersion) ||
        body.targetVersion < 1
      ) {
        throw invalid("targetVersion must be a positive integer");
      }
      if (
        typeof body.baseVersion !== "number" ||
        !Number.isInteger(body.baseVersion) ||
        body.baseVersion < 1
      ) {
        throw invalid("baseVersion must be a positive integer");
      }
      if (body.note !== undefined && typeof body.note !== "string") {
        throw invalid("note must be a string");
      }
      if (body.roomId !== undefined && typeof body.roomId !== "string") {
        throw invalid("roomId must be a string");
      }
      return await artifacts.restoreFromCli({
        threadId,
        artifactId: parsedId.data,
        targetVersion: body.targetVersion,
        baseVersion: body.baseVersion,
        ...(body.note !== undefined ? { note: body.note } : {}),
        ...(body.roomId !== undefined ? { roomId: body.roomId } : {}),
        ...(typeof body.turnId === "string" ? { turnId: body.turnId } : {}),
        ...(typeof body.anchorAfterItemId === "string"
          ? { anchorAfterItemId: body.anchorAfterItemId }
          : {}),
      });
    }

    if (route === ARTIFACTS_CLI_DELETE) {
      const parsedId = artifactIdSchema.safeParse(body.artifactId);
      if (!parsedId.success) throw invalid("artifactId is invalid");
      return await artifacts.deleteFromCli(parsedId.data);
    }

    if (route === ARTIFACTS_CLI_COMMENTS_LIST) {
      let artifactId: string | undefined;
      if (body.artifactId !== undefined) {
        const parsedId = artifactIdSchema.safeParse(body.artifactId);
        if (!parsedId.success) throw invalid("artifactId is invalid");
        artifactId = parsedId.data;
      }
      if (body.includeResolved !== undefined && typeof body.includeResolved !== "boolean") {
        throw invalid("includeResolved must be a boolean");
      }
      if (body.roomId !== undefined && typeof body.roomId !== "string") {
        throw invalid("roomId must be a string");
      }
      return await artifacts.listCommentsFromCli({
        threadId,
        ...(artifactId !== undefined ? { artifactId } : {}),
        ...(body.includeResolved !== undefined ? { includeResolved: body.includeResolved } : {}),
        ...(body.roomId !== undefined ? { roomId: body.roomId } : {}),
      });
    }

    if (route === ARTIFACTS_CLI_COMMENTS_REPLY) {
      const parsedCommentId = artifactCommentIdSchema.safeParse(body.commentId);
      if (!parsedCommentId.success) throw invalid("commentId is invalid");
      if (
        typeof body.body !== "string" ||
        body.body.trim().length === 0 ||
        body.body.length > ARTIFACT_COMMENT_MAX_CHARS
      ) {
        throw invalid(`body must be 1-${ARTIFACT_COMMENT_MAX_CHARS} non-whitespace characters`);
      }
      if (body.roomId !== undefined && typeof body.roomId !== "string") {
        throw invalid("roomId must be a string");
      }
      return await artifacts.replyCommentFromCli({
        threadId,
        commentId: parsedCommentId.data,
        body: body.body,
        ...(body.roomId !== undefined ? { roomId: body.roomId } : {}),
      });
    }

    if (route === ARTIFACTS_CLI_COMMENTS_RESOLVE) {
      const parsedCommentId = artifactCommentIdSchema.safeParse(body.commentId);
      if (!parsedCommentId.success) throw invalid("commentId is invalid");
      if (body.resolved !== undefined && typeof body.resolved !== "boolean") {
        throw invalid("resolved must be a boolean");
      }
      if (body.roomId !== undefined && typeof body.roomId !== "string") {
        throw invalid("roomId must be a string");
      }
      return await artifacts.resolveCommentFromCli({
        threadId,
        commentId: parsedCommentId.data,
        ...(body.resolved !== undefined ? { resolved: body.resolved } : {}),
        ...(body.roomId !== undefined ? { roomId: body.roomId } : {}),
      });
    }

    if (route === ARTIFACTS_CLI_POLICY_SCAN) {
      return scanAgentPolicies();
    }

    if (route === ARTIFACTS_CLI_POLICY_APPLY) {
      const parsed = artifactAgentPolicyApplyParamsSchema.safeParse(body);
      if (!parsed.success) throw invalid("Invalid agent policy apply parameters");
      return applyAgentPolicies(parsed.data);
    }

    if (route === ARTIFACTS_CLI_SESSIONS_SCAN) {
      const parsed = artifactScanSessionsParamsSchema.safeParse(body);
      if (!parsed.success) throw invalid("Invalid session scan parameters");
      const ctx = artifacts.getScannerContext();
      const sessions = ctx.listScannableSessions ? await ctx.listScannableSessions() : [];
      return scanHistoricalSessionDeliverables({
        sessions,
        store: ctx.store,
        sinceDays: parsed.data.sinceDays,
        ...(ctx.now ? { now: ctx.now } : {}),
      });
    }

    if (route === ARTIFACTS_CLI_SESSIONS_IMPORT) {
      const parsed = artifactImportWorkspaceBatchParamsSchema.safeParse(body);
      if (!parsed.success) throw invalid("Invalid batch import parameters");
      const ctx = artifacts.getScannerContext();
      return await importWorkspaceBatch({
        items: parsed.data.items,
        store: ctx.store,
        emitChanged: ctx.emitChanged,
      });
    }

    throw invalid("Unknown Artifacts route");
  } catch (error) {
    wrapArtifactsError(error);
  }
}
