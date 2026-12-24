import { lstat, realpath } from "node:fs/promises";
import { join, relative } from "node:path";
import { optionalLstat } from "@codexhost/harness-adapter/session-import";

type Row = Record<string, unknown>;

export function running(row: Row) {
  if (
    row.not_fully_idle === 1 ||
    row.status === "CASCADE_RUN_STATUS_RUNNING" ||
    row.status === "CASCADE_RUN_STATUS_BUSY" ||
    row.status === "CASCADE_RUN_STATUS_CANCELING"
  )
    return true;
  return row.status === "CASCADE_RUN_STATUS_IDLE" && row.not_fully_idle === 0 ? false : null;
}

// Dispatch, Stop and recovery consult the same root and direct children.
// Only a missing row in a working index can use live Hub confirmation.
export async function nativeActivity(
  home: string,
  id: string,
  purpose: "idle" | "control" = "idle",
) {
  const path = join(home, ".gemini", "antigravity", "conversation_summaries.db");
  const info = await optionalLstat(path);
  if (!info) return "unindexed";
  if (!info.isFile() || relative(path, await realpath(path))) return "blocked";
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const columns = new Set(
      db
        .prepare("PRAGMA table_info(conversation_summaries)")
        .all()
        .map((c) => c.name),
    );
    // Legacy profiles may have a discovery-only index or lack parent links.
    if (!columns.has("status") && !columns.has("not_fully_idle")) return "unindexed";
    const children = columns.has("parent_conversation_id");
    const fields = ["conversation_id", "status", "not_fully_idle"];
    for (const name of [
      "killed",
      "parent_conversation_id",
      "step_count",
      "last_user_input_step_index",
    ]) {
      if (columns.has(name)) fields.push(name);
    }
    const rows = db
      .prepare(
        "SELECT " +
          fields.join(",") +
          " FROM conversation_summaries WHERE conversation_id=?" +
          (children ? " OR parent_conversation_id=?" : ""),
      )
      .all(...(children ? [id, id] : [id]));
    if (purpose === "idle" && rows.some((row) => running(row) !== false)) return "blocked";
    const roots = rows.filter((row) => row.conversation_id === id);
    const root = roots[0];
    if (!root) return "missing";
    if (roots.length !== 1 || root.killed || root.parent_conversation_id) return "blocked";
    return {
      count: root.step_count,
      input: root.last_user_input_step_index,
      hasOwnership: children && columns.has("killed"),
    };
  } finally {
    db.close();
  }
}

async function absent(path: string) {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

export function missingConversation(home: string, id: string) {
  return absent(join(home, ".gemini", "antigravity", "conversations", id + ".db"));
}

// Browser subagents are indexed as direct children of the root conversation.
// This lets transcript scanning distinguish their completion notices from a
// genuine agent continuation when the child has no matching native event in
// the parent database.
export async function knownChild(home: string, parent: string, child: string) {
  const path = join(home, ".gemini", "antigravity", "conversation_summaries.db");
  const info = await optionalLstat(path);
  if (!info?.isFile() || relative(path, await realpath(path))) return false;
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const columns = new Set(
      db.prepare("PRAGMA table_info(conversation_summaries)").all().map((c) => c.name),
    );
    if (!columns.has("parent_conversation_id")) return false;
    const killed = columns.has("killed") ? " AND coalesce(killed,0)=0" : "";
    return !!db
      .prepare(
        "SELECT 1 FROM conversation_summaries WHERE conversation_id=? AND parent_conversation_id=?" +
          killed +
          " LIMIT 1",
      )
      .get(child, parent);
  } finally {
    db.close();
  }
}

// Legacy transcript-only profiles have no independent native executor evidence.
export async function transcriptOnly(home: string, id: string) {
  return (
    (await missingConversation(home, id)) &&
    absent(join(home, ".gemini", "antigravity", "conversation_summaries.db"))
  );
}
