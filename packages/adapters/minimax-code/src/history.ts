import { realpathSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type {
  HostSubagentState,
  HostThreadSnapshot,
  HostTurnSnapshot,
} from "@codexhost/harness-adapter";
import {
  nativeSessionRefSchema,
  type NativeSessionRef,
  type NativeTurnRef,
} from "@codexhost/shared-contracts";
import {
  addHistoryCompaction,
  addHistoryText,
  addHistoryTool,
  historyTurn,
  turnRef,
  type SqlRow,
} from "./history-projection.js";
import {
  exactPath,
  historyError,
  historyLedger,
  ledgerRows,
  missing,
  readJson,
  validateColumns,
  withHistoryDatabase,
} from "./history-storage.js";
import { HARNESS_ID, isSessionId, MiniMaxError, nativeId, record } from "./native.js";
import { questionnaireRequestId } from "./questionnaire.js";
import { addHistoricalDelegations } from "./subagent-history.js";
import { taskResultState } from "./subagents.js";

const LOCATOR_KIND = "mcode-data-root-v1";

export function sessionRef(id: string, root: string): NativeSessionRef {
  if (!isSessionId(id)) throw historyError("Invalid MiniMax Code Session ID");
  return nativeSessionRefSchema.parse({
    harnessId: HARNESS_ID,
    nativeSessionId: id,
    locator: { kind: LOCATOR_KIND, dataRoot: root },
    formatVersion: 1,
  });
}

export function validateSessionRef(ref: NativeSessionRef, root: string): string {
  const parsed = nativeSessionRefSchema.safeParse(ref);
  const locator = record(parsed.data?.locator);
  if (
    !parsed.success ||
    ref.harnessId !== HARNESS_ID ||
    !isSessionId(ref.nativeSessionId) ||
    locator?.kind !== LOCATOR_KIND ||
    locator.dataRoot !== root ||
    Object.keys(locator).length !== 2
  ) {
    throw new MiniMaxError(
      "invalidRequest",
      "MiniMax Code Session ref does not match this data root",
    );
  }
  return ref.nativeSessionId;
}

export function validateKnownTurns(
  snapshot: HostThreadSnapshot,
  refs: readonly NativeTurnRef[],
): void {
  let next = 0;
  for (const ref of refs) {
    const index = snapshot.turns.findIndex(
      ({ nativeTurnRef: actual }, i) =>
        i >= next &&
        ref.formatVersion === actual.formatVersion &&
        ref.harnessId === actual.harnessId &&
        ref.nativeSessionId === actual.nativeSessionId &&
        ref.nativeTurnKey === actual.nativeTurnKey,
    );
    if (index < 0)
      throw new MiniMaxError(
        "invalidRequest",
        "Known MiniMax Code Turn refs do not match native history order",
      );
    next = index + 1;
  }
}

function withHistory<T>(
  root: string,
  cwd: string,
  id: string,
  read: (db: DatabaseSync, ledger: string) => T,
): T {
  if (!isSessionId(id)) throw historyError("Invalid MiniMax Code Session ID");
  try {
    return withHistoryDatabase(root, (db) => {
      validateColumns(db, "local_runtime_sessions", {
        session_id: "TEXT",
        workspace_dir: "TEXT",
        history_relative_dir: "TEXT",
      });
      validateColumns(db, "local_runtime_message_rows", {
        id: "INTEGER",
        session_id: "TEXT",
        msg_id: "TEXT",
        role: "TEXT",
        turn_id: "TEXT",
        data_json: "TEXT",
      });
      validateColumns(db, "local_runtime_turn_ingress", {
        session_id: "TEXT",
        turn_id: "TEXT",
        status: "TEXT",
        accepted_sequence: "INTEGER",
        accepted_at_ms: "INTEGER",
        completed_at_ms: "INTEGER",
      });
      const session = db
        .prepare(
          "SELECT workspace_dir, history_relative_dir FROM local_runtime_sessions WHERE session_id = ?",
        )
        .get(id);
      if (!session)
        throw new MiniMaxError("sessionNotFound", "MiniMax Code Session is not in native history");
      const workspace = session.workspace_dir;
      if (
        typeof workspace !== "string" ||
        !path.isAbsolute(workspace) ||
        path.relative(cwd, realpathSync(workspace)) !== ""
      ) {
        throw new MiniMaxError(
          "invalidRequest",
          "MiniMax Code Session belongs to another workspace",
        );
      }
      return read(db, historyLedger(root, id, session.history_relative_dir));
    });
  } catch (error) {
    if (error instanceof MiniMaxError) throw error;
    if (missing(error))
      throw new MiniMaxError(
        "sessionNotFound",
        "MiniMax Code durable Session history is not present yet",
      );
    throw historyError();
  }
}

function journalData(row: SqlRow): Record<string, unknown> {
  if (typeof row.data_json !== "string") throw historyError();
  const data = readJson(row.data_json);
  if (
    data.msg_id !== row.msg_id ||
    (data.turn_id != null && data.turn_id !== row.turn_id) ||
    (data.turnId != null && data.turnId !== row.turn_id)
  )
    throw historyError();
  return data;
}

function journalRecord(value: unknown) {
  if (typeof value !== "string") return record(value);
  try {
    return record(JSON.parse(value));
  } catch {
    return undefined;
  }
}

function questionnaireTurnKeys(
  db: DatabaseSync,
  sessionId: string,
  requestId: string,
  toolCallId: string,
): Set<string> {
  const keys = new Set<string>();
  const request = db
    .prepare(
      "SELECT request_id FROM questionnaire_requests WHERE session_id = ? AND request_id = ?",
    )
    .all(sessionId, requestId);
  if (request.length > 1) throw historyError();
  if (!request.length) return keys;
  // The request row can have a NULL msg_id. The assistant's journal result carries the join.
  for (const row of db
    .prepare(
      "SELECT msg_id, turn_id, data_json FROM local_runtime_message_rows WHERE session_id = ? AND role = 'assistant' AND instr(data_json, ?) > 0",
    )
    .iterate(sessionId, requestId)) {
    const { tool_calls: tools } = journalData(row);
    if (!Array.isArray(tools)) continue;
    for (const value of tools) {
      const tool = record(value);
      if (tool?.tool_name !== "ask_user" || tool.tool_call_id !== toolCallId) continue;
      if (questionnaireRequestId(journalRecord(tool.tool_call_result_data)) !== requestId) continue;
      if (!nativeId(row.turn_id)) throw historyError("Invalid MiniMax Code questionnaire identity");
      keys.add(row.turn_id);
    }
  }
  return keys;
}

export function declaredTurnChain(metadata: unknown): readonly string[] | undefined {
  if (metadata == null) return;
  const meta = record(metadata);
  if (meta && !("minimax-code/turn" in meta)) return;
  const turn = record(meta?.["minimax-code/turn"]);
  if (!turn || !nativeId(turn.turnId)) throw historyError("Invalid MiniMax Code Turn metadata");
  const { continuationTurnIds = [] } = turn;
  if (!Array.isArray(continuationTurnIds) || !continuationTurnIds.every(nativeId))
    throw historyError("Invalid MiniMax Code continuation Turn IDs");
  const chain = [turn.turnId, ...continuationTurnIds];
  if (new Set(chain).size !== chain.length) throw historyError("Duplicate MiniMax Code Turn ID");
  return chain;
}

export function readTurnIds(root: string, cwd: string, id: string): Set<string> {
  return withHistory(
    root,
    cwd,
    id,
    (db) =>
      new Set(
        db
          .prepare("SELECT turn_id FROM local_runtime_turn_ingress WHERE session_id = ?")
          .all(id)
          .map((row) => String(row.turn_id)),
      ),
  );
}

/** An output-free failure can still carry a durable claim owned by this ACP process. */
export function correlatedFailedTurn(
  root: string,
  cwd: string,
  id: string,
  before: ReadonlySet<string>,
  pid: number,
): NativeTurnRef | undefined {
  return withHistory(root, cwd, id, (db) => {
    // Older native schemas do not expose process ownership.
    if (
      !db
        .prepare("PRAGMA table_info(local_runtime_turn_ingress)")
        .all()
        .some((column) => column.name === "input_metadata_json" && column.type === "TEXT")
    )
      return;
    const owned = db
      .prepare(
        "SELECT turn_id, status, input_metadata_json FROM local_runtime_turn_ingress WHERE session_id = ?",
      )
      .all(id)
      .filter((row) => {
        if (
          !nativeId(row.turn_id) ||
          before.has(row.turn_id) ||
          typeof row.input_metadata_json !== "string"
        )
          return false;
        const metadata = readJson(row.input_metadata_json);
        const ownership = record(record(metadata.pluginHookSession)?.ownership);
        return (
          ownership?.turnId === row.turn_id &&
          ownership.phase === "activated" &&
          typeof ownership.claimId === "string" &&
          ownership.claimId.startsWith(`turn-lease:${pid}:`)
        );
      });
    const [turn] = owned;
    if (owned.length !== 1 || turn?.status !== "failed" || !nativeId(turn.turn_id)) return;
    const users = db
      .prepare(
        "SELECT msg_id, turn_id, data_json FROM local_runtime_message_rows WHERE session_id = ? AND turn_id = ? AND role = 'user'",
      )
      .all(id, turn.turn_id);
    if (!users.some((row) => typeof journalData(row).msg_content === "string")) return;
    return turnRef(id, turn.turn_id);
  });
}

/** Only IDs observed on this ACP connection can establish a live Turn's identity. */
export function correlatedTurn(
  root: string,
  cwd: string,
  id: string,
  ids: ReadonlySet<string>,
  questionnaireCalls: ReadonlyMap<string, string>,
  terminal: string,
  declared?: readonly string[],
): NativeTurnRef | undefined {
  if (!ids.size && !questionnaireCalls.size) return;
  return withHistory(root, cwd, id, (db, ledger) => {
    const query = db.prepare(
      "SELECT msg_id, role, turn_id, data_json FROM local_runtime_message_rows WHERE session_id = ? AND msg_id = ?",
    );
    const allowed = declared && new Set(declared);
    let observed: string | undefined;
    function observe(key: string) {
      if (allowed ? !allowed.has(key) : observed !== undefined && observed !== key)
        throw historyError("MiniMax Code ACP messages refer to multiple native Turns");
      observed = key;
    }
    let pending = false;
    for (const messageId of ids) {
      const rows = query.all(id, messageId);
      if (!rows.length) {
        pending = true;
        continue;
      }
      const [row] = rows;
      if (rows.length !== 1 || row?.role !== "assistant" || !nativeId(row.turn_id))
        throw historyError("Invalid MiniMax Code ACP message identity");
      journalData(row);
      observe(row.turn_id);
    }
    if (questionnaireCalls.size) {
      validateColumns(db, "questionnaire_requests", { session_id: "TEXT", request_id: "TEXT" });
      for (const [requestId, toolCallId] of questionnaireCalls) {
        const keys = questionnaireTurnKeys(db, id, requestId, toolCallId);
        const [matched] = keys;
        if (keys.size > 1)
          throw historyError("MiniMax Code ACP updates refer to multiple native Turns");
        if (!matched) pending = true;
        else observe(matched);
      }
    }
    if (!observed || pending) return;
    const chain = declared ?? [observed];
    const key = chain[0]!;
    const ingress = db.prepare(
      "SELECT status FROM local_runtime_turn_ingress WHERE session_id = ? AND turn_id = ?",
    );
    const terminalStatus = (status: unknown): boolean =>
      status === "completed" || status === "failed" || status === "aborted";
    for (const [index, turnId] of chain.entries()) {
      const rows = ingress.all(id, turnId);
      if (rows.length > 1) throw historyError();
      const actual = rows[0]?.status;
      const expected = index === chain.length - 1 ? terminal : "completed";
      if (actual === expected) continue;
      // A settled row that contradicts the prompt outcome will never converge
      // by polling; report it now instead of retrying for five seconds.
      if (terminalStatus(actual))
        throw historyError("MiniMax Code history conflicts with the reported Turn outcome");
      return;
    }
    // The compacted ledger may lack this Turn. Its journal still needs the original user row.
    const user = db
      .prepare(
        "SELECT msg_id, turn_id, data_json FROM local_runtime_message_rows WHERE session_id = ? AND turn_id = ? AND role = 'user'",
      )
      .all(id, key);
    if (!user.some((row) => typeof journalData(row).msg_content === "string")) return;
    exactPath(path.dirname(ledger), ledger);
    return turnRef(id, key);
  });
}

function addJournalItems(
  turn: HostTurnSnapshot,
  data: Record<string, unknown>,
  cwd: string,
  children?: Map<string, HostSubagentState>,
): void {
  if (typeof data.msg_id !== "string") throw historyError();
  addHistoryText(turn, "reasoning", data.msg_id, data.thinking_content);
  addHistoryText(turn, "agentMessage", data.msg_id, data.msg_content);
  if (!Array.isArray(data.tool_calls)) return;
  for (const value of data.tool_calls) {
    const tool = record(value);
    if (!nativeId(tool?.tool_call_id)) continue;
    const input = journalRecord(tool.tool_call_args);
    const rawOutput = journalRecord(tool.tool_call_result_data);
    const result = record(rawOutput?.result) ?? rawOutput;
    const status = result?.isError === true ? "failed" : result ? "completed" : undefined;
    const update = {
      name: tool.tool_name,
      rawInput: input ?? tool.tool_call_args,
      rawOutput: result,
      status,
    };
    if (children) {
      const child = taskResultState(update);
      if (child && child.subagentId !== turn.nativeTurnRef.nativeSessionId) {
        children.set(child.subagentId, child);
      }
    }
    addHistoryTool(turn, tool.tool_call_id, update, cwd, tool.tool_call_status === 2);
  }
}

function addLedgerCompactions(ledger: string, turns: Map<string, HostTurnSnapshot>): void {
  for (const row of ledgerRows(ledger)) {
    const data = record(row.message);
    if (data?.role !== "compactionSummary" || !nativeId(row.turn_id) || !nativeId(row.message_id))
      continue;
    addHistoryCompaction(turns.get(row.turn_id), row.message_id);
  }
}

export function readHistory(
  root: string,
  cwd: string,
  id: string,
  includeDelegations = true,
): HostThreadSnapshot {
  return withHistory(root, cwd, id, (db, ledger) => {
    const ingress = db
      .prepare(
        "SELECT turn_id, status, accepted_at_ms, completed_at_ms, accepted_sequence FROM local_runtime_turn_ingress WHERE session_id = ?",
      )
      .all(id);
    const metadata = new Map(ingress.map((row) => [row.turn_id, row]));
    if (metadata.size !== ingress.length) throw historyError();
    const turns = new Map<string, HostTurnSnapshot>();
    const groups = new Map<string, Map<string, HostSubagentState>>();
    for (const row of db
      .prepare(
        "SELECT msg_id, role, turn_id, data_json FROM local_runtime_message_rows WHERE session_id = ? ORDER BY id",
      )
      .iterate(id)) {
      if (!nativeId(row.turn_id) || (row.role !== "user" && row.role !== "assistant")) continue;
      const data = journalData(row);
      const key = row.turn_id;
      const turn = turns.get(key) ?? historyTurn(id, key, metadata.get(key));
      turns.set(key, turn);
      if (row.role === "user" && typeof data.msg_content === "string")
        turn.input.push({ type: "text", text: data.msg_content });
      if (row.role === "assistant") {
        const children = includeDelegations
          ? (groups.get(key) ?? new Map<string, HostSubagentState>())
          : undefined;
        addJournalItems(turn, data, cwd, children);
        if (children?.size) groups.set(key, children);
      }
    }
    addLedgerCompactions(ledger, turns);
    if (includeDelegations) addHistoricalDelegations(db, id, turns, groups);
    return { turns: [...turns.values()] };
  });
}
