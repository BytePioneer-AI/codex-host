import { randomUUID } from "node:crypto";
import {
  PEER_GROUP_MEMBER_BRIDGE_ROUTE,
  agentRoleSchema,
  groupMemberThreadKey,
  groupsInspectCwdResultSchema,
  harnessConfigurationStateSchema,
  harnessIdSchema,
  harnessInspectionSchema,
  hostThreadIdSchema,
  peerGroupMemberBridgeResponseSchema,
  threadRoleSnapshotSchema,
  threadUsageSnapshotSchema,
  type AgentRole,
  type GroupMember,
  type GroupsInspectCwdResult,
  type HarnessConfigurationState,
  type HarnessId,
  type HarnessInspection,
  type HarnessModelRef,
  type HarnessPermissionModeId,
  type HostThreadId,
  type JsonObject,
  type PeerGroupMemberBridgeRequest,
  type PeerGroupMemberOperation,
  type PeerWatchNudgeParams,
  type RemotePeerHostId,
  type ThreadRoleSnapshot,
} from "@codexhost/shared-contracts";
import { DelegationControlError, type DelegationControlErrorCode } from "./delegation-types.js";
import { parseGeneratedGroupImages } from "./group-attachments.js";
import type { InspectedGroupMemberThread } from "./group-member-config.js";
import type { CompactGroupMemberOutcome, InspectedGroupMemberUsage } from "./group-member-usage.js";
import { GroupWakeSuperseded } from "./group-native-turns.js";
import type { GroupTurnCompletionDetails } from "./group-room-host.js";
import type { GroupTurnFinalResult } from "./group-turn-text.js";
import { deliverGroupUnreadFile, type GroupUnreadFile } from "./group-unread-file.js";
import { readPeerDelegationBridges } from "./remote-peer-delegation.js";

export const GROUP_WAKE_MESSAGE_PREFIX = "group-wake:";
const DEFAULT_BRIDGE_TIMEOUT_MS = 60_000;
const HOST_PROBE_TIMEOUT_MS = 5_000;
const DEFAULT_POLL_DELAYS_MS = [300, 500, 1_000, 1_500, 2_000] as const;
const DEFAULT_DISCONNECT_TIMEOUT_MS = 5 * 60_000;
const MAX_MISSING_TURN_RETRIES = 2;

const VALID_ERROR_CODES = new Set<string>([
  "INVALID_ARGUMENT",
  "HARNESS_NOT_FOUND",
  "THREAD_NOT_FOUND",
  "THREAD_BUSY",
  "PARENT_THREAD_AMBIGUOUS",
  "RESPONSE_TOO_LARGE",
  "RUNTIME_UNREACHABLE",
  "DELEGATION_FAILED",
  "FORBIDDEN",
  "UNSUPPORTED",
  "UNAUTHORIZED",
  "CURSOR_EXPIRED",
  "QUESTION_NOT_PENDING",
  "ROLE_NOT_FOUND",
  "CONFLICT",
  "INTERNAL_ERROR",
]);

function toControlErrorCode(code: string): DelegationControlErrorCode {
  return VALID_ERROR_CODES.has(code) ? (code as DelegationControlErrorCode) : "DELEGATION_FAILED";
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface RemoteGroupMemberBridge {
  /** The loopback bridge can finish async discovery before claiming the send. */
  readonly checksBeforeSend?: true;
  call(
    input: {
      hostId: RemotePeerHostId;
      operation: PeerGroupMemberOperation;
      input: JsonObject;
    },
    options?: { timeoutMs?: number; signal?: AbortSignal; beforeSend?: () => void },
  ): Promise<unknown>;
}

export interface RemoteGroupHostStatus {
  readonly hostId: RemotePeerHostId;
  readonly online: boolean;
  readonly state: string;
  readonly displayName: string;
  readonly color?: string | undefined;
  readonly platform?: string | undefined;
  readonly homeDir?: string | undefined;
  readonly defaultCwd?: string | undefined;
  readonly attachments?: boolean | undefined;
  readonly lastError?: string | undefined;
}

export interface RemoteGroupThreadInfo {
  readonly threadId: HostThreadId;
  readonly harnessId: HarnessId;
  readonly cwd?: string | undefined;
  readonly roleSnapshot?: ThreadRoleSnapshot | undefined;
}

export interface RemoteNewGroupThread {
  readonly hostId: RemotePeerHostId;
  readonly harnessId?: HarnessId | undefined;
  readonly roleSlug?: string | undefined;
  readonly cwd?: string | undefined;
  readonly title?: string | undefined;
  readonly model?: AgentRole["model"];
  readonly thinkingOptionId?: AgentRole["thinkingOptionId"];
  readonly permissionModeId?: HarnessPermissionModeId | undefined;
  readonly worktree?: boolean | undefined;
  readonly branch?: string | undefined;
  readonly projectlessPrompt?: string | undefined;
}

export interface RemoteGroupTurnState {
  readonly online: boolean;
  readonly threadMissing?: boolean | undefined;
  readonly busy: boolean;
  readonly activeTurnId: string | null;
  readonly blocked: boolean;
  readonly turn?:
    | {
        readonly id: string;
        readonly status: string;
        readonly errorMessage?: string | undefined;
        readonly finalResult?: GroupTurnFinalResult | undefined;
      }
    | undefined;
}

export interface RemoteGroupMemberCoordinatorCallbacks {
  onTurnCompleted(
    threadKey: string,
    turnId: string,
    finalResult: GroupTurnFinalResult | undefined,
    details?: GroupTurnCompletionDetails,
  ): void;
  onThreadIdle(threadKey: string): void;
  onThreadCompacted(threadKey: string): void;
  onThreadDeleted(threadKey: string): void;
  onPeerStateChanged?(hostId: RemotePeerHostId): void;
  diagnose(error: unknown): void;
}

export interface RemoteGroupMemberCoordinatorOptions {
  readonly bridge: RemoteGroupMemberBridge;
  readonly callbacks: RemoteGroupMemberCoordinatorCallbacks;
  readonly pollDelaysMs?: readonly number[] | undefined;
  readonly disconnectTimeoutMs?: number | undefined;
  readonly recoveryDelaysMs?: readonly number[] | undefined;
  readonly busyRecoveryPollMs?: number | undefined;
}

const DEFAULT_RECOVERY_DELAYS_MS: readonly number[] = [0, 300, 800, 2_000, 5_000];
const DEFAULT_BUSY_RECOVERY_POLL_MS = 5_000;
const MAX_BUSY_RECOVERY_POLLS = 60;
const PRE_CONNECT_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EAI_AGAIN",
]);

