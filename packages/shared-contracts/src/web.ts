import { z } from "zod";

export const WEB_ACTIVE_TURN_PROJECTION = "codexhostActiveTurnId";
export const WEB_WAITING_ON_SCHEDULE_PROJECTION = "codexhostWaitingOnSchedule";

/** Active status flag indicating a Turn is only parked waiting on a native schedule timer. */
export const THREAD_ACTIVE_FLAG_WAITING_ON_SCHEDULE = "waitingOnSchedule" as const;

export function isThreadWaitingOnSchedule(
  status: { type?: unknown; activeFlags?: unknown } | null | undefined,
): boolean {
  return (
    status?.type === "active" &&
    Array.isArray(status.activeFlags) &&
    status.activeFlags.includes(THREAD_ACTIVE_FLAG_WAITING_ON_SCHEDULE)
  );
}

/** True when a Thread is actively executing work (not merely parked on a background schedule). */
export function isThreadActivelyRunning(
  status: { type?: unknown; activeFlags?: unknown } | null | undefined,
): boolean {
  return status?.type === "active" && !isThreadWaitingOnSchedule(status);
}

/** Chat-only whole-value projections owned by the addressed session/follow stream. */
export const WEB_FOLLOW_PROJECTION_KEYS: ReadonlySet<string> = new Set([
  WEB_ACTIVE_TURN_PROJECTION,
  "codexhostTurnChanges",
  "codexhostToolOutput",
  "codexGoal",
]);

/** One cumulative changed file; full before/after text is fetched only on expansion. */
export interface WebTurnFileSummary {
  path: string;
  added: number;
  removed: number;
  revision: string;
}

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

/** Ensures Web is running and optionally opens it through the local Launcher. */
export const WEB_OPEN_METHOD = "codexhost/web/open";
export const webOpenParamsSchema = z.strictObject({
  /** Start or reuse background Web without opening an external browser window. */
  backgroundOnly: z.boolean().optional(),
});
export type WebOpenParams = z.infer<typeof webOpenParamsSchema>;
export const webOpenResultSchema = z.strictObject({});
export type WebOpenResult = z.infer<typeof webOpenResultSchema>;

/** Strictly allowlisted Connect Devices RPCs forwarded by the local Host to loopback Web. */
export const WEB_CONNECT_DEVICES_METHOD = "codexhost/web/connect-devices/request";

export const WEB_CONNECT_DEVICES_ALLOWED_METHODS = [
  "codexhost/accessTokenGet",
  "codexhost/accessTokenRegenerate",
  "codexhost/lanSet",
  "codexhost/autostartSet",
  "codexhost/tailscaleServeSet",
  "codexhost/relaySet",
  "codexhost/remote-peers/list",
  "codexhost/remote-peers/add",
  "codexhost/remote-peers/update",
  "codexhost/remote-peers/remove",
  "codexhost/remote-peers/reconnect",
  "codexhost/remote-peers/test",
  "codexhost/remote-peers/syncMesh",
  "codexhost/remote-peers/syncLinks",
  "codexhost/remote-peers/enableRelay",
  "codexhost/remote-peers/upgrade",
  "codexhost/remote-peers/ssh/listConfigHosts",
  "codexhost/remote-peers/ssh/test",
  "codexhost/remote-peers/ssh/add",
  "codexhost/remote-peers/ssh/install",
] as const;

export type WebConnectDevicesAllowedMethod = (typeof WEB_CONNECT_DEVICES_ALLOWED_METHODS)[number];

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
