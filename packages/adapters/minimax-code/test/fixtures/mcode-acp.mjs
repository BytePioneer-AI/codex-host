import { existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";

const sessionId = `mvs_${"1".repeat(32)}`;
const backgroundId = `mvs_${"2".repeat(32)}`;
const foregroundId = `mvs_${"3".repeat(32)}`;
const historicalId = `mvs_${"4".repeat(32)}`;
const nestedId = `mvs_${"5".repeat(32)}`;
const childCreatedAtMs = Date.UTC(2026, 0, 1, 12, 0, 1, 2);
const wire = "m:fixture:local:v:thinking";
const send = (message) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const update = (update, id = sessionId) =>
  send({ method: "session/update", params: { sessionId: id, update } });
const commands = (availableCommands, id) =>
  update({ sessionUpdate: "available_commands_update", availableCommands }, id);
const usage = (data) => update({ sessionUpdate: "usage_update", ...data });
const text = (messageId, text, id = sessionId) =>
  update({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } }, id);
const replacementNotice = () => text(undefined, "Model replacement: requested A, served by B.");
const result = (id, result) => send({ id, result });
let mode = "default";
const slashModels = existsSync("slash-models");
const version = slashModels ? "0.8.3" : "0.7.10";
let model = slashModels ? "custom_provider:probe/org/nested-model" : wire;
function slashChoice(value, name, providerId, modelId, variant) {
  return { value, name, _meta: { "minimax-code/model": { providerId, modelId, variant } } };
}
const configOptions = () => [
  {
    id: "model",
    name: "Model",
    type: "select",
    currentValue: model,
    options: slashModels
      ? [
          slashChoice(
            "custom_provider:probe/org/nested-model",
            "Nested",
            "custom_provider:probe",
            "org/nested-model",
            "",
          ),
          slashChoice("minimax/M4", "M4", "minimax", "M4", "thinking"),
          slashChoice("minimax/M3#none-thinking", "M3", "minimax", "M3", ""),
          slashChoice("minimax/M3#thinking", "M3 thinking", "minimax", "M3", "thinking"),
        ]
      : [
          { value: wire, name: "Fixture" },
          { value: "m:minimax:MiniMax-M4:v:", name: "MiniMax M4" },
          { value: "m:minimax:MiniMax-M4:v:thinking", name: "MiniMax M4 Thinking" },
          { value: "m:minimax:MiniMax-M3:v:", name: "MiniMax M3" },
          { value: "m:minimax:MiniMax-M3:v:thinking", name: "MiniMax M3 Thinking" },
        ],
  },
  {
    id: "thinkingEffort",
    name: "Thinking effort",
    type: "select",
    currentValue: "low",
    options: [
      { value: "low", name: "Low" },
      { value: "high", name: "High" },
    ],
  },
  {
    id: "permissionMode",
    name: "Permission mode",
    type: "select",
    currentValue: mode,
    options: [
      { value: "default", name: "Ask" },
      { value: "auto", name: "Auto" },
      ...(existsSync("no-bypass") ? [] : [{ value: "bypassPermissions", name: "Full access" }]),
    ],
  },
];

