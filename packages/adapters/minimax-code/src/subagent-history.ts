import { realpathSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import type {
  HostSubagentState,
  HostThreadSnapshot,
  HostTurnSnapshot,
} from "@codexhost/harness-adapter";
import {
  addHistoryCompaction,
  addHistoryText,
  addHistoryTool,
  historyTurn,
  type SqlRow,
} from "./history-projection.js";
import {
  historyDatabasePath,
  historyError,
  historyLedger,
  ledgerRows,
  missing,
  readJson,
  validateColumns,
} from "./history-storage.js";
import { isSessionId, MiniMaxError, nativeId, record } from "./native.js";
import { delegationItem, subagentState } from "./subagents.js";

function verifyWorkspace(cwd: string, workspace: unknown): void {
  if (
    typeof workspace !== "string" ||
    !path.isAbsolute(workspace) ||
    path.relative(cwd, realpathSync(workspace)) !== ""
  ) {
    throw new MiniMaxError("invalidRequest", "MiniMax Code Subagent belongs to another workspace");
  }
}

function liveRelativeDirectory(id: string, createdAtMs: number): string {
  const date = new Date(createdAtMs).toISOString();
  const day = date.slice(0, 10).replaceAll("-", "/");
  const time = date.slice(11, 23).replaceAll(/[:.]/gu, "-");
  return `${day}/${time}-session_${Buffer.from(id).toString("base64url")}`;
}

function readChildLedger(
  ledger: string,
  id: string,
  cwd: string,
  ingress: Map<unknown, SqlRow>,
): HostThreadSnapshot {
  const turns = new Map<string, HostTurnSnapshot>();
  const calls = new Map<HostTurnSnapshot, Map<string, { name: string; rawInput: unknown }>>();
  for (const row of ledgerRows(ledger)) {
    const message = record(row.message);
    const role = message?.role;
    const key = row.turn_id;
    const messageId = row.message_id;
    if (role === "compactionSummary") {
      if (nativeId(key) && nativeId(messageId)) addHistoryCompaction(turns.get(key), messageId);
      continue;
    }
    if (role !== "user" && role !== "assistant" && role !== "toolResult") continue;
    if (!nativeId(key) || !nativeId(messageId) || !Array.isArray(message?.content)) {
      throw historyError();
    }
    const turn = turns.get(key) ?? historyTurn(id, key, ingress.get(key));
    turns.set(key, turn);
    if (role === "toolResult") {
      const { toolCallId, toolName, isError } = message;
      if (!nativeId(toolCallId) || !nativeId(toolName) || typeof isError !== "boolean") {
        throw historyError();
      }
      const call = calls.get(turn)?.get(toolCallId);
      if (call && call.name !== toolName) throw historyError();
      addHistoryTool(
        turn,
        toolCallId,
        {
          name: toolName,
          rawInput: call?.rawInput,
          rawOutput: message,
          status: isError ? "failed" : "completed",
        },
        cwd,
        !isError,
      );
      continue;
    }
    let text = "";
    let thinking = "";
    const tools: { id: string; name: string; rawInput: unknown }[] = [];
    for (const block of message.content) {
      const part = record(block);
      if (part?.type === "text") {
        if (typeof part.text !== "string") throw historyError();
        text += part.text;
      } else if (role === "assistant" && part?.type === "thinking") {
        if (typeof part.thinking !== "string") throw historyError();
        thinking += part.thinking;
      } else if (role === "assistant" && part?.type === "toolCall") {
        if (!nativeId(part.id) || !nativeId(part.name)) throw historyError();
        tools.push({ id: part.id, name: part.name, rawInput: part.arguments });
      }
    }
    if (role === "user") {
      if (text) turn.input.push({ type: "text", text });
      continue;
    }
    addHistoryText(turn, "reasoning", messageId, thinking);
    addHistoryText(turn, "agentMessage", messageId, text);
    if (tools.length) {
      const byId = calls.get(turn) ?? new Map<string, { name: string; rawInput: unknown }>();
      calls.set(turn, byId);
      for (const tool of tools) {
        byId.set(tool.id, tool);
        addHistoryTool(
          turn,
          tool.id,
          { ...tool, rawOutput: undefined, status: undefined },
          cwd,
          false,
        );
      }
    }
  }
  return { turns: [...turns.values()] };
}

export function readSubagentHistory(
  root: string,
  cwd: string,
  parent: string,
  id: string,
  liveCreatedAtMs?: number,
): HostThreadSnapshot {
  if (!isSessionId(id) || id === parent) {
    throw new MiniMaxError("invalidRequest", "Invalid MiniMax Code Subagent Session ID");
  }
  try {
    const uri = pathToFileURL(historyDatabasePath(root));
    uri.searchParams.set("mode", "ro");
    uri.searchParams.set("immutable", "1");
    const db = new DatabaseSync(uri, { readOnly: true });
    try {
      validateColumns(db, "local_runtime_sessions", {
        session_id: "TEXT",
        parent_session_id: "TEXT",
        session_kind: "TEXT",
        workspace_dir: "TEXT",
        history_relative_dir: "TEXT",
      });
      validateColumns(db, "local_runtime_turn_ingress", {
        session_id: "TEXT",
        turn_id: "TEXT",
        status: "TEXT",
        accepted_at_ms: "INTEGER",
        completed_at_ms: "INTEGER",
      });
      const query = db.prepare(
        "SELECT parent_session_id, session_kind, workspace_dir, history_relative_dir FROM local_runtime_sessions WHERE session_id = ?",
      );
      const parentRow = query.get(parent);
      const child = query.get(id);
      if (parentRow) verifyWorkspace(cwd, parentRow.workspace_dir);
      let ledger: string;
      if (child) {
        if (!parentRow || child.parent_session_id !== parent || child.session_kind !== "task") {
          throw new MiniMaxError(
            "invalidRequest",
            "MiniMax Code Session is not a direct Subagent of this parent",
          );
        }
        verifyWorkspace(cwd, child.workspace_dir);
        ledger = historyLedger(root, id, child.history_relative_dir);
      } else if (liveCreatedAtMs !== undefined) {
        // An immutable reader cannot see uncheckpointed WAL rows. The live direct child
        // association provides the exact dated path, never a directory search.
        ledger = historyLedger(
          root,
          id,
          liveRelativeDirectory(id, liveCreatedAtMs),
          liveCreatedAtMs,
        );
      } else {
        throw new MiniMaxError(
          "sessionNotFound",
          "MiniMax Code Subagent is not in checkpointed history and has no live transcript location",
        );
      }
      const ingress = db
        .prepare(
          "SELECT turn_id, status, accepted_at_ms, completed_at_ms FROM local_runtime_turn_ingress WHERE session_id = ?",
        )
        .all(id);
      const metadata = new Map(ingress.map((row) => [row.turn_id, row]));
      if (metadata.size !== ingress.length) throw historyError();
      return readChildLedger(ledger, id, cwd, metadata);
    } finally {
      db.close();
    }
  } catch (error) {
    if (error instanceof MiniMaxError) throw error;
    if (missing(error)) {
      throw new MiniMaxError(
        "sessionNotFound",
        "MiniMax Code Subagent transcript or native database is not present yet",
      );
    }
    throw historyError(
      "Cannot read MiniMax Code Subagent history from the verified SQLite and JSONL layout",
    );
  }
}

export function addHistoricalDelegations(
  db: DatabaseSync,
  parent: string,
  turns: Map<string, HostTurnSnapshot>,
  groups: Map<string, Map<string, HostSubagentState>>,
): void {
  try {
    const tasks = db
      .prepare(
        `SELECT s.session_id, s.title, b.status, b.record_json
      FROM local_runtime_background_tasks b JOIN local_runtime_sessions s
        ON s.session_id = json_extract(b.record_json, '$.metadata.childSessionId')
      WHERE b.kind = 'subagent' AND b.owner_session_id = ?
        AND s.parent_session_id = ? AND s.session_kind = 'task'
      ORDER BY b.created_at_ms, b.task_id`,
      )
      .all(parent, parent);
    for (const task of tasks) {
      if (
        !isSessionId(task.session_id) ||
        typeof task.status !== "string" ||
        typeof task.record_json !== "string"
      )
        continue;
      const data = readJson(task.record_json);
      const metadata = record(data.metadata);
      const key = metadata?.parentTurnId;
      if (metadata?.parentSessionId !== parent || !nativeId(key) || !turns.has(key)) continue;
      const group = groups.get(key) ?? new Map<string, HostSubagentState>();
      groups.set(key, group);
      const journal = group.get(task.session_id);
      group.set(
        task.session_id,
        subagentState(
          task.session_id,
          data.description ?? task.title ?? journal?.description,
          metadata.agentName ?? journal?.role,
          metadata.executionMode === "background" ||
            (metadata.executionMode !== "foreground" && journal?.background === true),
          task.status,
          journal?.resultSummary,
        ),
      );
    }
  } catch {
    // An unrecognized optional Subagent schema must not prevent root history recovery.
  }
  for (const [key, children] of groups) {
    const states = [...children.values()];
    const first = states[0];
    if (first)
      turns.get(key)?.items.push({
        item: delegationItem(first.subagentId, states),
        outcome: { status: "succeeded" },
      });
  }
}
