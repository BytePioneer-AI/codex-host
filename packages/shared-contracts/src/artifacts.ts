import { z } from "zod";
import { groupRoomIdSchema, hostThreadIdSchema } from "./ids.js";
import { uiCardIdSchema } from "./ui-cards.js";
import {
  ARTIFACT_ANCHOR_STATUSES,
  ARTIFACT_AUTHOR_KINDS,
  ARTIFACT_COMMENT_ID_PATTERN,
  ARTIFACT_COMMENT_MAX_CHARS,
  ARTIFACT_COMMENT_STATUSES,
  ARTIFACT_EVENT_ID_PATTERN,
  ARTIFACT_ID_PATTERN,
  ARTIFACT_KINDS,
  ARTIFACT_MAX_LIST_LIMIT,
  ARTIFACT_NOTE_MAX_CHARS,
  ARTIFACT_OPEN_LOCAL_MODES,
  ARTIFACT_PATH_MAX_CHARS,
  ARTIFACT_REPLY_ID_PATTERN,
  ARTIFACT_SHARE_ACCESS_MODES,
  ARTIFACT_SHARE_PROVIDERS,
  ARTIFACT_SHARE_RENDERED_SVG_MAX_CHARS,
  ARTIFACT_SHARE_TTL_OPTIONS,
  ARTIFACT_STREAM_ACTIONS,
  ARTIFACT_TITLE_MAX_CHARS,
  ARTIFACT_USER_CREATE_KINDS,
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

export const artifactCommentIdSchema = z
  .string()
  .regex(ARTIFACT_COMMENT_ID_PATTERN, "Invalid artifact comment ID");

export const artifactReplyIdSchema = z
  .string()
  .regex(ARTIFACT_REPLY_ID_PATTERN, "Invalid artifact comment reply ID");

export const artifactKindSchema = z.enum(ARTIFACT_KINDS);
export const artifactUserCreateKindSchema = z.enum(ARTIFACT_USER_CREATE_KINDS);
export const artifactAuthorKindSchema = z.enum(ARTIFACT_AUTHOR_KINDS);
export const artifactStreamActionSchema = z.enum(ARTIFACT_STREAM_ACTIONS);
export const artifactCommentStatusSchema = z.enum(ARTIFACT_COMMENT_STATUSES);
export const artifactAnchorStatusSchema = z.enum(ARTIFACT_ANCHOR_STATUSES);
export const artifactShareProviderSchema = z.enum(ARTIFACT_SHARE_PROVIDERS);
export const artifactShareAccessModeSchema = z.enum(ARTIFACT_SHARE_ACCESS_MODES);
export const artifactShareTtlDaysSchema = z.union([
  z.literal(ARTIFACT_SHARE_TTL_OPTIONS[0]),
  z.literal(ARTIFACT_SHARE_TTL_OPTIONS[1]),
]);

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

export const artifactShareRecordSchema = z.object({
  artifactId: artifactIdSchema,
  provider: artifactShareProviderSchema,
  remoteRef: nonblankString.max(256),
  shareUrl: nonblankString.max(1024),
  accountId: z.string().nullable(),
  titleSnapshot: z.string().max(ARTIFACT_TITLE_MAX_CHARS),
  publishedVersion: z.number().int().positive(),
  revision: z.number().int().positive(),
  accessMode: artifactShareAccessModeSchema,
  expiresAt: timestampSchema.nullable(),
  publishedAt: timestampSchema,
  updatedAt: timestampSchema,
  localArtifactDeleted: z.boolean().optional(),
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
  sentCommentCount: z.number().int().nonnegative().optional(),
  shares: z.array(artifactShareRecordSchema).optional(),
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

export const artifactCreateUserParamsSchema = z.object({
  kind: artifactUserCreateKindSchema,
  title: artifactTitleSchema,
  entryPath: artifactRelPathSchema.optional(),
  content: z.string(),
  projectPath: z.string().min(1).nullable().optional(),
  note: artifactNoteSchema.optional(),
});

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

// Wave 2: Promote from HTML UI card
export const artifactPromoteFromUiCardParamsSchema = z.object({
  cardId: uiCardIdSchema,
  title: artifactTitleSchema.optional(),
});
export type ArtifactPromoteFromUiCardParams = z.infer<typeof artifactPromoteFromUiCardParamsSchema>;

export const artifactListBySourceUiCardsParamsSchema = z.object({
  cardIds: z.array(uiCardIdSchema).max(200),
});
export type ArtifactListBySourceUiCardsParams = z.infer<
  typeof artifactListBySourceUiCardsParamsSchema
>;

// Wave 3: Comments (lean draft -> sent -> resolved)
const unitRatioSchema = z.number().min(0).max(1);

export const artifactCommentAnchorSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("document_text"),
    filePath: artifactRelPathSchema,
    headingSlug: z.string().max(200).optional(),
    quote: z.string().min(1).max(500),
    prefix: z.string().max(120).optional(),
    suffix: z.string().max(120).optional(),
    lineStart: z.number().int().positive().optional(),
    lineEnd: z.number().int().positive().optional(),
  }),
  z.object({
    kind: z.literal("web_element"),
    filePath: artifactRelPathSchema,
    selector: z.string().min(1).max(512),
    tagName: z.string().min(1).max(64),
    textExcerpt: z.string().max(200).optional(),
    rectRatio: z
      .object({
        x: unitRatioSchema,
        y: unitRatioSchema,
        w: unitRatioSchema,
        h: unitRatioSchema,
      })
      .optional(),
  }),
  z.object({
    kind: z.literal("diagram_region"),
    filePath: artifactRelPathSchema,
    nodeId: z.string().max(200).optional(),
    label: z.string().max(200).optional(),
    pointRatio: z.object({ x: unitRatioSchema, y: unitRatioSchema }).optional(),
  }),
  z.object({
    kind: z.literal("general"),
    filePath: artifactRelPathSchema.optional(),
  }),
]);

