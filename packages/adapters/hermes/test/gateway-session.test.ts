import { describe, it, expect, vi } from "vitest";
import type {
  HarnessOutput,
  HostQuestionResponse,
  HostQuestionInteraction,
} from "@codexhost/harness-adapter";
import {
  hostTurnIdSchema,
  nativeSessionRefSchema,
  threadUsageSnapshotSchema,
} from "@codexhost/shared-contracts";
import { HermesGatewayTransport, type GatewayRecord } from "../src/gateway-transport.js";
import { HERMES_SURFACE_GUIDANCE } from "../src/gateway-delegation.js";
import { HermesGatewaySessionTransport } from "../src/gateway-session-transport.js";
import { HermesSession } from "../src/hermes-session.js";
import { projectGatewayUsage } from "../src/hermes-usage.js";
import type { HermesTransportEvent } from "../src/hermes-transport.js";

function fixture() {
  const raw = new HermesGatewayTransport("unused", process.cwd(), {});
  const info = { model: "test", provider: "custom", yolo: false };
  // Canonical create receipts carry revision/execution_generation; the session
  // transport needs them for the revision-fenced session.mutate model switch.
  const bridge = new HermesGatewaySessionTransport(raw, "runtime", "native", info, {
    revision: 0,
    generation: 0,
  });
  const request = vi.spyOn(raw, "request").mockImplementation(async (method, params) => {
    if (method === "complete.slash") return { items: [] };
    if (method === "commands.catalog")
      return { pairs: [], commands: {}, categories: [], skills: {} };
    if (method === "config.get") return { value: "low" };
    if (method === "prompt.submit") return { status: "queued", admission_id: "fixture-admission" };
    if (method === "slash.exec") return { output: "Native command output" };
    if (method === "session.compress")
      return { status: "compressed", summary: { noop: true, note: "Nothing to compress" } };
    if (method === "session.mutate") {
      if (params.operation === "compress") {
        return {
          session_id: params.session_id,
          operation: "compress",
          status: "noop",
          summary: { noop: true, note: "Nothing to compress" },
        };
      }
      const payload = (params.payload ?? {}) as { model?: string; provider?: string };
      return {
        session_id: params.session_id,
        revision: 1,
        execution_generation: 0,
        operation: params.operation,
        model: payload.model ?? "",
      };
    }
    if (method === "config.set") {
      raw.onEvent({
        type: "session.info",
        session_id: "runtime",
        payload: { ...info, yolo: params.value === "on" },
      });
      return { value: params.key === "yolo" ? (params.value === "on" ? "1" : "0") : params.value };
    }
    return {};
  });
  const respond = vi.spyOn(raw, "respond").mockImplementation(() => {});
  const reject = vi.spyOn(raw, "rejectRequest").mockImplementation(() => {});
  const close = vi.spyOn(raw, "close").mockResolvedValue();
  const emit = (type: string, payload: GatewayRecord = {}) =>
    raw.onEvent({ type, session_id: "runtime", admission_id: "fixture-admission", payload });
  return { raw, bridge, request, respond, reject, close, emit };
}
const pause = () => new Promise<void>((resolve) => setImmediate(resolve));
function makeSession(f: ReturnType<typeof fixture>) {
  vi.spyOn(f.bridge, "readNativeSnapshot").mockResolvedValue({ turns: [] });
  return new HermesSession({
    nativeRef: nativeSessionRefSchema.parse({
      harnessId: "hermes",
      nativeSessionId: "native",
      formatVersion: 1,
    }),
    transport: f.bridge,
    open: {
      sessionId: "native",
      session: {
        sessionId: "native",
        models: null,
        modes: null,
        thinkingOptions: [{ id: "low" as never, label: "low" }],
      },
    },
    onSettle: () => {},
  });
}
async function outputsUntilComplete(
  session: HermesSession,
  onQuestion?: (question: HostQuestionInteraction) => Promise<void>,
): Promise<HarnessOutput[]> {
  const outputs: HarnessOutput[] = [];
  for await (const output of session.outputs) {
    outputs.push(output);
    if (output.kind === "interaction" && output.interaction.type === "question")
      await onQuestion?.(output.interaction);
    if (output.kind !== "event") continue;
    if (output.event.type === "turn.completed") return outputs;
  }
  return outputs;
}

