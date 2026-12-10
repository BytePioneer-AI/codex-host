export const WEB_ACTIVE_TURN_PROJECTION = "codexhostActiveTurnId";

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

/** Ensures Web is running and optionally opens it through the local Launcher. */
export const WEB_OPEN_METHOD = "codexhost/web/open";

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

export const THREAD_HANDOFF_METHOD = "codexhost/thread/handoff";
export const WEB_HANDOFF_PROJECTION = "codexhostHandoff";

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
