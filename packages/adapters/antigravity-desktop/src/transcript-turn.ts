import { pendingWork, type WorkStep } from "./native-tools.js";
import {
  backgroundTask,
  finalPlanner,
  noTools,
  pendingStep,
  sameStepRevision,
  type TaskUpdate,
} from "./transcript-step.js";

type Step = Record<string, unknown>;
type Revision = WorkStep & { model: unknown; wake: number; final: boolean };

function dated(step: Step) {
  return typeof step.created_at === "string" && Number.isFinite(Date.parse(step.created_at));
}

function planner(step: Step) {
  return step.type === "PLANNER_RESPONSE" && step.source === "MODEL";
}

// A Desktop transcript is an append-only stream of revisions. Logical step
// indices belong to one input. A task or child message can wake its planner
// again, while a late revision can still finish work from an earlier wake.
export class TranscriptTurn {
  readonly #late = new Set<number>();
  readonly #seen = new Map<number, Revision>();
  readonly #superseded = new Map<number, Revision[]>();
  readonly notices = new Map<number, "reminder" | TaskUpdate | undefined>();
  #lastReminder = -1;
  #wake = 0;
  #head: Step | undefined;
  #awaitingToolReply = false;
  #conflict = false;
  #contiguous = true;
  #last: number;

  constructor(
    private readonly id: string,
    readonly inputStep: number,
  ) {
    this.#last = inputStep;
  }

  // A task can belong to a reply even after it has left the active set.
  ownsCommand(index: number) {
    return this.#seen.get(index)?.background === true;
  }

