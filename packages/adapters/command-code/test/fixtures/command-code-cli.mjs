#!/usr/bin/env node
// Synthetic Command Code CLI 1.100.1 for adapter tests. No network or real model calls.
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

const rawArgv = process.argv.slice(2);
const argv = rawArgv.filter((arg) => arg !== "--no-auto-update");
const scenario = process.env.COMMAND_CODE_FIXTURE_SCENARIO ?? "ready";
const home = process.env.HOME ?? process.env.USERPROFILE ?? os.homedir();
const VERSION = "1.100.1";
const SESSION_ID = "11111111-1111-4111-8111-111111111111";

if (process.env.COMMAND_CODE_FIXTURE_LOG) {
  appendFileSync(
    process.env.COMMAND_CODE_FIXTURE_LOG,
    `${JSON.stringify({
      argv,
      pid: process.pid,
      cwd: process.cwd(),
      hasApiKey: Boolean(process.env.COMMAND_CODE_API_KEY),
      apiKeyHash: process.env.COMMAND_CODE_API_KEY
        ? createHash("sha256").update(process.env.COMMAND_CODE_API_KEY).digest("hex").slice(0, 16)
        : null,
      delegation: process.env.CODEXHOST_THREAD_ID ?? null,
    })}\n`,
  );
}

function nativeAuthenticated() {
  if (scenario === "signed-out") return false;
  if (process.env.COMMAND_CODE_API_KEY?.trim()) return true;
  try {
    const value = JSON.parse(readFileSync(path.join(home, ".commandcode", "auth.json"), "utf8"));
    return typeof value.apiKey === "string" && value.apiKey.trim().length > 0;
  } catch {
    return false;
  }
}

if (argv[0] === "--version") {
  process.stdout.write(`${VERSION}\n`);
  process.exit(0);
}

if (argv[0] === "status") {
  if (!nativeAuthenticated()) {
    process.stdout.write(`${JSON.stringify({ authenticated: false, version: VERSION })}\n`);
    process.exit(1);
  }
  process.stdout.write(
    `${JSON.stringify({
      authenticated: true,
      version: VERSION,
      user: "Fixture User",
      provider: "command-code",
      model: "fixture/model-a",
    })}\n`,
  );
  process.exit(0);
}

if (argv[0] !== "acp") {
  process.stderr.write(`unknown command: ${argv.join(" ")}\n`);
  process.exit(2);
}

const write = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const notify = (method, params) => write({ jsonrpc: "2.0", method, params });
const notifyUpdate = (sessionId, update) => notify("session/update", { sessionId, update });
const response = (id, result) => write({ jsonrpc: "2.0", id, result });
const errorResponse = (id, code, message, data) =>
  write({
    jsonrpc: "2.0",
    id,
    error: { code, message, ...(data === undefined ? {} : { data }) },
  });

const modelCatalog = [
  { id: "fixture/model-a", name: "Fixture Model A", efforts: ["default", "low", "high"] },
  { id: "fixture/model-b", name: "Fixture Model B", efforts: ["off"] },
];
const modeCatalog =
  scenario === "no-bypass"
    ? [
        ["default", "Standard", "Ask before running tools that change anything."],
        ["auto-accept", "Accept Edits", "Auto-accept file edits; still ask for riskier actions."],
        ["plan", "Plan", "Research and plan only — no edits or commands."],
        ["dont-ask", "Don't Ask", "Run without prompting, keeping the safety rails on."],
      ]
    : [
        ["default", "Standard", "Ask before running tools that change anything."],
        ["auto-accept", "Accept Edits", "Auto-accept file edits; still ask for riskier actions."],
        ["plan", "Plan", "Research and plan only — no edits or commands."],
        ["dont-ask", "Don't Ask", "Run without prompting, keeping the safety rails on."],
        ["bypass", "Bypass Permissions", "Skip every permission check (use with care)."],
      ];

