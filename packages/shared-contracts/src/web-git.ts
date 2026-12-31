import { z } from "zod";

export const WEB_GIT_METHODS = {
  repos: "codexhost/git/repos",
  addRepo: "codexhost/git/addRepo",
  removeRepo: "codexhost/git/removeRepo",
  removeWorktree: "codexhost/git/removeWorktree",
  status: "codexhost/git/status",
  diff: "codexhost/git/diff",
  log: "codexhost/git/log",
  commitFiles: "codexhost/git/commitFiles",
  branches: "codexhost/git/branches",
  stage: "codexhost/git/stage",
  unstage: "codexhost/git/unstage",
  discard: "codexhost/git/discard",
  applyPatch: "codexhost/git/applyPatch",
  commit: "codexhost/git/commit",
  push: "codexhost/git/push",
  pull: "codexhost/git/pull",
  checkout: "codexhost/git/checkout",
  stashList: "codexhost/git/stashList",
  stashPush: "codexhost/git/stashPush",
  stashApply: "codexhost/git/stashApply",
  stashPop: "codexhost/git/stashPop",
  stashDrop: "codexhost/git/stashDrop",
  abortOperation: "codexhost/git/abortOperation",
} as const;

export type WebGitMethod = (typeof WEB_GIT_METHODS)[keyof typeof WEB_GIT_METHODS];

export const WEB_GIT_READONLY_METHODS = [
  WEB_GIT_METHODS.repos,
  WEB_GIT_METHODS.status,
  WEB_GIT_METHODS.diff,
  WEB_GIT_METHODS.log,
  WEB_GIT_METHODS.commitFiles,
  WEB_GIT_METHODS.branches,
] as const;

export type WebGitReadonlyMethod = (typeof WEB_GIT_READONLY_METHODS)[number];

export const MAX_WEB_GIT_LOG_LIMIT = 200;
export const MAX_WEB_GIT_LOG_SKIP = 100_000;
export const MAX_WEB_GIT_PATH_LENGTH = 4096;
export const MAX_WEB_GIT_SESSION_ID_LENGTH = 1024;

const WEB_GIT_COMMIT_SHA_PATTERN = /^[0-9a-fA-F]{4,64}$/u;
const WEB_GIT_WINDOWS_DRIVE_PATTERN = /^[a-zA-Z]:/u;

function hasWebGitControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function isValidGitRelativePath(rawPath: string): boolean {
  if (
    rawPath.length === 0 ||
    rawPath.length > MAX_WEB_GIT_PATH_LENGTH ||
    hasWebGitControlChar(rawPath) ||
    rawPath.includes("\\") ||
    rawPath.startsWith("/") ||
    WEB_GIT_WINDOWS_DRIVE_PATTERN.test(rawPath)
  ) {
    return false;
  }
  const segments = rawPath.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      return false;
    }
    const colonIdx = segment.indexOf(":");
    const strippedStream = colonIdx >= 0 ? segment.slice(0, colonIdx) : segment;
    const normalizedBase = strippedStream.replace(/[. ]+$/u, "").toLowerCase();
    if (
      normalizedBase === "" ||
      normalizedBase === "." ||
      normalizedBase === ".." ||
      normalizedBase === ".git" ||
      /^git~[0-9]+$/u.test(normalizedBase)
    ) {
      return false;
    }
  }
  return true;
}

export const WEB_GIT_ERROR_CODES = {
  invalidRequest: "git/invalid-request",
  invalidPath: "git/invalid-path",
  notRepo: "git/not-repo",
  remoteUnsupported: "git/remote-unsupported",
  remoteOffline: "git/remote-offline",
  permissionDenied: "git/permission-denied",
  commandFailed: "git/command-failed",
  worktreeDirty: "git/worktree-dirty",
  timeout: "git/timeout",
} as const;

export type WebGitErrorCode = (typeof WEB_GIT_ERROR_CODES)[keyof typeof WEB_GIT_ERROR_CODES];

export const gitWorkspaceTransportSchema = z.enum([
  "local",
  "ssh",
  "remote-peer",
  "remote-control",
]);
export type GitWorkspaceTransport = z.infer<typeof gitWorkspaceTransportSchema>;

export const gitUnavailableReasonSchema = z.enum([
  "remote-offline",
  "permission-denied",
  "remote-unsupported",
  "upgrade-required",
  "host-unsupported",
  "transport-disabled",
  "unsubmitted-draft",
  "not-repo",
  "no-workspace",
]);
export type GitUnavailableReason = z.infer<typeof gitUnavailableReasonSchema>;

