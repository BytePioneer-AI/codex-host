import { EventEmitter } from "node:events";
import type * as ChildProcess from "node:child_process";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  HarnessOutput,
  HarnessSession,
  HostCommand,
  InteractionRespondCommand,
} from "@codexhost/harness-adapter";
import {
  harnessModelRefSchema,
  harnessPermissionModeIdSchema,
  harnessThinkingOptionIdSchema,
  hostItemIdSchema,
  hostTurnIdSchema,
} from "@codexhost/shared-contracts";
import { CodexTurnProjector } from "@codexhost/protocol-core";
import type * as KiroCommand from "../src/command.js";
import { KiroAdapter } from "../src/kiro-adapter.js";

interface RpcMessage {
  id: string | number;
  method?: string;
  params?: { configId?: string; value?: string; _meta?: { kiro?: { policyPreset?: string[] } } };
  result?: unknown;
}

// Only process I/O and executable discovery are mocked. Requests pass through the
// real ACP SDK, KiroAcpTransport and KiroSession in both directions.
vi.mock("../src/command.js", async (original) => ({
  ...(await original<typeof KiroCommand>()),
  resolveKiroExecutable: () => process.execPath,
}));
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof ChildProcess>()),
  spawn: () => peer.start(),
}));

class NativePeer {
  readonly child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null as number | null,
    signalCode: null,
  });
  readonly config = { model: "adjustable", effortLevel: "low", autopilot: "off" };
  readonly responses = new Map<string | number, unknown>();
  openRequest?: RpcMessage;
  presets = [{ id: "allow-all" }];
  rejectPreset = false;
  configWrite: "confirm" | "delay" | "reject" = "confirm";
  replyToConfigWrite: (() => void) | undefined;
  promptCount = 0;
  promptId: string | number | undefined;

  configOptions() {
    return [
      {
        type: "select",
        id: "model",
        name: "Model",
        currentValue: this.config.model,
        options: [
          { value: "adjustable", name: "Adjustable" },
          { value: "other", name: "Other" },
        ],
      },
      {
        type: "select",
        id: "effortLevel",
        name: "Effort",
        currentValue: this.config.effortLevel,
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
        ],
      },
      {
        type: "select",
        id: "autopilot",
        name: "Autopilot",
        currentValue: this.config.autopilot,
        options: [
          { value: "off", name: "Off" },
          { value: "on", name: "On" },
        ],
      },
    ];
  }

  send(message: Record<string, unknown>): void {
    if (this.child.exitCode === null)
      this.child.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  }

  start() {
    let buffered = "";
    this.child.stdin.on("data", (chunk: Buffer) => {
      buffered += chunk.toString();
      for (;;) {
        const index = buffered.indexOf("\n");
        if (index < 0) break;
        const message = JSON.parse(buffered.slice(0, index)) as RpcMessage;
        buffered = buffered.slice(index + 1);
        this.receive(message);
      }
    });
    this.child.stdin.once("finish", () => this.exit(0));
    queueMicrotask(() => this.child.emit("spawn"));
    return this.child;
  }

  receive(message: RpcMessage): void {
    const { id, method, params } = message;
    if (!method) {
      this.responses.set(id, message.result);
      return;
    }
    if (method === "initialize") {
      this.send({
        id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            _meta: { kiro: { extensionMethods: ["_kiro/permissions/presets/list"] } },
          },
        },
      });
    } else if (method === "_kiro/permissions/presets/list") {
      this.send({ id, result: { presets: this.presets } });
    } else if (method === "session/new" || method === "session/load") {
      this.openRequest = message;
      if (this.rejectPreset && params?._meta?.kiro?.policyPreset) {
        this.send({ id, error: { code: -32602, message: "Unknown policy preset" } });
        return;
      }
      this.send({ id, result: { sessionId: "native", configOptions: this.configOptions() } });
    } else if (method === "session/set_config_option") {
      if (this.configWrite === "reject") {
        this.send({ id, error: { code: -32602, message: "Configuration rejected" } });
        return;
      }
      const key = params?.configId;
      if ((key === "model" || key === "effortLevel" || key === "autopilot") && params?.value)
        this.config[key] = params.value;
      const reply = () => this.send({ id, result: { configOptions: this.configOptions() } });
      if (this.configWrite === "delay") this.replyToConfigWrite = reply;
      else reply();
    } else if (method === "session/prompt") {
      this.promptId = id;
      this.promptCount++;
    } else if (method === "session/cancel") this.complete("cancelled");
    else this.send({ id, result: {} });
  }

  requestInteractions(): void {
    this.send({
      id: "approval",
      method: "session/request_permission",
      params: {
        sessionId: "native",
        toolCall: { toolCallId: "tool", title: "Tool approval" },
        options: [
          { optionId: "allow", name: "Allow once", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" },
        ],
      },
    });
    this.send({
      id: "question",
      method: "_kiro/userInput",
      params: { sessionId: "native", question: "Which approach?" },
    });
    this.send({
      id: "requirements",
      method: "session/request_permission",
      params: {
        sessionId: "native",
        toolCall: { toolCallId: "requirements", title: "Requirements" },
        options: [{ optionId: "proceed", name: "Proceed", kind: "allow_once" }],
        _meta: { kiro: { kind: "analyze-requirements" } },
      },
    });
  }

  complete(stopReason = "end_turn"): void {
    if (this.promptId === undefined) throw new Error("No native prompt is pending");
    this.send({ id: this.promptId, result: { stopReason } });
    this.promptId = undefined;
  }

  exit(code: number): void {
    if (this.child.exitCode !== null) return;
    this.child.exitCode = code;
    this.child.stdout.end();
    this.child.stderr.end();
    this.child.emit("exit", code, null);
  }
}

