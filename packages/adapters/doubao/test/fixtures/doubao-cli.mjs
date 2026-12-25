#!/usr/bin/env node
// Synthetic Doubao CLI 2.39.2: no installation, login or model request. Command output, errors
// and ACP shapes follow the native CLI (`doubao acp serve`, `auth status`, `model list --json`).
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
const scenario = process.env.DOUBAO_FIXTURE_SCENARIO ?? "ready";
const home = process.env.DOUBAO_FIXTURE_HOME;
if (process.env.DOUBAO_FIXTURE_LOG)
  appendFileSync(
    process.env.DOUBAO_FIXTURE_LOG,
    `${JSON.stringify({ argv, pid: process.pid, cwd: process.cwd(), delegation: process.env.CODEXHOST_THREAD_ID ?? null, runtimeToken: process.env.CODEXHOST_RUNTIME_TOKEN ?? null, runtimeEndpoint: process.env.CODEXHOST_RUNTIME_ENDPOINT ?? null, cliPath: process.env.CODEXHOST_CLI_PATH ?? null })}\n`,
  );

const signedOut = scenario === "signed-out";
const fail = (code, message, exitCode) => {
  process.stderr.write(`${code}: ${message}\n`);
  process.exit(exitCode);
};

if (argv[0] === "--version") {
  process.stdout.write("doubao 2.39.2\n");
  process.exit(0);
}
if (argv[0] === "auth" && argv[1] === "status") {
  if (signedOut) fail("login_required", "当前未登录，请运行 `doubao login` 登录", 4);
  process.stdout.write("已登录\n");
  process.exit(0);
}
if (argv[0] === "model" && argv[1] === "list") {
  if (signedOut) fail("login_required", "需要登录，请在终端运行 doubao login 后重新启动 CLI。", 4);
  process.stdout.write(
    `${JSON.stringify({
      ok: true,
      result: {
        type: "model_list",
        models: [
          {
            id: "doubao-seed-code",
            name: "Doubao Seed Code",
            is_default: true,
            efforts: ["low", "medium", "high"],
            default_effort: "medium",
          },
          { id: "doubao-lite", name: "Doubao Lite", is_default: false, efforts: [] },
        ],
      },
    })}\n`,
  );
  process.exit(0);
}
if (!(argv[0] === "acp" && argv[1] === "serve"))
  fail("invalid_arguments", `无法识别参数 ${argv.join(" ")}，请使用 doubao --help 查看用法。`, 2);

// ---- ACP server ----
const startupMode = argv.includes("--permission-mode")
  ? argv[argv.indexOf("--permission-mode") + 1]
  : "default";
