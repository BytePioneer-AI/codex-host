import { randomUUID } from "node:crypto";
import { describe, it, expect, vi, afterEach } from "vitest";
import {
  hostTurnIdSchema,
  hostInteractionIdSchema,
  harnessPermissionModeIdSchema,
  harnessInspectionSchema,
  nativeSessionRefSchema,
} from "@codexhost/shared-contracts";
import type { HarnessOutput } from "@codexhost/harness-adapter";
import { CursorAdapter, CursorSession } from "../src/adapter.js";
import { CursorTransport, type CursorCallbacks } from "../src/transport.js";
import { cursorModelRef, cursorCatalog, cursorNativeModel } from "../src/models.js";
import { CursorInteractions } from "../src/interactions.js";
import { cursorSnapshot } from "../src/projection.js";
import * as forkSupport from "../src/fork-support.js";

const native = vi.hoisted(() => ({
  turns: [] as Array<{ id: string; text: string; notification?: true; rewindRoot?: string }>,
}));
vi.mock("../src/native-history.js", () => ({
  readCursorNativeTurns: () => structuredClone(native.turns),
  readCursorNativeHistory: () => ({
    revision: JSON.stringify(native.turns),
    turns: structuredClone(native.turns),
  }),
}));
const info = {
  sessionId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
  configOptions: [
    {
      id: "model",
      name: "Model",
      type: "select" as const,
      currentValue: "model[effort=high]",
      options: [{ value: "model[effort=high]", name: "Model" }],
    },
  ],
};
const turnId = hostTurnIdSchema.parse("turn-one");
const start = {
  type: "turn.start" as const,
  turnId,
  input: [{ type: "text" as const, text: "hello" }],
};

class FakeTransport extends CursorTransport {
  override sessionId = info.sessionId;
  action: (
    text: string,
    callbacks: CursorCallbacks,
  ) => Promise<{ stopReason: "end_turn" | "cancelled" }> = async (text, callbacks) => {
    callbacks.update({
      sessionId: this.sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } },
    });
    native.turns.push({ id: randomUUID(), text });
    return { stopReason: "end_turn" };
  };
  override async prompt(text: string, callbacks: CursorCallbacks) {
    return this.action(text, callbacks);
  }
  override async close() {}
  override async cancel() {}
  override async configure(configId: string, value: string) {
    return {
      configOptions: [
        {
          id: configId,
          name: configId,
          type: "select" as const,
          currentValue: value,
          options: [{ value, name: value }],
        },
      ],
    };
  }
}
function session(executionPolicy?: "unattended-full-access") {
  const transport = new FakeTransport({
    cwd: process.cwd(),
    environment: {},
    ...(executionPolicy ? { executionPolicy } : {}),
  });
  const session = new CursorSession(transport, info, () => {});
  const output: HarnessOutput[] = [];
  const done = (async () => {
    for await (const item of session.outputs) output.push(item);
  })();
  return { transport, session, output, done };
}
afterEach(() => {
  vi.restoreAllMocks();
  native.turns = [];
});