function isDefinitePreConnectTransportError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== undefined && current !== null; depth++) {
    if (typeof current === "object") {
      const code = (current as { code?: unknown }).code;
      if (typeof code === "string" && PRE_CONNECT_ERROR_CODES.has(code)) {
        return true;
      }
      current = (current as { cause?: unknown }).cause;
    } else {
      break;
    }
  }
  return false;
}

function delayMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

interface RemoteMemberRuntimeState {
  readonly hostId: RemotePeerHostId;
  readonly threadId: HostThreadId;
  readonly generation: number;
  lastReadSeq: number;
  busy: boolean;
  activeTurnId: string | null;
  blocked: boolean;
}

interface RemoteActiveFlight {
  readonly threadKey: string;
  readonly hostId: RemotePeerHostId;
  readonly threadId: HostThreadId;
  readonly memberGeneration: number;
  readonly roomId: string;
  readonly memberId: string;
  readonly turnId: string;
  remoteTurnId?: string | undefined;
  readonly clientUserMessageId: string;
  groupSteerDigests?: string[];
  steering?: Promise<boolean>;
  pollAttempt: number;
  missingTurnRetries: number;
  disconnectedSinceMs?: number | undefined;
  polling: boolean;
  pollAgain: boolean;
  cancelled: boolean;
  timer?: ReturnType<typeof setTimeout> | undefined;
}

async function requestBridge(
  endpoint: string,
  token: string,
  route: string,
  payload: unknown,
  options: {
    fetchImpl?: typeof fetch | undefined;
    timeoutMs?: number | undefined;
    signal?: AbortSignal | undefined;
    diagnose?: ((error: unknown) => void) | undefined;
  } = {},
): Promise<unknown> {
  const timeoutMs = Math.max(1, Math.min(options.timeoutMs ?? DEFAULT_BRIDGE_TIMEOUT_MS, 120_000));
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
  let response: Response;
  try {
    response = await (options.fetchImpl ?? fetch)(new URL(route, endpoint), {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
      redirect: "error",
      signal,
    });
  } catch (error) {
    options.diagnose?.(error);
    if (options.signal?.aborted || timeoutSignal.aborted) {
      throw new DelegationControlError(
        "RUNTIME_UNREACHABLE",
        "Remote peer group request timed out",
        { timedOut: true },
      );
    }
    const notStarted = isDefinitePreConnectTransportError(error);
    throw new DelegationControlError(
      "RUNTIME_UNREACHABLE",
      notStarted
        ? "Remote peer bridge is unreachable; ensure CodexHost Web is running."
        : "Remote peer bridge connection dropped before confirming the response.",
      ...(notStarted ? [{ notStarted: true }] : []),
    );
  }
  let raw: unknown;
  try {
    raw = await response.json();
  } catch {
    throw new DelegationControlError(
      "RUNTIME_UNREACHABLE",
      `Remote peer bridge returned an invalid response (HTTP ${response.status})`,
    );
  }
  const parsed = peerGroupMemberBridgeResponseSchema.safeParse(raw);
  if (!parsed.success) {
    throw new DelegationControlError(
      "RUNTIME_UNREACHABLE",
      "Remote peer bridge returned an invalid envelope",
    );
  }
  if (!parsed.data.ok) {
    throw new DelegationControlError(
      toControlErrorCode(parsed.data.error.code),
      parsed.data.error.message,
      parsed.data.error.details,
    );
  }
  return parsed.data.value;
}

export function createRemoteGroupMemberBridge(
  environment: NodeJS.ProcessEnv,
  options: {
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    diagnose?: (error: unknown) => void;
  } = {},
): RemoteGroupMemberBridge {
  return {
    checksBeforeSend: true,
    async call(input, callOptions) {
      const bridges = await readPeerDelegationBridges(environment);
      if (bridges.length === 0) {
        throw new DelegationControlError(
          "RUNTIME_UNREACHABLE",
          "No connected remote peer bridge is available; start CodexHost Web with paired peers.",
          { notStarted: true, peerOffline: true },
        );
      }
      const timeoutMs = callOptions?.timeoutMs ?? options.timeoutMs ?? DEFAULT_BRIDGE_TIMEOUT_MS;
      let target = bridges[0]!;
      if (bridges.length > 1) {
        const matches: Array<{
          bridge: (typeof bridges)[number];
          online: boolean;
        }> = [];
        await Promise.all(
          bridges.map(async (bridge) => {
            try {
              const status = (await requestBridge(
                bridge.endpoint,
                bridge.token,
                PEER_GROUP_MEMBER_BRIDGE_ROUTE,
                {
                  operation: "hostStatus",
                  hostId: input.hostId,
                  timeoutMs: HOST_PROBE_TIMEOUT_MS,
                  input: {},
                } satisfies PeerGroupMemberBridgeRequest,
                {
                  fetchImpl: options.fetchImpl,
                  timeoutMs: HOST_PROBE_TIMEOUT_MS,
                  signal: callOptions?.signal,
                },
              )) as RemoteGroupHostStatus;
              if (status && status.hostId === input.hostId) {
                matches.push({ bridge, online: status.online });
              }
            } catch {
              // Ignore bridges that do not know this hostId.
            }
          }),
        );
        if (matches.length === 0) {
          throw new DelegationControlError(
            "RUNTIME_UNREACHABLE",
            `Remote peer '${input.hostId}' is not paired on any active Web bridge.`,
            { notStarted: true, peerOffline: true },
          );
        }
        matches.sort((left, right) => Number(right.online) - Number(left.online));
        target = matches[0]!.bridge;
      }
      const payload: PeerGroupMemberBridgeRequest = {
        operation: input.operation,
        hostId: input.hostId,
        timeoutMs,
        input: input.input,
      };
      callOptions?.beforeSend?.();
      return requestBridge(target.endpoint, target.token, PEER_GROUP_MEMBER_BRIDGE_ROUTE, payload, {
        fetchImpl: options.fetchImpl,
        timeoutMs,
        signal: callOptions?.signal,
        diagnose: options.diagnose,
      });
    },
  };
}

function parseFinalResult(raw: unknown): GroupTurnFinalResult | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const text = typeof raw.text === "string" ? raw.text : undefined;
  const commentaryFallback =
    typeof raw.commentaryFallback === "string" ? raw.commentaryFallback : undefined;
  const trailingNoReply = raw.trailingNoReply === true ? true : undefined;
  const generatedImages = parseGeneratedGroupImages(raw.generatedImages);
  if (
    !generatedImages.length &&
    text === undefined &&
    commentaryFallback === undefined &&
    !trailingNoReply
  ) {
    return undefined;
  }
  return {
    ...(text !== undefined ? { text } : {}),
    ...(generatedImages.length ? { generatedImages } : {}),
    ...(commentaryFallback !== undefined ? { commentaryFallback } : {}),
    ...(trailingNoReply !== undefined ? { trailingNoReply } : {}),
  };
}

