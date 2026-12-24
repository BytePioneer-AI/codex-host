import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  cp,
  copyFile,
  mkdir,
  rename,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import type * as FileSystem from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { DesktopAdapter } from "../src/plugin.js";
import {
  accountCreditsSnapshotSchema,
  harnessModelRefSchema,
  harnessThinkingOptionIdSchema,
  hostTurnIdSchema,
} from "@codexhost/shared-contracts";
import { connect, pipeName, type PendingQuestion } from "../src/bridge.js";
import { dataRoot, sidecarId, transcriptPath } from "../src/paths.js";
import { nativeApi, serve } from "../src/sidecar.js";
import { bridgeError, harnessId, projectTurn } from "../src/session.js";
import { localHub } from "../src/desktop-hub.js";
import { submission } from "../src/submission.js";
import { handleStop } from "../src/stop.js";

// Simulate a Windows reader holding the registration open across an atomic replace.
const locked = vi.hoisted(() => ({ directory: "", errors: [] as string[] }));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof FileSystem>();
  return {
    ...fs,
    async rename(from: string, to: string) {
      const code =
        locked.errors.length && dirname(to) === locked.directory && locked.errors.shift();
      if (code) throw Object.assign(new Error("Locked registration"), { code });
      return fs.rename(from, to);
    },
  };
});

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
const exampleSkill = {
  name: "explain",
  definitionPath: "/demo/explain/SKILL.md",
  type: "SLASH_COMMAND_TYPE_SKILL",
};
const workspaceUris = ["file:///C:/demo%20project", "file:///D:/second"];
const legacyUri = "file:///C:/legacy";
function startSidecar(
  onCreate?: () => Promise<void>,
  onFollow?: () => Promise<void>,
  send?: Awaited<ReturnType<typeof localHub>>,
  executor = "helium",
  retired = false,
) {
  requests.length = 0;
  return serve(
    home,
    home,
    async (args) => {
      nativeCommands.push(args);
      if (args[0] === "get-conversation-metadata") {
        const metadata = {
          projectId,
          workspaceUris:
            args[1] === app ? [] : [...workspaceUris, "file://server/share", "remote://other"],
          workspaces: [{ workspaceFolderAbsoluteUri: legacyUri }],
        };
        return { conversationMetadata: { metadata } };
      }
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
      if (method === "GetAvailableModels")
        return {
          response: {
            defaultAgentModelId: "opus-low",
            tieredModelIds: {
              flashLite: ["lite-id"],
              flash: ["old", "flash-id", "opus-low"],
              pro: ["opus-low"],
            },
            models: {
              old: { model: "disabled", disabled: true },
              "lite-id": { model: "lite" },
              "flash-id": { model: "flash-model" },
              "opus-low": { model: "planner" },
              "gemini-pro-orchestrator": { model: "classic-orch", disabled: retired },
              "replacement-orch": { model: "new-orch" },
            },
            deprecatedModelIds: {
              "gemini-pro-orchestrator": { newModelId: "replacement-orch" },
            },
          },
        };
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
                string: JSON.stringify({ orchestrators: ["opus"], executors: [executor] }),
              },
            ],
          },
        };
      if (
        (method === "SendUserCascadeMessage" ||
          method === "CancelCascadeInvocation" ||
          method === "GetAllCascadeTrajectories" ||
          method === "HandleCascadeUserInteraction" ||
          method === "GetSlashCommands") &&
        send
      )
        return send(method, body);
      requests.push({ method, body });
      if (method === "GetSlashCommands") return { commands: [{ info: exampleSkill }] };
      if (method === "StartCascade") await onCreate?.();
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

it("sends an authorized Skill as a native command on creation and follow-up", async () => {
  const client = await connect(home, home, undefined, randomUUID());
  const signal = AbortSignal.timeout(5000);
  const text = '[$explain](/demo/explain/SKILL.md "Read this skill") hello';
  const first = await client.start({ cwd: home, model: "helium-high", text }, signal);
  const { conversationId: cascadeId, requestId } = first;
  const items = [
    { item: { slashCommand: { info: exampleSkill, argumentValues: {} } } },
    { text: " hello\n\n[codexhost:" + requestId + "]" },
  ];
  expect(requests).toMatchObject([
    { method: "GetSlashCommands", body: { projectId, workspaceUris: [] } },
    { method: "StartCascade", body: { cascadeId, requestedModel: "execute" } },
    {
      method: "SendUserCascadeMessage",
      body: { cascadeId, items, cascadeConfig: { plannerConfig: { planModel: "execute" } } },
    },
  ]);
  const file = transcriptPath(home, cascadeId);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(
    file,
    [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "/explain hello\n\n[codexhost:" + requestId + "]",
      },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        status: "DONE",
        content: "First",
      },
    ]
      .map((row) => JSON.stringify(row))
      .join("\n"),
  );
  await handleStop(home, {
    conversationId: cascadeId,
    rootConversationId: cascadeId,
    transcriptPath: file,
    hookEventName: "Stop",
    fullyIdle: true,
    terminationReason: "NO_TOOL_CALL",
  });
  expect(await client.history(cascadeId, home)).toMatchObject([{ text, reply: "First" }]);
  await client.start(
    { cwd: home, conversationId: cascadeId, model: "orchestrator", planner: "opus-low", text },
    signal,
  );
  expect(requests.slice(3)).toMatchObject([
    { method: "GetSlashCommands", body: { cascadeId, workspaceUris } },
    {
      method: "SendUserCascadeMessage",
      body: {
        cascadeId,
        items: [items[0], { text: expect.stringContaining(" hello") }],
        cascadeConfig: { plannerConfig: { planModel: "planner" } },
      },
    },
  ]);
});

it("restores the original imported Skill prompt after Stop precedes the ID commit", async () => {
  const requestId = randomUUID();
  const text = '[$explain](/demo/explain/SKILL.md "Read this skill") hello';
  const input = { cwd: home, text, conversationId: app, imported: true };
  const entry = submission(home, input, randomUUID());
  const writer = await entry.reserve(requestId, projectId, 2, 0);
  await writer.dispatch();
  // An imported conversation already has native history before its first Host turn.
  prompts.push("native", "/explain hello\n\n[codexhost:" + requestId + "]");
  await finish();
  const imported = await connect(home, home, app);
  const history = async () => (await imported.history(app, home)).at(-1);
  const file = join(dataRoot(home), "completed", requestId + ".json");
  const receipt = { requestId, conversationId: app, status: "succeeded", reply: "finished" };
  await writeFile(file, JSON.stringify({ ...receipt, conversationId: randomUUID() }));
  expect(await history()).toMatchObject({ text: "/explain hello", reply: "answer 1" });
  await writeFile(file, JSON.stringify(receipt));
  expect(await history()).toMatchObject({ requestId, text, reply: "finished" });
});

it.each([
  [undefined, "flash-model"],
  ["flash", "flash-model"],
  ["flash_lite", "lite"],
  ["pro", "planner"],
  ["gemini-pro-orchestrator", "classic-orch"],
  ["gemini-pro-orchestrator", "new-orch"],
  ["gemini-pro-orchestrator-neon", "orch"],
])(
  "keeps agentapi model %s (%s) when creating a conversation with a Skill",
  async (model, expected) => {
    if (expected === "new-orch") {
      await close();
      close = await startSidecar(undefined, undefined, undefined, "helium", true);
    }
    const client = await connect(home, home);
    const text = '[$explain](/demo/explain/SKILL.md "Read this skill")';
    const { conversationId: cascadeId } = await client.start(
      { cwd: home, text, ...(model ? { model } : {}) },
      AbortSignal.timeout(3000),
    );
    expect(requests).toMatchObject([
      {
        method: "GetSlashCommands",
        body: { cascadeConfig: { plannerConfig: { planModel: expected } } },
      },
      { method: "StartCascade", body: { cascadeId, requestedModel: expected } },
      {
        method: "SendUserCascadeMessage",
        body: {
          cascadeId,
          items: [{ item: { slashCommand: { info: exampleSkill } } }, { text: expect.any(String) }],
          cascadeConfig: { plannerConfig: { planModel: expected } },
        },
      },
    ]);
  },
);

it("keeps the conversation model for a default Skill follow-up", async () => {
  const client = await connect(home, home);
  const signal = AbortSignal.timeout(3000);
  await client.start({ cwd: home, text: "first", model: "pro" }, signal);
  await finish();
  await client.start(
    {
      cwd: home,
      conversationId: app,
      text: '[$explain](/demo/explain/SKILL.md "Read this skill")',
    },
    signal,
  );
  expect(requests).toMatchObject([
    { method: "GetSlashCommands", body: { cascadeId: app, workspaceUris: [legacyUri] } },
    { method: "SendUserCascadeMessage", body: { cascadeId: app } },
  ]);
  for (const request of requests)
    expect(request).not.toHaveProperty("body.cascadeConfig.plannerConfig.planModel");
});

it("keeps agentapi available without a Hub menu and refreshes when it returns", async () => {
  await close();
  let available = false;
  close = await serve(
    home,
    home,
    async (args) => {
      if (args[0] === "get-conversation-metadata")
        return { conversationMetadata: { metadata: { projectId } } };
      nativeCommands.push(args);
      prompts.push(args.at(-1)!);
      return args[0] === "new-conversation"
        ? { newConversation: { conversationId: app } }
        : { sendMessage: { recipientId: app } };
    },
    [],
    async () => {
      if (!available) throw Error("Menu offline");
      return { clientModelConfigs: [{ modelId: "helium", label: "Helium" }] };
    },
  );
  const adapter = new DesktopAdapter({
    environment: { USERPROFILE: home },
    platform: "win32",
    managedRemoteHost: false,
  });
  try {
    const inspection = await adapter.inspect({ cwd: home });
    expect(inspection).toMatchObject({
      status: "ready",
      catalog: { partial: true, models: [{ ref: { id: "default" } }] },
    });
    const create = { kind: "create", cwd: home } as const;
    const offline = { ok: false, error: { code: "unavailable", retryable: true } };
    expect(await adapter.open({ ...create, model: { id: "orchestrator" } })).toMatchObject(offline);
    expect(
      await adapter.open({
        kind: "resume",
        cwd: home,
        nativeRef: { nativeSessionId: app, harnessId: adapter.harnessId, formatVersion: 1 },
        model: { id: "orchestrator" },
        thinkingOptionId: harnessThinkingOptionIdSchema.parse("opus-low"),
      }),
    ).toMatchObject(offline);
    const opened = await adapter.open(create);
    if (!opened.ok) throw new Error(opened.error.message);
    expect(opened.value.initialState.effectiveModel).toEqual({ id: "default" });
    const client = await connect(home, home);
    const signal = AbortSignal.timeout(4000);
    await expect(
      client.start(
        { cwd: home, text: '[$explain](/demo/explain/SKILL.md "Read this skill")' },
        signal,
      ),
    ).rejects.toThrow();
    expect(prompts).toEqual([]);
    for (const target of [{}, { conversationId: app }]) {
      const receipt = await client.start({ cwd: home, text: "chat", ...target }, signal);
      await finish();
      expect(await client.wait(receipt.requestId, signal)).toMatchObject({ status: "succeeded" });
    }
    expect(nativeCommands.map((args) => args[0])).toEqual(["new-conversation", "send-message"]);
    expect(nativeCommands.flat().some((arg) => arg.startsWith("--model="))).toBe(false);
    available = true;
    const restored = await adapter.inspect({ cwd: home });
    expect(restored).toMatchObject({
      status: "ready",
      catalog: { models: [{ ref: { id: "helium" } }] },
    });
    expect(restored).not.toHaveProperty("catalog.partial");
    const saved = opened.value.initialState.effectiveModel!;
    expect(adapter.canRestoreUnlistedModel(saved)).toBe(true);
    expect(adapter.canRestoreUnlistedModel({ ...saved, serviceTier: "priority" })).toBe(false);
    expect(adapter.canRestoreUnlistedModel(harnessModelRefSchema.parse({ id: "unknown" }))).toBe(
      false,
    );
    const resumed = await adapter.open({
      kind: "resume",
      cwd: home,
      nativeRef: { nativeSessionId: app, harnessId: adapter.harnessId, formatVersion: 1 },
      model: saved,
    });
    if (!resumed.ok) throw Error(resumed.error.message);
    expect(resumed.value.initialState.effectiveModel).toEqual(saved);
    const sent = await resumed.value.execute({
      type: "turn.start",
      turnId: hostTurnIdSchema.parse(randomUUID()),
      input: [{ type: "text", text: "inherit" }],
    });
    expect(sent.ok).toBe(true);
    await finish();
    expect(nativeCommands.at(-1)).toEqual([
      "send-message",
      "--as-user",
      app,
      expect.stringContaining("inherit"),
    ]);
  } finally {
    await adapter.close();
  }
});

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
  expect(await readdir(join(dataRoot(home), "unpaired"))).toEqual([]);
});

