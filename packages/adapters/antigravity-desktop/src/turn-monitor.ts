import { createHash } from "node:crypto";
import { stat, realpath, open } from "node:fs/promises";
import { relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import type { DesktopTurn, PendingQuestion, Receipt } from "./bridge.js";
import { continuationNotice } from "./cancel.js";
import type { DesktopControl } from "./desktop-transport.js";
import { visibleHistory } from "./native-import.js";
import { isQuestionTool, type NativeQuestion, type QuestionTarget } from "./native-questions.js";
import { dataRoot, transcriptPath } from "./paths.js";
import { failure } from "./pipe.js";
import { result } from "./receipt.js";
import { recheckStop } from "./stop.js";
import { toolNames } from "./tool-calls.js";
import { peerHeader, turnInput } from "./transcript-step.js";

// Stop owns completion. Observe only tool names after this request's unique marker.
// Process every line in order. Even a large append can contain the next request.
function turnProgress(
  home: string,
  conversationId: string,
  id: string,
  notify?: (name: string) => void,
) {
  const path = transcriptPath(home, conversationId);
  const freshTools = toolNames();
  const seen = new Set<string>();
  let offset = 0;
  let inputStep: number | undefined;
  let markerOffset = -1;
  let cursor: { dev: number; ino: number; mtimeMs: number; tail: Buffer } | undefined;
  let closed = false;
  const marker = "[codexhost:" + id + "]";
  const token = Buffer.from(marker);
  async function observe(line: Buffer, next: number, terminated: boolean) {
    let step;
    try {
      step = JSON.parse(line.toString("utf8"));
    } catch {
      // Retry an incomplete last line when the writer appends the rest.
      if (terminated) offset = next;
      return;
    }
    offset = next;
    if (!Number.isSafeInteger(step?.step_index)) return;
    const message = turnInput(step, conversationId, marker);
    if (message === "request" || message === "boundary") {
      if (inputStep !== undefined) {
        const peer = peerHeader(step);
        if (
          !peer ||
          !(await continuationNotice(home, conversationId, inputStep, step.step_index, peer))
        )
          closed = true;
      } else if (message === "request") {
        inputStep = step.step_index;
        const index = line.indexOf(token);
        markerOffset = index < 0 ? -1 : next - Number(terminated) - line.length + index;
      }
    }
    if (inputStep === undefined || closed) return;
    // Replaying a trimmed or replaced log must not extend the idle deadline.
    const key = createHash("sha256").update(line).digest("hex");
    if (seen.has(key)) return;
    seen.add(key);
    if (
      notify &&
      step?.type === "PLANNER_RESPONSE" &&
      step.source === "MODEL" &&
      Array.isArray(step.tool_calls)
    ) {
      for (const name of freshTools(step.step_index, step.tool_calls)) notify(name);
    }
    return true;
  }
  return async () => {
    if (closed) return;
    const current = await stat(path);
    if (
      cursor &&
      current.size === offset &&
      current.dev === cursor.dev &&
      current.ino === cursor.ino &&
      current.mtimeMs === cursor.mtimeMs
    )
      return;
    if (relative(path, await realpath(path))) return;
    const file = await open(path, "r");
    let activity = false;
    try {
      const { dev, ino, size, mtimeMs } = await file.stat();
      // A trim and append between polls can leave a longer file at the same inode.
      const sample = async (position: number, length: number) => {
        const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, position);
        return buffer.subarray(0, bytesRead);
      };
      if (
        !cursor ||
        dev !== cursor.dev ||
        ino !== cursor.ino ||
        size <= offset ||
        !cursor.tail.equals(await sample(offset - cursor.tail.length, cursor.tail.length)) ||
        (inputStep !== undefined &&
          (markerOffset < 0 || !token.equals(await sample(markerOffset, token.length))))
      ) {
        offset = 0;
        inputStep = undefined;
      }
      if (size === offset) return;
      cursor = undefined;
      // Keep only the current line's byte fragments, including split UTF-8 sequences.
      const parts: Buffer[] = [];
      let start = offset;
      while (start < size) {
        const length = Math.min(64 * 1024, size - start);
        const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, start);
        if (!bytesRead) break;
        const raw = buffer.subarray(0, bytesRead);
        let from = 0;
        while (from < bytesRead) {
          const end = raw.indexOf(10, from);
          parts.push(raw.subarray(from, end < 0 ? bytesRead : end));
          from = end < 0 ? bytesRead : end + 1;
          if (end < 0 && start + from < size) break;
          if (
            await observe(
              parts.length === 1 ? parts[0]! : Buffer.concat(parts),
              start + from,
              end >= 0,
            )
          )
            activity = true;
          if (closed) return activity;
          parts.length = 0;
        }
        start += bytesRead;
      }
      const length = Math.min(256, offset);
      cursor = { dev, ino, mtimeMs, tail: await sample(offset - length, length) };
    } finally {
      await file.close();
    }
    return activity;
  };
}

// Each acknowledged interrupt is a separate observation, even without a form.
export type Interruption = { target: QuestionTarget | undefined };

