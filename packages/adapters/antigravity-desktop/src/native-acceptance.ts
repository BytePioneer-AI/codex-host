import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import { createInterface } from "node:readline";
import type { DatabaseSync } from "node:sqlite";
import { isId, transcriptPath } from "./paths.js";
import { inputPrompt, matchesInput, samePrompt } from "./transcript-step.js";
import { nativePrompt } from "./native-messages.js";

type Boundary = { afterStep?: number; executorBoundary?: number };
type Request = Boundary & {
  requestId: string;
  projectId: string;
  expectedId?: string;
  afterLines: number;
};

async function localFile(file: string) {
  return !relative(file, await realpath(file)) && (await stat(file)).isFile();
}

// Consult only the database of the bound conversation and only for that turn.
export async function withConversation<T>(
  home: string,
  id: string,
  read: (db: DatabaseSync) => T,
): Promise<T | undefined> {
  if (!isId(id)) return;
  const path = join(home, ".gemini", "antigravity", "conversations", id + ".db");
  try {
    if (!(await localFile(path))) return;
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const owners = db.prepare("SELECT cascade_id FROM trajectory_meta LIMIT 2").all();
      if (owners.length !== 1 || owners[0]?.cascade_id !== id) return;
      return read(db);
    } finally {
      db.close();
    }
  } catch {
    // A missing, busy or incompatible native store is not evidence of completion.
    return;
  }
}

// Prefix trimming can move an input above the saved line count. Require the
// original conversation, a new executor and a unique matching native input.
// A reset step index or a missing journal boundary is ambiguous.
export async function relocatedInput(
  home: string,
  id: string,
  marker: string,
  step: Record<string, unknown>,
  { afterStep, executorBoundary }: Boundary,
) {
  const index = step.step_index;
  if (
    afterStep === undefined ||
    !Number.isSafeInteger(afterStep) ||
    afterStep < 0 ||
    executorBoundary === undefined ||
    !Number.isSafeInteger(executorBoundary) ||
    executorBoundary < -1 ||
    typeof index !== "number" ||
    !Number.isSafeInteger(index) ||
    index <= afterStep
  )
    return false;
  const prompt = inputPrompt(step, marker);
  if (!prompt) return false;
  return withConversation(home, id, (db) => {
    const rows = db
      .prepare(
        "SELECT idx, step_type, CASE WHEN length(step_payload)<=1048576 THEN step_payload END AS payload " +
          "FROM steps WHERE step_type IN (14,101) AND instr(step_payload, ?) > 0 " +
          "AND EXISTS (SELECT 1 FROM executor_metadata WHERE idx > ?) LIMIT 2",
      )
      .all(Buffer.from(marker), executorBoundary);
    return (
      rows.length === 1 &&
      rows[0]?.idx === index &&
      rows[0].step_type === (step.type === "USER_INPUT" ? 14 : 101) &&
      samePrompt(
        nativePrompt(rows[0].payload, marker, rows[0].step_type === 101)?.text,
        prompt.text,
      )
    );
  });
}

async function candidate(home: string, { requestId, projectId }: Request) {
  const file = join(home, ".gemini", "antigravity", "conversation_summaries.db");
  if (!(await localFile(file))) return;
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = db
      .prepare(
        `SELECT conversation_id FROM conversation_summaries
         WHERE project_id = ? AND title = ?
           AND coalesce(parent_conversation_id, '') = '' AND coalesce(killed, 0) = 0
         LIMIT 2`,
      )
      .all(projectId, "CodexHost " + requestId.slice(0, 8));
    return rows.length === 1 ? rows[0]?.conversation_id : undefined;
  } finally {
    db.close();
  }
}

// A short title can locate a candidate. Only the full marker in a new native input proves acceptance.
export async function nativeAcceptance(
  home: string,
  request: Request,
  eventId?: string,
): Promise<string | undefined> {
  const { requestId, expectedId, afterLines } = request;
  if (!isId(requestId) || !Number.isSafeInteger(afterLines) || afterLines < 0) return;
  try {
    const id = expectedId === undefined ? await candidate(home, request) : expectedId;
    if (!isId(id) || (eventId && id !== eventId)) return;
    const file = transcriptPath(home, id);
    if (!(await localFile(file))) return;
    const marker = `[codexhost:${requestId}]`;
    const input = createReadStream(file, { encoding: "utf8" });
    const lines = createInterface({ input, crlfDelay: Infinity });
    let position = 0;
    try {
      for await (const line of lines) {
        if (!line.trim()) continue;
        position++;
        if (!line.includes(marker)) continue;
        const step = JSON.parse(line);
        if (position > afterLines) {
          if (matchesInput(step, marker)) return id;
        } else if (expectedId && (await relocatedInput(home, id, marker, step, request))) return id;
      }
    } finally {
      lines.close();
      input.destroy();
    }
  } catch {
    // Desktop may still be publishing its index or the last transcript line.
    return;
  }
}
