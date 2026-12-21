import type { HostUsageRequest } from "@codexhost/harness-adapter";
import { createHash, randomUUID } from "node:crypto";
import { readFile, stat, realpath, open } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join, relative, isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { finishBinding, recheckStop } from "./stop.js";
import { storedSession, recoverThread, submission, submissionTimeout } from "./submission.js";
import type { Menu } from "./desktop-hub.js";
import { result } from "./receipt.js";
import { toolNames } from "./tool-calls.js";
import { matchesInput, sdkReminder, taskNotification } from "./transcript-step.js";
import { snapshotHistory, visibleHistory } from "./native-import.js";
import { dataRoot, isId, transcriptPath } from "./paths.js";

export type DesktopTurn = {
  requestId: string;
  text: string;
  reply: string;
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

export function failure(code: string) {
  return Object.assign(new Error("Antigravity Desktop: " + code), { code });
}

export function pipeName(key: string) {
  if (!isId(key)) throw failure("unavailable");
  const name = createHash("sha256").update(key).digest("hex").slice(0, 32);
  return process.platform === "win32"
    ? "\\\\.\\pipe\\codexhost-desktop-" + name
    : join(tmpdir(), "ch-ag-" + name + ".sock");
}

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

// Only control requests cross the pipe. Replies are durable even after the
// native process exits, and reading a snapshot never sends a prompt to the App.
async function call(
  root: string,
  path: string,
  payload: object,
  signal?: AbortSignal,
): Promise<unknown> {
  // The App can restart its Sidecar between turns. Resolve the pipe once per request,
  // without replaying a submission whose delivery is uncertain.
  const key = await readFile(join(root, "endpoint"), "utf8").catch(() => {
    throw failure("unavailable");
  });
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath: pipeName(key),
        method: "POST",
        path,
        agent: false,
        signal,
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          body += chunk;
          if (body.length > (path === "/ping" ? 128 * 1024 : 2048))
            res.destroy(new Error("Oversized reply"));
        });
        res.on("error", () => reject(failure("unavailable")));
        res.on("end", () => {
          try {
            const response = JSON.parse(body);
            if (res.statusCode === 200) resolve(response);
            else reject(failure(response.code || "nativeFailure"));
          } catch {
            reject(failure("protocolError"));
          }
        });
      },
    );
    req.setTimeout(path === "/start" ? submissionTimeout : path === "/cancel" ? 8000 : 3000, () =>
      req.destroy(new Error("Sidecar timeout")),
    );
    req.on("error", () => reject(failure("unavailable")));
    req.end(JSON.stringify(payload));
  });
}

// Stop owns completion. Observe only tool names after this request's unique marker.
// Process every line in order. Even a large append can contain the next request.
function toolProgress(
  home: string,
  conversationId: string,
  id: string,
  notify: (name: string) => void,
) {
  const path = transcriptPath(home, conversationId);
  const freshTools = toolNames();
  let offset = 0;
  let matched = false;
  let closed = false;
  const marker = "[codexhost:" + id + "]";
  function observe(line: Buffer, next: number, terminated: boolean) {
    let step;
    try {
      step = JSON.parse(line.toString("utf8"));
    } catch {
      // Retry an incomplete last line when the writer appends the rest.
      if (terminated) offset = next;
      return;
    }
    offset = next;
    if (step?.type === "USER_INPUT" || step?.type === "SYSTEM_MESSAGE") {
      if (!matched) matched = matchesInput(step, marker);
      else if (!sdkReminder(step) && !taskNotification(step, conversationId)) closed = true;
    } else if (
      matched &&
      step?.type === "PLANNER_RESPONSE" &&
      step.source === "MODEL" &&
      Array.isArray(step.tool_calls)
    ) {
      for (const name of freshTools(step.step_index, step.tool_calls)) notify(name);
    }
  }
  return async () => {
    if (closed) return;
    const { size } = await stat(path);
    if (size <= offset || relative(path, await realpath(path))) return;
    const file = await open(path, "r");
    try {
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
          observe(parts.length === 1 ? parts[0]! : Buffer.concat(parts), start + from, end >= 0);
          if (closed) return;
          parts.length = 0;
        }
        start += bytesRead;
      }
    } finally {
      await file.close();
    }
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
      if (ping?.version !== 6 || !ping.menu?.rows?.length) throw failure("protocolError");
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
        const progress = onTool
          ? toolProgress(home, active.conversationId, requestId, onTool)
          : undefined;
        const end = Date.now() + 30 * 60_000;
        while (Date.now() < end) {
          signal.throwIfAborted();
          await recheckStop(home, { requestId, conversationId: active.conversationId });
          const turn = await result(
            root,
            { requestId, conversationId: active.conversationId },
            active.text,
          );
          if (turn) {
            const visible = await visibleHistory(home, active.conversationId).catch(() => []);
            const native = visible.find((item) => item.requestId === requestId);
            return native ? { ...native, ...turn } : turn;
          }
          if (progress) await progress().catch(() => {});
          await delay(300, undefined, { signal });
        }
        throw failure("unavailable");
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
      const visible = await snapshotHistory(home, conversationId, mode).catch(
        (err: NodeJS.ErrnoException) => {
          if (err.code === "ENOENT") return [];
          throw err;
        },
      );
      const receipts = new Map(history.map((turn) => [turn.requestId, turn]));
      const keys = new Set(visible.map((turn) => turn.requestId));
      if (history.some((turn) => !keys.has(turn.requestId))) return history;
      return visible.map((turn) => ({ ...turn, ...receipts.get(turn.requestId) }));
    },
  };
}
