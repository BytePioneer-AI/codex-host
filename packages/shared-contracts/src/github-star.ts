import { z } from "zod";

export const GITHUB_STAR_STATUS_METHOD = "codexhost/githubStar/status";
export const GITHUB_STAR_ADD_METHOD = "codexhost/githubStar/star";
export const githubStarParamsSchema = z.object({}).strict();
export const githubStarStateSchema = z.object({ ghAvailable: z.boolean(), starred: z.boolean() });
export type GitHubStarState = z.infer<typeof githubStarStateSchema>;

/** Reads plugin GitHub star preference, local `gh` availability, and optional target repo status. */
export const EXTENSION_AUTO_STAR_GET_METHOD = "codexhost/githubStar/extensions/get";
/** Saves the user's plugin GitHub star preference (`null` = ask on install, `true` = always, `false` = off). */
export const EXTENSION_AUTO_STAR_SET_METHOD = "codexhost/githubStar/extensions/set";
export const extensionAutoStarGetParamsSchema = z
  .object({
    /** Optional `owner/repo` or GitHub URL to check whether the user already starred it. */
    repository: z.string().trim().min(1).max(200).optional(),
  })
  .strict();
export const extensionAutoStarSetParamsSchema = z
  .object({ enabled: z.boolean().nullable() })
  .strict();
export const extensionAutoStarStateSchema = z.object({
  ghAvailable: z.boolean(),
  /** `null` = ask on install; `true` = always auto-star; `false` = off. */
  enabled: z.boolean().nullable(),
  /** Present when a valid target repository was checked while in ask mode. */
  alreadyStarred: z.boolean().optional(),
});
export type ExtensionAutoStarGetParams = z.infer<typeof extensionAutoStarGetParamsSchema>;
export type ExtensionAutoStarSetParams = z.infer<typeof extensionAutoStarSetParamsSchema>;
export type ExtensionAutoStarState = z.infer<typeof extensionAutoStarStateSchema>;
