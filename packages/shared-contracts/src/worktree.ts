import { z } from "zod";
import {
  WORKTREE_CREATE_METHOD,
  WORKTREE_DRAFT_INSPECT_METHOD,
  WORKTREE_DRAFT_SET_METHOD,
  WORKTREE_INSPECT_METHOD,
} from "./worktree-pure.js";

export {
  WORKTREE_CREATE_METHOD,
  WORKTREE_DRAFT_INSPECT_METHOD,
  WORKTREE_DRAFT_SET_METHOD,
  WORKTREE_INSPECT_METHOD,
};

export const worktreeInspectParamsSchema = z.object({
  cwd: z.string().min(1),
});
export type WorktreeInspectParams = z.infer<typeof worktreeInspectParamsSchema>;

export const worktreeInspectResultSchema = z.object({
  isGitRepo: z.boolean(),
  hasCommits: z.boolean(),
  hasHeadCommit: z.boolean(),
  autoInitGitSupported: z.boolean(),
  isLinkedWorktree: z.boolean(),
  isManagedWorktree: z.boolean(),
  branch: z.string().optional(),
  detached: z.boolean().optional(),
  headSha: z.string().optional(),
  mainRepoRoot: z.string().optional(),
  worktreeRoot: z.string().optional(),
});
export type WorktreeInspectResult = z.infer<typeof worktreeInspectResultSchema>;

export const worktreeCreateParamsSchema = z.object({
  cwd: z.string().min(1),
  branch: z.string().min(1).optional(),
  base: z.string().min(1).optional(),
  autoInitGit: z.boolean().optional(),
  promptHint: z.string().max(256).optional(),
});
export type WorktreeCreateParams = z.infer<typeof worktreeCreateParamsSchema>;

export const worktreeCreateResultSchema = z.object({
  path: z.string().min(1),
  branch: z.string().min(1),
  base: z.string().min(1),
  mainRepoRoot: z.string().min(1),
});
export type WorktreeCreateResult = z.infer<typeof worktreeCreateResultSchema>;

export const draftWorktreeModeSchema = z.enum(["local", "worktree"]);
export type DraftWorktreeMode = z.infer<typeof draftWorktreeModeSchema>;

export const draftWorktreeSelectionSchema = z.object({
  mode: draftWorktreeModeSchema,
  base: z.string().min(1).optional(),
  branch: z.string().min(1).optional(),
});
export type DraftWorktreeSelection = z.infer<typeof draftWorktreeSelectionSchema>;

export const draftWorktreeInspectParamsSchema = z.object({
  sessionId: z.string().min(1),
});
export type DraftWorktreeInspectParams = z.infer<typeof draftWorktreeInspectParamsSchema>;

export const draftWorktreeSetParamsSchema = z.object({
  sessionId: z.string().min(1),
  mode: draftWorktreeModeSchema,
  base: z.string().nullable().optional(),
  branch: z.string().nullable().optional(),
});
export type DraftWorktreeSetParams = z.infer<typeof draftWorktreeSetParamsSchema>;

export const sessionWorktreeInfoSchema = z.object({
  path: z.string().min(1),
  branch: z.string().optional(),
  detached: z.boolean().optional(),
  headSha: z.string().optional(),
  mainRepoRoot: z.string().optional(),
  managed: z.boolean(),
});
export type SessionWorktreeInfo = z.infer<typeof sessionWorktreeInfoSchema>;
