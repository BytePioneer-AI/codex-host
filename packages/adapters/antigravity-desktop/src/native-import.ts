import { createReadStream } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { join, isAbsolute, relative } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  SessionImportScope,
  optionalLstat,
  readStableFiles,
  sameFileFingerprint,
  sessionImportCandidate,
  sessionImportTitle,
} from "@codexhost/harness-adapter/session-import";
import { nativeSessionRefSchema } from "@codexhost/shared-contracts";
import { metadataFields } from "./desktop-fields.js";
import { withConversation } from "./native-acceptance.js";
import { dataRoot, isId, sidecarId, transcriptPath } from "./paths.js";
import { missingConversation, nativeActivity, running } from "./native-activity.js";
import { legacyTurn } from "./legacy-turn.js";
import { failure } from "./pipe.js";
import { result } from "./receipt.js";
import { restartError, restartPrompt } from "./turn-slice.js";
import { projectReplies, ReplyTail, type ReplyRestore } from "./full-reply.js";
import { boundAnswer, pendingTurn, recheckStop } from "./stop.js";
import { storedSession, savedPrompts } from "./submission.js";
import { TranscriptTurn } from "./transcript-turn.js";
import { TurnUsage } from "./turn-usage.js";
import { toolNames } from "./tool-calls.js";
import {
  finalPlanner,
  matchesInput,
  peerHeader,
  promptBody,
  requestMarkerId,
  sdkReminder,
  taskNotification,
  taskUpdate,
} from "./transcript-step.js";
import {
  boundTrajectory,
  executorConfirms,
  continuationNotice,
  peerAfterAnswer,
} from "./cancel.js";
import { systemMessage } from "./native-messages.js";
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

// An App index is a cache. Never bypass an explicit deletion or a child row.
// Only recover a previously bound root, never add it to import discovery.
async function missingSummary(home: string, id: string) {
  const path = join(home, ".gemini", "antigravity", "conversation_summaries.db");
  if (!(await optionalLstat(path))?.isFile() || relative(path, await realpath(path))) return false;
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return !db.prepare("SELECT 1 FROM conversation_summaries WHERE conversation_id=?").get(id);
  } finally {
    db.close();
  }
}

export async function boundImport(home: string, id: string) {
  if (!isId(id) || !(await missingSummary(home, id))) return;
  const saved = await storedSession(home, id);
  const last = saved?.turns?.at(-1);
  if (
    !saved ||
    typeof saved.cwd !== "string" ||
    !isAbsolute(saved.cwd) ||
    !last ||
    !isId(last.requestId)
  )
    return;
  const state = await boundTrajectory(home, id, last.requestId);
  if (!state) return;
  const cwd = await directory(home, JSON.stringify([state.uri]));
  if (!cwd || relative(cwd, saved.cwd)) return;
  return { ...state, cwd, receipt: { conversationId: id, requestId: last.requestId } };
}

export async function resumeSource(home: string, id: string) {
  const indexed = await findSource(home, id);
  if (indexed)
    return { candidate: indexed.candidate, projectId: indexed.projectId, recovery: undefined };
  return recoverSource(home, id);
}

export async function recoverSource(home: string, id: string) {
  const recovery = await boundImport(home, id);
  if (!recovery) return null;
  const { receipt, step, inputStep } = recovery;
  const completed = await importedReceipt(home, id, receipt.requestId);
  const turn = await boundAnswer(home, receipt);
  if (
    !completed ||
    !turn ||
    turn.inputStep !== inputStep ||
    turn.nextInput !== undefined ||
    (completed.status === "succeeded" &&
      (recovery.reason === 2 ||
        !turn.reply?.trim() ||
        turn.reply !== completed.reply ||
        turn.plannerStep === undefined ||
        turn.last !== step)) ||
    (completed.status === "cancelled" &&
      (recovery.reason !== 2 ||
        (turn.terminal !== "CANCELED" &&
          !(await executorConfirms(
            home,
            { conversationId: id, marker: "[codexhost:" + receipt.requestId + "]", afterStep: -1 },
            turn,
            "cancelled",
          )))))
  )
    throw busy();
  if (completed.status === "failed" && turn.terminal !== "ERROR") {
    // A normal Stop can publish a failed receipt for an empty final planner.
    // Recheck the exact planner, executor tail and idle Hub before resuming.
    if (
      completed.reply !== "" ||
      turn.terminal !== "DONE" ||
      turn.reply === undefined ||
      turn.reply.trim() ||
      turn.plannerStep === undefined ||
      turn.plannerStep + turn.reminders.length !== step ||
      recovery.reason === 2 ||
      !(await executorConfirms(
        home,
        { conversationId: id, marker: "[codexhost:" + receipt.requestId + "]", afterStep: -1 },
        turn,
        "normal",
      ))
    )
      throw busy();
  }
  return {
    candidate: { cwd: recovery.cwd, running: false },
    projectId: recovery.projectId,
    recovery,
  };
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
    const saved = await result(root, receipt, "", false);
    if (saved) return saved;
    // A reconnect can read imported history before the previous Bridge polls again.
    await recheckStop(home, receipt);
    return await result(root, receipt, "", false);
  } catch {
    return undefined;
  }
}