export const gitTransportCapabilitySchema = z.object({
  supported: z.boolean(),
  readOnly: z.literal(true),
});
export type GitTransportCapability = z.infer<typeof gitTransportCapabilitySchema>;

export const gitRemoteCapabilitiesSchema = z.object({
  ssh: gitTransportCapabilitySchema,
  remotePeer: gitTransportCapabilitySchema,
});
export type GitRemoteCapabilities = z.infer<typeof gitRemoteCapabilitiesSchema>;

export const gitRepoKindSchema = z.enum(["current", "worktree", "subrepo", "manual"]);
export type GitRepoKind = z.infer<typeof gitRepoKindSchema>;

export const gitRepoDescriptorSchema = z.object({
  repoRoot: z.string(),
  name: z.string(),
  displayPath: z.string(),
  kind: gitRepoKindSchema,
  branch: z.string().optional(),
  detached: z.boolean().optional(),
  headSha: z.string().optional(),
  isMainWorktree: z.boolean().optional(),
  managedWorktree: z.boolean().optional(),
  canWrite: z.boolean(),
  removable: z.boolean(),
});
export type GitRepoDescriptor = z.infer<typeof gitRepoDescriptorSchema>;

export const webGitReposParamsSchema = z.object({
  sessionId: z.string().min(1),
});
export type WebGitReposParams = z.infer<typeof webGitReposParamsSchema>;

export const webGitReposResultSchema = z.object({
  workspaceRoot: z.string().optional(),
  repos: z.array(gitRepoDescriptorSchema),
  rootErrors: z
    .array(
      z.object({
        root: z.string(),
        code: z.enum([WEB_GIT_ERROR_CODES.commandFailed, WEB_GIT_ERROR_CODES.timeout]),
        message: z.string(),
      }),
    )
    .optional(),
  defaultRepoRoot: z.string().optional(),
  reason: z.string().optional(),
  transport: gitWorkspaceTransportSchema.optional(),
  remoteCapabilities: gitRemoteCapabilitiesSchema.optional(),
});
export type WebGitReposResult = z.infer<typeof webGitReposResultSchema>;

export const webGitAddRepoParamsSchema = z.object({
  sessionId: z.string().min(1),
  path: z.string().min(1),
});
export type WebGitAddRepoParams = z.infer<typeof webGitAddRepoParamsSchema>;

export const webGitRemoveRepoParamsSchema = z.object({
  sessionId: z.string().min(1),
  repoPath: z.string().min(1),
});
export type WebGitRemoveRepoParams = z.infer<typeof webGitRemoveRepoParamsSchema>;

export const webGitRemoveWorktreeParamsSchema = z.object({
  sessionId: z.string().min(1),
  repoPath: z.string().min(1),
  force: z.boolean().optional(),
});
export type WebGitRemoveWorktreeParams = z.infer<typeof webGitRemoveWorktreeParamsSchema>;

export const gitFileStatusSchema = z.enum([
  "added",
  "modified",
  "deleted",
  "renamed",
  "copied",
  "untracked",
  "conflicted",
]);
export type GitFileStatus = z.infer<typeof gitFileStatusSchema>;

export const gitFileEntrySchema = z.object({
  path: z.string(),
  originalPath: z.string().optional(),
  status: gitFileStatusSchema,
  additions: z.number().int().nonnegative().optional(),
  deletions: z.number().int().nonnegative().optional(),
  binary: z.boolean().optional(),
});
export type GitFileEntry = z.infer<typeof gitFileEntrySchema>;

export const gitDiffTotalsSchema = z.object({
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
});
export type GitDiffTotals = z.infer<typeof gitDiffTotalsSchema>;

export const gitInProgressOperationSchema = z.enum(["merge", "rebase", "cherry-pick", "revert"]);
export type GitInProgressOperation = z.infer<typeof gitInProgressOperationSchema>;

export const webGitStatusParamsSchema = z.object({
  sessionId: z.string().min(1),
  repoPath: z.string().min(1).optional(),
});
export type WebGitStatusParams = z.infer<typeof webGitStatusParamsSchema>;