let sessionId = SESSION_ID;
let cwd = process.cwd();
let currentModel = "fixture/model-a";
let currentEffort = "default";
let currentMode = "default";
let closed = false;
let promptCount = 0;
let transcriptEntries = [];
let serverRequestId = 0;
const serverRequests = new Map();
const cancelWaiters = new Set();

function selectedModel() {
  return modelCatalog.find((model) => model.id === currentModel) ?? modelCatalog[0];
}

function configOptions() {
  const model = selectedModel();
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: currentModel,
      options: modelCatalog.map(({ id, name }) => ({ value: id, name })),
    },
    {
      id: "effort",
      name: "Effort",
      description: "Reasoning effort for the current model",
      category: "thought_level",
      type: "select",
      currentValue: currentEffort,
      options: model.efforts.map((value) => ({
        value,
        name: value.charAt(0).toUpperCase() + value.slice(1),
      })),
    },
  ];
}

function stateBlocks() {
  return {
    modes: {
      currentModeId: currentMode,
      availableModes: modeCatalog.map(([id, name, description]) => ({
        id,
        name,
        description,
      })),
    },
    configOptions: configOptions(),
    models: {
      currentModelId: currentModel,
      availableModels: modelCatalog.map(({ id, name }) => ({ modelId: id, name })),
    },
  };
}

const availableCommands = [
  { name: "compact", description: "Summarize the conversation so far", input: null },
  { name: "review", description: "Review code", input: { hint: "arguments" } },
  { name: "model", description: "Desktop-owned command" },
  { name: "loop", description: "Work that outlives the Turn" },
  { name: "skill:config", description: "Inspect configuration", input: { hint: "arguments" } },
];

function sendCommands() {
  notifyUpdate(sessionId, {
    sessionUpdate: "available_commands_update",
    availableCommands,
  });
}

function transcriptFile(id = sessionId) {
  return path.join(home, ".commandcode", "projects", "fixture-project", `${id}.jsonl`);
}

function loadTranscript(id) {
  const file = transcriptFile(id);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

function saveTranscript(entries, id = sessionId) {
  const file = transcriptFile(id);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
}

function timestamp() {
  return new Date().toISOString();
}

function ensureTranscript() {
  if (transcriptEntries.length) return;
  transcriptEntries = [
    { type: "session", version: 3, id: sessionId, timestamp: timestamp(), cwd: path.resolve(cwd) },
  ];
}

function appendUserMessage(text) {
  ensureTranscript();
  const entry = {
    type: "message",
    id: randomUUID().slice(0, 8),
    parentId: null,
    timestamp: timestamp(),
    message: {
      role: "user",
      content: [{ type: "text", text }],
      meta: { source: "user", createdAt: Date.now(), messageId: randomUUID() },
    },
  };
  transcriptEntries.push(entry);
  return entry;
}

function appendAssistantMessage(text, extra = {}) {
  ensureTranscript();
  const entry = {
    type: "message",
    id: randomUUID().slice(0, 8),
    parentId: null,
    timestamp: timestamp(),
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
      meta: { source: "model", createdAt: Date.now(), messageId: randomUUID() },
    },
    model: currentModel,
  };
  Object.assign(entry, extra);
  transcriptEntries.push(entry);
  return entry;
}

function requestClient(method, params) {
  const id = `fixture-server-${++serverRequestId}`;
  return new Promise((resolve) => {
    serverRequests.set(id, resolve);
    write({ jsonrpc: "2.0", id, method, params });
  });
}

