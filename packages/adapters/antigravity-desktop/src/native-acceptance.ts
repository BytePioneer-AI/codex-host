import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import { createInterface } from "node:readline";
import { isId, transcriptPath } from "./paths.js";

type Request = { requestId: string; projectId: string; expectedId?: string; afterLines: number };

async function localFile(file: string) {
  return !relative(file, await realpath(file)) && (await stat(file)).isFile();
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
        if (!line.trim() || ++position <= afterLines || !line.includes(marker)) continue;
        const step = JSON.parse(line);
        if (
          ((step.type === "USER_INPUT" && step.source === "USER_EXPLICIT") ||
            (step.type === "SYSTEM_MESSAGE" && step.source === "SYSTEM")) &&
          typeof step.content === "string" &&
          step.content.split(/\r?\n/u).includes(marker)
        )
          return id;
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
