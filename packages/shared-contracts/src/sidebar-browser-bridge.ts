import { z } from "zod";
import { jsonObjectSchema, jsonValueSchema } from "./json-value.js";
import { SIDEBAR_BROWSER_MAX_URL_LENGTH } from "./sidebar-browser.js";

/** Subdirectory under the CodexHost data directory holding per-instance Web Server bridge descriptors. */
export const SIDEBAR_BROWSER_BRIDGE_DIR = "sidebar-browser-bridges";
/** Legacy single-file descriptor filename retained for compatibility with older Host Runtimes. */
export const SIDEBAR_BROWSER_BRIDGE_DESCRIPTOR_FILE = "sidebar-browser-bridge.json";
export const SIDEBAR_BROWSER_BRIDGE_VERSION = 1;
/** Authenticated loopback HTTP route exposed by the Web Server for Host Runtime browser commands. */
export const SIDEBAR_BROWSER_BRIDGE_ROUTE = "/v1/sidebar-browser/command";

export const sidebarBrowserBridgeDescriptorSchema = z.strictObject({
  version: z.literal(SIDEBAR_BROWSER_BRIDGE_VERSION),
  instanceId: z.string().min(1).max(128),
  pid: z.number().int().positive(),
  endpoint: z.string().min(1).max(256),
  token: z.string().regex(/^[0-9a-f]{64}$/u),
  startedAt: z.number().int().nonnegative(),
});
export type SidebarBrowserBridgeDescriptor = z.infer<typeof sidebarBrowserBridgeDescriptorSchema>;

export const SIDEBAR_BROWSER_BRIDGE_COMMANDS = [
  "tabs",
  "open",
  "snapshot",
  "run",
  "dialog",
  "console",
  "network",
  "screenshot",
  "run-code",
  "handoff",
  "close",
  "status",
] as const;

export const sidebarBrowserBridgeCommandSchema = z.enum(SIDEBAR_BROWSER_BRIDGE_COMMANDS);
export type SidebarBrowserBridgeCommand = z.infer<typeof sidebarBrowserBridgeCommandSchema>;

export const SIDEBAR_BROWSER_DIALOG_TYPES = ["alert", "confirm", "prompt", "beforeunload"] as const;
export const sidebarBrowserDialogTypeSchema = z.enum(SIDEBAR_BROWSER_DIALOG_TYPES);
export type SidebarBrowserDialogType = z.infer<typeof sidebarBrowserDialogTypeSchema>;

export const sidebarBrowserPendingDialogSchema = z.strictObject({
  type: sidebarBrowserDialogTypeSchema,
  message: z.string().max(4096),
  defaultValue: z.string().max(4096),
  openedAt: z.number().int().nonnegative(),
});
export type SidebarBrowserPendingDialog = z.infer<typeof sidebarBrowserPendingDialogSchema>;

export const SIDEBAR_BROWSER_DEVICE_PRESETS = ["desktop", "phone"] as const;
export const sidebarBrowserDevicePresetSchema = z.enum(SIDEBAR_BROWSER_DEVICE_PRESETS);
export type SidebarBrowserDevicePreset = z.infer<typeof sidebarBrowserDevicePresetSchema>;

export const SIDEBAR_BROWSER_VIEWPORT_MODES = ["auto", "fixed"] as const;
export const sidebarBrowserViewportModeSchema = z.enum(SIDEBAR_BROWSER_VIEWPORT_MODES);
export type SidebarBrowserViewportMode = z.infer<typeof sidebarBrowserViewportModeSchema>;

export const sidebarBrowserViewportSchema = z.strictObject({
  width: z.number().int().min(1).max(4096),
  height: z.number().int().min(1).max(4096),
});
export type SidebarBrowserViewport = z.infer<typeof sidebarBrowserViewportSchema>;

const stepLocatorFields = {
  ref: z.string().min(1).max(128).optional(),
  selector: z.string().min(1).max(2048).optional(),
  role: z.string().min(1).max(128).optional(),
  name: z.string().max(1024).optional(),
  exact: z.boolean().optional(),
  nth: z.number().int().nonnegative().optional(),
};

const stepCommonFields = {
  label: z.string().max(512).optional(),
  timeoutMs: z.number().int().min(1).max(120_000).optional(),
};

function hasStepTarget(step: {
  ref?: string | undefined;
  selector?: string | undefined;
  role?: string | undefined;
}): boolean {
  return step.ref !== undefined || step.selector !== undefined || step.role !== undefined;
}

const targetedStepRefinement = {
  message: "Action step requires ref, selector, or role",
};