describe("Cursor native configuration", () => {
  it("forwards model variants while a Turn is active", async () => {
    const f = session();
    const currentModel = f.session.info.configOptions?.find((option) => option.id === "model");
    if (!currentModel) throw new Error("Missing model");
    currentModel.currentValue = "model[effort=low]";
    const gate = Promise.withResolvers<{ stopReason: "end_turn" }>();
    f.transport.action = () => gate.promise;
    const configure = vi.spyOn(f.transport, "configure");
    try {
      await f.session.execute(start);
      const model = cursorModelRef("model[effort=high]");
      expect(await f.session.execute({ type: "model.select", model })).toMatchObject({ ok: true });
      expect(configure).toHaveBeenCalledWith("model", "model[effort=high]");
      expect(
        await f.session.execute({ ...start, turnId: hostTurnIdSchema.parse("duplicate") }),
      ).toMatchObject({ error: { code: "sessionBusy" } });
    } finally {
      gate.resolve({ stopReason: "end_turn" });
      await f.session.close();
      await f.done;
    }
  });
  it("retains inspection without expiry and only refreshes explicitly, merging pending requests", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(0),
      gate = Promise.withResolvers<typeof info>();
    const open = vi.spyOn(CursorTransport.prototype, "open").mockImplementation(() => gate.promise);
    vi.spyOn(CursorTransport.prototype, "close").mockResolvedValue();
    const adapter = new CursorAdapter();
    try {
      const first = adapter.inspect();
      const concurrentRefresh = adapter.inspect({ refresh: true });
      expect(open).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(400_000);
      gate.resolve(info);
      await Promise.all([first, concurrentRefresh]);
      await adapter.inspect();
      expect(open).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(699_999);
      await adapter.inspect();
      expect(open).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(7 * 24 * 60 * 60_000);
      await adapter.inspect();
      expect(open).toHaveBeenCalledTimes(1);
      await adapter.inspect({ cwd: "/project", refresh: true });
      expect(open).toHaveBeenCalledTimes(2);
      await adapter.inspect();
      expect(open).toHaveBeenCalledTimes(3);
    } finally {
      await adapter.close();
    }
  });
  it.each([
    {
      label: "ready inspection when probe close fails",
      openResult: async () => info,
      expected: { status: "ready" },
    },
    {
      label: "unavailable inspection when both open and close fail",
      openResult: async () => {
        throw new Error("Authentication required");
      },
      expected: { status: "unavailable", error: { code: "authenticationRequired" } },
    },
  ])("preserves $label without emitting unhandledRejection", async ({ openResult, expected }) => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    vi.spyOn(CursorTransport.prototype, "open").mockImplementation(openResult);
    vi.spyOn(CursorTransport.prototype, "close").mockRejectedValue(
      new Error("taskkill failed (code=128, killed=false)"),
    );
    const adapter = new CursorAdapter();
    try {
      await expect(adapter.inspect({ refresh: true })).resolves.toMatchObject(expected);
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
      await adapter.close();
    }
  });
  it.each([false, true])(
    "does not mutate a previously returned snapshot after mode changes (history=%s)",
    async (history) => {
      const f = session();
      vi.spyOn(CursorTransport.prototype, "open").mockImplementation(async function (
        this: CursorTransport,
      ) {
        vi.spyOn(this, "replay", "get").mockReturnValue(
          native.turns.map((turn) => ({
            sessionId: info.sessionId,
            update: {
              sessionUpdate: "user_message_chunk",
              content: { type: "text", text: turn.text },
            },
          })),
        );
        return info;
      });
      try {
        if (history) {
          await f.session.execute(start);
          await vi.waitFor(() =>
            expect(
              f.output.some((x) => x.kind === "event" && x.event.type === "turn.completed"),
            ).toBe(true),
          );
        }
        const snapshot = await f.session.readSnapshot();
        if (!snapshot.ok) throw Error(snapshot.error.message);
        await f.session.execute({
          type: "permissionMode.select",
          permissionModeId: harnessPermissionModeIdSchema.parse("plan"),
        });
        expect(snapshot.value.state?.effectivePermissionModeId).toBe("agent");
      } finally {
        await f.session.close();
        await f.done;
      }
    },
  );
  it.each(["model[effort=high]", "系列/模型.v1~高[effort=high]"])(
    "preserves the complete parameterized native model verbatim in Host refs: %s",
    (value) => {
      const selected = structuredClone(info);
      const model = selected.configOptions?.find((option) => option.id === "model");
      if (model?.type !== "select") throw new Error("Expected a Cursor Model selector");
      model.currentValue = value;
      model.options = [{ value, name: "Model" }];
      const catalog = cursorCatalog(selected);
      expect(catalog.defaultModel).toEqual({ id: value });
      expect(catalog.models[0]?.ref).toEqual({ id: value });
      expect(cursorNativeModel(selected, catalog.defaultModel!.id)).toBe(value);
      expect(() => cursorNativeModel(selected, "unknown")).toThrow();
      expect(catalog.thinkingOptions).toEqual([]);
    },
  );
  it.each([
    ["foo~fast", "cursor-native:foo%7Efast"],
    ["foo~ultrafast", "cursor-native:foo%7Eultrafast"],
    ["cursor.YWxwaGE", "cursor-native:cursor.YWxwaGE"],
    ["cursor-native:foo", "cursor-native:cursor-native%3Afoo"],
    ["模型~fast", "cursor-native:%E6%A8%A1%E5%9E%8B%7Efast"],
  ])("escapes reserved Cursor native model %s reversibly as %s", (nativeValue, expectedRefId) => {
    const selected = structuredClone(info);
    const model = selected.configOptions?.find((option) => option.id === "model");
    if (model?.type !== "select") throw new Error("Expected a Cursor Model selector");
    model.currentValue = nativeValue;
    model.options = [{ value: nativeValue, name: "Reserved" }];
    const catalog = cursorCatalog(selected);
    expect(catalog.defaultModel).toEqual({ id: expectedRefId });
    expect(cursorModelRef(nativeValue)).toEqual({ id: expectedRefId });
    expect(cursorNativeModel(selected, expectedRefId)).toBe(nativeValue);
  });
  it("caches failed inspection without expiry and retries only on explicit refresh", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(0);
    const open = vi
      .spyOn(CursorTransport.prototype, "open")
      .mockRejectedValue(new Error("not logged in"));
    vi.spyOn(CursorTransport.prototype, "close").mockResolvedValue();
    const adapter = new CursorAdapter();
    const first = await adapter.inspect();
    expect(harnessInspectionSchema.safeParse(first).success).toBe(true);
    clock.mockReturnValue(7 * 24 * 60 * 60_000);
    expect(await adapter.inspect()).toEqual(first);
    expect(open).toHaveBeenCalledTimes(1);
    await adapter.inspect({ refresh: true });
    expect(open).toHaveBeenCalledTimes(2);
    await adapter.close();
  });
  it("does not claim unconfirmed mode selection", async () => {
    const f = session();
    vi.spyOn(f.transport, "configure").mockResolvedValue({ configOptions: [] });
    expect(
      (
        await f.session.execute({
          type: "permissionMode.select",
          permissionModeId: harnessPermissionModeIdSchema.parse("plan"),
        })
      ).ok,
    ).toBe(false);
    expect(f.session.initialState.effectivePermissionModeId).toBe("agent");
    await f.session.close();
    await f.done;
  });
});

