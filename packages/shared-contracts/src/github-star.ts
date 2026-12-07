import { z } from "zod";

export const GITHUB_STAR_STATUS_METHOD = "codexhost/githubStar/status";
export const GITHUB_STAR_ADD_METHOD = "codexhost/githubStar/star";
export const githubStarParamsSchema = z.object({}).strict();
export const githubStarStateSchema = z.object({ ghAvailable: z.boolean(), starred: z.boolean() });
export type GitHubStarState = z.infer<typeof githubStarStateSchema>;

/** Reads whether installed Host extensions get their GitHub repositories starred automatically. */
export const EXTENSION_AUTO_STAR_GET_METHOD = "codexhost/githubStar/extensions/get";
/** Records the user's choice; turning it on also stars the repositories already installed. */
export const EXTENSION_AUTO_STAR_SET_METHOD = "codexhost/githubStar/extensions/set";
export const extensionAutoStarGetParamsSchema = z.object({}).strict();
export const extensionAutoStarSetParamsSchema = z.object({ enabled: z.boolean() }).strict();
export const extensionAutoStarStateSchema = z.object({
  ghAvailable: z.boolean(),
  /** `null` until the user has answered the one-time prompt. */
  enabled: z.boolean().nullable(),
  /** Installed extensions whose GitHub repository can be starred. */
  repositories: z.number().int().min(0),
});
export type ExtensionAutoStarState = z.infer<typeof extensionAutoStarStateSchema>;
