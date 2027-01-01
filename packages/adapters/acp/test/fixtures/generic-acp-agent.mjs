import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

function argValue(flag) {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const mode = argValue("--mode") ?? "full";
const logFile = argValue("--log");
const omitModeNotification = process.argv.includes("--no-mode-update");
const tag = process.env.AGENT_TAG ?? "default";
const turnIdMode = process.env.AGENT_TURN_ID_MODE ?? "none";
const agentMeta = process.env.AGENT_META_JSON ? JSON.parse(process.env.AGENT_META_JSON) : undefined;
const fullNative = process.env.AGENT_FULL_NATIVE === "1";
const supportsImage = fullNative || process.env.AGENT_SUPPORTS_IMAGE === "1";
const supportsAudio = fullNative || process.env.AGENT_SUPPORTS_AUDIO === "1";
const supportsEmbedded = fullNative || process.env.AGENT_SUPPORTS_EMBEDDED === "1";
const resumeOnly = process.env.AGENT_RESUME_ONLY === "1";
const stateFile = process.env.AGENT_STATE_FILE;
const initialTitle = process.env.AGENT_INITIAL_TITLE;
const sessionId = `generic-acp-${tag}-${process.pid}`;

function readState() {
  if (!stateFile || !existsSync(stateFile)) {
    return { sessions: [], providers: [], loggedOut: false };
  }
  return JSON.parse(readFileSync(stateFile, "utf8"));
}

function writeState(state) {
  if (!stateFile) return;
  writeFileSync(stateFile, JSON.stringify(state, null, 2), "utf8");
}

function log(entry) {
  if (!logFile) return;
  appendFileSync(logFile, `${JSON.stringify(entry)}\n`);
}

function send(payload) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`);
}

let authenticated = mode !== "auth-required" && mode !== "auth-fail";
let currentModeId = "default";
let currentModel = "model-a";
let currentEffort = "medium";
let turnCount = 0;
let nextRequestId = 1;
const pendingClientRequests = new Map();
let activeCancel = null;
let activeSteer = null;
let receivedMcpServers = [];
let receivedAdditionalDirectories = [];
let receivedClientCapabilities = null;
let activeSessionId = sessionId;

function buildTurnResult(stopReason, promptText) {
  if (promptText === "missing-turn-id") {
    return { stopReason, _meta: {} };
  }
  if (promptText === "invalid-turn-id") {
    return { stopReason, _meta: { turnId: "bad\u0000id" } };
  }
  if (promptText === "blank-turn-id") {
    return { stopReason, _meta: { turnId: "   " } };
  }
  if (promptText === "overlong-turn-id") {
    return { stopReason, _meta: { turnId: "x".repeat(300) } };
  }
  if (turnIdMode === "top") {
    return { stopReason, _meta: { turnId: `native-turn-${turnCount}` } };
  }
  if (turnIdMode === "codexhost") {
    return { stopReason, _meta: { codexhost: { turnId: `native-codexhost-turn-${turnCount}` } } };
  }
  if (turnIdMode === "missing") {
    return { stopReason, _meta: {} };
  }
  if (turnIdMode === "invalid") {
    return { stopReason, _meta: { turnId: "bad\u0007turn" } };
  }
  return { stopReason };
}

function buildConfigOptions() {
  const dropEffort = process.env.AGENT_MODEL_B_NO_THINKING === "1" && currentModel === "model-b";
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: currentModel,
      options: [
        { value: "model-a", name: "Model A" },
        {
          group: "Advanced",
          name: "Advanced",
          options: [{ value: "model-b", name: "Model B", description: "Larger model" }],
        },
      ],
    },
    ...(dropEffort
      ? []
      : [
          {
            id: "effort",
            name: "Thinking Effort",
            category: "thought_level",
            type: "select",
            currentValue: currentEffort,
            options: [
              { value: "low", name: "Low" },
              { value: "medium", name: "Medium" },
              { value: "high", name: "High" },
            ],
          },
        ]),
  ];
}

function buildModes() {
  return {
    currentModeId,
    availableModes: [
      { id: "default", name: "Default", description: "Ask before risky actions" },
      { id: "plan", name: "Plan", description: "Plan without editing" },
    ],
  };
}

function sendClientRequest(method, params) {
  const id = `agent-${nextRequestId++}`;
  return new Promise((resolve, reject) => {
    pendingClientRequests.set(id, { resolve, reject });
    send({ id, method, params });
  });
}

function sessionUpdate(update, targetSessionId = activeSessionId) {
  send({
    method: "session/update",
    params: { sessionId: targetSessionId, update },
  });
}

async function handlePrompt(id, promptText, promptBlocks) {
  turnCount += 1;
  log({
    method: "session/prompt",
    promptText,
    blockTypes: promptBlocks.map((block) => block.type),
    turnCount,
  });

  if (promptText === "inspect-capabilities") {
    sessionUpdate({
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: JSON.stringify({
          clientCapabilities: receivedClientCapabilities,
          additionalDirectories: receivedAdditionalDirectories,
        }),
      },
    });
    send({ id, result: buildTurnResult("end_turn", promptText) });
    return;
  }

  if (promptText.startsWith("client-fs-test:")) {
    const [inPath, outPath] = promptText.slice("client-fs-test:".length).split("|");
    await sendClientRequest("fs/write_text_file", {
      sessionId: activeSessionId,
      path: inPath,
      content: "line-one\nline-two\nline-three\n",
    });
    const readRes = await sendClientRequest("fs/read_text_file", {
      sessionId: activeSessionId,
      path: inPath,
      line: 2,
      limit: 1,
    });
    let escapeError = null;
    try {
      await sendClientRequest("fs/read_text_file", {
        sessionId: activeSessionId,
        path: outPath,
      });
    } catch (error) {
      escapeError = { code: error?.code ?? null, message: error?.message ?? String(error) };
    }
    sessionUpdate({
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: JSON.stringify({ readContent: readRes?.content ?? null, escapeError }),
      },
    });
    send({ id, result: buildTurnResult("end_turn", promptText) });
    return;
  }

  if (promptText.startsWith("client-fs-disabled:")) {
    const targetPath = promptText.slice("client-fs-disabled:".length);
    let err = null;
    try {
      await sendClientRequest("fs/read_text_file", {
        sessionId: activeSessionId,
        path: targetPath,
      });
    } catch (error) {
      err = { code: error?.code ?? null, message: error?.message ?? String(error) };
    }
    sessionUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: JSON.stringify({ err }) },
    });
    send({ id, result: buildTurnResult("end_turn", promptText) });
    return;
  }

  if (promptText === "client-terminal-test") {
    const created = await sendClientRequest("terminal/create", {
      sessionId: activeSessionId,
      command: process.execPath,
      args: ["-e", 'process.stdout.write("term-hello-42"); process.exit(7);'],
    });
    const exit = await sendClientRequest("terminal/wait_for_exit", {
      sessionId: activeSessionId,
      terminalId: created.terminalId,
    });
    const out = await sendClientRequest("terminal/output", {
      sessionId: activeSessionId,
      terminalId: created.terminalId,
    });
    await sendClientRequest("terminal/release", {
      sessionId: activeSessionId,
      terminalId: created.terminalId,
    });
    let afterReleaseError = null;
    try {
      await sendClientRequest("terminal/output", {
        sessionId: activeSessionId,
        terminalId: created.terminalId,
      });
    } catch (error) {
      afterReleaseError = { code: error?.code ?? null, message: error?.message ?? String(error) };
    }
    sessionUpdate({
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: JSON.stringify({
          terminalId: created.terminalId,
          exit,
          output: out,
          afterReleaseError,
        }),
      },
    });
    send({ id, result: buildTurnResult("end_turn", promptText) });
    return;
  }

  if (promptText.startsWith("client-terminal-leak-test:")) {
    const pidFile = promptText.slice("client-terminal-leak-test:".length);
    const created = await sendClientRequest("terminal/create", {
      sessionId: activeSessionId,
      command: process.execPath,
      args: [
        "-e",
        'const fs = require("node:fs"); fs.writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 60000);',
        pidFile,
      ],
    });
    const deadline = Date.now() + 5000;
    while (!existsSync(pidFile) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    sessionUpdate({
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: JSON.stringify({ terminalId: created.terminalId, pidReady: existsSync(pidFile) }),
      },
    });
    send({ id, result: buildTurnResult("end_turn", promptText) });
    return;
  }

  if (promptText === "url-elicitation-accept") {
    const reply = await sendClientRequest("elicitation/create", {
      sessionId: activeSessionId,
      mode: "url",
      elicitationId: `elic-accept-${turnCount}`,
      url: "https://auth.example.com/oauth/authorize?state=ok",
      message: "Sign in via browser to authorize access",
    });
    sessionUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `url-accept:${JSON.stringify(reply)}` },
    });
    send({ id, result: buildTurnResult("end_turn", promptText) });
    return;
  }

  if (promptText === "url-elicitation-auto-complete") {
    const elicitationId = `elic-auto-${turnCount}`;
    const pending = sendClientRequest("elicitation/create", {
      sessionId: activeSessionId,
      mode: "url",
      elicitationId,
      url: "https://auth.example.com/device",
      message: "Complete device authentication in browser",
    });
    setTimeout(() => {
      send({
        method: "elicitation/complete",
        params: { elicitationId },
      });
    }, 60);
    const reply = await pending;
    sessionUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `url-auto:${JSON.stringify(reply)}` },
    });
    send({ id, result: buildTurnResult("end_turn", promptText) });
    return;
  }

  if (promptText === "url-elicitation-bad") {
    let errCode = null;
    try {
      await sendClientRequest("elicitation/create", {
        sessionId: activeSessionId,
        mode: "url",
        elicitationId: `elic-bad-${turnCount}`,
        url: "javascript:alert(1)",
        message: "Malicious redirect",
      });
    } catch (error) {
      errCode = error?.code ?? "rejected";
    }
    sessionUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `url-bad:${String(errCode)}` },
    });
    send({ id, result: buildTurnResult("end_turn", promptText) });
    return;
  }

  if (
    promptBlocks.some((block) => block.type === "image" || block.type === "audio") ||
    promptText === "inspect-blocks"
  ) {
    sessionUpdate({
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: JSON.stringify({
          blocks: promptBlocks.map((block) =>
            block.type === "image" || block.type === "audio"
              ? { type: block.type, mimeType: block.mimeType, data: block.data }
              : { type: block.type, text: block.text },
          ),
        }),
      },
    });
    send({ id, result: buildTurnResult("end_turn", promptText) });
    return;
  }

  if (promptText === "usage-turn-1") {
    sessionUpdate({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "thinking turn 1" },
    });
    sessionUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "usage turn 1" },
    });
    await new Promise((resolve) => setTimeout(resolve, 15));
    sessionUpdate({
      sessionUpdate: "usage_update",
      used: 1200,
      size: 8000,
      cost: { amount: 0.02, currency: "USD" },
    });
    send({
      id,
      result: {
        ...buildTurnResult("end_turn", promptText),
        usage: {
          inputTokens: 1000,
          outputTokens: 200,
          totalTokens: 1200,
          thoughtTokens: 50,
          cachedReadTokens: 400,
          cachedWriteTokens: 100,
        },
      },
    });
    return;
  }

  if (promptText === "usage-turn-2") {
    sessionUpdate({
      sessionUpdate: "usage_update",
      used: 2500,
      size: 8000,
      cost: { amount: 0.05, currency: "USD" },
    });
    sessionUpdate({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "thinking turn 2" },
    });
    await new Promise((resolve) => setTimeout(resolve, 15));
    sessionUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "usage turn 2" },
    });
    send({
      id,
      result: {
        ...buildTurnResult("end_turn", promptText),
        usage: {
          inputTokens: 1500,
          outputTokens: 300,
          totalTokens: 1800,
          thoughtTokens: 70,
          cachedReadTokens: 600,
          cachedWriteTokens: 150,
        },
      },
    });
    return;
  }

  if (promptText === "usage-duplicate") {
    sessionUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "usage duplicate" },
    });
    send({
      id,
      result: {
        ...buildTurnResult("end_turn", promptText),
        usage: {
          inputTokens: 1500,
          outputTokens: 300,
          totalTokens: 1800,
          thoughtTokens: 70,
          cachedReadTokens: 600,
          cachedWriteTokens: 150,
        },
      },
    });
    return;
  }

  if (promptText === "usage-tool-turn") {
    sessionUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "before tool" },
    });
    sessionUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "tc-usage-1",
      title: "Run slow command",
      kind: "execute",
      status: "in_progress",
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    sessionUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-usage-1",
      status: "completed",
    });
    send({
      id,
      result: {
        ...buildTurnResult("end_turn", promptText),
        usage: {
          inputTokens: 1800,
          outputTokens: 400,
          totalTokens: 2200,
          thoughtTokens: 70,
          cachedReadTokens: 700,
          cachedWriteTokens: 150,
        },
      },
    });
    return;
  }

  if (promptText === "usage-update-only") {
    sessionUpdate({
      sessionUpdate: "usage_update",
      used: 3100,
      size: 8000,
      cost: { amount: 0.06, currency: "USD" },
    });
    sessionUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "usage update only" },
    });
    send({ id, result: buildTurnResult("end_turn", promptText) });
    return;
  }

  if (promptText === "usage-non-unified") {
    sessionUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "usage non unified" },
    });
    await new Promise((resolve) => setTimeout(resolve, 15));
    send({
      id,
      result: {
        ...buildTurnResult("end_turn", promptText),
        usage: {
          inputTokens: 100,
          cachedReadTokens: 300,
          cachedWriteTokens: 50,
          outputTokens: 40,
          thoughtTokens: 80,
          totalTokens: 570,
        },
      },
    });
    return;
  }

  if (promptText === "usage-invalid") {
    sessionUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "usage invalid" },
    });
    send({
      id,
      result: {
        ...buildTurnResult("end_turn", promptText),
        usage: {
          inputTokens: -5,
          outputTokens: 10,
          totalTokens: 5,
        },
      },
    });
    return;
  }

  if (promptText === "title-updates") {
    if (initialTitle) {
      sessionUpdate({ sessionUpdate: "session_info_update", title: initialTitle });
    }
    sessionUpdate({ sessionUpdate: "session_info_update", title: "  Auto Title One  " });
    sessionUpdate({ sessionUpdate: "session_info_update", title: "Auto Title One" });
    sessionUpdate({ sessionUpdate: "session_info_update", title: null });
    sessionUpdate({ sessionUpdate: "session_info_update", title: "   " });
    sessionUpdate({ sessionUpdate: "session_info_update", title: "Auto Title Two" });
    sessionUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "titles-sent" },
    });
    send({ id, result: buildTurnResult("end_turn", promptText) });
    return;
  }

  if (promptText === "plan-flow") {
    sessionUpdate({
      sessionUpdate: "plan",
      entries: [
        { content: "Inspect schema", priority: "high", status: "completed" },
        { content: "Implement feature", priority: "high", status: "in_progress" },
        { content: "   ", priority: "low", status: "pending" },
        null,
        { content: "Run tests", priority: "medium", status: "pending" },
      ],
    });
    sessionUpdate({
      sessionUpdate: "plan_update",
      plan: {
        type: "items",
        planId: "plan-1",
        entries: [
          { content: "Inspect schema", priority: "high", status: "completed" },
          { content: "Implement feature", priority: "high", status: "completed" },
          { content: "Run tests", priority: "medium", status: "in_progress" },
        ],
      },
    });
    sessionUpdate({
      sessionUpdate: "plan_removed",
      planId: "plan-1",
    });
    sessionUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "plan-done" },
    });
    send({ id, result: buildTurnResult("end_turn", promptText) });
    return;
  }

  if (promptText === "plan-clear-empty") {
    sessionUpdate({
      sessionUpdate: "plan",
      entries: [{ content: "Temporary step", priority: "low", status: "pending" }],
    });
    sessionUpdate({
      sessionUpdate: "plan",
      entries: [],
    });
    sessionUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "plan-cleared" },
    });
    send({ id, result: buildTurnResult("end_turn", promptText) });
    return;
  }

  if (promptText === "crash-now") {
    process.exit(42);
  }

  if (promptText === "mcp-check") {
    sessionUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: JSON.stringify({ mcpServers: receivedMcpServers }) },
    });
    send({ id, result: buildTurnResult("end_turn", promptText) });
    return;
  }

  if (promptText === "emit-ext-notification") {
    send({
      method: "codexhost/custom/observation",
      params: { sessionId, title: `Ext Title ${turnCount}`, note: "observed" },
    });
    sessionUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "ext-notification-sent" },
    });
    send({ id, result: buildTurnResult("end_turn", promptText) });
    return;
  }

  if (promptText === "slow-steer") {
    sessionUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "awaiting-steer..." },
    });
    let steeredText = null;
    let cancelled = false;
    await new Promise((resolve) => {
      activeSteer = (text) => {
        steeredText = text;
        activeSteer = null;
        activeCancel = null;
        resolve();
      };
      activeCancel = () => {
        cancelled = true;
        activeSteer = null;
        activeCancel = null;
        resolve();
      };
    });
    if (cancelled) {
      send({ id, result: buildTurnResult("cancelled", promptText) });
      return;
    }
    sessionUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `steered:${steeredText ?? ""}` },
    });
    send({ id, result: buildTurnResult("end_turn", promptText) });
    return;
  }

  if (promptText === "env-check") {
    const leakedHostKeys = Object.keys(process.env).filter((key) => /^CODEXHOST_/iu.test(key));
    const payload = {
      tag: process.env.AGENT_TAG ?? null,
      token: process.env.AGENT_TOKEN ?? null,
      leakedHostKeys,
      pid: process.pid,
    };
    sessionUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: JSON.stringify(payload) },
    });
    send({ id, result: { stopReason: "end_turn" } });
    return;
  }

  if (promptText === "rich-turn") {
    sessionUpdate({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Planning edits..." },
    });
    sessionUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "tool-read-1",
      title: "Read file",
      kind: "read",
      status: "in_progress",
      rawInput: { path: "README.md" },
    });
    sessionUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "tool-read-1",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: "file contents" } }],
    });
    sessionUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "cmd-1",
      title: "echo hello",
      kind: "execute",
      status: "in_progress",
    });
    sessionUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "cmd-1",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: "hello\n" } }],
    });
    sessionUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "edit-1",
      title: "Edit app.ts",
      kind: "edit",
      status: "completed",
      content: [
        {
          type: "diff",
          path: "src/app.ts",
          oldText: "const version = 1;\n",
          newText: "const version = 2;\n",
        },
      ],
    });
    sessionUpdate({
      sessionUpdate: "usage_update",
      used: 1200,
      size: 8000,
      cost: { amount: 0.02, currency: "USD" },
    });
    sessionUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Updated src/app.ts successfully." },
    });
    send({ id, result: { stopReason: "end_turn" } });
    return;
  }

  if (promptText === "approval-allow" || promptText === "approval-reject") {
    const reply = await sendClientRequest("session/request_permission", {
      sessionId,
      toolCall: { toolCallId: `perm-${turnCount}`, title: "Run dangerous command" },
      options: [
        { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject-once", name: "Reject", kind: "reject_once" },
      ],
    });
    const outcome = reply?.outcome?.outcome === "selected" ? reply.outcome.optionId : "cancelled";
    sessionUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `permission:${outcome}` },
    });
    send({ id, result: { stopReason: "end_turn" } });
    return;
  }

  if (promptText === "ask-question") {
    const reply = await sendClientRequest("elicitation/create", {
      sessionId,
      mode: "form",
      message: "Choose deployment target",
      requestedSchema: {
        type: "object",
        title: "Deployment Options",
        required: ["target"],
        properties: {
          target: {
            type: "string",
            title: "Target",
            enum: ["staging", "production"],
          },
          dryRun: {
            type: "boolean",
            title: "Dry run",
          },
        },
      },
    });
    sessionUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `elicitation:${JSON.stringify(reply)}` },
    });
    send({ id, result: { stopReason: "end_turn" } });
    return;
  }

  if (promptText === "slow-cancel" || promptText === "slow-reconfig") {
    sessionUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "working..." },
    });
    await new Promise((resolve) => {
      const timer =
        promptText === "slow-reconfig"
          ? setTimeout(() => {
              activeCancel = null;
              resolve();
            }, 300)
          : null;
      activeCancel = () => {
        if (timer) clearTimeout(timer);
        activeCancel = null;
        resolve();
      };
    });
    if (promptText === "slow-cancel") {
      send({ id, result: { stopReason: "cancelled" } });
    } else {
      sessionUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `done:${currentModel}:${currentModeId}` },
      });
      send({ id, result: { stopReason: "end_turn" } });
    }
    return;
  }

  if (promptText === "crash-after-turn") {
    sessionUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "about to exit" },
    });
    send({ id, result: { stopReason: "end_turn" } });
    setTimeout(() => process.exit(9), 40);
    return;
  }

  sessionUpdate({
    sessionUpdate: "agent_message_chunk",
    content: {
      type: "text",
      text: `echo[${turnCount}]:${promptText}|tag=${tag}|model=${currentModel}|effort=${currentEffort}|mode=${currentModeId}`,
    },
  });
  send({ id, result: buildTurnResult("end_turn", promptText) });
}

const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  if ("id" in message && !("method" in message)) {
    const pending = pendingClientRequests.get(message.id);
    if (pending) {
      pendingClientRequests.delete(message.id);
      if ("error" in message) pending.reject(message.error);
      else pending.resolve(message.result);
    }
    return;
  }

  const { id, method, params } = message;
  log({ method, params: method === "session/new" ? { cwd: params?.cwd } : undefined });

  if (method === "initialize") {
    receivedClientCapabilities = params?.clientCapabilities ?? null;
    const authMethods =
      mode === "auth-required" || mode === "auth-fail"
        ? [{ id: "token-auth", name: "Token Auth" }]
        : fullNative
          ? [{ id: "token-auth", name: "Token Auth" }]
          : [];
    const promptCapabilities = {
      ...(supportsImage ? { image: true } : {}),
      ...(supportsAudio ? { audio: true } : {}),
      ...(supportsEmbedded ? { embeddedContext: true } : {}),
    };
    const hasPromptCapabilities = Object.keys(promptCapabilities).length > 0;
    const sessionCapabilities = fullNative
      ? {
          close: {},
          list: {},
          resume: {},
          fork: {},
          delete: {},
          additionalDirectories: {},
        }
      : { close: {} };
    send({
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: `synthetic-${tag}`, version: "1.0.0" },
        agentCapabilities: {
          ...(fullNative && !resumeOnly ? { loadSession: true } : {}),
          sessionCapabilities,
          ...(hasPromptCapabilities ? { promptCapabilities } : {}),
          ...(fullNative ? { auth: { logout: {} }, providers: {} } : {}),
          ...(agentMeta !== undefined ? { _meta: agentMeta } : {}),
        },
        authMethods,
      },
    });
    return;
  }

  if (method === "authenticate") {
    if (mode === "auth-fail" || params?.methodId !== "token-auth") {
      send({
        id,
        error: { code: -32000, message: "Authentication failed: invalid credentials" },
      });
      return;
    }
    authenticated = true;
    if (stateFile) {
      const state = readState();
      state.loggedOut = false;
      writeState(state);
    }
    send({ id, result: {} });
    return;
  }

  if (method === "logout") {
    if (!fullNative) {
      send({ id, error: { code: -32601, message: "Method not found: logout" } });
      return;
    }
    authenticated = false;
    if (stateFile) {
      const state = readState();
      state.loggedOut = true;
      writeState(state);
    }
    send({ id, result: {} });
    return;
  }

  if (method === "session/list") {
    if (!fullNative) {
      send({ id, error: { code: -32601, message: "Method not found: session/list" } });
      return;
    }
    const state = readState();
    const all = Array.isArray(state.sessions) ? state.sessions : [];
    const filtered = params?.cwd ? all.filter((s) => s.cwd === params.cwd) : all;
    const pageSize = 2;
    const offset = params?.cursor ? Number.parseInt(params.cursor, 10) : 0;
    const page = filtered.slice(offset, offset + pageSize).map((s) => ({
      sessionId: s.sessionId,
      cwd: s.cwd,
      ...(s.title ? { title: s.title } : {}),
      ...(s.updatedAt ? { updatedAt: s.updatedAt } : {}),
    }));
    const nextOffset = offset + pageSize;
    send({
      id,
      result: {
        sessions: page,
        ...(nextOffset < filtered.length ? { nextCursor: String(nextOffset) } : {}),
      },
    });
    return;
  }

  if (method === "session/load") {
    if (!fullNative || resumeOnly) {
      send({ id, error: { code: -32601, message: "Method not found: session/load" } });
      return;
    }
    const state = readState();
    const entry = (state.sessions ?? []).find((s) => s.sessionId === params?.sessionId);
    if (!entry) {
      send({ id, error: { code: -32002, message: `Session not found: ${params?.sessionId}` } });
      return;
    }
    activeSessionId = entry.sessionId;
    receivedAdditionalDirectories = Array.isArray(params?.additionalDirectories)
      ? params.additionalDirectories
      : [];
    for (const update of entry.replayUpdates ?? []) {
      sessionUpdate(update, entry.sessionId);
    }
    send({
      id,
      result: {
        modes: buildModes(),
        configOptions: buildConfigOptions(),
      },
    });
    return;
  }

  if (method === "session/resume") {
    if (!fullNative) {
      send({ id, error: { code: -32601, message: "Method not found: session/resume" } });
      return;
    }
    const state = readState();
    const entry = (state.sessions ?? []).find((s) => s.sessionId === params?.sessionId);
    if (!entry) {
      send({ id, error: { code: -32002, message: `Session not found: ${params?.sessionId}` } });
      return;
    }
    activeSessionId = entry.sessionId;
    receivedAdditionalDirectories = Array.isArray(params?.additionalDirectories)
      ? params.additionalDirectories
      : [];
    send({
      id,
      result: {
        modes: buildModes(),
        configOptions: buildConfigOptions(),
      },
    });
    return;
  }

  if (method === "session/fork") {
    if (!fullNative) {
      send({ id, error: { code: -32601, message: "Method not found: session/fork" } });
      return;
    }
    const state = readState();
    const source = (state.sessions ?? []).find((s) => s.sessionId === params?.sessionId);
    if (!source) {
      send({ id, error: { code: -32002, message: `Session not found: ${params?.sessionId}` } });
      return;
    }
    const forkedId = `${source.sessionId}-fork-${process.pid}`;
    activeSessionId = forkedId;
    state.sessions.push({
      sessionId: forkedId,
      cwd: params?.cwd ?? source.cwd,
      title: `Fork of ${source.title ?? source.sessionId}`,
      updatedAt: new Date().toISOString(),
      replayUpdates: source.replayUpdates ?? [],
    });
    writeState(state);
    send({
      id,
      result: {
        sessionId: forkedId,
        modes: buildModes(),
        configOptions: buildConfigOptions(),
      },
    });
    return;
  }

  if (method === "session/delete") {
    if (!fullNative) {
      send({ id, error: { code: -32601, message: "Method not found: session/delete" } });
      return;
    }
    const state = readState();
    const before = (state.sessions ?? []).length;
    state.sessions = (state.sessions ?? []).filter((s) => s.sessionId !== params?.sessionId);
    if (state.sessions.length === before) {
      send({ id, error: { code: -32002, message: `Session not found: ${params?.sessionId}` } });
      return;
    }
    writeState(state);
    send({ id, result: {} });
    return;
  }

  if (method === "providers/list") {
    if (!fullNative) {
      send({ id, error: { code: -32601, message: "Method not found: providers/list" } });
      return;
    }
    const state = readState();
    send({ id, result: { providers: state.providers ?? [] } });
    return;
  }

  if (method === "providers/set") {
    if (!fullNative) {
      send({ id, error: { code: -32601, message: "Method not found: providers/set" } });
      return;
    }
    const state = readState();
    const providers = Array.isArray(state.providers) ? state.providers : [];
    const idx = providers.findIndex((p) => p.providerId === params.providerId);
    const updated = {
      providerId: params.providerId,
      supported: [params.apiType],
      required: false,
      current: {
        apiType: params.apiType,
        baseUrl: params.baseUrl,
        ...(params.headers !== undefined ? { headers: params.headers } : {}),
      },
    };
    if (idx >= 0) providers[idx] = updated;
    else providers.push(updated);
    state.providers = providers;
    writeState(state);
    send({ id, result: {} });
    return;
  }

  if (method === "providers/disable") {
    if (!fullNative) {
      send({ id, error: { code: -32601, message: "Method not found: providers/disable" } });
      return;
    }
    const state = readState();
    const providers = Array.isArray(state.providers) ? state.providers : [];
    state.providers = providers.map((p) =>
      p.providerId === params.providerId ? { ...p, current: null } : p,
    );
    writeState(state);
    send({ id, result: {} });
    return;
  }

  if (method === "session/new") {
    if (!authenticated) {
      send({
        id,
        error: { code: -32000, message: "Authentication required before creating a session" },
      });
      return;
    }
    activeSessionId = sessionId;
    receivedMcpServers = Array.isArray(params?.mcpServers) ? params.mcpServers : [];
    receivedAdditionalDirectories = Array.isArray(params?.additionalDirectories)
      ? params.additionalDirectories
      : [];
    if (mode === "minimal") {
      send({ id, result: { sessionId } });
      return;
    }
    if (initialTitle) {
      sessionUpdate({
        sessionUpdate: "session_info_update",
        title: initialTitle,
      });
    }
    send({
      id,
      result: {
        sessionId,
        modes: buildModes(),
        configOptions: buildConfigOptions(),
      },
    });
    sessionUpdate({
      sessionUpdate: "available_commands_update",
      availableCommands: [{ name: `ping-${tag}`, description: `Ping ${tag}` }],
    });
    if (process.env.AGENT_INITIAL_USAGE === "1") {
      sessionUpdate({
        sessionUpdate: "usage_update",
        used: 100,
        size: 8000,
      });
    }
    return;
  }

  if (method === "session/set_mode") {
    if (params?.modeId !== "default" && params?.modeId !== "plan") {
      send({ id, error: { code: -32602, message: `Unknown mode: ${params?.modeId}` } });
      return;
    }
    currentModeId = params.modeId;
    if (!omitModeNotification) {
      sessionUpdate({ sessionUpdate: "current_mode_update", currentModeId });
    }
    send({ id, result: {} });
    return;
  }

  if (method === "session/set_config_option") {
    if (params?.configId === "model") {
      currentModel = params.value;
    } else if (params?.configId === "effort") {
      currentEffort = params.value;
    } else {
      send({ id, error: { code: -32602, message: `Unknown configOption: ${params?.configId}` } });
      return;
    }
    const configOptions = buildConfigOptions();
    sessionUpdate({ sessionUpdate: "config_option_update", configOptions });
    send({ id, result: { configOptions } });
    return;
  }

  if (method === "session/prompt") {
    const promptBlocks = Array.isArray(params?.prompt) ? params.prompt : [];
    const promptText = promptBlocks
      .filter((entry) => entry.type === "text")
      .map((entry) => entry.text)
      .join("\n");
    void handlePrompt(id, promptText, promptBlocks);
    return;
  }

  if (method === "session/cancel") {
    if (mode !== "ignore-cancel" && activeCancel) {
      activeCancel();
    }
    return;
  }

  if (method === "session/steer" || method === "codexhost/session/steer") {
    const steerText = (params?.prompt ?? [])
      .filter((entry) => entry.type === "text")
      .map((entry) => entry.text)
      .join("\n");
    log({ event: "steer", steerMethod: method, steerText, hasActiveSteer: Boolean(activeSteer) });
    if (!activeSteer) {
      send({ id, error: { code: -32002, message: "No active turn to steer" } });
      return;
    }
    const resume = activeSteer;
    send({ id, result: { accepted: true } });
    resume(steerText);
    return;
  }

  if (method === "session/close") {
    send({ id, result: {} });
    return;
  }

  if (id !== undefined) {
    send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
});
