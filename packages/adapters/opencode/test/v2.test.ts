import fs from "node:fs";
import os from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  FileDiffInfo,
  ModelInfo,
  OpenCodeClient,
  OpenCodeEvent,
  SessionInfo,
  SessionMessageInfo,
  SessionMessageAssistant,
  PermissionRequest,
} from "@opencode/client";
import {
  HarnessOutputChannel,
  type HarnessOutput,
  type HostEvent,
} from "@codexhost/harness-adapter";
import { CodexTurnProjector } from "@codexhost/protocol-core";
import { projectTokenUsage } from "@codexhost/session-runtime/usage-projection";
import {
  harnessThinkingOptionIdSchema,
  hostTurnIdSchema,
  nativeCheckpointRefSchema,
} from "@codexhost/shared-contracts";
import {
  OPENCODE_DEFAULT_VARIANT_ID,
  encodeOpenCodeModelRef,
  encodeOpenCodeVariant,
} from "../src/model-catalog.js";
import { openCodeMajor, openCodeVersion } from "../src/version.js";
import { assistantItems, projectHistory, readHistory, readMessages } from "../src/v2/history.js";
import { v2Catalog, v2Locator, v2Permissions, v2Ref, v2State } from "../src/v2/state.js";
import { V2Adapter } from "../src/v2/adapter.js";
import { V2Connection } from "../src/v2/connection.js";
import { V2Session } from "../src/v2/session.js";
import { v2UsageRequest } from "../src/v2/usage.js";
import { formInteraction, replyInteraction } from "../src/v2/interactions.js";
import { readCatalog } from "../src/v2/catalog.js";

const info: SessionInfo = {
  id: "session",
  projectID: "project",
  location: { directory: "/workspace" },
  time: { created: 1, updated: 1 },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
};
const user = (id = "user", turnId: string | null = "host-turn"): SessionMessageInfo => ({
  id,
  type: "user",
  text: id,
  ...(turnId !== null ? { metadata: { "codexhost.turnId": turnId } } : {}),
  time: { created: 1 },
});
const assistant = (text: string): SessionMessageAssistant => ({
  id: "assistant",
  type: "assistant",
  agent: "build",
  model: { providerID: "test", id: "model" },
  time: { created: 2 },
  content: [{ type: "text", text }],
});
const idle = (
  outcome: "succeeded" | "failed" | "interrupted" = "succeeded",
  id = "idle",
): SessionMessageInfo => ({ id, type: "idle", time: { created: 3 }, outcome });
const models = v2Catalog([], null);
const sessions: V2Session[] = [];
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.close()));
  vi.restoreAllMocks();
});

function fixture(sessionInfo: SessionInfo = info, catalog = models) {
  const native = new HarnessOutputChannel<OpenCodeEvent>();
  const messages: SessionMessageInfo[] = [];
  const events: HarnessOutput[] = [];
  /** Host usage metering events, kept apart from the lifecycle the other tests assert. */
  const usage: HostEvent[] = [];
  const prompt = vi.fn(async () => {
    messages.push(user());
    return { id: "inbox" };
  });
  const command = vi.fn(async () => undefined);
  const compact = vi.fn(async () => ({ id: "compact" }));
  const interrupt = vi.fn(async () => ({ interrupted: true }));
  const commandList = vi.fn(async () => ({
    location: { directory: sessionInfo.location.directory },
    data: [] as Array<{ name: string; description?: string }>,
  }));
  const skillList = vi.fn(async () => ({
    location: { directory: sessionInfo.location.directory },
    data: [] as Array<{ id: string; name: string; description?: string }>,
  }));
  const client = {
    event: {
      subscribe: ({ signal }: { signal: AbortSignal }) => {
        signal.addEventListener("abort", () => native.end(), { once: true });
        return native.outputs;
      },
    },
    command: { list: commandList },
    skill: { list: skillList },
    message: { list: vi.fn(async () => ({ data: structuredClone(messages), cursor: {} })) },
    session: {
      get: vi.fn(async () => structuredClone(sessionInfo)),
      active: vi.fn(async () => ({})),
      prompt,
      command,
      compact,
      interrupt,
      form: { list: vi.fn(async () => []) },
      diff: vi.fn(async (): Promise<FileDiffInfo[]> => []),
    },
    permission: { list: vi.fn(async (): Promise<PermissionRequest[]> => []), reply: vi.fn() },
  };
  const connection = {
    options: { closeTimeoutMs: 20, commandTimeoutMs: 50 },
    close: vi.fn(async () => undefined),
  };
  const session = new V2Session(
    client as unknown as OpenCodeClient,
    connection,
    sessionInfo,
    catalog,
    "default",
    64_000,
    () => {},
  );
  sessions.push(session);
  void (async () => {
    for await (const event of session.outputs) {
      if (
        event.kind === "event" &&
        (event.event.type === "usage.request" || event.event.type === "usage.history")
      )
        usage.push(event.event);
      else events.push(event);
    }
  })();
  const emit = (type: string, data: object = {}) =>
    native.emit({ type, data: { sessionID: info.id, ...data } } as OpenCodeEvent);
  const start = async () => {
    const started = session.start();
    emit("server.connected");
    await started;
  };
  const turn = () =>
    session.execute({
      type: "turn.start",
      turnId: hostTurnIdSchema.parse("host-turn"),
      input: [{ type: "text", text: "Hello" }],
    });
  const completed = () =>
    events.filter((e) => e.kind === "event" && e.event.type === "turn.completed");
  return {
    session,
    connection,
    client,
    native,
    messages,
    events,
    usage,
    prompt,
    command,
    commandList,
    skillList,
    compact,
    interrupt,
    emit,
    start,
    turn,
    completed,
  };
}

describe("OpenCode protocol versions", () => {
  it("keeps the reported version when the CLI prefixes it", () => {
    expect(openCodeVersion("opencode v2.4.1")).toBe("2.4.1");
    expect(openCodeVersion("CLI 2.4.1")).toBe("2.4.1");
    expect(openCodeVersion("1.19.6")).toBe("1.19.6");
    expect(openCodeVersion("0.15.0")).toBe("0.15.0");
    expect(openCodeVersion("3.0.0")).toBe("3.0.0");
  });
  it.each([
    ["1.18.25\n", 1],
    ["opencode v2.0.16\n", 2],
    ["2.0.0-beta.1", 2],
    ["CLI 2.4.1", 2],
    ["cli 2.4.1\n", 2],
  ])("identifies %s", (text, major) => {
    expect(openCodeMajor(String(text))).toBe(major);
  });
  it.each(["3.0.0", "0.9.0", "opencode v2", "warning\n2.0.16", "CLI 3.0.0"])(
    "rejects unknown version %s",
    (text) => {
      expect(() => openCodeMajor(text)).toThrow("Unsupported");
    },
  );
  it("keeps native protocol separate from the public Ref format", () => {
    const ref = v2Ref(info, "default");
    expect(ref.formatVersion).toBe(1);
    expect(v2Locator(ref)).toEqual({ directory: "/workspace", executionPolicy: "default" });
    expect(() => v2Locator({ ...ref, locator: { directory: "/workspace" } })).toThrow(
      "v2 Native Ref",
    );
  });
});

describe("OpenCode v2 Thinking state", () => {
  const model = (id: string, variants: string[]) =>
    ({
      id,
      providerID: "test",
      name: id,
      enabled: true,
      variants: variants.map((variant) => ({ id: variant })),
    }) as unknown as ModelInfo;
  const stateFor = (variants: string[], variant: string | undefined) =>
    v2State(
      { ...info, model: { providerID: "test", id: "model", ...(variant ? { variant } : {}) } },
      v2Catalog([model("model", variants)], null),
      "default",
    );

  it("reads the native default variant as the catalog's Default option", () => {
    const state = stateFor(["high", "low"], "default");
    expect(state.effectiveThinkingOptionId).toBe(OPENCODE_DEFAULT_VARIANT_ID);
    expect(state.availableThinkingOptions?.map((option) => option.id)).toContain(
      state.effectiveThinkingOptionId,
    );
  });

  it("keeps a variant the model itself names default", () => {
    const state = stateFor(["default", "high"], "default");
    expect(state.effectiveThinkingOptionId).toBe("default");
    expect(state.availableThinkingOptions?.map((option) => option.id)).toEqual([
      "ocv.default",
      "default",
      "high",
    ]);
  });

  it("keeps an explicit variant's own option and escapes native ocv.* variants", () => {
    expect(stateFor(["high", "low"], "high").effectiveThinkingOptionId).toBe("high");
    expect(stateFor(["default", "ocv.default", "ocv.aGlnaA"], "ocv.default")).toMatchObject({
      effectiveThinkingOptionId: "ocv.esc:ocv.default",
    });
    expect(stateFor(["default", "ocv.default", "ocv.aGlnaA"], "ocv.aGlnaA")).toMatchObject({
      effectiveThinkingOptionId: "ocv.esc:ocv.aGlnaA",
    });
    expect(stateFor(["default", "ocv.default"], undefined).effectiveThinkingOptionId).toBe(
      "ocv.default",
    );
  });

  it("omits effectiveThinkingOptionId when readback carries a variant unsupported by the model", () => {
    const state = stateFor(["high"], "low");
    expect(state.effectiveThinkingOptionId).toBeUndefined();
    expect(state.availableThinkingOptions?.map((option) => option.id)).toEqual([
      "ocv.default",
      "high",
    ]);
  });

  it("skips v2 variants whose escaped ocv.esc: ID exceeds 128 characters without failing v2Catalog", () => {
    const overlong = `ocv.${"高".repeat(14)}`;
    const snapshot = v2Catalog([model("model", ["high", overlong, "ocv.default"])], null);
    expect(snapshot.catalog.thinkingOptions.map((option) => option.id)).toEqual([
      "ocv.default",
      "high",
      "ocv.esc:ocv.default",
    ]);
    expect(snapshot.catalog.models[0]?.supportedThinkingOptionIds).toEqual([
      "ocv.default",
      "high",
      "ocv.esc:ocv.default",
    ]);
    expect(
      v2State(
        { ...info, model: { providerID: "test", id: "model", variant: overlong } },
        snapshot,
        "default",
      ).effectiveThinkingOptionId,
    ).toBeUndefined();
  });
});