const send = (value) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...value })}\n`);
const notify = (sessionId, update) =>
  send({ method: "session/update", params: { sessionId, update } });
const store = home ? path.join(home, "sessions") : undefined;
if (store) mkdirSync(store, { recursive: true });
const read = (id) => {
  try {
    return JSON.parse(readFileSync(path.join(store, `${id}.json`), "utf8"));
  } catch {
    return undefined;
  }
};
const save = (session) =>
  writeFileSync(path.join(store, `${session.id}.json`), JSON.stringify(session));

const models = [
  { modelId: "doubao-seed-code", name: "Doubao Seed Code", efforts: ["low", "medium", "high"] },
  { modelId: "doubao-lite", name: "Doubao Lite", efforts: [] },
];
const levels = {
  default: "ask_always",
  auto: "ask_risky",
  plan: "ask_always",
  bypass_permissions: "always_allow",
};
const availableModes = () => [
  { id: "default", name: "Always ask" },
  { id: "auto", name: "Ask when risky" },
  ...(scenario === "refuse-bypass" ? [] : [{ id: "bypass_permissions", name: "Allow all" }]),
  { id: "plan", name: "Plan" },
];
const configOptions = (session) => {
  const model = models.find(({ modelId }) => modelId === session.model);
  return [
    {
      type: "select",
      id: "_permissions",
      name: "Permissions",
      currentValue: levels[session.mode],
      options: [{ value: "ask_always", name: "Always ask" }],
    },
    {
      type: "select",
      id: "model",
      name: "Model",
      category: "model",
      currentValue: session.model,
      options: models.map(({ modelId, name }) => ({ value: modelId, name })),
    },
    ...(model.efforts.length
      ? [
          {
            type: "select",
            id: "effort",
            name: "Reasoning effort",
            category: "thought_level",
            currentValue: session.effort,
            options: model.efforts.map((level) => ({ value: level, name: level })),
          },
        ]
      : []),
  ];
};
const state = (session) => ({
  modes: { currentModeId: session.mode, availableModes: availableModes() },
  configOptions: configOptions(session),
  models: {
    currentModelId: session.model,
    availableModels: models.map(({ modelId, name }) => ({ modelId, name })),
  },
});
const commands = (id) =>
  notify(id, {
    sessionUpdate: "available_commands_update",
    availableCommands: [
      {
        name: "init",
        description: "Inspect the project and create or update AGENTS.md.",
        input: { hint: "" },
      },
      {
        name: "review",
        description: "Review a merge request.",
        input: { hint: "merge_request_url_or_number" },
      },
      { name: "model", description: "Desktop-owned and excluded." },
    ],
  });

let open;
let pending;
const authRequired = {
  code: -32000,
  message: "Authentication required: Run doubao login in a terminal and reconnect.",
};

async function handle(message) {
  const { method, params } = message;
  if (method === "initialize") {
    if (!params.clientInfo?.name?.trim())
      return { error: { code: -32602, message: "Product name is required." } };
    return {
      result: {
        protocolVersion: 1,
        agentInfo: { name: "doubao", version: "2.39.2" },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { list: {} },
          promptCapabilities: {},
          mcpCapabilities: {},
          _meta: { "_ext/session/executing_session": { v: 1 } },
        },
        authMethods: [],
        _meta: { workspace: "" },
      },
    };
  }
  if (signedOut) return { error: authRequired };
  if (method === "session/new") {
    open = {
      id: randomUUID(),
      cwd: params.cwd,
      mode: availableModes().some(({ id }) => id === startupMode) ? startupMode : "default",
      model: "doubao-seed-code",
      effort: "medium",
      title: "",
      updatedAt: new Date().toISOString(),
      history: [],
      turns: 0,
    };
    save(open);
    commands(open.id);
    return { result: { sessionId: open.id, ...state(open), _meta: { cwd: params.cwd } } };
  }
  if (method === "session/load") {
    const session = read(params.sessionId);
    if (!session)
      return { error: { code: -32002, message: `Resource not found: ${params.sessionId}` } };
    if (session.cwd !== params.cwd)
      return {
        error: { code: -32602, message: "The session belongs to a different working directory." },
      };
    open = session;
    for (const update of session.history) notify(session.id, update);
    commands(session.id);
    return { result: { ...state(session), _meta: { cwd: params.cwd } } };
  }
  if (method === "session/list") {
    const all = readdirSync(store)
      .map((file) => read(file.replace(/\.json$/u, "")))
      .filter((session) => session?.history.length)
      .sort((a, b) => a.id.localeCompare(b.id));
    const start = params.cursor ? Number(params.cursor) : 0;
    const page = all.slice(start, start + 1);
    return {
      result: {
        sessions: page.map(({ id, cwd, title, updatedAt }) => ({
          sessionId: id,
          cwd,
          title,
          updatedAt,
        })),
        ...(start + 1 < all.length ? { nextCursor: String(start + 1) } : {}),
      },
    };
  }
  if (!open || params.sessionId !== open.id)
    return { error: { code: -32002, message: `Resource not found: ${params.sessionId}` } };
  if (method === "session/set_mode") {
    if (!availableModes().some(({ id }) => id === params.modeId))
      return { error: { code: -32602, message: "Unknown mode." } };
    open.mode = params.modeId;
    save(open);
    notify(open.id, { sessionUpdate: "current_mode_update", currentModeId: open.mode });
    notify(open.id, { sessionUpdate: "config_option_update", configOptions: configOptions(open) });
    return { result: {} };
  }
  if (method === "session/set_config_option") {
    if (params.configId === "model") {
      const model = models.find(({ modelId }) => modelId === params.value);
      if (!model) return { error: { code: -32602, message: "Unknown model." } };
      open.model = model.modelId;
      if (!model.efforts.includes(open.effort)) open.effort = model.efforts[0];
    } else if (params.configId === "effort") {
      if (!models.find(({ modelId }) => modelId === open.model).efforts.includes(params.value))
        return { error: { code: -32602, message: "Unknown configuration." } };
      open.effort = params.value;
    } else return { error: { code: -32602, message: "Unknown configuration." } };
    save(open);
    notify(open.id, { sessionUpdate: "config_option_update", configOptions: configOptions(open) });
    return { result: { configOptions: configOptions(open) } };
  }
  if (method === "session/prompt") {
    const text = params.prompt.map((part) => part.text).join("");
    const turn = (open.turns += 1);
    const id = open.id;
    open.title ||= text.slice(0, 100);
    const history = [
      {
        sessionUpdate: "user_message_chunk",
        messageId: `u-${turn}`,
        content: { type: "text", text },
      },
    ];
    const emit = (update) => {
      notify(id, update);
      history.push(update);
    };
    emit({
      sessionUpdate: "agent_thought_chunk",
      messageId: `t-${turn}`,
      content: { type: "text", text: "Thinking" },
    });
    if (text.includes("wait")) {
      const stopReason = await new Promise((resolve) => {
        pending = resolve;
      });
      open.history.push(...history);
      save(open);
      return { result: { stopReason } };
    }
    emit({
      sessionUpdate: "agent_message_chunk",
      messageId: `a-${turn}`,
      content: { type: "text", text: "Hello " },
    });
    emit({
      sessionUpdate: "tool_call",
      toolCallId: `call-${turn}`,
      title: "Bash",
      kind: "execute",
      status: "in_progress",
      rawInput: { command: "echo ok" },
    });
    emit({
      sessionUpdate: "tool_call_update",
      toolCallId: `call-${turn}`,
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: "ok\n" } }],
    });
    // Streamed rewrite of the same history message: `<id>/<revision>`.
    notify(id, {
      sessionUpdate: "agent_message_chunk",
      messageId: `a-${turn}/1`,
      content: { type: "text", text: `from ${open.model}` },
    });
    history.push({
      sessionUpdate: "agent_message_chunk",
      messageId: `a-${turn}`,
      content: { type: "text", text: `from ${open.model}` },
    });
    open.history.push(...history);
    open.updatedAt = new Date().toISOString();
    save(open);
    return { result: { stopReason: "end_turn" } };
  }
  return { error: { code: -32601, message: `Method not found: ${method}` } };
}

for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const message = JSON.parse(line);
  if (message.method === "session/cancel") {
    pending?.("cancelled");
    pending = undefined;
    continue;
  }
  if (message.id === undefined) continue;
  void handle(message).then((reply) => send({ id: message.id, ...reply }));
}
