import type {
  HarnessAdapter,
  HarnessSession,
  HarnessSessionState,
} from "@codexhost/harness-adapter";
import {
  mapExternalThreadHarnessError,
  type DecodedThreadRollbackRequest,
  type ExternalHarnessId,
  type ExternalThreadRpcError,
  type JsonObject,
} from "@codexhost/protocol-core";
import {
  permissionModeFixedAtCreate,
  sameHarnessModelRef,
  type HostTurnId,
  type NativeCheckpointRef,
  type NativeSessionRef,
} from "@codexhost/shared-contracts";

import {
  externalThreadValue,
  type ExternalThreadRepository,
} from "./external-thread-repository.js";
import { threadDelegationEnvironment } from "./bearer-token.js";
import type { ExternalThread, ExternalThreadRuntime } from "./external-thread-runtime.js";
import { isLiveOnlyThread } from "./external-thread-live-only.js";
import { ownTurns } from "./external-thread-side-chat.js";

export type ExternalThreadRollbackResult =
  { ok: false; error: ExternalThreadRpcError } | { ok: true; thread: JsonObject };

function currentConfiguration(current: ExternalThread): HarnessSessionState {
  const state = current.stateObserver.state;
  return {
    ...state,
    ...((state.effectiveModel ?? current.requestedModel)
      ? { effectiveModel: state.effectiveModel ?? current.requestedModel }
      : {}),
    ...((state.effectiveThinkingOptionId ?? current.requestedThinkingOptionId)
      ? {
          effectiveThinkingOptionId:
            state.effectiveThinkingOptionId ?? current.requestedThinkingOptionId,
        }
      : {}),
    ...((state.effectivePermissionModeId ?? current.requestedPermissionModeId)
      ? {
          effectivePermissionModeId:
            state.effectivePermissionModeId ?? current.requestedPermissionModeId,
        }
      : {}),
  };
}

function sameCurrentConfiguration(
  current: HarnessSessionState,
  replacement: HarnessSessionState,
): boolean {
  return (
    sameHarnessModelRef(current.effectiveModel, replacement.effectiveModel) &&
    current.effectiveThinkingOptionId === replacement.effectiveThinkingOptionId &&
    current.effectivePermissionModeId === replacement.effectivePermissionModeId
  );
}

async function restoreCurrentConfiguration(
  session: HarnessSession,
  configuration: HarnessSessionState,
): Promise<ExternalThreadRpcError | null> {
  if (configuration.effectiveModel) {
    if (!session.capabilities.configuration.selectModel) {
      return { code: -32076, message: "External rollback cannot restore the current Model" };
    }
    const selected = await session.execute({
      type: "model.select",
      model: configuration.effectiveModel,
    });
    if (!selected.ok) return mapExternalThreadHarnessError(selected.error, "fork");
  }
  if (configuration.effectiveThinkingOptionId) {
    if (!session.capabilities.configuration.selectThinkingOption) {
      return { code: -32076, message: "External rollback cannot restore current Thinking" };
    }
    const selected = await session.execute({
      type: "thinking.select",
      thinkingOptionId: configuration.effectiveThinkingOptionId,
    });
    if (!selected.ok) return mapExternalThreadHarnessError(selected.error, "fork");
  }
  if (
    configuration.effectivePermissionModeId &&
    !permissionModeFixedAtCreate(session.capabilities.configuration)
  ) {
    if (!session.capabilities.configuration.selectPermissionMode) {
      return {
        code: -32076,
        message: "External rollback cannot restore the current Permission Mode",
      };
    }
    const selected = await session.execute({
      type: "permissionMode.select",
      permissionModeId: configuration.effectivePermissionModeId,
    });
    if (!selected.ok) return mapExternalThreadHarnessError(selected.error, "fork");
  }
  return null;
}

