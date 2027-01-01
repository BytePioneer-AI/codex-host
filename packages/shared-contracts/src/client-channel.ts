import {
  HARNESS_ENABLEMENT_GET_METHOD,
  HARNESS_ENABLEMENT_SET_METHOD,
} from "./harness-enablement.js";
import { ACP_REGISTRY_RPC_METHODS } from "./acp-registry.js";
import { NETWORK_PROXY_RPC_METHODS } from "./network-proxy.js";
import { STORAGE_RPC_METHODS } from "./worktree-storage.js";
import { SCHEDULES_RPC_METHODS } from "./schedules-pure.js";
import { UI_CARDS_CAPABILITY, UI_CARDS_RPC_METHODS, uiCardIdSchema } from "./ui-cards.js";
import { ARTIFACTS_CAPABILITY, ARTIFACTS_RPC_METHODS, artifactIdSchema } from "./artifacts.js";
import { jsonObjectSchema } from "./json-value.js";
import { z } from "zod";
import { RELATED_THREADS_HOST_READ_METHOD, relatedThreadKindSchema } from "./related-threads.js";
import { harnessModelRefSchema, harnessThinkingOptionIdSchema } from "./harness-models.js";
import { harnessPermissionModeIdSchema } from "./harness-permission-modes.js";
import { harnessIdSchema, hostThreadIdSchema } from "./ids.js";
import {
  HOST_EXTENSION_MANAGEMENT_METHODS,
  hostExtensionRevisionSchema,
} from "./host-extension-management.js";
import {
  ROLES_AVATAR_METHOD,
  ROLES_CATALOG_METHOD,
  ROLES_DELETE_METHOD,
  ROLES_GET_METHOD,
  ROLES_LIKE_METHOD,
  ROLES_LIST_METHOD,
  ROLES_SAVE_METHOD,
  threadRoleSnapshotSchema,
} from "./agent-role.js";
import {
  GROUPS_ADD_MEMBER_METHOD,
  GROUPS_CANCEL_WAKE_METHOD,
  GROUPS_STEER_WAKE_METHOD,
  GROUPS_CREATE_METHOD,
  GROUPS_DELETE_METHOD,
  GROUPS_GET_METHOD,
  GROUPS_INSPECT_CWD_METHOD,
  GROUPS_INSPECT_MEMBER_CONFIG_METHOD,
  GROUPS_INSPECT_USAGE_METHOD,
  GROUPS_COMPACT_MEMBER_METHOD,
  GROUPS_CREATE_MEMBER_THREAD_METHOD,
  GROUPS_LIST_METHOD,
  GROUPS_POST_MESSAGE_METHOD,
  GROUPS_READ_MEMORY_METHOD,
  GROUPS_READ_MESSAGES_METHOD,
  GROUPS_REBIND_MEMBER_METHOD,
  GROUPS_RESET_MEMBER_METHOD,
  GROUPS_RESET_MEMBERS_METHOD,
  GROUPS_REMOVE_MEMBER_METHOD,
  GROUPS_STOP_METHOD,
  GROUPS_UPDATE_MEMBER_CONFIG_METHOD,
  GROUPS_UPDATE_MEMBER_METHOD,
  GROUPS_UPDATE_MEMORY_METHOD,
  GROUPS_UPDATE_METHOD,
  GROUPS_UPLOAD_ATTACHMENT_METHOD,
  GROUPS_READ_ATTACHMENT_IMAGE_METHOD,
  GROUPS_OPEN_LOCAL_FILE_METHOD,
  GROUPS_LIST_INTERACTIONS_METHOD,
  GROUPS_RESPOND_INTERACTION_METHOD,
  GROUP_RECORD_INTERACTION_ANSWER_METHOD,
} from "./group-chat-pure.js";
import { THREAD_ARCHIVE_CONFIRM_METHOD } from "./thread-archive-confirm.js";
import { WORKTREE_CREATE_METHOD, WORKTREE_INSPECT_METHOD } from "./worktree.js";
import { threadTreeHandoffSchema } from "./thread-tree-watch.js";
import {
  THREAD_HANDOFF_CAPABILITIES_METHOD,
  THREAD_HANDOFF_HISTORY_METHOD,
  THREAD_HANDOFF_METHOD,
  threadHandoffMetadataSchema,
} from "./thread-handoff.js";
import {
  PRODUCT_TELEMETRY_GET_METHOD,
  PRODUCT_TELEMETRY_SET_METHOD,
  PRODUCT_TELEMETRY_SIGNAL_METHOD,
} from "./telemetry.js";
import {
  PROJECTLESS_WORKSPACE_GET_METHOD,
  PROJECTLESS_WORKSPACE_SET_METHOD,
} from "./projectless-workspace.js";

import { NATIVE_CODEX_GOAL_METHOD } from "./native-codex-goal.js";
import { COMPOSER_SUGGESTION_METHOD, composerSuggestionSchema } from "./composer-suggestion.js";
import {
  VOICE_CONFIG_GET_METHOD,
  VOICE_CONFIG_SET_METHOD,
  VOICE_INPUT_BUTTON_SET_METHOD,
  VOICE_LOCAL_MODEL_CANCEL_METHOD,
  VOICE_LOCAL_MODEL_DOWNLOAD_METHOD,
  VOICE_LOCAL_MODEL_REMOVE_METHOD,
  VOICE_LOCAL_MODEL_STATUS_METHOD,
  VOICE_PREPARE_METHOD,
} from "./voice.js";
import {
  EXTENSION_AUTO_STAR_GET_METHOD,
  EXTENSION_AUTO_STAR_SET_METHOD,
  EXTENSION_STAR_BACKFILL_GET_METHOD,
  EXTENSION_STAR_BACKFILL_SET_METHOD,
  GITHUB_STAR_ADD_METHOD,
  GITHUB_STAR_PROMPT_ACTION_METHOD,
  GITHUB_STAR_PROMPT_GET_METHOD,
  GITHUB_STAR_STATUS_METHOD,
} from "./github-star.js";
import {
  CODEX_INSTALLATION_METHOD,
  CODEX_INSTALLATION_START_METHOD,
  CODEX_INSTALLATION_STATUS_METHOD,
  CODEX_STATUS_METHOD,
} from "./codex-engine.js";
import { CODEX_RESET_CREDITS_CONSUME_METHOD } from "./codex-accounts.js";
import { HARNESS_AUTH_METHOD } from "./harness-auth.js";
import {
  SIDEBAR_BROWSER_CONTROL_METHOD,
  SIDEBAR_BROWSER_MAX_URL_LENGTH,
  type SidebarBrowserCollabTabSummary,
} from "./sidebar-browser.js";

