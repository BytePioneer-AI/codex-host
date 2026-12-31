import { z } from "zod";
import {
  WEB_ACTIVE_TURN_PROJECTION,
  WEB_CONNECT_DEVICES_ALLOWED_METHODS,
  WEB_CONNECT_DEVICES_METHOD,
  WEB_FOLLOW_PROJECTION_KEYS,
  WEB_OPEN_METHOD,
  type WebConnectDevicesAllowedMethod,
  type WebTurnFileSummary,
} from "./web-constants.js";

export {
  WEB_ACTIVE_TURN_PROJECTION,
  WEB_CONNECT_DEVICES_ALLOWED_METHODS,
  WEB_CONNECT_DEVICES_METHOD,
  WEB_FOLLOW_PROJECTION_KEYS,
  WEB_OPEN_METHOD,
  type WebConnectDevicesAllowedMethod,
  type WebTurnFileSummary,
};

export const webFileDiffSchema = z.object({
  path: z.string(),
  oldText: z.string().nullable(),
  newText: z.string(),
});
export type WebFileDiff = z.infer<typeof webFileDiffSchema>;
export const webTurnDiffsRequestSchema = z.object({
  sessionId: z.string().min(1),
  turn: z.number().int().nonnegative(),
  path: z.string().min(1).optional(),
});
export const webTurnDiffsResultSchema = z.object({ diffs: z.array(webFileDiffSchema) });

export const webDeleteSessionSideChatsSchema = z.object({
  sessionIds: z.array(z.string().min(1)).min(1),
  confirmed: z
    .array(
      z.object({
        parentId: z.string().min(1),
        childId: z.string().min(1),
        external: z.boolean(),
        archived: z.boolean(),
      }),
    )
    .min(1)
    .optional(),
});
export type WebSessionSideChat = NonNullable<
  z.infer<typeof webDeleteSessionSideChatsSchema>["confirmed"]
>[number] & {
  title: string;
  running: boolean;
};

export const webThreadMarkdownRequestSchema = z.object({
  sessionId: z.string().min(1),
});
export const webThreadMarkdownResultSchema = z.object({
  markdown: z.string(),
  turnCount: z.number().int().nonnegative(),
});
export type WebThreadMarkdownResult = z.infer<typeof webThreadMarkdownResultSchema>;

export const webThreadTreeAttachRequestSchema = z
  .object({
    sessionId: z.string().trim().min(1),
    parentSessionId: z.string().trim().min(1),
  })
  .refine((value) => value.sessionId !== value.parentSessionId, {
    path: ["parentSessionId"],
    message: "Session cannot be attached under itself",
  });
export const webThreadTreeAttachResultSchema = z.object({
  attached: z.boolean(),
  parentThreadId: z.string().min(1),
  previousParentThreadId: z.string().min(1).nullable(),
});
export type WebThreadTreeAttachResult = z.infer<typeof webThreadTreeAttachResultSchema>;

export const webThreadTreeDetachRequestSchema = z.object({
  sessionId: z.string().trim().min(1),
});
export const webThreadTreeDetachResultSchema = z.object({
  detached: z.boolean(),
  previousParentThreadId: z.string().min(1).nullable(),
});
export type WebThreadTreeDetachResult = z.infer<typeof webThreadTreeDetachResultSchema>;

export const webOpenParamsSchema = z.strictObject({
  /** Start or reuse background Web without opening an external browser window. */
  backgroundOnly: z.boolean().optional(),
});
export type WebOpenParams = z.infer<typeof webOpenParamsSchema>;
export const webOpenResultSchema = z.strictObject({});
export type WebOpenResult = z.infer<typeof webOpenResultSchema>;

export const webConnectDevicesAllowedMethodSchema = z.enum(WEB_CONNECT_DEVICES_ALLOWED_METHODS);

export const webConnectDevicesRequestParamsSchema = z.strictObject({
  method: webConnectDevicesAllowedMethodSchema,
  args: z.record(z.string(), z.unknown()).default({}),
});
export type WebConnectDevicesRequestParams = z.input<typeof webConnectDevicesRequestParamsSchema>;

export const webConnectDevicesRequestResultSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("ok"),
    value: z.unknown(),
  }),
  z.object({
    status: z.literal("webNotRunning"),
    reason: z.string().optional(),
  }),
  z.object({
    status: z.literal("rpcError"),
    error: z.object({
      message: z.string(),
      code: z.string().optional(),
      details: z.unknown().optional(),
    }),
  }),
]);
export type WebConnectDevicesRequestResult = z.infer<typeof webConnectDevicesRequestResultSchema>;
