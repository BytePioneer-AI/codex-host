import assert from "node:assert/strict";
import { it } from "node:test";

import {
  RELATED_THREADS_FOLLOW_METHOD,
  RELATED_THREADS_READ_METHOD,
} from "@codexhost/shared-contracts";
import { projectReadOnlyTurn } from "../src/related-threads-history.ts";
import { relatedThreadRequestOf } from "../src/related-threads-request.ts";
import { RemoteSessions } from "../src/remote-sessions.ts";
import { EventHub, RpcRegistry, StreamRegistry, type StreamSink } from "../src/transport.ts";

it("projects dynamic and MCP tool identities and their output formats", async () => {
  const turn = await projectReadOnlyTurn({
    id: "turn",
    status: "completed",
    items: [
      {
        id: "dynamic",
        type: "dynamicToolCall",
        tool: "lookup",
        namespace: "docs",
        contentItems: [
          { type: "inputText", text: "Found two results" },
          { type: "inputText", text: "Done" },
        ],
      },
      {
        id: "mcp",
        type: "mcpToolCall",
        tool: "lookup",
        server: "search-server",
        result: { content: [{ type: "text", text: "MCP output" }] },
      },
    ],
  });

  assert.deepEqual(
    turn.items.map((item) => {
      assert.equal(item.type, "toolExecution");
      return [item.namespace, item.toolName, item.outputText];
    }),
    [
      ["docs", "lookup", "Found two results\nDone"],
      ["search-server", "lookup", "MCP output"],
    ],
  );
});

it("validates related request envelopes on both RPC and stream routes", async (t) => {
  const remote = new RemoteSessions(new EventHub("related-scope"), async () =>
    assert.fail("Unexpected remote request"),
  );
  t.after(() => remote.close());
  const rpc = new RpcRegistry();
  const streams = new StreamRegistry();
  let route: Parameters<StreamRegistry["routeSessions"]>[0] | undefined;
  streams.routeSessions = (handler) => {
    route = handler;
  };
  rpc.register(RELATED_THREADS_READ_METHOD, (args) => relatedThreadRequestOf(args).hostId);
  remote.install(rpc, streams);
  const invalid = await rpc.dispatch(RELATED_THREADS_READ_METHOD, { args: { request: null } });
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.equal(invalid.error.code, "related-thread/invalid-request");
  assert.deepEqual(
    await rpc.dispatch(RELATED_THREADS_READ_METHOD, { args: { request: { hostId: "local" } } }),
    {
      ok: true,
      value: "local",
    },
  );

  assert.deepEqual(
    await rpc.dispatch(RELATED_THREADS_READ_METHOD, { args: { _request: { hostId: "local" } } }),
    {
      ok: true,
      value: "local",
    },
  );
  const badOuter = await rpc.dispatch(RELATED_THREADS_READ_METHOD, { args: "invalid" });
  assert.equal(badOuter.ok, false);
  if (!badOuter.ok) assert.equal(badOuter.error.code, "related-thread/invalid-request");

  const streamRoute = route;
  assert.ok(streamRoute);
  const sink: StreamSink = {
    id: "related-stream",
    closed: false,
    push() {},
    end() {},
    fail() {},
    onClose() {},
  };
  const next = async () => assert.fail("Unexpected routed stream");
  await assert.rejects(
    () =>
      Promise.resolve(streamRoute(RELATED_THREADS_FOLLOW_METHOD, { request: null }, sink, next)),
    {
      code: "related-thread/invalid-request",
    },
  );
  assert.equal(
    await streamRoute(RELATED_THREADS_FOLLOW_METHOD, { request: { hostId: "local" } }, sink, next),
    false,
  );
});
