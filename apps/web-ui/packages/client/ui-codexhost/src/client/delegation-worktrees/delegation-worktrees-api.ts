/** Local, authenticated worktree RPCs through the existing Host gateway. */
import { callHostRpc } from "../api.ts";
import {
  WORKTREE_LAUNCH_METHOD,
  WORKTREE_PREVIEW_METHOD,
} from "@codexhost/shared-contracts/delegation-worktrees";
import {
  worktreeLaunchParamsSchema,
  worktreeLaunchResultSchema,
  worktreePreviewParamsSchema,
  worktreePreviewResultSchema,
  type WorktreeLaunchParams,
  type WorktreeLaunchResult,
  type WorktreePreviewParams,
  type WorktreePreviewResult,
} from "@codexhost/shared-contracts";

export const worktreesApi = {
  async preview(params: WorktreePreviewParams): Promise<WorktreePreviewResult> {
    const parsed = worktreePreviewParamsSchema.parse(params);
    const value = await callHostRpc<unknown>(
      WORKTREE_PREVIEW_METHOD,
      parsed,
      AbortSignal.timeout(20000),
      "Worktree preview failed",
      "high",
    );
    return worktreePreviewResultSchema.parse(value);
  },

  async launch(params: WorktreeLaunchParams): Promise<WorktreeLaunchResult> {
    const parsed = worktreeLaunchParamsSchema.parse(params);
    const value = await callHostRpc<unknown>(
      WORKTREE_LAUNCH_METHOD,
      parsed,
      AbortSignal.timeout(120000),
      "Worktree launch outcome unknown",
      "high",
    );
    return worktreeLaunchResultSchema.parse(value);
  },
};
