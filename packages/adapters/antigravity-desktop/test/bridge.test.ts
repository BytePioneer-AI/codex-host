import { randomUUID } from "node:crypto";
import { cp, mkdir, rename, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import { DesktopAdapter } from "../src/plugin.js";
import { hostTurnIdSchema } from "@codexhost/shared-contracts";
import { connect, pipeName } from "../src/bridge.js";
import { dataRoot, sidecarId, transcriptPath } from "../src/paths.js";
import { serve } from "../src/sidecar.js";
import { handleStop } from "../src/stop.js";

let home: string;
let close: () => Promise<void>;
let hooks: string;
const app = randomUUID(),
  projectId = randomUUID();
const prompts: string[] = [];
const nativeCommands: string[][] = [];
beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "ch-agd-")));
  prompts.length = 0;
  nativeCommands.length = 0;
  const cfg = join(home, ".gemini", "config");
  await mkdir(join(cfg, "projects"), { recursive: true });
  hooks = join(cfg, "hooks.json");
  await writeFile(
    hooks,
    JSON.stringify({ [sidecarId]: { Stop: [{ type: "command", command: "node stop.mjs" }] } }),
  );
  await writeFile(
    join(cfg, "config.json"),
    JSON.stringify({ sidecars: { [sidecarId]: { enabled: true, projectId } } }),
  );
  await writeFile(
    join(cfg, "projects", projectId + ".json"),
    JSON.stringify({ id: projectId, sidecar: { sidecarId } }),
  );
  close = await startSidecar();
});

const requests: object[] = [];
function startSidecar(onCreate?: () => Promise<void>, onFollow?: () => Promise<void>) {
  requests.length = 0;
  return serve(
    home,
    home,
    async (args) => {
      nativeCommands.push(args);
      if (args[0] === "get-conversation-metadata")
        return { conversationMetadata: { metadata: { projectId } } };
      if (args[0] === "new-conversation") {
        prompts.push(args.at(-1)!);
        await onCreate?.();
        return { newConversation: { conversationId: app } };
      }
      if (args[0] === "send-message" && args[1] === "--as-user" && args.at(-2) === app) {
        prompts.push(args.at(-1)!);
        await onFollow?.();
        return { sendMessage: { recipientId: app } };
      }
      throw Error("Unexpected agentapi command");
    },
    [],
    async (method, body) => {
      if (method === "GetCascadeModelConfigData")
        return {
          clientModelConfigs: [
            ["helium-high", "Helium", "execute"],
            ["gemini-pro-orchestrator-neon", "Orchestrator", "orch"],
            ["opus-low", "Opus", "planner"],
            ["other", "Hidden", "unused"],
          ].map(([modelId, label, model]) => ({ modelId, label, modelOrAlias: { model } })),
          clientModelSorts: [{ groups: [{ modelLabels: ["Helium", "Orchestrator", "Opus"] }] }],
          groupedModels: {
            helium: {
              displayName: "Gemini Helium",
              supportedThinkingLevels: [{ thinkingSuffix: "high", thinkingDisplayName: "High" }],
            },
            opus: {
              displayName: "Claude Opus",
              supportedThinkingLevels: [{ thinkingSuffix: "low", thinkingDisplayName: "Low" }],
            },
          },
        };
      if (method === "GetMendelFlags")
        return {
          experimentConfig: {
            experiments: [
              {
                keyString: "orchestrator-model-roles",
                string: JSON.stringify({ orchestrators: ["opus"], executors: ["helium"] }),
              },
            ],
          },
        };
      requests.push({ method, body });
      return method === "StartCascade" ? body : {};
    },
  );
}
afterEach(async () => {
  await close();
  await rm(home, { recursive: true, force: true });
});

