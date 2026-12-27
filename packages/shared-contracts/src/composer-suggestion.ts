import { z } from "zod";

export const COMPOSER_SUGGESTION_METHOD = "codexhost/thread/composer-suggestion";
export const COMPOSER_SUGGESTION_MAX_TEXT_CHARS = 600;

/** Same opaque identifier rule as `hostThreadIdSchema` / `hostTurnIdSchema`. */
const identifierSchema = z.string().refine((value) => value.trim().length > 0, {
  message: "Identifier must not be empty or whitespace",
});

/** Eligibility subscription only; the Runtime owns generation timing. */
export const composerSuggestionParamsSchema = z.discriminatedUnion("action", [
  z.strictObject({
    threadId: identifierSchema,
    consumerId: identifierSchema,
    action: z.literal("subscribe"),
  }),
  z.strictObject({
    threadId: identifierSchema,
    consumerId: identifierSchema,
    action: z.literal("unsubscribe"),
  }),
  z.strictObject({ consumerId: identifierSchema, action: z.literal("release") }),
  /** State of the page's switch. A new Thread starts before its page can subscribe to it. */
  z.strictObject({ action: z.literal("switch"), enabled: z.boolean() }),
]);
export type ComposerSuggestionParams = z.infer<typeof composerSuggestionParamsSchema>;

/** Ephemeral read-only suggestion for one Thread Turn. Never persisted. */
export const composerSuggestionSchema = z
  .object({
    threadId: identifierSchema,
    sourceTurnId: identifierSchema,
    text: z
      .string()
      .trim()
      .min(1)
      .max(COMPOSER_SUGGESTION_MAX_TEXT_CHARS)
      .regex(/^[^\p{Cc}]+$/u),
  })
  .strict();
export type ComposerSuggestion = z.infer<typeof composerSuggestionSchema>;