export const webGitStatusResultSchema = z.object({
  isGitRepo: z.boolean(),
  repoRoot: z.string().optional(),
  branch: z.string().optional(),
  detached: z.boolean().optional(),
  headSha: z.string().optional(),
  upstream: z.string().optional(),
  ahead: z.number().int().nonnegative(),
  behind: z.number().int().nonnegative(),
  staged: z.array(gitFileEntrySchema),
  unstaged: z.array(gitFileEntrySchema),
  conflicted: z.array(gitFileEntrySchema),
  stagedTotals: gitDiffTotalsSchema,
  unstagedTotals: gitDiffTotalsSchema,
  canWrite: z.boolean(),
  reason: z.string().optional(),
  inProgressOperation: gitInProgressOperationSchema.optional(),
  transport: gitWorkspaceTransportSchema.optional(),
});
export type WebGitStatusResult = z.infer<typeof webGitStatusResultSchema>;

export const gitDiffScopeSchema = z.enum(["staged", "unstaged", "commit", "head"]);
export type GitDiffScope = z.infer<typeof gitDiffScopeSchema>;

export const webGitDiffParamsSchema = z.object({
  sessionId: z.string().min(1),
  repoPath: z.string().min(1).optional(),
  path: z.string(),
  scope: gitDiffScopeSchema,
  commitSha: z.string().min(1).optional(),
  force: z.boolean().optional(),
});
export type WebGitDiffParams = z.infer<typeof webGitDiffParamsSchema>;

export const webGitDiffResultSchema = z.object({
  path: z.string(),
  originalPath: z.string().optional(),
  status: gitFileStatusSchema,
  scope: gitDiffScopeSchema,
  commitSha: z.string().optional(),
  binary: z.boolean(),
  tooLarge: z.boolean(),
  totalLines: z.number().int().nonnegative(),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  patch: z.string(),
  oldContent: z.string().optional(),
  indexContent: z.string().optional(),
  newContent: z.string().optional(),
  truncatedReason: z.string().optional(),
});
export type WebGitDiffResult = z.infer<typeof webGitDiffResultSchema>;

export const gitCommitRefKindSchema = z.enum(["head", "branch", "remote", "tag"]);
export type GitCommitRefKind = z.infer<typeof gitCommitRefKindSchema>;

export const gitCommitRefSchema = z.object({
  kind: gitCommitRefKindSchema,
  name: z.string(),
});
export type GitCommitRef = z.infer<typeof gitCommitRefSchema>;

export const gitCommitNodeSchema = z.object({
  sha: z.string(),
  shortSha: z.string(),
  parents: z.array(z.string()),
  subject: z.string(),
  body: z.string().optional(),
  authorName: z.string(),
  authorEmail: z.string().optional(),
  authoredAt: z.string(),
  refs: z.array(gitCommitRefSchema),
});
export type GitCommitNode = z.infer<typeof gitCommitNodeSchema>;

export const webGitLogParamsSchema = z.object({
  sessionId: z.string().min(1),
  repoPath: z.string().min(1).optional(),
  limit: z.number().int().min(1).max(200).optional(),
  skip: z.number().int().min(0).optional(),
  all: z.boolean().optional(),
});
export type WebGitLogParams = z.infer<typeof webGitLogParamsSchema>;

export const webGitLogResultSchema = z.object({
  commits: z.array(gitCommitNodeSchema),
  hasMore: z.boolean(),
});
export type WebGitLogResult = z.infer<typeof webGitLogResultSchema>;

export const webGitCommitFilesParamsSchema = z.object({
  sessionId: z.string().min(1),
  repoPath: z.string().min(1).optional(),
  sha: z.string().min(1),
});
export type WebGitCommitFilesParams = z.infer<typeof webGitCommitFilesParamsSchema>;

export const webGitCommitFilesResultSchema = z.object({
  sha: z.string(),
  shortSha: z.string(),
  subject: z.string(),
  body: z.string().optional(),
  authorName: z.string(),
  authoredAt: z.string(),
  files: z.array(gitFileEntrySchema),
});
export type WebGitCommitFilesResult = z.infer<typeof webGitCommitFilesResultSchema>;

export const gitBranchInfoSchema = z.object({
  name: z.string(),
  current: z.boolean(),
  upstream: z.string().optional(),
  ahead: z.number().int().nonnegative().optional(),
  behind: z.number().int().nonnegative().optional(),
  lastCommitSha: z.string().optional(),
});
export type GitBranchInfo = z.infer<typeof gitBranchInfoSchema>;

export const webGitBranchesParamsSchema = z.object({
  sessionId: z.string().min(1),
  repoPath: z.string().min(1).optional(),
});
export type WebGitBranchesParams = z.infer<typeof webGitBranchesParamsSchema>;

