/**
 * Self-contained deterministic Harness plugin for Web GUI smoke tests and isolated UI verification.
 *
 * Implements the public `@codexhost/harness-adapter` plugin/adapter/session contracts with zero
 * external runtime dependencies so the plugin directory can be copied verbatim into any isolated
 * `<dataDir>/plugins/fake-smoke/` directory.
 *
 * Prompt-triggered scenarios (case-insensitive substring matching):
 * - `error`: emits a reasoning step, then fails the turn with a retryable `nativeFailure` error.
 * - `approval`: streams reasoning + intro text, raises a `HostApprovalInteraction`, and finishes
 *   cleanly after the user responds.
 * - `question`: emits reasoning, raises a `HostQuestionInteraction`, and summarizes the answer.
 * - `diff` or `tool`: emits reasoning, `commandExecution`, `toolExecution`, `fileChange`, and a
 *   streamed summary reply.
 * - default: streams reasoning + an echoed reply.
 */

import { randomUUID } from "node:crypto";

const HARNESS_ID = "fake-smoke";

const MODEL_CATALOG = {
  models: [
    {
      ref: { id: "fake-smoke-fast" },
      label: "Fake Smoke Fast",
      resolvedModelLabel: "fake-smoke-fast",
      supportedThinkingOptionIds: ["off", "medium", "high"],
    },
    {
      ref: { id: "fake-smoke-pro" },
      label: "Fake Smoke Pro",
      resolvedModelLabel: "fake-smoke-pro",
      supportedThinkingOptionIds: ["off", "medium", "high"],
    },
  ],
  defaultModel: { id: "fake-smoke-fast" },
  thinkingOptions: [
    { id: "off", label: "Off" },
    { id: "medium", label: "Medium" },
    { id: "high", label: "High" },
  ],
  defaultThinkingOptionId: "medium",
};

const PERMISSION_MODES = {
  modes: [
    { id: "ask", label: "Ask" },
    { id: "auto", label: "Auto", description: "Auto-approve scripted smoke actions" },
  ],
  defaultModeId: "ask",
};