it("keeps the Orchestrator but uses one agent when both roles share a model", async () => {
  await close();
  close = await startSidecar(undefined, undefined, undefined, "opus");
  const client = await connect(home, home);
  const { conversationId: cascadeId } = await client.start(
    { cwd: home, text: "test", model: "orchestrator", planner: "opus-low" },
    AbortSignal.timeout(3000),
  );
  expect(requests).toMatchObject([
    { method: "StartCascade", body: { cascadeId, requestedModel: "orch" } },
    {
      method: "SendUserCascadeMessage",
      body: {
        cascadeId,
        cascadeConfig: { plannerConfig: { planModel: "planner" } },
        customAgentSpec: { builtinAgent: { defaultAgent: { planExecute: false } } },
      },
    },
  ]);
  expect(requests[1]).not.toHaveProperty("body.cascadeConfig.plannerConfig.planExecuteConfig");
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
  const next = await client.start(
    { ...input, text: "--model=quoted body", conversationId: app, model: "claude-opus-5-5-low" },
    signal,
  );
  expect(nativeCommands.at(-1)?.slice(0, 4)).toEqual([
    "send-message",
    "--as-user",
    "--model=claude-opus-5-5-low",
    app,
  ]);
  expect(nativeCommands.at(-1)?.slice(4)).toEqual([
    "--model=quoted body\n\n[codexhost:" + next.requestId + "]",
  ]);
  await finish();
});

it("continues after a client disconnect before Stop and a Sidecar restart between turns", async () => {
  const first = await connect(home, home);
  await first.ping();
  const signal = AbortSignal.timeout(2500);
  const text =
    "Explain this log\n<USER_REQUEST>hi</USER_REQUEST>\n<ADDITIONAL_METADATA>example</ADDITIONAL_METADATA>";
  const receipt = await first.start({ cwd: home, text }, signal);
  expect(receipt.conversationId).toBe(app);
  const next = await connect(home, home);
  const follow = { conversationId: app, cwd: home, text: "Next" };
  await expect(next.start(follow, signal)).rejects.toMatchObject({ code: "sessionBusy" });
  const sent = prompts[0];
  expect(sent).toBe(text + "\n\n[codexhost:" + receipt.requestId + "]");
  prompts[0] =
    "<USER_REQUEST>\n" +
    sent +
    "\n</USER_REQUEST>\n<ADDITIONAL_METADATA>outer</ADDITIONAL_METADATA>";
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
  expect(await next.history(app, home)).toMatchObject([
    { requestId: receipt.requestId, text, reply: "answer 0" },
    { requestId: second.requestId, text: "Next", reply: "answer 1" },
  ]);
});

it("retains App history across a clipped prefix without resurrecting a reverted turn", async () => {
  const client = await connect(home, home);
  const signal = AbortSignal.timeout(5000);
  const first = await client.start({ cwd: home, text: "first" }, signal);
  await finish();
  const last = await client.start({ conversationId: app, cwd: home, text: "last" }, signal);
  await finish();
  const input = { type: "USER_INPUT", source: "USER_EXPLICIT" };
  const done = { type: "PLANNER_RESPONSE", source: "MODEL", status: "DONE" };
  const manual = [
    { ...input, content: "manual" },
    { ...done, content: "manual reply" },
  ];
  const save = (start: number, rows: object[]) =>
    writeFile(
      transcriptPath(home, app),
      rows.map((s, i) => JSON.stringify({ ...s, step_index: start + i })).join("\n"),
    );
  await save(2, [
    ...manual,
    { ...input, content: "expanded\n\n[codexhost:" + last.requestId + "]" },
    { ...done, tool_calls: [{ name: "search" }], input_tokens: 4, output_tokens: 2 },
    { ...done, content: "native answer", input_tokens: 6, output_tokens: 3 },
  ]);
  // The final tool log and Stop can arrive together between polls.
  const tools: string[] = [];
  await client.wait(last.requestId, signal, (name) => tools.push(name));
  expect(tools).toEqual(["search"]);
  const previous = { requestId: first.requestId, text: "first", reply: "answer 0" };
  const extra = { requestId: "step-2", text: "manual", reply: "manual reply" };
  expect.soft(await client.history(app, home, "align")).toMatchObject([
    previous,
    extra,
    {
      requestId: last.requestId,
      text: "last",
      reply: "answer 1",
      tools: ["search"],
      requests: [
        { requestId: last.requestId + "/0", inputTokens: 4, outputTokens: 2 },
        { requestId: last.requestId + "/1", inputTokens: 6, outputTokens: 3 },
      ],
    },
  ]);

  await save(0, [
    { ...input, content: prompts[0] },
    { ...done, content: "first reply" },
    ...manual,
  ]);
  expect.soft(await client.history(app, home, "align")).toMatchObject([previous, extra]);

  // An apparent step zero does not prove the missing initial request was reverted.
  await save(0, [...manual, { ...input, content: prompts[1] }, { ...done, content: "last reply" }]);
  await expect(client.history(app, home, "align")).rejects.toMatchObject({ code: "sessionBusy" });

  // Stop also recognizes a lone marker and a single newline after the user text.
  await save(0, [
    { ...input, content: "[codexhost:" + first.requestId + "]" },
    { ...done, content: "first reply" },
    ...manual,
    { ...input, content: "expanded\n[codexhost:" + last.requestId + "]" },
    { ...done, content: "last reply" },
  ]);
  expect(await client.history(app, home, "align")).toMatchObject([
    previous,
    extra,
    { requestId: last.requestId, text: "last", reply: "answer 1" },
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
        type: "SYSTEM_MESSAGE",
        source: "SYSTEM_SDK",
        status: "DONE",
        content: "Remember to lint",
      },
      {
        step_index: 2,
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        status: "DONE",
        thinking: "private",
        tool_calls: [{ id: "one", name: "search", args: { query: "private" } }],
      },
      {
        step_index: 2,
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        status: "DONE",
        tool_calls: [
          { id: "one", name: "search" },
          { id: "two", name: "search" },
        ],
      },
    ]
      .map((x) => JSON.stringify(x))
      .join("\n"),
  );
  const names: string[] = [];
  const pending = bridge.wait(receipt.requestId, signal, (name) => names.push(name));
  try {
    await expect.poll(() => names, { timeout: 1500 }).toEqual(["search", "search"]);
    const large = { type: "TOOL_RESULT", content: "工具".repeat(180_000) };
    const planner = { type: "PLANNER_RESPONSE", source: "MODEL" };
    const update = [
      { ...large, step_index: 3 },
      { ...planner, step_index: 4, tool_calls: [{ name: "读取" }] },
      { type: "USER_INPUT", source: "USER_EXPLICIT", step_index: 5, content: "next request" },
      { ...large, step_index: 6 },
      { ...planner, step_index: 7, tool_calls: [{ name: "unrelated" }] },
      { type: "USER_INPUT", source: "USER_EXPLICIT", step_index: 8, content: prompts[0] },
      { ...planner, step_index: 9, tool_calls: [{ name: "quoted" }] },
    ];
    await writeFile(file, "\r\n" + update.map((row) => JSON.stringify(row)).join("\r\n"), {
      flag: "a",
    });
    await expect.poll(() => names, { timeout: 1500 }).toContain("读取");
  } finally {
    await finish();
    await pending;
  }
  expect(names).toEqual(["search", "search", "读取"]);
});

it("projects the same report and follow-up on live Stop and reconnect", async () => {
  const bridge = await connect(home, home);
  const signal = AbortSignal.timeout(4000);
  const receipt = await bridge.start({ cwd: home, text: "test", model: "flash_lite" }, signal);
  const file = transcriptPath(home, app);
  await mkdir(dirname(file), { recursive: true });
  const sender = app + "/task-1";
  const planner = { type: "PLANNER_RESPONSE", source: "MODEL", created_at: "2026-01-01T00:00:01Z" };
  const rows = [
    { type: "USER_INPUT", source: "USER_EXPLICIT", content: prompts[0] },
    {
      type: "GENERIC",
      source: "MODEL",
      status: "RUNNING",
      content: "Tool is running as a background task with task id: " + sender,
    },
    { ...planner, content: "report", thinking: "private" },
    {
      type: "SYSTEM_MESSAGE",
      source: "SYSTEM",
      content:
        "[Message] timestamp=2026-01-01T00:00:02Z sender=" +
        sender +
        ' priority=MESSAGE_PRIORITY_HIGH content=Task id "' +
        sender +
        '" finished with result:\nprivate',
    },
    { ...planner, content: "superseded", created_at: "2026-01-01T00:00:03Z" },
    { ...planner, step_index: 4, content: "verified", created_at: "2026-01-01T00:00:03Z" },
  ];
  await writeFile(
    file,
    rows
      .map((row, step_index) => JSON.stringify({ step_index, status: "DONE", ...row }))
      .join("\n"),
  );
  await handleStop(home, {
    conversationId: app,
    rootConversationId: app,
    transcriptPath: file,
    hookEventName: "Stop",
    fullyIdle: true,
    terminationReason: "NO_TOOL_CALL",
  });
  const ref = { harnessId, nativeSessionId: app, formatVersion: 1 };
  const live = projectTurn(ref, await bridge.wait(receipt.requestId, signal));
  expect(live.items).toMatchObject([
    { item: { itemId: receipt.requestId, phase: "final_answer", text: "report\n\nverified" } },
  ]);
  const [saved] = await (await connect(home, home)).history(app, home);
  expect(projectTurn(ref, saved!)).toEqual(live);
});

