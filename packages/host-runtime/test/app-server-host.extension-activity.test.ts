import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { makeZip } from "../../../tests/fixtures/desktop-extension-zip.js";
import type { JsonObject } from "@codexhost/protocol-core";
import type { ExtensionActivitySnapshot } from "@codexhost/shared-contracts";
import { OfficialRuntimeScope } from "../src/codex-runtime/official-runtime-scope.js";
import type { OwnedOfficialBackend } from "../src/codex-runtime/official-runtime-owner.js";
import type {
  OfficialAppServerConnection,
  OfficialAppServerExit,
} from "../src/official-app-server-connection.js";
import {
  createFixture,
  JsonLineCollector,
  startExternalThread,
  startPiTurn,
  stopFixture,
  writeRequest,
} from "./app-server-host-fixture.js";

async function installActivityReader(fixture: ReturnType<typeof createFixture>) {
  const manager = fixture.host.hostExtensions!;
  const installed = await manager.install({
    source: {
      type: "zip",
      base64: makeZip([
        {
          name: "manifest.json",
          data: JSON.stringify({
            manifestVersion: 2,
            id: "activity-reader",
            name: { en: "Activity reader", "zh-CN": "活动读取" },
            description: { en: "Activity test", "zh-CN": "活动测试" },
            version: "1.0.0",
            backend: { apiVersion: 1, entry: "backend.mjs" },
          }),
        },
        {
          name: "backend.mjs",
          data: "export function activate(ctx) { ctx.handle('read', () => ctx.activity.read()); }",
        },
      ]).toString("base64"),
    },
  });
  return async () =>
    (await manager.invoke({
      id: "activity-reader",
      activationId: installed.activationId,
      method: "read",
    })) as unknown as ExtensionActivitySnapshot;
}

it("seeds existing external running and waiting sessions on first read and after the last consumer restarts", async () => {
  const fixture = createFixture();
  try {
    const runningId = await startExternalThread(fixture, "codexhost/pi-native", 1);
    await startPiTurn(fixture, runningId, 2);
    const approvalId = await startExternalThread(fixture, "codexhost/pi-native", 3);
    await startPiTurn(fixture, approvalId, 4);
    fixture.adapter.sessions[1]!.requestApproval("Allow action?");
    await fixture.collector.waitFor(
      (message) => message.method === "mcpServer/elicitation/request",
    );
    const questionId = await startExternalThread(fixture, "codexhost/pi-native", 5);
    await startPiTurn(fixture, questionId, 6);
    fixture.adapter.sessions[2]!.askQuestion({
      id: "choice",
      type: "choice",
      prompt: "Choose?",
      options: [{ value: "yes", label: "Yes" }],
      multiple: false,
      allowOther: false,
      optional: false,
    });
    await fixture.collector.waitFor((message) => message.method === "item/tool/requestUserInput");
    const idleId = await startExternalThread(fixture, "codexhost/pi-native", 7);
    const read = await installActivityReader(fixture);
    const verify = (activity: ExtensionActivitySnapshot) => {
      expect(activity).toMatchObject({ running: 1, waiting: 2 });
      expect(activity.sessions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ threadId: runningId, state: "running" }),
          expect.objectContaining({ threadId: approvalId, state: "waiting" }),
          expect.objectContaining({ threadId: questionId, state: "waiting" }),
        ]),
      );
      expect(activity.sessions.some(({ threadId }) => threadId === idleId)).toBe(false);
      expect(activity.notifications.map(({ kind }) => kind).sort()).toEqual([
        "approval",
        "question",
      ]);
    };
    verify(await read());
    const manager = fixture.host.hostExtensions!;
    await manager.select({
      action: "disable",
      id: "activity-reader",
      expectedRevision: (await manager.list()).configuration.revision,
    });
    await manager.select({
      action: "enable",
      id: "activity-reader",
      expectedRevision: (await manager.list()).configuration.revision,
    });
    verify(await read());
  } finally {
    await stopFixture(fixture);
  }
});

it("does not read snapshots or restore idle history when the first activity consumer starts", async () => {
  const fixture = createFixture();
  try {
    await startExternalThread(fixture, "codexhost/pi-native");
    const session = fixture.adapter.sessions[0]!;
    const readsBefore = session.snapshotReads;
    const open = vi.spyOn(fixture.adapter, "open");
    const official = new JsonLineCollector(fixture.official.stdin);
    const read = await installActivityReader(fixture);
    expect(await read()).toMatchObject({ running: 0, waiting: 0, sessions: [], notifications: [] });
    expect(session.snapshotReads).toBe(readsBefore);
    expect(open).not.toHaveBeenCalled();
    expect(official.messages).toEqual([]);
  } finally {
    await stopFixture(fixture);
  }
});

