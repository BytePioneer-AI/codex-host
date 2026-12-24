import { z } from "zod";
import { groupMemberIdSchema, groupRoomIdSchema } from "./group-chat.js";
import { hostThreadIdSchema } from "./ids.js";
import {
  WORKSPACE_FILES_CONTRACT_VERSION,
  WORKSPACE_FILES_ERROR_REASONS,
  WORKSPACE_FILES_MAX_DIRECTORY_ENTRIES,
  WORKSPACE_FILES_MAX_PATH_LENGTH,
  WORKSPACE_FILES_MAX_TEXT_LINES,
  WORKSPACE_FILES_RASTER_MEDIA_TYPES,
} from "./workspace-files-pure.js";

const positiveInteger = z.number().int().positive();
const nonnegativeInteger = z.number().int().nonnegative();

export const workspaceFilesContractVersionSchema = z.literal(WORKSPACE_FILES_CONTRACT_VERSION);

/**
 * Authoritative Host scope for read-only workspace file access. Clients supply a known
 * Group Room (optionally pinned to one active local member's worktree) or a known Thread,
 * never an arbitrary filesystem root path.
 */
export const workspaceFileScopeSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("groupRoom"),
    roomId: groupRoomIdSchema,
    memberId: groupMemberIdSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal("thread"),
    threadId: hostThreadIdSchema,
  }),
]);
export type WorkspaceFileScope = z.infer<typeof workspaceFileScopeSchema>;

export const workspaceFilesErrorReasonSchema = z.enum(WORKSPACE_FILES_ERROR_REASONS);

export const workspaceFilesErrorDataSchema = z.object({
  reason: workspaceFilesErrorReasonSchema,
  path: z.string().optional(),
  kind: z.enum(["file", "directory", "symlink", "other"]).optional(),
});
export type WorkspaceFilesErrorData = z.infer<typeof workspaceFilesErrorDataSchema>;

export const workspaceFilesEntryTypeSchema = z.enum(["file", "directory", "other"]);
export type WorkspaceFilesEntryType = z.infer<typeof workspaceFilesEntryTypeSchema>;

export const workspaceFilesDirectoryEntrySchema = z.object({
  name: z.string().min(1),
  path: z.string().min(1),
  type: workspaceFilesEntryTypeSchema,
  size: nonnegativeInteger.optional(),
});
export type WorkspaceFilesDirectoryEntry = z.infer<typeof workspaceFilesDirectoryEntrySchema>;

export const workspaceFilesListParamsSchema = z.strictObject({
  scope: workspaceFileScopeSchema,
  path: z.string().max(WORKSPACE_FILES_MAX_PATH_LENGTH).optional(),
  limit: z.number().int().min(1).max(WORKSPACE_FILES_MAX_DIRECTORY_ENTRIES).optional(),
});
export type WorkspaceFilesListParams = z.infer<typeof workspaceFilesListParamsSchema>;

export const workspaceFilesListResultSchema = z.object({
  contractVersion: workspaceFilesContractVersionSchema,
  path: z.string(),
  entries: z.array(workspaceFilesDirectoryEntrySchema),
  truncated: z.boolean(),
});
export type WorkspaceFilesListResult = z.infer<typeof workspaceFilesListResultSchema>;

export const workspaceFilesStatParamsSchema = z.strictObject({
  scope: workspaceFileScopeSchema,
  path: z.string().max(WORKSPACE_FILES_MAX_PATH_LENGTH).optional(),
});
export type WorkspaceFilesStatParams = z.infer<typeof workspaceFilesStatParamsSchema>;

export const workspaceFilesStatResultSchema = z.object({
  contractVersion: workspaceFilesContractVersionSchema,
  path: z.string(),
  name: z.string(),
  type: workspaceFilesEntryTypeSchema,
  version: z.string().min(1),
  size: nonnegativeInteger.optional(),
  mtimeMs: z.number().nonnegative(),
});
export type WorkspaceFilesStatResult = z.infer<typeof workspaceFilesStatResultSchema>;

export const workspaceFilesReadModeSchema = z.enum(["auto", "text", "image"]);
export type WorkspaceFilesReadMode = z.infer<typeof workspaceFilesReadModeSchema>;

export const workspaceFilesReadParamsSchema = z.strictObject({
  scope: workspaceFileScopeSchema,
  path: z.string().min(1).max(WORKSPACE_FILES_MAX_PATH_LENGTH),
  mode: workspaceFilesReadModeSchema.optional(),
  offset: positiveInteger.optional(),
  limit: z.number().int().min(1).max(WORKSPACE_FILES_MAX_TEXT_LINES).optional(),
});
export type WorkspaceFilesReadParams = z.infer<typeof workspaceFilesReadParamsSchema>;

const workspaceFilesReadBaseFields = {
  contractVersion: workspaceFilesContractVersionSchema,
  path: z.string().min(1),
  size: nonnegativeInteger,
  version: z.string().min(1),
  mtimeMs: z.number().nonnegative(),
} as const;

export const workspaceFilesReadTextResultSchema = z.object({
  ...workspaceFilesReadBaseFields,
  kind: z.literal("text"),
  offset: positiveInteger,
  text: z.string(),
  lines: nonnegativeInteger,
  eof: z.boolean(),
});
export type WorkspaceFilesReadTextResult = z.infer<typeof workspaceFilesReadTextResultSchema>;

export const workspaceFilesReadImageResultSchema = z.object({
  ...workspaceFilesReadBaseFields,
  kind: z.literal("image"),
  mediaType: z.enum(WORKSPACE_FILES_RASTER_MEDIA_TYPES),
  dataBase64: z.string(),
  width: positiveInteger,
  height: positiveInteger,
});
export type WorkspaceFilesReadImageResult = z.infer<typeof workspaceFilesReadImageResultSchema>;

export const workspaceFilesReadBinaryResultSchema = z.object({
  ...workspaceFilesReadBaseFields,
  kind: z.literal("binary"),
  reason: z.enum(["binary-content", "invalid-image"]),
  fallbackAction: z.literal("open-external"),
});
export type WorkspaceFilesReadBinaryResult = z.infer<typeof workspaceFilesReadBinaryResultSchema>;

export const workspaceFilesReadTooLargeResultSchema = z.object({
  ...workspaceFilesReadBaseFields,
  kind: z.literal("too-large"),
  reason: z.enum(["text-too-large", "image-too-large", "image-too-many-pixels"]),
  limitBytes: positiveInteger.optional(),
  limitPixels: positiveInteger.optional(),
  fallbackAction: z.literal("open-external"),
});
export type WorkspaceFilesReadTooLargeResult = z.infer<
  typeof workspaceFilesReadTooLargeResultSchema
>;

export const workspaceFilesReadUnsupportedResultSchema = z.object({
  ...workspaceFilesReadBaseFields,
  kind: z.literal("unsupported"),
  reason: z.enum(["unsafe-inline-format", "not-raster-image"]),
  format: z.enum(["svg", "html"]).optional(),
  fallbackAction: z.literal("open-external"),
});
export type WorkspaceFilesReadUnsupportedResult = z.infer<
  typeof workspaceFilesReadUnsupportedResultSchema
>;

export const workspaceFilesReadResultSchema = z.discriminatedUnion("kind", [
  workspaceFilesReadTextResultSchema,
  workspaceFilesReadImageResultSchema,
  workspaceFilesReadBinaryResultSchema,
  workspaceFilesReadTooLargeResultSchema,
  workspaceFilesReadUnsupportedResultSchema,
]);
export type WorkspaceFilesReadResult = z.infer<typeof workspaceFilesReadResultSchema>;