export const artifactCommentTargetScopeSchema = z.object({
  hostId: nonblankString.max(128),
  scopeKind: z.enum(["thread", "group"]),
  threadId: z.string().min(1).optional(),
  roomId: z.string().min(1).optional(),
});

export const artifactCommentReplySchema = z.object({
  id: artifactReplyIdSchema,
  authorKind: z.enum(["user", "agent"]),
  authorId: z.string().nullable(),
  body: z.string().min(1).max(ARTIFACT_COMMENT_MAX_CHARS),
  createdAt: timestampSchema,
});

export const artifactCommentRecordSchema = z.object({
  id: artifactCommentIdSchema,
  artifactId: artifactIdSchema,
  anchorVersion: z.number().int().positive(),
  anchor: artifactCommentAnchorSchema,
  anchorStatus: artifactAnchorStatusSchema,
  body: z.string().min(1).max(ARTIFACT_COMMENT_MAX_CHARS),
  status: artifactCommentStatusSchema,
  targetScope: artifactCommentTargetScopeSchema.nullable(),
  sentAt: timestampSchema.nullable(),
  resolvedAt: timestampSchema.nullable(),
  resolvedBy: z.string().nullable(),
  replies: z.array(artifactCommentReplySchema),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
});

export const artifactCommentsListParamsSchema = z.object({
  artifactId: artifactIdSchema.optional(),
  status: artifactCommentStatusSchema.optional(),
  scopeKind: z.enum(["thread", "group"]).optional(),
  threadId: z.string().min(1).optional(),
  roomId: z.string().min(1).optional(),
  includeResolved: z.boolean().optional(),
});
export type ArtifactCommentsListParams = z.infer<typeof artifactCommentsListParamsSchema>;

export const artifactCommentsCreateDraftParamsSchema = z.object({
  artifactId: artifactIdSchema,
  anchorVersion: z.number().int().positive(),
  anchor: artifactCommentAnchorSchema,
  body: nonblankString.max(ARTIFACT_COMMENT_MAX_CHARS),
  targetScope: artifactCommentTargetScopeSchema.nullable().optional(),
});
export type ArtifactCommentsCreateDraftParams = z.infer<
  typeof artifactCommentsCreateDraftParamsSchema