  // A completed executor can include a tail of SDK reminders. Resolve it
  // to the terminal, tool-free planner without retaining its private text.
  plannerAt(end: number) {
    while (this.notices.get(end) === "reminder") end--;
    if (this.#seen.get(end)?.final) return end;
  }

  get last() {
    return Math.max(this.#last, this.#lastReminder);
  }

  get reminders() {
    const head = this.head;
    if (!head || !planner(head)) return [];
    return [...this.notices]
      .filter(([i, value]) => value === "reminder" && i > Number(head.step_index))
      .map(([i]) => i)
      .sort((a, b) => a - b);
  }

  // Recovery without a Hook needs a complete, unambiguous native slice.
  get contiguous() {
    return (
      this.#contiguous &&
      !this.#conflict &&
      this.last - this.inputStep === this.#seen.size + this.notices.size
    );
  }

  get conflicted() {
    return this.#conflict;
  }

  get head() {
    if (!this.#conflict) return this.#head;
  }

  // SDK reminders carry no work. They may be appended before or after
  // their planner, so validate their ordered indices only at the end.
  reminder(index: number) {
    if (
      index <= this.inputStep ||
      this.#seen.has(index) ||
      (this.notices.has(index) && this.notices.get(index) !== "reminder")
    )
      this.#conflict = true;
    this.notices.set(index, "reminder");
    this.#lastReminder = Math.max(this.#lastReminder, index);
  }

  wake(index: number, update?: TaskUpdate) {
    const known = this.notices.get(index);
    if (
      update &&
      known &&
      known !== "reminder" &&
      known.task === update.task &&
      known.finished === update.finished &&
      known.cancelled === update.cancelled
    )
      return false;
    const late = index <= this.#last;
    if (
      this.notices.has(index) ||
      this.#seen.has(index) ||
      (late && (!update || update.task <= this.inputStep || update.task >= index))
    ) {
      this.#conflict = true;
      return true;
    }
    this.notices.set(index, update);
    if (late) this.#late.add(index);
    // The planner after a delayed task notice already belongs to this wake.
    if (late) return true;
    this.#last = index;
    this.#wake++;
    this.#head = undefined;
    return true;
  }

  #reject() {
    this.#conflict = true;
    return false;
  }

  // A previously unseen step behind the logical tail must be independently
  // accounted for. It can fill a gap, but it cannot replace that tail.
  #gap(item: Revision, step: Step) {
    if (!dated(step) || step.error) return this.#reject();
    if (planner(step) && (step.status === "RUNNING" || step.status === "DONE")) {
      item.proof = "planner";
      return true;
    }
    if (
      step.type !== "GENERIC" ||
      step.source !== "MODEL" ||
      (!item.background && step.status !== "DONE")
    )
      return this.#reject();
    item.proof = "command";
    return true;
  }

  #revise(previous: Revision, item: Revision, step: Step) {
    const index = item.step_index;
    const same = sameStepRevision(previous, step);
    const newer =
      dated(step) &&
      dated(previous) &&
      Date.parse(String(step.created_at)) > Date.parse(String(previous.created_at));
    if (!same) {
      if (this.#superseded.get(index)?.some((old) => sameStepRevision(old, step))) return false;
      if (planner(step) && planner(previous) && previous.wake < this.#wake && newer) {
        const older = this.#superseded.get(index) ?? [];
        older.push(previous);
        this.#superseded.set(index, older);
        this.#contiguous = false;
        return true;
      }
      if (
        previous.type !== item.type ||
        previous.source !== item.source ||
        (previous.model !== undefined && previous.model !== item.model)
      )
        return this.#reject();
      if (
        previous.background &&
        item.status === "CANCELED" &&
        newer &&
        previous.model === item.model
      )
        item.proof = "command";
      else if (previous.created_at !== undefined || item.created_at !== undefined)
        return this.#reject();
      else if (previous.background && item.status === "DONE") item.proof = "command";
      else this.#contiguous = false;
    }
    // A replay can only be discarded if it identifies the same terminal
    // command or a non-final planner and its native step is still complete.
    if (previous.status === "DONE" && item.status === "RUNNING" && same) {
      if (item.background || (planner(step) && index < this.#last)) {
        previous.background ||= item.background;
        previous.proof = planner(step) ? "planner" : "command";
        return false;
      }
      // At the current tail RUNNING may be a genuine revision. Only a
      // subsequent planner and the native DONE row can disambiguate it.
      if (planner(step)) item.proof = "replay";
    }
    if (!planner(step) && !pendingStep(previous) && previous.status !== item.status)
      return this.#reject();
    item.wake = previous.wake;
    if (!pendingStep(item)) item.background ||= previous.background;
    item.proof ??= previous.proof;
    if (
      same &&
      previous.background &&
      pendingStep(previous) &&
      item.status === "DONE" &&
      !step.error
    )
      item.proof ??= "paired";
    return true;
  }

  // Return whether the revision belongs in the public history. The logical
  // tail only advances for a new step or a revision of its current planner.
  observe(step: Step) {
    const index = step.step_index;
    if (
      typeof index !== "number" ||
      !Number.isSafeInteger(index) ||
      index <= this.inputStep ||
      index < 0 ||
      this.notices.has(index)
    )
      return this.#reject();
    const { type, source, model, created_at, status } = step;
    if (
      typeof type !== "string" ||
      (!pendingStep(step) && status !== "DONE" && status !== "CANCELED" && status !== "ERROR")
    )
      this.#contiguous = false;
    const previous = this.#seen.get(index);
    const item: Revision = {
      step_index: index,
      type,
      source,
      model,
      created_at,
      status,
      wake: this.#wake,
      final: finalPlanner(step),
      background: !step.error && backgroundTask(step, this.id),
      commandEnd:
        !step.error &&
        type === "GENERIC" &&
        source === "MODEL" &&
        (status === "DONE" || status === "CANCELED"),
      proof: undefined,
    };
    const behind = index < this.#last;
    if (previous) {
      if (!this.#revise(previous, item, step)) return false;
    } else if (behind && !this.#gap(item, step)) return false;
    this.#seen.set(index, item);
    this.#last = Math.max(this.#last, index);
    const reused = previous && item.wake !== previous.wake;
    const current = index === this.#head?.step_index;
    if (item.wake !== this.#wake || (behind && !current && !(reused && !this.#head)))
      return planner(step);
    if (planner(step)) this.#awaitingToolReply = !noTools(step);
    this.#head = step;
    return true;
  }

  // Import may show partial metering, but the settled snapshot and Stop
  // both wait for the last planner and every outstanding non-daemon step.
  get progress() {
    const step = this.head;
    if (!step) return this.#conflict || this.#wake ? "active" : "input";
    if (
      step.type === "ERROR_MESSAGE" ||
      (planner(step) &&
        (step.status === "ERROR" || step.status === "CANCELED" || finalPlanner(step)))
    )
      return;
    return "active";
  }

  pending(home: string) {
    return pendingWork(home, this.id, this.#seen, this.notices, this.#late);
  }

  async snapshot(home: string) {
    const head = this.head;
    const isPlanner = !!head && planner(head);
    const answer = !!head && finalPlanner(head);
    const { blocked, commands } = await this.pending(home);
    let terminal =
      isPlanner || head?.type === "ERROR_MESSAGE" || head?.status === "DONE"
        ? head?.status
        : undefined;
    if (terminal === "DONE" && (blocked || this.#awaitingToolReply)) terminal = undefined;
    const index = Number(head?.step_index);
    const plannerStep =
      (answer && terminal === "DONE") ||
      (isPlanner && !this.#awaitingToolReply && terminal === "ERROR")
        ? index
        : undefined;
    const reply =
      answer && terminal === "DONE"
        ? typeof head?.content === "string"
          ? head.content
          : ""
        : undefined;
    return {
      conflicted: this.#conflict,
      inputStep: this.inputStep,
      last: this.last,
      terminal,
      plannerStep,
      reply,
      reminders: this.reminders,
      waitingPlanner: answer && commands.length ? { step: index, commands } : undefined,
    };
  }
}
