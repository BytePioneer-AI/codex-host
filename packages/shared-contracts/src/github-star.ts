import { z } from "zod";

export const GITHUB_STAR_STATUS_METHOD = "codexhost/githubStar/status";
export const GITHUB_STAR_ADD_METHOD = "codexhost/githubStar/star";
export const githubStarParamsSchema = z.object({}).strict();
export const githubStarStateSchema = z.object({ ghAvailable: z.boolean(), starred: z.boolean() });
export type GitHubStarState = z.infer<typeof githubStarStateSchema>;
