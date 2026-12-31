import { open } from "node:fs/promises";

interface Step {
  stepIndex: number;
  type: string;
  status: string;
  hasToolCalls: boolean;
}

export interface TranscriptSnapshot {
  latest: Step | undefined;
  planner: Step | undefined;
  completedTaskIds: readonly string[];
  pending: boolean;
  incomplete: boolean;
}

interface Task {
  startedStep: number;
  isSchedule: boolean;
  isDaemon: boolean;
  completedStep?: number;
}

function argument(value: unknown): string {
  if (typeof value !== "string") return "";
  const text = value.trim();
  if (text.startsWith('"') && text.endsWith('"')) {
    try {
      return JSON.parse(text).trim();
    } catch {
      return text.slice(1, -1);
    }
  }
  return text.replace(/^'(.*)'$/s, "$1");
}

class SessionHistory {
  latest: Step | undefined;
  planner: Step | undefined;
  readonly daemonCommands = new Map<string, number>();
  readonly backgroundTasks = new Map<string, Task>();
  readonly completedTaskIds = new Set<string>();

  append(line: string): void {
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line);
    } catch {
      return;
    }
    const { step_index: stepIndex, type, status, tool_calls, content } = entry ?? {};
    if (typeof stepIndex !== "number" || !Number.isSafeInteger(stepIndex) || stepIndex < 0) return;
    if (typeof type !== "string" || type === "CHECKPOINT") return;
    const calls = Array.isArray(tool_calls) ? tool_calls : [];
    this.latest = {
      stepIndex,
      type,
      status: typeof status === "string" ? status : "",
      hasToolCalls: calls.length > 0,
    };
    if (type === "USER_INPUT") this.planner = undefined;
    if (type === "PLANNER_RESPONSE") {
      this.planner = this.latest;
      for (const call of calls) {
        if (call?.name !== "run_command" || !call.args) continue;
        const args = call.args;
        const command = argument(args.CommandLine ?? args.commandLine);
        if (!command) continue;
        const flag = args.IsDaemon ?? args.isDaemon;
        if (flag === true || argument(flag).toLowerCase() === "true") {
          this.daemonCommands.set(command, (this.daemonCommands.get(command) ?? 0) + 1);
        } else {
          this.daemonCommands.delete(command);
        }
      }
      // Only a subsequent planner can consume the result, not a new user input or task list.
      for (const [id, task] of this.backgroundTasks) {
        if (task.completedStep !== undefined && stepIndex > task.completedStep) {
          this.backgroundTasks.delete(id);
        }
      }
      return;
    }
    if (typeof content !== "string") return;
    if (type === "GENERIC") {
      if (/No background tasks are currently running/i.test(content)) {
        for (const [id, task] of this.backgroundTasks) {
          if (task.startedStep < stepIndex && task.completedStep === undefined) {
            this.backgroundTasks.delete(id);
          }
        }
      }
      const id = /Tool is running as a background task with task id:\s*([^\s"'`]+)/i.exec(
        content,
      )?.[1];
      if (id) {
        const description = /Task Description:\s*([^\r\n]+)/i.exec(content)?.[1]?.trim() ?? "";
        const isSchedule = /^(Timer|Cron):/i.test(description);
        const daemon =
          !isSchedule &&
          description &&
          [...this.daemonCommands.keys()].find(
            (command) => command.startsWith(description) || description.startsWith(command),
          );
        if (daemon) {
          const remaining = (this.daemonCommands.get(daemon) ?? 1) - 1;
          if (remaining > 0) this.daemonCommands.set(daemon, remaining);
          else this.daemonCommands.delete(daemon);
        }
        this.backgroundTasks.set(id, { startedStep: stepIndex, isSchedule, isDaemon: !!daemon });
        this.completedTaskIds.delete(id);
      }
    } else if (type !== "SYSTEM_MESSAGE") return;

    const endings =
      type === "GENERIC"
        ? /Task\s+"([^"]+)"\s+(?:cancelled|canceled|killed|stopped)/gi
        : /Task id\s+"([^"]+)"\s+(?:finished|(?:was )?cancell?ed|failed|stopped|timed out)/gi;
    for (const match of content.matchAll(endings)) {
      const id = match[1]?.trim();
      if (!id) continue;
      this.completedTaskIds.add(id);
      const key = this.backgroundTasks.has(id)
        ? id
        : ([...this.backgroundTasks.keys()].find(
            (other) => other.endsWith(`/${id}`) || id.endsWith(`/${other}`),
          ) ?? id);
      // An unmatched completion can still be the result of a command started before logging.
      const task = this.backgroundTasks.get(key) ?? {
        startedStep: -1,
        isSchedule: false,
        isDaemon: false,
      };
      this.backgroundTasks.set(key, { ...task, completedStep: stepIndex });
    }
  }

  snapshot(incomplete: boolean): TranscriptSnapshot {
    return {
      latest: this.latest,
      planner: this.planner,
      completedTaskIds: [...this.completedTaskIds],
      pending: [...this.backgroundTasks.values()].some(
        (task) => !task.isSchedule && !task.isDaemon,
      ),
      incomplete,
    };
  }
}

/** One cursor per native Session. File handles are scoped to a single sync, including cold scans. */
export class TranscriptLedger {
  #fileIdentity: { dev: bigint; ino: bigint } | undefined;
  #byteOffset = 0;
  #fragments: Buffer[] = [];
  #history = new SessionHistory();
  #reading: Promise<TranscriptSnapshot | null> | undefined;
  #closed = false;

  constructor(readonly path: string) {}

  close(): void {
    this.#closed = true;
  }

  sync(): Promise<TranscriptSnapshot | null> {
    return (this.#reading ??= this.#scan().finally(() => {
      this.#reading = undefined;
    }));
  }

  async #scan(): Promise<TranscriptSnapshot | null> {
    if (this.#closed) return null;
    const file = await open(this.path, "r").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (!file) return null;
    try {
      const stat = await file.stat({ bigint: true });
      const { dev, ino } = stat;
      const size = Number(stat.size);
      if (
        this.#fileIdentity?.dev !== dev ||
        this.#fileIdentity.ino !== ino ||
        size < this.#byteOffset
      ) {
        this.#fileIdentity = { dev, ino };
        this.#byteOffset = 0;
        this.#fragments = [];
        this.#history = new SessionHistory();
      }
      const buffer = Buffer.allocUnsafe(Math.min(size - this.#byteOffset, 64 * 1024));
      while (!this.#closed && this.#byteOffset < size) {
        const length = Math.min(buffer.length, size - this.#byteOffset);
        const { bytesRead } = await file.read(buffer, 0, length, this.#byteOffset);
        if (!bytesRead) {
          this.#fileIdentity = undefined;
          throw new Error("Transcript truncated during sync");
        }
        this.#consume(buffer.subarray(0, bytesRead));
        this.#byteOffset += bytesRead;
      }
      return this.#closed ? null : this.#history.snapshot(this.#fragments.length > 0);
    } finally {
      await file.close();
    }
  }

  // Split on LF bytes before decoding: a UTF-8 code point can straddle reads or even syncs.
  #consume(bytes: Buffer): void {
    let start = 0;
    for (let lf = bytes.indexOf(10); lf !== -1; lf = bytes.indexOf(10, start)) {
      const part = bytes.subarray(start, lf);
      const line = this.#fragments.length ? Buffer.concat([...this.#fragments, part]) : part;
      this.#fragments = [];
      this.#history.append(line.toString("utf8"));
      start = lf + 1;
    }
    if (start < bytes.length) this.#fragments.push(Buffer.from(bytes.subarray(start)));
  }
}