// A planner call is a hint. Only project the live, bound Hub question.
// Keep polling while waiting so answers made in Desktop also dismiss the card.
function watchQuestions(
  control: DesktopControl,
  target: Receipt & { cwd: string },
  signal: AbortSignal,
  notify: (question: PendingQuestion | undefined) => void,
  interrupted: () => Interruption | undefined,
) {
  let lastStop: Interruption | undefined;
  let shown: NativeQuestion | undefined;
  let submitting = false;
  let nextCheck = Infinity;
  const accepted = new Set<string>();
  const identity = ({ trajectoryId, stepIndex, fingerprint }: QuestionTarget) =>
    trajectoryId + ":" + stepIndex + ":" + fingerprint;
  const matches = (value: Receipt) =>
    value?.requestId === target.requestId && value.conversationId === target.conversationId;

  return {
    observe(name: string) {
      if (isQuestionTool(name)) nextCheck = 0;
    },
    async poll(activity: boolean) {
      // A waiting form can reach the Hub before the planner's tool call
      // appears in the transcript. Start checking at our own input marker.
      if (activity && nextCheck === Infinity) nextCheck = 0;
      const stop = interrupted();
      if (stop !== lastStop) {
        lastStop = stop;
        // A form observed while cancellation was in flight may belong to a
        // later invocation. Retire only the one the user actually stopped.
        if (stop?.target) accepted.add(identity(stop.target));
        shown = undefined;
        nextCheck = 0;
      }
      if (submitting || Date.now() < nextCheck) return false;
      nextCheck = Date.now() + (shown ? 2000 : 15000);
      const previous = shown;
      const reply = (await control("/question", target, signal).catch(() => undefined)) as
        (Receipt & { question?: NativeQuestion }) | undefined;
      if (
        stop !== interrupted() ||
        !reply ||
        !matches(reply) ||
        signal.aborted ||
        submitting ||
        previous !== shown
      )
        return false;
      const current = reply.question;
      if (!current) {
        // The native index can briefly lag the transcript. Keep a slow
        // fallback probe even if the same call won't be logged again.
        if (shown || accepted.size) nextCheck = Date.now() + 15_000;
        if (shown) {
          shown = undefined;
          notify(undefined);
          return true;
        }
        return false;
      }
      nextCheck = Date.now() + 2000;
      const { trajectoryId, stepIndex, fingerprint, questions } = current;
      const key = identity(current);
      if (accepted.has(key)) return false;
      if (
        shown?.stepIndex === stepIndex &&
        shown.trajectoryId === trajectoryId &&
        shown.fingerprint === fingerprint
      )
        return true;
      shown = current;
      notify({
        target: { trajectoryId, stepIndex, fingerprint },
        afterStop: !!stop,
        stepIndex,
        questions,
        async respond(response) {
          if (signal.aborted || submitting || shown !== current || stop !== interrupted())
            throw failure("invalidState");
          submitting = true;
          try {
            const ack = (await control(
              "/answer",
              {
                ...target,
                expected: { trajectoryId, stepIndex, fingerprint },
                response,
              },
              signal,
            )) as Receipt;
            if (!matches(ack)) throw failure("protocolError");
            accepted.add(key);
          } finally {
            // The Host consumes a card on submit. On failure, re-read before
            // offering a fresh card. Never retry the user's answer automatically.
            shown = undefined;
            submitting = false;
            nextCheck = 0;
          }
        },
      });
      return true;
    },
  };
}

// Only an observed native receipt is durable. An idle timeout releases the
// waiter but leaves recovery available to history and future submissions.
export async function monitorTurn(
  home: string,
  control: DesktopControl,
  active: Receipt & { cwd: string; text: string },
  signal: AbortSignal,
  interrupted: () => Interruption | undefined,
  onTool?: (name: string) => void,
  onQuestion?: (question: PendingQuestion | undefined) => void,
): Promise<DesktopTurn> {
  const root = dataRoot(home);
  const { requestId } = active;
  const receipt = { requestId, conversationId: active.conversationId };
  const questions =
    onQuestion &&
    watchQuestions(control, { ...receipt, cwd: active.cwd }, signal, onQuestion, interrupted);
  const progress = turnProgress(home, active.conversationId, requestId, (name) => {
    questions?.observe(name);
    onTool?.(name);
  });
  const idleTimeout = 30 * 60_000;
  let deadline = Date.now() + idleTimeout;
  let nextNativeCheck = 0;
  for (;;) {
    signal.throwIfAborted();
    // A missing Stop needs independent SQLite evidence. Keep the fast
    // receipt and Hook checks responsive without opening SQLite every poll.
    const checkNative = Date.now() >= nextNativeCheck;
    if (checkNative) nextNativeCheck = Date.now() + 2000;
    await recheckStop(home, receipt, checkNative);
    const turn = await result(root, receipt, active.text, false);
    if (turn) {
      if (onTool) await progress().catch(() => false);
      const visible = await visibleHistory(home, active.conversationId, turn).catch(() => []);
      return visible.find((item) => item.requestId === requestId) ?? turn;
    }
    const activity = !!(await progress().catch(() => false));
    const waiting = await questions?.poll(activity);
    if (activity || waiting) deadline = Date.now() + idleTimeout;
    if (Date.now() >= deadline)
      throw Object.assign(
        new Error(
          "No Desktop progress for 30 minutes. Reopen this thread after the App finishes. Do not resend the request.",
        ),
        { code: "unavailable", waitExpired: true },
      );
    await delay(300, undefined, { signal });
  }
}
