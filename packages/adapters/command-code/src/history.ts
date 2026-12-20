import { realpathSync } from "node:fs";
import { open, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { acpFileChanges } from "@codexhost/adapter-acp";
import {
  harnessModelRefSchema,
  hostItemIdSchema,
  jsonValueSchema,
  nativeTurnRefSchema,
  type HarnessModelRef,
  type HostItemId,
} from "@codexhost/shared-contracts";
import type {
  HostItem,
  HostItemSnapshot,
  HostTextInput,
  HostThreadSnapshot,
  HostTurnSnapshot,
} from "@codexhost/harness-adapter";
import { COMMAND_CODE_HARNESS_ID, commandCodeHome } from "./command.js";
import { CommandCodeError } from "./errors.js";
import { isSessionId, record } from "./native.js";

const OUTPUT_LIMIT = 100_000;

const SHELL_TOOLS = new Set([
  "shell_command",
  "powershell",
  "monitor_command",
  "run_command",
  "bash",
  "shell",
]);

const TOOL_LABELS: Readonly<Record<string, { label: string; key?: string }>> = {
  shell_command: { label: "Shell", key: "command" },
  powershell: { label: "Shell", key: "command" },
  monitor_command: { label: "Monitor", key: "command" },
  run_command: { label: "Command", key: "command" },
  read_file: { label: "Read", key: "file_path" },
  read_multiple_files: { label: "Read", key: "include" },
  read_directory: { label: "List", key: "path" },
  edit_file: { label: "Edit", key: "file_path" },
  write_file: { label: "Write", key: "file_path" },
  grep: { label: "Search", key: "pattern" },
  glob: { label: "Glob", key: "pattern" },
  todo_write: { label: "Updating todos" },
  kill_shell: { label: "Kill", key: "taskId" },
  web_search: { label: "Search", key: "query" },
  web_fetch: { label: "Fetch", key: "url" },
  get_diagnostics: { label: "Diagnostics" },
  task: { label: "Agent", key: "description" },
  ask_user_question: { label: "Ask user" },
};

function timestampMs(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function sameWorkspacePath(left: string, right: string): boolean {
  const normalize = (value: string) => {
    const resolved = path.resolve(value);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  if (normalize(left) === normalize(right)) return true;
  try {
    return normalize(realpathSync(left)) === normalize(realpathSync(right));
  } catch {
    return false;
  }
}

function textBlocks(content: unknown): string[] {
  if (typeof content === "string") return content ? [content] : [];
  if (!Array.isArray(content)) return [];
  return content.flatMap((block) => {
    const entry = record(block);
    return entry?.type === "text" && typeof entry.text === "string" && entry.text.length > 0
      ? [entry.text]
      : [];
  });
}

function textInputs(content: unknown): HostTextInput[] {
  return textBlocks(content).map((text) => ({ type: "text" as const, text }));
}

function hasToolResult(content: unknown): boolean {
  return Array.isArray(content) && content.some((block) => record(block)?.type === "tool_result");
}

function toolResultText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const parts = content.flatMap((block) => {
    const entry = record(block);
    return entry?.type === "text" && typeof entry.text === "string" ? [entry.text] : [];
  });
  return parts.length ? parts.join("\n") : undefined;
}

function toolTitle(name: string, input: Record<string, unknown>): string {
  const mapped = TOOL_LABELS[name];
  if (!mapped) return name;
  if (!mapped.key) return mapped.label;
  const value = input[mapped.key];
  if (typeof value !== "string" || !value) return mapped.label;
  const shortened = value.length <= 80 ? value : `${value.slice(0, 80)}...`;
  return `${mapped.label}: ${shortened}`;
}

function snapshotToolItem(
  name: string,
  input: Record<string, unknown>,
  itemId: HostItemId,
): HostItem {
  if (SHELL_TOOLS.has(name)) {
    const command = typeof input.command === "string" && input.command ? input.command : name;
    const cwd = typeof input.cwd === "string" && input.cwd ? input.cwd : undefined;
    return {
      type: "commandExecution",
      itemId,
      command,
      ...(cwd ? { cwd } : {}),
    };
  }
  if (name === "write_file" || name === "edit_file") {
    const filePath =
      typeof input.file_path === "string"
        ? input.file_path
        : typeof input.path === "string"
          ? input.path
          : undefined;
    if (filePath) {
      let oldText: string | null | undefined;
      let newText: string | undefined;
      if (name === "write_file" && typeof input.content === "string") {
        oldText = null;
        newText = input.content;
      } else if (
        name === "edit_file" &&
        typeof input.old_string === "string" &&
        typeof input.new_string === "string"
      ) {
        oldText = input.old_string;
        newText = input.new_string;
      }
      if (newText !== undefined) {
        const diff =
          oldText === undefined
            ? { type: "diff" as const, path: filePath, newText }
            : { type: "diff" as const, path: filePath, oldText, newText };
        const changes = acpFileChanges([diff]);
        if (changes.length) return { type: "fileChange", itemId, changes };
      }
    }
  }
  const parsed = jsonValueSchema.safeParse(input);
  return {
    type: "toolExecution",
    itemId,
    toolName: toolTitle(name, input),
    arguments: parsed.success ? parsed.data : {},
  };
}

function withToolResult(
  snapshot: HostItemSnapshot,
  text: string | undefined,
  isError = false,
): HostItemSnapshot {
  const item = snapshot.item;
  const outcome = isError
    ? {
        status: "failed" as const,
        error: {
          code: "nativeFailure" as const,
          message: text?.trim() ? text.trim().slice(0, 512) : "Command Code tool failed",
          retryable: false,
        },
      }
    : ({ status: "succeeded" } as const);
  const output =
    text === undefined
      ? undefined
      : {
          content: [{ type: "text" as const, text: text.slice(0, OUTPUT_LIMIT) }],
          truncated: text.length > OUTPUT_LIMIT,
        };
  if (item.type === "commandExecution") {
    return {
      item: {
        ...item,
        ...(text === undefined
          ? {}
          : {
              output: text.slice(0, OUTPUT_LIMIT),
              outputTruncated: text.length > OUTPUT_LIMIT,
            }),
      },
      outcome,
    };
  }
  if (item.type === "toolExecution" || item.type === "mcpToolCall" || item.type === "webSearch") {
    return {
      item: { ...item, ...(output ? { output } : {}) },
      outcome,
    };
  }
  return { item, outcome };
}

function messageMeta(value: unknown): Record<string, unknown> {
  return record(value) ?? {};
}

function userTurnKey(
  entry: Record<string, unknown>,
  meta: Record<string, unknown>,
  turnIndex: number,
): string {
  if (typeof meta.messageId === "string" && meta.messageId.trim()) {
    return `u:${meta.messageId.trim()}`;
  }
  if (typeof entry.id === "string" && entry.id.trim()) return `e:${entry.id.trim()}`;
  return `p:${turnIndex}`;
}

function isFreshUserMessage(
  role: unknown,
  content: unknown,
  meta: Record<string, unknown>,
): boolean {
  return (
    role === "user" &&
    meta.isMeta !== true &&
    meta.isSummary !== true &&
    meta.source === "user" &&
    !hasToolResult(content)
  );
}

function contentBlocks(content: unknown): Record<string, unknown>[] {
  if (!Array.isArray(content)) return [];
  return content.flatMap((block) => {
    const entry = record(block);
    return entry ? [entry] : [];
  });
}

interface WorkingTool {
  index: number;
  resolved: boolean;
}

interface WorkingTurn {
  key: string;
  input: HostTextInput[];
  items: HostItemSnapshot[];
  tools: Map<string, WorkingTool>;
  startedAtMs?: number;
  completedAtMs?: number;
  model?: HarnessModelRef;
}

function finishWorkingTurn(turn: WorkingTurn, sessionId: string, turns: HostTurnSnapshot[]): void {
  for (const tool of turn.tools.values()) {
    if (tool.resolved) continue;
    const snapshot = turn.items[tool.index];
    if (!snapshot) continue;
    turn.items[tool.index] = { item: snapshot.item, outcome: { status: "cancelled" } };
  }
  const startedAtMs = turn.startedAtMs;
  const completedAtMs =
    turn.completedAtMs === undefined
      ? undefined
      : Math.max(turn.completedAtMs, startedAtMs ?? turn.completedAtMs);
  turns.push({
    nativeTurnRef: nativeTurnRefSchema.parse({
      harnessId: COMMAND_CODE_HARNESS_ID,
      nativeSessionId: sessionId,
      nativeTurnKey: turn.key,
      formatVersion: 1,
    }),
    input: turn.input,
    items: turn.items,
    outcome: {
      status: "unknown",
      reason: "Command Code transcript does not record each Turn's terminal outcome",
    },
    ...(turn.model ? { model: turn.model } : {}),
    ...(startedAtMs !== undefined ? { startedAtMs } : {}),
    ...(completedAtMs !== undefined ? { completedAtMs } : {}),
  });
}

export function parseCommandCodeTranscript(sessionId: string, content: string): HostThreadSnapshot {
  const lines = content.split(/\r?\n/u).filter((line) => line.trim());
  let header: Record<string, unknown> | undefined;
  try {
    header = record(JSON.parse(lines[0] ?? ""));
  } catch {
    header = undefined;
  }
  if (!header || header.type !== "session" || header.id !== sessionId) {
    throw new CommandCodeError("protocolError", "Command Code transcript is not valid");
  }
  if (header.version !== 3) {
    throw new CommandCodeError("protocolError", "Unsupported Command Code transcript version");
  }
  const turns: HostTurnSnapshot[] = [];
  const usedKeys = new Set<string>();
  let current: WorkingTurn | undefined;
  let turnIndex = 0;
  const finish = () => {
    if (!current) return;
    finishWorkingTurn(current, sessionId, turns);
    current = undefined;
  };
  const noteTime = (entry: Record<string, unknown>) => {
    if (!current) return;
    const timestamp = timestampMs(entry.timestamp);
    if (timestamp === undefined) return;
    current.startedAtMs ??= timestamp;
    current.completedAtMs = Math.max(current.completedAtMs ?? timestamp, timestamp);
  };
  for (let lineIndex = 1; lineIndex < lines.length; lineIndex += 1) {
    let entry: Record<string, unknown> | undefined;
    try {
      entry = record(JSON.parse(lines[lineIndex] ?? ""));
    } catch {
      continue;
    }
    if (!entry) continue;
    const type = entry.type;
    if (type === "message") {
      const message = record(entry.message);
      if (!message) continue;
      const meta = messageMeta(message.meta);
      if (meta.isMeta === true || meta.isSummary === true) continue;
      const role = message.role;
      const messageContent = message.content;
      const entryId =
        typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : `l${lineIndex}`;
      if (isFreshUserMessage(role, messageContent, meta)) {
        finish();
        let key = userTurnKey(entry, meta, turnIndex);
        if (usedKeys.has(key)) key = `${key}:${turnIndex}`;
        usedKeys.add(key);
        current = {
          key,
          input: textInputs(messageContent),
          items: [],
          tools: new Map(),
        };
        noteTime(entry);
        if (
          typeof entry.model === "string" &&
          harnessModelRefSchema.safeParse({ id: entry.model }).success
        ) {
          current.model = harnessModelRefSchema.parse({ id: entry.model });
        }
        turnIndex += 1;
        continue;
      }
      if (!current) continue;
      if (role === "user") {
        noteTime(entry);
        if (meta.source === "steering") {
          const inputs = textInputs(messageContent);
          if (inputs.length) {
            current.items.push({
              item: {
                type: "userMessage",
                itemId: hostItemIdSchema.parse(`cc:${entryId}:user`),
                input: inputs,
              },
              outcome: { status: "succeeded" },
            });
          }
        }
        if (hasToolResult(messageContent)) {
          for (const block of contentBlocks(messageContent)) {
            if (block.type !== "tool_result") continue;
            const toolUseId = typeof block.tool_use_id === "string" ? block.tool_use_id : undefined;
            if (!toolUseId) continue;
            const tool = current.tools.get(toolUseId);
            if (!tool) continue;
            const snapshot = current.items[tool.index];
            if (!snapshot) continue;
            current.items[tool.index] = withToolResult(
              snapshot,
              toolResultText(block.content),
              block.is_error === true || block.isError === true,
            );
            tool.resolved = true;
          }
        }
        continue;
      }
      if (role === "assistant") {
        noteTime(entry);
        if (
          typeof entry.model === "string" &&
          harnessModelRefSchema.safeParse({ id: entry.model }).success
        ) {
          current.model = harnessModelRefSchema.parse({ id: entry.model });
        }
        const blocks = contentBlocks(messageContent);
        if (!blocks.length && typeof messageContent === "string" && messageContent) {
          current.items.push({
            item: {
              type: "agentMessage",
              itemId: hostItemIdSchema.parse(`cc:${entryId}:text`),
              text: messageContent,
            },
            outcome: { status: "succeeded" },
          });
          continue;
        }
        blocks.forEach((block, blockIndex) => {
          const blockType = block.type;
          const itemId = hostItemIdSchema.parse(`cc:${entryId}:${blockIndex}`);
          if (blockType === "thinking" && typeof block.thinking === "string" && block.thinking) {
            current!.items.push({
              item: { type: "reasoning", itemId, text: block.thinking },
              outcome: { status: "succeeded" },
            });
            return;
          }
          if (blockType === "text" && typeof block.text === "string" && block.text) {
            current!.items.push({
              item: { type: "agentMessage", itemId, text: block.text },
              outcome: { status: "succeeded" },
            });
            return;
          }
          if (blockType !== "tool_use") return;
          const toolUseId =
            typeof block.id === "string" && block.id ? block.id : `tool-${blockIndex}`;
          const name = typeof block.name === "string" && block.name ? block.name : "tool";
          const input = record(block.input) ?? {};
          const item = snapshotToolItem(name, input, itemId);
          current!.items.push({ item, outcome: { status: "cancelled" } });
          current!.tools.set(toolUseId, {
            index: current!.items.length - 1,
            resolved: false,
          });
        });
        continue;
      }
      continue;
    }
    if (type === "compaction") {
      if (!current) continue;
      noteTime(entry);
      const entryId =
        typeof entry.id === "string" && entry.id.trim()
          ? entry.id.trim()
          : `compaction-${lineIndex}`;
      current.items.push({
        item: {
          type: "contextCompaction",
          itemId: hostItemIdSchema.parse(`cc:${entryId}:compaction`),
        },
        outcome: { status: "succeeded" },
      });
      continue;
    }
    if (type === "model_change") {
      if (!current) continue;
      noteTime(entry);
      if (
        typeof entry.model === "string" &&
        harnessModelRefSchema.safeParse({ id: entry.model }).success
      ) {
        current.model = harnessModelRefSchema.parse({ id: entry.model });
      }
    }
  }
  finish();
  return { turns };
}

export interface CommandCodeTranscriptLocation {
  file: string;
  content: string;
}

async function transcriptHeaderMatches(
  file: string,
  sessionId: string,
  cwd: string,
): Promise<boolean> {
  let handle;
  try {
    handle = await open(file, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new CommandCodeError("unavailable", "Command Code transcript could not be read");
  }
  try {
    const buffer = Buffer.alloc(16 * 1024);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead <= 0) return false;
    const first = buffer.subarray(0, bytesRead).toString("utf8").split(/\r?\n/u, 1)[0] ?? "";
    let header: Record<string, unknown> | undefined;
    try {
      header = record(JSON.parse(first));
    } catch {
      return false;
    }
    if (!header || header.type !== "session" || header.id !== sessionId) return false;
    const storedCwd = typeof header.cwd === "string" ? header.cwd : undefined;
    return !cwd || Boolean(storedCwd && sameWorkspacePath(storedCwd, cwd));
  } catch (error) {
    if (error instanceof CommandCodeError) throw error;
    throw new CommandCodeError("unavailable", "Command Code transcript could not be read");
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export async function locateCommandCodeTranscriptFile(
  environment: NodeJS.ProcessEnv,
  cwd: string,
  sessionId: string,
): Promise<string | undefined> {
  if (!isSessionId(sessionId)) return undefined;
  const projects = path.join(commandCodeHome(environment), ".commandcode", "projects");
  let entries;
  try {
    entries = await readdir(projects, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new CommandCodeError(
      "unavailable",
      "Command Code transcript directory could not be read",
    );
  }
  let failure: CommandCodeError | undefined;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const file = path.join(projects, entry.name, `${sessionId}.jsonl`);
    try {
      if (await transcriptHeaderMatches(file, sessionId, cwd)) return file;
    } catch (error) {
      if (error instanceof CommandCodeError) failure ??= error;
      else
        failure ??= new CommandCodeError(
          "unavailable",
          "Command Code transcript could not be read",
        );
    }
  }
  if (failure) throw failure;
  return undefined;
}

export async function locateCommandCodeTranscript(
  environment: NodeJS.ProcessEnv,
  cwd: string,
  sessionId: string,
): Promise<CommandCodeTranscriptLocation | undefined> {
  const file = await locateCommandCodeTranscriptFile(environment, cwd, sessionId);
  if (!file) return undefined;
  try {
    return { file, content: await readFile(file, "utf8") };
  } catch {
    return undefined;
  }
}

export async function readCommandCodeSnapshot(
  environment: NodeJS.ProcessEnv,
  cwd: string,
  sessionId: string,
): Promise<HostThreadSnapshot> {
  if (!isSessionId(sessionId)) {
    throw new CommandCodeError("invalidRequest", "Command Code Session ID is invalid");
  }
  const located = await locateCommandCodeTranscript(environment, cwd, sessionId);
  if (!located) {
    throw new CommandCodeError(
      "sessionNotFound",
      "Command Code Session was not found in this workspace",
    );
  }
  return parseCommandCodeTranscript(sessionId, located.content);
}

function userTurnKeys(content: string): string[] {
  const lines = content.split(/\r?\n/u);
  const keys: string[] = [];
  const used = new Set<string>();
  let turnIndex = 0;
  for (let lineIndex = 1; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex];
    if (!line?.trim()) continue;
    let entry: Record<string, unknown> | undefined;
    try {
      entry = record(JSON.parse(line));
    } catch {
      continue;
    }
    if (entry?.type !== "message") continue;
    const message = record(entry.message);
    if (!message) continue;
    const meta = messageMeta(message.meta);
    if (meta.isMeta === true || meta.isSummary === true) continue;
    if (!isFreshUserMessage(message.role, message.content, meta)) continue;
    let key = userTurnKey(entry, meta, turnIndex);
    if (used.has(key)) key = `${key}:${turnIndex}`;
    used.add(key);
    keys.push(key);
    turnIndex += 1;
  }
  return keys;
}

export async function readCommandCodeTurnKeys(
  environment: NodeJS.ProcessEnv,
  cwd: string,
  sessionId: string,
): Promise<string[]> {
  const located = await locateCommandCodeTranscript(environment, cwd, sessionId);
  return located ? userTurnKeys(located.content) : [];
}

export async function findNewCommandCodeTurnKey(
  environment: NodeJS.ProcessEnv,
  cwd: string,
  sessionId: string,
  baseline: ReadonlySet<string>,
): Promise<string | undefined> {
  const located = await locateCommandCodeTranscript(environment, cwd, sessionId);
  if (!located) return undefined;
  return userTurnKeys(located.content).find((key) => !baseline.has(key));
}

/** Incrementally reads appended native transcript bytes for one live Session. */
export class CommandCodeTranscriptReader {
  #file: string | undefined;
  #offset = 0;
  #pending = Buffer.alloc(0);
  #keys = new Set<string>();
  #turns: Array<{ key: string; text: string }> = [];
  #usedKeys = new Set<string>();
  #turnIndex = 0;
  #sawHeader = false;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(
    readonly environment: NodeJS.ProcessEnv,
    readonly cwd: string,
    readonly sessionId: string,
  ) {}

  #reset(): void {
    this.#offset = 0;
    this.#pending = Buffer.alloc(0);
    this.#keys = new Set();
    this.#turns = [];
    this.#usedKeys = new Set();
    this.#turnIndex = 0;
    this.#sawHeader = false;
  }

  #consume(line: Buffer): void {
    const text = line.toString("utf8").replace(/\r$/u, "").trim();
    if (!text) return;
    let entry: Record<string, unknown> | undefined;
    try {
      entry = record(JSON.parse(text));
    } catch {
      return;
    }
    if (!entry) return;
    if (!this.#sawHeader) {
      if (entry.type === "session" && entry.id === this.sessionId) this.#sawHeader = true;
      return;
    }
    if (entry.type !== "message") return;
    const message = record(entry.message);
    if (!message) return;
    const meta = messageMeta(message.meta);
    if (meta.isMeta === true || meta.isSummary === true) return;
    if (!isFreshUserMessage(message.role, message.content, meta)) return;
    let key = userTurnKey(entry, meta, this.#turnIndex);
    if (this.#usedKeys.has(key)) key = `${key}:${this.#turnIndex}`;
    this.#usedKeys.add(key);
    this.#keys.add(key);
    this.#turns.push({ key, text: textBlocks(message.content).join("\n") });
    this.#turnIndex += 1;
  }

  async #scan(): Promise<void> {
    if (!this.#file) {
      this.#file = await locateCommandCodeTranscriptFile(
        this.environment,
        this.cwd,
        this.sessionId,
      );
      if (!this.#file) return;
    }
    let handle;
    try {
      handle = await open(this.#file, "r");
    } catch {
      throw new CommandCodeError("unavailable", "Command Code transcript could not be read", true);
    }
    try {
      const stats = await handle.stat();
      if (stats.size < this.#offset) this.#reset();
      if (stats.size === this.#offset) return;
      const length = stats.size - this.#offset;
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, this.#offset);
      if (bytesRead <= 0) return;
      this.#offset += bytesRead;
      const chunk = buffer.subarray(0, bytesRead);
      const data = this.#pending.length ? Buffer.concat([this.#pending, chunk]) : chunk;
      const lines: Buffer[] = [];
      let start = 0;
      for (let index = 0; index < data.length; index += 1) {
        if (data[index] !== 10) continue;
        lines.push(data.subarray(start, index));
        start = index + 1;
      }
      this.#pending = Buffer.from(data.subarray(start));
      for (const line of lines) this.#consume(line);
    } catch (error) {
      if (error instanceof CommandCodeError) throw error;
      throw new CommandCodeError("unavailable", "Command Code transcript could not be read", true);
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  #serialized<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(task, task);
    this.#queue = run.catch(() => undefined);
    return run;
  }

  currentKeys(): Promise<Set<string>> {
    return this.#serialized(async () => {
      await this.#scan();
      return new Set(this.#keys);
    });
  }

  currentTurns(): Promise<Array<{ key: string; text: string }>> {
    return this.#serialized(async () => {
      await this.#scan();
      return this.#turns.map((turn) => ({ ...turn }));
    });
  }

  findNewKey(excluded: ReadonlySet<string>): Promise<string | undefined> {
    return this.#serialized(async () => {
      await this.#scan();
      for (const key of this.#keys) if (!excluded.has(key)) return key;
      return undefined;
    });
  }

  findNewKeyForText(text: string, excluded: ReadonlySet<string>): Promise<string | undefined> {
    return this.#serialized(async () => {
      await this.#scan();
      return this.#turns.find((turn) => turn.text === text && !excluded.has(turn.key))?.key;
    });
  }

  async waitForNewKey(
    baseline: ReadonlySet<string>,
    timeoutMs: number,
    isClosing: () => boolean,
  ): Promise<string | undefined> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (isClosing()) return undefined;
      try {
        const key = await this.findNewKey(baseline);
        if (key) return key;
      } catch {
        // Transcript may be between writes; keep polling until the deadline.
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return undefined;
      await delay(Math.min(50, remaining));
    }
  }
}