let peer: NativePeer;
let adapter: KiroAdapter;
let session: HarnessSession;
let outputs: HarnessOutput[];
let consume: Promise<void>;
const turnId = hostTurnIdSchema.parse("acp-lifecycle");

beforeEach(async () => {
  peer = new NativePeer();
  adapter = new KiroAdapter({ commandTimeoutMs: 200 }, { locateSession: async () => null });
  const opened = await adapter.open({ kind: "create", cwd: process.cwd() });
  if (!opened.ok) throw new Error(opened.error.message);
  session = opened.value;
  outputs = [];
  consume = (async () => {
    for await (const output of session.outputs) outputs.push(output);
  })();
});
afterEach(async () => {
  await adapter.close();
  await consume;
});

function events(type: string) {
  return outputs.filter((output) => output.kind === "event" && output.event.type === type);
}
function interactions() {
  return outputs.flatMap((output) => (output.kind === "interaction" ? [output.interaction] : []));
}
async function startTurn(id = turnId): Promise<void> {
  await expect(
    session.execute({ type: "turn.start", turnId: id, input: [{ type: "text", text: "test" }] }),
  ).resolves.toMatchObject({ ok: true });
  await vi.waitFor(() => expect(peer.promptId).toBeDefined());
}
function verifyProjection(): void {
  const projector = new CodexTurnProjector({
    threadId: "thread",
    turnId,
    cwd: process.cwd(),
    startedAtMs: 0,
  });
  for (const output of outputs) {
    if (output.kind === "interaction") {
      if (output.interaction.type === "approval")
        projector.projectApproval(output.interaction, "Kiro CLI");
      else
        projector.projectQuestion(
          output.interaction,
          hostItemIdSchema.parse(`question-${output.interaction.interactionId}`),
        );
    } else if (
      "turnId" in output.event &&
      output.event.type !== "turn.autonomous.started" &&
      output.event.type !== "usage.request.timing"
    ) {
      projector.project(output.event);
    }
  }
}

const configCommands = [
  { type: "model.select", model: harnessModelRefSchema.parse({ id: "other" }) },
  { type: "thinking.select", thinkingOptionId: harnessThinkingOptionIdSchema.parse("high") },
  {
    type: "permissionMode.select",
    permissionModeId: harnessPermissionModeIdSchema.parse("autopilot"),
  },
] as const satisfies readonly HostCommand[];

