import type { SessionNotification, ToolCallUpdate } from "@agentclientprotocol/sdk";
import { AcpTurnOutput, acpFileChanges, defaultClassifyAcpTool } from "@codexhost/adapter-acp";
import type { HostEvent } from "@codexhost/harness-adapter";
import { hostTurnIdSchema } from "@codexhost/shared-contracts";
import { expect, test } from "vitest";

const sessionId = "session";
const turnId = hostTurnIdSchema.parse("native-turn");
const diff = { type: "diff" as const, path: "a.txt", oldText: "old\n", newText: "new\n" };
const toolUpdate = (update: ToolCallUpdate): SessionNotification => ({
  sessionId,
  update: { sessionUpdate: "tool_call_update", ...update },
});
const chunk = (
  sessionUpdate: "agent_message_chunk" | "agent_thought_chunk",
  text: string,
): SessionNotification => ({
  sessionId,
  update: { sessionUpdate, content: { type: "text", text } },
});

test("accumulates chunks and native tool fields with stable item types and IDs", () => {
  const events: HostEvent[] = [];
  const output = new AcpTurnOutput({
    turnId,
    emit: (event) => events.push(event),
    classifyTool: (state) =>
      state._meta?.runner === true && state.kind === "execute"
        ? {
            type: "commandExecution",
            command: String(state.rawInput),
            exitCode: typeof state.rawOutput === "number" ? state.rawOutput : null,
          }
        : defaultClassifyAcpTool(state),
  });
  const toolCallId = "one";
  output.update(chunk("agent_thought_chunk", "thin"));
  output.update(chunk("agent_thought_chunk", "king"));
  output.update(chunk("agent_message_chunk", "planning"));
  output.update({
    sessionId,
    update: {
      sessionUpdate: "tool_call",
      toolCallId,
      title: "Execute",
      kind: "execute",
      status: "in_progress",
      rawInput: "custom run",
      _meta: { runner: true },
    },
  });
  output.update(chunk("agent_message_chunk", "ans"));
  output.update(
    toolUpdate({
      toolCallId,
      rawOutput: 0,
      content: [{ type: "content", content: { type: "text", text: "out" } }],
    }),
  );
  output.update(toolUpdate({ toolCallId, kind: "edit", content: [diff] }));
  output.update(chunk("agent_message_chunk", "wer"));
  output.update(toolUpdate({ toolCallId, status: "completed", content: null }));
  output.update(toolUpdate({ toolCallId, status: "failed" }));
  output.finish({ status: "succeeded" });

  const started = events.flatMap((event) => (event.type === "item.started" ? [event.item] : []));
  const completed = events.flatMap((event) =>
    event.type === "item.completed" ? [event.snapshot.item] : [],
  );
  expect(started.map(({ type }) => type)).toEqual([
    "reasoning",
    "agentMessage",
    "commandExecution",
    "agentMessage",
    "fileChange",
  ]);
  expect(completed).toMatchObject([
    { type: "reasoning", text: "thinking" },
    { type: "agentMessage", text: "planning" },
    {
      type: "commandExecution",
      itemId: started[2]?.itemId,
      command: "custom run",
      exitCode: 0,
      output: "a.txt\nnew\n",
    },
    {
      type: "fileChange",
      sourceItemIds: [started[2]?.itemId],
      changes: [
        { path: "a.txt", kind: "update", unifiedDiff: expect.stringContaining("-old\n+new\n") },
      ],
    },
    { type: "agentMessage", text: "answer" },
  ]);
});

test("edit projections replace a full diff and unfinished tools get a terminal outcome", () => {
  const events: HostEvent[] = [];
  const output = new AcpTurnOutput({
    turnId,
    emit: (event) => events.push(event),
    classifyTool: defaultClassifyAcpTool,
  });
  output.update(toolUpdate({ toolCallId: "editor", kind: "edit", status: "in_progress" }));
  output.update(toolUpdate({ toolCallId: "editor", content: [{ ...diff, oldText: null }] }));
  output.finish({ status: "succeeded" });
  const change = acpFileChanges([{ ...diff, oldText: null }])[0];
  expect(change).toMatchObject({
    kind: "add",
    unifiedDiff: expect.stringContaining("--- /dev/null"),
  });
  expect(acpFileChanges([diff], 1)).toEqual([]);
  expect(events).toMatchObject([
    { type: "item.started", item: { type: "fileChange", changes: [] } },
    { type: "item.updated", update: { type: "fileChanges.replace", changes: [change] } },
    {
      type: "item.completed",
      snapshot: {
        item: { type: "fileChange", changes: [change] },
        outcome: { status: "failed", error: { code: "protocolError" } },
      },
    },
  ]);
});

test("command output does not emit stale append deltas after a non-prefix replacement", () => {
  const events: HostEvent[] = [];
  const output = new AcpTurnOutput({
    turnId,
    emit: (event) => events.push(event),
    classifyTool: defaultClassifyAcpTool,
  });
  output.update(
    toolUpdate({ toolCallId: "cmd", kind: "execute", title: "Run", status: "in_progress" }),
  );
  output.update(
    toolUpdate({
      toolCallId: "cmd",
      content: [{ type: "content", content: { type: "text", text: "abc" } }],
    }),
  );
  output.update(
    toolUpdate({
      toolCallId: "cmd",
      content: [{ type: "content", content: { type: "text", text: "x" } }],
    }),
  );
  output.update(
    toolUpdate({
      toolCallId: "cmd",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: "xy" } }],
    }),
  );
  output.finish({ status: "succeeded" });

  const appends = events.flatMap((event) =>
    event.type === "item.updated" && event.update.type === "output.append"
      ? [event.update.text]
      : [],
  );
  expect(appends).toEqual(["abc"]);
  expect(events.find((event) => event.type === "item.completed")).toMatchObject({
    snapshot: { item: { type: "commandExecution", output: "xy" } },
  });
});
