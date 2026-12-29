import { randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, open, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { InitializeResponse } from "@agentclientprotocol/sdk";
import type { HostEvent, HostItemSnapshot, HarnessOutput } from "@codexhost/harness-adapter";
import { hostItemIdSchema, nativeSessionRefSchema } from "@codexhost/shared-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AntigravityAcpConfigOption,
  AntigravityAcpTransportLike,
  AntigravityAcpTransportOptions,
  AntigravityOpenAcpSessionInput,
  AntigravityPromptResult,
} from "../src/acp-types.js";
import { AntigravityAdapter } from "../src/antigravity-adapter.js";
import { nativeBrainDirPath, nativeConversationSummariesDbPath } from "../src/fork.js";
import { AntigravitySubagents, readNativeSubagentStatus } from "../src/subagents.js";
import { parseSubagentTranscript, readSubagentTranscript } from "../src/subagent-transcript.js";
const homes: string[] = [];
const observers: AntigravitySubagents[] = [];
const adapters: AntigravityAdapter[] = [];
afterEach(async () => {
  await Promise.all(adapters.splice(0).map((adapter) => adapter.close()));
  await Promise.all(observers.splice(0).map((observer) => observer.close()));
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
  vi.useRealTimers();
  vi.restoreAllMocks();
});
const transcript = (text: string) =>
  [
    {
      step_index: 0,
      source: "USER",
      type: "USER_INPUT",
      status: "DONE",
      content: "<USER_REQUEST>\ntask\n</USER_REQUEST>",
    },
    {
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      thinking: "public summary",
      content: text,
    },
  ]
    .map((step) => JSON.stringify(step))
    .join("\n") + "\n";