export const sidebarBrowserActionStepSchema = z.union([
  z
    .strictObject({
      action: z.literal("click"),
      ...stepLocatorFields,
      ...stepCommonFields,
      button: z.enum(["left", "middle", "right"]).optional(),
      clickCount: z.number().int().min(1).max(3).optional(),
      force: z.boolean().optional(),
    })
    .refine(hasStepTarget, targetedStepRefinement),
  z
    .strictObject({
      action: z.literal("fill"),
      ...stepLocatorFields,
      ...stepCommonFields,
      value: z.string().max(64 * 1024),
    })
    .refine(hasStepTarget, targetedStepRefinement),
  z.strictObject({
    action: z.literal("type"),
    ...stepLocatorFields,
    ...stepCommonFields,
    text: z.string().max(64 * 1024),
    submit: z.boolean().optional(),
    delayMs: z.number().int().min(0).max(5_000).optional(),
  }),
  z.strictObject({
    action: z.literal("press"),
    ...stepLocatorFields,
    ...stepCommonFields,
    key: z.string().min(1).max(64),
  }),
  z
    .strictObject({
      action: z.literal("hover"),
      ...stepLocatorFields,
      ...stepCommonFields,
    })
    .refine(hasStepTarget, targetedStepRefinement),
  z
    .strictObject({
      action: z.literal("select"),
      ...stepLocatorFields,
      ...stepCommonFields,
      value: z.string().max(2048).optional(),
      values: z.array(z.string().max(2048)).min(1).max(128).optional(),
    })
    .refine(hasStepTarget, targetedStepRefinement)
    .refine((step) => step.value !== undefined || step.values !== undefined, {
      message: 'select step requires "value" (string) or "values" (string[])',
    }),
  z
    .strictObject({
      action: z.literal("check"),
      ...stepLocatorFields,
      ...stepCommonFields,
      checked: z.boolean().optional(),
      force: z.boolean().optional(),
    })
    .refine(hasStepTarget, targetedStepRefinement),
  z
    .strictObject({
      action: z.literal("drag"),
      fromRef: z.string().min(1).max(128).optional(),
      fromSelector: z.string().min(1).max(2048).optional(),
      fromRole: z.string().min(1).max(128).optional(),
      fromName: z.string().max(1024).optional(),
      fromExact: z.boolean().optional(),
      fromNth: z.number().int().nonnegative().optional(),
      toRef: z.string().min(1).max(128).optional(),
      toSelector: z.string().min(1).max(2048).optional(),
      toRole: z.string().min(1).max(128).optional(),
      toName: z.string().max(1024).optional(),
      toExact: z.boolean().optional(),
      toNth: z.number().int().nonnegative().optional(),
      force: z.boolean().optional(),
      ...stepCommonFields,
    })
    .refine(
      (step) =>
        (step.fromRef !== undefined ||
          step.fromSelector !== undefined ||
          step.fromRole !== undefined) &&
        (step.toRef !== undefined || step.toSelector !== undefined || step.toRole !== undefined),
      {
        message:
          "Drag step requires both source (fromRef/fromSelector/fromRole) and target (toRef/toSelector/toRole)",
      },
    ),
  z
    .strictObject({
      action: z.literal("dialog"),
      ...stepCommonFields,
      decision: z.enum(["accept", "dismiss"]).optional(),
      accept: z.boolean().optional(),
      promptText: z
        .string()
        .max(64 * 1024)
        .optional(),
    })
    .refine(
      (step) =>
        (step.decision !== undefined || step.accept !== undefined) &&
        !(
          step.decision !== undefined &&
          step.accept !== undefined &&
          (step.decision === "accept") !== step.accept
        ),
      {
        message:
          "Dialog step requires decision ('accept' | 'dismiss') or accept (boolean) without conflicting values",
      },
    ),
  z.strictObject({
    action: z.literal("scroll"),
    ...stepLocatorFields,
    ...stepCommonFields,
    deltaX: z.number().finite().min(-100_000).max(100_000).optional(),
    deltaY: z.number().finite().min(-100_000).max(100_000).optional(),
  }),
  z.strictObject({
    action: z.literal("wait"),
    for: z.literal("text"),
    ...stepCommonFields,
    text: z.string().min(1).max(2048),
    state: z.enum(["visible", "hidden"]).optional(),
  }),
  z.strictObject({
    action: z.literal("wait"),
    for: z.literal("response"),
    ...stepCommonFields,
    urlIncludes: z.string().min(1).max(2048),
    status: z.number().int().min(100).max(599).optional(),
  }),
  z
    .strictObject({
      action: z.literal("wait"),
      for: z.literal("selector"),
      ...stepLocatorFields,
      ...stepCommonFields,
      state: z.enum(["attached", "detached", "visible", "hidden"]).optional(),
    })
    .refine(hasStepTarget, targetedStepRefinement),
  z.strictObject({
    action: z.literal("wait"),
    for: z.literal("timeout"),
    ...stepCommonFields,
    ms: z.number().int().min(0).max(60_000),
  }),
  z.strictObject({
    action: z.literal("wait"),
    for: z.literal("load"),
    ...stepCommonFields,
    state: z.enum(["load", "domcontentloaded", "networkidle"]).optional(),
  }),
]);
export type SidebarBrowserActionStep = z.infer<typeof sidebarBrowserActionStepSchema>;

