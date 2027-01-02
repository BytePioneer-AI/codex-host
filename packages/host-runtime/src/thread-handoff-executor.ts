import { normalizeAdapterSelection } from "./stored-model-ref.js";
import type { HarnessAdapter, HarnessSession } from "@codexhost/harness-adapter";
import type { StoredThreadRecordV1 } from "@codexhost/mapping-store";
import {
  decodeExternalTransportSelection,
  encodeExternalTransportSelection,
  mapExternalThreadHarnessError,
  transportModelIdForHarness,
  type ExternalHarnessId,
  type ExternalThreadRpcError,
  type JsonObject,
  type TodoPlan,
} from "@codexhost/protocol-core";
import {
  harnessIdSchema,
  harnessModelRefFromKey,
  harnessThinkingOptionIdSchema,
  hostThreadIdSchema,
  parseRoleModelRef,
  threadHandoffMetadataSchema,
  threadHandoffResultSchema,
  type AgentRole,
  type HarnessId,
  type HarnessModelRef,
  type HarnessThinkingOptionId,
  type HostThreadId,
  type ThreadHandoffParams,
  type ThreadHandoffResult,
  type ThreadRoleSnapshot,
} from "@codexhost/shared-contracts";

import { threadDelegationEnvironment } from "./bearer-token.js";
import { resolvePathComparisonKey } from "./delegation-worktree-paths.js";
import { errorMessage } from "./desktop-rpc.js";
import {
  createExternalThreadRecordInput,
  externalThreadValue,
  type ExternalThreadRepository,
} from "./external-thread-repository.js";
import type {
  ExternalThread,
  ExternalThreadLocation,
  ExternalThreadResolution,
  ExternalThreadRuntime,
} from "./external-thread-runtime.js";
import {
  hasCompleteNativePermissionSettings,
  nativeInheritedPermissionSettings,
} from "./codex-runtime/native-permission-presets.js";
import { officialCodexModelSelection } from "./official-codex-model-ref.js";
import { roleInstructions, roleSnapshot as buildRoleSnapshot } from "./role-threads.js";
import {
  buildThreadHandoffPackage,
  isSettledHandoffTurnStatus,
  type BuildThreadHandoffInput,
} from "./thread-handoff.js";

