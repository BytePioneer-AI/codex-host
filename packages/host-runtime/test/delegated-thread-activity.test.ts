import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { MappingStore } from "@codexhost/mapping-store";
import type { JsonObject } from "@codexhost/protocol-core";
import {
  DELEGATED_THREAD_ACTIVITY_METHOD,
  harnessIdSchema,
  hostThreadIdSchema,
  type ClientChannelEvent,
} from "@codexhost/shared-contracts";
import {
  DelegatedThreadActivity,
  overlayDelegatedOfficialRows,
} from "../src/delegated-thread-activity.js";
import type { DelegationControlApi } from "../src/delegation-types.js";
import {
  createFixture,
  JsonLineCollector,
  method,
  startPiThread,
  writeRequest,
} from "./app-server-host-fixture.js";

describe("DelegatedThreadActivity", () => {
  it("overlays Host-known delegated activity onto official list rows only", () => {
    const activity = new DelegatedThreadActivity();
    activity.update("official-approval", { running: true, pendingKind: "approval" });
    activity.update("official-question", { running: true, pendingKind: "question" });
    activity.update("official-idle", { running: false });

    const rows: JsonObject[] = [
      { id: "official-approval", status: { type: "notLoaded" } },
      {
        id: "official-question",
        status: { type: "active", activeFlags: ["waitingOnUserInput"] },
      },
      { id: "official-idle", status: { type: "notLoaded" } },
      { id: "ordinary", status: { type: "notLoaded" } },
    ];

    expect(overlayDelegatedOfficialRows(rows, activity)).toEqual([
      { id: "official-approval", status: { type: "active", activeFlags: ["waitingOnApproval"] } },
      {
        id: "official-question",
        status: { type: "active", activeFlags: ["waitingOnUserInput"] },
      },
      { id: "official-idle", status: { type: "notLoaded" } },
      { id: "ordinary", status: { type: "notLoaded" } },
    ]);
    // The original list rows are not mutated by the overlay.
    expect(rows[0]?.status).toEqual({ type: "notLoaded" });

    // Closing one Host connection must not clear activity still owned by a sibling connection.
    const hostA = {};
    const hostB = {};
    activity.update("shared-child", { running: true }, hostA);
    activity.update("shared-child", { running: true, pendingKind: "question" }, hostB);
    expect(activity.get("shared-child")).toEqual({ running: true, pendingKind: "question" });
    activity.clear("shared-child", hostA);
    expect(activity.get("shared-child")).toEqual({ running: true, pendingKind: "question" });
    activity.clear("shared-child", hostB);
    expect(activity.get("shared-child")).toBeUndefined();
  });
});

