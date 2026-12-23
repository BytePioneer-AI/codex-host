import assert from "node:assert/strict";
import { it } from "node:test";

import { ChThreadView, type ChThread } from "../src/ch-thread-view.ts";

function thread(items?: ChThread["turns"][number]["items"], status = "completed"): ChThread {
  return {
    id: "t1",
    cwd: "/w",
    modelProvider: "claude-code",
    createdAt: 1,
    updatedAt: 2,
    status: { type: "idle" },
    turns: !items
      ? []
      : [
          {
            id: "turn-1",
            status,
            items: [
              { id: "user", type: "userMessage", content: [{ type: "text", text: "go" }] },
              ...items,
            ],
          },
        ],
  };
}

it("restores tool cards and the final answer in converted Codex history", () => {
  const call =
    "[external_agent_tool_call: Bash]\ndescription: Show help\ncommand: example --help\n[/external_agent_tool_call]";
  const result = "[external_agent_tool_result]\nUsage: example\n[/external_agent_tool_result]";
  const emptyResult = "[external_agent_tool_result]\n[/external_agent_tool_result]";
  const answer = "The task finished.";
  const prompt = "@Hermes 让它回复 1";
  const instruction =
    "[codexhost delegation] The user mentioned @Hermes (Harness `hermes`). Use the codexhost-delegation skill to delegate this request to that Harness with `delegate start --harness <id>` through the executable in CODEXHOST_CLI_PATH, instead of doing the task yourself.";
  const historical = thread();
  historical.modelProvider = "openai";
  historical.historyMode = "paginated";
  const imported = {
    id: "external-import-turn-2",
    status: "completed",
    items: [
      {
        id: "item-3",
        type: "userMessage",
        content: [{ type: "text", text: `${prompt}\n\n${instruction}` }],
      },
      { id: "item-4", type: "agentMessage", text: call, phase: null },
      { id: "item-5", type: "agentMessage", text: result, phase: null },
      { id: "item-6", type: "agentMessage", text: call, phase: null },
      { id: "item-7", type: "agentMessage", text: emptyResult, phase: null },
      { id: "item-8", type: "agentMessage", text: answer, phase: null },
      { id: "item-9", type: "agentMessage", text: "<EXTERNAL SESSION IMPORTED>", phase: null },
    ],
  };
  historical.turns = [imported];
  const view = new ChThreadView({ ...historical, turns: [] }, "codex", () => {});
  view.update(structuredClone(historical));
  const events = view.log.events;
  const data = (type: string) =>
    events.filter((event) => event.type === type).map((event) => event.data);
  assert.match(JSON.stringify(data("user/message")), /@Hermes 让它回复 1/u);
  assert.doesNotMatch(JSON.stringify(data("user/message")), /codexhost delegation/u);
  assert.match(JSON.stringify(data("tool/call")), /example --help/u);
  assert.match(JSON.stringify(data("tool/result")), /Usage: example/u);
  assert.equal(data("tool/result").length, 2);
  const messages = (
    data("assistant/message") as { step: number; message: { content: { type: string }[] } }[]
  ).filter(({ message }) => message.content.some((part) => part.type === "text"));
  assert.equal(messages.length, 1);
  assert.match(JSON.stringify(messages), /The task finished\./u);
  const [message] = messages;
  assert.ok(message);
  assert.equal(typeof message.step, "number");
  assert.equal(
    (data("turn/end")[0] as { finalAssistantStep: number }).finalAssistantStep,
    message.step,
  );
  assert.deepEqual(view.thread.turns, [imported]);
  assert.match(JSON.stringify(view.editableMessage()?.input), /codexhost delegation/u);

  const count = events.length;
  view.update(structuredClone(historical));
  assert.equal(events.length, count);

  const ordinary = new ChThreadView({ ...historical, turns: [] }, "codex", () => {});
  ordinary.update({ ...historical, turns: [{ ...imported, id: "ordinary-turn" }] });
  assert.ok(
    ordinary.log.events.some(
      (event) =>
        event.type === "assistant/message" &&
        JSON.stringify(event.data).includes("external_agent_tool_call"),
    ),
  );
  assert.ok(
    ordinary.log.events.some(
      (event) =>
        event.type === "user/message" &&
        JSON.stringify(event.data).includes("codexhost delegation"),
    ),
  );
  assert.ok(!ordinary.log.events.some((event) => event.type === "tool/call"));
});