async function streamPermissionAndQuestion(sessionId) {
  const approval = await requestClient("session/request_permission", {
    sessionId,
    toolCall: {
      toolCallId: "approval-tool",
      title: "Shell: echo approval",
      kind: "execute",
      status: "pending",
      rawInput: { command: "echo approval", cwd },
    },
    options: [
      { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
      { optionId: "allow_always", name: "Always allow", kind: "allow_always" },
      { optionId: "reject_once", name: "Reject", kind: "reject_once" },
      { optionId: "reject_always", name: "Always reject", kind: "reject_always" },
    ],
  });
  const approvalOutcome =
    approval?.result?.outcome?.outcome === "selected"
      ? approval.result.outcome.optionId
      : "cancelled";
  notifyUpdate(sessionId, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: `Approval: ${approvalOutcome}. ` },
  });
  const question = await requestClient("session/request_permission", {
    sessionId,
    toolCall: {
      toolCallId: "question-tool",
      title: "Choose a fixture option",
      kind: "other",
      status: "pending",
      rawInput: { question: "Pick one", options: ["Alpha", "Beta"] },
    },
    options: [
      { optionId: "option_0", name: "Alpha", kind: "allow_once" },
      { optionId: "option_1", name: "Beta", kind: "allow_once" },
    ],
  });
  const questionOutcome =
    question?.result?.outcome?.outcome === "selected"
      ? question.result.outcome.optionId
      : "cancelled";
  notifyUpdate(sessionId, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: `Picked: ${questionOutcome}.` },
  });
  return { approvalOutcome, questionOutcome };
}

function sendSimplePromptUpdates() {
  notifyUpdate(sessionId, {
    sessionUpdate: "agent_thought_chunk",
    content: { type: "text", text: "Planning" },
  });
  notifyUpdate(sessionId, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "Hello " },
  });
  notifyUpdate(sessionId, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "from fixture" },
  });
  notifyUpdate(sessionId, {
    sessionUpdate: "usage_update",
    used: 42,
    size: 1000,
    cost: { amount: 0.0125, currency: "USD" },
  });
}

function sendToolPromptUpdates() {
  notifyUpdate(sessionId, {
    sessionUpdate: "agent_thought_chunk",
    content: { type: "text", text: "Planning tools" },
  });
  notifyUpdate(sessionId, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "Working" },
  });
  notifyUpdate(sessionId, {
    sessionUpdate: "tool_call",
    toolCallId: "shell-1",
    title: "Shell: echo ok",
    kind: "execute",
    status: "pending",
    rawInput: { command: "echo ok", cwd },
  });
  notifyUpdate(sessionId, {
    sessionUpdate: "tool_call_update",
    toolCallId: "shell-1",
    status: "in_progress",
  });
  notifyUpdate(sessionId, {
    sessionUpdate: "tool_call_update",
    toolCallId: "shell-1",
    status: "completed",
    content: [{ type: "content", content: { type: "text", text: "ok\n" } }],
  });
  notifyUpdate(sessionId, {
    sessionUpdate: "tool_call",
    toolCallId: "edit-1",
    title: "Edit: src/app.ts",
    kind: "edit",
    status: "pending",
    rawInput: { file_path: "src/app.ts", old_string: "a", new_string: "b" },
    locations: [{ path: "src/app.ts" }],
    content: [{ type: "diff", path: "src/app.ts", oldText: "a", newText: "b" }],
  });
  notifyUpdate(sessionId, {
    sessionUpdate: "tool_call_update",
    toolCallId: "edit-1",
    status: "completed",
    content: [{ type: "diff", path: "src/app.ts", oldText: "a", newText: "b" }],
  });
  notifyUpdate(sessionId, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "All done" },
  });
  notifyUpdate(sessionId, {
    sessionUpdate: "usage_update",
    used: 64,
    size: 1000,
    cost: { amount: 0.02, currency: "USD" },
  });
}

function writeSimpleTranscript(text) {
  appendUserMessage(text);
  appendAssistantMessage("Hello from fixture", {
    message: {
      role: "assistant",
      content: [{ type: "text", text: "Hello from fixture" }],
      meta: { source: "model", createdAt: Date.now(), messageId: randomUUID() },
    },
  });
  saveTranscript(transcriptEntries);
}