>;

export const artifactCommentsUpdateDraftParamsSchema = z.object({
  commentId: artifactCommentIdSchema,
  body: nonblankString.max(ARTIFACT_COMMENT_MAX_CHARS),
});
export type ArtifactCommentsUpdateDraftParams = z.infer<
  typeof artifactCommentsUpdateDraftParamsSchema
>;

export const artifactCommentsDeleteDraftParamsSchema = z.object({
  commentId: artifactCommentIdSchema,
});
export type ArtifactCommentsDeleteDraftParams = z.infer<
  typeof artifactCommentsDeleteDraftParamsSchema
>;

export const artifactCommentsMarkSentParamsSchema = z.object({
  commentIds: z.array(artifactCommentIdSchema).min(1).max(100),
  targetScope: artifactCommentTargetScopeSchema.optional(),
});
export type ArtifactCommentsMarkSentParams = z.infer<typeof artifactCommentsMarkSentParamsSchema>;

export const artifactCommentsReplyParamsSchema = z.object({
  commentId: artifactCommentIdSchema,
  body: nonblankString.max(ARTIFACT_COMMENT_MAX_CHARS),
  authorKind: z.enum(["user", "agent"]).optional(),
  authorId: z.string().max(128).optional(),
});
export type ArtifactCommentsReplyParams = z.infer<typeof artifactCommentsReplyParamsSchema>;

export const artifactCommentsResolveParamsSchema = z.object({
  commentId: artifactCommentIdSchema,
  resolved: z.boolean().optional(),
  resolvedBy: z.string().max(128).optional(),
});
export type ArtifactCommentsResolveParams = z.infer<typeof artifactCommentsResolveParamsSchema>;

// Wave 3: Workspace .md sync
export const artifactWorkspaceSyncParamsSchema = z.object({
  artifactId: artifactIdSchema,
  action: z.enum(["status", "diff", "bind", "unbind", "pull", "push"]),
  relPath: z.string().min(1).max(ARTIFACT_PATH_MAX_CHARS).optional(),
  baseVersion: z.number().int().positive().optional(),
  expectedDiskSha256: z.string().regex(SHA256_HEX_PATTERN).nullable().optional(),
  force: z.boolean().optional(),
});
export type ArtifactWorkspaceSyncParams = z.infer<typeof artifactWorkspaceSyncParamsSchema>;

// Wave 4: Host share-ledger persistence & Web share execution
export const artifactSharesListParamsSchema = z.object({
  artifactId: artifactIdSchema.optional(),
  provider: artifactShareProviderSchema.optional(),
});
export type ArtifactSharesListParams = z.infer<typeof artifactSharesListParamsSchema>;

export const artifactSharesUpsertParamsSchema = z.object({
  share: artifactShareRecordSchema,
});
export type ArtifactSharesUpsertParams = z.infer<typeof artifactSharesUpsertParamsSchema>;

export const artifactSharesRemoveParamsSchema = z.object({
  artifactId: artifactIdSchema,
  provider: artifactShareProviderSchema,
});
export type ArtifactSharesRemoveParams = z.infer<typeof artifactSharesRemoveParamsSchema>;

export const artifactShareStatusParamsSchema = z.object({
  artifactId: artifactIdSchema.optional(),
  hostId: z.string().optional(),
});
export type ArtifactShareStatusParams = z.infer<typeof artifactShareStatusParamsSchema>;

export const artifactSharePublishParamsSchema = z.object({
  artifactId: artifactIdSchema,
  version: z.number().int().positive().optional(),
  provider: artifactShareProviderSchema,
  accessMode: artifactShareAccessModeSchema.optional(),
  accessCode: z.string().max(32).optional(),
  ttlDays: artifactShareTtlDaysSchema.optional(),
  customSubdomain: z.string().max(64).nullable().optional(),
  customPath: z.string().max(128).nullable().optional(),
  renderedSvg: z.string().max(ARTIFACT_SHARE_RENDERED_SVG_MAX_CHARS).optional(),
  hostId: z.string().optional(),
});
export type ArtifactSharePublishParams = z.infer<typeof artifactSharePublishParamsSchema>;