it("shows CH MCP tool calls and web searches as named DSH tool calls", () => {
  const view = new ChThreadView(thread(), "claude-code", () => {});
  view.update(
    thread([
      {
        id: "mcp-1",
        type: "mcpToolCall",
        server: "docs",
        tool: "lookup",
        status: "completed",
        arguments: { id: 7 },
        result: {
          content: [{ type: "text", text: "found" }],
          structuredContent: null,
          _meta: null,
        },
        error: null,
      },
      {
        id: "mcp-2",
        type: "mcpToolCall",
        server: "docs",
        tool: "lookup",
        status: "failed",
        arguments: { id: 8 },
        result: null,
        error: { message: "server unavailable" },
      },
      {
        id: "search-1",
        type: "webSearch",
        query: "codex",
        action: { type: "search", query: "codex", queries: null },
        results: null,
      },
    ]),
  );
  const calls = view.log.events
    .filter((entry) => entry.type === "tool/call")
    .map((entry) => {
      const data = entry.data as { name: string; arguments: string };
      return { name: data.name, arguments: JSON.parse(data.arguments) as unknown };
    });
  assert.deepEqual(calls, [
    { name: "docs__lookup", arguments: { id: 7 } },
    { name: "docs__lookup", arguments: { id: 8 } },
    { name: "web_search", arguments: { query: "codex", queries: ["codex"] } },
  ]);
  const results = view.log.events
    .filter((entry) => entry.type === "tool/result")
    .map((entry) => {
      const message = (entry.data as { message: { content: unknown; isError: boolean } }).message;
      return { content: JSON.stringify(message.content), isError: message.isError };
    });
  assert.equal(results.length, 3);
  assert.match(results[0]?.content ?? "", /found/);
  assert.equal(results[0]?.isError, false);
  assert.match(results[1]?.content ?? "", /server unavailable/);
  assert.equal(results[1]?.isError, true);
  assert.equal(results[2]?.isError, false);
});

it("points to the official Codex Desktop beside the native browser host error", () => {
  const view = new ChThreadView(thread(), "codex", () => {});
  view.update(
    thread([
      {
        id: "browser-1",
        type: "mcpToolCall",
        server: "cua_repl",
        tool: "js",
        status: "failed",
        arguments: {},
        result: null,
        error: { message: "The browser access host is unavailable" },
      },
      {
        id: "browser-2",
        type: "mcpToolCall",
        server: "cua_repl",
        tool: "js",
        status: "failed",
        arguments: {},
        result: null,
        error: { message: "The browser extension is not connected" },
      },
    ]),
  );
  const results = view.log.events
    .filter((entry) => entry.type === "tool/result")
    .map((entry) => {
      const message = (entry.data as { message: { content: unknown; isError: boolean } }).message;
      return { content: JSON.stringify(message.content), isError: message.isError };
    });
  assert.match(results[0]?.content ?? "", /The browser access host is unavailable/u);
  assert.match(results[0]?.content ?? "", /Settings → General → Open official Codex Desktop/u);
  assert.equal(results[0]?.isError, true);
  assert.match(results[1]?.content ?? "", /browser extension is not connected/u);
  assert.doesNotMatch(results[1]?.content ?? "", /Settings → General/u);
  const original = view.thread.turns[0]?.items[1] as { error?: { message?: string } } | undefined;
  assert.equal(original?.error?.message, "The browser access host is unavailable");
});

it("completes a live CH web search row while its Turn is still running", () => {
  const view = new ChThreadView(thread(), "claude-code", () => {});
  view.update(
    thread(
      [
        {
          id: "search-1",
          type: "webSearch",
          query: "codex",
          action: { type: "search", query: "codex", queries: null },
          results: null,
        },
      ],
      "inProgress",
    ),
  );
  const results = view.log.events.filter((entry) => entry.type === "tool/result");
  assert.equal(results.length, 1);
  assert.equal((results[0]?.data as { message: { isError: boolean } }).message.isError, false);
});

