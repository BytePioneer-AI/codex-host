/**
 * Local loopback bridge handler executing cross-host group member operations against
 * paired remote Peers via their existing `/api/ch/v1/*` and `/api/peer/v1/*` endpoints.
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { basename } from "node:path";
import * as c from "@codexhost/shared-contracts";
import type { PeerChHostClient } from "./peer-ch-host-client.ts";
import { peerRejectedProjectlessStart, type PeerHostClient } from "./peer-host-client.ts";
import type { PeerHostManager } from "./peer-host-manager.ts";
import { translateThreadLinksForPeer } from "./peer-thread-links.ts";
import type { RemotePeerAttachments } from "./remote-peer-attachments.ts";
import { RpcError } from "./transport.ts";
import { inspectImageHeader } from "./web-images.ts";

export interface PeerGroupMemberBridgeDeps {
  readonly peerManager: Pick<PeerHostManager, "client"> &
    Partial<Pick<PeerHostManager, "peerHost" | "nodeIdForHostId" | "peerTokens">>;
  readonly peerAttachments?: Pick<RemotePeerAttachments, "upload" | "prompt"> | undefined;
  readonly signal?: AbortSignal | undefined;
}

function throwIfBridgeAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new BridgeError("RUNTIME_UNREACHABLE", "Remote peer group request was cancelled", {
      notStarted: true,
    });
  }
}

class BridgeError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details?: Record<string, c.JsonValue>,
  ) {
    super(message);
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUnsupportedRpcError(error: unknown): boolean {
  if (error instanceof RpcError) {
    if (
      error.code === "rpc/method-not-found" ||
      error.code === "gateway/not-found" ||
      error.code === "host/method-unavailable"
    ) {
      return true;
    }
    const hostCode = "hostCode" in error.details ? error.details.hostCode : undefined;
    if (hostCode === -32601 || hostCode === "gateway/not-found") return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /unknown group room method|method is not available|method not found|no handler for|unsupported client channel method/iu.test(
    message,
  );
}

function isThreadNotFoundError(error: unknown): boolean {
  if (error instanceof RpcError) {
    const hostCode = "hostCode" in error.details ? error.details.hostCode : undefined;
    if (hostCode === -32078 || hostCode === -32004) return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /thread.*not found|not owned by this|unknown thread|thread.*unavailable|no such thread/iu.test(
    message,
  );
}

function isBusyRpcError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /thread.*busy|already running|active turn|turn in progress/iu.test(message);
}

function extractTurnErrorMessage(error: unknown): string | undefined {
  if (typeof error === "string") return error.trim() || undefined;
  if (!isPlainRecord(error)) return undefined;
  const message = typeof error.message === "string" ? error.message.trim() : "";
  const additional =
    typeof error.additionalDetails === "string" ? error.additionalDetails.trim() : "";
  if (message && additional) {
    return message.includes(additional) ? message : `${message}: ${additional}`;
  }
  if (message) return message;
  if (additional) return additional;
  if (typeof error.code === "string" && error.code.trim()) return error.code;
  return undefined;
}

// Send only fingerprints over the loopback bridge on subsequent polls.
const steerDigest = (text: string) => createHash("sha256").update(text).digest("hex");

function validateGeneratedGroupImage(data: string): void {
  const bytes = Buffer.from(data, "base64");
  if (bytes.length > c.GROUP_ATTACHMENT_RPC_MAX_BYTES || bytes.toString("base64") !== data) {
    throw new Error("Invalid group image payload");
  }
  inspectImageHeader(bytes);
}

function extractGroupTurnFinalFromItems(
  items: readonly unknown[],
  nativeCodex: boolean,
  groupSteerDigests?: readonly string[],
):
  | {
      text?: string;
      commentaryFallback?: string;
      trailingNoReply?: true;
      generatedImages?: string[];
    }
  | undefined {
  if (c.hasPrivateGroupInput(items, groupSteerDigests, false, steerDigest)) return {};

  const imageReply = nativeCodex
    ? c.groupGeneratedImageReply(items, validateGeneratedGroupImage)
    : undefined;
  let lastFinal: string | undefined;
  let lastUnphased: string | undefined;
  let lastPrimaryNoReply: string | undefined;
  let lastCommentary: string | undefined;
  let trailingNoReply = false;

  for (const item of imageReply?.replyItems ?? items) {
    if (!isPlainRecord(item) || item.type !== "agentMessage" || typeof item.text !== "string") {
      continue;
    }
    const text = item.text;
    if (!text.trim()) continue;
    const phase = typeof item.phase === "string" ? item.phase : undefined;
    if (phase === "commentary") {
      lastCommentary = text;
      continue;
    }
    if (c.isGroupNoReply(text)) {
      trailingNoReply = true;
      lastPrimaryNoReply = text;
      continue;
    }
    trailingNoReply = false;
    if (phase === "final_answer" || phase === "final") {
      lastFinal = text;
    } else {
      lastUnphased = text;
    }
  }

  const primary = lastFinal ?? lastUnphased ?? lastPrimaryNoReply;
  const silentCommentary =
    primary === undefined && lastCommentary && c.hasGroupNoReplyDirective(lastCommentary);
  const generatedImages =
    !trailingNoReply && !silentCommentary ? (imageReply?.generatedImages ?? []) : [];
  if (primary === undefined && lastCommentary === undefined && !generatedImages.length) {
    return undefined;
  }
  return {
    ...(primary !== undefined ? { text: primary } : {}),
    ...(primary === undefined && lastCommentary !== undefined
      ? { commentaryFallback: lastCommentary }
      : {}),
    ...(trailingNoReply ? { trailingNoReply: true } : {}),
    ...(generatedImages.length ? { generatedImages } : {}),
  };
}

function findMatchingTurn(
  turns: readonly unknown[],
  turnId?: string,
  clientUserMessageId?: string,
): Record<string, unknown> | undefined {
  if (turnId !== undefined) {
    for (const candidate of turns) {
      if (isPlainRecord(candidate) && candidate.id === turnId) return candidate;
    }
  }
  if (clientUserMessageId !== undefined) {
    for (const candidate of turns) {
      if (!isPlainRecord(candidate) || !Array.isArray(candidate.items)) continue;
      for (const item of candidate.items) {
        if (
          isPlainRecord(item) &&
          item.type === "userMessage" &&
          item.clientId === clientUserMessageId
        ) {
          return candidate;
        }
      }
    }
  }
  return undefined;
}

const MAX_TURN_HISTORY_PAGES = 10;
const TURN_HISTORY_PAGE_LIMIT = 20;

async function findTurnInPaginatedHistory(
  peerHost: PeerChHostClient,
  threadId: string,
  turnId?: string,
  clientUserMessageId?: string,
): Promise<{ matched: Record<string, unknown> | undefined; supported: boolean }> {
  let cursor: string | null = null;
  const seenCursors = new Set<string>();
  for (let pageIndex = 0; pageIndex < MAX_TURN_HISTORY_PAGES; pageIndex++) {
    let raw: unknown;
    try {
      raw = await peerHost.request("thread/turns/list", {
        threadId,
        limit: TURN_HISTORY_PAGE_LIMIT,
        sortDirection: "desc",
        itemsView: "full",
        ...(cursor !== null ? { cursor } : {}),
      });
    } catch (error) {
      if (pageIndex === 0 && isUnsupportedRpcError(error)) {
        return { matched: undefined, supported: false };
      }
      throw error;
    }
    if (!isPlainRecord(raw) || !Array.isArray(raw.data)) {
      throw new BridgeError(
        "DELEGATION_FAILED",
        "Remote peer returned an invalid Turn history page",
      );
    }
    const matched = findMatchingTurn(raw.data, turnId, clientUserMessageId);
    if (matched) return { matched, supported: true };
    const nextCursor =
      typeof raw.nextCursor === "string" && raw.nextCursor.trim().length > 0
        ? raw.nextCursor
        : null;
    if (nextCursor === null || seenCursors.has(nextCursor)) {
      return { matched: undefined, supported: true };
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }
  return { matched: undefined, supported: true };
}

function requireReadyPeer(
  deps: PeerGroupMemberBridgeDeps,
  hostId: c.RemotePeerHostId,
): { client: PeerHostClient; peerHost: PeerChHostClient } {
  const client = deps.peerManager.client(hostId);
  if (!client) {
    throw new BridgeError("RUNTIME_UNREACHABLE", `Remote peer '${hostId}' is not configured.`, {
      notStarted: true,
      peerOffline: true,
    });
  }
  if (!client.record.enabled) {
    throw new BridgeError(
      "RUNTIME_UNREACHABLE",
      `Remote peer "${client.record.name}" is disabled.`,
      { notStarted: true, peerOffline: true },
    );
  }
  if (!client.isHttpReady) {
    throw new BridgeError(
      "RUNTIME_UNREACHABLE",
      `Remote peer "${client.record.name}" is ${client.state || "offline"}.`,
      { notStarted: true, peerOffline: true },
    );
  }
  const peerHost = deps.peerManager.peerHost?.(hostId);
  if (!peerHost) {
    throw new BridgeError(
      "RUNTIME_UNREACHABLE",
      `Remote peer "${client.record.name}" host channel is unavailable.`,
      { notStarted: true, peerOffline: true },
    );
  }
  return { client, peerHost };
}

const MAX_BRIDGE_ERROR_MESSAGE_LENGTH = 4096;

function sanitizeBridgeMessage(raw: unknown, fallback: string): string {
  const text = typeof raw === "string" ? raw : raw instanceof Error ? raw.message : "";
  const scrubbed = text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/giu, "Bearer [redacted]")
    .replace(/([#?&]token=)[^&\s"']+/giu, "$1[redacted]")
    .trim();
  const effective = scrubbed.length > 0 ? scrubbed : fallback;
  if (effective.length <= MAX_BRIDGE_ERROR_MESSAGE_LENGTH) return effective;
  return `${effective.slice(0, MAX_BRIDGE_ERROR_MESSAGE_LENGTH - 1).trimEnd()}…`;
}

function rpcHttpStatus(error: RpcError): number | undefined {
  const details = isPlainRecord(error.details) ? error.details : undefined;
  const candidate = details?.status ?? details?.httpStatus;
  return typeof candidate === "number" && Number.isFinite(candidate) ? candidate : undefined;
}

function isTransientRemoteTransportError(error: unknown): boolean {
  if (!(error instanceof RpcError)) return false;
  if (
    error.code === "remote/offline" ||
    error.code === "remote/timeout" ||
    error.code === "remote/read-failed"
  ) {
    return true;
  }
  if (error.code === "remote/request-failed") {
    const details = isPlainRecord(error.details) ? error.details : undefined;
    if (details?.hostCode !== undefined) return false;
    const status = rpcHttpStatus(error);
    return status === undefined || status >= 500;
  }
  return false;
}

function preserveUnknownTurnOutcome(error: unknown): never {
  if (error instanceof RpcError && "hostCode" in error.details) {
    const { hostCode } = error.details;
    if (hostCode === c.PEER_GROUP_ROLE_CONFLICT || hostCode === c.PEER_GROUP_ROLE_CHECK_FAILED) {
      throw new BridgeError(
        hostCode === c.PEER_GROUP_ROLE_CONFLICT ? "CONFLICT" : "DELEGATION_FAILED",
        error.message,
        { notStarted: true },
      );
    }
  }
  if (isTransientRemoteTransportError(error)) {
    throw new BridgeError(
      "RUNTIME_UNREACHABLE",
      "Remote peer disconnected before confirming the Turn.",
    );
  }
  throw error;
}

function mapBridgeError(error: unknown): c.PeerGroupMemberBridgeResponse {
  if (error instanceof BridgeError) {
    return {
      ok: false,
      error: {
        code: error.code,
        message: sanitizeBridgeMessage(error.message, "Remote peer operation failed"),
        ...(error.details !== undefined ? { details: error.details } : {}),
      },
    };
  }
  if (error instanceof RpcError) {
    if (error.code === "remote/offline") {
      return {
        ok: false,
        error: {
          code: "RUNTIME_UNREACHABLE",
          message: sanitizeBridgeMessage(error.message, "Remote peer is offline"),
          details: { notStarted: true, peerOffline: true },
        },
      };
    }
    if (error.code === "remote/auth-error") {
      return {
        ok: false,
        error: {
          code: "UNAUTHORIZED",
          message: sanitizeBridgeMessage(error.message, "Remote peer rejected credentials"),
          details: { notStarted: true, peerOffline: true },
        },
      };
    }
    if (error.code === "remote/timeout") {
      return {
        ok: false,
        error: {
          code: "RUNTIME_UNREACHABLE",
          message: sanitizeBridgeMessage(error.message, "Remote peer request timed out"),
          details: { timedOut: true },
        },
      };
    }
    if (isTransientRemoteTransportError(error)) {
      return {
        ok: false,
        error: {
          code: "RUNTIME_UNREACHABLE",
          message: sanitizeBridgeMessage(error.message, "Remote peer connection interrupted"),
        },
      };
    }
    if (isThreadNotFoundError(error)) {
      return {
        ok: false,
        error: {
          code: "THREAD_NOT_FOUND",
          message: sanitizeBridgeMessage(error.message, "Thread not found on remote Peer"),
          details: { notStarted: true },
        },
      };
    }
    if (isBusyRpcError(error)) {
      return {
        ok: false,
        error: {
          code: "THREAD_BUSY",
          message: sanitizeBridgeMessage(error.message, "Thread is busy on remote Peer"),
          details: { notStarted: true },
        },
      };
    }
    return {
      ok: false,
      error: {
        code: "DELEGATION_FAILED",
        message: sanitizeBridgeMessage(error.message, "Remote peer operation failed"),
      },
    };
  }
  return {
    ok: false,
    error: {
      code: "DELEGATION_FAILED",
      message: sanitizeBridgeMessage(error, "Remote peer operation failed"),
    },
  };
}

function parseOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

async function resolveRemoteRole(
  peerHost: PeerChHostClient,
  roleSlug: string,
): Promise<c.AgentRole | null> {
  try {
    const raw = await peerHost.request(c.ROLES_GET_METHOD, { slug: roleSlug });
    if (isPlainRecord(raw)) {
      if (raw.role === null || raw.role === undefined) return null;
      return c.agentRoleSchema.parse(raw.role);
    }
  } catch (error) {
    if (!isUnsupportedRpcError(error)) throw error;
  }
  try {
    const listed = c.rolesListResultSchema.parse(await peerHost.request(c.ROLES_LIST_METHOD, {}));
    return listed.roles.find((role) => role.slug === roleSlug) ?? null;
  } catch (error) {
    if (isUnsupportedRpcError(error)) return null;
    throw error;
  }
}

async function legacyCreateRemoteThread(
  client: PeerHostClient,
  peerHost: PeerChHostClient,
  input: c.JsonObject,
  signal?: AbortSignal,
): Promise<c.JsonValue> {
  if (input.worktree === true) {
    throw new BridgeError(
      "UNSUPPORTED",
      `Remote peer "${client.record.name}" does not support isolated git worktrees for cross-host group members; update the remote host or disable isolated worktree.`,
      { notStarted: true },
    );
  }
  const roleSlug = parseOptionalString(input.roleSlug);
  const requestedHarnessRaw = parseOptionalString(input.harnessId);
  const role = roleSlug !== undefined ? await resolveRemoteRole(peerHost, roleSlug) : null;
  if (roleSlug !== undefined && role === null) {
    throw new BridgeError("ROLE_NOT_FOUND", `Role not found on remote peer: ${roleSlug}`, {
      notStarted: true,
    });
  }
  if (role && requestedHarnessRaw !== undefined && role.harnessId !== requestedHarnessRaw) {
    throw new BridgeError(
      "INVALID_ARGUMENT",
      `Role '${role.slug}' uses Harness '${role.harnessId}', which does not match requested Harness '${requestedHarnessRaw}'.`,
      { notStarted: true },
    );
  }
  const harnessIdRaw = role?.harnessId ?? requestedHarnessRaw;
  if (!harnessIdRaw) {
    throw new BridgeError("INVALID_ARGUMENT", "harnessId or roleSlug is required");
  }
  const harnessId = c.harnessIdSchema.parse(harnessIdRaw);
  const title = parseOptionalString(input.title);
  const explicitCwd = parseOptionalString(input.cwd);
  const modelRaw = parseOptionalString(input.model) ?? role?.model;
  const thinkingOptionId = parseOptionalString(input.thinkingOptionId) ?? role?.thinkingOptionId;
  const permissionModeId = parseOptionalString(input.permissionModeId);
  const projectlessPrompt = parseOptionalString(input.projectlessPrompt) ?? title ?? "group-chat";

  const buildStartParams = (
    cwdOverride?: string,
    useProjectless = false,
  ): Record<string, unknown> => {
    const params: Record<string, unknown> = {
      historyMode: "paginated",
      ...(roleSlug !== undefined ? { roleSlug } : {}),
      ...(cwdOverride !== undefined
        ? { cwd: cwdOverride }
        : useProjectless
          ? { projectlessWorkspace: { prompt: projectlessPrompt } }
          : {}),
    };
    if (harnessId !== "codex") {
      const modelRef = modelRaw ? c.parseRoleModelRef(modelRaw) : undefined;
      params.model = c.encodeHarnessPluginRoute(
        c.harnessPluginRouteSchema.parse({
          harnessId,
          ...(modelRef ? { model: modelRef } : {}),
          ...(thinkingOptionId ? { thinkingOptionId } : {}),
          ...(permissionModeId ? { permissionModeId } : {}),
        }),
      );
    } else {
      const modelRef = modelRaw ? c.parseRoleModelRef(modelRaw) : undefined;
      if (modelRef) {
        Object.assign(params, c.officialCodexModelSelection(modelRef));
      }
      if (permissionModeId) params.permissions = permissionModeId;
      if (thinkingOptionId) params.config = { model_reasoning_effort: thinkingOptionId };
    }
    return params;
  };

  let startedRaw: unknown;
  let projectless = false;
  throwIfBridgeAborted(signal);
  if (explicitCwd !== undefined) {
    startedRaw = await peerHost.request("thread/start", buildStartParams(explicitCwd, false));
  } else {
    try {
      startedRaw = await peerHost.request("thread/start", buildStartParams(undefined, true));
      projectless = true;
    } catch (error) {
      if (!peerRejectedProjectlessStart(error)) throw error;
      throw new BridgeError(
        "UNSUPPORTED",
        `Remote peer "${client.record.name}" does not support automatically allocated isolated directories for new members; update the remote peer or select an explicit workspace for this member.`,
        { notStarted: true },
      );
    }
  }

  const startedThread =
    isPlainRecord(startedRaw) && isPlainRecord(startedRaw.thread) ? startedRaw.thread : undefined;
  const threadIdRaw = parseOptionalString(startedThread?.id);
  if (!threadIdRaw) {
    throw new BridgeError("DELEGATION_FAILED", "Remote peer did not return a created Thread ID");
  }
  const threadId = c.hostThreadIdSchema.parse(threadIdRaw);
  const resolvedCwd = parseOptionalString(startedThread?.cwd) ?? explicitCwd;

  // Require positive Harness owner verification before reporting creation succeeded
  // (prevents silent fallback to another Harness or binding an unverified Thread).
  let actualHarness: string | undefined;
  try {
    const inspected = await peerHost.request("codexhost/thread/inspect", { threadId });
    if (isPlainRecord(inspected)) {
      actualHarness =
        inspected.owner === "codex" ? "codex" : parseOptionalString(inspected.harnessId);
    }
  } catch (error) {
    let archived = false;
    try {
      await peerHost.request("thread/archive", { threadId });
      archived = true;
    } catch {
      archived = false;
    }
    throw new BridgeError(
      "DELEGATION_FAILED",
      archived
        ? `Created Thread '${threadId}' on remote peer "${client.record.name}", but could not verify its Harness owner (${sanitizeBridgeMessage(error, "inspect failed")}); the Thread was archived.`
        : `Created Thread '${threadId}' on remote peer "${client.record.name}", but could not verify its Harness owner (${sanitizeBridgeMessage(error, "inspect failed")}) and cleanup could not be confirmed; archive or remove it on that Host.`,
      archived
        ? { createdThreadId: threadId, archived: true }
        : { createdThreadId: threadId, cleanupUnconfirmed: true },
    );
  }
  if (actualHarness === undefined) {
    let archived = false;
    try {
      await peerHost.request("thread/archive", { threadId });
      archived = true;
    } catch {
      archived = false;
    }
    throw new BridgeError(
      "DELEGATION_FAILED",
      archived
        ? `Created Thread '${threadId}' on remote peer "${client.record.name}", but the Peer did not report a recognizable Harness owner; the Thread was archived.`
        : `Created Thread '${threadId}' on remote peer "${client.record.name}", but the Peer did not report a recognizable Harness owner and cleanup could not be confirmed; archive or remove it on that Host.`,
      archived
        ? { createdThreadId: threadId, archived: true }
        : { createdThreadId: threadId, cleanupUnconfirmed: true },
    );
  }
  if (actualHarness !== harnessId) {
    let archived = false;
    try {
      await peerHost.request("thread/archive", { threadId });
      archived = true;
    } catch {
      archived = false;
    }
    if (archived) {
      throw new BridgeError(
        "HARNESS_NOT_FOUND",
        `Requested Harness '${harnessId}' is unavailable on remote peer "${client.record.name}".`,
        { notStarted: true },
      );
    }
    throw new BridgeError(
      "HARNESS_NOT_FOUND",
      `Requested Harness '${harnessId}' is unavailable on remote peer "${client.record.name}", and cleanup of created Thread '${threadId}' could not be confirmed; archive or remove it on that Host.`,
      { createdThreadId: threadId, cleanupUnconfirmed: true },
    );
  }

  if (title) {
    await peerHost.request("thread/name/set", { threadId, name: title }).catch(() => undefined);
  }

  if (harnessId === "codex" && thinkingOptionId !== undefined) {
    const archiveAndFail = async (reason: string): Promise<never> => {
      let archived = false;
      try {
        await peerHost.request("thread/archive", { threadId });
        archived = true;
      } catch {
        archived = false;
      }
      throw new BridgeError(
        "DELEGATION_FAILED",
        archived
          ? `Created Thread '${threadId}' on remote peer "${client.record.name}", but ${reason}; the Thread was archived.`
          : `Created Thread '${threadId}' on remote peer "${client.record.name}", but ${reason} and cleanup could not be confirmed; archive or remove it on that Host.`,
        archived
          ? { createdThreadId: threadId, archived: true }
          : { createdThreadId: threadId, cleanupUnconfirmed: true },
      );
    };

    const isNoRolloutError = (error: unknown): boolean =>
      sanitizeBridgeMessage(error, "").toLowerCase().includes("no rollout found");

    let selectedEffort: string | undefined;
    let selectUnsupported = false;
    let missingRolloutWithoutTitle = false;
    try {
      const selected = await peerHost.request("codexhost/thread/thinking/select", {
        threadId,
        thinkingOptionId,
      });
      if (isPlainRecord(selected)) {
        selectedEffort = parseOptionalString(selected.effectiveThinkingOptionId);
      }
    } catch (error) {
      if (isUnsupportedRpcError(error)) {
        selectUnsupported = true;
      } else if (!title && isNoRolloutError(error)) {
        missingRolloutWithoutTitle = true;
      } else {
        await archiveAndFail(
          `could not persist Thinking option '${thinkingOptionId}' (${sanitizeBridgeMessage(error, "thinking select failed")})`,
        );
      }
    }

    if (missingRolloutWithoutTitle) {
      if (
        isPlainRecord(startedRaw) &&
        Object.hasOwn(startedRaw, "reasoningEffort") &&
        parseOptionalString(startedRaw.reasoningEffort) !== thinkingOptionId
      ) {
        await archiveAndFail(
          `Codex did not confirm Thinking option '${thinkingOptionId}' on the new Thread`,
        );
      }
    } else {
      let confirmedRaw: unknown;
      let resumeUnsupported = false;
      try {
        confirmedRaw = await peerHost.request("thread/resume", { threadId, excludeTurns: true });
      } catch (error) {
        if (isUnsupportedRpcError(error)) {
          resumeUnsupported = true;
        } else {
          await archiveAndFail(
            `could not verify persisted Thinking option '${thinkingOptionId}' (${sanitizeBridgeMessage(error, "resume failed")})`,
          );
        }
      }
      if (!resumeUnsupported) {
        const confirmedThread =
          isPlainRecord(confirmedRaw) && isPlainRecord(confirmedRaw.thread)
            ? confirmedRaw.thread
            : undefined;
        const confirmedEffort = isPlainRecord(confirmedRaw)
          ? parseOptionalString(confirmedRaw.reasoningEffort)
          : undefined;
        if (confirmedThread?.id !== threadId || confirmedEffort !== thinkingOptionId) {
          await archiveAndFail(
            `Codex did not confirm persisted Thinking option '${thinkingOptionId}' on the new Thread`,
          );
        }
      } else if (selectUnsupported) {
        if (
          isPlainRecord(startedRaw) &&
          Object.hasOwn(startedRaw, "reasoningEffort") &&
          parseOptionalString(startedRaw.reasoningEffort) !== thinkingOptionId
        ) {
          await archiveAndFail(
            `Codex did not confirm Thinking option '${thinkingOptionId}' on the new Thread`,
          );
        }
      } else if (selectedEffort !== thinkingOptionId) {
        await archiveAndFail(
          `Codex did not confirm Thinking option '${thinkingOptionId}' on the new Thread`,
        );
      }
    }
  }

  const roleSnapshot = role
    ? {
        slug: role.slug,
        name: role.name,
        avatar: role.avatar,
        accentColor: role.accentColor,
      }
    : undefined;

  return {
    threadId,
    harnessId,
    ...(resolvedCwd !== undefined ? { cwd: resolvedCwd } : {}),
    ...(projectless ? { projectless: true } : {}),
    ...(roleSnapshot !== undefined ? { roleSnapshot } : {}),
  };
}

async function resolveImageMediaType(filePath: string): Promise<string> {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  return "image/png";
}

export async function handlePeerGroupMemberBridgeRequest(
  request: c.PeerGroupMemberBridgeRequest,
  deps: PeerGroupMemberBridgeDeps,
): Promise<c.PeerGroupMemberBridgeResponse> {
  try {
    const { hostId, operation, input } = request;
    switch (operation) {
      case "hostStatus": {
        const client = deps.peerManager.client(hostId);
        if (!client) {
          return {
            ok: false,
            error: {
              code: "RUNTIME_UNREACHABLE",
              message: `Unknown remote peer '${hostId}'`,
              details: { notStarted: true, peerOffline: true },
            },
          };
        }
        const online =
          client.record.enabled && client.state === "connected" && client.isStreamOnline;
        return {
          ok: true,
          value: {
            hostId,
            online,
            state: client.record.enabled ? client.state : "disabled",
            displayName: client.record.name,
            ...(client.record.color !== undefined ? { color: client.record.color } : {}),
            ...(client.manifest?.platform !== undefined
              ? { platform: client.manifest.platform }
              : {}),
            ...(client.manifest?.homeDir !== undefined ? { homeDir: client.manifest.homeDir } : {}),
            ...(client.manifest?.projects[0]?.path !== undefined
              ? { defaultCwd: client.manifest.projects[0].path }
              : {}),
            attachments: client.manifest?.capabilities?.attachments === 1,
            ...(client.lastError !== undefined ? { lastError: client.lastError } : {}),
          },
        };
      }

      case "getRole": {
        const roleSlug = parseOptionalString(input.roleSlug);
        if (!roleSlug) throw new BridgeError("INVALID_ARGUMENT", "roleSlug is required");
        const { peerHost } = requireReadyPeer(deps, hostId);
        const role = await resolveRemoteRole(peerHost, roleSlug);
        return { ok: true, value: { role: role as c.JsonValue } };
      }

      case "getThread": {
        const threadId = parseOptionalString(input.threadId);
        if (!threadId) throw new BridgeError("INVALID_ARGUMENT", "threadId is required");
        const { peerHost } = requireReadyPeer(deps, hostId);
        let inspected: Record<string, unknown> | undefined;
        try {
          const raw = await peerHost.request("codexhost/thread/inspect", { threadId });
          if (isPlainRecord(raw)) inspected = raw;
        } catch (error) {
          if (isThreadNotFoundError(error)) {
            return { ok: true, value: { thread: null } };
          }
          if (!isUnsupportedRpcError(error)) throw error;
        }
        let snapshot: c.ClientThreadSnapshot;
        try {
          snapshot = await peerHost.realtime.snapshot(threadId, { truncateToolOutput: true });
        } catch (error) {
          if (isThreadNotFoundError(error)) {
            return { ok: true, value: { thread: null } };
          }
          throw error;
        }
        if (snapshot.thread.canAcceptDirectInput === false) {
          return { ok: true, value: { thread: null } };
        }
        const harnessIdRaw =
          (inspected?.owner === "codex" ? "codex" : parseOptionalString(inspected?.harnessId)) ??
          (snapshot.thread.modelProvider === "codexhost"
            ? parseOptionalString(snapshot.thread.codexhostHarnessId)
            : "codex");
        if (!harnessIdRaw) {
          return { ok: true, value: { thread: null } };
        }
        const cwd = parseOptionalString(snapshot.thread.cwd);
        const rawRoleSnapshot =
          (isPlainRecord(snapshot.thread) ? snapshot.thread.codexhostRoleSnapshot : undefined) ??
          inspected?.roleSnapshot;
        const parsedRole =
          rawRoleSnapshot !== undefined
            ? c.threadRoleSnapshotSchema.safeParse(rawRoleSnapshot)
            : undefined;
        const roleSnapshot = parsedRole?.success ? parsedRole.data : undefined;
        return {
          ok: true,
          value: {
            thread: {
              threadId,
              harnessId: c.harnessIdSchema.parse(harnessIdRaw),
              ...(cwd !== undefined ? { cwd } : {}),
              ...(roleSnapshot !== undefined ? { roleSnapshot } : {}),
            },
          },
        };
      }

      case "createThread": {
        throwIfBridgeAborted(deps.signal);
        const { client, peerHost } = requireReadyPeer(deps, hostId);
        const createParams = c.groupsCreateMemberThreadParamsSchema.safeParse(input);
        if (!createParams.success) {
          throw new BridgeError(
            "INVALID_ARGUMENT",
            createParams.error.issues[0]?.message ?? "Invalid createThread parameters",
            { notStarted: true },
          );
        }
        try {
          throwIfBridgeAborted(deps.signal);
          const raw = await peerHost.request(
            c.GROUPS_CREATE_MEMBER_THREAD_METHOD,
            createParams.data as Record<string, unknown>,
          );
          const parsed = c.groupsCreateMemberThreadResultSchema.parse(raw);
          return { ok: true, value: parsed as unknown as c.JsonValue };
        } catch (error) {
          if (!isUnsupportedRpcError(error)) throw error;
        }
        const value = await legacyCreateRemoteThread(
          client,
          peerHost,
          createParams.data as unknown as c.JsonObject,
          deps.signal,
        );
        return { ok: true, value };
      }

      case "inspectCwd": {
        const cwd = parseOptionalString(input.cwd);
        if (!cwd) throw new BridgeError("INVALID_ARGUMENT", "cwd is required");
        const { peerHost } = requireReadyPeer(deps, hostId);
        const raw = await peerHost.request(c.GROUPS_INSPECT_CWD_METHOD, { cwd });
        return {
          ok: true,
          value: c.groupsInspectCwdResultSchema.parse(raw) as unknown as c.JsonValue,
        };
      }

      case "inspectMemberConfig": {
        const { peerHost } = requireReadyPeer(deps, hostId);
        const kind = parseOptionalString(input.kind);
        const harnessId = parseOptionalString(input.harnessId);
        const cwd = parseOptionalString(input.cwd);
        if (kind === "harness") {
          if (!harnessId) throw new BridgeError("INVALID_ARGUMENT", "harnessId is required");
          const raw = await peerHost.request("codexhost/harness/inspect", {
            harnessId,
            ...(cwd !== undefined ? { cwd } : {}),
          });
          return {
            ok: true,
            value: c.harnessInspectionSchema.parse(raw) as unknown as c.JsonValue,
          };
        }
        const threadId = parseOptionalString(input.threadId);
        if (!threadId) throw new BridgeError("INVALID_ARGUMENT", "threadId is required");
        const [snapshotResult, inspectResult] = await Promise.allSettled([
          peerHost.realtime.snapshot(threadId, { truncateToolOutput: true }),
          peerHost.request("codexhost/thread/inspect", { threadId }),
        ]);
        const snapshot = snapshotResult.status === "fulfilled" ? snapshotResult.value : undefined;
        const inspected =
          inspectResult.status === "fulfilled" && isPlainRecord(inspectResult.value)
            ? inspectResult.value
            : undefined;
        if (!snapshot && !inspected) {
          const reason =
            snapshotResult.status === "rejected"
              ? snapshotResult.reason instanceof Error
                ? snapshotResult.reason.message
                : String(snapshotResult.reason)
              : "Unable to inspect remote member Thread";
          return { ok: true, value: { error: reason } };
        }
        const resolvedCwd =
          parseOptionalString(snapshot?.thread.cwd) ?? parseOptionalString(inspected?.cwd) ?? cwd;
        const config = snapshot?.configuration as Record<string, unknown> | undefined;
        const inspectedConfig = isPlainRecord(inspected?.configuration)
          ? { ...inspected, ...inspected.configuration }
          : inspected;
        const effectiveModel =
          (config?.effectiveModel as c.JsonValue | undefined) ??
          (inspectedConfig?.effectiveModel as c.JsonValue | undefined);
        const resolvedModelLabel =
          (typeof config?.resolvedModelLabel === "string"
            ? config.resolvedModelLabel
            : undefined) ??
          (typeof inspectedConfig?.resolvedModelLabel === "string"
            ? inspectedConfig.resolvedModelLabel
            : undefined);
        const effectiveThinkingOptionId =
          (typeof config?.effectiveThinkingOptionId === "string"
            ? config.effectiveThinkingOptionId
            : undefined) ??
          (typeof inspectedConfig?.effectiveThinkingOptionId === "string"
            ? inspectedConfig.effectiveThinkingOptionId
            : undefined);
        const availableThinkingOptions =
          (Array.isArray(config?.availableThinkingOptions)
            ? (config.availableThinkingOptions as c.JsonValue)
            : undefined) ??
          (Array.isArray(inspectedConfig?.availableThinkingOptions)
            ? (inspectedConfig.availableThinkingOptions as c.JsonValue)
            : undefined);
        const effectivePermissionModeId =
          (typeof config?.effectivePermissionModeId === "string"
            ? config.effectivePermissionModeId
            : undefined) ??
          (typeof inspectedConfig?.effectivePermissionModeId === "string"
            ? inspectedConfig.effectivePermissionModeId
            : undefined);
        const running =
          snapshot !== undefined
            ? (snapshot.activeTurnId ?? null) !== null || snapshot.thread.status.type === "active"
            : undefined;
        const snapshotError =
          snapshot === undefined && snapshotResult.status === "rejected"
            ? snapshotResult.reason instanceof Error
              ? snapshotResult.reason.message
              : String(snapshotResult.reason)
            : undefined;
        return {
          ok: true,
          value: {
            ...(resolvedCwd !== undefined ? { cwd: resolvedCwd } : {}),
            ...(effectiveModel !== undefined ? { effectiveModel } : {}),
            ...(resolvedModelLabel !== undefined ? { resolvedModelLabel } : {}),
            ...(effectiveThinkingOptionId !== undefined ? { effectiveThinkingOptionId } : {}),
            ...(availableThinkingOptions !== undefined ? { availableThinkingOptions } : {}),
            ...(effectivePermissionModeId !== undefined ? { effectivePermissionModeId } : {}),
            ...(running !== undefined ? { running } : {}),
            ...(snapshotError !== undefined ? { error: snapshotError } : {}),
          } as c.JsonValue,
        };
      }

      case "updateMemberConfig": {
        const threadId = parseOptionalString(input.threadId);
        if (!threadId) throw new BridgeError("INVALID_ARGUMENT", "threadId is required");
        const { peerHost } = requireReadyPeer(deps, hostId);
        const snapshot = await peerHost.realtime.snapshot(threadId, { truncateToolOutput: true });
        if ((snapshot.activeTurnId ?? null) !== null || snapshot.thread.status.type === "active") {
          throw new BridgeError(
            "THREAD_BUSY",
            "Remote member is currently working; wait for the current turn to finish before changing settings.",
          );
        }
        let raw: unknown;
        if (input.model !== undefined) {
          raw = await peerHost.request("codexhost/thread/model/select", {
            threadId,
            model: input.model,
          });
        } else if (typeof input.thinkingOptionId === "string") {
          raw = await peerHost.request("codexhost/thread/thinking/select", {
            threadId,
            thinkingOptionId: input.thinkingOptionId,
          });
        } else if (typeof input.permissionModeId === "string") {
          raw = await peerHost.request("codexhost/thread/permission-mode/select", {
            threadId,
            permissionModeId: input.permissionModeId,
          });
        } else {
          throw new BridgeError("INVALID_ARGUMENT", "No configuration field provided");
        }
        return {
          ok: true,
          value: c.harnessConfigurationStateSchema.parse(raw) as unknown as c.JsonValue,
        };
      }

      case "inspectMemberUsage": {
        const { peerHost } = requireReadyPeer(deps, hostId);
        const threadId = parseOptionalString(input.threadId);
        if (!threadId) throw new BridgeError("INVALID_ARGUMENT", "threadId is required");
        const harnessId = parseOptionalString(input.harnessId);
        const [usageResult, commandsResult] = await Promise.allSettled([
          peerHost.request("codexhost/thread/usage/inspect", { threadId }),
          harnessId === "codex"
            ? Promise.resolve(null)
            : peerHost.request("codexhost/thread/commands/inspect", { threadId }),
        ]);
        if (usageResult.status === "rejected") {
          const reason = sanitizeBridgeMessage(
            usageResult.reason instanceof Error
              ? usageResult.reason.message
              : String(usageResult.reason),
            "Unable to inspect remote member usage",
          );
          return { ok: true, value: { usage: null, error: reason } };
        }
        const inspectedUsage = c.threadUsageInspectionSchema.parse(usageResult.value);
        let compactSupported: boolean | undefined;
        if (harnessId === "codex") {
          compactSupported = true;
        } else if (commandsResult.status === "fulfilled" && commandsResult.value !== null) {
          const parsedCatalog = c.harnessCommandCatalogSchema.safeParse(commandsResult.value);
          if (parsedCatalog.success) {
            const hasCompact = parsedCatalog.data.commands.some(
              (command) => command.invocation === "/compact" || command.invocation === "/compress",
            );
            if (hasCompact) {
              compactSupported = true;
            } else if (parsedCatalog.data.source !== "static") {
              compactSupported = false;
            }
          }
        }
        return {
          ok: true,
          value: {
            usage: inspectedUsage.usage as unknown as c.JsonValue,
            ...(compactSupported !== undefined ? { compactSupported } : {}),
          },
        };
      }

      case "compactMember": {
        const { peerHost } = requireReadyPeer(deps, hostId);
        const threadId = parseOptionalString(input.threadId);
        if (!threadId) throw new BridgeError("INVALID_ARGUMENT", "threadId is required");
        const harnessId = parseOptionalString(input.harnessId);
        let commandId: string | undefined = harnessId === "codex" ? "compact" : undefined;
        if (commandId === undefined) {
          const rawCatalog = await peerHost.request("codexhost/thread/commands/inspect", {
            threadId,
          });
          const catalog = c.harnessCommandCatalogSchema.safeParse(rawCatalog);
          commandId = catalog.success
            ? catalog.data.commands.find(
                (command) =>
                  command.invocation === "/compact" || command.invocation === "/compress",
              )?.id
            : undefined;
          if (!commandId) {
            throw new BridgeError(
              "UNSUPPORTED",
              "This Harness does not support context compaction.",
            );
          }
        }
        try {
          const raw = await peerHost.request("codexhost/thread/command/execute", {
            threadId,
            commandId,
          });
          const parsed = c.threadCommandExecuteResultSchema.parse(raw);
          return {
            ok: true,
            value: {
              accepted: parsed.accepted,
              ...(parsed.turnId !== undefined ? { turnId: parsed.turnId } : {}),
            },
          };
        } catch (error) {
          if (isBusyRpcError(error)) {
            throw new BridgeError(
              "THREAD_BUSY",
              sanitizeBridgeMessage(
                error instanceof Error ? error.message : String(error),
                "Remote member Thread is busy.",
              ),
            );
          }
          if (isUnsupportedRpcError(error)) {
            throw new BridgeError(
              "UNSUPPORTED",
              "This Harness does not support context compaction.",
            );
          }
          throw error;
        }
      }

      case "readTurnState": {
        const threadId = parseOptionalString(input.threadId);
        if (!threadId) throw new BridgeError("INVALID_ARGUMENT", "threadId is required");
        const turnId = parseOptionalString(input.turnId);
        const clientUserMessageId = parseOptionalString(input.clientUserMessageId);
        const client = deps.peerManager.client(hostId);
        const peerHost = deps.peerManager.peerHost?.(hostId);
        if (!client || !client.record.enabled || !client.isHttpReady || !peerHost) {
          return {
            ok: true,
            value: {
              online: false,
              busy: false,
              activeTurnId: null,
              blocked: false,
            },
          };
        }
        let snapshot: c.ClientThreadSnapshot;
        try {
          snapshot = await peerHost.realtime.snapshot(
            threadId,
            turnId !== undefined || clientUserMessageId !== undefined
              ? {}
              : { truncateToolOutput: true },
          );
        } catch (error) {
          if (isThreadNotFoundError(error)) {
            return {
              ok: true,
              value: {
                online: true,
                threadMissing: true,
                busy: false,
                activeTurnId: null,
                blocked: false,
              },
            };
          }
          if (isTransientRemoteTransportError(error)) {
            return {
              ok: true,
              value: {
                online: false,
                busy: false,
                activeTurnId: null,
                blocked: false,
              },
            };
          }
          throw error;
        }
        const activeTurnId = snapshot.activeTurnId ?? null;
        const busy = activeTurnId !== null || snapshot.thread.status.type === "active";
        const blocked = snapshot.interactions.length > 0;
        let matchedTurn =
          turnId !== undefined || clientUserMessageId !== undefined
            ? findMatchingTurn(snapshot.turnsPage.data, turnId, clientUserMessageId)
            : undefined;
        // Recover completed turns that scrolled past the latest snapshot page:
        // query bounded thread/turns/list pages first (paginated external threads reject
        // thread/read includeTurns: true), falling back to thread/read only on legacy Peers.
        if (!matchedTurn && (turnId !== undefined || clientUserMessageId !== undefined)) {
          const paginated = await findTurnInPaginatedHistory(
            peerHost,
            threadId,
            turnId,
            clientUserMessageId,
          );
          if (paginated.matched) {
            matchedTurn = paginated.matched;
          } else if (!paginated.supported) {
            try {
              const readRaw = await peerHost.request("thread/read", {
                threadId,
                includeTurns: true,
              });
              const thread =
                isPlainRecord(readRaw) && isPlainRecord(readRaw.thread)
                  ? readRaw.thread
                  : undefined;
              const turns = thread && Array.isArray(thread.turns) ? thread.turns : [];
              matchedTurn = findMatchingTurn(turns, turnId, clientUserMessageId);
            } catch {
              // Keep snapshot view if thread/read is unavailable.
            }
          }
        }
        let turnPayload: c.JsonObject | undefined;
        if (matchedTurn && typeof matchedTurn.id === "string" && matchedTurn.id.length > 0) {
          const status = typeof matchedTurn.status === "string" ? matchedTurn.status : "inProgress";
          const errorMessage =
            status === "failed" ? extractTurnErrorMessage(matchedTurn.error) : undefined;
          const items = Array.isArray(matchedTurn.items) ? matchedTurn.items : [];
          // Summary/notLoaded turn views drop intermediate user messages, so publishing from them
          // could leak a 1:1 follow-up reply into the Group Chat. Only extract when full items are present.
          const hasCompleteItems =
            matchedTurn.itemsView !== "summary" && matchedTurn.itemsView !== "notLoaded";
          const finalResult =
            status === "completed" && hasCompleteItems
              ? extractGroupTurnFinalFromItems(
                  items,
                  snapshot.thread.modelProvider !== "codexhost",
                  Array.isArray(input.groupSteerDigests)
                    ? input.groupSteerDigests.filter(
                        (value): value is string => typeof value === "string",
                      )
                    : undefined,
                )
              : undefined;
          turnPayload = {
            id: matchedTurn.id,
            status,
            ...(errorMessage !== undefined ? { errorMessage } : {}),
            ...(finalResult !== undefined ? { finalResult } : {}),
          };
        }
        return {
          ok: true,
          value: {
            online: true,
            busy,
            activeTurnId: snapshot.activeTurnId ?? null,
            blocked,
            ...(turnPayload !== undefined ? { turn: turnPayload } : {}),
          },
        };
      }

      case "interruptTurn": {
        const threadId = parseOptionalString(input.threadId);
        const turnId = parseOptionalString(input.expectedTurnId);
        if (!threadId || !turnId)
          throw new BridgeError("INVALID_ARGUMENT", "Missing interrupt target");
        const { peerHost } = requireReadyPeer(deps, hostId);
        const snapshot = await peerHost.realtime.snapshot(threadId, { truncateToolOutput: true });
        if (snapshot.activeTurnId !== turnId) return { ok: true, value: { interrupted: false } };
        throwIfBridgeAborted(deps.signal);
        await peerHost.request("turn/interrupt", { threadId, turnId });
        return { ok: true, value: { interrupted: true } };
      }
      case "steerTurn":
      case "startTurn": {
        const threadId = parseOptionalString(input.threadId);
        const context = typeof input.context === "string" ? input.context : undefined;
        const clientUserMessageId = parseOptionalString(input.clientUserMessageId);
        if (!threadId || context === undefined || !clientUserMessageId) {
          throw new BridgeError(
            "INVALID_ARGUMENT",
            "threadId, context, and clientUserMessageId are required",
          );
        }
        const { client, peerHost } = requireReadyPeer(deps, hostId);
        const translatedContext = translateThreadLinksForPeer(context, {
          targetHostId: hostId,
          targetNodeId: client.manifest?.nodeId,
          targetPeerNodes: client.manifest?.peerNodes,
          nodeIdForHostId: (sourceHostId: string) =>
            deps.peerManager.nodeIdForHostId?.(sourceHostId),
        });

        let snapshot: c.ClientThreadSnapshot;
        try {
          snapshot = await peerHost.realtime.snapshot(threadId, { truncateToolOutput: true });
        } catch (error) {
          if (isThreadNotFoundError(error)) {
            throw new BridgeError("THREAD_NOT_FOUND", "Member Thread not found on remote Peer", {
              notStarted: true,
            });
          }
          throw error;
        }
        if (operation === "steerTurn") {
          const expectedTurnId = parseOptionalString(input.expectedTurnId);
          const { thread } = snapshot;
          const external =
            input.harnessId !== "codex" ||
            (thread.modelProvider === "codexhost" && thread.cliVersion === "codexhost");
          if (
            !expectedTurnId ||
            snapshot.activeTurnId !== expectedTurnId ||
            snapshot.interactions.length ||
            thread.canAcceptDirectInput === false ||
            (external &&
              (!thread.codexhostSupportsStrictSteer ||
                thread[c.THREAD_STEER_CONFIRM_FIELD] !== true))
          ) {
            return { ok: true, value: { accepted: false } };
          }
          throwIfBridgeAborted(deps.signal);
          const result = await peerHost
            .request("turn/steer", {
              threadId,
              expectedTurnId,
              clientUserMessageId,
              input: [{ type: "text", text: translatedContext, text_elements: [] }],
              ...(external
                ? {
                    [c.THREAD_STEER_STRICT_TARGET_PARAM]: true,
                    [c.THREAD_STEER_CONFIRM_PARAM]: true,
                    [c.THREAD_STEER_DELIVERY_PARAM]: "activeTurn",
                  }
                : {}),
            })
            .catch((error: unknown) => {
              // Older transports collapse a native input-hook error and a refusal into -32074.
              if (
                external &&
                error instanceof RpcError &&
                "hostCode" in error.details &&
                error.details.hostCode === -32074
              ) {
                throw new BridgeError(
                  "RUNTIME_UNREACHABLE",
                  "Peer could not confirm native steering",
                );
              }
              return preserveUnknownTurnOutcome(error);
            });
          if (isPlainRecord(result) && result.delivery === "rejected")
            return { ok: true, value: { accepted: false } };
          if (!isPlainRecord(result) || result.turnId !== expectedTurnId)
            throw new BridgeError(
              "RUNTIME_UNREACHABLE",
              "Peer did not confirm group steer delivery",
            );
          return {
            ok: true,
            value: { turnId: expectedTurnId, digest: steerDigest(translatedContext) },
          };
        }
        // Idempotency guard: if this wake request was already accepted, return its existing turnId.
        const existingTurn = findMatchingTurn(
          snapshot.turnsPage.data,
          undefined,
          clientUserMessageId,
        );
        if (existingTurn && typeof existingTurn.id === "string" && existingTurn.id.length > 0) {
          return { ok: true, value: { turnId: existingTurn.id } };
        }
        if ((snapshot.activeTurnId ?? null) !== null || snapshot.thread.status.type === "active") {
          throw new BridgeError("THREAD_BUSY", "Remote member Thread is busy.", {
            notStarted: true,
          });
        }
        if (snapshot.interactions.length > 0) {
          throw new BridgeError(
            "THREAD_BUSY",
            "Remote member Thread is waiting for user approval or input.",
            { notStarted: true, blocked: true },
          );
        }
        if (snapshot.thread.status.type === "notLoaded") {
          await peerHost
            .request("thread/resume", { threadId, excludeTurns: true })
            .catch(() => undefined);
        }

        const imagePaths = Array.isArray(input.imagePaths)
          ? input.imagePaths.filter((p): p is string => typeof p === "string" && p.length > 0)
          : [];
        if (imagePaths.length > 0) {
          if (client.manifest?.capabilities?.attachments !== 1 || !deps.peerAttachments) {
            throw new BridgeError(
              "UNSUPPORTED",
              "Remote peer does not support group image delivery.",
              {
                notStarted: true,
              },
            );
          }
          const uploadedFiles: Array<{ type: "file"; receiptId: string }> = [];
          for (const imagePath of imagePaths) {
            throwIfBridgeAborted(deps.signal);
            let info: Awaited<ReturnType<typeof stat>>;
            try {
              info = await stat(imagePath);
            } catch (error) {
              throw new BridgeError(
                "DELEGATION_FAILED",
                `Failed to read attachment '${basename(imagePath)}' for remote delivery: ${
                  error instanceof Error ? error.message : String(error)
                }`,
                { notStarted: true },
              );
            }
            if (!info.isFile()) {
              throw new BridgeError(
                "DELEGATION_FAILED",
                `Attachment '${basename(imagePath)}' is not a regular file.`,
                { notStarted: true },
              );
            }
            let stream: ReturnType<typeof createReadStream> | undefined;
            try {
              const mediaType = await resolveImageMediaType(imagePath);
              stream = createReadStream(imagePath);
              stream.on("error", () => undefined);
              const uploaded = await deps.peerAttachments.upload(
                client,
                { threadId },
                stream,
                basename(imagePath),
                mediaType,
                info.size,
              );
              if (typeof uploaded.receiptId !== "string" || uploaded.receiptId.length === 0) {
                throw new Error("Remote peer did not return an attachment receipt ID");
              }
              uploadedFiles.push({ type: "file", receiptId: uploaded.receiptId });
            } catch (error) {
              stream?.destroy();
              throw new BridgeError(
                isTransientRemoteTransportError(error)
                  ? "RUNTIME_UNREACHABLE"
                  : "DELEGATION_FAILED",
                `Failed to upload attachment '${basename(imagePath)}' to remote peer: ${
                  error instanceof Error ? error.message : String(error)
                }`,
                { notStarted: true },
              );
            }
          }
          throwIfBridgeAborted(deps.signal);
          const promptResult = await deps.peerAttachments
            .prompt(client, {
              threadId,
              requestId: clientUserMessageId,
              content: [{ type: "text", text: translatedContext }, ...uploadedFiles],
            })
            .catch(preserveUnknownTurnOutcome);
          if (typeof promptResult.turnId === "string" && promptResult.turnId.length > 0) {
            return { ok: true, value: { turnId: promptResult.turnId } };
          }
          // Legacy Peers confirm `{ accepted: true }` without returning a Turn ID.
          // Return immediately so the coordinator tracks the accepted Turn by clientUserMessageId
          // without risking a loopback timeout from an extra snapshot round-trip.
          return { ok: true, value: { accepted: true } };
        }

        throwIfBridgeAborted(deps.signal);
        const startedRaw = await peerHost
          .request("turn/start", {
            threadId,
            input: [{ type: "text", text: translatedContext, text_elements: [] }],
            clientUserMessageId,
          })
          .catch(preserveUnknownTurnOutcome);
        let turnId: string | undefined;
        if (isPlainRecord(startedRaw)) {
          if (isPlainRecord(startedRaw.turn) && typeof startedRaw.turn.id === "string") {
            turnId = startedRaw.turn.id;
          } else if (typeof startedRaw.turnId === "string") {
            turnId = startedRaw.turnId;
          }
        }
        if (!turnId) {
          throw new BridgeError("RUNTIME_UNREACHABLE", "Remote peer did not confirm a Turn ID");
        }
        return { ok: true, value: { turnId } };
      }
    }
  } catch (error) {
    return mapBridgeError(error);
  }
}