describe("Cursor turn lifecycle", () => {
  it("faults and closes a dead ACP session instead of accepting further turns", async () => {
    const f = session();
    f.transport.action = async () => {
      throw new Error("Cursor ACP process exited (1)");
    };
    const close = vi.spyOn(f.transport, "close");
    await f.session.execute(start);
    await vi.waitFor(() =>
      expect(f.output.some((x) => x.kind === "event" && x.event.type === "turn.completed")).toBe(
        true,
      ),
    );
    expect(
      (await f.session.execute({ ...start, turnId: hostTurnIdSchema.parse("after-exit") })).ok,
    ).toBe(false);
    expect(f.output.some((x) => x.kind === "event" && x.event.type === "session.faulted")).toBe(
      true,
    );
    expect(close).toHaveBeenCalled();
    await f.session.close();
    await f.done;
  });
  it("emits a single terminal with durable native identity and refuses duplicate submission", async () => {
    const f = session();
    expect((await f.session.execute(start)).ok).toBe(true);
    await vi.waitFor(() =>
      expect(f.output.some((x) => x.kind === "event" && x.event.type === "turn.completed")).toBe(
        true,
      ),
    );
    expect((await f.session.execute(start)).ok).toBe(false);
    await f.session.close();
    await f.done;
    const terminal = f.output.filter(
      (x) => x.kind === "event" && x.event.type === "turn.completed",
    );
    expect(terminal).toHaveLength(1);
    expect(terminal[0]).toMatchObject({
      event: {
        outcome: { status: "succeeded" },
        nativeTurnRef: { nativeTurnKey: native.turns[0]?.id },
      },
    });
  });
  it.each([0, 2])("fails a nominal success when native history added %i turns", async (count) => {
    const f = session();
    f.transport.action = async (text) => {
      for (let index = 0; index < count; index++) native.turns.push({ id: randomUUID(), text });
      return { stopReason: "end_turn" };
    };
    await f.session.execute(start);
    await vi.waitFor(() =>
      expect(f.output.some((x) => x.kind === "event" && x.event.type === "turn.completed")).toBe(
        true,
      ),
    );
    await f.session.close();
    await f.done;
    expect(f.output).toContainEqual(
      expect.objectContaining({
        event: expect.objectContaining({
          type: "turn.completed",
          outcome: expect.objectContaining({ status: "failed" }),
        }),
      }),
    );
  });
  it.each([true, false])(
    "keeps prompt identity with notifications (rewind anchor=%s)",
    async (hasRewindRoot) => {
      vi.spyOn(forkSupport, "cursorForkAvailable").mockReturnValue(true);
      const f = session();
      const notification = (id: string) =>
        native.turns.push({
          id: randomUUID(),
          text: `<system_notification>\n<task>\ntask_id: ${id}\n</task>\n</system_notification>`,
          notification: true,
          ...(hasRewindRoot ? { rewindRoot: "a".repeat(64) } : {}),
        });
      notification("before");
      f.transport.action = async (text, callbacks) => {
        callbacks.update({
          sessionId: info.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } },
        });
        native.turns.push({ id: randomUUID(), text });
        notification("one");
        notification("two");
        return { stopReason: "end_turn" };
      };
      await f.session.execute(start);
      await vi.waitFor(() =>
        expect(f.output.some((x) => x.kind === "event" && x.event.type === "turn.completed")).toBe(
          true,
        ),
      );
      await f.session.close();
      await f.done;
      const terminal = f.output.filter(
        (x) => x.kind === "event" && x.event.type === "turn.completed",
      );
      expect(terminal[0]).toMatchObject({
        event: {
          outcome: { status: "succeeded" },
          nativeTurnRef: { nativeTurnKey: native.turns[1]?.id },
        },
      });
      if (hasRewindRoot) {
        expect(terminal[0]).toHaveProperty("event.outcome.checkpoint", {
          harnessId: "cursor-cli",
          nativeSessionId: info.sessionId,
          checkpointId: native.turns[1]?.id,
          locator: { kind: "cursor-turn" },
          formatVersion: 1,
        });
      } else {
        expect(terminal[0]).not.toHaveProperty("event.outcome.checkpoint");
      }
    },
  );
  it("still fails when only background task notifications were added", async () => {
    const f = session();
    f.transport.action = async () => {
      native.turns.push({ id: randomUUID(), text: "<system_notification/>", notification: true });
      return { stopReason: "end_turn" };
    };
    await f.session.execute(start);
    await vi.waitFor(() =>
      expect(f.output.some((x) => x.kind === "event" && x.event.type === "turn.completed")).toBe(
        true,
      ),
    );
    await f.session.close();
    await f.done;
    expect(f.output).toContainEqual(
      expect.objectContaining({
        event: expect.objectContaining({
          type: "turn.completed",
          outcome: expect.objectContaining({ status: "failed" }),
        }),
      }),
    );
  });
  it("rejects a concurrent turn and closes pending approval on cancel", async () => {
    const f = session();
    f.transport.action = async (text, callbacks) => {
      const response = await callbacks.permission({
        sessionId: info.sessionId,
        toolCall: { toolCallId: "p", title: "shell" },
        options: [{ kind: "allow_once", optionId: "yes", name: "Allow" }],
      });
      expect(response).toEqual({ outcome: { outcome: "cancelled" } });
      native.turns.push({ id: randomUUID(), text });
      return { stopReason: "cancelled" };
    };
    await f.session.execute(start);
    expect((await f.session.execute({ ...start, turnId: hostTurnIdSchema.parse("two") })).ok).toBe(
      false,
    );
    expect((await f.session.execute({ type: "turn.cancel", turnId })).ok).toBe(true);
    await vi.waitFor(() =>
      expect(f.output.some((x) => x.kind === "event" && x.event.type === "turn.completed")).toBe(
        true,
      ),
    );
    await f.session.close();
    await f.done;
    expect(f.output).toContainEqual(
      expect.objectContaining({
        event: expect.objectContaining({ type: "interaction.closed", reason: "cancelled" }),
      }),
    );
    expect(
      f.output.filter((x) => x.kind === "event" && x.event.type === "turn.completed"),
    ).toHaveLength(1);
  });
  it("reports process failure without a guessed native turn ID", async () => {
    const f = session();
    f.transport.action = async () => {
      throw new Error("Cursor ACP process exited");
    };
    await f.session.execute(start);
    await vi.waitFor(() =>
      expect(f.output.some((x) => x.kind === "event" && x.event.type === "turn.completed")).toBe(
        true,
      ),
    );
    await f.session.close();
    await f.done;
    const terminal = f.output.find((x) => x.kind === "event" && x.event.type === "turn.completed");
    expect(terminal).toMatchObject({
      event: { outcome: { status: "failed", error: { code: "processExited" } } },
    });
    expect(terminal && "event" in terminal && "nativeTurnRef" in terminal.event).toBe(false);
  });
});