export const sidebarBrowserNetworkSummaryItemSchema = z.strictObject({
  seq: z.number().int().nonnegative(),
  actionSeq: z.number().int().nonnegative().optional(),
  method: z.string().min(1).max(32),
  url: z.string().max(SIDEBAR_BROWSER_MAX_URL_LENGTH),
  resourceType: z.string().min(1).max(64),
  status: z.number().int().min(0).max(999).optional(),
  ok: z.boolean().optional(),
  failureText: z.string().max(1024).optional(),
  durationMs: z.number().nonnegative().optional(),
  bodyPreview: z.string().max(2048).optional(),
  timestamp: z.number().int().nonnegative(),
  kind: z.enum(["ok", "httpError", "networkFailure", "pending"]).optional(),
});
export type SidebarBrowserNetworkSummaryItem = z.infer<
  typeof sidebarBrowserNetworkSummaryItemSchema
>;

export const sidebarBrowserConsoleItemSchema = z.strictObject({
  seq: z.number().int().nonnegative(),
  actionSeq: z.number().int().nonnegative().optional(),
  level: z.enum(["log", "info", "warn", "error", "debug", "pageerror"]),
  source: z.enum(["console", "pageerror"]).optional(),
  text: z.string().max(4096),
  url: z.string().max(SIDEBAR_BROWSER_MAX_URL_LENGTH).optional(),
  lineNumber: z.number().int().nonnegative().optional(),
  columnNumber: z.number().int().nonnegative().optional(),
  timestamp: z.number().int().nonnegative(),
});
export type SidebarBrowserConsoleItem = z.infer<typeof sidebarBrowserConsoleItemSchema>;

export const sidebarBrowserSnapshotPayloadSchema = z.strictObject({
  mode: z.enum(["unchanged", "delta", "full"]),
  text: z.string(),
  truncated: z.boolean(),
  file: z.string().max(4096).optional(),
  modalScoped: z.boolean().optional(),
});
export type SidebarBrowserSnapshotPayload = z.infer<typeof sidebarBrowserSnapshotPayloadSchema>;

export const sidebarBrowserActionObservationSchema = z.strictObject({
  rev: z.string().min(1).max(64),
  previousRev: z.string().min(1).max(64).optional(),
  settled: z.boolean(),
  hasErrors: z.boolean(),
  modalScoped: z.boolean().optional(),
  pendingDialog: sidebarBrowserPendingDialogSchema.optional(),
  failedRequests: z.array(sidebarBrowserNetworkSummaryItemSchema),
  pendingRequests: z.array(sidebarBrowserNetworkSummaryItemSchema),
  pageErrors: z.array(z.string()),
  consoleErrors: z.array(z.string()),
  snapshot: sidebarBrowserSnapshotPayloadSchema.optional(),
});
export type SidebarBrowserActionObservation = z.infer<typeof sidebarBrowserActionObservationSchema>;

export const SIDEBAR_BROWSER_ERROR_CODES = [
  "TAB_CLOSED",
  "USER_TOOK_OVER",
  "USER_IN_CONTROL",
  "STALE_AFTER_HANDOFF",
  "TAB_LIMIT_REACHED",
  "PEER_OFFLINE",
  "FORWARD_FAILED",
  "SIDEBAR_BROWSER_UNAVAILABLE",
  "CALLER_THREAD_AMBIGUOUS",
  "INVALID_ARGUMENT",
  "ACTION_TIMEOUT",
  "ACTION_FAILED",
] as const;

export const sidebarBrowserErrorCodeSchema = z.enum(SIDEBAR_BROWSER_ERROR_CODES);
export type SidebarBrowserErrorCode = z.infer<typeof sidebarBrowserErrorCodeSchema>;

export const sidebarBrowserInlineFileSchema = z.strictObject({
  name: z.string().min(1).max(256),
  encoding: z.enum(["base64", "utf8"]),
  content: z.string(),
  mediaType: z.string().min(1).max(128).optional(),
  truncated: z.boolean().optional(),
});
export type SidebarBrowserInlineFile = z.infer<typeof sidebarBrowserInlineFileSchema>;