async function finish() {
  const file = transcriptPath(home, app);
  await mkdir(dirname(file), { recursive: true });
  const logs = prompts.flatMap((content, index) => [
    { step_index: index * 2, source: "USER_EXPLICIT", type: "USER_INPUT", content },
    {
      step_index: index * 2 + 1,
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      content: "answer " + index,
      status: "DONE",
    },
  ]);
  await writeFile(file, logs.map((row) => JSON.stringify(row)).join("\n"));
  await handleStop(home, {
    conversationId: app,
    rootConversationId: app,
    transcriptPath: file,
    hookEventName: "Stop",
    fullyIdle: true,
    terminationReason: "NO_TOOL_CALL",
  });
}

it("filters the planner menu and sends Desktop's plan and execution models in one turn", async () => {
  const client = await connect(home, home, undefined, randomUUID());
  const { rows } = await client.ping();
  expect(rows.map((r) => [r.base, r.level])).toEqual([
    ["helium", "high"],
    ["orchestrator", "opus-low"],
    ["opus", "low"],
  ]);
  const input = { cwd: home, text: "test", model: "orchestrator" };
  const signal = AbortSignal.timeout(3000);
  await expect(client.start({ ...input, planner: "helium-high" }, signal)).rejects.toThrow();
  const { conversationId: cascadeId } = await client.start(
    { ...input, planner: "opus-low" },
    signal,
  );
  expect(requests).toMatchObject([
    {
      method: "StartCascade",
      body: { cascadeId, projectEnvConfig: { projectId }, requestedModel: "orch" },
    },
    {
      method: "SendUserCascadeMessage",
      body: {
        cascadeId,
        items: [{ text: expect.stringContaining("test") }],
        cascadeConfig: {
          plannerConfig: { planModel: "planner", planExecuteConfig: { executionModel: "execute" } },
        },
        customAgentSpec: { builtinAgent: { defaultAgent: { planExecute: true } } },
      },
    },
  ]);
});

it("passes concrete IDs through both agentapi commands and rejects malformed IDs", async () => {
  const client = await connect(home, home);
  const signal = AbortSignal.timeout(3000);
  const input = { cwd: home, text: "First" };
  await expect(client.start({ ...input, model: "--bad flag" }, signal)).rejects.toMatchObject({
    code: "invalidRequest",
  });
  await client.start({ ...input, model: "gemini-4-carbon-low" }, signal);
  expect(nativeCommands.at(-1)).toContain("--model=gemini-4-carbon-low");
  await finish();
  await client.start({ ...input, conversationId: app, model: "claude-opus-5-5-low" }, signal);
  expect(nativeCommands.at(-1)?.slice(0, 4)).toEqual([
    "send-message",
    "--as-user",
    "--model=claude-opus-5-5-low",
    app,
  ]);
  await finish();
});

it("continues after a client disconnect before Stop and a Sidecar restart between turns", async () => {
  const first = await connect(home, home);
  await first.ping();
  const signal = AbortSignal.timeout(2500);
  const receipt = await first.start({ cwd: home, text: "First" }, signal);
  expect(receipt.conversationId).toBe(app);
  const next = await connect(home, home);
  const follow = { conversationId: app, cwd: home, text: "Next" };
  await expect(next.start(follow, signal)).rejects.toMatchObject({ code: "sessionBusy" });
  await finish();
  await expect(
    readFile(join(dataRoot(home), "pending", receipt.requestId + ".json")),
  ).rejects.toMatchObject({ code: "ENOENT" });
  await close();
  close = await startSidecar();
  const second = await next.start({ ...follow, model: "pro" }, signal);
  expect(nativeCommands.at(-1)?.slice(0, 4)).toEqual([
    "send-message",
    "--as-user",
    "--model=pro",
    app,
  ]);
  await finish();
  expect(await next.wait(second.requestId, signal)).toMatchObject({ reply: "answer 1" });
  expect((await next.history(app, home)).map((t) => [t.text, t.reply])).toEqual([
    ["First", "answer 0"],
    ["Next", "answer 1"],
  ]);
});

