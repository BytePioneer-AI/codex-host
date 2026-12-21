import { createReadStream } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { join, isAbsolute, relative } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  SessionImportScope,
  optionalLstat,
  readStableFiles,
  sessionImportCandidate,
  sessionImportTitle,
} from "@codexhost/harness-adapter/session-import";
import { nativeSessionRefSchema } from "@codexhost/shared-contracts";
import { dataRoot, isId, sidecarId, transcriptPath } from "./paths.js";
import { result } from "./receipt.js";
import { savedPrompt } from "./submission.js";
import type { DesktopTurn } from "./bridge.js";

export const transcriptLocator = "desktop-transcript-v1";

async function summaries(home: string, id?: string) {
  const path = join(home, ".gemini", "antigravity", "conversation_summaries.db");
  if (!(await optionalLstat(path))?.isFile()) return [];
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const sql =
      "SELECT conversation_id,title,last_modified_time,workspace_uris,status,not_fully_idle,project_id FROM conversation_summaries WHERE coalesce(parent_conversation_id,'')='' AND coalesce(killed,0)=0 AND step_count>0";
    return id ? db.prepare(sql + " AND conversation_id=?").all(id) : db.prepare(sql).all();
  } finally {
    db.close();
  }
}

async function directory(home: string, raw: unknown) {
  if (raw && raw !== "[]") {
    if (typeof raw !== "string") return;
    for (const uri of JSON.parse(raw)) {
      if (typeof uri !== "string" || !uri.startsWith("file:")) continue;
      const url = new URL(uri);
      if (url.hostname && url.hostname !== "localhost") continue;
      const path = fileURLToPath(url);
      if ((await stat(path).catch(() => null))?.isDirectory()) return path;
    }
    return;
  }
  const config = join(home, ".gemini", "config", "sidecars", sidecarId, "sidecar.json");
  const path = JSON.parse(await readFile(config, "utf8")).args?.[1];
  if (
    typeof path === "string" &&
    isAbsolute(path) &&
    (await stat(path).catch(() => null))?.isDirectory()
  )
    return path;
}

async function source(home: string, row: Awaited<ReturnType<typeof summaries>>[number]) {
  const id = row.conversation_id;
  if (!isId(id) || typeof row.project_id !== "string" || !row.project_id) return null;
  const file = transcriptPath(home, id);
  if (!(await optionalLstat(file))?.isFile() || relative(file, await realpath(file))) return null;
  const nativeDb = join(home, ".gemini", "antigravity", "conversations", id + ".db");
  if (!(await optionalLstat(nativeDb))?.isFile()) return null;
  const cwd = await directory(home, row.workspace_uris);
  const candidate = sessionImportCandidate({
    nativeSessionId: id,
    cwd,
    title: sessionImportTitle(row.title),
    updatedAt: row.last_modified_time,
    running:
      row.not_fully_idle === 1 || row.status === "CASCADE_RUN_STATUS_RUNNING"
        ? true
        : row.status === "CASCADE_RUN_STATUS_IDLE"
          ? false
          : null,
  });
  return (
    candidate && {
      candidate,
      projectId: row.project_id,
      nativeRef: nativeSessionRefSchema.parse({
        harnessId: "antigravity-desktop",
        nativeSessionId: id,
        formatVersion: 1,
        locator: transcriptLocator,
      }),
    }
  );
}

export async function findSource(home: string, id: string) {
  if (!isId(id)) return null;
  const [row] = await summaries(home, id);
  return row ? source(home, row) : null;
}

export class DesktopImport {
  readonly scope = new SessionImportScope({
    closedMessage: "Desktop adapter closed.",
    unavailableMessage: "Cannot read Antigravity Desktop conversations.",
    notFoundMessage: "Antigravity Desktop conversation is no longer available.",
  });
  constructor(private readonly home: string) {}
  listCandidates() {
    return this.scope.read(async (signal) => {
      const candidates = [];
      for (const row of await summaries(this.home)) {
        signal.throwIfAborted();
        const item = await source(this.home, row).catch((err) => {
          if (err instanceof SyntaxError || err instanceof TypeError || err?.code === "ENOENT")
            return null;
          throw err;
        });
        if (item) candidates.push(item.candidate);
      }
      return candidates;
    });
  }
  resolveCandidate(id: string) {
    return this.scope.resolve(async () => {
      const item = await findSource(this.home, id);
      if (!item || !(await visibleHistory(this.home, id)).length) return null;
      return { candidate: item.candidate, nativeRef: item.nativeRef };
    });
  }
}

