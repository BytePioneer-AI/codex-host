import type { DatabaseSync } from "node:sqlite";
import { metadataFields } from "./desktop-fields.js";
import { withConversation } from "./native-acceptance.js";

function field(data: Uint8Array | undefined, key: number) {
  return data && metadataFields(data, [key], true)?.get(key);
}

function text(data: Uint8Array | undefined) {
  return data && Buffer.from(data).toString("utf8");
}

// Read the native tool call, not a command or a tool result quoted in a prompt.
function tool(metadata: unknown, name: string) {
  if (!(metadata instanceof Uint8Array) || metadataFields(metadata, [3])?.get(3) !== 2) return;
  const call = field(metadata, 4);
  if (text(field(call, 2)) === name) return call;
}

// An agent_message alone may also start an independent invocation. Require
// the child ID in the creation result of this input's own invoke_subagent.
export function spawnedHere(db: DatabaseSync, input: number, step: number, child: string) {
  if (input < 0 || step <= input) return false;
  const rows = db
    .prepare(
      "SELECT metadata,step_payload FROM steps WHERE idx > ? AND idx < ? " +
        "AND step_type=132 AND status=3 AND length(metadata)<=1048576 AND length(step_payload)<=1048576 " +
        "AND instr(step_payload,?)>0 AND NOT EXISTS (SELECT 1 FROM steps WHERE idx > ? AND idx < ? AND step_type=14)",
    )
    .iterate(input, step, Buffer.from(child), input, step);
  for (const row of rows) {
    if (!tool(row.metadata, "invoke_subagent") || !(row.step_payload instanceof Uint8Array))
      continue;
    const output = text(field(field(field(row.step_payload, 140), 2), 1));
    if (
      output &&
      /^Created the following subagent:\s*\{\s*"conversationId"\s*:\s*"([^"]+)"/u.exec(
        output,
      )?.[1] === child
    )
      return true;
  }
  return false;
}

// A detached run_command can outlive multiple prompts. A regular async
// command has the same GENERIC/RUNNING placeholder and remains blocking.
function detached(id: string, row: Record<string, unknown>) {
  if (row.step_type !== 132 || !(row.step_payload instanceof Uint8Array)) return false;
  const args = text(field(tool(row.metadata, "run_command"), 3));
  const task = field(row.step_payload, 148);
  return (
    !!args &&
    JSON.parse(args)?.IsDaemon === true &&
    !!task &&
    metadataFields(task, [6])?.get(6) === 1 &&
    text(field(task, 1)) === id + "/task-" + row.idx
  );
}

export function confirmedDaemon(home: string, id: string, step: number) {
  return withConversation(home, id, (db) => {
    const row = db
      .prepare(
        "SELECT idx,step_type,metadata,step_payload FROM steps WHERE idx=? AND status IN (2,3,6,7) " +
          "AND length(metadata)<=1048576 AND length(step_payload)<=1048576",
      )
      .get(step);
    return !!row && detached(id, row);
  });
}

export function hasBlockingWork(db: DatabaseSync, id: string) {
  const rows = db
    .prepare(
      "SELECT idx,step_type,status,CASE WHEN length(metadata)<=1048576 THEN metadata END AS metadata, " +
        "CASE WHEN length(step_payload)<=1048576 THEN step_payload END AS step_payload " +
        "FROM steps WHERE status IS NULL OR status NOT IN (3,6,7)",
    )
    .iterate();
  for (const row of rows) if (row.status !== 2 || !detached(id, row)) return true;
  return false;
}