export const HARNESS_NORMALIZE_SELECTION_METHOD = "codexhost/harness/selection/normalize";
export const harnessStoredSelectionSchema = z.object({
  model: harnessModelRefSchema.optional(),
  thinkingOptionId: harnessThinkingOptionIdSchema.optional(),
});
export const harnessNormalizeSelectionParamsSchema = harnessStoredSelectionSchema.extend({
  harnessId: harnessIdSchema,
  threadId: hostThreadIdSchema.optional(),
  cwd: z.string().min(1).optional(),
});

/** Authenticated local owner channel. Notifications invalidate state; they are
 * NOT appendable transcript deltas. Clients reconcile absolute snapshots. */
export const CLIENT_CHANNEL_VERSION = 1;
/** Request-body ceiling of the channel's POST routes; large enough for an inline image prompt. */
export const CLIENT_REQUEST_LIMIT_BYTES = 128 * 1024 * 1024;
/** Permit an external Host to start an input admitted to its empty, idle queue. */
export const THREAD_QUEUE_START_IF_EMPTY_PARAM = "codexhostQueueStartIfEmpty";
export const THREAD_SECTION_CAPABILITY = "threadSectionsV1";
export const GROUP_ROOMS_CAPABILITY = "groupRoomsV1";
export const SCHEDULES_CAPABILITY = "schedulesV1";
export { UI_CARDS_CAPABILITY };
export { ARTIFACTS_CAPABILITY };
export const AGENT_ROLES_CAPABILITY = "agentRolesV1";
export const GROUP_TURN_NOTIFICATIONS_CAPABILITY = "groupTurnNotificationsV1";
export const HARNESS_ACCOUNTS_CHANGED_CAPABILITY = "harnessAccountsChangedV1";
export const RELATED_THREADS_CHANGED_CAPABILITY = "relatedThreadsChangedV1";
export const WATCH_SETS_CHANGED_CAPABILITY = "watchSetsChangedV1";
export const LIVE_DELTA_CAPABILITY = "liveDeltaV1";
export const COMPOSER_SUGGESTION_CAPABILITY = "composerSuggestionV1";
export const SIDEBAR_BROWSER_COLLAB_CHANGED_CAPABILITY = "sidebar-browser-collab-changed";
export { SIDEBAR_BROWSER_CONTROL_METHOD };

export const sidebarBrowserControlModeSchema = z.enum([
  "idle",
  "agent_driving",
  "awaiting_user",
  "user_control",
]);
export const sidebarBrowserControlActionSchema = z.enum(["takeover", "handback", "dismiss"]);
export const sidebarBrowserCollabTabSummarySchema = z.object({
  tabKey: z.string().min(1).max(256),
  pageInstanceId: z.string().min(1).max(256),
  collabTab: z.boolean(),
  createdByAgent: z.boolean(),
  boundThreadId: z.string().min(1).max(1024).optional(),
  boundAgentLabel: z.string().min(1).max(256).optional(),
  controlMode: sidebarBrowserControlModeSchema,
  actionText: z.string().max(1024).optional(),
  handoffReason: z.string().max(512).optional(),
  displayUrl: z.string().max(SIDEBAR_BROWSER_MAX_URL_LENGTH).optional(),
  title: z.string().max(2048),
  updatedAt: z.number().int().nonnegative(),
}) satisfies z.ZodType<SidebarBrowserCollabTabSummary>;

export const sidebarBrowserControlParamsSchema = z.strictObject({
  tabKey: z.string().min(1).max(256),
  action: sidebarBrowserControlActionSchema,
});
export type SidebarBrowserControlParams = z.infer<typeof sidebarBrowserControlParamsSchema>;

export const sidebarBrowserControlResultSchema = z.strictObject({
  ok: z.boolean(),
  tabKey: z.string().min(1).max(256),
  controlMode: sidebarBrowserControlModeSchema.optional(),
  revision: z.number().int().nonnegative().optional(),
});
export type SidebarBrowserControlResult = z.infer<typeof sidebarBrowserControlResultSchema>;
const threadSectionName = z.string().trim().min(1);
const threadSectionId = z.string().min(1);
const threadSectionAppearance = z.object({
  icon: z.string().nullable(),
  color: z.string().nullable(),
});
const clientThreadSectionAppearanceSchema = threadSectionAppearance.nullable();
export type ClientThreadSectionAppearance = z.infer<typeof clientThreadSectionAppearanceSchema>;
export const CLIENT_THREAD_SECTION_MUTATIONS = {
  create: {
    method: "codexhost/thread/sections/create",
    params: z.object({ name: threadSectionName }).strict(),
  },
  update: {
    method: "codexhost/thread/sections/update",
    params: z
      .object({
        sectionId: threadSectionId,
        name: threadSectionName,
        appearance: threadSectionAppearance.strict().nullable().optional(),
      })
      .strict(),
  },
  delete: {
    method: "codexhost/thread/sections/delete",
    params: z.object({ sectionId: threadSectionId }).strict(),
  },
} as const;
export const clientThreadSectionMutationResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("unknown") }),
  z.object({
    status: z.literal("confirmed"),
    sectionId: threadSectionId,
    section: z
      .object({
        id: threadSectionId,
        name: z.string().min(1),
        appearance: clientThreadSectionAppearanceSchema,
      })
      .nullable(),
    syncPending: z.boolean(),
  }),
]);
export type ClientThreadSectionMutationResult = z.infer<
  typeof clientThreadSectionMutationResultSchema
