import { createHash, randomUUID } from "node:crypto";
import path from "node:path";

import type {
  HarnessAdapter,
  HarnessModelRef,
  HarnessSession,
  HarnessSessionState,
  HarnessThinkingOptionId,
} from "@codexhost/harness-adapter";
import type { StoredDelegationRecordV1, StoredThreadRecordV1 } from "@codexhost/mapping-store";
import {
  encodeExternalTransportSelection,
  transportModelIdForHarness,
  type ExternalHarnessId,
  type ExternalThreadRpcError,
  type JsonObject,
  type RoutedHarnessId,
} from "@codexhost/protocol-core";
import {
  harnessIdSchema,
  harnessModelRefSchema,
  harnessPermissionModeIdSchema,
  hostThreadIdSchema,
  hostTurnIdSchema,
  harnessThinkingOptionIdSchema,
  roleSlugSchema,
  type AgentRole,
  type HarnessDelegationDefault,
  type HarnessModelCatalog,
} from "@codexhost/shared-contracts";

import {
  AUTOMATIC_THREAD_DELIVERY,
  DELEGATION_THREAD_ID_ENV,
  DelegationControlError,
  type DelegationConfigurationResult,
  type DelegationPendingQuestion,
  type DelegationStartInput,
  type DelegationStartResult,
  type DelegationThreadListResult,
  type DelegationThreadSnapshot,
  type HarnessInspectInput,
  type HarnessInspectResult,
  type HarnessListResult,
  type ThreadCancelInput,
  type ThreadCancelResult,
  type ThreadRenameInput,
  type ThreadRenameResult,
  type ThreadListInput,
  type ThreadReadInput,
  type ThreadSendInput,
  type ThreadSendResult,
  type ThreadWaitInput,
} from "./delegation-types.js";
import {
  exportDelegationThread,
  validateThreadExportInput,
  type ThreadExportInput,
  type ThreadExportResult,
} from "./delegation-thread-export.js";
import { threadDelegationEnvironment } from "./bearer-token.js";
import { resolveDelegationConfiguration } from "./delegation-configuration.js";
import { resolveDelegationModelArgument } from "./delegation-model-argument.js";
import { normalizeStoredSelection } from "./stored-model-ref.js";
import { isPeerOrigin, isSyntheticOrigin, originClientName } from "./external-client-origin.js";
import { delegationTitle } from "./delegation-title.js";
import { projectDelegationThreadSnapshot, validateReadOptions } from "./delegation-snapshot.js";
import { ownTurns } from "./external-thread-side-chat.js";
import {
  createExternalThreadRecordInput,
  externalThreadValue,
  type ExternalThreadRepository,
} from "./external-thread-repository.js";
import type { ExternalThread, ExternalThreadRuntime } from "./external-thread-runtime.js";
import { sanitizeHostDiagnosticText } from "./host-diagnostic.js";
import { startWithDelegationWorktree } from "./delegation-worktree.js";
import type { DelegatedParentProjectInput } from "./delegation-project.js";
import { roleThreadStartup, threadRoleFields } from "./role-threads.js";
import type { RoleStore } from "./role-store.js";

type ResolvedStart = DelegationStartInput & { harnessId: RoutedHarnessId };

const IMPLICIT_DEDUPLICATION_MS = 30_000;
/**
 * Wait budget for a deferred-identity external Harness to persist its native
 * Session reference after cold-starting (process spawn + ACP initialize +
 * session/new + model/thinking/mode configuration). Aligns with ACP adapters'
 * 30 s command timeout so cold starts do not abort prematurely at 10 s.
 */
export const DEFAULT_NATIVE_REF_TIMEOUT_MS = 30_000;

type ParentMetadata = {
  cwd?: string;
  title?: string;
  projectId?: string;
  projectless?: boolean;
};
type ResolveDelegatedProject = (input: {
  parentThreadId: string;
  parent: DelegatedParentProjectInput;
  selectedCwd: string;
}) => Promise<string | undefined>;
type ReadSharedParent = (
  threadId: string,
) => Promise<(ParentMetadata & { harnessId: RoutedHarnessId }) | null>;
type ReadDelegationDefault = (
  harnessId: RoutedHarnessId,
) => Promise<HarnessDelegationDefault | undefined>;
type ResolveOfficialConfiguration = (
  model: HarnessModelRef | undefined,
  inspected?: HarnessInspectResult,
) => ReturnType<typeof resolveDelegationConfiguration>;

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/** Surfaces an External Thread RPC failure to control-plane callers unchanged. */
export function externalThreadError(
  error: ExternalThreadRpcError,
  details?: { notStarted: true },
): DelegationControlError {
  const diagnostic = error.diagnostic
    ? sanitizeHostDiagnosticText(error.diagnostic, 800)
    : undefined;
  return new DelegationControlError("INTERNAL_ERROR", error.message, {
    externalThreadCode: error.code,
    ...(diagnostic ? { externalThreadDiagnostic: diagnostic } : {}),
    ...details,
  });
}

function terminal(status: DelegationThreadSnapshot["status"]): boolean {
  return status === "completed" || status === "failed" || status === "interrupted";
}

const MAX_REQUEST_DIGEST_CACHE = 500;

function taskDigest(
  input: Pick<
    DelegationStartInput,
    "task" | "thinkingOptionId" | "roleSlug" | "permissionModeId"
  > & {
    cwd: string;
    model: HarnessModelRef | undefined;
  },
): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        task: input.task,
        ...(input.roleSlug ? { roleSlug: input.roleSlug } : {}),
        ...(input.permissionModeId ? { permissionModeId: input.permissionModeId } : {}),
        cwd: path.resolve(input.cwd),
        model: input.model ? [input.model.id, input.model.serviceTier ?? null] : null,
        thinkingOptionId: input.thinkingOptionId ?? null,
      }),
    )
    .digest("hex");
}

function rawRequestDigest(
  input: Pick<
    DelegationStartInput,
    "task" | "thinkingOptionId" | "roleSlug" | "model" | "permissionModeId"
  > & {
    cwd: string;
  },
): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        raw: true,
        task: input.task,
        ...(input.roleSlug ? { roleSlug: input.roleSlug } : {}),
        ...(input.permissionModeId ? { permissionModeId: input.permissionModeId } : {}),
        cwd: path.resolve(input.cwd),
        model:
          input.model === undefined
            ? null
            : typeof input.model === "string"
              ? input.model
              : [input.model.id, input.model.serviceTier ?? null],
        thinkingOptionId: input.thinkingOptionId ?? null,
      }),
    )
    .digest("hex");
}

function statusFromTurns(
  turns: readonly JsonObject[],
  busy: boolean,
): StoredDelegationRecordV1["status"] {
  if (busy) return "running";
  const last = turns.at(-1);
  if (last?.status === "failed") return "failed";
  if (last?.status === "interrupted") return "interrupted";
  return last ? "completed" : "creating";
}

function statusFromThread(
  thread: ExternalThread,
  busy: boolean,
): StoredDelegationRecordV1["status"] {
  return statusFromTurns(thread.turns, busy);
}

