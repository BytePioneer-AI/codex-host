/** RPC client for `codexhost/git/*` Typert endpoints. */
import { randomUUID } from "@deepseek-ai/dsh-util-crypto";
import {
  WEB_GIT_METHODS,
  type WebGitAbortOperationParams,
  type WebGitAddRepoParams,
  type WebGitApplyPatchParams,
  type WebGitBranchesParams,
  type WebGitBranchesResult,
  type WebGitCheckoutParams,
  type WebGitCheckoutResult,
  type WebGitCommitFilesParams,
  type WebGitCommitFilesResult,
  type WebGitCommitParams,
  type WebGitCommitResult,
  type WebGitDiffParams,
  type WebGitDiffResult,
  type WebGitDiscardParams,
  type WebGitLogParams,
  type WebGitLogResult,
  type WebGitOkResult,
  type WebGitPullParams,
  type WebGitPushParams,
  type WebGitRemoveRepoParams,
  type WebGitRemoveWorktreeParams,
  type WebGitReposParams,
  type WebGitReposResult,
  type WebGitStageParams,
  type WebGitStashListParams,
  type WebGitStashListResult,
  type WebGitStashPushParams,
  type WebGitStashRefParams,
  type WebGitStatusParams,
  type WebGitStatusResult,
  type WebGitSyncResult,
  type WebGitUnstageParams,
} from "./git-workbench-types.ts";