it("accepts a configured native workspace, keeps its binding and includes App-side turns", async () => {
  const dir = join(home, "second");
  await mkdir(dir);
  const id = randomUUID();
  await writeFile(
    join(home, ".gemini", "config", "projects", id + ".json"),
    JSON.stringify({
      id,
      projectResources: { resources: [{ folderUri: pathToFileURL(dir).href }] },
    }),
  );
  const client = await connect(home, dir);
  await client.ping();
  await client.start({ cwd: dir, text: "test", model: "flash" }, AbortSignal.timeout(2000));
  expect(nativeCommands[0]).toContain("--model=flash");
  await finish();
  const path = transcriptPath(home, app);
  const extra = [
    { type: "USER_INPUT", source: "USER_EXPLICIT", content: "manual", step_index: 2 },
    {
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      content: "from App",
      status: "DONE",
      step_index: 3,
    },
  ];
  await writeFile(
    path,
    (await readFile(path, "utf8")) + "\n" + extra.map((s) => JSON.stringify(s)).join("\n"),
  );
  expect((await client.history(app, dir)).map((t) => t.text)).toEqual(["test", "manual"]);
  await expect(client.history(app, home)).rejects.toMatchObject({ code: "sessionNotFound" });
});

it("publishes live tool names only for the pending request before Stop", async () => {
  const bridge = await connect(home, home);
  const signal = AbortSignal.timeout(3500);
  const receipt = await bridge.start({ cwd: home, text: "test", model: "flash_lite" }, signal);
  const file = transcriptPath(home, app);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(
    file,
    [
      { step_index: 0, type: "USER_INPUT", source: "USER_EXPLICIT", content: prompts[0] },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        status: "DONE",
        thinking: "private",
        tool_calls: [{ name: "search", args: { query: "private" } }],
      },
    ]
      .map((x) => JSON.stringify(x))
      .join("\n"),
  );
  const names: string[] = [];
  const pending = bridge.wait(receipt.requestId, signal, (name) => names.push(name));
  try {
    await expect.poll(() => names, { timeout: 1500 }).toEqual(["search"]);
  } finally {
    await finish();
    await pending;
  }
});

