export const WEB_DELETE_SESSION_SIDE_CHATS_METHOD = "codexhost/deleteSessionSideChats";
export const WEB_ACTIVE_TURN_PROJECTION = "codexhostActiveTurnId";
/** Reaches session/control even after an unavailable first page has ended session/follow. */
export const WEB_INITIAL_HISTORY_PROJECTION = "codexhostInitialHistory";

/** Submission intent alone is not evidence that a native Turn was accepted. */
export function isAcceptedInitialHistory(code: string | undefined, history: unknown): boolean {
  return code === "host/initial-history-unavailable" && history === "accepted";
}

export const WEB_THREAD_PROGRESS_PROJECTION = "codexhostThreadProgress";
export const WEB_REALTIME_TRANSCRIPT_PROJECTION = "codexhostRealtimeTranscript";

export interface WebRealtimeTranscriptProjection {
  messages: Array<{ id: string; role: "user" | "assistant"; text: string; afterSeq: number }>;
}

/** Chat-only whole-value projections owned by the addressed session/follow stream. */
export const WEB_FOLLOW_PROJECTION_KEYS: ReadonlySet<string> = new Set([
  WEB_ACTIVE_TURN_PROJECTION,
  WEB_THREAD_PROGRESS_PROJECTION,
  WEB_REALTIME_TRANSCRIPT_PROJECTION,
  "codexhostResumableTurnId",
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

/** Ensures Web is running and optionally opens it through the local Launcher. */
export const WEB_OPEN_METHOD = "codexhost/web/open";

/** Strictly allowlisted Connect Devices RPCs forwarded by the local Host to loopback Web. */
export const WEB_CONNECT_DEVICES_METHOD = "codexhost/web/connect-devices/request";

export const WEB_CONNECT_DEVICES_ALLOWED_METHODS = [
  "codexhost/accessTokenGet",
  "codexhost/accessRoutesGet",
  "codexhost/accessTokenRegenerate",
  "codexhost/projectSharingSet",
  "codexhost/projectLink",
  "codexhost/projectLinkRevoke",
  "codexhost/lanSet",
  "codexhost/autostartSet",
  "codexhost/tailscaleServeSet",
  "codexhost/relaySet",
  "codexhost/relayProbeV2Nodes",
  "codexhost/relayUpdateSelfHosted",
  "codexhost/remote-peers/list",
  "codexhost/remote-peers/getEditable",
  "codexhost/remote-peers/setLocalName",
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

export const THREAD_HANDOFF_METHOD = "codexhost/thread/handoff";
export const WEB_HANDOFF_PROJECTION = "codexhostHandoff";

/** Notification that the Host refreshed an external Harness Account cache; re-read it without `refresh`. */
export const HARNESS_ACCOUNTS_CHANGED_METHOD = "codexhost/harness/accounts/changed";
export const RELATED_THREADS_LIST_METHOD = "codexhost/relatedThreads/list" as const;
export const RELATED_THREADS_READ_METHOD = "codexhost/relatedThreads/read" as const;
export const RELATED_THREADS_TURN_DIFFS_METHOD = "codexhost/relatedThreads/turnDiffs" as const;
export const RELATED_THREADS_FOLLOW_METHOD = "codexhost/relatedThreads/follow" as const;
export const RELATED_THREADS_HOST_READ_METHOD = "codexhost/relatedThreads/hostRead" as const;
export const RELATED_THREADS_SIDE_CHAT_CREATE_METHOD =
  "codexhost/relatedThreads/sideChat/create" as const;
export const RELATED_THREADS_SIDE_CHAT_SEND_METHOD =
  "codexhost/relatedThreads/sideChat/send" as const;
export const RELATED_THREADS_SIDE_CHAT_DELETE_METHOD =
  "codexhost/relatedThreads/sideChat/delete" as const;
export const RELATED_THREADS_SIDE_CHAT_INTERRUPT_METHOD =
  "codexhost/relatedThreads/sideChat/interrupt" as const;
export const RELATED_THREADS_CHANGED_EVENT = "codexhost/related-threads-changed" as const;
export const COMPOSER_SUGGESTION_EVENT = "codexhost/composer-suggestion" as const;
export const WATCH_SETS_LIST_METHOD = "codexhost/watchSets/list" as const;
export const WATCH_SETS_HOST_LIST_METHOD = "codexhost/watchSets/hostList" as const;
export const WATCH_SETS_CHANGED_EVENT = "codexhost/watch-sets-changed" as const;
export const WEB_RELAY_STATE_CHANGED_EVENT = "codexhost/relay/stateChanged" as const;
export const RELATED_THREAD_HIDDEN_ERROR_CODE = "session/related-thread-hidden" as const;
export const RELATED_THREAD_IMAGE_PATH = "/api/codexhost/related-threads/image" as const;
export const NATIVE_CODEX_GOAL_MAX_OBJECTIVE_CHARS = 4_000;

export const THREAD_SECTION_CAPABILITY = "threadSectionsV1";
export const GROUP_ROOMS_CAPABILITY = "groupRoomsV1";
export const SCHEDULES_CAPABILITY = "schedulesV1";
export const AGENT_ROLES_CAPABILITY = "agentRolesV1";
export const LIVE_DELTA_CAPABILITY = "liveDeltaV1";

export const DROPPED_FOLDER_RESOLVE_METHOD = "codexhost/droppedFolders/resolve";
export const CODEX_INSTALLATION_METHOD = "codexhost/codex/installation";
export const CODEX_RESET_CREDITS_CONSUME_METHOD = "codexhost/codex/reset-credits/consume";
export const CODEX_RESET_CREDITS_ERROR_CODES = {
  AUTH_EXPIRED: -32041,
  FORBIDDEN: -32042,
  RATE_LIMITED: -32043,
  TIMEOUT: -32044,
  NETWORK: -32045,
  CONCURRENT: -32046,
  CREDENTIALS_UNAVAILABLE: -32047,
  ACCOUNT_MISMATCH: -32048,
} as const;
export const HARNESS_INSTALLATION_METHOD = "codexhost/harness/installation";
export const GITHUB_STAR_ADD_METHOD = "codexhost/githubStar/star";
export const GITHUB_STAR_PROMPT_GET_METHOD = "codexhost/githubStar/prompt/get";
export const GITHUB_STAR_PROMPT_ACTION_METHOD = "codexhost/githubStar/prompt/action";
export const RELEASE_ANNOUNCEMENT_GET_METHOD = "codexhost/announcement/get";
export const RELEASE_ANNOUNCEMENT_ACKNOWLEDGE_METHOD = "codexhost/announcement/acknowledge";
export const ANNUAL_REPORT_PROMPT_GET_METHOD = "codexhost/usage/annual-report/prompt/get";
export const ANNUAL_REPORT_PROMPT_ACKNOWLEDGE_METHOD =
  "codexhost/usage/annual-report/prompt/acknowledge";
export const VOICE_CONFIG_GET_METHOD = "codexhost/voice/config/get";
export const VOICE_CONFIG_SET_METHOD = "codexhost/voice/config/set";
export const VOICE_PREPARE_METHOD = "codexhost/voice/prepare";
export const VOICE_INPUT_BUTTON_SET_METHOD = "codexhost/voice/input-button/set";
export const VOICE_LOCAL_MODEL_STATUS_METHOD = "codexhost/voice/local-model/status";
export const VOICE_LOCAL_MODEL_DOWNLOAD_METHOD = "codexhost/voice/local-model/download";
export const VOICE_LOCAL_MODEL_CANCEL_METHOD = "codexhost/voice/local-model/cancel";
export const VOICE_LOCAL_MODEL_REMOVE_METHOD = "codexhost/voice/local-model/remove";

export const PROJECTLESS_WORKSPACE_GET_METHOD = "codexhost/projectless-workspace/get";
export const PROJECTLESS_WORKSPACE_SET_METHOD = "codexhost/projectless-workspace/set";

export const EXTENSION_AUTO_STAR_GET_METHOD = "codexhost/githubStar/extensions/get";
export const EXTENSION_AUTO_STAR_SET_METHOD = "codexhost/githubStar/extensions/set";
export const EXTENSION_STAR_BACKFILL_GET_METHOD = "codexhost/githubStar/extensions/backfill/get";
export const EXTENSION_STAR_BACKFILL_SET_METHOD = "codexhost/githubStar/extensions/backfill/set";

export const HOST_EXTENSION_UPLOAD_PATH = "/api/extensions/upload";
export const HOST_EXTENSIONS_RPC = {
  list: "codexhost/extensions/list",
  snapshot: "codexhost/extensions/snapshot",
  catalog: "codexhost/extensions/catalog",
  catalogIcon: "codexhost/extensions/catalogIcon",
  catalogScreenshot: "codexhost/extensions/catalogScreenshot",
  like: "codexhost/extensions/like",
  install: "codexhost/extensions/install",
  update: "codexhost/extensions/update",
  enable: "codexhost/extensions/enable",
  disable: "codexhost/extensions/disable",
  uninstall: "codexhost/extensions/uninstall",
  recover: "codexhost/extensions/recover",
  asset: "codexhost/extensions/asset",
  settingsGet: "codexhost/extensions/settings/get",
  settingsSet: "codexhost/extensions/settings/set",
  backendInvoke: "codexhost/extensions/backend/invoke",
  threadTree: "codexhost/extensions/threadTree",
} as const;

const extensionSemverPattern =
  /^v?(0|[1-9]\d*)(?:\.(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?)?(?:-([\da-z-]+(?:\.[\da-z-]+)*))?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?$/iu;
const compareOrdered = <T extends string | bigint>(a: T, b: T) => (a < b ? -1 : a > b ? 1 : 0);

/** Compare numeric versions and SemVer prereleases; returns null when either version is non-semver. */
export function tryCompareExtensionVersions(a: string, b: string): number | null {
  const left = extensionSemverPattern.exec(a.trim());
  const right = extensionSemverPattern.exec(b.trim());
  if (!left || !right) return null;
  for (const index of [1, 2, 3]) {
    const result = compareOrdered(BigInt(left[index] ?? "0"), BigInt(right[index] ?? "0"));
    if (result) return result;
  }
  const preA = left[4]?.split(".");
  const preB = right[4]?.split(".");
  if (!preA || !preB) return compareOrdered(BigInt(!preA), BigInt(!preB));
  for (const [index, x] of preA.entries()) {
    const y = preB[index];
    if (y === undefined) return 1;
    const numX = /^\d+$/u.test(x);
    const numY = /^\d+$/u.test(y);
    const result =
      numX && numY
        ? compareOrdered(BigInt(x), BigInt(y))
        : numX !== numY
          ? numX
            ? -1
            : 1
          : compareOrdered(x, y);
    if (result) return result;
  }
  return compareOrdered(BigInt(preA.length), BigInt(preB.length));
}

/** Compare numeric versions and SemVer prereleases; unknown formats don't signal an update. */
export function compareExtensionVersions(a: string, b: string): number {
  return tryCompareExtensionVersions(a, b) ?? 0;
}

export interface WebToolOutputReference {
  sessionId: string;
  epoch: string;
  turn: number;
  seq: number;
  callId: string;
  part: number;
  version: string;
}

export interface WebToolOutputPreview {
  reference: WebToolOutputReference;
  length: number;
  bytes: number;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseWebToolOutputReference(value: unknown): WebToolOutputReference | null {
  if (typeof value !== "object" || value === null) return null;
  const candidate = value as Record<string, unknown>;
  if (
    !isNonEmptyString(candidate.sessionId) ||
    !isNonEmptyString(candidate.epoch) ||
    !isNonNegativeInt(candidate.turn) ||
    !isNonNegativeInt(candidate.seq) ||
    !isNonEmptyString(candidate.callId) ||
    !isNonNegativeInt(candidate.part) ||
    !isNonEmptyString(candidate.version)
  ) {
    return null;
  }
  return {
    sessionId: candidate.sessionId,
    epoch: candidate.epoch,
    turn: candidate.turn,
    seq: candidate.seq,
    callId: candidate.callId,
    part: candidate.part,
    version: candidate.version,
  };
}

/** Presentation metadata lives outside model content and keeps existing tool metadata intact. */
export function webToolOutputPreviews(meta: unknown): WebToolOutputPreview[] {
  if (typeof meta !== "object" || meta === null || !("codexhostOutput" in meta)) return [];
  const raw = (meta as { codexhostOutput?: unknown }).codexhostOutput;
  if (!Array.isArray(raw)) return [];
  const parsed: WebToolOutputPreview[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) return [];
    const candidate = item as Record<string, unknown>;
    const reference = parseWebToolOutputReference(candidate.reference);
    if (!reference || !isNonNegativeInt(candidate.length) || !isNonNegativeInt(candidate.bytes)) {
      return [];
    }
    parsed.push({
      reference,
      length: candidate.length,
      bytes: candidate.bytes,
    });
  }
  return parsed;
}