function validateStart(input: DelegationStartInput): void {
  if (
    input.thinkingOptionId !== undefined &&
    !harnessThinkingOptionIdSchema.safeParse(input.thinkingOptionId).success
  )
    throw new DelegationControlError("INVALID_ARGUMENT", "Thinking option ID is invalid");
  if (
    input.permissionModeId !== undefined &&
    !harnessPermissionModeIdSchema.safeParse(input.permissionModeId).success
  )
    throw new DelegationControlError("INVALID_ARGUMENT", "Permission mode ID is invalid");
  if (typeof input.task !== "string" || !input.task.trim())
    throw new DelegationControlError("INVALID_ARGUMENT", "Task must not be empty");
  if (
    input.taskName !== undefined &&
    (typeof input.taskName !== "string" || !input.taskName.trim() || input.taskName.length > 120)
  ) {
    throw new DelegationControlError(
      "INVALID_ARGUMENT",
      "Task name must contain 1 to 120 characters",
    );
  }
  if (input.cwd !== undefined && (typeof input.cwd !== "string" || !input.cwd.trim()))
    throw new DelegationControlError("INVALID_ARGUMENT", "cwd must not be empty");
  if (
    input.requestId !== undefined &&
    (typeof input.requestId !== "string" || !input.requestId.trim())
  ) {
    throw new DelegationControlError("INVALID_ARGUMENT", "Request ID must not be empty");
  }
}

/** Apply an unverified preference separately so unrelated open failures are never retried. */
async function applySavedThinking(
  adapter: HarnessAdapter,
  session: HarnessSession,
  requestedModel: HarnessModelRef | undefined,
  id: HarnessThinkingOptionId,
) {
  const state = session.initialState;
  if (id === state.effectiveThinkingOptionId) return id;
  if (!session.capabilities.configuration.selectThinkingOption) return undefined;
  const model = state.effectiveModel ?? requestedModel;
  const options = state.availableThinkingOptions;
  let thinkingOptionId: HarnessThinkingOptionId | undefined;
  try {
    const catalog =
      model && options
        ? {
            models: [
              {
                ref: model,
                label: state.resolvedModelLabel ?? model.id,
                supportedThinkingOptionIds: options.map(({ id }) => id),
              },
            ],
            thinkingOptions: options,
            thinkingOptionsScope: "activeModel" as const,
          }
        : session.modelCatalog?.();
    const normalized = await normalizeStoredSelection(
      { model, thinkingOptionId: id },
      catalog,
      adapter.harnessId,
      adapter,
      false,
      "unknown",
    );
    thinkingOptionId = normalized.thinkingOptionId;
  } catch {
    return undefined;
  }
  if (!thinkingOptionId || (options && !options.some((option) => option.id === thinkingOptionId)))
    return undefined;
  if (thinkingOptionId === state.effectiveThinkingOptionId) return thinkingOptionId;
  const result = await session.execute({ type: "thinking.select", thinkingOptionId });
  if (result.ok) return thinkingOptionId;
  // Unsupported saved defaults leave the native selection and user preferences intact;
  // propagate authentication, protocol, and transport failures verbatim.
  if (result.error.code === "invalidRequest" || result.error.code === "unsupported") {
    return undefined;
  }
  throw new DelegationControlError("DELEGATION_FAILED", result.error.message);
}

