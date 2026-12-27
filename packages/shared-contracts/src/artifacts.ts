import { z } from "zod";
import { groupRoomIdSchema, hostThreadIdSchema } from "./ids.js";
import {
  ARTIFACT_AUTHOR_KINDS,
  ARTIFACT_EVENT_ID_PATTERN,
  ARTIFACT_ID_PATTERN,
  ARTIFACT_KINDS,
  ARTIFACT_MAX_LIST_LIMIT,
  ARTIFACT_NOTE_MAX_CHARS,
  ARTIFACT_PATH_MAX_CHARS,
  ARTIFACT_STREAM_ACTIONS,
  ARTIFACT_TITLE_MAX_CHARS,
  normalizeArtifactRelPath,
} from "./artifacts-pure.js";

export * from "./artifacts-pure.js";

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/u;
const timestampSchema = z.iso.datetime();

const nonblankString = z.string().refine((value) => value.trim().length > 0, {
  message: "String must not be empty or whitespace",
});

export const artifactIdSchema = z.string().regex(ARTIFACT_ID_PATTERN, "Invalid artifact ID");

export const artifactEventIdSchema = z
  .string()
  .regex(ARTIFACT_EVENT_ID_PATTERN, "Invalid artifact event ID");

export const artifactKindSchema = z.enum(ARTIFACT_KINDS);
export const artifactAuthorKindSchema = z.enum(ARTIFACT_AUTHOR_KINDS);
export const artifactStreamActionSchema = z.enum(ARTIFACT_STREAM_ACTIONS);

export const artifactRelPathSchema = z
  .string()
  .min(1)
  .max(ARTIFACT_PATH_MAX_CHARS)
  .refine((value) => normalizeArtifactRelPath(value) === value, {
    message: "Invalid artifact relative path",
  });

export const artifactTitleSchema = z
  .string()
  .transform((value) => value.trim())
  .pipe(z.string().min(1).max(ARTIFACT_TITLE_MAX_CHARS));

export const artifactNoteSchema = z.string().max(ARTIFACT_NOTE_MAX_CHARS);

export const artifactFileEntrySchema = z.object({
  path: artifactRelPathSchema,
  sha256: z.string().regex(SHA256_HEX_PATTERN),
  mediaType: nonblankString,
  byteLength: z.number().int().nonnegative(),
});

export const artifactVersionSummarySchema = z.object({
  version: z.number().int().positive(),
  authorKind: artifactAuthorKindSchema,
  authorId: z.string().nullable(),
  note: z.string().nullable(),
  restoredFromVersion: z.number().int().positive().nullable(),
  fileCount: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
  createdAt: timestampSchema,
});

export const artifactSummarySchema = z.object({
  id: artifactIdSchema,
  kind: artifactKindSchema,
  title: z.string().min(1).max(ARTIFACT_TITLE_MAX_CHARS),
  excerpt: z.string(),
  entryPath: artifactRelPathSchema,
  projectPath: z.string().nullable(),
  originThreadId: z.string().nullable(),
  originRoomId: z.string().nullable(),
  sourceUiCardId: z.string().nullable(),
  workspaceSyncPath: z.string().nullable(),
  headVersion: z.number().int().positive(),
  fileCount: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
  deletedAt: timestampSchema.nullable(),
});

export const artifactManifestSchema = z.object({
  artifactId: artifactIdSchema,
  version: z.number().int().positive(),
  entryPath: artifactRelPathSchema,
  files: z.array(artifactFileEntrySchema),
  totalBytes: z.number().int().nonnegative(),
});

export const artifactDetailSchema = z.object({
  artifact: artifactSummarySchema,
  version: artifactVersionSummarySchema,
  files: z.array(artifactFileEntrySchema),
});

export const artifactStreamEventSchema = z.object({
  id: artifactEventIdSchema,
  artifactId: artifactIdSchema,
  version: z.number().int().positive(),
  action: artifactStreamActionSchema,
  scopeKind: z.enum(["thread", "group"]),
  threadId: z.string().nullable(),
  turnId: z.string().nullable(),
  anchorAfterItemId: z.string().nullable(),
  roomId: z.string().nullable(),
  groupSeq: z.number().int().positive().nullable(),
  title: z.string(),
  kind: artifactKindSchema,
  summary: z.string().nullable(),
  deletedAt: timestampSchema.nullable(),
  createdAt: timestampSchema,
});

export const artifactDiffFileSchema = z.object({
  path: artifactRelPathSchema,
  status: z.enum(["added", "removed", "modified"]),
  mediaType: nonblankString,
  binary: z.boolean(),
  oldBytes: z.number().int().nonnegative(),
  newBytes: z.number().int().nonnegative(),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  oldText: z.string().optional(),
  newText: z.string().optional(),
  truncated: z.boolean().optional(),
});

export const artifactDiffResultSchema = z.object({
  artifactId: artifactIdSchema,
  fromVersion: z.number().int().positive(),
  toVersion: z.number().int().positive(),
  files: z.array(artifactDiffFileSchema),
});

