import type { HostUsageRequest } from "@codexhost/harness-adapter";
import { createHash, randomUUID } from "node:crypto";
import { stat, realpath, open } from "node:fs/promises";
import { relative, isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { call, failure, pipeVersion } from "./pipe.js";
import { continuationNotice } from "./cancel.js";
import { finishBinding, recheckStop } from "./stop.js";
import { storedSession, recoverThread, submission } from "./submission.js";
import type { Menu } from "./desktop-hub.js";
import { result } from "./receipt.js";
import { toolNames } from "./tool-calls.js";
import { peerHeader, turnInput } from "./transcript-step.js";
import { snapshotHistory, visibleHistory } from "./native-import.js";
import { dataRoot, isId, transcriptPath } from "./paths.js";

export type DesktopTurn = {
  requestId: string;
  text: string;
  reply: string;
  previousReplies?: string[];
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

export interface Bridge {
  ping(): Promise<Menu>;
  recoverThread?(): Promise<Receipt | undefined>;
  start(input: Start, signal: AbortSignal, turnId?: string): Promise<Receipt>;
  cancel(requestId: string, signal: AbortSignal): Promise<void>;
  wait(
    requestId: string,
    signal: AbortSignal,
    onTool?: (name: string) => void,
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

export async function connect(
  home: string,
  cwd?: string,
  importedId?: string,
  threadId?: string,
): Promise<Bridge> {
  const root = dataRoot(home);
  const live = new Map<string, { conversationId: string; text: string; cwd: string }>();
  return {
    async recoverThread() {
      if (!threadId || !cwd || importedId) return;
      const found = await recoverThread(home, cwd, threadId);
      if (found) await finishBinding(home, found.requestId, found.conversationId);
      return found;
    },
    async ping() {
      const response = await call(root, "/ping", { cwd, importedId });
      const ping = response as { version?: number; menu?: Menu };
      if (Number.isSafeInteger(ping?.version) && ping.version !== pipeVersion) {
        throw Object.assign(
          new Error(
            "CodexHost Desktop Sidecar is running protocol v" +
              ping.version +
              ", expected v" +
              pipeVersion +
              ". Update the plugin and restart the CodexHost Desktop Sidecar in Antigravity Desktop.",
          ),
          { code: "configurationRequired" },
        );
      }
      if (ping?.version !== pipeVersion || !ping.menu?.rows?.length) throw failure("protocolError");
      return ping.menu;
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
          receipt = (await call(root, "/start", payload, signal)) as Receipt;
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
    async wait(requestId, signal, onTool) {
      const active = live.get(requestId);
      if (!active) throw failure("invalidState");
      try {
        const receipt = { requestId, conversationId: active.conversationId };
        const progress = turnProgress(home, active.conversationId, requestId, onTool);
        const idleTimeout = 30 * 60_000;
        let deadline = Date.now() + idleTimeout;
        for (;;) {
          signal.throwIfAborted();
          await recheckStop(home, receipt);
          const turn = await result(root, receipt, active.text);
          if (turn) {
            if (onTool) await progress().catch(() => false);
            const visible = await visibleHistory(home, active.conversationId).catch(() => []);
            const native = visible.find((item) => item.requestId === requestId);
            return native ? { ...native, ...turn } : turn;
          }
          if (await progress().catch(() => false)) deadline = Date.now() + idleTimeout;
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