if (process.argv.includes("--version")) {
  console.log(existsSync("old-version") ? "0.7.0" : version);
} else {
  let prompt;
  let promptInput = "";
  let questionInput;
  let selected;
  let promptClosed = false;
  const later = (ms, fn) => {
    setTimeout(() => {
      if (!promptClosed) fn();
    }, ms);
  };
  const questionToolId = "reused-model-tool-id";
  let delegationExtensions = false;
  let delegationWriter;
  const member = (id, parent, status, offset) => ({
    sessionId: id,
    parentSessionId: parent,
    agentName: "explore",
    task: "Fixture task",
    status,
    createdAtMs: childCreatedAtMs,
    updatedAtMs: childCreatedAtMs + offset,
  });
  function delegation(members, method = "mcode/session/delegation_update") {
    if (delegationExtensions) {
      send({
        method,
        params: { sessionId, snapshot: { schemaVersion: 1, rootSessionId: sessionId, members } },
      });
    }
  }
  function spawnChildren(input, cwd) {
    delegationWriter = new DatabaseSync(
      join(process.env.MINIMAX_DATA_DIR, "v2", "sqlite", "runtime-state.sqlite"),
    );
    delegationWriter.exec("PRAGMA wal_autocheckpoint = 0");
    delegation([
      member(backgroundId, sessionId, "running", 100),
      member(historicalId, sessionId, "completed", 99),
      member(nestedId, backgroundId, "running", 100),
    ]);
    const tools = [backgroundId, foregroundId].map((childId, i) => {
      const background = i === 0;
      const toolCallId = `task-${i}`;
      const rawInput = {
        description: `Child ${i}`,
        agent_name: "explore",
        run_in_background: background,
      };
      const rawOutput = {
        details: {
          status: background ? "started" : "aborted",
          agent_name: "explore",
          sub_session_id: childId,
          sub_turn_id: `child-turn-${i}`,
        },
      };
      delegationWriter
        .prepare(`INSERT INTO local_runtime_sessions VALUES (?, ?, ?, ?, 'task', ?)`)
        .run(
          childId,
          cwd,
          `2026/01/01/12-00-01-002-session_${Buffer.from(childId).toString("base64url")}`,
          sessionId,
          rawInput.description,
        );
      delegationWriter
        .prepare(`INSERT INTO local_runtime_background_tasks VALUES (?, ?, 'subagent', ?, ?, ?)`)
        .run(
          `bg_${i}`,
          sessionId,
          background ? "running" : "aborted",
          childCreatedAtMs,
          JSON.stringify({
            metadata: {
              childSessionId: childId,
              parentSessionId: sessionId,
              parentTurnId: "spawn-native-turn",
              executionMode: background ? "background" : "foreground",
              agentName: "explore",
            },
          }),
        );
      delegationWriter
        .prepare(
          `INSERT INTO local_runtime_turn_ingress (session_id, turn_id, status, accepted_at_ms, completed_at_ms, accepted_sequence) VALUES (?, ?, ?, ?, ?, NULL)`,
        )
        .run(
          childId,
          rawOutput.details.sub_turn_id,
          background ? "running" : "aborted",
          childCreatedAtMs,
          null,
        );
      update({
        sessionUpdate: "tool_call",
        toolCallId,
        name: "task",
        title: "task",
        kind: "other",
      });
      update({
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: "completed",
        rawInput,
        rawOutput,
      });
      return {
        tool_name: "task",
        tool_call_id: toolCallId,
        tool_call_args: JSON.stringify(rawInput),
        tool_call_result_data: JSON.stringify(rawOutput),
      };
    });
    journal("spawn-native-turn", "spawn-native-output", input, tools);
    text("spawn-native-output", "parent answer");
  }
  function journal(key, messageId, input, toolCalls, status = "completed") {
    const db = new DatabaseSync(
      join(process.env.MINIMAX_DATA_DIR, "v2", "sqlite", "runtime-state.sqlite"),
    );
    try {
      const row = db.prepare(
        "INSERT INTO local_runtime_message_rows (session_id,msg_id,role,turn_id,data_json) VALUES (?,?,?,?,?)",
      );
      for (const [id, role, body] of [
        [`user-${key}`, "user", input],
        [messageId, "assistant", toolCalls ? "" : "answer"],
      ]) {
        if (!id) continue;
        row.run(
          sessionId,
          id,
          role,
          key,
          JSON.stringify({
            msg_id: id,
            role,
            turn_id: key,
            msg_content: body,
            ...(role === "assistant" && toolCalls ? { tool_calls: toolCalls } : {}),
          }),
        );
      }
      db.prepare(
        "INSERT INTO local_runtime_turn_ingress (session_id, turn_id, status, accepted_at_ms, completed_at_ms, accepted_sequence) VALUES (?, ?, ?, unixepoch() * 1000, NULL, NULL)",
      ).run(sessionId, key, status);
    } finally {
      db.close();
    }
  }
  function questionOutput(content) {
    const request = {
      question: "a",
      "question again": "b",
      "question conflict": "c",
      "question chain": "d",
      "question next": "e",
    };
    return {
      content: [{ type: "text", text: content }],
      details: {
        request_id: `ask_${request[questionInput].repeat(24)}`,
        schema_version: 2,
        waiting_for_user: true,
      },
      terminate: true,
    };
  }
  function questionTools(output) {
    return [
      {
        tool_name: "ask_user",
        tool_call_id: questionToolId,
        tool_call_result_data: JSON.stringify(output),
      },
    ];
  }
  function questionUpdate(rawOutput) {
    update({
      sessionUpdate: "tool_call_update",
      toolCallId: questionToolId,
      status: "completed",
      rawOutput,
    });
  }
  function openQuestion(input) {
    const rawOutput = questionOutput("waiting for answer");
    const key = `answered-${input}`;
    const db = new DatabaseSync(
      join(process.env.MINIMAX_DATA_DIR, "v2", "sqlite", "runtime-state.sqlite"),
    );
    try {
      db.prepare("INSERT INTO questionnaire_requests VALUES (?, ?, NULL, 'pending')").run(
        rawOutput.details.request_id,
        sessionId,
      );
    } finally {
      db.close();
    }
    journal(
      key,
      `${key}-output`,
      input,
      questionTools(rawOutput),
      input === "question" ? "running" : "completed",
    );
    return rawOutput;
  }
  function ask(input) {
    questionInput = input;
    update({
      sessionUpdate: "tool_call",
      toolCallId: questionToolId,
      name: "ask_user",
      title: "ask_user",
      kind: "other",
    });
    const rawOutput = openQuestion(input);
    if (input === "question chain" || input === "question next")
      text(`answered-${input}-output`, input);
    const updateBeforeForm = input !== "question" || existsSync("question-update-before-form");
    if (updateBeforeForm) questionUpdate(rawOutput);
    send({
      method: "elicitation/create",
      id: "question",
      params: {
        mode: "form",
        sessionId,
        message: "Fixture question",
        requestedSchema: {
          type: "object",
          required: ["choice"],
          properties: {
            choice: {
              type: "string",
              title: "Choose",
              oneOf: [
                { const: "a", title: "A" },
                { const: "b", title: "B" },
              ],
            },
            extras: {
              type: "array",
              title: "Extras",
              items: { anyOf: [{ const: "a", title: "A" }] },
            },
            extras__other: { type: "string", title: "Extras — Other" },
            text: { type: "string", title: "Text" },
          },
        },
      },
    });
    if (!updateBeforeForm) questionUpdate(rawOutput);
  }
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params, result: response } = JSON.parse(line);
    if (id === "question") {
      const rawOutput = questionOutput(JSON.stringify(response));
      const key = `answered-${questionInput}`;
      const messageId = `${key}-output`;
      const db = new DatabaseSync(
        join(process.env.MINIMAX_DATA_DIR, "v2", "sqlite", "runtime-state.sqlite"),
      );
      try {
        const ingress = db
          .prepare(
            "SELECT status FROM local_runtime_turn_ingress WHERE session_id = ? AND turn_id = ?",
          )
          .get(sessionId, key);
        if (ingress?.status !== "completed") {
          send({
            id: prompt,
            error: { code: -32603, message: "An earlier queued message has priority" },
          });
          continue;
        }
        db.prepare(
          "UPDATE questionnaire_requests SET status = 'answered' WHERE session_id = ? AND request_id = ?",
        ).run(sessionId, rawOutput.details.request_id);
        const row = db
          .prepare(
            "SELECT data_json FROM local_runtime_message_rows WHERE session_id = ? AND msg_id = ?",
          )
          .get(sessionId, messageId);
        const data = { ...JSON.parse(row.data_json), tool_calls: questionTools(rawOutput) };
        db.prepare(
          "UPDATE local_runtime_message_rows SET data_json = ? WHERE session_id = ? AND msg_id = ?",
        ).run(JSON.stringify(data), sessionId, messageId);
      } finally {
        db.close();
      }
      questionUpdate(rawOutput);
      if (questionInput === "question chain") {
        ask("question next");
        continue;
      }
      if (questionInput === "question next") {
        journal("continued", "continued-output", "continue");
        text("continued-output", "continued answer");
        result(prompt, {
          stopReason: "end_turn",
          _meta: {
            "minimax-code/turn": {
              turnId: "answered-question chain",
              continuationTurnIds: ["answered-question next", "continued"],
            },
          },
        });
        continue;
      }
      if (questionInput === "question again") text(messageId, "matching assistant update");
      if (questionInput === "question conflict") {
        journal("another-turn", "another-output", "other input");
        text("another-output", "different assistant update");
      }
      result(prompt, { stopReason: "end_turn" });
      continue;
    }
    if (id === "approval") {
      selected = response.outcome.optionId;
      update({
        sessionUpdate: "tool_call_update",
        toolCallId: "edit",
        status: "completed",
        content: [{ type: "diff", path: "fixture.txt", oldText: "before\n", newText: "after\n" }],
      });
      journal("owned", "own-output", "approve", [
        {
          tool_name: "edit",
          tool_call_id: "edit",
          tool_call_status: 2,
          tool_call_args: JSON.stringify({
            file_path: "fixture.txt",
            old_string: "before",
            new_string: "after",
          }),
          tool_call_result_data: JSON.stringify({
            details: {
              diff: "-7 before\n+7 after",
              patch: "--- fixture.txt\n+++ fixture.txt\n@@ -7,1 +7,1 @@\n-before\n+after\n",
              firstChangedLine: 7,
            },
          }),
        },
        {
          tool_name: "bash",
          tool_call_id: "bash",
          tool_call_status: 2,
          tool_call_args: JSON.stringify({ command: "echo fixture" }),
          tool_call_result_data: JSON.stringify({
            details: { processOutput: { stdout: "fixture\n", stderr: "", exitCode: 0 } },
          }),
        },
      ]);
      text("own-output", selected);
      result(prompt, { stopReason: "end_turn" });
      continue;
    }
    switch (method) {
      case "initialize":
        delegationExtensions =
          params.clientCapabilities?._meta?.["minimax-code/extensions"] === true;
        result(id, {
          protocolVersion: existsSync("wrong-protocol") ? 2 : 1,
          agentInfo: {
            name: "minimax-code",
            version: existsSync("wrong-identity") ? "0.7.1" : version,
          },
          agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
        });
        if (existsSync("prewarm-config")) mode = "auto";
        if (existsSync("prewarm-config") || existsSync("prewarm-stale")) {
          const options = configOptions().map((option) =>
            option.id === "permissionMode" ? { ...option, currentValue: "auto" } : option,
          );
          update({ sessionUpdate: "config_option_update", configOptions: options });
        }
        break;
      case "session/new":
        commands([
          { name: "help", description: "Show help" },
          { name: "skill-name", description: "[Skill]Fixture skill", input: { hint: "参数" } },
          { name: "   ", description: "Blank" },
          { name: "new", description: "Reset Session" },
          { name: "model", description: "Change Model" },
          { name: "mcp", description: "Manage MCP" },
        ]);
        commands([{ name: "foreign" }], "foreign-session");
        usage({ used: 20, size: 200, cost: { amount: 0, currency: "USD" } });
        result(id, {
          sessionId,
          configOptions:
            existsSync("no-model") || existsSync("prewarm-config") ? [] : configOptions(),
        });
        break;
      case "session/load":
        text("own-output", "unexpected replay");
        result(id, { configOptions: configOptions() });
        break;
      case "session/close":
        delegationWriter?.close();
        commands([{ name: "late" }]);
        result(id, {});
        break;
      case "session/set_config_option":
        if (existsSync("late-replacement")) replacementNotice();
        if (
          params.configId === "model" &&
          (params.value === "m:minimax:MiniMax-M4:v:" ||
            (params.value === "minimax/M3#none-thinking" && existsSync("reject-empty")))
        ) {
          send({
            id,
            error: {
              code: -32603,
              message: "Internal error",
              data: { details: "Invalid model reasoning" },
            },
          });
          break;
        }
        if (params.configId === "model") model = params.value;
        else mode = params.value;
        result(id, { configOptions: configOptions() });
        break;
      case "session/prompt": {
        prompt = id;
        const input = params.prompt[0].text;
        promptInput = input;
        if (input === "/help") {
          text(undefined, "MiniMax Code ");
          text(undefined, "help");
          commands([
            { name: "status", description: "Show status" },
            { name: "skill-name", description: "[Skill] Replacement skill" },
          ]);
          result(id, { stopReason: "end_turn" });
          break;
        }
        if (input === "/skill-name 参数" || input === "usage snapshot") {
          journal(`ordinary-${input}`, `output-${input}`, input);
          text(`output-${input}`, "answer");
          if (input === "usage snapshot") {
            usage({ used: 42, size: 200, cost: { amount: 0.25, currency: "USD" } });
            usage({ used: 0, size: 200, cost: { amount: 0.5, currency: "EUR" } });
            usage({ used: 0, size: 0, cost: { amount: 0.25, currency: "USD" } });
            usage({ used: -1, size: 0.5, cost: { amount: -1, currency: "USD" } });
          }
          result(id, { stopReason: "end_turn" });
          break;
        }
        if (input === "terminal conflict") {
          journal("conflict-turn", "conflict-output", input, undefined, "failed");
          text("conflict-output", "answer");
          result(id, { stopReason: "end_turn" });
          break;
        }
        if (input === "spawn children") {
          spawnChildren(input, params.cwd ?? process.cwd());
          result(id, { stopReason: "end_turn" });
          break;
        }
        if (input === "refresh children") {
          const status = member(backgroundId, sessionId, "future-native-status", 200);
          delegation([member(backgroundId, sessionId, "completed", 300)], "other/extension");
          delegation([status]);
          delegation([status]);
          journal("refresh-native-turn", "refresh-native-output", input);
          text("refresh-native-output", "next parent answer");
          result(id, { stopReason: "end_turn" });
          break;
        }
        if (input === "finish children") {
          const final = member(backgroundId, sessionId, "canceled", 300);
          delegation([final]);
          delegation([final]);
          delegationWriter
            .prepare(
              "UPDATE local_runtime_background_tasks SET status = 'canceled' WHERE task_id = 'bg_0'",
            )
            .run();
          delegationWriter
            .prepare(
              "UPDATE local_runtime_turn_ingress SET status = 'aborted' WHERE session_id = ?",
            )
            .run(backgroundId);
          journal("finish-native-turn", "finish-native-output", input);
          text("finish-native-output", "last parent answer");
          result(id, { stopReason: "end_turn" });
          break;
        }
        if (input === "foreign config") {
          const options = configOptions().map((option) =>
            option.id === "permissionMode" ? { ...option, currentValue: "auto" } : option,
          );
          update(
            { sessionUpdate: "config_option_update", configOptions: options },
            `mvs_${"9".repeat(32)}`,
          );
          journal("foreign-config", "foreign-config-output", input);
          text("foreign-config-output", "answer");
          result(id, { stopReason: "end_turn" });
          break;
        }
        if (input === "replacement" || input === "declared turns" || input === "foreign update") {
          journal("initial", "initial-output", input);
          if (input === "replacement") replacementNotice();
          text("initial-output", "answer");
          if (input === "foreign update") {
            journal("continued", "continued-output", "continuation");
            text("continued-output", "continued answer");
            journal("other", "foreign-output", "independent prompt");
            text("foreign-output", "foreign answer");
          }
          const meta = input === "replacement" ? {} : JSON.parse(readFileSync("turn-meta", "utf8"));
          result(id, { stopReason: "end_turn", _meta: meta });
          break;
        }
        if (input === "busy decision" || input === "busy prompt") {
          const error =
            input === "busy decision"
              ? {
                  code: -32603,
                  message: "Awaiting decision",
                  data: {
                    code: "local_session_busy",
                    retryable: false,
                    reason: "turn-awaiting-decision",
                  },
                }
              : { code: -32602, message: "A prompt is already active for this session." };
          send({ id, error });
          break;
        }
        if (input === "missing-message-id") {
          text(undefined, "ordinary output");
          result(id, { stopReason: "end_turn" });
          break;
        }
        if (input === "missing ledger") {
          update({
            sessionUpdate: "tool_call",
            toolCallId: "ledger-tool",
            name: "read",
            kind: "other",
          });
          update({
            sessionUpdate: "tool_call_update",
            toolCallId: "ledger-tool",
            status: "completed",
            rawInput: {},
            rawOutput: {},
          });
          text("ledger-output", "answer");
          result(id, { stopReason: "end_turn" });
          break;
        }
        if (input === "cancel") break;
        if (input === "sealing") {
          journal("sealing", "sealing-output", input, undefined, "running");
          text("sealing-output", "answer");
          result(id, { stopReason: "end_turn" });
          replacementNotice();
          usage({ used: 42, size: 200 });
          break;
        }
        if (input === "refusal with invalid metadata") {
          journal("refused", "refused-output", input, undefined, "failed");
          text("refused-output", "refused");
          result(id, { stopReason: "refusal", _meta: { "minimax-code/turn": null } });
          break;
        }
        if (input.startsWith("quota ")) {
          const db = new DatabaseSync(
            join(process.env.MINIMAX_DATA_DIR, "v2", "sqlite", "runtime-state.sqlite"),
          );
          const offset = db.prepare("SELECT count(*) AS n FROM local_runtime_turn_ingress").get().n;
          const keys =
            input === "quota ambiguous"
              ? [`quota-${offset}`, `quota-${offset + 1}`]
              : [`quota-${offset}`];
          for (const key of keys) {
            journal(key, undefined, input, undefined, "failed");
            if (input === "quota unclaimed") continue;
            const ownership = {
              claimId: `turn-lease:${process.pid + (input === "quota foreign" ? 1 : 0)}:fixture.claim`,
              turnId: key,
              phase: "activated",
            };
            db.prepare(
              "UPDATE local_runtime_turn_ingress SET input_metadata_json = ? WHERE turn_id = ?",
            ).run(JSON.stringify({ pluginHookSession: { ownership } }), key);
          }
          db.close();
          send({
            id,
            error: {
              code: -32603,
              message: "MiniMax Code Runtime failed: 429 usage limit exceeded",
            },
          });
          break;
        }
        if (input === "fail") {
          send({ id, error: { code: -32603, message: "sensitive native error" } });
          break;
        }
        if (input === "timeout" || input === "idle cancel") break;
        if (input === "idle progress" || input === "idle tool progress") {
          const textOnly = input === "idle progress";
          const key = textOnly ? "idle-progress" : "idle-tool-progress";
          const messageId = `${key}-output`;
          journal(key, messageId, input);
          let tick = 0;
          const step = () => {
            tick += 1;
            if (textOnly) {
              text(messageId, `chunk ${tick}`);
            } else {
              if (tick === 1) {
                text(messageId, "tool progress");
                update({
                  sessionUpdate: "tool_call",
                  toolCallId: "idle-tool",
                  name: "bash",
                  title: "Idle tool",
                  kind: "execute",
                  status: "in_progress",
                });
              }
              update({
                sessionUpdate: "tool_call_update",
                toolCallId: "idle-tool",
                status: "in_progress",
                content: [{ type: "content", content: { type: "text", text: `output ${tick}` } }],
              });
            }
            if (tick >= 8) {
              result(id, { stopReason: "end_turn" });
              return;
            }
            later(100, step);
          };
          later(100, step);
          break;
        }
        if (input === "idle resumed") {
          journal("idle-resumed", "idle-resumed-output", input);
          const waitFor = (marker, next) => {
            if (existsSync(marker)) next();
            else later(10, () => waitFor(marker, next));
          };
          waitFor("idle-resume", () => {
            text("idle-resumed-output", "resumed");
            waitFor("idle-finish", () => {
              text("idle-resumed-output", "done");
              result(id, { stopReason: "end_turn" });
            });
          });
          break;
        }
        if (input === "idle old delegation") {
          let beat = 0;
          const progress = () => {
            beat += 1;
            const status = beat % 2 === 0 ? "running" : "completed";
            delegation([member(backgroundId, sessionId, status, 400 + beat)]);
            later(60, progress);
          };
          progress();
          break;
        }
        if (input === "idle noise") {
          journal("idle-noise", "idle-noise-output", input, undefined, "failed");
          const foreignId = `mvs_${"9".repeat(32)}`;
          const noise = () => {
            text("idle-noise-output", " \n\t");
            update({
              sessionUpdate: "tool_call_update",
              toolCallId: "noise-tool",
              status: "in_progress",
              rawOutput: { details: { processOutput: { stdout: "same\n" } } },
            });
            text("foreign-noise", "foreign text", foreignId);
            usage({ used: 50, size: 200 });
            commands([{ name: "status", description: "Noise" }]);
            later(100, noise);
          };
          noise();
          break;
        }
        if (input.startsWith("question")) {
          ask(input);
          break;
        }
        journal(`other-${input}`, `other-output-${input}`, input);
        if (input === "unattributed") {
          result(id, { stopReason: "end_turn" });
          break;
        }
        if (input === "ambiguous" || input === "ambiguous cancel") {
          journal("ambiguous", "ambiguous-output", input);
          text("ambiguous-output", "answer");
          text(`other-output-${input}`, "other answer");
          result(id, { stopReason: input === "ambiguous cancel" ? "cancelled" : "end_turn" });
          break;
        }
        update({
          sessionUpdate: "tool_call",
          toolCallId: "edit",
          name: "edit",
          title: "Edit fixture",
          kind: "edit",
          status: "pending",
        });
        send({
          method: "session/request_permission",
          id: "approval",
          params: {
            sessionId,
            toolCall: { toolCallId: "edit", title: "Edit fixture" },
            options: [
              { optionId: "once", name: "Allow once", kind: "allow_once" },
              { optionId: "reject", name: "Deny", kind: "reject_once" },
            ],
          },
        });
        break;
      }
      case "session/cancel":
        if (promptInput === "idle cancel")
          later(300, () => result(prompt, { stopReason: "cancelled" }));
        else result(prompt, { stopReason: "cancelled" });
        break;
    }
  }
  promptClosed = true;
}
