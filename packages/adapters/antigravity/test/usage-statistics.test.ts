import { appendFile, chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { HarnessUsageSourceChangedError } from "@codexhost/harness-adapter/usage-statistics";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AntigravityAdapter } from "../src/antigravity-adapter.js";
import { createAntigravityUsageStatistics, readAntigravityUsage } from "../src/usage-statistics.js";

let home: string;
const signal = new AbortController().signal;

beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), "agy-usage-"));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

/** agy resolves its store against USERPROFILE on Windows and HOME elsewhere. */
const environment = () => ({ HOME: home, USERPROFILE: home });

function brain(...segments: string[]): string {
  return path.join(home, ".gemini", "antigravity-cli", "brain", ...segments);
}

function desktopBrain(...segments: string[]): string {
  return path.join(home, ".gemini", "antigravity", "brain", ...segments);
}

/** Step records shaped like Antigravity CLI 1.4.6 transcripts; text fields are placeholders. */
function step(index: number, type: string, fields: Record<string, unknown> = {}): string {
  return JSON.stringify({
    step_index: index,
    source: type === "USER_INPUT" ? "USER_EXPLICIT" : "MODEL",
    type,
    status: "DONE",
    created_at: "2026-09-01T08:00:00Z",
    ...fields,
  });
}

function request(index: number, createdAt: string, usage: Record<string, number>): string {
  return step(index, "PLANNER_RESPONSE", {
    created_at: createdAt,
    content: "placeholder reply",
    ...usage,
  });
}

async function transcript(
  conversationId: string,
  lines: string[],
  file = "transcript.jsonl",
): Promise<string> {
  const target = path.join(brain(conversationId, ".system_generated", "logs"), file);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, `${lines.join("\n")}\n`);
  return target;
}

async function desktopTranscript(conversationId: string, lines: string[]): Promise<string> {
  const target = path.join(
    desktopBrain(conversationId, ".system_generated", "logs"),
    "transcript.jsonl",
  );
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, `${lines.join("\n")}\n`);
  return target;
}

function summariesDbPath(): string {
  return path.join(home, ".gemini", "antigravity-cli", "conversation_summaries.db");
}

async function writeSummaryWorkspaces(
  rows: ReadonlyArray<{ conversationId: string; workspaceUris: string | null }>,
): Promise<string> {
  const dbPath = summariesDbPath();
  await mkdir(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      workspace_uris TEXT
    )`);
    const upsert = db.prepare(
      "INSERT OR REPLACE INTO conversation_summaries (conversation_id, workspace_uris) VALUES (?, ?)",
    );
    for (const row of rows) {
      upsert.run(row.conversationId, row.workspaceUris);
    }
  } finally {
    db.close();
  }
  return dbPath;
}

async function writeSummaryRows(
  rows: ReadonlyArray<{
    conversationId: string;
    workspaceUris?: string | null;
    title?: string | null;
    preview?: string | null;
  }>,
): Promise<string> {
  const dbPath = summariesDbPath();
  await mkdir(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      workspace_uris TEXT,
      title TEXT,
      preview TEXT
    )`);
    const upsert = db.prepare(
      "INSERT OR REPLACE INTO conversation_summaries (conversation_id, workspace_uris, title, preview) VALUES (?, ?, ?, ?)",
    );
    for (const row of rows) {
      upsert.run(
        row.conversationId,
        row.workspaceUris ?? null,
        row.title ?? null,
        row.preview ?? null,
      );
    }
  } finally {
    db.close();
  }
  return dbPath;
}

