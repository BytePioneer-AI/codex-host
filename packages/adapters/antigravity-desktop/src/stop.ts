import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { link, readFile, readdir, realpath, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

import { dataRoot, isId, transcriptPath } from "./paths.js";

type Pending = {
  requestId: string;
  conversationId: string;
  marker: string;
  afterStep: number;
  afterLines?: number;
};

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function binding(path: string, id: string): Promise<Pending | undefined> {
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
  return {
    requestId: id,
    conversationId: value.conversationId ?? "",
    marker: value.marker,
    afterStep: value.afterStep,
    ...(typeof value.afterLines === "number" &&
    Number.isSafeInteger(value.afterLines) &&
    value.afterLines >= 0
      ? { afterLines: value.afterLines }
      : {}),
  };
}

async function findPending(dir: string, conversationId: string) {
  // A fast first reply can arrive before agentapi returns the new conversation ID.
  // Never open a transcript until the Sidecar itself has confirmed that binding.
  const files = await readdir(dir).catch(() => []);
  for (let attempt = 0; attempt < 10; attempt++) {
    let creating = false;
    for (const name of files) {
      const id = name.slice(0, -5);
      if (!name.endsWith(".json") || !isId(id)) continue;
      const pending = await binding(join(dir, name), id);
      if (pending?.conversationId === conversationId) return pending;
      if (pending?.conversationId === "") creating = true;
    }
    if (!creating) return;
    await delay(75);
  }
}

async function readTurn(path: string, pending: Pending) {
  if (relative(path, await realpath(path))) return;
  const input = createReadStream(path, { encoding: "utf8" });
  const lines = createInterface({ input, crlfDelay: Infinity });
  let position = 0;
  let matched = false;
  let reply = "";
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
      } else if (matched) {
        // A planner message followed by a tool step is progress, not the final reply.
        reply =
          step.type === "PLANNER_RESPONSE" &&
          step.source === "MODEL" &&
          step.status === "DONE" &&
          typeof step.content === "string"
            ? step.content
            : "";
      }
    }
  } finally {
    lines.close();
    input.destroy();
  }
  if (matched) return { reply };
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
  } finally {
    await unlink(temp);
  }
}

export async function handleStop(home: string, event: unknown): Promise<void> {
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
  const root = dataRoot(home);
  const pending = await findPending(join(root, "pending"), conversationId);
  if (!pending) return;
  if (
    typeof event.lastUserInput === "string" &&
    event.lastUserInput.includes("[codexhost:") &&
    !event.lastUserInput.includes(pending.marker)
  )
    return;

  // The native transcript writer can flush just after the Stop event.
  let matched = false;
  for (const pause of [0, 50, 150, 300]) {
    if (pause) await delay(pause);
    const turn = await readTurn(path, pending).catch(() => undefined);
    matched = !!turn;
    if (!turn) continue;
    if (cancelled) return publish(root, pending, { status: "cancelled", reply: "" });
    if (!normal) {
      return publish(root, pending, {
        status: "failed",
        reply: "",
        error: "Antigravity stopped before completing the request.",
      });
    }
    if (turn.reply.trim())
      return publish(root, pending, { status: "succeeded", reply: turn.reply });
  }
  if (matched) {
    await publish(root, pending, {
      status: "failed",
      reply: "",
      error: "Antigravity stopped without a final text reply.",
    });
  }
}

if (import.meta.main) {
  try {
    let raw = "";
    for await (const chunk of process.stdin.setEncoding("utf8")) raw += chunk;
    await handleStop(homedir(), JSON.parse(raw));
  } catch {
    // This hook is global. Never block Antigravity or log unrelated input on failure.
  }
  process.stdout.write("{}\n");
}
