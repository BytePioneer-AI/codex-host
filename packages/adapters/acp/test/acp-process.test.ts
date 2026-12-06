import type { AnyMessage, SessionNotification } from "@agentclientprotocol/sdk";
import { AcpProcess } from "@codexhost/adapter-acp";
import { createInMemoryAcpStreamPair, FakeAcpAgent } from "@codexhost/adapter-acp/testing";
import { afterEach, expect, test } from "vitest";

const sessionId = "fake-session";
const text = (value: string): SessionNotification => ({
  sessionId,
  update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: value } },
});
const prompt = { sessionId, prompt: [{ type: "text" as const, text: "Hello" }] };

const opened: AcpProcess[] = [];
afterEach(async () => {
  await Promise.all(opened.splice(0).map((process) => process.close()));
});
function connect(
  script?: ConstructorParameters<typeof FakeAcpAgent>[1],
  options?: Parameters<typeof AcpProcess.fromStreams>[1],
) {
  const pair = createInMemoryAcpStreamPair();
  const agent = new FakeAcpAgent(pair.agent, script);
  const acp = AcpProcess.fromStreams(pair.client, options);
  opened.push(acp);
  return { agent, acp };
}

test("hands all same-frame updates to the receiver in wire order before resolving the prompt", async () => {
  const received: SessionNotification[] = [];
  const tailEntered = Promise.withResolvers<void>();
  const releaseTail = Promise.withResolvers<void>();
  const { acp } = connect(
    {
      prompt: async (_request, agent) => {
        await agent.update(text("first"));
        return { updates: [text("second"), text("tail")], response: { stopReason: "end_turn" } };
      },
    },
    {
      onSessionUpdate: async (value) => {
        if (
          value.update.sessionUpdate === "agent_message_chunk" &&
          value.update.content.type === "text" &&
          value.update.content.text === "tail"
        ) {
          tailEntered.resolve();
          await releaseTail.promise;
        }
        received.push(value);
      },
    },
  );
  const { connection } = acp;
  await expect(connection.initialize({ protocolVersion: 1 })).resolves.toMatchObject({
    protocolVersion: 1,
  });
  await expect(connection.newSession({ cwd: process.cwd(), mcpServers: [] })).resolves.toEqual({
    sessionId,
  });
  let settled = false;
  const response = connection.prompt(prompt).then((result) => {
    settled = true;
    expect(received).toEqual(["first", "second", "tail"].map(text));
    return result;
  });
  await tailEntered.promise;
  try {
    expect(settled).toBe(false);
    expect(received).toEqual(["first", "second"].map(text));
  } finally {
    releaseTail.resolve();
  }
  await expect(response).resolves.toEqual({ stopReason: "end_turn" });
});

test.each(["close", "disconnect"] as const)(
  "retires pending operations and ignores late callbacks on %s",
  async (retire) => {
    const entered = Promise.withResolvers<void>();
    const permission = Promise.withResolvers<never>();
    const observed: string[] = [];
    const { acp, agent } = connect(undefined, {
      clientHandlers: {
        requestPermission: () => {
          observed.push("permission");
          entered.resolve();
          return permission.promise;
        },
        createElicitation: async () => {
          observed.push("elicitation");
          return { action: "cancel" };
        },
        extMethod: async () => {
          observed.push("extension");
          return {};
        },
        extNotification: async () => {
          observed.push("notification");
        },
      },
      onSessionUpdate: () => {
        observed.push("update");
      },
    });
    const response = agent.requestPermission({
      sessionId,
      toolCall: { toolCallId: "pending" },
      options: [],
    });
    void response.catch(() => undefined);
    await entered.promise;
    const pending = expect(acp.bounded(new Promise(() => {}), null)).rejects.toMatchObject({
      code: retire === "close" ? "invalidState" : "processExited",
    });
    if (retire === "close") {
      const closed = acp.close();
      const late: AnyMessage[] = [
        {
          jsonrpc: "2.0",
          id: 20,
          method: "session/request_permission",
          params: { sessionId, toolCall: { toolCallId: "late" }, options: [] },
        },
        {
          jsonrpc: "2.0",
          id: 21,
          method: "elicitation/create",
          params: { sessionId, mode: "form", message: "Late", requestedSchema: { type: "object" } },
        },
        { jsonrpc: "2.0", id: 22, method: "_test/request", params: {} },
        { jsonrpc: "2.0", method: "_test/notice", params: {} },
        { jsonrpc: "2.0", method: "session/update", params: text("late") },
      ];
      await Promise.allSettled([agent.sendFrame(...late), closed]);
    } else {
      await agent.disconnect();
    }
    await pending;
    expect(acp.isClosedOrFaulted).toBe(true);
    permission.reject(new Error("late application rejection"));
    expect(observed).toEqual(["permission"]);
  },
);

