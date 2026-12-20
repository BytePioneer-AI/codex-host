import { z } from "zod";

/** Host-only RPC for the standalone Codex composer prediction. */
export const CODEX_NEXT_MESSAGE_METHOD = "codexhost/thread/next-message" as const;

export const CODEX_NEXT_MESSAGE_PROMPT =
  "Write the message the user is most likely to send next in this session, exactly as they would type it to you: one short line in the language they write in, with no quotes, label or explanation. Use no tool. If nothing likely comes next, answer NONE.";

export const codexNextMessageParamsSchema = z
  .object({
    threadId: z.string().trim().min(1),
    expectedTurnId: z.string().trim().min(1).optional(),
  })
  .strict();

export type CodexNextMessageParams = z.infer<typeof codexNextMessageParamsSchema>;

export const codexNextMessageResultSchema = z
  .object({
    supported: z.boolean(),
    text: z.string().nullable(),
    sourceTurnId: z.string().nullable(),
  })
  .strict();

export type CodexNextMessageResult = z.infer<typeof codexNextMessageResultSchema>;