function parseTurnState(raw: unknown): RemoteGroupTurnState {
  if (!isPlainRecord(raw)) {
    throw new DelegationControlError("INTERNAL_ERROR", "Invalid remote turn state response");
  }
  let turn: RemoteGroupTurnState["turn"];
  if (isPlainRecord(raw.turn) && typeof raw.turn.id === "string" && raw.turn.id.length > 0) {
    const finalResult = parseFinalResult(raw.turn.finalResult);
    turn = {
      id: raw.turn.id,
      status: typeof raw.turn.status === "string" ? raw.turn.status : "inProgress",
      ...(typeof raw.turn.errorMessage === "string" ? { errorMessage: raw.turn.errorMessage } : {}),
      ...(finalResult !== undefined ? { finalResult } : {}),
    };
  }
  return {
    online: raw.online === true,
    ...(raw.threadMissing === true ? { threadMissing: true } : {}),
    busy: raw.busy === true,
    activeTurnId:
      typeof raw.activeTurnId === "string" && raw.activeTurnId.length > 0 ? raw.activeTurnId : null,
    blocked: raw.blocked === true,
    ...(turn !== undefined ? { turn } : {}),
  };
}

function isTerminalTurnStatus(status: string): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "interrupted" ||
    status === "cancelled"
  );
}

function isPeerOfflineError(error: unknown): boolean {
  if (error instanceof DelegationControlError) {
    return error.code === "RUNTIME_UNREACHABLE" || error.code === "UNAUTHORIZED";
  }
  return false;
}

/**
 * Coordinates cross-host remote group members for `GroupRoomHost`:
 * - Routes remote member creation, inspection, config updates, CWD checks, and turns through
 *   the local authenticated Web bridge (never falling back to local Harnesses).
 * - Maintains cached remote busy/blocked/online state and event-driven + fallback-polled
 *   turn completion monitors that survive transient peer disconnects without duplicating work.
 */
export class RemoteGroupMemberCoordinator {
  readonly #members = new Map<string, RemoteMemberRuntimeState>();
  readonly #flights = new Map<string, RemoteActiveFlight>();
  readonly #busyRecoveryTimers = new Map<
    string,
    { timer?: ReturnType<typeof setTimeout> | undefined; attempts: number }
  >();
  readonly #peerOnline = new Map<RemotePeerHostId, boolean>();
  readonly #pollDelaysMs: readonly number[];
  readonly #disconnectTimeoutMs: number;
  readonly #recoveryDelaysMs: readonly number[];
  readonly #busyRecoveryPollMs: number;
  #nextMemberGeneration = 0;
  #nextReadSeq = 0;
  #closed = false;

  constructor(private readonly options: RemoteGroupMemberCoordinatorOptions) {
    this.#pollDelaysMs = options.pollDelaysMs ?? DEFAULT_POLL_DELAYS_MS;
    this.#disconnectTimeoutMs = options.disconnectTimeoutMs ?? DEFAULT_DISCONNECT_TIMEOUT_MS;
    this.#recoveryDelaysMs = options.recoveryDelaysMs ?? DEFAULT_RECOVERY_DELAYS_MS;
    this.#busyRecoveryPollMs = options.busyRecoveryPollMs ?? DEFAULT_BUSY_RECOVERY_POLL_MS;
  }

  close(): void {
    this.#closed = true;
    for (const flight of this.#flights.values()) {
      flight.cancelled = true;
      if (flight.timer !== undefined) clearTimeout(flight.timer);
    }
    for (const entry of this.#busyRecoveryTimers.values()) {
      if (entry.timer !== undefined) clearTimeout(entry.timer);
    }
    this.#flights.clear();
    this.#busyRecoveryTimers.clear();
    this.#members.clear();
    this.#peerOnline.clear();
  }