test("a short optional request timeout preserves the connection and native errors", async () => {
  const blocked = Promise.withResolvers<never>();
  const { acp } = connect({ prompt: () => blocked.promise });
  await expect(acp.bounded(acp.connection.prompt(prompt), 10, false)).rejects.toMatchObject({
    code: "unavailable",
  });
  expect(acp.isClosedOrFaulted).toBe(false);
  await expect(acp.bounded(acp.connection.extMethod("_unknown", {}))).rejects.toMatchObject({
    code: -32601,
  });
  await expect(acp.bounded(acp.connection.cancel({ sessionId }))).resolves.toBeUndefined();
  const stopped = acp.bounded(acp.connection.prompt(prompt), 10);
  await expect(stopped).rejects.toMatchObject({ code: "unavailable" });
  expect(acp.isClosedOrFaulted).toBe(true);
});

test("filters banners, rewrites wire messages, and carries an extension update without losing its payload", async () => {
  const observed: string[] = [];
  const received: unknown[] = [];
  const carrier = "fixture/sessionEnd";
  const { acp, agent } = connect(
    {
      prompt: ({ prompt: value }) => ({ stopReason: "end_turn", _meta: { echoed: value[0] } }),
    },
    {
      stdoutFilter: {
        onLine: (line) => {
          observed.push(line);
          return !line.startsWith("banner:");
        },
      },
      transformIncoming: (message) => {
        if (!("method" in message) || message.method !== "session/update") return message;
        const params = message.params as { sessionId: string; update: { sessionUpdate: string } };
        if (params.update.sessionUpdate !== "session_end") return null;
        return {
          ...message,
          params: {
            sessionId: params.sessionId,
            update: { sessionUpdate: "session_info_update", _meta: { [carrier]: params.update } },
          },
        };
      },
      transformOutgoing: (message) =>
        "method" in message && message.method === "session/prompt"
          ? { ...message, params: { ...prompt, prompt: [{ type: "text", text: "rewritten" }] } }
          : message,
      onSessionUpdate: ({ update }) => {
        received.push(update._meta?.[carrier] ?? update);
      },
    },
  );
  await agent.banner("banner: ready");
  await agent.update(text("filtered"));
  const nativeUpdate = { sessionUpdate: "session_end", metrics: { count: 2 } };
  await agent.sendFrame({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId, update: nativeUpdate },
  });
  await expect(acp.connection.prompt(prompt)).resolves.toMatchObject({
    _meta: { echoed: { text: "rewritten" } },
  });
  expect(observed[0]).toBe("banner: ready");
  expect(received).toEqual([nativeUpdate]);
});

test("close unblocks the SDK when an ordered update receiver is still pending", async () => {
  const entered = Promise.withResolvers<void>();
  const delivery = Promise.withResolvers<void>();
  const { acp } = connect(
    {
      prompt: () => ({ updates: [text("pending")], response: { stopReason: "end_turn" } }),
    },
    {
      onSessionUpdate: () => {
        entered.resolve();
        return delivery.promise;
      },
    },
  );
  const work = acp.connection.prompt(prompt);
  const rejected = expect(work).rejects.toBeDefined();
  await entered.promise;
  await acp.close();
  await rejected;
  await acp.connection.closed;
  delivery.reject(new Error("late receiver rejection"));
});

test("isolates malformed session/update notifications and throwing handlers without closing the connection", async () => {
  const received: string[] = [];
  const { acp, agent } = connect(
    {
      prompt: () => ({ updates: [text("after")], response: { stopReason: "end_turn" } }),
    },
    {
      onSessionUpdate: (notification) => {
        if (
          notification.update.sessionUpdate === "agent_message_chunk" &&
          notification.update.content.type === "text"
        ) {
          if (notification.update.content.text === "boom") {
            throw new Error("handler boom");
          }
          received.push(notification.update.content.text);
        }
      },
    },
  );
  await agent.sendFrame(
    {
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update: { sessionUpdate: "agent_message_chunk" } },
    },
    {
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update: { sessionUpdate: "tool_call" } },
    },
    { jsonrpc: "2.0", method: "session/update", params: text("boom") },
    { jsonrpc: "2.0", method: "session/update", params: text("valid") },
  );
  await expect(acp.connection.prompt(prompt)).resolves.toEqual({ stopReason: "end_turn" });
  expect(acp.isClosedOrFaulted).toBe(false);
  expect(received).toEqual(["valid", "after"]);
});