it("extends a live turn on task progress and reconciles a late Stop after an idle timeout", async () => {
  const client = await connect(home, home);
  const signal = AbortSignal.timeout(6000);
  const input = { cwd: home, text: "test", model: "flash_lite" };
  const first = await client.start(input, signal);
  const file = transcriptPath(home, app);
  await mkdir(dirname(file), { recursive: true });
  const rows = [
    { type: "USER_INPUT", source: "USER_EXPLICIT", content: prompts[0] },
    {
      type: "SYSTEM_MESSAGE",
      source: "SYSTEM",
      content: `[Message] timestamp=2026-01-01T01:02:03Z sender=${app}/task-4 priority=MESSAGE_PRIORITY_HIGH content=Background command is still running after 1200s: example`,
    },
    ...["first", "second", "third"].map((name) => ({
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      tool_calls: [{ name }],
    })),
  ];
  const log = (n: number) =>
    rows
      .slice(0, n)
      .map((row, i) => JSON.stringify({ step_index: i + 1, status: "DONE", ...row }))
      .join("\n");
  const prefix = JSON.stringify({ step_index: 0, type: "TOOL_RESULT", content: "a".repeat(4096) });
  await writeFile(file, prefix + "\n" + log(3));
  const names: string[] = [];
  let now = Date.now();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  const abort = new AbortController();
  const wait = client
    .wait(first.requestId, AbortSignal.any([signal, abort.signal]), (name) => names.push(name))
    .catch((cause: unknown) => cause);
  try {
    await expect.poll(() => names, { timeout: 1200 }).toEqual(["first"]);
    now += 20 * 60_000;
    // The writer trims the prefix and keeps the original request and first tool.
    await writeFile(file, log(4));
    await expect.poll(() => names, { timeout: 1200 }).toEqual(["first", "second"]);
    now += 15 * 60_000;
    await writeFile(file + ".new", log(5));
    await rename(file + ".new", file);
    await expect.poll(() => names, { timeout: 1200 }).toEqual(["first", "second", "third"]);
    // An in-place rewrite with the same suffix must not inherit the previous match.
    const other = { ...rows.at(-1), step_index: 6, tool_calls: [{ name: "unrelated" }] };
    await writeFile(
      file,
      log(5).replace(first.requestId, randomUUID()) + "\n" + JSON.stringify(other),
    );
    now += 31 * 60_000;
    expect(await wait).toMatchObject({ code: "unavailable", waitExpired: true });
    expect(names).toEqual(["first", "second", "third"]);
  } finally {
    abort.abort();
    await wait;
    clock.mockRestore();
  }
  const follow = { ...input, conversationId: app };
  await expect(client.start(follow, signal)).rejects.toMatchObject({
    code: "sessionBusy",
    message: expect.stringMatching(/check.*Antigravity Desktop.*reopen/i),
  });
  await finish();
  expect(await client.history(app, home)).toMatchObject([
    { requestId: first.requestId, reply: "answer 0" },
  ]);
  const next = await client.start(follow, signal);
  await finish();
  expect((await client.wait(next.requestId, signal)).reply).toBe("answer 1");
  expect(prompts).toHaveLength(2);
});

async function checkNativeQuestion(hint: boolean, interrupt = false) {
  await close();
  const trajectoryId = randomUUID();
  const stepIndex = 3;
  const waiting = {
    stepIndex,
    step: {
      type: "CORTEX_STEP_TYPE_GENERIC",
      status: "CORTEX_STEP_STATUS_WAITING",
      metadata: {
        toolCall: { name: "ask_question" },
        sourceTrajectoryStepInfo: { cascadeId: app, trajectoryId, stepIndex },
      },
      requestedInteraction: {
        askQuestion: {
          questions: [
            {
              question: "Pick",
              options: [
                { id: "1", text: "A" },
                { id: "2", text: "B" },
              ],
            },
          ],
        },
      },
    },
  };
  const summary = {
    trajectoryId,
    status: "CASCADE_RUN_STATUS_RUNNING",
    stepCount: 4,
    trajectoryMetadata: { rootConversationId: app },
    lastUserInputStepIndex: 1,
    waitingSteps: [waiting],
  };
  const reading = Promise.withResolvers<void>();
  const stopping = Promise.withResolvers<void>();
  const allowStop = Promise.withResolvers<void>();
  const stillWaiting = Promise.withResolvers<void>();
  let afterDeadline = false;
  close = await startSidecar(undefined, undefined, async (method, body) => {
    if (method === "GetAllCascadeTrajectories") {
      if (interrupt) {
        reading.resolve();
        await stopping.promise;
      }
      if (afterDeadline) stillWaiting.resolve();
      return { trajectorySummaries: { [app]: summary } };
    }
    if (interrupt && method === "CancelCascadeInvocation") {
      stopping.resolve();
      await allowStop.promise;
    }
    requests.push({ method, body });
    return {};
  });
  const client = await connect(home, home);
  const abort = new AbortController();
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(8000)]);
  const first = await client.start({ cwd: home, text: "test" }, signal);
  const file = transcriptPath(home, app);
  await mkdir(dirname(file), { recursive: true });
  const user = {
    type: "USER_INPUT",
    source: "USER_EXPLICIT",
    content: prompts[0],
    step_index: 1,
  };
  const planner = {
    type: "PLANNER_RESPONSE",
    source: "MODEL",
    status: "DONE",
    step_index: 2,
    tool_calls: [{ name: "ask_question" }],
  };
  // The Hub can expose a live form before the tool call reaches the visible transcript.
  const log = (hint ? [user, planner] : [user]).map((row) => JSON.stringify(row)).join("\n");
  await writeFile(file, log);
  const cards: (PendingQuestion | undefined)[] = [];
  let now = Date.now();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  const wait = client
    .wait(first.requestId, signal, undefined, (card) => cards.push(card))
    .catch((e: unknown) => e);
  try {
    if (interrupt) {
      // A Hub read started before a stop, but returns before the stop is acknowledged.
      await reading.promise;
      const stop = client.cancel(first.requestId, signal);
      await expect
        .poll(() => cards[0], { timeout: 1600 })
        .toMatchObject({ stepIndex, afterStop: false });
      allowStop.resolve();
      await stop;
      await expect
        .poll(() => cards[1], { timeout: 1800 })
        .toMatchObject({ stepIndex, afterStop: true });
      const response = { type: "question" as const, answers: { q1: ["A"] } };
      await expect(cards[0]!.respond(response)).rejects.toMatchObject({ code: "invalidState" });
      await cards[1]!.respond(response);
      expect(requests).toMatchObject([
        { method: "CancelCascadeInvocation" },
        {
          method: "HandleCascadeUserInteraction",
          body: {
            interaction: {
              stepIndex,
              askQuestion: {
                responses: [{ selectedOptionIds: ["1"] }],
              },
            },
          },
        },
      ]);
      await finish();
      expect(await wait).toMatchObject({ reply: "answer 0" });
      return;
    }
    await expect
      .poll(() => cards[0], { timeout: 1600 })
      .toMatchObject({ stepIndex, questions: [{ prompt: "Pick" }] });
    now += 31 * 60_000;
    afterDeadline = true;
    await stillWaiting.promise;
    expect(cards).toHaveLength(1);
    // A missing index snapshot can be followed by the same waiting step
    // without another planner line. Only the replacement card may answer.
    summary.waitingSteps = [];
    now += 3000;
    await expect.poll(() => cards.length, { timeout: 1800 }).toBe(2);
    expect(cards[1]).toBeUndefined();
    summary.waitingSteps = [waiting];
    now += 16_000;
    await expect.poll(() => cards[2]?.stepIndex, { timeout: 1800 }).toBe(stepIndex);
    const response = { type: "question" as const, answers: { q1: ["B"] } };
    await expect(cards[0]!.respond(response)).rejects.toMatchObject({ code: "invalidState" });
    await writeFile(
      file,
      log + "\n" + JSON.stringify({ ...user, content: "manual", step_index: 4 }),
    );
    await expect(cards[2]!.respond(response)).rejects.toMatchObject({ code: "invalidState" });
    expect(requests).toEqual([]);
    await writeFile(file, log);
    now += 10_000;
    await expect
      .poll(() => cards.at(-1) !== cards[2] && cards.at(-1)?.stepIndex, { timeout: 1800 })
      .toBe(stepIndex);
    const current = cards.at(-1)!;
    await current.respond(response);
    await expect(current.respond(response)).rejects.toMatchObject({ code: "invalidState" });
    expect(requests).toMatchObject([
      {
        method: "HandleCascadeUserInteraction",
        body: {
          cascadeId: app,
          interaction: {
            trajectoryId,
            stepIndex,
            askQuestion: {
              responses: [{ selectedOptionIds: ["2"] }],
            },
          },
        },
      },
    ]);
    await finish();
    expect(await wait).toMatchObject({ reply: "answer 0" });
    expect(prompts).toHaveLength(1);
  } finally {
    stopping.resolve();
    allowStop.resolve();
    abort.abort();
    await wait;
    clock.mockRestore();
  }
}

it("revalidates an untargeted question that arrives during a stop", () =>
  checkNativeQuestion(true, true));

it.each([true, false])(
  "keeps a native question open with a planner hint of %s and revalidates before answering",
  (hint) => checkNativeQuestion(hint),
);