>;

/**
 * Catalog invalidation for a delegated child Thread whose live activity was observed by
 * another Host connection in the same process. Readers should refresh the list row; the
 * Thread itself is not resynchronized by this notification.
 */
export const DELEGATED_THREAD_ACTIVITY_METHOD = "codexhost/thread/delegation/activity";

/** Only the owning Host can atomically refuse a busy or queued external Side Chat. */
export const EXTERNAL_SIDE_CHAT_DELETE_METHOD = "codexhost/thread/sideChat/delete";

export const CLIENT_CHANNEL_METHODS = [
  "codexhost/skills/list",
  ROLES_LIST_METHOD,
  ROLES_GET_METHOD,
  ROLES_SAVE_METHOD,
  ROLES_DELETE_METHOD,
  ROLES_CATALOG_METHOD,
  ROLES_LIKE_METHOD,
  ROLES_AVATAR_METHOD,
  GROUPS_LIST_METHOD,
  GROUPS_GET_METHOD,
  GROUPS_CREATE_METHOD,
  GROUPS_UPDATE_METHOD,
  GROUPS_STOP_METHOD,
  GROUPS_CANCEL_WAKE_METHOD,
  GROUPS_STEER_WAKE_METHOD,
  GROUPS_DELETE_METHOD,
  GROUPS_ADD_MEMBER_METHOD,
  GROUPS_UPDATE_MEMBER_METHOD,
  GROUPS_REMOVE_MEMBER_METHOD,
  GROUPS_REBIND_MEMBER_METHOD,
  GROUPS_RESET_MEMBER_METHOD,
  GROUPS_RESET_MEMBERS_METHOD,
  GROUPS_POST_MESSAGE_METHOD,
  GROUPS_READ_MESSAGES_METHOD,
  GROUPS_READ_MEMORY_METHOD,
  GROUPS_UPDATE_MEMORY_METHOD,
  GROUPS_INSPECT_CWD_METHOD,
  GROUPS_INSPECT_MEMBER_CONFIG_METHOD,
  GROUPS_UPDATE_MEMBER_CONFIG_METHOD,
  GROUPS_INSPECT_USAGE_METHOD,
  GROUPS_COMPACT_MEMBER_METHOD,
  GROUPS_CREATE_MEMBER_THREAD_METHOD,
  GROUPS_UPLOAD_ATTACHMENT_METHOD,
  GROUPS_READ_ATTACHMENT_IMAGE_METHOD,
  GROUPS_OPEN_LOCAL_FILE_METHOD,
  GROUPS_LIST_INTERACTIONS_METHOD,
  GROUPS_RESPOND_INTERACTION_METHOD,
  GROUP_RECORD_INTERACTION_ANSWER_METHOD,
  ...SCHEDULES_RPC_METHODS,
  ...UI_CARDS_RPC_METHODS,
  ...ARTIFACTS_RPC_METHODS,
  "codexhost/voice/status",
  VOICE_PREPARE_METHOD,
  "codexhost/voice/transcribe",
  VOICE_CONFIG_GET_METHOD,
  VOICE_CONFIG_SET_METHOD,
  VOICE_INPUT_BUTTON_SET_METHOD,
  VOICE_LOCAL_MODEL_STATUS_METHOD,
  VOICE_LOCAL_MODEL_DOWNLOAD_METHOD,
  VOICE_LOCAL_MODEL_CANCEL_METHOD,
  VOICE_LOCAL_MODEL_REMOVE_METHOD,
  WORKTREE_INSPECT_METHOD,
  WORKTREE_CREATE_METHOD,
  "codexhost/harness/display-settings/get",
  "codexhost/harness/display-settings/set",
  "codexhost/harness/display-settings/capabilities",
  HARNESS_NORMALIZE_SELECTION_METHOD,
  "codexhost/harness/preferences/get",
  "codexhost/harness/preferences/patch",
  "experimentalFeature/list",
  "collaborationMode/list",
  "codexhost/thread/collaboration-mode/select",
  "thread/list",
  "thread/metadata/update",
  "codexhost/thread/catalog/read",
  "thread/read",
  NATIVE_CODEX_GOAL_METHOD,
  "thread/resume",
  "thread/realtime/start",
  "thread/realtime/stop",
  "thread/fork",
  "thread/turns/list",
  "thread/revert",
  "codexhost/thread/rewind",
  "thread/items/list",
  "thread/images/read",
  "thread/timeline/list",
  "thread/start",
  "thread/inject_items",
  "thread/name/set",
  COMPOSER_SUGGESTION_METHOD,
  "codexhost/thread/title/generate",
  "thread/archive",
  THREAD_ARCHIVE_CONFIRM_METHOD,
  "thread/unarchive",
  "thread/delete",
  EXTERNAL_SIDE_CHAT_DELETE_METHOD,
  "turn/start",
  "turn/interrupt",
  "turn/steer",
  "thread/queue/list",
  "thread/queue/add",
  "thread/queue/update",
  "thread/queue/delete",
  "thread/queue/reorder",
  "thread/queue/start",
  "codexhost/thread/queue/send-now",
  "codexhost/workspace/read",
  "project/create",
  "project/update",
  "project/delete",
  "project/move",
  "codexhost/thread/tree/read",
  "codexhost/thread/tree/attach",
  "codexhost/thread/tree/detach",
  "codexhost/thread/pins/list",
  "codexhost/thread/sections/list",
  "codexhost/thread/sections/move",
  CLIENT_THREAD_SECTION_MUTATIONS.create.method,
  CLIENT_THREAD_SECTION_MUTATIONS.update.method,
  CLIENT_THREAD_SECTION_MUTATIONS.delete.method,
  "codexhost/thread/pins/set",
  "codexhost/thread/pins/reorder",
  "codexhost/harness/plugins/list",
  HARNESS_ENABLEMENT_GET_METHOD,
  HARNESS_ENABLEMENT_SET_METHOD,
  ...ACP_REGISTRY_RPC_METHODS,
  "codexhost/harness/inspect",
  "codexhost/thread/inspect",
  "codexhost/thread/usage/inspect",
  "codexhost/thread/ownership/list",
  RELATED_THREADS_HOST_READ_METHOD,
  "codexhost/thread/model/select",
  "codexhost/thread/thinking/select",
  "codexhost/thread/permission-mode/select",
  "codexhost/thread/commands/inspect",
  "codexhost/harness/commands/inspect",
  "codexhost/thread/command/execute",
  "codexhost/thread/fork",
  THREAD_HANDOFF_CAPABILITIES_METHOD,
  THREAD_HANDOFF_METHOD,
  THREAD_HANDOFF_HISTORY_METHOD,
  "codexhost/harness/session-import/sources",
  "codexhost/harness/session-import/list",
  "codexhost/harness/session-import/import",
  // Host settings shared across Desktop and Web.
  PROJECTLESS_WORKSPACE_GET_METHOD,
  PROJECTLESS_WORKSPACE_SET_METHOD,
  GITHUB_STAR_STATUS_METHOD,
  GITHUB_STAR_ADD_METHOD,
  GITHUB_STAR_PROMPT_GET_METHOD,
  GITHUB_STAR_PROMPT_ACTION_METHOD,
  EXTENSION_AUTO_STAR_GET_METHOD,
  EXTENSION_AUTO_STAR_SET_METHOD,
  EXTENSION_STAR_BACKFILL_GET_METHOD,
  EXTENSION_STAR_BACKFILL_SET_METHOD,
  ...HOST_EXTENSION_MANAGEMENT_METHODS,
  "codexhost/harness/installation",
  "codexhost/harness/installation/start",
  "codexhost/harness/installation/status",
  CODEX_STATUS_METHOD,
  CODEX_INSTALLATION_METHOD,
  CODEX_INSTALLATION_START_METHOD,
  CODEX_INSTALLATION_STATUS_METHOD,
  CODEX_RESET_CREDITS_CONSUME_METHOD,
  "codexhost/harness/launch-settings/get",
  "codexhost/harness/launch-settings/set",
  "codexhost/harness/web-ui/open",
  "codexhost/harness/accounts/sources",
  "codexhost/harness/accounts/list",
  "codexhost/harness/accounts/inspect",
  "codexhost/harness/credential-imports",
  HARNESS_AUTH_METHOD,
  "codexhost/account/list",
  "codexhost/account/refresh",
  "codexhost/account/usage/inspect",
  "codexhost/usage/model-prices/get",
  "codexhost/usage/model-prices/set",
  "codexhost/usage/model-prices/default",
  "codexhost/usage/statistics/get",
  "codexhost/usage/annual-report/get",
  "codexhost/usage/annual-report/prompt/get",
  "codexhost/usage/annual-report/prompt/acknowledge",
  "codexhost/update/check",
  "codexhost/update/releases",
  "codexhost/update/start",
  "codexhost/update/status",
  "codexhost/update/restartWhenIdle",
  "codexhost/update/cancelRestartWhenIdle",
  "codexhost/update/preferences/get",
  "codexhost/update/preferences/set",
  "codexhost/update/recovery/get",
  "codexhost/update/recovery/dismiss",
  "codexhost/announcement/get",
  "codexhost/announcement/acknowledge",
  PRODUCT_TELEMETRY_GET_METHOD,
  PRODUCT_TELEMETRY_SET_METHOD,
  PRODUCT_TELEMETRY_SIGNAL_METHOD,
  "codexhost/sessions/loaded/list",
  SIDEBAR_BROWSER_CONTROL_METHOD,
  ...STORAGE_RPC_METHODS,
  ...NETWORK_PROXY_RPC_METHODS,
] as const;
/** Native custom sections in the order returned by the official app-server. */
export const clientThreadSectionsSchema = z.object({
  [THREAD_SECTION_CAPABILITY]: z.literal(true).optional(),
  complete: z.literal(false).optional(),
  officialUnavailable: z.boolean().optional(),
  sections: z.array(
    z.object({
      id: z.string().min(1),
      name: z.string().min(1),
      appearance: clientThreadSectionAppearanceSchema.optional(),
      threads: z.array(jsonObjectSchema),
    }),
  ),
});
export type ClientThreadSections = z.infer<typeof clientThreadSectionsSchema>;
export const clientThreadSectionMoveSchema = z
  .object({
    threadId: z.string().min(1).max(1_024),
    sectionId: z.string().min(1).max(1_024).nullable(),
    beforeThreadId: z.string().min(1).max(1_024).nullable().optional(),
    expectedSourceSectionId: z.string().min(1).max(1_024).optional(),
  })
  .refine((move) => move.expectedSourceSectionId === undefined || move.sectionId === null);

