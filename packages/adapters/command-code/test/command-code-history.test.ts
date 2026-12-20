import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CommandCodeError,
  CommandCodeTranscriptReader,
  findNewCommandCodeTurnKey,
  parseCommandCodeTranscript,
  readCommandCodeSnapshot,
  readCommandCodeTurnKeys,
} from "../src/index.js";

const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.allSettled(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

function transcript(cwd = "C:\\work\\project"): string {
  const entries = [
    { type: "session", version: 3, id: SESSION_ID, timestamp: "2026-01-01T00:00:00.000Z", cwd },
    {
      type: "message",
      id: "entry-u1",
      timestamp: "2026-01-01T00:00:00.000Z",
      message: {
        role: "user",
        content: [{ type: "text", text: "Build it" }],
        meta: { source: "user", messageId: "user-1" },
      },
    },
    {
      type: "message",
      id: "entry-a1",
      timestamp: "2026-01-01T00:00:01.000Z",
      model: "fixture/model-a",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Think" },
          { type: "text", text: "Working" },
          {
            type: "tool_use",
            id: "write-1",
            name: "write_file",
            input: { file_path: "src/new.ts", content: "export const a = 1;\n" },
          },
          {
            type: "tool_use",
            id: "shell-1",
            name: "shell_command",
            input: { command: "npm test", cwd },
          },
        ],
        meta: { source: "model", messageId: "assistant-1" },
      },
    },
    {
      type: "message",
      id: "entry-t1",
      timestamp: "2026-01-01T00:00:02.000Z",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "write-1",
            content: [{ type: "text", text: "Wrote" }],
          },
          {
            type: "tool_result",
            tool_use_id: "shell-1",
            content: [{ type: "text", text: "ok\n" }],
          },
        ],
        meta: { source: "tool", messageId: "tool-1" },
      },
    },
    {
      type: "message",
      id: "entry-a2",
      timestamp: "2026-01-01T00:00:03.000Z",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Done" }],
        meta: { source: "model", messageId: "assistant-2" },
      },
    },
    {
      type: "compaction",
      id: "compaction-1",
      timestamp: "2026-01-01T00:00:04.000Z",
      summary: "summary",
    },
    {
      type: "message",
      id: "entry-hidden",
      timestamp: "2026-01-01T00:00:04.500Z",
      message: {
        role: "user",
        content: [{ type: "text", text: "hidden" }],
        meta: { source: "user", isMeta: true, messageId: "hidden" },
      },
    },
    {
      type: "message",
      id: "entry-u2",
      timestamp: "2026-01-01T00:00:05.000Z",
      message: {
        role: "user",
        content: [{ type: "text", text: "Now edit" }],
        meta: { source: "user", messageId: "user-2" },
      },
    },
    {
      type: "message",
      id: "entry-steer",
      timestamp: "2026-01-01T00:00:05.500Z",
      message: {
        role: "user",
        content: [{ type: "text", text: "Also check tests" }],
        meta: { source: "steering", messageId: "steering-1" },
      },
    },
    {
      type: "message",
      id: "entry-a3",
      timestamp: "2026-01-01T00:00:06.000Z",
      model: "fixture/model-b",
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "edit-1",
            name: "edit_file",
            input: { file_path: "src/new.ts", old_string: "a = 1", new_string: "a = 2" },
          },
          {
            type: "tool_use",
            id: "read-1",
            name: "read_file",
            input: { file_path: "src/new.ts" },
          },
        ],
        meta: { source: "model", messageId: "assistant-3" },
      },
    },
    {
      type: "message",
      id: "entry-t2",
      timestamp: "2026-01-01T00:00:07.000Z",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "edit-1",
            content: [{ type: "text", text: "Edited" }],
          },
          {
            type: "tool_result",
            tool_use_id: "read-1",
            content: [{ type: "text", text: "content" }],
          },
        ],
        meta: { source: "tool", messageId: "tool-2" },
      },
    },
    {
      type: "message",
      id: "entry-a4",
      timestamp: "2026-01-01T00:00:08.000Z",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Edited." }],
        meta: { source: "model", messageId: "assistant-4" },
      },
    },
    {
      type: "message",
      id: "entry-summary",
      timestamp: "2026-01-01T00:00:09.000Z",
      message: {
        role: "user",
        content: [{ type: "text", text: "summary" }],
        meta: { source: "user", isSummary: true, messageId: "summary" },
      },
    },
    {
      type: "model_change",
      id: "model-change-1",
      timestamp: "2026-01-01T00:00:10.000Z",
      model: "fixture/model-b",
    },
  ];
  return `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
}

describe("Command Code transcript history", () => {
  it("maps native turns, text, tools, diffs, steering and compaction", () => {
    const snapshot = parseCommandCodeTranscript(SESSION_ID, transcript());
    expect(snapshot.turns).toHaveLength(2);
    const first = snapshot.turns[0]!;
    expect(first.nativeTurnRef).toMatchObject({
      harnessId: "command-code",
      nativeSessionId: SESSION_ID,
      nativeTurnKey: "u:user-1",
      formatVersion: 1,
    });
    expect(first.input).toEqual([{ type: "text", text: "Build it" }]);
    expect(first.items.map(({ item }) => item.type)).toEqual([
      "reasoning",
      "agentMessage",
      "fileChange",
      "commandExecution",
      "agentMessage",
      "contextCompaction",
    ]);
    expect(first.items[0]?.item).toMatchObject({ type: "reasoning", text: "Think" });
    expect(first.items[1]?.item).toMatchObject({ type: "agentMessage", text: "Working" });
    expect(first.items[2]?.item).toMatchObject({
      type: "fileChange",
      changes: [
        {
          path: "src/new.ts",
          kind: "add",
          unifiedDiff: expect.stringContaining("+export const a = 1;"),
        },
      ],
    });
    expect(first.items[2]?.outcome).toEqual({ status: "succeeded" });
    expect(first.items[3]?.item).toMatchObject({
      type: "commandExecution",
      command: "npm test",
      cwd: "C:\\work\\project",
      output: "ok\n",
    });
    expect(first.items[4]?.item).toMatchObject({ type: "agentMessage", text: "Done" });
    expect(first.model).toEqual({ id: "fixture/model-a" });
    expect(first.outcome).toMatchObject({ status: "unknown" });
    expect(first.startedAtMs).toBe(Date.parse("2026-01-01T00:00:00.000Z"));
    expect(first.completedAtMs).toBe(Date.parse("2026-01-01T00:00:04.000Z"));

    const second = snapshot.turns[1]!;
    expect(second.nativeTurnRef.nativeTurnKey).toBe("u:user-2");
    expect(second.input).toEqual([{ type: "text", text: "Now edit" }]);
    expect(second.items.map(({ item }) => item.type)).toEqual([
      "userMessage",
      "fileChange",
      "toolExecution",
      "agentMessage",
    ]);
    expect(second.items[0]?.item).toMatchObject({
      type: "userMessage",
      input: [{ type: "text", text: "Also check tests" }],
    });
    expect(second.items[1]?.item).toMatchObject({
      type: "fileChange",
      changes: [
        {
          path: "src/new.ts",
          kind: "update",
          unifiedDiff: expect.stringContaining("+a = 2"),
        },
      ],
    });
    expect(second.items[2]?.item).toMatchObject({
      type: "toolExecution",
      toolName: "Read: src/new.ts",
      output: { content: [{ type: "text", text: "content" }] },
    });
    expect(second.items[3]?.item).toMatchObject({ type: "agentMessage", text: "Edited." });
    expect(second.model).toEqual({ id: "fixture/model-b" });
    expect(second.startedAtMs).toBe(Date.parse("2026-01-01T00:00:05.000Z"));
    expect(second.completedAtMs).toBe(Date.parse("2026-01-01T00:00:10.000Z"));
  });

  it("preserves failed tool_result outcomes from is_error", () => {
    const lines = [
      {
        type: "session",
        version: 3,
        id: SESSION_ID,
        timestamp: "2026-01-01T00:00:00.000Z",
        cwd: "C:\work\project",
      },
      {
        type: "message",
        id: "entry-u1",
        timestamp: "2026-01-01T00:00:00.000Z",
        message: {
          role: "user",
          content: [{ type: "text", text: "fail" }],
          meta: { source: "user", messageId: "user-fail" },
        },
      },
      {
        type: "message",
        id: "entry-a1",
        timestamp: "2026-01-01T00:00:01.000Z",
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "shell-fail",
              name: "shell_command",
              input: { command: "exit 1" },
            },
          ],
          meta: { source: "model", messageId: "assistant-fail" },
        },
      },
      {
        type: "message",
        id: "entry-t1",
        timestamp: "2026-01-01T00:00:02.000Z",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "shell-fail",
              is_error: true,
              content: [{ type: "text", text: "Exit code: 1\nboom" }],
            },
          ],
          meta: { source: "tool", messageId: "tool-fail" },
        },
      },
    ];
    const snapshot = parseCommandCodeTranscript(
      SESSION_ID,
      `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
    );
    const item = snapshot.turns[0]?.items[0];
    expect(item).toMatchObject({
      item: {
        type: "commandExecution",
        command: "exit 1",
        output: "Exit code: 1\nboom",
      },
      outcome: {
        status: "failed",
        error: { code: "nativeFailure", message: expect.stringContaining("Exit code: 1") },
      },
    });
  });

  it("rejects malformed headers and unsupported transcript versions", () => {
    expect(() => parseCommandCodeTranscript(SESSION_ID, "")).toThrow(CommandCodeError);
    expect(() =>
      parseCommandCodeTranscript(
        SESSION_ID,
        `${JSON.stringify({ type: "session", version: 3, id: "other" })}\n`,
      ),
    ).toThrow(CommandCodeError);
    expect(() =>
      parseCommandCodeTranscript(
        SESSION_ID,
        `${JSON.stringify({ type: "session", version: 2, id: SESSION_ID })}\n`,
      ),
    ).toThrow(/version/iu);
  });

  it("locates transcripts by Session ID and workspace and reads new Turn keys", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-command-code-history-"));
    tempDirs.push(root);
    const home = path.join(root, "home");
    const cwd = path.join(root, "project");
    const dir = path.join(home, ".commandcode", "projects", "project");
    await mkdir(dir, { recursive: true });
    await mkdir(cwd);
    const file = path.join(dir, `${SESSION_ID}.jsonl`);
    await writeFile(file, transcript(cwd));
    const environment = { ...process.env, HOME: home, USERPROFILE: home };

    const snapshot = await readCommandCodeSnapshot(environment, cwd, SESSION_ID);
    expect(snapshot.turns).toHaveLength(2);
    await expect(
      readCommandCodeSnapshot(environment, path.join(root, "other"), SESSION_ID),
    ).rejects.toMatchObject({ code: "sessionNotFound" });
    await expect(readCommandCodeSnapshot(environment, cwd, "not-a-uuid")).rejects.toMatchObject({
      code: "invalidRequest",
    });
    await expect(
      readCommandCodeSnapshot(environment, cwd, "22222222-2222-4222-8222-222222222222"),
    ).rejects.toMatchObject({ code: "sessionNotFound" });

    const baseline = new Set(await readCommandCodeTurnKeys(environment, cwd, SESSION_ID));
    expect([...baseline]).toEqual(["u:user-1", "u:user-2"]);
    expect(await findNewCommandCodeTurnKey(environment, cwd, SESSION_ID, baseline)).toBeUndefined();
    await writeFile(
      file,
      `${transcript(cwd)}${JSON.stringify({
        type: "message",
        id: "entry-u3",
        timestamp: "2026-01-01T00:00:11.000Z",
        message: {
          role: "user",
          content: [{ type: "text", text: "Third" }],
          meta: { source: "user", messageId: "user-3" },
        },
      })}\n`,
    );
    expect(await findNewCommandCodeTurnKey(environment, cwd, SESSION_ID, baseline)).toBe(
      "u:user-3",
    );
    const reader = new CommandCodeTranscriptReader(environment, cwd, SESSION_ID);
    const readerBaseline = await reader.currentKeys();
    expect([...readerBaseline]).toEqual(["u:user-1", "u:user-2", "u:user-3"]);
    const appended = JSON.stringify({
      type: "message",
      id: "entry-u4",
      timestamp: "2026-01-01T00:00:12.000Z",
      message: {
        role: "user",
        content: [{ type: "text", text: "Fourth" }],
        meta: { source: "user", messageId: "user-4" },
      },
    });
    await appendFile(file, appended.slice(0, 20));
    await new Promise((resolve) => setTimeout(resolve, 20));
    await appendFile(file, `${appended.slice(20)}\n`);
    expect(await reader.waitForNewKey(readerBaseline, 1_000, () => false)).toBe("u:user-4");
  });
});