function selectConfig(command: (typeof configCommands)[number]) {
  if (command.type === "model.select") return session.execute(command);
  if (command.type === "thinking.select") return session.execute(command);
  return session.execute(command);
}

describe("Kiro native YOLO policy", () => {
  const yolo = harnessPermissionModeIdSchema.parse("yolo");
  const preset = { kiro: { policyPreset: ["allow-all"] } };

  it("seeds allow-all only when requested on create and cold resume", async () => {
    expect(peer.openRequest?.params?._meta).toBeUndefined();
    peer = new NativePeer();
    const opened = await adapter.open({
      kind: "create",
      cwd: process.cwd(),
      permissionModeId: yolo,
    });
    expect(peer.openRequest).toMatchObject({ method: "session/new", params: { _meta: preset } });
    if (!opened.ok) throw new Error(opened.error.message);
    expect(opened.value.initialState.effectivePermissionModeId).toBe("yolo");
    const nativeRef = opened.value.initialState.nativeRef!;
    await opened.value.close();
    peer = new NativePeer();
    const resumed = await adapter.open({
      kind: "resume",
      cwd: process.cwd(),
      nativeRef,
      permissionModeId: yolo,
    });
    expect(peer.openRequest).toMatchObject({
      method: "session/load",
      params: { sessionId: "native", _meta: preset },
    });
    expect(resumed).toMatchObject({
      ok: true,
      value: { initialState: { effectivePermissionModeId: "yolo" } },
    });
  });

  it("reopens the same session across the preset boundary and keeps policy separate from autopilot", async () => {
    const original = peer;
    peer = new NativePeer();
    await expect(
      session.execute({ type: "permissionMode.select", permissionModeId: yolo }),
    ).resolves.toMatchObject({ ok: true });
    expect(original.child.exitCode).toBe(0);
    expect(peer.openRequest).toMatchObject({
      method: "session/load",
      params: { sessionId: "native", _meta: preset },
    });
    expect(peer.config.autopilot).toBe("on");
    await selectConfig(configCommands[0]);
    await vi.waitFor(() =>
      expect(events("session.state.changed").at(-1)).toMatchObject({
        event: { state: { effectivePermissionModeId: "yolo", effectiveModel: { id: "other" } } },
      }),
    );
    await startTurn();
    peer.requestInteractions();
    await vi.waitFor(() =>
      expect(interactions().map(({ type }) => type)).toEqual(["approval", "question", "question"]),
    );
    expect(peer.responses.has("approval")).toBe(false);
    await session.execute({ type: "turn.cancel", turnId });
    await vi.waitFor(() => expect(events("turn.completed")).toHaveLength(1));

    const elevated = peer;
    peer = new NativePeer();
    await expect(selectConfig(configCommands[2])).resolves.toMatchObject({ ok: true });
    expect(elevated.child.exitCode).toBe(0);
    expect(peer.openRequest).toMatchObject({
      method: "session/load",
      params: { sessionId: "native" },
    });
    expect(peer.openRequest?.params?._meta).toBeUndefined();
    await vi.waitFor(() =>
      expect(events("session.state.changed").at(-1)).toMatchObject({
        event: {
          state: { effectivePermissionModeId: "autopilot", effectiveModel: { id: "other" } },
        },
      }),
    );
  });

  it("refuses missing or rejected presets rather than reporting plain autopilot as YOLO", async () => {
    peer = new NativePeer();
    peer.presets = [{ id: "edit-workspace" }];
    const input = { kind: "create", cwd: process.cwd(), permissionModeId: yolo } as const;
    await expect(adapter.open(input)).resolves.toMatchObject({
      ok: false,
      error: { code: "unsupported" },
    });
    expect(peer.openRequest).toBeUndefined();
    peer = new NativePeer();
    peer.rejectPreset = true;
    await expect(adapter.open(input)).resolves.toMatchObject({ ok: false });
    expect(peer.child.exitCode).toBe(0);
  });

  it("faults a rejected policy reload and never runs a turn on an unconfirmed session", async () => {
    peer = new NativePeer();
    peer.rejectPreset = true;
    await expect(
      session.execute({ type: "permissionMode.select", permissionModeId: yolo }),
    ).resolves.toMatchObject({ ok: false });
    await vi.waitFor(() => expect(events("session.faulted")).toHaveLength(1));
    expect(events("session.state.changed")).toHaveLength(0);
    await expect(
      session.execute({ type: "turn.start", turnId, input: [{ type: "text", text: "test" }] }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidState" } });
    expect(peer.promptId).toBeUndefined();
  });
});

describe("Kiro startup authentication diagnostics", () => {
  it.each([
    ["error: You are not logged in, please log in with kiro-cli login", "authenticationRequired"],
    ["error: connection refused", "unavailable"],
  ])("classifies native stderr %j as %s", async (stderr, code) => {
    peer = new NativePeer();
    vi.spyOn(peer, "receive").mockImplementation(() => {
      peer.child.stderr.write(stderr);
      peer.exit(1);
    });
    const probe = new KiroAdapter({ commandTimeoutMs: 200 }, { locateSession: async () => null });
    try {
      const inspection = await probe.inspect({ cwd: process.cwd(), refresh: true });
      expect(inspection).toMatchObject({ error: { code } });
      if (code === "authenticationRequired") {
        expect(inspection).toMatchObject({
          error: { message: "Kiro CLI authentication is required (run `kiro-cli login`)" },
        });
      }
    } finally {
      await probe.close();
    }
  });
});

describe("Kiro ACP configuration timeouts", () => {
  it.each(configCommands)(
    "faults and blocks sends after an unconfirmed $type write",
    async (command) => {
      peer.configWrite = "delay";
      expect(await selectConfig(command)).toMatchObject({ ok: false });
      await vi.waitFor(() => expect(events("session.faulted")).toHaveLength(1));
      expect(peer.child.exitCode).toBe(0);
      expect(peer.replyToConfigWrite).toBeDefined();
      expect(peer.config).toMatchObject(
        command.type === "model.select"
          ? { model: "other" }
          : command.type === "thinking.select"
            ? { effortLevel: "high" }
            : { autopilot: "on" },
      );
      peer.replyToConfigWrite?.();
      expect(events("session.state.changed")).toHaveLength(0);
      await expect(
        session.execute({
          type: "turn.start",
          turnId,
          input: [{ type: "text", text: "after timeout" }],
        }),
      ).resolves.toMatchObject({ ok: false, error: { code: "invalidState" } });
      await expect(
        session.commands?.execute({ commandId: "kiro.compact", turnId }),
      ).resolves.toMatchObject({ ok: false, error: { code: "invalidState" } });
      expect(peer.promptCount).toBe(0);
    },
  );

  it.each(configCommands)(
    "keeps the Session usable after an explicit $type rejection",
    async (command) => {
      peer.configWrite = "reject";
      expect(await selectConfig(command)).toMatchObject({ ok: false });
      expect(events("session.faulted")).toHaveLength(0);
      await startTurn();
      peer.complete();
      await vi.waitFor(() => expect(events("turn.completed")).toHaveLength(1));
    },
  );
});

describe("Kiro concurrent ACP interactions", () => {
  it("routes out-of-order answers and rejects duplicate or mismatched responses", async () => {
    await startTurn();
    peer.requestInteractions();
    await vi.waitFor(() => expect(interactions()).toHaveLength(3));
    const approval = interactions().find((interaction) => interaction.type === "approval");
    const question = interactions().find((interaction) => interaction.title === "Question");
    const requirements = interactions().find((interaction) => interaction.title === "Requirements");
    if (!approval || !question || !requirements) throw new Error("Missing interactions");
    const answer: InteractionRespondCommand = {
      type: "interaction.respond",
      interactionId: question.interactionId,
      response: { type: "question", answers: { "q-0": ["Use the native API"] } },
    };
    await expect(session.execute(answer)).resolves.toMatchObject({ ok: true });
    await expect(session.execute(answer)).resolves.toMatchObject({ ok: false });
    await expect(
      session.execute({
        type: "interaction.respond",
        interactionId: approval.interactionId,
        response: { type: "question", answers: {} },
      }),
    ).resolves.toMatchObject({ ok: false });
    await expect(
      session.execute({
        type: "interaction.respond",
        interactionId: approval.interactionId,
        response: { type: "approval", actionId: "allow" },
      }),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      session.execute({
        type: "interaction.respond",
        interactionId: requirements.interactionId,
        response: { type: "question", answers: { "q-0": ["proceed"] } },
      }),
    ).resolves.toMatchObject({ ok: true });
    await vi.waitFor(() => expect(peer.responses.size).toBe(3));
    expect(peer.responses.get("approval")).toEqual({
      outcome: { outcome: "selected", optionId: "allow" },
    });
    expect(peer.responses.get("question")).toEqual({
      action: "answered",
      answer: "Use the native API",
    });
    expect(peer.responses.get("requirements")).toEqual({
      outcome: { outcome: "selected", optionId: "proceed" },
    });
    peer.complete();
    await vi.waitFor(() => expect(events("turn.completed")).toHaveLength(1));
    expect(events("interaction.closed")).toHaveLength(3);
    verifyProjection();
  });

  it.each(["cancel", "close", "fault", "complete"] as const)(
    "closes every pending interaction on %s",
    async (ending) => {
      await startTurn();
      peer.requestInteractions();
      await vi.waitFor(() => expect(interactions()).toHaveLength(3));
      if (ending === "cancel") await session.execute({ type: "turn.cancel", turnId });
      else if (ending === "close") await session.close();
      else if (ending === "fault") peer.exit(1);
      else peer.complete();
      await vi.waitFor(() => expect(events("turn.completed")).toHaveLength(1));
      const closed = events("interaction.closed");
      expect(closed).toHaveLength(3);
      expect(closed).toEqual(
        interactions().map((interaction) => ({
          kind: "event",
          event: {
            type: "interaction.closed",
            interactionId: interaction.interactionId,
            turnId,
            reason: "cancelled",
          },
        })),
      );
      verifyProjection();
      if (ending === "cancel" || ending === "complete") {
        await vi.waitFor(() => expect(peer.responses.size).toBe(3));
        expect(peer.responses.get("approval")).toEqual({ outcome: { outcome: "cancelled" } });
        expect(peer.responses.get("question")).toEqual({ action: "dismissed" });
        expect(peer.responses.get("requirements")).toEqual({ outcome: { outcome: "cancelled" } });
        await startTurn(hostTurnIdSchema.parse("replacement"));
        const previous = interactions()[0];
        if (!previous) throw new Error("Missing previous interaction");
        await expect(
          session.execute({
            type: "interaction.respond",
            interactionId: previous.interactionId,
            response: { type: "approval", actionId: "allow" },
          }),
        ).resolves.toMatchObject({ ok: false });
        peer.complete();
        await vi.waitFor(() => expect(events("turn.completed")).toHaveLength(2));
      }
    },
  );
});

describe("Kiro 3.13.0 protocol alignment (unauthenticated fast-fail, thought stream, title, live config, errors)", () => {
  it.each([
    { loadSession: false, authMethods: [] },
    { loadSession: true, authMethods: [{ id: "kiro-login", name: "Kiro Login" }] },
  ])(
    "fails fast with authenticationRequired on unauthenticated initialize %j without hanging on chat --list-models",
    async ({ loadSession, authMethods }) => {
      peer = new NativePeer();
      vi.spyOn(peer, "receive").mockImplementation((message) => {
        if (message.method === "initialize") {
          peer.send({
            id: message.id,
            result: {
              protocolVersion: 1,
              agentCapabilities: { loadSession },
              authMethods,
            },
          });
        }
      });
      const probe = new KiroAdapter({ commandTimeoutMs: 500 }, { locateSession: async () => null });
      const started = Date.now();
      try {
        const inspection = await probe.inspect({ cwd: process.cwd(), refresh: true });
        expect(inspection).toMatchObject({
          status: "error",
          error: { code: "authenticationRequired" },
        });
        expect(Date.now() - started).toBeLessThan(400);
      } finally {
        await probe.close();
      }
    },
  );

  it("streams agent_thought_chunk, session_info_update title, and idle config_option_update", async () => {
    // Emit an idle config_option_update before starting a turn.
    peer.config.model = "other";
    peer.config.effortLevel = "high";
    peer.send({
      method: "session/update",
      params: {
        sessionId: "native",
        update: { sessionUpdate: "config_option_update", configOptions: peer.configOptions() },
      },
    });
    await vi.waitFor(() => expect(events("session.state.changed")).toHaveLength(1));
    expect(events("session.state.changed")[0]).toMatchObject({
      event: {
        type: "session.state.changed",
        state: {
          effectiveModel: { id: "other" },
          effectiveThinkingOptionId: "high",
        },
      },
    });
    expect(session.modelCatalog?.()?.models.map((m) => m.ref.id)).toEqual(["adjustable", "other"]);

    // Emit thought chunk, text chunk, and session title during a turn.
    await startTurn();
    peer.send({
      method: "session/update",
      params: {
        sessionId: "native",
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Thinking carefully." },
          _meta: { kiro: { messageId: "thought-1" } },
        },
      },
    });
    peer.send({
      method: "session/update",
      params: {
        sessionId: "native",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "OK" },
          _meta: { kiro: { messageId: "reply-1" } },
        },
      },
    });
    peer.send({
      method: "session/update",
      params: {
        sessionId: "native",
        update: {
          sessionUpdate: "session_info_update",
          title: "Auto Generated Title",
        },
      },
    });
    // Duplicate title must not emit twice.
    peer.send({
      method: "session/update",
      params: {
        sessionId: "native",
        update: {
          sessionUpdate: "session_info_update",
          title: "Auto Generated Title",
        },
      },
    });
    peer.complete();
    await vi.waitFor(() => expect(events("turn.completed")).toHaveLength(1));

    expect(events("session.title.changed")).toEqual([
      {
        kind: "event",
        event: { type: "session.title.changed", title: "Auto Generated Title" },
      },
    ]);
    const completedItems = events("item.completed").map((output) =>
      output.kind === "event" && output.event.type === "item.completed"
        ? output.event.snapshot.item
        : null,
    );
    expect(completedItems).toMatchObject([
      { type: "reasoning", text: "Thinking carefully." },
      { type: "agentMessage", text: "OK", phase: "final_answer" },
    ]);
  });

  it("normalizes _kiro/error/rate_limit notifications and _meta.kiro.failureReason", async () => {
    await startTurn();
    peer.send({
      method: "_kiro/error/rate_limit",
      params: {
        message: "Too many requests",
        resetsAt: "2027-01-01T00:05:00.000Z",
      },
    });
    peer.send({
      id: peer.promptId,
      result: {
        stopReason: "error",
        _meta: { kiro: { failureReason: "error", message: "Rate limit exceeded" } },
      },
    });
    peer.promptId = undefined;
    await vi.waitFor(() => expect(events("turn.completed")).toHaveLength(1));
    expect(events("turn.completed")[0]).toMatchObject({
      event: {
        type: "turn.completed",
        outcome: {
          status: "failed",
          error: {
            code: "rateLimited",
            retryable: true,
            resetsAt: "2027-01-01T00:05:00.000Z",
          },
        },
      },
    });

    // Next turn reports _meta.kiro.failureReason: "cancelled"
    await startTurn(hostTurnIdSchema.parse("turn-cancelled-meta"));
    peer.send({
      id: peer.promptId,
      result: {
        stopReason: "end_turn",
        _meta: { kiro: { failureReason: "cancelled" } },
      },
    });
    peer.promptId = undefined;
    await vi.waitFor(() => expect(events("turn.completed")).toHaveLength(2));
    expect(events("turn.completed")[1]).toMatchObject({
      event: {
        type: "turn.completed",
        outcome: { status: "cancelled" },
      },
    });
  });
});
