import type { JsonObject } from "@codexhost/protocol-core";
import type { ClientChannelEvent } from "@codexhost/shared-contracts";
import { expect, it, vi } from "vitest";

import { ClientChannelEvents } from "../src/client-channel-events.js";
import { NativeClientChannel, type NativeClientReply } from "../src/native-client-channel.js";

function sourceReply(method: string): NativeClientReply | undefined {
  if (method === "thread/read") {
    return {
      result: {
        thread: {
          id: "native-thread",
          modelProvider: "openai",
          status: { type: "idle" },
          turns: [],
        },
      },
    };
  }
  if (method === "thread/queue/list") return { result: { data: [] } };
  return undefined;
}

it("projects native prediction updates as composer-suggestion events after a subscribed Turn completes", async () => {
  const events = new ClientChannelEvents();
  const received: ClientChannelEvent[] = [];
  const legacyReceived: ClientChannelEvent[] = [];
  events.subscribe((event) => legacyReceived.push(event));
  events.subscribe((event) => received.push(event), undefined, { composerSuggestion: true });
  const requests: Array<{ method: string; params: JsonObject }> = [];
  const channel = new NativeClientChannel({
    events,
    async request(method, params) {
      requests.push({ method, params });
      const source = sourceReply(method);
      if (source) return source;
      if (method === "thread/prediction/request") return { result: {} };
      return { error: { code: -32601, message: "Unknown method" } };
    },
    respond: async () => {},
  });

  await channel.composerSuggestion({
    threadId: "native-thread",
    action: "subscribe",
    consumerId: "consumer-a",
  });
  expect(requests).toEqual([]);
  channel.observeMessage({
    method: "turn/completed",
    params: { threadId: "native-thread", turn: { id: "turn-1", status: "completed" } },
  });
  await vi.waitFor(() =>
    expect(requests.map((entry) => entry.method)).toContain("thread/prediction/request"),
  );
  channel.observeMessage({
    method: "thread/prediction/updated",
    params: {
      threadId: "native-thread",
      sourceTurnId: "turn-1",
      result: { type: "completed", text: "Next step" },
    },
  });
  const suggestionEvents = received.filter((event) => event.type === "composer-suggestion");
  expect(suggestionEvents).toEqual([
    {
      type: "composer-suggestion",
      cursor: events.cursor,
      threadId: "native-thread",
      sourceTurnId: "turn-1",
      text: "Next step",
    },
  ]);
  expect(legacyReceived.filter((event) => event.type === "composer-suggestion")).toEqual([]);
});

it("uses the native request id to cancel an in-flight sample on unsubscribe", async () => {
  const events = new ClientChannelEvents();
  const requests: Array<{ method: string; params: JsonObject }> = [];
  let sample: ((value: NativeClientReply) => void) | undefined;
  const channel = new NativeClientChannel({
    events,
    async request(method, params) {
      requests.push({ method, params });
      const source = sourceReply(method);
      if (source) return source;
      if (method === "thread/prediction/request") {
        return { error: { code: -32601, message: "Unknown method" } };
      }
      if (method === "thread/sample/cancel") return { result: {} };
      return { error: { code: -32601, message: "Unknown method" } };
    },
    async requestWithId(method, params, onRequestId) {
      requests.push({ method, params });
      onRequestId("codexhost:official:sample-id");
      return new Promise<NativeClientReply>((resolve) => {
        sample = resolve;
      });
    },
    respond: async () => {},
  });

  await channel.composerSuggestion({
    threadId: "native-thread",
    action: "subscribe",
    consumerId: "consumer-a",
  });
  channel.observeMessage({
    method: "turn/completed",
    params: { threadId: "native-thread", turn: { id: "turn-1", status: "completed" } },
  });
  await vi.waitFor(() => expect(sample).toBeDefined());
  await channel.composerSuggestion({
    threadId: "native-thread",
    action: "unsubscribe",
    consumerId: "consumer-a",
  });
  expect(requests).toContainEqual({
    method: "thread/sample/cancel",
    params: { requestId: "codexhost:official:sample-id" },
  });
  sample?.({ result: { sourceTurnId: "turn-1", text: '{"suggestion":"Late"}' } });
  await Promise.resolve();
});