const MAX_EXTERNAL_THREAD_TITLE_LENGTH = 4_096;
const MAX_PERSIST_ERROR_DETAIL_LENGTH = 512;
const ANSI_ESCAPE_RE = /\u001b\[[0-9;]*[A-Za-z]/gu;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]+/gu;
const PERSIST_ERROR_SECRET_PATTERNS: readonly RegExp[] = [
  /Bearer\s+[A-Za-z0-9._~+/-]+=*/giu,
  /\b(?:sk|xai|ghp|gho|ghu|ghs|ghr|AIza|ya29)[-_A-Za-z0-9]{8,}\b/gu,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/gu,
  /([?&](?:code|token|access_token|refresh_token|api_key|secret|password|key)=)[^&\s]+/giu,
  /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password|token)\s*[:=]\s*["']?)[^\s"',;]+/giu,
];

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function nonBlankRawString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function truncateUtf16(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  if (maxLength <= 0) return "";
  let end = maxLength;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

function normalizeExternalThreadTitle(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  const truncated = truncateUtf16(trimmed, MAX_EXTERNAL_THREAD_TITLE_LENGTH).trimEnd();
  return truncated.length > 0 ? truncated : undefined;
}

function summarizePersistErrorDetail(error: unknown): string {
  const issueSummary =
    isRecord(error) && Array.isArray(error.issues) && error.issues.length > 0
      ? error.issues
          .map((issue) => {
            if (!isRecord(issue) || typeof issue.message !== "string") return "";
            const issuePath =
              Array.isArray(issue.path) && issue.path.length > 0
                ? `${issue.path.map(String).join(".")}: `
                : "";
            return `${issuePath}${issue.message}`;
          })
          .filter(Boolean)
          .join("; ")
      : "";
  let detail = (issueSummary || errorMessage(error))
    .replace(ANSI_ESCAPE_RE, "")
    .replace(CONTROL_CHAR_RE, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!detail) return "";
  for (const pattern of PERSIST_ERROR_SECRET_PATTERNS) {
    detail = detail.replace(pattern, (_match, prefix?: string) =>
      typeof prefix === "string" ? `${prefix}[redacted]` : "[redacted]",
    );
  }
  if (detail.length <= MAX_PERSIST_ERROR_DETAIL_LENGTH) return detail;
  return `${truncateUtf16(detail, MAX_PERSIST_ERROR_DETAIL_LENGTH - 1).trimEnd()}…`;
}

function externalHandoffPersistErrorMessage(error: unknown): string {
  const detail = summarizePersistErrorDetail(error);
  return detail
    ? `External handoff could not be persisted: ${detail}`
    : "External handoff could not be persisted";
}

function parseTodoPlan(value: unknown): TodoPlan | null {
  if (!isRecord(value) || !Array.isArray(value.plan)) return null;
  const plan: TodoPlan["plan"] = [];
  for (const entry of value.plan) {
    if (!isRecord(entry) || typeof entry.step !== "string") continue;
    const status =
      entry.status === "completed" || entry.status === "inProgress" || entry.status === "pending"
        ? entry.status
        : "pending";
    plan.push({ step: entry.step, status });
  }
  const explanation = typeof value.explanation === "string" ? value.explanation : null;
  return plan.length > 0 || explanation ? { explanation, plan } : null;
}

function resolveExternalPlan(
  source: ExternalThread,
  turns: readonly JsonObject[],
  lastTurnId?: string,
): TodoPlan | null {
  let boundaryIndex = -1;
  if (lastTurnId !== undefined) {
    boundaryIndex = turns.findIndex((turn) => turn.id === lastTurnId);
    if (boundaryIndex >= 0 && !isSettledHandoffTurnStatus(turns[boundaryIndex]?.status)) {
      return null;
    }
  } else {
    for (let index = turns.length - 1; index >= 0; index -= 1) {
      if (isSettledHandoffTurnStatus(turns[index]?.status)) {
        boundaryIndex = index;
        break;
      }
    }
  }
  if (boundaryIndex < 0) return null;
  const eligibleIds = new Set(
    turns
      .slice(0, boundaryIndex + 1)
      .map((turn) => (typeof turn.id === "string" ? turn.id : ""))
      .filter(Boolean),
  );
  if (source.livePlan) {
    const liveTurnId =
      typeof source.livePlan.turnId === "string" ? source.livePlan.turnId : undefined;
    if (liveTurnId !== undefined && eligibleIds.has(liveTurnId)) {
      const parsed = parseTodoPlan(source.livePlan);
      if (parsed) return parsed;
    }
  }
  for (let index = boundaryIndex; index >= 0; index -= 1) {
    const turnId = turns[index]?.id;
    if (typeof turnId !== "string") continue;
    const plan = source.historicalPlans.get(turnId);
    if (plan) return plan;
  }
  return null;
}

function externalSourceModel(source: ExternalThread): string | undefined {
  let persistedModel: string | undefined;
  try {
    persistedModel = decodeExternalTransportSelection(source.harnessId, source.transportModelId)
      ?.model?.id;
  } catch {
    persistedModel = undefined;
  }
  return (
    source.stateObserver.state.resolvedModelLabel ??
    source.stateObserver.state.effectiveModel?.id ??
    source.requestedModel?.id ??
    persistedModel
  );
}

export type ThreadHandoffExecutionResult =
  | { ok: false; error: ExternalThreadRpcError }
  | {
      ok: true;
      result: ThreadHandoffResult;
      /** Resolved target workspace after any group-seat context override. */
      targetCwd: string;
      /** Source Thread workspace used to recompute group-seat workspaces during rebinding. */
      sourceCwd: string;
      externalStartedThread?: JsonObject;
      officialStartedThread?: JsonObject;
      officialStartedResult?: JsonObject;
    };

export interface ExecuteThreadHandoffInput {
  params: ThreadHandoffParams;
  beginWatchRebind?: () => Promise<NonNullable<BuildThreadHandoffInput["watchSnapshot"]>>;
  adapters: ReadonlyMap<ExternalHarnessId, HarnessAdapter>;
  repository: ExternalThreadRepository;
  runtime: ExternalThreadRuntime;
  environment: NodeJS.ProcessEnv;
  getRole?(slug: string): Promise<AgentRole | null>;
  harnessLabel(harnessId: HarnessId): string;
  locateExternalThread(threadId: string): Promise<ExternalThreadLocation>;
  resolveExternalThread(threadId: string): Promise<ExternalThreadResolution>;
  refreshExternalThread(thread: ExternalThread): Promise<ExternalThreadRpcError | null>;
  externalHistoryTurns(thread: ExternalThread): JsonObject[];
  registerExternalThread(input: Parameters<ExternalThreadRuntime["register"]>[0]): ExternalThread;
  requestOfficial(method: string, params: JsonObject): Promise<JsonObject>;
  /** Overrides target cwd/title when the handoff rebinds a local group seat. */
  resolveHandoffTargetContext?(input: {
    sourceThreadId: HostThreadId;
    sourceCwd: string;
    sourceTitle?: string | undefined;
  }): Promise<
    | {
        cwd?: string | undefined;
        title?: string | undefined;
        projectlessWorkspace?: StoredThreadRecordV1["projectlessWorkspace"];
      }
    | undefined
  >;
  diagnose?(error: unknown): void;
}

export async function executeThreadHandoff(
  input: ExecuteThreadHandoffInput,
): Promise<ThreadHandoffExecutionResult> {
  const { params, adapters, repository, runtime, environment } = input;

  let targetModelRef: HarnessModelRef | undefined;
  if (params.targetModel !== undefined) {
    try {
      targetModelRef = harnessModelRefFromKey(params.targetModel);
    } catch {
      return { ok: false, error: { code: -32602, message: "Invalid target Model Ref" } };
    }
  }
  let targetThinkingOptionId: HarnessThinkingOptionId | undefined;
  if (params.targetThinkingOptionId !== undefined) {
    const parsedThinking = harnessThinkingOptionIdSchema.safeParse(params.targetThinkingOptionId);
    if (!parsedThinking.success) {
      return { ok: false, error: { code: -32602, message: "Invalid target Thinking option ID" } };
    }
    targetThinkingOptionId = parsedThinking.data;
  }

  const targetHarnessId = params.targetHarnessId;
  let targetRole: AgentRole | undefined;
  if (params.targetRoleSlug !== undefined) {
    const resolved = await resolveTargetRole(input, params.targetRoleSlug, targetHarnessId);
    if (!resolved.ok) return resolved;
    targetRole = resolved.role;
    if (targetModelRef === undefined && targetRole.model !== undefined) {
      try {
        targetModelRef = parseRoleModelRef(targetRole.model);
      } catch {
        return { ok: false, error: { code: -32602, message: "Role Model is invalid" } };
      }
    }
    targetThinkingOptionId ??= targetRole.thinkingOptionId;
  }

  const targetAdapter =
    targetHarnessId === "codex" ? undefined : adapters.get(targetHarnessId as ExternalHarnessId);
  if (targetHarnessId !== "codex" && !targetAdapter) {
    return {
      ok: false,
      error: {
        code: -32070,
        message: targetRole
          ? `Role '${targetRole.name}' uses Harness '${targetHarnessId}', whose plugin is not loaded or is disabled`
          : `External Harness '${targetHarnessId}' is unavailable`,
      },
    };
  }

  // Read source history and metadata from official Codex or external Harness.
  const location = await input.locateExternalThread(params.sourceThreadId);
  if (location.kind === "error") return { ok: false, error: location.error };

  let sourceHarnessId: HarnessId;
  let sourceHarnessLabel: string;
  let sourceModel: string | undefined;
  let cwd: string;
  let title: string | undefined;
  let turns: JsonObject[];
  let latestPlan: TodoPlan | null = null;
  let sourceRoleSnapshot: ThreadRoleSnapshot | undefined;
  let sourceProjectlessWorkspace: StoredThreadRecordV1["projectlessWorkspace"];
  let inheritedOfficialPermissions: JsonObject | undefined;

  if (location.kind === "official") {
    let response: JsonObject;
    try {
      response = await input.requestOfficial("thread/read", {
        threadId: params.sourceThreadId,
        includeTurns: true,
      });
    } catch (error) {
      return {
        ok: false,
        error: { code: -32076, message: `Source Thread could not be read: ${errorMessage(error)}` },
      };
    }
    if (isRecord(response.error)) {
      return {
        ok: false,
        error: {
          code: typeof response.error.code === "number" ? response.error.code : -32076,
          message:
            typeof response.error.message === "string"
              ? response.error.message
              : "Source Thread could not be read",
        },
      };
    }
    const result = isRecord(response.result) ? response.result : null;
    const thread = result && isRecord(result.thread) ? result.thread : null;
    if (!thread) {
      return { ok: false, error: { code: -32080, message: "Source Thread was not found" } };
    }
    const sourceCwd = nonBlankRawString(thread.cwd);
    if (!sourceCwd) {
      return {
        ok: false,
        error: { code: -32080, message: "Source Thread working directory is unavailable" },
      };
    }
    cwd = sourceCwd;
    title = nonEmptyString(thread.name) ?? nonEmptyString(thread.preview);
    sourceHarnessId = harnessIdSchema.parse("codex");
    sourceHarnessLabel = input.harnessLabel(sourceHarnessId);
    sourceModel = nonEmptyString(thread.model);
    sourceRoleSnapshot =
      (await repository.getOfficialRoleSnapshot(params.sourceThreadId)) ?? undefined;
    turns = Array.isArray(thread.turns)
      ? thread.turns.filter((turn): turn is JsonObject => isRecord(turn))
      : [];
    if (targetHarnessId === "codex") {
      const readSource: JsonObject = { ...thread, ...(result ?? {}) };
      let permissionSource = readSource;
      if (!hasCompleteNativePermissionSettings(readSource)) {
        const resumed = await input
          .requestOfficial("thread/resume", {
            threadId: params.sourceThreadId,
            excludeTurns: true,
          })
          .catch(() => null);
        if (resumed && isRecord(resumed.result) && !isRecord(resumed.error)) {
          const resumedInherited = nativeInheritedPermissionSettings(resumed.result);
          if (Object.keys(resumedInherited).length > 0) {
            permissionSource = resumed.result;
          }
        }
      }
      const inherited = nativeInheritedPermissionSettings(permissionSource);
      if (Object.keys(inherited).length > 0) {
        inheritedOfficialPermissions = inherited;
      }
    }
  } else {
    const resolution = await input.resolveExternalThread(params.sourceThreadId);
    if (resolution.kind === "error") return { ok: false, error: resolution.error };
    if (resolution.kind !== "external") {
      return { ok: false, error: { code: -32078, message: "Source Thread is unavailable" } };
    }
    const source = resolution.thread;
    if (!source.running && !source.admittingTurnId) {
      const refreshError = await input.refreshExternalThread(source);
      if (refreshError) return { ok: false, error: refreshError };
    }
    cwd = source.cwd;
    title = nonEmptyString(source.record.title) ?? nonEmptyString(source.thread.name);
    sourceHarnessId = harnessIdSchema.parse(source.harnessId);
    sourceHarnessLabel = input.harnessLabel(sourceHarnessId);
    sourceModel = externalSourceModel(source);
    sourceRoleSnapshot = source.record.roleSnapshot;
    sourceProjectlessWorkspace = source.record.projectlessWorkspace;
    turns = input.externalHistoryTurns(source);
    latestPlan = resolveExternalPlan(source, turns, params.lastTurnId);
  }

  const sourceCwd = cwd;
  let targetProjectlessWorkspace: StoredThreadRecordV1["projectlessWorkspace"];
  if (input.resolveHandoffTargetContext) {
    let target:
      | {
          cwd?: string | undefined;
          title?: string | undefined;
          projectlessWorkspace?: StoredThreadRecordV1["projectlessWorkspace"];
        }
      | undefined;
    try {
      target = await input.resolveHandoffTargetContext({
        sourceThreadId: params.sourceThreadId,
        sourceCwd,
        ...(title !== undefined ? { sourceTitle: title } : {}),
      });
    } catch (error) {
      return { ok: false, error: { code: -32000, message: errorMessage(error) } };
    }
    if (target?.cwd !== undefined) cwd = target.cwd;
    if (target?.title !== undefined) title = target.title;
    targetProjectlessWorkspace = target?.projectlessWorkspace;
  }
  const targetWorkspaceChanged =
    (await resolvePathComparisonKey(cwd)) !== (await resolvePathComparisonKey(sourceCwd));
  const projectlessWorkspace =
    targetProjectlessWorkspace ?? (targetWorkspaceChanged ? undefined : sourceProjectlessWorkspace);

  let sourceRole: AgentRole | undefined;
  if (!targetRole && sourceRoleSnapshot && input.getRole) {
    sourceRole = (await input.getRole(sourceRoleSnapshot.slug).catch(() => null)) ?? undefined;
    if (sourceRole) {
      sourceRoleSnapshot = buildRoleSnapshot(sourceRole);
    }
  }

  // A target Role replaces the source Role; otherwise the source Role carries over.
  const role = targetRole ?? sourceRole;
  const roleSnapshot = targetRole ? buildRoleSnapshot(targetRole) : sourceRoleSnapshot;

  const targetHarnessLabel = input.harnessLabel(targetHarnessId);
  let watchSnapshot: BuildThreadHandoffInput["watchSnapshot"];
  const latest = turns.at(-1);
  if (
    input.beginWatchRebind &&
    isSettledHandoffTurnStatus(latest?.status) &&
    (params.lastTurnId === undefined || params.lastTurnId === latest?.id)
  ) {
    try {
      watchSnapshot = await input.beginWatchRebind();
    } catch (error) {
      return { ok: false, error: { code: -32000, message: errorMessage(error) } };
    }
  }
  const built = buildThreadHandoffPackage({
    sourceThreadId: params.sourceThreadId,
    sourceHarnessId,
    sourceHarnessLabel,
    ...(sourceModel ? { sourceModel } : {}),
    targetHarnessId,
    targetHarnessLabel,
    ...(targetModelRef ? { targetModel: targetModelRef.id } : {}),
    cwd: sourceCwd,
    ...(title ? { title } : {}),
    turns,
    ...(params.lastTurnId ? { lastTurnId: params.lastTurnId } : {}),
    ...(watchSnapshot ? { watchSnapshot } : {}),
    latestPlan,
  });
  if (!built.ok) {
    return { ok: false, error: { code: built.code, message: built.message } };
  }

  if (targetHarnessId === "codex") {
    return createOfficialHandoffTarget({
      cwd,
      sourceCwd,
      ...(title ? { title } : {}),
      ...(targetModelRef ? { targetModelRef } : {}),
      ...(targetThinkingOptionId ? { targetThinkingOptionId } : {}),
      ...(inheritedOfficialPermissions ? { permissionSettings: inheritedOfficialPermissions } : {}),
      ...(role ? { role } : {}),
      ...(roleSnapshot ? { roleSnapshot } : {}),
      contextText: built.value.contextText,
      metadata: built.value.metadata,
      sourceThreadId: params.sourceThreadId,
      repository,
      requestOfficial: input.requestOfficial,
      ...(input.diagnose ? { diagnose: input.diagnose } : {}),
    });
  }

  if (!targetAdapter) {
    return {
      ok: false,
      error: { code: -32070, message: `External Harness '${targetHarnessId}' is unavailable` },
    };
  }

  return createExternalHandoffTarget({
    adapter: targetAdapter,
    explicitModel: params.targetModel !== undefined,
    sourceCwd,
    targetHarnessId: targetHarnessId as ExternalHarnessId,
    cwd,
    ...(title ? { title } : {}),
    ...(targetModelRef ? { targetModelRef } : {}),
    ...(targetThinkingOptionId ? { targetThinkingOptionId } : {}),
    ...(role ? { role } : {}),
    ...(roleSnapshot ? { roleSnapshot } : {}),
    ...(projectlessWorkspace ? { projectlessWorkspace } : {}),
    contextText: built.value.contextText,
    metadata: built.value.metadata,
    repository,
    runtime,
    environment,
    registerExternalThread: input.registerExternalThread,
    ...(input.diagnose ? { diagnose: input.diagnose } : {}),
  });
}

async function resolveTargetRole(
  input: Pick<ExecuteThreadHandoffInput, "getRole">,
  slug: string,
  targetHarnessId: HarnessId,
): Promise<{ ok: true; role: AgentRole } | { ok: false; error: ExternalThreadRpcError }> {
  const role = input.getRole ? await input.getRole(slug).catch(() => null) : null;
  if (!role) {
    return { ok: false, error: { code: -32602, message: `Role '${slug}' was not found` } };
  }
  if (role.harnessId !== targetHarnessId) {
    return {
      ok: false,
      error: {
        code: -32602,
        message: `Role '${role.name}' now uses Harness '${role.harnessId}'. Choose the Role again.`,
      },
    };
  }
  return { ok: true, role };
}

async function createOfficialHandoffTarget(input: {
  cwd: string;
  sourceCwd: string;
  title?: string;
  targetModelRef?: HarnessModelRef;
  targetThinkingOptionId?: HarnessThinkingOptionId;
  permissionSettings?: JsonObject;
  role?: AgentRole;
  roleSnapshot?: ThreadRoleSnapshot;
  contextText: string;
  metadata: ThreadHandoffResult["handoff"];
  sourceThreadId: string;
  repository: ExternalThreadRepository;
  requestOfficial(method: string, params: JsonObject): Promise<JsonObject>;
  diagnose?(error: unknown): void;
}): Promise<ThreadHandoffExecutionResult> {
  const nativeSelection = input.targetModelRef
    ? officialCodexModelSelection(input.targetModelRef)
    : undefined;
  let started: JsonObject;
  try {
    started = await input.requestOfficial("thread/start", {
      cwd: input.cwd,
      ...input.permissionSettings,
      ...nativeSelection,
      ...(input.targetThinkingOptionId
        ? { config: { model_reasoning_effort: input.targetThinkingOptionId } }
        : {}),
      ...(input.role ? { developerInstructions: roleInstructions(input.role) } : {}),
      ephemeral: false,
      historyMode: "paginated",
    });
  } catch (error) {
    return {
      ok: false,
      error: {
        code: -32076,
        message: `Codex target Thread could not be started: ${errorMessage(error)}`,
      },
    };
  }
  if (isRecord(started.error)) {
    return {
      ok: false,
      error: {
        code: typeof started.error.code === "number" ? started.error.code : -32076,
        message:
          typeof started.error.message === "string"
            ? started.error.message
            : "Codex target Thread could not be started",
      },
    };
  }
  const startedResult = isRecord(started.result) ? started.result : null;
  const thread = startedResult && isRecord(startedResult.thread) ? startedResult.thread : null;
  const newThreadId = thread ? nonEmptyString(thread.id) : undefined;
  if (!thread || !newThreadId || newThreadId === input.sourceThreadId) {
    return {
      ok: false,
      error: { code: -32081, message: "Codex did not return a distinct handoff Thread ID" },
    };
  }

  try {
    const injected = await input.requestOfficial("thread/inject_items", {
      threadId: newThreadId,
      items: [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: input.contextText }],
        },
      ],
    });
    if (isRecord(injected.error)) {
      throw new Error(
        typeof injected.error.message === "string"
          ? injected.error.message
          : "thread/inject_items failed",
      );
    }
    const confirmedModel = nonEmptyString(startedResult?.model) ?? input.metadata.targetModel;
    const metadata = threadHandoffMetadataSchema.parse({
      ...input.metadata,
      ...(confirmedModel ? { targetModel: confirmedModel } : {}),
    });
    const parsedTargetId = hostThreadIdSchema.parse(newThreadId);
    await input.repository.saveThreadHandoff(parsedTargetId, metadata);
    if (input.roleSnapshot) {
      await input.repository.saveOfficialRoleSnapshot(parsedTargetId, input.roleSnapshot);
    }
    if (input.title) {
      await input
        .requestOfficial("thread/name/set", { threadId: newThreadId, name: input.title })
        .catch(() => undefined);
    }
    const officialStartedThread: JsonObject = {
      ...thread,
      ...(input.title ? { name: input.title } : {}),
    };
    const officialStartedResult: JsonObject = {
      ...(startedResult ?? {}),
      thread: officialStartedThread,
    };
    return {
      ok: true,
      result: threadHandoffResultSchema.parse({ threadId: parsedTargetId, handoff: metadata }),
      targetCwd: input.cwd,
      sourceCwd: input.sourceCwd,
      officialStartedThread,
      officialStartedResult,
    };
  } catch (error) {
    await input.repository.removeThreadHandoff(newThreadId).catch((cleanupError) => {
      input.diagnose?.(cleanupError);
    });
    if (input.roleSnapshot) {
      await input.repository.removeOfficialRoleSnapshot(newThreadId).catch((cleanupError) => {
        input.diagnose?.(cleanupError);
      });
    }
    try {
      const deleted = await input.requestOfficial("thread/delete", { threadId: newThreadId });
      if (isRecord(deleted.error)) {
        const message =
          typeof deleted.error.message === "string"
            ? deleted.error.message
            : "thread/delete failed";
        input.diagnose?.(
          new Error(`Failed to roll back official handoff Thread ${newThreadId}: ${message}`),
        );
      }
    } catch (cleanupError) {
      input.diagnose?.(cleanupError);
    }
    return {
      ok: false,
      error: {
        code: -32081,
        message: `Codex handoff context injection failed: ${errorMessage(error)}`,
      },
    };
  }
}

