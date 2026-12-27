import { z } from "zod";

/** Conditional thread/name/set for automatic titles on external Threads. */
export const THREAD_NAME_AUTO_SOURCE_PARAM = "codexhostAutoTitle";

/** Title provenance ordered from lowest to highest precedence. */
export const THREAD_TITLE_SOURCES = ["prompt-fallback", "generated", "native", "user"] as const;
export const threadTitleSourceSchema = z.enum(THREAD_TITLE_SOURCES);
export type ThreadTitleSource = z.infer<typeof threadTitleSourceSchema>;

export const threadTitleInputSchema = z.strictObject({
  prompt: z.string().trim().min(1).max(2000),
  cwd: z.string().max(4096).nullable(),
  threadId: z.string().min(1).max(512).optional(),
});
export const threadTitleResultSchema = z.string().trim().min(1).max(60).nullable();
export type ThreadTitleInput = z.infer<typeof threadTitleInputSchema>;
