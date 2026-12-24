import { createReadStream } from "node:fs";
import { realpath } from "node:fs/promises";
import { relative } from "node:path";
import { createInterface } from "node:readline";
import { readStableFiles } from "@codexhost/harness-adapter/session-import";
import { continuationNotice } from "./cancel.js";
import { relocatedInput, withConversation } from "./native-acceptance.js";
import { knownChild, missingConversation } from "./native-activity.js";
import { confirmedTask } from "./native-messages.js";
import { inputPrompt, peerHeader, promptBody, turnInput } from "./transcript-step.js";
import { TranscriptTurn } from "./transcript-turn.js";

type Step = Record<string, unknown>;
export type TurnBinding = {
  conversationId: string;
  requestId: string;
  marker: string;
  executorBoundary?: number;
  afterStep: number;
  afterLines?: number;
};

const restart =
  "[Notice] All your subagents and background tasks have been stopped due to server restart.";

export function restartPrompt(step: Step, marker: string) {
  if (
    step.type !== "USER_INPUT" ||
    step.source !== "USER_EXPLICIT" ||
    step.status !== "DONE" ||
    step.error ||
    typeof step.content !== "string"
  )
    return;
  return inputPrompt(step, marker)?.text.trim() || undefined;
}

export function restartError(step: Step) {
  if (
    typeof step.error !== "string" ||
    !step.error.trim() ||
    (step.content !== undefined && step.content !== "") ||
    (step.tool_calls !== undefined && (!Array.isArray(step.tool_calls) || step.tool_calls.length))
  )
    return;
  if (step.type === "PLANNER_RESPONSE" && step.source === "MODEL" && step.status === "ERROR")
    return "planner";
  if (step.type === "ERROR_MESSAGE" && step.source === "SYSTEM" && step.status === "DONE")
    return "notice";
}

function manualText(step: Step) {
  if (
    step.type !== "USER_INPUT" ||
    step.source !== "USER_EXPLICIT" ||
    step.status !== "DONE" ||
    step.error ||
    typeof step.content !== "string" ||
    step.content.includes("[codexhost:")
  )
    return;
  return promptBody(step.content, false).trim() || undefined;
}

// The caller holds a stable-file read through any native checks. A Hook
// can identify sparse legacy turns. Recovery must also prove each index,
// the exact user prompt and either the final tail or the next App input.
export async function scanTurn(home: string, path: string, pending: TurnBinding, recover = false) {
  const { conversationId: id, marker, afterLines, afterStep } = pending;
  const stream = createReadStream(path, { encoding: "utf8" });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  let position = 0;
  let turn: TranscriptTurn | undefined;
  let text: string | undefined;
  let systemInput = false;
  let errors = 0;
  let replay = false;
  let message: string | undefined;
  const ignoredPeers = new Set<string>();
  let boundary: {
    nextInput?: number;
    nextText?: string;
    repeatedMarker?: boolean;
    peer?: string | undefined;
  } = {};
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      const step: Step = JSON.parse(line);
      const index = step?.step_index;
      if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0) return;
      position++;
      if (afterLines === undefined) {
        if (index <= afterStep) continue;
      } else if (
        !turn &&
        position <= afterLines &&
        (!line.includes(marker) || !(await relocatedInput(home, id, marker, step, pending)))
      )
        continue;
      const op = turnInput(step, id, marker);
      if (!turn) {
        if (op !== "request") {
          if (
            recover &&
            (afterLines ||
              index !== position - 1 ||
              step.type !== "CHECKPOINT" ||
              step.source !== "SYSTEM" ||
              step.status !== "DONE")
          )
            return;
          continue;
        }
        systemInput = step.type === "SYSTEM_MESSAGE";
        if (step.status === "DONE" && !step.error && typeof step.content === "string")
          text = inputPrompt(step, marker)?.text.trim() || undefined;
        if (recover && (!text || index !== (afterStep < 0 ? position - 1 : afterStep + 1))) return;
        turn = new TranscriptTurn(id, index);
        continue;
      }
      if (recover) {
        if (message) return;
        if (replay) {
          const header = peerHeader(step);
          if (index !== turn.inputStep + 1 || !header?.includes(" sender=system ")) return;
          message = promptBody(String(step.content), true).trim();
          if (!message.startsWith(header + restart)) return;
          continue;
        }
        if (
          !systemInput &&
          errors &&
          index === turn.inputStep &&
          restartPrompt(step, marker) === text
        ) {
          replay = true;
          continue;
        }
        if (
          index === turn.inputStep + errors + 1 &&
          restartError(step) === (errors ? "notice" : "planner")
        )
          errors++;
        else if (errors) return;
      }
      if (!op) turn.observe(step);
      else if (op === "reminder") turn.reminder(index);
      else if (typeof op === "object") {
        // Legacy progress can share its command's number. It can locate
        // the active request but pendingWork will not treat it as a finish.
        if (
          ((recover || op.finished) && op.task >= index) ||
          (op.task <= turn.inputStep && !op.cancelled)
        )
          return;
        if (
          op.cancelled &&
          !(await withConversation(home, id, (db) => confirmedTask(db, id, index, op)))
        )
          return;
        turn.wake(index, op);
      } else {
        const peer = peerHeader(step);
        const notice = peer && (await continuationNotice(home, id, turn.inputStep, index, peer));
        if (notice) {
          turn.wake(index, notice);
          continue;
        }
        // A transcript can contain a completion from a browser subagent after
        // the parent has already produced its final reply. The child is listed
        // in the Desktop summary, while its message has no parent executor
        // event. Ignore that known child notice. Unknown peers remain a
        // boundary so the existing safety checks keep their fail-closed rule.
        const sender = peer?.match(/ sender=(\S+) /u)?.[1];
        if (peer && sender && (await knownChild(home, id, sender))) {
          ignoredPeers.add(sender);
          continue;
        }
        if (!peer && (step.type !== "USER_INPUT" || step.source !== "USER_EXPLICIT")) return;
        const nextText = manualText(step);
        if (recover && (!nextText || index !== turn.last + 1)) return;
        boundary = {
          nextInput: index,
          ...(nextText ? { nextText } : {}),
          peer,
          repeatedMarker: typeof step.content === "string" && step.content.includes(marker),
        };
        break;
      }
    }
    if (!turn || (replay && !message)) return;
    if (message) turn = new TranscriptTurn(id, turn.inputStep);
    const snapshot = await turn.snapshot(home);
    return { turn, text, message, systemInput, ignoredPeers, ...snapshot, ...boundary };
  } finally {
    lines.close();
    stream.destroy();
  }
}

export async function readTurn(
  path: string,
  pending: TurnBinding,
  home: string,
  purpose: "settle" | "control" = "settle",
) {
  if (relative(path, await realpath(path))) return;
  return readStableFiles([path], async ([info]) => {
    if (!info?.isFile()) return;
    const slice = await scanTurn(home, path, pending);
    if (
      !slice ||
      (slice.conflicted &&
        (purpose !== "control" || (await missingConversation(home, pending.conversationId))))
    )
      return;
    const { turn, ...snapshot } = slice;
    return { ...snapshot, notices: turn.notices };
  });
}