async function executeCurrentLastTurnRollback(input: {
  current: ExternalThread;
  adapters: Map<ExternalHarnessId, HarnessAdapter>;
  repository: ExternalThreadRepository;
  runtime: ExternalThreadRuntime;
  removeFailedTurnIds?: readonly HostTurnId[];
  environment?: NodeJS.ProcessEnv;
}): Promise<ExternalThreadRollbackResult> {
  const { current, adapters, repository, runtime, removeFailedTurnIds } = input;
  // Keep the preparation version even if another Host operation replaces current.record.
  const currentRecord = current.record;
  if (currentRecord.turnMappings.length === 0) {
    return {
      ok: false,
      error: { code: -32076, message: "External Thread has no Turn to roll back" },
    };
  }
  const currentNativeRef = currentRecord.nativeSessionRef;
  const adapter = adapters.get(current.harnessId);
  if (!currentNativeRef || !adapter) {
    return {
      ok: false,
      error: { code: -32079, message: "External Native Session is unavailable" },
    };
  }

  const directories = current.openDirectories ?? [];
  const configuration = currentConfiguration(current);
  let opened: Awaited<ReturnType<HarnessAdapter["open"]>>;
  try {
    opened = await adapter.open({
      kind: "rollbackLastTurn",
      cwd: current.cwd,
      ...(directories.length ? { additionalDirectories: directories } : {}),
      environment: threadDelegationEnvironment(input.environment ?? process.env, current.id),
      sourceRef: currentNativeRef as NativeSessionRef,
      ...(configuration.effectiveModel ? { model: configuration.effectiveModel } : {}),
      ...(configuration.effectiveThinkingOptionId
        ? { thinkingOptionId: configuration.effectiveThinkingOptionId }
        : {}),
      ...(configuration.effectivePermissionModeId
        ? { permissionModeId: configuration.effectivePermissionModeId }
        : {}),
    });
  } catch {
    return { ok: false, error: { code: -32076, message: "External Thread rollback failed" } };
  }
  if (!opened.ok) {
    return { ok: false, error: mapExternalThreadHarnessError(opened.error, "fork") };
  }

  const session = opened.value;
  const finalNativeRef = session.initialState.nativeRef;
  if (!finalNativeRef || finalNativeRef.harnessId !== current.harnessId) {
    await session.close().catch(() => undefined);
    return {
      ok: false,
      error: { code: -32076, message: "External rollback did not return a valid Session" },
    };
  }
  const configurationError = await restoreCurrentConfiguration(session, configuration);
  if (configurationError) {
    await session.close().catch(() => undefined);
    return { ok: false, error: configurationError };
  }
  const snapshot = await session.readSnapshot();
  if (!snapshot.ok) {
    await session.close().catch(() => undefined);
    return { ok: false, error: mapExternalThreadHarnessError(snapshot.error, "read") };
  }
  if (snapshot.value.turns.length !== currentRecord.turnMappings.length - 1) {
    await session.close().catch(() => undefined);
    return {
      ok: false,
      error: { code: -32080, message: "External rollback did not remove exactly one Turn" },
    };
  }
  const replacementState = snapshot.value.state ?? session.initialState;
  if (!sameCurrentConfiguration(configuration, replacementState)) {
    await session.close().catch(() => undefined);
    return {
      ok: false,
      error: { code: -32080, message: "External rollback changed configuration" },
    };
  }

  let aligned;
  try {
    aligned = await repository.commitLastTurnRollback(
      currentRecord,
      finalNativeRef as NativeSessionRef,
      snapshot.value,
      removeFailedTurnIds,
    );
  } catch {
    await session.close().catch(() => undefined);
    return {
      ok: false,
      error: { code: -32081, message: "External rollback could not be persisted" },
    };
  }
  // The response lists a Side Chat's own Turns; the runtime keeps the inherited ones as context.
  const thread = externalThreadValue({
    record: aligned.record,
    turns: ownTurns(aligned.record, aligned.turns),
    sessionId: current.sessionId,
  });
  const replaced = await runtime.replace(current, {
    openDirectories: directories,
    record: aligned.record,
    session,
    sessionId: current.sessionId,
    thread,
    turns: aligned.turns,
    historicalPlans: aligned.historicalPlans,
    restoredState: replacementState,
    ...(removeFailedTurnIds?.length
      ? { removedFailedTurnIds: new Set<string>(removeFailedTurnIds) }
      : {}),
  });
  return { ok: true, thread: replaced.thread };
}

