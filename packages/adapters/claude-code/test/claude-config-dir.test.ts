import { randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { nativeCheckpointRefSchema, nativeSessionRefSchema } from "@codexhost/shared-contracts";

import { ClaudeCodeAdapter } from "../src/claude-code-adapter.js";
import { withClaudeSdkConfigEnvironment } from "../src/claude-sdk.js";

const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

function projectDirectoryName(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/gu, "-");
}

async function createTempDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));
  cleanups.push(() => rm(dir, { force: true, recursive: true }));
  return dir;
}

function captureEnvKey(key: "CLAUDE_CONFIG_DIR" | "CLAUDE_CODE_PROJECT_DIR_NAME"): void {
  const had = Object.prototype.hasOwnProperty.call(process.env, key);
  const previous = process.env[key];
  cleanups.push(async () => {
    if (had && previous !== undefined) {
      process.env[key] = previous;
    } else {
      delete process.env[key];
    }
  });
}

async function seedNativeSession(input: {
  configDir: string;
  cwd: string;
  sessionId?: string;
  turns?: Array<{ prompt: string; reply: string }>;
  subagent?: { agentId: string; prompt: string; reply: string };
}): Promise<{
  sessionId: string;
  turnCheckpoints: string[];
  transcriptPath: string;
}> {
  const sessionId = input.sessionId ?? randomUUID();
  const turns = input.turns ?? [
    { prompt: "first prompt", reply: "first reply" },
    { prompt: "second prompt", reply: "second reply" },
  ];
  const projectDir = path.join(input.configDir, "projects", projectDirectoryName(input.cwd));
  await mkdir(projectDir, { recursive: true });

  const entries: Array<Record<string, unknown>> = [];
  const turnCheckpoints: string[] = [];
  let parentUuid: string | null = null;
  let timestampMs = Date.parse("2026-01-01T00:00:00.000Z");

  for (const turn of turns) {
    const userUuid = randomUUID();
    const assistantUuid = randomUUID();
    entries.push({
      type: "user",
      uuid: userUuid,
      parentUuid,
      isSidechain: false,
      cwd: input.cwd,
      sessionId,
      timestamp: new Date((timestampMs += 1_000)).toISOString(),
      message: { role: "user", content: turn.prompt },
    });
    entries.push({
      type: "assistant",
      uuid: assistantUuid,
      parentUuid: userUuid,
      isSidechain: false,
      cwd: input.cwd,
      sessionId,
      timestamp: new Date((timestampMs += 1_000)).toISOString(),
      message: {
        role: "assistant",
        content: [{ type: "text", text: turn.reply }],
      },
    });
    parentUuid = assistantUuid;
    turnCheckpoints.push(assistantUuid);
  }

  const transcriptPath = path.join(projectDir, `${sessionId}.jsonl`);
  await writeFile(
    transcriptPath,
    `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
    "utf8",
  );

  if (input.subagent) {
    const subagentsDir = path.join(projectDir, sessionId, "subagents");
    await mkdir(subagentsDir, { recursive: true });
    const subUserUuid = randomUUID();
    const subAssistantUuid = randomUUID();
    // Claude Code chains parallel calls to each other and every result to its own call.
    const [firstCall, secondCall, firstResult, secondResult] = [
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
    ];
    const parallelEntries = (
      [
        [firstCall, subUserUuid, "assistant", toolUse("read-a", "a.txt")],
        [secondCall, firstCall, "assistant", toolUse("read-b", "b.txt")],
        [firstResult, firstCall, "user", toolResult("read-a", "contents of a")],
        [secondResult, secondCall, "user", toolResult("read-b", "contents of b")],
      ] as const
    ).map(([uuid, parent, role, content]) => ({
      type: role,
      uuid,
      parentUuid: parent,
      isSidechain: true,
      agentId: input.subagent?.agentId,
      cwd: input.cwd,
      sessionId,
      timestamp: new Date((timestampMs += 1_000)).toISOString(),
      message: { role, content: [content] },
    }));
    const subEntries = [
      {
        type: "user",
        uuid: subUserUuid,
        parentUuid: null,
        isSidechain: true,
        agentId: input.subagent.agentId,
        cwd: input.cwd,
        sessionId,
        timestamp: new Date((timestampMs += 1_000)).toISOString(),
        message: { role: "user", content: input.subagent.prompt },
      },
      ...parallelEntries,
      {
        type: "assistant",
        uuid: subAssistantUuid,
        parentUuid: secondResult,
        isSidechain: true,
        agentId: input.subagent.agentId,
        cwd: input.cwd,
        sessionId,
        timestamp: new Date((timestampMs += 1_000)).toISOString(),
        message: {
          role: "assistant",
          content: [{ type: "text", text: input.subagent.reply }],
        },
      },
    ];
    await writeFile(
      path.join(subagentsDir, `agent-${input.subagent.agentId}.jsonl`),
      `${subEntries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
      "utf8",
    );
  }

  return { sessionId, turnCheckpoints, transcriptPath };
}

