import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { link, readFile, readdir, realpath, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

import { readStableFiles } from "@codexhost/harness-adapter/session-import";
import type { Receipt } from "./bridge.js";
import { continuationNotice, executorConfirms, latestInput } from "./cancel.js";
import { missingConversation, transcriptOnly } from "./native-activity.js";
import { TranscriptTurn } from "./transcript-turn.js";
import { confirmedTask } from "./native-messages.js";
import { dataRoot, isId, transcriptPath } from "./paths.js";
import { result } from "./receipt.js";
import { missedStop } from "./native-recovery.js";
import { relocatedInput, withConversation } from "./native-acceptance.js";
import { recoverStop, submissionEnded, submissionTimeout } from "./submission.js";
import { hasMarker, peerHeader, turnInput } from "./transcript-step.js";
import { backgroundStopPath, backgroundOutcome, interruptBackground } from "./background-cancel.js";
import type { HubCall } from "./desktop-hub.js";
import { failure } from "./pipe.js";

type Pending = {
  submittedAt: number;
  requestId: string;
  conversationId: string;
  marker: string;
  afterStep: number;
  afterLines?: number;
  executorBoundary?: number;
};

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function binding(
  path: string,
  id: string,
  event?: { home: string; conversationId: string; marked: boolean },
): Promise<Pending | undefined> {
  const value: unknown = await readFile(path, "utf8")
    .then((raw) => JSON.parse(raw))
    .catch(() => undefined);
  if (
    !record(value) ||
    value.requestId !== id ||
    value.marker !== `[codexhost:${id}]` ||
    typeof value.afterStep !== "number" ||
    !Number.isSafeInteger(value.afterStep) ||
    value.afterStep < -1 ||
    (value.conversationId !== undefined && !isId(value.conversationId))
  ) {
    return;
  }
  let conversationId = value.conversationId;
  let deferMarked = false;
  if (
    !conversationId &&
    typeof value.startKey === "string" &&
    /^[a-f0-9]{64}$/u.test(value.startKey)
  ) {
    // Read the same atomic commit as the Bridge. No second binding write can
    // be lost between acceptance and a Sidecar exit.
    const file = join(dirname(dirname(path)), "starts", value.startKey + ".json");
    const start: unknown = await readFile(file, "utf8")
      .then((s) => JSON.parse(s))
      .catch(() => undefined);
    if (!record(start) || start.requestId !== id) return;
    if (isId(start.conversationId)) conversationId = start.conversationId;
    else {
      if (
        !event ||
        start.preparing !== undefined ||
        (start.expectedId !== undefined && start.expectedId !== event.conversationId)
      )
        return;
      // The deadline limits acknowledgement, not how late the App can write
      // its input. Retain a correlated notice without claiming this App ID.
      deferMarked = event.marked && isId(start.projectId);
      if (await submissionEnded(file, id, start.deadline)) {
        conversationId = await recoverStop(event.home, value.startKey, id, event.conversationId);
        if (!conversationId && !deferMarked) return;
      }
    }
  }
  const submittedAt = typeof value.submittedAt === "number" ? value.submittedAt : 0;
  if (!conversationId && !deferMarked) {
    const created = submittedAt || (await stat(path).catch(() => undefined))?.mtimeMs;
    if (!created || created + submissionTimeout < Date.now()) return;
  }
  return {
    submittedAt,
    requestId: id,
    conversationId: conversationId ?? "",
    marker: value.marker,
    afterStep: value.afterStep,
    ...(typeof value.executorBoundary === "number" &&
    Number.isSafeInteger(value.executorBoundary) &&
    value.executorBoundary >= -1
      ? { executorBoundary: value.executorBoundary }
      : {}),
    ...(typeof value.afterLines === "number" &&
    Number.isSafeInteger(value.afterLines) &&
    value.afterLines >= 0
      ? { afterLines: value.afterLines }
      : {}),
  };
}

const reasons = ["cancelled", "failed", "normal"] as const;
type Reason = (typeof reasons)[number];

// Preserve only the event identity and disposition across binding and late log writes.
function notice(dir: string, id: string, conversationId: string, reason: Reason) {
  return join(dir, id + "." + conversationId + "." + reason + ".stop");
}

export async function finishBinding(home: string, requestId: string, conversationId?: string) {
  const dir = join(dataRoot(home), "pending");
  const files = await readdir(dir);
  for (const name of files) {
    if (!name.startsWith(requestId + ".") || !name.endsWith(".stop")) continue;
    const [, id, reason] = name.split(".");
    if (
      conversationId &&
      id === conversationId &&
      (reason === "normal" || reason === "cancelled" || reason === "failed")
    ) {
      const pending = await binding(join(dir, requestId + ".json"), requestId);
      if (pending?.conversationId === id) {
        const tag = await readFile(join(dir, name), "utf8").catch(() => "");
        await complete(home, pending, reason, tag === "marked");
        // Publication removes the notice. The matching input may still be in flight.
        continue;
      }
    }
    await unlink(join(dir, name)).catch(() => {});
  }
}

async function findPending(
  home: string,
  conversationId: string,
  reason: Reason,
  input: unknown,
  received: number,
) {
  const root = dataRoot(home);
  const dir = join(root, "pending");
  const marked = typeof input === "string" && input.includes("[codexhost:");
  const files = await readdir(dir).catch(() => []);
  for (const name of files) {
    const id = name.slice(0, -5);
    if (!name.endsWith(".json") || !isId(id)) continue;
    const path = join(dir, name);
    if (marked && !hasMarker(input, "[codexhost:" + id + "]")) continue;
    const event = { home, conversationId, marked };
    let pending = await binding(path, id, event);
    if (!pending || pending.submittedAt > received) continue;
    if (!pending.conversationId) {
      // Either the Sidecar sees this notice after binding, or our re-read
      // sees its binding. Both paths use the same write-once receipt.
      const file = notice(dir, id, conversationId, reason);
      await writeFile(file, marked ? "marked" : "", { mode: 0o600, flag: marked ? "w" : "a" });
      pending = await binding(path, id, event);
      if (pending?.conversationId === "") {
        await delay(75);
        pending = await binding(path, id, event);
      }
      if (pending?.conversationId === "") continue;
      if (pending?.conversationId !== conversationId) await unlink(file).catch(() => {});
    }
    if (pending?.conversationId !== conversationId) continue;
    // Publication commits the turn even if the publisher never removed its binding.
    if (await result(root, { conversationId, requestId: id }, "")) continue;
    return { pending, marked };
  }
}

async function readTurn(
  path: string,
  pending: Pending,
  home: string,
  purpose: "settle" | "control" = "settle",
) {
  if (relative(path, await realpath(path))) return;
  return readStableFiles([path], async ([info]) => {
    if (!info?.isFile()) return;
    const input = createReadStream(path, { encoding: "utf8" });
    const lines = createInterface({ input, crlfDelay: Infinity });
    const children = new Map<number, string>();
    const { conversationId, marker } = pending;
    let position = 0;
    let turn: TranscriptTurn | undefined;
    let systemInput = false;
    let boundary: { nextInput?: number; repeatedMarker?: boolean; peer?: string | undefined } = {};
    try {
      for await (const line of lines) {
        if (!line.trim()) continue;
        const step: unknown = JSON.parse(line);
        if (
          !record(step) ||
          typeof step.step_index !== "number" ||
          !Number.isSafeInteger(step.step_index) ||
          step.step_index < 0
        )
          return;
        const index = step.step_index;
        position++;
        if (pending.afterLines === undefined) {
          if (index <= pending.afterStep) continue;
        } else if (
          !turn &&
          position <= pending.afterLines &&
          (!line.includes(marker) ||
            !(await relocatedInput(home, conversationId, marker, step, pending)))
        )
          continue;
        const message = turnInput(step, conversationId, marker);
        if (!turn) {
          if (message === "request") {
            turn = new TranscriptTurn(conversationId, index);
            systemInput = step.type === "SYSTEM_MESSAGE";
          }
        } else if (!message) {
          turn.observe(step);
        } else if (message === "reminder") {
          turn.reminder(index);
        } else if (typeof message === "object") {
          if (
            message.cancelled &&
            !(await withConversation(home, conversationId, (db) =>
              confirmedTask(db, conversationId, index, message),
            ))
          )
            return;
          turn.wake(index, message);
        } else {
          const peer = peerHeader(step);
          const kind =
            peer && (await continuationNotice(home, conversationId, turn.inputStep, index, peer));
          if (kind === "system") continue;
          if (peer && kind === "child") {
            children.set(index, peer);
            turn.wake(index);
            continue;
          }
          // A later App input closes the slice, including for cancellation.
          if (!peer && (step.type !== "USER_INPUT" || step.source !== "USER_EXPLICIT")) return;
          boundary = {
            nextInput: index,
            peer,
            repeatedMarker: typeof step.content === "string" && step.content.includes(marker),
          };
          break;
        }
      }
    } finally {
      lines.close();
      input.destroy();
    }
    if (!turn) return;
    const snapshot = await turn.snapshot(home);
    // Conflicting content cannot settle a request. The native input can
    // still identify a question or interrupt, subject to latestInput below.
    if (
      snapshot.conflicted &&
      (purpose !== "control" || (await missingConversation(home, conversationId)))
    )
      return;
    return { ...snapshot, systemInput, notices: turn.notices, children, ...boundary };
  });
}

// The Hub targets an entire conversation. Require the request's own native
// input after the saved boundary, and reject a turn that has already settled.
async function interruptState(home: string, receipt: Receipt) {
  const { conversationId, requestId } = receipt;
  if (!isId(conversationId) || !isId(requestId)) return false;
  const root = dataRoot(home);
  const path = join(root, "pending", requestId + ".json");
  // An immediate click can race the first input write. Retry the read, never the RPC.
  for (const pause of [0, 75, 175, 350]) {
    if (pause) await delay(pause);
    const pending = await binding(path, requestId);
    if (pending?.conversationId !== conversationId) return false;
    const turn = await readTurn(
      transcriptPath(home, conversationId),
      pending,
      home,
      "control",
    ).catch(() => undefined);
    if (!turn) continue;
    if (turn.nextInput !== undefined || turn.terminal === "CANCELED" || turn.terminal === "ERROR")
      return false;
    if (await result(root, receipt, "")) return false;
    const active = await latestInput(home, pending, turn);
    return { pending, turn, active };
  }
  return false;
}

export async function canCancel(home: string, receipt: Receipt) {
  return (await activeInputStep(home, receipt)) !== undefined;
}

export async function activeInputStep(home: string, receipt: Receipt) {
  const state = await interruptState(home, receipt);
  if (state && state.active) return state.turn.inputStep;
}

export async function interrupt(
  home: string,
  receipt: Receipt,
  call: HubCall,
  closed: () => boolean,
) {
  const state = await interruptState(home, receipt);
  if (!state || closed()) return false;
  const { pending, turn } = state;
  if (state.active) {
    // A retry of a targeted background stop must never interrupt a parent
    // that has since started a new invocation on the same user input.
    const root = dataRoot(home);
    const pinned = await stat(backgroundStopPath(root, receipt)).then(
      () => true,
      (error: NodeJS.ErrnoException) => error.code !== "ENOENT",
    );
    if (pinned || (await result(root, receipt, "", false)) || closed()) return false;
    const response = await call("CancelCascadeInvocation", { cascadeId: receipt.conversationId });
    if (!record(response) || "error" in response) throw failure("protocolError");
    return true;
  }
  // An idle parent has no invocation to interrupt. Its delegated work can
  // still be running, and cancelling it need not trigger another parent Stop.
  const background = waitingWork(turn);
  return !!background && interruptBackground(home, pending, background, call, closed);
}

function waitingWork(turn: VisibleTurn) {
  if (turn.nextInput !== undefined) return;
  if (turn.waitingPlanner !== undefined)
    return {
      ...turn,
      plannerStep: turn.waitingPlanner.step,
      commands: turn.waitingPlanner.commands,
    };
  if (turn.plannerStep !== undefined && turn.terminal === "DONE") return { ...turn, commands: [] };
}

async function publish(root: string, pending: Pending, value: object) {
  const { conversationId, requestId } = pending;
  const name = `${requestId}.json`;
  const target = join(root, "completed", name);
  const temp = `${target}.${randomUUID()}.tmp`;
  await writeFile(temp, JSON.stringify({ conversationId, requestId, ...value }), {
    flag: "wx",
    mode: 0o600,
  });
  try {
    const current = await binding(join(root, "pending", name), requestId);
    if (current?.conversationId !== conversationId) return;
    // A hard link atomically publishes a complete file without replacing a previous Stop.
    try {
      await link(temp, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return;
      throw error;
    }
    // The link commits the receipt. Locked cleanup files must not change that outcome.
    await unlink(join(root, "pending", name)).catch(() => {});
    await unlink(backgroundStopPath(root, pending)).catch(() => {});
    for (const reason of reasons)
      await unlink(notice(join(root, "pending"), requestId, conversationId, reason)).catch(
        () => {},
      );
  } finally {
    await unlink(temp).catch(() => {});
  }
}

export async function handleStop(
  home: string,
  event: unknown,
  received = Date.now(),
): Promise<void> {
  if (!record(event) || event.hookEventName !== "Stop") return;
  const { conversationId, rootConversationId, terminationReason } = event;
  if (!isId(conversationId) || rootConversationId !== conversationId) return;
  if (typeof event.transcriptPath !== "string" || typeof terminationReason !== "string") return;
  const path = transcriptPath(home, conversationId);
  const supplied = /^~[/\\]/u.test(event.transcriptPath)
    ? join(home, event.transcriptPath.slice(2))
    : event.transcriptPath;
  // Validate the supplied path. Stop always derives its own visible log path.
  const full = join(dirname(path), "transcript_full.jsonl");
  if (!isAbsolute(supplied) || (relative(path, supplied) && relative(full, supplied))) return;

  const cancelled = terminationReason === "USER_CANCELED";
  const normal = !event.error && ["NO_TOOL_CALL", "TERMINAL_STEP_TYPE"].includes(terminationReason);
  if (normal && event.fullyIdle !== true) return;
  const reason = cancelled ? "cancelled" : normal ? "normal" : "failed";
  const match = await findPending(home, conversationId, reason, event.lastUserInput, received);
  if (match) await complete(home, match.pending, reason, match.marked);
}

type VisibleTurn = NonNullable<Awaited<ReturnType<typeof readTurn>>>;

export async function boundAnswer(home: string, receipt: Receipt) {
  return readTurn(
    transcriptPath(home, receipt.conversationId),
    {
      ...receipt,
      submittedAt: 0,
      afterStep: -1,
      marker: "[codexhost:" + receipt.requestId + "]",
    },
    home,
  );
}

function followUp(pending: Pending) {
  return pending.afterStep >= 0 || (pending.afterLines ?? 0) > 0;
}

// The hook and subsequent polls use the same evidence. An unmarked follow-up
// might belong to an earlier turn, so its own terminal must confirm the event.
async function outcome(
  home: string,
  pending: Pending,
  turn: VisibleTurn,
  reason: Reason,
  needsEvidence: boolean,
  allowEmpty: boolean,
) {
  // Agent messages can be delivered mid-turn. Even a marked Stop must
  // prove the original executor finished normally before the peer input.
  if (turn.repeatedMarker || (turn.peer && reason !== "normal")) return;
  const native =
    pending.executorBoundary !== undefined ||
    !(await missingConversation(home, pending.conversationId));
  if (reason === "cancelled") {
    if (
      native
        ? await executorConfirms(home, pending, turn, "cancelled")
        : (!needsEvidence && turn.nextInput === undefined) || turn.terminal === "CANCELED"
    )
      return { status: "cancelled", reply: "" };
    return;
  }
  if (reason === "failed") {
    if (
      ((!needsEvidence && turn.nextInput === undefined) || turn.terminal === "ERROR") &&
      (!native || (await executorConfirms(home, pending, turn, "failed")))
    )
      return {
        status: "failed",
        reply: "",
        error: "Antigravity stopped before completing the request.",
      };
    return;
  }
  // A marker identifies the prompt, but the visible log can still end on a
  // progress message. Require the native executor to end at this answer.
  if (
    (native || needsEvidence || turn.peer) &&
    !(await executorConfirms(home, pending, turn, "normal"))
  )
    return;
  if (turn.reply?.trim()) return { status: "succeeded", reply: turn.reply };
  if (
    allowEmpty &&
    (turn.plannerStep !== undefined ||
      (!needsEvidence &&
        (turn.terminal === "DONE" || turn.terminal === "ERROR" || turn.terminal === "CANCELED")))
  )
    return {
      status: "failed",
      reply: "",
      error: "Antigravity stopped without a final text reply.",
    };
}

// Only use evidence from the transcript slice before the next App input.
// A tool result or cancellation in the newer slice cannot settle this request.
function deferredTerminal(pending: Pending, turn: VisibleTurn, reason: Reason) {
  if (reason === "failed") return turn.terminal === "ERROR";
  if (reason === "cancelled")
    return turn.terminal === "CANCELED" || pending.executorBoundary !== undefined;
  return followUp(pending)
    ? pending.executorBoundary !== undefined
    : turn.plannerStep !== undefined;
}

// Transcript-only follow-ups have no executor record. Bind an unmarked live
// Stop to its exact answer, including when a revert reuses a step number.
function plannerTag(turn: VisibleTurn) {
  if (turn.plannerStep === undefined) return;
  const fields = [turn.inputStep, turn.plannerStep, turn.terminal, turn.reply];
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

export async function pendingTurn(home: string, { requestId, conversationId }: Receipt) {
  if (!isId(requestId) || !isId(conversationId)) return;
  const pending = await binding(join(dataRoot(home), "pending", requestId + ".json"), requestId);
  if (pending?.conversationId === conversationId) return pending;
}

export async function recheckStop(
  home: string,
  receipt: Receipt,
  checkNative = true,
): Promise<void> {
  const { conversationId, requestId } = receipt;
  if (!isId(conversationId) || !isId(requestId)) return;
  const root = dataRoot(home);
  const dir = join(root, "pending");
  const notices = await Promise.all(
    reasons.map(async (reason) => {
      const tag = await readFile(notice(dir, requestId, conversationId, reason), "utf8").catch(
        () => undefined,
      );
      if (tag !== undefined) return { reason, marked: tag === "marked", tag };
    }),
  );
  const backgroundStop = await readFile(backgroundStopPath(root, receipt), "utf8").catch(
    () => undefined,
  );
  const pending = await pendingTurn(home, receipt);
  if (!pending) return;
  const hasNotice = notices.some(Boolean);
  const turn =
    backgroundStop || hasNotice
      ? await readTurn(transcriptPath(home, conversationId), pending, home).catch(() => undefined)
      : undefined;
  if (backgroundStop) {
    const background = turn && waitingWork(turn);
    if (background) {
      const state = await backgroundOutcome(home, pending, background, backgroundStop);
      if (!state) return;
      if (state === "cancelled") return publish(root, pending, { status: "cancelled", reply: "" });
      // A superseding planner must still pass the ordinary Stop checks or
      // prove each additional executor from native task notifications.
    } else if (!hasNotice) return;
  }
  if (hasNotice && !turn) return;
  for (const event of notices) {
    if (!turn || !event) continue;
    const needsEvidence = followUp(pending) && !event.marked;
    const tagged =
      event.reason === "normal" && needsEvidence && pending.executorBoundary === undefined;
    if (tagged) {
      // A transcript-only Hook stored this exact terminal before publication
      // failed. A later, adjacent user input cannot change that saved result.
      if (event.tag !== plannerTag(turn) || !(await transcriptOnly(home, conversationId))) continue;
      if (
        turn.nextInput !== undefined &&
        (turn.peer ||
          turn.repeatedMarker ||
          turn.plannerStep === undefined ||
          turn.nextInput !== turn.plannerStep + turn.reminders.length + 1)
      )
        continue;
    } else if (!event.marked) {
      if (event.tag !== "") continue;
      if (turn.nextInput !== undefined && !deferredTerminal(pending, turn, event.reason)) continue;
    }
    const value = await outcome(home, pending, turn, event.reason, needsEvidence && !tagged, true);
    if (value) return publish(root, pending, value);
  }
  // An earlier invocation may have left a different Stop reason. Recover
  // a missing notice only from the complete, independently verified slice.
  if (!checkNative) return;
  const terminal = await missedStop(home, pending).catch(() => undefined);
  if (!terminal) return;
  // A verified server restart replays the request marker and replaces the
  // previous branch. Its receipt also records the input needed for import.
  const reason = terminal.status === "cancelled" ? "cancelled" : "normal";
  if (terminal.restartInputStep !== undefined || !notices.some((event) => event?.reason === reason))
    await publish(root, pending, terminal);
}

async function complete(home: string, pending: Pending, reason: Reason, marked: boolean) {
  const root = dataRoot(home);
  const path = transcriptPath(home, pending.conversationId);
  const needsEvidence = followUp(pending) && !marked;
  // A later App input can appear while waiting for the final planner message.
  let sawInput = false;
  let confirmed: VisibleTurn | undefined;
  const pauses = [0, 50, 150, 300];
  for (const [index, pause] of pauses.entries()) {
    if (pause) await delay(pause);
    const turn = await readTurn(path, pending, home).catch(() => undefined);
    if (!turn) continue;
    if (turn.nextInput !== undefined && !marked) {
      // A follow-up can already be historical on our very first read.
      // Its own terminal (or its bounded executor) must confirm the Stop.
      // A peer boundary always requires an independent native executor check.
      if (!sawInput && !needsEvidence && !turn.peer) return;
      if (!deferredTerminal(pending, turn, reason)) return;
    }
    sawInput = true;
    const value = await outcome(
      home,
      pending,
      turn,
      reason,
      needsEvidence,
      index === pauses.length - 1,
    );
    if (value) {
      confirmed = turn;
      break;
    }
  }
  // Save the correlated Stop first so a failed receipt write can be retried
  // without requiring a second callback from the App.
  const file = notice(join(root, "pending"), pending.requestId, pending.conversationId, reason);
  if (reason === "normal" && needsEvidence && pending.executorBoundary === undefined) {
    const tag = confirmed && plannerTag(confirmed);
    if (!tag) return;
    await writeFile(file, tag, { flag: "wx", mode: 0o600 }).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "EEXIST") throw err;
    });
  } else {
    // Do not downgrade a marked notice when a stale callback also arrives.
    await writeFile(file, marked ? "marked" : "", { flag: marked ? "w" : "a", mode: 0o600 });
  }
  if (await result(root, pending, "", false)) return unlink(file).catch(() => {});
  // Re-read the binding, transcript, competing notices and pinned targets.
  // Live delivery and reconnect use exactly the same publication path.
  if (confirmed) await recheckStop(home, pending, false);
}