async function executeCurrentMultiTurnRollback(input: {
  current: ExternalThread;
  numTurns: number;
  adapters: Map<ExternalHarnessId, HarnessAdapter>;
  repository: ExternalThreadRepository;
  runtime: ExternalThreadRuntime;
  removeFailedTurnIds?: readonly HostTurnId[];
  environment?: NodeJS.ProcessEnv;
}): Promise<ExternalThreadRollbackResult> {
  const { current, numTurns, adapters, repository, runtime, removeFailedTurnIds } = input;
  const currentRecord = current.record;
  const retainedCount = currentRecord.turnMappings.length - numTurns;
  if (numTurns <= 0 || retainedCount < 0 || retainedCount >= currentRecord.turnMappings.length) {
    return {
      ok: false,
      error: { code: -32080, message: "External Rewind boundary is out of range" },
    };
  }
  const currentNativeRef = currentRecord.nativeSessionRef;
  const adapter = adapters.get(current.harnessId);
  if (!currentNativeRef || !adapter) {
    return {
      ok: false,
      error: { code: -32079, message: "External Native Session is unavailable" },
    };
  }

  const directories = current.openDirectories ?? [];
  const configuration = currentConfiguration(current);
  const env = threadDelegationEnvironment(input.environment ?? process.env, current.id);
  const configHints = {
    ...(configuration.effectiveModel ? { model: configuration.effectiveModel } : {}),
    ...(configuration.effectiveThinkingOptionId
      ? { thinkingOptionId: configuration.effectiveThinkingOptionId }
      : {}),
    ...(configuration.effectivePermissionModeId
      ? { permissionModeId: configuration.effectivePermissionModeId }
      : {}),
  };

  let opened: Awaited<ReturnType<HarnessAdapter["open"]>>;
  if (!current.session.capabilities.history.fork) {
    return {
      ok: false,
      error: {
        code: -32076,
        message: "External Harness does not support rewinding to earlier Turns",
      },
    };
  }
  if (retainedCount === 0) {
    try {
      opened = await adapter.open({
        kind: "create",
        cwd: current.cwd,
        ...(directories.length ? { additionalDirectories: directories } : {}),
        environment: env,
        ...configHints,
      });
    } catch {
      return { ok: false, error: { code: -32076, message: "External Thread rewind failed" } };
    }
    // Lazy-ID Harnesses (e.g. Antigravity, Claude Code) leave `nativeRef` unset until the
    // first Turn runs. Derive a materialized 0-Turn Session via `fork(turn 0) -> rollbackLastTurn`
    // so the persisted record stays `ready` with a distinct Native Session ID.
    if (opened.ok && !opened.value.initialState.nativeRef) {
      await opened.value.close().catch(() => undefined);
      const firstCheckpoint = currentRecord.turnMappings[0]?.nativeCheckpointRef;
      if (current.session.capabilities.history.rollbackLastTurn && firstCheckpoint) {
        let forkedOne: Awaited<ReturnType<HarnessAdapter["open"]>>;
        try {
          forkedOne = await adapter.open({
            kind: "fork",
            cwd: current.cwd,
            ...(directories.length ? { additionalDirectories: directories } : {}),
            environment: env,
            sourceRef: currentNativeRef as NativeSessionRef,
            checkpoint: firstCheckpoint as NativeCheckpointRef,
          });
        } catch {
          return { ok: false, error: { code: -32076, message: "External Thread rewind failed" } };
        }
        if (!forkedOne.ok) {
          return { ok: false, error: mapExternalThreadHarnessError(forkedOne.error, "fork") };
        }
        const oneTurnRef = forkedOne.value.initialState.nativeRef;
        await forkedOne.value.close().catch(() => undefined);
        if (
          !oneTurnRef ||
          oneTurnRef.harnessId !== current.harnessId ||
          oneTurnRef.nativeSessionId === currentNativeRef.nativeSessionId
        ) {
          return {
            ok: false,
            error: { code: -32076, message: "External rewind did not create a distinct Session" },
          };
        }
        try {
          opened = await adapter.open({
            kind: "rollbackLastTurn",
            cwd: current.cwd,
            ...(directories.length ? { additionalDirectories: directories } : {}),
            environment: env,
            sourceRef: oneTurnRef,
            ...configHints,
          });
        } catch {
          return { ok: false, error: { code: -32076, message: "External Thread rewind failed" } };
        }
      }
    }
  } else {
    const boundary = currentRecord.turnMappings[retainedCount - 1];
    if (!boundary?.nativeCheckpointRef) {
      return {
        ok: false,
        error: { code: -32080, message: "External Fork Checkpoint is unavailable" },
      };
    }
    try {
      opened = await adapter.open({
        kind: "fork",
        cwd: current.cwd,
        ...(directories.length ? { additionalDirectories: directories } : {}),
        environment: env,
        sourceRef: currentNativeRef as NativeSessionRef,
        checkpoint: boundary.nativeCheckpointRef as NativeCheckpointRef,
      });
    } catch {
      return { ok: false, error: { code: -32076, message: "External Thread rewind failed" } };
    }
  }

  if (!opened.ok) {
    return { ok: false, error: mapExternalThreadHarnessError(opened.error, "fork") };
  }

  const session = opened.value;
  const finalNativeRef = session.initialState.nativeRef;
  if (
    !finalNativeRef ||
    finalNativeRef.harnessId !== current.harnessId ||
    finalNativeRef.nativeSessionId === currentNativeRef.nativeSessionId
  ) {
    await session.close().catch(() => undefined);
    return {
      ok: false,
      error: { code: -32076, message: "External rewind did not create a distinct Session" },
    };
  }
  const configurationError = await restoreCurrentConfiguration(session, configuration);
  if (configurationError) {
    await session.close().catch(() => undefined);
    return { ok: false, error: configurationError };
  }
  const snapshot = await session.readSnapshot();
  if (!snapshot.ok) {
    await session.close().catch(() => undefined);
    return { ok: false, error: mapExternalThreadHarnessError(snapshot.error, "read") };
  }
  if (snapshot.value.turns.length !== retainedCount) {
    await session.close().catch(() => undefined);
    return {
      ok: false,
      error: { code: -32080, message: "External rewind result does not match the target boundary" },
    };
  }
  const replacementState = snapshot.value.state ?? session.initialState;
  if (!sameCurrentConfiguration(configuration, replacementState)) {
    await session.close().catch(() => undefined);
    return {
      ok: false,
      error: { code: -32080, message: "External rewind changed configuration" },
    };
  }

  let aligned;
  try {
    aligned = await repository.commitTurnPrefixRollback(
      currentRecord,
      finalNativeRef as NativeSessionRef,
      snapshot.value,
      retainedCount,
      removeFailedTurnIds,
    );
  } catch {
    await session.close().catch(() => undefined);
    return {
      ok: false,
      error: { code: -32081, message: "External rewind could not be persisted" },
    };
  }
  const thread = externalThreadValue({
    record: aligned.record,
    turns: ownTurns(aligned.record, aligned.turns),
    sessionId: current.sessionId,
  });
  const replaced = await runtime.replace(current, {
    openDirectories: directories,
    record: aligned.record,
    session,
    sessionId: current.sessionId,
    thread,
    turns: aligned.turns,
    historicalPlans: aligned.historicalPlans,
    restoredState: replacementState,
    ...(removeFailedTurnIds?.length
      ? { removedFailedTurnIds: new Set<string>(removeFailedTurnIds) }
      : {}),
  });
  return { ok: true, thread: replaced.thread };
}

