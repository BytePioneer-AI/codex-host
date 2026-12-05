import { expect, it, vi } from "vitest";
import { makeZip } from "../../../tests/fixtures/desktop-extension-zip.js";
import type { ExtensionActivitySnapshot } from "@codexhost/shared-contracts";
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
  fixture.official.stdin.on("data", () => {
    for (const request of official.messages.splice(0)) {
      if (!("id" in request) || "result" in request) continue;
      const params = request.params as { threadId?: string } | undefined;
      const id = params?.threadId ?? "native-running";
      const thread = {
        id,
        cwd: "/synthetic",
        modelProvider: "openai",
        name: id,
        createdAt: 1,
        updatedAt: 2,
        status: { type: id === "native-running" ? "active" : "idle", activeFlags: [] },
        turns: [],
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
      running: 1,
      waiting: 3,
      sessions: expect.arrayContaining([
        expect.objectContaining({ threadId: "native-running", state: "running" }),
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
