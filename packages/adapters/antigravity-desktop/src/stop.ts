import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { link, readFile, readdir, realpath, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

import type { Receipt } from "./bridge.js";
import { executorCancelled } from "./cancel.js";
import { dataRoot, isId, transcriptPath } from "./paths.js";
import { result } from "./receipt.js";
import { recoverStop, submissionTimeout } from "./submission.js";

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
  event?: { home: string; conversationId: string },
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
    else if (typeof start.deadline !== "number" || start.deadline < Date.now()) {
      if (!event) return;
      conversationId = await recoverStop(event.home, value.startKey, id, event.conversationId);
      if (!conversationId) return;
    }
  }
  const submittedAt = typeof value.submittedAt === "number" ? value.submittedAt : 0;
  if (!conversationId) {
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

type Reason = "cancelled" | "normal" | "failed";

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
        await complete(home, pending, reason, false);
        // A normal notice can outlive binding until the transcript writer catches up.
        if (reason === "normal") continue;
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
    let pending = await binding(path, id, { home, conversationId });
    if (!pending || pending.submittedAt > received || (marked && !input.includes(pending.marker)))
      continue;
    if (!pending.conversationId) {
      // Either the Sidecar sees this notice after binding, or our re-read
      // sees its binding. Both paths use the same write-once receipt.
      const file = notice(dir, id, conversationId, reason);
      await writeFile(file, "", { mode: 0o600, flag: "a" });
      pending = await binding(path, id);
      if (pending?.conversationId === "") {
        await delay(75);
        pending = await binding(path, id);
      }
      if (pending?.conversationId === "") continue;
      await unlink(file).catch(() => {});
    }
    if (pending?.conversationId !== conversationId) continue;
    // Publication commits the turn even if the publisher never removed its binding.
    if (await result(root, { conversationId, requestId: id }, "")) continue;
    return { pending, marked };
  }
}

async function readTurn(path: string, pending: Pending) {
  if (relative(path, await realpath(path))) return;
  const input = createReadStream(path, { encoding: "utf8" });
  const lines = createInterface({ input, crlfDelay: Infinity });
  let position = 0;
  let matched = false;
  let inputStep = -1;
  let reply = "";
  let terminal: unknown;
  let awaitingToolReply = false;
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      const step: unknown = JSON.parse(line);
      if (!record(step) || typeof step.step_index !== "number") return;
      position++;
      if (
        pending.afterLines !== undefined
          ? position <= pending.afterLines
          : step.step_index <= pending.afterStep
      )
        continue;
      if (step.type === "USER_INPUT" || step.type === "SYSTEM_MESSAGE") {
        matched =
          ((step.type === "USER_INPUT" && step.source === "USER_EXPLICIT") ||
            (step.type === "SYSTEM_MESSAGE" && step.source === "SYSTEM")) &&
          typeof step.content === "string" &&
          step.content.split(/\r?\n/u).some((line) => line.trim() === pending.marker);
        reply = "";
        terminal = undefined;
        awaitingToolReply = false;
        inputStep = step.step_index;
      } else if (matched) {
        const planner = step.type === "PLANNER_RESPONSE" && step.source === "MODEL";
        // DONE can close a tool request before the planner has written its final text.
        if (planner)
          awaitingToolReply = Array.isArray(step.tool_calls) && step.tool_calls.length > 0;
        terminal = awaitingToolReply && step.status === "DONE" ? undefined : step.status;
        reply =
          planner && terminal === "DONE" && typeof step.content === "string" ? step.content : "";
      }
    }
  } finally {
    lines.close();
    input.destroy();
  }
  if (matched) return { reply, terminal, inputStep };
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
    // Only the publisher removes the binding. Concurrent unlinks can fail with EPERM on Windows.
    await unlink(join(root, "pending", name)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    for (const reason of ["normal", "cancelled"] as const)
      await unlink(notice(join(root, "pending"), requestId, conversationId, reason)).catch(
        () => {},
      );
  } finally {
    await unlink(temp);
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
  // App 2.41 supplies the full log location. Read only the visible transcript
  // in the expected App conversation directory, never the supplied path.
  const full = join(dirname(path), "transcript_full.jsonl");
  if (!isAbsolute(supplied) || (relative(path, supplied) && relative(full, supplied))) return;

  const cancelled = terminationReason === "USER_CANCELED";
  const normal = !event.error && ["NO_TOOL_CALL", "TERMINAL_STEP_TYPE"].includes(terminationReason);
  if (normal && event.fullyIdle !== true) return;
  const reason = cancelled ? "cancelled" : normal ? "normal" : "failed";
  const match = await findPending(home, conversationId, reason, event.lastUserInput, received);
  if (match) await complete(home, match.pending, reason, match.marked);
}