describe("Hermes gateway native interactions", () => {
  it("validates Host answers, preserves commas in native multi-select and rejects duplicate replies", async () => {
    const f = fixture();
    const s = makeSession(f);
    let question: HostQuestionInteraction | undefined;
    const outputs = outputsUntilComplete(s, async (interaction) => {
      question = interaction;
      const id = interaction.interactionId;
      const invalid = await s.execute({
        type: "interaction.respond",
        interactionId: id,
        response: { type: "question", answers: {} },
      });
      expect(invalid.ok).toBe(false);
      const response: HostQuestionResponse = {
        type: "question",
        answers: { pick: ["A, B", "C"], text: ["hello"] },
      };
      expect(
        (await s.execute({ type: "interaction.respond", interactionId: id, response })).ok,
      ).toBe(true);
      expect(
        (await s.execute({ type: "interaction.respond", interactionId: id, response })).ok,
      ).toBe(false);
    });
    await s.execute({
      type: "turn.start",
      turnId: hostTurnIdSchema.parse("t"),
      input: [{ type: "text", text: "go" }],
    });
    await pause();
    f.raw.onRequest("q", "clarify", {
      session_id: "runtime",
      questions: [
        { qid: "pick", question: "Choose", choices: ["A, B", "C"], multi_select: true },
        { qid: "text", question: "Explain" },
      ],
    });
    await pause();
    expect(question?.questions).toHaveLength(2);
    expect(f.respond).toHaveBeenCalledWith("q", {
      answers: { pick: '["A, B","C"]', text: "hello" },
    });
    f.emit("message.complete", { text: "done", status: "complete" });
    await outputs;
    await s.close();
  });
  it("expires a native question without replying late, then keeps a new turn isolated", async () => {
    const f = fixture();
    const s = makeSession(f);
    let interaction: HostQuestionInteraction | undefined;
    const outputs = outputsUntilComplete(s, async (q) => {
      interaction = q;
    });
    await s.execute({
      type: "turn.start",
      turnId: hostTurnIdSchema.parse("t"),
      input: [{ type: "text", text: "go" }],
    });
    await pause();
    f.raw.onRequest("q", "clarify", { session_id: "runtime", question: "Continue?" });
    await pause();
    f.emit("request.cancel", { id: "q", reason: "timeout" });
    await pause();
    expect(f.respond).not.toHaveBeenCalled();
    if (!interaction) throw new Error("Missing pending interaction");
    expect(
      (
        await s.execute({
          type: "interaction.respond",
          interactionId: interaction.interactionId,
          response: { type: "question", answers: { answer: ["late"] } },
        })
      ).ok,
    ).toBe(false);
    f.emit("message.complete", { text: "done", status: "complete" });
    expect(
      (await outputs).some(
        (o) =>
          o.kind === "event" &&
          o.event.type === "interaction.closed" &&
          o.event.reason === "expired",
      ),
    ).toBe(true);
    await s.close();
    f.emit("message.delta", { text: "late" });
    // The bridge outlives the session (adapter warm pool owns it); a settled
    // session must not tear the pipe down.
    expect(f.close).not.toHaveBeenCalled();
  });
  it("preserves all native approval scopes", async () => {
    const f = fixture();
    const active = f.bridge.runTurn(
      "go",
      () => {},
      async (request) => {
        expect(request.options.map((o) => o.id)).toEqual(["once", "session", "always", "deny"]);
        expect(request.options.find((o) => o.id === "session")?.effect).toBe("allowForSession");
        return "session";
      },
    );
    await pause();
    f.raw.onRequest("a", "approval", {
      session_id: "runtime",
      choices: ["once", "session", "always", "deny"],
      command: "rm file",
    });
    await pause();
    expect(f.respond).toHaveBeenCalledWith("a", { choice: "session" });
    f.emit("message.complete", { status: "complete" });
    await active;
  });
  it("requires native confirmation for thinking, model and effective approvals", async () => {
    const f = fixture();
    await expect(f.bridge.setThinking("low")).resolves.toBe("low");
    f.request.mockResolvedValue({ value: "different" });
    await expect(f.bridge.setThinking("high")).rejects.toThrow("confirm");
    // The canonical model switch confirms through the session.mutate receipt;
    // a receipt that did not carry the requested pick must fail the switch.
    f.request.mockImplementation(async (method, params) =>
      method === "session.mutate"
        ? {
            session_id: params.session_id,
            revision: 1,
            execution_generation: 0,
            operation: "model",
            model: "not-the-requested-model",
            provider: "",
          }
        : { value: "different" },
    );
    await expect(f.bridge.setModel("custom:another")).rejects.toThrow("confirm");
    // The approval mode is confirmed by the config.set reply; a mismatching
    // effective value must fail the switch.
    f.request.mockResolvedValue({ value: "1" });
    await expect(f.bridge.setPermissionMode("default")).rejects.toThrow("effective approval");
  });
  it("rejects a named endpoint receipt with the requested model under a different provider", async () => {
    const f = fixture();
    f.request.mockResolvedValueOnce({ model: "example/model:tag", provider: "relay-a" });
    await expect(
      f.bridge.setModel("relay-b:example/model:tag", {
        model: "example/model:tag",
        provider: "relay-b",
      }),
    ).rejects.toThrow("did not confirm the requested Model");
  });
  it("sends a qualified model ID unchanged when there is no explicit route", async () => {
    const f = fixture();
    await expect(f.bridge.setModel("custom:omniroute:omni/turbo")).resolves.toBeUndefined();
    expect(f.request).toHaveBeenCalledWith("session.mutate", {
      session_id: "runtime",
      request_id: expect.any(String),
      expected_revision: 0,
      expected_generation: 0,
      operation: "model",
      payload: { model: "custom:omniroute:omni/turbo" },
    });
  });
  it("keeps a bare model identifier unchanged for the model switch", async () => {
    const f = fixture();
    await f.bridge.setModel("gpt-5");
    expect(f.request).toHaveBeenCalledWith(
      "session.mutate",
      expect.objectContaining({ payload: { model: "gpt-5" } }),
    );
  });
  it("reads the latest revision and generation after awaiting model route resolution", async () => {
    const raw = new HermesGatewayTransport("unused", process.cwd(), {});
    let resolveRoute!: (selection: { model: string; provider: string }) => void;
    const bridge = new HermesGatewaySessionTransport(
      raw,
      "runtime",
      "native",
      { model: "test", provider: "custom", yolo: false },
      { revision: 0, generation: 0 },
      null,
      () =>
        new Promise((resolve) => {
          resolveRoute = resolve;
        }),
    );
    const request = vi.spyOn(raw, "request").mockImplementation(async (method, params) => {
      if (method === "session.mutate") {
        if (params.expected_revision !== 3 || params.expected_generation !== 2)
          throw new Error("stale session revision");
        const payload = params.payload as { model: string; provider?: string };
        return {
          session_id: params.session_id,
          revision: 4,
          execution_generation: 2,
          operation: params.operation,
          model: payload.model,
          provider: payload.provider,
        };
      }
      return {};
    });

    const switching = bridge.setModel("relay-b:example/model:tag");
    await pause();
    raw.onEvent({
      type: "session.info",
      session_id: "runtime",
      payload: { model: "test", provider: "custom", revision: 3, execution_generation: 2 },
    });
    resolveRoute({ model: "example/model:tag", provider: "relay-b" });

    await expect(switching).resolves.toBeUndefined();
    expect(request).toHaveBeenCalledWith(
      "session.mutate",
      expect.objectContaining({
        expected_revision: 3,
        expected_generation: 2,
        operation: "model",
        payload: { model: "example/model:tag", provider: "relay-b" },
      }),
    );
  });
});

