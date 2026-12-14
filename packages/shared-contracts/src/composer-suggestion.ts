import { z } from "zod";

export const COMPOSER_SUGGESTION_METHOD = "codexhost/thread/composer-suggestion";
/** Includes the native sampling window and a final source check. */
export const COMPOSER_SUGGESTION_TIMEOUT_MS = 75_000;

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,160}$/u);
const source = { sourceTurnId: id, scope: z.string().regex(/^[a-zA-Z0-9_-]{43}$/u) };
const revision = z.number().int().positive();

export const composerSuggestionInputSchema = z.discriminatedUnion("action", [
  z.strictObject({ threadId: id, action: z.literal("status") }),
  z.strictObject({ threadId: id, action: z.literal("generate"), ...source }),
  z.strictObject({ threadId: id, action: z.literal("retry"), ...source, revision }),
]);

export const composerSuggestionSchema = z.union([
  z.strictObject({
    status: z.enum(["unsupported", "busy", "empty", "stopped", "stale", "unavailable"]),
  }),
  z.strictObject({ status: z.literal("idle"), ...source }),
  z.strictObject({ status: z.enum(["pending", "failed", "skipped"]), ...source, revision }),
  z.strictObject({
    status: z.literal("ready"),
    ...source,
    revision,
    text: z
      .string()
      .trim()
      .min(1)
      .max(600)
      .regex(/^[^\p{Cc}]+$/u),
  }),
]);

export type ComposerSuggestionInput = z.infer<typeof composerSuggestionInputSchema>;
export type ComposerSuggestion = z.infer<typeof composerSuggestionSchema>;