async function createExternalHandoffTarget(input: {
  explicitModel: boolean;
  adapter: HarnessAdapter;
  targetHarnessId: ExternalHarnessId;
  cwd: string;
  sourceCwd: string;
  title?: string;
  targetModelRef?: HarnessModelRef;
  targetThinkingOptionId?: HarnessThinkingOptionId;
  role?: AgentRole;
  roleSnapshot?: ThreadRoleSnapshot;
  projectlessWorkspace?: StoredThreadRecordV1["projectlessWorkspace"];
  contextText: string;
  metadata: ThreadHandoffResult["handoff"];
  repository: ExternalThreadRepository;
  runtime: ExternalThreadRuntime;
  environment: NodeJS.ProcessEnv;
  registerExternalThread(input: Parameters<ExternalThreadRuntime["register"]>[0]): ExternalThread;
  diagnose?(error: unknown): void;
}): Promise<ThreadHandoffExecutionResult> {
  const { adapter, targetHarnessId, cwd, repository, runtime, environment } = input;
  const title = normalizeExternalThreadTitle(input.title);
  const { model, thinkingOptionId: targetThinkingOptionId } = await normalizeAdapterSelection(
    adapter,
    {
      model: input.targetModelRef,
      thinkingOptionId: input.targetThinkingOptionId,
    },
    cwd,
    undefined,
    !input.explicitModel,
  );
  const targetModelRef = input.explicitModel ? input.targetModelRef : model;
  const transportModelId =
    targetModelRef || targetThinkingOptionId
      ? encodeExternalTransportSelection(targetHarnessId, {
          ...(targetModelRef ? { model: targetModelRef } : {}),
          ...(targetThinkingOptionId ? { thinkingOptionId: targetThinkingOptionId } : {}),
        })
      : transportModelIdForHarness(targetHarnessId);

  let record: StoredThreadRecordV1;
  try {
    record = await repository.createProvisional(
      createExternalThreadRecordInput({
        harnessId: adapter.harnessId,
        cwd,
        ...(title ? { title } : {}),
        ...(input.roleSnapshot ? { roleSnapshot: input.roleSnapshot } : {}),
        ...(input.projectlessWorkspace ? { projectlessWorkspace: input.projectlessWorkspace } : {}),
        transportModelId,
        ephemeral: false,
        historyMode: "paginated",
      }),
    );
  } catch (error) {
    input.diagnose?.(error);
    return {
      ok: false,
      error: { code: -32081, message: externalHandoffPersistErrorMessage(error) },
    };
  }

  let opened: Awaited<ReturnType<HarnessAdapter["open"]>>;
  try {
    opened = await adapter.open({
      kind: "create",
      cwd,
      environment: threadDelegationEnvironment(environment, record.hostThreadId),
      ...(targetModelRef ? { model: targetModelRef } : {}),
      ...(targetThinkingOptionId ? { thinkingOptionId: targetThinkingOptionId } : {}),
    });
  } catch {
    await repository.removeProvisional(record.hostThreadId).catch(() => undefined);
    return {
      ok: false,
      error: { code: -32076, message: "External handoff Session failed to open" },
    };
  }
  if (!opened.ok) {
    await repository.removeProvisional(record.hostThreadId).catch(() => undefined);
    return { ok: false, error: mapExternalThreadHarnessError(opened.error, "create") };
  }

  const session: HarnessSession = opened.value;
  return runtime.idleRelease.runOperation(record.hostThreadId, async () => {
    try {
      if (session.initialState.nativeRef) {
        record = await repository.commitNative(
          record.hostThreadId,
          session.initialState.nativeRef,
          [],
          session.capabilities.history.liveOnly ? { historyLiveOnly: true } : undefined,
        );
      }
      const pendingTexts = input.role
        ? [roleInstructions(input.role), input.contextText]
        : [input.contextText];
      record = await repository.appendPendingInjectedText(record.hostThreadId, pendingTexts);
      const confirmedModel =
        session.initialState.resolvedModelLabel ??
        session.initialState.effectiveModel?.id ??
        input.metadata.targetModel;
      const metadata = threadHandoffMetadataSchema.parse({
        ...input.metadata,
        ...(confirmedModel ? { targetModel: confirmedModel } : {}),
      });
      await repository.saveThreadHandoff(record.hostThreadId, metadata);
      const thread = externalThreadValue({
        record,
        turns: [],
        sessionId: record.hostThreadId,
      });
      input.registerExternalThread({
        record,
        session,
        sessionId: record.hostThreadId,
        thread,
        turns: [],
        ...(targetModelRef ? { requestedModel: targetModelRef } : {}),
        ...(targetThinkingOptionId ? { requestedThinkingOptionId: targetThinkingOptionId } : {}),
      });
      return {
        ok: true as const,
        result: threadHandoffResultSchema.parse({
          threadId: record.hostThreadId,
          handoff: metadata,
        }),
        targetCwd: cwd,
        sourceCwd: input.sourceCwd,
        externalStartedThread: thread,
      };
    } catch (error) {
      input.diagnose?.(error);
      runtime.remove(record.hostThreadId);
      await session.close().catch((cleanupError) => {
        input.diagnose?.(cleanupError);
      });
      await repository.removeThreadHandoff(record.hostThreadId).catch((cleanupError) => {
        input.diagnose?.(cleanupError);
      });
      if (record.state === "ready") {
        await repository.removeThread(record.hostThreadId).catch((cleanupError) => {
          input.diagnose?.(cleanupError);
        });
      } else {
        await repository.removeProvisional(record.hostThreadId).catch((cleanupError) => {
          input.diagnose?.(cleanupError);
        });
      }
      return {
        ok: false as const,
        error: { code: -32081, message: externalHandoffPersistErrorMessage(error) },
      };
    }
  });
}