describe("Cursor execution policy", () => {
  const sessionId = info.sessionId;
  function stubNativeSession() {
    vi.spyOn(CursorTransport.prototype, "prepare").mockResolvedValue();
    vi.spyOn(CursorTransport.prototype, "open").mockImplementation(async function (
      this: CursorTransport,
    ) {
      this.sessionId = sessionId;
      return structuredClone(info);
    });
    vi.spyOn(CursorTransport.prototype, "close").mockResolvedValue();
  }
  it("records delegated unattended full access and continues it on resume", async () => {
    stubNativeSession();
    const adapter = new CursorAdapter();
    try {
      const created = await adapter.open({
        kind: "create",
        cwd: process.cwd(),
        executionPolicy: "unattended-full-access",
      });
      if (!created.ok) throw Error(created.error.message);
      if (!(created.value instanceof CursorSession)) throw Error("Unexpected Session");
      expect(created.value.transport.options.executionPolicy).toBe("unattended-full-access");
      const ref = created.value.initialState.nativeRef;
      if (!ref) throw Error("Missing Native Session Ref");
      expect(ref.locator).toEqual({ executionPolicy: "unattended-full-access" });
      const resumed = await adapter.open({
        kind: "resume",
        cwd: process.cwd(),
        nativeRef: ref,
      });
      if (!resumed.ok) throw Error(resumed.error.message);
      if (!(resumed.value instanceof CursorSession)) throw Error("Unexpected Session");
      expect(resumed.value.transport.options.executionPolicy).toBe("unattended-full-access");
      expect(resumed.value.initialState.nativeRef?.locator).toEqual({
        executionPolicy: "unattended-full-access",
      });
    } finally {
      await adapter.close();
    }
  });
  it("keeps ordinary sessions and refs without a recorded policy unforced", async () => {
    stubNativeSession();
    const adapter = new CursorAdapter();
    try {
      const created = await adapter.open({ kind: "create", cwd: process.cwd() });
      if (!created.ok) throw Error(created.error.message);
      if (!(created.value instanceof CursorSession)) throw Error("Unexpected Session");
      expect(created.value.transport.options.executionPolicy).toBe("default");
      expect(created.value.initialState.nativeRef?.locator).toEqual({ executionPolicy: "default" });
      const resumed = await adapter.open({
        kind: "resume",
        cwd: process.cwd(),
        nativeRef: nativeSessionRefSchema.parse({
          harnessId: "cursor-cli",
          nativeSessionId: sessionId,
          formatVersion: 1,
        }),
      });
      if (!resumed.ok) throw Error(resumed.error.message);
      if (!(resumed.value instanceof CursorSession)) throw Error("Unexpected Session");
      expect(resumed.value.transport.options.executionPolicy).toBe("default");
    } finally {
      await adapter.close();
    }
  });
  it("rejects a Native Session Ref whose recorded policy is unknown", async () => {
    const open = vi.spyOn(CursorTransport.prototype, "open");
    const adapter = new CursorAdapter();
    try {
      expect(
        await adapter.open({
          kind: "resume",
          cwd: process.cwd(),
          nativeRef: nativeSessionRefSchema.parse({
            harnessId: "cursor-cli",
            nativeSessionId: sessionId,
            locator: { executionPolicy: "everything" },
            formatVersion: 1,
          }),
        }),
      ).toMatchObject({ error: { code: "invalidRequest" } });
      expect(open).not.toHaveBeenCalled();
    } finally {
      await adapter.close();
    }
  });
  it("fails an unattended Turn that requests native approval without approving it", async () => {
    const f = session("unattended-full-access");
    const cancel = vi.spyOn(f.transport, "cancel");
    const answers: unknown[] = [];
    f.transport.action = async (text, callbacks) => {
      answers.push(
        await callbacks.permission({
          sessionId: info.sessionId,
          toolCall: { toolCallId: "shell-1", title: "Synthetic shell" },
          options: [{ kind: "allow_once", optionId: "allow", name: "Allow" }],
        }),
      );
      native.turns.push({ id: randomUUID(), text });
      return { stopReason: "end_turn" };
    };
    await f.session.execute(start);
    await vi.waitFor(() =>
      expect(f.output.some((x) => x.kind === "event" && x.event.type === "turn.completed")).toBe(
        true,
      ),
    );
    expect(answers).toEqual([{ outcome: { outcome: "cancelled" } }]);
    expect(cancel).toHaveBeenCalled();
    expect(f.output.some((x) => x.kind === "interaction")).toBe(false);
    expect(f.output).toContainEqual(
      expect.objectContaining({
        event: expect.objectContaining({
          type: "turn.completed",
          outcome: {
            status: "failed",
            error: {
              code: "nativeFailure",
              message: "Cursor requested approval during unattended full access",
              retryable: false,
            },
          },
        }),
      }),
    );
    await f.session.close();
    await f.done;
  });
  it.each(["cancel-first", "approval-first"] as const)(
    "keeps an explicit user cancel that races an unattended approval request (%s)",
    async (order) => {
      const f = session("unattended-full-access");
      const answers: unknown[] = [];
      const approval = (): Parameters<CursorCallbacks["permission"]>[0] => ({
        sessionId: info.sessionId,
        toolCall: { toolCallId: "shell-1", title: "Synthetic shell" },
        options: [{ kind: "allow_once", optionId: "allow", name: "Allow" }],
      });
      f.transport.action = async (text, callbacks) => {
        if (order === "cancel-first") {
          expect(await f.session.execute({ type: "turn.cancel", turnId })).toMatchObject({
            ok: true,
          });
          answers.push(await callbacks.permission(approval()));
        } else {
          const pending = callbacks.permission(approval());
          expect(await f.session.execute({ type: "turn.cancel", turnId })).toMatchObject({
            ok: true,
          });
          answers.push(await pending);
        }
        native.turns.push({ id: randomUUID(), text });
        return { stopReason: "cancelled" };
      };
      await f.session.execute(start);
      await vi.waitFor(() =>
        expect(f.output.some((x) => x.kind === "event" && x.event.type === "turn.completed")).toBe(
          true,
        ),
      );
      expect(answers).toEqual([{ outcome: { outcome: "cancelled" } }]);
      expect(f.output.some((x) => x.kind === "interaction")).toBe(false);
      expect(f.output).toContainEqual(
        expect.objectContaining({
          event: expect.objectContaining({
            type: "turn.completed",
            outcome: { status: "cancelled" },
          }),
        }),
      );
      await f.session.close();
      await f.done;
    },
  );
  it("cancels an unattended native plan request instead of accepting it", async () => {
    const f = session("unattended-full-access");
    const cancel = vi.spyOn(f.transport, "cancel");
    const answers: unknown[] = [];
    f.transport.action = async (text, callbacks) => {
      answers.push(
        await callbacks.extension("cursor/create_plan", { name: "Plan", plan: "Do a thing" }),
      );
      native.turns.push({ id: randomUUID(), text });
      return { stopReason: "end_turn" };
    };
    await f.session.execute(start);
    await vi.waitFor(() =>
      expect(f.output.some((x) => x.kind === "event" && x.event.type === "turn.completed")).toBe(
        true,
      ),
    );
    expect(answers).toEqual([{ outcome: { outcome: "cancelled" } }]);
    expect(cancel).toHaveBeenCalled();
    expect(f.output.some((x) => x.kind === "interaction")).toBe(false);
    await f.session.close();
    await f.done;
  });
  it("keeps interactive approvals for ordinary sessions", async () => {
    const f = session();
    const answers: unknown[] = [];
    f.transport.action = async (text, callbacks) => {
      const pending = callbacks.permission({
        sessionId: info.sessionId,
        toolCall: { toolCallId: "shell-1", title: "Synthetic shell" },
        options: [{ kind: "allow_once", optionId: "allow", name: "Allow" }],
      });
      await vi.waitFor(() => expect(f.output.some((x) => x.kind === "interaction")).toBe(true));
      const interaction = f.output.find((x) => x.kind === "interaction");
      if (interaction?.kind !== "interaction") throw new Error("Missing interaction");
      expect(
        await f.session.execute({
          type: "interaction.respond",
          interactionId: interaction.interaction.interactionId,
          response: { type: "approval", actionId: "allow" },
        }),
      ).toMatchObject({ ok: true });
      answers.push(await pending);
      native.turns.push({ id: randomUUID(), text });
      return { stopReason: "end_turn" };
    };
    await f.session.execute(start);
    await vi.waitFor(() =>
      expect(f.output.some((x) => x.kind === "event" && x.event.type === "turn.completed")).toBe(
        true,
      ),
    );
    expect(answers).toEqual([{ outcome: { outcome: "selected", optionId: "allow" } }]);
    await f.session.close();
    await f.done;
  });
});

