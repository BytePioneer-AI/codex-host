import { describe, expect, it, vi } from "vitest";
import { hostInteractionIdSchema, hostTurnIdSchema } from "@codexhost/shared-contracts";
import type { HostEvent } from "@codexhost/harness-adapter";
import { CodexTurnProjector } from "@codexhost/protocol-core";
import { sessionUsage } from "../src/models.js";
import { ZcodeSession } from "../src/session.js";
import { settingsSchema, snapshotSchema } from "../src/protocol.js";
import type { CliTransport } from "../src/transport.js";

const SESSION_ID = "native-session";
const snapshot = snapshotSchema.parse({
  protocol: { name: "ZCode Protocol", version: 1 },
  session: {
    sessionId: SESSION_ID,
    workspace: { workspacePath: "/workspace", workspaceKey: "workspace" },
    title: "",
    status: "idle",
    mode: "build",
    createdAt: 0,
    updatedAt: 0,
    sessionKind: "main",
  },
  settings: {
    model: { available: [] },
    thoughtLevel: { enabled: false, available: [] },
    mode: { current: "build" },
  },
  projection: { status: "idle", contextUsed: 0, contextWindow: 0 },
  messages: [],
  runtime: {},
});

function fixture() {
  let listener: ((value: unknown) => void) | undefined;
  const resolutions: unknown[] = [];
  // Each resolveInteraction command waits for the next queued native result.
  const nativeResults: PromiseWithResolvers<{ status: string }>[] = [];
  const closing = Promise.withResolvers<undefined>();
  const transport = {
    options: { cwd: "/workspace" },
    locator: { backend: "local-service" },
    onFault: undefined as ((error: Error) => void) | undefined,
    listen: vi.fn(async (_event: string, _params: unknown, next: (value: unknown) => void) => {
      listener = next;
      return async () => {};
    }),
    request: vi.fn(async () => snapshot),
    command: vi.fn(async (_sessionId: string, type: string, payload: unknown) => {
      if (type !== "resolveInteraction") return { status: "accepted" };
      resolutions.push(payload);
      const result = Promise.withResolvers<{ status: string }>();
      nativeResults.push(result);
      return result.promise;
    }),
    close: vi.fn(async () => closing.promise),
  };
  const onClose = vi.fn();
  const session = new ZcodeSession(transport as unknown as CliTransport, snapshot, onClose);
  return {
    session,
    transport,
    onClose,
    resolutions,
    nativeResults,
    closing,
    emit: (value: unknown) => listener?.(value),
  };
}

async function awaitApproval(state: ReturnType<typeof fixture>) {
  await state.session.subscribe();
  const turnId = hostTurnIdSchema.parse("turn-1");
  expect(
    await state.session.execute({
      type: "turn.start",
      turnId,
      input: [{ type: "text", text: "go" }],
    }),
  ).toMatchObject({ ok: true });
  state.emit({
    type: "permission.request",
    request: {
      requestId: "approval-1",
      sessionId: SESSION_ID,
      toolName: "Bash",
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once", response: { decision: "allow" } },
        { optionId: "deny", name: "Deny", kind: "reject_once", response: { decision: "deny" } },
      ],
    },
  });
}
const allow = {
  type: "interaction.respond",
  interactionId: hostInteractionIdSchema.parse("zcode:approval-1"),
  response: { type: "approval", actionId: "allow" },
} as const;