async function executeHostFailedTurnsPrune(input: {
  current: ExternalThread;
  removeFailedTurnIds: readonly HostTurnId[];
  runtime: ExternalThreadRuntime;
}): Promise<ExternalThreadRollbackResult> {
  const { current, removeFailedTurnIds, runtime } = input;
  try {
    const thread = await runtime.pruneHostFailedTurns(current, removeFailedTurnIds);
    return thread
      ? { ok: true, thread }
      : { ok: false, error: { code: -32076, message: "External Thread changed during rollback" } };
  } catch {
    return {
      ok: false,
      error: { code: -32081, message: "External rollback could not be persisted" },
    };
  }
}

const rollingBack = new WeakSet<ExternalThread>();

/** Command, direct-send and Desktop admission must all respect an in-flight history change. */
export function externalTurnAdmissionBusy(thread: ExternalThread): boolean {
  return (
    thread.running ||
    thread.activeTurnId !== null ||
    thread.admittingTurnId !== null ||
    rollingBack.has(thread)
  );
}

interface ExternalThreadRollbackInput {
  derived: ExternalThread;
  rollback: DecodedThreadRollbackRequest;
  adapters: Map<ExternalHarnessId, HarnessAdapter>;
  repository: ExternalThreadRepository;
  runtime: ExternalThreadRuntime;
  expectedLastTurnId?: HostTurnId;
  rewindBeforeTurnId?: HostTurnId;
  hasQueuedItems?: (threadId: ExternalThread["id"]) => boolean;
  environment?: NodeJS.ProcessEnv;
}