// Read the transcript once per poll and only after a Stop for this request.
export async function recheckStop(home: string, receipt: Receipt): Promise<void> {
  const { conversationId, requestId } = receipt;
  if (!isId(conversationId) || !isId(requestId)) return;
  const dir = join(dataRoot(home), "pending");
  const present = (reason: Reason) =>
    stat(notice(dir, requestId, conversationId, reason)).then(
      (s) => s.isFile(),
      () => false,
    );
  const [normal, cancelled] = await Promise.all([present("normal"), present("cancelled")]);
  if (!normal && !cancelled) return;
  const pending = await binding(join(dir, requestId + ".json"), requestId);
  if (pending?.conversationId !== conversationId) return;
  const turn = await readTurn(transcriptPath(home, conversationId), pending).catch(() => undefined);
  if (!turn) return;
  if (cancelled && (await executorCancelled(home, pending, turn.inputStep)))
    await publish(dataRoot(home), pending, { status: "cancelled", reply: "" });
  else if (normal && turn.reply.trim())
    await publish(dataRoot(home), pending, { status: "succeeded", reply: turn.reply });
}

async function complete(home: string, pending: Pending, reason: Reason, marked: boolean) {
  const root = dataRoot(home);
  const path = transcriptPath(home, pending.conversationId);
  // An old, unmarked Stop may reach a resumed conversation after its next
  // submission. Only a terminal response from that turn can confirm it.
  const followUp = pending.afterStep >= 0 || (pending.afterLines ?? 0) > 0;
  const needsEvidence = followUp && !marked;
  // The native transcript writer can flush just after the Stop event.
  let finished = false;
  for (const pause of [0, 50, 150, 300]) {
    if (pause) await delay(pause);
    const turn = await readTurn(path, pending).catch(() => undefined);
    finished =
      turn?.terminal === "DONE" || turn?.terminal === "ERROR" || turn?.terminal === "CANCELED";
    if (!turn) continue;
    if (
      needsEvidence &&
      !(reason === "normal" && turn.reply.trim()) &&
      !(
        reason === "cancelled" &&
        (turn.terminal === "CANCELED" || (await executorCancelled(home, pending, turn.inputStep)))
      ) &&
      !(reason === "failed" && turn.terminal === "ERROR")
    )
      continue;
    if (reason === "cancelled") return publish(root, pending, { status: "cancelled", reply: "" });
    if (reason === "failed") {
      return publish(root, pending, {
        status: "failed",
        reply: "",
        error: "Antigravity stopped before completing the request.",
      });
    }
    if (turn.reply.trim())
      return publish(root, pending, { status: "succeeded", reply: turn.reply });
  }
  // An unmarked follow-up could be a stale callback. Never defer it as a normal
  // Stop that a future reply could satisfy without a new event.
  if (
    (reason === "normal" && !needsEvidence && !finished) ||
    (needsEvidence && reason === "cancelled" && pending.executorBoundary !== undefined)
  ) {
    const dir = join(root, "pending");
    const file = notice(dir, pending.requestId, pending.conversationId, reason);
    await writeFile(file, "", { flag: "a", mode: 0o600 });
    if (await result(root, pending, "")) await unlink(file).catch(() => {});
  }
  if (finished && !needsEvidence) {
    await publish(root, pending, {
      status: "failed",
      reply: "",
      error: "Antigravity stopped without a final text reply.",
    });
  }
}