it("seeds native running sessions and pending approvals or questions without replaying completions", async () => {
  const fixture = createFixture({ externalOnly: true });
  const official = new JsonLineCollector(fixture.official.stdin);
  const officialMethods: string[] = [];
  fixture.official.stdin.on("data", () => {
    for (const request of official.messages.splice(0)) {
      if (!("id" in request) || "result" in request) continue;
      if (typeof request.method === "string") officialMethods.push(request.method);
      const params = request.params as { threadId?: string } | undefined;
      const id = params?.threadId ?? "native-running";
      const thread = {
        id,
        cwd: "/synthetic",
        modelProvider: "openai",
        name: id === "native-subagent" ? null : id,
        createdAt: 1,
        updatedAt: 2,
        status: {
          type: id === "native-running" || id === "native-subagent" ? "active" : "idle",
          activeFlags: [],
        },
        turns: [],
        ...(id === "native-subagent"
          ? {
              parentThreadId: "native-running",
              agentNickname: "Gauss",
              agentRole: "reviewer",
              agentPath: "/root/audit",
              source: {
                subAgent: {
                  thread_spawn: {
                    parent_thread_id: "native-running",
                    agent_nickname: "Gauss",
                    agent_role: "reviewer",
                    agent_path: "/root/audit",
                  },
                },
              },
            }
          : {}),
      };
      fixture.official.stdout.write(
        JSON.stringify({
          id: request.id,
          result:
            request.method === "thread/turns/list" || request.method === "thread/queue/list"
              ? { data: [], nextCursor: null }
              : { thread },
        }) + "\n",
      );
    }
  });
  try {
    await vi.waitFor(() => fixture.mappingStore.listThreads());
    const reply = await fixture.host.handleClientRequest("thread/read", {
      threadId: "native-running",
    });
    expect(reply).toEqual({ result: expect.anything() });
    writeRequest(fixture.official.stdout, {
      method: "turn/started",
      params: {
        threadId: "native-running",
        turn: { id: "native-turn", status: "inProgress", items: [] },
      },
    });
    writeRequest(fixture.official.stdout, {
      method: "turn/started",
      params: {
        threadId: "native-subagent",
        turn: { id: "native-subagent-turn", status: "inProgress", items: [] },
      },
    });
    writeRequest(fixture.official.stdout, {
      id: "approval",
      method: "item/commandExecution/requestApproval",
      params: {
        threadId: "native-approval",
        turnId: "approval-turn",
        itemId: "command",
        command: "echo test",
      },
    });
    writeRequest(fixture.official.stdout, {
      id: "question",
      method: "item/tool/requestUserInput",
      params: {
        threadId: "native-question",
        turnId: "question-turn",
        itemId: "question",
        questions: [
          {
            id: "choice",
            header: "Choice",
            question: "Choose?",
            options: [{ label: "Yes", description: "Continue" }],
          },
        ],
      },
    });
    writeRequest(fixture.official.stdout, {
      method: "turn/started",
      params: {
        threadId: "native-async-question",
        turn: { id: "async-turn", status: "inProgress", items: [] },
      },
    });
    writeRequest(fixture.official.stdout, {
      method: "item/completed",
      params: {
        threadId: "native-async-question",
        turnId: "async-turn",
        item: {
          id: "async-item",
          type: "agentMessage",
          delivery: "async",
          questions: [{ title: "Proceed after turn?" }],
        },
      },
    });
    writeRequest(fixture.official.stdout, {
      method: "turn/completed",
      params: {
        threadId: "native-async-question",
        turn: { id: "async-turn", status: "completed", items: [] },
      },
    });
    const read = await installActivityReader(fixture);
    const snapshot = await read();
    expect(snapshot, fixture.diagnosticOutput.read()?.toString()).toMatchObject({
      running: 2,
      waiting: 3,
      sessions: expect.arrayContaining([
        expect.objectContaining({ threadId: "native-running", state: "running" }),
        expect.objectContaining({
          threadId: "native-subagent",
          title: "Gauss · audit",
          parentThreadId: "native-running",
          agentNickname: "Gauss",
          agentRole: "reviewer",
          state: "running",
        }),
        expect.objectContaining({ threadId: "native-approval", state: "waiting" }),
        expect.objectContaining({ threadId: "native-question", state: "waiting" }),
        expect.objectContaining({ threadId: "native-async-question", state: "waiting" }),
      ]),
      notifications: expect.arrayContaining([
        expect.objectContaining({ threadId: "native-approval", kind: "approval" }),
        expect.objectContaining({ threadId: "native-question", kind: "question" }),
        expect.objectContaining({ threadId: "native-async-question", kind: "question" }),
      ]),
    });
    expect(
      snapshot.notifications.some(({ kind }) => kind === "completed" || kind === "failed"),
    ).toBe(false);
    expect(officialMethods).not.toContain("thread/resume");
    expect(officialMethods).not.toContain("thread/queue/list");
  } finally {
    await stopFixture(fixture);
  }
});