export const webGitBranchesResultSchema = z.object({
  current: z.string().optional(),
  detached: z.boolean(),
  local: z.array(gitBranchInfoSchema),
  remote: z.array(gitBranchInfoSchema),
});
export type WebGitBranchesResult = z.infer<typeof webGitBranchesResultSchema>;

export const webGitStageParamsSchema = z.object({
  sessionId: z.string().min(1),
  repoPath: z.string().min(1).optional(),
  paths: z.array(z.string()).optional(),
  all: z.boolean().optional(),
});
export type WebGitStageParams = z.infer<typeof webGitStageParamsSchema>;

export const webGitUnstageParamsSchema = z.object({
  sessionId: z.string().min(1),
  repoPath: z.string().min(1).optional(),
  paths: z.array(z.string()).optional(),
  all: z.boolean().optional(),
});
export type WebGitUnstageParams = z.infer<typeof webGitUnstageParamsSchema>;

export const webGitDiscardParamsSchema = z.object({
  sessionId: z.string().min(1),
  repoPath: z.string().min(1).optional(),
  paths: z.array(z.string()).min(1),
  includeUntracked: z.boolean().optional(),
});
export type WebGitDiscardParams = z.infer<typeof webGitDiscardParamsSchema>;

export const gitApplyPatchModeSchema = z.enum(["stage", "unstage", "revert"]);
export type GitApplyPatchMode = z.infer<typeof gitApplyPatchModeSchema>;

export const webGitApplyPatchParamsSchema = z.object({
  sessionId: z.string().min(1),
  repoPath: z.string().min(1).optional(),
  patch: z.string().min(1),
  mode: gitApplyPatchModeSchema,
});
export type WebGitApplyPatchParams = z.infer<typeof webGitApplyPatchParamsSchema>;

export const webGitCommitParamsSchema = z.object({
  sessionId: z.string().min(1),
  repoPath: z.string().min(1).optional(),
  message: z.string(),
  amend: z.boolean().optional(),
});
export type WebGitCommitParams = z.infer<typeof webGitCommitParamsSchema>;

export const webGitCommitResultSchema = z.object({
  sha: z.string(),
  shortSha: z.string(),
  subject: z.string(),
});
export type WebGitCommitResult = z.infer<typeof webGitCommitResultSchema>;

export const webGitPushParamsSchema = z.object({
  sessionId: z.string().min(1),
  repoPath: z.string().min(1).optional(),
  setUpstream: z.boolean().optional(),
});
export type WebGitPushParams = z.infer<typeof webGitPushParamsSchema>;

export const webGitPullParamsSchema = z.object({
  sessionId: z.string().min(1),
  repoPath: z.string().min(1).optional(),
});
export type WebGitPullParams = z.infer<typeof webGitPullParamsSchema>;

export const webGitSyncResultSchema = z.object({
  output: z.string(),
});
export type WebGitSyncResult = z.infer<typeof webGitSyncResultSchema>;

export const webGitCheckoutParamsSchema = z.object({
  sessionId: z.string().min(1),
  repoPath: z.string().min(1).optional(),
  branch: z.string().min(1),
  create: z.boolean().optional(),
});
export type WebGitCheckoutParams = z.infer<typeof webGitCheckoutParamsSchema>;

export const webGitCheckoutResultSchema = z.object({
  branch: z.string(),
});
export type WebGitCheckoutResult = z.infer<typeof webGitCheckoutResultSchema>;

export const gitStashEntrySchema = z.object({
  ref: z.string(),
  index: z.number().int().nonnegative(),
  sha: z.string(),
  shortSha: z.string(),
  message: z.string(),
  branch: z.string().optional(),
  authoredAt: z.string(),
});
export type GitStashEntry = z.infer<typeof gitStashEntrySchema>;

export const webGitStashListParamsSchema = z.object({
  sessionId: z.string().min(1),
  repoPath: z.string().min(1).optional(),
});
export type WebGitStashListParams = z.infer<typeof webGitStashListParamsSchema>;

export const webGitStashListResultSchema = z.object({
  entries: z.array(gitStashEntrySchema),
});
export type WebGitStashListResult = z.infer<typeof webGitStashListResultSchema>;

export const webGitStashPushParamsSchema = z.object({
  sessionId: z.string().min(1),
  repoPath: z.string().min(1).optional(),
  message: z.string().optional(),
  paths: z.array(z.string()).optional(),
  includeUntracked: z.boolean().optional(),
  keepIndex: z.boolean().optional(),
});
export type WebGitStashPushParams = z.infer<typeof webGitStashPushParamsSchema>;

