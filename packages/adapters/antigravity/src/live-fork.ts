import { existsSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { projectReplayedEventsToTurns } from "./acp-projection.js";
import type { AntigravityAppDataDir } from "./native-app-data.js";
import { readNativeHistory } from "./native-replay.js";
import { readPromptWindows, type AntigravityPromptWindow } from "./prompt-windows.js";
import { antigravityHome } from "./usage-statistics.js";

const SUBAGENT_BUSY_MESSAGE = "A native Subagent is not idle; retry after it settles";

export interface AntigravityLiveForkContext {
  /** Committed user-input count before the running foreground Turn, or undefined when foreground is idle. */
  readonly activeTurnIndex?: number;
  /** Subagent conversation IDs spawned by the currently running foreground Turn. */
  readonly activeTurnSubagentIds?: ReadonlySet<string>;
  /** Subagent conversation IDs currently tracked as running or pending in memory. */
  readonly runningSubagentIds?: ReadonlySet<string>;
}

export interface LiveForkSummaryState {
  readonly allowedDiscardedSubagentIds: ReadonlySet<string>;
  readonly snapshotRunningSubagentIds: ReadonlySet<string>;
}

export function recordConfirmedTurnCheckpoints(
  turns: readonly { checkpoint?: { checkpointId: string } }[],
  target: Set<string>,
): void {
  for (const turn of turns) {
    if (turn.checkpoint?.checkpointId) target.add(turn.checkpoint.checkpointId);
  }
}

export async function readConfirmedHistoryTurns(params: {
  nativeSessionId: string;
  cwd: string;
  home: string;
  appDataDir?: AntigravityAppDataDir;
  promptWindows: readonly AntigravityPromptWindow[] | (() => readonly AntigravityPromptWindow[]);
  outputLimit?: number | undefined;
}) {
  const { events, eventTimestamps, turnCount } = await readNativeHistory(
    params.nativeSessionId,
    params.home,
    {
      promptWindows: params.promptWindows,
      ...(params.appDataDir ? { appDataDir: params.appDataDir } : {}),
    },
  );
  const turns = projectReplayedEventsToTurns({
    nativeSessionId: params.nativeSessionId,
    cwd: params.cwd,
    events,
    eventTimestamps,
    ...(params.outputLimit !== undefined ? { outputLimit: params.outputLimit } : {}),
  });
  return { turns, turnCount };
}

export async function readAntigravityThreadSnapshot(params: {
  nativeSessionId: string;
  cwd: string;
  adapterEnvironment: NodeJS.ProcessEnv;
  environment?: Readonly<Record<string, string | undefined>> | undefined;
  appDataDir?: AntigravityAppDataDir;
  outputLimit?: number | undefined;
}) {
  const environment: NodeJS.ProcessEnv = { ...params.adapterEnvironment };
  if (params.environment) {
    for (const [key, value] of Object.entries(params.environment)) {
      if (value !== undefined) environment[key] = value;
    }
  }
  const promptWindows = await readPromptWindows(
    params.nativeSessionId,
    environment,
    params.appDataDir,
  ).catch(() => []);
  return readConfirmedHistoryTurns({
    nativeSessionId: params.nativeSessionId,
    cwd: params.cwd,
    home: antigravityHome(environment),
    ...(params.appDataDir ? { appDataDir: params.appDataDir } : {}),
    promptWindows,
    outputLimit: params.outputLimit,
  });
}

export async function seedConfirmedCheckpointsFromHistory(params: {
  nativeSessionId: string;
  cwd: string;
  home: string;
  appDataDir?: AntigravityAppDataDir;
  promptWindows: () => readonly AntigravityPromptWindow[];
  outputLimit?: number | undefined;
  confirmedCheckpoints: Set<string>;
}): Promise<number> {
  try {
    const value = await readNativeHistory(params.nativeSessionId, params.home, {
      promptWindows: params.promptWindows,
      ...(params.appDataDir ? { appDataDir: params.appDataDir } : {}),
    });
    const turns = projectReplayedEventsToTurns({
      nativeSessionId: params.nativeSessionId,
      cwd: params.cwd,
      events: value.events,
      eventTimestamps: value.eventTimestamps,
      ...(params.outputLimit !== undefined ? { outputLimit: params.outputLimit } : {}),
    });
    recordConfirmedTurnCheckpoints(turns, params.confirmedCheckpoints);
    return value.wakeWatermark;
  } catch {
    return -1;
  }
}

export function resolveAntigravityLiveForkContext(params: {
  checkpointId: string;
  home: string;
  expectedHome: string;
  confirmedCount: number | null;
  confirmedCheckpoints: ReadonlySet<string>;
  opening: boolean;
  configuring: boolean;
  historyOperation: boolean;
  closed: boolean;
  faulted: boolean;
  activeTurn?: {
    promptPhase: "notSubmitted" | "submitted" | "returned";
    wakeInteraction?: boolean;
    spawnedSubagentIds: ReadonlySet<string>;
  };
  runningSubagentIds: readonly string[];
}): AntigravityLiveForkContext | undefined {
  if (
    params.opening ||
    params.configuring ||
    params.historyOperation ||
    params.closed ||
    params.faulted ||
    params.home !== params.expectedHome ||
    !params.confirmedCheckpoints.has(params.checkpointId)
  ) {
    return undefined;
  }
  const runningSubagentIds = new Set(params.runningSubagentIds);
  if (params.activeTurn && !params.activeTurn.wakeInteraction) {
    if (
      params.confirmedCount === null ||
      (params.activeTurn.promptPhase !== "submitted" &&
        params.activeTurn.promptPhase !== "returned")
    ) {
      return undefined;
    }
    return {
      activeTurnIndex: params.confirmedCount,
      activeTurnSubagentIds: new Set(params.activeTurn.spawnedSubagentIds),
      runningSubagentIds,
    };
  }
  return { runningSubagentIds };
}

function hasStepsColumn(db: DatabaseSync, columnName: string): boolean {
  const columns = db.prepare("PRAGMA table_info(steps)").all() as { name?: unknown }[];
  return columns.some((col) => col.name === columnName);
}

export function resolveLiveForkCutoff(params: {
  source: DatabaseSync;
  userTurnCount: number;
  selectedIdx: number;
  cutoff: number | undefined;
  activeTurnIndex: number | undefined;
  unsettledWakeStepIndex: number | undefined;
  hasStatusColumn: boolean;
  createError(message: string): Error;
}): number | undefined {
  const {
    source,
    userTurnCount,
    selectedIdx,
    activeTurnIndex,
    unsettledWakeStepIndex,
    hasStatusColumn,
    createError,
  } = params;
  let { cutoff } = params;
  if (activeTurnIndex !== undefined) {
    if (cutoff === undefined && userTurnCount <= activeTurnIndex) {
      throw createError(
        "The running Antigravity Turn has no committed user input yet; retry shortly",
      );
    }
    if (userTurnCount > activeTurnIndex) {
      const activeStep = source
        .prepare("SELECT idx FROM steps WHERE step_type = 14 ORDER BY idx LIMIT 1 OFFSET ?")
        .get(activeTurnIndex);
      const activeStepIdx = activeStep ? Number(activeStep.idx) : undefined;
      if (
        activeStepIdx === undefined ||
        selectedIdx >= activeStepIdx ||
        cutoff === undefined ||
        cutoff > activeStepIdx
      ) {
        throw createError(
          "Fork requires a confirmed completed Turn before the running Antigravity Turn; retry when idle",
        );
      }
    }
    if (hasStatusColumn && cutoff !== undefined) {
      const inFlight = source
        .prepare("SELECT 1 FROM steps WHERE idx < ? AND status IN (1, 2, 8, 9, 11) LIMIT 1")
        .get(cutoff);
      if (inFlight) {
        throw createError(
          "An earlier Antigravity Turn still has an operation in flight; retry shortly",
        );
      }
    }
    return cutoff;
  }
  if (
    cutoff === undefined &&
    unsettledWakeStepIndex !== undefined &&
    unsettledWakeStepIndex > selectedIdx
  ) {
    cutoff = unsettledWakeStepIndex;
  }
  if (hasStatusColumn) {
    const inFlight =
      cutoff !== undefined
        ? source
            .prepare("SELECT 1 FROM steps WHERE idx < ? AND status IN (1, 2, 8, 9, 11) LIMIT 1")
            .get(cutoff)
        : source.prepare("SELECT 1 FROM steps WHERE status IN (1, 2, 8, 9, 11) LIMIT 1").get();
    if (inFlight) {
      throw createError("A background Antigravity operation is in flight; retry shortly");
    }
  }
  return cutoff;
}

export function assertLiveNumericRetention(params: {
  source: DatabaseSync;
  userTurnCount: number;
  retained: number | undefined;
  cutoff: number | undefined;
  activeTurnIndex: number | undefined;
  hasStatusColumn: boolean;
  createError(message: string): Error;
}): void {
  const { source, userTurnCount, retained, cutoff, activeTurnIndex, hasStatusColumn, createError } =
    params;
  if (activeTurnIndex !== undefined) {
    if (retained === undefined || retained > activeTurnIndex) {
      throw createError(
        "Fork requires a confirmed completed Turn before the running Antigravity Turn; retry when idle",
      );
    }
    if (cutoff === undefined && userTurnCount <= activeTurnIndex) {
      throw createError(
        "The running Antigravity Turn has no committed user input yet; retry shortly",
      );
    }
  }
  if (hasStatusColumn) {
    const inFlight =
      cutoff !== undefined
        ? source
            .prepare("SELECT 1 FROM steps WHERE idx < ? AND status IN (1, 2, 8, 9, 11) LIMIT 1")
            .get(cutoff)
        : source.prepare("SELECT 1 FROM steps WHERE status IN (1, 2, 8, 9, 11) LIMIT 1").get();
    if (inFlight) {
      throw createError(
        activeTurnIndex !== undefined
          ? "An earlier Antigravity Turn still has an operation in flight; retry shortly"
          : "A background Antigravity operation is in flight; retry shortly",
      );
    }
  }
}

export function subagentAppearsInSteps(
  db: DatabaseSync,
  subagentId: string,
  bounds?: { lt?: number; gte?: number },
  hasStepPayload?: boolean,
): boolean | undefined {
  if (!subagentId) return undefined;
  if (!(hasStepPayload ?? hasStepsColumn(db, "step_payload"))) return undefined;
  const needle = Buffer.from(subagentId, "utf8");
  if (bounds?.lt !== undefined) {
    return Boolean(
      db
        .prepare(
          "SELECT 1 FROM steps WHERE idx < ? AND instr(CAST(step_payload AS BLOB), ?) > 0 LIMIT 1",
        )
        .get(bounds.lt, needle),
    );
  }
  if (bounds?.gte !== undefined) {
    return Boolean(
      db
        .prepare(
          "SELECT 1 FROM steps WHERE idx >= ? AND instr(CAST(step_payload AS BLOB), ?) > 0 LIMIT 1",
        )
        .get(bounds.gte, needle),
    );
  }
  return Boolean(
    db
      .prepare("SELECT 1 FROM steps WHERE instr(CAST(step_payload AS BLOB), ?) > 0 LIMIT 1")
      .get(needle),
  );
}

function readRunningSubagentIdsFromSummaries(
  DatabaseSyncCtor: typeof DatabaseSync,
  sourceId: string,
  summaryPath: string,
  createError: (message: string) => Error,
): string[] {
  if (!existsSync(summaryPath)) return [];
  const summaries = new DatabaseSyncCtor(summaryPath, { readOnly: true });
  try {
    const columns = summaries.prepare("PRAGMA table_info(conversation_summaries)").all() as {
      name?: unknown;
    }[];
    if (
      !columns.some((col) => col.name === "parent_conversation_id") ||
      !columns.some((col) => col.name === "status")
    ) {
      return [];
    }
    const rows = summaries
      .prepare(
        `SELECT conversation_id FROM conversation_summaries
         WHERE parent_conversation_id = ? AND status IS NOT 'CASCADE_RUN_STATUS_IDLE'`,
      )
      .all(sourceId);
    const ids: string[] = [];
    for (const row of rows) {
      if (typeof row.conversation_id !== "string" || !row.conversation_id) {
        throw createError(SUBAGENT_BUSY_MESSAGE);
      }
      ids.push(row.conversation_id);
    }
    return ids;
  } finally {
    summaries.close();
  }
}

export function validateLiveForkSubagents(params: {
  DatabaseSyncCtor: typeof DatabaseSync;
  source: DatabaseSync;
  sourceId: string;
  summaryPath: string;
  cutoff: number | undefined;
  activeTurnIndex: number | undefined;
  activeTurnSubagentIds?: ReadonlySet<string> | undefined;
  runningSubagentIds?: ReadonlySet<string> | undefined;
  hasStepPayload: boolean;
  createError(message: string): Error;
}): LiveForkSummaryState {
  const {
    DatabaseSyncCtor,
    source,
    sourceId,
    summaryPath,
    cutoff,
    activeTurnIndex,
    activeTurnSubagentIds,
    runningSubagentIds,
    hasStepPayload,
    createError,
  } = params;
  const snapshotRunningSubagentIds = new Set<string>(runningSubagentIds ?? []);
  for (const subId of readRunningSubagentIdsFromSummaries(
    DatabaseSyncCtor,
    sourceId,
    summaryPath,
    createError,
  )) {
    snapshotRunningSubagentIds.add(subId);
  }
  const allowedDiscardedSubagentIds = new Set<string>();
  for (const subId of snapshotRunningSubagentIds) {
    if (cutoff === undefined) throw createError(SUBAGENT_BUSY_MESSAGE);
    const inPrefix = subagentAppearsInSteps(source, subId, { lt: cutoff }, hasStepPayload);
    if (inPrefix !== false) throw createError(SUBAGENT_BUSY_MESSAGE);
    const ownedByDiscardedTail =
      (activeTurnIndex !== undefined && activeTurnSubagentIds?.has(subId)) ||
      subagentAppearsInSteps(source, subId, { gte: cutoff }, hasStepPayload) === true;
    if (!ownedByDiscardedTail) throw createError(SUBAGENT_BUSY_MESSAGE);
    allowedDiscardedSubagentIds.add(subId);
  }
  return { allowedDiscardedSubagentIds, snapshotRunningSubagentIds };
}

export function assertDerivedSummarySubagentsIdle(params: {
  summaries: DatabaseSync;
  derived: DatabaseSync;
  sourceId: string;
  liveFork: LiveForkSummaryState;
  createError(message: string): Error;
}): void {
  const { summaries, derived, sourceId, liveFork, createError } = params;
  const runningRows = summaries
    .prepare(
      `SELECT conversation_id FROM conversation_summaries
       WHERE parent_conversation_id = ? AND status IS NOT 'CASCADE_RUN_STATUS_IDLE'`,
    )
    .all(sourceId);
  const hasStepPayload = hasStepsColumn(derived, "step_payload");
  for (const runningRow of runningRows) {
    const cid = runningRow.conversation_id;
    if (typeof cid !== "string" || !cid) throw createError(SUBAGENT_BUSY_MESSAGE);
    if (liveFork.allowedDiscardedSubagentIds.has(cid)) continue;
    if (
      liveFork.snapshotRunningSubagentIds.has(cid) ||
      subagentAppearsInSteps(derived, cid, undefined, hasStepPayload) !== false
    ) {
      throw createError(SUBAGENT_BUSY_MESSAGE);
    }
  }
}