export const artifactShareUpdateParamsSchema = z.object({
  artifactId: artifactIdSchema,
  version: z.number().int().positive().optional(),
  provider: artifactShareProviderSchema,
  accessMode: artifactShareAccessModeSchema.optional(),
  accessCode: z.string().max(32).optional(),
  resetAccessCode: z.boolean().optional(),
  ttlDays: artifactShareTtlDaysSchema.optional(),
  customSubdomain: z.string().max(64).nullable().optional(),
  customPath: z.string().max(128).nullable().optional(),
  renderedSvg: z.string().max(ARTIFACT_SHARE_RENDERED_SVG_MAX_CHARS).optional(),
  hostId: z.string().optional(),
});
export type ArtifactShareUpdateParams = z.infer<typeof artifactShareUpdateParamsSchema>;

export const artifactShareSubdomainParamsSchema = z.object({
  subdomain: nonblankString.max(64),
});
export type ArtifactShareSubdomainParams = z.infer<typeof artifactShareSubdomainParamsSchema>;

export const artifactShareOfficialProfileSchema = z.object({
  subdomains: z.array(z.string()),
  maxSubdomains: z.number().int().nonnegative(),
  activeShares: z.number().int().nonnegative(),
  maxShares: z.number().int().nonnegative(),
  usedBytes: z.number().int().nonnegative(),
  quotaBytes: z.number().int().nonnegative(),
  baseDomain: z.string().min(1),
});

export const artifactShareRevokeParamsSchema = z.object({
  artifactId: artifactIdSchema,
  provider: artifactShareProviderSchema,
  hostId: z.string().optional(),
});
export type ArtifactShareRevokeParams = z.infer<typeof artifactShareRevokeParamsSchema>;

export const artifactShareProviderConfigSetParamsSchema = z.object({
  provider: z.literal("cloudflare_byo"),
  accountId: nonblankString.max(128),
  apiToken: nonblankString.max(512),
  subdomain: z.string().max(128).optional(),
});
export type ArtifactShareProviderConfigSetParams = z.infer<
  typeof artifactShareProviderConfigSetParamsSchema
>;

export const artifactOpenLocalModeSchema = z.enum(ARTIFACT_OPEN_LOCAL_MODES);

export const artifactOpenLocalParamsSchema = z.object({
  artifactId: artifactIdSchema,
  version: z.number().int().positive().optional(),
  path: artifactRelPathSchema.optional(),
  mode: artifactOpenLocalModeSchema.optional(),
});

export const artifactOpenLocalResultSchema = z.object({
  opened: z.literal(true),
  mode: artifactOpenLocalModeSchema,
  source: z.enum(["workspace", "materialized"]),
  path: nonblankString,
});

export const ARTIFACT_POLICY_AGENT_IDS = ["antigravity", "claude-code", "codex", "hermes"] as const;
export type ArtifactPolicyAgentId = (typeof ARTIFACT_POLICY_AGENT_IDS)[number];

export const artifactPolicyAgentIdSchema = z.enum(ARTIFACT_POLICY_AGENT_IDS);

export const artifactPolicyStatusSchema = z.enum([
  "not_installed",
  "unconfigured",
  "enabled",
  "outdated",
]);
export type ArtifactPolicyStatus = z.infer<typeof artifactPolicyStatusSchema>;

export const artifactAgentPolicyEntrySchema = z.object({
  id: artifactPolicyAgentIdSchema,
  displayName: nonblankString,
  configPath: nonblankString,
  detected: z.boolean(),
  status: artifactPolicyStatusSchema,
});
export type ArtifactAgentPolicyEntry = z.infer<typeof artifactAgentPolicyEntrySchema>;

