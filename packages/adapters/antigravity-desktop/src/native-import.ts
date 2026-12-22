import { createReadStream } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { join, isAbsolute, relative } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { HostUsageRequest } from "@codexhost/harness-adapter";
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
import { recheckStop } from "./stop.js";
import { savedPrompts } from "./submission.js";
import { toolNames } from "./tool-calls.js";
import { matchesInput, peerHeader, sdkReminder, taskNotification } from "./transcript-step.js";
import { peerAfterAnswer } from "./cancel.js";
import type { DesktopTurn } from "./bridge.js";

export const transcriptLocator = "desktop-transcript-v1";

async function summaries(home: string, id?: string) {
  const path = join(home, ".gemini", "antigravity", "conversation_summaries.db");
  if (!(await optionalLstat(path))?.isFile()) return [];
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const sql =
      "SELECT conversation_id,title,last_modified_time,workspace_uris,status,not_fully_idle,project_id,step_count FROM conversation_summaries WHERE coalesce(parent_conversation_id,'')='' AND coalesce(killed,0)=0 AND step_count>0";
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

type Summary = Awaited<ReturnType<typeof summaries>>[number];

function running(row: Summary) {
  if (
    row.not_fully_idle === 1 ||
    row.status === "CASCADE_RUN_STATUS_RUNNING" ||
    row.status === "CASCADE_RUN_STATUS_BUSY" ||
    row.status === "CASCADE_RUN_STATUS_CANCELING"
  )
    return true;
  return row.status === "CASCADE_RUN_STATUS_IDLE" && row.not_fully_idle === 0 ? false : null;
}

async function source(home: string, row: Summary) {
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
    running: running(row),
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

async function importedReceipt(home: string, conversationId: string, requestId: string) {
  const root = dataRoot(home);
  const receipt = { conversationId, requestId };
  try {
    const saved = await result(root, receipt, "");
    if (saved) return saved;
    // A reconnect can read imported history before the previous Bridge polls again.
    await recheckStop(home, receipt);
    return await result(root, receipt, "");
  } catch {
    return undefined;
  }
}

// Live metering may need partial steps. Host snapshots can only represent settled turns.
export async function visibleHistory(home: string, id: string) {
  return (await readHistory(home, id, "live")).turns;
}

export async function snapshotHistory(
  home: string,
  id: string,
  mode: "settled" | "align" = "settled",
  history?: DesktopTurn[],
) {
  const { turns, firstStep } = await readHistory(home, id, mode);
  if (!history?.length) return turns;
  if (!turns.length) return history;

  const receipts = new Map(history.map((turn) => [turn.requestId, turn]));
  const visible = turns.map((turn) => ({ ...turn, ...receipts.get(turn.requestId) }));
  // Reverting in Desktop rewrites the branch from step zero. Old receipts
  // absent from that branch must not reappear alongside its replacement.
  if (firstStep === 0) {
    // Numbering can restart. A Sidecar-created conversation begins with its
    // original Host input. Without that anchor we cannot safely align a rewrite.
    if (mode === "align" && turns[0]?.requestId !== history[0]?.requestId) throw busy();
    return visible;
  }

  // In a clipped log only a matching suffix of the receipt journal can
  // place the missing prefix before App turns without guessing their order.
  const anchors = turns.filter((turn) => receipts.has(turn.requestId));
  const offset = history.length - anchors.length;
  if (
    !anchors.length ||
    offset > firstStep ||
    anchors.some((turn, i) => turn.requestId !== history[offset + i]?.requestId)
  )
    throw busy();
  return history.slice(0, offset).concat(visible);
}

// A user may have started an App turn since import. Derive the dispatch boundary
// from the same stable transcript that was checked for an active tail.
export async function importedBoundary(home: string, id: string) {
  const { turns, afterStep, afterLines } = await readHistory(home, id, "align");
  const [row] = await summaries(home, id);
  if (!turns.length || afterStep < 0 || !row || running(row) !== false) throw busy();
  return { afterStep, afterLines };
}

function busy() {
  return Object.assign(new Error("Cannot confirm an idle Desktop turn."), { code: "sessionBusy" });
}

async function readHistory(home: string, id: string, mode: "live" | "settled" | "align") {
  const snapshot = mode !== "live";
  const path = transcriptPath(home, id);
  if (relative(path, await realpath(path))) throw new Error("Unexpected transcript path");
  return readStableFiles([path], async () => {
    const stream = createReadStream(path, { encoding: "utf8" });
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    const turns: DesktopTurn[] = [];
    let turn: DesktopTurn | undefined;
    let hasReceipt = false;
    let planner = -1;
    const reminders: number[] = [];
    let hiddenPeer = false;
    let pending: "input" | "active" | undefined;
    let afterLines = 0;
    let firstStep = -1;
    let afterStep = -1;
    let earlierSteps = 0;
    const turnSteps = new Set<number>();
    const occurrences = new Map<string, number>();
    let prompts: Awaited<ReturnType<typeof savedPrompts>> | undefined;
    let freshTools = toolNames();
    // Replacing a streamed step preserves its insertion order. Missing usage
    // still reserves an ordinal, keeping request IDs stable across rereads.
    const usage = new Map<number, Omit<HostUsageRequest, "requestId"> | undefined>();
    function finishUsage() {
      if (!turn) return;
      let ordinal = 0;
      for (const request of usage.values()) {
        if (request)
          (turn.requests ??= []).push({ requestId: turn.requestId + "/" + ordinal, ...request });
        ordinal++;
      }
      if (turn.requests?.length === usage.size) delete turn.incompleteUsage;
      else if (turn.requests?.length) turn.incompleteUsage = true;
      usage.clear();
    }
    try {
      for await (const line of lines) {
        if (!line.trim()) continue;
        const s = JSON.parse(line);
        const raw = typeof s.content === "string" ? s.content : "";
        if (!Number.isSafeInteger(s.step_index)) throw new Error("Invalid transcript index");
        const system = s.type === "SYSTEM_MESSAGE" && s.source === "SYSTEM";
        const user = s.type === "USER_INPUT" && s.source === "USER_EXPLICIT";
        if (snapshot) {
          if (!afterLines) firstStep = s.step_index;
          afterLines++;
          afterStep = s.step_index;
          // Stream updates share a logical index. Desktop may restart numbering on a new input.
          if (user || (system && s.step_index === 0)) {
            earlierSteps += turnSteps.size;
            turnSteps.clear();
          }
          turnSteps.add(s.step_index);
        }
        if (sdkReminder(s) && planner >= 0) {
          reminders.push(s.step_index);
          continue;
        }
        if (system || user) {
          const wrapper = system
            ? /<SYSTEM_MESSAGE>\r?\n?([\s\S]*?)\r?\n?<\/SYSTEM_MESSAGE>(?=\s*(?:<ADDITIONAL_METADATA>|<USER_SETTINGS_CHANGE>|$))/u
            : /<USER_REQUEST>\r?\n?([\s\S]*?)\r?\n?<\/USER_REQUEST>(?=\s*(?:<ADDITIONAL_METADATA>|<USER_SETTINGS_CHANGE>|$))/u;
          const content = wrapper.exec(raw)?.[1] ?? raw;
          // Desktop can trim the blank line before the marker or leave it alone.
          const marker = /(?:^|(?:\r?\n){1,2})[ \t]*\[codexhost:([a-f0-9-]+)\]\s*$/u.exec(content);
          const key = marker && isId(marker[1]) ? marker[1] : undefined;
          const marked = key && matchesInput(s, "[codexhost:" + key + "]");
          const receipt = marked ? await importedReceipt(home, id, key) : undefined;
          if (system && !receipt) {
            const peer = peerHeader(s);
            if (peer && (turn || hiddenPeer)) {
              if (
                turn &&
                !hasReceipt &&
                (pending ||
                  !(await peerAfterAnswer(home, id, s.step_index, peer, planner, reminders)))
              )
                throw busy();
              // Keep the preceding answer and usage separate. Peer work
              // is hidden, so the user-visible turns cannot supply full totals.
              finishUsage();
              if (turn) turn.incompleteUsage = true;
              turn = undefined;
              hiddenPeer = true;
              pending = "active";
              continue;
            }
            // A task can wake the planner again after an apparent final answer.
            if (taskNotification(s, id)) {
              if (hiddenPeer) pending = "active";
              if (turn && !hasReceipt) {
                pending = "active";
                turn.reply = "";
                turn.status = "failed";
              }
            }
            // An unpaired request's output must not be attributed to the previous turn.
            if (key) {
              finishUsage();
              if (snapshot && pending && turn) turns.pop();
              turn = undefined;
              // No visible item exists for this input until its Stop arrives.
              // Keep alignment blocked without hiding the preceding settled turn.
              if (marked) {
                hiddenPeer = false;
                pending = "active";
              }
            }
            continue;
          }
          finishUsage();
          hiddenPeer = false;
          planner = -1;
          reminders.length = 0;
          // The request marker identifies the turn even before Stop publishes its receipt.
          const base = key ?? "step-" + s.step_index;
          const count = (occurrences.get(base) ?? 0) + 1;
          occurrences.set(base, count);
          let text = marker && key ? content.slice(0, marker.index) : content;
          // Keep the Stop outcome authoritative, while still collecting tool names and usage.
          hasReceipt = !!receipt && count === 1;
          pending = hasReceipt ? undefined : "input";
          // Native skill items can expand to a different string in the App log.
          if (hasReceipt) {
            prompts ??= await savedPrompts(dataRoot(home), id);
            text = (await prompts(base)) ?? text;
          }
          freshTools = toolNames();
          turn = {
            reply: "",
            status: "failed",
            ...(hasReceipt ? receipt : {}),
            requestId: count === 1 ? base : base + "-" + count,
            text: text.trim() ? text : s.media?.length ? "[Attachment]" : "[Empty message]",
          };
          turns.push(turn);
        } else if (hiddenPeer) {
          if (s.type === "PLANNER_RESPONSE" && s.source === "MODEL")
            pending =
              s.status === "CANCELED" ||
              s.status === "ERROR" ||
              (s.status === "DONE" && !s.tool_calls?.length)
                ? undefined
                : "active";
          else if (s.type === "TOOL_RESULT") pending = "active";
          else if (s.type === "ERROR_MESSAGE") pending = undefined;
        } else if (turn && s.type === "PLANNER_RESPONSE" && s.source === "MODEL") {
          planner = s.step_index;
          reminders.length = 0;
          for (const name of freshTools(s.step_index, s.tool_calls)) (turn.tools ??= []).push(name);
          const cached = s.cache_read_tokens ?? 0;
          if (
            (s.status === "DONE" || s.status === "CANCELED" || s.status === "ERROR") &&
            [s.input_tokens, cached, s.output_tokens, s.input_tokens + cached].every(
              (n) => Number.isSafeInteger(n) && n >= 0,
            )
          ) {
            usage.set(s.step_index, {
              inputTokens: s.input_tokens + cached,
              outputTokens: s.output_tokens,
              ...(s.cache_read_tokens != null ? { cachedInputTokens: cached } : {}),
              ...(typeof s.model === "string" && s.model.trim() ? { model: s.model } : {}),
            });
          } else {
            usage.set(s.step_index, undefined);
            if (s.input_tokens !== undefined || s.output_tokens !== undefined)
              turn.incompleteUsage = true;
          }
          if (hasReceipt) continue;
          // A planner message before a tool result is progress, not a final answer.
          pending =
            s.status === "CANCELED" ||
            s.status === "ERROR" ||
            (s.status === "DONE" && !s.tool_calls?.length)
              ? undefined
              : "active";
          turn.reply = s.status === "DONE" && !s.tool_calls?.length ? raw : "";
          turn.status = s.status === "CANCELED" ? "cancelled" : turn.reply ? "succeeded" : "failed";
        } else if (
          turn &&
          !hasReceipt &&
          (s.type === "ERROR_MESSAGE" || s.type === "TOOL_RESULT")
        ) {
          pending = s.type === "TOOL_RESULT" ? "active" : undefined;
          turn.status = "failed";
          turn.reply = "";
        }
      }
    } finally {
      lines.close();
      stream.destroy();
    }
    finishUsage();
    if (snapshot && (hiddenPeer || (turn?.status === "succeeded" && !hasReceipt))) {
      // A planner can finish while background work continues. A transcript-only
      // profile has no summary, so the visible answer remains the best evidence.
      const [row] = await summaries(home, id).catch(() => []);
      if (row && running(row) !== false) pending = "active";
    }
    if (snapshot && pending) {
      // An idle, up-to-date summary can confirm a historical input with no model output.
      // A stable file alone is also possible while Desktop waits on tools or approval.
      if (pending === "input") {
        const [row] = await summaries(home, id);
        if (row && running(row) === false && row.step_count === earlierSteps + turnSteps.size)
          return { turns, firstStep, afterStep, afterLines };
      }
      // Even an input alone can already have a Host ID from an earlier idle
      // snapshot. Aligning a shorter prefix would discard that mapping.
      if (mode === "align") throw busy();
      if (turn) turns.pop();
    }
    return { turns, firstStep, afterStep, afterLines };
  });
}