it("rejects a pipe request without the per-launch secret", async () => {
  const key = await readFile(join(dataRoot(home), "endpoint"), "utf8");
  const status = await new Promise<number | undefined>((resolve, reject) => {
    const req = request({ socketPath: pipeName(key), method: "POST", path: "/ping" }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on("error", reject);
    req.end("{}");
  });
  expect(status).toBe(403);
});

it("rejects a different workspace, unknown session and disabled hooks before sending", async () => {
  const wrong = await connect(home, join(home, "elsewhere"));
  await expect(wrong.ping()).rejects.toMatchObject({ code: "configurationRequired" });
  const client = await connect(home, home);
  const signal = AbortSignal.timeout(2000);
  await expect(
    client.start({ conversationId: randomUUID(), cwd: home, text: "hello" }, signal),
  ).rejects.toMatchObject({ code: "sessionNotFound" });
  await writeFile(
    hooks,
    JSON.stringify({
      [sidecarId]: { enabled: false, Stop: [{ type: "command", command: "node stop.mjs" }] },
    }),
  );
  await expect(client.start({ cwd: home, text: "blocked" }, signal)).rejects.toMatchObject({
    code: "configurationRequired",
  });
  expect(prompts).toEqual([]);
});

it("delivers a Stop even when the hook has exited before agentapi returns an ID", async () => {
  await close();
  close = await startSidecar(finish);
  const bridge = await connect(home, home);
  const signal = AbortSignal.timeout(3000);
  const first = await bridge.start({ cwd: home, text: "early" }, signal);
  expect(await bridge.history(app, home)).toMatchObject([
    { requestId: first.requestId, status: "succeeded", reply: "answer 0" },
  ]);
  expect(prompts).toHaveLength(1);
});

it("recovers an accepted first turn across an index write failure and reconnect", async () => {
  const bridge = await connect(home, home);
  const input = { cwd: home, text: "only once" };
  const turnId = randomUUID();
  const signal = AbortSignal.timeout(3000);
  const index = join(dataRoot(home), "sessions", app + ".json");
  await mkdir(index);
  const receipt = await bridge.start(input, signal, turnId);
  expect(receipt.conversationId).toBe(app);
  await finish();
  expect(await bridge.history(app, home)).toMatchObject([
    { requestId: receipt.requestId, reply: "answer 0" },
  ]);
  await rm(index, { recursive: true });
  await close();
  close = await startSidecar();
  const next = await connect(home, home);
  expect(await next.start(input, signal, turnId)).toEqual(receipt);
  expect(await next.history(app, home)).toMatchObject([{ text: input.text, reply: "answer 0" }]);
  await expect(next.start({ ...input, text: "changed" }, signal, turnId)).rejects.toMatchObject({
    code: "invalidRequest",
  });
  expect(prompts).toHaveLength(1);
  await next.start({ ...input, conversationId: app, text: "follow up" }, signal);
  await finish();
  expect((await next.history(app, home)).map((t) => t.text)).toEqual(["only once", "follow up"]);
});

it("reattaches the original Host turn if its pipe closes during native submission", async () => {
  const controller = new AbortController();
  const turnId = randomUUID();
  const input = { cwd: home, text: "once" };
  await close();
  close = await startSidecar(async () => controller.abort());
  const bridge = await connect(home, home);
  await expect(bridge.start(input, controller.signal, turnId)).rejects.toThrow();
  await close();
  close = await startSidecar();
  await finish();
  const next = await connect(home, home);
  const signal = AbortSignal.timeout(3000);
  const receipt = await next.start(input, signal, turnId);
  expect(prompts).toHaveLength(1);
  expect(await next.wait(receipt.requestId, signal)).toMatchObject({ reply: "answer 0" });
});

it("allows correcting a rejected request and reserves a concurrent first turn once", async () => {
  const client = await connect(home, home);
  const signal = AbortSignal.timeout(3000);
  const turnId = randomUUID();
  const input = { cwd: home, text: "race" };
  await expect(
    client.start({ ...input, model: "--bad flag" }, signal, turnId),
  ).rejects.toMatchObject({
    code: "invalidRequest",
  });
  const [a, b] = await Promise.all([
    client.start(input, signal, turnId),
    client.start(input, signal, turnId),
  ]);
  expect(a).toEqual(b);
  expect(prompts).toHaveLength(1);
});

function indexNativeConversation() {
  const title = nativeCommands
    .at(-1)!
    .find((arg) => arg.startsWith("--title="))!
    .slice(8);
  const db = new DatabaseSync(join(home, ".gemini", "antigravity", "conversation_summaries.db"));
  try {
    db.exec(
      "CREATE TABLE conversation_summaries (conversation_id TEXT, project_id TEXT, title TEXT, parent_conversation_id TEXT, killed INTEGER)",
    );
    const insert = db.prepare("INSERT INTO conversation_summaries VALUES(?,?,?,NULL,0)");
    insert.run(app, projectId, title);
    insert.run(randomUUID(), randomUUID(), title);
  } finally {
    db.close();
  }
}

it("reports an unconfirmed submission without replaying or waiting on a stopped writer", async () => {
  await close();
  close = await startSidecar(async () => {
    throw Error("transport lost");
  });
  const client = await connect(home, home);
  const signal = AbortSignal.timeout(1700);
  const turnId = randomUUID();
  const input = { cwd: home, text: "may have arrived" };
  await expect(client.start(input, signal, turnId)).rejects.toThrow(/unconfirmed/iu);
  await expect(client.start(input, signal, turnId)).rejects.toThrow(/unconfirmed/iu);
  expect(prompts).toHaveLength(1);
  // The App writes its index and sends Stop after both callers have left.
  indexNativeConversation();
  await finish();
  const reopened = await connect(home, home);
  expect(await reopened.history(app, home)).toMatchObject([
    { text: input.text, status: "succeeded", reply: "answer 0" },
  ]);
  expect(prompts).toHaveLength(1);
});

it("consumes an early Stop on recovery if the Sidecar exited at the acceptance boundary", async () => {
  const root = dataRoot(home);
  const saved = join(home, "before-acceptance");
  await close();
  close = await startSidecar(async () => {
    await finish();
    await cp(join(root, "pending"), saved, { recursive: true });
  });
  const signal = AbortSignal.timeout(3000);
  const client = await connect(home, home);
  const turnId = randomUUID();
  const input = { cwd: home, text: "early and disconnected" };
  const receipt = await client.start(input, signal, turnId);
  await close();
  // Keep the committed submission, discard every later write from the stopped process.
  await rm(join(root, "completed", receipt.requestId + ".json"));
  await rm(join(root, "sessions", app + ".json"));
  await cp(saved, join(root, "pending"), { recursive: true });
  close = await startSidecar();
  const other = await connect(home, home);
  expect(await other.start(input, signal, turnId)).toEqual(receipt);
  expect(await other.history(app, home)).toMatchObject([
    { requestId: receipt.requestId, reply: "answer 0" },
  ]);
  expect(prompts).toHaveLength(1);
});

it("keeps the original Host identity when the session closes during native acceptance", async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await close();
  close = await startSidecar(async () => {
    started.resolve();
    await release.promise;
  });
  const adapter = new DesktopAdapter({
    environment: { USERPROFILE: home },
    platform: "win32",
    managedRemoteHost: false,
  });
  const opened = await adapter.open({
    kind: "create",
    cwd: home,
    environment: { CODEXHOST_THREAD_ID: randomUUID() },
  });
  if (!opened.ok) throw Error(opened.error.message);
  const session = opened.value;
  const turnId = hostTurnIdSchema.parse(randomUUID());
  const task = session.execute({
    type: "turn.start",
    turnId,
    input: [{ type: "text", text: "during close" }],
  });
  await started.promise;
  const closing = session.close();
  release.resolve();
  const sent = await task;
  await closing;
  expect(sent).toMatchObject({ ok: true, value: { turnId } });
  const events = [];
  for await (const out of session.outputs) if (out.kind === "event") events.push(out.event);
  const nativeRef = { nativeSessionId: app, harnessId: "antigravity-desktop", formatVersion: 1 };
  expect(events).toMatchObject([
    { type: "turn.started", turnId },
    { type: "session.state.changed", state: { nativeRef } },
    {
      type: "turn.completed",
      turnId,
      nativeTurnRef: { nativeSessionId: app, nativeTurnKey: expect.any(String) },
    },
  ]);
  await finish();
  const snapshot = await adapter.readSnapshot({
    nativeRef: { ...nativeRef, harnessId: adapter.harnessId, formatVersion: 1 },
    cwd: home,
  });
  expect(snapshot).toMatchObject({
    ok: true,
    value: { turns: [{ input: [{ text: "during close" }], outcome: { status: "succeeded" } }] },
  });
  expect(prompts).toHaveLength(1);
  await adapter.close();
});

