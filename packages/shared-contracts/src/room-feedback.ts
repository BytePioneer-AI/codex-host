import { z } from "zod";
import { hostThreadIdSchema } from "./ids.js";

export const ROOM_FEEDBACK_METHOD = "codexhost/room-tasks/feedback/v1";
const selection = z
  .strictObject({
    repoRoot: z.string().min(1).max(4096),
    branch: z.string().min(1).max(1024),
    headSha: z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u),
    scope: z.enum(["staged", "unstaged", "head"]),
    path: z.string().min(1).max(512),
    patch: z.string().min(1).max(128000),
    side: z.enum(["old", "new"]),
    lineStart: z.number().int().positive(),
    lineEnd: z.number().int().positive(),
    note: z.string().trim().min(1).max(2000),
  })
  .refine((value) => value.lineEnd >= value.lineStart && value.lineEnd - value.lineStart < 100);
export const roomFeedbackParamsSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("preview"), selection }),
  z.strictObject({ action: z.literal("send"), previewId: z.uuidv4() }),
]);
export const roomFeedbackResultSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("preview"),
    previewId: z.uuidv4(),
    roomId: z.uuidv4(),
    roomTitle: z.string(),
    taskId: z.uuidv4(),
    deliverable: z.string(),
    owner: z.string(),
    threadId: hostThreadIdSchema,
    branch: z.string(),
    path: z.string(),
    lineStart: z.number(),
    lineEnd: z.number(),
    message: z.string(),
  }),
  z.strictObject({ status: z.literal("sent"), threadId: hostThreadIdSchema, turnId: z.string() }),
  z.strictObject({ status: z.enum(["stale", "ambiguous", "unavailable", "unknown"]) }),
]);
export type RoomFeedbackSelection = z.infer<typeof selection>;
export type RoomFeedbackParams = z.infer<typeof roomFeedbackParamsSchema>;
export type RoomFeedbackResult = z.infer<typeof roomFeedbackResultSchema>;