async function fixture(observationTimeoutMs = 30_000) {
  const home = await mkdtemp(path.join(os.tmpdir(), "agy-subagents-"));
  homes.push(home);
  const parentId = randomUUID();
  const childId = randomUUID();
  await mkdir(path.dirname(nativeConversationSummariesDbPath(home)), { recursive: true });
  const db = new DatabaseSync(nativeConversationSummariesDbPath(home));
  db.exec(
    "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT, status TEXT)",
  );
  db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, 'CASCADE_RUN_STATUS_RUNNING')").run(
    childId,
    parentId,
  );
  db.close();
  const log = path.join(
    nativeBrainDirPath(childId, home),
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
  await mkdir(path.dirname(log), { recursive: true });
  await writeFile(log, transcript("progress"));
  const events: HostEvent[] = [];
  const observer = new AntigravitySubagents({
    parentId: () => parentId,
    home,
    cwd: home,
    outputLimit: 1000,
    pollIntervalMs: 100,
    observationTimeoutMs,
    emit: (event) => events.push(event),
  });
  observers.push(observer);
  const item: HostItemSnapshot = {
    item: {
      type: "subagentDelegation",
      itemId: hostItemIdSchema.parse("spawn"),
      operation: "spawn",
      subagents: [
        {
          subagentId: childId,
          nativeSubagentId: childId,
          description: "research",
          model: "gemini",
          background: true,
          status: "running",
        },
      ],
    },
    outcome: { status: "succeeded" },
  };
  return { home, parentId, childId, log, events, observer, item };
}
describe("native ACP Subagent observation", () => {
  it("observes background status/transcript changes without adding Items to a completed parent Turn", async () => {
    const f = await fixture();
    f.observer.track(f.childId, f.item);
    await f.observer.refresh();
    expect(f.observer.running).toBe(true);
    expect(f.events).toContainEqual({
      type: "subagent.transcript.changed",
      nativeSubagentId: f.childId,
    });
    expect(f.observer.state(f.childId)).toMatchObject({
      model: "gemini",
      resultSummary: "progress",
      status: "running",
    });
    const db = new DatabaseSync(nativeConversationSummariesDbPath(f.home));
    db.prepare(
      "UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_IDLE' WHERE conversation_id = ?",
    ).run(f.childId);
    db.close();
    await writeFile(
      f.log,
      transcript(
        "finished\nCHARACTER_LIMIT_HINT\nuser\n<USER_REQUEST>\nprior task\n</USER_REQUEST>",
      ),
    );
    await f.observer.refresh();
    expect(f.observer.running).toBe(false);
    expect(f.events).toContainEqual({
      type: "subagent.state.changed",
      nativeSubagentId: f.childId,
      status: "completed",
      resultSummary: "finished",
    });
    expect(
      f.events.every((event) => !event.type.startsWith("item.") && !event.type.startsWith("turn.")),
    ).toBe(true);
    const count = f.events.length;
    await f.observer.refresh();
    expect(f.events).toHaveLength(count);
  });
  it("publishes running when native status is RUNNING after a completed delegation tool call", async () => {
    const f = await fixture();
    await rm(f.log);
    const completedSnapshot: HostItemSnapshot = {
      item: {
        type: "subagentDelegation",
        itemId: hostItemIdSchema.parse("send"),
        operation: "send",
        subagents: [
          {
            subagentId: f.childId,
            nativeSubagentId: f.childId,
            description: "research",
            background: true,
            status: "completed",
          },
        ],
      },
      outcome: { status: "succeeded" },
    };
    f.observer.track(f.childId, completedSnapshot);
    await f.observer.refresh();
    expect(f.events).toContainEqual({
      type: "subagent.state.changed",
      nativeSubagentId: f.childId,
      status: "running",
    });
    const afterRunning = f.events.length;
    await f.observer.refresh();
    expect(f.events).toHaveLength(afterRunning);

    const db = new DatabaseSync(nativeConversationSummariesDbPath(f.home));
    try {
      db.prepare(
        "UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_IDLE' WHERE conversation_id = ?",
      ).run(f.childId);
    } finally {
      db.close();
    }
    await writeFile(f.log, transcript("done"));
    await f.observer.refresh();
    expect(f.events).toContainEqual({
      type: "subagent.state.changed",
      nativeSubagentId: f.childId,
      status: "completed",
      resultSummary: "done",
    });
  });
  it.each(["completed", "failed"])(
    "observes appends and replacement, then settles %s without rereading an unchanged log",
    async (status) => {
      vi.useFakeTimers();
      const f = await fixture();
      const changes = () =>
        f.events.filter((event) => event.type === "subagent.transcript.changed");
      f.observer.track(f.childId, f.item);
      await f.observer.refresh();
      const step = {
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: status === "failed" ? "ERROR" : "DONE",
        content: "draft",
      };
      await appendFile(f.log, `${JSON.stringify(step)}\n`);
      await f.observer.refresh();
      expect(changes()).toHaveLength(2);
      expect(f.observer.state(f.childId)?.resultSummary).toBe("draft");
      await writeFile(
        `${f.log}.new`,
        transcript("progress") + JSON.stringify({ ...step, content: "final" }) + "\n",
      );
      await rename(`${f.log}.new`, f.log);
      await f.observer.refresh();
      expect(changes()).toHaveLength(3);
      expect(f.observer.state(f.childId)).toMatchObject({
        status: "running",
        resultSummary: "final",
      });

      const handle = await open(f.log, "r");
      const prototype = Object.getPrototypeOf(handle) as typeof handle;
      await handle.close();
      const read = vi.spyOn(prototype, "read").mockRejectedValue(new Error("unexpected reread"));
      for (let i = 0; i < 3; i++) {
        vi.advanceTimersByTime(100);
        await f.observer.refresh();
      }
      expect(changes()).toHaveLength(3);
      const db = new DatabaseSync(nativeConversationSummariesDbPath(f.home));
      db.exec("UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_IDLE'");
      db.close();
      await f.observer.refresh();
      expect(read).not.toHaveBeenCalled();
      expect(f.events).toContainEqual({
        type: "subagent.state.changed",
        nativeSubagentId: f.childId,
        status,
        resultSummary: "final",
      });
      expect(changes()).toHaveLength(4);
      expect(f.observer.running).toBe(false);

      // A new observation must not settle from the previous run's fingerprint.
      f.observer.track(f.childId, f.item);
      await f.observer.refresh();
      expect(f.observer.running).toBe(true);
      read.mockRestore();
      await f.observer.refresh();
      expect(f.observer.state(f.childId)?.status).toBe(status);
    },
  );
  it("does not invent completion when native status is unavailable or belongs to another parent", async () => {
    const f = await fixture();
    f.observer.track(f.childId, f.item);
    await f.observer.refresh();
    expect(await readNativeSubagentStatus(f.home, randomUUID(), f.childId)).toBeNull();
    await rm(nativeConversationSummariesDbPath(f.home));
    await f.observer.refresh();
    expect(f.observer.running).toBe(true);
  });
  it("does not read or publish another parent's child transcript", async () => {
    const f = await fixture();
    const db = new DatabaseSync(nativeConversationSummariesDbPath(f.home));
    db.prepare("UPDATE conversation_summaries SET parent_conversation_id = ?").run(randomUUID());
    db.close();
    f.observer.track(f.childId, f.item);
    await f.observer.refresh();
    expect(f.observer.running).toBe(false);
    expect(f.observer.state(f.childId)).not.toHaveProperty("resultSummary");
    expect(f.events.some((event) => event.type === "subagent.transcript.changed")).toBe(false);
    expect(f.events).toContainEqual({
      type: "subagent.state.changed",
      nativeSubagentId: f.childId,
      status: "interrupted",
    });
  });
  it("stops the timer after terminal transcript synchronization and restarts it on a send", async () => {
    vi.useFakeTimers();
    const f = await fixture();
    f.observer.track(f.childId, f.item);
    await f.observer.refresh();
    expect(vi.getTimerCount()).toBe(1);
    const db = new DatabaseSync(nativeConversationSummariesDbPath(f.home));
    db.prepare("UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_IDLE'").run();
    db.close();
    await f.observer.refresh();
    expect(f.observer.running).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    f.observer.track(f.childId, f.item);
    expect(f.observer.running).toBe(true);
    expect(vi.getTimerCount()).toBe(1);
    await f.observer.refresh();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("recovers failed status when a retry completes between observations", async () => {
    const f = await fixture();
    const db = new DatabaseSync(nativeConversationSummariesDbPath(f.home));
    db.prepare("UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_IDLE'").run();
    db.close();
    await writeFile(
      f.log,
      transcript("before") +
        JSON.stringify({
          step_index: 2,
          source: "MODEL",
          type: "ERROR",
          status: "ERROR",
          content: "failed",
        }) +
        "\n",
    );
    f.observer.track(f.childId, f.item);
    await f.observer.refresh();
    expect(f.observer.state(f.childId)?.status).toBe("failed");
    const retry =
      [
        { step_index: 3, source: "USER", type: "USER_INPUT", status: "DONE", content: "retry" },
        {
          step_index: 4,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "success",
        },
      ]
        .map((step) => JSON.stringify(step))
        .join("\n") + "\n";
    await writeFile(f.log, transcript("before") + retry);
    f.observer.track(f.childId, f.item);
    await f.observer.refresh();
    expect(f.observer.state(f.childId)).toMatchObject({
      status: "completed",
      resultSummary: "success",
    });
  });
  it.each(["status", "transcript"])(
    "bounds unavailable %s without inventing successful completion",
    async (missing) => {
      vi.useFakeTimers();
      vi.setSystemTime(1000);
      const f = await fixture(100);
      f.observer.track(f.childId, f.item);
      await f.observer.refresh();
      if (missing === "status") await rm(nativeConversationSummariesDbPath(f.home));
      else {
        const db = new DatabaseSync(nativeConversationSummariesDbPath(f.home));
        db.prepare("UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_IDLE'").run();
        db.close();
        await rm(f.log);
      }
      await f.observer.refresh();
      expect(f.observer.running).toBe(true);
      vi.setSystemTime(1101);
      await f.observer.refresh();
      expect(f.observer.state(f.childId)).toMatchObject({
        status: "interrupted",
        resultSummary: "Native Subagent status could not be confirmed",
      });
      expect(f.observer.running).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    },
  );
  it.each(["missing", "oversized"])(
    "keeps confirmed native RUNNING active with a %s transcript beyond the observation timeout",
    async (kind) => {
      vi.useFakeTimers();
      vi.setSystemTime(1000);
      const f = await fixture(100);
      if (kind === "missing") await rm(f.log);
      else await writeFile(f.log, "x".repeat(8 * 1024 * 1024 + 1));
      f.observer.track(f.childId, f.item);
      await f.observer.refresh();
      expect(f.observer.running).toBe(true);
      vi.setSystemTime(1200);
      await f.observer.refresh();
      expect(f.observer.running).toBe(true);
      expect(f.observer.state(f.childId)?.status).toBe("running");
      expect(
        f.events.some(
          (event) => event.type === "subagent.state.changed" && event.status === "interrupted",
        ),
      ).toBe(false);
      expect(vi.getTimerCount()).toBe(1);
    },
  );
  it("stops polling and publishing on close, including an in-flight refresh", async () => {
    vi.useFakeTimers();
    const f = await fixture();
    f.observer.track(f.childId, f.item);
    await f.observer.refresh();
    expect(vi.getTimerCount()).toBe(1);
    const refresh = f.observer.refresh();
    f.observer.stop();
    expect(f.observer.running).toBe(false);
    expect(f.observer.state(f.childId)).toBeUndefined();
    await f.observer.close();
    await refresh;
    expect(vi.getTimerCount()).toBe(0);
    const count = f.events.length;
    await writeFile(f.log, transcript("late"));
    await f.observer.refresh();
    expect(f.events).toHaveLength(count);
  });
  it("reads stable native transcript identities and real child status", async () => {
    const f = await fixture();
    const input = {
      parentId: f.parentId,
      childId: f.childId,
      status: "completed" as const,
      cwd: f.home,
      outputLimit: 1000,
      home: f.home,
    };
    const first = await readSubagentTranscript(input);
    expect(first).toEqual(await readSubagentTranscript(input));
    expect(first).toMatchObject({
      ok: true,
      value: {
        turns: [
          {
            input: [{ type: "text", text: "task" }],
            outcome: { status: "succeeded" },
            items: [
              { item: { type: "reasoning", text: "public summary" } },
              { item: { type: "agentMessage", text: "progress" } },
            ],
          },
        ],
      },
    });
  });
  it("rejects traversal and logs redirected outside their native location", async () => {
    const f = await fixture();
    expect(
      await readSubagentTranscript({
        parentId: f.parentId,
        childId: "../escape",
        status: "running",
        cwd: f.home,
        outputLimit: 1000,
        home: f.home,
      }),
    ).toMatchObject({ ok: false, error: { code: "invalidRequest" } });
    await rm(f.log);
    const outside = path.join(f.home, "outside.jsonl");
    await writeFile(outside, transcript("secret"));
    await symlink(outside, f.log);
    expect(
      await readSubagentTranscript({
        parentId: f.parentId,
        childId: f.childId,
        status: "running",
        cwd: f.home,
        outputLimit: 1000,
        home: f.home,
      }),
    ).toMatchObject({ ok: false, error: { code: "protocolError" } });
  });
  it("ignores an incomplete final line but rejects duplicate native steps", () => {
    const parent = randomUUID();
    const child = randomUUID();
    expect(
      parseSubagentTranscript(
        transcript("text") + '{"step_index":2',
        parent,
        child,
        "running",
        "/cwd",
        100,
      ).turns[0]?.outcome.status,
    ).toBe("unknown");
    expect(() =>
      parseSubagentTranscript(
        transcript("text") + transcript("duplicate"),
        parent,
        child,
        "completed",
        "/cwd",
        100,
      ),
    ).toThrow("Duplicate");
  });
  it("extracts the latest unwrapped post_message text as resultSummary for swarm workers without agentMessage", async () => {
    const f = await fixture();
    const swarmLog = [
      {
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: "<SYSTEM_MESSAGE>[swarm] new board message #1</SYSTEM_MESSAGE>",
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { name: "post_message", args: { text: JSON.stringify("@coordinator [done] first") } },
          { name: "swarm_wait", args: { since: 1 } },
        ],
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        content: '{"status":"posted","seq":2}',
      },
      {
        step_index: 3,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        content: "Waiting for a message",
      },
      {
        step_index: 4,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { name: "post_message", args: { text: JSON.stringify("@coordinator [done] final") } },
        ],
      },
      {
        step_index: 5,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        content: '{"status":"posted","seq":4}',
      },
    ]
      .map((step) => JSON.stringify(step))
      .join("\n");
    await writeFile(f.log, `${swarmLog}\n`);
    const db = new DatabaseSync(nativeConversationSummariesDbPath(f.home));
    try {
      db.prepare("UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_IDLE'").run();
    } finally {
      db.close();
    }
    f.observer.track(f.childId, f.item);
    await f.observer.refresh();
    expect(f.events).toContainEqual({
      type: "subagent.state.changed",
      nativeSubagentId: f.childId,
      status: "completed",
      resultSummary: "@coordinator [done] final",
    });
  });

  it("exposes readStatus and automatically re-tracks RUNNING native subagents on resume", async () => {
    const f = await fixture();
    await f.observer.close();
    const config: AntigravityAcpConfigOption[] = [
      {
        id: "model",
        category: "model",
        name: "Model",
        currentValue: "gemini",
        options: [{ value: "gemini", name: "Gemini" }],
      },
    ];
    const transport: AntigravityAcpTransportLike = {
      sessionId: null,
      isClosed: false,
      skipPermissions: false,
      setSessionEventHandler() {},
      setSessionInteractionHandler() {},
      initialize: vi.fn(async (): Promise<InitializeResponse> => ({
        protocolVersion: 1,
        agentCapabilities: {},
      })),
      openSession: vi.fn(async (input: AntigravityOpenAcpSessionInput) => ({
        opened: {
          sessionId: input.sessionId ?? f.parentId,
          configOptions: config,
          modes: { currentModeId: "default", availableModes: [] },
        },
      })),
      setMode: vi.fn(async () => {}),
      setConfigOption: vi.fn(async () => config),
      prompt: vi.fn(async (): Promise<AntigravityPromptResult> => ({ stopReason: "end_turn" })),
      steer: vi.fn(async (): Promise<AntigravityPromptResult> => ({ stopReason: "end_turn" })),
      cancel: vi.fn(async () => {}),
      closeSession: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    };
    const adapter = new AntigravityAdapter({
      environment: { HOME: f.home, USERPROFILE: f.home },
      createTransport: (_options: AntigravityAcpTransportOptions) => transport,
    });
    adapters.push(adapter);

    const parentRef = nativeSessionRefSchema.parse({
      harnessId: "antigravity",
      nativeSessionId: f.parentId,
      formatVersion: 1,
    });
    expect(
      await adapter.subagents.readStatus?.({
        parent: parentRef,
        nativeSubagentId: f.childId,
        cwd: f.home,
      }),
    ).toBe("running");
    expect(
      await adapter.subagents.readStatus?.({
        parent: nativeSessionRefSchema.parse({
          harnessId: "antigravity",
          nativeSessionId: randomUUID(),
          formatVersion: 1,
        }),
        nativeSubagentId: f.childId,
        cwd: f.home,
      }),
    ).toBeNull();

    const opened = await adapter.open({ kind: "resume", cwd: f.home, nativeRef: parentRef });
    if (!opened.ok) throw new Error(opened.error.message);
    const session = opened.value;
    const outputs: HarnessOutput[] = [];
    void (async () => {
      for await (const output of session.outputs) outputs.push(output);
    })();
    try {
      await (session as { initialize(): Promise<void> }).initialize();
      await vi.waitFor(() => {
        expect(outputs).toContainEqual({
          kind: "event",
          event: {
            type: "subagent.state.changed",
            nativeSubagentId: f.childId,
            status: "running",
          },
        });
      });
      expect(session.hasBackgroundWork?.()).toBe(true);

      const db = new DatabaseSync(nativeConversationSummariesDbPath(f.home));
      try {
        db.prepare(
          "UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_IDLE' WHERE conversation_id = ?",
        ).run(f.childId);
      } finally {
        db.close();
      }
      await writeFile(f.log, transcript("finished after resume"));

      await vi.waitFor(
        () => {
          expect(outputs).toContainEqual({
            kind: "event",
            event: {
              type: "subagent.state.changed",
              nativeSubagentId: f.childId,
              status: "completed",
              resultSummary: "finished after resume",
            },
          });
        },
        { timeout: 5_000 },
      );
      expect(session.hasBackgroundWork?.()).toBe(false);
      expect(
        await adapter.subagents.readStatus?.({
          parent: parentRef,
          nativeSubagentId: f.childId,
          cwd: f.home,
        }),
      ).toBe("completed");
    } finally {
      await session.close();
    }
    await adapter.close();
    expect(
      await adapter.subagents.readStatus?.({
        parent: parentRef,
        nativeSubagentId: f.childId,
        cwd: f.home,
      }),
    ).toBeNull();
  });
});