it("skips unreadable native seeds when the native client channel is disabled", async () => {
  const fixture = createFixture();
  try {
    const runningId = await startExternalThread(fixture, "codexhost/pi-native", 1);
    await startPiTurn(fixture, runningId, 2);
    writeRequest(fixture.official.stdout, {
      method: "turn/started",
      params: {
        threadId: "native-unreadable",
        turn: { id: "native-turn", status: "inProgress", items: [] },
      },
    });
    await fixture.collector.waitFor(
      (message) =>
        message.method === "turn/started" &&
        (message.params as { threadId?: string })?.threadId === "native-unreadable",
    );
    const read = await installActivityReader(fixture);
    const activity = await read();
    expect(activity).toMatchObject({
      running: 1,
      waiting: 0,
      sessions: [expect.objectContaining({ threadId: runningId, state: "running" })],
    });
    expect(fixture.diagnosticOutput.read()?.toString() ?? "").not.toContain(
      "Thread is not owned by this local Host",
    );
  } finally {
    await stopFixture(fixture);
  }
});

it("seeds official Codex turns started on another client sharing OfficialRuntimeScope", async () => {
  const connections: Array<{
    stdin: PassThrough;
    stdout: PassThrough;
    close(): void;
  }> = [];
  const closed = Promise.withResolvers<OfficialAppServerExit>();
  const backend: OwnedOfficialBackend = {
    closed: closed.promise,
    start: async () => undefined,
    connect: async (): Promise<OfficialAppServerConnection> => {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const connClosed = Promise.withResolvers<OfficialAppServerExit>();
      const close = () => {
        stdin.end();
        stdout.end();
        stderr.end();
        connClosed.resolve({ code: 0, signal: null });
      };
      let buffer = "";
      stdin.setEncoding("utf8");
      stdin.on("data", (chunk: string) => {
        buffer += chunk;
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          const req = JSON.parse(buffer.slice(0, newline)) as JsonObject;
          buffer = buffer.slice(newline + 1);
          if (req.method === "initialize") {
            stdout.write(`${JSON.stringify({ id: req.id, result: {} })}\n`);
          } else if (req.method === "thread/turns/list" || req.method === "thread/queue/list") {
            stdout.write(
              `${JSON.stringify({ id: req.id, result: { data: [], nextCursor: null } })}\n`,
            );
          } else if (req.method === "thread/read" || req.method === "thread/resume") {
            const threadId = String((req.params as JsonObject | undefined)?.threadId ?? "");
            stdout.write(
              `${JSON.stringify({
                id: req.id,
                result: {
                  thread: {
                    id: threadId,
                    cwd: "/synthetic",
                    modelProvider: "openai",
                    name: threadId,
                    createdAt: 1,
                    updatedAt: 2,
                    status: { type: "active", activeFlags: [] },
                    turns: [],
                  },
                },
              })}\n`,
            );
          }
          newline = buffer.indexOf("\n");
        }
      });
      connections.push({ stdin, stdout, close });
      return { stdin, stdout, stderr, closed: connClosed.promise, close };
    },
    stop: async () => {
      for (const conn of connections) conn.close();
      closed.resolve({ code: 0, signal: null });
    },
  };
  const scope = new OfficialRuntimeScope({
    diagnosticOutput: new PassThrough(),
    permanentHome: "/synthetic/.codex",
    createBackend: () => backend,
  });
  const peer = scope.owner.attach(async () => undefined);
  await scope.start();
  const fixture = createFixture({ externalOnly: true, officialRuntimeScope: scope });
  try {
    await vi.waitFor(() => fixture.mappingStore.listThreads());
    const peerConn = connections[0];
    if (!peerConn) throw new Error("Expected peer official connection");
    // Deliver turn/started only to the Desktop peer connection so the shared Host's
    // local #activeOfficialTurns never observes it directly.
    writeRequest(peerConn.stdout, {
      method: "turn/started",
      params: {
        threadId: "desktop-native-running",
        turn: { id: "desktop-turn", status: "inProgress", items: [] },
      },
    });
    await vi.waitFor(() => expect(scope.owner.activeThreadIds).toContain("desktop-native-running"));
    const read = await installActivityReader(fixture);
    expect(await read(), fixture.diagnosticOutput.read()?.toString()).toMatchObject({
      running: 1,
      waiting: 0,
      sessions: [expect.objectContaining({ threadId: "desktop-native-running", state: "running" })],
      notifications: [],
    });
  } finally {
    peer.close();
    await stopFixture(fixture);
    await scope.owner.stop();
  }
});

it("forwards official read-state changes to local activity and Desktop exactly once", async () => {
  const fixture = createFixture();
  const threadId = "local-read-state-thread";
  const changed: Array<{ threadId: string; method: string }> = [];
  const unsubscribe = fixture.host.clientEvents.subscribe((event) => {
    if (event.type === "changed") changed.push(event);
  });
  try {
    await fixture.ready;
    writeRequest(fixture.official.stdout, {
      method: "thread/readState/changed",
      params: { threadId },
    });
    await fixture.collector.waitFor(
      (message) =>
        message.method === "thread/readState/changed" &&
        (message.params as { threadId?: string } | undefined)?.threadId === threadId,
    );
    await vi.waitFor(() => expect(changed).toHaveLength(1));
    expect(changed[0]).toMatchObject({
      type: "changed",
      threadId,
      method: "thread/readState/changed",
    });
  } finally {
    unsubscribe();
    await stopFixture(fixture);
  }
});