describe("Hermes gateway native turn projection", () => {
  it.each([
    ["complete", { status: "succeeded" }],
    ["interrupted", { status: "cancelled" }],
    ["error", { status: "failed", error: { message: "native execution failed" } }],
  ])("preserves a native %s result when reading history fails", async (status, outcome) => {
    const f = fixture();
    const session = makeSession(f);
    vi.mocked(f.bridge.readNativeSnapshot).mockRejectedValueOnce(
      new Error("Hermes history operation timed out"),
    );
    const completed = outputsUntilComplete(session);
    await session.execute({
      type: "turn.start",
      turnId: hostTurnIdSchema.parse("history-timeout"),
      input: [{ type: "text", text: "go" }],
    });
    await pause();
    f.emit("message.complete", { status, text: "reply", error: "native execution failed" });
    const outputs = await completed;
    const terminal = outputs.at(-1);
    expect(terminal).toMatchObject({ kind: "event", event: { type: "turn.completed", outcome } });
    const submissions = f.request.mock.calls.filter(([method]) => method === "prompt.submit");
    expect(submissions).toHaveLength(1);
    if (status !== "interrupted") {
      expect(terminal).toMatchObject({
        event: { identityPending: { submissionId: submissions[0]![1].submission_id } },
      });
      expect(terminal).not.toHaveProperty("event.nativeTurnRef");
    }
    if (status === "complete") {
      expect(outputs).toContainEqual(
        expect.objectContaining({
          event: expect.objectContaining({
            type: "item.completed",
            snapshot: expect.objectContaining({
              item: expect.objectContaining({ text: "reply", phase: "final_answer" }),
            }),
          }),
        }),
      );
    }
    await session.close();
  });

  it.each([false, true])(
    "submits before reading history without binding a neighbouring turn (native receipt: %s)",
    async (withReceipt) => {
      const f = fixture();
      const session = makeSession(f);
      const snapshot = (nativeTurnKey: string) => ({
        nativeTurnRef: {
          harnessId: session.harnessId,
          nativeSessionId: "native",
          nativeTurnKey,
          formatVersion: 1 as const,
        },
        input: [{ type: "text" as const, text: "go" }],
        items: [],
        outcome: { status: "succeeded" as const },
      });
      vi.mocked(f.bridge.readNativeSnapshot).mockResolvedValue({
        turns: [snapshot("10"), snapshot("11"), snapshot("12")],
      });
      const completed = outputsUntilComplete(session);
      await session.execute({
        type: "turn.start",
        turnId: hostTurnIdSchema.parse("unreadable-baseline"),
        input: [{ type: "text", text: "go" }],
      });
      await pause();
      expect(f.request).toHaveBeenCalledWith(
        "prompt.submit",
        expect.objectContaining({ text: "go" }),
      );
      expect(f.bridge.readNativeSnapshot).not.toHaveBeenCalled();
      f.emit("message.complete", {
        status: "complete",
        text: "reply",
        ...(withReceipt ? { persisted_turn: { user_row_id: 11, complete: true } } : {}),
      });
      const terminal = (await completed).at(-1);
      expect(terminal).toMatchObject({
        event: {
          type: "turn.completed",
          outcome: { status: "succeeded" },
          ...(withReceipt
            ? { nativeTurnRef: snapshot("11").nativeTurnRef }
            : { identityPending: { submissionId: expect.any(String) } }),
        },
      });
      if (!withReceipt) expect(terminal).not.toHaveProperty("event.nativeTurnRef");
      await session.close();
    },
  );

  it.each([false, true])(
    "uses a complete native receipt when the history read times out: %s",
    async (complete) => {
      const f = fixture();
      const session = makeSession(f);
      vi.mocked(f.bridge.readNativeSnapshot).mockRejectedValueOnce(
        new Error("Hermes history operation timed out"),
      );
      const completed = outputsUntilComplete(session);
      await session.execute({
        type: "turn.start",
        turnId: hostTurnIdSchema.parse("receipt-only"),
        input: [{ type: "text", text: "go" }],
      });
      await pause();
      f.emit("message.complete", {
        status: "complete",
        text: "reply",
        persisted_turn: { user_row_id: 11, complete },
      });
      const terminal = (await completed).at(-1);
      expect(terminal).toMatchObject({
        event: {
          type: "turn.completed",
          outcome: { status: "succeeded" },
          ...(complete
            ? { nativeTurnRef: { nativeTurnKey: "11" } }
            : { identityPending: { submissionId: expect.any(String) } }),
        },
      });
      await session.close();
    },
  );

  it.each(["receipt", "submission", "ambiguous submission"])(
    "keeps a persisted failed turn bound by %s",
    async (identity) => {
      const f = fixture();
      const session = makeSession(f);
      const completed = outputsUntilComplete(session);
      const turnId = hostTurnIdSchema.parse("persisted-failure");
      await session.execute({ type: "turn.start", turnId, input: [{ type: "text", text: "go" }] });
      await pause();
      const submit = f.request.mock.calls.find(([method]) => method === "prompt.submit");
      const submissionId = submit?.[1].submission_id;
      expect(submissionId).toEqual(expect.any(String));
      const snapshot = (id: string, key: string) => ({
        nativeTurnRef: {
          harnessId: session.harnessId,
          nativeSessionId: "native",
          nativeTurnKey: key,
          formatVersion: 1 as const,
        },
        submissionId: id,
        input: [{ type: "text" as const, text: "go" }],
        items: [],
        outcome: { status: "unknown" as const, reason: "stored" },
      });
      if (identity === "receipt")
        vi.mocked(f.bridge.readNativeSnapshot).mockRejectedValueOnce(
          new Error("History unavailable"),
        );
      else
        vi.mocked(f.bridge.readNativeSnapshot).mockResolvedValueOnce({
          turns: [
            snapshot(String(submissionId), "11"),
            snapshot(
              identity === "ambiguous submission" ? String(submissionId) : "another-submission",
              "12",
            ),
          ],
        });
      f.emit("message.complete", {
        status: "error",
        error: "native execution failed",
        ...(identity === "receipt" ? { persisted_turn: { user_row_id: 11, complete: true } } : {}),
      });
      const terminal = (await completed).at(-1);
      expect(terminal).toMatchObject({
        event: {
          type: "turn.completed",
          turnId,
          ...(identity === "ambiguous submission"
            ? { identityPending: { submissionId } }
            : { nativeTurnRef: { nativeTurnKey: "11" } }),
          outcome: { status: "failed", error: { message: "native execution failed" } },
        },
      });
      if (identity === "ambiguous submission")
        expect(terminal).not.toHaveProperty("event.nativeTurnRef");
      await session.close();
    },
  );

  it("does not interrupt a settled native turn while reading its history", async () => {
    const f = fixture();
    const session = makeSession(f);
    const baseline =
      Promise.withResolvers<Awaited<ReturnType<typeof f.bridge.readNativeSnapshot>>>();
    vi.mocked(f.bridge.readNativeSnapshot).mockReturnValueOnce(baseline.promise);
    const completed = outputsUntilComplete(session);
    const turnId = hostTurnIdSchema.parse("cancel-while-reading");
    await session.execute({ type: "turn.start", turnId, input: [{ type: "text", text: "go" }] });
    await pause();
    f.emit("message.complete", { status: "complete", text: "reply" });
    await pause();
    await expect(session.execute({ type: "turn.cancel", turnId })).resolves.toMatchObject({
      ok: false,
    });
    baseline.reject(new Error("Hermes history operation timed out"));
    await pause();
    const terminal = (await completed).at(-1);
    expect(terminal).toMatchObject({
      event: { type: "turn.completed", outcome: { status: "succeeded" } },
    });
    expect(f.request.mock.calls.some(([method]) => method === "session.interrupt")).toBe(false);
    await session.close();
  });

  it.each(["/help extra", "//help", "/compressx", "//compress", "/context\nextra"])(
    "preserves native history identity for ordinary slash prompt %j",
    async (text) => {
      const f = fixture();
      const session = makeSession(f);
      const nativeTurnRef = {
        harnessId: session.harnessId,
        nativeSessionId: "native",
        nativeTurnKey: "11",
        formatVersion: 1 as const,
      };
      vi.mocked(f.bridge.readNativeSnapshot).mockResolvedValueOnce({
        turns: [
          {
            nativeTurnRef,
            input: [{ type: "text", text }],
            items: [],
            outcome: { status: "succeeded" },
          },
        ],
      });
      const completed = outputsUntilComplete(session);
      await session.execute({
        type: "turn.start",
        turnId: hostTurnIdSchema.parse("slash-prompt"),
        input: [{ type: "text", text }],
      });
      await pause();
      expect(f.request).toHaveBeenCalledWith(
        "prompt.submit",
        expect.objectContaining({ session_id: "runtime", text }),
      );
      f.emit("message.complete", {
        status: "complete",
        text: "reply",
        persisted_turn: { user_row_id: 11, complete: true },
      });
      const outputs = await completed;
      expect(
        outputs.find((o) => o.kind === "event" && o.event.type === "turn.completed"),
      ).toMatchObject({ event: { nativeTurnRef, outcome: { status: "succeeded" } } });
      expect(
        outputs.some(
          (o) =>
            o.kind === "event" &&
            o.event.type === "item.started" &&
            o.event.item.type === "contextCompaction",
        ),
      ).toBe(false);
      await session.close();
    },
  );
  it.each(["/help", " /HELP ", "/tools", "/context", "/version", "/compress focus"])(
    "keeps dispatched native command %j outside chat history",
    async (text) => {
      const f = fixture();
      const session = makeSession(f);
      const completed = outputsUntilComplete(session);
      await session.execute({
        type: "turn.start",
        turnId: hostTurnIdSchema.parse("slash-command"),
        input: [{ type: "text", text }],
      });
      const outputs = await completed;
      const terminal = outputs.find((o) => o.kind === "event" && o.event.type === "turn.completed");
      expect(terminal).toMatchObject({ event: { outcome: { status: "succeeded" } } });
      if (terminal?.kind === "event" && terminal.event.type === "turn.completed")
        expect(terminal.event.nativeTurnRef).toBeUndefined();
      expect(f.request.mock.calls.some(([method]) => method === "prompt.submit")).toBe(false);
      expect(f.bridge.readNativeSnapshot).not.toHaveBeenCalled();
      await session.close();
    },
  );
  it("marks the live final answer before terminal reasoning completion without requiring history reload", async () => {
    const f = fixture();
    const s = makeSession(f);
    const checkpoint = {
      harnessId: "hermes" as never,
      nativeSessionId: "native",
      checkpointId: "1",
      formatVersion: 1 as const,
    };
    vi.mocked(f.bridge.readNativeSnapshot).mockResolvedValue({
      turns: [
        {
          nativeTurnRef: {
            harnessId: "hermes" as never,
            nativeSessionId: "native",
            nativeTurnKey: "1",
            formatVersion: 1,
          },
          checkpoint,
          input: [{ type: "text", text: "go" }],
          items: [],
          outcome: { status: "unknown", reason: "native" },
        },
      ],
    });
    const completed = outputsUntilComplete(s);
    await s.execute({
      type: "turn.start",
      turnId: hostTurnIdSchema.parse("final-phase"),
      input: [{ type: "text", text: "go" }],
    });
    await pause();
    f.emit("message.delta", { text: "The answer." });
    f.emit("message.complete", {
      text: "The answer.",
      reasoning: "Late native reasoning",
      status: "complete",
      persisted_turn: { user_row_id: 1, complete: true },
    });
    const outputs = await completed;
    const items = outputs.flatMap((o) =>
      o.kind === "event" && o.event.type === "item.completed" ? [o.event.snapshot.item] : [],
    );
    expect(items).toMatchObject([
      { type: "agentMessage", text: "The answer.", phase: "final_answer" },
      { type: "reasoning", text: "Late native reasoning" },
    ]);
    expect(outputs.at(-1)).toMatchObject({
      kind: "event",
      event: { type: "turn.completed", outcome: { checkpoint } },
    });
    await s.close();
  });

  it.each(["interrupted", "error"])(
    "does not mark partial output as a final answer after %s",
    async (status) => {
      const f = fixture();
      const s = makeSession(f);
      const completed = outputsUntilComplete(s);
      await s.execute({
        type: "turn.start",
        turnId: hostTurnIdSchema.parse(`partial-${status}`),
        input: [{ type: "text", text: "go" }],
      });
      await pause();
      f.emit("message.delta", { text: "Partial answer." });
      f.emit("message.complete", {
        text: "Partial answer.",
        reasoning: "Late reasoning",
        status,
        error: "native failure",
      });
      const outputs = await completed;
      const answer = outputs.find(
        (o) =>
          o.kind === "event" &&
          o.event.type === "item.completed" &&
          o.event.snapshot.item.type === "agentMessage",
      );
      expect(answer).toMatchObject({ event: { snapshot: { item: { text: "Partial answer." } } } });
      if (answer?.kind === "event" && answer.event.type === "item.completed")
        expect(answer.event.snapshot.item).not.toHaveProperty("phase");
      await s.close();
    },
  );

  it("preserves complete tool output, native rendered diff and terminal reasoning/usage", async () => {
    const f = fixture();
    const events: HermesTransportEvent[] = [];
    const active = f.bridge.runTurn(
      "go",
      (e) => events.push(e),
      async () => null,
    );
    await pause();
    f.emit("message.delta", { text: "hello" });
    f.emit("tool.complete", {
      tool_id: "edit",
      name: "patch",
      args: { path: "a.ts" },
      summary: "preview",
      result: { output: "full ".repeat(500) },
      inline_diff:
        "  ┊ review diff\n\u001b[31ma/a.ts → b/a.ts\u001b[0m\n@@ -1 +1 @@\n-before\n+after",
    });
    f.emit("message.complete", {
      text: "hello",
      status: "complete",
      reasoning: "native thinking",
      usage: { input: 10, output: 5, total: 15, reasoning: 2, context_used: 12, context_max: 100 },
    });
    expect(await active).toMatchObject({ usage: { inputTokens: 10, reasoningOutputTokens: 2 } });
    expect(events.filter((e) => e.type === "agent.text")).toEqual([
      { type: "agent.text", text: "hello" },
    ]);
    expect(events).toContainEqual({ type: "agent.thought", text: "native thinking" });
    expect(events.find((e) => e.type === "tool.update")).toMatchObject({
      update: {
        content: [
          { type: "content", content: { text: JSON.stringify({ output: "full ".repeat(500) }) } },
          { type: "diff", path: "a.ts", oldText: "before", newText: "after" },
        ],
      },
    });
    expect(events.some((e) => e.type === "tool.call")).toBe(true);
  });
  it("keeps hunk body arrows and header-like text inside the real file", async () => {
    const f = fixture();
    const events: HermesTransportEvent[] = [];
    const active = f.bridge.runTurn(
      "go",
      (e) => events.push(e),
      async () => null,
    );
    await pause();
    f.emit("tool.complete", {
      tool_id: "edit",
      name: "patch",
      result: { success: true },
      inline_diff:
        "a/a.ts → b/a.ts\n@@ -0,0 +1,3 @@\n+++ foo\n+old → new\n+--- source\n@@ -8 +11 @@\n-previous → line\n+next line\na/b.ts → b/b.ts\n@@ -1 +1 @@\n-old\n+new",
    });
    f.emit("message.complete", { status: "complete" });
    await active;
    const update = events.find((e) => e.type === "tool.update");
    expect(update).toMatchObject({
      update: {
        content: [
          { type: "content" },
          {
            type: "diff",
            path: "a.ts",
            oldText: "previous → line",
            newText: "++ foo\nold → new\n--- source\nnext line",
          },
          { type: "diff", path: "b.ts", oldText: "old", newText: "new" },
        ],
      },
    });
  });
  it("waits for native terminal cancellation and faults on pending compression", async () => {
    const f = fixture();
    let settled = false;
    const active = f.bridge
      .runTurn(
        "go",
        () => {},
        async () => null,
      )
      .then((r) => {
        settled = true;
        return r;
      });
    await pause();
    await f.bridge.cancel();
    expect(settled).toBe(false);
    f.emit("message.complete", { status: "interrupted" });
    expect(await active).toMatchObject({ stopReason: "cancelled" });
    f.request.mockResolvedValue({ status: "pending" });
    const fault = vi.fn();
    f.bridge.onFault = fault;
    await expect(
      f.bridge.runTurn(
        "/compress",
        () => {},
        async () => null,
      ),
    ).rejects.toThrow("pending");
    expect(fault).toHaveBeenCalledOnce();
    expect(f.close).toHaveBeenCalledOnce();
    await expect(
      f.bridge.runTurn(
        "later",
        () => {},
        async () => null,
      ),
    ).rejects.toThrow("unavailable");
  });
  it.each([
    [{ status: "preview", lines: ["Preview only"] }, undefined, "cancelled"],
    [{ status: "noop", message: "Nothing to compress" }, "noop", "cancelled"],
    [
      { compressed: false, lock_held: true, message: "Compression already running" },
      undefined,
      "cancelled",
    ],
    [{ lock_held: true }, undefined, "cancelled"],
    [{ target_session_id: "next", message_count: 4 }, "committed", "succeeded"],
    [{ status: "compressed" }, "committed", "succeeded"],
    [{ status: "aborted", summary: { aborted: true } }, "failed", "failed"],
    [{ status: "unrecognized" }, "unconfirmed", "failed"],
  ] as const)("preserves the manual compression receipt for %j", async (reply, status, outcome) => {
    const f = fixture();
    const request = f.request.getMockImplementation()!;
    f.request.mockImplementation(async (method, ...args) =>
      method === "session.mutate" && args[0]?.operation === "compress"
        ? reply
        : request(method, ...args),
    );
    const session = makeSession(f);
    try {
      const outputs = outputsUntilComplete(session);
      await session.commands.execute({
        turnId: hostTurnIdSchema.parse("manual-compression"),
        commandId: "hermes.compress",
      });
      const completed = await outputs;
      if ("lock_held" in reply) {
        const message = completed.find(
          (o) =>
            o.kind === "event" &&
            o.event.type === "item.completed" &&
            o.event.snapshot.item.type === "agentMessage",
        );
        expect(message).toHaveProperty(
          "event.snapshot.item.text",
          "message" in reply ? reply.message : "Compression skipped: could not acquire the lock",
        );
      }
      const receipt = completed.find(
        (o) =>
          o.kind === "event" &&
          o.event.type === "item.completed" &&
          o.event.snapshot.item.type === "contextCompaction",
      );
      expect(receipt).toMatchObject({ event: { snapshot: { outcome: { status: outcome } } } });
      if (status === undefined)
        expect(receipt).not.toHaveProperty("event.snapshot.item.compactionResult");
      else expect(receipt).toHaveProperty("event.snapshot.item.compactionResult", status);
    } finally {
      await session.close();
    }
  });

  it("reports native summary-generation abort as failed compression, not user cancellation", async () => {
    const f = fixture();
    const request = f.request.getMockImplementation();
    if (!request) throw new Error("request mock is not set");
    f.request.mockImplementation(async (method, ...args) =>
      method === "session.mutate" && args[0]?.operation === "compress"
        ? {
            status: "aborted",
            summary: {
              aborted: true,
              headline: "Compression aborted",
              note: "Summary generation failed",
            },
          }
        : request(method, ...args),
    );
    const s = makeSession(f);
    const outputs = outputsUntilComplete(s);
    await s.commands.execute({
      turnId: hostTurnIdSchema.parse("compact"),
      commandId: "hermes.compress",
    });
    const completed = await outputs;
    expect(
      completed.find((o) => o.kind === "event" && o.event.type === "turn.completed"),
    ).toMatchObject({ event: { outcome: { status: "failed" } } });
    expect(
      completed.find(
        (o) =>
          o.kind === "event" &&
          o.event.type === "item.completed" &&
          o.event.snapshot.item.type === "contextCompaction",
      ),
    ).toMatchObject({
      event: {
        snapshot: {
          outcome: {
            status: "failed",
            error: { message: "Compression aborted\nSummary generation failed" },
          },
        },
      },
    });
    await s.close();
  });
  it("runs canonical session.mutate compress, retries once on stale CAS fences, and reads session.stats", async () => {
    const f = fixture();
    const request = f.request.getMockImplementation();
    if (!request) throw new Error("request mock is not set");
    let mutateCalls = 0;
    let resumeCalls = 0;
    f.request.mockImplementation(async (method, params) => {
      if (method === "session.resume") {
        resumeCalls += 1;
        return {
          revision: resumeCalls === 1 ? 2 : 3,
          execution_generation: resumeCalls === 1 ? 1 : 2,
        };
      }
      if (method === "session.mutate" && params.operation === "compress") {
        mutateCalls += 1;
        if (mutateCalls === 1) throw new Error("revision_conflict");
        return {
          target_session_id: "compressed-child-1",
          previous_target_session_id: "runtime",
          execution_generation: 3,
          message_count: 4,
          summary: {
            headline: "Compressed: 24 -> 4 messages",
            token_line: "180K -> 28K tokens",
          },
        };
      }
      if (method === "session.stats") {
        return {
          context_tokens: 28_000,
          context_length: 200_000,
          input_tokens: 180_000,
          output_tokens: 12_000,
          reasoning_tokens: 1_500,
          total_tokens: 192_000,
          prompt_tokens: 180_000,
          cache_read_tokens: 90_000,
        };
      }
      return request(method, params);
    });
    const s = makeSession(f);
    const outputs = outputsUntilComplete(s);
    await s.commands.execute({
      turnId: hostTurnIdSchema.parse("canonical-compact"),
      commandId: "hermes.compress",
      arguments: { text: "keep decisions" },
    });
    const completed = await outputs;
    expect(mutateCalls).toBe(2);
    expect(f.request).toHaveBeenCalledWith(
      "session.mutate",
      expect.objectContaining({
        session_id: "runtime",
        operation: "compress",
        expected_revision: 3,
        expected_generation: 2,
        payload: { focus: "keep decisions" },
      }),
      300_000,
    );
    expect(
      completed.find((o) => o.kind === "event" && o.event.type === "turn.completed"),
    ).toMatchObject({ event: { outcome: { status: "succeeded" } } });
    expect(
      completed.find(
        (o) =>
          o.kind === "event" &&
          o.event.type === "item.completed" &&
          o.event.snapshot.item.type === "contextCompaction",
      ),
    ).toMatchObject({ event: { snapshot: { outcome: { status: "succeeded" } } } });
    const usage = await f.bridge.readUsage();
    expect(usage).toMatchObject({
      inputTokens: 180_000,
      outputTokens: 12_000,
      reasoningOutputTokens: 1_500,
      totalTokens: 192_000,
      contextUsedTokens: 28_000,
      contextWindowTokens: 200_000,
      contextUsagePercent: 14,
      cacheHitRatePercent: 50,
    });
    expect(threadUsageSnapshotSchema.parse(usage)).toEqual(usage);
    await s.close();
  });
  it.each([
    [
      "fresh session.stats with null context_length",
      {
        input_tokens: 0,
        output_tokens: 0,
        reasoning_tokens: 0,
        total_tokens: 0,
        context_tokens: 0,
        context_length: null,
      },
      { inputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 },
    ],
    [
      "zero context_length",
      { total_tokens: 10, context_tokens: 0, context_length: 0 },
      { totalTokens: 10 },
    ],
    [
      "context_length without context_tokens",
      { total_tokens: 10, context_length: 200_000 },
      { totalTokens: 10 },
    ],
  ])("omits unpaired or zero-window context fields for %s", (_label, raw, expected) => {
    const usage = projectGatewayUsage(raw);
    expect(usage).toEqual(expected);
    expect(threadUsageSnapshotSchema.parse(usage)).toEqual(expected);
  });
  it("returns null when only unpaired context fields are present", () => {
    expect(projectGatewayUsage({ context_tokens: 0, context_length: null })).toBeNull();
    expect(projectGatewayUsage({ context_tokens: 0, context_length: 0 })).toBeNull();
  });
  it("emits honest compression no-op and does not attach an old native Turn after rejected submit", async () => {
    const f = fixture();
    const s = makeSession(f);
    const old = {
      nativeTurnRef: {
        harnessId: "hermes" as never,
        nativeSessionId: "native",
        nativeTurnKey: "old",
        formatVersion: 1 as const,
      },
      input: [],
      items: [],
      outcome: { status: "succeeded" as const },
    };
    vi.mocked(f.bridge.readNativeSnapshot).mockResolvedValue({ turns: [old] });
    f.request.mockRejectedValue(new Error("rejected submit"));
    const outputs = outputsUntilComplete(s);
    await s.execute({
      type: "turn.start",
      turnId: hostTurnIdSchema.parse("t"),
      input: [{ type: "text", text: "go" }],
    });
    const terminal = (await outputs).find(
      (o) => o.kind === "event" && o.event.type === "turn.completed",
    );
    expect(terminal).toMatchObject({ event: { outcome: { status: "failed" } } });
    expect(JSON.stringify(terminal)).not.toContain('"old"');
    await s.close();
    const fresh = fixture();
    expect(
      await fresh.bridge.runTurn(
        "/compress",
        () => {},
        async () => null,
      ),
    ).toMatchObject({
      stopReason: "end_turn",
      compactionOutcome: { status: "cancelled", reason: "Nothing to compress" },
    });
  });
});

