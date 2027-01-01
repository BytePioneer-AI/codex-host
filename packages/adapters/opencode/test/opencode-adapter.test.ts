import type {
  AssistantMessage,
  Command,
  Event,
  Part,
  PermissionRequest,
  PermissionRuleset,
  Provider,
  QuestionAnswer,
  QuestionRequest,
  Session,
  SessionStatus,
  SnapshotFileDiff,
  TextPart,
  UserMessage,
} from "@opencode-ai/sdk/v2";
import type { HarnessOutput, HarnessSession } from "@codexhost/harness-adapter";
import {
  harnessModelRefSchema,
  harnessThinkingOptionIdSchema,
  hostTurnIdSchema,
  nativeCheckpointRefSchema,
  nativeSessionRefSchema,
} from "@codexhost/shared-contracts";
import { describe, expect, it, vi } from "vitest";

import type { OpenCodeMessageWithParts } from "../src/history.js";
import {
  OPENCODE_DEFAULT_VARIANT_ID,
  encodeOpenCodeModelRef,
  encodeOpenCodeVariant,
  type OpenCodeNativeModelRef,
  type OpenCodeProviderCatalog,
} from "../src/model-catalog.js";
import { OpenCodeAdapter, type OpenCodeAdapterDependencies } from "../src/opencode-adapter.js";
import { OpenCodeAdapter as VersionedOpenCodeAdapter } from "../src/versioned-adapter.js";
import type {
  OpenCodeCommandInput,
  OpenCodePromptInput,
  OpenCodeSkillInfo,
  OpenCodeTransport,
  OpenCodeTransportListener,
} from "../src/protocol.js";
import type { OpenCodeServerOptions } from "../src/sdk-transport.js";

const cwd = "/synthetic";

function nativeSession(id = "session-1", directory = cwd): Session {
  return {
    id,
    slug: id,
    projectID: "project-1",
    directory,
    title: id,
    version: "1.18.25",
    time: { created: 1, updated: 2 },
  };
}

function providerCatalog(): OpenCodeProviderCatalog {
  const model = {
    id: "model-1",
    providerID: "provider-1",
    api: { id: "model-1", url: "https://example.test", npm: "synthetic" },
    name: "Model One",
    capabilities: {
      temperature: true,
      reasoning: true,
      attachment: false,
      toolcall: true,
      input: { text: true, audio: false, image: false, video: false, pdf: false },
      output: { text: true, audio: false, image: false, video: false, pdf: false },
      interleaved: false,
    },
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: 128_000, output: 8_192 },
    status: "active",
    options: {},
    headers: {},
    release_date: "2026-01-01",
    variants: { high: {} },
  } as const;
  const provider: Provider = {
    id: "provider-1",
    name: "Provider One",
    source: "config",
    env: [],
    options: {},
    models: { "model-1": model },
  };
  return { all: [provider], connected: [provider.id], default: { [provider.id]: model.id } };
}

function userMessage(id: string, text: string): OpenCodeMessageWithParts {
  const info: UserMessage = {
    id,
    sessionID: "session-1",
    role: "user",
    time: { created: 1 },
    agent: "build",
    model: { providerID: "provider-1", modelID: "model-1" },
  };
  return {
    info,
    parts: [{ id: `part-${id}`, sessionID: info.sessionID, messageID: id, type: "text", text }],
  };
}

function assistantMessage(
  id: string,
  parentID: string,
  parts: Part[] = [],
  error?: AssistantMessage["error"],
): OpenCodeMessageWithParts {
  const info: AssistantMessage = {
    id,
    sessionID: "session-1",
    role: "assistant",
    time: { created: 2, completed: 3 },
    parentID,
    modelID: "model-1",
    providerID: "provider-1",
    mode: "build",
    agent: "build",
    path: { cwd, root: cwd },
    cost: 0.1,
    tokens: { input: 10, output: 5, reasoning: 1, cache: { read: 2, write: 0 } },
    ...(error ? { error } : { finish: "stop" }),
  };
  return { info, parts };
}

class FakeOpenCodeTransport implements OpenCodeTransport {
  readonly cwd = cwd;
  readonly stderrTail = "";
  readonly sessions = new Map<string, Session>([["session-1", nativeSession()]]);
  readonly messages = new Map<string, OpenCodeMessageWithParts[]>([["session-1", []]]);
  readonly diffs = new Map<string, SnapshotFileDiff[]>();
  readonly promptCalls: Array<OpenCodePromptInput & { messageID: string }> = [];
  readonly commandCalls: Array<OpenCodeCommandInput & { messageID: string }> = [];
  readonly summarizeCalls: string[] = [];
  readonly metadataUpdates: Array<{ sessionID: string; metadata: Record<string, unknown> }> = [];
  readonly permissionUpdates: Array<{ sessionID: string; permission: PermissionRuleset }> = [];
  readonly createSessionCalls: Array<{
    model?: OpenCodeNativeModelRef;
    variant?: string;
    permission?: PermissionRuleset;
  }> = [];
  readonly forkCalls: Array<{ sessionID: string; messageID?: string }> = [];
  readonly revertCalls: Array<{ sessionID: string; messageID: string }> = [];
  readonly unrevertCalls: string[] = [];
  readonly questionReplies: Array<{ requestID: string; answers: QuestionAnswer[] }> = [];
  readonly questionRejects: string[] = [];
  readonly permissionReplies: Array<{ requestID: string; reply: "once" | "reject" }> = [];
  commandsValue: Command[] = [];
  skillsValue: OpenCodeSkillInfo[] = [];
  questions: QuestionRequest[] = [];
  permissions: PermissionRequest[] = [];
  status: SessionStatus = { type: "idle" };
  listener: OpenCodeTransportListener | null = null;
  closed = 0;
  aborts = 0;
  failSubscribe = false;
  forkedSessionID = "session-fork";

  async health() {
    return { healthy: true as const, version: "1.18.25" };
  }

  async providers() {
    return providerCatalog();
  }

  async commands() {
    return this.commandsValue;
  }

  async skills() {
    return this.skillsValue;
  }

  async createSession(
    input: {
      model?: OpenCodeNativeModelRef;
      variant?: string;
      permission?: PermissionRuleset;
    } = {},
  ) {
    this.createSessionCalls.push(input);
    const session = nativeSession();
    if (input.model) {
      session.model = {
        id: input.model.modelID,
        providerID: input.model.providerID,
        ...(input.variant ? { variant: input.variant } : {}),
      };
    }
    if (input.permission) session.permission = input.permission;
    this.sessions.set(session.id, session);
    this.messages.set(session.id, []);
    return session;
  }

  async deleteSession(sessionID: string) {
    this.sessions.delete(sessionID);
    this.messages.delete(sessionID);
  }

  async getSession(sessionID: string) {
    const session = this.sessions.get(sessionID);
    if (!session) throw new Error("session not found");
    return session;
  }

  async updateSessionMetadata(sessionID: string, metadata: Record<string, unknown>) {
    this.metadataUpdates.push({ sessionID, metadata });
    if (this.metadataError) throw this.metadataError;
    const session = await this.getSession(sessionID);
    session.metadata = metadata;
    return session;
  }

  async updateSessionPermission(sessionID: string, permission: PermissionRuleset) {
    this.permissionUpdates.push({ sessionID, permission });
    if (this.permissionError) throw this.permissionError;
    const session = await this.getSession(sessionID);
    session.permission = permission;
    return session;
  }

  async getPaths() {
    return { directory: cwd, worktree: cwd };
  }

  async getMessages(sessionID: string) {
    return [...(this.messages.get(sessionID) ?? [])];
  }

  async getStatus() {
    return this.status;
  }

  async getDiff(sessionID: string, messageID?: string) {
    void sessionID;
    return [...(this.diffs.get(messageID ?? "") ?? [])];
  }

  async forkSession(sessionID: string, messageID?: string) {
    this.forkCalls.push({ sessionID, ...(messageID ? { messageID } : {}) });
    const source = this.messages.get(sessionID) ?? [];
    const boundary = messageID
      ? source.findIndex(({ info }) => info.id === messageID)
      : source.length;
    const derived = nativeSession(this.forkedSessionID);
    this.sessions.set(derived.id, derived);
    this.messages.set(derived.id, source.slice(0, boundary < 0 ? source.length : boundary));
    return derived;
  }

  async revertSession(sessionID: string, messageID: string) {
    this.revertCalls.push({ sessionID, messageID });
    const session = await this.getSession(sessionID);
    session.revert = { messageID, snapshot: "snapshot-1" };
    return session;
  }

  async unrevertSession(sessionID: string) {
    this.unrevertCalls.push(sessionID);
    const session = await this.getSession(sessionID);
    delete session.revert;
    return session;
  }

  promptError: Error | undefined;
  promptAdmissionHook: (() => void) | undefined;
  metadataError: Error | undefined;
  permissionError: Error | undefined;
  nativeMessageOrdinal = 0;

  async promptAsync(input: OpenCodePromptInput) {
    const messageID = `msg_native_${++this.nativeMessageOrdinal}`;
    this.promptCalls.push({ ...input, messageID });
    this.promptAdmissionHook?.();
    if (this.promptError) throw this.promptError;
    const info: UserMessage = {
      id: messageID,
      sessionID: input.sessionID,
      role: "user",
      time: { created: 1 },
      agent: "build",
      model: input.model ?? { providerID: "provider-1", modelID: "model-1" },
    };
    const part: TextPart = {
      id: `part-${messageID}`,
      sessionID: input.sessionID,
      messageID,
      type: "text",
      text: input.text,
    };
    this.messages.get(input.sessionID)?.push({ info, parts: [part] });
    this.listener?.onEvent({
      id: `event-${messageID}`,
      type: "message.updated",
      properties: { sessionID: input.sessionID, info },
    });
  }

  async executeCommand(
    input: OpenCodeCommandInput,
  ): Promise<OpenCodeMessageWithParts & { info: AssistantMessage }> {
    const messageID = `msg_native_${++this.nativeMessageOrdinal}`;
    this.commandCalls.push({ ...input, messageID });
    const info: UserMessage = {
      id: messageID,
      sessionID: input.sessionID,
      role: "user",
      time: { created: 1 },
      agent: "build",
      model: input.model ?? { providerID: "provider-1", modelID: "model-1" },
    };
    this.messages.get(input.sessionID)?.push({
      info,
      parts: [
        {
          id: `part-${messageID}`,
          sessionID: input.sessionID,
          messageID,
          type: "text",
          text: input.arguments,
        },
      ],
    });
    this.listener?.onEvent({
      id: `event-${messageID}`,
      type: "message.updated",
      properties: { sessionID: input.sessionID, info },
    });
    return assistantMessage(
      `assistant-result-${messageID}`,
      messageID,
    ) as OpenCodeMessageWithParts & {
      info: AssistantMessage;
    };
  }

  async summarize(sessionID: string) {
    this.summarizeCalls.push(sessionID);
  }

  async abort() {
    this.aborts += 1;
  }

  async listQuestions() {
    return this.questions;
  }

  async replyQuestion(requestID: string, answers: QuestionAnswer[]) {
    this.questionReplies.push({ requestID, answers });
  }

  async rejectQuestion(requestID: string) {
    this.questionRejects.push(requestID);
  }

  async listPermissions() {
    return this.permissions;
  }

  async replyPermission(requestID: string, reply: "once" | "reject") {
    this.permissionReplies.push({ requestID, reply });
  }

  async subscribe(listener: OpenCodeTransportListener) {
    if (this.failSubscribe) throw new Error("synthetic subscribe failure");
    this.listener = listener;
    listener.onEvent({ id: "connected-1", type: "server.connected", properties: {} });
  }

  async close() {
    this.closed += 1;
    this.listener = null;
  }

