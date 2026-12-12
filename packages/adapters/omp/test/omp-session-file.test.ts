import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { mapOmpSnapshot } from "../src/omp-history.js";
import {
  verifyOmpSessionCwd,
  readOmpSessionHistory,
  readOmpSessionHeader,
} from "../src/omp-session-file.js";
import { ompUsageHistory } from "../src/omp-usage.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true })),
  );
});

describe("OMP session files", () => {
  it("finds the session header after OMP's title record", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-omp-session-"));
    temporaryDirectories.push(directory);
    const sessionFile = path.join(directory, "session.jsonl");
    await writeFile(
      sessionFile,
      `${JSON.stringify({ type: "title", title: "" })}\n${JSON.stringify({
        type: "session",
        id: "omp-session",
        cwd: directory,
      })}\n`,
    );

    await expect(
      verifyOmpSessionCwd({
        sessionFile,
        sessionId: "omp-session",
        expectedCwd: directory,
      }),
    ).resolves.toBeUndefined();
  });

  it("reads the header when the 64 KiB boundary splits a UTF-8 history character", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-omp-session-"));
    temporaryDirectories.push(directory);
    const sessionFile = path.join(directory, "session.jsonl");
    const header = { type: "session", id: "omp-session", cwd: directory };
    const prefix = `${JSON.stringify({ type: "title", title: "" })}\n${JSON.stringify(header)}\n{"text":"`;
    await writeFile(
      sessionFile,
      prefix + "a".repeat(64 * 1024 - Buffer.byteLength(prefix) - 1) + '中"}\n',
    );
    await expect(readOmpSessionHeader(sessionFile)).resolves.toEqual(header);
  });

  it.each([
    { name: "LF", newline: "\n", finalNewline: true, padding: 0 },
    { name: "CRLF", newline: "\r\n", finalNewline: true, padding: 0 },
    { name: "no final newline", newline: "\n", finalNewline: false, padding: 0 },
    { name: "multiple UTF-8 stream chunks", newline: "\n", finalNewline: true, padding: 40_000 },
  ])("preserves Unicode line separators with $name", async ({ newline, finalNewline, padding }) => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-omp-session-"));
    temporaryDirectories.push(directory);
    const sessionFile = path.join(directory, "session.jsonl");
    const output = `before\u2028middle\u2029after${"中😀".repeat(padding)}`;
    const entries = [
      { type: "title", title: "synthetic history" },
      { type: "session", id: "omp-session", cwd: directory },
      {
        type: "message",
        id: "user-1",
        parentId: null,
        message: { role: "user", content: [{ type: "text", text: "read output" }] },
      },
      {
        type: "message",
        id: "tool-1",
        parentId: "user-1",
        message: { role: "toolResult", content: [{ type: "text", text: output }] },
      },
      {
        type: "message",
        id: "assistant-1",
        parentId: "tool-1",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "done" }],
          stopReason: "stop",
        },
      },
    ];
    await writeFile(
      sessionFile,
      newline +
        entries.map((entry) => JSON.stringify(entry)).join(newline) +
        (finalNewline ? newline : ""),
    );

    const history = await readOmpSessionHistory(sessionFile);
    expect(history.incomplete).toBeUndefined();
    expect(history.entries).toHaveLength(3);
    expect(history.leafId).toBe("assistant-1");
    expect(history.entries[1]).toMatchObject({
      id: "tool-1",
      message: { content: [{ type: "text", text: output }] },
    });
    const snapshot = mapOmpSnapshot(history, { sessionId: "omp-session", model: null });
    expect(snapshot.turns).toHaveLength(1);
    expect(snapshot.turns[0]).toMatchObject({
      nativeTurnRef: { nativeTurnKey: "user-1" },
      input: [{ type: "text", text: "read output" }],
      outcome: { status: "succeeded" },
    });
  });

  it("keeps the prior turn visible when background model usage arrives before the next turn", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-omp-session-"));
    temporaryDirectories.push(directory);
    const sessionFile = path.join(directory, "session.jsonl");
    const entry = (id: string, parentId: string | null, role: "user" | "assistant") => ({
      type: "message",
      id,
      parentId,
      message: { role, content: [{ type: "text", text: id }] },
    });
    const usage = {
      type: "model_usage",
      id: "background-usage",
      parentId: "activation",
      activeLeafId: "first-answer",
      purpose: "compaction:remote",
    };
    await writeFile(
      sessionFile,
      [
        { type: "custom", id: "activation", parentId: null, customType: "session_activation" },
        entry("first-user", "activation", "user"),
        entry("first-answer", "first-user", "assistant"),
        usage,
      ]
        .map((record) => `${JSON.stringify(record)}\n`)
        .join(""),
    );

    const state = { sessionId: "omp-session", model: null };
    const before = await readOmpSessionHistory(sessionFile);
    expect(before.entries).toContainEqual(usage);
    const prior = mapOmpSnapshot(before, state);
    expect(prior.turns.map((turn) => turn.nativeTurnRef.nativeTurnKey)).toEqual(["first-user"]);

    await appendFile(
      sessionFile,
      `${JSON.stringify(entry("next-user", "first-answer", "user"))}\n`,
    );
    const after = mapOmpSnapshot(await readOmpSessionHistory(sessionFile), state);
    expect(after.turns.map((turn) => turn.nativeTurnRef.nativeTurnKey)).toEqual([
      "first-user",
      "next-user",
    ]);
  });

  it("reads an empty history without inventing an active entry", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-omp-session-"));
    temporaryDirectories.push(directory);
    const sessionFile = path.join(directory, "session.jsonl");
    await writeFile(sessionFile, "");
    await expect(readOmpSessionHistory(sessionFile)).resolves.toEqual({
      entries: [],
      leafId: null,
    });
  });

  it("propagates missing-file errors", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-omp-session-"));
    temporaryDirectories.push(directory);
    await expect(
      readOmpSessionHistory(path.join(directory, "missing.jsonl")),
    ).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("marks a byte-limited partial final record incomplete", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-omp-session-"));
    temporaryDirectories.push(directory);
    const sessionFile = path.join(directory, "session.jsonl");
    const first = {
      type: "message",
      id: "first",
      parentId: null,
      message: { role: "user", content: [{ type: "text", text: "first" }] },
    };
    const firstLine = `${JSON.stringify(first)}\n`;
    await writeFile(
      sessionFile,
      firstLine + JSON.stringify({ ...first, id: "second", parentId: "first" }),
    );
    await expect(
      readOmpSessionHistory(sessionFile, Buffer.byteLength(firstLine) + 10),
    ).resolves.toEqual({
      entries: [first],
      leafId: "first",
      incomplete: true,
    });
  });

  it.each([
    '{"type":"message","id":"lost",',
    JSON.stringify({ type: "message", message: { role: "assistant" } }),
  ])(
    "marks skipped history records incomplete without losing readable messages: %s",
    async (bad) => {
      const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-omp-session-"));
      temporaryDirectories.push(directory);
      const sessionFile = path.join(directory, "session.jsonl");
      const entry = (id: string, timestamp: number) =>
        JSON.stringify({
          type: "message",
          id,
          parentId: null,
          message: {
            role: "assistant",
            timestamp,
            model: "model",
            usage: { input: 10, output: 2, cacheRead: 5, cacheWrite: 0 },
          },
        });
      await writeFile(sessionFile, `${entry("first", 1)}\n${bad}\n${entry("last", 2)}\n`);
      const history = await readOmpSessionHistory(sessionFile);
      expect(history.entries).toHaveLength(2);
      expect(history.leafId).toBe("last");
      expect(ompUsageHistory(history)).toMatchObject({
        complete: false,
        requests: [
          expect.objectContaining({ requestId: "t1" }),
          expect.objectContaining({ requestId: "t2" }),
        ],
      });
    },
  );

  it("bounds the history read at the requested byte limit", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-omp-session-"));
    temporaryDirectories.push(directory);
    const sessionFile = path.join(directory, "session.jsonl");
    const first = `${JSON.stringify({
      type: "message",
      id: "entry-1",
      parentId: null,
      message: { role: "user", content: [{ type: "text", text: "first" }] },
    })}\n`;
    const second = `${JSON.stringify({
      type: "message",
      id: "entry-2",
      parentId: "entry-1",
      message: { role: "assistant", content: [{ type: "text", text: "second" }] },
    })}\n`;
    await writeFile(sessionFile, `${first}${second}`);

    const bounded = await readOmpSessionHistory(sessionFile, Buffer.byteLength(first));
    expect(bounded.entries).toHaveLength(1);
    expect(bounded.leafId).toBe("entry-1");

    const unbounded = await readOmpSessionHistory(sessionFile);
    expect(unbounded.entries).toHaveLength(2);
    expect(unbounded.leafId).toBe("entry-2");
  });

  it("extracts historical turn startedAtMs and completedAtMs from entries", () => {
    const snapshot = mapOmpSnapshot(
      {
        entries: [
          {
            type: "message",
            id: "entry-1",
            parentId: null,
            timestamp: "2026-11-20T10:00:00.000Z",
            message: { role: "user", content: [{ type: "text", text: "first" }] },
          },
          {
            type: "message",
            id: "entry-2",
            parentId: "entry-1",
            message: {
              role: "assistant",
              timestamp: Date.parse("2026-11-20T10:00:08.000Z"),
              content: [{ type: "text", text: "second" }],
            },
          },
        ],
        leafId: "entry-2",
      },
      { sessionId: "omp-session", model: null },
    );
    expect(snapshot.turns[0]).toMatchObject({
      startedAtMs: Date.parse("2026-11-20T10:00:00.000Z"),
      completedAtMs: Date.parse("2026-11-20T10:00:08.000Z"),
    });
  });

  it("keeps the result text of a completed historical task delegation", () => {
    const snapshot = mapOmpSnapshot(
      {
        entries: [
          {
            type: "message",
            id: "u",
            parentId: null,
            message: { role: "user", content: "Inspect the repository" },
          },
          {
            type: "message",
            id: "a",
            parentId: "u",
            message: {
              role: "assistant",
              content: [{ type: "toolCall", id: "call-task", name: "task", arguments: {} }],
            },
          },
          {
            type: "message",
            id: "r",
            parentId: "a",
            message: {
              role: "toolResult",
              toolCallId: "call-task",
              toolName: "task",
              isError: false,
              content: [{ type: "text", text: "Repository inspection result" }],
              details: { results: [{ id: "scout", agent: "scout", exitCode: 0 }] },
            },
          },
          {
            type: "message",
            id: "final",
            parentId: "r",
            message: {
              role: "assistant",
              stopReason: "stop",
              content: [{ type: "text", text: "Done." }],
            },
          },
        ],
        leafId: "final",
      },
      { sessionId: "omp-session", model: null },
    );
    expect(
      snapshot.turns[0]?.items?.find(({ item }) => item.type === "subagentDelegation")?.item,
    ).toMatchObject({
      subagents: [{ nativeSubagentId: "scout", resultSummary: "Repository inspection result" }],
    });
  });

  it("projects persisted async task delegations with final wait state as subagentDelegation items", () => {
    const snapshot = mapOmpSnapshot(
      {
        entries: [
          {
            type: "message",
            id: "u1",
            parentId: null,
            message: { role: "user", content: [{ type: "text", text: "analyze repo" }] },
          },
          {
            type: "message",
            id: "a1",
            parentId: "u1",
            message: {
              role: "assistant",
              content: [
                {
                  type: "toolCall",
                  id: "call-task-1",
                  name: "task",
                  arguments: {
                    tasks: [
                      {
                        agent: "scout",
                        name: "ProjectAnalysis",
                        task: "Analyze the repository architecture",
                      },
                    ],
                  },
                },
              ],
            },
          },
          {
            type: "message",
            id: "tr-task-1",
            parentId: "a1",
            message: {
              role: "toolResult",
              toolCallId: "call-task-1",
              toolName: "task",
              isError: false,
              content: [{ type: "text", text: "Spawned agent ProjectAnalysis" }],
              details: {
                async: { state: "running", jobId: "ProjectAnalysis", type: "task" },
                results: [],
                progress: [
                  {
                    index: 0,
                    id: "ProjectAnalysis",
                    agent: "scout",
                    status: "pending",
                    assignment: "Analyze the repository architecture",
                  },
                ],
              },
            },
          },
          {
            type: "message",
            id: "a2",
            parentId: "tr-task-1",
            message: {
              role: "assistant",
              content: [{ type: "toolCall", id: "call-wait-1", name: "wait", arguments: {} }],
            },
          },
          {
            type: "message",
            id: "tr-wait-1",
            parentId: "a2",
            message: {
              role: "toolResult",
              toolCallId: "call-wait-1",
              toolName: "wait",
              isError: false,
              content: [{ type: "text", text: "## Completed (1)" }],
              details: {
                op: "wait",
                jobs: [
                  {
                    id: "ProjectAnalysis",
                    type: "task",
                    status: "completed",
                    resolvedModelIdentity: "openai-codex/gpt-6-luna",
                    resolvedThinkingLevel: "medium",
                  },
                ],
              },
            },
          },
          {
            type: "message",
            id: "a3",
            parentId: "tr-wait-1",
            message: {
              role: "assistant",
              stopReason: "stop",
              content: [{ type: "text", text: "Done." }],
            },
          },
        ],
        leafId: "a3",
      },
      { sessionId: "omp-session", model: null },
    );

    const items = snapshot.turns[0]?.items ?? [];
    expect(items).toContainEqual({
      item: {
        type: "subagentDelegation",
        itemId: "omp-item-v1-a1-subagent-0-0",
        operation: "spawn",
        prompt: "Analyze the repository architecture",
        subagents: [
          {
            subagentId: "ProjectAnalysis",
            nativeSubagentId: "ProjectAnalysis",
            description: "scout delegation",
            role: "scout",
            model: "openai-codex/gpt-6-luna",
            reasoningEffort: "medium",
            background: true,
            status: "completed",
          },
        ],
      },
      outcome: { status: "succeeded" },
    });
    expect(
      items.some(
        ({ item }) => item.type === "commandExecution" && item.command.startsWith("task "),
      ),
    ).toBe(false);
  });
});