describe("Hermes gateway canonical review fixes", () => {
  it("does not accept another client's receipt before submit acknowledgement", async () => {
    const f = fixture();
    const ack = Promise.withResolvers<GatewayRecord>();
    f.request.mockImplementation((method) =>
      method === "prompt.submit" ? ack.promise : Promise.resolve({}),
    );
    const done = f.bridge.runTurn(
      "hello",
      () => {},
      async () => null,
    );
    await pause();
    for (const [admission_id, user_row_id] of [
      ["other", 21],
      ["mine", 22],
    ] as const) {
      f.raw.onEvent({
        type: "message.complete",
        session_id: "runtime",
        admission_id,
        payload: {
          status: "complete",
          text: admission_id,
          persisted_turn: { user_row_id, complete: true },
        },
      });
    }
    ack.resolve({ status: "started", admission_id: "mine" });
    await expect(done).resolves.toMatchObject({
      finalAnswerText: "mine",
      persistedTurn: { userRowId: 22 },
    });
  });

  it("settles a turn only on its own admission's completion (shared session)", async () => {
    const f = fixture();
    f.request.mockImplementation(async (method) => {
      if (method === "prompt.submit") return { status: "started", admission_id: "mine" };
      return {};
    });
    let settled: unknown = null;
    const done = f.bridge
      .runTurn(
        "hello",
        () => {},
        async () => null,
      )
      .then((value) => {
        settled = value;
        return value;
      });
    await pause();
    // Another client's admission completes in the SAME session: its text must
    // not become this Host turn's final answer, and the turn must stay open.
    f.raw.onEvent({
      type: "message.complete",
      session_id: "runtime",
      admission_id: "other-client",
      payload: { text: "someone else's answer", status: "complete" },
    });
    await pause();
    expect(settled).toBeNull();
    // The turn's own admission settles it.
    f.raw.onEvent({
      type: "message.complete",
      session_id: "runtime",
      admission_id: "mine",
      payload: { text: "my answer", status: "complete" },
    });
    await expect(done).resolves.toMatchObject({
      stopReason: "end_turn",
      finalAnswerText: "my answer",
    });
  });

  it("aborts a permission prompt when approval.cancelled arrives", async () => {
    const f = fixture();
    const done = f.bridge.runTurn(
      "hello",
      () => {},
      (request) => {
        return new Promise<string | null>((_resolve, reject) => {
          request.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        });
      },
    );
    await pause();
    // The gateway asks for an approval decision.
    void f.raw.onRequest("srq-1", "approval", {
      session_id: "runtime",
      request_id: "queue-1",
      command: "rm -rf /tmp/probe",
      description: "",
      choices: ["once", "deny"],
    });
    await pause();
    // An interrupt drops the queued approval; the permission wait must end.
    f.emit("approval.cancelled", { request_ids: ["queue-1"], reason: "interrupt" });
    await expect(done).rejects.toThrow();
  });

  it("reports a switched YOLO mode from openResult", async () => {
    const f = fixture();
    await f.bridge.setPermissionMode("dont_ask");
    const open = await f.bridge.openResult();
    expect(open.session.modes?.currentModeId).toBe("dont_ask");
    await f.bridge.setPermissionMode("default");
    const again = await f.bridge.openResult();
    expect(again.session.modes?.currentModeId).toBe("default");
  });

  it("answers a snapshot-adopted approval through approval.respond on the first turn", async () => {
    const f = fixture();
    f.bridge.adoptPendingPrompts([
      {
        kind: "approval",
        prompt_id: "p1",
        execution_generation: 3,
        choices: ["once", "deny"],
        command: "dangerous-command",
        description: "",
      },
    ]);
    const done = f.bridge.runTurn(
      "hello",
      () => {},
      async () => "once",
    );
    await pause();
    await pause();
    expect(f.request).toHaveBeenCalledWith(
      "approval.respond",
      {
        session_id: "runtime",
        execution_generation: 3,
        prompt_id: "p1",
        choice: "once",
      },
      expect.anything(),
      false,
    );
    f.emit("message.complete", { text: "done", status: "complete" });
    await expect(done).resolves.toMatchObject({ stopReason: "end_turn" });
  });
});