function writeToolTranscript(text, extraEntries = []) {
  appendUserMessage(text);
  const entry = {
    type: "message",
    id: randomUUID().slice(0, 8),
    parentId: null,
    timestamp: timestamp(),
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Planning tools" },
        { type: "text", text: "Working" },
        {
          type: "tool_use",
          id: "shell-1",
          name: "shell_command",
          input: { command: "echo ok", cwd },
        },
        {
          type: "tool_use",
          id: "edit-1",
          name: "edit_file",
          input: { file_path: "src/app.ts", old_string: "a", new_string: "b" },
        },
      ],
      meta: { source: "model", createdAt: Date.now(), messageId: randomUUID() },
    },
    model: currentModel,
  };
  transcriptEntries.push(entry);
  transcriptEntries.push({
    type: "message",
    id: randomUUID().slice(0, 8),
    parentId: entry.id,
    timestamp: timestamp(),
    message: {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "shell-1", content: [{ type: "text", text: "ok\n" }] },
        { type: "tool_result", tool_use_id: "edit-1", content: [{ type: "text", text: "Edited" }] },
      ],
      meta: { source: "tool", messageId: randomUUID() },
    },
  });
  transcriptEntries.push({
    type: "message",
    id: randomUUID().slice(0, 8),
    parentId: null,
    timestamp: timestamp(),
    message: {
      role: "assistant",
      content: [{ type: "text", text: "All done" }],
      meta: { source: "model", createdAt: Date.now(), messageId: randomUUID() },
    },
    model: currentModel,
  });
  transcriptEntries.push(...extraEntries);
  saveTranscript(transcriptEntries);
}

async function handlePrompt(id, params) {
  const input = Array.isArray(params.prompt) ? params.prompt : [];
  const text = input
    .flatMap((part) => (part?.type === "text" && typeof part.text === "string" ? [part.text] : []))
    .join("\n");
  const sid = sessionId;
  promptCount += 1;
  if (text.startsWith("/compact")) {
    notifyUpdate(sid, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Nothing to compact yet." },
    });
    response(id, { stopReason: "end_turn" });
    return;
  }
  if (scenario === "fault-after-response") {
    response(id, { stopReason: "end_turn" });
    setTimeout(() => process.exit(1), 100);
    return;
  }
  if (scenario === "late-transcript") {
    notifyUpdate(sid, { sessionUpdate: "usage_update", used: 12, size: 1000 });
    response(id, { stopReason: "end_turn" });
    const signalFile = process.env.COMMAND_CODE_FIXTURE_SIGNAL_FILE;
    if (!signalFile) return;
    const timer = setInterval(() => {
      if (!existsSync(signalFile)) return;
      clearInterval(timer);
      transcriptEntries = loadTranscript();
      writeSimpleTranscript(text);
      writeFileSync(`${signalFile}.done`, "done");
    }, 20);
    return;
  }
  if (scenario === "error") {
    transcriptEntries = loadTranscript();
    appendUserMessage(text);
    saveTranscript(transcriptEntries);
    errorResponse(
      id,
      -32603,
      "POST /v1/generate → 400 error: You have insufficient credits to make this request. Please purchase more credits to continue using the service.",
      { status: 400 },
    );
    return;
  }
  if (scenario === "auth-error") {
    errorResponse(id, -32000, "Not authenticated. Run `cmd login` in a terminal, then retry.");
    return;
  }
  if (scenario === "cancel") {
    transcriptEntries = loadTranscript();
    appendUserMessage(text);
    saveTranscript(transcriptEntries);
    notifyUpdate(sid, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Partial" },
    });
    await new Promise((resolve) => {
      if (closed) return resolve();
      cancelWaiters.add(resolve);
    });
    response(id, { stopReason: "cancelled" });
    return;
  }
  if (scenario === "interactions") {
    transcriptEntries = loadTranscript();
    const interactions = await streamPermissionAndQuestion(sid);
    appendUserMessage(text);
    const entry = appendAssistantMessage(
      `Approval: ${interactions.approvalOutcome}. Picked: ${interactions.questionOutcome}.`,
      {
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Approval and question complete." }],
          meta: { source: "model", createdAt: Date.now(), messageId: randomUUID() },
        },
      },
    );
    saveTranscript(transcriptEntries);
    void entry;
    response(id, { stopReason: "end_turn" });
    return;
  }
  if (scenario === "max-turns") {
    transcriptEntries = loadTranscript();
    appendUserMessage(text);
    sendSimplePromptUpdates();
    response(id, { stopReason: "max_turn_requests" });
    return;
  }
  if (scenario === "tools") {
    transcriptEntries = loadTranscript();
    sendToolPromptUpdates();
    writeToolTranscript(text);
    response(id, { stopReason: "end_turn" });
    return;
  }
  if (text.startsWith("/review")) {
    transcriptEntries = loadTranscript();
    appendUserMessage(text);
    appendAssistantMessage("Reviewed.");
    saveTranscript(transcriptEntries);
    notifyUpdate(sid, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Reviewed." },
    });
    response(id, { stopReason: "end_turn" });
    return;
  }
  transcriptEntries = loadTranscript();
  sendSimplePromptUpdates();
  writeSimpleTranscript(text);
  response(id, { stopReason: "end_turn" });
  void promptCount;
}