// Live metering may need partial steps. Host snapshots can only represent settled turns.
export async function visibleHistory(home: string, id: string, current?: DesktopTurn) {
  return (
    await readHistory(home, id, "live", false, current && new Map([[current.requestId, current]]))
  ).turns;
}

export async function snapshotHistory(
  home: string,
  id: string,
  mode: "settled" | "align" = "settled",
  history?: DesktopTurn[],
) {
  const receipts = new Map(history?.map((turn) => [turn.requestId, turn]));
  const { turns, firstStep } = await readHistory(home, id, mode, !!history?.length, receipts);
  if (!history?.length) return turns;
  if (!turns.length) return history;

  // Reverting in Desktop rewrites the branch from step zero. Old receipts
  // absent from that branch must not reappear alongside its replacement.
  if (firstStep === 0) {
    // Numbering can restart. A Sidecar-created conversation begins with its
    // original Host input. Without that anchor we cannot safely align a rewrite.
    if (mode === "align" && turns[0]?.requestId !== history[0]?.requestId) throw busy();
    return turns;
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
  return history.slice(0, offset).concat(turns);
}

// Take the log fingerprint from the same stable read that checked the
// history. The short pre-send check need not parse a long transcript twice.
export async function prepareDispatch(
  home: string,
  id: string,
  imported: boolean,
  recoverIdle?: (step: number) => Promise<boolean>,
) {
  const { turns, afterStep, afterLines, stepSpan, fingerprint } = await readHistory(
    home,
    id,
    "align",
    !imported,
  );
  if (!turns.length || afterStep < 0) throw busy();
  const activity = await nativeActivity(home, id).catch(() => "blocked" as const);
  if (recoverIdle) {
    if (activity !== "missing" || !(await recoverIdle(afterStep))) throw busy();
  } else if (typeof activity === "string") {
    if (activity !== "unindexed" || imported) throw busy();
  } else {
    if (
      !activity.hasOwnership ||
      (typeof activity.count === "number" && activity.count > stepSpan) ||
      (typeof activity.input === "number" && activity.input >= stepSpan)
    )
      throw busy();
    if (!(await missingConversation(home, id))) {
      const advanced = await withConversation(
        home,
        id,
        (db) => !!db.prepare("SELECT 1 FROM steps WHERE idx>=? LIMIT 1").get(stepSpan),
      );
      if (advanced !== false) throw busy();
    }
  }
  return {
    boundary: { afterStep, afterLines },
    async check() {
      const now = await nativeActivity(home, id).catch(() => "blocked" as const);
      if (
        typeof activity === "object"
          ? typeof now !== "object" ||
            !now.hasOwnership ||
            activity.count !== now.count ||
            activity.input !== now.input
          : now !== activity
      )
        throw busy();
      if (!sameFileFingerprint(fingerprint ?? null, await optionalLstat(transcriptPath(home, id))))
        throw busy();
    },
  };
}

export async function dispatchBoundary(home: string, id: string, imported: boolean) {
  return (await prepareDispatch(home, id, imported)).boundary;
}

function busy() {
  return failure("sessionBusy");
}

// Step numbers can restart. A nonzero first step may also mean that only
// setup was clipped. Check the first native input, including Sidecar prompts
// delivered as system messages, before treating a suffix as complete.
async function sparsePrefix(
  home: string,
  id: string,
  first: DesktopTurn,
  index: number,
  inputs: number,
) {
  return withConversation(home, id, (db) => {
    const rows = db
      .prepare(
        "SELECT idx, step_type, CASE WHEN length(step_payload) <= 1048576 THEN step_payload END AS payload, " +
          "(SELECT count(*) FROM steps WHERE step_type=14) AS inputs " +
          "FROM steps WHERE idx<=? AND (step_type=14 OR (step_type=101 AND instr(step_payload,?)>0)) ORDER BY idx",
      )
      .iterate(index, Buffer.from("[codexhost:"));
    // A reset can overwrite an old index in SQLite, but extra native inputs
    // indicate missing history even if the same prompt was submitted twice.
    for (const row of rows) {
      if (
        typeof row.inputs !== "number" ||
        row.inputs > inputs ||
        !(row.payload instanceof Uint8Array)
      )
        return false;
      if (row.step_type === 101) {
        const body = systemMessage(row.payload)?.message;
        if (!body) return false;
        const key = requestMarkerId(Buffer.from(body).toString("utf8"));
        if (key) return row.idx === index && first.requestId === key;
        continue;
      }
      if (row.idx !== index) return false;
      if (isId(first.requestId))
        return Buffer.from(row.payload).includes("[codexhost:" + first.requestId + "]");
      if (first.requestId !== "step-" + index) return false;
      const input = metadataFields(row.payload, [19], true)?.get(19);
      const text = input && metadataFields(input, [2], true)?.get(2);
      return !!text && Buffer.from(text).toString("utf8").trim() === first.text.trim();
    }
    return false;
  });
}

async function readHistory(
  home: string,
  id: string,
  mode: "live" | "settled" | "align",
  canRestorePrefix = false,
  receipts?: ReadonlyMap<string, DesktopTurn>,
) {
  const snapshot = mode !== "live";
  const path = transcriptPath(home, id);
  if (relative(path, await realpath(path))) throw new Error("Unexpected transcript path");
  return readStableFiles([path], async ([fingerprint]) => {
    const legacy = await legacyTurn(home, id);
    const stream = createReadStream(path, { encoding: "utf8" });
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    const turns: DesktopTurn[] = [];
    let turn: DesktopTurn | undefined;
    let hasReceipt = false;
    let tail: ReplyTail | undefined;
    const restore: ReplyRestore[] = [];
    let inputStep = -1;
    let firstInput = -1;
    let hiddenPeer = false;
    let pending: "input" | "active" | undefined;
    let afterLines = 0;
    let firstStep = -1;
    let afterStep = -1;
    let earlierSteps = 0;
    let inputs = 0;
    let segmentStart = 0;
    let stepSpan = 0;
    let retry: { marker: string; text: string; errors: number; span: number } | undefined;
    const turnSteps = new Set<number>();
    const occurrences = new Map<string, number>();
    let prompts: Awaited<ReturnType<typeof savedPrompts>> | undefined;
    let freshTools = toolNames();
    let events = new TranscriptTurn(id, -1);
    let usage = new TurnUsage();
    function projectHead(item: DesktopTurn) {
      const head = events.head;
      pending = events.progress;
      item.reply =
        head && finalPlanner(head) && typeof head.content === "string" ? head.content : "";
      item.status =
        head?.status === "CANCELED" && head.type === "PLANNER_RESPONSE"
          ? "cancelled"
          : item.reply
            ? "succeeded"
            : "failed";
    }
    async function finishTurn() {
      if (!turn) return;
      const entry = await tail?.collect(home, turn);
      if (entry) restore.push(entry);
      tail = undefined;
      usage.apply(turn, events);
      usage = new TurnUsage();
    }
    try {
      for await (const line of lines) {
        if (!line.trim()) continue;
        const s = JSON.parse(line);
        const raw = typeof s.content === "string" ? s.content : "";
        if (!Number.isSafeInteger(s.step_index)) throw new Error("Invalid transcript index");
        const system = s.type === "SYSTEM_MESSAGE" && s.source === "SYSTEM";
        const user = s.type === "USER_INPUT" && s.source === "USER_EXPLICIT";
        if (retry) {
          if (
            retry.errors &&
            s.step_index === inputStep &&
            restartPrompt(s, retry.marker) === retry.text
          ) {
            // Desktop replaced the failed branch but appended its replay to the file.
            // Keep the request and its usage, count only the surviving native steps.
            if (snapshot) {
              afterLines++;
              afterStep = inputStep;
              stepSpan = retry.span;
              turnSteps.clear();
              turnSteps.add(inputStep);
            }
            events = new TranscriptTurn(id, inputStep);
            retry = undefined;
            continue;
          }
          if (
            s.step_index === inputStep + retry.errors + 1 &&
            restartError(s) === (retry.errors ? "notice" : "planner")
          )
            retry.errors++;
          else retry = undefined;
        }
        if (snapshot) {
          if (user) inputs++;
          if (!afterLines) firstStep = s.step_index;
          afterLines++;
          // Stream updates share a logical index. Desktop may restart numbering on a new input.
          if (user || (system && s.step_index === 0)) {
            if (s.step_index <= afterStep) segmentStart = stepSpan;
            earlierSteps += turnSteps.size;
            turnSteps.clear();
          }
          // The span includes gaps in sparse logs. A repeated planner update does not extend it.
          stepSpan = Math.max(stepSpan, segmentStart + s.step_index + 1);
          afterStep = s.step_index;
          turnSteps.add(s.step_index);
        }
        if (sdkReminder(s)) {
          events.reminder(s.step_index);
          if (snapshot) afterStep = events.last;
          continue;
        }
        if (system || user) {
          const content = promptBody(raw, system);
          // Desktop can trim the blank line before the marker or leave it alone.
          const marker = /(?:^|(?:\r?\n){1,2})[ \t]*\[codexhost:([a-f0-9-]+)\]\s*$/u.exec(content);
          const key =
            marker && isId(marker[1]) && matchesInput(s, "[codexhost:" + marker[1] + "]")
              ? marker[1]
              : undefined;
          // Use the receipt already loaded by the caller throughout this read.
          // A later file read must not let an unverified log overwrite it.
          const saved = key ? receipts?.get(key) : undefined;
          const receipt = key ? (saved ?? (await importedReceipt(home, id, key))) : undefined;
          // A manual App input cannot clear an older unresolved Host binding.
          if (
            snapshot &&
            key &&
            !receipt &&
            (await pendingTurn(home, { conversationId: id, requestId: key }))
          ) {
            if (mode === "align") throw busy();
            break;
          }
          if (system && !receipt) {
            const peer = peerHeader(s);
            const notice =
              peer &&
              (await continuationNotice(home, id, turn ? inputStep : -1, s.step_index, peer));
            if (notice) {
              if (!turn) continue;
              const woke = events.wake(s.step_index, notice);
              if (snapshot) afterStep = events.last;
              if (woke && !events.head) {
                if (!hasReceipt) {
                  pending = "active";
                  turn.reply = "";
                  turn.status = "failed";
                }
              }
              continue;
            }
            if (peer && (turn || hiddenPeer)) {
              if (
                turn &&
                !hasReceipt &&
                (pending ||
                  (await events.pending(home)).blocked ||
                  !(await peerAfterAnswer(
                    home,
                    id,
                    s.step_index,
                    peer,
                    Number(events.head?.step_index),
                    events.reminders,
                  )))
              )
                throw busy();
              // Keep the preceding answer and usage separate. Peer work
              // is hidden, so the user-visible turns cannot supply full totals.
              await finishTurn();
              if (turn) turn.incompleteUsage = true;
              turn = undefined;
              hiddenPeer = true;
              events = new TranscriptTurn(id, s.step_index);
              pending = "active";
              continue;
            }
            // A task can wake the planner again after an apparent final answer.
            if (taskNotification(s, id)) {
              const update = taskUpdate(s, id);
              const woke = events.wake(s.step_index, update);
              if (snapshot) afterStep = events.last;
              if (!woke) continue;
              tail?.push(s);
              if (events.head) {
                if (turn && !hasReceipt) projectHead(turn);
                continue;
              }
              if (hiddenPeer) pending = "active";
              if (turn && !hasReceipt) {
                pending = "active";
                turn.reply = "";
                turn.status = "failed";
              }
            } else tail?.push(s);
            // An unpaired request's output must not be attributed to the previous turn.
            if (key) {
              await finishTurn();
              if (snapshot && pending && turn) turns.pop();
              turn = undefined;
              // No visible item exists for this input until its Stop arrives.
              // Keep alignment blocked without hiding the preceding settled turn.
              hiddenPeer = false;
              pending = "active";
            }
            continue;
          }
          await finishTurn();
          events = new TranscriptTurn(id, s.step_index);
          hiddenPeer = false;
          inputStep = s.step_index;
          if (!turns.length) firstInput = inputStep;
          // A clipped prefix may contain an earlier occurrence of any restarted index.
          // A leading planner can fill the apparent step span without its original input.
          if (mode === "align" && firstStep > 0 && segmentStart > 0 && !key) throw busy();
          // The request marker identifies the turn even before Stop publishes its receipt.
          const base = key ?? "step-" + s.step_index;
          const count = (occurrences.get(base) ?? 0) + 1;
          occurrences.set(base, count);
          let text = marker && key ? content.slice(0, marker.index) : content;
          // Keep the Stop outcome authoritative, while still collecting tool names and usage.
          hasReceipt = !!receipt && count === 1;
          // An App input can reuse the step after a revert. Never bind its key
          // to the pinned Host turn, regardless of which input appears first.
          if (legacy && user && legacy.step === s.step_index && !key)
            throw Object.assign(new Error("Ambiguous Desktop turn reference."), {
              code: "protocolError",
            });
          if (
            hasReceipt &&
            receipt?.status === "cancelled" &&
            receipt.restartInputStep === inputStep
          ) {
            const token = "[codexhost:" + base + "]";
            const prompt = restartPrompt(s, token);
            if (prompt) retry = { marker: token, text: prompt, errors: 0, span: stepSpan };
          }
          if ((hasReceipt && receipt?.status === "succeeded") || (user && !key && count === 1))
            tail = new ReplyTail(
              { conversationId: id, requestId: base },
              s,
              events,
              receipt?.reply,
            );
          pending = hasReceipt ? undefined : "input";
          // Native skill items can expand to a different string in the App log.
          if (hasReceipt && saved) text = saved.text;
          else if (hasReceipt) {
            prompts ??= await savedPrompts(dataRoot(home), id);
            text = (await prompts(base)) ?? text;
          }
          freshTools = toolNames();
          turn = {
            reply: "",
            status: "failed",
            ...(hasReceipt ? receipt : {}),
            requestId: count === 1 ? base : base + "-" + count,
            ...(user && hasReceipt && legacy?.requestId === base && legacy.step === s.step_index
              ? { legacyTurnKey: "step-" + legacy.step }
              : {}),
            text: text.trim() ? text : s.media?.length ? "[Attachment]" : "[Empty message]",
          };
          turns.push(turn);
        } else if (turn || hiddenPeer) {
          const accepted = events.observe(s);
          if (snapshot) afterStep = events.last;
          if (turn && s.type === "PLANNER_RESPONSE" && s.source === "MODEL") {
            for (const name of freshTools(s.step_index, s.tool_calls))
              (turn.tools ??= []).push(name);
            usage.planner(s);
          }
          if (accepted) tail?.push(s);
          if (turn && hasReceipt) continue;
          pending = events.progress;
          if (turn) projectHead(turn);
        }
      }
    } finally {
      lines.close();
      stream.destroy();
    }
    await finishTurn();
    await projectReplies(
      home,
      id,
      restore.filter(({ item }) => occurrences.get(item.requestId) === 1),
    );
    // Both detached and live reads replace all Host turn mappings. Only
    // Sidecar-created sessions can splice in the prefix from their receipts.
    const imported = mode === "align" && !canRestorePrefix;
    if (imported && (!turns.length || firstStep < 0)) throw busy();
    const checkPrefix =
      imported || (mode === "align" && firstStep === 0 && turns[0]?.requestId.startsWith("step-"));
    if (snapshot && (checkPrefix || hiddenPeer || (turn?.status === "succeeded" && !hasReceipt))) {
      // A planner can finish while background work continues. A transcript-only
      // profile has no summary, so the visible answer remains the best evidence.
      const [row] = await summaries(home, id).catch(() => []);
      // A clipped prefix followed by a numbering reset can make a later App
      // input look like the original step-0. Never reassign that mapped key.
      if (checkPrefix) {
        const count = typeof row?.step_count === "number" ? row.step_count : 0;
        if (count > stepSpan) throw busy();
        const clipped = firstStep > 0;
        const sparse =
          count > earlierSteps + turnSteps.size && turns[0]?.requestId.startsWith("step-");
        if (
          (clipped || (sparse && !(await missingConversation(home, id)))) &&
          !(await sparsePrefix(home, id, turns[0]!, firstInput, inputs))
        )
          throw busy();
      }
      if (row && running(row) !== false) pending = "active";
    }
    // A separate peer invocation cannot reopen the previous user's answer.
    // Dispatch independently checks live activity and the executor boundary.
    if (snapshot && turn && !hasReceipt) {
      // A bound Sidecar request stays open until its receipt can be verified.
      // A marker alone can also occur in an imported, transcript-only profile.
      if (
        (await pendingTurn(home, { conversationId: id, requestId: turn.requestId })) ||
        (await events.pending(home)).blocked
      )
        pending = "active";
    }
    if (snapshot && pending) {
      // An idle, up-to-date summary can confirm a historical input with no model output.
      // A stable file alone is also possible while Desktop waits on tools or approval.
      if (pending === "input") {
        const [row] = await summaries(home, id);
        if (row && running(row) === false && row.step_count === earlierSteps + turnSteps.size)
          return { turns, firstStep, afterStep, afterLines, stepSpan, fingerprint };
      }
      // Even an input alone can already have a Host ID from an earlier idle
      // snapshot. Aligning a shorter prefix would discard that mapping.
      if (mode === "align") throw busy();
      if (turn) turns.pop();
    }
    return { turns, firstStep, afterStep, afterLines, stepSpan, fingerprint };
  });
}