/** Canonical external pin membership, shared with native Thread sections. */
export const clientThreadPinsSchema = z.object({ threadIds: z.array(z.string().min(1)) }).strict();
export const clientThreadPinParamsSchema = z
  .object({ threadId: z.string().min(1).max(1_024), pinned: z.boolean() })
  .strict();

/** A single relative move. The visible snapshot is a precondition, never a replacement order. */
export const clientThreadPinReorderSchema = z
  .strictObject({
    threadId: z.string().min(1).max(1024),
    targetThreadId: z.string().min(1).max(1024),
    position: z.enum(["before", "after"]),
    expectedThreadIds: z.array(z.string().min(1).max(1024)).min(2).max(25_600),
  })
  .refine(({ threadId, targetThreadId, expectedThreadIds }) => {
    const ids = new Set(expectedThreadIds);
    return (
      threadId !== targetThreadId &&
      ids.size === expectedThreadIds.length &&
      ids.has(threadId) &&
      ids.has(targetThreadId)
    );
  });
export type ClientThreadPinReorder = z.infer<typeof clientThreadPinReorderSchema>;

/** Delegation parents for the sidebar tree; independent of native Subagent ownership. */
export const clientThreadTreeReadParamsSchema = z.strictObject({
  includeHandoffs: z.literal(true).optional(),
});
export const clientThreadTreeSchema = z
  .object({
    parents: z.record(z.string().min(1), z.string().min(1)),
    handoffs: z.record(z.string().min(1), threadTreeHandoffSchema).optional(),
  })
  .strict();
