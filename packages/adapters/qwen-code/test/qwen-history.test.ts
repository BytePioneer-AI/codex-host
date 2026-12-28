import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  harnessIdSchema,
  nativeTurnRefSchema,
  type NativeTurnRef,
} from "@codexhost/shared-contracts";

import {
  mapQwenCodeHistory,
  nextQwenCodeTurnOrdinal,
  readQwenCodeHistory,
} from "../src/qwen-history.js";

const harnessId = harnessIdSchema.parse("qwen-code");
const sessionId = "550e8400-e29b-41d4-a716-446655440000";

function turnRef(key: string): NativeTurnRef {
  return nativeTurnRefSchema.parse({
    harnessId,
    nativeSessionId: sessionId,
    nativeTurnKey: key,
    formatVersion: 1,
  });
}

function projectDirectory(cwd: string): string {
  return (process.platform === "win32" ? cwd.toLowerCase() : cwd).replace(/[^a-zA-Z0-9]/g, "-");
}

describe("Qwen Code history", () => {
  it("preserves Qwen thought markers and failed Tool results in transcript order", () => {
    const snapshot = mapQwenCodeHistory(
      [
        { type: "user", message: { role: "user", parts: [{ text: "run it" }] } },
        {
          type: "assistant",
          message: {
            role: "model",
            parts: [
              { text: "inspect first", thought: "True" },
              { text: "Running the command." },
              {
                functionCall: {
                  id: "call-1",
                  name: "run_shell_command",
                  args: { command: "exit 1" },
                },
              },
            ],
          },
        },
        {
          type: "tool_result",
          message: {
            role: "user",
            parts: [{ functionResponse: { id: "call-1", response: "boom" } }],
          },
          toolCallResult: {
            callId: "call-1",
            status: "error",
            executionStatus: "error",
            error: {},
            resultDisplay: "boom",
          },
        },
        {
          type: "assistant",
          message: { role: "model", parts: [{ text: "The command failed." }] },
        },
      ],
      harnessId,
      sessionId,
      "/workspace",
    );

    expect(snapshot.turns).toHaveLength(1);
    expect(snapshot.turns[0]?.items).toMatchObject([
      {
        item: { type: "reasoning", text: "inspect first" },
        outcome: { status: "succeeded" },
      },
      {
        item: { type: "agentMessage", text: "Running the command." },
        outcome: { status: "succeeded" },
      },
      {
        item: { type: "commandExecution", command: "exit 1", output: "boom" },
        outcome: { status: "failed", error: { code: "nativeFailure" } },
      },
      {
        item: { type: "agentMessage", text: "The command failed." },
        outcome: { status: "succeeded" },
      },
    ]);
  });

  it("restores cancelled Tool results as cancelled items", () => {
    const snapshot = mapQwenCodeHistory(
      [
        { type: "user", message: { role: "user", parts: [{ text: "read it" }] } },
        {
          type: "assistant",
          message: {
            role: "model",
            parts: [
              {
                functionCall: {
                  id: "call-2",
                  name: "read_file",
                  args: { file_path: "/workspace/file.txt" },
                },
              },
            ],
          },
        },
        {
          type: "tool_result",
          toolCallResult: {
            callId: "call-2",
            status: "cancelled",
            executionStatus: "not_started",
            resultDisplay: "Cancelled",
          },
        },
      ],
      harnessId,
      sessionId,
      "/workspace",
    );

    expect(snapshot.turns[0]?.items).toMatchObject([
      {
        item: { type: "toolExecution", toolName: "read_file" },
        outcome: { status: "cancelled" },
      },
    ]);
  });

  it("projects every parallel tool result in a single record with its own output and status", () => {
    const snapshot = mapQwenCodeHistory(
      [
        { type: "user", message: { role: "user", parts: [{ text: "run all three" }] } },
        {
          type: "assistant",
          message: {
            role: "model",
            parts: [
              {
                functionCall: {
                  id: "call-1",
                  name: "run_shell_command",
                  args: { command: "echo one" },
                },
              },
              {
                functionCall: {
                  id: "call-2",
                  name: "run_shell_command",
                  args: { command: "exit 1" },
                },
              },
              {
                functionCall: {
                  id: "call-3",
                  name: "read_file",
                  args: { file_path: "/workspace/missing.txt" },
                },
              },
            ],
          },
        },
        {
          type: "user",
          toolCallResult: {
            callId: "call-1",
            status: "success",
            resultDisplay: "display-1",
          },
          message: {
            role: "user",
            parts: [
              { functionResponse: { id: "call-1", response: "raw-1" } },
              {
                functionResponse: {
                  id: "call-2",
                  status: "error",
                  error: true,
                  response: "stderr-2",
                },
              },
              {
                functionResponse: {
                  id: "call-3",
                  status: "cancelled",
                  response: "aborted-3",
                },
              },
            ],
          },
        },
      ],
      harnessId,
      sessionId,
      "/workspace",
    );

    expect(snapshot.turns).toHaveLength(1);
    expect(snapshot.turns[0]?.items).toMatchObject([
      {
        item: { type: "commandExecution", command: "echo one", output: "display-1" },
        outcome: { status: "succeeded" },
      },
      {
        item: { type: "commandExecution", command: "exit 1", output: "stderr-2" },
        outcome: { status: "failed", error: { code: "nativeFailure" } },
      },
      {
        item: {
          type: "toolExecution",
          toolName: "read_file",
          output: { content: [{ type: "text", text: "aborted-3" }] },
        },
        outcome: { status: "cancelled" },
      },
    ]);
  });

  it("continues Turn ordinals from the highest persisted key", () => {
    expect(nextQwenCodeTurnOrdinal([turnRef("qwen-turn-2"), turnRef("qwen-turn-5")])).toBe(6);
    expect(nextQwenCodeTurnOrdinal([turnRef("mapped-0")])).toBe(0);
    expect(nextQwenCodeTurnOrdinal([])).toBe(0);
  });

  it("rejects extra transcript Turns that do not match the persisted mapping suffix", () => {
    expect(() =>
      mapQwenCodeHistory(
        [
          { type: "user", message: { role: "user", parts: [{ text: "first" }] } },
          { type: "assistant", message: { role: "model", parts: [{ text: "one" }] } },
          { type: "user", message: { role: "user", parts: [{ text: "second" }] } },
          { type: "assistant", message: { role: "model", parts: [{ text: "two" }] } },
          { type: "user", message: { role: "user", parts: [{ text: "third" }] } },
          { type: "assistant", message: { role: "model", parts: [{ text: "three" }] } },
        ],
        harnessId,
        sessionId,
        "/workspace",
        [turnRef("qwen-turn-0")],
      ),
    ).toThrow("outside the persisted Native Turn mapping");
  });

  it("aligns extra transcript Turns when the persisted mapping is an exact suffix", () => {
    const snapshot = mapQwenCodeHistory(
      [
        { type: "user", message: { role: "user", parts: [{ text: "first" }] } },
        { type: "assistant", message: { role: "model", parts: [{ text: "one" }] } },
        { type: "user", message: { role: "user", parts: [{ text: "second" }] } },
        { type: "assistant", message: { role: "model", parts: [{ text: "two" }] } },
        { type: "user", message: { role: "user", parts: [{ text: "third" }] } },
        { type: "assistant", message: { role: "model", parts: [{ text: "three" }] } },
      ],
      harnessId,
      sessionId,
      "/workspace",
      [turnRef("qwen-turn-2")],
    );

    expect(snapshot.turns).toHaveLength(1);
    expect(snapshot.turns[0]?.nativeTurnRef.nativeTurnKey).toBe("qwen-turn-2");
  });

  it("aligns a truncated transcript with the newest known Native Turn refs", () => {
    const knownTurnRefs = [turnRef("mapped-0"), turnRef("mapped-1"), turnRef("mapped-2")];
    const snapshot = mapQwenCodeHistory(
      [
        { type: "user", message: { role: "user", parts: [{ text: "first" }] } },
        { type: "assistant", message: { role: "model", parts: [{ text: "one" }] } },
        { type: "user", message: { role: "user", parts: [{ text: "second" }] } },
        { type: "assistant", message: { role: "model", parts: [{ text: "two" }] } },
      ],
      harnessId,
      sessionId,
      "/workspace",
      knownTurnRefs,
    );

    expect(snapshot.turns.map(({ nativeTurnRef }) => nativeTurnRef.nativeTurnKey)).toEqual([
      "mapped-1",
      "mapped-2",
    ]);
  });

  it("reconstructs persisted Qwen turns and preserves known native identities", () => {
    const snapshot = mapQwenCodeHistory(
      [
        { type: "user", message: { role: "user", content: "status" } },
        { type: "assistant", message: { role: "model", parts: [{ text: "clean" }] } },
        { type: "user", message: { role: "user", content: "again" } },
        { type: "assistant", message: { role: "model", parts: [{ text: "done" }] } },
      ],
      harnessIdSchema.parse("qwen-code"),
      "550e8400-e29b-41d4-a716-446655440000",
      "/tmp",
      [
        {
          harnessId: harnessIdSchema.parse("qwen-code"),
          nativeSessionId: "550e8400-e29b-41d4-a716-446655440000",
          nativeTurnKey: "qwen-turn-0",
          formatVersion: 1,
        },
        {
          harnessId: harnessIdSchema.parse("qwen-code"),
          nativeSessionId: "550e8400-e29b-41d4-a716-446655440000",
          nativeTurnKey: "qwen-turn-1",
          formatVersion: 1,
        },
      ],
    );
    expect(snapshot.turns).toHaveLength(2);
    expect(snapshot.turns.map((turn) => turn.input)).toEqual([
      [{ type: "text", text: "status" }],
      [{ type: "text", text: "again" }],
    ]);
    expect(snapshot.turns.map(({ outcome }) => outcome)).toEqual([
      { status: "succeeded" },
      { status: "succeeded" },
    ]);
    expect(snapshot.turns[1]?.nativeTurnRef.nativeTurnKey).toBe("qwen-turn-1");
    expect(snapshot.turns[1]?.items[0]?.item).toMatchObject({ type: "agentMessage", text: "done" });
  });

  it("marks turns without assistant output as unknown", () => {
    const snapshot = mapQwenCodeHistory(
      [
        { type: "user", message: { role: "user", parts: [{ text: "first" }] } },
        { type: "user", message: { role: "user", parts: [{ text: "second" }] } },
      ],
      harnessId,
      sessionId,
      "/workspace",
    );

    expect(snapshot.turns.map(({ outcome }) => outcome)).toEqual([
      { status: "unknown", reason: "Qwen Code transcript records no Turn result" },
      { status: "unknown", reason: "Qwen Code transcript records no Turn result" },
    ]);
  });
  it("fails when every transcript candidate is unreadable but a mapping exists", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-qwen-history-"));
    const cwd = path.join(root, "workspace");
    try {
      await expect(
        readQwenCodeHistory(cwd, harnessId, sessionId, [turnRef("qwen-turn-0")], 64_000, {
          QWEN_RUNTIME_DIR: path.join(root, "runtime"),
        }),
      ).rejects.toThrow();
      await expect(
        readQwenCodeHistory(cwd, harnessId, sessionId, [], 64_000, {
          QWEN_RUNTIME_DIR: path.join(root, "runtime"),
        }),
      ).resolves.toEqual({ turns: [] });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(["", "{invalid-json\n"])("rejects unrecoverable mapped history (%j)", async (content) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-qwen-history-"));
    const cwd = path.join(root, "workspace");
    const runtimeDir = path.join(root, "runtime");
    try {
      const chats = path.join(runtimeDir, "projects", projectDirectory(cwd), "chats");
      await mkdir(chats, { recursive: true });
      await writeFile(path.join(chats, `${sessionId}.jsonl`), content, "utf8");

      await expect(
        readQwenCodeHistory(cwd, harnessId, sessionId, [turnRef("qwen-turn-0")], 64_000, {
          QWEN_RUNTIME_DIR: runtimeDir,
        }),
      ).rejects.toThrow("no recoverable Turns for the persisted mapping");
      await expect(
        readQwenCodeHistory(cwd, harnessId, sessionId, [], 64_000, {
          QWEN_RUNTIME_DIR: runtimeDir,
        }),
      ).resolves.toEqual({ turns: [] });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("falls back to the archive transcript when the main transcript is missing", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-qwen-history-"));
    const cwd = path.join(root, "workspace");
    const runtimeDir = path.join(root, "runtime");
    try {
      const archive = path.join(runtimeDir, "projects", projectDirectory(cwd), "chats", "archive");
      await mkdir(archive, { recursive: true });
      await writeFile(
        path.join(archive, `${sessionId}.jsonl`),
        [
          { type: "user", message: { role: "user", parts: [{ text: "hello" }] } },
          { type: "assistant", message: { role: "model", parts: [{ text: "world" }] } },
        ]
          .map((record) => JSON.stringify(record))
          .join("\n"),
        "utf8",
      );

      const snapshot = await readQwenCodeHistory(cwd, harnessId, sessionId, [], 64_000, {
        QWEN_RUNTIME_DIR: runtimeDir,
      });

      expect(snapshot.turns[0]).toMatchObject({
        input: [{ type: "text", text: "hello" }],
        items: [{ item: { type: "agentMessage", text: "world" } }],
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reads history from the Session QWEN_RUNTIME_DIR relative to cwd", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-qwen-history-"));
    const cwd = path.join(root, "workspace");
    try {
      const chats = path.join(cwd, ".qwen-runtime", "projects", projectDirectory(cwd), "chats");
      await mkdir(chats, { recursive: true });
      await writeFile(
        path.join(chats, `${sessionId}.jsonl`),
        [
          { type: "user", message: { role: "user", parts: [{ text: "hello" }] } },
          { type: "assistant", message: { role: "model", parts: [{ text: "world" }] } },
        ]
          .map((record) => JSON.stringify(record))
          .join("\n"),
        "utf8",
      );

      const snapshot = await readQwenCodeHistory(cwd, harnessId, sessionId, [], 64_000, {
        QWEN_RUNTIME_DIR: ".qwen-runtime",
      });

      expect(snapshot.turns[0]).toMatchObject({
        input: [{ type: "text", text: "hello" }],
        items: [{ item: { type: "agentMessage", text: "world" } }],
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("preserves historical turn timestamps from qwen transcript records", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "qwen-history-time-test-"));
    try {
      const cwd = path.join(root, "workspace");
      const sessionId = "session-time-1";
      const chats = path.join(cwd, ".qwen-runtime", "projects", projectDirectory(cwd), "chats");
      await mkdir(chats, { recursive: true });
      const started = "2026-11-20T10:00:00.000Z";
      const completed = "2026-11-20T10:00:09.000Z";
      await writeFile(
        path.join(chats, `${sessionId}.jsonl`),
        [
          {
            type: "user",
            timestamp: started,
            message: { role: "user", parts: [{ text: "hello" }] },
          },
          {
            type: "assistant",
            timestamp: completed,
            message: { role: "model", parts: [{ text: "world" }] },
          },
        ]
          .map((record) => JSON.stringify(record))
          .join("\n"),
        "utf8",
      );

      const snapshot = await readQwenCodeHistory(cwd, harnessId, sessionId, [], 64_000, {
        QWEN_RUNTIME_DIR: ".qwen-runtime",
      });

      expect(snapshot.turns[0]).toMatchObject({
        startedAtMs: Date.parse(started),
        completedAtMs: Date.parse(completed),
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "reads history written under the realpath of a symlinked workspace",
    async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-qwen-symlink-"));
      try {
        const realWorkspace = path.join(root, "real-workspace");
        const linkWorkspace = path.join(root, "link-workspace");
        const runtimeDir = path.join(root, "runtime");
        await mkdir(realWorkspace, { recursive: true });
        await symlink(realWorkspace, linkWorkspace);
        const canonicalWorkspace = await realpath(realWorkspace);
        const chats = path.join(
          runtimeDir,
          "projects",
          projectDirectory(canonicalWorkspace),
          "chats",
        );
        await mkdir(chats, { recursive: true });
        await writeFile(
          path.join(chats, `${sessionId}.jsonl`),
          [
            { type: "user", message: { role: "user", parts: [{ text: "from symlink" }] } },
            { type: "assistant", message: { role: "model", parts: [{ text: "restored" }] } },
          ]
            .map((record) => JSON.stringify(record))
            .join("\n"),
          "utf8",
        );

        const snapshot = await readQwenCodeHistory(
          linkWorkspace,
          harnessId,
          sessionId,
          [],
          64_000,
          {
            QWEN_RUNTIME_DIR: runtimeDir,
          },
        );

        expect(snapshot.turns).toHaveLength(1);
        expect(snapshot.turns[0]).toMatchObject({
          input: [{ type: "text", text: "from symlink" }],
          items: [{ item: { type: "agentMessage", text: "restored" } }],
        });
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});