const SESSION_CAPABILITIES = {
  configuration: {
    selectModel: true,
    selectThinkingOption: true,
    selectPermissionMode: true,
    permissionModeScope: "live",
  },
  history: {
    fork: true,
    forkAcrossCwd: true,
    rollbackLastTurn: true,
  },
  subagents: {
    observe: false,
    readTranscript: false,
  },
};

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function delay(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function findModel(ref) {
  if (!ref || typeof ref.id !== "string") return undefined;
  return MODEL_CATALOG.models.find((entry) => entry.ref.id === ref.id);
}

function thinkingOptionsFor(ref) {
  const model = findModel(ref);
  const supported = model?.supportedThinkingOptionIds ?? [];
  return MODEL_CATALOG.thinkingOptions.filter((option) => supported.includes(option.id));
}

function selectScenario(prompt) {
  const lower = prompt.toLowerCase();
  if (lower.includes("error")) return "error";
  if (lower.includes("approval")) return "approval";
  if (lower.includes("question")) return "question";
  if (lower.includes("diff") || lower.includes("tool")) return "diff";
  return "default";
}

class OutputChannel {
  #values = [];
  #waiters = [];
  #ended = false;

  readonlyOutputs() {
    return {
      [Symbol.asyncIterator]: () => ({
        next: () => {
          if (this.#values.length > 0) {
            return Promise.resolve({ done: false, value: this.#values.shift() });
          }
          if (this.#ended) {
            return Promise.resolve({ done: true, value: undefined });
          }
          return new Promise((resolve) => {
            this.#waiters.push(resolve);
          });
        },
      }),
    };
  }

  emit(value) {
    if (this.#ended) return;
    const waiter = this.#waiters.shift();
    if (waiter) waiter({ done: false, value });
    else this.#values.push(value);
  }

  end() {
    if (this.#ended) return;
    this.#ended = true;
    for (const waiter of this.#waiters.splice(0)) {
      waiter({ done: true, value: undefined });
    }
  }
}

class FakeSmokeSession {
  #channel = new OutputChannel();
  #state;
  #turns;
  #active = null;
  #closed = false;
  #itemSeq = 0;
  #interactionSeq = 0;
  #turnSeq;

  constructor({
    harnessId,
    nativeRef,
    cwd,
    model,
    thinkingOptionId,
    permissionModeId,
    turns = [],
  }) {
    this.harnessId = harnessId;
    this.cwd = cwd;
    this.capabilities = clone(SESSION_CAPABILITIES);
    this.initialUsage = null;
    this.outputs = this.#channel.readonlyOutputs();

    const effectiveModel = findModel(model)?.ref ?? MODEL_CATALOG.defaultModel;
    const availableThinkingOptions = thinkingOptionsFor(effectiveModel);
    const effectiveThinkingOptionId = availableThinkingOptions.some(
      (opt) => opt.id === thinkingOptionId,
    )
      ? thinkingOptionId
      : (availableThinkingOptions[0]?.id ?? MODEL_CATALOG.defaultThinkingOptionId);
    const effectivePermissionModeId = PERMISSION_MODES.modes.some(
      (mode) => mode.id === permissionModeId,
    )
      ? permissionModeId
      : PERMISSION_MODES.defaultModeId;

    this.initialState = {
      nativeRef: clone(nativeRef),
      effectiveModel: clone(effectiveModel),
      resolvedModelLabel: findModel(effectiveModel)?.resolvedModelLabel ?? effectiveModel.id,
      effectiveThinkingOptionId,
      availableThinkingOptions: clone(availableThinkingOptions),
      effectivePermissionModeId,
    };
    this.#state = clone(this.initialState);
    this.#turns = clone(turns);
    this.#turnSeq = this.#turns.length;
    this.#itemSeq = turns.reduce((count, turn) => count + turn.items.length, 0);
  }

  get state() {
    return clone(this.#state);
  }

  resume() {
    if (!this.#closed) return this;
    const session = new FakeSmokeSession({
      harnessId: this.harnessId,
      nativeRef: this.#state.nativeRef,
      cwd: this.cwd,
      model: this.#state.effectiveModel,
      thinkingOptionId: this.#state.effectiveThinkingOptionId,
      permissionModeId: this.#state.effectivePermissionModeId,
      turns: this.#turns,
    });
    session.#interactionSeq = this.#interactionSeq;
    return session;
  }

  persistedTurns() {
    return clone(this.#turns);
  }

  async readSnapshot() {
    if (this.#closed) {
      return {
        ok: false,
        error: { code: "invalidState", message: "Fake Smoke session is closed", retryable: false },
      };
    }
    if (this.#active) {
      return {
        ok: false,
        error: {
          code: "sessionBusy",
          message: "Fake Smoke session cannot read snapshot during an active turn",
          retryable: true,
        },
      };
    }
    return {
      ok: true,
      value: {
        turns: clone(this.#turns),
        state: clone(this.#state),
      },
    };
  }

  async execute(command) {
    if (this.#closed) {
      return {
        ok: false,
        error: { code: "invalidState", message: "Fake Smoke session is closed", retryable: false },
      };
    }

    switch (command.type) {
      case "turn.start":
        return this.#startTurn(command);
      case "turn.cancel":
        return this.#cancelTurn(command);
      case "interaction.respond":
        return this.#respondInteraction(command);
      case "model.select":
        return this.#selectModel(command);
      case "thinking.select":
        return this.#selectThinking(command);
      case "permissionMode.select":
        return this.#selectPermissionMode(command);
      case "turn.steer":
        return {
          ok: false,
          error: {
            code: "unsupported",
            message: "Fake Smoke session does not support live turn steering",
            retryable: false,
          },
        };
      default:
        return {
          ok: false,
          error: {
            code: "invalidRequest",
            message: `Unsupported Fake Smoke command: ${String(command.type)}`,
            retryable: false,
          },
        };
    }
  }

  async close() {
    if (this.#closed) return;
    if (this.#active) {
      this.#active.abort.abort();
      this.#finishActive(this.#active, {
        status: "failed",
        error: { code: "invalidState", message: "Fake Smoke session closed", retryable: false },
      });
    }
    this.#closed = true;
    this.#channel.end();
  }

  #startTurn(command) {
    if (this.#active) {
      return {
        ok: false,
        error: {
          code: "sessionBusy",
          message: "Fake Smoke session already has an active turn",
          retryable: true,
        },
      };
    }
    const prompt = (command.input ?? []).map((part) => part.text ?? "").join("\n");
    if (prompt.trim().length === 0) {
      return {
        ok: false,
        error: { code: "invalidRequest", message: "Prompt must not be empty", retryable: false },
      };
    }

    const active = {
      turnId: command.turnId,
      input: clone(command.input),
      startedAtMs: Date.now(),
      items: new Map(),
      completedItems: [],
      interactions: new Map(),
      abort: new AbortController(),
    };
    this.#active = active;
    this.#emitEvent({ type: "turn.started", turnId: active.turnId });
    void this.#runScenario(active, prompt);
    return { ok: true, value: { turnId: command.turnId } };
  }

  #cancelTurn(command) {
    const active = this.#active;
    if (!active || active.turnId !== command.turnId) {
      return {
        ok: false,
        error: { code: "invalidState", message: "No matching active turn", retryable: false },
      };
    }
    active.abort.abort();
    for (const pending of active.interactions.values()) {
      pending.resolve(null);
    }
    this.#finishActive(active, { status: "cancelled", reason: "Cancelled by user" });
    return { ok: true, value: { cancellationRequested: true } };
  }

  #respondInteraction(command) {
    const active = this.#active;
    const pending = active?.interactions.get(command.interactionId);
    if (!active || !pending) {
      return {
        ok: false,
        error: {
          code: "invalidState",
          message: "Interaction response does not match a pending interaction",
          retryable: false,
        },
      };
    }
    active.interactions.delete(command.interactionId);
    const cancelled = command.response.type === "question" && command.response.cancelled === true;
    this.#emitEvent({
      type: "interaction.closed",
      interactionId: command.interactionId,
      turnId: active.turnId,
      reason: cancelled ? "cancelled" : "responded",
    });
    pending.resolve(command.response);
    return { ok: true, value: { accepted: true } };
  }

  #selectModel(command) {
    if (this.#active) {
      return {
        ok: false,
        error: { code: "sessionBusy", message: "Cannot switch model during turn", retryable: true },
      };
    }
    const found = findModel(command.model);
    if (!found) {
      return {
        ok: false,
        error: { code: "invalidRequest", message: "Unknown Fake Smoke model", retryable: false },
      };
    }
    const availableThinkingOptions = thinkingOptionsFor(found.ref);
    const effectiveThinkingOptionId = availableThinkingOptions.some(
      (opt) => opt.id === this.#state.effectiveThinkingOptionId,
    )
      ? this.#state.effectiveThinkingOptionId
      : availableThinkingOptions[0]?.id;
    this.#state = {
      ...this.#state,
      effectiveModel: clone(found.ref),
      resolvedModelLabel: found.resolvedModelLabel,
      availableThinkingOptions: clone(availableThinkingOptions),
      ...(effectiveThinkingOptionId ? { effectiveThinkingOptionId } : {}),
    };
    this.#emitEvent({ type: "session.state.changed", state: clone(this.#state) });
    return { ok: true, value: { completed: true } };
  }

  #selectThinking(command) {
    if (this.#active) {
      return {
        ok: false,
        error: {
          code: "sessionBusy",
          message: "Cannot change thinking option during turn",
          retryable: true,
        },
      };
    }
    const available = this.#state.availableThinkingOptions ?? [];
    if (!available.some((opt) => opt.id === command.thinkingOptionId)) {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: "Thinking option is not available for current model",
          retryable: false,
        },
      };
    }
    this.#state = { ...this.#state, effectiveThinkingOptionId: command.thinkingOptionId };
    this.#emitEvent({ type: "session.state.changed", state: clone(this.#state) });
    return { ok: true, value: { completed: true } };
  }

  #selectPermissionMode(command) {
    if (this.#active) {
      return {
        ok: false,
        error: {
          code: "sessionBusy",
          message: "Cannot change permission mode during turn",
          retryable: true,
        },
      };
    }
    if (!PERMISSION_MODES.modes.some((mode) => mode.id === command.permissionModeId)) {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: "Unknown Fake Smoke permission mode",
          retryable: false,
        },
      };
    }
    this.#state = { ...this.#state, effectivePermissionModeId: command.permissionModeId };
    this.#emitEvent({ type: "session.state.changed", state: clone(this.#state) });
    return { ok: true, value: { completed: true } };
  }

  async #runScenario(active, prompt) {
    const scenario = selectScenario(prompt);
    const { signal } = active.abort;

    try {
      await delay(20, signal);
      if (this.#active !== active || signal.aborted) return;

      const reasoningId = this.#startItem(active, {
        type: "reasoning",
        itemId: this.#nextItemId(),
        text: "",
      });
      await this.#streamText(active, reasoningId, [
        `Analyzing request (${scenario} scenario)... `,
        "Preparing deterministic Fake Smoke output.",
      ]);
      if (this.#active !== active || signal.aborted) return;
      this.#completeItem(active, reasoningId, { status: "succeeded" });

      if (scenario === "error") {
        await delay(25, signal);
        if (this.#active !== active || signal.aborted) return;
        this.#finishActive(active, {
          status: "failed",
          error: {
            code: "nativeFailure",
            message: "Simulated Fake Smoke error scenario",
            retryable: true,
          },
        });
        return;
      }

      if (scenario === "approval") {
        const introId = this.#startItem(active, {
          type: "agentMessage",
          itemId: this.#nextItemId(),
          text: "",
          phase: "commentary",
        });
        await this.#streamText(active, introId, [
          "Requesting confirmation before running the scripted smoke command.",
        ]);
        if (this.#active !== active || signal.aborted) return;
        this.#completeItem(active, introId, { status: "succeeded" });

        const response = await this.#askApproval(active, {
          title: "Approve scripted smoke command",
          description: "Run deterministic check command `echo fake-smoke-ok`",
        });
        if (this.#active !== active || signal.aborted || !response) return;

        const approved = response.type === "approval" && response.actionId !== "deny";
        if (approved) {
          const cmdId = this.#startItem(active, {
            type: "commandExecution",
            itemId: this.#nextItemId(),
            command: "echo fake-smoke-ok",
            cwd: this.cwd,
          });
          await delay(20, signal);
          if (this.#active !== active || signal.aborted) return;
          this.#appendCommandOutput(active, cmdId, "fake-smoke-ok\n");
          this.#completeItem(
            active,
            cmdId,
            { status: "succeeded" },
            { exitCode: 0, durationMs: 12 },
          );
        }

        const replyId = this.#startItem(active, {
          type: "agentMessage",
          itemId: this.#nextItemId(),
          text: "",
          phase: "final_answer",
        });
        await this.#streamText(
          active,
          replyId,
          approved
            ? [
                "Approval granted (`allowOnce`). ",
                "Executed `echo fake-smoke-ok` and verified the Fake Smoke turn completed cleanly.",
              ]
            : ["Approval denied. ", "Skipped command execution and completed cleanly."],
        );
        if (this.#active !== active || signal.aborted) return;
        this.#completeItem(active, replyId, { status: "succeeded" });
        this.#finishActive(active, { status: "succeeded" });
        return;
      }

      if (scenario === "question") {
        const response = await this.#askQuestion(active, {
          title: "Fake Smoke profile selection",
          questions: [
            {
              id: "profile",
              type: "choice",
              prompt: "Choose a scripted smoke output profile:",
              options: [
                { value: "quick", label: "Quick", description: "Short deterministic response" },
                { value: "detailed", label: "Detailed", description: "Verbose diagnostic output" },
              ],
              multiple: false,
              allowOther: true,
              optional: false,
            },
          ],
        });
        if (this.#active !== active || signal.aborted || !response) return;

        const chosen =
          response.type === "question" && !response.cancelled
            ? (response.answers?.profile ?? []).join(", ") || "quick"
            : "cancelled";
        const replyId = this.#startItem(active, {
          type: "agentMessage",
          itemId: this.#nextItemId(),
          text: "",
          phase: "final_answer",
        });
        await this.#streamText(active, replyId, [
          `Received question answer (${chosen}). `,
          "Fake Smoke question turn completed cleanly.",
        ]);
        if (this.#active !== active || signal.aborted) return;
        this.#completeItem(active, replyId, { status: "succeeded" });
        this.#finishActive(active, { status: "succeeded" });
        return;
      }

      if (scenario === "diff") {
        const cmdId = this.#startItem(active, {
          type: "commandExecution",
          itemId: this.#nextItemId(),
          command: "git status --short",
          cwd: this.cwd,
        });
        await delay(20, signal);
        if (this.#active !== active || signal.aborted) return;
        this.#appendCommandOutput(active, cmdId, " M smoke-check.txt\n");
        this.#completeItem(active, cmdId, { status: "succeeded" }, { exitCode: 0, durationMs: 14 });

        const toolId = this.#startItem(active, {
          type: "toolExecution",
          itemId: this.#nextItemId(),
          toolName: "inspect_workspace",
          arguments: { target: "smoke-check.txt" },
        });
        await delay(20, signal);
        if (this.#active !== active || signal.aborted) return;
        this.#replaceToolOutput(active, toolId, {
          content: [{ type: "text", text: "Verified smoke-check.txt (2 lines)" }],
        });
        this.#completeItem(active, toolId, { status: "succeeded" }, { durationMs: 10 });

        const fileChangeId = this.#startItem(active, {
          type: "fileChange",
          itemId: this.#nextItemId(),
          changes: [
            {
              path: "smoke-check.txt",
              kind: "update",
              unifiedDiff:
                "--- a/smoke-check.txt\n+++ b/smoke-check.txt\n@@ -1 +1,2 @@\n baseline\n+fake-smoke verified\n",
            },
          ],
        });
        this.#completeItem(active, fileChangeId, { status: "succeeded" });

        const replyId = this.#startItem(active, {
          type: "agentMessage",
          itemId: this.#nextItemId(),
          text: "",
          phase: "final_answer",
        });
        await this.#streamText(active, replyId, [
          "Completed command, tool, and file-change inspection. ",
          "All Fake Smoke diff/tool items rendered cleanly.",
        ]);
        if (this.#active !== active || signal.aborted) return;
        this.#completeItem(active, replyId, { status: "succeeded" });
        this.#finishActive(active, { status: "succeeded" });
        return;
      }

      // Default scenario: streaming reply echoing prompt.
      const replyId = this.#startItem(active, {
        type: "agentMessage",
        itemId: this.#nextItemId(),
        text: "",
        phase: "final_answer",
      });
      await this.#streamText(active, replyId, [
        "Fake Smoke ready. ",
        `Echo: ${prompt.trim().slice(0, 200)}`,
      ]);
      if (this.#active !== active || signal.aborted) return;
      this.#completeItem(active, replyId, { status: "succeeded" });
      this.#finishActive(active, { status: "succeeded" });
    } catch (error) {
      if (this.#active !== active) return;
      this.#finishActive(active, {
        status: "failed",
        error: {
          code: "internalError",
          message: error instanceof Error ? error.message : String(error),
          retryable: false,
        },
      });
    }
  }

  async #streamText(active, itemId, chunks) {
    for (const chunk of chunks) {
      await delay(20, active.abort.signal);
      if (this.#active !== active || active.abort.signal.aborted) return;
      const item = active.items.get(itemId);
      if (!item) return;
      active.items.set(itemId, { ...item, text: `${item.text ?? ""}${chunk}` });
      this.#emitEvent({
        type: "item.updated",
        turnId: active.turnId,
        itemId,
        update: { type: "text.append", text: chunk },
      });
    }
  }

  #startItem(active, item) {
    active.items.set(item.itemId, item);
    this.#emitEvent({ type: "item.started", turnId: active.turnId, item: clone(item) });
    return item.itemId;
  }

  #appendCommandOutput(active, itemId, text) {
    const item = active.items.get(itemId);
    if (!item) return;
    active.items.set(itemId, { ...item, output: `${item.output ?? ""}${text}` });
    this.#emitEvent({
      type: "item.updated",
      turnId: active.turnId,
      itemId,
      update: { type: "output.append", text },
    });
  }

  #replaceToolOutput(active, itemId, output) {
    const item = active.items.get(itemId);
    if (!item) return;
    active.items.set(itemId, { ...item, output: clone(output) });
    this.#emitEvent({
      type: "item.updated",
      turnId: active.turnId,
      itemId,
      update: { type: "output.replace", output: clone(output) },
    });
  }

  #completeItem(active, itemId, outcome, extraFields = undefined) {
    const item = active.items.get(itemId);
    if (!item) return;
    active.items.delete(itemId);
    const finalized = extraFields ? { ...item, ...extraFields } : item;
    const snapshot = { item: clone(finalized), outcome: clone(outcome) };
    active.completedItems.push(snapshot);
    this.#emitEvent({
      type: "item.completed",
      turnId: active.turnId,
      snapshot,
    });
  }

  #askApproval(active, { title, description }) {
    const interactionId = this.#nextInteractionId();
    const interaction = {
      type: "approval",
      interactionId,
      turnId: active.turnId,
      title,
      ...(description ? { description } : {}),
      subject: { type: "nativeAction" },
      actions: [
        { id: "allowOnce", label: "Allow once", effect: "allowOnce" },
        { id: "deny", label: "Deny", effect: "deny" },
      ],
    };
    return this.#awaitInteraction(active, interaction);
  }

  #askQuestion(active, { title, questions }) {
    const interactionId = this.#nextInteractionId();
    const interaction = {
      type: "question",
      interactionId,
      turnId: active.turnId,
      ...(title ? { title } : {}),
      questions,
    };
    return this.#awaitInteraction(active, interaction);
  }

  #awaitInteraction(active, interaction) {
    return new Promise((resolve) => {
      active.interactions.set(interaction.interactionId, { resolve });
      this.#channel.emit({ kind: "interaction", interaction });
    });
  }

  #finishActive(active, outcome) {
    if (this.#active !== active) return;
    this.#active = null;

    for (const [interactionId, pending] of active.interactions.entries()) {
      this.#emitEvent({
        type: "interaction.closed",
        interactionId,
        turnId: active.turnId,
        reason: "cancelled",
      });
      pending.resolve(null);
    }
    active.interactions.clear();

    for (const item of [...active.items.values()].reverse()) {
      active.items.delete(item.itemId);
      const snapshot = { item: clone(item), outcome: clone(outcome) };
      active.completedItems.push(snapshot);
      this.#emitEvent({ type: "item.completed", turnId: active.turnId, snapshot });
    }

    this.#turnSeq += 1;
    const nativeSessionId = this.#state.nativeRef.nativeSessionId;
    const nativeTurnRef = {
      harnessId: this.harnessId,
      nativeSessionId,
      nativeTurnKey: `fake-smoke-turn-${this.#turnSeq}`,
      formatVersion: 1,
    };
    const checkpoint = {
      harnessId: this.harnessId,
      nativeSessionId,
      checkpointId: `fake-smoke-cp-${this.#turnSeq}`,
      formatVersion: 1,
    };
    this.#turns.push({
      nativeTurnRef,
      checkpoint,
      input: clone(active.input),
      items: clone(active.completedItems),
      outcome: clone(outcome),
      model: clone(this.#state.effectiveModel),
      startedAtMs: active.startedAtMs,
      completedAtMs: Date.now(),
    });
    this.#emitEvent({
      type: "turn.completed",
      turnId: active.turnId,
      nativeTurnRef,
      outcome: { ...clone(outcome), checkpoint },
    });
  }

  #emitEvent(event) {
    this.#channel.emit({ kind: "event", event });
  }

  #nextItemId() {
    this.#itemSeq += 1;
    return `fake-smoke-item-${this.#itemSeq}`;
  }

  #nextInteractionId() {
    this.#interactionSeq += 1;
    return `fake-smoke-interaction-${this.#interactionSeq}`;
  }
}