  emit(event: Event): void {
    if (!this.listener) throw new Error("Fake OpenCode transport is not subscribed");
    this.listener.onEvent(event);
  }
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

async function nextOutput(iterator: AsyncIterator<HarnessOutput>): Promise<HarnessOutput> {
  const result = await iterator.next();
  if (result.done) throw new Error("Harness output stream ended unexpectedly");
  return result.value;
}

async function nextEvent(iterator: AsyncIterator<HarnessOutput>) {
  const output = await nextOutput(iterator);
  if (output.kind !== "event") throw new Error("Expected Harness event");
  return output.event;
}

async function openFixture(transport = new FakeOpenCodeTransport()) {
  let uuid = 0;
  const connection = {
    stderrTail: "",
    client: async () => {
      throw new Error("Synthetic connection client must not be used");
    },
    close: async () => undefined,
  };
  const dependencies: OpenCodeAdapterDependencies = {
    createConnection: () => connection,
    createTransport: () => transport,
    randomUUID: () => `uuid-${++uuid}`,
  };
  const adapter = new OpenCodeAdapter({}, dependencies);
  const opened = await adapter.open({ kind: "create", cwd });
  if (!opened.ok) throw new Error(opened.error.message);
  await flush();
  return { adapter, session: opened.value, transport };
}

function turn(id: string, text = id) {
  return {
    type: "turn.start" as const,
    turnId: hostTurnIdSchema.parse(id),
    input: [{ type: "text" as const, text }],
  };
}

function appendTerminal(
  transport: FakeOpenCodeTransport,
  parts: Part[] = [],
  error?: AssistantMessage["error"],
) {
  const prompt = transport.promptCalls.at(-1);
  if (!prompt) throw new Error("No OpenCode prompt was admitted");
  if (!prompt.messageID) throw new Error("OpenCode prompt has no native Message ID");
  const terminal = assistantMessage("assistant-live", prompt.messageID, parts, error);
  terminal.info.sessionID = prompt.sessionID;
  for (const part of parts) {
    part.sessionID = prompt.sessionID;
    part.messageID = terminal.info.id;
  }
  transport.messages.get(prompt.sessionID)?.push(terminal);
  return terminal.info;
}

async function completeAfterBusy(transport: FakeOpenCodeTransport): Promise<void> {
  transport.status = { type: "busy" };
  transport.emit({
    id: "busy",
    type: "session.status",
    properties: { sessionID: "session-1", status: transport.status },
  });
  await flush();
  transport.status = { type: "idle" };
  transport.emit({
    id: "idle",
    type: "session.status",
    properties: { sessionID: "session-1", status: transport.status },
  });
  await flush();
}

describe("OpenCode HarnessAdapter", () => {
  it("uses a dedicated connection and preserves per-open environment for unattended delegation", async () => {
    const connectionOptions: OpenCodeServerOptions[] = [];
    const connections = [] as Array<{
      stderrTail: string;
      client(): Promise<never>;
      close(): Promise<void>;
    }>;
    const adapter = new OpenCodeAdapter(
      { environment: { PATH: "/adapter", CODEXHOST_THREAD_ID: "parent" } },
      {
        createConnection: (options) => {
          connectionOptions.push(options);
          const connection = {
            stderrTail: "",
            client: async () => ({}) as never,
            close: async () => undefined,
          };
          connections.push(connection);
          return connection;
        },
        createTransport: () => new FakeOpenCodeTransport(),
        randomUUID: () => "uuid-1",
      },
    );
    const environment = {
      PATH: "/session",
      CODEXHOST_THREAD_ID: "child",
      CODEXHOST_RUNTIME_ENDPOINT: "http://127.0.0.1:9999",
      CODEXHOST_RUNTIME_TOKEN: "secret",
    };
    const opened = await adapter.open({
      kind: "create",
      cwd,
      environment,
      executionPolicy: "unattended-full-access",
    });
    expect(opened).toMatchObject({ ok: true });
    const second = await adapter.open({ kind: "create", cwd, environment });
    expect(second).toMatchObject({ ok: true });
    expect(connectionOptions).toHaveLength(2);
    expect(connectionOptions[0]?.environment).toMatchObject({
      ...environment,
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission: "allow" }),
    });
    expect(connectionOptions[1]?.environment).toEqual(environment);
    expect(connectionOptions[0]?.environment).not.toBe(environment);
    expect(connectionOptions[1]?.environment).not.toBe(environment);
    expect(connections).toHaveLength(2);
    expect(connections[0]).not.toBe(connections[1]);
    if (opened.ok) await opened.value.close();
    if (second.ok) await second.value.close();
    await adapter.close();
  });

  it("persists unattended execution policy through resume, fork, and rollback", async () => {
    const transport = new FakeOpenCodeTransport();
    transport.messages.set("session-1", [
      userMessage("user-1", "one"),
      assistantMessage("assistant-1", "user-1"),
    ]);
    const connectionOptions: OpenCodeServerOptions[] = [];
    const adapter = new OpenCodeAdapter(
      {},
      {
        createConnection: (options) => {
          connectionOptions.push(options);
          return {
            stderrTail: "",
            client: async () => ({}) as never,
            close: async () => undefined,
          };
        },
        createTransport: () => transport,
        randomUUID: () => "uuid-1",
      },
    );
    const created = await adapter.open({
      kind: "create",
      cwd,
      executionPolicy: "unattended-full-access",
    });
    if (!created.ok) throw new Error(created.error.message);
    const nativeRef = created.value.initialState.nativeRef;
    if (!nativeRef) throw new Error("OpenCode Session did not expose a Native Ref");
    expect(nativeRef.locator).toEqual({
      directory: cwd,
      executionPolicy: "unattended-full-access",
    });
    await created.value.close();

    const resumed = await adapter.open({ kind: "resume", nativeRef, cwd });
    if (!resumed.ok) throw new Error(resumed.error.message);
    expect(resumed.value.initialState.nativeRef).toEqual(nativeRef);
    await resumed.value.close();
    transport.messages.set("session-1", [
      userMessage("user-1", "one"),
      assistantMessage("assistant-1", "user-1"),
    ]);

    const checkpoint = nativeCheckpointRefSchema.parse({
      harnessId: "opencode",
      nativeSessionId: "session-1",
      checkpointId: "assistant-1",
      formatVersion: 1,
    });
    const forked = await adapter.open({ kind: "fork", sourceRef: nativeRef, checkpoint, cwd });
    if (!forked.ok) throw new Error(forked.error.message);
    expect(forked.value.initialState.nativeRef?.locator).toEqual({
      directory: cwd,
      executionPolicy: "unattended-full-access",
    });
    await forked.value.close();
    const rolledBack = await adapter.open({ kind: "rollbackLastTurn", sourceRef: nativeRef, cwd });
    if (!rolledBack.ok) throw new Error(rolledBack.error.message);
    expect(rolledBack.value.initialState.nativeRef?.locator).toEqual({
      directory: cwd,
      executionPolicy: "unattended-full-access",
    });
    await rolledBack.value.close();

    expect(
      connectionOptions.map(({ environment }) => environment?.OPENCODE_CONFIG_CONTENT),
    ).toEqual([
      JSON.stringify({ permission: "allow" }),
      JSON.stringify({ permission: "allow" }),
      JSON.stringify({ permission: "allow" }),
      JSON.stringify({ permission: "allow" }),
    ]);
    await adapter.close();
  });

  it("keeps default policy for old and default Native Session Refs", async () => {
    const transport = new FakeOpenCodeTransport();
    const connectionOptions: OpenCodeServerOptions[] = [];
    const adapter = new OpenCodeAdapter(
      {},
      {
        createConnection: (options) => {
          connectionOptions.push(options);
          return {
            stderrTail: "",
            client: async () => ({}) as never,
            close: async () => undefined,
          };
        },
        createTransport: () => transport,
        randomUUID: () => "uuid-1",
      },
    );
    const created = await adapter.open({ kind: "create", cwd });
    if (!created.ok) throw new Error(created.error.message);
    const nativeRef = created.value.initialState.nativeRef;
    if (!nativeRef) throw new Error("OpenCode Session did not expose a Native Ref");
    await created.value.close();
    const oldRef = nativeSessionRefSchema.parse({
      harnessId: "opencode",
      nativeSessionId: "session-1",
      locator: { directory: cwd },
      formatVersion: 1,
    });
    const resumed = await adapter.open({ kind: "resume", nativeRef: oldRef, cwd });
    if (!resumed.ok) throw new Error(resumed.error.message);
    expect(resumed.value.initialState.nativeRef?.locator).toEqual({
      directory: cwd,
      executionPolicy: "default",
    });
    await resumed.value.close();
    expect(
      connectionOptions.every(({ environment }) => !environment?.OPENCODE_CONFIG_CONTENT),
    ).toBe(true);
    await adapter.close();
  });