it("cancels a bound request through the Hub and resumes after its Stop without replaying it", async () => {
  const client = await connect(home, home);
  const signal = AbortSignal.timeout(6000);
  const input = { cwd: home, text: "test", model: "flash_lite" };
  const first = await client.start(input, signal);
  const file = transcriptPath(home, app);
  await mkdir(dirname(file), { recursive: true });
  const user = { step_index: 0, type: "USER_INPUT", source: "USER_EXPLICIT", content: prompts[0] };
  const task = {
    step_index: 1,
    type: "SYSTEM_MESSAGE",
    source: "SYSTEM",
    status: "DONE",
    content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-01-01T00:00:00Z sender=${app}/task-1 priority=MESSAGE_PRIORITY_HIGH content=Background command is still running after 30s: example\n</SYSTEM_MESSAGE>`,
  };
  await writeFile(file, [user, task].map((row) => JSON.stringify(row)).join("\n"));
  await client.cancel(first.requestId, signal);
  expect(requests).toEqual([{ method: "CancelCascadeInvocation", body: { cascadeId: app } }]);
  await expect(client.history(app, home)).rejects.toMatchObject({ code: "sessionBusy" });
  await handleStop(home, {
    conversationId: app,
    rootConversationId: app,
    transcriptPath: file,
    hookEventName: "Stop",
    terminationReason: "USER_CANCELED",
  });
  const follow = { ...input, conversationId: app };
  const next = await client.start(follow, signal);
  // The old Bridge wait still holds the first ID, but the Sidecar has moved on.
  await expect(client.cancel(first.requestId, signal)).rejects.toMatchObject({
    code: "invalidState",
  });
  expect((await client.wait(first.requestId, signal)).status).toBe("cancelled");
  await finish();
  expect((await client.wait(next.requestId, signal)).reply).toBe("answer 1");
  expect(requests).toEqual([{ method: "CancelCascadeInvocation", body: { cascadeId: app } }]);
  expect(prompts).toHaveLength(2);
});

it("refuses to interrupt a manual native input that superseded the Host request", async () => {
  const client = await connect(home, home);
  const signal = AbortSignal.timeout(5000);
  const first = await client.start({ cwd: home, text: "test", model: "flash_lite" }, signal);
  const file = transcriptPath(home, app);
  await mkdir(dirname(file), { recursive: true });
  const user = { type: "USER_INPUT", source: "USER_EXPLICIT", content: prompts[0] };
  for (const content of ["manual", "quoting the previous turn\n" + prompts[0]]) {
    await writeFile(
      file,
      [user, { ...user, content }]
        .map((row, step_index) => JSON.stringify({ ...row, step_index }))
        .join("\n"),
    );
    await expect(client.cancel(first.requestId, signal)).rejects.toMatchObject({
      code: "invalidState",
    });
  }
  expect(requests).toEqual([]);
  expect(await readdir(join(dataRoot(home), "completed"))).toEqual([]);
});

async function nativeConversation() {
  const dir = join(home, ".gemini", "antigravity", "conversations");
  await mkdir(dir);
  const db = new DatabaseSync(join(dir, app + ".db"));
  db.exec(`
    CREATE TABLE trajectory_meta(cascade_id TEXT);
    CREATE TABLE executor_metadata(idx INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_payload BLOB, step_type INTEGER);
  `);
  db.prepare("INSERT INTO trajectory_meta VALUES (?)").run(app);
  return db;
}

it("requires an idle import and a settled transcript again at dispatch", async () => {
  const client = await connect(home, home, app);
  const signal = AbortSignal.timeout(5000);
  const input = { cwd: home, text: "continue", conversationId: app };
  const turnId = randomUUID();
  const file = transcriptPath(home, app);
  await mkdir(dirname(file), { recursive: true });
  const user = { step_index: 0, type: "USER_INPUT", source: "USER_EXPLICIT", content: "ask" };
  const planner = { step_index: 1, type: "PLANNER_RESPONSE", source: "MODEL" };
  const save = async (status: string) =>
    writeFile(
      file,
      JSON.stringify(user) + "\n" + JSON.stringify({ ...planner, status, content: "reply" }),
    );
  (await nativeConversation()).close();
  const db = new DatabaseSync(join(home, ".gemini", "antigravity", "conversation_summaries.db"));
  try {
    db.exec(
      "CREATE TABLE conversation_summaries(conversation_id,title,last_modified_time,workspace_uris,status,not_fully_idle,project_id,parent_conversation_id,killed,step_count)",
    );
    db.prepare(
      "INSERT INTO conversation_summaries VALUES (?, 'sample', ?, ?, 'CASCADE_RUN_STATUS_UNKNOWN', 0, ?, NULL, 0, 2)",
    ).run(app, Date.now(), JSON.stringify([pathToFileURL(home).href]), projectId);
    const send = () => client.start(input, signal, turnId);
    const blocked = async () => {
      await expect(send()).rejects.toMatchObject({ code: "sessionBusy" });
      expect(prompts).toEqual([]);
      expect(await readdir(join(dataRoot(home), "starts"))).toEqual([]);
    };
    await save("DONE");
    await blocked();
    db.exec("UPDATE conversation_summaries SET status='CASCADE_RUN_STATUS_IDLE'");
    await save("RUNNING");
    await blocked();
    await save("DONE");
    await expect(send()).resolves.toMatchObject({ conversationId: app });
    expect(prompts).toHaveLength(1);
  } finally {
    db.close();
  }
});

it.each(["summary", "log"])(
  "releases an unsent follow-up when the %s changes during Skill lookup",
  async (change) => {
    const signal = AbortSignal.timeout(8000);
    const client = await connect(home, home);
    await client.start({ cwd: home, text: "first" }, signal);
    await finish();
    await close();
    const db = await nativeConversation();
    const index = new DatabaseSync(
      join(home, ".gemini", "antigravity", "conversation_summaries.db"),
    );
    const file = transcriptPath(home, app);
    const original = await readFile(file, "utf8");
    let racing = true;
    try {
      db.exec("INSERT INTO executor_metadata VALUES(0,X'08041801')");
      index.exec(
        "CREATE TABLE conversation_summaries(conversation_id,status,not_fully_idle,step_count,parent_conversation_id,killed)",
      );
      index
        .prepare(
          "INSERT INTO conversation_summaries VALUES(?,'CASCADE_RUN_STATUS_IDLE',0,2,NULL,0)",
        )
        .run(app);
      close = await startSidecar(undefined, undefined, async (method, body) => {
        if (method === "GetSlashCommands") {
          if (racing && change === "summary")
            index.exec("UPDATE conversation_summaries SET not_fully_idle=1");
          if (racing && change === "log")
            await writeFile(
              file,
              original +
                "\n" +
                JSON.stringify({
                  step_index: 2,
                  type: "USER_INPUT",
                  source: "USER_EXPLICIT",
                  content: "manual",
                }),
            );
          return { commands: [{ info: exampleSkill }] };
        }
        requests.push({ method, body });
        return {};
      });
      const follow = {
        cwd: home,
        conversationId: app,
        text: '[$explain](/demo/explain/SKILL.md "Read this skill") hello',
      };
      const send = () => client.start(follow, signal, "second");
      await expect(send()).rejects.toMatchObject({ code: "sessionBusy" });
      expect(requests).toEqual([]);
      expect(await readdir(join(dataRoot(home), "pending"))).toEqual([]);
      racing = false;
      await writeFile(file, original);
      index.exec("UPDATE conversation_summaries SET not_fully_idle=0");
      await expect(send()).resolves.toMatchObject({ conversationId: app });
      expect(requests).toMatchObject([
        { method: "SendUserCascadeMessage", body: { cascadeId: app } },
      ]);
    } finally {
      index.close();
      db.close();
    }
  },
);

it("guards a Sidecar-created thread against App activity between resume and dispatch", async () => {
  const client = await connect(home, home);
  const signal = AbortSignal.timeout(6000);
  const first = await client.start({ cwd: home, text: "first" }, signal);
  await finish();
  await client.wait(first.requestId, signal);
  const db = await nativeConversation();
  const index = new DatabaseSync(join(home, ".gemini", "antigravity", "conversation_summaries.db"));
  try {
    db.exec("INSERT INTO executor_metadata VALUES(0,X'08041801')");
    index.exec(
      "CREATE TABLE conversation_summaries(conversation_id,title,last_modified_time,workspace_uris,status,not_fully_idle,project_id,parent_conversation_id,killed,step_count)",
    );
    index
      .prepare(
        "INSERT INTO conversation_summaries VALUES (?,'thread',?,?,'CASCADE_RUN_STATUS_IDLE',0,?,NULL,0,2)",
      )
      .run(app, Date.now(), JSON.stringify([pathToFileURL(home).href]), projectId);
    const restored = await connect(home, home);
    expect(await restored.history(app, home, "align")).toMatchObject([{ reply: "answer 0" }]);
    const follow = { cwd: home, conversationId: app, text: "another" };
    const submit = () => restored.start(follow, signal, "second");
    for (const [status, busy] of [
      ["RUNNING", 1],
      ["IDLE", 1],
      ["UNKNOWN", 0],
    ] as const) {
      index
        .prepare("UPDATE conversation_summaries SET status=?,not_fully_idle=?")
        .run("CASCADE_RUN_STATUS_" + status, busy);
      await expect(submit()).rejects.toMatchObject({ code: "sessionBusy" });
      expect(prompts).toHaveLength(1);
      expect(await readdir(join(dataRoot(home), "pending"))).toEqual([]);
    }
    index.exec(
      "UPDATE conversation_summaries SET status='CASCADE_RUN_STATUS_IDLE',not_fully_idle=0",
    );
    index
      .prepare(
        "INSERT INTO conversation_summaries(conversation_id,status,not_fully_idle,killed,parent_conversation_id) VALUES(?,'CASCADE_RUN_STATUS_RUNNING',1,0,?)",
      )
      .run(randomUUID(), app);
    await expect(submit()).rejects.toMatchObject({ code: "sessionBusy" });
    index.exec("DELETE FROM conversation_summaries WHERE parent_conversation_id IS NOT NULL");
    const log = transcriptPath(home, app);
    const saved = await readFile(log, "utf8");
    await writeFile(
      log,
      saved +
        "\n" +
        JSON.stringify({
          step_index: 2,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          content: "manual",
        }),
    );
    await expect(submit()).rejects.toMatchObject({ code: "sessionBusy" });
    await writeFile(log, saved);
    // The conversation store can lead both the summary and the transcript.
    db.exec("INSERT INTO executor_metadata VALUES(1,X'1802')");
    await expect(submit()).rejects.toMatchObject({ code: "sessionBusy" });
    db.exec("DELETE FROM executor_metadata WHERE idx=1");
    db.exec(
      "ALTER TABLE steps ADD COLUMN status INTEGER; ALTER TABLE steps ADD COLUMN metadata BLOB; INSERT INTO steps VALUES (1,NULL,132,2,NULL)",
    );
    await expect(submit()).rejects.toMatchObject({ code: "sessionBusy" });
    db.exec("UPDATE steps SET status=3");
    await expect(submit()).resolves.toMatchObject({ conversationId: app });
    expect(prompts).toHaveLength(2);
  } finally {
    db.close();
    index.close();
  }
});

it("recovers a dispatched follow-up after prefix clipping only with matching native evidence", async () => {
  const client = await connect(home, home);
  const signal = AbortSignal.timeout(7000);
  await client.start({ cwd: home, text: "first" }, signal);
  await finish();
  const db = await nativeConversation();
  try {
    db.exec(
      "ALTER TABLE steps ADD COLUMN status INTEGER; INSERT INTO executor_metadata VALUES(0,X'08041801')",
    );
    await close();
    close = await startSidecar(undefined, async () => {
      throw Error("transport lost");
    });
    const turnId = randomUUID();
    const follow = { cwd: home, conversationId: app, text: "second" };
    const recover = () => client.start(follow, signal, turnId);
    await expect(recover()).rejects.toThrow(/unconfirmed/iu);
    const file = transcriptPath(home, app);
    const content = prompts[1]!;
    const user = { step_index: 2, type: "USER_INPUT", source: "USER_EXPLICIT", content };
    const answer = {
      step_index: 3,
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      status: "DONE",
      content: "final",
    };
    const save = (step: object) =>
      writeFile(file, JSON.stringify(step) + "\n" + JSON.stringify(answer));
    const index = new DatabaseSync(
      join(home, ".gemini", "antigravity", "conversation_summaries.db"),
    );
    try {
      index.exec(
        "CREATE TABLE conversation_summaries(conversation_id,status,not_fully_idle,step_count)",
      );
      index
        .prepare("INSERT INTO conversation_summaries VALUES(?, 'CASCADE_RUN_STATUS_IDLE', 0, 4)")
        .run(app);
    } finally {
      index.close();
    }
    await save(user);
    const input = db.prepare("INSERT OR REPLACE INTO steps VALUES(2,?,14,3)");
    input.run(Buffer.from("different request"));
    db.exec(
      "INSERT INTO steps VALUES(3,'final',15,3); INSERT INTO executor_metadata VALUES(1,X'08041803')",
    );
    await handleStop(home, {
      conversationId: app,
      rootConversationId: app,
      transcriptPath: file,
      hookEventName: "Stop",
      fullyIdle: true,
      terminationReason: "NO_TOOL_CALL",
    });
    await expect(recover()).rejects.toThrow(/unconfirmed/iu);
    expect(await readdir(join(dataRoot(home), "completed"))).toHaveLength(1);
    input.run(Buffer.from(content));
    db.exec("DELETE FROM executor_metadata WHERE idx=1");
    await expect(recover()).rejects.toThrow(/unconfirmed/iu);
    db.exec("INSERT INTO executor_metadata VALUES(1,X'08041803')");
    await save({ ...user, content: content + "\nquoted" });
    await expect(recover()).rejects.toThrow(/unconfirmed/iu);
    await save(user);
    for (const quote of ["example\n" + content + "\nend of quote", "quoted\n" + content]) {
      input.run(Buffer.from(quote));
      await expect(recover()).rejects.toThrow(/unconfirmed/iu);
    }
    input.run(Buffer.from(content));
    const accepted = await recover();
    expect(await client.wait(accepted.requestId, signal)).toMatchObject({
      status: "succeeded",
      reply: "final",
    });
    expect((await client.history(app, home, "align")).map((t) => t.reply)).toEqual([
      "answer 0",
      "final",
    ]);
    expect(prompts).toHaveLength(2);
  } finally {
    db.close();
  }
});

it("retries a follow-up only after its native executor boundary can be read", async () => {
  const client = await connect(home, home);
  const signal = AbortSignal.timeout(5000);
  await client.start({ cwd: home, text: "first" }, signal);
  await finish();
  indexNativeConversation();
  const follow = { cwd: home, conversationId: app, text: "second" };
  const turnId = randomUUID();
  const blocked = async () => {
    await expect(client.start(follow, signal, turnId).catch(bridgeError)).resolves.toMatchObject({
      code: "sessionBusy",
      retryable: true,
    });
    expect(prompts).toHaveLength(1);
    expect(await readdir(join(dataRoot(home), "pending"))).toEqual([]);
    expect(await readdir(join(dataRoot(home), "starts"))).toHaveLength(1);
  };
  // An existing summary alone is not a transcript-only profile.
  await blocked();
  const db = await nativeConversation();
  try {
    db.exec("INSERT INTO executor_metadata VALUES(7,NULL)");
    db.exec("BEGIN EXCLUSIVE");
    await blocked();
    db.exec("COMMIT");
    const turn = await client.start(follow, signal, turnId);
    expect(prompts).toHaveLength(2);
    const file = join(dataRoot(home), "pending", turn.requestId + ".json");
    expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ executorBoundary: 7 });
  } finally {
    db.close();
  }
});

it.each(["first", "follow-up"])(
  "checks the latest native input before interrupting a %s turn",
  async (when) => {
    const client = await connect(home, home);
    const signal = AbortSignal.timeout(5000);
    let turn = await client.start({ cwd: home, text: "first" }, signal);
    if (when === "follow-up") await finish();
    const db = await nativeConversation();
    try {
      if (when === "follow-up") {
        turn = await client.start({ cwd: home, conversationId: app, text: "second" }, signal);
      }
      const file = transcriptPath(home, app);
      await mkdir(dirname(file), { recursive: true });
      const idx = when === "first" ? 0 : 2;
      const content = prompts.at(-1)!;
      const user = { step_index: idx, type: "USER_INPUT", source: "USER_EXPLICIT", content };
      await writeFile(file, (idx ? "\n" : "") + JSON.stringify(user), { flag: "a" });
      const insert = db.prepare("INSERT OR REPLACE INTO steps VALUES(?,?,14)");
      insert.run(idx, Buffer.from(content));
      // A manual request can quote the original marker before the log catches up.
      insert.run(idx + 1, Buffer.from("manual\n" + content));
      const refused = async () => {
        await expect(client.cancel(turn.requestId, signal)).rejects.toMatchObject({
          code: "invalidState",
        });
        expect(requests).toEqual([]);
      };
      await refused();
      db.prepare(
        "UPDATE steps SET step_type=101, step_payload='[codexhost:other]' WHERE idx > ?",
      ).run(idx);
      await refused();
      db.prepare("DELETE FROM steps WHERE idx > ?").run(idx);
      insert.run(idx, Buffer.from("different input at the same index"));
      await refused();
      insert.run(idx, Buffer.from(content));
      db.exec("BEGIN EXCLUSIVE");
      await refused();
      db.exec("COMMIT");
      // SQLite can contain a new peer invocation before it appears in the log.
      const system = db.prepare("INSERT OR REPLACE INTO steps VALUES(?, ?, 101)");
      const message = (text: string, kind?: string) => {
        const body = Buffer.concat([
          Buffer.from([10, text.length]),
          Buffer.from(text),
          ...(kind ? [Buffer.from([26, kind.length]), Buffer.from(kind)] : []),
        ]);
        return Buffer.concat([Buffer.from([146, 7, body.length]), body]);
      };
      system.run(idx + 1, message("[Message] sender=peer content=next", "agent_message"));
      system.run(idx + 2, message("mentions agent_message", "task_notification"));
      await refused();
      system.run(idx + 1, message("SDK reminder"));
      await client.cancel(turn.requestId, signal);
      expect(requests).toEqual([{ method: "CancelCascadeInvocation", body: { cascadeId: app } }]);
    } finally {
      db.close();
    }
  },
);

it("keeps the request pending when cancellation fails and allows a retry", async () => {
  await close();
  let refused = true;
  close = await startSidecar(undefined, undefined, async (method) => {
    if (method !== "CancelCascadeInvocation" || refused) throw new Error("private failure");
    return {};
  });
  const client = await connect(home, home);
  const signal = AbortSignal.timeout(3000);
  const first = await client.start({ cwd: home, text: "test", model: "flash_lite" }, signal);
  const file = transcriptPath(home, app);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(
    file,
    JSON.stringify({
      step_index: 0,
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      content: prompts[0],
    }),
  );
  await expect(client.cancel(first.requestId, signal)).rejects.toMatchObject({
    code: "nativeFailure",
  });
  await expect(client.history(app, home)).rejects.toMatchObject({ code: "sessionBusy" });
  // A failed command can still be followed by another planner call.
  const toolError = { step_index: 1, type: "RUN_COMMAND", source: "MODEL", status: "ERROR" };
  await writeFile(file, "\n" + JSON.stringify(toolError), { flag: "a" });
  refused = false;
  await client.cancel(first.requestId, signal);
  await finish();
  expect(await client.wait(first.requestId, signal)).toMatchObject({
    status: "succeeded",
    reply: "answer 0",
  });
});

it("handles an interrupt before the native writer flushes the first input", async () => {
  const client = await connect(home, home);
  const signal = AbortSignal.timeout(3000);
  const first = await client.start({ cwd: home, text: "test", model: "flash_lite" }, signal);
  const file = transcriptPath(home, app);
  await mkdir(dirname(file), { recursive: true });
  await Promise.all([
    client.cancel(first.requestId, signal),
    new Promise<void>((resolve) => setTimeout(resolve, 100)).then(() =>
      writeFile(
        file,
        JSON.stringify({
          step_index: 0,
          type: "USER_INPUT",
          source: "USER_EXPLICIT",
          content: prompts[0],
        }),
      ),
    ),
  ]);
  expect(requests).toEqual([{ method: "CancelCascadeInvocation", body: { cascadeId: app } }]);
});

it.each([
  { version: 2, build: undefined, expected: /Sidecar.*v2.*v8.*restart.*Antigravity Desktop/i },
  { version: 8, build: undefined, expected: /Sidecar.*build.*restart.*Antigravity Desktop/i },
  {
    version: 8,
    build: "0.1.23",
    expected: /0\.1\.23.*restart.*Antigravity Desktop.*retry.*without restarting CodexHost/i,
  },
  { version: 8, build: "0.1.20", expected: /Sidecar.*0\.1\.20.*restart.*Antigravity Desktop/i },
])(
  "rejects stale Sidecar v$version build $build on refresh and after a pipe change",
  async ({ version, build, expected }) => {
    const client = await connect(home, home);
    await client.ping();
    await close();
    const key = randomUUID();
    const paths: string[] = [];
    const server = createServer((req, res) => {
      paths.push(req.url!);
      res.end(
        JSON.stringify({
          version,
          build,
          menu: { rows: [{ base: "old", label: "Old", id: "old" }] },
        }),
      );
    });
    await new Promise<void>((ok, no) => server.once("error", no).listen(pipeName(key), ok));
    try {
      await writeFile(join(dataRoot(home), "endpoint"), key);
      const error = { code: "configurationRequired", message: expect.stringMatching(expected) };
      await expect(
        client.start({ cwd: home, text: "Do not dispatch" }, AbortSignal.timeout(2500)),
      ).rejects.toMatchObject(error);
      await expect(client.ping()).rejects.toMatchObject(error);
      expect(paths).not.toContain("/start");
      expect(await readdir(join(dataRoot(home), "pending"))).toEqual([]);
    } finally {
      await new Promise<void>((ok) => server.close(() => ok()));
    }
  },
);

it("rejects a stop on a replaced unverified pipe but keeps a committed result readable", async () => {
  const client = await connect(home, home);
  const signal = AbortSignal.timeout(6000);
  const first = await client.start({ cwd: home, text: "one" }, signal);
  await close();
  const key = randomUUID();
  const paths: string[] = [];
  const old = createServer((req, res) => {
    paths.push(req.url!);
    res.end(JSON.stringify(req.url === "/ping" ? { version: 8 } : first));
  });
  await new Promise<void>((ok, no) => old.once("error", no).listen(pipeName(key), ok));
  try {
    await writeFile(join(dataRoot(home), "endpoint"), key);
    await expect(client.cancel(first.requestId, signal)).rejects.toMatchObject({
      code: "configurationRequired",
    });
    expect(paths).not.toContain("/cancel");
    await finish();
    await expect(client.wait(first.requestId, signal)).resolves.toMatchObject({
      reply: "answer 0",
    });
    expect(prompts).toHaveLength(1);
  } finally {
    await new Promise<void>((ok) => old.close(() => ok()));
  }
});

it("reads the current Desktop quota without submitting, using the session's own model and fresh account", async () => {
  await close();
  const resetsAt = new Date(Date.now() + 3600000).toISOString();
  const quotaInfo = (remainingFraction: unknown) => ({ remainingFraction, resetTime: resetsAt });
  let unavailable = false;
  const configs = [
    { modelId: "neon-low", label: "Neon Low", quotaInfo: quotaInfo(0.8) },
    { modelId: "neon-high", label: "Neon High", quotaInfo: quotaInfo(0.8) },
    { modelId: "sonnet", label: "Sonnet", quotaInfo: quotaInfo(0.25) },
    { modelId: "retired", label: "Retired", quotaInfo: quotaInfo(0), disabled: true },
    { modelId: "hidden", label: "Hidden", quotaInfo: quotaInfo(1) },
    { modelId: "bad", label: "Malformed", quotaInfo: quotaInfo("0.5") },
  ];
  close = await serve(
    home,
    home,
    async (args) => {
      nativeCommands.push(args);
      throw Error("No model calls");
    },
    [],
    async (method) => {
      if (method !== "GetCascadeModelConfigData" || unavailable) throw Error("Unavailable");
      return {
        orchestratorModelRoles: { orchestrators: ["neon"], executors: ["neon"] },
        clientModelConfigs: configs.map((c) => ({ ...c, modelOrAlias: { model: c.modelId } })),
        clientModelSorts: [
          {
            groups: [
              { modelLabels: configs.filter((x) => x.modelId !== "hidden").map((x) => x.label) },
            ],
          },
        ],
        groupedModels: {
          neon: {
            displayName: "Gemini Neon",
            supportedThinkingLevels: [
              { thinkingSuffix: "low", thinkingDisplayName: "Low" },
              { thinkingSuffix: "high", thinkingDisplayName: "High" },
            ],
          },
        },
      };
    },
  );
  const adapter = new DesktopAdapter({
    platform: "win32",
    environment: { USERPROFILE: home },
    managedRemoteHost: false,
  });
  try {
    expect(await adapter.inspect({ cwd: home })).toMatchObject({ status: "ready" });
    const account = await adapter.inspectAccount?.();
    expect(accountCreditsSnapshotSchema.parse(account?.credits)).toMatchObject({
      label: "Gemini Models",
      scope: {
        id: "gemini",
        label: "Gemini Models",
        localizations: { "zh-CN": { label: "Gemini 模型" } },
      },
      localizations: { "zh-CN": { label: "Gemini 模型" } },
      usedPercent: 20,
      periodType: "unknown",
      resetsAt,
      productUsage: [{ product: "Claude and GPT Models", usagePercent: 75, resetsAt }],
    });
    const opened = await adapter.open({ kind: "create", cwd: home, model: { id: "sonnet" } });
    if (!opened.ok) throw Error(opened.error.message);
    expect(await opened.value.readAccountCredits?.()).toMatchObject({
      label: "Claude and GPT Models",
      usedPercent: 75,
      productUsage: [{ product: "Gemini Models", usagePercent: 20 }],
    });
    configs[2]!.quotaInfo = quotaInfo(0);
    configs[0]!.quotaInfo = quotaInfo(1);
    expect(await opened.value.readAccountCredits?.()).toMatchObject({
      label: "Claude and GPT Models",
      usedPercent: 100,
      productUsage: [{ product: "Gemini Models", usagePercent: 20 }],
    });
    configs[2]!.quotaInfo = quotaInfo(-0.01);
    expect(await opened.value.readAccountCredits?.()).toBeNull();
    configs[2]!.quotaInfo = quotaInfo(0.001);
    expect(await opened.value.readAccountCredits?.()).toMatchObject({
      label: "Claude and GPT Models",
      usedPercent: 99,
    });
    configs.push(
      {
        modelId: "gemini-pro-orchestrator-neon",
        label: "Orchestrator (Neon)",
        quotaInfo: quotaInfo(0.6),
      },
      {
        modelId: "gemini-pro-orchestrator",
        label: "Orchestrator (Carbon)",
        quotaInfo: quotaInfo(0.4),
      },
    );
    const coordinator = await adapter.open({
      kind: "create",
      cwd: home,
      model: { id: "orchestrator" },
    });
    if (!coordinator.ok) throw Error(coordinator.error.message);
    expect(await coordinator.value.readAccountCredits?.()).toMatchObject({
      label: "Gemini Models",
      usedPercent: 60,
      productUsage: [{ product: "Claude and GPT Models", usagePercent: 99 }],
    });
    await coordinator.value.close();
    for (const entry of configs)
      entry.quotaInfo = { ...quotaInfo(0.5), resetTime: "2000-01-01T00:00:00Z" };
    expect(await adapter.inspectAccount?.()).toBeNull();
    unavailable = true;
    expect(await opened.value.readAccountCredits?.()).toBeNull();
    await opened.value.close();
    expect(await opened.value.readAccountCredits?.()).toBeNull();
    expect(nativeCommands).toEqual([]);
    expect(await readdir(join(dataRoot(home), "starts"))).toEqual([]);
  } finally {
    await adapter.close();
  }
  expect(await adapter.inspectAccount?.()).toBeNull();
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
  await expect(client.ping()).rejects.toMatchObject({ code: "configurationRequired" });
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
  const resumed = { ...input, conversationId: app };
  expect(await submission(home, resumed, turnId, randomUUID()).recover(signal)).toBeUndefined();
  expect(
    await submission(home, { ...input, conversationId: randomUUID() }, turnId).recover(signal),
  ).toBeUndefined();
  expect(await next.start(resumed, signal, turnId)).toEqual(receipt);
  await expect(next.start({ ...resumed, text: "changed" }, signal, turnId)).rejects.toMatchObject({
    code: "invalidRequest",
  });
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
    { type: "usage.history", complete: true },
    { type: "turn.started", turnId },
    { type: "session.state.changed", state: { nativeRef } },
    { type: "usage.history", complete: false },
    {
      type: "turn.completed",
      turnId,
      ephemeral: true,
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
  // An identical prompt from a new Host turn must not claim that late result.
  await expect(client.start(input, AbortSignal.timeout(2000), randomUUID())).rejects.toMatchObject({
    code: "invalidState",
  });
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

// The fixture uses the current Node binary on every CI platform. On
// Windows this also exercises the actual CreateProcess command line limit.
it("checks the escaped Windows agentapi command before spawning", async () => {
  const dir = join(home, "test programs");
  const exe = join(dir, "Programs", "antigravity", "resources", "bin", "language_server.exe");
  await mkdir(dirname(exe), { recursive: true });
  await copyFile(process.execPath, exe);
  const script = join(home, "agentapi-ok.mjs");
  await writeFile(
    script,
    `import { writeFileSync } from "node:fs";
writeFileSync(1, JSON.stringify({ response: { newConversation: { conversationId: "${app}" } } }));
process.exit(0);`,
  );
  vi.stubEnv("LOCALAPPDATA", dir);
  vi.stubEnv("ANTIGRAVITY_LS_ADDRESS", "test-only");
  vi.stubEnv("NODE_OPTIONS", "--import=" + pathToFileURL(script).href);
  try {
    await close();
    close = await serve(home, home, await nativeApi());
    const client = await connect(home, home, undefined, randomUUID());
    const signal = AbortSignal.timeout(4500);
    const turnId = randomUUID();
    const prefix = `"${exe}" agentapi new-conversation --model=lite "--title=CodexHost 12345678" -- "`;
    const suffix = `\n\n[codexhost:${app}]"\0`;
    // Each backslash-quote pair expands to four UTF-16 units.
    const padding = 32767 - prefix.length - suffix.length - 7800 * 4;
    const text = '\\"'.repeat(7800) + "🙂".padEnd(padding, "x");
    const input = { cwd: home, model: "lite", text };
    await expect(
      client.start({ ...input, text: text + "x" }, signal, turnId).catch(bridgeError),
    ).resolves.toMatchObject({
      code: "invalidRequest",
      message: expect.stringMatching(/Windows.*32,767/u),
    });
    for (const name of ["starts", "pending"])
      expect(await readdir(join(dataRoot(home), name))).toEqual([]);
    await expect(client.start(input, signal, turnId)).resolves.toMatchObject({
      conversationId: app,
    });
  } finally {
    vi.unstubAllEnvs();
  }
});