describe("OpenCode v2 native history", () => {
  it("groups steered prompts by durable idle and never guesses a terminal", () => {
    const snapshot = projectHistory(
      info,
      [user(), user("steered"), assistant("done"), idle("interrupted"), user("next")],
      100,
    );
    expect(snapshot.turns).toHaveLength(2);
    expect(snapshot.turns[0]).toMatchObject({
      input: [{ text: "user" }, { text: "steered" }],
      outcome: { status: "cancelled" },
      checkpoint: { checkpointId: "idle" },
    });
    expect(snapshot.turns[1]).toMatchObject({ outcome: { status: "unknown" } });
    expect(
      projectHistory(info, [user(), assistant("stop is not idle")], 100).turns[0]?.outcome.status,
    ).toBe("unknown");
  });
  it("preserves idle failure error.message and falls back when missing or blank", () => {
    const failedIdle = (id: string, extra: Record<string, unknown> = {}): SessionMessageInfo =>
      ({ ...idle("failed", id), ...extra }) as SessionMessageInfo;
    const snapshot = projectHistory(
      info,
      [
        user("u1", "turn-1"),
        failedIdle("idle-1", { error: { type: "provider", message: "quota exceeded" } }),
        user("u2", "turn-2"),
        failedIdle("idle-2"),
        user("u3", "turn-3"),
        failedIdle("idle-3", { error: { type: "provider", message: "   " } }),
      ],
      100,
    );
    expect(snapshot.turns.map((turn) => turn.outcome)).toEqual([
      {
        status: "failed",
        error: { code: "nativeFailure", message: "quota exceeded", retryable: true },
      },
      {
        status: "failed",
        error: {
          code: "nativeFailure",
          message: "OpenCode v2 execution failed",
          retryable: true,
        },
      },
      {
        status: "failed",
        error: {
          code: "nativeFailure",
          message: "OpenCode v2 execution failed",
          retryable: true,
        },
      },
    ]);
  });
  it("preserves a failed tool even when the execution succeeds and bounds its output", () => {
    const message = assistant("done");
    message.content.push({
      type: "tool",
      id: "call",
      name: "shell",
      time: { created: 1 },
      state: {
        status: "error",
        input: { command: "false" },
        error: { type: "tool", message: "exit 1" },
        content: [{ type: "text", text: "123456" }],
      },
    });
    const items = assistantItems(message, 3);
    expect(items[1]).toMatchObject({
      outcome: { status: "failed" },
      item: { output: { truncated: true, content: [{ text: "123" }] } },
    });
    expect(projectHistory(info, [user(), message, idle()], 3).turns[0]?.outcome.status).toBe(
      "succeeded",
    );
  });
  it("keeps type-local text ordinals independent of interleaved tools and other content", () => {
    const message = assistant("first");
    message.content = [
      { type: "reasoning", text: "plan" },
      { type: "text", text: "first" },
      {
        type: "tool",
        id: "call",
        name: "shell",
        time: { created: 1 },
        state: { status: "completed", input: {}, content: [{ type: "text", text: "ok" }] },
      },
      { type: "text", text: "second" },
      { type: "reasoning", text: "check" },
    ];
    expect(assistantItems(message, 100).map(({ item }) => item.itemId)).toEqual([
      "assistant:reasoning:0",
      "assistant:text:0",
      "assistant:tool:call",
      "assistant:text:1",
      "assistant:reasoning:1",
    ]);
  });
  it("uses only the cursor for subsequent pages and rejects repeated cursors", async () => {
    const list = vi
      .fn()
      .mockResolvedValueOnce({ data: [user()], cursor: { next: "page" } })
      .mockResolvedValueOnce({ data: [idle()], cursor: {} });
    const client = { message: { list } } as unknown as OpenCodeClient;
    expect(await readMessages(client, "session")).toHaveLength(2);
    expect(list.mock.calls[1]?.[0]).toEqual({ sessionID: "session", cursor: "page" });
    list.mockResolvedValue({ data: [], cursor: { next: "page" } });
    await expect(readMessages(client, "session")).rejects.toThrow("did not advance");
  });
  it("starts a new turn on distinct codexhost.turnId or manual compaction after an incomplete turn", () => {
    const snapshot = projectHistory(
      info,
      [
        user("u1", "turn-1"),
        { ...assistant("cut off"), id: "a1" },
        user("u2", "turn-2"),
        {
          id: "c-auto",
          type: "compaction",
          reason: "auto",
          status: "completed",
          summary: "",
          recent: "",
          time: { created: 2 },
        },
        { ...assistant("recovered"), id: "a2" },
        idle("succeeded", "idle-2"),
        user("native-1", null),
        user("native-steered", null),
        { ...assistant("native cut off"), id: "a3" },
        {
          id: "c-manual",
          type: "compaction",
          reason: "manual",
          status: "completed",
          summary: "",
          recent: "",
          time: { created: 4 },
        },
        idle("succeeded", "idle-4"),
        user("native-2", null),
        { ...assistant("native cut off 2"), id: "a4" },
        user("u3", "turn-3"),
        { ...assistant("host after native"), id: "a5" },
        idle("succeeded", "idle-5"),
      ],
      100,
    );
    expect(snapshot.turns).toHaveLength(6);
    expect(snapshot.turns[0]).toMatchObject({
      nativeTurnRef: { nativeTurnKey: "u1" },
      input: [{ text: "u1" }],
      outcome: { status: "unknown" },
    });
    expect(snapshot.turns[0]?.checkpoint).toBeUndefined();
    expect(snapshot.turns[1]).toMatchObject({
      nativeTurnRef: { nativeTurnKey: "u2" },
      input: [{ text: "u2" }],
      outcome: { status: "succeeded" },
      checkpoint: { checkpointId: "idle-2" },
    });
    expect(snapshot.turns[1]?.items.map(({ item }) => item.type)).toEqual([
      "contextCompaction",
      "agentMessage",
    ]);
    expect(snapshot.turns[2]).toMatchObject({
      nativeTurnRef: { nativeTurnKey: "native-1" },
      input: [{ text: "native-1" }, { text: "native-steered" }],
      outcome: { status: "unknown" },
    });
    expect(snapshot.turns[3]).toMatchObject({
      nativeTurnRef: { nativeTurnKey: "c-manual" },
      input: [],
      outcome: { status: "succeeded" },
      checkpoint: { checkpointId: "idle-4" },
    });
    expect(snapshot.turns[3]?.items.map(({ item }) => item.type)).toEqual(["contextCompaction"]);
    expect(snapshot.turns[4]).toMatchObject({
      nativeTurnRef: { nativeTurnKey: "native-2" },
      input: [{ text: "native-2" }],
      outcome: { status: "unknown" },
    });
    expect(snapshot.turns[5]).toMatchObject({
      nativeTurnRef: { nativeTurnKey: "u3" },
      input: [{ text: "u3" }],
      outcome: { status: "succeeded" },
      checkpoint: { checkpointId: "idle-5" },
    });
  });
  it("skips session.diff for turns in skipDiffTurnKeys while loading diffs for other completed turns", async () => {
    const messages: SessionMessageInfo[] = [
      user("u1", "turn-1"),
      { ...assistant("first"), id: "a1", snapshot: { files: ["old.ts"] } },
      idle("succeeded", "idle-1"),
      user("u2", "turn-2"),
      { ...assistant("second"), id: "a2", snapshot: { files: ["new.ts"] } },
      idle("succeeded", "idle-2"),
    ];
    const diff = vi.fn(async (): Promise<FileDiffInfo[]> => [
      {
        file: "new.ts",
        patch: "@@ -0,0 +1 @@\n+x\n",
        additions: 1,
        deletions: 0,
        status: "added",
      },
    ]);
    const client = {
      message: { list: vi.fn(async () => ({ data: messages, cursor: {} })) },
      session: { diff },
    } as unknown as OpenCodeClient;
    const { snapshot } = await readHistory(client, info, 100, models.index, new Set(["u1"]));
    expect(diff).toHaveBeenCalledTimes(1);
    expect(diff).toHaveBeenCalledWith({ sessionID: info.id, from: "u2" });
    expect(snapshot.turns[0]?.items.some(({ item }) => item.type === "fileChange")).toBe(false);
    expect(snapshot.turns[1]?.items.some(({ item }) => item.type === "fileChange")).toBe(true);
  });
});