export class HarnessDelegationCoordinator {
  readonly #adapters: Map<ExternalHarnessId, HarnessAdapter>;
  readonly #environment: NodeJS.ProcessEnv;
  readonly #externalRuntime: ExternalThreadRuntime;
  readonly #repository: ExternalThreadRepository;
  readonly #registerExternalThread: (input: {
    record: StoredThreadRecordV1;
    session: HarnessSession;
    sessionId: string;
    thread: JsonObject;
    turns: JsonObject[];
    requestedModel?: HarnessModelRef;
    requestedThinkingOptionId?: HarnessThinkingOptionId;
    restoredState?: HarnessSessionState;
  }) => ExternalThread;
  readonly #startExternalTurn: (
    thread: ExternalThread,
    text: string,
    turnId: string,
    sourceHostId?: string,
    automaticDelivery?: boolean,
  ) => Promise<void>;
  readonly #steerExternalTurn: (
    thread: ExternalThread,
    text: string,
    sourceHostId?: string,
    automaticDelivery?: boolean,
  ) => Promise<string>;
  readonly #notifyThreadStarted: (thread: JsonObject) => Promise<void>;
  readonly #notifyThreadRenamed: ((threadId: string, title: string) => Promise<void>) | undefined;
  readonly #notifyTreeChanged: (threadId: string) => void;
  readonly #notifyThreadRemoved: ((threadId: string) => void) | undefined;
  readonly #readDelegationDefault: ReadDelegationDefault | undefined;
  readonly #roles: Pick<RoleStore, "get"> | undefined;
  readonly #inspectOfficial: (input: HarnessInspectInput) => Promise<HarnessInspectResult>;
  readonly #readOfficial: (input: ThreadReadInput) => Promise<DelegationThreadSnapshot>;
  readonly #exportOfficial: ((input: ThreadExportInput) => Promise<ThreadExportResult>) | undefined;
  readonly #sendOfficial: (input: ThreadSendInput) => Promise<ThreadSendResult>;
  readonly #cancelOfficial: (input: ThreadCancelInput) => Promise<ThreadCancelResult>;
  readonly #renameOfficial: ((input: ThreadRenameInput) => Promise<ThreadRenameResult>) | undefined;
  readonly #startOfficial: (
    input: ResolvedStart & { parentThreadId: string; cwd: string; title: string },
    resolveConfiguration: ResolveOfficialConfiguration,
    readParent: () => Promise<{ harnessId: RoutedHarnessId; projectId?: string }>,
    role?: AgentRole,
  ) => Promise<DelegationStartResult>;
  readonly #listOfficial: (input: ThreadListInput) => Promise<DelegationThreadListResult>;
  readonly #sharedParentMetadata: ReadSharedParent | undefined;
  readonly #officialThreadMetadata: (threadId: string) => Promise<ParentMetadata | null>;
  readonly #resolveDelegatedProject: ResolveDelegatedProject | undefined;
  readonly #activeOfficialParents: () => string[];
  readonly #activeOfficialThreads: () => string[];
  readonly #externalThreadBusy: (thread: ExternalThread) => boolean;
  readonly #externalQueueWaiting: (thread: ExternalThread) => boolean;
  readonly #externalThreadActive: (thread: ExternalThread) => boolean;
  readonly #pendingQuestions: (threadId: string) => DelegationPendingQuestion[];
  readonly #nativeRefTimeoutMs: number;
  readonly #requestDigests = new Map<
    string,
    { targetHarnessId: ExternalHarnessId; digests: Set<string> }
  >();

  #recordRequestDigests(
    requestId: string,
    targetHarnessId: ExternalHarnessId,
    digests: readonly string[],
  ): void {
    if (this.#requestDigests.size >= MAX_REQUEST_DIGEST_CACHE) {
      const oldest = this.#requestDigests.keys().next().value;
      if (oldest !== undefined) this.#requestDigests.delete(oldest);
    }
    this.#requestDigests.set(requestId, { targetHarnessId, digests: new Set(digests) });
  }

  constructor(input: {
    adapters: Map<ExternalHarnessId, HarnessAdapter>;
    environment: NodeJS.ProcessEnv;
    externalRuntime: ExternalThreadRuntime;
    repository: ExternalThreadRepository;
    registerExternalThread(input: {
      record: StoredThreadRecordV1;
      session: HarnessSession;
      sessionId: string;
      thread: JsonObject;
      turns: JsonObject[];
      requestedModel?: HarnessModelRef;
      requestedThinkingOptionId?: HarnessThinkingOptionId;
      restoredState?: HarnessSessionState;
    }): ExternalThread;
    startExternalTurn(
      thread: ExternalThread,
      text: string,
      turnId: string,
      sourceHostId?: string,
      automaticDelivery?: boolean,
    ): Promise<void>;
    steerExternalTurn(
      thread: ExternalThread,
      text: string,
      sourceHostId?: string,
      automaticDelivery?: boolean,
    ): Promise<string>;
    notifyThreadStarted(thread: JsonObject): Promise<void>;
    notifyThreadRenamed?(threadId: string, title: string): Promise<void>;
    notifyTreeChanged(threadId: string): void;
    notifyThreadRemoved?(threadId: string): void;
    readDelegationDefault?: ReadDelegationDefault;
    roles?: Pick<RoleStore, "get">;
    inspectOfficial(input: HarnessInspectInput): Promise<HarnessInspectResult>;
    readOfficial(input: ThreadReadInput): Promise<DelegationThreadSnapshot>;
    exportOfficial?(input: ThreadExportInput): Promise<ThreadExportResult>;
    sendOfficial(input: ThreadSendInput): Promise<ThreadSendResult>;
    cancelOfficial(input: ThreadCancelInput): Promise<ThreadCancelResult>;
    renameOfficial?(input: ThreadRenameInput): Promise<ThreadRenameResult>;
    startOfficial(
      input: ResolvedStart & { parentThreadId: string; cwd: string; title: string },
      resolveConfiguration: ResolveOfficialConfiguration,
      readParent: () => Promise<{ harnessId: RoutedHarnessId; projectId?: string }>,
      role?: AgentRole,
    ): Promise<DelegationStartResult>;
    listOfficial(input: ThreadListInput): Promise<DelegationThreadListResult>;
    sharedParentMetadata?: ReadSharedParent;
    officialThreadMetadata(threadId: string): Promise<ParentMetadata | null>;
    resolveDelegatedProject?: ResolveDelegatedProject;
    activeOfficialParents(): string[];
    activeOfficialThreads?: () => string[];
    externalThreadBusy(thread: ExternalThread): boolean;
    /** Desktop or Web follow-ups are queued (running or paused) and own the next Turn. */
    externalQueueWaiting(thread: ExternalThread): boolean;
    externalThreadActive?: (thread: ExternalThread) => boolean;
    pendingQuestions(threadId: string): DelegationPendingQuestion[];
    nativeRefTimeoutMs?: number;
  }) {
    this.#adapters = input.adapters;
    this.#environment = input.environment;
    this.#externalRuntime = input.externalRuntime;
    this.#repository = input.repository;
    this.#registerExternalThread = input.registerExternalThread;
    this.#startExternalTurn = input.startExternalTurn;
    this.#steerExternalTurn = input.steerExternalTurn;
    this.#notifyThreadStarted = input.notifyThreadStarted;
    this.#notifyThreadRenamed = input.notifyThreadRenamed;
    this.#notifyTreeChanged = input.notifyTreeChanged;
    this.#notifyThreadRemoved = input.notifyThreadRemoved;
    this.#readDelegationDefault = input.readDelegationDefault;
    this.#roles = input.roles;
    this.#inspectOfficial = input.inspectOfficial;
    this.#readOfficial = input.readOfficial;
    this.#exportOfficial = input.exportOfficial;
    this.#sendOfficial = input.sendOfficial;
    this.#cancelOfficial = input.cancelOfficial;
    this.#renameOfficial = input.renameOfficial;
    this.#startOfficial = input.startOfficial;
    this.#listOfficial = input.listOfficial;
    this.#sharedParentMetadata = input.sharedParentMetadata;
    this.#officialThreadMetadata = input.officialThreadMetadata;
    this.#resolveDelegatedProject = input.resolveDelegatedProject;
    this.#activeOfficialParents = input.activeOfficialParents;
    this.#activeOfficialThreads = input.activeOfficialThreads ?? input.activeOfficialParents;
    this.#externalThreadBusy = input.externalThreadBusy;
    this.#externalQueueWaiting = input.externalQueueWaiting;
    this.#externalThreadActive = input.externalThreadActive ?? input.externalThreadBusy;
    this.#pendingQuestions = input.pendingQuestions;
    this.#nativeRefTimeoutMs = input.nativeRefTimeoutMs ?? DEFAULT_NATIVE_REF_TIMEOUT_MS;
  }

  async listHarnesses(): Promise<HarnessListResult> {
    return { harnesses: ["codex", ...this.#adapters.keys()] };
  }

  async inspect(input: HarnessInspectInput): Promise<HarnessInspectResult> {
    if (input.harnessId === "codex") return this.#inspectOfficial(input);
    const adapter = this.#adapters.get(input.harnessId as ExternalHarnessId);
    if (!adapter) {
      throw new DelegationControlError(
        "HARNESS_NOT_FOUND",
        `Harness '${input.harnessId}' is unavailable`,
        { validHarnessIds: ["codex", ...this.#adapters.keys()] },
      );
    }
    return {
      harnessId: input.harnessId,
      inspection: await adapter.inspect({
        ...(input.cwd ? { cwd: path.resolve(input.cwd) } : {}),
        ...(input.refresh !== undefined ? { refresh: input.refresh } : {}),
        ...(input.credentialAccess === "allow" || input.credentialAccess === "retry"
          ? { credentialAccess: input.credentialAccess }
          : {}),
      }),
    };
  }

  async normalizeStartSelection(input: DelegationStartInput) {
    validateStart(input);
    const { harnessId, model, thinkingOptionId } = input;
    if (!harnessId || harnessId === "codex") return { model, thinkingOptionId };
    const inspection = await this.inspect({ harnessId, ...(input.cwd ? { cwd: input.cwd } : {}) })
      .then((result) => result.inspection)
      .catch(() => undefined);
    return this.#requestSelection(
      input,
      harnessId,
      inspection?.status === "ready" ? inspection.catalog : undefined,
    );
  }

  async #requestSelection(
    input: DelegationStartInput,
    harnessId: ExternalHarnessId,
    catalog?: HarnessModelCatalog,
  ) {
    const model =
      input.model === undefined
        ? undefined
        : await resolveDelegationModelArgument(input.model, async () => catalog);
    return normalizeStoredSelection(
      { model, thinkingOptionId: input.thinkingOptionId },
      catalog,
      harnessId,
      this.#adapters.get(harnessId),
      false,
      "unknown",
    );
  }

  async start(input: DelegationStartInput): Promise<DelegationStartResult> {
    validateStart(input);
    let role: AgentRole | undefined;
    if (input.roleSlug !== undefined) {
      const slug = roleSlugSchema.safeParse(input.roleSlug);
      if (!slug.success)
        throw new DelegationControlError("INVALID_ARGUMENT", "Role slug is invalid");
      role = (await this.#roles?.get(slug.data)) ?? undefined;
      if (!role)
        throw new DelegationControlError("ROLE_NOT_FOUND", `Role '${slug.data}' was not found`);
    }
    const harnessId = input.harnessId ?? role?.harnessId;
    if (typeof harnessId !== "string" || !harnessId.trim()) {
      throw new DelegationControlError("INVALID_ARGUMENT", "A Harness or Role is required");
    }
    const roleForHarness = role !== undefined && harnessId === role.harnessId ? role : undefined;
    const model = input.model ?? roleForHarness?.model;
    const thinkingOptionId =
      input.thinkingOptionId ??
      (roleForHarness?.thinkingOptionId !== undefined
        ? harnessThinkingOptionIdSchema.parse(roleForHarness.thinkingOptionId)
        : undefined);
    const resolved: ResolvedStart = {
      ...input,
      harnessId,
      ...(model === undefined ? {} : { model }),
      ...(thinkingOptionId === undefined ? {} : { thinkingOptionId }),
    };
    if (input.worktree !== undefined || input.base !== undefined) {
      return startWithDelegationWorktree(
        {
          cwd: input.cwd,
          branch: input.worktree,
          base: input.base,
          environment: this.#environment,
        },
        (cwd) => this.#startResolved({ ...resolved, ...(cwd ? { cwd } : {}) }, role),
      );
    }
    return this.#startResolved(resolved, role);
  }

  async #startResolved(input: ResolvedStart, role?: AgentRole): Promise<DelegationStartResult> {
    // An external client or remote peer has no local workspace of its own for the child to inherit.
    if (isSyntheticOrigin(input.parentThreadId) && !input.cwd)
      throw new DelegationControlError(
        "INVALID_ARGUMENT",
        isPeerOrigin(input.parentThreadId)
          ? "--cwd is required for remote peer delegation"
          : "--cwd is required when an external client starts work without a parent Thread",
      );
    const parentThreadId = await this.#resolveParent(input.parentThreadId);
    const title = delegationTitle(input);
    if (input.harnessId === "codex") {
      const inheritedParent = input.cwd
        ? undefined
        : await this.#parentMetadata(parentThreadId, "codex");
      const selectedCwd = input.cwd ?? inheritedParent?.cwd ?? process.cwd();
      const startInput = { ...input, parentThreadId, cwd: selectedCwd, title };
      // The official owner resolves preferences only after checking the original request digest.
      const result = await this.#startOfficial(
        startInput,
        (model, inspected) =>
          this.#resolveConfiguration(startInput, model, inspected && Promise.resolve(inspected)),
        async () => {
          const parent = inheritedParent ?? (await this.#parentMetadata(parentThreadId, "codex"));
          const projectId = await this.#resolveChildProjectId(parentThreadId, parent, selectedCwd);
          return {
            harnessId: parent.harnessId,
            ...(projectId ? { projectId } : {}),
          };
        },
        role,
      );
      return {
        ...result,
        cwd: result.cwd ?? selectedCwd,
        title: result.title ?? title,
      };
    }
    const targetHarnessId = input.harnessId;
    const parent = await this.#parentMetadata(parentThreadId, targetHarnessId);
    const selectedCwd = input.cwd ?? parent.cwd ?? process.cwd();
    const adapter = this.#adapters.get(targetHarnessId);
    if (!adapter) {
      throw new DelegationControlError(
        "HARNESS_NOT_FOUND",
        `Harness '${input.harnessId}' is unavailable`,
        { validHarnessIds: ["codex", ...this.#adapters.keys()] },
      );
    }
    const startInput = { ...input, parentThreadId, cwd: path.resolve(selectedCwd) };
    const inspection =
      input.model !== undefined || input.thinkingOptionId !== undefined
        ? this.inspect(startInput)
        : undefined;
    const inspected = await inspection?.catch(() => undefined);
    const catalog =
      inspected?.inspection.status === "ready" ? inspected.inspection.catalog : undefined;
    const normalized = await this.#requestSelection(input, targetHarnessId, catalog);
    const modelForRequest = normalized.model;
    const canonicalInput = {
      ...startInput,
      ...(normalized.thinkingOptionId ? { thinkingOptionId: normalized.thinkingOptionId } : {}),
    };
    const digest = taskDigest({ ...canonicalInput, model: modelForRequest });
    const rawDigest = input.requestId ? rawRequestDigest(startInput) : undefined;
    const replayDigests = new Set([digest]);
    if (input.requestId && (input.model !== undefined || input.thinkingOptionId !== undefined)) {
      // Match retries arriving during transient inspect failures or catalog alias drift without
      // widening mismatches between genuinely different configurations.
      const rawParsedModel =
        input.model === undefined
          ? undefined
          : await resolveDelegationModelArgument(input.model, async () => undefined);
      replayDigests.add(taskDigest({ ...startInput, model: rawParsedModel }));
      if (typeof input.model === "string" && inspected?.inspection.status !== "ready") {
        const suffix = /~(fast|ultrafast)$/u.exec(input.model);
        if (suffix) {
          const tierCandidate = harnessModelRefSchema.safeParse({
            id: input.model.slice(0, suffix.index),
            serviceTier: suffix[1] === "fast" ? "priority" : "ultrafast",
          });
          if (tierCandidate.success) {
            replayDigests.add(taskDigest({ ...startInput, model: tierCandidate.data }));
          }
        }
      }
    }
    const recordedDigests = input.requestId ? this.#requestDigests.get(input.requestId) : undefined;
    const duplicate = input.requestId
      ? await this.#repository.findDelegationByRequest(input.requestId)
      : await this.#repository.findRecentDelegation({
          parentHostThreadId: hostThreadIdSchema.parse(parentThreadId),
          targetHarnessId: harnessIdSchema.parse(targetHarnessId),
          taskDigest: digest,
          since: new Date(Date.now() - IMPLICIT_DEDUPLICATION_MS),
        });
    const matchesDuplicate =
      duplicate !== null &&
      duplicate.targetHarnessId === targetHarnessId &&
      (replayDigests.has(duplicate.taskDigest) ||
        (recordedDigests !== undefined &&
          recordedDigests.targetHarnessId === targetHarnessId &&
          ((rawDigest !== undefined && recordedDigests.digests.has(rawDigest)) ||
            recordedDigests.digests.has(digest))));
    if (duplicate && input.requestId && !matchesDuplicate) {
      throw new DelegationControlError(
        "INVALID_ARGUMENT",
        "Request ID is already associated with another Delegation configuration",
      );
    }
    if (duplicate) return this.#existingResult(duplicate);

    const { deferredThinkingValidation, ...selection } = await this.#resolveConfiguration(
      startInput,
      modelForRequest,
      inspection,
    );
    const { model } = selection;
    const savedThinking =
      deferredThinkingValidation === "savedDefault" ? selection.thinkingOptionId : undefined;
    if (savedThinking) delete selection.thinkingOptionId;
    const requestedPermissionModeId =
      input.permissionModeId !== undefined
        ? harnessPermissionModeIdSchema.parse(input.permissionModeId)
        : undefined;
    const transportModelId =
      model || selection.thinkingOptionId || requestedPermissionModeId
        ? encodeExternalTransportSelection(targetHarnessId, {
            ...selection,
            ...(requestedPermissionModeId ? { permissionModeId: requestedPermissionModeId } : {}),
          })
        : transportModelIdForHarness(targetHarnessId);
    const delegationId = hostThreadIdSchema.parse(randomUUID());
    const childThreadId = hostThreadIdSchema.parse(randomUUID());
    const turnId = hostTurnIdSchema.parse(randomUUID());
    const createRequestId = input.requestId ? `delegation:${input.requestId}` : randomUUID();
    const childProjectId = await this.#resolveChildProjectId(
      parentThreadId,
      parent,
      startInput.cwd,
    );
    let record = await this.#repository.createProvisional(
      createExternalThreadRecordInput({
        hostThreadId: childThreadId,
        createRequestId,
        harnessId: harnessIdSchema.parse(targetHarnessId),
        cwd: startInput.cwd,
        ...(childProjectId ? { projectId: childProjectId } : {}),
        title,
        transportModelId,
        ephemeral: false,
        historyMode: "paginated",
        ...(role ? roleThreadStartup(role) : {}),
        ...(input.scheduleRef ? { scheduleRef: input.scheduleRef } : {}),
        ...(input.showInSidebar !== undefined ? { showInSidebar: input.showInSidebar } : {}),
      }),
    );
    let delegation: StoredDelegationRecordV1 | null = null;
    let session: HarnessSession | null = null;
    return this.#externalRuntime.idleRelease.runOperation(childThreadId, async () => {
      const cleanup = async () => {
        if (session) await session.close().catch(() => undefined);
        this.#externalRuntime.remove(childThreadId);
        this.#notifyThreadRemoved?.(childThreadId);
        if (delegation) {
          if (input.requestId) this.#requestDigests.delete(input.requestId);
          await this.#repository.removeDelegation(delegation.delegationId).catch(() => undefined);
        }
        await this.#repository.removeThread(childThreadId).catch(() => undefined);
      };
      try {
        // Hold the Thread lifecycle barrier from provisional exposure through registration
        // so concurrent resolve()/readCold() waits instead of opening a second Session.
        const thread = await this.#externalRuntime.runLifecycle(childThreadId, async () => {
          try {
            delegation = await this.#repository.createDelegation({
              delegationId,
              parentHostThreadId: hostThreadIdSchema.parse(parentThreadId),
              childHostThreadId: childThreadId,
              sourceHarnessId: harnessIdSchema.parse(parent.harnessId),
              targetHarnessId: harnessIdSchema.parse(targetHarnessId),
              status: "creating",
              ...(input.requestId ? { requestId: input.requestId } : {}),
              taskDigest: digest,
            });
            if (input.requestId && rawDigest) {
              this.#recordRequestDigests(input.requestId, targetHarnessId, [digest, rawDigest]);
            }
            this.#notifyTreeChanged(childThreadId);
            const opened = await adapter.open({
              kind: "create",
              cwd: record.cwd,
              environment: threadDelegationEnvironment(this.#environment, childThreadId),
              ...(requestedPermissionModeId
                ? { permissionModeId: requestedPermissionModeId }
                : { executionPolicy: "unattended-full-access" }),
              ...selection,
            });
            if (!opened.ok) {
              throw new DelegationControlError(
                deferredThinkingValidation === "explicit" &&
                  (opened.error.code === "invalidRequest" || opened.error.code === "unsupported")
                  ? "INVALID_ARGUMENT"
                  : "DELEGATION_FAILED",
                opened.error.message,
              );
            }
            session = opened.value;
            if (session.initialState.nativeRef) {
              record = await this.#repository.commitNative(
                record.hostThreadId,
                session.initialState.nativeRef,
                [],
                session.capabilities.history.liveOnly ? { historyLiveOnly: true } : undefined,
              );
            }
            if (savedThinking) {
              const applied = await applySavedThinking(adapter, session, model, savedThinking);
              if (applied) {
                selection.thinkingOptionId = applied;
                record = await this.#repository.setTransportModelId(
                  childThreadId,
                  encodeExternalTransportSelection(targetHarnessId, selection),
                );
              }
            }
            const threadValue = externalThreadValue({
              record,
              turns: [],
              sessionId: record.hostThreadId,
              running: true,
            });
            return this.#registerExternalThread({
              record,
              session,
              sessionId: record.hostThreadId,
              thread: threadValue,
              turns: [],
              ...(model ? { requestedModel: model } : {}),
              ...(selection.thinkingOptionId
                ? { requestedThinkingOptionId: selection.thinkingOptionId }
                : {}),
              ...(session.initialState.nativeRef ? {} : { restoredState: session.initialState }),
            });
          } catch (error) {
            await cleanup();
            throw error;
          }
        });
        try {
          const beforeRevision = thread.stateObserver.revision;
          await this.#startExternalTurn(thread, input.task, turnId, input.sourceHostId);
          if (!thread.record.nativeSessionRef) {
            const deadline = Date.now() + this.#nativeRefTimeoutMs;
            let revision = beforeRevision;
            while (!thread.record.nativeSessionRef) {
              const remaining = deadline - Date.now();
              if (remaining <= 0) {
                throw new Error("Target Harness Native Session identity was not persisted");
              }
              await thread.stateObserver.waitForChange(revision, remaining);
              revision = thread.stateObserver.revision;
            }
          }
          const state = thread.stateObserver.state;
          if (state.effectiveModel && state.effectivePermissionModeId) {
            const transportModelId = encodeExternalTransportSelection(targetHarnessId, {
              model: state.effectiveModel,
              permissionModeId: state.effectivePermissionModeId,
              ...(state.effectiveThinkingOptionId
                ? { thinkingOptionId: state.effectiveThinkingOptionId }
                : {}),
            });
            thread.record = await this.#repository.setTransportModelId(
              childThreadId,
              transportModelId,
            );
            thread.transportModelId = transportModelId;
            thread.requestedPermissionModeId = state.effectivePermissionModeId;
            thread.thread = externalThreadValue({
              record: thread.record,
              turns: thread.turns,
              sessionId: thread.sessionId,
              running: thread.running,
            });
          }
          await this.#repository.setDelegationStatus(delegationId, "running");
          await this.#notifyThreadStarted(thread.thread);
          return {
            ...this.#result(delegationId, childThreadId, turnId, targetHarnessId, "running", {
              requested: selection,
              effective: {
                ...(thread.stateObserver.state.effectiveModel
                  ? { effectiveModel: thread.stateObserver.state.effectiveModel }
                  : {}),
                ...(thread.stateObserver.state.resolvedModelLabel
                  ? { resolvedModelLabel: thread.stateObserver.state.resolvedModelLabel }
                  : {}),
                ...(thread.stateObserver.state.effectiveThinkingOptionId
                  ? {
                      effectiveThinkingOptionId:
                        thread.stateObserver.state.effectiveThinkingOptionId,
                    }
                  : {}),
              },
            }),
            cwd: record.cwd,
            title: record.title,
            parentThreadId,
          };
        } catch (error) {
          await this.#externalRuntime.runLifecycle(childThreadId, cleanup);
          throw error;
        }
      } catch (error) {
        if (error instanceof DelegationControlError) throw error;
        throw new DelegationControlError(
          "DELEGATION_FAILED",
          error instanceof Error ? error.message : String(error),
        );
      }
    });
  }

  async send(input: ThreadSendInput): Promise<ThreadSendResult> {
    return this.#externalRuntime.idleRelease.runOperation(input.threadId, () => this.#send(input));
  }

  async #send(input: ThreadSendInput): Promise<ThreadSendResult> {
    if (!input.message?.trim()) {
      throw new DelegationControlError("INVALID_ARGUMENT", "Message must not be empty");
    }
    const location = await this.#externalRuntime.locate(input.threadId);
    if (location.kind === "official") return this.#sendOfficial(input);
    if (location.kind === "error") throw externalThreadError(location.error, { notStarted: true });
    const { thread } = await this.#resolveExternalThread(input.threadId, { notStarted: true });
    if (thread.record.subagent) {
      throw new DelegationControlError("DELEGATION_FAILED", "Thread is read-only", {
        readOnly: true,
      });
    }
    if (this.#externalThreadBusy(thread) || thread.activeTurnId) {
      if (!input.steer) {
        throw new DelegationControlError("THREAD_BUSY", "Thread already has an active Turn");
      }
      const turnId = await this.#steerExternalTurn(
        thread,
        input.message,
        input.sourceHostId,
        Boolean(input[AUTOMATIC_THREAD_DELIVERY]),
      );
      return this.#turnResult(thread.id, turnId, thread.harnessId);
    }
    // Queued follow-ups go first; only an explicit steer or interrupt goes ahead of them.
    if (!input.steer && !input.interrupt && this.#externalQueueWaiting(thread)) {
      throw new DelegationControlError(
        "THREAD_BUSY",
        "Thread has queued follow-up messages, which start first",
      );
    }
    const turnId = hostTurnIdSchema.parse(randomUUID());
    try {
      await this.#startExternalTurn(
        thread,
        input.message,
        turnId,
        input.sourceHostId,
        Boolean(input[AUTOMATIC_THREAD_DELIVERY]),
      );
    } catch (error) {
      if (error instanceof DelegationControlError) throw error;
      throw new DelegationControlError(
        "DELEGATION_FAILED",
        error instanceof Error ? error.message : String(error),
      );
    }
    return this.#turnResult(thread.id, turnId, thread.harnessId);
  }

  async cancel(input: ThreadCancelInput): Promise<ThreadCancelResult> {
    return this.#externalRuntime.idleRelease.runOperation(input.threadId, () =>
      this.#cancel(input),
    );
  }

  async #cancel(input: ThreadCancelInput): Promise<ThreadCancelResult> {
    const location = await this.#externalRuntime.locate(input.threadId);
    if (location.kind === "official") return this.#cancelOfficial(input);
    if (location.kind === "error") throw externalThreadError(location.error);
    const { thread } = await this.#resolveExternalThread(input.threadId);
    if (thread.record.subagent) {
      throw new DelegationControlError("DELEGATION_FAILED", "Thread is read-only");
    }
    const turnId = thread.activeTurnId;
    if (!thread.running || !turnId) {
      return { threadId: thread.id, turnId: null, harnessId: thread.harnessId, cancelled: false };
    }
    const result = await thread.session.execute({ type: "turn.cancel", turnId });
    if (!result.ok) {
      throw new DelegationControlError("DELEGATION_FAILED", result.error.message);
    }
    return { threadId: thread.id, turnId, harnessId: thread.harnessId, cancelled: true };
  }

  async rename(input: ThreadRenameInput): Promise<ThreadRenameResult> {
    if (typeof input.threadId !== "string" || !input.threadId.trim()) {
      throw new DelegationControlError("INVALID_ARGUMENT", "Thread identifier is required");
    }
    if (typeof input.title !== "string" || !input.title.trim()) {
      throw new DelegationControlError("INVALID_ARGUMENT", "Title must not be empty");
    }
    const title = input.title.trim();
    if (title.length > 4_096) {
      throw new DelegationControlError("INVALID_ARGUMENT", "Title must be at most 4096 characters");
    }
    return this.#externalRuntime.idleRelease.runOperation(
      input.threadId,
      () => this.#rename({ threadId: input.threadId, title }),
      { touch: false },
    );
  }

  async #rename(input: ThreadRenameInput): Promise<ThreadRenameResult> {
    const result = await this.#externalRuntime.renameTitle(input.threadId, input.title);
    if (result.kind === "official") {
      if (!this.#renameOfficial) {
        throw new DelegationControlError("UNSUPPORTED", "Thread renaming is unavailable");
      }
      return this.#renameOfficial(input);
    }
    if (result.kind === "error") throw externalThreadError(result.error);
    if (result.kind === "readOnly") {
      throw new DelegationControlError("DELEGATION_FAILED", "Thread is read-only");
    }
    if (result.kind === "persistFailed") {
      throw new DelegationControlError(
        "INTERNAL_ERROR",
        "External Thread title could not be persisted",
      );
    }
    const { record } = result;
    await this.#notifyThreadRenamed?.(record.hostThreadId, record.title);
    return {
      threadId: record.hostThreadId,
      harnessId: record.harnessId as RoutedHarnessId,
      title: record.title,
    };
  }

  async read(input: ThreadReadInput): Promise<DelegationThreadSnapshot> {
    return this.#externalRuntime.idleRelease.runOperation(input.threadId, () => this.#read(input), {
      touch: false,
    });
  }

  async #read(input: ThreadReadInput): Promise<DelegationThreadSnapshot> {
    validateReadOptions(input);
    const location = await this.#externalRuntime.locate(input.threadId);
    if (location.kind === "official") {
      return this.#withPendingQuestions(await this.#readOfficial(input), input.threadId);
    }
    if (location.kind === "error") throw externalThreadError(location.error);
    const source = await this.#readExternalThread(input.threadId).catch(async (error: unknown) => {
      if (!(error instanceof DelegationControlError) || error.code !== "INTERNAL_ERROR")
        throw error;
      const retained = await this.#externalRuntime.retainedFailure(input.threadId);
      if (!retained) throw error;
      return { kind: "retained" as const, ...retained };
    });
    if (source.kind === "cold" || source.kind === "retained") {
      const coldTurns = source.kind === "cold" ? ownTurns(source.record, source.turns) : undefined;
      const snapshot = projectDelegationThreadSnapshot({
        ...input,
        thread:
          source.kind === "cold"
            ? source.thread
            : {
                cwd: source.record.cwd,
                name: source.record.title,
                preview: source.record.preview ?? "",
              },
        harnessId: source.record.harnessId as RoutedHarnessId,
        turns: coldTurns ?? source.turns,
        running: false,
        roleSnapshot: source.record.roleSnapshot,
      });
      if (coldTurns) {
        const delegation = await this.#repository.getDelegationByChild(source.record.hostThreadId, {
          includeDetached: true,
        });
        const status = statusFromTurns(coldTurns, false);
        if (delegation && delegation.status !== status) {
          await this.#repository.setDelegationStatus(delegation.delegationId, status);
        }
      }
      return this.#withPendingQuestions(snapshot, input.threadId);
    }
    const { thread, busy } = source;
    const turns = ownTurns(thread.record, source.turns);
    const snapshot = projectDelegationThreadSnapshot({
      ...input,
      threadId: thread.id,
      harnessId: thread.harnessId,
      thread: thread.thread,
      turns,
      running: busy,
      roleSnapshot: thread.record.roleSnapshot,
    });
    const delegation = await this.#repository.getDelegationByChild(
      hostThreadIdSchema.parse(thread.id),
      { includeDetached: true },
    );
    const status = statusFromThread(thread, busy);
    if (delegation && delegation.status !== status) {
      await this.#repository.setDelegationStatus(delegation.delegationId, status);
    }
    return this.#withPendingQuestions(snapshot, thread.id);
  }

  async exportThread(input: ThreadExportInput): Promise<ThreadExportResult> {
    validateThreadExportInput(input);
    return this.#externalRuntime.idleRelease.runOperation(
      input.threadId,
      async () => {
        const location = await this.#externalRuntime.locate(input.threadId);
        if (location.kind === "official") {
          if (!this.#exportOfficial)
            throw new DelegationControlError("UNSUPPORTED", "Thread export is unavailable");
          return this.#exportOfficial(input);
        }
        if (location.kind === "error") throw externalThreadError(location.error);
        const source = await this.#readExternalThread(input.threadId, true);
        if (source.kind === "cold") {
          return exportDelegationThread(
            input,
            {
              threadId: source.record.hostThreadId,
              harnessId: source.record.harnessId as RoutedHarnessId,
              thread: source.thread,
              turns: source.turns,
              running: false,
            },
            this.#environment,
          );
        }
        const { thread, turns, busy } = source;
        return exportDelegationThread(
          input,
          {
            threadId: thread.id,
            harnessId: thread.harnessId,
            thread: thread.thread,
            turns,
            running: busy,
          },
          this.#environment,
        );
      },
      { touch: false },
    );
  }

  async #resolveExternalThread(
    threadId: string,
    details?: { notStarted: true },
    options?: { touch?: boolean; preserveUpdatedAt?: boolean },
  ) {
    const resolution = await this.#externalRuntime.resolve(threadId, options);
    if (resolution.kind === "error") throw externalThreadError(resolution.error, details);
    if (resolution.kind === "official") {
      // We already located an external mapping; it disappeared before resolution.
      throw new DelegationControlError("THREAD_NOT_FOUND", "Thread was not found");
    }
    return resolution;
  }

  async #readExternalThread(threadId: string, includeLiveItems = false) {
    const loaded = this.#externalRuntime.get(threadId);
    if (!loaded || loaded.sessionUnavailable) {
      const cold = await this.#externalRuntime.readCold(threadId, {
        allowEphemeralRestore: true,
      });
      if (cold.kind === "error") throw externalThreadError(cold.error);
      if (cold.kind === "official") {
        throw new DelegationControlError("THREAD_NOT_FOUND", "Thread was not found");
      }
      if (cold.kind === "cold") {
        return {
          kind: "cold" as const,
          record: cold.record,
          thread: cold.thread,
          turns: cold.turns,
        };
      }
    }
    const { thread, historyFresh } = await this.#resolveExternalThread(threadId, undefined, {
      touch: false,
      preserveUpdatedAt: true,
    });
    if (!this.#externalThreadBusy(thread) && !historyFresh) {
      const error = await this.#externalRuntime.refresh(thread, { preserveUpdatedAt: true });
      if (error?.code === -32075) throw externalThreadError(error);
      // A Harness that died cannot serve its native history, but the Host already
      // projected the terminal Turn. Report that Turn only while it is still the
      // latest attempt, so an older Turn never stands in for a later start.
      const last = thread.turns.at(-1);
      const projectedTerminal =
        thread.projectedTerminalTurnId !== null &&
        last?.id === thread.projectedTerminalTurnId &&
        (last.status === "completed" || last.status === "failed" || last.status === "interrupted");
      if (error && !projectedTerminal) throw externalThreadError(error);
    }
    const projector = thread.activeTurnId
      ? thread.projectedTurns.get(thread.activeTurnId)?.projector
      : undefined;
    const turns = thread.activeTurnId
      ? [
          ...thread.turns,
          (includeLiveItems ? projector?.snapshotTurn() : projector?.pendingTurn()) ?? {},
        ]
      : thread.turns;
    return { kind: "loaded" as const, thread, turns, busy: this.#externalThreadBusy(thread) };
  }

  /**
   * Questions come from the owning Host session's single pending-Question state,
   * so `thread read` reports them whether the Thread is external or native.
   */
  #withPendingQuestions(
    snapshot: DelegationThreadSnapshot,
    threadId: string,
  ): DelegationThreadSnapshot {
    return { ...snapshot, pendingQuestions: this.#pendingQuestions(threadId) };
  }

  async wait(input: ThreadWaitInput): Promise<DelegationThreadSnapshot & { timedOut: boolean }> {
    if (!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs <= 0) {
      throw new DelegationControlError("INVALID_ARGUMENT", "timeoutMs must be a positive integer");
    }
    const deadline = Date.now() + input.timeoutMs;
    while (true) {
      const snapshot = await this.read(input);
      // Questions are ready conditions even when an async question lets the
      // native Turn continue working without its answer.
      if (terminal(snapshot.status) || snapshot.pendingQuestions?.length) {
        return { ...snapshot, timedOut: false };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { ...snapshot, timedOut: true };
      await delay(Math.min(100, remaining));
    }
  }

  async list(input: ThreadListInput): Promise<DelegationThreadListResult> {
    if (!Number.isSafeInteger(input.limit) || input.limit <= 0 || input.limit > 100) {
      throw new DelegationControlError("INVALID_ARGUMENT", "List limit must be between 1 and 100");
    }
    if (!input.parentThreadId) return this.#listOfficial(input);
    const parent = hostThreadIdSchema.parse(input.parentThreadId);
    const delegations = await this.#repository.listDelegations(parent);
    const records = await Promise.all(
      delegations.map((delegation) => this.#repository.find(delegation.childHostThreadId)),
    );
    const byId = new Map(
      records
        .filter((record): record is NonNullable<typeof record> => record !== null)
        .map((record) => [record.hostThreadId, record] as const),
    );
    const active = new Set(this.#activeOverlayThreadIds());
    const roleSnapshots = await Promise.all(
      delegations.map(
        async (delegation) =>
          byId.get(delegation.childHostThreadId)?.roleSnapshot ??
          (await this.#repository.getOfficialRoleSnapshot(delegation.childHostThreadId)) ??
          undefined,
      ),
    );
    const rows = delegations.map((delegation, index) => {
      const record = byId.get(delegation.childHostThreadId);
      return {
        threadId: delegation.childHostThreadId,
        harnessId: delegation.targetHarnessId as RoutedHarnessId,
        deepLink: `codex://threads/${delegation.childHostThreadId}`,
        status: active.has(delegation.childHostThreadId) ? "running" : delegation.status,
        ...(record
          ? {
              cwd: record.cwd,
              title: record.title,
              createdAt: record.createdAt,
              updatedAt: record.updatedAt,
            }
          : {
              createdAt: delegation.createdAt,
              updatedAt: delegation.updatedAt,
            }),
        ...threadRoleFields(roleSnapshots[index]),
      };
    });
    const [field, direction] = input.sort.split("-") as [
      "created" | "updated" | "recency",
      "asc" | "desc",
    ];
    rows.sort((left, right) => {
      const leftTimestamp = field === "created" ? left.createdAt : left.updatedAt;
      const rightTimestamp = field === "created" ? right.createdAt : right.updatedAt;
      const leftTime = Date.parse(leftTimestamp ?? "");
      const rightTime = Date.parse(rightTimestamp ?? "");
      return direction === "asc" ? leftTime - rightTime : rightTime - leftTime;
    });
    let offset = 0;
    if (input.cursor) {
      try {
        const decoded = Buffer.from(input.cursor, "base64url").toString("utf8");
        if (Buffer.from(decoded).toString("base64url") !== input.cursor) throw new Error();
        offset = Number(decoded);
      } catch {
        throw new DelegationControlError("INVALID_ARGUMENT", "List cursor is invalid");
      }
    }
    if (!Number.isSafeInteger(offset) || offset < 0)
      throw new DelegationControlError("INVALID_ARGUMENT", "List cursor is invalid");
    const page = rows.slice(offset, offset + input.limit);
    const nextOffset = offset + page.length;
    return {
      threads: page,
      nextCursor:
        nextOffset < rows.length ? Buffer.from(String(nextOffset)).toString("base64url") : null,
    };
  }

  /** External and native Codex Threads active on this Host connection. */
  activeThreadIds(): string[] {
    return [...this.#activeExternalThreadIds(), ...this.#activeOfficialParents()];
  }

  #activeExternalThreadIds(): string[] {
    return this.#externalRuntime
      .values()
      .filter((thread) => this.#externalThreadActive(thread))
      .map((thread) => thread.id);
  }

  #activeOverlayThreadIds(): string[] {
    return [...this.#activeExternalThreadIds(), ...this.#activeOfficialThreads()];
  }

  async #resolveParent(explicit?: string): Promise<string> {
    if (explicit) return explicit;
    const environmentThreadId = this.#environment[DELEGATION_THREAD_ID_ENV];
    if (environmentThreadId) return environmentThreadId;
    const active = this.activeThreadIds();
    const onlyActive = active.length === 1 ? active[0] : undefined;
    if (onlyActive) return onlyActive;
    throw new DelegationControlError(
      "PARENT_THREAD_AMBIGUOUS",
      active.length === 0
        ? "Parent Thread cannot be inferred because no active Turn was found"
        : "Parent Thread cannot be inferred uniquely; pass --parent-thread explicitly",
      { activeThreadIds: active },
    );
  }

  #resolveConfiguration(
    { harnessId, cwd, thinkingOptionId }: ResolvedStart & { cwd: string },
    model: HarnessModelRef | undefined,
    inspection?: Promise<HarnessInspectResult>,
  ) {
    return resolveDelegationConfiguration({
      harnessId,
      adapter: this.#adapters.get(harnessId),
      explicit: { model, thinkingOptionId },
      readDefault: async () => this.#readDelegationDefault?.(harnessId),
      inspect: () => inspection ?? this.inspect({ harnessId, cwd }),
    });
  }

  async #parentMetadata(
    parentThreadId: string,
    targetHarnessId: RoutedHarnessId,
  ): Promise<ParentMetadata & { harnessId: RoutedHarnessId }> {
    // A synthetic origin (external client or remote peer) is no Thread; keep the native default.
    if (isSyntheticOrigin(parentThreadId)) {
      return { harnessId: "codex", title: originClientName(parentThreadId) ?? "remote-peer" };
    }
    if (targetHarnessId === "codex") {
      const shared = await this.#sharedParentMetadata?.(parentThreadId);
      if (shared) return shared;
    }
    const record = await this.#repository.find(parentThreadId);
    if (record)
      return {
        harnessId: record.harnessId as RoutedHarnessId,
        cwd: record.cwd,
        title: record.title.trim() || record.preview || "",
        ...(record.projectId ? { projectId: record.projectId } : {}),
        ...(record.projectlessWorkspace ? { projectless: true } : {}),
      };
    const metadata = await this.#officialThreadMetadata(parentThreadId).catch(() => null);
    if (targetHarnessId === "codex" && metadata === null) {
      throw new DelegationControlError(
        "DELEGATION_FAILED",
        "Unable to read the native parent Thread before delegation",
      );
    }
    return { harnessId: "codex", ...metadata };
  }

  async #resolveChildProjectId(
    parentThreadId: string,
    parent: ParentMetadata,
    selectedCwd: string,
  ): Promise<string | undefined> {
    if (isSyntheticOrigin(parentThreadId)) return undefined;
    if (this.#resolveDelegatedProject) {
      return this.#resolveDelegatedProject({ parentThreadId, parent, selectedCwd });
    }
    const sameDirectory =
      Boolean(parent.cwd) &&
      path.relative(path.resolve(parent.cwd!), path.resolve(selectedCwd)) === "";
    const explicit = parent.projectId?.trim();
    return sameDirectory && explicit ? explicit : undefined;
  }

  async #existingResult(delegation: StoredDelegationRecordV1): Promise<DelegationStartResult> {
    const record = await this.#repository.find(delegation.childHostThreadId);
    const turnId = record?.turnMappings.at(-1)?.hostTurnId ?? "pending";
    const status = this.#activeOverlayThreadIds().includes(delegation.childHostThreadId)
      ? "running"
      : delegation.status;
    return {
      ...this.#result(
        delegation.delegationId,
        delegation.childHostThreadId,
        turnId,
        delegation.targetHarnessId as RoutedHarnessId,
        status,
      ),
      ...(record ? { cwd: record.cwd, title: record.title } : {}),
      ...(delegation.detached ? {} : { parentThreadId: delegation.parentHostThreadId }),
    };
  }

  #turnResult(threadId: string, turnId: string, harnessId: RoutedHarnessId): ThreadSendResult {
    return {
      threadId,
      turnId,
      harnessId,
      status: "running",
      next: {
        read: `codexhost thread read ${threadId}`,
        wait: `codexhost thread wait ${threadId} --timeout-ms 30000`,
      },
    };
  }

  #result(
    delegationId: string,
    threadId: string,
    turnId: string,
    harnessId: RoutedHarnessId,
    status: DelegationStartResult["status"],
    configuration?: DelegationConfigurationResult,
  ): DelegationStartResult {
    return {
      delegationId,
      threadId,
      turnId,
      harnessId,
      deepLink: `codex://threads/${threadId}`,
      status,
      ...(configuration &&
      (Object.keys(configuration.requested ?? {}).length > 0 ||
        Object.keys(configuration.effective ?? {}).length > 0)
        ? { configuration }
        : {}),
      next: {
        read: `codexhost thread read ${threadId}`,
        wait: `codexhost thread wait ${threadId} --timeout-ms 30000`,
      },
    };
  }
}