it("groups consecutive native imageView items into one assistant image gallery", () => {
  const view = new ChThreadView(
    thread(),
    "codex",
    () => {},
    0,
    0,
    () => false,
    undefined,
    (path) => ({
      attachmentId: `image:${path}`,
      name: path.split("/").at(-1),
      mediaType: "image/png",
      bytes: 1,
      width: 1,
      height: 1,
    }),
  );
  view.update(
    thread(
      [
        {
          id: "image-1",
          type: "imageView",
          path: "/w/photo with spaces.png",
        },
        {
          id: "image-2",
          type: "imageView",
          path: "/w/second.png",
        },
      ],
      "completed",
    ),
  );

  const messages = view.log.events.filter((entry) => entry.type === "assistant/message");
  assert.equal(
    messages.length,
    1,
    "completed imageViews must not be projected again at Turn close",
  );
  assert.deepEqual((messages[0]?.data as { message: { content: unknown[] } }).message.content, [
    {
      type: "image",
      codexhostImageView: true,
      attachment: {
        attachmentId: "image:/w/photo with spaces.png",
        name: "photo with spaces.png",
        mediaType: "image/png",
        bytes: 1,
        width: 1,
        height: 1,
      },
    },
    {
      type: "image",
      codexhostImageView: true,
      attachment: {
        attachmentId: "image:/w/second.png",
        name: "second.png",
        mediaType: "image/png",
        bytes: 1,
        width: 1,
        height: 1,
      },
    },
  ]);
});

it("reuses one image projection when a live Turn gains an imageView", () => {
  let first = true;
  const view = new ChThreadView(
    thread(),
    "codex",
    () => {},
    0,
    0,
    () => false,
    undefined,
    (path) => {
      const attachmentId = first ? `image:${path}:first` : `image:${path}:second`;
      first = false;
      return {
        attachmentId,
        name: path.split("/").at(-1),
        mediaType: "image/png",
        bytes: 1,
        width: 1,
        height: 1,
      };
    },
  );
  view.update(thread([], "inProgress"));
  view.update(
    thread(
      [
        {
          id: "image-live",
          type: "imageView",
          path: "/w/live.png",
        },
      ],
      "inProgress",
    ),
  );
  view.update(
    thread(
      [
        {
          id: "image-live",
          type: "imageView",
          path: "/w/live.png",
        },
      ],
      "completed",
    ),
  );

  const message = view.log.events.find((entry) => entry.type === "assistant/message");
  assert.ok(message);
  const content = (message.data as { message: { content: unknown[] } }).message.content;
  assert.equal(
    (
      content.find((part) => (part as { type?: string }).type === "image") as {
        attachment: { attachmentId: string };
      }
    ).attachment.attachmentId,
    "image:/w/live.png:first",
  );
});

it("projects native and external collabAgentToolCall items stably across in-place updates", () => {
  const view = new ChThreadView(thread(), "codex", () => {});
  view.update(
    thread(
      [
        {
          id: "collab-1",
          type: "collabAgentToolCall",
          tool: "spawnAgent",
          status: "inProgress",
          senderThreadId: "t1",
          receiverThreadIds: ["child-a", "child-b"],
          prompt: "Audit parser edge cases",
          model: "gpt-6.2-astra",
          reasoningEffort: "high",
          agentsStates: {
            "child-a": { status: "running", message: null },
            "child-b": { status: "pendingInit", message: null },
          },
        },
      ],
      "inProgress",
    ),
  );
  const calls1 = view.log.events.filter((e) => e.type === "tool/call");
  assert.equal(calls1.length, 1);
  assert.equal((calls1[0]?.data as { name?: string }).name, "subagent_collab");

  // Same item ID updates in place to completed without duplicating the tool call
  view.update(
    thread(
      [
        {
          id: "collab-1",
          type: "collabAgentToolCall",
          tool: "spawnAgent",
          status: "completed",
          senderThreadId: "t1",
          receiverThreadIds: ["child-a", "child-b"],
          prompt: "Audit parser edge cases",
          model: "gpt-6.2-astra",
          reasoningEffort: "high",
          agentsStates: {
            "child-a": { status: "completed", message: "No defects found" },
            "child-b": { status: "completed", message: "Verified 12 tests" },
          },
        },
      ],
      "completed",
    ),
  );
  const calls2 = view.log.events.filter((e) => e.type === "tool/call");
  const results2 = view.log.events.filter((e) => e.type === "tool/result");
  assert.equal(calls2.length, 1);
  assert.equal(results2.length, 1);
  const resultPayload = JSON.parse(
    String(
      (
        results2[0]?.data as {
          message?: { content?: Array<{ text?: string }> };
        }
      ).message?.content?.[0]?.text ?? "{}",
    ),
  ) as {
    itemId?: string;
    receiverThreadIds?: string[];
    agentsStates?: Record<string, { status: string; message: string | null }>;
  };
  assert.equal(resultPayload.itemId, "collab-1");
  assert.deepEqual(resultPayload.receiverThreadIds, ["child-a", "child-b"]);
  assert.equal(resultPayload.agentsStates?.["child-a"]?.message, "No defects found");
});