  it("preserves environment scope across create, resume, fork, and rollback", async () => {
    const transport = new FakeOpenCodeTransport();
    transport.messages.set("session-1", [
      userMessage("user-1", "one"),
      assistantMessage("assistant-1", "user-1"),
    ]);
    const connectionOptions: OpenCodeServerOptions[] = [];
    const adapter = new OpenCodeAdapter(
      { environment: { PATH: "/adapter", CODEXHOST_THREAD_ID: "parent" } },
      {
        createConnection: (options) => {
          connectionOptions.push(options);
          return {
            stderrTail: "",
            client: async () => ({}) as never,
            close: async () => undefined,
          };
        },
        createTransport: () => transport,
        randomUUID: () => "uuid-1",
      },
    );
    const environment = {
      PATH: "/session",
      CODEXHOST_THREAD_ID: "child",
      CODEXHOST_RUNTIME_ENDPOINT: "http://127.0.0.1:9999",
      CODEXHOST_RUNTIME_TOKEN: "secret",
    };
    const sourceRef = nativeSessionRefSchema.parse({
      harnessId: "opencode",
      nativeSessionId: "session-1",
      locator: { directory: cwd },
      formatVersion: 1,
    });
    const checkpoint = nativeCheckpointRefSchema.parse({
      harnessId: "opencode",
      nativeSessionId: "session-1",
      checkpointId: "assistant-1",
      formatVersion: 1,
    });
    const created = await adapter.open({
      kind: "create",
      cwd,
      environment,
      executionPolicy: "unattended-full-access",
    });
    if (!created.ok) throw new Error(created.error.message);
    await created.value.close();
    const resumed = await adapter.open({ kind: "resume", nativeRef: sourceRef, cwd, environment });
    if (!resumed.ok) throw new Error(resumed.error.message);
    await resumed.value.close();
    transport.messages.set("session-1", [
      userMessage("user-1", "one"),
      assistantMessage("assistant-1", "user-1"),
    ]);
    const forked = await adapter.open({
      kind: "fork",
      sourceRef,
      checkpoint,
      cwd,
      environment,
    });
    if (!forked.ok) throw new Error(forked.error.message);
    await forked.value.close();
    const rolledBack = await adapter.open({
      kind: "rollbackLastTurn",
      sourceRef,
      cwd,
      environment,
    });
    if (!rolledBack.ok) throw new Error(rolledBack.error.message);
    await rolledBack.value.close();

    expect(connectionOptions).toHaveLength(4);
    expect(connectionOptions.map(({ environment: value }) => value)).toEqual([
      { ...environment, OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission: "allow" }) },
      environment,
      environment,
      environment,
    ]);
    await adapter.close();
  });

  it("opens the SDK Session with native configuration and selectable permissions", async () => {
    const transport = new FakeOpenCodeTransport();
    const adapter = new VersionedOpenCodeAdapter(
      {},
      {
        createConnection: () => ({
          stderrTail: "",
          client: async () => ({}) as never,
          close: async () => undefined,
        }),
        createTransport: () => transport,
        randomUUID: () => "uuid-1",
      },
    );
    const model = harnessModelRefSchema.parse({ id: "provider-1/model-1" });
    const inspected = await adapter.inspect({ cwd });
    if (inspected.status !== "ready") throw new Error(inspected.error.message);
    const saved = harnessModelRefSchema.parse({
      id: "opencode-model-v1.WyJwcm92aWRlci0xIiwibW9kZWwtMSJd",
    });
    expect(adapter.normalizeStoredModelRef(saved, structuredClone(inspected.catalog))).toEqual(
      model,
    );
    const thinkingOptionId = encodeOpenCodeVariant("high");
    const opened = await adapter.open({ kind: "create", cwd, model, thinkingOptionId });
    if (!opened.ok) throw new Error(opened.error.message);

    expect(opened.value.initialState).toMatchObject({
      effectiveModel: model,
      effectiveThinkingOptionId: thinkingOptionId,
      effectivePermissionModeId: "default",
    });
    expect(opened.value.capabilities).toEqual({
      configuration: {
        selectModel: true,
        selectThinkingOption: true,
        selectPermissionMode: true,
        permissionModeScope: "live",
      },
      history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: true },
    });
    await expect(
      opened.value.execute({
        type: "permissionMode.select",
        permissionModeId: "invalid" as never,
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidRequest" } });
    await opened.value.close();
    await adapter.close();
  });

  it("creates, selects, and restores native Permission Modes", async () => {
    const transport = new FakeOpenCodeTransport();
    const adapter = adapterFor(transport);
    const created = await adapter.open({
      kind: "create",
      cwd,
      permissionModeId: "ask" as never,
    });
    if (!created.ok) throw new Error(created.error.message);
    expect(transport.createSessionCalls.at(-1)?.permission).toEqual([
      { permission: "*", pattern: "*", action: "ask" },
    ]);
    expect(created.value.initialState.effectivePermissionModeId).toBe("ask");
    const iterator = created.value.outputs[Symbol.asyncIterator]();

    await expect(
      created.value.execute({ type: "permissionMode.select", permissionModeId: "ask" as never }),
    ).resolves.toEqual({ ok: true, value: { completed: true } });
    expect(transport.permissionUpdates).toHaveLength(0);

    await expect(
      created.value.execute({ type: "permissionMode.select", permissionModeId: "allow" as never }),
    ).resolves.toEqual({ ok: true, value: { completed: true } });
    expect(transport.permissionUpdates.at(-1)).toEqual({
      sessionID: "session-1",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "session.state.changed",
      state: { effectivePermissionModeId: "allow" },
    });
    await expect(
      created.value.execute({
        type: "permissionMode.select",
        permissionModeId: "default" as never,
      }),
    ).resolves.toEqual({ ok: true, value: { completed: true } });
    expect(transport.permissionUpdates.at(-1)).toEqual({
      sessionID: "session-1",
      permission: [],
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "session.state.changed",
      state: { effectivePermissionModeId: "default" },
    });
    await created.value.execute({
      type: "permissionMode.select",
      permissionModeId: "allow" as never,
    });
    await nextEvent(iterator);
    const nativeRef = created.value.initialState.nativeRef;
    if (!nativeRef) throw new Error("OpenCode Session did not expose a Native Ref");
    await created.value.close();

    const resumed = await adapter.open({ kind: "resume", nativeRef, cwd });
    if (!resumed.ok) throw new Error(resumed.error.message);
    expect(resumed.value.initialState.effectivePermissionModeId).toBe("allow");
    await resumed.value.close();
    await adapter.close();
  });

  it("does not publish a Permission Mode when native persistence fails", async () => {
    const { adapter, session, transport } = await openFixture();
    const iterator = session.outputs[Symbol.asyncIterator]();
    transport.permissionError = new Error("permission rejected");

    await expect(
      session.execute({ type: "permissionMode.select", permissionModeId: "ask" as never }),
    ).resolves.toMatchObject({ ok: false, error: { code: "nativeFailure" } });
    const pending = iterator.next();
    const settled = await Promise.race([
      pending.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 20)),
    ]);
    expect(settled).toBe(false);
    await session.close();
    await adapter.close();
  });

  it("requires Allow permission for unattended create", async () => {
    const transport = new FakeOpenCodeTransport();
    const adapter = adapterFor(transport);

    await expect(
      adapter.open({
        kind: "create",
        cwd,
        executionPolicy: "unattended-full-access",
        permissionModeId: "ask" as never,
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "unsupported" } });
    const opened = await adapter.open({
      kind: "create",
      cwd,
      executionPolicy: "unattended-full-access",
    });
    if (!opened.ok) throw new Error(opened.error.message);
    expect(opened.value.initialState.effectivePermissionModeId).toBe("allow");
    expect(transport.createSessionCalls.at(-1)?.permission).toEqual([
      { permission: "*", pattern: "*", action: "allow" },
    ]);
    await opened.value.close();
    await adapter.close();
  });

  it("applies dynamic Model and Thinking selection to the next native prompt", async () => {
    const { adapter, session, transport } = await openFixture();
    const iterator = session.outputs[Symbol.asyncIterator]();
    const model = harnessModelRefSchema.parse({ id: "provider-1/model-1" });
    const thinkingOptionId = encodeOpenCodeVariant("high");

    await session.execute(turn("in-progress", "before switching"));
    expect(await nextEvent(iterator)).toMatchObject({ type: "turn.started" });
    const runningPrompt = structuredClone(transport.promptCalls.at(-1));
    await expect(session.execute({ type: "model.select", model })).resolves.toEqual({
      ok: true,
      value: { completed: true },
    });
    expect(transport.metadataUpdates.at(-1)).toMatchObject({
      sessionID: "session-1",
      metadata: {
        "codexhost.selection.v1": { providerID: "provider-1", modelID: "model-1" },
      },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "session.state.changed",
      state: { effectiveModel: model },
    });
    await expect(session.execute({ type: "thinking.select", thinkingOptionId })).resolves.toEqual({
      ok: true,
      value: { completed: true },
    });
    expect(transport.metadataUpdates.at(-1)).toMatchObject({
      metadata: {
        "codexhost.selection.v1": {
          providerID: "provider-1",
          modelID: "model-1",
          variant: "high",
        },
      },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "session.state.changed",
      state: { effectiveModel: model, effectiveThinkingOptionId: thinkingOptionId },
    });

    expect(transport.promptCalls.at(-1)).toEqual(runningPrompt);
    appendTerminal(transport);
    await completeAfterBusy(transport);
    expect(await nextEvent(iterator)).toMatchObject({ type: "turn.completed" });

    await expect(session.execute(turn("selected", "hello"))).resolves.toMatchObject({ ok: true });
    expect(transport.promptCalls.at(-1)).toMatchObject({
      model: { providerID: "provider-1", modelID: "model-1" },
      variant: "high",
    });
    expect(await nextEvent(iterator)).toMatchObject({ type: "turn.started" });
    appendTerminal(transport);
    await completeAfterBusy(transport);
    let event = await nextEvent(iterator);
    while (event.type === "session.usage.changed") event = await nextEvent(iterator);
    expect(event).toMatchObject({ type: "turn.completed" });
    await session.close();
    await adapter.close();
  });

  it("does not publish a Model selection when metadata persistence fails", async () => {
    const { adapter, session, transport } = await openFixture();
    const iterator = session.outputs[Symbol.asyncIterator]();
    const model = encodeOpenCodeModelRef({ providerID: "provider-1", modelID: "model-1" });
    transport.metadataError = new Error("metadata rejected");

    await expect(session.execute({ type: "model.select", model })).resolves.toMatchObject({
      ok: false,
      error: { code: "nativeFailure" },
    });
    const pending = iterator.next();
    const settled = await Promise.race([
      pending.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 20)),
    ]);
    expect(settled).toBe(false);
    await session.close();
    await adapter.close();
  });

  it("refreshes the OpenCode Provider catalog once when selecting a newly added Model", async () => {
    const transport = new FakeOpenCodeTransport();
    const { adapter, session } = await openFixture(transport);
    const iterator = session.outputs[Symbol.asyncIterator]();
    const updatedCatalog = providerCatalog();
    const addedProvider = updatedCatalog.all[0];
    if (!addedProvider) throw new Error("Missing synthetic provider");
    const baseModel = addedProvider.models["model-1"];
    if (!baseModel) throw new Error("Missing synthetic base model");
    addedProvider.models["model-added"] = {
      ...baseModel,
      id: "model-added",
      api: { ...baseModel.api, id: "model-added" },
      name: "Added Model",
      variants: { high: {} },
    };
    const providersSpy = vi.spyOn(transport, "providers").mockResolvedValue(updatedCatalog);

    const addedRef = encodeOpenCodeModelRef({
      providerID: addedProvider.id,
      modelID: "model-added",
    });
    await expect(session.execute({ type: "model.select", model: addedRef })).resolves.toEqual({
      ok: true,
      value: { completed: true },
    });
    expect(providersSpy).toHaveBeenCalledTimes(1);
    expect(await nextEvent(iterator)).toMatchObject({
      type: "session.state.changed",
      state: { effectiveModel: addedRef },
    });

    // A genuinely invalid Model refreshes at most once and returns invalidRequest.
    const missingRef = encodeOpenCodeModelRef({
      providerID: addedProvider.id,
      modelID: "does-not-exist",
    });
    await expect(
      session.execute({ type: "model.select", model: missingRef }),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "invalidRequest" },
    });
    expect(providersSpy).toHaveBeenCalledTimes(2);
    await session.close();
    await adapter.close();
  });

  it("restores persisted Model and Thinking after reopening the Session", async () => {
    const transport = new FakeOpenCodeTransport();
    const { adapter, session } = await openFixture(transport);
    const sessionInfo = transport.sessions.get("session-1");
    if (!sessionInfo) throw new Error("Missing synthetic Session");
    sessionInfo.metadata = { other: "preserved" };
    const model = encodeOpenCodeModelRef({ providerID: "provider-1", modelID: "model-1" });
    const thinkingOptionId = encodeOpenCodeVariant("high");
    const nativeRef = session.initialState.nativeRef;
    if (!nativeRef) throw new Error("OpenCode Session did not expose a Native Ref");

    await session.execute({ type: "model.select", model });
    await session.execute({ type: "thinking.select", thinkingOptionId });
    expect(transport.sessions.get("session-1")?.metadata).toMatchObject({
      other: "preserved",
      "codexhost.selection.v1": {
        providerID: "provider-1",
        modelID: "model-1",
        variant: "high",
      },
    });
    await session.close();

    const resumed = await adapter.open({ kind: "resume", nativeRef, cwd });
    if (!resumed.ok) throw new Error(resumed.error.message);
    expect(resumed.value.initialState).toMatchObject({
      effectiveModel: model,
      effectiveThinkingOptionId: thinkingOptionId,
    });
    await resumed.value.close();
    await adapter.close();
  });

  it("discovers live commands, filters excluded/skill entries, executes native commands, and preserves /compact", async () => {
    const transport = new FakeOpenCodeTransport();
    transport.commandsValue = [
      {
        name: "review",
        description: "Review the workspace",
        template: "Review $ARGUMENTS",
        hints: ["focus"],
      },
      {
        name: "clear",
        description: "Excluded lifecycle command",
        template: "",
        hints: [],
      },
      {
        name: "v1-skill",
        description: "Skill marked by source",
        source: "skill",
        template: "",
        hints: [],
      },
      {
        name: "listed-skill",
        description: "Skill listed by app.skills",
        template: "",
        hints: [],
      },
    ];
    transport.skillsValue = [{ name: "listed-skill", description: "Skill listed by app.skills" }];
    const { adapter, session } = await openFixture(transport);
    expect(adapter.liveCommandCatalog).toBe(true);
    expect(adapter.commandCatalog.source).toBe("static");
    expect(adapter.commandCatalog.commands).toEqual([
      expect.objectContaining({ id: "opencode.compact", invocation: "/compact" }),
    ]);

    const commands = session.commands;
    if (!commands) throw new Error("OpenCode Session did not expose commands");
    expect(commands.staticCatalog).toEqual(adapter.commandCatalog);

    const catalog = await commands.list();
    expect(catalog.ok).toBe(true);
    if (!catalog.ok) throw new Error("Expected live command catalog");
    expect(catalog.value.source).toBe("live");
    expect(catalog.value.commands.map(({ id, invocation }) => [id, invocation])).toEqual([
      ["opencode.compact", "/compact"],
      ["opencode.slash.review", "/review"],
    ]);
    // Adapter static catalog remains immutable.
    expect(adapter.commandCatalog.commands).toHaveLength(1);

    // Excluded and skill entries are rejected.
    await expect(
      commands.execute({
        turnId: hostTurnIdSchema.parse("excluded-cmd"),
        commandId: "opencode.slash.clear",
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "unsupported" } });
    await expect(
      commands.execute({
        turnId: hostTurnIdSchema.parse("skill-cmd"),
        commandId: "opencode.slash.listed-skill",
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "unsupported" } });

    const iterator = session.outputs[Symbol.asyncIterator]();
    await expect(
      commands.execute({
        turnId: hostTurnIdSchema.parse("native-command"),
        commandId: "opencode.slash.review",
        arguments: { text: "  security  " },
      }),
    ).resolves.toEqual({ ok: true, value: { turnId: "native-command" } });
    expect(transport.commandCalls).toEqual([
      expect.objectContaining({
        sessionID: "session-1",
        command: "review",
        arguments: "security",
      }),
    ]);
    expect(await nextEvent(iterator)).toMatchObject({
      type: "turn.started",
      turnId: "native-command",
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "turn.completed",
      turnId: "native-command",
      outcome: { status: "succeeded" },
    });

    // Built-in /compact still uses native summarize.
    await expect(
      commands.execute({
        turnId: hostTurnIdSchema.parse("compact"),
        commandId: "opencode.compact",
      }),
    ).resolves.toEqual({ ok: true, value: { turnId: "compact" } });
    let compactStart = await nextEvent(iterator);
    while (
      compactStart.type === "session.state.changed" ||
      compactStart.type === "session.usage.changed"
    ) {
      compactStart = await nextEvent(iterator);
    }
    expect(compactStart).toMatchObject({ type: "turn.started", turnId: "compact" });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.started",
      item: { type: "contextCompaction" },
    });
    expect(await nextEvent(iterator)).toMatchObject({ type: "item.completed" });
    expect(await nextEvent(iterator)).toMatchObject({ type: "turn.completed" });
    expect(transport.summarizeCalls).toEqual(["session-1"]);
    await session.close();
    await adapter.close();
  });

  it("degrades smoothly to the static catalog on command discovery failure or timeout and isolates sessions", async () => {
    const transportA = new FakeOpenCodeTransport();
    transportA.commandsValue = [
      { name: "alpha", description: "Workspace A", template: "", hints: [] },
    ];
    const transportB = new FakeOpenCodeTransport();
    transportB.commandsValue = [
      { name: "beta", description: "Workspace B", template: "", hints: [] },
    ];
    const transports = [transportA, transportB];
    const adapter = new OpenCodeAdapter(
      { commandTimeoutMs: 30 },
      {
        createConnection: () => ({
          stderrTail: "",
          client: async () => {
            throw new Error("unused");
          },
          close: async () => undefined,
        }),
        createTransport: () => transports.shift()!,
        randomUUID: () => "uuid-1",
      },
    );

    const openA = await adapter.open({ kind: "create", cwd });
    const openB = await adapter.open({ kind: "create", cwd });
    if (!openA.ok || !openB.ok) throw new Error("Expected both sessions to open");

    const [listA, listB] = await Promise.all([
      openA.value.commands!.list(),
      openB.value.commands!.list(),
    ]);
    expect(listA.ok && listA.value.commands.map(({ invocation }) => invocation)).toEqual([
      "/compact",
      "/alpha",
    ]);
    expect(listB.ok && listB.value.commands.map(({ invocation }) => invocation)).toEqual([
      "/compact",
      "/beta",
    ]);
    expect(adapter.commandCatalog.commands.map(({ invocation }) => invocation)).toEqual([
      "/compact",
    ]);

    // Failure degrades to static catalog.
    vi.spyOn(transportA, "commands").mockRejectedValueOnce(new Error("server unavailable"));
    const degradedError = await openA.value.commands!.list();
    expect(degradedError).toEqual({ ok: true, value: adapter.commandCatalog });

    // Timeout degrades to static catalog without hanging.
    vi.spyOn(transportA, "commands").mockImplementationOnce(() => new Promise(() => undefined));
    const degradedTimeout = await openA.value.commands!.list();
    expect(degradedTimeout).toEqual({ ok: true, value: adapter.commandCatalog });

    await openA.value.close();
    await openB.value.close();
    await adapter.close();
  });

  it("completes auto contextCompaction on session.compacted and fallback parts before turn end", async () => {
    const { adapter, session, transport } = await openFixture();
    const iterator = session.outputs[Symbol.asyncIterator]();
    const active = turn("auto-compact");
    await session.execute(active);
    expect(await nextEvent(iterator)).toMatchObject({ type: "turn.started" });
    const prompt = transport.promptCalls.at(-1)!;

    transport.status = { type: "busy" };
    transport.emit({
      id: "busy-1",
      type: "session.status",
      properties: { sessionID: "session-1", status: transport.status },
    });
    const assistant = assistantMessage("assistant-live", prompt.messageID);
    assistant.info.time = { created: 2 };
    delete assistant.info.finish;
    transport.emit({
      id: "assistant-1",
      type: "message.updated",
      properties: { sessionID: "session-1", info: assistant.info },
    });

    const compact1: Part = {
      id: "compact-1",
      sessionID: "session-1",
      messageID: "assistant-live",
      type: "compaction",
      auto: true,
    };
    transport.emit({
      id: "part-compact-1",
      type: "message.part.updated",
      properties: { part: compact1 },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.started",
      item: { type: "contextCompaction", itemId: "compact-1" },
    });

    // Native session.compacted settles compact-1 immediately while the turn keeps running.
    transport.emit({
      id: "compacted-1",
      type: "session.compacted",
      properties: { sessionID: "session-1" },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: {
        item: { type: "contextCompaction", itemId: "compact-1" },
        outcome: { status: "succeeded" },
      },
    });

    const editTool: Part = {
      id: "tool-edit-1",
      sessionID: "session-1",
      messageID: "assistant-live",
      type: "tool",
      callID: "call-edit-1",
      tool: "edit",
      state: { status: "running", input: { filePath: "a.ts" }, time: { start: 2 } },
    };
    transport.emit({
      id: "part-edit-1",
      type: "message.part.updated",
      properties: { part: editTool },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.started",
      item: { type: "toolExecution", itemId: "tool-edit-1", toolName: "edit" },
    });

    // Fallback: a subsequent new non-compaction Part settles an unfinished compaction even without session.compacted.
    const compact2: Part = {
      id: "compact-2",
      sessionID: "session-1",
      messageID: "assistant-live",
      type: "compaction",
      auto: true,
    };
    transport.emit({
      id: "part-compact-2",
      type: "message.part.updated",
      properties: { part: compact2 },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.started",
      item: { type: "contextCompaction", itemId: "compact-2" },
    });

    const textAfter: Part = {
      id: "text-after-2",
      sessionID: "session-1",
      messageID: "assistant-live",
      type: "text",
      text: "Continuing after compaction.",
    };
    transport.emit({
      id: "part-text-after-2",
      type: "message.part.updated",
      properties: { part: textAfter },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: {
        item: { type: "contextCompaction", itemId: "compact-2" },
        outcome: { status: "succeeded" },
      },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.started",
      item: { type: "agentMessage", itemId: "text-after-2" },
    });

    const completedEdit: Part = {
      ...editTool,
      state: {
        status: "completed",
        input: { filePath: "a.ts" },
        output: "ok",
        title: "edit",
        metadata: {},
        time: { start: 2, end: 3 },
      },
    };
    appendTerminal(transport, [compact1, completedEdit, compact2, textAfter]);
    await completeAfterBusy(transport);
    const tail = [];
    for (;;) {
      const event = await nextEvent(iterator);
      tail.push(event);
      if (event.type === "turn.completed") break;
    }
    const duplicateCompactionCompletions = tail.filter(
      (event) =>
        event.type === "item.completed" && event.snapshot.item.type === "contextCompaction",
    );
    expect(duplicateCompactionCompletions).toEqual([]);
    await session.close();
    await adapter.close();
  });

  it("keeps an unfinished compaction cancelled when the turn is cancelled mid-compaction", async () => {
    const { adapter, session, transport } = await openFixture();
    const iterator = session.outputs[Symbol.asyncIterator]();
    const active = turn("cancel-mid-compact");
    await session.execute(active);
    expect(await nextEvent(iterator)).toMatchObject({ type: "turn.started" });
    const prompt = transport.promptCalls.at(-1)!;

    const assistant = assistantMessage("assistant-live", prompt.messageID);
    assistant.info.time = { created: 2 };
    delete assistant.info.finish;
    transport.emit({
      id: "assistant-1",
      type: "message.updated",
      properties: { sessionID: "session-1", info: assistant.info },
    });
    const shellTool: Part = {
      id: "tool-shell-1",
      sessionID: "session-1",
      messageID: "assistant-live",
      type: "tool",
      callID: "call-shell-1",
      tool: "shell",
      state: {
        status: "completed",
        input: { command: "ls" },
        output: "ok",
        title: "shell",
        metadata: {},
        time: { start: 1, end: 2 },
      },
    };
    const compact: Part = {
      id: "compact-cancel",
      sessionID: "session-1",
      messageID: "assistant-live",
      type: "compaction",
      auto: true,
    };
    transport.emit({ id: "p1", type: "message.part.updated", properties: { part: shellTool } });
    expect(await nextEvent(iterator)).toMatchObject({ type: "item.started" });
    expect(await nextEvent(iterator)).toMatchObject({ type: "item.updated" });
    expect(await nextEvent(iterator)).toMatchObject({ type: "item.completed" });
    transport.emit({ id: "p2", type: "message.part.updated", properties: { part: compact } });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.started",
      item: { type: "contextCompaction", itemId: "compact-cancel" },
    });

    assistant.parts.push(shellTool, compact);
    transport.messages.get("session-1")?.push(assistant);
    await session.execute({ type: "turn.cancel", turnId: active.turnId });
    transport.emit({ id: "idle", type: "session.idle", properties: { sessionID: "session-1" } });

    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: {
        item: { type: "contextCompaction", itemId: "compact-cancel" },
        outcome: { status: "cancelled" },
      },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "cancelled" },
    });
    await session.close();
    await adapter.close();
  });

  it("buffers synchronous and asynchronous SSE until prompt admission commits", async () => {
    const { adapter, session, transport } = await openFixture();
    const iterator = session.outputs[Symbol.asyncIterator]();
    let resolveAdmission: (() => void) | undefined;
    transport.promptAdmissionHook = () => {
      transport.emit({
        id: "sync-connected",
        type: "server.connected",
        properties: {},
      });
      void Promise.resolve().then(() => {
        transport.emit({
          id: "async-status",
          type: "session.status",
          properties: { sessionID: "session-1", status: { type: "busy" } },
        });
      });
    };
    const admission = new Promise<void>((resolve) => {
      resolveAdmission = resolve;
    });
    const originalPrompt = transport.promptAsync.bind(transport);
    transport.promptAsync = async (input) => {
      const messageID = `msg_native_${++transport.nativeMessageOrdinal}`;
      transport.promptCalls.push({ ...input, messageID });
      transport.promptAdmissionHook?.();
      await admission;
      const message = userMessage(messageID, input.text);
      transport.messages.get(input.sessionID)?.push(message);
      transport.listener?.onEvent({
        id: `event-${messageID}`,
        type: "message.updated",
        properties: { sessionID: input.sessionID, info: message.info },
      });
    };
    const executePromise = session.execute(turn("buffered"));
    await flush();
    const pending = iterator.next();
    await flush();
    resolveAdmission?.();
    await expect(executePromise).resolves.toEqual({ ok: true, value: { turnId: "buffered" } });
    await expect(pending).resolves.toMatchObject({
      done: false,
      value: { kind: "event", event: { type: "turn.started" } },
    });
    await flush();
    appendTerminal(transport);
    transport.status = { type: "busy" };
    transport.emit({
      id: "finish-busy",
      type: "session.status",
      properties: { sessionID: "session-1", status: transport.status },
    });
    transport.status = { type: "idle" };
    transport.emit({
      id: "finish-idle",
      type: "session.status",
      properties: { sessionID: "session-1", status: transport.status },
    });
    await expect(nextEvent(iterator)).resolves.toMatchObject({ type: "turn.completed" });
    transport.promptAsync = originalPrompt;
    await session.close();
    await adapter.close();
  });

  it("returns admission failure without publishing an orphan lifecycle", async () => {
    const { adapter, session, transport } = await openFixture();
    const iterator = session.outputs[Symbol.asyncIterator]();
    transport.promptError = new Error("prompt rejected");
    await expect(session.execute(turn("rejected"))).resolves.toMatchObject({ ok: false });
    const next = iterator.next();
    const settled = await Promise.race([
      next.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 20)),
    ]);
    expect(settled).toBe(false);
    await session.close();
    await adapter.close();
  });

  it("reconciles a terminal Turn that reaches idle before prompt admission resolves", async () => {
    const { adapter, session, transport } = await openFixture();
    const iterator = session.outputs[Symbol.asyncIterator]();
    let resolveAdmission: (() => void) | undefined;
    const admission = new Promise<void>((resolve) => {
      resolveAdmission = resolve;
    });
    transport.promptAsync = async (input) => {
      const messageID = `msg_native_${++transport.nativeMessageOrdinal}`;
      transport.promptCalls.push({ ...input, messageID });
      transport.messages.get(input.sessionID)?.push(userMessage(messageID, input.text));
      const terminal = assistantMessage("assistant-early", messageID);
      terminal.info.sessionID = input.sessionID;
      transport.messages.get(input.sessionID)?.push(terminal);
      transport.status = { type: "busy" };
      transport.emit({
        id: "early-busy",
        type: "session.status",
        properties: { sessionID: input.sessionID, status: transport.status },
      });
      transport.status = { type: "idle" };
      transport.emit({
        id: "early-idle",
        type: "session.status",
        properties: { sessionID: input.sessionID, status: transport.status },
      });
      await flush();
      await admission;
    };

    const executePromise = session.execute(turn("early-terminal"));
    await flush();
    resolveAdmission?.();
    await expect(executePromise).resolves.toEqual({
      ok: true,
      value: { turnId: "early-terminal" },
    });
    const events = [await nextEvent(iterator), await nextEvent(iterator)];
    expect(events.map((event) => event.type)).toEqual(["turn.started", "turn.completed"]);
    expect(events[1]).toMatchObject({
      type: "turn.completed",
      turnId: "early-terminal",
      outcome: { status: "succeeded" },
    });
    await session.close();
    await adapter.close();
  });

  it("rejects prompt admission and settles close when the transport faults first", async () => {
    const { adapter, session, transport } = await openFixture();
    const iterator = session.outputs[Symbol.asyncIterator]();
    let resolveAdmission: (() => void) | undefined;
    const admission = new Promise<void>((resolve) => {
      resolveAdmission = resolve;
    });
    transport.promptAsync = async (input) => {
      const messageID = `msg_native_${++transport.nativeMessageOrdinal}`;
      transport.promptCalls.push({ ...input, messageID });
      await admission;
    };

    const executePromise = session.execute(turn("fault-during-admission"));
    await flush();
    transport.listener?.onFault(new Error("synthetic transport fault") as never);
    await expect(executePromise).resolves.toMatchObject({ ok: false });
    expect(await nextEvent(iterator)).toMatchObject({ type: "session.faulted" });
    resolveAdmission?.();
    await expect(iterator.next()).resolves.toMatchObject({ done: true });
    await expect(session.close()).resolves.toBeUndefined();
    await adapter.close();
  });

  it("does not treat a stale idle status as Turn completion before observing busy", async () => {
    const { adapter, session, transport } = await openFixture();
    const iterator = session.outputs[Symbol.asyncIterator]();
    await expect(session.execute(turn("turn-gate", "hello"))).resolves.toMatchObject({ ok: true });
    expect(await nextEvent(iterator)).toMatchObject({ type: "turn.started" });
    appendTerminal(transport);

    transport.emit({
      id: "idle-early",
      type: "session.idle",
      properties: { sessionID: "session-1" },
    });
    await flush();
    const terminalOutput = iterator.next();
    const settledEarly = await Promise.race([
      terminalOutput.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 15)),
    ]);
    expect(settledEarly).toBe(false);

    await completeAfterBusy(transport);
    const completed = await terminalOutput;
    expect(completed.done).toBe(false);
    if (!completed.done && completed.value.kind === "event") {
      expect(completed.value.event).toMatchObject({
        type: "turn.completed",
        outcome: { status: "succeeded" },
      });
    } else {
      throw new Error("Expected successful Turn completion");
    }
    await session.close();
    await adapter.close();
  });

  it("uses transcript reconciliation after an SSE reconnect as terminal evidence", async () => {
    const { adapter, session, transport } = await openFixture();
    const iterator = session.outputs[Symbol.asyncIterator]();
    await session.execute(turn("turn-reconnect"));
    await nextEvent(iterator);
    appendTerminal(transport);
    transport.status = { type: "idle" };
    transport.emit({ id: "connected-2", type: "server.connected", properties: {} });

    expect(await nextEvent(iterator)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "succeeded" },
    });
    await session.close();
    await adapter.close();
  });

  it.each(["text", "reasoning"] as const)(
    "streams %s deltas after an empty initial Part",
    async (type) => {
      const { adapter, session, transport } = await openFixture();
      const outputs: HarnessOutput[] = [];
      const consumed = (async () => {
        for await (const output of session.outputs) outputs.push(output);
      })();
      try {
        await session.execute(turn("empty-part-stream"));
        const promptID = transport.promptCalls.at(-1)?.messageID;
        if (!promptID) throw new Error("OpenCode prompt has no Message ID");
        const info = assistantMessage("assistant-live", promptID).info;
        if (info.role !== "assistant") throw new Error("Expected an Assistant Message");
        info.time = { created: 2 };
        delete info.finish;
        transport.emit({
          id: "assistant-stream",
          type: "message.updated",
          properties: { sessionID: "session-1", info },
        });
        const part: Extract<Part, { type: "text" | "reasoning" }> = {
          id: "empty-part",
          sessionID: "session-1",
          messageID: "assistant-live",
          type,
          text: "",
          time: { start: 1 },
        };
        transport.emit({
          id: "part-start",
          type: "message.part.updated",
          properties: { sessionID: "session-1", part, time: 1 },
        });
        for (const delta of ["first", " second"]) {
          transport.emit({
            id: `delta-${delta}`,
            type: "message.part.delta",
            properties: {
              sessionID: "session-1",
              messageID: "assistant-live",
              partID: part.id,
              field: "text",
              delta,
            },
          });
        }
        await vi.waitFor(() =>
          expect(
            outputs.filter(
              (output) => output.kind === "event" && output.event.type === "item.updated",
            ),
          ).toHaveLength(2),
        );
        expect(
          outputs.some(
            (output) => output.kind === "event" && output.event.type === "turn.completed",
          ),
        ).toBe(false);
        expect(
          outputs.filter(
            (output) => output.kind === "event" && output.event.type === "item.updated",
          ),
        ).toMatchObject([
          { event: { update: { type: "text.append", text: "first" } } },
          { event: { update: { type: "text.append", text: " second" } } },
        ]);
        transport.emit({
          id: "part-end",
          type: "message.part.updated",
          properties: {
            sessionID: "session-1",
            part: { ...part, text: "first second", time: { start: 1, end: 2 } },
            time: 2,
          },
        });
        await vi.waitFor(() =>
          expect(
            outputs.some(
              (output) => output.kind === "event" && output.event.type === "item.completed",
            ),
          ).toBe(true),
        );
        expect(
          outputs.filter(
            (output) => output.kind === "event" && output.event.type === "item.updated",
          ),
        ).toHaveLength(2);
        appendTerminal(transport, [{ ...part, text: "first second", time: { start: 1, end: 2 } }]);
        await completeAfterBusy(transport);
        await vi.waitFor(() =>
          expect(
            outputs.some(
              (output) => output.kind === "event" && output.event.type === "turn.completed",
            ),
          ).toBe(true),
        );
      } finally {
        await session.close();
        await adapter.close();
        await consumed;
      }
    },
  );

  it("ignores lagging message.part.updated snapshots and reconciles rewritten or missed-delta text via text.replace instead of faulting", async () => {
    const { adapter, session, transport } = await openFixture();
    const outputs: HarnessOutput[] = [];
    const consumed = (async () => {
      for await (const output of session.outputs) outputs.push(output);
    })();
    try {
      const turnId = hostTurnIdSchema.parse("turn-v1-reconcile");
      const started = await session.execute({
        type: "turn.start",
        turnId,
        input: [{ type: "text", text: "Stream with out-of-order and rewritten snapshots" }],
      });
      expect(started.ok).toBe(true);
      const promptID = transport.promptCalls.at(-1)?.messageID;
      if (!promptID) throw new Error("OpenCode prompt has no Message ID");
      const info = assistantMessage("assistant-live", promptID).info;
      if (info.role !== "assistant") throw new Error("Expected an Assistant Message");
      info.time = { created: 2 };
      delete info.finish;
      transport.emit({
        id: "assistant-stream",
        type: "message.updated",
        properties: { sessionID: "session-1", info },
      });

      const part: Extract<Part, { type: "text" }> = {
        id: "part-text-reconcile",
        sessionID: "session-1",
        messageID: "assistant-live",
        type: "text",
        text: "",
        time: { start: 1 },
      };
      transport.emit({
        id: "part-start",
        type: "message.part.updated",
        properties: { sessionID: "session-1", part, time: 1 },
      });
      for (const delta of ["first", " second"]) {
        transport.emit({
          id: `delta-${delta}`,
          type: "message.part.delta",
          properties: {
            sessionID: "session-1",
            messageID: "assistant-live",
            partID: part.id,
            field: "text",
            delta,
          },
        });
      }
      await vi.waitFor(() =>
        expect(
          outputs.filter((o) => o.kind === "event" && o.event.type === "item.updated"),
        ).toHaveLength(2),
      );

      // 1) Lagging non-terminal snapshot behind streamed deltas must be ignored, not throw or regress.
      transport.emit({
        id: "part-lagging",
        type: "message.part.updated",
        properties: { sessionID: "session-1", part: { ...part, text: "first" }, time: 1 },
      });

      // 2) Rewritten / missed-delta snapshot must emit text.replace instead of protocolError.
      transport.emit({
        id: "part-rewritten",
        type: "message.part.updated",
        properties: {
          sessionID: "session-1",
          part: { ...part, text: "first middle second   " },
          time: 2,
        },
      });
      await vi.waitFor(() =>
        expect(outputs).toContainEqual(
          expect.objectContaining({
            kind: "event",
            event: expect.objectContaining({
              type: "item.updated",
              update: { type: "text.replace", text: "first middle second   " },
            }),
          }),
        ),
      );

      // 3) Terminal reconciliation trimming trailing whitespace replaces cleanly before completion.
      const finalPart: Extract<Part, { type: "text" }> = {
        ...part,
        text: "first middle second",
        time: { start: 1, end: 3 },
      };
      appendTerminal(transport, [finalPart]);
      await completeAfterBusy(transport);
      await vi.waitFor(() =>
        expect(outputs.some((o) => o.kind === "event" && o.event.type === "turn.completed")).toBe(
          true,
        ),
      );

      const updates = outputs.filter((o) => o.kind === "event" && o.event.type === "item.updated");
      expect(updates).toMatchObject([
        { event: { update: { type: "text.append", text: "first" } } },
        { event: { update: { type: "text.append", text: " second" } } },
        { event: { update: { type: "text.replace", text: "first middle second   " } } },
        { event: { update: { type: "text.replace", text: "first middle second" } } },
      ]);
      expect(outputs).toContainEqual(
        expect.objectContaining({
          kind: "event",
          event: expect.objectContaining({
            type: "item.completed",
            snapshot: expect.objectContaining({
              item: expect.objectContaining({
                itemId: "part-text-reconcile",
                text: "first middle second",
              }),
            }),
          }),
        }),
      );
      expect(outputs.some((o) => o.kind === "event" && o.event.type === "session.faulted")).toBe(
        false,
      );
    } finally {
      await session.close();
      await adapter.close();
      await consumed;
    }
  });

  it("streams live output when message.updated carries sessionID only on properties.info while isolating other sessions", async () => {
    const { adapter, session, transport } = await openFixture();
    const outputs: HarnessOutput[] = [];
    const consumed = (async () => {
      for await (const output of session.outputs) outputs.push(output);
    })();
    const legacyMessageUpdated = (id: string, info: AssistantMessage): Event =>
      ({
        id,
        type: "message.updated",
        properties: { info },
      }) as Event;

    try {
      await session.execute(turn("legacy-message-updated-stream"));
      const promptID = transport.promptCalls.at(-1)?.messageID;
      if (!promptID) throw new Error("OpenCode prompt has no Message ID");

      // Another session's message.updated without outer properties.sessionID must remain isolated.
      const otherInfo = assistantMessage("assistant-other", promptID).info;
      if (otherInfo.role !== "assistant") throw new Error("Expected an Assistant Message");
      otherInfo.sessionID = "session-other";
      otherInfo.time = { created: 2 };
      delete otherInfo.finish;
      transport.emit(legacyMessageUpdated("assistant-other-stream", otherInfo));
      transport.emit({
        id: "part-other-start",
        type: "message.part.updated",
        properties: {
          sessionID: "session-1",
          part: {
            id: "part-other",
            sessionID: "session-1",
            messageID: "assistant-other",
            type: "text",
            text: "leaked",
            time: { start: 1 },
          },
          time: 1,
        },
      });

      // Current session's message.updated with sessionID only on properties.info must register for live streaming.
      const info = assistantMessage("assistant-live", promptID).info;
      if (info.role !== "assistant") throw new Error("Expected an Assistant Message");
      info.time = { created: 2 };
      delete info.finish;
      transport.emit(legacyMessageUpdated("assistant-live-stream", info));

      const part: Extract<Part, { type: "text" }> = {
        id: "part-live",
        sessionID: "session-1",
        messageID: "assistant-live",
        type: "text",
        text: "",
        time: { start: 1 },
      };
      transport.emit({
        id: "part-live-start",
        type: "message.part.updated",
        properties: { sessionID: "session-1", part, time: 1 },
      });
      for (const delta of ["hello", " world"]) {
        transport.emit({
          id: `delta-${delta}`,
          type: "message.part.delta",
          properties: {
            sessionID: "session-1",
            messageID: "assistant-live",
            partID: part.id,
            field: "text",
            delta,
          },
        });
      }

      await vi.waitFor(() =>
        expect(
          outputs.filter(
            (output) => output.kind === "event" && output.event.type === "item.updated",
          ),
        ).toHaveLength(2),
      );
      expect(
        outputs.some((output) => output.kind === "event" && output.event.type === "turn.completed"),
      ).toBe(false);
      expect(
        outputs.filter((output) => output.kind === "event" && output.event.type === "item.started"),
      ).toMatchObject([{ event: { item: { type: "agentMessage", itemId: "part-live" } } }]);
      expect(
        outputs.filter((output) => output.kind === "event" && output.event.type === "item.updated"),
      ).toMatchObject([
        { event: { itemId: "part-live", update: { type: "text.append", text: "hello" } } },
        { event: { itemId: "part-live", update: { type: "text.append", text: " world" } } },
      ]);

      transport.emit({
        id: "part-live-end",
        type: "message.part.updated",
        properties: {
          sessionID: "session-1",
          part: { ...part, text: "hello world", time: { start: 1, end: 2 } },
          time: 2,
        },
      });
      appendTerminal(transport, [{ ...part, text: "hello world", time: { start: 1, end: 2 } }]);
      await completeAfterBusy(transport);
      await vi.waitFor(() =>
        expect(
          outputs.some(
            (output) => output.kind === "event" && output.event.type === "turn.completed",
          ),
        ).toBe(true),
      );
    } finally {
      await session.close();
      await adapter.close();
      await consumed;
    }
  });

  it("waits for Part identity before projecting an early delta", async () => {
    const { adapter, session, transport } = await openFixture();
    const iterator = session.outputs[Symbol.asyncIterator]();
    await session.execute(turn("turn-reasoning"));
    await nextEvent(iterator);
    const promptID = transport.promptCalls.at(-1)?.messageID;
    if (!promptID) throw new Error("OpenCode prompt has no Message ID");
    transport.emit({
      id: "assistant-reasoning",
      type: "message.updated",
      properties: {
        sessionID: "session-1",
        info: assistantMessage("assistant-live", promptID).info,
      },
    });
    await flush();
    transport.emit({
      id: "delta-early",
      type: "message.part.delta",
      properties: {
        sessionID: "session-1",
        messageID: "assistant-live",
        partID: "reasoning-1",
        field: "text",
        delta: "think",
      },
    });
    const reasoning: Part = {
      id: "reasoning-1",
      sessionID: "session-1",
      messageID: "assistant-live",
      type: "reasoning",
      text: "think",
      time: { start: 1 },
    };
    transport.emit({
      id: "reasoning-start",
      type: "message.part.updated",
      properties: { sessionID: "session-1", part: reasoning, time: 1 },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.started",
      item: { type: "reasoning", text: "think" },
    });
    transport.emit({
      id: "reasoning-delta",
      type: "message.part.delta",
      properties: {
        sessionID: "session-1",
        messageID: "assistant-live",
        partID: "reasoning-1",
        field: "text",
        delta: " more",
      },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.updated",
      update: { type: "text.append", text: " more" },
    });
    reasoning.text = "think more";
    reasoning.time.end = 2;
    transport.emit({
      id: "reasoning-end",
      type: "message.part.updated",
      properties: { sessionID: "session-1", part: reasoning, time: 2 },
    });
    expect(await nextEvent(iterator)).toMatchObject({ type: "item.completed" });
    appendTerminal(transport, [reasoning]);
    await completeAfterBusy(transport);
    expect(await nextEvent(iterator)).toMatchObject({ type: "turn.completed" });
    await session.close();
    await adapter.close();
  });

  it("projects native Question, Approval, Tool, and complete Diff semantics", async () => {
    const { adapter, session, transport } = await openFixture();
    const iterator = session.outputs[Symbol.asyncIterator]();
    await session.execute(turn("turn-interactions"));
    await nextEvent(iterator);
    const promptID = transport.promptCalls.at(-1)?.messageID;
    if (!promptID) throw new Error("OpenCode prompt has no Message ID");
    transport.emit({
      id: "assistant-interactions",
      type: "message.updated",
      properties: {
        sessionID: "session-1",
        info: assistantMessage("assistant-live", promptID).info,
      },
    });
    await flush();
    const tool: Part = {
      id: "tool-part",
      sessionID: "session-1",
      messageID: "assistant-live",
      type: "tool",
      callID: "call-1",
      tool: "bash",
      state: { status: "running", input: { command: "pwd" }, time: { start: 1 } },
    };
    transport.emit({
      id: "tool-running",
      type: "message.part.updated",
      properties: { sessionID: "session-1", part: tool, time: 1 },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.started",
      item: { type: "toolExecution", toolName: "bash" },
    });

    transport.emit({
      id: "question",
      type: "question.asked",
      properties: {
        id: "question-1",
        sessionID: "session-1",
        tool: { messageID: "assistant-live", callID: "call-1" },
        questions: [
          {
            header: "Targets",
            question: "Choose targets",
            options: [{ label: "A", description: "First" }],
            multiple: true,
            custom: true,
          },
        ],
      },
    });
    const questionOutput = await nextOutput(iterator);
    expect(questionOutput).toMatchObject({
      kind: "interaction",
      interaction: {
        type: "question",
        itemId: "tool-part",
        questions: [{ multiple: true, allowOther: true }],
      },
    });
    if (questionOutput.kind !== "interaction") throw new Error("Expected Question");
    await expect(
      session.execute({
        type: "interaction.respond",
        interactionId: questionOutput.interaction.interactionId,
        response: { type: "question", answers: { "question-0": ["A", "custom"] } },
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(transport.questionReplies).toEqual([
      { requestID: "question-1", answers: [["A", "custom"]] },
    ]);
    expect(await nextEvent(iterator)).toMatchObject({
      type: "interaction.closed",
      reason: "responded",
    });

    transport.emit({
      id: "permission",
      type: "permission.asked",
      properties: {
        id: "permission-1",
        sessionID: "session-1",
        permission: "bash",
        patterns: ["pwd"],
        metadata: {},
        always: ["pwd"],
        tool: { messageID: "assistant-live", callID: "call-1" },
      },
    });
    const approvalOutput = await nextOutput(iterator);
    expect(approvalOutput).toMatchObject({
      kind: "interaction",
      interaction: {
        type: "approval",
        actions: [
          { id: "allow-once", effect: "allowOnce" },
          { id: "deny", effect: "deny" },
        ],
      },
    });
    if (approvalOutput.kind !== "interaction") throw new Error("Expected Approval");
    await session.execute({
      type: "interaction.respond",
      interactionId: approvalOutput.interaction.interactionId,
      response: { type: "approval", actionId: "deny" },
    });
    expect(transport.permissionReplies).toEqual([{ requestID: "permission-1", reply: "reject" }]);
    await nextEvent(iterator);

    tool.state = {
      status: "completed",
      input: { command: "pwd" },
      output: cwd,
      title: "pwd",
      metadata: {},
      time: { start: 1, end: 3 },
    };
    transport.emit({
      id: "tool-completed",
      type: "message.part.updated",
      properties: { sessionID: "session-1", part: tool, time: 3 },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.updated",
      update: { type: "output.replace" },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: { outcome: { status: "succeeded" } },
    });

    transport.diffs.set(promptID, [
      { file: "src/a.ts", patch: "@@ -1 +1 @@", additions: 1, deletions: 1, status: "modified" },
      { file: "src/incomplete.ts", additions: 1, deletions: 0, status: "added" },
    ]);
    appendTerminal(transport, [tool]);
    await completeAfterBusy(transport);
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.started",
      item: {
        type: "fileChange",
        changes: [{ path: "src/a.ts", kind: "update", unifiedDiff: "@@ -1 +1 @@" }],
      },
    });
    expect(await nextEvent(iterator)).toMatchObject({ type: "item.completed" });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "succeeded" },
    });
    await session.close();
    await adapter.close();
  });

  it("cancels an active Turn and reports the native aborted terminal", async () => {
    const { adapter, session, transport } = await openFixture();
    const iterator = session.outputs[Symbol.asyncIterator]();
    const active = turn("turn-cancel");
    await session.execute(active);
    await nextEvent(iterator);
    await expect(session.execute({ type: "turn.cancel", turnId: active.turnId })).resolves.toEqual({
      ok: true,
      value: { cancellationRequested: true },
    });
    expect(transport.aborts).toBe(1);
    appendTerminal(transport, [], { name: "MessageAbortedError", data: { message: "aborted" } });
    transport.emit({
      id: "cancel-idle",
      type: "session.idle",
      properties: { sessionID: "session-1" },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "cancelled" },
    });
    await session.close();
    await adapter.close();
  });

  it("uses exact Fork and persisted rollback transcript boundaries", async () => {
    const sourceMessages = [
      userMessage("user-1", "one"),
      assistantMessage("assistant-1", "user-1"),
      userMessage("user-2", "two"),
      assistantMessage("assistant-2", "user-2"),
    ];
    const sourceRef = nativeSessionRefSchema.parse({
      harnessId: "opencode",
      nativeSessionId: "session-1",
      locator: { directory: cwd },
      formatVersion: 1,
    });
    const checkpoint = nativeCheckpointRefSchema.parse({
      harnessId: "opencode",
      nativeSessionId: "session-1",
      checkpointId: "assistant-1",
      formatVersion: 1,
    });

    const forkTransport = new FakeOpenCodeTransport();
    forkTransport.messages.set("session-1", sourceMessages);
    const forkFixture = await openAdapterWithInput(forkTransport, {
      kind: "fork",
      sourceRef,
      checkpoint,
      cwd,
    });
    expect(forkTransport.forkCalls).toEqual([{ sessionID: "session-1", messageID: "user-2" }]);
    await expect(forkFixture.session.readSnapshot()).resolves.toMatchObject({
      ok: true,
      value: { turns: [{ input: [{ text: "one" }] }] },
    });
    await forkFixture.session.close();
    await forkFixture.adapter.close();

    const rollbackTransport = new FakeOpenCodeTransport();
    rollbackTransport.messages.set("session-1", sourceMessages);
    const rollbackFixture = await openAdapterWithInput(rollbackTransport, {
      kind: "rollbackLastTurn",
      sourceRef,
      cwd,
    });
    expect(rollbackTransport.revertCalls).toEqual([]);
    expect(rollbackTransport.forkCalls).toEqual([{ sessionID: "session-1", messageID: "user-2" }]);
    expect(rollbackFixture.session.initialState.nativeRef?.nativeSessionId).toBe("session-fork");
    await expect(rollbackFixture.session.readSnapshot()).resolves.toMatchObject({
      ok: true,
      value: { turns: [{ input: [{ text: "one" }] }] },
    });
    vi.spyOn(rollbackTransport, "getMessages").mockRejectedValueOnce(
      new Error("native transcript unavailable"),
    );
    await expect(rollbackFixture.session.readSnapshot()).resolves.toMatchObject({
      ok: false,
      error: { code: "nativeFailure", message: "native transcript unavailable" },
    });
    rollbackTransport.messages.set("session-fork", [
      userMessage("user-1", "updated native prompt"),
      assistantMessage("assistant-1", "user-1"),
    ]);
    await expect(rollbackFixture.session.readSnapshot()).resolves.toMatchObject({
      ok: true,
      value: { turns: [{ input: [{ text: "updated native prompt" }] }] },
    });
    expect(rollbackTransport.sessions.get("session-1")?.revert).toBeUndefined();
    expect(rollbackTransport.messages.get("session-1")).toEqual(sourceMessages);
    await rollbackFixture.session.close();
    await rollbackFixture.adapter.close();
  });

  it("preserves the source and deletes only the candidate when attachment fails", async () => {
    const transport = new FakeOpenCodeTransport();
    transport.messages.set("session-1", [
      userMessage("user-1", "one"),
      assistantMessage("assistant-1", "user-1"),
    ]);
    transport.failSubscribe = true;
    const sourceRef = nativeSessionRefSchema.parse({
      harnessId: "opencode",
      nativeSessionId: "session-1",
      locator: { directory: cwd },
      formatVersion: 1,
    });
    const adapter = adapterFor(transport);

    await expect(adapter.open({ kind: "rollbackLastTurn", sourceRef, cwd })).resolves.toMatchObject(
      {
        ok: false,
      },
    );
    expect(transport.forkCalls).toEqual([{ sessionID: "session-1", messageID: "user-1" }]);
    expect(transport.revertCalls).toEqual([]);
    expect(transport.unrevertCalls).toEqual([]);
    expect(transport.sessions.has("session-fork")).toBe(false);
    expect(transport.sessions.get("session-1")?.revert).toBeUndefined();
    expect(transport.sessions.get("session-1")).not.toHaveProperty("revert");
    await adapter.close();
  });
  for (const kind of ["fork", "rollbackLastTurn"] as const) {
    for (const failure of [
      "source-id",
      "changed-source",
      "wrong-prefix",
      "diff-read",
      "permission",
      "busy",
    ] as const) {
      it(`rejects ${failure} during ${kind} without deleting the source`, async () => {
        const transport = new FakeOpenCodeTransport();
        const originalMessages = [
          userMessage("user-1", "one"),
          assistantMessage("assistant-1", "user-1"),
          userMessage("user-2", "two"),
          assistantMessage("assistant-2", "user-2"),
        ];
        transport.messages.set("session-1", structuredClone(originalMessages));
        const sourceRef = nativeSessionRefSchema.parse({
          harnessId: "opencode",
          nativeSessionId: "session-1",
          locator: { directory: cwd },
          formatVersion: 1,
        });
        const checkpoint = nativeCheckpointRefSchema.parse({
          harnessId: "opencode",
          nativeSessionId: "session-1",
          formatVersion: 1,
          checkpointId: "assistant-1",
        });
        const fork = transport.forkSession.bind(transport);
        vi.spyOn(transport, "forkSession").mockImplementation(async (...args) => {
          if (failure === "source-id") return transport.getSession("session-1");
          const candidate = await fork(...args);
          if (failure === "changed-source")
            transport.messages.get("session-1")?.push(userMessage("user-3", "external write"));
          if (failure === "wrong-prefix")
            transport.messages.set(candidate.id, [
              userMessage("wrong-user", "corrupted"),
              assistantMessage("wrong-assistant", "wrong-user"),
            ]);
          return candidate;
        });
        if (failure === "diff-read")
          vi.spyOn(transport, "getDiff").mockRejectedValue(new Error("unreadable diff"));
        if (failure === "permission") {
          (await transport.getSession("session-1")).permission = [
            { permission: "*", pattern: "*", action: "deny" },
          ];
          vi.spyOn(transport, "updateSessionPermission").mockImplementation(async (id) =>
            transport.getSession(id),
          );
        }
        if (failure === "busy") transport.status = { type: "busy" };
        const adapter = adapterFor(transport);
        const result = await adapter.open(
          kind === "fork" ? { kind, sourceRef, checkpoint, cwd } : { kind, sourceRef, cwd },
        );
        expect(result.ok).toBe(false);
        expect(transport.sessions.has("session-1")).toBe(true);
        expect(transport.sessions.has("session-fork")).toBe(false);
        expect(transport.revertCalls).toEqual([]);
        if (failure !== "changed-source")
          expect(transport.messages.get("session-1")).toEqual(originalMessages);
        await adapter.close();
      });
    }
  }

  it("persists empty rollback selection and permissions across Adapter restart", async () => {
    const transport = new FakeOpenCodeTransport();
    transport.messages.set("session-1", [
      userMessage("user-1", "one"),
      assistantMessage("assistant-1", "user-1"),
    ]);
    const source = await transport.getSession("session-1");
    source.model = { providerID: "provider-1", id: "model-1", variant: "high" };
    source.permission = [{ permission: "*", pattern: "*", action: "allow" }];
    const sourceRef = nativeSessionRefSchema.parse({
      harnessId: "opencode",
      nativeSessionId: "session-1",
      locator: { directory: cwd },
      formatVersion: 1,
    });
    let adapter = adapterFor(transport);
    const result = await adapter.open({ kind: "rollbackLastTurn", sourceRef, cwd });
    if (!result.ok || !result.value.initialState.nativeRef) throw new Error("rollback failed");
    const nativeRef = result.value.initialState.nativeRef;
    const expected = {
      effectiveModel: encodeOpenCodeModelRef({ providerID: "provider-1", modelID: "model-1" }),
      effectiveThinkingOptionId: encodeOpenCodeVariant("high"),
      effectivePermissionModeId: "allow",
    };
    expect(result.value.initialState).toMatchObject(expected);
    await adapter.close();
    adapter = adapterFor(transport);
    const resumed = await adapter.open({ kind: "resume", nativeRef, cwd });
    if (!resumed.ok) throw new Error(resumed.error.message);
    expect(resumed.value.initialState).toMatchObject(expected);
    await expect(resumed.value.readSnapshot()).resolves.toMatchObject({
      ok: true,
      value: { turns: [] },
    });
    await adapter.close();
  });

  it("rejects turn.steer without submitting another prompt", async () => {
    const { adapter, session, transport } = await openFixture();
    const iterator = session.outputs[Symbol.asyncIterator]();
    await session.execute(turn("running", "work"));
    expect(await nextEvent(iterator)).toMatchObject({ type: "turn.started" });
    expect(session.capabilities.steer).toBeUndefined();
    await expect(
      session.execute({
        type: "turn.steer",
        turnId: hostTurnIdSchema.parse("running"),
        input: [{ type: "text", text: "insert" }],
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "unsupported" } });
    await expect(
      session.execute({
        type: "turn.steer",
        turnId: hostTurnIdSchema.parse("other"),
        input: [{ type: "text", text: "insert" }],
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "unsupported" } });
    expect(transport.promptCalls).toHaveLength(1);
    await expect(session.execute(turn("again"))).resolves.toMatchObject({
      ok: false,
      error: { code: "sessionBusy" },
    });
    await session.close();
    await adapter.close();
  });

  it("waits for native idle after an abort error before admitting another Turn", async () => {
    const { adapter, session, transport } = await openFixture();
    const iterator = session.outputs[Symbol.asyncIterator]();
    const active = turn("cancel-busy");
    await session.execute(active);
    await nextEvent(iterator);
    transport.status = { type: "busy" };
    await session.execute({ type: "turn.cancel", turnId: active.turnId });
    transport.emit({
      id: "early-abort",
      type: "session.error",
      properties: {
        sessionID: "session-1",
        error: { name: "MessageAbortedError", data: { message: "aborted" } },
      },
    });
    await flush();
    await expect(session.execute(turn("too-early"))).resolves.toMatchObject({
      ok: false,
      error: { code: "sessionBusy" },
    });
    appendTerminal(transport, [], { name: "MessageAbortedError", data: { message: "aborted" } });
    transport.status = { type: "idle" };
    transport.emit({ id: "settled", type: "session.idle", properties: { sessionID: "session-1" } });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "cancelled" },
    });
    await expect(session.execute(turn("follow-up"))).resolves.toMatchObject({ ok: true });
    appendTerminal(transport);
    await completeAfterBusy(transport);
    await session.close();
    await adapter.close();
  });
  it("settles idle cancellation even before an Assistant message is persisted", async () => {
    const { adapter, session, transport } = await openFixture();
    const iterator = session.outputs[Symbol.asyncIterator]();
    const active = turn("cancel-before-assistant");
    await session.execute(active);
    await nextEvent(iterator);
    await session.execute({ type: "turn.cancel", turnId: active.turnId });
    transport.emit({ id: "idle", type: "session.idle", properties: { sessionID: "session-1" } });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "cancelled" },
    });
    await adapter.close();
  });

  for (const failure of ["missing-patch", "partial-diff", "wrong-worktree"] as const) {
    it(`rejects ${failure} without manufacturing complete FileChange history`, async () => {
      const transport = new FakeOpenCodeTransport();
      transport.messages.set("session-1", [
        userMessage("user-1", "one"),
        assistantMessage("assistant-1", "user-1", [
          {
            id: "patch-1",
            sessionID: "session-1",
            messageID: "assistant-1",
            type: "patch",
            hash: "hash",
            files: ["file.txt"],
          },
        ]),
      ]);
      if (failure === "partial-diff")
        transport.diffs.set("user-1", [{ file: "file.txt", additions: 1, deletions: 1 }]);
      if (failure === "wrong-worktree")
        vi.spyOn(transport, "getPaths").mockResolvedValue({
          directory: "/other",
          worktree: "/other",
        });
      const adapter = adapterFor(transport);
      const sourceRef = nativeSessionRefSchema.parse({
        harnessId: "opencode",
        nativeSessionId: "session-1",
        locator: { directory: cwd },
        formatVersion: 1,
      });
      await expect(
        adapter.open({ kind: "rollbackLastTurn", sourceRef, cwd }),
      ).resolves.toMatchObject({ ok: false, error: { code: "protocolError" } });
      expect(transport.forkCalls).toEqual([]);
      expect(transport.sessions.has("session-1")).toBe(true);
      await adapter.close();
    });
  }

  it("bypasses an in-flight inspection when refresh: true is requested", async () => {
    const staleGate = Promise.withResolvers<ReturnType<typeof providerCatalog>>();
    const initialTransport = new FakeOpenCodeTransport();
    vi.spyOn(initialTransport, "providers").mockImplementation(() => staleGate.promise);
    const refreshedCatalog = providerCatalog();
    refreshedCatalog.all[0]!.models["model-2"] = {
      ...refreshedCatalog.all[0]!.models["model-1"]!,
      id: "model-2",
      name: "Model Two",
    };
    const refreshedTransport = new FakeOpenCodeTransport();
    vi.spyOn(refreshedTransport, "providers").mockResolvedValue(refreshedCatalog);
    const createTransport = vi
      .fn()
      .mockReturnValueOnce(initialTransport)
      .mockReturnValueOnce(refreshedTransport);
    const adapter = new OpenCodeAdapter(
      {},
      {
        createConnection: () => ({
          stderrTail: "",
          client: async () => ({}) as never,
          close: async () => undefined,
        }),
        createTransport,
        randomUUID: () => "uuid-1",
      },
    );
    const stale = adapter.inspect({ cwd });
    const refreshed = await adapter.inspect({ cwd, refresh: true });
    expect(createTransport).toHaveBeenCalledTimes(2);
    expect(refreshed).toMatchObject({
      status: "ready",
      catalog: {
        models: expect.arrayContaining([
          expect.objectContaining({ label: "Provider One / Model Two" }),
        ]),
      },
    });
    staleGate.resolve(providerCatalog());
    await stale;
    await expect(adapter.inspect({ cwd })).resolves.toMatchObject({
      status: "ready",
      catalog: {
        models: expect.arrayContaining([
          expect.objectContaining({ label: "Provider One / Model Two" }),
        ]),
      },
    });
    await adapter.close();
  });

  it("distinguishes unspecified, clear (ocv.default), literal default, and native ocv.* on create, live select, restore, and fork", async () => {
    const base = providerCatalog();
    const baseProvider = base.all[0]!;
    const baseModel = baseProvider.models["model-1"]!;
    const multiModelCatalog: OpenCodeProviderCatalog = {
      all: [
        {
          ...baseProvider,
          models: {
            "model-1": {
              ...baseModel,
              variants: { default: {}, high: {}, "ocv.default": {} },
            },
            "model-2": {
              ...baseModel,
              id: "model-2",
              api: { ...baseModel.api, id: "model-2" },
              name: "Model Two",
              variants: { low: {} },
            },
          },
        },
      ],
      connected: [baseProvider.id],
      default: { [baseProvider.id]: "model-1" },
    };
    const model1 = encodeOpenCodeModelRef({ providerID: "provider-1", modelID: "model-1" });
    const model2 = encodeOpenCodeModelRef({ providerID: "provider-1", modelID: "model-2" });

    // 1. Unspecified thinking preserves server-assigned native default variant.
    const transportUnspecified = new FakeOpenCodeTransport();
    transportUnspecified.providers = async () => multiModelCatalog;
    transportUnspecified.createSession = async (input = {}) => {
      transportUnspecified.createSessionCalls.push(input);
      const session = nativeSession("session-unspec");
      session.model = {
        providerID: input.model?.providerID ?? "provider-1",
        id: input.model?.modelID ?? "model-1",
        variant: input.variant ?? "high",
      };
      transportUnspecified.sessions.set(session.id, session);
      transportUnspecified.messages.set(session.id, []);
      return session;
    };
    const adapterUnspec = adapterFor(transportUnspecified);
    const createdUnspec = await adapterUnspec.open({ kind: "create", cwd, model: model1 });
    if (!createdUnspec.ok) throw new Error(createdUnspec.error.message);
    expect(transportUnspecified.createSessionCalls.at(-1)).toEqual({
      model: { providerID: "provider-1", modelID: "model-1" },
    });
    expect(transportUnspecified.metadataUpdates).toHaveLength(0);
    expect(createdUnspec.value.initialState.effectiveThinkingOptionId).toBe("high");
    await createdUnspec.value.close();
    await adapterUnspec.close();

    // 2. Explicit ocv.default clears variant even when server returns a native default variant.
    const transportClear = new FakeOpenCodeTransport();
    transportClear.providers = async () => multiModelCatalog;
    transportClear.createSession = async (input = {}) => {
      transportClear.createSessionCalls.push(input);
      const session = nativeSession("session-clear");
      session.model = {
        providerID: input.model?.providerID ?? "provider-1",
        id: input.model?.modelID ?? "model-1",
        variant: input.variant ?? "high",
      };
      transportClear.sessions.set(session.id, session);
      transportClear.messages.set(session.id, []);
      return session;
    };
    const adapterClear = adapterFor(transportClear);
    const createdClear = await adapterClear.open({
      kind: "create",
      cwd,
      model: model1,
      thinkingOptionId: OPENCODE_DEFAULT_VARIANT_ID,
    });
    if (!createdClear.ok) throw new Error(createdClear.error.message);
    expect(transportClear.createSessionCalls.at(-1)).toEqual({
      model: { providerID: "provider-1", modelID: "model-1" },
    });
    expect(transportClear.metadataUpdates.at(-1)?.metadata).toEqual({
      "codexhost.selection.v1": { providerID: "provider-1", modelID: "model-1" },
    });
    expect(createdClear.value.initialState.effectiveThinkingOptionId).toBe("ocv.default");
    await createdClear.value.execute(turn("cleared-turn", "hello"));
    expect(transportClear.promptCalls.at(-1)).not.toHaveProperty("variant");
    await createdClear.value.close();
    await adapterClear.close();

    // 3. Explicit literal "default" sends variant: "default" and round-trips through live select,
    //    escaped native "ocv.default", resume, and fork history derivation.
    const transportLiteral = new FakeOpenCodeTransport();
    transportLiteral.providers = async () => multiModelCatalog;
    const adapter = adapterFor(transportLiteral);
    const createdLiteral = await adapter.open({
      kind: "create",
      cwd,
      model: model1,
      thinkingOptionId: harnessThinkingOptionIdSchema.parse("default"),
    });
    if (!createdLiteral.ok) throw new Error(createdLiteral.error.message);
    expect(transportLiteral.createSessionCalls.at(-1)).toEqual({
      model: { providerID: "provider-1", modelID: "model-1" },
      variant: "default",
    });
    expect(createdLiteral.value.initialState.effectiveThinkingOptionId).toBe("default");

    // Live switch to escaped native "ocv.default", then clear via ocv.default, then back to literal "default".
    const escapedNativeDefault = encodeOpenCodeVariant("ocv.default");
    expect(escapedNativeDefault).toBe("ocv.esc:ocv.default");
    await expect(
      createdLiteral.value.execute({
        type: "thinking.select",
        thinkingOptionId: escapedNativeDefault,
      }),
    ).resolves.toEqual({ ok: true, value: { completed: true } });
    expect(transportLiteral.metadataUpdates.at(-1)?.metadata).toEqual({
      "codexhost.selection.v1": {
        providerID: "provider-1",
        modelID: "model-1",
        variant: "ocv.default",
      },
    });
    await expect(
      createdLiteral.value.execute({
        type: "thinking.select",
        thinkingOptionId: OPENCODE_DEFAULT_VARIANT_ID,
      }),
    ).resolves.toEqual({ ok: true, value: { completed: true } });
    expect(transportLiteral.metadataUpdates.at(-1)?.metadata).toEqual({
      "codexhost.selection.v1": { providerID: "provider-1", modelID: "model-1" },
    });
    await expect(
      createdLiteral.value.execute({
        type: "thinking.select",
        thinkingOptionId: harnessThinkingOptionIdSchema.parse("default"),
      }),
    ).resolves.toEqual({ ok: true, value: { completed: true } });
    expect(transportLiteral.metadataUpdates.at(-1)?.metadata).toEqual({
      "codexhost.selection.v1": {
        providerID: "provider-1",
        modelID: "model-1",
        variant: "default",
      },
    });
    const nativeRef = createdLiteral.value.initialState.nativeRef!;
    transportLiteral.messages.set("session-1", [
      userMessage("user-1", "one"),
      assistantMessage("assistant-1", "user-1"),
    ]);
    await createdLiteral.value.close();

    // Resume preserves literal "default" variant.
    const resumed = await adapter.open({ kind: "resume", nativeRef, cwd });
    if (!resumed.ok) throw new Error(resumed.error.message);
    expect(resumed.value.initialState.effectiveThinkingOptionId).toBe("default");
    await resumed.value.close();

    // Fork preserves literal "default" variant in native metadata and derived state.
    const forked = await adapter.open({
      kind: "fork",
      sourceRef: nativeRef,
      checkpoint: nativeCheckpointRefSchema.parse({
        harnessId: "opencode",
        nativeSessionId: "session-1",
        checkpointId: "assistant-1",
        formatVersion: 1,
      }),
      cwd,
    });
    if (!forked.ok) throw new Error(forked.error.message);
    expect(forked.value.initialState.effectiveThinkingOptionId).toBe("default");
    expect(transportLiteral.sessions.get("session-fork")?.metadata).toMatchObject({
      "codexhost.selection.v1": {
        providerID: "provider-1",
        modelID: "model-1",
        variant: "default",
      },
    });
    await forked.value.close();

    // Reject cross-model, arbitrary, and un-normalized legacy variants on both create and live select.
    const createCount = transportLiteral.createSessionCalls.length;
    for (const rejectedId of [
      "low", // supported by model-2 only
      "arbitrary-variant",
      "ocv.aGlnaA",
    ]) {
      await expect(
        adapter.open({
          kind: "create",
          cwd,
          model: model1,
          thinkingOptionId: harnessThinkingOptionIdSchema.parse(rejectedId),
        }),
      ).resolves.toMatchObject({ ok: false, error: { code: "invalidRequest" } });
    }
    // Literal "default" is rejected on model-2 which does not advertise a "default" variant.
    await expect(
      adapter.open({
        kind: "create",
        cwd,
        model: model2,
        thinkingOptionId: harnessThinkingOptionIdSchema.parse("default"),
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidRequest" } });
    expect(transportLiteral.createSessionCalls).toHaveLength(createCount);

    const model2Session = await adapter.open({ kind: "create", cwd, model: model2 });
    if (!model2Session.ok) throw new Error(model2Session.error.message);
    for (const rejectedId of ["high", "default", "arbitrary-variant", "ocv.bG93"]) {
      await expect(
        model2Session.value.execute({
          type: "thinking.select",
          thinkingOptionId: harnessThinkingOptionIdSchema.parse(rejectedId),
        }),
      ).resolves.toMatchObject({ ok: false, error: { code: "invalidRequest" } });
    }
    await model2Session.value.close();

    // Unsupported native variant on a resumed session is omitted rather than fabricating a valid option.
    transportLiteral.sessions.get("session-1")!.metadata = {
      "codexhost.selection.v1": {
        providerID: "provider-1",
        modelID: "model-1",
        variant: "removed-variant",
      },
    };
    const resumedUnsupported = await adapter.open({ kind: "resume", nativeRef, cwd });
    if (!resumedUnsupported.ok) throw new Error(resumedUnsupported.error.message);
    expect(resumedUnsupported.value.initialState.effectiveThinkingOptionId).toBeUndefined();
    await resumedUnsupported.value.close();
    await adapter.close();
  });
});

function adapterFor(transport: FakeOpenCodeTransport): OpenCodeAdapter {
  return new OpenCodeAdapter(
    {},
    {
      createConnection: () => ({
        stderrTail: "",
        client: async () => ({}) as never,
        close: async () => undefined,
      }),
      createTransport: () => transport,
      randomUUID: () => "uuid-1",
    },
  );
}

async function openAdapterWithInput(
  transport: FakeOpenCodeTransport,
  input: Parameters<OpenCodeAdapter["open"]>[0],
): Promise<{ adapter: OpenCodeAdapter; session: HarnessSession }> {
  const adapter = adapterFor(transport);
  const opened = await adapter.open(input);
  if (!opened.ok) throw new Error(opened.error.message);
  await flush();
  return { adapter, session: opened.value };
}