export type ClientThreadTree = z.infer<typeof clientThreadTreeSchema>;

export const THREAD_TREE_ATTACH_METHOD = "codexhost/thread/tree/attach";

export const clientThreadTreeAttachParamsSchema = z
  .strictObject({
    threadId: hostThreadIdSchema,
    parentThreadId: hostThreadIdSchema,
  })
  .refine((value) => value.threadId !== value.parentThreadId, {
    path: ["parentThreadId"],
    message: "A Thread cannot be attached under itself",
  });
export type ClientThreadTreeAttachParams = z.infer<typeof clientThreadTreeAttachParamsSchema>;

export const clientThreadTreeAttachResultSchema = z.strictObject({
  attached: z.boolean(),
  parentThreadId: hostThreadIdSchema,
  previousParentThreadId: hostThreadIdSchema.nullable(),
});
export type ClientThreadTreeAttachResult = z.infer<typeof clientThreadTreeAttachResultSchema>;

export const THREAD_TREE_DETACH_METHOD = "codexhost/thread/tree/detach";

export const clientThreadTreeDetachParamsSchema = z.strictObject({
  threadId: hostThreadIdSchema,
});
export type ClientThreadTreeDetachParams = z.infer<typeof clientThreadTreeDetachParamsSchema>;

export const clientThreadTreeDetachResultSchema = z.strictObject({
  detached: z.boolean(),
  previousParentThreadId: hostThreadIdSchema.nullable(),
});
export type ClientThreadTreeDetachResult = z.infer<typeof clientThreadTreeDetachResultSchema>;

/** Explicit no-project creation; naming input is not a cwd or a project ID. */
export const clientProjectlessWorkspaceSchema = z
  .object({
    prompt: z.string().max(16_384).optional(),
  })
  .strict();

/** `thread/start` rejected before any Thread exists because the projectless directory could not
 * be allocated. Only this code with this message prefix lets a caller retry the same first message. */
export const PROJECTLESS_WORKSPACE_ALLOCATION_ERROR_CODE = -32081;
export const PROJECTLESS_WORKSPACE_ALLOCATION_ERROR_PREFIX =
  "Projectless workspace could not be allocated";

export const clientWorkspaceReadCapabilitiesSchema = z.object({
  allowEmptyNativeFallback: z.boolean().optional(),
});

export const clientWorkspaceSnapshotSchema = z.object({
  projects: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      rootPaths: z.array(z.string()),
      createdAt: z.number().int().optional(),
    }),
  ),
  nativeProjects: z.literal(true).optional(),
  /** The native catalog was confirmed empty and projects contains Desktop's legacy definitions. */
  nativeProjectsEmpty: z.literal(true).optional(),
  assignments: z.record(z.string(), z.string()),
  projectless: z.array(z.string()),
  /** Canonical external pin membership; pins/list provides the native merged order. */
  pinned: z.array(z.string()),
  /** Projects Desktop placed in each custom section, keyed by the official section ID, in
   * Desktop's section order. Omitted when no section holds a project. */
  sectionProjects: z.record(z.string(), z.array(z.string())).optional(),
  /** Projects pinned in Codex Desktop (`pinned-project-ids`), in Desktop order.
   * Omitted when Desktop global state has no `pinned-project-ids` array. */
  pinnedProjects: z.array(z.string()).optional(),
});
export type ClientWorkspaceSnapshot = z.infer<typeof clientWorkspaceSnapshotSchema>;
const record = z.record(z.string(), z.unknown());
/** Notification-only changed event for a completedTurn whose watch could not be delivered. */
export const TURN_NOTIFICATION_METHOD = "codexhost/turn/notification";