it("projects collabAgentToolCall with pending/no receiver IDs cleanly", () => {
  const view = new ChThreadView(thread(), "claude-code", () => {});
  view.update(
    thread(
      [
        {
          id: "collab-pending",
          type: "collabAgentToolCall",
          tool: "spawnAgent",
          status: "inProgress",
          senderThreadId: "t1",
          receiverThreadIds: [],
          prompt: "Starting worker",
          model: null,
          reasoningEffort: null,
          agentsStates: {},
        },
      ],
      "inProgress",
    ),
  );
  const calls = view.log.events.filter((e) => e.type === "tool/call");
  assert.equal(calls.length, 1);
  assert.equal((calls[0]?.data as { name?: string }).name, "subagent_collab");
});

it("projects the official native spawn activity as a card for its exact child", () => {
  const view = new ChThreadView(thread(), "codex", () => {});
  const initial = thread(
    [
      {
        id: "spawn-1",
        type: "subAgentActivity",
        kind: "started",
        agentThreadId: "child-a",
        agentPath: "/root/worker",
        model: "gpt-6.2-sol",
      },
      {
        id: "interaction",
        type: "subAgentActivity",
        kind: "interacted",
        agentThreadId: "parent-a",
        agentPath: "/root",
      },
      {
        id: "complete",
        type: "subAgentActivity",
        kind: "completed",
        agentThreadId: "child-a",
        agentPath: "/root/worker",
      },
    ],
    "inProgress",
  );
  view.update(initial);
  view.update(initial);
  const calls = view.log.events.filter((event) => event.type === "tool/call");
  assert.equal(calls.length, 1);
  assert.equal((calls[0]?.data as { name?: string }).name, "subagent_collab");
  const results = view.log.events.filter((event) => event.type === "tool/result");
  assert.equal(results.length, 1);
  const result = results[0]?.data as { message?: { content?: Array<{ text?: string }> } };
  const payload = JSON.parse(result.message?.content?.[0]?.text ?? "{}");
  assert.equal(payload.itemId, "spawn-1");
  assert.equal(payload.tool, "spawnAgent");
  assert.deepEqual(payload.receiverThreadIds, ["child-a"]);
});

it("keeps the browser activity hint on a large MCP preview without forwarding raw metadata", () => {
  const view = new ChThreadView(thread(), "codex", () => {});
  view.update(
    thread([
      {
        id: "browser",
        type: "mcpToolCall",
        server: "cua_repl",
        tool: "js",
        status: "completed",
        arguments: { code: "await inspect()", title: "Inspect page" },
        result: {
          content: [{ type: "text", text: "x".repeat(50000) }],
          _meta: { "codex/toolSurface": { kind: "browserUse", browserId: "private-browser-id" } },
        },
        error: null,
      },
    ]),
  );
  const result = view.log.events.find((event) => event.type === "tool/result")?.data as {
    meta?: { browserUse?: boolean };
  };
  assert.equal(result.meta?.browserUse, true);
  assert.doesNotMatch(JSON.stringify(result), /private-browser-id/);
});