it("recovers native acceptance before the ID commit using only a unique project and marker", async () => {
  await close();
  close = await startSidecar(async () => {
    await finish();
    indexNativeConversation();
    throw Error("accepted but acknowledgement lost");
  });
  const signal = AbortSignal.timeout(3000);
  const input = { cwd: home, text: "recover me" };
  const turnId = randomUUID();
  const client = await connect(home, home);
  const result = await client.start(input, signal, turnId);
  expect(result.conversationId).toBe(app);
  expect(await client.wait(result.requestId, signal)).toMatchObject({ reply: "answer 0" });
  expect(await client.start(input, signal, turnId)).toEqual(result);
  expect(prompts).toHaveLength(1);
});

it("keeps accepted follow-ups authoritative over a stale session index after restart", async () => {
  const client = await connect(home, home);
  const signal = AbortSignal.timeout(4000);
  await client.start({ cwd: home, text: "first" }, signal);
  await finish();
  await close();
  const index = join(dataRoot(home), "sessions", app + ".json");
  close = await startSidecar(undefined, async () => {
    await rename(index, index + ".saved");
    await mkdir(index);
  });
  const input = { conversationId: app, cwd: home, text: "second" };
  const turnId = randomUUID();
  const second = await client.start(input, signal, turnId);
  await close();
  await rm(index, { recursive: true });
  await rename(index + ".saved", index);
  close = await startSidecar();
  const resumed = await connect(home, home);
  expect(await resumed.start(input, signal, turnId)).toEqual(second);
  await expect(resumed.start({ ...input, text: "overlap" }, signal)).rejects.toMatchObject({
    code: "sessionBusy",
  });
  await expect(resumed.history(app, home)).rejects.toMatchObject({ code: "sessionBusy" });
  await finish();
  expect(await resumed.wait(second.requestId, signal)).toMatchObject({ reply: "answer 1" });
  await resumed.start({ ...input, text: "third" }, signal);
  await finish();
  expect(prompts).toHaveLength(3);
  await rm(transcriptPath(home, app));
  expect((await resumed.history(app, home)).map((t) => t.text)).toEqual([
    "first",
    "second",
    "third",
  ]);
});