function handleMessage(message) {
  if (!message || typeof message !== "object") return;
  if (message.id !== undefined && message.method === undefined) {
    const pending = serverRequests.get(message.id);
    if (pending) {
      serverRequests.delete(message.id);
      pending(message);
    }
    return;
  }
  const { id, method, params } = message;
  if (method === "session/cancel") {
    for (const resolve of [...cancelWaiters]) resolve();
    cancelWaiters.clear();
    return;
  }
  if (id === undefined) return;
  if (method === "initialize") {
    if (!nativeAuthenticated()) {
      errorResponse(id, -32000, "Not authenticated. Run `cmd login` in a terminal, then retry.");
      return;
    }
    response(id, {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { audio: false, image: true, embeddedContext: true },
        mcpCapabilities: { http: true, sse: false },
        sessionCapabilities: { list: {}, resume: {}, close: {} },
      },
      authMethods: [
        {
          id: "command-code-cli",
          name: "Command Code CLI login",
          description: "Sign in once with `command-code login` in a terminal.",
        },
      ],
      agentInfo: { name: "Command Code", version: VERSION },
    });
    return;
  }
  if (method === "authenticate") {
    if (!nativeAuthenticated()) {
      errorResponse(id, -32000, "Not authenticated. Run `cmd login` in a terminal, then retry.");
      return;
    }
    response(id, {});
    return;
  }
  if (method === "session/new") {
    if (!nativeAuthenticated()) {
      errorResponse(id, -32000, "Not authenticated. Run `cmd login` in a terminal first.");
      return;
    }
    cwd = params?.cwd;
    sessionId = SESSION_ID;
    currentModel = "fixture/model-a";
    currentEffort = "default";
    currentMode = "default";
    closed = false;
    transcriptEntries = [];
    response(id, { sessionId, ...stateBlocks() });
    setImmediate(sendCommands);
    return;
  }
  if (method === "session/resume" || method === "session/load") {
    if (!nativeAuthenticated()) {
      errorResponse(id, -32000, "Not authenticated. Run `cmd login` in a terminal first.");
      return;
    }
    const requested = params?.sessionId;
    const file = typeof requested === "string" ? transcriptFile(requested) : "";
    if (!requested || !file || !existsSync(file)) {
      errorResponse(id, -32602, `Unknown session: ${requested ?? "(missing sessionId)"}`);
      return;
    }
    sessionId = requested;
    cwd = params?.cwd ?? cwd;
    transcriptEntries = loadTranscript(requested);
    const header = transcriptEntries[0];
    if (typeof header?.cwd === "string") cwd = header.cwd;
    const lastModel = [...transcriptEntries]
      .reverse()
      .find((entry) => entry?.type === "message" && typeof entry.model === "string");
    if (lastModel && modelCatalog.some((model) => model.id === lastModel.model)) {
      currentModel = lastModel.model;
      currentEffort = selectedModel().efforts[0];
    }
    currentMode = "default";
    if (method === "session/load") {
      for (const entry of transcriptEntries.slice(1)) {
        if (entry?.type !== "message") continue;
        const content = entry.message?.content ?? [];
        if (entry.message?.role === "user") {
          for (const block of content) {
            if (block?.type === "text") {
              notifyUpdate(sessionId, {
                sessionUpdate: "user_message_chunk",
                content: { type: "text", text: block.text },
              });
            }
          }
        } else if (entry.message?.role === "assistant") {
          for (const block of content) {
            if (block?.type === "text") {
              notifyUpdate(sessionId, {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: block.text },
              });
            }
          }
        }
      }
    }
    response(id, stateBlocks());
    setImmediate(sendCommands);
    return;
  }
  if (method === "session/set_mode") {
    const modeId = params?.modeId;
    if (!modeCatalog.some(([id]) => id === modeId)) {
      errorResponse(id, -32602, `Unknown mode: ${String(modeId ?? "(missing)")}`);
      return;
    }
    currentMode = modeId;
    notifyUpdate(sessionId, { sessionUpdate: "current_mode_update", currentModeId: modeId });
    response(id, {});
    return;
  }
  if (method === "session/set_config_option") {
    const { configId, value } = params ?? {};
    if (configId === "model") {
      if (!modelCatalog.some((model) => model.id === value)) {
        errorResponse(id, -32602, `Unknown model: ${String(value ?? "(missing)")}`);
        return;
      }
      currentModel = value;
      currentEffort = selectedModel().efforts[0];
    } else if (configId === "effort") {
      if (!selectedModel().efforts.includes(value)) {
        errorResponse(id, -32602, `Unknown effort: ${String(value ?? "(missing)")}`);
        return;
      }
      currentEffort = value;
    } else {
      errorResponse(id, -32602, `Unknown config option: ${String(configId ?? "(missing)")}`);
      return;
    }
    const options = configOptions();
    notifyUpdate(sessionId, { sessionUpdate: "config_option_update", configOptions: options });
    response(id, { configOptions: options });
    return;
  }
  if (method === "session/set_model") {
    const modelId = params?.modelId;
    if (!modelCatalog.some((model) => model.id === modelId)) {
      errorResponse(id, -32602, `Unknown model: ${String(modelId ?? "(missing)")}`);
      return;
    }
    currentModel = modelId;
    currentEffort = selectedModel().efforts[0];
    notifyUpdate(sessionId, {
      sessionUpdate: "config_option_update",
      configOptions: configOptions(),
    });
    response(id, {});
    return;
  }
  if (method === "session/close") {
    closed = true;
    for (const resolve of [...cancelWaiters]) resolve();
    cancelWaiters.clear();
    response(id, {});
    return;
  }
  if (method === "session/list") {
    response(id, {
      sessions: existsSync(transcriptFile(SESSION_ID))
        ? [
            {
              sessionId: SESSION_ID,
              cwd: path.resolve(cwd),
              title: "Fixture session",
              updatedAt: timestamp(),
            },
          ]
        : [],
    });
    return;
  }
  if (method === "session/prompt") {
    handlePrompt(id, params ?? {}).catch((error) => {
      errorResponse(id, -32603, String(error));
    });
    return;
  }
  errorResponse(id, -32601, `Method not found: ${String(method)}`);
}

const input = createInterface({ input: process.stdin });
input.on("line", (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  try {
    handleMessage(message);
  } catch (error) {
    if (message?.id !== undefined) errorResponse(message.id, -32603, String(error));
  }
});
input.on("close", () => process.exit(0));
