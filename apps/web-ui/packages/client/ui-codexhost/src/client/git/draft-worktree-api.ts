/** RPC client and projection declarations for single-chat Git worktree drafts & session badges. */
import { randomUUID } from "@deepseek-ai/dsh-util-crypto";
import {
  WORKTREE_DRAFT_INSPECT_METHOD,
  WORKTREE_DRAFT_SET_METHOD,
} from "@codexhost/shared-contracts/constants";
import type {
  DraftWorktreeInspectParams,
  DraftWorktreeSelection,
  DraftWorktreeSetParams,
  SessionWorktreeInfo,
  WorktreeInspectResult,
} from "@codexhost/shared-contracts";
import { ApiError, type GitRpcOptions } from "./git-api.ts";

declare module "@deepseek-ai/dsh-session-projection/types" {
  interface SessionProjectionMap {
    /** New-chat draft execution target (`local` default or managed `worktree`). */
    draftWorktree: DraftWorktreeSelection | null;
    /** Linked Git worktree metadata detected for a local session's working directory. */
    worktreeInfo: SessionWorktreeInfo | null;
  }
}

export interface DraftWorktreeSetResult {
  readonly draftWorktree: DraftWorktreeSelection;
}

async function callWorktreeRpc<T>(
  method: string,
  args: object,
  options?: GitRpcOptions,
): Promise<T> {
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

export interface DraftWorktreeApi {
  inspect(
    params: DraftWorktreeInspectParams,
    options?: GitRpcOptions,
  ): Promise<WorktreeInspectResult>;
  set(params: DraftWorktreeSetParams, options?: GitRpcOptions): Promise<DraftWorktreeSetResult>;
}

export const draftWorktreeApi: DraftWorktreeApi = {
  inspect: (params, options) =>
    callWorktreeRpc<WorktreeInspectResult>(WORKTREE_DRAFT_INSPECT_METHOD, params, options),
  set: (params, options) =>
    callWorktreeRpc<DraftWorktreeSetResult>(WORKTREE_DRAFT_SET_METHOD, params, options),
};

export type WorktreeAvailability =
  | { readonly kind: "git-with-commits" }
  | { readonly kind: "git-empty-auto-init" }
  | { readonly kind: "non-git-auto-init" }
  | { readonly kind: "unavailable-protected" };

export function resolveWorktreeAvailability(
  inspection: WorktreeInspectResult | undefined,
): WorktreeAvailability {
  if (!inspection) return { kind: "git-with-commits" };
  if (inspection.isGitRepo) {
    if (inspection.hasHeadCommit) return { kind: "git-with-commits" };
    if (!inspection.hasCommits && inspection.autoInitGitSupported) {
      return { kind: "git-empty-auto-init" };
    }
    return { kind: "unavailable-protected" };
  }
  if (inspection.autoInitGitSupported) return { kind: "non-git-auto-init" };
  return { kind: "unavailable-protected" };
}