export const webGitStashRefParamsSchema = z.object({
  sessionId: z.string().min(1),
  repoPath: z.string().min(1).optional(),
  ref: z.string().regex(/^stash@\{\d+\}$/u),
});
export type WebGitStashRefParams = z.infer<typeof webGitStashRefParamsSchema>;

export const webGitAbortOperationParamsSchema = z.object({
  sessionId: z.string().min(1),
  repoPath: z.string().min(1).optional(),
});
export type WebGitAbortOperationParams = z.infer<typeof webGitAbortOperationParamsSchema>;

export const webGitOkResultSchema = z.object({
  ok: z.literal(true),
});
export type WebGitOkResult = z.infer<typeof webGitOkResultSchema>;

const readonlySessionIdSchema = z
  .string()
  .min(1)
  .max(MAX_WEB_GIT_SESSION_ID_LENGTH)
  .refine((value) => !hasWebGitControlChar(value), "Invalid sessionId");

const readonlyRepoPathSchema = z
  .string()
  .min(1)
  .max(MAX_WEB_GIT_PATH_LENGTH)
  .refine((value) => !hasWebGitControlChar(value), "Invalid repoPath")
  .optional();

const readonlyCommitShaSchema = z.string().regex(WEB_GIT_COMMIT_SHA_PATTERN, "Invalid commit SHA");

const readonlyRelativePathSchema = z
  .string()
  .min(1)
  .max(MAX_WEB_GIT_PATH_LENGTH)
  .refine(isValidGitRelativePath, "Invalid repository relative path");

export const webGitReadonlyReposParamsSchema = z.strictObject({
  sessionId: readonlySessionIdSchema,
});

export const webGitReadonlyStatusParamsSchema = z.strictObject({
  sessionId: readonlySessionIdSchema,
  repoPath: readonlyRepoPathSchema,
});

export const webGitReadonlyBranchesParamsSchema = z.strictObject({
  sessionId: readonlySessionIdSchema,
  repoPath: readonlyRepoPathSchema,
});

export const webGitReadonlyLogParamsSchema = z.strictObject({
  sessionId: readonlySessionIdSchema,
  repoPath: readonlyRepoPathSchema,
  limit: z.number().int().min(1).max(MAX_WEB_GIT_LOG_LIMIT).optional(),
  skip: z.number().int().min(0).max(MAX_WEB_GIT_LOG_SKIP).optional(),
  all: z.boolean().optional(),
});

export const webGitReadonlyCommitFilesParamsSchema = z.strictObject({
  sessionId: readonlySessionIdSchema,
  repoPath: readonlyRepoPathSchema,
  sha: readonlyCommitShaSchema,
});

export const webGitReadonlyDiffParamsSchema = z
  .strictObject({
    sessionId: readonlySessionIdSchema,
    repoPath: readonlyRepoPathSchema,
    path: readonlyRelativePathSchema,
    scope: gitDiffScopeSchema,
    commitSha: readonlyCommitShaSchema.optional(),
    force: z.boolean().optional(),
  })
  .refine((value) => value.scope !== "commit" || value.commitSha !== undefined, {
    path: ["commitSha"],
    message: "commitSha is required when scope is 'commit'",
  });

export const webGitReadonlySchemas = {
  [WEB_GIT_METHODS.repos]: {
    params: webGitReadonlyReposParamsSchema,
    result: webGitReposResultSchema,
  },
  [WEB_GIT_METHODS.status]: {
    params: webGitReadonlyStatusParamsSchema,
    result: webGitStatusResultSchema,
  },
  [WEB_GIT_METHODS.branches]: {
    params: webGitReadonlyBranchesParamsSchema,
    result: webGitBranchesResultSchema,
  },
  [WEB_GIT_METHODS.log]: {
    params: webGitReadonlyLogParamsSchema,
    result: webGitLogResultSchema,
  },
  [WEB_GIT_METHODS.commitFiles]: {
    params: webGitReadonlyCommitFilesParamsSchema,
    result: webGitCommitFilesResultSchema,
  },
  [WEB_GIT_METHODS.diff]: {
    params: webGitReadonlyDiffParamsSchema,
    result: webGitDiffResultSchema,
  },
} as const;

export type WebGitReadonlyParams<M extends WebGitReadonlyMethod> = z.infer<
  (typeof webGitReadonlySchemas)[M]["params"]
>;
export type WebGitReadonlyResult<M extends WebGitReadonlyMethod> = z.infer<
  (typeof webGitReadonlySchemas)[M]["result"]
>;