  trackMember(hostId: RemotePeerHostId, threadId: HostThreadId): string {
    const key = groupMemberThreadKey(hostId, threadId);
    if (!this.#members.has(key)) {
      this.#members.set(key, {
        hostId,
        threadId,
        generation: ++this.#nextMemberGeneration,
        lastReadSeq: 0,
        busy: false,
        activeTurnId: null,
        blocked: false,
      });
    }
    return key;
  }

  untrackMember(threadKey: string): void {
    this.cancelMonitor(threadKey);
    this.#cancelBusyRecovery(threadKey);
    this.#members.delete(threadKey);
  }

  #cancelBusyRecovery(threadKey: string): void {
    const entry = this.#busyRecoveryTimers.get(threadKey);
    if (!entry) return;
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    this.#busyRecoveryTimers.delete(threadKey);
  }

  #scheduleBusyRecovery(threadKey: string, hostId: RemotePeerHostId, threadId: HostThreadId): void {
    const tracked = this.#members.get(threadKey);
    if (this.#closed || this.#flights.has(threadKey) || !tracked) return;
    const existing = this.#busyRecoveryTimers.get(threadKey);
    if (existing?.timer !== undefined) return;
    const entry = existing ?? { attempts: 0 };
    if (entry.attempts >= MAX_BUSY_RECOVERY_POLLS) {
      this.#busyRecoveryTimers.delete(threadKey);
      return;
    }
    this.#busyRecoveryTimers.set(threadKey, entry);
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      const current = this.#members.get(threadKey);
      if (
        this.#closed ||
        this.#flights.has(threadKey) ||
        !current ||
        this.#busyRecoveryTimers.get(threadKey) !== entry
      ) {
        if (this.#busyRecoveryTimers.get(threadKey) === entry) {
          this.#busyRecoveryTimers.delete(threadKey);
        }
        return;
      }
      const memberGeneration = current.generation;
      const readSeq = ++this.#nextReadSeq;
      entry.attempts += 1;
      void this.#fetchTurnState({ hostId, threadId })
        .then((state) => {
          const latest = this.#members.get(threadKey);
          if (
            this.#closed ||
            this.#flights.has(threadKey) ||
            !latest ||
            latest.generation !== memberGeneration ||
            this.#busyRecoveryTimers.get(threadKey) !== entry
          ) {
            if (this.#busyRecoveryTimers.get(threadKey) === entry) {
              this.#busyRecoveryTimers.delete(threadKey);
            }
            return;
          }
          this.#commitTurnState(hostId, latest, state, readSeq);
          if (state.threadMissing) {
            this.#busyRecoveryTimers.delete(threadKey);
            this.options.callbacks.onThreadDeleted(threadKey);
            return;
          }
          if (state.online && !state.busy && state.activeTurnId === null && !state.blocked) {
            this.#busyRecoveryTimers.delete(threadKey);
            this.options.callbacks.onThreadIdle(threadKey);
            return;
          }
          this.#scheduleBusyRecovery(threadKey, hostId, threadId);
        })
        .catch((error) => {
          const latest = this.#members.get(threadKey);
          if (
            this.#closed ||
            this.#flights.has(threadKey) ||
            !latest ||
            latest.generation !== memberGeneration ||
            this.#busyRecoveryTimers.get(threadKey) !== entry
          ) {
            if (this.#busyRecoveryTimers.get(threadKey) === entry) {
              this.#busyRecoveryTimers.delete(threadKey);
            }
            return;
          }
          this.options.callbacks.diagnose(error);
          this.#scheduleBusyRecovery(threadKey, hostId, threadId);
        });
    }, this.#busyRecoveryPollMs);
    entry.timer.unref?.();
  }

  cancelMonitor(threadKey: string): void {
    const flight = this.#flights.get(threadKey);
    if (!flight) return;
    flight.cancelled = true;
    if (flight.timer !== undefined) {
      clearTimeout(flight.timer);
      flight.timer = undefined;
    }
    this.#flights.delete(threadKey);
    const state = this.#members.get(threadKey);
    if (
      state &&
      (state.activeTurnId === flight.turnId ||
        (flight.remoteTurnId !== undefined && state.activeTurnId === flight.remoteTurnId))
    ) {
      state.activeTurnId = null;
      state.busy = false;
    }
  }

  cancelRoomMonitors(roomId: string): void {
    for (const [key, flight] of [...this.#flights.entries()]) {
      if (flight.roomId === roomId) {
        this.cancelMonitor(key);
      }
    }
  }

  activeTurn(threadKey: string): string | null | undefined {
    const flight = this.#flights.get(threadKey);
    if (flight && !flight.cancelled) return flight.turnId;
    const state = this.#members.get(threadKey);
    return state?.activeTurnId ?? (state?.busy ? "remote-busy" : undefined);
  }

  isBlocked(threadKey: string): boolean {
    return this.#members.get(threadKey)?.blocked === true;
  }

  isPeerKnownOffline(hostId: RemotePeerHostId): boolean {
    return this.#peerOnline.get(hostId) === false;
  }

  async getRole(hostId: RemotePeerHostId, roleSlug: string): Promise<AgentRole | null> {
    const raw = await this.options.bridge.call({
      hostId,
      operation: "getRole",
      input: { roleSlug },
    });
    if (!isPlainRecord(raw) || raw.role === null || raw.role === undefined) return null;
    return agentRoleSchema.parse(raw.role);
  }

  async getThread(
    hostId: RemotePeerHostId,
    threadId: HostThreadId,
  ): Promise<RemoteGroupThreadInfo | null> {
    const raw = await this.options.bridge.call({
      hostId,
      operation: "getThread",
      input: { threadId },
    });
    if (!isPlainRecord(raw) || raw.thread === null || raw.thread === undefined) return null;
    const thread = raw.thread;
    if (!isPlainRecord(thread)) return null;
    const parsedThreadId = hostThreadIdSchema.parse(thread.threadId);
    const parsedHarnessId = harnessIdSchema.parse(thread.harnessId);
    const cwd = typeof thread.cwd === "string" && thread.cwd.trim() ? thread.cwd : undefined;
    const roleSnapshot =
      thread.roleSnapshot !== undefined
        ? threadRoleSnapshotSchema.parse(thread.roleSnapshot)
        : undefined;
    this.#peerOnline.set(hostId, true);
    this.trackMember(hostId, parsedThreadId);
    return {
      threadId: parsedThreadId,
      harnessId: parsedHarnessId,
      ...(cwd !== undefined ? { cwd } : {}),
      ...(roleSnapshot !== undefined ? { roleSnapshot } : {}),
    };
  }

  async createThread(input: RemoteNewGroupThread): Promise<{
    threadId: HostThreadId;
    harnessId: HarnessId;
    cwd?: string | undefined;
    projectless?: boolean | undefined;
    roleSnapshot?: ThreadRoleSnapshot | undefined;
  }> {
    const payload: JsonObject = {
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(input.harnessId !== undefined ? { harnessId: input.harnessId } : {}),
      ...(input.roleSlug !== undefined ? { roleSlug: input.roleSlug } : {}),
      ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.thinkingOptionId !== undefined ? { thinkingOptionId: input.thinkingOptionId } : {}),
      ...(input.permissionModeId !== undefined ? { permissionModeId: input.permissionModeId } : {}),
      ...(input.worktree === true ? { worktree: true } : {}),
      ...(input.branch !== undefined ? { branch: input.branch } : {}),
      ...(input.projectlessPrompt !== undefined
        ? { projectlessPrompt: input.projectlessPrompt }
        : {}),
    };
    const raw = await this.options.bridge.call({
      hostId: input.hostId,
      operation: "createThread",
      input: payload,
    });
    if (!isPlainRecord(raw)) {
      throw new DelegationControlError(
        "DELEGATION_FAILED",
        "Remote peer returned an invalid thread creation response",
      );
    }
    const threadId = hostThreadIdSchema.parse(raw.threadId);
    const harnessId = harnessIdSchema.parse(raw.harnessId ?? input.harnessId);
    const cwd = typeof raw.cwd === "string" && raw.cwd.trim() ? raw.cwd : undefined;
    const projectless = raw.projectless === true;
    const roleSnapshot =
      raw.roleSnapshot !== undefined ? threadRoleSnapshotSchema.parse(raw.roleSnapshot) : undefined;
    this.#peerOnline.set(input.hostId, true);
    this.trackMember(input.hostId, threadId);
    return {
      threadId,
      harnessId,
      ...(cwd !== undefined ? { cwd } : {}),
      projectless,
      ...(roleSnapshot !== undefined ? { roleSnapshot } : {}),
    };
  }

  async inspectCwd(hostId: RemotePeerHostId, cwd: string): Promise<GroupsInspectCwdResult> {
    const raw = await this.options.bridge.call({
      hostId,
      operation: "inspectCwd",
      input: { cwd },
    });
    return groupsInspectCwdResultSchema.parse(raw);
  }

  async inspectThread(member: GroupMember): Promise<InspectedGroupMemberThread> {
    if (!member.hostId) {
      throw new DelegationControlError(
        "INVALID_ARGUMENT",
        "Member does not belong to a remote Peer",
      );
    }
    const key = groupMemberThreadKey(member.hostId, member.threadId);
    const trackedBefore = this.#members.get(key);
    const raw = await this.options.bridge.call({
      hostId: member.hostId,
      operation: "inspectMemberConfig",
      input: {
        threadId: member.threadId,
        harnessId: member.harnessId,
        ...(member.cwd !== undefined ? { cwd: member.cwd } : {}),
        kind: "thread",
      },
    });
    if (!isPlainRecord(raw)) {
      return { error: "Unable to inspect remote member Thread" };
    }
    if (!this.#closed) {
      const current = this.#members.get(key);
      if (trackedBefore === undefined || current?.generation === trackedBefore.generation) {
        this.#peerOnline.set(member.hostId, true);
        if (current === undefined) {
          this.trackMember(member.hostId, member.threadId);
        }
      }
    }
    return raw as unknown as InspectedGroupMemberThread;
  }

  async inspectHarness(
    hostId: RemotePeerHostId,
    harnessId: HarnessId,
    cwd?: string,
  ): Promise<HarnessInspection> {
    const raw = await this.options.bridge.call({
      hostId,
      operation: "inspectMemberConfig",
      input: {
        harnessId,
        ...(cwd !== undefined ? { cwd } : {}),
        kind: "harness",
      },
    });
    return harnessInspectionSchema.parse(raw);
  }

  async selectModel(
    hostId: RemotePeerHostId,
    threadId: HostThreadId,
    model: HarnessModelRef,
  ): Promise<HarnessConfigurationState> {
    const raw = await this.options.bridge.call({
      hostId,
      operation: "updateMemberConfig",
      input: { threadId, model: model as unknown as JsonObject },
    });
    return harnessConfigurationStateSchema.parse(raw);
  }

  async selectThinking(
    hostId: RemotePeerHostId,
    threadId: HostThreadId,
    thinkingOptionId: string,
  ): Promise<HarnessConfigurationState> {
    const raw = await this.options.bridge.call({
      hostId,
      operation: "updateMemberConfig",
      input: { threadId, thinkingOptionId },
    });
    return harnessConfigurationStateSchema.parse(raw);
  }

  async selectPermissionMode(
    hostId: RemotePeerHostId,
    threadId: HostThreadId,
    permissionModeId: string,
  ): Promise<HarnessConfigurationState> {
    const raw = await this.options.bridge.call({
      hostId,
      operation: "updateMemberConfig",
      input: { threadId, permissionModeId },
    });
    return harnessConfigurationStateSchema.parse(raw);
  }

  async inspectMemberUsage(member: GroupMember): Promise<InspectedGroupMemberUsage> {
    if (!member.hostId) {
      throw new DelegationControlError(
        "INVALID_ARGUMENT",
        "Member does not belong to a remote Peer",
      );
    }
    const raw = await this.options.bridge.call({
      hostId: member.hostId,
      operation: "inspectMemberUsage",
      input: {
        threadId: member.threadId,
        harnessId: member.harnessId,
      },
    });
    if (!isPlainRecord(raw)) {
      return { usage: null, error: "Unable to inspect remote member usage" };
    }
    const usage =
      raw.usage === null || raw.usage === undefined
        ? null
        : threadUsageSnapshotSchema.parse(raw.usage);
    return {
      usage,
      ...(typeof raw.compactSupported === "boolean"
        ? { compactSupported: raw.compactSupported }
        : {}),
      ...(typeof raw.running === "boolean" ? { running: raw.running } : {}),
      ...(typeof raw.error === "string" && raw.error.trim().length > 0 ? { error: raw.error } : {}),
    };
  }

  async compactMember(member: GroupMember): Promise<CompactGroupMemberOutcome> {
    if (!member.hostId) {
      throw new DelegationControlError(
        "INVALID_ARGUMENT",
        "Member does not belong to a remote Peer",
      );
    }
    const raw = await this.options.bridge.call({
      hostId: member.hostId,
      operation: "compactMember",
      input: {
        threadId: member.threadId,
        harnessId: member.harnessId,
      },
    });
    if (!isPlainRecord(raw)) {
      throw new DelegationControlError("DELEGATION_FAILED", "Unable to compact remote member");
    }
    return {
      accepted: raw.accepted !== false,
      ...(typeof raw.turnId === "string" && raw.turnId.trim().length > 0
        ? { turnId: raw.turnId }
        : {}),
    };
  }

  async interruptTurn(member: GroupMember, turnId: string) {
    const { hostId, threadId } = member;
    if (!hostId) return;
    const key = groupMemberThreadKey(hostId, threadId);
    const flight = this.#flights.get(key);
    if (!flight) this.#scheduleBusyRecovery(key, hostId, threadId);
    if (flight && flight.turnId !== turnId) return;
    const expectedTurnId = flight ? flight.remoteTurnId : turnId;
    if (!expectedTurnId || expectedTurnId === "remote-busy") return;
    await this.options.bridge.call({
      hostId,
      operation: "interruptTurn",
      input: { threadId, expectedTurnId },
    });
  }

  async steerTurn(
    member: GroupMember,
    turnId: string,
    context: string,
    imagePaths: readonly string[],
    beforeSend: () => void = () => {},
  ) {
    const flight = this.#flights.get(groupMemberThreadKey(member.hostId, member.threadId));
    if (
      !flight ||
      !this.#flightStillValid(flight) ||
      flight.turnId !== turnId ||
      !flight.remoteTurnId ||
      flight.steering ||
      imagePaths.length > 0
    )
      return false;
    const expectedTurnId = flight.remoteTurnId;
    const { bridge } = this.options;
    if (!bridge.checksBeforeSend) beforeSend();
    flight.steering = bridge
      .call(
        {
          hostId: flight.hostId,
          operation: "steerTurn",
          input: {
            threadId: member.threadId,
            harnessId: member.harnessId,
            expectedTurnId,
            context,
            clientUserMessageId: "group-steer:" + randomUUID(),
          },
        },
        bridge.checksBeforeSend ? { beforeSend } : undefined,
      )
      .then((raw) => {
        if (!isPlainRecord(raw) || raw.turnId !== expectedTurnId || typeof raw.digest !== "string")
          return false;
        (flight.groupSteerDigests ??= []).push(raw.digest);
        return true;
      });
    try {
      return await flight.steering;
    } catch (error) {
      if (
        error instanceof DelegationControlError &&
        error.code === "RUNTIME_UNREACHABLE" &&
        error.details?.notStarted !== true &&
        error.details?.peerOffline !== true
      )
        return "unconfirmed" as const;
      throw error;
    } finally {
      delete flight.steering;
    }
  }

  async #fetchTurnState(input: {
    groupSteerDigests?: string[] | undefined;
    hostId: RemotePeerHostId;
    threadId: HostThreadId;
    turnId?: string | undefined;
    clientUserMessageId?: string | undefined;
  }): Promise<RemoteGroupTurnState> {
    const raw = await this.options.bridge.call({
      hostId: input.hostId,
      operation: "readTurnState",
      input: {
        ...(input.groupSteerDigests ? { groupSteerDigests: input.groupSteerDigests } : {}),
        threadId: input.threadId,
        ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
        ...(input.clientUserMessageId !== undefined
          ? { clientUserMessageId: input.clientUserMessageId }
          : {}),
      },
    });
    return parseTurnState(raw);
  }

  #commitTurnState(
    hostId: RemotePeerHostId,
    memberState: RemoteMemberRuntimeState,
    parsed: RemoteGroupTurnState,
    readSeq?: number,
  ): boolean {
    if (readSeq !== undefined && readSeq < memberState.lastReadSeq) {
      return false;
    }
    if (readSeq !== undefined) {
      memberState.lastReadSeq = readSeq;
    } else {
      memberState.lastReadSeq = ++this.#nextReadSeq;
    }
    this.#peerOnline.set(hostId, parsed.online);
    memberState.busy = parsed.busy;
    memberState.activeTurnId = parsed.activeTurnId;
    memberState.blocked = parsed.blocked;
    return true;
  }

  async readTurnState(input: {
    hostId: RemotePeerHostId;
    threadId: HostThreadId;
    turnId?: string | undefined;
    clientUserMessageId?: string | undefined;
  }): Promise<RemoteGroupTurnState> {
    const key = groupMemberThreadKey(input.hostId, input.threadId);
    const trackedBefore = this.#members.get(key);
    const readSeq = ++this.#nextReadSeq;
    const parsed = await this.#fetchTurnState(input);
    if (!this.#closed) {
      const current = this.#members.get(key);
      if (trackedBefore === undefined) {
        const state = current ?? this.#members.get(this.trackMember(input.hostId, input.threadId));
        if (state) this.#commitTurnState(input.hostId, state, parsed, readSeq);
      } else if (current && current.generation === trackedBefore.generation) {
        this.#commitTurnState(input.hostId, current, parsed, readSeq);
      }
    }
    return parsed;
  }

  async startTurn(input: {
    hostId: RemotePeerHostId;
    threadId: HostThreadId;
    roomId: string;
    memberId: string;
    context: string;
    claimWake: () => boolean;
    imagePaths?: readonly string[] | undefined;
    unreadFile?: GroupUnreadFile | undefined;
  }): Promise<string | null> {
    const threadKey = this.trackMember(input.hostId, input.threadId);
    const memberGeneration = this.#members.get(threadKey)!.generation;
    const clientUserMessageId = `${GROUP_WAKE_MESSAGE_PREFIX}${randomUUID()}`;

    // Pre-flight check on the remote Peer before crossing the claim boundary so offline/busy/missing
    // states never fall back locally or falsely consume wakes.
    let preflight: RemoteGroupTurnState;
    try {
      preflight = await this.readTurnState({
        hostId: input.hostId,
        threadId: input.threadId,
      });
    } catch (error) {
      if (isPeerOfflineError(error)) {
        if (!this.#closed && this.#members.get(threadKey)?.generation === memberGeneration) {
          this.#peerOnline.set(input.hostId, false);
        }
        throw new DelegationControlError(
          "RUNTIME_UNREACHABLE",
          error instanceof Error ? error.message : `Remote peer '${input.hostId}' is offline`,
          { notStarted: true, peerOffline: true },
        );
      }
      throw error;
    }

    if (!preflight.online) {
      if (!this.#closed && this.#members.get(threadKey)?.generation === memberGeneration) {
        this.#peerOnline.set(input.hostId, false);
      }
      throw new DelegationControlError(
        "RUNTIME_UNREACHABLE",
        `Remote peer '${input.hostId}' is offline; message could not be delivered.`,
        { notStarted: true, peerOffline: true },
      );
    }
    if (preflight.threadMissing) {
      throw new DelegationControlError(
        "THREAD_NOT_FOUND",
        "Member Thread no longer exists on the remote Peer.",
        { notStarted: true },
      );
    }
    if (preflight.busy || preflight.activeTurnId !== null) {
      this.#scheduleBusyRecovery(threadKey, input.hostId, input.threadId);
      throw new DelegationControlError("THREAD_BUSY", "Remote member Thread is busy.", {
        notStarted: true,
      });
    }
    if (preflight.blocked) {
      this.#scheduleBusyRecovery(threadKey, input.hostId, input.threadId);
      throw new DelegationControlError(
        "THREAD_BUSY",
        "Remote member Thread is waiting for user approval or input.",
        { notStarted: true, blocked: true },
      );
    }
    this.#cancelBusyRecovery(threadKey);

    const { bridge, callbacks } = this.options;
    const context = await deliverGroupUnreadFile(bridge, input, callbacks.diagnose);
    if (!input.claimWake()) {
      throw new GroupWakeSuperseded();
    }

    let remoteTurnId: string | undefined;
    let acceptedWithoutTurnId = false;
    try {
      const raw = await this.options.bridge.call({
        hostId: input.hostId,
        operation: "startTurn",
        input: {
          threadId: input.threadId,
          context,
          clientUserMessageId,
          ...(input.imagePaths && input.imagePaths.length > 0
            ? { imagePaths: [...input.imagePaths] }
            : {}),
        },
      });
      if (isPlainRecord(raw) && typeof raw.turnId === "string" && raw.turnId.length > 0) {
        remoteTurnId = raw.turnId;
      } else if (isPlainRecord(raw) && raw.accepted === true) {
        acceptedWithoutTurnId = true;
      } else {
        throw new DelegationControlError(
          "DELEGATION_FAILED",
          "Remote peer did not confirm a Turn ID",
        );
      }
    } catch (error) {
      // If the send failed with an outcome-unknown network/timeout error after crossing claimWake,
      // probe the remote Peer over a bounded recovery window with our idempotent clientUserMessageId
      // before surfacing the failure (never resending with a new ID).
      if (
        error instanceof DelegationControlError &&
        error.code === "RUNTIME_UNREACHABLE" &&
        error.details?.notStarted !== true &&
        error.details?.peerOffline !== true
      ) {
        for (const waitMs of this.#recoveryDelaysMs) {
          if (this.#closed || this.#members.get(threadKey)?.generation !== memberGeneration) break;
          await delayMs(waitMs);
          if (this.#closed || this.#members.get(threadKey)?.generation !== memberGeneration) break;
          try {
            const recovered = await this.#fetchTurnState({
              hostId: input.hostId,
              threadId: input.threadId,
              clientUserMessageId,
            });
            const current = this.#members.get(threadKey);
            if (!this.#closed && current && current.generation === memberGeneration) {
              this.#commitTurnState(input.hostId, current, recovered);
            }
            if (recovered.turn?.id) {
              remoteTurnId = recovered.turn.id;
              break;
            }
          } catch {
            // Keep probing through the bounded recovery window.
          }
        }
      }
      if (!remoteTurnId) throw error;
    }

    if (acceptedWithoutTurnId && !remoteTurnId) {
      // Peer confirmed acceptance (e.g. legacy attachment prompt without turnId). Probe briefly
      // to resolve the native Turn ID, but keep monitoring by clientUserMessageId even if the
      // peer drops before returning it so an accepted remote Turn is never dropped.
      for (const waitMs of this.#recoveryDelaysMs) {
        if (this.#closed || this.#members.get(threadKey)?.generation !== memberGeneration) break;
        await delayMs(waitMs);
        if (this.#closed || this.#members.get(threadKey)?.generation !== memberGeneration) break;
        try {
          const recovered = await this.#fetchTurnState({
            hostId: input.hostId,
            threadId: input.threadId,
            clientUserMessageId,
          });
          const current = this.#members.get(threadKey);
          if (!this.#closed && current && current.generation === memberGeneration) {
            this.#commitTurnState(input.hostId, current, recovered);
          }
          if (recovered.turn?.id) {
            remoteTurnId = recovered.turn.id;
            break;
          }
        } catch {
          // Keep monitoring via the flight loop if the peer is momentarily unreachable.
        }
      }
    }

    const coordinatorTurnId = remoteTurnId ?? `pending:${clientUserMessageId}`;
    const memberState = this.#members.get(threadKey);
    if (!this.#closed && memberState && memberState.generation === memberGeneration) {
      memberState.busy = true;
      memberState.activeTurnId = coordinatorTurnId;
      this.#startFlightMonitor({
        threadKey,
        hostId: input.hostId,
        threadId: input.threadId,
        memberGeneration,
        roomId: input.roomId,
        memberId: input.memberId,
        turnId: coordinatorTurnId,
        ...(remoteTurnId !== undefined ? { remoteTurnId } : {}),
        clientUserMessageId,
      });
    }
    return coordinatorTurnId;
  }

  #startFlightMonitor(input: {
    threadKey: string;
    hostId: RemotePeerHostId;
    threadId: HostThreadId;
    memberGeneration: number;
    roomId: string;
    memberId: string;
    turnId: string;
    remoteTurnId?: string | undefined;
    clientUserMessageId: string;
  }): void {
    this.cancelMonitor(input.threadKey);
    this.#cancelBusyRecovery(input.threadKey);
    const flight: RemoteActiveFlight = {
      ...input,
      pollAttempt: 0,
      missingTurnRetries: 0,
      polling: false,
      pollAgain: false,
      cancelled: false,
    };
    this.#flights.set(input.threadKey, flight);
    this.#scheduleFlightPoll(flight, this.#pollDelaysMs[0] ?? 300);
  }

  #scheduleFlightPoll(flight: RemoteActiveFlight, delayMs: number): void {
    if (this.#closed || flight.cancelled) return;
    if (flight.timer !== undefined) clearTimeout(flight.timer);
    flight.timer = setTimeout(() => {
      flight.timer = undefined;
      void this.#pollFlight(flight);
    }, delayMs);
    flight.timer.unref?.();
  }

  #nextPollDelay(attempt: number): number {
    const index = Math.min(attempt, this.#pollDelaysMs.length - 1);
    return this.#pollDelaysMs[index] ?? 2_000;
  }

  #triggerImmediateFlightPoll(flight: RemoteActiveFlight): void {
    if (this.#closed || flight.cancelled) return;
    flight.pollAttempt = 0;
    if (flight.timer !== undefined) {
      clearTimeout(flight.timer);
      flight.timer = undefined;
    }
    if (flight.polling) {
      flight.pollAgain = true;
      return;
    }
    void this.#pollFlight(flight);
  }

  #finishFlight(
    flight: RemoteActiveFlight,
    finalResult: GroupTurnFinalResult | undefined,
    details: GroupTurnCompletionDetails,
  ): void {
    if (flight.cancelled) return;
    flight.cancelled = true;
    if (flight.timer !== undefined) {
      clearTimeout(flight.timer);
      flight.timer = undefined;
    }
    if (this.#flights.get(flight.threadKey) === flight) {
      this.#flights.delete(flight.threadKey);
    }
    const state = this.#members.get(flight.threadKey);
    if (
      state &&
      state.generation === flight.memberGeneration &&
      (state.activeTurnId === flight.turnId ||
        (flight.remoteTurnId !== undefined && state.activeTurnId === flight.remoteTurnId))
    ) {
      state.activeTurnId = null;
      state.busy = false;
    }
    this.options.callbacks.onTurnCompleted(flight.threadKey, flight.turnId, finalResult, details);
  }

  #flightStillValid(flight: RemoteActiveFlight): RemoteMemberRuntimeState | undefined {
    if (this.#closed || flight.cancelled) return undefined;
    if (this.#flights.get(flight.threadKey) !== flight) return undefined;
    const member = this.#members.get(flight.threadKey);
    if (!member || member.generation !== flight.memberGeneration) return undefined;
    return member;
  }

  async #pollFlight(flight: RemoteActiveFlight): Promise<void> {
    if (!this.#flightStillValid(flight)) return;
    if (flight.polling) {
      flight.pollAgain = true;
      return;
    }
    flight.polling = true;
    try {
      do {
        flight.pollAgain = false;
        if (!this.#flightStillValid(flight)) return;
        let state: RemoteGroupTurnState;
        try {
          const before = flight.groupSteerDigests?.length ?? 0;
          state = await this.#fetchTurnState({
            groupSteerDigests: flight.groupSteerDigests,
            hostId: flight.hostId,
            threadId: flight.threadId,
            ...(flight.remoteTurnId !== undefined ? { turnId: flight.remoteTurnId } : {}),
            clientUserMessageId: flight.clientUserMessageId,
          });
          if (flight.steering) await flight.steering.catch(() => false);
          // A racing terminal snapshot may have classified the new user input as private.
          if ((flight.groupSteerDigests?.length ?? 0) !== before) {
            flight.pollAgain = true;
            continue;
          }
        } catch (error) {
          if (!this.#flightStillValid(flight)) return;
          if (isPeerOfflineError(error)) {
            this.#peerOnline.set(flight.hostId, false);
            const nowMs = Date.now();
            flight.disconnectedSinceMs ??= nowMs;
            if (nowMs - flight.disconnectedSinceMs >= this.#disconnectTimeoutMs) {
              this.#finishFlight(flight, undefined, {
                status: "failed",
                errorMessage: "Remote peer disconnected while waiting for reply",
              });
              return;
            }
            const delay = this.#nextPollDelay(flight.pollAttempt++);
            this.#scheduleFlightPoll(flight, delay);
            return;
          }
          this.options.callbacks.diagnose(error);
          this.#finishFlight(flight, undefined, {
            status: "failed",
            errorMessage: error instanceof Error ? error.message : "Remote peer poll failed",
          });
          return;
        }
        const memberState = this.#flightStillValid(flight);
        if (!memberState) return;
        this.#commitTurnState(flight.hostId, memberState, state);
        if (!state.online) {
          const nowMs = Date.now();
          flight.disconnectedSinceMs ??= nowMs;
          if (nowMs - flight.disconnectedSinceMs >= this.#disconnectTimeoutMs) {
            this.#finishFlight(flight, undefined, {
              status: "failed",
              errorMessage: "Remote peer disconnected while waiting for reply",
            });
            return;
          }
          const delay = this.#nextPollDelay(flight.pollAttempt++);
          this.#scheduleFlightPoll(flight, delay);
          return;
        }
        flight.disconnectedSinceMs = undefined;
        if (state.turn?.id && flight.remoteTurnId === undefined) {
          flight.remoteTurnId = state.turn.id;
        }
        if (state.threadMissing) {
          this.#finishFlight(flight, undefined, {
            status: "failed",
            errorMessage: "Member Thread was deleted or is unavailable on the remote Peer",
          });
          return;
        }
        if (state.turn && isTerminalTurnStatus(state.turn.status)) {
          this.#finishFlight(flight, state.turn.finalResult, {
            status: state.turn.status,
            ...(state.turn.errorMessage !== undefined
              ? { errorMessage: state.turn.errorMessage }
              : {}),
          });
          return;
        }
        if (!state.turn && !state.busy && state.activeTurnId === null) {
          flight.missingTurnRetries++;
          if (flight.missingTurnRetries > MAX_MISSING_TURN_RETRIES) {
            this.#finishFlight(flight, undefined, { status: "interrupted" });
            return;
          }
        } else {
          flight.missingTurnRetries = 0;
        }
        if (!flight.pollAgain) {
          const delay = this.#nextPollDelay(flight.pollAttempt++);
          this.#scheduleFlightPoll(flight, delay);
        }
      } while (flight.pollAgain && Boolean(this.#flightStillValid(flight)));
    } finally {
      flight.polling = false;
    }
  }

  #resyncTrackedMember(threadKey: string, tracked: RemoteMemberRuntimeState): void {
    const memberGeneration = tracked.generation;
    const { hostId, threadId } = tracked;
    const readSeq = ++this.#nextReadSeq;
    void this.#fetchTurnState({ hostId, threadId })
      .then((state) => {
        const current = this.#members.get(threadKey);
        if (
          this.#closed ||
          !current ||
          current.generation !== memberGeneration ||
          this.#flights.has(threadKey)
        ) {
          return;
        }
        if (!this.#commitTurnState(hostId, current, state, readSeq)) {
          return;
        }
        if (state.threadMissing) {
          this.#cancelBusyRecovery(threadKey);
          this.options.callbacks.onThreadDeleted(threadKey);
          return;
        }
        if (state.online && !state.busy && state.activeTurnId === null && !state.blocked) {
          this.#cancelBusyRecovery(threadKey);
          this.options.callbacks.onThreadIdle(threadKey);
        }
      })
      .catch((error) => this.options.callbacks.diagnose(error));
  }

  #handleHostOnlineNudge(hostId: RemotePeerHostId): void {
    this.#peerOnline.set(hostId, true);
    for (const flight of [...this.#flights.values()]) {
      if (flight.hostId === hostId) {
        flight.disconnectedSinceMs = undefined;
        this.#triggerImmediateFlightPoll(flight);
      }
    }
    for (const [key, state] of this.#members) {
      if (state.hostId !== hostId || this.#flights.has(key)) continue;
      if (state.blocked) {
        // Re-verify blocked state from the Peer instead of clearing or retaining stale blocked=true.
        this.#resyncTrackedMember(key, state);
      } else {
        state.busy = false;
        state.activeTurnId = null;
        this.options.callbacks.onThreadIdle(key);
      }
    }
  }

  observeRemotePeerEvent(params: PeerWatchNudgeParams): void {
    if (this.#closed) return;
    const { hostId, threadId, event } = params;
    if (event === "offline") {
      this.#peerOnline.set(hostId, false);
      for (const flight of this.#flights.values()) {
        if (flight.hostId === hostId) {
          flight.disconnectedSinceMs ??= Date.now();
        }
      }
      this.options.callbacks.onPeerStateChanged?.(hostId);
      return;
    }
    if (event === "online") {
      this.#handleHostOnlineNudge(hostId);
      this.options.callbacks.onPeerStateChanged?.(hostId);
      return;
    }
    if (threadId === undefined) {
      this.#handleHostOnlineNudge(hostId);
      return;
    }
    const threadKey = groupMemberThreadKey(hostId, threadId);
    if (event === "compacted") {
      this.options.callbacks.onThreadCompacted(threadKey);
      return;
    }
    if (event === "deleted") {
      const flight = this.#flights.get(threadKey);
      if (flight) {
        this.#finishFlight(flight, undefined, {
          status: "failed",
          errorMessage: "Member Thread was deleted on the remote Peer",
        });
      }
      this.options.callbacks.onThreadDeleted(threadKey);
      return;
    }
    const flight = this.#flights.get(threadKey);
    if (flight) {
      this.#triggerImmediateFlightPoll(flight);
      return;
    }
    const tracked = this.#members.get(threadKey);
    if (!tracked) return;
    this.#resyncTrackedMember(threadKey, tracked);
  }
}
