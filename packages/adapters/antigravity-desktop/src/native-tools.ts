import type { DatabaseSync } from "node:sqlite";
import { metadataFields } from "./desktop-fields.js";
import { confirmedTask } from "./native-messages.js";
import { backgroundTask, pendingStep, type TaskUpdate } from "./transcript-step.js";
import { withConversation } from "./native-acceptance.js";

function field(data: Uint8Array | undefined, key: number) {
  return data && metadataFields(data, [key], true)?.get(key);
}

function text(data: Uint8Array | undefined) {
  return data && Buffer.from(data).toString("utf8");
}

// Read the native tool call, not a command or a tool result quoted in a prompt.
function tool(metadata: unknown, name: string) {
  if (!(metadata instanceof Uint8Array) || metadataFields(metadata, [3])?.get(3) !== 2) return;
  const call = field(metadata, 4);
  if (text(field(call, 2)) === name) return call;
}

// An agent_message alone may also start an independent invocation. Require
// the child ID in the creation result of this input's own invoke_subagent.
export function spawnedHere(db: DatabaseSync, input: number, step: number, child: string) {
  if (input < 0 || step <= input) return false;
  const rows = db
    .prepare(
      "SELECT metadata,step_payload FROM steps WHERE idx > ? AND idx < ? " +
        "AND step_type=132 AND status=3 AND length(metadata)<=1048576 AND length(step_payload)<=1048576 " +
        "AND instr(step_payload,?)>0 AND NOT EXISTS (SELECT 1 FROM steps WHERE idx > ? AND idx < ? AND step_type=14)",
    )
    .iterate(input, step, Buffer.from(child), input, step);
  for (const row of rows) {
    if (!tool(row.metadata, "invoke_subagent") || !(row.step_payload instanceof Uint8Array))
      continue;
    const output = text(field(field(field(row.step_payload, 140), 2), 1));
    if (
      output &&
      /^Created the following subagent:\s*\{\s*"conversationId"\s*:\s*"([^"]+)"/u.exec(
        output,
      )?.[1] === child
    )
      return true;
  }
  return false;
}

// A detached run_command can outlive multiple prompts. A regular async
// command has the same GENERIC/RUNNING placeholder and remains blocking.
function command(id: string, row: Record<string, unknown>) {
  if (row.step_type !== 132 || !(row.step_payload instanceof Uint8Array)) return;
  const args = text(field(tool(row.metadata, "run_command"), 3));
  const task = field(row.step_payload, 148);
  if (!args || !task || text(field(task, 1)) !== id + "/task-" + row.idx) return;
  const flags = metadataFields(task, [6]);
  const input = JSON.parse(args);
  if (!flags || !input || typeof input !== "object" || Array.isArray(input)) return;
  if (input.IsDaemon === true && flags.get(6) === 1) return "daemon";
  if ((input.IsDaemon === undefined || input.IsDaemon === false) && !flags.get(6)) return "regular";
}

export function commandStatus(db: DatabaseSync, id: string, step: number) {
  const row = db
    .prepare(
      "SELECT idx,step_type,metadata,step_payload,status FROM steps WHERE idx=? AND length(metadata)<=1048576 AND length(step_payload)<=1048576",
    )
    .get(step);
  if (row && command(id, row) === "regular") return row.status;
}

function confirmedDaemon(db: DatabaseSync, id: string, step: number) {
  const row = db
    .prepare(
      "SELECT idx,step_type,metadata,step_payload FROM steps WHERE idx=? AND status IN (2,3,6,7) " +
        "AND length(metadata)<=1048576 AND length(step_payload)<=1048576",
    )
    .get(step);
  return !!row && command(id, row) === "daemon";
}

export function hasBlockingWork(db: DatabaseSync, id: string, stopping: readonly number[] = []) {
  const rows = db
    .prepare(
      "SELECT idx,step_type,status,CASE WHEN length(metadata)<=1048576 THEN metadata END AS metadata, " +
        "CASE WHEN length(step_payload)<=1048576 THEN step_payload END AS step_payload " +
        "FROM steps WHERE status IS NULL OR status NOT IN (3,6,7)",
    )
    .iterate();
  for (const row of rows) {
    if (row.status !== 2) return true;
    const kind = command(id, row);
    if (
      kind !== "daemon" &&
      !(kind === "regular" && typeof row.idx === "number" && stopping.includes(row.idx))
    )
      return true;
  }
  return false;
}

// A tool and a background task can share a step number. Only a running
// GENERIC placeholder can end solely through a matching task notification.
export class TranscriptWork {
  readonly #steps = new Map<number, { type: unknown; source: unknown; placeholder: boolean }>();
  readonly #tasks = new Map<number, number[]>();
  readonly #commands = new Set<number>();

  constructor(private readonly id: string) {}

  notice({ task, finished }: TaskUpdate, index: number) {
    if (!finished) {
      const notices = this.#tasks.get(task) ?? [];
      notices.push(index);
      this.#tasks.set(task, notices);
      return;
    }
    this.#tasks.delete(task);
    if (this.#steps.get(task)?.placeholder) {
      this.#steps.delete(task);
      this.#commands.delete(task);
    }
  }

  observe(step: Record<string, unknown>, index: number) {
    const current = this.#steps.get(index);
    if (current && (current.type !== step.type || current.source !== step.source)) return;
    const open = pendingStep(step);
    if (open) {
      this.#steps.set(index, {
        type: step.type,
        source: step.source,
        placeholder: open === "placeholder",
      });
      if (backgroundTask(step, this.id)) this.#commands.add(index);
      else this.#commands.delete(index);
    } else if (step.status === "DONE" || step.status === "ERROR" || step.status === "CANCELED") {
      this.#steps.delete(index);
      this.#commands.delete(index);
    }
  }

  // Ignore progress only for the same verified daemon. An unverified notice
  // or another tool sharing its number still blocks completion.
  async pending(home: string) {
    const commands = [...this.#commands];
    const blocked = this.#tasks.size > 0 || this.#steps.size > 0;
    if (!commands.length) return { blocked, commands };
    const id = this.id;
    return (
      (await withConversation(home, id, (db) => {
        db.exec("BEGIN");
        const active = commands.filter((step) => !confirmedDaemon(db, id, step));
        if (active.length || this.#steps.size !== commands.length)
          return { blocked: true, commands: active };
        for (const [task, notices] of this.#tasks) {
          if (
            !this.#commands.has(task) ||
            notices.some(
              (step) =>
                step <= task ||
                !confirmedTask(db, id, step, { task, finished: false, cancelled: false }),
            )
          )
            return { blocked: true, commands: active };
        }
        return { blocked: false, commands: active };
      })) ?? { blocked: true, commands }
    );
  }
}