export const artifactListParamsSchema = z.object({
  projectPath: z.string().optional(),
  originThreadId: z.string().optional(),
  originRoomId: z.string().optional(),
  kind: artifactKindSchema.optional(),
  query: z.string().max(200).optional(),
  deletedOnly: z.boolean().optional(),
  includeDeleted: z.boolean().optional(),
  sortBy: z.enum(["updatedAt", "createdAt", "title"]).optional(),
  limit: z.number().int().min(1).max(ARTIFACT_MAX_LIST_LIMIT).optional(),
  cursor: z.string().max(512).optional(),
});
export type ArtifactListParams = z.infer<typeof artifactListParamsSchema>;

export const artifactListResultSchema = z.object({
  items: z.array(artifactSummarySchema),
  nextCursor: z.string().nullable(),
});

export const artifactGetParamsSchema = z.object({
  artifactId: artifactIdSchema,
  version: z.number().int().positive().optional(),
  includeDeleted: z.boolean().optional(),
});
export type ArtifactGetParams = z.infer<typeof artifactGetParamsSchema>;

export const artifactGetManifestParamsSchema = z.object({
  artifactId: artifactIdSchema,
  version: z.number().int().positive().optional(),
  includeDeleted: z.boolean().optional(),
});
export type ArtifactGetManifestParams = z.infer<typeof artifactGetManifestParamsSchema>;

export const artifactReadFileParamsSchema = z.object({
  artifactId: artifactIdSchema,
  version: z.number().int().positive().optional(),
  path: artifactRelPathSchema.optional(),
  encoding: z.enum(["utf8", "base64"]).optional(),
  offset: z.number().int().nonnegative().optional(),
  limit: z
    .number()
    .int()
    .positive()
    .max(5 * 1024 * 1024)
    .optional(),
  includeDeleted: z.boolean().optional(),
});
export type ArtifactReadFileParams = z.infer<typeof artifactReadFileParamsSchema>;

export const artifactReadFileResultSchema = z.object({
  artifactId: artifactIdSchema,
  version: z.number().int().positive(),
  path: artifactRelPathSchema,
  sha256: z.string().regex(SHA256_HEX_PATTERN),
  mediaType: nonblankString,
  byteLength: z.number().int().nonnegative(),
  encoding: z.enum(["utf8", "base64"]),
  content: z.string(),
  truncated: z.boolean(),
});

export const artifactListVersionsParamsSchema = z.object({
  artifactId: artifactIdSchema,
  includeDeleted: z.boolean().optional(),
});
export type ArtifactListVersionsParams = z.infer<typeof artifactListVersionsParamsSchema>;

export const artifactListVersionsResultSchema = z.object({
  artifactId: artifactIdSchema,
  versions: z.array(artifactVersionSummarySchema),
});

export const artifactDiffVersionsParamsSchema = z.object({
  artifactId: artifactIdSchema,
  fromVersion: z.number().int().positive(),
  toVersion: z.number().int().positive(),
  includeDeleted: z.boolean().optional(),
});
export type ArtifactDiffVersionsParams = z.infer<typeof artifactDiffVersionsParamsSchema>;

export const artifactUpdateUserEditParamsSchema = z.object({
  artifactId: artifactIdSchema,
  baseVersion: z.number().int().positive(),
  content: z.string(),
  note: artifactNoteSchema.optional(),
});
export type ArtifactUpdateUserEditParams = z.infer<typeof artifactUpdateUserEditParamsSchema>;

export const artifactRenameParamsSchema = z.object({
  artifactId: artifactIdSchema,
  title: artifactTitleSchema,
});
export type ArtifactRenameParams = z.infer<typeof artifactRenameParamsSchema>;

export const artifactRestoreVersionParamsSchema = z.object({
  artifactId: artifactIdSchema,
  targetVersion: z.number().int().positive(),
  baseVersion: z.number().int().positive(),
  note: artifactNoteSchema.optional(),
});
export type ArtifactRestoreVersionParams = z.infer<typeof artifactRestoreVersionParamsSchema>;

export const artifactDeleteParamsSchema = z.object({
  artifactId: artifactIdSchema,
});
export type ArtifactDeleteParams = z.infer<typeof artifactDeleteParamsSchema>;

export const artifactRestoreDeletedParamsSchema = z.object({
  artifactId: artifactIdSchema,
});
export type ArtifactRestoreDeletedParams = z.infer<typeof artifactRestoreDeletedParamsSchema>;

export const artifactPurgeDeletedParamsSchema = z.object({
  artifactId: artifactIdSchema,
});
export type ArtifactPurgeDeletedParams = z.infer<typeof artifactPurgeDeletedParamsSchema>;

export const artifactListEventsForScopeParamsSchema = z
  .object({
    scopeKind: z.enum(["thread", "group"]),
    threadId: hostThreadIdSchema.optional(),
    roomId: groupRoomIdSchema.optional(),
  })
  .refine(
    (value) =>
      (value.scopeKind === "thread" && value.threadId !== undefined) ||
      (value.scopeKind === "group" && value.roomId !== undefined),
    { message: "threadId is required for thread scope and roomId is required for group scope" },
  );
export type ArtifactListEventsForScopeParams = z.infer<
  typeof artifactListEventsForScopeParamsSchema
>;

export const artifactListEventsForScopeResultSchema = z.object({
  events: z.array(artifactStreamEventSchema),
});