describe("Antigravity usage statistics", () => {
  it("reads one entry per model request, with input including cache reads", async () => {
    const lines = [
      step(0, "USER_INPUT", { content: "placeholder prompt" }),
      request(1, "2026-09-01T08:00:01Z", {
        input_tokens: 7_000,
        cache_read_tokens: 0,
        output_tokens: 300,
      }),
      step(2, "GENERIC", { content: "placeholder tool output" }),
      // The next request reads the previous prompt from cache and reports it separately.
      request(3, "2026-09-01T08:00:07Z", {
        input_tokens: 2_500,
        cache_read_tokens: 7_301,
        output_tokens: 250,
      }),
      "{ not json",
      step(4, "PLANNER_RESPONSE", { created_at: undefined, input_tokens: 9, output_tokens: 9 }),
      step(5, "CHECKPOINT"),
    ];
    const file = await transcript("conv-a", lines);
    // The same steps repeated elsewhere in the store are not separate requests.
    await transcript("conv-a", lines, "transcript_full.jsonl");
    await transcript("conv-a", lines, path.join("chunks", "transcript", "00000000.jsonl"));

    const statistics = createAntigravityUsageStatistics(environment());
    const sources = await statistics.listSources(signal);
    expect(sources.map(({ id }) => id)).toEqual([file]);
    expect(await statistics.readSource(file, signal)).toEqual([
      {
        id: "2026-09-01T08:00:01Z:1:7000:0:300",
        occurredAtMs: Date.parse("2026-09-01T08:00:01Z"),
        inputTokens: 7_000,
        cachedInputTokens: 0,
        outputTokens: 300,
        sessionId: "conv-a",
      },
      {
        id: "2026-09-01T08:00:07Z:3:2500:7301:250",
        occurredAtMs: Date.parse("2026-09-01T08:00:07Z"),
        inputTokens: 9_801,
        cachedInputTokens: 7_301,
        outputTokens: 250,
        sessionId: "conv-a",
      },
    ]);
  });

  it("reads 1.5.9 native models and providers without changing legacy dedup IDs", async () => {
    const models = [
      ["gemini-4-carbon-high", { model: "gemini-4-carbon", provider: "google" }],
      ["claude-sonnet-5-5-medium", { model: "claude-sonnet-5-5", provider: "anthropic" }],
      ["claude-opus-4-6-thinking", { model: "claude-opus-4-6", provider: "anthropic" }],
      ["claude-opus-4-6-thinking-high", { model: "claude-opus-4-6", provider: "anthropic" }],
      ["gpt-oss-120b-medium", { model: "gpt-oss-120b" }],
      ["gpt-oss-120b", { model: "gpt-oss-120b" }],
      ["gpt-5-xhigh", { model: "gpt-5", provider: "openai" }],
      ["custom-high", { model: "custom-high" }],
      [undefined, {}],
    ] as const;
    const file = await transcript(
      "conv-models",
      models.map(([model], index) =>
        step(index, "PLANNER_RESPONSE", {
          model,
          input_tokens: 2217,
          cache_read_tokens: 219282,
          output_tokens: 436,
        }),
      ),
    );
    const entries = await createAntigravityUsageStatistics(environment()).readSource(file, signal);
    expect(entries).toEqual(
      models.map(([, identity], index) => ({
        id: `2026-09-01T08:00:00Z:${index}:2217:219282:436`,
        occurredAtMs: Date.parse("2026-09-01T08:00:00Z"),
        ...identity,
        inputTokens: 221499,
        cachedInputTokens: 219282,
        ...("provider" in identity && identity.provider === "google"
          ? { cacheWriteInputTokens: 0 }
          : "model" in identity && identity.model.startsWith("gpt-")
            ? { cacheWriteInputTokens: 0 }
            : {}),
        outputTokens: 436,
        sessionId: "conv-models",
      })),
    );
  });

  it("gives a request copied into a derived Conversation the same ID", async () => {
    const original = request(1, "2026-09-01T08:00:01Z", {
      input_tokens: 7_000,
      cache_read_tokens: 0,
      output_tokens: 300,
    });
    const parent = await transcript("conv-parent", [original]);
    const derived = await transcript("conv-derived", [
      original,
      request(3, "2026-09-01T09:30:00Z", {
        input_tokens: 1_200,
        cache_read_tokens: 7_301,
        output_tokens: 80,
      }),
    ]);
    const statistics = createAntigravityUsageStatistics(environment());
    const [fromParent, fromDerived] = await Promise.all([
      statistics.readSource(parent, signal),
      statistics.readSource(derived, signal),
    ]);
    expect(fromDerived.map(({ id }) => id)).toEqual([
      fromParent[0]?.id,
      "2026-09-01T09:30:00Z:3:1200:7301:80",
    ]);
    expect(fromDerived.map(({ sessionId }) => sessionId)).toEqual(["conv-derived", "conv-derived"]);
  });

  it("keeps the last record of a step written twice and leaves an unreported cache unknown", async () => {
    const file = await transcript("conv-b", [
      request(1, "2026-09-01T08:00:01Z", {
        input_tokens: 500,
        cache_read_tokens: 0,
        output_tokens: 10,
      }),
      request(1, "2026-09-01T08:00:01Z", {
        input_tokens: 500,
        cache_read_tokens: 0,
        output_tokens: 42,
      }),
      request(3, "2026-09-01T08:01:00Z", { input_tokens: 900, output_tokens: 20 }),
    ]);
    const entries = await createAntigravityUsageStatistics(environment()).readSource(file, signal);
    expect(entries.map(({ outputTokens }) => outputTokens)).toEqual([42, 20]);
    expect(entries[1]).toEqual({
      id: "2026-09-01T08:01:00Z:3:900:-:20",
      occurredAtMs: Date.parse("2026-09-01T08:01:00Z"),
      inputTokens: 900,
      outputTokens: 20,
      sessionId: "conv-b",
    });
  });

  it("lists only Conversations with a transcript and treats a missing store as empty", async () => {
    const statistics = createAntigravityUsageStatistics(environment());
    expect(await statistics.listSources(signal)).toEqual([]);

    await mkdir(brain("conv-without-logs"), { recursive: true });
    await writeFile(brain("not-a-conversation.jsonl"), "{}\n");
    const emptyLogs = brain("conv-empty", ".system_generated", "logs");
    await mkdir(emptyLogs, { recursive: true });
    await writeFile(path.join(emptyLogs, "transcript.jsonl"), "");
    const file = await transcript("conv-c", [
      request(1, "2026-09-01T08:00:01Z", {
        input_tokens: 1,
        cache_read_tokens: 0,
        output_tokens: 1,
      }),
    ]);
    const sources = await statistics.listSources(signal);
    expect(sources.map(({ id }) => id)).toEqual([file]);
    expect(sources[0]?.fingerprint).toMatch(/^\d+:\d+:[\d.]+$/u);
    await expect(statistics.listSources(AbortSignal.abort())).rejects.toThrow();
  });

  it("includes Desktop transcripts in machine-wide usage statistics", async () => {
    const file = await desktopTranscript("desktop-usage", [
      request(1, "2026-09-01T08:00:01Z", { input_tokens: 12, output_tokens: 3 }),
    ]);
    const statistics = createAntigravityUsageStatistics(environment());
    expect(await statistics.listSources(signal)).toMatchObject([{ id: file }]);
    expect(await statistics.readSource(file, signal)).toMatchObject([
      { sessionId: "desktop-usage", inputTokens: 12, outputTokens: 3 },
    ]);
  });

  it("merges CLI and Desktop transcripts when a copied UUID has separate usage", async () => {
    const id = "shared-session";
    const cliFile = await transcript(id, [
      request(1, "2026-09-01T08:00:01Z", { input_tokens: 12, output_tokens: 3 }),
    ]);
    await desktopTranscript(id, [
      request(1, "2026-09-01T08:00:01Z", { input_tokens: 99, output_tokens: 99 }),
    ]);
    const sources = await createAntigravityUsageStatistics(environment()).listSources(signal);
    const desktopFile = path.join(
      home,
      ".gemini",
      "antigravity",
      "brain",
      id,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    expect(sources.map(({ id: source }) => source)).toEqual([cliFile, desktopFile]);
    expect(
      await createAntigravityUsageStatistics(environment()).readSource(cliFile, signal),
    ).toMatchObject([{ inputTokens: 12, outputTokens: 3, sessionId: id }]);
    expect(
      await createAntigravityUsageStatistics(environment()).readSource(desktopFile, signal),
    ).toMatchObject([{ inputTokens: 99, outputTokens: 99, sessionId: id }]);
  });

  it("keeps CLI usage available when the Desktop brain store cannot be listed", async () => {
    const file = await transcript("cli-healthy", [
      request(1, "2026-09-01T08:00:01Z", { input_tokens: 12, output_tokens: 3 }),
    ]);
    await mkdir(path.join(home, ".gemini"), { recursive: true });
    await writeFile(path.join(home, ".gemini", "antigravity"), "not a directory");
    const sources = await createAntigravityUsageStatistics(environment()).listSources(signal);
    expect(sources.map(({ id }) => id)).toEqual([file]);
  });

  it("rejects a transcript appended after listing and reads it once listed again", async () => {
    const file = await transcript("conv-live", [
      request(1, "2026-09-01T08:00:01Z", {
        input_tokens: 100,
        cache_read_tokens: 0,
        output_tokens: 10,
      }),
    ]);
    const statistics = createAntigravityUsageStatistics(environment());
    const [listed] = await statistics.listSources(signal);
    // agy writes the next step while a Turn is still running.
    await appendFile(
      file,
      `${request(3, "2026-09-01T08:00:09Z", {
        input_tokens: 40,
        cache_read_tokens: 101,
        output_tokens: 12,
      })}\n`,
    );
    await expect(statistics.readSource(file, signal)).rejects.toSatisfy(
      HarnessUsageSourceChangedError.is,
    );
    const [relisted] = await statistics.listSources(signal);
    expect(relisted?.fingerprint).not.toBe(listed?.fingerprint);
    expect(
      (await statistics.readSource(file, signal)).map(({ inputTokens }) => inputTokens),
    ).toEqual([100, 141]);
  });

  it("skips a Conversation whose log path is not a directory", async () => {
    await mkdir(brain("conv-odd"), { recursive: true });
    await writeFile(brain("conv-odd", ".system_generated"), "");
    expect(await createAntigravityUsageStatistics(environment()).listSources(signal)).toEqual([]);
  });

  it("skips Conversations whose log directories link elsewhere", async () => {
    const outside = path.join(home, "outside");
    await mkdir(path.join(outside, "logs"), { recursive: true });
    await writeFile(
      path.join(outside, "logs", "transcript.jsonl"),
      `${request(1, "2026-09-01T08:00:01Z", { input_tokens: 1, cache_read_tokens: 0, output_tokens: 1 })}\n`,
    );
    // Junctions need no extra privilege on Windows; elsewhere this is a directory link.
    const type = process.platform === "win32" ? "junction" : "dir";
    await mkdir(brain("conv-linked-system"), { recursive: true });
    await symlink(outside, brain("conv-linked-system", ".system_generated"), type);
    await mkdir(brain("conv-linked-logs", ".system_generated"), { recursive: true });
    await symlink(
      path.join(outside, "logs"),
      brain("conv-linked-logs", ".system_generated", "logs"),
      type,
    );
    const real = await transcript("conv-real", [
      request(1, "2026-09-01T08:00:01Z", {
        input_tokens: 1,
        cache_read_tokens: 0,
        output_tokens: 1,
      }),
    ]);
    const sources = await createAntigravityUsageStatistics(environment()).listSources(signal);
    expect(sources.map(({ id }) => id)).toEqual([real]);
  });

  it("reports a listed transcript removed before reading as a changed source", async () => {
    const file = await transcript("conv-gone", [
      request(1, "2026-09-01T08:00:01Z", {
        input_tokens: 1,
        cache_read_tokens: 0,
        output_tokens: 1,
      }),
    ]);
    const statistics = createAntigravityUsageStatistics(environment());
    expect((await statistics.listSources(signal)).map(({ id }) => id)).toEqual([file]);
    await rm(file);
    await expect(statistics.readSource(file, signal)).rejects.toSatisfy(
      HarnessUsageSourceChangedError.is,
    );
    expect(await statistics.listSources(signal)).toEqual([]);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "reports a transcript it is not allowed to inspect instead of hiding it",
    async () => {
      await transcript("conv-locked", [
        request(1, "2026-09-01T08:00:01Z", {
          input_tokens: 1,
          cache_read_tokens: 0,
          output_tokens: 1,
        }),
      ]);
      const locked = brain("conv-locked", ".system_generated");
      await chmod(locked, 0o000);
      try {
        await expect(
          createAntigravityUsageStatistics(environment()).listSources(signal),
        ).rejects.toMatchObject({ code: "EACCES" });
      } finally {
        await chmod(locked, 0o700);
      }
    },
  );

  it("is exposed by the Adapter for the Host's machine-wide statistics", async () => {
    const file = await transcript("conv-d", [
      request(1, "2026-09-01T08:00:01Z", {
        input_tokens: 10,
        cache_read_tokens: 5,
        output_tokens: 2,
      }),
    ]);
    const adapter = new AntigravityAdapter({ environment: environment() });
    try {
      const sources = await adapter.usageStatistics.listSources(signal);
      expect(sources.map(({ id }) => id)).toEqual([file]);
      expect(await adapter.usageStatistics.readSource(file, signal)).toMatchObject([
        { inputTokens: 15, cachedInputTokens: 5, outputTokens: 2, sessionId: "conv-d" },
      ]);
    } finally {
      await adapter.close();
    }
  });

  it("extracts POSIX and Windows file:// workspace URIs from conversation_summaries.db", async () => {
    const posixFile = await transcript("conv-posix", [
      request(1, "2026-09-01T08:00:01Z", { input_tokens: 10, output_tokens: 2 }),
    ]);
    const localhostFile = await transcript("conv-localhost", [
      request(1, "2026-09-01T08:00:02Z", { input_tokens: 10, output_tokens: 2 }),
    ]);
    const windowsFile = await transcript("conv-win", [
      request(1, "2026-09-01T08:00:03Z", { input_tokens: 10, output_tokens: 2 }),
    ]);
    const windowsEncodedFile = await transcript("conv-win-encoded", [
      request(1, "2026-09-01T08:00:04Z", { input_tokens: 10, output_tokens: 2 }),
    ]);
    await writeSummaryWorkspaces([
      {
        conversationId: "conv-posix",
        workspaceUris: JSON.stringify(["file:///Users/alice/my%20repo/%E9%A1%B9%E7%9B%AE/"]),
      },
      {
        conversationId: "conv-localhost",
        workspaceUris: JSON.stringify(["file://localhost/workspace/app/"]),
      },
      {
        conversationId: "conv-win",
        workspaceUris: JSON.stringify(["file:///C:/Users/alice/Projects/demo/"]),
      },
      {
        conversationId: "conv-win-encoded",
        workspaceUris: JSON.stringify(["file:///d%3A/Work/my%20app/"]),
      },
    ]);

    const statistics = createAntigravityUsageStatistics(environment());
    const sources = await statistics.listSources(signal);
    expect(sources).toHaveLength(4);
    expect(await statistics.readSource(posixFile, signal)).toMatchObject([
      { sessionId: "conv-posix", cwd: "/Users/alice/my repo/项目" },
    ]);
    expect(await statistics.readSource(localhostFile, signal)).toMatchObject([
      { sessionId: "conv-localhost", cwd: "/workspace/app" },
    ]);
    expect(await statistics.readSource(windowsFile, signal)).toMatchObject([
      { sessionId: "conv-win", cwd: "C:\\Users\\alice\\Projects\\demo" },
    ]);
    expect(await statistics.readSource(windowsEncodedFile, signal)).toMatchObject([
      { sessionId: "conv-win-encoded", cwd: "d:\\Work\\my app" },
    ]);

    // Direct readSource without prior listSources resolves cwd as well.
    const direct = await createAntigravityUsageStatistics(environment()).readSource(
      posixFile,
      signal,
    );
    expect(direct).toMatchObject([{ sessionId: "conv-posix", cwd: "/Users/alice/my repo/项目" }]);

    // readAntigravityUsage keeps its 2-arg signature and accepts an optional cwd.
    expect((await readAntigravityUsage(posixFile, signal))[0]?.cwd).toBeUndefined();
    expect(
      (await readAntigravityUsage(posixFile, signal, { cwd: "/workspace/override" }))[0]?.cwd,
    ).toBe("/workspace/override");
  });

  it("filters hooks, temporary, invalid, and remote URIs when selecting a workspace", async () => {
    const customTmp = "/custom-scratch-tmp";
    const multiPosix = await transcript("conv-multi-posix", [
      request(1, "2026-09-01T08:00:01Z", { input_tokens: 10, output_tokens: 2 }),
    ]);
    const multiWin = await transcript("conv-multi-win", [
      request(1, "2026-09-01T08:00:02Z", { input_tokens: 10, output_tokens: 2 }),
    ]);
    const rootAndReal = await transcript("conv-root-real", [
      request(1, "2026-09-01T08:00:03Z", { input_tokens: 10, output_tokens: 2 }),
    ]);
    const onlyIgnored = await transcript("conv-only-ignored", [
      request(1, "2026-09-01T08:00:04Z", { input_tokens: 10, output_tokens: 2 }),
    ]);
    const tmpLikeReal = await transcript("conv-tmp-like", [
      request(1, "2026-09-01T08:00:05Z", { input_tokens: 10, output_tokens: 2 }),
    ]);
    const osTmpUri = new URL(
      `file://${os.tmpdir().replaceAll("\\", "/").startsWith("/") ? "" : "/"}${os.tmpdir().replaceAll("\\", "/")}/agy-ephemeral`,
    ).href;
    await writeSummaryWorkspaces([
      {
        conversationId: "conv-multi-posix",
        workspaceUris: JSON.stringify([
          "file:///Users/alice/.codexhost/antigravity-history/hooks/thread-1",
          "file:///custom/data/antigravity-history/hooks/thread-2",
          "file:///var/folders/ab/cdef/T/agy-temp",
          "file:///private/var/folders/ab/cdef/T/agy-temp",
          "file:///tmp/scratch",
          "file:///private/tmp/scratch",
          `file://${customTmp}/run-1`,
          osTmpUri,
          "file://remote-host/share/repo",
          "https://example.com/repo",
          "relative/path",
          "file:///bad%00path",
          "file:///Users/alice/Code/primary-repo",
          "file:///Users/alice/Code/secondary-repo",
        ]),
      },
      {
        conversationId: "conv-multi-win",
        workspaceUris: JSON.stringify([
          "file:///C:/Users/alice/.codexhost/antigravity-history/hooks/thread-9",
          "file:///C:/Users/alice/AppData/Local/Temp/agy-run",
          "file:///C:/Windows/Temp/agy-run",
          "file:///D:/Repos/codex-host",
        ]),
      },
      {
        conversationId: "conv-root-real",
        workspaceUris: JSON.stringify(["file:///", "file:///Users/alice/Code/real-project"]),
      },
      {
        conversationId: "conv-only-ignored",
        workspaceUris: JSON.stringify([
          "file:///Users/alice/.codexhost/antigravity-history/hooks/thread-only",
          "file:///tmp/only-temp",
          "file:///var/folders/xx/yy/T/only-temp",
        ]),
      },
      {
        conversationId: "conv-tmp-like",
        workspaceUris: JSON.stringify([`file://${customTmp}-project`, "file:///tmp-project"]),
      },
    ]);

    const statistics = createAntigravityUsageStatistics({ ...environment(), TMPDIR: customTmp });
    await statistics.listSources(signal);
    expect(await statistics.readSource(multiPosix, signal)).toMatchObject([
      { sessionId: "conv-multi-posix", cwd: "/Users/alice/Code/primary-repo" },
    ]);
    expect(await statistics.readSource(multiWin, signal)).toMatchObject([
      { sessionId: "conv-multi-win", cwd: "D:\\Repos\\codex-host" },
    ]);
    expect(await statistics.readSource(rootAndReal, signal)).toMatchObject([
      { sessionId: "conv-root-real", cwd: "/Users/alice/Code/real-project" },
    ]);
    expect((await statistics.readSource(onlyIgnored, signal))[0]?.cwd).toBeUndefined();
    expect(await statistics.readSource(tmpLikeReal, signal)).toMatchObject([
      { sessionId: "conv-tmp-like", cwd: `${customTmp}-project` },
    ]);
  });

  it("degrades gracefully when conversation_summaries.db is corrupt, schema-mismatched, or locked", async () => {
    const file = await transcript("conv-degrade", [
      request(1, "2026-09-01T08:00:01Z", { input_tokens: 100, output_tokens: 20 }),
    ]);
    const dbPath = summariesDbPath();
    await mkdir(path.dirname(dbPath), { recursive: true });

    // Corrupt database bytes
    await writeFile(dbPath, "not a sqlite database");
    const corruptStats = createAntigravityUsageStatistics(environment());
    expect((await corruptStats.listSources(signal)).map(({ id }) => id)).toEqual([file]);
    expect((await corruptStats.readSource(file, signal))[0]).toMatchObject({
      sessionId: "conv-degrade",
      inputTokens: 100,
    });
    expect((await corruptStats.readSource(file, signal))[0]?.cwd).toBeUndefined();

    // Schema mismatch (missing workspace_uris column)
    await rm(dbPath, { force: true });
    const mismatched = new DatabaseSync(dbPath);
    try {
      mismatched.exec("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY)");
    } finally {
      mismatched.close();
    }
    const mismatchStats = createAntigravityUsageStatistics(environment());
    expect((await mismatchStats.listSources(signal)).map(({ id }) => id)).toEqual([file]);
    expect((await mismatchStats.readSource(file, signal))[0]?.cwd).toBeUndefined();

    // Locked database degrades without failing, then recovers once unlocked
    await rm(dbPath, { force: true });
    await writeSummaryWorkspaces([
      {
        conversationId: "conv-degrade",
        workspaceUris: JSON.stringify(["file:///Users/alice/Code/recovered"]),
      },
    ]);
    const lockStats = createAntigravityUsageStatistics(environment());
    const locker = new DatabaseSync(dbPath);
    let lockedFingerprint: string | undefined;
    try {
      locker.exec("BEGIN EXCLUSIVE");
      const [lockedSource] = await lockStats.listSources(signal);
      lockedFingerprint = lockedSource?.fingerprint;
      expect((await lockStats.readSource(file, signal))[0]?.cwd).toBeUndefined();
    } finally {
      locker.exec("ROLLBACK");
      locker.close();
    }
    const [unlockedSource] = await lockStats.listSources(signal);
    expect(unlockedSource?.fingerprint).not.toBe(lockedFingerprint);
    expect(await lockStats.readSource(file, signal)).toMatchObject([
      { sessionId: "conv-degrade", cwd: "/Users/alice/Code/recovered" },
    ]);
  });

  it("updates source fingerprint on cwd changes and enforces readSource consistency", async () => {
    const file = await transcript("conv-cwd-sync", [
      request(1, "2026-09-01T08:00:01Z", { input_tokens: 50, output_tokens: 5 }),
    ]);
    const otherFile = await transcript("conv-other", [
      request(1, "2026-09-01T08:00:02Z", { input_tokens: 60, output_tokens: 6 }),
    ]);
    const statistics = createAntigravityUsageStatistics(environment());

    // Initially no conversation_summaries.db -> no cwd
    const initialSources = await statistics.listSources(signal);
    const initialFp = initialSources.find(({ id }) => id === file)?.fingerprint;
    expect(initialFp).toBeDefined();
    expect((await statistics.readSource(file, signal))[0]?.cwd).toBeUndefined();

    // Populating cwd changes fingerprint and updates readSource output
    await writeSummaryWorkspaces([
      {
        conversationId: "conv-cwd-sync",
        workspaceUris: JSON.stringify(["file:///Users/alice/Code/project-a"]),
      },
      {
        conversationId: "conv-other",
        workspaceUris: JSON.stringify(["file:///Users/alice/Code/other-repo"]),
      },
    ]);
    const populatedSources = await statistics.listSources(signal);
    const populatedFp = populatedSources.find(({ id }) => id === file)?.fingerprint;
    expect(populatedFp).not.toBe(initialFp);
    expect(await statistics.readSource(file, signal)).toMatchObject([
      { sessionId: "conv-cwd-sync", cwd: "/Users/alice/Code/project-a" },
    ]);

    // Changing another conversation's cwd does not invalidate an unchanged source
    await writeSummaryWorkspaces([
      {
        conversationId: "conv-other",
        workspaceUris: JSON.stringify(["file:///Users/alice/Code/other-repo-2"]),
      },
    ]);
    expect(await statistics.readSource(file, signal)).toMatchObject([
      { sessionId: "conv-cwd-sync", cwd: "/Users/alice/Code/project-a" },
    ]);

    // Changing this conversation's cwd after listing fails readSource with ChangedError until relisted
    await writeSummaryWorkspaces([
      {
        conversationId: "conv-cwd-sync",
        workspaceUris: JSON.stringify(["file:///Users/alice/Code/project-b"]),
      },
    ]);
    await expect(statistics.readSource(file, signal)).rejects.toSatisfy(
      HarnessUsageSourceChangedError.is,
    );
    const updatedSources = await statistics.listSources(signal);
    const updatedFp = updatedSources.find(({ id }) => id === file)?.fingerprint;
    expect(updatedFp).not.toBe(populatedFp);
    expect(await statistics.readSource(file, signal)).toMatchObject([
      { sessionId: "conv-cwd-sync", cwd: "/Users/alice/Code/project-b" },
    ]);
    expect(await statistics.readSource(otherFile, signal)).toMatchObject([
      { sessionId: "conv-other", cwd: "/Users/alice/Code/other-repo-2" },
    ]);
  });

  it("extracts and normalizes session titles from conversation_summaries.db without falling back to preview", async () => {
    const normalizedFile = await transcript("conv-title-norm", [
      request(1, "2026-09-01T08:00:01Z", { input_tokens: 10, output_tokens: 2 }),
    ]);
    const overlongFile = await transcript("conv-title-long", [
      request(1, "2026-09-01T08:00:02Z", { input_tokens: 10, output_tokens: 2 }),
    ]);
    const blankFile = await transcript("conv-title-blank", [
      request(1, "2026-09-01T08:00:03Z", { input_tokens: 10, output_tokens: 2 }),
    ]);
    const nullTitleFile = await transcript("conv-title-null", [
      request(1, "2026-09-01T08:00:04Z", { input_tokens: 10, output_tokens: 2 }),
    ]);
    const longTitle = "A".repeat(220);

    await writeSummaryRows([
      {
        conversationId: "conv-title-norm",
        workspaceUris: JSON.stringify(["file:///Users/alice/Code/app"]),
        title: "  Fix Antigravity\n\tUsage   Title  ",
        preview: "[System Instruction: hidden]",
      },
      {
        conversationId: "conv-title-long",
        title: longTitle,
      },
      {
        conversationId: "conv-title-blank",
        title: "   \n\t  ",
        preview: "<codexhost_role>do not use preview</codexhost_role>",
      },
      {
        conversationId: "conv-title-null",
        title: null,
        preview: "preview should never be used as sessionTitle",
      },
    ]);

    const statistics = createAntigravityUsageStatistics(environment());
    const sources = await statistics.listSources(signal);
    expect(sources).toHaveLength(4);
    expect(await statistics.readSource(normalizedFile, signal)).toMatchObject([
      {
        sessionId: "conv-title-norm",
        cwd: "/Users/alice/Code/app",
        sessionTitle: "Fix Antigravity Usage Title",
      },
    ]);
    const longEntries = await statistics.readSource(overlongFile, signal);
    expect(longEntries[0]?.sessionTitle).toBe(`${"A".repeat(199)}…`);
    expect(longEntries[0]?.sessionTitle?.length).toBe(200);
    expect((await statistics.readSource(blankFile, signal))[0]?.sessionTitle).toBeUndefined();
    expect((await statistics.readSource(nullTitleFile, signal))[0]?.sessionTitle).toBeUndefined();

    // Direct readSource without prior listSources resolves cwd and title as well.
    const direct = await createAntigravityUsageStatistics(environment()).readSource(
      normalizedFile,
      signal,
    );
    expect(direct).toMatchObject([
      {
        sessionId: "conv-title-norm",
        cwd: "/Users/alice/Code/app",
        sessionTitle: "Fix Antigravity Usage Title",
      },
    ]);

    // readAntigravityUsage accepts optional cwd and title and normalizes title.
    expect((await readAntigravityUsage(normalizedFile, signal))[0]?.sessionTitle).toBeUndefined();
    expect(
      await readAntigravityUsage(normalizedFile, signal, {
        cwd: "/workspace/override",
        title: "  Direct\u0000\nTitle  ",
      }),
    ).toMatchObject([
      {
        sessionId: "conv-title-norm",
        cwd: "/workspace/override",
        sessionTitle: "Direct Title",
      },
    ]);
  });

  it("tracks title lifecycle in source fingerprints with per-session isolation and readSource consistency", async () => {
    const file = await transcript("conv-title-life", [
      request(1, "2026-09-01T08:00:01Z", { input_tokens: 50, output_tokens: 5 }),
    ]);
    const otherFile = await transcript("conv-title-other", [
      request(1, "2026-09-01T08:00:02Z", { input_tokens: 60, output_tokens: 6 }),
    ]);
    const statistics = createAntigravityUsageStatistics(environment());

    // 1. No title yet
    const initialSources = await statistics.listSources(signal);
    const initialFp = initialSources.find(({ id }) => id === file)?.fingerprint;
    const otherInitialFp = initialSources.find(({ id }) => id === otherFile)?.fingerprint;
    expect(initialFp).toBeDefined();
    expect((await statistics.readSource(file, signal))[0]?.sessionTitle).toBeUndefined();

    // 2. Write initial titles
    await writeSummaryRows([
      { conversationId: "conv-title-life", title: "Initial Title" },
      { conversationId: "conv-title-other", title: "Other Title" },
    ]);
    const writtenSources = await statistics.listSources(signal);
    const writtenFp = writtenSources.find(({ id }) => id === file)?.fingerprint;
    const otherWrittenFp = writtenSources.find(({ id }) => id === otherFile)?.fingerprint;
    expect(writtenFp).not.toBe(initialFp);
    expect(otherWrittenFp).not.toBe(otherInitialFp);
    expect(await statistics.readSource(file, signal)).toMatchObject([
      { sessionId: "conv-title-life", sessionTitle: "Initial Title" },
    ]);

    // 3. Changing another session's title keeps this session's fingerprint unchanged
    await writeSummaryRows([{ conversationId: "conv-title-other", title: "Other Renamed" }]);
    const isolatedSources = await statistics.listSources(signal);
    expect(isolatedSources.find(({ id }) => id === file)?.fingerprint).toBe(writtenFp);
    expect(isolatedSources.find(({ id }) => id === otherFile)?.fingerprint).not.toBe(
      otherWrittenFp,
    );
    expect(await statistics.readSource(file, signal)).toMatchObject([
      { sessionId: "conv-title-life", sessionTitle: "Initial Title" },
    ]);

    // 4. Renaming this session after listing triggers HarnessUsageSourceChangedError until relisted
    await writeSummaryRows([{ conversationId: "conv-title-life", title: "Renamed Title" }]);
    await expect(statistics.readSource(file, signal)).rejects.toSatisfy(
      HarnessUsageSourceChangedError.is,
    );
    const renamedSources = await statistics.listSources(signal);
    const renamedFp = renamedSources.find(({ id }) => id === file)?.fingerprint;
    expect(renamedFp).not.toBe(writtenFp);
    expect(await statistics.readSource(file, signal)).toMatchObject([
      { sessionId: "conv-title-life", sessionTitle: "Renamed Title" },
    ]);

    // 5. Clearing the title updates the fingerprint back and omits sessionTitle
    await writeSummaryRows([{ conversationId: "conv-title-life", title: "   " }]);
    const clearedSources = await statistics.listSources(signal);
    const clearedFp = clearedSources.find(({ id }) => id === file)?.fingerprint;
    expect(clearedFp).toBe(initialFp);
    expect(clearedFp).not.toBe(renamedFp);
    expect((await statistics.readSource(file, signal))[0]?.sessionTitle).toBeUndefined();
  });

  it("remains compatible with legacy conversation_summaries tables lacking the title column", async () => {
    const file = await transcript("conv-legacy-schema", [
      request(1, "2026-09-01T08:00:01Z", { input_tokens: 25, output_tokens: 5 }),
    ]);
    await writeSummaryWorkspaces([
      {
        conversationId: "conv-legacy-schema",
        workspaceUris: JSON.stringify(["file:///Users/alice/Code/legacy-repo"]),
      },
    ]);

    const statistics = createAntigravityUsageStatistics(environment());
    const sources = await statistics.listSources(signal);
    expect(sources.map(({ id }) => id)).toEqual([file]);
    const entries = await statistics.readSource(file, signal);
    expect(entries).toMatchObject([
      { sessionId: "conv-legacy-schema", cwd: "/Users/alice/Code/legacy-repo" },
    ]);
    expect(entries[0]?.sessionTitle).toBeUndefined();
  });
});