/** Failed Git RPC error carrying the server's structured `git/*` error code. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export interface GitRpcOptions {
  readonly signal?: AbortSignal;
}

async function callGitRpc<T>(method: string, args: object, options?: GitRpcOptions): Promise<T> {
  const response = await fetch(`api/${method}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      type: "client-request",
      rpcId: randomUUID(),
      method,
      payload: { args },
    }),
    ...(options?.signal === undefined ? {} : { signal: options.signal }),
  });
  if (!response.ok) {
    throw new Error(`HTTP ${String(response.status)}`);
  }
  const envelope = (await response.json()) as {
    result:
      | { ok: true; value: T }
      | { ok: false; error: { message: string; code: string; details?: unknown } };
  };
  if (!envelope.result.ok) {
    const { message, code, details } = envelope.result.error;
    throw new ApiError(message, code, details);
  }
  return envelope.result.value;
}

export interface GitApi {
  repos(params: WebGitReposParams, options?: GitRpcOptions): Promise<WebGitReposResult>;
  addRepo(params: WebGitAddRepoParams, options?: GitRpcOptions): Promise<WebGitReposResult>;
  removeRepo(params: WebGitRemoveRepoParams, options?: GitRpcOptions): Promise<WebGitReposResult>;
  removeWorktree(
    params: WebGitRemoveWorktreeParams,
    options?: GitRpcOptions,
  ): Promise<WebGitReposResult>;
  status(params: WebGitStatusParams, options?: GitRpcOptions): Promise<WebGitStatusResult>;
  diff(params: WebGitDiffParams, options?: GitRpcOptions): Promise<WebGitDiffResult>;
  log(params: WebGitLogParams, options?: GitRpcOptions): Promise<WebGitLogResult>;
  commitFiles(
    params: WebGitCommitFilesParams,
    options?: GitRpcOptions,
  ): Promise<WebGitCommitFilesResult>;
  branches(params: WebGitBranchesParams, options?: GitRpcOptions): Promise<WebGitBranchesResult>;
  stage(params: WebGitStageParams, options?: GitRpcOptions): Promise<WebGitOkResult>;
  unstage(params: WebGitUnstageParams, options?: GitRpcOptions): Promise<WebGitOkResult>;
  discard(params: WebGitDiscardParams, options?: GitRpcOptions): Promise<WebGitOkResult>;
  applyPatch(params: WebGitApplyPatchParams, options?: GitRpcOptions): Promise<WebGitOkResult>;
  commit(params: WebGitCommitParams, options?: GitRpcOptions): Promise<WebGitCommitResult>;
  push(params: WebGitPushParams, options?: GitRpcOptions): Promise<WebGitSyncResult>;
  pull(params: WebGitPullParams, options?: GitRpcOptions): Promise<WebGitSyncResult>;
  checkout(params: WebGitCheckoutParams, options?: GitRpcOptions): Promise<WebGitCheckoutResult>;
  stashList(params: WebGitStashListParams, options?: GitRpcOptions): Promise<WebGitStashListResult>;
  stashPush(params: WebGitStashPushParams, options?: GitRpcOptions): Promise<WebGitOkResult>;
  stashApply(params: WebGitStashRefParams, options?: GitRpcOptions): Promise<WebGitOkResult>;
  stashPop(params: WebGitStashRefParams, options?: GitRpcOptions): Promise<WebGitOkResult>;
  stashDrop(params: WebGitStashRefParams, options?: GitRpcOptions): Promise<WebGitOkResult>;
  abortOperation(
    params: WebGitAbortOperationParams,
    options?: GitRpcOptions,
  ): Promise<WebGitOkResult>;
}

export const gitApi: GitApi = {
  repos: (params, options) => callGitRpc<WebGitReposResult>(WEB_GIT_METHODS.repos, params, options),
  addRepo: (params, options) =>
    callGitRpc<WebGitReposResult>(WEB_GIT_METHODS.addRepo, params, options),
  removeRepo: (params, options) =>
    callGitRpc<WebGitReposResult>(WEB_GIT_METHODS.removeRepo, params, options),
  removeWorktree: (params, options) =>
    callGitRpc<WebGitReposResult>(WEB_GIT_METHODS.removeWorktree, params, options),
  status: (params, options) =>
    callGitRpc<WebGitStatusResult>(WEB_GIT_METHODS.status, params, options),
  diff: (params, options) => callGitRpc<WebGitDiffResult>(WEB_GIT_METHODS.diff, params, options),
  log: (params, options) => callGitRpc<WebGitLogResult>(WEB_GIT_METHODS.log, params, options),
  commitFiles: (params, options) =>
    callGitRpc<WebGitCommitFilesResult>(WEB_GIT_METHODS.commitFiles, params, options),
  branches: (params, options) =>
    callGitRpc<WebGitBranchesResult>(WEB_GIT_METHODS.branches, params, options),
  stage: (params, options) => callGitRpc<WebGitOkResult>(WEB_GIT_METHODS.stage, params, options),
  unstage: (params, options) =>
    callGitRpc<WebGitOkResult>(WEB_GIT_METHODS.unstage, params, options),
  discard: (params, options) =>
    callGitRpc<WebGitOkResult>(WEB_GIT_METHODS.discard, params, options),
  applyPatch: (params, options) =>
    callGitRpc<WebGitOkResult>(WEB_GIT_METHODS.applyPatch, params, options),
  commit: (params, options) =>
    callGitRpc<WebGitCommitResult>(WEB_GIT_METHODS.commit, params, options),
  push: (params, options) => callGitRpc<WebGitSyncResult>(WEB_GIT_METHODS.push, params, options),
  pull: (params, options) => callGitRpc<WebGitSyncResult>(WEB_GIT_METHODS.pull, params, options),
  checkout: (params, options) =>
    callGitRpc<WebGitCheckoutResult>(WEB_GIT_METHODS.checkout, params, options),
  stashList: (params, options) =>
    callGitRpc<WebGitStashListResult>(WEB_GIT_METHODS.stashList, params, options),
  stashPush: (params, options) =>
    callGitRpc<WebGitOkResult>(WEB_GIT_METHODS.stashPush, params, options),
  stashApply: (params, options) =>
    callGitRpc<WebGitOkResult>(WEB_GIT_METHODS.stashApply, params, options),
  stashPop: (params, options) =>
    callGitRpc<WebGitOkResult>(WEB_GIT_METHODS.stashPop, params, options),
  stashDrop: (params, options) =>
    callGitRpc<WebGitOkResult>(WEB_GIT_METHODS.stashDrop, params, options),
  abortOperation: (params, options) =>
    callGitRpc<WebGitOkResult>(WEB_GIT_METHODS.abortOperation, params, options),
};

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}