describe("delegated child activity across Host connections", () => {
  it("reports an unopened delegated child running, needsYou, and idle from a sibling Host list", async () => {
    const activity = new DelegatedThreadActivity();
    const directory = mkdtempSync(path.join(tmpdir(), "delegated-thread-activity-"));
    const mappingStore = new MappingStore({ directory });
    await mappingStore.initialize();
    let api: DelegationControlApi | undefined;
    const owner = createFixture({
      delegatedThreadActivity: activity,
      mappingStore,
      mappingStoreDirectory: directory,
      closeMappingStoreOnExit: false,
      onDelegationApi: (value) => {
        api = value;
        return undefined;
      },
    });
    const viewer = createFixture({
      delegatedThreadActivity: activity,
      mappingStore,
      mappingStoreDirectory: directory,
      closeMappingStoreOnExit: false,
    });
    try {
      await owner.ready;
      await viewer.ready;
      if (!api) throw new Error("Missing Delegation API");
      const official = new JsonLineCollector(viewer.official.stdin);
      viewer.official.stdin.on("data", () => {
        for (const request of official.messages.splice(0)) {
          if (request.id === undefined) continue;
          const result =
            request.method === "thread/list"
              ? {
                  data: [
                    {
                      id: "official-delegated",
                      cwd: "/synthetic",
                      createdAt: 1,
                      updatedAt: 1,
                      status: { type: "notLoaded" },
                    },
                  ],
                  nextCursor: null,
                  backwardsCursor: null,
                }
              : request.method === "initialize"
                ? { userAgent: "fixture" }
                : { data: [], nextCursor: null, backwardsCursor: null };
          writeRequest(viewer.official.stdout, { id: request.id, result });
        }
      });
      activity.update("official-delegated", { running: true, pendingKind: "question" });

      const parentThreadId = await startPiThread(owner);
      const changed: ClientChannelEvent[] = [];
      const stopChanges = viewer.host.clientEvents.subscribe((event) => {
        if (event.type === "changed") changed.push(event);
      });
      const started = await api.start({
        harnessId: "pi",
        task: "long running task",
        cwd: "/synthetic",
        parentThreadId,
      });
      try {
        await vi.waitFor(() =>
          expect(
            changed.some(
              (event) =>
                event.threadId === started.threadId &&
                event.method === DELEGATED_THREAD_ACTIVITY_METHOD,
            ),
          ).toBe(true),
        );
      } finally {
        stopChanges();
      }
      const childSession = owner.adapter.sessions.at(-1);
      if (!childSession) throw new Error("Missing delegated Pi Session");

      const catalog = async (): Promise<JsonObject[]> => {
        const reply = (await viewer.host.handleClientRequest(
          "codexhost/thread/catalog/read",
          {},
        )) as { readonly result?: { readonly threads?: JsonObject[] }; readonly error?: unknown };
        expect(reply.error).toBeUndefined();
        return reply.result?.threads ?? [];
      };
      const childRow = async (): Promise<JsonObject | undefined> =>
        (await catalog()).find((row) => row.id === started.threadId);

      await vi.waitFor(async () => {
        expect((await childRow())?.status).toEqual({ type: "active", activeFlags: [] });
      });
      await vi.waitFor(async () => {
        expect((await catalog()).find((row) => row.id === "official-delegated")?.status).toEqual({
          type: "active",
          activeFlags: ["waitingOnUserInput"],
        });
      });

      // A pending approval on the unopened child surfaces through the shared Host activity.
      childSession.requestApproval("Allow the delegated action?");
      const approval = await owner.collector.waitFor((message) =>
        method(message, "mcpServer/elicitation/request"),
      );
      await vi.waitFor(async () => {
        expect((await childRow())?.status).toEqual({
          type: "active",
          activeFlags: ["waitingOnApproval"],
        });
      });

      // Answering the background approval clears needsYou without leaving the Turn idle.
      if (typeof approval.id !== "number")
        throw new Error("Approval request has no numeric Host ID");
      writeRequest(owner.desktopInput, { id: approval.id, result: { action: "decline" } });
      await vi.waitFor(async () => {
        expect((await childRow())?.status).toEqual({ type: "active", activeFlags: [] });
      });

      // A background question uses the other active flag and clears when answered.
      childSession.askQuestion({
        id: "decision",
        type: "choice",
        prompt: "Continue?",
        options: [{ value: "yes", label: "Yes" }],
        multiple: false,
        allowOther: false,
        optional: false,
      });
      const question = await owner.collector.waitFor((message) =>
        method(message, "item/tool/requestUserInput"),
      );
      await vi.waitFor(async () => {
        expect((await childRow())?.status).toEqual({
          type: "active",
          activeFlags: ["waitingOnUserInput"],
        });
      });
      if (typeof question.id !== "number")
        throw new Error("Question request has no numeric Host ID");
      writeRequest(owner.desktopInput, {
        id: question.id,
        result: { answers: { decision: { answers: ["Yes"] } } },
      });
      await vi.waitFor(async () => {
        expect((await childRow())?.status).toEqual({ type: "active", activeFlags: [] });
      });

      // Completion clears the sibling Host's running projection.
      childSession.succeedTurn();
      await owner.collector.waitFor((message) => method(message, "turn/completed"));
      await vi.waitFor(async () => {
        expect((await childRow())?.status).toEqual({ type: "notLoaded" });
      });

      // Closing the owning Host while another delegated child is running immediately clears its
      // shared activity without any late async sync leaving a zombie running entry behind.
      const closingChild = await api.start({
        harnessId: "pi",
        task: "still running when owner closes",
        cwd: "/synthetic",
        parentThreadId,
      });
      await vi.waitFor(() => {
        expect(activity.get(closingChild.threadId)).toEqual({ running: true });
      });
      owner.host.close();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(activity.get(closingChild.threadId)).toBeUndefined();
    } finally {
      viewer.host.close();
      owner.host.close();
      await Promise.allSettled([viewer.running, owner.running]);
      await mappingStore.close();
      rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it("clears externalOnly official delegated activity on local Skip and backend stop", async () => {
    const activity = new DelegatedThreadActivity();
    const directory = mkdtempSync(path.join(tmpdir(), "delegated-thread-external-only-"));
    const mappingStore = new MappingStore({ directory });
    await mappingStore.initialize();
    const childThreadId = "official-delegated-child";
    await mappingStore.createDelegation({
      delegationId: hostThreadIdSchema.parse("del-official-1"),
      parentHostThreadId: hostThreadIdSchema.parse("parent-thread-1"),
      childHostThreadId: hostThreadIdSchema.parse(childThreadId),
      sourceHarnessId: harnessIdSchema.parse("codex"),
      targetHarnessId: harnessIdSchema.parse("codex"),
      taskDigest: "a".repeat(64),
    });
    const host = createFixture({
      externalOnly: true,
      delegatedThreadActivity: activity,
      mappingStore,
      mappingStoreDirectory: directory,
      closeMappingStoreOnExit: false,
    });
    try {
      const official = new JsonLineCollector(host.official.stdin);
      host.official.stdin.on("data", () => {
        for (const request of official.messages.splice(0)) {
          if (request.id === undefined) continue;
          const result =
            request.method === "initialize"
              ? { userAgent: "fixture" }
              : request.method === "thread/turns/list" || request.method === "thread/queue/list"
                ? { data: [], nextCursor: null }
                : {
                    thread: {
                      id: childThreadId,
                      cwd: "/synthetic",
                      modelProvider: "openai",
                      name: childThreadId,
                      createdAt: 1,
                      updatedAt: 2,
                      status: { type: "idle", activeFlags: [] },
                      turns: [],
                    },
                  };
          writeRequest(host.official.stdout, { id: request.id, result });
        }
      });

      await vi.waitFor(() => host.mappingStore.listThreads());
      // Wake the lazy official runtime connection on externalOnly Host.
      await host.host.handleClientRequest("thread/read", { threadId: childThreadId });

      // 1. Official async question arrives on externalOnly Host -> shared activity shows question.
      writeRequest(host.official.stdout, {
        method: "item/completed",
        params: {
          threadId: childThreadId,
          turnId: "turn-1",
          item: {
            id: "call-question",
            type: "agentMessage",
            delivery: "async",
            text: "Choose a direction\n- Keep\n- Replace",
            questions: [{ title: "Choose a direction", options: ["Keep", "Replace"] }],
          },
        },
      });
      await vi.waitFor(() => {
        expect(activity.get(childThreadId)).toEqual({ running: true, pendingKind: "question" });
      });

      // Skipping the native async question locally emits codexhost/thread/questions/updated
      // without observeNativeMessage; shared activity must clear pendingKind immediately.
      const snapshot = await host.host.clientSnapshot(childThreadId);
      const pending = snapshot.interactions[0];
      expect(pending?.requestId).toBeTruthy();
      const questionId = JSON.stringify(["request_user_input_async", "call-question", 0]);

      const skipReply = await host.host.respondClient({
        epoch: host.host.clientEvents.epoch,
        threadId: childThreadId,
        requestId: pending!.requestId,
        result: { answers: { [questionId]: { answers: [] } } },
      });
      expect(skipReply.resolved).toBe(true);
      await vi.waitFor(() => {
        expect(activity.get(childThreadId)).toBeUndefined();
      });

      // 2. Turn completion still clears externalOnly shared activity if delegation persistence throws.
      writeRequest(host.official.stdout, {
        method: "turn/started",
        params: { threadId: childThreadId, turn: { id: "turn-persist-fail" } },
      });
      await vi.waitFor(() => {
        expect(activity.get(childThreadId)).toEqual({ running: true });
      });
      const persistSpy = vi
        .spyOn(mappingStore, "setDelegationStatus")
        .mockRejectedValueOnce(new Error("transient sqlite error"));
      try {
        writeRequest(host.official.stdout, {
          method: "turn/completed",
          params: {
            threadId: childThreadId,
            turn: { id: "turn-persist-fail", status: "completed" },
          },
        });
        await vi.waitFor(() => {
          expect(activity.get(childThreadId)).toBeUndefined();
        });
      } finally {
        persistSpy.mockRestore();
      }

      // 3. Official blocking interaction arrives and then backend stops -> activity is cleared.
      writeRequest(host.official.stdout, {
        id: "srv-req-1",
        method: "item/tool/requestUserInput",
        params: {
          threadId: childThreadId,
          turnId: "turn-2",
          questions: [{ id: "q2", header: "Confirm", question: "Continue?" }],
        },
      });
      await vi.waitFor(() => {
        expect(activity.get(childThreadId)).toEqual({ running: true, pendingKind: "question" });
      });

      host.official.emit("exit", 0, null);
      await vi.waitFor(() => {
        expect(activity.get(childThreadId)).toBeUndefined();
      });
    } finally {
      host.host.close();
      await Promise.allSettled([host.running]);
      await mappingStore.close();
      rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it("handles non-externalOnly official priority, backend stop, and disconnect cleanup", async () => {
    const activity = new DelegatedThreadActivity();
    const directory = mkdtempSync(path.join(tmpdir(), "delegated-thread-desktop-"));
    const mappingStore = new MappingStore({ directory });
    await mappingStore.initialize();
    const childThreadId = "official-desktop-child";
    await mappingStore.createDelegation({
      delegationId: hostThreadIdSchema.parse("del-official-desktop-1"),
      parentHostThreadId: hostThreadIdSchema.parse("parent-thread-desktop-1"),
      childHostThreadId: hostThreadIdSchema.parse(childThreadId),
      sourceHarnessId: harnessIdSchema.parse("codex"),
      targetHarnessId: harnessIdSchema.parse("codex"),
      taskDigest: "b".repeat(64),
    });
    const host = createFixture({
      delegatedThreadActivity: activity,
      mappingStore,
      mappingStoreDirectory: directory,
      closeMappingStoreOnExit: false,
    });
    const disconnecting = createFixture({
      delegatedThreadActivity: activity,
      mappingStore,
      mappingStoreDirectory: directory,
      closeMappingStoreOnExit: false,
    });
    try {
      await host.ready;
      await disconnecting.ready;

      // Approval takes priority over an earlier question on the same non-externalOnly Host.
      writeRequest(host.official.stdout, {
        id: "srv-q-1",
        method: "item/tool/requestUserInput",
        params: {
          threadId: childThreadId,
          turnId: "turn-1",
          questions: [{ id: "q1", header: "Question", question: "Pick one?" }],
        },
      });
      await vi.waitFor(() => {
        expect(activity.get(childThreadId)).toEqual({ running: true, pendingKind: "question" });
      });
      writeRequest(host.official.stdout, {
        id: "srv-a-1",
        method: "item/commandExecution/requestApproval",
        params: { threadId: childThreadId, turnId: "turn-1", itemId: "cmd-1" },
      });
      await vi.waitFor(() => {
        expect(activity.get(childThreadId)).toEqual({ running: true, pendingKind: "approval" });
      });
      writeRequest(host.official.stdout, {
        method: "serverRequest/resolved",
        params: { threadId: childThreadId, requestId: "srv-a-1" },
      });
      writeRequest(host.official.stdout, {
        method: "serverRequest/resolved",
        params: { threadId: childThreadId, requestId: "srv-q-1" },
      });
      await vi.waitFor(() => {
        expect(activity.get(childThreadId)).toBeUndefined();
      });

      // Official async question without an active turn clears when the official backend stops.
      writeRequest(host.official.stdout, {
        method: "item/completed",
        params: {
          threadId: childThreadId,
          turnId: "turn-2",
          item: {
            id: "call-async-q",
            type: "agentMessage",
            delivery: "async",
            text: "Choose\n- A\n- B",
            questions: [{ title: "Choose", options: ["A", "B"] }],
          },
        },
      });
      await vi.waitFor(() => {
        expect(activity.get(childThreadId)).toEqual({ running: true, pendingKind: "question" });
      });
      host.official.emit("exit", 0, null);
      await vi.waitFor(() => {
        expect(activity.get(childThreadId)).toBeUndefined();
      });

      // Clean Desktop disconnect() clears this Host's owned delegated activity when run() exits.
      writeRequest(disconnecting.official.stdout, {
        method: "item/completed",
        params: {
          threadId: childThreadId,
          turnId: "turn-3",
          item: {
            id: "call-disconnect-q",
            type: "agentMessage",
            delivery: "async",
            text: "Confirm\n- Yes\n- No",
            questions: [{ title: "Confirm", options: ["Yes", "No"] }],
          },
        },
      });
      await vi.waitFor(() => {
        expect(activity.get(childThreadId)).toEqual({ running: true, pendingKind: "question" });
      });
      disconnecting.host.disconnect();
      await disconnecting.running;
      expect(activity.get(childThreadId)).toBeUndefined();
    } finally {
      host.host.close();
      disconnecting.host.close();
      await Promise.allSettled([host.running, disconnecting.running]);
      await mappingStore.close();
      rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