it.runIf(process.platform === "win32")(
  "retries a locked registration without replaying a native message",
  async () => {
    const client = await connect(home, home, undefined, randomUUID());
    const turnId = randomUUID();
    const signal = AbortSignal.timeout(15000);
    const input = { cwd: home, text: "once" };
    locked.directory = join(dataRoot(home), "starts");
    try {
      locked.errors = Array<string>(20).fill("EPERM");
      await expect(client.start(input, signal, turnId)).rejects.toThrow();
      expect(prompts).toEqual([]);
      expect(await readdir(locked.directory)).toEqual([]);
      expect(await readdir(join(dataRoot(home), "pending"))).toEqual([]);

      locked.errors = ["EPERM", "EBUSY", "EACCES", ...Array<string>(4).fill("EPERM")];
      const receipt = await client.start(input, signal, turnId);
      await finish();
      expect(await client.start(input, signal, turnId)).toEqual(receipt);
      expect(prompts).toHaveLength(1);
      expect(await client.wait(receipt.requestId, signal)).toMatchObject({ status: "succeeded" });
    } finally {
      locked.errors = [];
      locked.directory = "";
    }
  },
  15000,
);

it("allows a retry in the same thread when agentapi cannot start", async () => {
  const exe = join(home, "Programs", "antigravity", "resources", "bin", "language_server.exe");
  await mkdir(dirname(exe), { recursive: true });
  await writeFile(exe, "");
  vi.stubEnv("LOCALAPPDATA", home);
  vi.stubEnv("ANTIGRAVITY_LS_ADDRESS", "test-only");
  const api = await nativeApi().finally(() => vi.unstubAllEnvs());
  await rm(exe);
  const client = await connect(home, home, undefined, randomUUID());
  const signal = AbortSignal.timeout(4500);
  for (const conversationId of [undefined, app]) {
    await close();
    close = await serve(home, home, async (args) =>
      args[0] === "get-conversation-metadata"
        ? { conversationMetadata: { metadata: { projectId } } }
        : api(args),
    );
    const input = { cwd: home, text: "retry", ...(conversationId ? { conversationId } : {}) };
    const turnId = randomUUID();
    await expect(client.start(input, signal, turnId)).rejects.toMatchObject({
      code: "nativeFailure",
    });
    expect(await readdir(join(dataRoot(home), "pending"))).toEqual([]);
    await close();
    close = await startSidecar();
    const sent = await client.start(input, signal, turnId);
    await finish();
    expect((await client.wait(sent.requestId, signal)).status).toBe("succeeded");
  }
  expect(prompts).toHaveLength(2);
  // The same command now spawns a process, but exits without an acknowledgement.
  await close();
  await copyFile(process.execPath, exe);
  close = await serve(home, home, api);
  const other = await connect(home, home, undefined, randomUUID());
  const uncertain = { cwd: home, text: "unknown delivery" };
  await expect(other.start(uncertain, signal)).rejects.toThrow(/unconfirmed/iu);
  await close();
  close = await startSidecar();
  await expect(other.start(uncertain, signal)).rejects.toThrow(/unconfirmed/iu);
  expect(prompts).toHaveLength(2);

  // An error envelope from a running agentapi does not prove the App refused delivery.
  await close();
  const script = join(home, "agentapi-error.mjs");
  await writeFile(
    script,
    `import { writeFileSync } from "node:fs";
writeFileSync(1, JSON.stringify({ error: "lost acknowledgement" }));
process.exit(0);`,
  );
  vi.stubEnv("NODE_OPTIONS", "--import=" + pathToFileURL(script).href);
  try {
    close = await serve(home, home, api);
    const envelope = await connect(home, home, undefined, randomUUID());
    const turnId = randomUUID();
    await expect(envelope.start(uncertain, signal, turnId)).rejects.toThrow(/unconfirmed/iu);
    await close();
    close = await startSidecar();
    await expect(envelope.start(uncertain, signal, turnId)).rejects.toThrow(/unconfirmed/iu);
    expect(prompts).toHaveLength(2);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("recovers only a dead Sidecar's pre-dispatch reservation on restart", async () => {
  const client = await connect(home, home);
  const signal = AbortSignal.timeout(4000);
  await client.start({ cwd: home, text: "first" }, signal);
  await finish();
  await close();
  const input = { cwd: home, conversationId: app, text: "follow up" };
  const turnId = randomUUID();
  const requestId = randomUUID();
  const entry = submission(home, input, turnId);
  await entry.reserve(requestId, projectId, 2, 1);
  const file = join(dataRoot(home), "starts", entry.key + ".json");
  const row = JSON.parse(await readFile(file, "utf8"));
  expect(row.preparing).toBe(process.pid);
  const pending = join(dataRoot(home), "pending", requestId + ".json");
  await writeFile(
    pending,
    JSON.stringify({
      requestId,
      startKey: entry.key,
      conversationId: app,
      afterStep: 1,
      marker: "[codexhost:" + requestId + "]",
    }),
  );
  // Keep the dead writer's exact on-disk state, without killing a test worker.
  close = await startSidecar();
  await expect(client.history(app, home)).rejects.toMatchObject({ code: "sessionBusy" });
  await close();
  const child = spawnSync(process.execPath, ["-e", ""], { windowsHide: true });
  expect(child.status).toBe(0);
  await writeFile(file, JSON.stringify({ ...row, preparing: child.pid }));
  const orphan = join(dirname(pending), requestId + "." + app + ".normal.stop");
  await writeFile(orphan, "");
  close = await startSidecar();
  expect((await client.history(app, home)).map((t) => t.text)).toEqual(["first"]);
  const second = await client.start(input, signal, turnId);
  await finish();
  expect((await client.wait(second.requestId, signal)).reply).toBe("answer 1");
  expect(await readdir(join(dataRoot(home), "pending"))).toEqual([]);
  expect(prompts).toHaveLength(2);
});

it.each(["wait", "import"])(
  "recovers a normal Stop after the first read window via %s without resending",
  async (via) => {
    const client = await connect(home, home);
    const signal = AbortSignal.timeout(3000);
    const first = await client.start({ cwd: home, text: "late" }, signal);
    const file = transcriptPath(home, app);
    await mkdir(dirname(file), { recursive: true });
    const input = {
      step_index: 0,
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      content: prompts[0],
    };
    await writeFile(file, JSON.stringify(input));
    await handleStop(home, {
      conversationId: app,
      rootConversationId: app,
      transcriptPath: file,
      hookEventName: "Stop",
      fullyIdle: true,
      terminationReason: "NO_TOOL_CALL",
    });
    await writeFile(
      file,
      "\n" +
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          source: "MODEL",
          status: "DONE",
          content: "late answer",
        }),
      { flag: "a" },
    );
    if (via === "import") {
      const imported = await connect(home, home, app);
      expect(await imported.history(app, home)).toMatchObject([
        { requestId: first.requestId, reply: "late answer", status: "succeeded" },
      ]);
    }
    expect(await client.wait(first.requestId, signal)).toMatchObject({
      reply: "late answer",
      status: "succeeded",
    });
    expect(prompts).toHaveLength(1);
  },
);

it("retains a candidate ID when Orchestrator creation is interrupted before dispatch", async () => {
  await close();
  const dir = join(dataRoot(home), "unpaired");
  let beforeSend: string[] = [];
  close = await startSidecar(async () => {
    beforeSend = await readdir(dir);
    throw new Error("Lost StartCascade acknowledgement");
  });
  const thread = randomUUID();
  const client = await connect(home, home, undefined, thread);
  const signal = AbortSignal.timeout(3000);
  const input = { cwd: home, text: "private", model: "orchestrator", planner: "opus-low" };
  await expect(client.start(input, signal)).rejects.toMatchObject({ code: "nativeFailure" });
  expect(requests).toMatchObject([{ method: "StartCascade" }]);
  const start = requests[0] as { body: { cascadeId: string } };
  const name = start.body.cascadeId + ".json";
  expect(beforeSend).toEqual([name]);
  const link = JSON.parse(await readFile(join(dir, name), "utf8"));
  expect(link).toEqual({
    requestId: expect.any(String),
    projectId,
    startKey: submission(home, input, randomUUID(), thread).key,
  });
  expect(await readdir(join(dataRoot(home), "pending"))).toEqual([]);
  expect(await client.recoverThread?.()).toBeUndefined();
});

it("releases only definite refusals when the Hub declines a message", async () => {
  const daemon = join(home, ".gemini", "antigravity", "daemon");
  await mkdir(daemon, { recursive: true });
  let status = 403,
    code = "permission_denied";
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ code }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw Error("Missing fixture address");
    await writeFile(
      join(daemon, "hub_" + address.port + ".json"),
      JSON.stringify({
        pid: process.ppid,
        httpPort: address.port,
        csrfToken: "test",
        subclientType: "hub",
      }),
    );
    await close();
    close = await startSidecar(undefined, undefined, await localHub(home));
    const signal = AbortSignal.timeout(4000);
    const input = { cwd: home, text: "test", model: "orchestrator", planner: "opus-low" };
    const client = await connect(home, home, undefined, randomUUID());
    for (const pair of [
      [405, "unimplemented"],
      [415, "unknown"],
    ] as const) {
      [status, code] = pair;
      await expect(client.start(input, signal)).rejects.toMatchObject({ code: "nativeFailure" });
      expect(await readdir(join(dataRoot(home), "pending"))).toEqual([]);
      const start = requests.at(-1) as { body: { cascadeId: string } };
      expect(await readdir(join(dataRoot(home), "unpaired"))).toContain(
        start.body.cascadeId + ".json",
      );
    }
    for (const pair of [
      [500, "internal"],
      [403, "permission_denied"],
      [401, "unauthenticated"],
      [400, "invalid_argument"],
      [400, "failed_precondition"],
      [400, "unknown"],
      [503, "unavailable"],
    ] as const) {
      [status, code] = pair;
      const other = await connect(home, home, undefined, randomUUID());
      const prior = await readdir(join(dataRoot(home), "pending"));
      await expect(other.start(input, signal)).rejects.toThrow(/unconfirmed/iu);
      const pending = await readdir(join(dataRoot(home), "pending"));
      expect(pending).toHaveLength(prior.length + 1);
      await expect(other.start(input, signal)).rejects.toThrow(/unconfirmed/iu);
      expect(await readdir(join(dataRoot(home), "pending"))).toEqual(pending);
      if (status === 400 || status === 401 || status === 403) {
        // The Hub can publish the input after the client sees a response.
        const start = requests.at(-1) as { body: { cascadeId: string } };
        const id = start.body.cascadeId;
        const file = transcriptPath(home, id);
        await mkdir(dirname(file), { recursive: true });
        const requestId = pending.find((n) => !prior.includes(n))!.slice(0, -5);
        await writeFile(
          file,
          JSON.stringify({
            step_index: 0,
            type: "USER_INPUT",
            source: "USER_EXPLICIT",
            content: "[codexhost:" + requestId + "]",
          }),
        );
        expect(await other.recoverThread?.()).toEqual({ requestId, conversationId: id });
      }
    }
    await close();
    close = await startSidecar();
    const sent = await client.start({ cwd: home, text: "corrected", model: "flash_lite" }, signal);
    await finish();
    expect((await client.wait(sent.requestId, signal)).reply).toBe("answer 0");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

function systemPayload(header: string, kind: string) {
  const text = Buffer.from(header + "info");
  const body = Buffer.concat([
    Buffer.from([10, text.length]),
    text,
    ...(kind === "system"
      ? [Buffer.from([34, 8, 26, 6]), Buffer.from(kind)]
      : [Buffer.from([26, kind.length]), Buffer.from(kind)]),
  ]);
  return Buffer.concat([Buffer.from([146, 7, body.length]), body]);
}

it("continues live tools past a verified system notice and stops at an agent message", async () => {
  const client = await connect(home, home);
  const signal = AbortSignal.timeout(3500);
  const { requestId } = await client.start(
    { cwd: home, text: "test", model: "flash_lite" },
    signal,
  );
  await finish();
  const db = await nativeConversation();
  try {
    db.exec(
      "ALTER TABLE steps ADD COLUMN status INTEGER; ALTER TABLE steps ADD COLUMN metadata BLOB",
    );
    const header = "[Message] sender=system priority=MESSAGE_PRIORITY_LOW content=";
    const insert = db.prepare("INSERT INTO steps VALUES(?,?,101,3,X'1805')");
    insert.run(1, systemPayload(header, "system"));
    insert.run(3, systemPayload(header, "agent_message"));
    const message = { type: "SYSTEM_MESSAGE", source: "SYSTEM", content: header + "info" };
    const planner = { type: "PLANNER_RESPONSE", source: "MODEL" };
    await writeFile(
      transcriptPath(home, app),
      [
        { type: "USER_INPUT", source: "USER_EXPLICIT", content: prompts[0] },
        message,
        { ...planner, tool_calls: [{ name: "search" }] },
        message,
        { ...planner, tool_calls: [{ name: "unrelated" }] },
      ]
        .map((s, step_index) => JSON.stringify({ ...s, status: "DONE", step_index }))
        .join("\n"),
    );
    const names: string[] = [];
    await client.wait(requestId, signal, (name) => names.push(name));
    expect(names).toEqual(["search"]);
  } finally {
    db.close();
  }
});

it("does not treat a Desktop system notice as an independent agent invocation", async () => {
  const file = transcriptPath(home, app);
  await mkdir(dirname(file), { recursive: true });
  const header = "[Message] sender=system priority=MESSAGE_PRIORITY_LOW content=";
  const db = await nativeConversation();
  try {
    db.exec(
      "ALTER TABLE steps ADD COLUMN status INTEGER; ALTER TABLE steps ADD COLUMN metadata BLOB",
    );
    const message = (kind: string) =>
      db
        .prepare("INSERT OR REPLACE INTO steps VALUES(1,?,101,3,X'1805')")
        .run(systemPayload(header, kind));
    await writeFile(
      file,
      [
        { type: "USER_INPUT", source: "USER_EXPLICIT", content: "manual" },
        { type: "SYSTEM_MESSAGE", source: "SYSTEM", content: header + "info" },
        { type: "PLANNER_RESPONSE", source: "MODEL", content: "answer" },
      ]
        .map((s, step_index) => JSON.stringify({ ...s, status: "DONE", step_index }))
        .join("\n"),
    );
    const client = await connect(home, home, app);
    message("agent_message");
    await expect(client.history(app, home, "align")).rejects.toMatchObject({ code: "sessionBusy" });
    message("system");
    expect(await client.history(app, home, "align")).toMatchObject([{ reply: "answer" }]);
  } finally {
    db.close();
  }
});

async function checkMissingSummary(origin: "import" | "managed") {
  await close();
  const signal = AbortSignal.timeout(10000);
  const root = dataRoot(home);
  const requestId = randomUUID();
  const trajectoryId = randomUUID();
  const marker = "[codexhost:" + requestId + "]";
  const uri = pathToFileURL(home).href;
  const metadata = { projectId, rootConversationId: app, workspaceUris: [uri] };
  const summary = {
    status: "CASCADE_RUN_STATUS_IDLE",
    stepCount: 3,
    trajectoryId,
    trajectoryMetadata: metadata,
    hasActiveChildren: true,
    lastUserInputStepIndex: 0,
  };
  close = await serve(
    home,
    home,
    async (args) => {
      if (args[0] === "get-conversation-metadata") return { conversationMetadata: { metadata } };
      if (args[0] === "send-message" && args.at(-2) === app) {
        prompts.push(args.at(-1)!);
        return { sendMessage: { recipientId: app } };
      }
      throw Error("Unexpected operation");
    },
    [],
    async (method) => {
      if (method === "GetAllCascadeTrajectories")
        return { trajectorySummaries: { [app]: summary } };
      throw Error("Menu unavailable");
    },
  );
  const folder = join(home, ".gemini", "antigravity");
  const file = transcriptPath(home, app);
  await mkdir(dirname(file), { recursive: true });
  const header = "[Message] sender=system priority=MESSAGE_PRIORITY_LOW content=";
  const rows = [
    { type: "USER_INPUT", source: "USER_EXPLICIT", content: "first\n\n" + marker },
    { type: "SYSTEM_MESSAGE", source: "SYSTEM", content: header + "info" },
    { type: "PLANNER_RESPONSE", source: "MODEL", content: "original reply" },
  ];
  const save = (steps: object[] = rows) =>
    writeFile(
      file,
      steps.map((s, step_index) => JSON.stringify({ step_index, status: "DONE", ...s })).join("\n"),
    );
  await save();
  await writeFile(
    join(root, "sessions", app + ".json"),
    JSON.stringify({
      cwd: home,
      turns: [{ requestId, text: "first" }],
    }),
  );
  await writeFile(
    join(root, "completed", requestId + ".json"),
    JSON.stringify({
      conversationId: app,
      requestId,
      status: "succeeded",
      reply: "original reply",
    }),
  );
  const index = new DatabaseSync(join(folder, "conversation_summaries.db"));
  const db = await nativeConversation();
  const adapter = new DesktopAdapter({
    platform: "win32",
    environment: { USERPROFILE: home },
    managedRemoteHost: false,
  });
  const nativeRef = {
    harnessId: adapter.harnessId,
    nativeSessionId: app,
    locator: "desktop-transcript-v1",
    formatVersion: 1,
  } as const;
  const read = () => adapter.readSnapshot({ cwd: home, nativeRef });
  try {
    index.exec(
      "CREATE TABLE conversation_summaries(conversation_id,title,last_modified_time,workspace_uris,status,not_fully_idle,project_id,parent_conversation_id,killed,step_count)",
    );
    db.exec(
      "ALTER TABLE trajectory_meta ADD COLUMN trajectory_id TEXT; ALTER TABLE steps ADD COLUMN status INTEGER; ALTER TABLE steps ADD COLUMN metadata BLOB; CREATE TABLE trajectory_metadata_blob(data BLOB); INSERT INTO steps VALUES(2,'answer',15,3,NULL); INSERT INTO executor_metadata VALUES(0,X'08041802')",
    );
    db.prepare("UPDATE trajectory_meta SET trajectory_id=?").run(trajectoryId);
    const field = (tag: number, value: string) =>
      Buffer.concat([Buffer.from([tag, Buffer.byteLength(value)]), Buffer.from(value)]);
    db.prepare("INSERT INTO trajectory_metadata_blob VALUES(?)").run(
      Buffer.concat([field(50, app), field(58, uri), Buffer.from([146]), field(1, projectId)]),
    );
    db.prepare("INSERT INTO steps VALUES(0,?,14,3,NULL)").run(Buffer.from(marker));
    db.prepare("INSERT INTO steps VALUES(1,?,101,3,X'1805')").run(systemPayload(header, "system"));
    const client = await connect(home, home, app);
    const send = () =>
      client.start({ cwd: home, conversationId: app, model: "flash_lite", text: "next" }, signal);
    expect(await read()).toMatchObject({
      ok: true,
      value: { turns: [{ items: [{ item: { text: "original reply" } }] }] },
    });
    expect(await adapter.readSnapshot({ cwd: folder, nativeRef })).toMatchObject({ ok: false });
    index
      .prepare(
        "INSERT INTO conversation_summaries(conversation_id,killed,step_count) VALUES (?,1,3)",
      )
      .run(app);
    expect(await read()).toMatchObject({ ok: false });
    index.exec("DELETE FROM conversation_summaries");
    await expect(send()).rejects.toMatchObject({ code: "sessionBusy" });
    summary.hasActiveChildren = false;
    summary.stepCount = 4;
    await expect(send()).rejects.toMatchObject({ code: "sessionBusy" });
    summary.stepCount = 3;
    summary.trajectoryId = randomUUID();
    await expect(send()).rejects.toMatchObject({ code: "sessionBusy" });
    summary.trajectoryId = trajectoryId;
    const complete = JSON.stringify({
      conversationId: app,
      requestId,
      status: "succeeded",
      reply: "different",
    });
    const receiptPath = join(root, "completed", requestId + ".json");
    const receipt = await readFile(receiptPath, "utf8");
    await writeFile(receiptPath, complete);
    expect(await read()).toMatchObject({ ok: false });
    await writeFile(receiptPath, receipt);
    db.exec("INSERT INTO steps VALUES(3,'other',14,3,NULL)");
    expect(await read()).toMatchObject({ ok: false });
    db.exec("DELETE FROM steps WHERE idx=3");
    expect(prompts).toHaveLength(0);
    const next = await send();
    expect(prompts).toHaveLength(1);
    rows.push(
      { type: "USER_INPUT", source: "USER_EXPLICIT", content: prompts[0]! },
      { type: "PLANNER_RESPONSE", source: "MODEL", content: "second answer" },
    );
    await save();
    db.prepare("INSERT INTO steps VALUES(3,?,14,3,NULL)").run(Buffer.from(prompts[0]!));
    db.exec(
      "INSERT INTO steps VALUES(4,'ok',15,3,NULL); INSERT INTO executor_metadata VALUES(1,X'08041804')",
    );
    summary.stepCount = 5;
    summary.lastUserInputStepIndex = 3;
    await handleStop(home, {
      conversationId: app,
      rootConversationId: app,
      transcriptPath: file,
      hookEventName: "Stop",
      fullyIdle: true,
      terminationReason: "NO_TOOL_CALL",
    });
    expect(
      await readFile(join(root, "completed", next.requestId + ".json"), "utf8").then(JSON.parse),
    ).toMatchObject({ reply: "second answer" });
    expect((await read()).ok).toBe(true);

    // A normal, fully idle Stop with a blank planner records a failed Turn.
    const blank = await send();
    const planner = { type: "PLANNER_RESPONSE", source: "MODEL", content: "  " };
    rows.push({ type: "USER_INPUT", source: "USER_EXPLICIT", content: prompts[1]! });
    await save([...rows, planner]);
    db.prepare("INSERT INTO steps VALUES(5,?,14,3,NULL)").run(Buffer.from(prompts[1]!));
    db.exec(
      "INSERT INTO steps VALUES(6,'',15,3,NULL); INSERT INTO executor_metadata VALUES(2,X'08041806')",
    );
    summary.stepCount = 7;
    summary.lastUserInputStepIndex = 5;
    await handleStop(home, {
      conversationId: app,
      rootConversationId: app,
      transcriptPath: file,
      hookEventName: "Stop",
      fullyIdle: true,
      terminationReason: "NO_TOOL_CALL",
    });
    expect(
      await readFile(join(root, "completed", blank.requestId + ".json"), "utf8").then(JSON.parse),
    ).toMatchObject({ status: "failed", reply: "" });

    for (const tail of [
      [{ ...planner, tool_calls: [{ name: "read" }] }],
      [{ ...planner, content: "different" }],
      [planner, { type: "USER_INPUT", source: "USER_EXPLICIT", content: "later" }],
    ]) {
      await save([...rows, ...tail]);
      expect((await read()).ok).toBe(false);
    }
    await save([...rows, planner]);
    db.exec("UPDATE steps SET status=7 WHERE idx=6");
    expect((await read()).ok).toBe(false);
    db.exec("UPDATE steps SET status=3 WHERE idx=6");
    summary.hasActiveChildren = true;
    await expect(send()).rejects.toMatchObject({ code: "sessionBusy" });
    expect(prompts).toHaveLength(2);
    summary.hasActiveChildren = false;
    expect((await read()).ok).toBe(true);
    await expect(send()).resolves.toMatchObject({ conversationId: app });
    expect(prompts).toHaveLength(3);
    // A cancelled tool can be the last visible step with no summary row.
    // Require the bound executor, not just a receipt, to confirm the stop.
    const cancelled = prompts[2]!.split("[codexhost:").at(-1)!.slice(0, -1);
    rows.push(planner, { type: "USER_INPUT", source: "USER_EXPLICIT", content: prompts[2]! });
    const tail = { type: "GENERIC", source: "MODEL", content: "" };
    await save([...rows, tail]);
    db.prepare("INSERT INTO steps VALUES(7,?,14,3,NULL)").run(Buffer.from(prompts[2]!));
    db.exec(
      "INSERT INTO steps VALUES(8,'',132,3,NULL); INSERT INTO executor_metadata VALUES(3,X'08041808')",
    );
    summary.stepCount = 9;
    summary.lastUserInputStepIndex = 7;
    await writeFile(
      join(root, "completed", cancelled + ".json"),
      JSON.stringify({
        conversationId: app,
        requestId: cancelled,
        status: "cancelled",
        reply: "",
      }),
    );
    expect((await read()).ok).toBe(false);
    db.exec("UPDATE executor_metadata SET data=X'08021808' WHERE idx=3");
    await save([...rows, tail, { type: "USER_INPUT", source: "USER_EXPLICIT", content: "later" }]);
    expect((await read()).ok).toBe(false);
    await save([...rows, tail]);
    summary.hasActiveChildren = true;
    expect((await read()).ok).toBe(false);
    summary.hasActiveChildren = false;
    const resumed = await read();
    if (!resumed.ok) throw Error(resumed.error.message);
    expect(resumed.value.turns.at(-1)).toMatchObject({
      nativeTurnRef: { nativeTurnKey: cancelled },
      outcome: { status: "cancelled" },
    });
    const connected = await connect(home, home, origin === "import" ? app : undefined);
    const resume = () =>
      connected.start(
        { cwd: home, conversationId: app, model: "flash_lite", text: "resume" },
        signal,
      );
    summary.hasActiveChildren = true;
    await expect(resume()).rejects.toMatchObject({ code: "sessionBusy" });
    summary.hasActiveChildren = false;
    index
      .prepare(
        "INSERT INTO conversation_summaries(conversation_id,parent_conversation_id,status,not_fully_idle) VALUES (?,?,'CASCADE_RUN_STATUS_RUNNING',1)",
      )
      .run(randomUUID(), app);
    await expect(resume()).rejects.toMatchObject({ code: "sessionBusy" });
    index.exec("DELETE FROM conversation_summaries WHERE parent_conversation_id IS NOT NULL");
    await expect(resume()).resolves.toMatchObject({ conversationId: app });
    expect(prompts).toHaveLength(4);
  } finally {
    await adapter.close();
    db.close();
    index.close();
  }
}
it.each(["import", "managed"] as const)(
  "opens an already bound %s when the Desktop summary is missing and rechecks the Hub on send",
  checkMissingSummary,
);