function toolUse(id: string, file: string) {
  return { type: "tool_use", id, name: "Read", input: { file_path: file } };
}

function toolResult(id: string, content: string) {
  return { type: "tool_result", tool_use_id: id, content };
}

async function fileExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

describe("ClaudeCodeAdapter isolated CLAUDE_CONFIG_DIR", () => {
  it("supports fork, rollbackLastTurn, readSnapshot, and subagent reads when CLAUDE_CONFIG_DIR is only in adapter environment", async () => {
    captureEnvKey("CLAUDE_CONFIG_DIR");
    captureEnvKey("CLAUDE_CODE_PROJECT_DIR_NAME");
    const hostConfigDir = await createTempDir("claude-host-config-");
    const adapterConfigDir = await createTempDir("claude-adapter-config-");
    const cwd = await createTempDir("claude-workspace-");

    // Host process points somewhere else; adapter must use its own CLAUDE_CONFIG_DIR.
    process.env.CLAUDE_CONFIG_DIR = hostConfigDir;

    const seeded = await seedNativeSession({
      configDir: adapterConfigDir,
      cwd,
      subagent: {
        agentId: "subagent-1",
        prompt: "inspect subagent",
        reply: "subagent answer",
      },
    });
    const sourceRef = nativeSessionRefSchema.parse({
      harnessId: "claude-code",
      nativeSessionId: seeded.sessionId,
      formatVersion: 1,
    });
    const adapter = new ClaudeCodeAdapter({
      environment: { CLAUDE_CONFIG_DIR: adapterConfigDir },
      closeTimeoutMs: 500,
    });
    cleanups.push(() => adapter.close());

    const history = await adapter.readSnapshot({ cwd, nativeRef: sourceRef });
    expect(history.ok).toBe(true);
    if (!history.ok) throw new Error(history.error.message);
    expect(history.value.turns).toHaveLength(2);

    const checkpoint = nativeCheckpointRefSchema.parse({
      harnessId: "claude-code",
      nativeSessionId: seeded.sessionId,
      checkpointId: seeded.turnCheckpoints[0],
      formatVersion: 1,
    });
    const forked = await adapter.open({
      kind: "fork",
      cwd,
      sourceRef,
      checkpoint,
    });
    expect(forked.ok).toBe(true);
    if (!forked.ok) throw new Error(forked.error.message);
    cleanups.push(() => forked.value.close());

    const forkedRef = nativeSessionRefSchema.parse(forked.value.initialState.nativeRef);
    expect(forkedRef.nativeSessionId).not.toBe(seeded.sessionId);
    const forkedPath = path.join(
      adapterConfigDir,
      "projects",
      projectDirectoryName(cwd),
      `${forkedRef.nativeSessionId}.jsonl`,
    );
    expect(await fileExists(forkedPath)).toBe(true);
    expect(
      await fileExists(
        path.join(
          hostConfigDir,
          "projects",
          projectDirectoryName(cwd),
          `${forkedRef.nativeSessionId}.jsonl`,
        ),
      ),
    ).toBe(false);

    const forkedHistory = await adapter.readSnapshot({ cwd, nativeRef: forkedRef });
    expect(forkedHistory.ok).toBe(true);
    if (!forkedHistory.ok) throw new Error(forkedHistory.error.message);
    expect(forkedHistory.value.turns).toHaveLength(1);

    const rolledBack = await adapter.open({
      kind: "rollbackLastTurn",
      cwd,
      sourceRef,
    });
    expect(rolledBack.ok).toBe(true);
    if (!rolledBack.ok) throw new Error(rolledBack.error.message);
    cleanups.push(() => rolledBack.value.close());
    const rolledBackRef = nativeSessionRefSchema.parse(rolledBack.value.initialState.nativeRef);
    const rolledBackHistory = await adapter.readSnapshot({
      cwd,
      nativeRef: rolledBackRef,
    });
    expect(rolledBackHistory.ok).toBe(true);
    if (!rolledBackHistory.ok) throw new Error(rolledBackHistory.error.message);
    expect(rolledBackHistory.value.turns).toHaveLength(1);

    const subagentSnapshot = await adapter.subagents.readSnapshot({
      cwd,
      parent: sourceRef,
      nativeSubagentId: "subagent-1",
    });
    expect(subagentSnapshot.ok).toBe(true);
    if (!subagentSnapshot.ok) throw new Error(subagentSnapshot.error.message);
    expect(subagentSnapshot.value.turns).toHaveLength(1);
    expect(subagentSnapshot.value.turns[0]?.items).toMatchObject([
      {
        item: { output: { content: [{ text: "contents of a" }] } },
        outcome: { status: "succeeded" },
      },
      {
        item: { output: { content: [{ text: "contents of b" }] } },
        outcome: { status: "succeeded" },
      },
      { item: { type: "agentMessage", text: "subagent answer" } },
    ]);

    // Host process.env must remain untouched.
    expect(process.env.CLAUDE_CONFIG_DIR).toBe(hostConfigDir);
  });

  it("serializes concurrent fork and rollback calls across adapters with distinct CLAUDE_CONFIG_DIR values without leaking process.env", async () => {
    captureEnvKey("CLAUDE_CONFIG_DIR");
    captureEnvKey("CLAUDE_CODE_PROJECT_DIR_NAME");
    delete process.env.CLAUDE_CONFIG_DIR;
    delete process.env.CLAUDE_CODE_PROJECT_DIR_NAME;

    const configDirA = await createTempDir("claude-config-a-");
    const configDirB = await createTempDir("claude-config-b-");
    const cwd = await createTempDir("claude-workspace-concurrent-");

    const seededA = await seedNativeSession({
      configDir: configDirA,
      cwd,
      turns: [
        { prompt: "A1", reply: "A1 reply" },
        { prompt: "A2", reply: "A2 reply" },
      ],
    });
    const seededB = await seedNativeSession({
      configDir: configDirB,
      cwd,
      turns: [
        { prompt: "B1", reply: "B1 reply" },
        { prompt: "B2", reply: "B2 reply" },
      ],
    });

    const adapterA = new ClaudeCodeAdapter({
      environment: { CLAUDE_CONFIG_DIR: configDirA },
      closeTimeoutMs: 500,
    });
    const adapterB = new ClaudeCodeAdapter({
      environment: { CLAUDE_CONFIG_DIR: configDirB },
      closeTimeoutMs: 500,
    });
    cleanups.push(() => adapterA.close());
    cleanups.push(() => adapterB.close());

    const refA = nativeSessionRefSchema.parse({
      harnessId: "claude-code",
      nativeSessionId: seededA.sessionId,
      formatVersion: 1,
    });
    const refB = nativeSessionRefSchema.parse({
      harnessId: "claude-code",
      nativeSessionId: seededB.sessionId,
      formatVersion: 1,
    });

    const [forkA, forkB, rollbackA, rollbackB] = await Promise.all([
      adapterA.open({
        kind: "fork",
        cwd,
        sourceRef: refA,
        checkpoint: nativeCheckpointRefSchema.parse({
          harnessId: "claude-code",
          nativeSessionId: seededA.sessionId,
          checkpointId: seededA.turnCheckpoints[0],
          formatVersion: 1,
        }),
      }),
      adapterB.open({
        kind: "fork",
        cwd,
        sourceRef: refB,
        checkpoint: nativeCheckpointRefSchema.parse({
          harnessId: "claude-code",
          nativeSessionId: seededB.sessionId,
          checkpointId: seededB.turnCheckpoints[0],
          formatVersion: 1,
        }),
      }),
      adapterA.open({ kind: "rollbackLastTurn", cwd, sourceRef: refA }),
      adapterB.open({ kind: "rollbackLastTurn", cwd, sourceRef: refB }),
    ]);

    for (const result of [forkA, forkB, rollbackA, rollbackB]) {
      expect(result.ok).toBe(true);
      if (result.ok) cleanups.push(() => result.value.close());
    }
    if (!forkA.ok || !forkB.ok || !rollbackA.ok || !rollbackB.ok) return;

    const forkARef = nativeSessionRefSchema.parse(forkA.value.initialState.nativeRef);
    const forkBRef = nativeSessionRefSchema.parse(forkB.value.initialState.nativeRef);
    const projectName = projectDirectoryName(cwd);
    expect(
      await fileExists(
        path.join(configDirA, "projects", projectName, `${forkARef.nativeSessionId}.jsonl`),
      ),
    ).toBe(true);
    expect(
      await fileExists(
        path.join(configDirB, "projects", projectName, `${forkARef.nativeSessionId}.jsonl`),
      ),
    ).toBe(false);
    expect(
      await fileExists(
        path.join(configDirB, "projects", projectName, `${forkBRef.nativeSessionId}.jsonl`),
      ),
    ).toBe(true);
    expect(
      await fileExists(
        path.join(configDirA, "projects", projectName, `${forkBRef.nativeSessionId}.jsonl`),
      ),
    ).toBe(false);

    // process.env.CLAUDE_CONFIG_DIR must remain unset (not "undefined").
    expect(Object.prototype.hasOwnProperty.call(process.env, "CLAUDE_CONFIG_DIR")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(process.env, "CLAUDE_CODE_PROJECT_DIR_NAME")).toBe(
      false,
    );
  });

  it("honors adapter HOME fallback when CLAUDE_CONFIG_DIR is omitted even if host process.env.CLAUDE_CONFIG_DIR is set", async () => {
    captureEnvKey("CLAUDE_CONFIG_DIR");
    captureEnvKey("CLAUDE_CODE_PROJECT_DIR_NAME");
    const hostConfigDir = await createTempDir("claude-host-override-");
    const customHome = await createTempDir("claude-custom-home-");
    const cwd = await createTempDir("claude-workspace-home-");
    process.env.CLAUDE_CONFIG_DIR = hostConfigDir;

    const seeded = await seedNativeSession({
      configDir: path.join(customHome, ".claude"),
      cwd,
    });
    const adapter = new ClaudeCodeAdapter({
      environment: { HOME: customHome, USERPROFILE: customHome },
      closeTimeoutMs: 500,
    });
    cleanups.push(() => adapter.close());

    const sourceRef = nativeSessionRefSchema.parse({
      harnessId: "claude-code",
      nativeSessionId: seeded.sessionId,
      formatVersion: 1,
    });
    const rolledBack = await adapter.open({
      kind: "rollbackLastTurn",
      cwd,
      sourceRef,
    });
    expect(rolledBack.ok).toBe(true);
    if (!rolledBack.ok) throw new Error(rolledBack.error.message);
    cleanups.push(() => rolledBack.value.close());

    const rolledBackRef = nativeSessionRefSchema.parse(rolledBack.value.initialState.nativeRef);
    expect(
      await fileExists(
        path.join(
          customHome,
          ".claude",
          "projects",
          projectDirectoryName(cwd),
          `${rolledBackRef.nativeSessionId}.jsonl`,
        ),
      ),
    ).toBe(true);
    expect(process.env.CLAUDE_CONFIG_DIR).toBe(hostConfigDir);
  });

  it("deletes sessions from custom CLAUDE_CONFIG_DIR and restores process.env after errors", async () => {
    captureEnvKey("CLAUDE_CONFIG_DIR");
    captureEnvKey("CLAUDE_CODE_PROJECT_DIR_NAME");
    const hostConfigDir = await createTempDir("claude-delete-host-");
    const adapterConfigDir = await createTempDir("claude-delete-adapter-");
    const cwd = await createTempDir("claude-delete-cwd-");
    process.env.CLAUDE_CONFIG_DIR = hostConfigDir;
    process.env.CLAUDE_CODE_PROJECT_DIR_NAME = "host-project";

    const seeded = await seedNativeSession({
      configDir: adapterConfigDir,
      cwd,
    });
    expect(await fileExists(seeded.transcriptPath)).toBe(true);

    // Deleting a non-existent session rejects, restores process.env, and leaves the queue unblocked.
    await expect(
      withClaudeSdkConfigEnvironment({ CLAUDE_CONFIG_DIR: adapterConfigDir }, (sdk) =>
        sdk.deleteSession(randomUUID(), { dir: cwd }),
      ),
    ).rejects.toThrow();
    expect(process.env.CLAUDE_CONFIG_DIR).toBe(hostConfigDir);
    expect(process.env.CLAUDE_CODE_PROJECT_DIR_NAME).toBe("host-project");

    // Subsequent delete against the seeded session removes it only from adapterConfigDir.
    await withClaudeSdkConfigEnvironment({ CLAUDE_CONFIG_DIR: adapterConfigDir }, (sdk) =>
      sdk.deleteSession(seeded.sessionId, { dir: cwd }),
    );
    expect(await fileExists(seeded.transcriptPath)).toBe(false);
    expect(process.env.CLAUDE_CONFIG_DIR).toBe(hostConfigDir);
    expect(process.env.CLAUDE_CODE_PROJECT_DIR_NAME).toBe("host-project");
  });
});