it("reattaches the same Host thread after restart without reusing a failed turn ID", async () => {
  const adapter = new DesktopAdapter({
    environment: { USERPROFILE: home },
    platform: "win32",
    managedRemoteHost: false,
  });
  const environment = { CODEXHOST_THREAD_ID: randomUUID() };
  const options = { kind: "create" as const, cwd: home, environment, model: { id: "helium" } };
  const client = await connect(home, home, undefined, environment.CODEXHOST_THREAD_ID);
  const input = { cwd: home, text: "original", model: "helium-high" };
  const originalTurn = randomUUID();
  const controller = new AbortController();
  await close();
  close = await startSidecar(async () => controller.abort());
  await expect(client.start(input, controller.signal, originalTurn)).rejects.toThrow();
  await close();
  close = await startSidecar();
  await finish();
  const opened = await adapter.open(options);
  if (!opened.ok) throw Error(opened.error.message);
  expect(opened.value.initialState.nativeRef?.nativeSessionId).toBe(app);
  expect(await opened.value.readSnapshot()).toMatchObject({
    ok: true,
    value: { turns: [{ input: [{ text: "original" }] }] },
  });
  const retry = await opened.value.execute({
    type: "turn.start",
    turnId: hostTurnIdSchema.parse(originalTurn),
    input: [{ type: "text", text: input.text }],
  });
  expect(retry.ok).toBe(true);
  const another = await adapter.open({
    ...options,
    environment: { CODEXHOST_THREAD_ID: randomUUID() },
  });
  if (!another.ok) throw Error(another.error.message);
  expect(another.value.initialState.nativeRef).toBeUndefined();
  expect(prompts).toHaveLength(1);
  await adapter.close();
});

it("allows another message after a planner is rejected before any native follow-up", async () => {
  const client = await connect(home, home);
  const signal = AbortSignal.timeout(3000);
  await client.start({ cwd: home, text: "first" }, signal);
  await finish();
  const next = { cwd: home, conversationId: app, text: "another" };
  await expect(
    client.start({ ...next, model: "orchestrator", planner: "obsolete" }, signal),
  ).rejects.toThrow();
  const receipt = await client.start(next, signal);
  await finish();
  expect(await client.wait(receipt.requestId, signal)).toMatchObject({ reply: "answer 1" });
  expect(prompts).toHaveLength(2);
});