export const sidebarBrowserBridgeErrorSchema = z.strictObject({
  code: sidebarBrowserErrorCodeSchema,
  message: z.string().max(4096),
  details: jsonObjectSchema.optional(),
});
export type SidebarBrowserBridgeError = z.infer<typeof sidebarBrowserBridgeErrorSchema>;

export const SIDEBAR_BROWSER_TARGETS = ["sidebar", "chrome"] as const;
export const sidebarBrowserTargetSchema = z.enum(SIDEBAR_BROWSER_TARGETS);
export type SidebarBrowserTarget = z.infer<typeof sidebarBrowserTargetSchema>;

export const sidebarBrowserOpenParamsSchema = z.strictObject({
  url: z.string().min(1).max(SIDEBAR_BROWSER_MAX_URL_LENGTH),
  tabKey: z.string().min(1).max(256).optional(),
  target: sidebarBrowserTargetSchema.optional(),
  newTab: z.boolean().optional(),
  viewport: sidebarBrowserViewportSchema.optional(),
  viewportMode: sidebarBrowserViewportModeSchema.optional(),
  device: sidebarBrowserDevicePresetSchema.optional(),
  settleMs: z.number().int().min(0).max(30_000).optional(),
  timeoutMs: z.number().int().min(1).max(120_000).optional(),
  noSnapshot: z.boolean().optional(),
});
export type SidebarBrowserOpenParams = z.infer<typeof sidebarBrowserOpenParamsSchema>;

export const sidebarBrowserSnapshotParamsSchema = z.strictObject({
  tabKey: z.string().min(1).max(256).optional(),
  interactive: z.boolean().optional(),
  full: z.boolean().optional(),
  maxDepth: z.number().int().min(1).max(64).optional(),
});
export type SidebarBrowserSnapshotParams = z.infer<typeof sidebarBrowserSnapshotParamsSchema>;

export const sidebarBrowserRunParamsSchema = z.strictObject({
  tabKey: z.string().min(1).max(256).optional(),
  steps: z.array(sidebarBrowserActionStepSchema).min(1).max(64),
  settleMs: z.number().int().min(0).max(30_000).optional(),
  timeoutMs: z.number().int().min(1).max(120_000).optional(),
  stopOnHttpError: z.boolean().optional(),
});
export type SidebarBrowserRunParams = z.infer<typeof sidebarBrowserRunParamsSchema>;

export const sidebarBrowserDialogParamsSchema = z.strictObject({
  tabKey: z.string().min(1).max(256).optional(),
  action: z.enum(["accept", "dismiss"]),
  promptText: z
    .string()
    .max(64 * 1024)
    .optional(),
  settleMs: z.number().int().min(0).max(30_000).optional(),
  timeoutMs: z.number().int().min(1).max(120_000).optional(),
});
export type SidebarBrowserDialogParams = z.infer<typeof sidebarBrowserDialogParamsSchema>;

export const sidebarBrowserConsoleParamsSchema = z.strictObject({
  tabKey: z.string().min(1).max(256).optional(),
  level: z.enum(["error", "warn", "all"]).optional(),
  sinceOpen: z.boolean().optional(),
  sinceAction: z.number().int().nonnegative().optional(),
  grep: z.string().max(512).optional(),
  limit: z.number().int().min(1).max(200).optional(),
});
export type SidebarBrowserConsoleParams = z.infer<typeof sidebarBrowserConsoleParamsSchema>;

export const sidebarBrowserNetworkParamsSchema = z.strictObject({
  tabKey: z.string().min(1).max(256).optional(),
  status: z.enum(["4xx", "5xx", "failed", "all"]).optional(),
  types: z.array(z.string().min(1).max(32)).max(16).optional(),
  sinceOpen: z.boolean().optional(),
  sinceAction: z.number().int().nonnegative().optional(),
  grep: z.string().max(512).optional(),
  limit: z.number().int().min(1).max(200).optional(),
});
export type SidebarBrowserNetworkParams = z.infer<typeof sidebarBrowserNetworkParamsSchema>;

export const sidebarBrowserScreenshotParamsSchema = z.strictObject({
  tabKey: z.string().min(1).max(256).optional(),
  fullPage: z.boolean().optional(),
  out: z.string().min(1).max(4096).optional(),
});
export type SidebarBrowserScreenshotParams = z.infer<typeof sidebarBrowserScreenshotParamsSchema>;

