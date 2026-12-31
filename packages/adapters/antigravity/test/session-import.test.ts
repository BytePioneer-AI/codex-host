import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  answerStep,
  userStep,
} from "../../../../tests/fixtures/antigravity/native-history-fixture.js";
import { forkAntigravitySession, validNativeSessionRef } from "../src/fork.js";
import { readAntigravityThreadSnapshot } from "../src/live-fork.js";
import {
  ANTIGRAVITY_CLI_APP_DATA_DIR,
  ANTIGRAVITY_DESKTOP_APP_DATA_DIR,
  resolveAntigravityAppDataDir,
} from "../src/native-app-data.js";
import { readNativeSessionTitle } from "../src/native-title.js";
import { AntigravitySessionImport } from "../src/session-import.js";

let home: string;
let root: string;
let cwd: string;
let summaries: string;
let discovery: AntigravitySessionImport;

beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), "agy-session-import-"));
  root = path.join(home, ".gemini", "antigravity-cli");
  cwd = path.join(home, "workspace with spaces");
  summaries = path.join(root, "conversation_summaries.db");
  await mkdir(cwd, { recursive: true });
  discovery = new AntigravitySessionImport({ HOME: home, USERPROFILE: home });
});
afterEach(async () => {
  await discovery.close();
  await rm(home, { recursive: true, force: true });
});