export const clientChannelCursorSchema = z.object({
  epoch: z.string().uuid(),
  sequence: z.number().int().nonnegative(),
});
export type ClientChannelCursor = z.infer<typeof clientChannelCursorSchema>;
export const clientChannelEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("projects-changed"), cursor: clientChannelCursorSchema }),
  z.object({
    type: z.literal("skills-changed"),
    cursor: clientChannelCursorSchema,
    cwd: z.string().optional(),
  }),
  z.object({
    type: z.literal("harness-inspection-changed"),
    cursor: clientChannelCursorSchema,
    harnessId: z.string().min(1),
    directoryChanged: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("harness-accounts-changed"),
    cursor: clientChannelCursorSchema,
    harnessId: harnessIdSchema.optional(),
  }),
  z.object({ type: z.literal("display-settings-changed"), cursor: clientChannelCursorSchema }),
  z.object({ type: z.literal("sections-changed"), cursor: clientChannelCursorSchema }),
  z.object({
    type: z.literal("groups-changed"),
    cursor: clientChannelCursorSchema,
    roomId: z.string().optional(),
  }),
  z.object({
    type: z.literal("schedules-changed"),
    cursor: clientChannelCursorSchema,
    scheduleId: z.string().optional(),
  }),
  z.object({
    type: z.literal("ui-cards-changed"),
    cursor: clientChannelCursorSchema,
    cardId: uiCardIdSchema.optional(),
    threadId: z.string().min(1).optional(),
    roomId: z.string().min(1).optional(),
  }),
  z.object({
    type: z.literal("artifacts-changed"),
    cursor: clientChannelCursorSchema,
    artifactId: artifactIdSchema.optional(),
    threadId: z.string().min(1).optional(),
    roomId: z.string().min(1).optional(),
  }),
  z.object({ type: z.literal("roles-changed"), cursor: clientChannelCursorSchema }),
  z.object({
    type: z.literal("group-turn-notification"),
    cursor: clientChannelCursorSchema,
    threadId: z.string().min(1),
    turnId: z.string().min(1),
    roomId: z.string().min(1).optional(),
    silent: z.boolean(),
    failed: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("preferences-changed"),
    cursor: clientChannelCursorSchema,
    revision: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal("extensions-changed"),
    cursor: clientChannelCursorSchema,
    revision: hostExtensionRevisionSchema,
  }),
  z.object({
    type: z.literal("item-delta"),
    cursor: clientChannelCursorSchema,
    threadId: z.string().min(1),
    turnId: z.string().min(1),
    itemId: z.string().min(1),
    kind: z.enum(["text", "reasoning", "command"]),
    offset: z.number().int().nonnegative(),
    delta: z.string(),
  }),
  z.object({
    type: z.literal("hello"),
    version: z.literal(1),
    cursor: clientChannelCursorSchema,
    reset: z.boolean(),
  }),
  z.object({
    type: z.literal("changed"),
    cursor: clientChannelCursorSchema,
    threadId: z.string().min(1),
    method: z.string().min(1),
    completedTurn: z.object({ id: z.string().min(1), status: z.string().min(1) }).optional(),
    groupNotificationPending: z.boolean().optional(),
    groupNotificationSuppressed: z.boolean().optional(),
    delegationNotificationSuppressed: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("related-threads-changed"),
    cursor: clientChannelCursorSchema,
    parentId: z.string().min(1),
    kind: relatedThreadKindSchema,
    childId: z.string().min(1).optional(),
  }),
  z.object({
    type: z.literal("watch-sets-changed"),
    cursor: clientChannelCursorSchema,
    threadId: z.string().min(1),
  }),
  z.object({
    type: z.literal("composer-suggestion"),
    cursor: clientChannelCursorSchema,
    ...composerSuggestionSchema.shape,
  }),
  z.object({
    type: z.literal("sidebar-browser-collab-changed"),
    cursor: clientChannelCursorSchema,
    tabs: z.array(sidebarBrowserCollabTabSummarySchema),
  }),
]);
export type ClientChannelEvent = z.infer<typeof clientChannelEventSchema>;
const clientQuestionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("text"),
    id: z.string(),
    prompt: z.string(),
    secret: z.boolean().optional(),
    optional: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("choice"),
    id: z.string(),
    prompt: z.string(),
    multiple: z.boolean(),
    allowOther: z.boolean(),
    optional: z.boolean().optional(),
    options: z.array(
      z.object({ value: z.string(), label: z.string(), description: z.string().optional() }),
    ),
  }),
]);
const clientInteractionValueSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("approval"),
    title: z.string(),
    description: z.string().optional(),
    subject: z.unknown().optional(),
    actions: z.array(z.object({ id: z.string(), label: z.string(), effect: z.string() })),
  }),
  z.object({
    type: z.literal("question"),
    title: z.string().optional(),
    questions: z.array(clientQuestionSchema),
  }),
]);
export const clientInteractionSchema = z.object({
  requestId: z.union([z.string(), z.number().int()]),
  threadId: z.string(),
  kind: z.enum(["approval", "question"]),
  interaction: clientInteractionValueSchema,
  request: record,
});
export type ClientInteraction = z.infer<typeof clientInteractionSchema>;

export const BROWSER_ALL_SITES_ACTION = "acceptAllSites";

/** Keep the selected scope intact across the Web and Desktop approval surfaces. */
export function elicitationApprovalResult(action: { id: string; effect: string }) {
  switch (action.effect) {
    case "deny":
      return { action: "decline" };
    case "allowOnce":
      return { action: "accept", content: {} };
    case "allowForSession":
      return { action: "accept", content: {}, _meta: { persist: "session" } };
    case "allowAlways":
      return {
        action: "accept",
        content: {},
        _meta: {
          persist: "always",
          ...(action.id === BROWSER_ALL_SITES_ACTION
            ? { browser_use_persistent_approval_scope: "all-sites" }
            : {}),
        },
      };
    default:
      throw new Error("Host approval action is unsupported by this client version");
  }
}

const clientQueuedSubmissionSchema = z
  .object({
    id: z.string().min(1),
    clientUserMessageId: z.string().min(1),
    input: z.array(record),
    presentationInput: z.array(record).nullable().optional(),
  })
  .passthrough();
/** Path of a shortened string inside an Item, e.g. `["aggregatedOutput"]` or `["changes", 0, "diff"]`. */
const clientItemPathSchema = z.array(z.union([z.string(), z.number().int().nonnegative()]));
/** Full unified-diff line counts and UTF-8 content bytes preserved before truncating a `fileChange` diff. */
export const clientTruncatedDiffStatsSchema = z.object({
  added: z.number().int().nonnegative(),
  removed: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative(),
});
export type ClientTruncatedDiffStats = z.infer<typeof clientTruncatedDiffStatsSchema>;

