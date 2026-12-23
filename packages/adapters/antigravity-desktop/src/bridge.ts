import type {
  HostQuestion,
  HostQuestionResponse,
  HostUsageRequest,
} from "@codexhost/harness-adapter";
import { createHash, randomUUID } from "node:crypto";
import { stat, realpath, open } from "node:fs/promises";
import { relative, isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { call, callAt, endpoint, failure, pipeBuild, pipeVersion } from "./pipe.js";
import { continuationNotice } from "./cancel.js";
import { finishBinding, recheckStop } from "./stop.js";
import { storedSession, recoverThread, submission } from "./submission.js";
import type { Menu } from "./desktop-hub.js";
import { result } from "./receipt.js";
import { toolNames } from "./tool-calls.js";
import { isQuestionTool, type NativeQuestion } from "./native-questions.js";
import { peerHeader, turnInput } from "./transcript-step.js";
import { snapshotHistory, visibleHistory } from "./native-import.js";
import { dataRoot, isId, transcriptPath } from "./paths.js";

export type DesktopTurn = {
  requestId: string;
  text: string;
  reply: string;
  previousReplies?: string[];
  restartInputStep?: number;
  status: "succeeded" | "failed" | "cancelled";
  error?: string;
  requests?: HostUsageRequest[];
  tools?: string[];
  incompleteUsage?: boolean;
};

export type Start = {
  conversationId?: string;
  cwd: string;
  text: string;
  model?: string;
  planner?: string;
  imported?: boolean;
};
export type Receipt = { conversationId: string; requestId: string };
export type Conversation = { cwd: string; turns: Pick<DesktopTurn, "requestId" | "text">[] };
export type PendingQuestion = {
  stepIndex: number;
  questions: HostQuestion[];
  respond: (response: HostQuestionResponse) => Promise<void>;
};

export interface Bridge {
  ping(): Promise<Menu>;
  recoverThread?(): Promise<Receipt | undefined>;
  start(input: Start, signal: AbortSignal, turnId?: string): Promise<Receipt>;
  cancel(requestId: string, signal: AbortSignal): Promise<void>;
  wait(
    requestId: string,
    signal: AbortSignal,
    onTool?: (name: string) => void,
    onQuestion?: (question: PendingQuestion | undefined) => void,
  ): Promise<DesktopTurn>;
  history(conversationId: string, cwd: string, mode?: "align"): Promise<DesktopTurn[]>;
}

export { failure, pipeName } from "./pipe.js";
export function sameDirectory(a: string, b: string) {
  return (
    typeof a === "string" &&
    typeof b === "string" &&
    isAbsolute(a) &&
    isAbsolute(b) &&
    relative(a, b) === ""
  );
}

export async function conversation(
  home: string,
  id: string,
  cwd: string,
  imported = false,
): Promise<Conversation> {
  const data = await storedSession(home, id);
  if (!data && imported) return { cwd, turns: [] };
  if (
    !data ||
    !sameDirectory(data.cwd, cwd) ||
    !Array.isArray(data.turns) ||
    !data.turns.length ||
    data.turns.some((t) => !isId(t.requestId) || typeof t.text !== "string")
  ) {
    throw failure("sessionNotFound");
  }
  return { cwd: data.cwd, turns: data.turns };
}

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

// A planner call is a hint. Only project the live, bound Hub question.
// Keep polling while waiting so answers made in Desktop also dismiss the card.
function watchQuestions(
  root: string,
  target: Receipt & { cwd: string },
  signal: AbortSignal,
  notify: (question: PendingQuestion | undefined) => void,
) {
  let shown: NativeQuestion | undefined;
  let submitting = false;
  let nextCheck = Infinity;
  const accepted = new Set<string>();
  const matches = (value: Receipt) =>
    value?.requestId === target.requestId && value.conversationId === target.conversationId;

  return {
    observe(name: string) {
      if (isQuestionTool(name)) nextCheck = 0;
    },
    async poll() {
      if (submitting || Date.now() < nextCheck) return false;
      nextCheck = Date.now() + 2000;
      const previous = shown;
      const reply = (await call(root, "/question", target, signal).catch(() => undefined)) as
        (Receipt & { question?: NativeQuestion }) | undefined;
      if (!reply || !matches(reply) || signal.aborted || submitting || previous !== shown)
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
      const { trajectoryId, stepIndex, fingerprint, questions } = current;
      const key = trajectoryId + ":" + stepIndex + ":" + fingerprint;
      if (accepted.has(key)) return false;
      if (
        shown?.stepIndex === stepIndex &&
        shown.trajectoryId === trajectoryId &&
        shown.fingerprint === fingerprint
      )
        return true;
      shown = current;
      notify({
        stepIndex,
        questions,
        async respond(response) {
          if (signal.aborted || submitting || shown !== current) throw failure("invalidState");
          submitting = true;
          try {
            const ack = (await call(
              root,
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

export async function connect(
  home: string,
  cwd?: string,
  importedId?: string,
  threadId?: string,
): Promise<Bridge> {
  const root = dataRoot(home);
  const live = new Map<string, { conversationId: string; text: string; cwd: string }>();
  let verified: string | undefined;
  async function verify(key: string, signal?: AbortSignal) {
    const ping = (await callAt(key, "/ping", { cwd, importedId }, signal)) as {
      version?: number;
      build?: string;
      menu?: Menu;
    };
    if (!Number.isSafeInteger(ping?.version)) throw failure("protocolError");
    if (ping.version !== pipeVersion || ping.build !== pipeBuild) {
      const build =
        typeof ping.build === "string" && /^\d+\.\d+\.\d+$/u.test(ping.build)
          ? ping.build
          : "unknown";
      throw Object.assign(
        new Error(
          `CodexHost Desktop Sidecar is running protocol v${ping.version}, build ${build}. ` +
            `The Host expects v${pipeVersion}, build ${pipeBuild}. ` +
            "Install matching files, restart CodexHost Desktop in Antigravity Desktop's Sidecars settings, then restart CodexHost.",
        ),
        { code: "configurationRequired" },
      );
    }
    if (!ping.menu?.rows?.length) throw failure("protocolError");
    verified = key;
    return ping.menu;
  }
  return {
    async recoverThread() {
      if (!threadId || !cwd || importedId) return;
      const found = await recoverThread(home, cwd, threadId);
      if (found) await finishBinding(home, found.requestId, found.conversationId);
      return found;
    },
    async ping() {
      return verify(await endpoint(root));
    },
    async start(input, signal, turnId: string = randomUUID()) {
      const entry = submission(home, input, turnId, threadId);
      const recover = async () => {
        const found = await entry.recover(signal);
        if (found && !input.conversationId)
          await finishBinding(home, found.requestId, found.conversationId);
        return found;
      };
      let receipt = await recover();
      if (!receipt) {
        const payload = {
          ...input,
          turnId,
          threadId,
          ...(importedId && importedId === input.conversationId ? { imported: true } : {}),
        };
        try {
          // A Sidecar restart rotates the endpoint. Verify and submit on
          // the same launch, never replay a request across a pipe change.
          const key = await endpoint(root);
          if (key !== verified) await verify(key, signal);
          receipt = (await callAt(key, "/start", payload, signal)) as Receipt;
        } catch (cause) {
          if (signal.aborted) throw cause;
          receipt = await recover();
          if (!receipt) throw cause;
        }
      }
      if (
        !isId(receipt?.conversationId) ||
        !isId(receipt.requestId) ||
        (input.conversationId !== undefined && input.conversationId !== receipt.conversationId)
      ) {
        throw failure("protocolError");
      }
      live.set(receipt.requestId, {
        conversationId: receipt.conversationId,
        text: input.text,
        cwd: input.cwd,
      });
      return receipt;
    },
    async cancel(requestId, signal) {
      const active = live.get(requestId);
      if (!active) throw failure("invalidState");
      const { conversationId, cwd } = active;
      const ack = (await call(
        root,
        "/cancel",
        { conversationId, requestId, cwd },
        signal,
      )) as Partial<Receipt>;
      if (ack?.requestId !== requestId || ack.conversationId !== conversationId)
        throw failure("protocolError");
    },
    async wait(requestId, signal, onTool, onQuestion) {
      const active = live.get(requestId);
      if (!active) throw failure("invalidState");
      try {
        const receipt = { requestId, conversationId: active.conversationId };
        const questions =
          onQuestion && watchQuestions(root, { ...receipt, cwd: active.cwd }, signal, onQuestion);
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
          const turn = await result(root, receipt, active.text);
          if (turn) {
            if (onTool) await progress().catch(() => false);
            const visible = await visibleHistory(home, active.conversationId).catch(() => []);
            const native = visible.find((item) => item.requestId === requestId);
            return native ? { ...native, ...turn } : turn;
          }
          if (await progress().catch(() => false)) deadline = Date.now() + idleTimeout;
          if (await questions?.poll()) deadline = Date.now() + idleTimeout;
          if (Date.now() >= deadline)
            throw Object.assign(
              new Error(
                "No Desktop progress for 30 minutes. Reopen this thread after the App finishes. Do not resend the request.",
              ),
              { code: "unavailable", waitExpired: true },
            );
          await delay(300, undefined, { signal });
        }
      } finally {
        live.delete(requestId);
      }
    },
    async history(conversationId, workspace, mode) {
      if (importedId === conversationId) return snapshotHistory(home, conversationId, mode);
      const data = await conversation(home, conversationId, workspace);
      const history: DesktopTurn[] = [];
      for (const turn of data.turns) {
        await recheckStop(home, { conversationId, requestId: turn.requestId });
        const done = await result(root, { conversationId, requestId: turn.requestId }, turn.text);
        if (!done) throw failure("sessionBusy");
        history.push(done);
      }
      // A Sidecar-only profile can read receipts without access to the App log.
      return snapshotHistory(home, conversationId, mode, history).catch(
        (err: NodeJS.ErrnoException) => {
          if (err.code === "ENOENT") return history;
          throw err;
        },
      );
    },
  };
}