describe("ZCode Session lifecycle", () => {
  it.each(["resolve", "reject"])("ignores %s from a superseded history read", async (result) => {
    const state = fixture();
    const events: HostEvent[] = [];
    const deferred = Promise.withResolvers<unknown>();
    const readSnapshot = snapshotSchema.parse({
      ...snapshot,
      messages: [
        {
          info: { messageId: "user", sessionId: SESSION_ID, role: "user", time: { created: 1 } },
          parts: [],
        },
        {
          info: {
            messageId: "reply",
            sessionId: SESSION_ID,
            role: "assistant",
            time: { created: 2, completed: 3 },
            finish: "stop",
          },
          parts: [
            {
              partId: "agent",
              messageId: "reply",
              sessionId: SESSION_ID,
              type: "tool",
              tool: "Agent",
              state: { status: "completed", input: {}, output: "done" },
            },
          ],
        },
      ],
    });
    let firstHistory = true;
    state.transport.request.mockImplementation(async (method?: string) => {
      if (method === "listSessionSubagents") {
        if (firstHistory) {
          firstHistory = false;
          return deferred.promise as never;
        }
        return { running: [], ended: { items: [] } } as never;
      }
      return readSnapshot;
    });
    const consume = (async () => {
      for await (const output of state.session.outputs) {
        if (output.kind === "event") events.push(output.event);
      }
    })();
    await state.session.subscribe();
    let seq = 0;
    const emit = (type: string, turnId: string, payload: Record<string, unknown>) =>
      state.emit({
        type: "session.event",
        event: {
          eventId: `event-${++seq}`,
          sessionId: SESSION_ID,
          turnId,
          seq,
          timestamp: seq,
          type,
          payload,
        },
      });
    try {
      emit("turn.started", "a", { messageId: "user" });
      emit("turn.completed", "a", { resultType: "success" });
      await vi.waitFor(() =>
        expect(state.transport.request).toHaveBeenCalledWith(
          "listSessionSubagents",
          expect.anything(),
        ),
      );
      emit("turn.started", "b", { messageId: "next" });
      await vi.waitFor(() =>
        expect(events.filter((event) => event.type === "turn.autonomous.started")).toHaveLength(2),
      );
      const boundary = events.length;
      if (result === "resolve") {
        deferred.resolve({ running: [], ended: { items: [] } });
      } else {
        deferred.reject(new Error("history unavailable"));
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(
        events
          .slice(boundary)
          .filter(
            (event) =>
              event.type === "session.faulted" ||
              event.type === "item.started" ||
              event.type === "session.state.changed",
          ),
      ).toEqual([]);
      emit("turn.completed", "b", { resultType: "success" });
      await vi.waitFor(() =>
        expect(events.filter((event) => event.type === "turn.completed")).toHaveLength(2),
      );
    } finally {
      state.closing.resolve(undefined);
      await state.session.close();
      await consume;
    }
  });
  it("projects an autonomous notification Turn through the Host lifecycle", async () => {
    const state = fixture();
    const events: HostEvent[] = [];
    const consume = (async () => {
      for await (const output of state.session.outputs)
        if (output.kind === "event") events.push(output.event);
    })();
    await state.session.subscribe();
    let seq = 0;
    const emit = (type: string, payload: Record<string, unknown>) =>
      state.emit({
        type: "session.event",
        event: {
          eventId: `event-${++seq}`,
          sessionId: SESSION_ID,
          turnId: "native-autonomous-turn",
          seq,
          timestamp: seq,
          type,
          payload,
        },
      });
    try {
      emit("turn.started", {
        messageId: "notification",
        input: "Subagent completed",
        inputVisibility: "model-only",
      });
      state.emit({
        type: "state.updated",
        notification: { sessionId: SESSION_ID, reason: "prompt_completed" },
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(events.some(({ type }) => type === "session.faulted")).toBe(false);
      emit("model.streaming", { kind: "reasoning_start" });
      emit("model.streaming", { kind: "reasoning_delta", delta: "Reviewing the result" });
      emit("turn.completed", { resultType: "success" });
      await vi.waitFor(() =>
        expect(events.some(({ type }) => type === "turn.completed")).toBe(true),
      );
      const start = events.find((event) => event.type === "turn.autonomous.started");
      if (start?.type !== "turn.autonomous.started") throw new Error("Missing autonomous Turn");
      expect(start.input).toEqual([]);
      const projector = new CodexTurnProjector({
        threadId: "thread",
        turnId: start.turnId,
        cwd: "/workspace",
        initialInput: start.input,
      });
      for (const event of events) {
        if (
          event.type === "turn.started" ||
          event.type === "item.started" ||
          event.type === "item.updated" ||
          event.type === "item.completed" ||
          event.type === "turn.completed"
        )
          projector.project(event);
      }
      expect(projector.completed).toBe(true);
    } finally {
      state.closing.resolve(undefined);
      await state.session.close();
      await consume;
    }
  });

  it("releases a faulted Session only after its service has stopped", async () => {
    const { session, transport, onClose, closing } = fixture();
    const outputs: string[] = [];
    void (async () => {
      for await (const output of session.outputs)
        if (output.kind === "event") outputs.push(output.event.type);
    })();
    transport.onFault?.(new Error("native service exited"));
    await vi.waitFor(() => expect(transport.close).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(outputs).toEqual(["session.faulted"]);
    expect(onClose).not.toHaveBeenCalled();
    closing.resolve(undefined);
    await session.close();
    await session.close();
    expect(onClose).toHaveBeenCalledOnce();
    expect(transport.close).toHaveBeenCalledOnce();
  });

  it("resolves a native approval once when Turn cleanup overlaps the user response", async () => {
    const state = fixture();
    await awaitApproval(state);
    const response = state.session.execute(allow);
    // Turn cleanup denies every open interaction while the approval is still in flight.
    state.transport.onFault?.(new Error("native service exited"));
    state.nativeResults[0]?.resolve({ status: "accepted" });
    await response;
    expect(state.resolutions).toEqual([
      { interactionId: "approval-1", answer: { optionId: "allow" } },
    ]);
    state.closing.resolve(undefined);
  });

  it("lets the user retry an approval whose native resolution was rejected", async () => {
    const state = fixture();
    await awaitApproval(state);
    const first = state.session.execute(allow);
    // CliTransport.command rejects when ZCode does not accept the command.
    state.nativeResults[0]?.reject(new Error("ZCode rejected resolveInteraction"));
    expect(await first).toMatchObject({ ok: false });
    const retry = state.session.execute(allow);
    await vi.waitFor(() => expect(state.nativeResults).toHaveLength(2));
    state.nativeResults[1]?.resolve({ status: "accepted" });
    expect(await retry).toMatchObject({ ok: true });
    expect(state.resolutions).toHaveLength(2);
  });
});

describe("ZCode Session usage", () => {
  const current = { providerId: "deepseek", modelId: "deepseek-flash" };
  const catalog = (contextWindow?: number) =>
    settingsSchema.parse({
      model: {
        current,
        available: [
          {
            ref: { providerId: "other", modelId: "deepseek-flash" },
            label: "other",
            contextWindow: 64_000,
          },
          { ref: current, label: "deepseek-flash", ...(contextWindow ? { contextWindow } : {}) },
        ],
      },
      thoughtLevel: { enabled: false, available: [] },
      mode: { current: "build" },
    });
  const session = (projection: { contextUsed: number; contextWindow: number }, runtime = {}) =>
    snapshotSchema.parse({
      ...snapshot,
      settings: { ...snapshot.settings, model: { current, available: [] } },
      projection: { status: "idle", ...projection },
      runtime,
    });

  it("reports the selected Model's catalog window instead of the stale session projection", () => {
    expect(
      sessionUsage(session({ contextUsed: 1_200, contextWindow: 200_000 }), catalog(1_000_000)),
    ).toEqual({ contextUsedTokens: 1_200, contextWindowTokens: 1_000_000 });
  });
  it("uses the session projection window when the catalog has none for the selected Model", () => {
    expect(
      sessionUsage(session({ contextUsed: 1_200, contextWindow: 200_000 }), catalog()),
    ).toEqual({ contextUsedTokens: 1_200, contextWindowTokens: 200_000 });
  });
  it("reports used tokens and cache from the runtime state, which survives resume", () => {
    expect(
      sessionUsage(
        session(
          { contextUsed: 0, contextWindow: 200_000 },
          {
            contextUsage: {
              used: 17_000,
              cache: { totalCacheReadTokens: 900, totalCacheWriteTokens: 60, latestHitRate: 0.9 },
            },
          },
        ),
        catalog(1_000_000),
      ),
    ).toEqual({
      contextUsedTokens: 17_000,
      contextWindowTokens: 1_000_000,
      cachedInputTokens: 900,
      cacheWriteInputTokens: 60,
      cacheHitRatePercent: 90,
    });
  });
  it("omits the hit rate until ZCode reports one", () => {
    expect(
      sessionUsage(
        session(
          { contextUsed: 0, contextWindow: 200_000 },
          {
            contextUsage: { used: 0, cache: { totalCacheReadTokens: 0, totalCacheWriteTokens: 0 } },
          },
        ),
        catalog(),
      ),
    ).toEqual({
      contextUsedTokens: 0,
      contextWindowTokens: 200_000,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
    });
  });
  it("reports nothing when the Session has neither a window nor runtime usage", () => {
    expect(sessionUsage(session({ contextUsed: 0, contextWindow: 0 }), catalog())).toBeNull();
  });
});