async function storeIn(baseRoot: string): Promise<void> {
  await mkdir(path.join(baseRoot, "conversations"), { recursive: true });
  const db = new DatabaseSync(path.join(baseRoot, "conversation_summaries.db"));
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS conversation_summaries (
      conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, step_count INTEGER,
      last_modified_time TEXT, workspace_uris TEXT, status TEXT,
      parent_conversation_id TEXT, killed INTEGER
    )`);
  } finally {
    db.close();
  }
}

async function store(): Promise<void> {
  await storeIn(root);
}

async function conversationIn(
  baseRoot: string,
  fields: Record<string, SQLInputValue> = {},
  createNativeDb = true,
): Promise<string> {
  await storeIn(baseRoot);
  const id = typeof fields.conversation_id === "string" ? fields.conversation_id : randomUUID();
  const row = {
    conversation_id: id,
    title: "Example title",
    preview: "Preview",
    step_count: 2,
    last_modified_time: "2026-11-14 15:19:32.602201+00:00",
    workspace_uris: JSON.stringify([pathToFileURL(cwd).href]),
    status: "CASCADE_RUN_STATUS_IDLE",
    parent_conversation_id: "",
    killed: 0,
    ...fields,
  };
  const db = new DatabaseSync(path.join(baseRoot, "conversation_summaries.db"));
  try {
    db.prepare(
      `INSERT INTO conversation_summaries VALUES (${Object.keys(row)
        .map(() => "?")
        .join(",")})`,
    ).run(...Object.values(row));
  } finally {
    db.close();
  }
  const actualId = String(row.conversation_id);
  if (createNativeDb) {
    const native = new DatabaseSync(path.join(baseRoot, "conversations", `${actualId}.db`));
    native.exec("CREATE TABLE trajectory (id TEXT)");
    native.close();
  }
  return actualId;
}

async function conversation(
  fields: Record<string, SQLInputValue> = {},
  createNativeDb = true,
): Promise<string> {
  return conversationIn(root, fields, createNativeDb);
}

function update(id: string, assignment: string): void {
  const db = new DatabaseSync(summaries);
  try {
    db.prepare(`UPDATE conversation_summaries SET ${assignment} WHERE conversation_id = ?`).run(id);
  } finally {
    db.close();
  }
}

describe("Antigravity read-only Session import", () => {
  it("treats a missing store as empty without creating native storage", async () => {
    expect(await discovery.listCandidates()).toEqual({ ok: true, value: [] });
    await expect(readFile(summaries)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await discovery.resolveCandidate(randomUUID())).toMatchObject({
      ok: false,
      error: { code: "sessionNotFound", retryable: false },
    });
  });

  it("filters Subagents, empty/killed Sessions, invalid workspaces and missing native databases", async () => {
    await conversation({ parent_conversation_id: randomUUID() });
    await conversation({ parent_conversation_id: " " });
    await conversation({ step_count: 0 });
    await conversation({ step_count: -2 });
    await conversation({ killed: 1 });
    await conversation({}, false);
    await conversation({ workspace_uris: "not json" });
    await conversation({
      workspace_uris: JSON.stringify(["relative/path", "https://example.com"]),
    });
    await conversation({ workspace_uris: JSON.stringify(["file://remote-host/workspace"]) });
    await conversation({ workspace_uris: JSON.stringify(["file:///bad%00path"]) });
    await conversation({ workspace_uris: JSON.stringify([path.join(home, "missing-workspace")]) });
    await conversation({ conversation_id: "invalid-native-id" });
    const valid = await conversation({ parent_conversation_id: null });
    const result = await discovery.listCandidates();
    expect(result).toMatchObject({ ok: true, value: [{ nativeSessionId: valid }] });
    if (!result.ok) throw new Error("Expected candidates");
    expect(result.value).toHaveLength(1);
    expect(await discovery.resolveCandidate("../not-a-session")).toMatchObject({
      ok: false,
      error: { code: "sessionNotFound", retryable: false },
    });
  });

  it("skips hooks workspaces and prefers the first real local directory", async () => {
    const hooks = path.join(home, ".codexhost", "antigravity-history", "hooks", "session");
    await mkdir(hooks, { recursive: true });
    await conversation({ workspace_uris: JSON.stringify([pathToFileURL(hooks).href]) });
    const id = await conversation({
      workspace_uris: JSON.stringify([pathToFileURL(hooks).href, pathToFileURL(cwd).href, home]),
    });
    expect(await discovery.listCandidates()).toMatchObject({
      ok: true,
      value: [{ nativeSessionId: id, cwd }],
    });
    const resolved = await discovery.resolveCandidate(id);
    expect(resolved).toMatchObject({ ok: true, value: { candidate: { cwd } } });
  });

  it("falls back from blank titles to preview, then first USER_INPUT, then null", async () => {
    const preview = await conversation({ title: " \n", preview: " Preview\n title " });
    const fromPrompt = await conversation({ title: "", preview: "" });
    const noTitle = await conversation({ title: "", preview: "" });
    const file = path.join(
      root,
      "brain",
      fromPrompt,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(
      file,
      [
        "{bad json",
        JSON.stringify({ type: "PLANNER_RESPONSE", content: "not a user title" }),
        JSON.stringify({ type: "USER_INPUT", content: " First\n user request " }),
        JSON.stringify({ type: "USER_INPUT", content: "Later request" }),
      ].join("\n"),
    );
    const result = await discovery.listCandidates();
    expect(result).toMatchObject({
      ok: true,
      value: [
        { nativeSessionId: preview, title: "Preview title" },
        { nativeSessionId: fromPrompt, title: "First user request" },
        { nativeSessionId: noTitle, title: null },
      ],
    });
  });

  it("strips CodexHost injected blocks from preview and USER_INPUT transcript entries", async () => {
    const skills =
      "<codexhost_skills>\nSession host: CodexHost.\n- codexhost-ui (/tmp/SKILL.md): UI cards.\n</codexhost_skills>";
    const role = '<codexhost_role slug="qa" name="QA">\nVerify carefully.\n</codexhost_role>';

    const wrapped = await conversation({ title: "", preview: "<codexhost_skills>" });
    const skippedFirst = await conversation({ title: "", preview: "" });
    const hostOnly = await conversation({ title: "", preview: "<codexhost_ui>" });

    const writeTranscript = async (id: string, records: unknown[]) => {
      const file = path.join(root, "brain", id, ".system_generated", "logs", "transcript.jsonl");
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, records.map((record) => JSON.stringify(record)).join("\n"));
    };

    await writeTranscript(wrapped, [
      {
        type: "USER_INPUT",
        content: `<USER_REQUEST>\n${role}\n\n${skills}\n\nFix sidebar width\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nmeta\n</ADDITIONAL_METADATA>`,
      },
    ]);
    await writeTranscript(skippedFirst, [
      { type: "USER_INPUT", content: `<USER_REQUEST>\n${skills}\n</USER_REQUEST>` },
      { type: "USER_INPUT", content: "Follow-up real prompt" },
    ]);
    await writeTranscript(hostOnly, [{ type: "USER_INPUT", content: `${role}\n\n${skills}` }]);

    const result = await discovery.listCandidates();
    expect(result).toMatchObject({
      ok: true,
      value: [
        { nativeSessionId: wrapped, title: "Fix sidebar width" },
        { nativeSessionId: skippedFirst, title: "Follow-up real prompt" },
        { nativeSessionId: hostOnly, title: null },
      ],
    });
  });

  it("revalidates selected Sessions rather than trusting a previous listing", async () => {
    const missingDb = await conversation();
    const child = await conversation();
    const removed = await conversation();
    expect(await discovery.listCandidates()).toMatchObject({ ok: true });
    await rm(path.join(root, "conversations", `${missingDb}.db`));
    update(child, "parent_conversation_id = 'now-a-subagent'");
    const db = new DatabaseSync(summaries);
    db.prepare("DELETE FROM conversation_summaries WHERE conversation_id = ?").run(removed);
    db.close();
    for (const id of [missingDb, child, removed, randomUUID()]) {
      expect(await discovery.resolveCandidate(id)).toMatchObject({
        ok: false,
        error: { code: "sessionNotFound", retryable: false, message: expect.any(String) },
      });
    }
  });

  it("does not modify either database during discovery", async () => {
    const id = await conversation();
    const native = path.join(root, "conversations", `${id}.db`);
    const before = await Promise.all([readFile(summaries), readFile(native)]);
    expect(await discovery.listCandidates()).toMatchObject({ ok: true });
    expect(await discovery.resolveCandidate(id)).toMatchObject({ ok: true });
    expect(await Promise.all([readFile(summaries), readFile(native)])).toEqual(before);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "skips unreadable conversation files without hiding other candidates",
    async () => {
      const unreadable = await conversation();
      const readable = await conversation();
      const file = path.join(root, "conversations", `${unreadable}.db`);
      await chmod(file, 0o000);
      try {
        expect(await discovery.listCandidates()).toMatchObject({
          ok: true,
          value: [{ nativeSessionId: readable }],
        });
        expect(await discovery.resolveCandidate(unreadable)).toMatchObject({
          ok: false,
          error: { code: "sessionNotFound" },
        });
      } finally {
        await chmod(file, 0o600);
      }
    },
  );

  it("bounds corrupt-store failures, cancellation and closed capability reads", async () => {
    await store();
    await writeFile(summaries, "not a SQLite database");
    expect(await discovery.listCandidates()).toMatchObject({
      ok: false,
      error: { code: "unavailable", retryable: true },
    });
    expect(await discovery.listCandidates({ signal: AbortSignal.abort() })).toMatchObject({
      ok: false,
    });
    await discovery.close();
    await discovery.close();
    expect(await discovery.listCandidates()).toMatchObject({
      ok: false,
      error: { code: "invalidState" },
    });
    expect(await discovery.resolveCandidate(randomUUID())).toMatchObject({
      ok: false,
      error: { code: "invalidState" },
    });
  });

  it("discovers Desktop sessions with locator.appDataDir while keeping CLI refs unchanged", async () => {
    const desktopRoot = path.join(home, ".gemini", ANTIGRAVITY_DESKTOP_APP_DATA_DIR);
    const cliId = await conversation({ title: "CLI session" });
    const desktopId = await conversationIn(desktopRoot, { title: "", preview: "" });
    const transcriptFile = path.join(
      desktopRoot,
      "brain",
      desktopId,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    await mkdir(path.dirname(transcriptFile), { recursive: true });
    await writeFile(
      transcriptFile,
      JSON.stringify({ type: "USER_INPUT", content: "Desktop fallback title" }),
    );

    const listed = await discovery.listCandidates();
    expect(listed).toMatchObject({
      ok: true,
      value: [
        { nativeSessionId: cliId, title: "CLI session" },
        { nativeSessionId: desktopId, title: "Desktop fallback title" },
      ],
    });

    const cliResolved = await discovery.resolveCandidate(cliId);
    expect(cliResolved).toMatchObject({
      ok: true,
      value: {
        nativeRef: { harnessId: "antigravity", nativeSessionId: cliId, formatVersion: 1 },
      },
    });
    if (!cliResolved.ok) throw new Error("Expected CLI ref");
    expect(cliResolved.value.nativeRef.locator).toBeUndefined();

    const desktopResolved = await discovery.resolveCandidate(desktopId);
    expect(desktopResolved).toMatchObject({
      ok: true,
      value: {
        candidate: { nativeSessionId: desktopId, title: "Desktop fallback title" },
        nativeRef: {
          harnessId: "antigravity",
          nativeSessionId: desktopId,
          formatVersion: 1,
          locator: { appDataDir: ANTIGRAVITY_DESKTOP_APP_DATA_DIR },
        },
      },
    });
  });

  it("prefers CLI records on duplicate UUIDs and degrades safely when Desktop storage is corrupt", async () => {
    const desktopRoot = path.join(home, ".gemini", ANTIGRAVITY_DESKTOP_APP_DATA_DIR);
    const sharedId = await conversation({ title: "CLI wins" });
    await conversationIn(desktopRoot, { conversation_id: sharedId, title: "Desktop duplicate" });

    const listed = await discovery.listCandidates();
    expect(listed).toMatchObject({
      ok: true,
      value: [{ nativeSessionId: sharedId, title: "CLI wins" }],
    });
    const resolved = await discovery.resolveCandidate(sharedId);
    expect(resolved).toMatchObject({
      ok: true,
      value: {
        candidate: { title: "CLI wins" },
        nativeRef: { nativeSessionId: sharedId, formatVersion: 1 },
      },
    });
    if (!resolved.ok) throw new Error("Expected resolved CLI ref");
    expect(resolved.value.nativeRef.locator).toBeUndefined();

    await writeFile(path.join(desktopRoot, "conversation_summaries.db"), "corrupt sqlite");
    expect(await discovery.listCandidates()).toMatchObject({
      ok: true,
      value: [{ nativeSessionId: sharedId, title: "CLI wins" }],
    });
    expect(await discovery.resolveCandidate(randomUUID())).toMatchObject({
      ok: false,
      error: { code: "sessionNotFound" },
    });
  });

  it("rejects unsupported locator.appDataDir values", () => {
    const id = randomUUID();
    expect(
      validNativeSessionRef(
        {
          harnessId: "antigravity",
          nativeSessionId: id,
          formatVersion: 1,
          locator: { appDataDir: ANTIGRAVITY_CLI_APP_DATA_DIR },
        },
        "antigravity",
      ),
    ).toBe(true);
    expect(
      validNativeSessionRef(
        {
          harnessId: "antigravity",
          nativeSessionId: id,
          formatVersion: 1,
          locator: { appDataDir: ANTIGRAVITY_DESKTOP_APP_DATA_DIR },
        },
        "antigravity",
      ),
    ).toBe(true);

    for (const bad of ["../escape", "", null, 123, "antigravity/brain", "ANTIGRAVITY"]) {
      expect(
        validNativeSessionRef(
          {
            harnessId: "antigravity",
            nativeSessionId: id,
            formatVersion: 1,
            locator: { appDataDir: bad },
          },
          "antigravity",
        ),
      ).toBe(false);
      expect(() => resolveAntigravityAppDataDir({ appDataDir: bad })).toThrow(
        "Invalid Antigravity appDataDir",
      );
    }
  });

  it("reads Desktop title/history and forks strictly inside the Desktop store without modifying source DB", async () => {
    const desktopRoot = path.join(home, ".gemini", ANTIGRAVITY_DESKTOP_APP_DATA_DIR);
    const id = await conversationIn(desktopRoot, { title: "Desktop source" }, false);
    const dbPath = path.join(desktopRoot, "conversations", `${id}.db`);
    const sourceDb = new DatabaseSync(dbPath);
    try {
      sourceDb.exec(`
        PRAGMA synchronous = OFF;
        PRAGMA user_version = 1;
        CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB);
        CREATE TABLE trajectory_meta (cascade_id TEXT, trajectory_id TEXT);
        CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
      `);
      sourceDb
        .prepare("INSERT INTO trajectory_meta (cascade_id, trajectory_id) VALUES (?, ?)")
        .run(id, "traj-desktop-1");
      userStep(sourceDb, 0, "First question");
      answerStep(sourceDb, 1, "First answer");
      userStep(sourceDb, 2, "Second question");
      answerStep(sourceDb, 3, "Second answer");
    } finally {
      sourceDb.close();
    }
    const beforeSource = await readFile(dbPath);
    const env = { HOME: home, USERPROFILE: home };

    expect(await readNativeSessionTitle(id, home, undefined, "antigravity")).toBe("Desktop source");
    expect(await readNativeSessionTitle(id, home, undefined, "antigravity-cli")).toBeNull();

    const snapshot = await readAntigravityThreadSnapshot({
      nativeSessionId: id,
      cwd,
      adapterEnvironment: env,
      appDataDir: "antigravity",
    });
    expect(snapshot.turns).toHaveLength(2);
    expect(snapshot.turns[0]?.input).toEqual([{ type: "text", text: "First question" }]);

    let openedDerivedId: string | undefined;
    let openedLocator: unknown;
    const forked = await forkAntigravitySession({
      harnessId: "antigravity",
      adapterEnvironment: env,
      input: {
        kind: "fork",
        cwd,
        sourceRef: {
          harnessId: "antigravity",
          nativeSessionId: id,
          formatVersion: 1,
          locator: { appDataDir: ANTIGRAVITY_DESKTOP_APP_DATA_DIR },
        },
        checkpoint: {
          harnessId: "antigravity",
          nativeSessionId: id,
          checkpointId: "turn-0",
          formatVersion: 1,
        },
      },
      openSession: async (resume) => {
        openedDerivedId = resume.nativeRef.nativeSessionId;
        openedLocator = resume.nativeRef.locator;
        return { ok: true, value: {} as never };
      },
    });
    expect(forked.ok).toBe(true);
    expect(openedDerivedId).toBeTruthy();
    expect(openedLocator).toEqual({ appDataDir: ANTIGRAVITY_DESKTOP_APP_DATA_DIR });
    expect(await readFile(dbPath)).toEqual(beforeSource);
    await expect(readFile(summaries)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(
      readFile(path.join(desktopRoot, "conversations", `${openedDerivedId}.db`)),
    ).resolves.toBeInstanceOf(Buffer);
    const summaryDb = new DatabaseSync(path.join(desktopRoot, "conversation_summaries.db"), {
      readOnly: true,
    });
    try {
      expect(
        summaryDb
          .prepare("SELECT conversation_id FROM conversation_summaries WHERE conversation_id = ?")
          .get(openedDerivedId!),
      ).toMatchObject({ conversation_id: openedDerivedId });
    } finally {
      summaryDb.close();
    }
  });
});