export const artifactAgentPolicyScanParamsSchema = z.object({});
export type ArtifactAgentPolicyScanParams = z.infer<typeof artifactAgentPolicyScanParamsSchema>;

export const artifactAgentPolicyScanResultSchema = z.object({
  agents: z.array(artifactAgentPolicyEntrySchema),
});
export type ArtifactAgentPolicyScanResult = z.infer<typeof artifactAgentPolicyScanResultSchema>;

export const artifactAgentPolicyApplyParamsSchema = z.object({
  enableAgentIds: z.array(artifactPolicyAgentIdSchema).default([]),
  disableAgentIds: z.array(artifactPolicyAgentIdSchema).default([]),
});
export type ArtifactAgentPolicyApplyParams = z.infer<typeof artifactAgentPolicyApplyParamsSchema>;

export const artifactAgentPolicyApplyResultSchema = z.object({
  updated: z.array(
    z.object({
      id: artifactPolicyAgentIdSchema,
      action: z.enum(["enabled", "updated", "disabled", "unchanged"]),
      configPath: nonblankString,
    }),
  ),
  agents: z.array(artifactAgentPolicyEntrySchema),
});
export type ArtifactAgentPolicyApplyResult = z.infer<typeof artifactAgentPolicyApplyResultSchema>;

export const artifactScanSessionsParamsSchema = z.object({
  sinceDays: z.number().int().positive().max(3650).nullable().optional(),
});
export type ArtifactScanSessionsParams = z.infer<typeof artifactScanSessionsParamsSchema>;

export const artifactSessionCandidateSchema = z.object({
  relPath: artifactRelPathSchema,
  kind: artifactKindSchema,
  title: z.string().min(1).max(ARTIFACT_TITLE_MAX_CHARS),
  byteLength: z.number().int().nonnegative(),
  bindable: z.boolean(),
  alreadyBound: z.boolean(),
});
export type ArtifactSessionCandidate = z.infer<typeof artifactSessionCandidateSchema>;

export const artifactScannedSessionSchema = z.object({
  threadId: z.string().nullable(),
  title: z.string(),
  harnessId: z.string().nullable(),
  projectPath: nonblankString,
  updatedAt: z.string().nullable(),
  candidates: z.array(artifactSessionCandidateSchema),
});
export type ArtifactScannedSession = z.infer<typeof artifactScannedSessionSchema>;

export const artifactScanSessionsResultSchema = z.object({
  sessions: z.array(artifactScannedSessionSchema),
});
export type ArtifactScanSessionsResult = z.infer<typeof artifactScanSessionsResultSchema>;

export const artifactImportBatchItemSchema = z.object({
  projectPath: nonblankString,
  relPath: artifactRelPathSchema,
  title: artifactTitleSchema.optional(),
  kind: artifactKindSchema.optional(),
  originThreadId: z.string().nullable().optional(),
  bindWorkspace: z.boolean().optional(),
});
export type ArtifactImportBatchItem = z.infer<typeof artifactImportBatchItemSchema>;

export const artifactImportWorkspaceBatchParamsSchema = z.object({
  items: z.array(artifactImportBatchItemSchema).min(1).max(200),
});
export type ArtifactImportWorkspaceBatchParams = z.infer<
  typeof artifactImportWorkspaceBatchParamsSchema
>;

export const artifactImportWorkspaceBatchResultSchema = z.object({
  imported: z.array(
    z.object({
      projectPath: nonblankString,
      relPath: artifactRelPathSchema,
      artifactId: artifactIdSchema,
      bound: z.boolean(),
    }),
  ),
  skipped: z.array(
    z.object({
      projectPath: nonblankString,
      relPath: artifactRelPathSchema,
      reason: nonblankString,
    }),
  ),
  failed: z.array(
    z.object({
      projectPath: nonblankString,
      relPath: artifactRelPathSchema,
      error: nonblankString,
    }),
  ),
});
export type ArtifactImportWorkspaceBatchResult = z.infer<
  typeof artifactImportWorkspaceBatchResultSchema
>;