export function createHarnessAdapter() {
  let closed = false;
  const sessions = new Map();

  function createSession(cwd, model, thinkingOptionId, permissionModeId, turns = []) {
    const nativeSessionId = `fake-smoke-session-${randomUUID()}`;
    for (const turn of turns) {
      turn.nativeTurnRef.nativeSessionId = nativeSessionId;
      turn.checkpoint.nativeSessionId = nativeSessionId;
    }
    const session = new FakeSmokeSession({
      harnessId: HARNESS_ID,
      nativeRef: {
        harnessId: HARNESS_ID,
        nativeSessionId,
        formatVersion: 1,
      },
      cwd,
      model,
      thinkingOptionId,
      permissionModeId,
      turns,
    });
    sessions.set(nativeSessionId, session);
    return session;
  }

  return {
    harnessId: HARNESS_ID,

    async inspect() {
      if (closed) {
        return {
          status: "unavailable",
          error: {
            code: "invalidState",
            message: "Fake Smoke adapter is closed",
            retryable: false,
          },
        };
      }
      return {
        status: "ready",
        catalog: clone(MODEL_CATALOG),
        permissionModes: clone(PERMISSION_MODES),
        capabilities: clone(SESSION_CAPABILITIES),
      };
    },

    async open(input) {
      if (closed) {
        return {
          ok: false,
          error: {
            code: "invalidState",
            message: "Fake Smoke adapter is closed",
            retryable: false,
          },
        };
      }
      if (!input.cwd || input.cwd.length === 0) {
        return {
          ok: false,
          error: {
            code: "invalidRequest",
            message: "Fake Smoke adapter requires a non-empty cwd",
            retryable: false,
          },
        };
      }

      if (input.kind === "create") {
        return {
          ok: true,
          value: createSession(
            input.cwd,
            input.model,
            input.thinkingOptionId,
            input.permissionModeId,
          ),
        };
      }

      const sourceRef = input.kind === "resume" ? input.nativeRef : input.sourceRef;
      const existing = sessions.get(sourceRef.nativeSessionId);
      if (!existing) {
        return {
          ok: false,
          error: {
            code: "sessionNotFound",
            message: `Fake Smoke session not found: ${sourceRef.nativeSessionId}`,
            retryable: false,
          },
        };
      }

      if (input.kind === "resume") {
        const session = existing.resume();
        sessions.set(sourceRef.nativeSessionId, session);
        return { ok: true, value: session };
      }

      const history = existing.persistedTurns();
      if (input.kind === "rollbackLastTurn") {
        if (history.length === 0) {
          return {
            ok: false,
            error: {
              code: "invalidState",
              message: "Fake Smoke session has no turn to roll back",
              retryable: false,
            },
          };
        }
        return {
          ok: true,
          value: createSession(
            input.cwd,
            input.model ?? existing.state.effectiveModel,
            input.thinkingOptionId ?? existing.state.effectiveThinkingOptionId,
            input.permissionModeId ?? existing.state.effectivePermissionModeId,
            history.slice(0, -1),
          ),
        };
      }

      const checkpointIndex = history.findIndex(
        (turn) =>
          input.checkpoint.harnessId === HARNESS_ID &&
          input.checkpoint.nativeSessionId === sourceRef.nativeSessionId &&
          turn.checkpoint.checkpointId === input.checkpoint.checkpointId,
      );
      if (checkpointIndex < 0) {
        return {
          ok: false,
          error: {
            code: "checkpointNotFound",
            message: "Fake Smoke checkpoint was not found",
            retryable: false,
          },
        };
      }
      return {
        ok: true,
        value: createSession(
          input.cwd,
          existing.state.effectiveModel,
          existing.state.effectiveThinkingOptionId,
          existing.state.effectivePermissionModeId,
          history.slice(0, checkpointIndex + 1),
        ),
      };
    },

    async close() {
      if (closed) return;
      closed = true;
      await Promise.all([...sessions.values()].map((session) => session.close()));
      sessions.clear();
    },
  };
}
