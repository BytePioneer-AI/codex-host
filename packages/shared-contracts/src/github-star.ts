import { z } from "zod";

export const GITHUB_STAR_STATUS_METHOD = "codexhost/githubStar/status";
export const GITHUB_STAR_ADD_METHOD = "codexhost/githubStar/star";
export const GITHUB_STAR_PROMPT_GET_METHOD = "codexhost/githubStar/prompt/get";
export const GITHUB_STAR_PROMPT_ACTION_METHOD = "codexhost/githubStar/prompt/action";
export const githubStarParamsSchema = z.object({}).strict();
export const githubStarStateSchema = z.object({ ghAvailable: z.boolean(), starred: z.boolean() });
export type GitHubStarState = z.infer<typeof githubStarStateSchema>;
export const githubStarPromptActionParamsSchema = z
  .object({ action: z.enum(["shown", "starred", "dismiss", "opened"]) })
  .strict();
export type GitHubStarPromptActionParams = z.infer<typeof githubStarPromptActionParamsSchema>;
export const githubStarPromptStateSchema = z.object({
  ghAvailable: z.boolean(),
  starred: z.boolean(),
  /** True once local usage crosses the threshold and the user has not starred, opened, or dismissed. */
  showCard: z.boolean(),
});
export type GitHubStarPromptState = z.infer<typeof githubStarPromptStateSchema>;

/** Reads plugin GitHub star preference, local `gh` availability, and optional target repo status. */
export const EXTENSION_AUTO_STAR_GET_METHOD = "codexhost/githubStar/extensions/get";
/** Saves the user's plugin GitHub star preference (`true` = always star, `false` = never star). */
export const EXTENSION_AUTO_STAR_SET_METHOD = "codexhost/githubStar/extensions/set";
export const extensionAutoStarGetParamsSchema = z
  .object({
    /** Optional `owner/repo` or GitHub URL to check whether the user already starred it. */
    repository: z.string().trim().min(1).max(200).optional(),
  })
  .strict();
export const extensionAutoStarSetParamsSchema = z.object({ enabled: z.boolean() }).strict();
export const extensionAutoStarStateSchema = z.object({
  ghAvailable: z.boolean(),
  /** `null` = ask on install; `true` = always star; `false` = never star. */
  enabled: z.boolean().nullable(),
  /** Present when a valid target repository was checked while in ask mode. */
  alreadyStarred: z.boolean().optional(),
});
export type ExtensionAutoStarGetParams = z.infer<typeof extensionAutoStarGetParamsSchema>;
export type ExtensionAutoStarSetParams = z.infer<typeof extensionAutoStarSetParamsSchema>;
export type ExtensionAutoStarState = z.infer<typeof extensionAutoStarStateSchema>;

/**
 * One-time prompt that offers to star the repositories of plugins installed before the
 * install-time prompt existed. `get` reports whether to show it; `set` records that it was shown
 * (`shown`) or stars the pending repositories (`star`). Either action keeps it from showing again.
 */
export const EXTENSION_STAR_BACKFILL_GET_METHOD = "codexhost/githubStar/extensions/backfill/get";
export const EXTENSION_STAR_BACKFILL_SET_METHOD = "codexhost/githubStar/extensions/backfill/set";
export const extensionStarBackfillGetParamsSchema = z.object({}).strict();
export const extensionStarBackfillSetParamsSchema = z
  .object({ action: z.enum(["shown", "star"]) })
  .strict();
export const extensionStarBackfillStateSchema = z.object({
  /** True only when `gh` is logged in, the prompt was never shown, and `count > 0`. */
  show: z.boolean(),
  /** Installed `catalog` / `github` plugin repositories the user has not starred yet. */
  count: z.number().int().nonnegative(),
});
export const extensionStarBackfillResultSchema = z.object({
  /**
   * `done`: every pending repository is starred now (including when none were pending, or the
   * user chose "never star" midway); `partial`: some PUTs failed; `failed`: `gh` could not list or
   * star any pending repository. Always `done` for `shown`.
   */
  status: z.enum(["done", "partial", "failed"]),
  /** Repositories starred by this call; always 0 for `shown`. */
  starred: z.number().int().nonnegative(),
});
export type ExtensionStarBackfillSetParams = z.infer<typeof extensionStarBackfillSetParamsSchema>;
export type ExtensionStarBackfillState = z.infer<typeof extensionStarBackfillStateSchema>;
export type ExtensionStarBackfillResult = z.infer<typeof extensionStarBackfillResultSchema>;