// The visible log contains separate fields for model reasoning and tool data.
// Read only the user input and the planner's visible response content.
export async function visibleHistory(home: string, id: string): Promise<DesktopTurn[]> {
  const path = transcriptPath(home, id);
  if (relative(path, await realpath(path))) throw new Error("Unexpected transcript path");
  return readStableFiles([path], async () => {
    const stream = createReadStream(path, { encoding: "utf8" });
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    const turns: DesktopTurn[] = [];
    let turn: DesktopTurn | undefined;
    let hasReceipt = false;
    const occurrences = new Map<string, number>();
    // A streamed planner step may be logged more than once. Reserve its ordinal
    // even before tokens arrive so a later read keeps all other request IDs stable.
    const plannerSteps = new Map<number, number>();
    const meteredSteps = new Set<number>();
    try {
      for await (const line of lines) {
        if (!line.trim()) continue;
        const s = JSON.parse(line);
        const raw = typeof s.content === "string" ? s.content : "";
        if (!Number.isSafeInteger(s.step_index)) throw new Error("Invalid transcript index");
        const system = s.type === "SYSTEM_MESSAGE" && s.source === "SYSTEM";
        if (system || (s.type === "USER_INPUT" && s.source === "USER_EXPLICIT")) {
          const wrapper = system
            ? /<SYSTEM_MESSAGE>\r?\n?([\s\S]*?)\r?\n?<\/SYSTEM_MESSAGE>(?=\s*(?:<ADDITIONAL_METADATA>|<USER_SETTINGS_CHANGE>|$))/u
            : /<USER_REQUEST>\r?\n?([\s\S]*?)\r?\n?<\/USER_REQUEST>(?=\s*(?:<ADDITIONAL_METADATA>|<USER_SETTINGS_CHANGE>|$))/u;
          const content = wrapper.exec(raw)?.[1] ?? raw;
          // The initial system message may contain only the Stop marker.
          const marker = system
            ? /(?:^|(?:\r?\n){1,2})[ \t]*\[codexhost:([a-f0-9-]+)\]\s*$/u.exec(content)
            : /(?:\r?\n){2}\[codexhost:([a-f0-9-]+)\]\s*$/u.exec(content);
          const key = marker?.[1];
          const receipt = isId(key)
            ? await result(dataRoot(home), { conversationId: id, requestId: key }, "").catch(
                () => undefined,
              )
            : undefined;
          if (system && !receipt) {
            // An unpaired request's output must not be attributed to the previous turn.
            if (isId(key)) turn = undefined;
            continue;
          }
          // A new trajectory may reuse step indices. Keep previous single-step keys stable.
          const base = receipt?.requestId ?? "step-" + s.step_index;
          const count = (occurrences.get(base) ?? 0) + 1;
          occurrences.set(base, count);
          let text = marker && isId(key) ? content.slice(0, marker.index) : content;
          // Keep the Stop outcome authoritative, while still collecting tool names and usage.
          hasReceipt = !!receipt && count === 1;
          if (system && hasReceipt && !text.trim()) {
            text = (await savedPrompt(dataRoot(home), id, base)) ?? text;
          }
          plannerSteps.clear();
          meteredSteps.clear();
          turn = {
            reply: "",
            status: "failed",
            ...(hasReceipt ? receipt : {}),
            requestId: count === 1 ? base : base + "-" + count,
            text: text.trim() ? text : s.media?.length ? "[Attachment]" : "[Empty message]",
          };
          turns.push(turn);
        } else if (turn && s.type === "PLANNER_RESPONSE" && s.source === "MODEL") {
          if (Array.isArray(s.tool_calls)) {
            for (const call of s.tool_calls) {
              if (typeof call?.name === "string" && call.name.trim())
                (turn.tools ??= []).push(call.name);
            }
          }
          const ordinal = plannerSteps.get(s.step_index) ?? plannerSteps.size;
          plannerSteps.set(s.step_index, ordinal);
          const cached = s.cache_read_tokens ?? 0;
          if (
            !meteredSteps.has(s.step_index) &&
            [s.input_tokens, cached, s.output_tokens, s.input_tokens + cached].every(
              (n) => Number.isSafeInteger(n) && n >= 0,
            )
          ) {
            meteredSteps.add(s.step_index);
            (turn.requests ??= []).push({
              requestId: turn.requestId + "/" + ordinal,
              inputTokens: s.input_tokens + cached,
              outputTokens: s.output_tokens,
              ...(s.cache_read_tokens != null ? { cachedInputTokens: cached } : {}),
              ...(typeof s.model === "string" && s.model.trim() ? { model: s.model } : {}),
            });
          }
          if (meteredSteps.size === plannerSteps.size) delete turn.incompleteUsage;
          else if (
            turn.requests?.length ||
            s.input_tokens !== undefined ||
            s.output_tokens !== undefined
          )
            turn.incompleteUsage = true;
          if (hasReceipt) continue;
          // A planner message before a tool result is progress, not a final answer.
          turn.reply = s.status === "DONE" && !s.tool_calls?.length ? raw : "";
          turn.status = s.status === "CANCELED" ? "cancelled" : turn.reply ? "succeeded" : "failed";
        } else if (
          turn &&
          !hasReceipt &&
          (s.type === "ERROR_MESSAGE" || s.type === "TOOL_RESULT")
        ) {
          turn.status = "failed";
          turn.reply = "";
        }
      }
    } finally {
      lines.close();
      stream.destroy();
    }
    return turns;
  });
}