export const sidebarBrowserRunCodeParamsSchema = z.strictObject({
  tabKey: z.string().min(1).max(256).optional(),
  code: z
    .string()
    .min(1)
    .max(64 * 1024),
  settleMs: z.number().int().min(0).max(30_000).optional(),
  timeoutMs: z.number().int().min(1).max(120_000).optional(),
  noSnapshot: z.boolean().optional(),
});
export type SidebarBrowserRunCodeParams = z.infer<typeof sidebarBrowserRunCodeParamsSchema>;

export const sidebarBrowserHandoffParamsSchema = z.strictObject({
  tabKey: z.string().min(1).max(256).optional(),
  reason: z.string().trim().min(1).max(512),
});
export type SidebarBrowserHandoffParams = z.infer<typeof sidebarBrowserHandoffParamsSchema>;

export const sidebarBrowserCloseParamsSchema = z.strictObject({
  tabKey: z.string().min(1).max(256).optional(),
  force: z.boolean().optional(),
});
export type SidebarBrowserCloseParams = z.infer<typeof sidebarBrowserCloseParamsSchema>;

export const sidebarBrowserStatusParamsSchema = z.strictObject({
  tabKey: z.string().min(1).max(256).optional(),
});
export type SidebarBrowserStatusParams = z.infer<typeof sidebarBrowserStatusParamsSchema>;

export const sidebarBrowserBridgeRequestSchema = z.strictObject({
  requestId: z.string().min(1).max(128).optional(),
  callerThreadId: z.string().min(1).max(1024),
  agentLabel: z.string().min(1).max(256).optional(),
  originHostId: z.string().min(1).max(256).optional(),
  command: sidebarBrowserBridgeCommandSchema,
  params: jsonObjectSchema.optional(),
  timeoutMs: z.number().int().min(1).max(120_000).optional(),
});
export type SidebarBrowserBridgeRequest = z.infer<typeof sidebarBrowserBridgeRequestSchema>;

export const sidebarBrowserOpenedTabSchema = z.strictObject({
  tabKey: z.string().min(1).max(256),
  url: z.string().max(SIDEBAR_BROWSER_MAX_URL_LENGTH),
  title: z.string().max(1024),
});
export type SidebarBrowserOpenedTab = z.infer<typeof sidebarBrowserOpenedTabSchema>;

interface ZodLikeIssue {
  readonly code?: string | undefined;
  readonly message: string;
  readonly path: readonly PropertyKey[];
  readonly errors?: readonly (readonly ZodLikeIssue[])[] | undefined;
}

function selectBestUnionBranch(
  branches: readonly (readonly ZodLikeIssue[])[],
): readonly ZodLikeIssue[] | undefined {
  const actionMatched = branches.filter(
    (branch) =>
      branch.length > 0 &&
      !branch.some((issue) => issue.path.length === 1 && issue.path[0] === "action"),
  );
  if (actionMatched.length === 1) return actionMatched[0];
  if (actionMatched.length > 1) {
    const forMatched = actionMatched.filter(
      (branch) => !branch.some((issue) => issue.path.length === 1 && issue.path[0] === "for"),
    );
    if (forMatched.length > 0) return forMatched[0];
    return actionMatched[0];
  }
  return undefined;
}

/**
 * Format a Zod validation error into a concise, self-explanatory message, unwrapping
 * `invalid_union` step errors onto the matching `action` (and `for`) branch.
 */
export function formatSidebarBrowserZodError(
  error: { readonly issues: readonly ZodLikeIssue[] },
  fallback = "Invalid sidebar browser arguments",
): string {
  const first = error.issues[0];
  if (!first) return fallback;
  let pathParts: readonly PropertyKey[] = first.path;
  let message = first.message;
  if (first.code === "invalid_union" && Array.isArray(first.errors)) {
    const branch = selectBestUnionBranch(first.errors);
    const detail = branch?.[0];
    if (detail) {
      pathParts = [...first.path, ...detail.path];
      message = detail.message;
    }
  }
  const loc = pathParts.length > 0 ? `${pathParts.map(String).join(".")}: ` : "";
  return `${loc}${message || fallback}`;
}

export const sidebarBrowserBridgeResponseSchema = z.union([
  z.strictObject({
    ok: z.literal(true),
    value: jsonValueSchema,
    inlineFile: sidebarBrowserInlineFileSchema.optional(),
    inlineFiles: z.array(sidebarBrowserInlineFileSchema).optional(),
  }),
  z.strictObject({
    ok: z.literal(false),
    error: sidebarBrowserBridgeErrorSchema,
  }),
]);
export type SidebarBrowserBridgeResponse = z.infer<typeof sidebarBrowserBridgeResponseSchema>;