describe("OpenCode v2 Session lifecycle", () => {
  it.each(["at completion", "after completion"])("publishes the native title %s", async (when) => {
    const f = fixture();
    const placeholder = "New session - 2026-11-21T12:00:00.000Z";
    const title = "Explain the host protocol";
    f.client.session.get.mockResolvedValue({ ...info, title: placeholder });
    await f.start();
    expect(f.session.capabilities.nativeAutoTitle).toBe(true);
    expect((await f.turn()).ok).toBe(true);
    if (when === "at completion") f.client.session.get.mockResolvedValue({ ...info, title });
    f.messages.push(assistant("Done."), idle());
    f.emit("session.execution.succeeded");
    await vi.waitFor(() => expect(f.completed()).toHaveLength(1));

    if (when === "after completion") {
      f.emit("session.renamed", { title: placeholder });
      f.emit("session.renamed", { sessionID: "other", title: "Other Session" });
      f.emit("session.renamed", { title });
    }
    await vi.waitFor(() =>
      expect(
        f.events.filter(
          (output) => output.kind === "event" && output.event.type === "session.title.changed",
        ),
      ).toEqual([{ kind: "event", event: { type: "session.title.changed", title } }]),
    );
  });

  it.each([false, true])(
    "completes reasoning and text with independent ordinals (before admission: %s)",
    async (beforeAdmission) => {
      const f = fixture();
      await f.start();
      const stream = () => {
        f.emit("session.step.started", { assistantMessageID: "assistant" });
        for (const [type, delta] of [
          ["reasoning", "Thinking."],
          ["text", "Done."],
        ]) {
          f.emit(`session.${type}.delta`, {
            assistantMessageID: "assistant",
            ordinal: 0,
            delta,
          });
        }
      };
      if (beforeAdmission) {
        f.prompt.mockImplementationOnce(async () => {
          f.messages.push(user());
          stream();
          // Let the event pump consume the deltas before admitting the Host Turn.
          await new Promise<void>((resolve) => setImmediate(resolve));
          return { id: "inbox" };
        });
      }
      expect((await f.turn()).ok).toBe(true);
      if (!beforeAdmission) stream();
      await vi.waitFor(() => expect(JSON.stringify(f.events)).toContain("Done."));
      const message = assistant("Done.");
      message.content.unshift({ type: "reasoning", text: "Thinking." });
      f.messages.push(message, idle());
      f.emit("session.execution.succeeded");
      await vi.waitFor(() => expect(f.completed()).toHaveLength(1));

      const ui = new CodexTurnProjector({
        threadId: "thread",
        turnId: hostTurnIdSchema.parse("host-turn"),
        cwd: "/workspace",
        startedAtMs: 1,
      });
      for (const output of f.events) {
        if (output.kind !== "event") continue;
        const event = output.event;
        if (
          event.type === "turn.started" ||
          event.type === "item.started" ||
          event.type === "item.updated" ||
          event.type === "item.completed" ||
          event.type === "turn.completed"
        )
          ui.project(event);
      }
      expect(ui.completed).toBe(true);
      expect(f.completed()[0]).toMatchObject({ event: { outcome: { status: "succeeded" } } });
      const started = f.events.flatMap((output) =>
        output.kind === "event" && output.event.type === "item.started" ? [output.event.item] : [],
      );
      expect(started).toEqual([
        { type: "reasoning", itemId: "assistant:reasoning:0", text: "Thinking." },
        { type: "agentMessage", itemId: "assistant:text:0", text: "Done." },
      ]);
      const snapshot = await f.session.readSnapshot();
      expect(snapshot.ok && snapshot.value.turns[0]?.items.map(({ item }) => item)).toEqual(
        started,
      );
      expect(
        f.events.some(
          (output) => output.kind === "event" && output.event.type === "session.faulted",
        ),
      ).toBe(false);
    },
  );

  it("keeps a background wake after idle separate while the foreground Turn settles", async () => {
    const f = fixture();
    await f.start();
    await f.turn();
    const notice = {
      type: "synthetic" as const,
      id: "job",
      text: "job completed",
      time: { created: 4 },
      metadata: { source: "shell", jobID: "j1" },
    };
    f.messages.push({ ...notice, id: "during" }, assistant("first"), idle(), notice);
    f.client.session.active.mockResolvedValue({ session: { type: "running" } });
    f.emit("session.execution.succeeded");
    f.emit("session.execution.started");
    f.emit("session.step.started", { assistantMessageID: "reply" });
    f.emit("session.text.delta", { assistantMessageID: "reply", ordinal: 0, delta: "follow-up" });
    await vi.waitFor(() => expect(f.completed()).toHaveLength(1));
    expect(f.session.hasBackgroundWork()).toBe(true);
    expect(f.completed()[0]).toMatchObject({
      event: { nativeTurnRef: { nativeTurnKey: "user" }, outcome: { status: "succeeded" } },
    });
    expect(
      f.events.flatMap((output) =>
        output.kind === "event" && output.event.type === "item.completed"
          ? [output.event.snapshot.item]
          : [],
      ),
    ).toMatchObject([{ type: "agentMessage", text: "first" }]);
    f.messages.push({ ...assistant("follow-up"), id: "reply" }, idle("succeeded", "wake-idle"));
    f.emit("session.execution.succeeded");
    await vi.waitFor(() => expect(f.session.hasBackgroundWork()).toBe(false));
    // A new execution can be active before its start event reaches the Adapter.
    expect(await f.session.readBackgroundWork()).toBe(true);
    f.client.session.active.mockResolvedValue({});
    expect(await f.session.readBackgroundWork()).toBe(false);
    const snapshot = await f.session.readSnapshot();
    expect(snapshot.ok && snapshot.value.turns).toMatchObject([
      { input: [{ text: "user" }], items: [{ item: { text: "first" } }] },
      {
        nativeTurnRef: { nativeTurnKey: "job" },
        checkpoint: { checkpointId: "wake-idle" },
        input: [],
        items: [{ item: { type: "agentMessage", text: "follow-up" } }],
      },
    ]);
  });

  it("keeps native cancellation when transient text was not committed", async () => {
    const f = fixture();
    await f.start();
    await f.turn();
    f.emit("session.step.started", { assistantMessageID: "assistant" });
    f.emit("session.text.delta", { assistantMessageID: "assistant", ordinal: 0, delta: "partial" });
    await vi.waitFor(() => expect(JSON.stringify(f.events)).toContain("partial"));
    f.messages.push(assistant(""), idle("interrupted"));
    f.emit("session.execution.interrupted");
    await vi.waitFor(() => expect(f.completed()).toHaveLength(1));
    expect(f.completed()[0]).toMatchObject({ event: { outcome: { status: "cancelled" } } });
    expect(f.events).toContainEqual(
      expect.objectContaining({
        event: expect.objectContaining({
          type: "item.completed",
          snapshot: expect.objectContaining({ item: expect.objectContaining({ text: "" }) }),
        }),
      }),
    );
    expect(f.events.some((e) => e.kind === "event" && e.event.type === "session.faulted")).toBe(
      false,
    );
  });

  it("does not interrupt work owned by another native client when rejecting a start", async () => {
    const f = fixture();
    await f.start();
    f.client.session.active.mockResolvedValue({ session: { type: "running" } });
    expect((await f.turn()).ok).toBe(false);
    expect(f.interrupt).not.toHaveBeenCalled();
    expect(f.prompt).not.toHaveBeenCalled();
  });
  it("buffers pre-admission deltas and reconciles durable text without duplication", async () => {
    const f = fixture();
    await f.start();
    let accept!: () => void;
    f.prompt.mockImplementationOnce(async () => {
      f.messages.push(user());
      f.emit("session.step.started", { assistantMessageID: "assistant" });
      f.emit("session.text.delta", { assistantMessageID: "assistant", ordinal: 0, delta: "Hello" });
      await new Promise<void>((resolve) => {
        accept = resolve;
      });
      return { id: "inbox" };
    });
    const starting = f.turn();
    await vi.waitFor(() => expect(accept).toBeTypeOf("function"));
    expect(f.events).toEqual([]);
    accept();
    expect((await starting).ok).toBe(true);
    f.messages.push(assistant("Hello world"));
    f.emit("session.text.ended", {
      assistantMessageID: "assistant",
      ordinal: 0,
      text: "Hello world",
    });
    await vi.waitFor(() => expect(JSON.stringify(f.events)).toContain(" world"));
    // A delayed transient delta must not be appended to an already newer durable value.
    f.emit("session.text.delta", { assistantMessageID: "assistant", ordinal: 0, delta: " world" });
    f.messages.push(idle());
    f.emit("session.execution.succeeded");
    await vi.waitFor(() => expect(f.completed()).toHaveLength(1));
    expect(f.completed()[0]).toMatchObject({ event: { outcome: { status: "succeeded" } } });
    const starts = f.events.filter((e) => e.kind === "event" && e.event.type === "item.started");
    expect(starts).toHaveLength(1);
    expect(
      f.events.filter((e) => e.kind === "event" && e.event.type === "item.updated"),
    ).toHaveLength(1);
  });
  it("replaces streamed text and reasoning with authoritative durable history", async () => {
    const f = fixture();
    await f.start();
    await f.turn();
    f.emit("session.step.started", { assistantMessageID: "assistant" });
    for (const [type, delta] of [
      ["reasoning", "Draft thought"],
      ["text", "Draft answer"],
    ] as const)
      f.emit(`session.${type}.delta`, {
        assistantMessageID: "assistant",
        ordinal: 0,
        delta,
      });
    await vi.waitFor(() => expect(JSON.stringify(f.events)).toContain("Draft answer"));
    const message = assistant("Final answer.");
    message.content.unshift({ type: "reasoning", text: "Final thought." });
    f.messages.push(message);
    f.emit("session.reasoning.ended", {
      assistantMessageID: "assistant",
      ordinal: 0,
      text: "Final thought.",
    });
    f.emit("session.text.ended", {
      assistantMessageID: "assistant",
      ordinal: 0,
      text: "Final answer.",
    });
    await vi.waitFor(() =>
      expect(f.events).toContainEqual(
        expect.objectContaining({
          kind: "event",
          event: expect.objectContaining({
            type: "item.updated",
            update: { type: "text.replace", text: "Final answer." },
          }),
        }),
      ),
    );
    expect(f.events).toContainEqual(
      expect.objectContaining({
        kind: "event",
        event: expect.objectContaining({
          type: "item.updated",
          update: { type: "text.replace", text: "Final thought." },
        }),
      }),
    );
    f.messages.push(idle());
    f.emit("session.execution.succeeded");
    await vi.waitFor(() => expect(f.completed()).toHaveLength(1));
    expect(f.completed()[0]).toMatchObject({ event: { outcome: { status: "succeeded" } } });
    expect(f.events.some((e) => e.kind === "event" && e.event.type === "session.faulted")).toBe(
      false,
    );

    const ui = new CodexTurnProjector({
      threadId: "thread",
      turnId: hostTurnIdSchema.parse("host-turn"),
      cwd: "/workspace",
      startedAtMs: 1,
    });
    const wire: unknown[] = [];
    let completedTurn: unknown;
    for (const output of f.events) {
      if (output.kind !== "event") continue;
      const event = output.event;
      if (
        event.type === "turn.started" ||
        event.type === "item.started" ||
        event.type === "item.updated" ||
        event.type === "item.completed" ||
        event.type === "turn.completed"
      ) {
        const projected = ui.project(event);
        wire.push(...projected.messages);
        completedTurn = projected.completedTurn;
      }
    }
    expect(ui.completed).toBe(true);
    expect(completedTurn).toMatchObject({
      status: "completed",
      items: expect.arrayContaining([
        expect.objectContaining({
          id: "assistant:text:0",
          type: "agentMessage",
          text: "Final answer.",
        }),
        expect.objectContaining({
          id: "assistant:reasoning:0",
          type: "commandExecution",
          aggregatedOutput: "Final thought.",
        }),
      ]),
    });
    expect(wire).toContainEqual(
      expect.objectContaining({
        method: "item/completed",
        params: expect.objectContaining({
          item: expect.objectContaining({
            id: "assistant:text:0",
            text: "Final answer.",
          }),
        }),
      }),
    );
  });
  it("does not let missed-delta transient SSE events overwrite authoritative durable text", async () => {
    const f = fixture();
    await f.start();
    await f.turn();
    f.emit("session.step.started", { assistantMessageID: "assistant" });
    // Receive the first delta, while a middle delta (" world") is dropped on the SSE stream.
    f.emit("session.text.delta", { assistantMessageID: "assistant", ordinal: 0, delta: "Hello" });
    await vi.waitFor(() => expect(JSON.stringify(f.events)).toContain("Hello"));

    // Durable history catches up with the complete text including the dropped middle chunk.
    const msg = assistant("Hello world");
    f.messages.push(msg);
    f.emit("session.step.started", { assistantMessageID: "assistant" });
    await vi.waitFor(() =>
      expect(f.events).toContainEqual(
        expect.objectContaining({
          kind: "event",
          event: expect.objectContaining({
            type: "item.updated",
            update: { type: "text.append", text: " world" },
          }),
        }),
      ),
    );

    // Subsequent transient delta produces a lagging/divergent fragment ("Hello!"); it must NOT
    // emit text.replace and clobber the authoritative durable text ("Hello world").
    f.emit("session.text.delta", { assistantMessageID: "assistant", ordinal: 0, delta: "!" });
    expect(
      f.events.some(
        (e) =>
          e.kind === "event" &&
          e.event.type === "item.updated" &&
          e.event.update.type === "text.replace",
      ),
    ).toBe(false);

    // Next durable reconcile advances cleanly from "Hello world" to "Hello world!".
    msg.content = [{ type: "text", text: "Hello world!" }];
    f.emit("session.text.ended", {
      assistantMessageID: "assistant",
      ordinal: 0,
      text: "Hello world!",
    });
    f.messages.push(idle());
    f.emit("session.execution.succeeded");
    await vi.waitFor(() => expect(f.completed()).toHaveLength(1));
    expect(f.completed()[0]).toMatchObject({ event: { outcome: { status: "succeeded" } } });
    expect(f.events).toContainEqual(
      expect.objectContaining({
        kind: "event",
        event: expect.objectContaining({
          type: "item.updated",
          update: { type: "text.append", text: "!" },
        }),
      }),
    );
    expect(f.events).toContainEqual(
      expect.objectContaining({
        kind: "event",
        event: expect.objectContaining({
          type: "item.completed",
          snapshot: expect.objectContaining({
            item: expect.objectContaining({
              itemId: "assistant:text:0",
              text: "Hello world!",
            }),
          }),
        }),
      }),
    );
    expect(
      f.events.some(
        (e) =>
          e.kind === "event" &&
          e.event.type === "item.updated" &&
          e.event.update.type === "text.replace",
      ),
    ).toBe(false);
    expect(f.events.some((e) => e.kind === "event" && e.event.type === "session.faulted")).toBe(
      false,
    );
  });

  it("does not finish on interrupt acknowledgement and ignores late old-turn deltas", async () => {
    const f = fixture();
    await f.start();
    await f.turn();
    expect(
      await f.session.execute({ type: "turn.cancel", turnId: hostTurnIdSchema.parse("host-turn") }),
    ).toMatchObject({ ok: true });
    expect(f.completed()).toHaveLength(0);
    f.messages.push(idle("interrupted"));
    f.emit("session.execution.interrupted");
    await vi.waitFor(() => expect(f.completed()).toHaveLength(1));
    expect(f.completed()[0]).toMatchObject({ event: { outcome: { status: "cancelled" } } });
    const length = f.events.length;
    f.emit("session.text.delta", { assistantMessageID: "old", ordinal: 0, delta: "late" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(f.events).toHaveLength(length);
  });
  it("publishes safely representable cumulative counts when their sum overflows", () => {
    const f = fixture({
      ...info,
      tokens: {
        input: Number.MAX_SAFE_INTEGER,
        output: 1,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
    });
    expect(f.session.initialUsage).toMatchObject({
      inputTokens: Number.MAX_SAFE_INTEGER,
      outputTokens: 1,
      reasoningOutputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
    });
    expect(f.session.initialUsage?.totalTokens).toBeUndefined();

    const overflowingOutput = fixture({
      ...info,
      tokens: {
        input: 1,
        output: Number.MAX_SAFE_INTEGER,
        reasoning: 1,
        cache: { read: 0, write: 0 },
      },
    }).session.initialUsage;
    expect(overflowingOutput?.outputTokens).toBeUndefined();
    expect(overflowingOutput?.totalTokens).toBeUndefined();
    expect(overflowingOutput).toMatchObject({ inputTokens: 1, reasoningOutputTokens: 1 });
  });
  it("replays metered history on open and meters each finished step once", async () => {
    const tokens = { input: 10, output: 4, reasoning: 2, cache: { read: 30, write: 5 } };
    const f = fixture({ ...info, tokens });
    expect(projectTokenUsage(f.session.initialUsage)).toEqual({
      uncachedInputTokens: 10,
      outputTokens: 6,
      cacheReadTokens: 30,
      cacheWriteTokens: 5,
    });
    expect(f.session.initialUsage).toMatchObject({
      inputTokens: 45,
      outputTokens: 6,
      reasoningOutputTokens: 2,
      cachedInputTokens: 30,
      cacheWriteInputTokens: 5,
      totalTokens: 51,
    });
    f.messages.push(user("earlier"), {
      ...assistant("earlier answer"),
      id: "assistant-earlier",
      time: { created: 2, streamed: 3, completed: 9 },
      tokens,
    });
    // An unfinished step has no Tokens and no usage.
    f.messages.push({ ...assistant("cut off"), id: "assistant-unfinished" });
    f.messages.push({ ...idle(), id: "idle-earlier" });
    await f.start();
    expect(f.usage).toEqual([
      {
        type: "usage.request",
        request: {
          requestId: "assistant-earlier",
          historical: true,
          model: "model",
          provider: "test",
          inputTokens: 45,
          cachedInputTokens: 30,
          cacheWriteInputTokens: 5,
          outputTokens: 6,
          reasoningOutputTokens: 2,
        },
      },
      { type: "usage.history", complete: true },
    ]);

    await f.turn();
    const beforeOutput = Date.now();
    f.emit("session.step.started", { assistantMessageID: "assistant-live" });
    f.emit("session.reasoning.delta", {
      assistantMessageID: "assistant-live",
      ordinal: 0,
      delta: "thinking",
    });
    // The native event stream is consumed asynchronously, so the observation can land later.
    const streamed = Date.now() + 2_000;
    const completed = streamed + 68_000;
    f.messages.push({
      ...assistant("live answer"),
      id: "assistant-live",
      // Native steps can finish long after streaming while their tools execute.
      time: { created: beforeOutput - 5_000, streamed, completed },
      tokens: { input: 1, output: 8, reasoning: 0, cache: { read: 0, write: 0 } },
    });
    f.client.session.get.mockResolvedValue({
      ...info,
      tokens: { ...tokens, input: 11, output: 12 },
    });
    f.emit("session.step.ended", { assistantMessageID: "assistant-live" });
    f.messages.push(idle());
    f.emit("session.execution.succeeded");
    await vi.waitFor(() => expect(f.completed()).toHaveLength(1));
    expect(f.events).toContainEqual(
      expect.objectContaining({
        event: expect.objectContaining({
          type: "session.usage.changed",
          usage: expect.objectContaining({
            inputTokens: 46,
            outputTokens: 14,
            reasoningOutputTokens: 2,
            cachedInputTokens: 30,
            cacheWriteInputTokens: 5,
            totalTokens: 60,
          }),
        }),
      }),
    );
    const updated = f.events
      .map((entry) => (entry.kind === "event" ? entry.event : null))
      .findLast((event) => event?.type === "session.usage.changed");
    expect(
      projectTokenUsage(updated?.type === "session.usage.changed" ? updated.usage : null),
    ).toEqual({
      uncachedInputTokens: 11,
      outputTokens: 14,
      cacheReadTokens: 30,
      cacheWriteTokens: 5,
    });
    const live = f.usage.filter(
      (event) => event.type === "usage.request" && event.request.requestId === "assistant-live",
    );
    expect(live).toEqual([
      {
        type: "usage.request",
        request: expect.objectContaining({ outputTokens: 8, completedAtMs: streamed }),
      },
    ]);
    expect(live[0]).not.toHaveProperty("request.historical");
    const started = live[0]?.type === "usage.request" ? live[0].request.startedAtMs : undefined;
    // Timed from the observed first output, not from creation or OpenCode's `streamed`.
    expect(started).toBeGreaterThanOrEqual(beforeOutput);
    expect(started).toBeLessThan(streamed);
  });
  it.each([
    [
      "hidden body with reasoning start",
      "session.reasoning.started",
      800,
      400,
      1000,
      21000,
      31000,
      "think",
    ],
    [
      "sample-like observed reasoning",
      "session.reasoning.delta",
      477,
      423,
      1794764248416,
      1794764252308,
      1794764256401,
      "think",
    ],
    ["unobserved positive reasoning", undefined, 800, 400, 1000, 21000, 31000, "think"],
    ["known-zero text", undefined, 0, 400, 1000, 21000, 31000, "think"],
    ["empty reasoning delta", "session.reasoning.delta", 800, 400, 1000, 21000, 31000, ""],
  ] as const)(
    "only times a reliable reasoning-inclusive boundary: %s",
    async (_name, reasoningEvent, reasoning, output, first, text, streamed, delta) => {
      const f = fixture();
      await f.start();
      await f.turn();
      const now = vi.spyOn(Date, "now").mockReturnValue(first);
      try {
        f.emit("session.step.started", { assistantMessageID: "assistant" });
        if (reasoningEvent)
          f.emit(reasoningEvent, {
            assistantMessageID: "assistant",
            ordinal: 0,
            ...(reasoningEvent === "session.reasoning.delta" ? { delta } : {}),
          });
        await new Promise<void>((resolve) => setImmediate(resolve));
        now.mockReturnValue(text);
        f.emit("session.text.delta", {
          assistantMessageID: "assistant",
          ordinal: 0,
          delta: "answer",
        });
        await new Promise<void>((resolve) => setImmediate(resolve));
        f.messages.push({
          ...assistant("answer"),
          time: { created: first - 500, streamed, completed: streamed + 68000 },
          tokens: { input: 1, output, reasoning, cache: { read: 0, write: 0 } },
        });
        f.emit("session.step.ended", { assistantMessageID: "assistant" });
      } finally {
        now.mockRestore();
      }
      const requests = () => f.usage.filter((e) => e.type === "usage.request");
      await vi.waitFor(() => expect(requests()).toHaveLength(1));
      const request = requests()[0];
      expect(request).toMatchObject({
        request: { outputTokens: output + reasoning, reasoningOutputTokens: reasoning },
      });
      if (reasoning === 0 || (reasoningEvent && delta))
        expect(request).toMatchObject({
          request: { startedAtMs: reasoningEvent ? first : text, completedAtMs: streamed },
        });
      else {
        expect(request).not.toHaveProperty("request.startedAtMs");
        expect(request).not.toHaveProperty("request.completedAtMs");
      }
      // Reconciliation and repeated completion notifications must not publish the step twice.
      f.messages.push(idle());
      f.emit("session.step.ended", { assistantMessageID: "assistant" });
      f.emit("session.execution.succeeded");
      await vi.waitFor(() => expect(f.completed()).toHaveLength(1));
      expect(requests()).toHaveLength(1);
    },
  );

  it("does not reuse reasoning provenance across steps or poison later known-zero text", async () => {
    const f = fixture();
    await f.start();
    await f.turn();
    const requests = () => f.usage.filter((e) => e.type === "usage.request");
    for (const [index, reasoning] of [800, 800, 0].entries()) {
      const id = `step-${index}`;
      const first = 1000 + index * 40000;
      const now = vi.spyOn(Date, "now").mockReturnValue(first);
      try {
        f.emit("session.step.started", { assistantMessageID: id });
        if (index === 0)
          f.emit("session.reasoning.started", { assistantMessageID: id, ordinal: 0 });
        await new Promise<void>((resolve) => setImmediate(resolve));
        now.mockReturnValue(first + 20000);
        f.emit("session.text.delta", { assistantMessageID: id, ordinal: 0, delta: "answer" });
        await new Promise<void>((resolve) => setImmediate(resolve));
        f.messages.push({
          ...assistant("answer"),
          id,
          time: { created: first - 500, streamed: first + 30000 },
          tokens: { input: 1, output: 400, reasoning, cache: { read: 0, write: 0 } },
        });
        f.emit("session.step.ended", { assistantMessageID: id });
      } finally {
        now.mockRestore();
      }
      await vi.waitFor(() => expect(requests()).toHaveLength(index + 1));
    }
    expect(requests()[0]).toMatchObject({
      request: { outputTokens: 1200, startedAtMs: 1000, completedAtMs: 31000 },
    });
    expect(requests()[1]).toMatchObject({ request: { outputTokens: 1200 } });
    expect(requests()[1]).not.toHaveProperty("request.startedAtMs");
    expect(requests()[1]).not.toHaveProperty("request.completedAtMs");
    expect(requests()[2]).toMatchObject({
      request: { outputTokens: 400, startedAtMs: 101000, completedAtMs: 111000 },
    });
    f.messages.push(idle());
    f.emit("session.execution.succeeded");
    await vi.waitFor(() => expect(f.completed()).toHaveLength(1));
  });

  it("restores recent CH and context, updating both before tool waits end and at Turn completion", async () => {
    const model = (providerID: string, context: number) =>
      ({
        providerID,
        id: "model",
        name: "Model",
        enabled: true,
        variants: [],
        limit: { context },
      }) as unknown as ModelInfo;
    const f = fixture(
      { ...info, model: { providerID: "other", id: "model" } },
      v2Catalog([model("other", 2_000), model("test", 1_000)], null),
    );
    f.messages.push(
      user("history"),
      {
        ...assistant("older"),
        id: "older",
        tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 99, write: 0 } },
      },
      {
        ...assistant("latest"),
        tokens: { input: 20, output: 3, reasoning: 2, cache: { read: 60, write: 20 } },
      },
      idle(),
    );
    const latestUsage = () =>
      f.events.findLast((e) => e.kind === "event" && e.event.type === "session.usage.changed");
    await f.start();
    await vi.waitFor(() =>
      expect(latestUsage()).toMatchObject({
        event: {
          usage: { cacheHitRatePercent: 60, contextUsedTokens: 105, contextWindowTokens: 1_000 },
        },
      }),
    );
    await f.turn();
    f.messages.push({
      ...assistant("tool call"),
      id: "live",
      model: { providerID: "other", id: "model" },
      tokens: { input: 100, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    });
    f.emit("session.step.ended", { assistantMessageID: "live" });
    await vi.waitFor(() =>
      expect(latestUsage()).toMatchObject({
        event: {
          usage: { cacheHitRatePercent: 0, contextUsedTokens: 101, contextWindowTokens: 2_000 },
        },
      }),
    );
    f.messages.push({
      type: "compaction",
      id: "compact",
      reason: "auto",
      status: "completed",
      time: { created: 4 },
      summary: "summary",
      recent: "",
    });
    f.emit("session.compaction.ended");
    await vi.waitFor(() => {
      expect(latestUsage()).toMatchObject({ event: { usage: { cacheHitRatePercent: 0 } } });
      expect(latestUsage()).not.toHaveProperty("event.usage.contextUsedTokens");
      expect(latestUsage()).not.toHaveProperty("event.usage.contextWindowTokens");
    });
    // The first post-compaction step restores context even with an unchanged cache hit rate.
    f.messages.push({
      ...assistant("next step"),
      id: "next",
      model: { providerID: "other", id: "model" },
      tokens: { input: 120, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
    });
    f.emit("session.step.ended", { assistantMessageID: "next" });
    await vi.waitFor(() =>
      expect(latestUsage()).toMatchObject({
        event: { usage: { contextUsedTokens: 122, contextWindowTokens: 2_000 } },
      }),
    );
    expect(f.completed()).toHaveLength(0);
    f.messages.push({ ...idle(), id: "live-idle" });
    f.emit("session.execution.succeeded");
    await vi.waitFor(() => expect(f.completed()).toHaveLength(1));
    expect(latestUsage()).toMatchObject({
      event: {
        usage: { cacheHitRatePercent: 0, contextUsedTokens: 122, contextWindowTokens: 2_000 },
        observedForTurnId: "host-turn",
      },
    });
    expect(f.usage.filter((e) => e.type === "usage.request")).toHaveLength(4);
  });

  it("keeps CH in native order when an older request's usage arrives late", async () => {
    const f = fixture();
    f.messages.push(
      user("history"),
      { ...assistant("older"), id: "older" },
      {
        ...assistant("latest"),
        tokens: { input: 20, output: 1, reasoning: 0, cache: { read: 60, write: 20 } },
      },
      idle(),
    );
    await f.start();
    await f.turn();
    f.messages[1] = {
      ...assistant("older"),
      id: "older",
      tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 99, write: 0 } },
    };
    f.emit("session.updated");
    await vi.waitFor(() =>
      expect(f.usage.filter((e) => e.type === "usage.request")).toHaveLength(2),
    );
    const cacheEvents = f.events.filter(
      (e) => e.kind === "event" && e.event.type === "session.usage.changed",
    );
    expect(cacheEvents).toHaveLength(1);
    expect(cacheEvents[0]).toMatchObject({ event: { usage: { cacheHitRatePercent: 60 } } });
  });

  it.each([0, -1, Number.NaN, undefined])(
    "clears old CH for zero input or invalid cache %s",
    async (cached) => {
      const f = fixture();
      f.messages.push(
        user("history"),
        {
          ...assistant("history"),
          tokens: { input: 20, output: 1, reasoning: 0, cache: { read: 80, write: 0 } },
        },
        idle(),
      );
      await f.start();
      await f.turn();
      f.messages.push({
        ...assistant("unknown"),
        id: "live",
        tokens: { input: 0, output: 1, reasoning: 0, cache: { read: cached as number, write: 0 } },
      });
      f.emit("session.step.ended", { assistantMessageID: "live" });
      await vi.waitFor(() => {
        const changes = f.events.filter(
          (e) => e.kind === "event" && e.event.type === "session.usage.changed",
        );
        expect(changes).toHaveLength(2);
        expect(changes.at(-1)).not.toHaveProperty("event.usage.cacheHitRatePercent");
      });
      expect(f.completed()).toHaveLength(0);
    },
  );

  it("keeps usage but omits timing when the stream end is unavailable", () => {
    const request = v2UsageRequest(
      {
        ...assistant("interrupted"),
        time: { created: 1, completed: 70_000 },
        tokens: { input: 1, output: 8, reasoning: 0, cache: { read: 0, write: 0 } },
      },
      false,
      { firstOutputAtMs: 1_000, reasoningObserved: false },
    );
    expect(request).toMatchObject({ outputTokens: 8 });
    expect(request).not.toHaveProperty("startedAtMs");
    expect(request).not.toHaveProperty("completedAtMs");
  });
  it("does not treat a missing native reasoning count as known zero", () => {
    const message = {
      ...assistant("answer"),
      time: { created: 1, streamed: 31000 },
      tokens: { input: 1, output: 400, reasoning: 0, cache: { read: 0, write: 0 } },
    };
    // OpenCode requires reasoning in its token schema; a malformed response stays unusable.
    Reflect.deleteProperty(message.tokens, "reasoning");
    expect(() =>
      v2UsageRequest(message, false, { firstOutputAtMs: 21000, reasoningObserved: false }),
    ).toThrow();
  });

  it("rejects concurrent starts and emits no lifecycle for rejected admission", async () => {
    const f = fixture();
    await f.start();
    f.prompt.mockRejectedValueOnce(new Error("rejected"));
    expect((await f.turn()).ok).toBe(false);
    expect(f.events).toEqual([]);
    await f.turn();
    expect((await f.turn()).ok).toBe(false);
    expect(
      f.events.filter((e) => e.kind === "event" && e.event.type === "turn.started"),
    ).toHaveLength(1);
  });
  it("rejects turn.steer without submitting another prompt", async () => {
    const f = fixture();
    await f.start();
    await f.turn();
    const calls = f.prompt.mock.calls.length;
    const steered = await f.session.execute({
      type: "turn.steer",
      turnId: hostTurnIdSchema.parse("host-turn"),
      input: [{ type: "text", text: "change direction" }],
    });
    expect(steered).toMatchObject({ ok: false, error: { code: "unsupported" } });
    expect(f.prompt.mock.calls.length).toBe(calls);
  });
  it("closes the owned connection if rejected admission cannot be interrupted", async () => {
    const f = fixture();
    await f.start();
    f.prompt.mockRejectedValueOnce(new Error("lost admission response"));
    f.interrupt.mockRejectedValue(new Error("unavailable"));
    expect((await f.turn()).ok).toBe(false);
    expect(f.connection.close).toHaveBeenCalledOnce();
    expect(f.events).toContainEqual(
      expect.objectContaining({
        kind: "event",
        event: expect.objectContaining({ type: "session.faulted" }),
      }),
    );
    expect((await f.turn()).ok).toBe(false);
  });
  it("does not reopen a settled approval from a stale native list", async () => {
    const f = fixture();
    await f.start();
    f.client.permission.list.mockResolvedValue([
      { id: "permission", sessionID: info.id, action: "edit", resources: ["file"] },
    ]);
    await f.turn();
    await vi.waitFor(() => expect(f.events.some((e) => e.kind === "interaction")).toBe(true));
    const pending = f.events.find((e) => e.kind === "interaction");
    if (pending?.kind !== "interaction") throw new Error("Missing approval");
    expect(
      (
        await f.session.execute({
          type: "interaction.respond",
          interactionId: pending.interaction.interactionId,
          response: { type: "approval", actionId: "once" },
        })
      ).ok,
    ).toBe(true);
    f.client.permission.list.mockClear();
    f.emit("session.updated");
    await vi.waitFor(() => expect(f.client.permission.list).toHaveBeenCalled());
    expect(f.events.filter((e) => e.kind === "interaction")).toHaveLength(1);
  });

  it("continues after an incomplete turn and skips baseline diffs during start and reconciliation", async () => {
    const f = fixture();
    f.messages.push(
      user("u0", "turn-0"),
      { ...assistant("old edit"), id: "a0", snapshot: { files: ["old.ts"] } },
      idle("succeeded", "idle-0"),
      user("u1", "turn-1"),
      { ...assistant("cut off"), id: "a1" },
    );
    f.client.session.diff.mockResolvedValue([
      {
        file: "new.ts",
        patch: "@@ -0,0 +1 @@\n+ok\n",
        additions: 1,
        deletions: 0,
        status: "added",
      },
    ]);
    await f.start();
    expect((await f.turn()).ok).toBe(true);
    expect(f.client.session.diff).not.toHaveBeenCalled();

    f.messages.push({ ...assistant("recovered"), id: "a2", snapshot: { files: ["new.ts"] } });
    f.emit("session.updated");
    await vi.waitFor(() =>
      expect(f.events).toContainEqual(
        expect.objectContaining({
          kind: "event",
          event: expect.objectContaining({ type: "item.started" }),
        }),
      ),
    );
    expect(f.client.session.diff).not.toHaveBeenCalled();

    f.messages.push(idle("succeeded", "idle-2"));
    f.emit("session.execution.succeeded");
    await vi.waitFor(() => expect(f.completed()).toHaveLength(1));
    expect(f.completed()[0]).toMatchObject({ event: { outcome: { status: "succeeded" } } });
    expect(f.client.session.diff).toHaveBeenCalledTimes(1);
    expect(f.client.session.diff).toHaveBeenCalledWith({ sessionID: info.id, from: "user" });

    const snapshot = await f.session.readSnapshot();
    expect(snapshot.ok).toBe(true);
    if (!snapshot.ok) throw new Error("Expected snapshot");
    expect(snapshot.value.turns.map((t) => t.outcome.status)).toEqual([
      "succeeded",
      "unknown",
      "succeeded",
    ]);
    expect(snapshot.value.turns[1]?.checkpoint).toBeUndefined();
    expect(snapshot.value.turns[2]?.checkpoint?.checkpointId).toBe("idle-2");
  });

  it("allows manual /compact after an incomplete turn", async () => {
    const f = fixture();
    f.messages.push(user("u1", "turn-1"), { ...assistant("cut off"), id: "a1" });
    f.compact.mockImplementationOnce(async () => {
      f.messages.push({
        id: "compact-1",
        type: "compaction",
        reason: "manual",
        status: "completed",
        summary: "",
        recent: "",
        time: { created: 4 },
      });
      return { id: "compact" };
    });
    await f.start();
    const result = await f.session.commands.execute({
      commandId: "opencode.compact",
      turnId: hostTurnIdSchema.parse("compact-turn"),
    });
    expect(result).toEqual({ ok: true, value: { turnId: "compact-turn" } });
    f.messages.push(idle("succeeded", "idle-compact"));
    f.emit("session.execution.succeeded");
    await vi.waitFor(() => expect(f.completed()).toHaveLength(1));
    expect(f.completed()[0]).toMatchObject({ event: { outcome: { status: "succeeded" } } });
    const snapshot = await f.session.readSnapshot();
    expect(snapshot.ok && snapshot.value.turns.map((t) => t.outcome.status)).toEqual([
      "unknown",
      "succeeded",
    ]);
  });

  it("discovers v2 live commands, filters excluded/skills, executes native session.command, and degrades on failure or timeout", async () => {
    const adapter = new V2Adapter({});
    expect(adapter.liveCommandCatalog).toBe(true);
    expect(adapter.commandCatalog.source).toBe("static");

    const f = fixture();
    expect(f.session.commands.staticCatalog).toEqual(adapter.commandCatalog);
    f.commandList.mockResolvedValue({
      location: { directory: info.location.directory },
      data: [
        { name: "review", description: "Review code" },
        { name: "clear", description: "Excluded lifecycle command" },
        { name: "frontend-design", description: "Native skill" },
      ],
    });
    f.skillList.mockResolvedValue({
      location: { directory: info.location.directory },
      data: [{ id: "skill-1", name: "frontend-design", description: "Native skill" }],
    });
    await f.start();

    const listed = await f.session.commands.list();
    expect(listed.ok).toBe(true);
    if (!listed.ok) throw new Error("Expected v2 live command list");
    expect(f.commandList).toHaveBeenCalledWith({
      location: { directory: info.location.directory },
    });
    expect(f.skillList).toHaveBeenCalledWith({
      location: { directory: info.location.directory },
    });
    expect(listed.value.source).toBe("live");
    expect(listed.value.commands.map(({ id, invocation }) => [id, invocation])).toEqual([
      ["opencode.compact", "/compact"],
      ["opencode.slash.review", "/review"],
    ]);
    expect(adapter.commandCatalog.commands).toHaveLength(1);

    // Excluded and skill entries cannot be executed.
    await expect(
      f.session.commands.execute({
        commandId: "opencode.slash.frontend-design",
        turnId: hostTurnIdSchema.parse("skill-turn"),
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "unsupported" } });
    await expect(
      f.session.commands.execute({
        commandId: "opencode.slash.clear",
        turnId: hostTurnIdSchema.parse("clear-turn"),
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "unsupported" } });

    // Execute live command through native client.session.command and reconcile user message without codexhost.turnId metadata.
    f.command.mockImplementationOnce(async () => {
      f.messages.push(user("cmd-user-1", null), assistant("Review complete"));
    });
    const execResult = await f.session.commands.execute({
      commandId: "opencode.slash.review",
      turnId: hostTurnIdSchema.parse("cmd-turn-1"),
      arguments: { text: "  focus security  " },
    });
    expect(execResult).toEqual({ ok: true, value: { turnId: "cmd-turn-1" } });
    expect(f.command).toHaveBeenCalledWith({
      sessionID: info.id,
      name: "review",
      text: "focus security",
      delivery: "queue",
    });
    f.messages.push(idle("succeeded", "idle-cmd-1"));
    f.emit("session.execution.succeeded");
    await vi.waitFor(() => expect(f.completed()).toHaveLength(1));
    expect(f.completed()[0]).toMatchObject({
      event: { turnId: "cmd-turn-1", outcome: { status: "succeeded" } },
    });

    // Ephemeral command callback that ends execution without appending a new turn still completes cleanly.
    const ephemeralResult = await f.session.commands.execute({
      commandId: "opencode.slash.review",
      turnId: hostTurnIdSchema.parse("cmd-turn-2"),
    });
    expect(ephemeralResult).toEqual({ ok: true, value: { turnId: "cmd-turn-2" } });
    f.emit("session.execution.succeeded");
    await vi.waitFor(() => expect(f.completed()).toHaveLength(2));
    expect(f.completed()[1]).toMatchObject({
      event: { turnId: "cmd-turn-2", ephemeral: true, outcome: { status: "succeeded" } },
    });

    // Ephemeral command preserves failed outcome error and completes live items with the same failure.
    const failedResult = await f.session.commands.execute({
      commandId: "opencode.slash.review",
      turnId: hostTurnIdSchema.parse("cmd-turn-failed"),
    });
    expect(failedResult).toEqual({ ok: true, value: { turnId: "cmd-turn-failed" } });
    f.emit("session.step.started", { assistantMessageID: "cmd-fail-assistant" });
    f.emit("session.text.delta", {
      assistantMessageID: "cmd-fail-assistant",
      ordinal: 0,
      delta: "partial failure",
    });
    await vi.waitFor(() => expect(JSON.stringify(f.events)).toContain("partial failure"));
    f.emit("session.execution.failed", { error: { type: "command", message: "command exploded" } });
    await vi.waitFor(() => expect(f.completed()).toHaveLength(3));
    expect(f.completed()[2]).toMatchObject({
      event: {
        turnId: "cmd-turn-failed",
        ephemeral: true,
        outcome: {
          status: "failed",
          error: { code: "nativeFailure", message: "command exploded", retryable: true },
        },
      },
    });
    expect(f.events).toContainEqual(
      expect.objectContaining({
        kind: "event",
        event: expect.objectContaining({
          type: "item.completed",
          turnId: "cmd-turn-failed",
          snapshot: expect.objectContaining({
            outcome: {
              status: "failed",
              error: { code: "nativeFailure", message: "command exploded", retryable: true },
            },
          }),
        }),
      }),
    );

    // Ephemeral command preserves interrupted reason on cancellation.
    const interruptedResult = await f.session.commands.execute({
      commandId: "opencode.slash.review",
      turnId: hostTurnIdSchema.parse("cmd-turn-interrupted"),
    });
    expect(interruptedResult).toEqual({ ok: true, value: { turnId: "cmd-turn-interrupted" } });
    f.emit("session.execution.interrupted", { reason: "user" });
    await vi.waitFor(() => expect(f.completed()).toHaveLength(4));
    expect(f.completed()[3]).toMatchObject({
      event: {
        turnId: "cmd-turn-interrupted",
        ephemeral: true,
        outcome: { status: "cancelled", reason: "user" },
      },
    });

    // Reject slash command when history contains an earlier native Turn without a durable terminal.
    const fUnknown = fixture({ ...info, id: "session-unknown" });
    fUnknown.commandList.mockResolvedValue({
      location: { directory: info.location.directory },
      data: [{ name: "review", description: "Review code" }],
    });
    fUnknown.messages.push(user("prior-open", "prior-turn"));
    await fUnknown.start();
    const unknownListed = await fUnknown.session.commands.list();
    expect(unknownListed.ok).toBe(true);
    const commandCallsBefore = fUnknown.command.mock.calls.length;
    const interruptCallsBefore = fUnknown.interrupt.mock.calls.length;
    const rejected = await fUnknown.session.commands.execute({
      commandId: "opencode.slash.review",
      turnId: hostTurnIdSchema.parse("cmd-turn-unknown"),
    });
    expect(rejected).toMatchObject({
      ok: false,
      error: { code: "invalidState", retryable: false },
    });
    expect(fUnknown.command).toHaveBeenCalledTimes(commandCallsBefore);
    expect(fUnknown.interrupt).toHaveBeenCalledTimes(interruptCallsBefore);

    // Discovery error degrades smoothly back to static catalog.
    f.commandList.mockRejectedValueOnce(new Error("rpc failure"));
    const afterError = await f.session.commands.list();
    expect(afterError).toEqual({ ok: true, value: adapter.commandCatalog });

    // Discovery timeout degrades smoothly back to static catalog.
    f.commandList.mockImplementationOnce(() => new Promise(() => undefined));
    const afterTimeout = await f.session.commands.list();
    expect(afterTimeout).toEqual({ ok: true, value: adapter.commandCatalog });

    // Cross-workspace isolation: a second session in another workspace gets its own live catalog.
    const fOther = fixture({ ...info, id: "session-b", location: { directory: "/workspace-b" } });
    fOther.commandList.mockResolvedValue({
      location: { directory: "/workspace-b" },
      data: [{ name: "deploy", description: "Workspace B deploy" }],
    });
    await fOther.start();
    const otherListed = await fOther.session.commands.list();
    expect(
      otherListed.ok && otherListed.value.commands.map(({ invocation }) => invocation),
    ).toEqual(["/compact", "/deploy"]);
    expect(adapter.commandCatalog.commands.map(({ invocation }) => invocation)).toEqual([
      "/compact",
    ]);

    await adapter.close();
  });

  it("waits for structured tool arguments and completes the tool before the turn goes idle", async () => {
    const f = fixture();
    await f.start();
    expect((await f.turn()).ok).toBe(true);
    const message = assistant("Checking");
    const tool = { type: "tool" as const, name: "webfetch", id: "fetch", time: { created: 2 } };
    const input = { url: "https://example.org/" };
    message.content.push({ ...tool, state: { status: "streaming", input: "" } });
    f.messages.push(message);
    f.emit("session.tool.input.started");
    const starts = () =>
      f.events.flatMap((o) =>
        o.kind === "event" && o.event.type === "item.started" ? [o.event.item] : [],
      );
    const ends = () =>
      f.events.flatMap((o) =>
        o.kind === "event" && o.event.type === "item.completed" ? [o.event.snapshot] : [],
      );
    await vi.waitFor(() => expect(starts()).toMatchObject([{ type: "agentMessage" }]));

    message.content[1] = { ...tool, state: { status: "running", input, metadata: {} } };
    f.emit("session.tool.called");
    await vi.waitFor(() =>
      expect(starts()[1]).toMatchObject({
        type: "toolExecution",
        toolName: "webfetch",
        arguments: input,
      }),
    );
    expect(ends()).toHaveLength(0);

    const result = { type: "text" as const, text: "response" };
    message.content[1] = { ...tool, state: { status: "completed", input, content: [result] } };
    f.emit("session.tool.success");
    await vi.waitFor(() =>
      expect(ends()).toMatchObject([
        {
          item: { itemId: "assistant:tool:fetch", arguments: input, output: { content: [result] } },
          outcome: { status: "succeeded" },
        },
      ]),
    );
    // A fast parallel tool can already be terminal on its first observation.
    message.content.push({
      ...tool,
      name: "shell",
      id: "cmd",
      state: {
        status: "error",
        input: { command: "false" },
        error: { type: "tool", message: "exit 1" },
      },
    });
    f.emit("session.tool.failed");
    await vi.waitFor(() =>
      expect(ends()[1]).toMatchObject({
        item: { itemId: "assistant:tool:cmd" },
        outcome: { status: "failed", error: { message: "exit 1" } },
      }),
    );
    expect(starts()[2]).toMatchObject({ toolName: "shell", arguments: { command: "false" } });
    expect(f.completed()).toHaveLength(0);
    f.messages.push(idle());
    f.emit("session.execution.succeeded");
    await vi.waitFor(() => expect(f.completed()).toHaveLength(1));
    expect(ends().filter(({ item }) => item.type === "toolExecution")).toHaveLength(2);
  });

  it("completes contextCompaction live once completed or failed while keeping running compactions open", async () => {
    const f = fixture();
    await f.start();
    expect((await f.turn()).ok).toBe(true);

    const runningCompaction: SessionMessageInfo = {
      id: "compact-auto",
      type: "compaction",
      reason: "auto",
      status: "running",
      summary: "",
      recent: "",
      time: { created: 2 },
    };
    f.messages.push(runningCompaction);
    f.emit("session.compaction.started");

    const compactionEvents = (itemId: string) =>
      f.events.filter(
        (output) =>
          output.kind === "event" &&
          ((output.event.type === "item.started" && output.event.item.itemId === itemId) ||
            (output.event.type === "item.completed" &&
              output.event.snapshot.item.itemId === itemId)),
      );

    await vi.waitFor(() => expect(compactionEvents("compact-auto")).toHaveLength(1));
    expect(compactionEvents("compact-auto")[0]).toMatchObject({
      event: {
        type: "item.started",
        item: { type: "contextCompaction", itemId: "compact-auto" },
      },
    });
    // Cold history projection still classifies an unfinished running compaction as cancelled.
    expect(projectHistory(info, [user(), runningCompaction], 100).turns[0]?.items[0]).toMatchObject(
      {
        item: { type: "contextCompaction", itemId: "compact-auto" },
        outcome: { status: "cancelled", reason: "Compaction is incomplete" },
      },
    );

    // Compaction finishes and the turn proceeds to editing a file before idle.
    f.messages[f.messages.length - 1] = {
      ...runningCompaction,
      status: "completed",
    };
    f.messages.push({
      ...assistant("Editing now"),
      id: "assistant-after-compact",
      content: [
        {
          type: "tool",
          id: "call-edit",
          name: "edit",
          time: { created: 3 },
          state: { status: "running", input: { path: "a.ts" } },
        },
        { type: "text", text: "Editing now" },
      ],
    });
    f.emit("session.compaction.ended");

    await vi.waitFor(() => expect(compactionEvents("compact-auto")).toHaveLength(2));
    expect(f.completed()).toHaveLength(0);
    expect(compactionEvents("compact-auto")[1]).toMatchObject({
      event: {
        type: "item.completed",
        snapshot: {
          item: { type: "contextCompaction", itemId: "compact-auto" },
          outcome: { status: "succeeded" },
        },
      },
    });

    // A compaction that is already failed when observed completes immediately with its error.
    f.messages.push({
      id: "compact-fail",
      type: "compaction",
      reason: "auto",
      status: "failed",
      error: { type: "provider", message: "compaction failed" },
      time: { created: 4 },
    });
    f.emit("session.compaction.failed");
    await vi.waitFor(() => expect(compactionEvents("compact-fail")).toHaveLength(2));
    expect(f.completed()).toHaveLength(0);
    expect(compactionEvents("compact-fail")[1]).toMatchObject({
      event: {
        type: "item.completed",
        snapshot: {
          item: { type: "contextCompaction", itemId: "compact-fail" },
          outcome: { status: "failed", error: { message: "compaction failed" } },
        },
      },
    });

    // Turn completion must not duplicate item.completed for already-settled compactions.
    f.messages.push(idle());
    f.emit("session.execution.succeeded");
    await vi.waitFor(() => expect(f.completed()).toHaveLength(1));
    expect(compactionEvents("compact-auto")).toHaveLength(2);
    expect(compactionEvents("compact-fail")).toHaveLength(2);
  });
});

describe("OpenCode v2 Adapter open", () => {
  function adapterClient(sessionInfo: SessionInfo, messages: SessionMessageInfo[]) {
    const forkedInfo: SessionInfo = { ...sessionInfo, id: "forked" };
    const forkedMessages: SessionMessageInfo[] = [];
    const client = {
      plugin: {
        list: vi.fn(async () => ({
          data: ["provider", "agent", "policy"].map((name) => ({
            id: `opencode.config.${name}`,
            state: { status: "active" },
          })),
        })),
      },
      model: {
        list: vi.fn(async () => ({ data: [] })),
        default: vi.fn(async () => ({ data: null })),
      },
      event: {
        subscribe: ({ signal }: { signal: AbortSignal }) => {
          const channel = new HarnessOutputChannel<OpenCodeEvent>();
          signal.addEventListener("abort", () => channel.end(), { once: true });
          channel.emit({ type: "server.connected", data: {} } as OpenCodeEvent);
          return channel.outputs;
        },
      },
      message: {
        list: vi.fn(async ({ sessionID }: { sessionID: string }) => ({
          data: structuredClone(sessionID === forkedInfo.id ? forkedMessages : messages),
          cursor: {},
        })),
      },
      session: {
        get: vi.fn(async ({ sessionID }: { sessionID: string }) =>
          structuredClone(sessionID === forkedInfo.id ? forkedInfo : sessionInfo),
        ),
        active: vi.fn(async () => ({})),
        diff: vi.fn(async () => []),
        fork: vi.fn(async ({ before }: { sessionID: string; before?: string }) => {
          const cut = before ? messages.findIndex((m) => m.id === before) : messages.length;
          forkedMessages.splice(
            0,
            forkedMessages.length,
            ...structuredClone(messages.slice(0, cut)),
          );
          return structuredClone(forkedInfo);
        }),
        update: vi.fn(async () => structuredClone(forkedInfo)),
        switchModel: vi.fn(async () => structuredClone(forkedInfo)),
        remove: vi.fn(async () => undefined),
      },
      permission: { list: vi.fn(async () => []) },
    };
    vi.spyOn(V2Connection.prototype, "client").mockResolvedValue(
      client as unknown as OpenCodeClient,
    );
    vi.spyOn(V2Connection.prototype, "close").mockResolvedValue(undefined);
    return client;
  }

  it("resumes a session with an incomplete turn without loading diffs and still rejects staged revert", async () => {
    const cwd = fs.realpathSync(os.tmpdir());
    const sessionInfo: SessionInfo = { ...info, location: { directory: cwd } };
    const client = adapterClient(sessionInfo, [
      user("u0", "turn-0"),
      { ...assistant("done"), id: "a0", snapshot: { files: ["a.ts"] } },
      idle("succeeded", "idle-0"),
      user("u1", "turn-1"),
      { ...assistant("cut off"), id: "a1" },
    ]);
    const adapter = new V2Adapter({});
    try {
      const resumed = await adapter.open({
        kind: "resume",
        cwd,
        nativeRef: v2Ref(sessionInfo, "default"),
      });
      expect(resumed.ok).toBe(true);
      if (!resumed.ok) throw new Error("Expected resume to succeed");
      expect(client.session.diff).not.toHaveBeenCalled();

      const snapshot = await resumed.value.readSnapshot();
      expect(snapshot.ok).toBe(true);
      if (!snapshot.ok) throw new Error("Expected snapshot");
      expect(snapshot.value.turns.map((t) => t.outcome.status)).toEqual(["succeeded", "unknown"]);
      await resumed.value.close();

      sessionInfo.revert = { messageID: "u1" };
      const reverted = await adapter.open({
        kind: "resume",
        cwd,
        nativeRef: v2Ref(sessionInfo, "default"),
      });
      expect(reverted).toMatchObject({
        ok: false,
        error: { message: expect.stringContaining("staged OpenCode v2 revert") },
      });
    } finally {
      await adapter.close();
    }
  });

  it("rejects rollbackLastTurn and fork when source history contains an incomplete turn", async () => {
    const cwd = fs.realpathSync(os.tmpdir());
    const sessionInfo: SessionInfo = { ...info, location: { directory: cwd } };
    const client = adapterClient(sessionInfo, [
      user("u0", "turn-0"),
      { ...assistant("done"), id: "a0" },
      idle("succeeded", "idle-0"),
      user("u1", "turn-1"),
      { ...assistant("cut off"), id: "a1" },
    ]);
    const sourceRef = v2Ref(sessionInfo, "default");
    const checkpoint = nativeCheckpointRefSchema.parse({
      harnessId: "opencode",
      nativeSessionId: sessionInfo.id,
      checkpointId: "idle-0",
      locator: { protocol: 2, userMessageID: "u0" },
      formatVersion: 1,
    });
    const adapter = new V2Adapter({});
    try {
      const rolled = await adapter.open({
        kind: "rollbackLastTurn",
        cwd,
        sourceRef,
      });
      expect(rolled).toMatchObject({
        ok: false,
        error: { message: expect.stringContaining("incomplete execution") },
      });

      const forked = await adapter.open({
        kind: "fork",
        cwd,
        sourceRef,
        checkpoint,
      });
      expect(forked).toMatchObject({
        ok: false,
        error: { message: expect.stringContaining("incomplete execution") },
      });
      expect(client.session.fork).not.toHaveBeenCalled();
    } finally {
      await adapter.close();
    }
  });

  it("refreshes the v2 model catalog once when selecting a model added after open", async () => {
    const cwd = fs.realpathSync(os.tmpdir());
    const initialModel = {
      id: "model-1",
      providerID: "provider-1",
      name: "Model 1",
      enabled: true,
      variants: [],
    };
    const addedModel = {
      id: "model-added",
      providerID: "provider-1",
      name: "Added Model",
      enabled: true,
      variants: [{ id: "high" }],
    };
    const currentModels = [initialModel];
    const sessionInfo: SessionInfo = {
      ...info,
      location: { directory: cwd },
      model: { providerID: "provider-1", id: "model-1" },
    };
    const client = adapterClient(sessionInfo, []);
    client.model.list = vi.fn(async () => ({ data: structuredClone(currentModels) }));
    client.session.switchModel = vi.fn(
      async ({ model }: { sessionID: string; model: { providerID: string; id: string } }) => {
        sessionInfo.model = model;
        return structuredClone(sessionInfo);
      },
    );
    const adapter = new V2Adapter({});
    try {
      const resumed = await adapter.open({
        kind: "resume",
        cwd,
        nativeRef: v2Ref(sessionInfo, "default"),
      });
      expect(resumed.ok).toBe(true);
      if (!resumed.ok) throw new Error("Expected resume to succeed");

      // Add a new model after the v2 session is already open.
      currentModels.push(addedModel);
      const addedRef = encodeOpenCodeModelRef({
        providerID: "provider-1",
        modelID: "model-added",
      });
      await expect(
        resumed.value.execute({ type: "model.select", model: addedRef }),
      ).resolves.toEqual({ ok: true, value: { completed: true } });
      expect(client.model.list).toHaveBeenCalledTimes(2);
      expect(client.session.switchModel).toHaveBeenCalledWith({
        sessionID: sessionInfo.id,
        model: { providerID: "provider-1", id: "model-added" },
      });
      // Selecting Thinking on the newly added variant-capable model works even though open saw no variants.
      expect(resumed.value.capabilities.configuration.selectThinkingOption).toBe(true);
      await expect(
        resumed.value.execute({
          type: "thinking.select",
          thinkingOptionId: encodeOpenCodeVariant("high"),
        }),
      ).resolves.toEqual({ ok: true, value: { completed: true } });

      // Unknown model refreshes at most once and returns invalidRequest.
      const missingRef = encodeOpenCodeModelRef({
        providerID: "provider-1",
        modelID: "missing-model",
      });
      await expect(
        resumed.value.execute({ type: "model.select", model: missingRef }),
      ).resolves.toMatchObject({ ok: false, error: { code: "invalidRequest" } });
      expect(client.model.list).toHaveBeenCalledTimes(3);
      await resumed.value.close();
    } finally {
      await adapter.close();
    }
  });

  it("handles v2 create, live switch, readback, and per-Model Thinking validation", async () => {
    const cwd = fs.realpathSync(os.tmpdir());
    const modelWithDefault = {
      id: "model-with-default",
      providerID: "provider-1",
      name: "Model With Default",
      enabled: true,
      variants: [{ id: "default" }, { id: "high" }, { id: "ocv.default" }],
    };
    const modelWithoutDefault = {
      id: "model-without-default",
      providerID: "provider-1",
      name: "Model Without Default",
      enabled: true,
      variants: [{ id: "low" }],
    };
    const refWithDefault = encodeOpenCodeModelRef({
      providerID: "provider-1",
      modelID: "model-with-default",
    });
    const refWithoutDefault = encodeOpenCodeModelRef({
      providerID: "provider-1",
      modelID: "model-without-default",
    });
    let currentInfo: SessionInfo = {
      ...info,
      location: { directory: cwd },
      model: { providerID: "provider-1", id: "model-with-default" },
    };
    const client = adapterClient(currentInfo, []);
    client.model.list = vi.fn(async () => ({
      data: structuredClone([modelWithDefault, modelWithoutDefault]),
    }));
    client.model.default = vi.fn(async () => ({ data: structuredClone(modelWithDefault) }));
    const createCalls: Array<{ model?: { providerID: string; id: string; variant?: string } }> = [];
    const switchCalls: Array<{
      sessionID: string;
      model: { providerID: string; id: string; variant?: string };
    }> = [];
    let defaultCreatedVariant: string | undefined;
    (client.session as Record<string, unknown>).create = vi.fn(
      async (input: { model?: { providerID: string; id: string; variant?: string } }) => {
        createCalls.push(structuredClone(input));
        currentInfo = {
          ...info,
          location: { directory: cwd },
          model: input.model
            ? {
                providerID: input.model.providerID,
                id: input.model.id,
                ...(input.model.variant
                  ? { variant: input.model.variant }
                  : defaultCreatedVariant
                    ? { variant: defaultCreatedVariant }
                    : {}),
              }
            : undefined,
        };
        return structuredClone(currentInfo);
      },
    );
    client.session.get = vi.fn(async () => structuredClone(currentInfo));
    client.session.switchModel = vi.fn(
      async (input: {
        sessionID: string;
        model: { providerID: string; id: string; variant?: string };
      }) => {
        switchCalls.push(structuredClone(input));
        currentInfo = {
          ...currentInfo,
          model: {
            providerID: input.model.providerID,
            id: input.model.id,
            ...(input.model.variant ? { variant: input.model.variant } : {}),
          },
        };
        return structuredClone(currentInfo);
      },
    );

    const adapter = new V2Adapter({});
    try {
      // 1. Unspecified thinking preserves server's native default variant ("high").
      defaultCreatedVariant = "high";
      const unspec = await adapter.open({ kind: "create", cwd, model: refWithDefault });
      if (!unspec.ok) throw new Error(unspec.error.message);
      expect(createCalls.at(-1)?.model).toEqual({
        providerID: "provider-1",
        id: "model-with-default",
      });
      expect(switchCalls).toHaveLength(0);
      expect(unspec.value.initialState.effectiveThinkingOptionId).toBe("high");
      await unspec.value.close();

      // 2. Explicit ocv.default clears a server-provided default variant via switchModel.
      const cleared = await adapter.open({
        kind: "create",
        cwd,
        model: refWithDefault,
        thinkingOptionId: OPENCODE_DEFAULT_VARIANT_ID,
      });
      if (!cleared.ok) throw new Error(cleared.error.message);
      expect(createCalls.at(-1)?.model).toEqual({
        providerID: "provider-1",
        id: "model-with-default",
      });
      expect(switchCalls.at(-1)).toEqual({
        sessionID: info.id,
        model: { providerID: "provider-1", id: "model-with-default" },
      });
      expect(cleared.value.initialState.effectiveThinkingOptionId).toBe("ocv.default");
      await cleared.value.close();

      // 3. Explicit literal "default" sends variant: "default" and reads back as literal "default".
      defaultCreatedVariant = undefined;
      const literal = await adapter.open({
        kind: "create",
        cwd,
        model: refWithDefault,
        thinkingOptionId: harnessThinkingOptionIdSchema.parse("default"),
      });
      if (!literal.ok) throw new Error(literal.error.message);
      expect(createCalls.at(-1)?.model).toEqual({
        providerID: "provider-1",
        id: "model-with-default",
        variant: "default",
      });
      expect(literal.value.initialState.effectiveThinkingOptionId).toBe("default");

      // 4. Live switch between escaped native "ocv.default", clear ("ocv.default"), and literal "default".
      await expect(
        literal.value.execute({
          type: "thinking.select",
          thinkingOptionId: encodeOpenCodeVariant("ocv.default"),
        }),
      ).resolves.toEqual({ ok: true, value: { completed: true } });
      expect(switchCalls.at(-1)?.model).toEqual({
        providerID: "provider-1",
        id: "model-with-default",
        variant: "ocv.default",
      });
      await expect(
        literal.value.execute({
          type: "thinking.select",
          thinkingOptionId: OPENCODE_DEFAULT_VARIANT_ID,
        }),
      ).resolves.toEqual({ ok: true, value: { completed: true } });
      expect(switchCalls.at(-1)?.model).toEqual({
        providerID: "provider-1",
        id: "model-with-default",
      });
      await expect(
        literal.value.execute({
          type: "thinking.select",
          thinkingOptionId: harnessThinkingOptionIdSchema.parse("default"),
        }),
      ).resolves.toEqual({ ok: true, value: { completed: true } });
      expect(switchCalls.at(-1)?.model).toEqual({
        providerID: "provider-1",
        id: "model-with-default",
        variant: "default",
      });

      // 5. Reject variants supported only by another model, arbitrary strings, and legacy IDs on live select.
      const switchCountBefore = switchCalls.length;
      for (const rejectedId of ["low", "bogus-variant", "ocv.aGlnaA"]) {
        await expect(
          literal.value.execute({
            type: "thinking.select",
            thinkingOptionId: harnessThinkingOptionIdSchema.parse(rejectedId),
          }),
        ).resolves.toMatchObject({ ok: false, error: { code: "invalidRequest" } });
      }
      expect(switchCalls).toHaveLength(switchCountBefore);
      await literal.value.close();

      // 6. Reject cross-model, arbitrary, and legacy variants on create without calling session.create.
      const createCountBefore = createCalls.length;
      for (const [modelRef, rejectedId] of [
        [refWithDefault, "low"],
        [refWithDefault, "bogus-variant"],
        [refWithDefault, "ocv.aGlnaA"],
        [refWithoutDefault, "default"],
        [refWithoutDefault, "high"],
      ] as const) {
        await expect(
          adapter.open({
            kind: "create",
            cwd,
            model: modelRef,
            thinkingOptionId: harnessThinkingOptionIdSchema.parse(rejectedId),
          }),
        ).resolves.toMatchObject({ ok: false, error: { code: "invalidRequest" } });
      }
      expect(createCalls).toHaveLength(createCountBefore);

      // 7. Readback for a model without literal "default" interprets native "default" as ocv.default.
      defaultCreatedVariant = "default";
      const withoutDefault = await adapter.open({
        kind: "create",
        cwd,
        model: refWithoutDefault,
        thinkingOptionId: OPENCODE_DEFAULT_VARIANT_ID,
      });
      if (!withoutDefault.ok) throw new Error(withoutDefault.error.message);
      expect(withoutDefault.value.initialState.effectiveThinkingOptionId).toBe("ocv.default");
      await withoutDefault.value.close();
    } finally {
      await adapter.close();
    }
  });
});

describe("OpenCode v2 catalog readiness", () => {
  it("waits for configuration activation instead of caching an initially empty catalog", async () => {
    const list = vi
      .fn()
      .mockResolvedValueOnce({ data: [] })
      .mockResolvedValue({
        data: ["provider", "agent", "policy"].map((name) => ({
          id: `opencode.config.${name}`,
          state: { status: "active" },
        })),
      });
    const models = vi.fn(async () => ({ data: [] }));
    const client = {
      plugin: { list },
      model: { list: models, default: async () => ({ data: null }) },
    } as unknown as OpenCodeClient;
    const reading = readCatalog(client, "/workspace", 1000);
    expect(models).not.toHaveBeenCalled();
    await expect(reading).resolves.toMatchObject({ catalog: { models: [] } });
    expect(list).toHaveBeenCalledTimes(2);
    expect(models).toHaveBeenCalledTimes(1);
  });
});

describe("OpenCode v2 forms", () => {
  it("maps native choices and converts numeric answers without changing permission scope", async () => {
    const form = {
      id: "form",
      sessionID: "session",
      title: "Configure",
      fields: [{ key: "count", type: "integer" as const, required: true }] as [
        { key: string; type: "integer"; required: boolean },
      ],
    };
    const pending = formInteraction(form, hostTurnIdSchema.parse("turn"));
    const reply = vi.fn();
    await replyInteraction({ session: { form: { reply } } } as unknown as OpenCodeClient, pending, {
      type: "interaction.respond",
      interactionId: pending.interaction.interactionId,
      response: { type: "question", answers: { count: ["2"] } },
    });
    expect(reply).toHaveBeenCalledWith({
      sessionID: "session",
      formID: "form",
      answer: { count: 2 },
    });
    expect(
      v2Permissions([{ action: "shell", resource: "rm *", effect: "deny" }], "allow" as never),
    ).toEqual([
      { action: "shell", resource: "rm *", effect: "deny" },
      { action: "*", resource: "*", effect: "allow" },
    ]);
  });

  it.each([
    {
      label: "below minimum",
      field: { key: "count", type: "integer" as const, required: true, minimum: 1, maximum: 10 },
      value: "0",
    },
    {
      label: "above maximum",
      field: { key: "count", type: "integer" as const, required: true, minimum: 1, maximum: 10 },
      value: "11",
    },
    {
      label: "unsafe integer",
      field: { key: "count", type: "integer" as const, required: true },
      value: "9007199254740993",
    },
    {
      label: "non-decimal literal",
      field: { key: "count", type: "integer" as const, required: true },
      value: "0x10",
    },
    {
      label: "float above maximum",
      field: { key: "ratio", type: "number" as const, required: true, minimum: 0, maximum: 1 },
      value: "1.5",
    },
  ])("rejects invalid numeric form answer ($label) before replying", async ({ field, value }) => {
    const form = {
      id: "form",
      sessionID: "session",
      title: "Configure",
      fields: [field] as [typeof field],
    };
    const pending = formInteraction(form, hostTurnIdSchema.parse("turn"));
    const reply = vi.fn();
    await expect(
      replyInteraction({ session: { form: { reply } } } as unknown as OpenCodeClient, pending, {
        type: "interaction.respond",
        interactionId: pending.interaction.interactionId,
        response: { type: "question", answers: { [field.key]: [value] } },
      }),
    ).rejects.toThrow(`Invalid number for ${field.key}`);
    expect(reply).not.toHaveBeenCalled();
  });

  it("accepts numeric form answers on inclusive bounds", async () => {
    const form = {
      id: "form",
      sessionID: "session",
      title: "Configure",
      fields: [
        { key: "count", type: "integer" as const, required: true, minimum: 1, maximum: 10 },
        { key: "ratio", type: "number" as const, required: true, minimum: 0, maximum: 1 },
      ] as [
        { key: string; type: "integer"; required: boolean; minimum: number; maximum: number },
        { key: string; type: "number"; required: boolean; minimum: number; maximum: number },
      ],
    };
    const pending = formInteraction(form, hostTurnIdSchema.parse("turn"));
    const reply = vi.fn();
    await replyInteraction({ session: { form: { reply } } } as unknown as OpenCodeClient, pending, {
      type: "interaction.respond",
      interactionId: pending.interaction.interactionId,
      response: { type: "question", answers: { count: ["10"], ratio: ["0.5"] } },
    });
    expect(reply).toHaveBeenCalledWith({
      sessionID: "session",
      formID: "form",
      answer: { count: 10, ratio: 0.5 },
    });
  });
});