describe("delegation and host surface guidance via api_text", () => {
  it("injects both host surface and delegation guidance on the first submit only, text stays verbatim", async () => {
    const f = fixture();
    const bridge = new HermesGatewaySessionTransport(
      f.raw,
      "runtime",
      "native",
      { model: "test", provider: "custom", yolo: false },
      { revision: 0, generation: 0 },
      "GUIDANCE(probe-thread-668)",
    );
    const submitCalls: unknown[] = [];
    let admissionSeq = 0;
    f.request.mockImplementation(async (method, params) => {
      if (method === "prompt.submit") {
        submitCalls.push(params);
        admissionSeq += 1;
        return { status: "started", admission_id: `a${admissionSeq}` };
      }
      return {};
    });
    const first = bridge.runTurn(
      "first question",
      () => {},
      async () => null,
    );
    await pause();
    f.raw.onEvent({
      type: "message.complete",
      session_id: "runtime",
      admission_id: "a1",
      payload: { text: "ok", status: "complete" },
    });
    await expect(first).resolves.toMatchObject({ stopReason: "end_turn" });
    const second = bridge.runTurn(
      "second question",
      () => {},
      async () => null,
    );
    await pause();
    f.raw.onEvent({
      type: "message.complete",
      session_id: "runtime",
      admission_id: "a2",
      payload: { text: "ok2", status: "complete" },
    });
    await expect(second).resolves.toMatchObject({ stopReason: "end_turn" });
    expect(submitCalls).toHaveLength(2);
    const [firstParams, secondParams] = submitCalls as [
      { api_text?: string; text: string },
      { api_text?: string; text: string },
    ];
    expect(firstParams.api_text).toContain(HERMES_SURFACE_GUIDANCE);
    expect(firstParams.api_text).toContain("GUIDANCE(probe-thread-668)");
    expect(firstParams.api_text?.endsWith("first question")).toBe(true);
    expect(firstParams.text).toBe("first question");
    expect(secondParams.api_text).toBeUndefined();
    expect(secondParams.text).toBe("second question");
  });

  it("injects host surface guidance even without delegation and preserves it across leading slash commands", async () => {
    const f = fixture();
    const submitCalls: Array<{ api_text?: string; text: string }> = [];
    let admissionSeq = 0;
    f.request.mockImplementation(async (method, params) => {
      if (method === "slash.exec") return { output: "help output" };
      if (method === "prompt.submit") {
        submitCalls.push(params as { api_text?: string; text: string });
        admissionSeq += 1;
        return { status: "started", admission_id: `a${admissionSeq}` };
      }
      return {};
    });

    await expect(
      f.bridge.runTurn(
        "/help",
        () => {},
        async () => null,
      ),
    ).resolves.toMatchObject({ stopReason: "end_turn" });
    expect(submitCalls).toHaveLength(0);

    const first = f.bridge.runTurn(
      "show a markdown table",
      () => {},
      async () => null,
    );
    await pause();
    f.raw.onEvent({
      type: "message.complete",
      session_id: "runtime",
      admission_id: "a1",
      payload: { text: "ok", status: "complete" },
    });
    await expect(first).resolves.toMatchObject({ stopReason: "end_turn" });

    const second = f.bridge.runTurn(
      "follow up",
      () => {},
      async () => null,
    );
    await pause();
    f.raw.onEvent({
      type: "message.complete",
      session_id: "runtime",
      admission_id: "a2",
      payload: { text: "ok2", status: "complete" },
    });
    await expect(second).resolves.toMatchObject({ stopReason: "end_turn" });

    expect(submitCalls).toHaveLength(2);
    expect(submitCalls[0]?.api_text).toBe(`${HERMES_SURFACE_GUIDANCE}\n\nshow a markdown table`);
    expect(submitCalls[0]?.text).toBe("show a markdown table");
    expect(submitCalls[1]?.api_text).toBeUndefined();
    expect(submitCalls[1]?.text).toBe("follow up");
  });

  it("retains first-turn guidance until prompt.submit is accepted", async () => {
    const f = fixture();
    const submitCalls: Array<{ api_text?: string; text: string }> = [];
    let attempt = 0;
    f.request.mockImplementation(async (method, params) => {
      if (method === "prompt.submit") {
        submitCalls.push(params as { api_text?: string; text: string });
        attempt += 1;
        if (attempt === 1) throw new Error("transient gateway refusal");
        return { status: "started", admission_id: `a${attempt}` };
      }
      return {};
    });

    await expect(
      f.bridge.runTurn(
        "first try",
        () => {},
        async () => null,
      ),
    ).rejects.toThrow("transient gateway refusal");

    const retry = f.bridge.runTurn(
      "second try",
      () => {},
      async () => null,
    );
    await pause();
    f.raw.onEvent({
      type: "message.complete",
      session_id: "runtime",
      admission_id: "a2",
      payload: { text: "ok", status: "complete" },
    });
    await expect(retry).resolves.toMatchObject({ stopReason: "end_turn" });

    const later = f.bridge.runTurn(
      "third try",
      () => {},
      async () => null,
    );
    await pause();
    f.raw.onEvent({
      type: "message.complete",
      session_id: "runtime",
      admission_id: "a3",
      payload: { text: "ok2", status: "complete" },
    });
    await expect(later).resolves.toMatchObject({ stopReason: "end_turn" });

    expect(submitCalls).toHaveLength(3);
    expect(submitCalls[0]?.api_text).toBe(`${HERMES_SURFACE_GUIDANCE}\n\nfirst try`);
    expect(submitCalls[1]?.api_text).toBe(`${HERMES_SURFACE_GUIDANCE}\n\nsecond try`);
    expect(submitCalls[2]?.api_text).toBeUndefined();
  });
});