describe("Cursor interactions", () => {
  it("binds permissions to the exact interaction and rejects unknown or repeated decisions", async () => {
    const outputs: HarnessOutput[] = [];
    const interactions = new CursorInteractions((x) => outputs.push(x));
    const waiting = interactions.permission(turnId, {
      sessionId: info.sessionId,
      toolCall: { toolCallId: "p", title: "shell" },
      options: [{ kind: "reject_once", optionId: "reject-once", name: "Reject" }],
    });
    const first = outputs[0];
    if (first?.kind !== "interaction") throw new Error("missing interaction");
    expect(
      interactions.respond({
        type: "interaction.respond",
        interactionId: hostInteractionIdSchema.parse("wrong"),
        response: { type: "approval", actionId: "reject-once" },
      }).ok,
    ).toBe(false);
    const command = {
      type: "interaction.respond" as const,
      interactionId: first.interaction.interactionId,
      response: { type: "approval" as const, actionId: "reject-once" },
    };
    expect(interactions.respond(command).ok).toBe(true);
    expect(interactions.respond(command).ok).toBe(false);
    expect(await waiting).toEqual({ outcome: { outcome: "selected", optionId: "reject-once" } });
  });
  it("requires an explicit response for plans and questions, and cancels both on close", async () => {
    const outputs: HarnessOutput[] = [];
    const interactions = new CursorInteractions((x) => outputs.push(x));
    const plan = interactions.extension(turnId, "cursor/create_plan", { plan: "Do a thing" });
    const question = interactions.extension(turnId, "cursor/ask_question", {
      questions: [{ id: "q", prompt: "Which?", options: [{ id: "a", label: "A" }] }],
    });
    expect(outputs.filter((x) => x.kind === "interaction")).toHaveLength(2);
    interactions.cancelAll();
    expect(await plan).toEqual({ outcome: { outcome: "cancelled" } });
    expect(await question).toEqual({ outcome: { outcome: "cancelled" } });
  });
});

describe("Cursor replay identity", () => {
  const identity = { id: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", text: "hello" };
  const replay = [
    {
      sessionId: info.sessionId,
      update: {
        sessionUpdate: "user_message_chunk" as const,
        content: { type: "text" as const, text: "hello" },
      },
    },
    {
      sessionId: info.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk" as const,
        content: { type: "text" as const, text: "ok" },
      },
    },
  ];
  it("uses native identity and preserves unknown historical outcome", () => {
    const snapshot = cursorSnapshot(info.sessionId, [identity], replay);
    expect(snapshot.turns[0]).toMatchObject({
      nativeTurnRef: { nativeTurnKey: identity.id },
      outcome: { status: "unknown" },
    });
  });
  it("fails closed on count, prompt and session mismatch", () => {
    expect(() => cursorSnapshot(info.sessionId, [], replay)).toThrow();
    expect(() =>
      cursorSnapshot(info.sessionId, [{ ...identity, text: "other" }], replay),
    ).toThrow();
    expect(() => cursorSnapshot("other", [identity], replay)).toThrow();
  });
});
