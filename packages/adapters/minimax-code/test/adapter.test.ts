import {
  appendFile,
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { RequestError } from "@agentclientprotocol/sdk";
import { hostTurnIdSchema } from "@codexhost/shared-contracts";
import type { HarnessOutput, HarnessResult, HostSubagentState } from "@codexhost/harness-adapter";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  AcpRequestTimeoutError,
  AcpTransport,
  projectMiniMaxSessionObservation,
} from "../src/acp-transport.js";
import { MiniMaxCodeAdapter } from "../src/adapter.js";
import { Configuration } from "../src/configuration.js";
import { MiniMaxError, nativeError, supportsCliVersion } from "../src/native.js";
import { createHarnessAdapter } from "../src/plugin.js";

const nativeSessionId = `mvs_${"1".repeat(32)}`;
const turnId = hostTurnIdSchema.parse("00000000-1111-4222-8333-444444444444");
const fixture = fileURLToPath(new URL("./fixtures/mcode-acp.mjs", import.meta.url));
let root: string;
let cwd: string;
let data: string;
let launcher: string;
let adapter: Awaited<ReturnType<typeof createHarnessAdapter>>;

const value = <T>(result: HarnessResult<T>): T => {
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.value;
};

beforeEach(async () => {
  root = realpathSync(await mkdtemp(join(tmpdir(), "minimax-code-adapter-test-")));
  cwd = join(root, "project");
  data = join(root, "data");
  const install = join(root, "cli");
  const windows = process.platform === "win32";
  launcher = join(install, windows ? "mcode.cmd" : "mcode");
  const relative = `2026/01/01/12-00-00-000-session_${Buffer.from(nativeSessionId).toString("base64url")}`;
  const history = join(data, "v2", "sessions", relative);
  const messages = join(history, "messages.jsonl");
  const sqlite = join(data, "v2", "sqlite");
  await Promise.all([
    mkdir(cwd),
    mkdir(install),
    mkdir(history, { recursive: true }),
    mkdir(sqlite, { recursive: true }),
  ]);
  if (windows) {
    const pkg = join(install, "releases", "0.7.1", "node_modules", "@minimax-ai", "code");
    await mkdir(pkg, { recursive: true });
    await Promise.all([
      writeFile(launcher, "@exit /b 99"),
      writeFile(join(install, "current"), "0.7.1"),
      writeFile(
        join(install, "install.json"),
        `\uFEFF${JSON.stringify({
          schemaVersion: 2,
          product: "minimax-code",
          packageName: "@minimax-ai/code",
          layoutVersion: 2,
          npmExecutable: join(dirname(process.execPath), "npm.cmd"),
        })}`,
      ),
      writeFile(
        join(pkg, "package.json"),
        JSON.stringify({ name: "@minimax-ai/code", type: "module", bin: { mcode: "./cli.js" } }),
      ),
      copyFile(fixture, join(pkg, "cli.js")),
    ]);
  } else {
    await writeFile(launcher, `#!/bin/sh\nexec \"${process.execPath}\" \"${fixture}\" \"$@\"\n`);
    await chmod(launcher, 0o755);
  }
  // Empty ledger retains no Turn rows, as after compaction. The journal is authoritative.
  await Promise.all([
    writeFile(messages, ""),
    writeFile(
      join(history, "manifest.json"),
      JSON.stringify({
        schemaVersion: 1,
        layout: "v2-final-dated-session",
        sessionId: nativeSessionId,
        paths: { sessionDir: history, messages },
      }),
    ),
  ]);
  const db = new DatabaseSync(join(sqlite, "runtime-state.sqlite"));
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE local_runtime_sessions (session_id TEXT PRIMARY KEY, workspace_dir TEXT, history_relative_dir TEXT, parent_session_id TEXT, session_kind TEXT, title TEXT);
    CREATE TABLE local_runtime_background_tasks (task_id TEXT PRIMARY KEY, owner_session_id TEXT, kind TEXT, status TEXT, created_at_ms INTEGER, record_json TEXT);
    CREATE TABLE local_runtime_message_rows (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, msg_id TEXT NOT NULL, role TEXT, turn_id TEXT, data_json TEXT NOT NULL, UNIQUE(session_id,msg_id));
    CREATE TABLE local_runtime_turn_ingress (session_id TEXT, turn_id TEXT PRIMARY KEY, status TEXT, accepted_at_ms INTEGER, completed_at_ms INTEGER, accepted_sequence INTEGER, input_metadata_json TEXT);
    CREATE TABLE questionnaire_requests (request_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, msg_id TEXT, status TEXT NOT NULL);`);
  db.prepare(
    "INSERT INTO local_runtime_sessions (session_id, workspace_dir, history_relative_dir, session_kind) VALUES (?, ?, ?, 'conversation')",
  ).run(nativeSessionId, cwd, relative);
  db.close();
  adapter = await createHarnessAdapter({
    environment: { ...process.env, MINIMAX_DATA_DIR: data },
    platform: process.platform,
    managedRemoteHost: false,
    launchCommand: launcher,
  });
});

afterEach(async () => {
  await adapter?.close();
  await rm(root, { recursive: true, force: true });
});

async function nextMatching(
  iterator: AsyncIterator<HarnessOutput>,
  predicate: (output: HarnessOutput) => boolean,
): Promise<HarnessOutput> {
  for (;;) {
    const step = await iterator.next();
    if (step.done) throw new Error("Output stream ended before the expected event");
    if (predicate(step.value)) return step.value;
  }
}

const start = (text: string, id = turnId) =>
  ({ type: "turn.start", turnId: id, input: [{ type: "text", text }] }) as const;

function completed(outputs: AsyncIterator<HarnessOutput>) {
  const items: HarnessOutput[] = [];
  return nextMatching(outputs, (output) => {
    items.push(output);
    return output.kind === "event" && output.event.type === "turn.completed";
  }).then((output) => {
    if (output.kind !== "event" || output.event.type !== "turn.completed")
      throw new Error("Expected Turn completion");
    return { ...output.event, items };
  });
}

test("groups native Subagents by spawning Turn and refreshes authenticated read-only child history", async () => {
  const child = `mvs_${"2".repeat(32)}`;
  const foreground = `mvs_${"3".repeat(32)}`;
  const otherTurnId = hostTurnIdSchema.parse("10000000-1111-4222-8333-444444444444");
  const lastTurnId = hostTurnIdSchema.parse("20000000-1111-4222-8333-444444444444");
  await adapter.close();
  adapter = await createHarnessAdapter({
    environment: { ...process.env, MINIMAX_DATA_DIR: join(root, "unused-default") },
    platform: process.platform,
    managedRemoteHost: false,
    launchCommand: launcher,
  });
  const environment = { MINIMAX_DATA_DIR: data };
  const sqlite = join(data, "v2", "sqlite");
  const dbPath = join(sqlite, "runtime-state.sqlite");
  const history = join(
    data,
    "v2",
    "sessions",
    `2026/01/01/12-00-01-002-session_${Buffer.from(child).toString("base64url")}`,
  );
  const messages = join(history, "messages.jsonl");
  const session = value(await adapter.open({ kind: "create", cwd, environment }));
  expect(session.capabilities.subagents).toEqual({ observe: true, readTranscript: true });
  const outputs = session.outputs[Symbol.asyncIterator]();
  value(await session.execute(start("spawn children")));
  const spawned = await completed(outputs);
  expect(spawned.outcome).toMatchObject({ status: "succeeded" });
  const originalGroup = spawned.items.flatMap((output) => {
    if (output.kind !== "event" || output.event.type !== "item.completed") return [];
    const item = output.event.snapshot.item;
    return item.type === "subagentDelegation" ? [item] : [];
  });
  const expected = [
    {
      nativeSubagentId: child,
      description: "Child 0",
      role: "explore",
      background: true,
      status: "running",
    },
    {
      nativeSubagentId: foreground,
      description: "Child 1",
      role: "explore",
      background: false,
      status: "interrupted",
    },
  ] satisfies Partial<HostSubagentState>[];
  expect(originalGroup).toMatchObject([{ operation: "spawn", subagents: expected }]);
  expect(spawned.items).toContainEqual({
    kind: "event",
    event: {
      type: "item.updated",
      turnId,
      itemId: originalGroup[0]?.itemId,
      update: { type: "subagents.replace", subagents: originalGroup[0]?.subagents },
    },
  });
  const parent = session.initialState.nativeRef!;
  const readChild = (nativeSubagentId = child) =>
    adapter.subagents!.readSnapshot({ parent, nativeSubagentId, cwd });
  const parentSnapshot = () => adapter.readSnapshot!({ nativeRef: parent, cwd, environment });
  expect(await readChild()).toMatchObject({ ok: false, error: { code: "sessionNotFound" } });
  const uri = pathToFileURL(dbPath);
  uri.search = "mode=ro&immutable=1";
  const checkpointed = new DatabaseSync(uri, { readOnly: true });
  try {
    expect(
      checkpointed
        .prepare("SELECT session_id FROM local_runtime_sessions WHERE session_id = ?")
        .get(child),
    ).toBeUndefined();
  } finally {
    checkpointed.close();
  }
  await mkdir(history, { recursive: true });
  const manifest = {
    schemaVersion: 1,
    layout: "v2-final-dated-session",
    sessionId: child,
    paths: { sessionDir: history, messages },
    createdAtMs: Date.UTC(2026, 0, 1, 12, 0, 1, 2),
  };
  const manifestPath = join(history, "manifest.json");
  await writeFile(manifestPath, JSON.stringify({ ...manifest, createdAtMs: 0 }));
  expect(await readChild()).toMatchObject({ ok: false, error: { code: "protocolError" } });
  await writeFile(manifestPath, JSON.stringify(manifest));
  const row = (id: string, message: Record<string, unknown>) =>
    `${JSON.stringify({ message_id: id, turn_id: "child-turn-0", message })}\n`;
  const answer = row("child-answer", {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "child reasoning" },
      { type: "text", text: "child answer" },
      { type: "toolCall", id: "child-tool", name: "read", arguments: { file_path: "example.txt" } },
    ],
  });
  await writeFile(
    messages,
    row("child-prompt", {
      role: "user",
      content: [{ type: "text", text: "child prompt" }],
    }) + answer.slice(0, -1),
  );
  const before = value(await readChild());
  expect(before.turns).toMatchObject([
    {
      // Child Turns carry the parent Native Session the Host stores for this Subagent Thread.
      nativeTurnRef: { nativeSessionId: parent.nativeSessionId, nativeTurnKey: "child-turn-0" },
      input: [{ type: "text", text: "child prompt" }],
      items: [],
      outcome: { status: "unknown" },
    },
  ]);
  const restored = value(await parentSnapshot());
  expect(restored.turns[0]?.items.map(({ item }) => item)).toContainEqual(originalGroup[0]);
  const isChildRefresh = (output: HarnessOutput) =>
    output.kind === "event" &&
    output.event.type === "subagent.transcript.changed" &&
    output.event.nativeSubagentId === child;
  if (!spawned.items.some(isChildRefresh)) await nextMatching(outputs, isChildRefresh);

  await appendFile(
    messages,
    "\n" +
      row("child-result", {
        role: "toolResult",
        toolCallId: "child-tool",
        toolName: "read",
        isError: false,
        content: [{ type: "text", text: "file contents" }],
      }) +
      row("child-compaction", { role: "compactionSummary", summary: "old context" }),
  );
  value(await session.execute(start("refresh children", otherTurnId)));
  const later = await completed(outputs);
  expect(later.outcome).toMatchObject({ status: "succeeded" });
  expect(later.items).toContainEqual({
    kind: "event",
    event: {
      type: "subagent.state.changed",
      nativeSubagentId: child,
      status: "pending",
      resultSummary: "MiniMax Code status: future-native-status",
    },
  });
  if (!later.items.some(isChildRefresh)) await nextMatching(outputs, isChildRefresh);
  expect(value(await readChild()).turns[0]?.items).toMatchObject([
    { item: { type: "reasoning", text: "child reasoning" } },
    { item: { type: "agentMessage", text: "child answer" } },
    {
      item: {
        type: "toolExecution",
        toolName: "read",
        arguments: { file_path: "example.txt" },
        output: { content: [{ type: "text", text: "file contents" }] },
      },
      outcome: { status: "succeeded" },
    },
    { item: { type: "contextCompaction" } },
  ]);
  value(await session.execute(start("finish children", lastTurnId)));
  expect((await completed(outputs)).items).toContainEqual({
    kind: "event",
    event: {
      type: "subagent.state.changed",
      nativeSubagentId: child,
      status: "interrupted",
    },
  });
  expect(
    value(await parentSnapshot()).turns.map(
      (turn) => turn.items.filter(({ item }) => item.type === "subagentDelegation").length,
    ),
  ).toEqual([1, 0, 0]);
  expect(value(await readChild()).turns[0]?.outcome).toEqual({ status: "cancelled" });
  await session.close();

  const dbBefore = await readFile(dbPath);
  expect(value(await readChild()).turns).toMatchObject([
    {
      outcome: { status: "cancelled" },
      items: expect.arrayContaining([
        {
          item: expect.objectContaining({ type: "agentMessage", text: "child answer" }),
          outcome: expect.anything(),
        },
      ]),
    },
  ]);
  expect(await readFile(dbPath)).toEqual(dbBefore);
  expect(await readdir(sqlite)).toEqual(["runtime-state.sqlite"]);
  expect(
    await adapter.subagents!.readSnapshot({
      parent: { ...parent, nativeSessionId: foreground },
      nativeSubagentId: child,
      cwd,
    }),
  ).toMatchObject({ ok: false, error: { code: "invalidRequest" } });
  const db = new DatabaseSync(dbPath);
  db.exec("ALTER TABLE local_runtime_sessions DROP COLUMN parent_session_id");
  db.close();
  expect(await readChild()).toMatchObject({ ok: false, error: { code: "protocolError" } });
  expect(value(await parentSnapshot()).turns[1]?.items.map(({ item }) => item)).toContainEqual(
    expect.objectContaining({ type: "agentMessage", text: "answer" }),
  );
});

test("inspects 0.7.10 through ACP and projects advertised configuration", async () => {
  await adapter.close();
  adapter = await createHarnessAdapter({
    environment: { ...process.env, MINIMAX_DATA_DIR: data },
    platform: process.platform,
    managedRemoteHost: false,
    launchCommand: relative(process.cwd(), launcher),
  });
  expect(await adapter.inspect({ cwd })).toMatchObject({
    status: "ready",
    catalog: {
      defaultModel: { id: "fixture/local" },
      defaultThinkingOptionId: "low",
      models: expect.arrayContaining([
        {
          ref: { id: "fixture/local" },
          label: "Fixture",
          supportedThinkingOptionIds: ["low", "high"],
        },
      ]),
    },
    permissionModes: {
      defaultModeId: "default",
      modes: [
        { id: "default", label: "Ask" },
        { id: "auto", label: "Auto" },
        { id: "bypassPermissions", label: "Full access" },
      ],
    },
    capabilities: {
      configuration: { selectModel: true, selectThinkingOption: true, selectPermissionMode: true },
    },
  });
  await writeFile(join(cwd, "no-model"), "");
  expect(await adapter.inspect({ cwd })).toMatchObject({
    status: "unavailable",
    error: { code: "unavailable", message: expect.stringContaining("no ready Model") },
  });
});

test("opens unattended Sessions in native full-access mode", async () => {
  const session = value(
    await adapter.open({ kind: "create", cwd, executionPolicy: "unattended-full-access" }),
  );
  expect(session.initialState.effectivePermissionModeId).toBe("bypassPermissions");
  expect(session.initialState.nativeRef).toMatchObject({
    harnessId: "minimax-code",
    nativeSessionId: expect.any(String),
    locator: { kind: "mcode-data-root-v1", dataRoot: expect.any(String) },
  });
  await expect(session.readSnapshot()).resolves.toMatchObject({
    ok: true,
    value: { turns: [] },
  });
  const nativeRef = session.initialState.nativeRef;
  if (!nativeRef) throw new Error("Missing native ref");
  await expect(adapter.readSnapshot({ nativeRef, cwd })).resolves.toMatchObject({
    ok: true,
    value: { turns: [] },
  });
  await expect(
    adapter.readSnapshot({
      nativeRef: { ...nativeRef, nativeSessionId: `mvs_${"2".repeat(32)}` },
      cwd,
    }),
  ).resolves.toMatchObject({ ok: false, error: { code: "sessionNotFound" } });
  const outputs = session.outputs[Symbol.asyncIterator]();
  value(await session.execute(start("usage snapshot")));
  expect((await completed(outputs)).outcome.status).toBe("succeeded");
  await session.close();
});

test("rejects an explicit non-full-access mode for unattended Sessions", async () => {
  expect(
    await adapter.open({
      kind: "create",
      cwd,
      executionPolicy: "unattended-full-access",
      permissionModeId: "auto",
    }),
  ).toMatchObject({
    ok: false,
    error: { code: "invalidRequest", message: expect.stringContaining("bypassPermissions") },
  });
});

test("refuses unattended Sessions when the native CLI does not advertise full access", async () => {
  await writeFile(join(cwd, "no-bypass"), "");
  expect(
    await adapter.open({ kind: "create", cwd, executionPolicy: "unattended-full-access" }),
  ).toMatchObject({
    ok: false,
    error: { code: "unsupported", message: expect.stringContaining("does not advertise") },
  });
});

test.each([
  ["wrong-identity", "protocolError"],
  ["wrong-protocol", "unsupported"],
])("rejects %s even on a compatible CLI", async (marker, code) => {
  await writeFile(join(cwd, marker), "");
  expect(await adapter.inspect({ cwd })).toMatchObject({ status: "unavailable", error: { code } });
});

test("checks availability without ACP and caches successful checks by workspace until refresh", async () => {
  const availability = { cwd, purpose: "availability" } as const;
  await writeFile(join(cwd, "wrong-protocol"), "");
  expect(await adapter.inspect(availability)).toMatchObject({ status: "ready" });
  await writeFile(join(cwd, "old-version"), "");
  expect(await adapter.inspect(availability)).toMatchObject({ status: "ready" });
  const other = join(root, "other-project");
  await mkdir(other);
  await writeFile(join(other, "old-version"), "");
  expect(await adapter.inspect({ ...availability, cwd: other })).toMatchObject({
    status: "unavailable",
    error: { code: "unsupported" },
  });
  expect(await adapter.inspect({ ...availability, refresh: true })).toMatchObject({
    status: "unavailable",
    error: { code: "unsupported" },
  });
});

test("uses exact journal identity across a competing writer, Approval, compacted read and native resume", async () => {
  const session = value(await adapter.open({ kind: "create", cwd }));
  const outputs = session.outputs[Symbol.asyncIterator]();
  const auto = session.initialState.effectivePermissionModeId;
  expect(auto).toBe("default");
  value(await session.execute(start("approve")));
  const approval = await nextMatching(outputs, (output) => output.kind === "interaction");
  if (approval.kind !== "interaction" || approval.interaction.type !== "approval")
    throw new Error("Expected Approval");
  expect(approval.interaction.actions).toEqual([
    { id: "once", label: "Allow once", effect: "allowOnce" },
    { id: "reject", label: "Deny", effect: "deny" },
  ]);
  value(
    await session.execute({
      type: "interaction.respond",
      interactionId: approval.interaction.interactionId,
      response: { type: "approval", actionId: "once" },
    }),
  );
  const first = await completed(outputs);
  expect(first.outcome.status).toBe("succeeded");
  expect(first.nativeTurnRef?.nativeTurnKey).toBe("owned");
  expect(first.items).toContainEqual(
    expect.objectContaining({
      event: expect.objectContaining({
        type: "item.completed",
        snapshot: expect.objectContaining({
          item: expect.objectContaining({ type: "agentMessage", text: "once" }),
        }),
      }),
    }),
  );
  expect(first.items).toContainEqual(
    expect.objectContaining({
      event: expect.objectContaining({
        type: "item.completed",
        snapshot: expect.objectContaining({
          item: expect.objectContaining({
            type: "fileChange",
            changes: [
              expect.objectContaining({
                path: "fixture.txt",
                unifiedDiff: expect.stringContaining("+after"),
              }),
            ],
          }),
        }),
      }),
    }),
  );
  const { nativeRef } = session.initialState;
  if (!nativeRef || !first.nativeTurnRef) throw new Error("Expected durable refs");
  await session.close();
  const sqlite = join(data, "v2", "sqlite");
  expect(await readdir(sqlite)).toEqual(["runtime-state.sqlite"]);
  const snapshot = value(await adapter.readSnapshot!({ nativeRef, cwd }));
  expect(await readdir(sqlite)).toEqual(["runtime-state.sqlite"]);
  expect(snapshot.turns.map(({ nativeTurnRef }) => nativeTurnRef.nativeTurnKey)).toEqual([
    "other-approve",
    "owned",
  ]);
  const owned = snapshot.turns[1];
  expect(owned?.nativeTurnRef).toEqual(first.nativeTurnRef);
  expect(owned?.items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        item: expect.objectContaining({
          type: "fileChange",
          changes: [
            {
              path: "fixture.txt",
              kind: "update",
              unifiedDiff: "--- fixture.txt\n+++ fixture.txt\n@@ -7,1 +7,1 @@\n-before\n+after\n",
            },
          ],
        }),
        outcome: { status: "succeeded" },
      }),
      expect.objectContaining({
        item: expect.objectContaining({
          type: "commandExecution",
          command: "echo fixture",
          output: "fixture\n",
          exitCode: 0,
        }),
        outcome: { status: "succeeded" },
      }),
    ]),
  );
  const resumed = value(
    await adapter.open({ kind: "resume", cwd, nativeRef, knownTurnRefs: [first.nativeTurnRef] }),
  );
  expect(value(await resumed.readSnapshot()).turns[1]).toEqual(owned);
  const resumedOutputs = resumed.outputs[Symbol.asyncIterator]();
  value(await resumed.execute(start("fail")));
  const failed = await completed(resumedOutputs);
  expect(failed.outcome.status).toBe("failed");
  expect(failed.items).not.toContainEqual(
    expect.objectContaining({ event: expect.objectContaining({ type: "item.started" }) }),
  );
});

test.each([
  ["MiniMax-M4", "MiniMax M4 Thinking"],
  ["MiniMax-M3", "MiniMax M3"],
])("uses the variant confirmed by native Model selection for %s", async (modelId, label) => {
  const session = value(await adapter.open({ kind: "create", cwd }));
  const model = { id: `minimax/${modelId}` };
  expect(session.modelCatalog?.()?.models.filter(({ ref }) => ref.id === model.id)).toHaveLength(1);
  value(await session.execute({ type: "model.select", model }));
  expect(session.initialState).toMatchObject({
    effectiveModel: model,
    resolvedModelLabel: label,
  });
});

test.each(["before", "after"])(
  "correlates validated native questions without text and with reused model tool IDs (tool update %s form)",
  async (order) => {
    // The tool update may reach the consumer before the form; exercise both wire orders.
    if (order === "before") await writeFile(join(cwd, "question-update-before-form"), "");
    const session = value(await adapter.open({ kind: "create", cwd }));
    const outputs = session.outputs[Symbol.asyncIterator]();
    value(await session.execute(start("question")));
    const isToolUpdate = (output: HarnessOutput) =>
      output.kind === "event" &&
      output.event.type === "item.updated" &&
      output.event.update.type === "output.replace";
    let sawToolUpdate = false;
    const question = await nextMatching(outputs, (output) => {
      if (isToolUpdate(output)) sawToolUpdate = true;
      return output.kind === "interaction";
    });
    if (question.kind !== "interaction" || question.interaction.type !== "question")
      throw new Error("Expected Question");
    const { interactionId } = question.interaction;
    const respond = (answers: Record<string, string[]>, id = interactionId) =>
      session.execute({
        type: "interaction.respond",
        interactionId: id,
        response: { type: "question", answers },
      });
    expect(await respond({ choice: ["invalid"] })).toMatchObject({
      ok: false,
      error: { code: "invalidRequest" },
    });
    const answered = respond({ choice: ["b"], extras: ["a", "custom"], text: ["fixture"] });
    expect(await respond({ choice: ["a"] })).toMatchObject({
      ok: false,
      error: { code: "sessionBusy" },
    });
    if (!sawToolUpdate) {
      const toolUpdate = await Promise.race([
        nextMatching(outputs, isToolUpdate),
        answered.then((result) => {
          value(result);
        }),
      ]);
      if (!toolUpdate)
        throw new Error("Question response was accepted before native Turn ingress completed");
    }
    const db = new DatabaseSync(join(data, "v2", "sqlite", "runtime-state.sqlite"));
    try {
      db.prepare(
        "UPDATE local_runtime_turn_ingress SET status = 'completed' WHERE session_id = ? AND turn_id = ?",
      ).run(nativeSessionId, "answered-question");
    } finally {
      db.close();
    }
    // Simulate a delayed poll waking after its deadline with the native Turn already ready.
    const clock = vi.spyOn(performance, "now").mockReturnValue(performance.now() + 6_000);
    try {
      value(await answered);
    } finally {
      clock.mockRestore();
    }
    expect(await respond({ choice: ["b"] })).toMatchObject({
      ok: false,
      error: { code: "invalidState" },
    });
    const result = await completed(outputs);
    expect(result.outcome.status).toBe("succeeded");
    expect(result.nativeTurnRef?.nativeTurnKey).toBe("answered-question");
    expect(result.items).toContainEqual(
      expect.objectContaining({
        event: { type: "interaction.closed", turnId, interactionId, reason: "responded" },
      }),
    );
    const answer = JSON.stringify({
      action: "accept",
      content: { choice: "b", extras: ["a"], extras__other: "custom", text: "fixture" },
    });
    const questionTool = expect.objectContaining({
      type: "toolExecution",
      toolName: "ask_user",
      output: { content: [{ type: "text", text: answer }] },
    });
    expect(result.items).toContainEqual(
      expect.objectContaining({
        event: expect.objectContaining({
          type: "item.completed",
          snapshot: expect.objectContaining({ item: questionTool }),
        }),
      }),
    );
    const respondToNext = async (input: string) => {
      value(await session.execute(start(input)));
      const next = await nextMatching(outputs, (output) => output.kind === "interaction");
      if (next.kind !== "interaction" || next.interaction.type !== "question")
        throw new Error("Expected Question");
      value(await respond({ choice: ["a"] }, next.interaction.interactionId));
      return completed(outputs);
    };
    const next = await respondToNext("question again");
    expect(next.outcome.status).toBe("succeeded");
    expect(next.nativeTurnRef?.nativeTurnKey).toBe("answered-question again");
    const { nativeRef } = session.initialState;
    if (!nativeRef) throw new Error("Expected durable Session ref");
    await expect(session.readSnapshot()).resolves.toMatchObject({
      ok: true,
      value: {
        turns: [
          { nativeTurnRef: result.nativeTurnRef, items: [{ item: questionTool }] },
          { nativeTurnRef: next.nativeTurnRef },
        ],
      },
    });
    const conflict = await respondToNext("question conflict");
    expect(conflict.outcome).toMatchObject({ status: "failed", error: { code: "protocolError" } });
    expect(conflict.nativeTurnRef).toBeUndefined();
  },
  30_000,
);

test("preserves valid ACP command hints in the native observation", () => {
  expect(
    projectMiniMaxSessionObservation({
      sessionUpdate: "available_commands_update",
      availableCommands: [
        { name: "skill-name", input: { hint: "参数", extra: true } },
        { name: "help", input: { hint: 0 } },
        { name: "  " },
      ],
    }),
  ).toEqual({
    type: "commands.update",
    commands: [{ name: "skill-name", input: { hint: "参数" } }, { name: "help" }],
  });
});

test("replaces the native Session catalog and separates direct command output from a durable Skill Turn", async () => {
  expect(adapter.liveCommandCatalog).toBe(true);
  expect(adapter.commandCatalog?.commands ?? []).toEqual([]);
  const session = value(await adapter.open({ kind: "create", cwd }));
  const { commands } = session;
  if (!commands) throw new Error("Expected Session commands");
  const outputs = session.outputs[Symbol.asyncIterator]();
  const initial = value(await commands.list());
  expect(initial.source).toBe("live");
  expect(adapter.commandCatalog?.commands ?? []).toEqual([]);
  const prewarmed = value(await adapter.open({ kind: "create", cwd, prewarm: true }));
  if (!prewarmed.commands) throw new Error("Expected prewarmed Session commands");
  expect(value(await prewarmed.commands.list())).toEqual({ source: "static", commands: [] });
  expect(initial.commands).toMatchObject([
    { invocation: "/help", argumentMode: "text" },
    { invocation: "/skill-name", argumentMode: "text", kind: "skill" },
  ]);
  const [help, skill] = initial.commands;
  if (!help || !skill) throw new Error("Expected help and Skill entries");
  value(await commands.execute({ commandId: help.id, turnId }));
  const direct = await completed(outputs);
  expect(direct).toMatchObject({ outcome: { status: "succeeded" }, ephemeral: true });
  expect(direct.nativeTurnRef).toBeUndefined();
  expect(session.initialState.nativeRef).toBeUndefined();
  expect(direct.items).toContainEqual(
    expect.objectContaining({
      event: expect.objectContaining({
        type: "item.completed",
        snapshot: expect.objectContaining({
          item: expect.objectContaining({ type: "agentMessage", text: "MiniMax Code help" }),
        }),
      }),
    }),
  );
  expect(value(await commands.list())).toMatchObject({
    source: "live",
    commands: [
      { invocation: "/status" },
      {
        id: skill.id,
        invocation: "/skill-name",
        description: "[Skill] Replacement skill",
        kind: "skill",
      },
    ],
  });
  expect(await commands.execute({ commandId: help.id, turnId })).toMatchObject({
    ok: false,
    error: { code: "invalidRequest" },
  });
  const skillTurnId = hostTurnIdSchema.parse("11111111-1111-4222-8333-444444444444");
  value(
    await commands.execute({
      commandId: skill.id,
      turnId: skillTurnId,
      arguments: { text: "参数" },
    }),
  );
  const durable = await completed(outputs);
  expect(durable).toMatchObject({
    turnId: skillTurnId,
    outcome: { status: "succeeded" },
    nativeTurnRef: { nativeTurnKey: "ordinary-/skill-name 参数" },
  });
  expect(durable.ephemeral).toBeUndefined();
  expect(
    value(await session.readSnapshot()).turns.map(({ nativeTurnRef }) => nativeTurnRef),
  ).toEqual([durable.nativeTurnRef]);
  await session.close();
  expect(value(await commands.list())).toEqual({ source: "static", commands: [] });
});

test("publishes observed ACP Session usage and omits invalid and request-level fields", async () => {
  const session = value(await adapter.open({ kind: "create", cwd }));
  expect(session.initialUsage).toEqual({
    contextUsedTokens: 20,
    contextWindowTokens: 200,
    totalCostUsd: 0,
  });
  const outputs = session.outputs[Symbol.asyncIterator]();
  value(await session.execute(start("usage snapshot")));
  const terminal = await completed(outputs);
  expect(terminal.outcome.status).toBe("succeeded");
  expect(
    terminal.items.flatMap((output) =>
      output.kind === "event" && /^(session\.usage\.|usage\.)/u.test(output.event.type)
        ? [output.event]
        : [],
    ),
  ).toEqual([
    {
      type: "session.usage.changed",
      usage: { contextUsedTokens: 42, contextWindowTokens: 200, totalCostUsd: 0.25 },
    },
    { type: "session.usage.changed", usage: { contextUsedTokens: 0, contextWindowTokens: 200 } },
    { type: "session.usage.changed", usage: { totalCostUsd: 0.25 } },
  ]);
});

test("rejects cancellation once the native reply is settled while the journal is still sealing", async () => {
  const session = value(await adapter.open({ kind: "create", cwd }));
  const outputs = session.outputs[Symbol.asyncIterator]();
  value(await session.execute(start("sealing")));
  await nextMatching(
    outputs,
    (output) => output.kind === "event" && output.event.type === "session.usage.changed",
  );
  expect(await session.execute({ type: "turn.cancel", turnId })).toMatchObject({
    ok: false,
    error: { code: "invalidState" },
  });
  const db = new DatabaseSync(join(data, "v2", "sqlite", "runtime-state.sqlite"));
  try {
    db.exec("UPDATE local_runtime_turn_ingress SET status = 'completed' WHERE turn_id = 'sealing'");
  } finally {
    db.close();
  }
  const sealed = await completed(outputs);
  expect(sealed).toMatchObject({ outcome: { status: "succeeded" } });
  expect(
    sealed.items.filter(
      (output) => output.kind === "event" && output.event.type === "item.completed",
    ),
  ).toHaveLength(1);
});

test.each([
  ["missing-message-id", "failed", "protocolError"],
  ["unattributed", "failed", "protocolError"],
  ["ambiguous", "failed", "protocolError"],
  ["fail", "failed", "nativeFailure"],
  ["cancel", "cancelled", undefined],
  ["ambiguous cancel", "cancelled", undefined],
  ["refusal with invalid metadata", "failed", "nativeFailure"],
])("preserves %s outcome without claiming a native ref", async (input, status, code) => {
  const session = value(await adapter.open({ kind: "create", cwd, prewarm: true }));
  const outputs = session.outputs[Symbol.asyncIterator]();
  value(await session.execute(start(input)));
  if (input === "cancel") value(await session.execute({ type: "turn.cancel", turnId }));
  const result = await completed(outputs);
  expect(result.outcome.status).toBe(status);
  if (result.outcome.status === "failed") expect(result.outcome.error.code).toBe(code);
  expect(result.nativeTurnRef).toBeUndefined();
});

// This Turn exercises the not-yet-persisted history path: the fixture never
// writes a ledger row, so the adapter waits out the full 5s correlation window
// before failing retryable. That real wall-clock wait plus subprocess spawn and
// RPC handoff can exceed the Linux CI default 5s test timeout, so this case
// gets an explicit longer cap; it still drives the real session and transport.
test("treats a not-yet-persisted durable history as a retryable unavailable failure", async () => {
  const session = value(await adapter.open({ kind: "create", cwd, prewarm: true }));
  const outputs = session.outputs[Symbol.asyncIterator]();
  value(await session.execute(start("missing ledger")));
  const result = await completed(outputs);
  expect(result.outcome).toMatchObject({
    status: "failed",
    error: { code: "unavailable", retryable: true },
  });
  expect(result.nativeTurnRef).toBeUndefined();
  await session.close();
}, 20_000);

test("keeps a prewarm configuration update and applies it when the first Turn creates the Session", async () => {
  await writeFile(join(cwd, "prewarm-config"), "");
  const session = value(await adapter.open({ kind: "create", cwd, prewarm: true }));
  const outputs = session.outputs[Symbol.asyncIterator]();
  value(await session.execute(start("usage snapshot")));
  const result = await completed(outputs);
  expect(result.outcome.status).toBe("succeeded");
  expect(session.initialState.effectivePermissionModeId).toBe("auto");
  await session.close();
});

test("prefers the create response over a stale prewarm configuration update", async () => {
  await writeFile(join(cwd, "prewarm-stale"), "");
  const session = value(await adapter.open({ kind: "create", cwd, prewarm: true }));
  const outputs = session.outputs[Symbol.asyncIterator]();
  value(await session.execute(start("usage snapshot")));
  const result = await completed(outputs);
  expect(result.outcome.status).toBe("succeeded");
  expect(session.initialState.effectivePermissionModeId).toBe("default");
  await session.close();
});

test("reports a settled ingress conflict instead of retrying as unavailable", async () => {
  const session = value(await adapter.open({ kind: "create", cwd }));
  const outputs = session.outputs[Symbol.asyncIterator]();
  value(await session.execute(start("terminal conflict")));
  const result = await completed(outputs);
  expect(result.outcome).toMatchObject({ status: "failed", error: { code: "protocolError" } });
  await session.close();
});

test("ignores a config update from another bound Session", async () => {
  const session = value(await adapter.open({ kind: "create", cwd }));
  const outputs = session.outputs[Symbol.asyncIterator]();
  value(await session.execute(start("foreign config")));
  const result = await completed(outputs);
  expect(result.outcome.status).toBe("succeeded");
  expect(session.initialState.effectivePermissionModeId).toBe("default");
  await session.close();
});

test("faults the transport when the prompt RPC times out", async () => {
  const session = value(await adapter.open({ kind: "create", cwd }));
  const outputs = session.outputs[Symbol.asyncIterator]();
  const rpc = vi
    .spyOn(AcpTransport.prototype, "rpc")
    .mockRejectedValueOnce(new AcpRequestTimeoutError());
  const fault = vi.spyOn(AcpTransport.prototype, "fault");
  try {
    value(await session.execute(start("timeout")));
    const result = await completed(outputs);
    expect(result.outcome).toMatchObject({
      status: "failed",
      error: { code: "unavailable", retryable: true },
    });
    expect(fault).toHaveBeenCalledWith(expect.any(AcpRequestTimeoutError));
  } finally {
    rpc.mockRestore();
    fault.mockRestore();
    await session.close();
  }
});

test.each(["idle progress", "idle tool progress"])(
  "keeps a Turn alive beyond the idle window while it makes progress (%s)",
  async (input) => {
    await adapter.close();
    adapter = new MiniMaxCodeAdapter({ ...process.env, MINIMAX_DATA_DIR: data }, launcher, {
      promptIdleTimeoutMs: 500,
    });
    const session = value(await adapter.open({ kind: "create", cwd }));
    const outputs = session.outputs[Symbol.asyncIterator]();
    const started = performance.now();
    value(await session.execute(start(input)));
    const result = await completed(outputs);
    expect(result.outcome.status).toBe("succeeded");
    expect(performance.now() - started).toBeGreaterThan(500);
    await session.close();
  },
);

test("fails and faults the transport when a Turn is idle for the timeout window", async () => {
  await adapter.close();
  adapter = new MiniMaxCodeAdapter({ ...process.env, MINIMAX_DATA_DIR: data }, launcher, {
    promptIdleTimeoutMs: 100,
  });
  const session = value(await adapter.open({ kind: "create", cwd }));
  const outputs = session.outputs[Symbol.asyncIterator]();
  value(await session.execute(start("timeout")));
  const result = await completed(outputs);
  expect(result.outcome).toMatchObject({
    status: "failed",
    error: {
      code: "unavailable",
      retryable: true,
      message: "MiniMax Code ACP request timed out",
    },
  });
  const fault = await nextMatching(
    outputs,
    (output) => output.kind === "event" && output.event.type === "session.faulted",
  );
  expect(fault).toMatchObject({
    kind: "event",
    event: {
      type: "session.faulted",
      error: { code: "unavailable", message: "MiniMax Code ACP request timed out" },
    },
  });
  await session.close();
});

test("does not restart the idle window for non-progress updates", async () => {
  await adapter.close();
  adapter = new MiniMaxCodeAdapter({ ...process.env, MINIMAX_DATA_DIR: data }, launcher, {
    promptIdleTimeoutMs: 500,
  });
  const session = value(await adapter.open({ kind: "create", cwd }));
  const outputs = session.outputs[Symbol.asyncIterator]();
  value(await session.execute(start("idle noise")));
  const result = await completed(outputs);
  expect(result.outcome).toMatchObject({
    status: "failed",
    error: { code: "unavailable", message: "MiniMax Code ACP request timed out" },
  });
  await session.close();
}, 2_500);

test("does not let a previous Turn's background Subagent updates extend the idle window", async () => {
  await adapter.close();
  adapter = new MiniMaxCodeAdapter({ ...process.env, MINIMAX_DATA_DIR: data }, launcher, {
    promptIdleTimeoutMs: 400,
  });
  const session = value(await adapter.open({ kind: "create", cwd }));
  const outputs = session.outputs[Symbol.asyncIterator]();
  value(await session.execute(start("spawn children")));
  expect((await completed(outputs)).outcome).toMatchObject({ status: "succeeded" });
  const nextTurnId = hostTurnIdSchema.parse("30000000-1111-4222-8333-444444444444");
  value(await session.execute(start("idle old delegation", nextTurnId)));
  const result = await completed(outputs);
  expect(result.outcome).toMatchObject({
    status: "failed",
    error: { code: "unavailable", message: "MiniMax Code ACP request timed out" },
  });
  expect(result.items).toContainEqual(
    expect.objectContaining({
      kind: "event",
      event: expect.objectContaining({
        type: "subagent.state.changed",
        nativeSubagentId: `mvs_${"2".repeat(32)}`,
      }),
    }),
  );
  await session.close();
}, 3_000);

test("keeps active cancellation independent of the idle timer", async () => {
  await adapter.close();
  adapter = new MiniMaxCodeAdapter({ ...process.env, MINIMAX_DATA_DIR: data }, launcher, {
    promptIdleTimeoutMs: 100,
  });
  const session = value(await adapter.open({ kind: "create", cwd }));
  const outputs = session.outputs[Symbol.asyncIterator]();
  value(await session.execute(start("idle cancel")));
  value(await session.execute({ type: "turn.cancel", turnId }));
  const result = await completed(outputs);
  expect(result.outcome.status).toBe("cancelled");
  await session.close();
}, 3_000);

test("restarts the idle window when progress resumes before the deadline", async () => {
  await adapter.close();
  adapter = new MiniMaxCodeAdapter({ ...process.env, MINIMAX_DATA_DIR: data }, launcher, {
    promptIdleTimeoutMs: 1_500,
  });
  const session = value(await adapter.open({ kind: "create", cwd }));
  const outputs = session.outputs[Symbol.asyncIterator]();
  const started = performance.now();
  value(await session.execute(start("idle resumed")));
  const result = await completed(outputs);
  expect(result.outcome.status).toBe("succeeded");
  expect(performance.now() - started).toBeGreaterThan(1_500);
  await session.close();
}, 5_000);

test.each(["owned", "foreign", "ambiguous", "unclaimed"])(
  "retains an output-free failure's identity only with unique current-process ownership (%s)",
  async (ownership) => {
    const session = value(await adapter.open({ kind: "create", cwd }));
    const outputs = session.outputs[Symbol.asyncIterator]();
    for (let i = 0; i < 2; i++) {
      value(await session.execute(start(`quota ${ownership}`)));
      const result = await completed(outputs);
      expect(result.outcome).toMatchObject({
        status: "failed",
        error: { code: "nativeFailure", message: expect.stringContaining("usage limit") },
      });
      if (ownership === "owned") {
        expect(result.nativeTurnRef?.nativeTurnKey).toBe(`quota-${i}`);
        const snapshot = value(await session.readSnapshot());
        expect(snapshot.turns[i]?.nativeTurnRef).toEqual(result.nativeTurnRef);
        expect(snapshot.turns[i]?.items).toEqual([]);
      } else {
        expect(result.nativeTurnRef).toBeUndefined();
      }
    }
  },
);

test("preserves native request failure reasons without copying credentials or RPC data", () => {
  const error = nativeError(
    new RequestError(
      -32603,
      "MiniMax Code Runtime failed: 429 usage limit; api_key=private-key Bearer private-bearer",
      {
        headers: { Authorization: "private-payload" },
      },
    ),
  );
  expect(error.message).toContain("429 usage limit");
  expect(JSON.stringify(error)).not.toMatch(/private-(?:key|bearer|payload)/u);
  expect(nativeError(new Error("private transport details")).message).toBe(
    "MiniMax Code reported a native failure",
  );
});

test("carries the captured stderr tail through the native error mapping", () => {
  const mapped = nativeError(new MiniMaxError("processExited", "boom", "last stderr lines"));
  expect(mapped.stderrTail).toBe("last stderr lines");
});

test.each([
  ["0.7.1", true],
  ["0.7.10", true],
  ["0.8.0", true],
  ["0.8.3", true],
  ["0.8.4", true],
  ["0.8.3+build.1", true],
  ["0.8.0-beta.1", true],
  ["0.9.0", true],
  ["1.0.0", true],
  ["0.7.0", false],
  ["0.8.01", false],
])("checks minimum CLI version %s", (version, supported) => {
  expect(supportsCliVersion(version)).toBe(supported);
});

test("selects advertised slash model variants and retries only a rejected empty variant", async () => {
  await writeFile(join(cwd, "slash-models"), "");
  const session = value(await adapter.open({ kind: "create", cwd }));
  expect(session.initialState.effectiveModel?.id).toBe("custom_provider:probe/org/nested-model");
  const select = async (id: string) =>
    value(await session.execute({ type: "model.select", model: { id } }));
  await select("minimax/M3");
  expect(session.initialState.resolvedModelLabel).toBe("M3");
  await select("minimax/M4");
  expect(session.initialState.resolvedModelLabel).toBe("M4");
  await writeFile(join(cwd, "reject-empty"), "");
  await select("minimax/M3");
  expect(session.initialState.resolvedModelLabel).toBe("M3 thinking");
});

test.each(
  [
    null,
    [],
    { providerId: "other", modelId: "M3" },
    { providerId: "minimax", modelId: "M4" },
    { providerId: "minimax", modelId: "M3", variant: 1 },
    { providerId: "minimax", modelId: "M3", variant: "" },
  ].map((meta) => [meta] as const),
)("rejects invalid advertised model metadata %j", (meta) => {
  const value = "minimax/M3#thinking";
  expect(
    () =>
      new Configuration([
        {
          id: "model",
          name: "Model",
          type: "select",
          currentValue: value,
          options: [{ value, name: "M3", _meta: { "minimax-code/model": meta } }],
        },
      ]),
  ).toThrowError(expect.objectContaining({ code: "protocolError" }));
});

test("accepts null top-level model metadata", () => {
  const value = "minimax/M3#thinking";
  const configuration = new Configuration([
    {
      id: "model",
      name: "Model",
      type: "select",
      currentValue: value,
      options: [{ value, name: "M3", _meta: null }],
    },
  ]);
  expect(configuration.state.effectiveModel).toEqual({ id: "minimax/M3" });
});

test("accepts null top-level prompt metadata and correlates the journal Turn", async () => {
  await writeFile(join(cwd, "turn-meta"), "null");
  const session = value(await adapter.open({ kind: "create", cwd }));
  const outputs = session.outputs[Symbol.asyncIterator]();
  value(await session.execute(start("declared turns")));
  expect(await completed(outputs)).toMatchObject({
    outcome: { status: "succeeded" },
    nativeTurnRef: { nativeTurnKey: "initial" },
  });
});

test("correlates consecutive questions within one prompt and keeps each native Turn in history", async () => {
  const session = value(await adapter.open({ kind: "create", cwd }));
  const outputs = session.outputs[Symbol.asyncIterator]();
  value(await session.execute(start("question chain")));
  for (const choice of ["a", "b"]) {
    const next = await nextMatching(outputs, (output) => output.kind === "interaction");
    if (next.kind !== "interaction") throw new Error("Expected question");
    value(
      await session.execute({
        type: "interaction.respond",
        interactionId: next.interaction.interactionId,
        response: { type: "question", answers: { choice: [choice] } },
      }),
    );
  }
  const result = await completed(outputs);
  expect(result).toMatchObject({
    outcome: { status: "succeeded" },
    nativeTurnRef: { nativeTurnKey: "answered-question chain" },
  });
  expect(
    value(await session.readSnapshot()).turns.map((turn) => turn.nativeTurnRef.nativeTurnKey),
  ).toEqual(["answered-question chain", "answered-question next", "continued"]);
});

test.each(
  [
    null,
    [],
    { turnId: "" },
    { turnId: "initial", continuationTurnIds: null },
    { turnId: "initial", continuationTurnIds: ["initial"] },
    { turnId: "initial", continuationTurnIds: [1] },
    { turnId: "initial", continuationTurnIds: ["second", "second"] },
    { turnId: "other", continuationTurnIds: ["second"] },
  ].map((meta) => [meta] as const),
)("rejects an invalid or conflicting native Turn declaration %j", async (meta) => {
  await writeFile(join(cwd, "turn-meta"), JSON.stringify({ "minimax-code/turn": meta }));
  const session = value(await adapter.open({ kind: "create", cwd }));
  const outputs = session.outputs[Symbol.asyncIterator]();
  value(await session.execute(start("declared turns")));
  const result = await completed(outputs);
  expect(result.outcome).toMatchObject({ status: "failed", error: { code: "protocolError" } });
  expect(result.nativeTurnRef).toBeUndefined();
});

test("rejects a foreign update even when every declared Turn has completed", async () => {
  await writeFile(
    join(cwd, "turn-meta"),
    JSON.stringify({
      "minimax-code/turn": { turnId: "initial", continuationTurnIds: ["continued"] },
    }),
  );
  const session = value(await adapter.open({ kind: "create", cwd }));
  const outputs = session.outputs[Symbol.asyncIterator]();
  value(await session.execute(start("foreign update")));
  const result = await completed(outputs);
  expect(result.outcome).toMatchObject({ status: "failed", error: { code: "protocolError" } });
  expect(result.nativeTurnRef).toBeUndefined();
});

test("displays the native replacement notice without claiming it as a journal message", async () => {
  const session = value(await adapter.open({ kind: "create", cwd }));
  const outputs = session.outputs[Symbol.asyncIterator]();
  value(await session.execute(start("replacement")));
  const result = await completed(outputs);
  expect(result).toMatchObject({
    outcome: { status: "succeeded" },
    nativeTurnRef: { nativeTurnKey: "initial" },
  });
  expect(result.items).toContainEqual(
    expect.objectContaining({
      event: expect.objectContaining({
        type: "item.completed",
        snapshot: expect.objectContaining({
          item: expect.objectContaining({
            type: "agentMessage",
            text: "Model replacement: requested A, served by B.",
          }),
        }),
      }),
    }),
  );
  // Deliver another notice during an idle Session RPC, after the first Turn completed.
  await writeFile(join(cwd, "late-replacement"), "");
  value(await session.execute({ type: "permissionMode.select", permissionModeId: "auto" }));
  const nextTurnId = hostTurnIdSchema.parse("10000000-1111-4222-8333-444444444444");
  value(await session.execute(start("usage snapshot", nextTurnId)));
  expect(await completed(outputs)).toMatchObject({
    turnId: nextTurnId,
    outcome: { status: "succeeded" },
    nativeTurnRef: { nativeTurnKey: "ordinary-usage snapshot" },
  });
});

test.each([
  ["busy decision", false],
  ["busy prompt", true],
])("preserves native retryability for %s", async (input, retryable) => {
  const session = value(await adapter.open({ kind: "create", cwd }));
  const outputs = session.outputs[Symbol.asyncIterator]();
  value(await session.execute(start(input)));
  expect((await completed(outputs)).outcome).toMatchObject({
    status: "failed",
    error: { code: "sessionBusy", retryable },
  });
});

test("correlates turns and reads snapshots when MINIMAX_DATA_DIR is a symlink", async () => {
  const alias = join(root, "data-link");
  await symlink(data, alias, process.platform === "win32" ? "junction" : "dir");
  const rel = `2026/01/01/12-00-00-000-session_${Buffer.from(nativeSessionId).toString("base64url")}`;
  const aliasHistory = join(alias, "v2", "sessions", rel);
  await writeFile(
    join(data, "v2", "sessions", rel, "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      layout: "v2-final-dated-session",
      sessionId: nativeSessionId,
      paths: { sessionDir: aliasHistory, messages: join(aliasHistory, "messages.jsonl") },
    }),
  );
  await adapter.close();
  adapter = await createHarnessAdapter({
    environment: { ...process.env, MINIMAX_DATA_DIR: alias },
    platform: process.platform,
    managedRemoteHost: false,
    launchCommand: launcher,
  });
  const session = value(await adapter.open({ kind: "create", cwd }));
  const outputs = session.outputs[Symbol.asyncIterator]();
  value(await session.execute(start("usage snapshot")));
  const result = await completed(outputs);
  expect(result.outcome.status).toBe("succeeded");
  expect(result.nativeTurnRef?.nativeTurnKey).toBe("ordinary-usage snapshot");
  const nativeRef = session.initialState.nativeRef;
  if (!nativeRef) throw new Error("Expected durable Session ref");
  expect(value(await adapter.readSnapshot({ nativeRef, cwd })).turns).toHaveLength(1);
  await session.close();
});
