import { z } from "zod";
import { hostThreadIdSchema } from "./ids.js";

/** Versioned local-owner RPC. Older Hosts must not receive task commands. */
export const ROOM_TASKS_METHOD = "codexhost/room-tasks/v1";
const uuid = z.uuidv4();
const version = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const note = z.string().trim().min(1).max(2000);
const path = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .refine(
    (value) =>
      !/[\\:\x00-\x1f]/u.test(value) &&
      value
        .replace(/\/$/u, "")
        .split("/")
        .every((part) => part !== "" && !/[. ]$/u.test(part)),
  );
const unique = (values: string[]) => values.length === new Set(values).size;
export const roomTaskDraftSchema = z.strictObject({
  ownerId: uuid,
  deliverable: z.string().trim().min(1).max(500),
  check: note,
  paths: z.array(path).max(32).refine(unique),
  dependsOn: z.array(uuid).max(32).refine(unique),
});
const room = { roomId: uuid };
const edit = { ...room, revision: version };
const target = { ...edit, taskId: uuid };
export const roomTasksParamsSchema = z.discriminatedUnion("action", [
  z.strictObject({ ...room, action: z.literal("list") }),
  z.strictObject({
    ...edit,
    action: z.literal("create"),
    sourceSeq: version.positive(),
    draft: roomTaskDraftSchema,
  }),
  z.strictObject({ ...target, action: z.literal("edit"), draft: roomTaskDraftSchema }),
  z.strictObject({ ...target, action: z.literal("start"), requestId: uuid }),
  z.strictObject({ ...target, action: z.literal("refresh") }),
  z.strictObject({ ...target, action: z.literal("stop") }),
  z.strictObject({
    ...target,
    action: z.literal("accept"),
    evidence: note,
    /** Explicit owner verification of a deliverable when the dispatch has no Turn receipt. */
    verifiedRequestId: uuid.optional(),
  }),
]);
export const roomTaskAttemptSchema = z.strictObject({
  requestId: uuid,
  previousRequestId: uuid.optional(),
  revision: version.optional(),
  cwd: z.string().min(1).max(4096).optional(),
  step: roomTaskDraftSchema.optional(),
  ownerId: uuid,
  threadId: hostThreadIdSchema,
  hostId: z.string().min(1),
  turnId: z.string().min(1).optional(),
  status: z.enum([
    "sending",
    "running",
    "needsInput",
    "completed",
    "failed",
    "interrupted",
    "unknown",
  ]),
  startedAt: version,
  reason: note.optional(),
  evidence: note.optional(),
});
export const roomTaskSchema = roomTaskDraftSchema.extend({
  id: uuid,
  sourceSeq: version.positive(),
  ownerThreadId: hostThreadIdSchema,
  status: z.enum([
    "waiting",
    "ready",
    "running",
    "needsInput",
    "review",
    "done",
    "stopped",
    "failed",
    "unknown",
  ]),
  attempts: z.array(roomTaskAttemptSchema),
  evidence: note.optional(),
  reason: note.optional(),
});
export const roomTasksResultSchema = z.strictObject({
  ...room,
  revision: version,
  readOnly: z.boolean(),
  tasks: z.array(roomTaskSchema),
});
export type RoomTaskDraft = z.infer<typeof roomTaskDraftSchema>;
export type RoomTask = z.infer<typeof roomTaskSchema>;
export type RoomTaskAttempt = z.infer<typeof roomTaskAttemptSchema>;
export type RoomTasksParams = z.infer<typeof roomTasksParamsSchema>;
export type RoomTasksResult = z.infer<typeof roomTasksResultSchema>;