export async function executeExternalThreadRollback(
  input: ExternalThreadRollbackInput,
): Promise<ExternalThreadRollbackResult> {
  const { derived } = input;
  if (externalTurnAdmissionBusy(derived)) {
    return {
      ok: false,
      error: { code: -32072, message: "External Thread has an active operation" },
    };
  }
  rollingBack.add(derived);
  try {
    return await rollbackIdleThread(input);
  } finally {
    rollingBack.delete(derived);
  }
}

async function rollbackIdleThread(
  input: ExternalThreadRollbackInput,
): Promise<ExternalThreadRollbackResult> {
  const {
    derived,
    rollback,
    adapters,
    repository,
    runtime,
    expectedLastTurnId,
    rewindBeforeTurnId,
    hasQueuedItems,
  } = input;
  if (isLiveOnlyThread(derived)) {
    return {
      ok: false,
      error: { code: -32076, message: "Live-only External Thread does not support rollback" },
    };
  }
  if (hasQueuedItems?.(derived.id)) {
    return {
      ok: false,
      error: { code: -32080, message: "Clear pending queued messages before rewinding history." },
    };
  }
  if (rewindBeforeTurnId === undefined && expectedLastTurnId === undefined) {
    // Native history may have split a steered Turn that Desktop still shows whole. Only the undone
    // Turns matter: Turns after a split still map one-to-one to native Turns.
    const undone = derived.record.turnMappings.slice(-rollback.numTurns);
    if (undone.some((mapping) => derived.steeredTurnIds.has(mapping.hostTurnId))) {
      return {
        ok: false,
        error: {
          code: -32080,
          message: "A Turn here took steered input; reopen the Thread before undoing Turns",
        },
      };
    }
  }
  const refreshError = await runtime.refresh(derived);
  if (refreshError) return { ok: false, error: refreshError };
  // A Side Chat lists only its own Turns, so only those can be undone.
  const inherited = derived.record.attachedToThreadId
    ? (derived.record.inheritedTurnCount ?? 0)
    : 0;
  const pendingIds = new Set<string>(
    derived.pendingIdentityTurns.map(({ hostTurnId }) => hostTurnId),
  );
  const mappedIndexById = new Map<string, number>(
    derived.record.turnMappings.map((mapping, index) => [mapping.hostTurnId, index]),
  );
  const hasUnconfirmedDisplayedTurn = (turns: readonly JsonObject[]): boolean =>
    turns.some((turn) => {
      if (typeof turn.id !== "string") return false;
      if (pendingIds.has(turn.id)) return true;
      return (
        !mappedIndexById.has(turn.id) &&
        runtime.failedTurnStatus(derived, turn.id) === "unconfirmed"
      );
    });

  let effectiveNumTurns = rollback.numTurns;
  let removeFailedTurnIds: HostTurnId[] | undefined;
  if (rewindBeforeTurnId !== undefined) {
    const targetIndex = mappedIndexById.get(rewindBeforeTurnId);
    const displayedTargetIndex = derived.turns.findIndex((turn) => turn.id === rewindBeforeTurnId);
    if (targetIndex !== undefined) {
      effectiveNumTurns = derived.record.turnMappings.length - targetIndex;
      const undone = derived.record.turnMappings.slice(-effectiveNumTurns);
      if (undone.some((mapping) => derived.steeredTurnIds.has(mapping.hostTurnId))) {
        return {
          ok: false,
          error: {
            code: -32080,
            message: "A Turn here took steered input; reopen the Thread before undoing Turns",
          },
        };
      }
      const undoneDisplayed =
        displayedTargetIndex >= 0
          ? derived.turns.slice(displayedTargetIndex)
          : derived.turns.slice(-effectiveNumTurns);
      if (hasUnconfirmedDisplayedTurn(undoneDisplayed)) {
        return {
          ok: false,
          error: {
            code: -32080,
            message: "External rollback includes a Turn without a confirmed Native identity",
          },
        };
      }
    } else {
      const targetTurn =
        displayedTargetIndex >= 0 ? derived.turns[displayedTargetIndex] : undefined;
      if (
        !targetTurn ||
        targetTurn.status !== "failed" ||
        runtime.failedTurnStatus(derived, rewindBeforeTurnId) === "none"
      ) {
        return {
          ok: false,
          error: { code: -32080, message: "External Rewind boundary is unavailable" },
        };
      }
      const undoneDisplayed = derived.turns.slice(displayedTargetIndex);
      if (hasUnconfirmedDisplayedTurn(undoneDisplayed)) {
        return {
          ok: false,
          error: {
            code: -32080,
            message: "External rollback includes a Turn without a confirmed Native identity",
          },
        };
      }
      if (inherited > 0 && displayedTargetIndex < inherited) {
        return {
          ok: false,
          error: { code: -32602, message: "A Side Chat cannot undo the history it inherited" },
        };
      }
      let firstMappedIndex: number | undefined;
      const unmappedFailedIds: HostTurnId[] = [];
      for (const turn of undoneDisplayed) {
        const turnId = typeof turn.id === "string" ? turn.id : undefined;
        if (!turnId) {
          return {
            ok: false,
            error: { code: -32080, message: "External Rewind boundary is unavailable" },
          };
        }
        const mappedIndex = mappedIndexById.get(turnId);
        if (mappedIndex !== undefined) {
          firstMappedIndex =
            firstMappedIndex === undefined ? mappedIndex : Math.min(firstMappedIndex, mappedIndex);
        } else if (
          turn.status === "failed" &&
          runtime.failedTurnStatus(derived, turnId) === "prunable"
        ) {
          unmappedFailedIds.push(turnId as HostTurnId);
        } else {
          return {
            ok: false,
            error: { code: -32080, message: "External Rewind boundary is unavailable" },
          };
        }
      }
      if (firstMappedIndex === undefined) {
        return executeHostFailedTurnsPrune({
          current: derived,
          removeFailedTurnIds: unmappedFailedIds,
          runtime,
        });
      }
      // Replacing the Native Session cannot transfer an unmatched Host identity from the retained prefix.
      if (
        pendingIds.size > 0 ||
        hasUnconfirmedDisplayedTurn(derived.turns.slice(0, displayedTargetIndex))
      ) {
        return {
          ok: false,
          error: {
            code: -32080,
            message: "External rewind cannot retain a Turn without a confirmed Native identity",
          },
        };
      }
      effectiveNumTurns = derived.record.turnMappings.length - firstMappedIndex;
      removeFailedTurnIds = unmappedFailedIds;
      const undone = derived.record.turnMappings.slice(-effectiveNumTurns);
      if (undone.some((mapping) => derived.steeredTurnIds.has(mapping.hostTurnId))) {
        return {
          ok: false,
          error: {
            code: -32080,
            message: "A Turn here took steered input; reopen the Thread before undoing Turns",
          },
        };
      }
    }
  } else {
    const displayedLastTurn = derived.turns.at(-1);
    if (
      expectedLastTurnId !== undefined &&
      displayedLastTurn?.id === expectedLastTurnId &&
      !mappedIndexById.has(expectedLastTurnId)
    ) {
      if (hasUnconfirmedDisplayedTurn([displayedLastTurn])) {
        return {
          ok: false,
          error: {
            code: -32080,
            message: "External rollback includes a Turn without a confirmed Native identity",
          },
        };
      }
      if (
        displayedLastTurn.status === "failed" &&
        runtime.failedTurnStatus(derived, expectedLastTurnId) === "prunable"
      ) {
        if (inherited > 0 && derived.turns.length <= inherited) {
          return {
            ok: false,
            error: { code: -32602, message: "A Side Chat cannot undo the history it inherited" },
          };
        }
        return executeHostFailedTurnsPrune({
          current: derived,
          removeFailedTurnIds: [expectedLastTurnId],
          runtime,
        });
      }
    }
    if (
      effectiveNumTurns >= 1 &&
      hasUnconfirmedDisplayedTurn(derived.turns.slice(-effectiveNumTurns))
    ) {
      return {
        ok: false,
        error: {
          code: -32080,
          message: "External rollback includes a Turn without a confirmed Native identity",
        },
      };
    }
    if (expectedLastTurnId !== undefined && displayedLastTurn?.id !== expectedLastTurnId) {
      return {
        ok: false,
        error: { code: -32080, message: "External Revert boundary is unavailable" },
      };
    }
    if (
      displayedLastTurn &&
      displayedLastTurn.id !== derived.record.turnMappings.at(-1)?.hostTurnId
    ) {
      return {
        ok: false,
        error: { code: -32080, message: "The last Turn has no Native history to roll back" },
      };
    }
    if (
      expectedLastTurnId !== undefined &&
      derived.record.turnMappings.at(-1)?.hostTurnId !== expectedLastTurnId
    ) {
      return {
        ok: false,
        error: { code: -32080, message: "External Revert boundary is unavailable" },
      };
    }
    if (expectedLastTurnId !== undefined) {
      const undone = derived.record.turnMappings.slice(-effectiveNumTurns);
      if (undone.some((mapping) => derived.steeredTurnIds.has(mapping.hostTurnId))) {
        return {
          ok: false,
          error: {
            code: -32080,
            message: "A Turn here took steered input; reopen the Thread before undoing Turns",
          },
        };
      }
    }
  }
  if (inherited > 0 && effectiveNumTurns > derived.record.turnMappings.length - inherited) {
    return {
      ok: false,
      error: { code: -32602, message: "A Side Chat cannot undo the history it inherited" },
    };
  }
  if (effectiveNumTurns === 1 && derived.session.capabilities.history.rollbackLastTurn) {
    return executeCurrentLastTurnRollback({
      current: derived,
      adapters,
      repository,
      runtime,
      ...(removeFailedTurnIds?.length ? { removeFailedTurnIds } : {}),
      ...(input.environment ? { environment: input.environment } : {}),
    });
  }
  if (rewindBeforeTurnId !== undefined) {
    return executeCurrentMultiTurnRollback({
      current: derived,
      numTurns: effectiveNumTurns,
      adapters,
      repository,
      runtime,
      ...(removeFailedTurnIds?.length ? { removeFailedTurnIds } : {}),
      ...(input.environment ? { environment: input.environment } : {}),
    });
  }

  const derivedRecord = derived.record;
  const forkSource = derivedRecord.forkSource;
  if (!forkSource) {
    return {
      ok: false,
      error: {
        code: -32076,
        message: "External rollback requires an untouched Fork-derived Thread",
      },
    };
  }
  const sourceResolution = await runtime.resolve(forkSource.hostThreadId);
  if (sourceResolution.kind === "error") {
    return { ok: false, error: sourceResolution.error };
  }
  if (sourceResolution.kind !== "external") {
    return {
      ok: false,
      error: { code: -32080, message: "External Fork source is unavailable" },
    };
  }
  const source = sourceResolution.thread;
  if (
    source.id === derived.id ||
    source.harnessId !== derived.harnessId ||
    !source.session.capabilities.history.fork ||
    (source.cwd !== derived.cwd && !source.session.capabilities.history.forkAcrossCwd)
  ) {
    return {
      ok: false,
      error: { code: -32076, message: "External rollback source lineage is unsupported" },
    };
  }
  if (!source.running && !source.admittingTurnId) {
    const sourceRefreshError = await runtime.refresh(source);
    if (sourceRefreshError) return { ok: false, error: sourceRefreshError };
  }

  const sourceRecord = source.record;
  const sourceBoundaryIndex = sourceRecord.turnMappings.findIndex(
    ({ hostTurnId }) => hostTurnId === forkSource.hostTurnId,
  );
  if (sourceBoundaryIndex < 0 || derivedRecord.turnMappings.length !== sourceBoundaryIndex + 1) {
    return {
      ok: false,
      error: {
        code: -32076,
        message: "External rollback requires an untouched Fork-derived Thread",
      },
    };
  }
  const excludedActiveTurnCount =
    source.running || sourceRecord.turnMappings.length > derivedRecord.turnMappings.length ? 1 : 0;
  const retainedCount =
    derivedRecord.turnMappings.length - rollback.numTurns + excludedActiveTurnCount;
  if (retainedCount === derivedRecord.turnMappings.length) {
    return { ok: true, thread: derived.thread };
  }
  const boundary = sourceRecord.turnMappings[retainedCount - 1];
  if (retainedCount < 1 || !boundary?.nativeCheckpointRef) {
    return {
      ok: false,
      error: { code: -32080, message: "External Fork Checkpoint is unavailable" },
    };
  }
  const sourceNativeRef = sourceRecord.nativeSessionRef;
  const adapter = adapters.get(source.harnessId);
  if (!sourceNativeRef || !adapter) {
    return {
      ok: false,
      error: { code: -32079, message: "External Native Session is unavailable" },
    };
  }

  const directories = derived.openDirectories ?? [];
  let opened: Awaited<ReturnType<HarnessAdapter["open"]>>;
  try {
    opened = await adapter.open({
      kind: "fork",
      cwd: derived.cwd,
      ...(directories.length ? { additionalDirectories: directories } : {}),
      environment: threadDelegationEnvironment(input.environment ?? process.env, derived.id),
      sourceRef: sourceNativeRef as NativeSessionRef,
      checkpoint: boundary.nativeCheckpointRef as NativeCheckpointRef,
    });
  } catch {
    return { ok: false, error: { code: -32076, message: "External Thread fork failed" } };
  }
  if (!opened.ok) {
    return { ok: false, error: mapExternalThreadHarnessError(opened.error, "fork") };
  }

  const session = opened.value;
  const finalNativeRef = session.initialState.nativeRef;
  if (
    !finalNativeRef ||
    finalNativeRef.nativeSessionId === sourceNativeRef.nativeSessionId ||
    finalNativeRef.nativeSessionId === derivedRecord.nativeSessionRef?.nativeSessionId
  ) {
    await session.close().catch(() => undefined);
    return {
      ok: false,
      error: { code: -32076, message: "External rollback did not create a distinct Session" },
    };
  }
  const snapshot = await session.readSnapshot();
  if (!snapshot.ok) {
    await session.close().catch(() => undefined);
    return { ok: false, error: mapExternalThreadHarnessError(snapshot.error, "read") };
  }
  if (snapshot.value.turns.length !== retainedCount) {
    await session.close().catch(() => undefined);
    return {
      ok: false,
      error: { code: -32080, message: "External Fork result does not match the rollback boundary" },
    };
  }

  let aligned;
  try {
    aligned = await repository.commitForkRollback(
      derivedRecord,
      sourceRecord,
      finalNativeRef as NativeSessionRef,
      snapshot.value,
    );
  } catch {
    await session.close().catch(() => undefined);
    return {
      ok: false,
      error: { code: -32081, message: "External rollback could not be persisted" },
    };
  }
  const thread = externalThreadValue({
    record: aligned.record,
    turns: ownTurns(aligned.record, aligned.turns),
    sessionId: derived.sessionId,
  });
  const replaced = await runtime.replace(derived, {
    openDirectories: directories,
    record: aligned.record,
    session,
    sessionId: derived.sessionId,
    thread,
    turns: aligned.turns,
    historicalPlans: aligned.historicalPlans,
  });
  return { ok: true, thread: replaced.thread };
}