function utf8ByteLength(text: string, start = 0): number {
  let bytes = 0;
  for (let index = start; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function normalizedDiffChangeKind(value: unknown): "add" | "update" | "delete" {
  const type =
    typeof value === "string"
      ? value
      : value && typeof value === "object" && "type" in value
        ? (value as { type?: unknown }).type
        : undefined;
  if (type === "add" || type === "create") return "add";
  if (type === "delete") return "delete";
  return "update";
}

const DIFF_HUNK_HEADER = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/u;

/** Measure full unified-diff line counts and UTF-8 content bytes before truncating a `fileChange` diff. */
export function measureTruncatedDiffStats(
  unifiedDiff: string,
  rawKind?: unknown,
): ClientTruncatedDiffStats {
  const kind = normalizedDiffChangeKind(rawKind);
  let added = 0;
  let removed = 0;
  let oldBytes = 0;
  let newBytes = 0;
  let oldLineCount = 0;
  let newLineCount = 0;
  // Lines still to come in the current hunk, from its `@@` header. The `---`
  // and `+++` file headers only come before a hunk: inside one, `--- x` is the
  // removed line `-- x` and `+++i` the added line `++i`.
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of unifiedDiff.split("\n")) {
    const hunk = DIFF_HUNK_HEADER.exec(line);
    if (hunk) {
      oldLeft = Number(hunk[1] ?? 1);
      newLeft = Number(hunk[2] ?? 1);
      continue;
    }
    const inHunk = oldLeft > 0 || newLeft > 0;
    if (
      (!inHunk && (line.startsWith("---") || line.startsWith("+++"))) ||
      line.startsWith("@@") ||
      line.startsWith("diff ") ||
      line.startsWith("index ") ||
      line.startsWith("\\")
    )
      continue;
    if (line.startsWith("+")) {
      added += 1;
      newLeft -= 1;
      if (kind !== "delete") {
        if (newLineCount > 0) newBytes += 1;
        newBytes += utf8ByteLength(line, 1);
        newLineCount += 1;
      }
    } else if (line.startsWith("-")) {
      removed += 1;
      oldLeft -= 1;
      if (kind !== "add") {
        if (oldLineCount > 0) oldBytes += 1;
        oldBytes += utf8ByteLength(line, 1);
        oldLineCount += 1;
      }
    } else if (line.startsWith(" ")) {
      oldLeft -= 1;
      newLeft -= 1;
      const length = utf8ByteLength(line, 1);
      if (kind !== "add") {
        if (oldLineCount > 0) oldBytes += 1;
        oldBytes += length;
        oldLineCount += 1;
      }
      if (kind !== "delete") {
        if (newLineCount > 0) newBytes += 1;
        newBytes += length;
        newLineCount += 1;
      }
    }
  }
  const contentBytes =
    kind === "add" ? newBytes : kind === "delete" ? oldBytes : oldBytes + newBytes;
  return {
    added: kind === "delete" ? 0 : added,
    removed: kind === "add" ? 0 : removed,
    bytes: contentBytes > 0 ? contentBytes : utf8ByteLength(unifiedDiff),
  };
}

/** An Item's `codexhostTruncated` field, present only when the snapshot request
 * opted into `truncateToolOutput`. Shortened fields keep their first
 * characters; `thread/items/list` returns the full Item. Items stay passthrough,
 * so readers validate this field themselves. */
export const clientItemTruncationSchema = z.object({
  fields: z.array(
    z.object({
      path: clientItemPathSchema,
      originalLength: z.number().int().nonnegative(),
      diffStats: clientTruncatedDiffStatsSchema.optional(),
    }),
  ),
});
export type ClientItemTruncation = z.infer<typeof clientItemTruncationSchema>;
const clientTurnSchema = z
  .object({
    id: z.string().min(1),
    status: z.string().min(1),
    /** Native history has no terminal evidence; Desktop's status vocabulary cannot express this. */
    codexhostTurnOutcome: z.object({ status: z.literal("unknown"), reason: z.string() }).optional(),
    items: z.array(z.object({ id: z.string().min(1), type: z.string().min(1) }).passthrough()),
    /** Original file operations, independent of the cumulative Desktop fileChange card.
     * Insert before the named non-file Item; null appends at the end of the Turn.
     * Absence means the Host only supplies the Desktop summary representation.
     */
    codexhostFileOperations: z
      .array(
        z.object({
          beforeItemId: z.string().nullable(),
          item: z.object({ id: z.string().min(1), type: z.string().min(1) }).passthrough(),
        }),
      )
      .optional(),
    error: z.object({ message: z.string().optional() }).passthrough().nullable().optional(),
    /** Completed Turns only, when the request carried `knownTurns`. Opaque; valid
     * only within the Host epoch that issued it. */
    fingerprint: z.string().min(1).optional(),
    /** Placeholder for a requested known Turn whose served form is identical:
     * `items` is empty and the client keeps the copy it holds. */
    unchanged: z.literal(true).optional(),
  })
  .passthrough();
const clientKnownTurnSchema = z.object({
  id: z.string().min(1).max(512),
  fingerprint: z.string().min(1).max(128),
});
/** `POST /v1/snapshot` body. Options are optional; without them the reply
 * is the unchanged v1 snapshot. */
export const clientSnapshotRequestSchema = z.object({
  threadId: z.string().min(1),
  /** Completed Turns held from earlier snapshots. Presence (even empty) also asks
   * the Host to fingerprint completed Turns in this reply. */
  knownTurns: z.array(clientKnownTurnSchema).max(64).optional(),
  /** Shorten long tool output in settled Items of completed Turns. */
  truncateToolOutput: z.boolean().optional(),
  /** Client history view is synchronizing its Turn boundaries from this snapshot,
   * unlocking Host-side unread steer protection for returned settled Turns. Background
   * observer snapshots (notifications, interaction/group sync) omit this flag. */
  acknowledgeHistory: z.boolean().optional(),
  /** Local Web gateway to Host only: the Thread is a just-created official Codex Thread whose
   * first-turn history may not be readable yet. `new` = nothing sent yet, `turnSeen` = a Turn
   * is known to exist. Only shapes this foreground read; never forwarded to the native RPC
   * and stripped by the public gateway. */
  nativeFirstHistory: z.enum(["new", "turnSeen"]).optional(),
  /** 大型原生会话通过逐项分页读取，图片保留官方引用。 */
  nativeDeferImages: z.boolean().optional(),
});
export type ClientSnapshotRequest = z.infer<typeof clientSnapshotRequestSchema>;
export type ClientSnapshotOptions = Omit<ClientSnapshotRequest, "threadId">;
/** Native source of an imported Thread that continues as an independent branch. */
export const clientThreadImportSourceSchema = z.object({
  harnessId: z.string().min(1),
  nativeSessionId: z.string().min(1),
});
export type ClientThreadImportSource = z.infer<typeof clientThreadImportSourceSchema>;
/** Last confirmed progress of a running native Codex Turn; volatile, never persisted. */
export const nativeThreadProgressStageSchema = z.enum([
  "replyStarted",
  "replyReceived",
  "toolStarted",
  "toolCompleted",
  "commandCompleted",
  "awaitingInput",
  "sleeping",
]);
export type NativeThreadProgressStage = z.infer<typeof nativeThreadProgressStageSchema>;
export const nativeThreadProgressSchema = z.object({
  turnId: z.string().min(1).optional(),
  stage: nativeThreadProgressStageSchema.optional(),
  /** Unix epoch milliseconds of the native event that established the stage. */
  atMs: z.number().nonnegative().optional(),
  sleep: z
    .object({
      itemId: z.string().min(1).optional(),
      startedAtMs: z.number().nonnegative(),
      durationMs: z.number().nonnegative().optional(),
      /** Present only when both start time and duration were reported by the native event. */
      expectedWakeAtMs: z.number().nonnegative().optional(),
    })
    .optional(),
});
export type NativeThreadProgress = z.infer<typeof nativeThreadProgressSchema>;
export const clientThreadSnapshotSchema = z.object({
  cursor: clientChannelCursorSchema,
  /** Current interruptible Host Turn, including command Turns omitted from client history. */
  activeTurnId: z.string().min(1).nullable().optional(),
  /** Most recent explicit command in this Host process; not native conversation history. */
  command: z
    .object({
      name: z.string().min(1),
      turn: clientTurnSchema,
      /** Correlates a typed command with its optimistic input, absent for menu actions. */
      clientUserMessageId: z.string().min(1).optional(),
      /** First ordinary Turn started after this command; its retained result is not a new event. */
      subsequentTurnId: z.string().min(1).optional(),
    })
    .optional(),
  thread: z
    .object({
      id: z.string().min(1),
      cwd: z.string(),
      /** External rows use codexhost; native Codex rows retain their official provider. */
      modelProvider: z.string().min(1),
      createdAt: z.number(),
      updatedAt: z.number(),
      /** Last conversation activity in Unix seconds, distinct from metadata writes. */
      recencyAt: z.number().nullable().optional(),
      status: z.object({ type: z.string() }).passthrough(),
      name: z.string().nullable().optional(),
      preview: z.string().optional(),
      roleSnapshot: threadRoleSnapshotSchema.optional(),
      codexhostImportSource: clientThreadImportSourceSchema.optional(),
      turns: z.array(clientTurnSchema).length(0),
    })
    .passthrough(),
  turnsPage: z.object({
    data: z.array(clientTurnSchema).max(5),
    nextCursor: z.string().nullable(),
  }),
  configuration: z.object({
    codexCollaborationMode: z.enum(["plan", "default"]).optional(),
    /** Native Codex model names are not external Harness transport refs. */
    native: z
      .object({
        model: z.string().min(1).max(1024).optional(),
        reasoningEffort: z.string().min(1).max(128).optional(),
      })
      .optional(),
    effectiveModel: harnessModelRefSchema.optional(),
    effectiveThinkingOptionId: harnessThinkingOptionIdSchema.optional(),
    effectivePermissionModeId: harnessPermissionModeIdSchema.optional(),
  }),
  queue: z
    .object({
      items: z.array(clientQueuedSubmissionSchema),
      pausedReason: z.enum(["interrupted", "outcome-unknown", "failed"]).nullable(),
    })
    .optional(),
  interactions: z.array(clientInteractionSchema),
  handoff: threadHandoffMetadataSchema.optional(),
  threadProgress: nativeThreadProgressSchema.optional(),
  /** Latest applicable turn/plan/updated. An explicit empty plan clears the checklist. */
  turnPlan: z
    .object({
      turnId: z.string().min(1),
      plan: z.array(
        z.object({
          step: z.string(),
          status: z.enum(["pending", "inProgress", "completed"]),
        }),
      ),
    })
    .optional(),
});
export type ClientThreadSnapshot = z.infer<typeof clientThreadSnapshotSchema>;
export type ClientFileOperation = NonNullable<
  ClientThreadSnapshot["turnsPage"]["data"][number]["codexhostFileOperations"]
>[number];
export const clientChannelDescriptorSchema = z.object({
  version: z.literal(CLIENT_CHANNEL_VERSION),
  owner: z.literal("service").optional(),
  /** Canonical home of the native relay, recorded only in the private local descriptor. */
  nativeCodexHome: z.string().min(1).optional(),
  pid: z.number().int().positive(),
  port: z.number().int().min(1).max(65535),
  token: z.string().regex(/^[0-9a-f]{64}$/u),
  startedAt: z.number(),
  epoch: z.string().uuid(),
  capabilities: z
    .object({
      nativeThreadFollow: z.literal(1).optional(),
      peerDelegation: z.literal(1).optional(),
      threadReferenceContext: z.literal(1).optional(),
    })
    .optional(),
});
export type ClientChannelDescriptor = z.infer<typeof clientChannelDescriptorSchema>;
export const clientChannelResponseSchema = z.object({
  epoch: z.string().uuid(),
  threadId: z.string().min(1),
  requestId: z.union([z.string(), z.number().int()]),
  result: record,
});
export type ClientChannelResponse = z.infer<typeof clientChannelResponseSchema>;
