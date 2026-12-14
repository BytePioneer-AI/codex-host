import assert from "node:assert/strict";
import { it } from "node:test";
import {
  WATCH_SETS_CHANGED_EVENT,
  WATCH_SETS_HOST_LIST_METHOD,
  WATCH_SETS_LIST_METHOD,
} from "@codexhost/shared-contracts";
import { RelatedThreadsService } from "../src/related-threads.ts";
import { RpcRegistry } from "../src/transport.ts";
import { registerWatchSets } from "../src/watch-sets.ts";
import { FakeChChannel } from "./support/ch-channel.ts";

class WatchHost extends FakeChChannel {
  receiver = "parent";
  override async request<T>(method: string, params: Record<string, unknown>): Promise<T> {
    if (method !== WATCH_SETS_HOST_LIST_METHOD) return super.request<T>(method, params);
    this.requests.push({ method, params });
    return {
      threadId: this.receiver,
      watchSets: [
        {
          watchSetId: "batch",
          revision: 1,
          startedAt: 10,
          updatedAt: 12,
          members: [
            {
              threadId: "member",
              label: "Worker",
              state: "running",
              lastObservedAt: null,
              interactionId: "private",
            },
          ],
          completedCount: 0,
          deliveryState: "watching",
          requestId: "private",
          deliveryError: "private",
        },
      ],
    } as T;
  }
}

function setup() {
  const host = new WatchHost();
  const rpc = new RpcRegistry();
  const aliases = new Map([
    ["alias", "parent"],
    ["remote-alias", "web-remote:parent"],
    ["hidden-alias", "hidden"],
    ["synthetic-alias", "client:bot"],
  ]);
  const parents = new RelatedThreadsService({ host, resolveAlias: (id) => aliases.get(id) ?? id });
  const events: unknown[] = [];
  const stop = registerWatchSets(rpc, host, parents, { emit: (...args) => events.push(args) });
  const list = (threadId: string, hostId = "local") =>
    rpc.dispatch(WATCH_SETS_LIST_METHOD, { args: { request: { threadId, hostId } } });
  return {
    host,
    events,
    list,
    close() {
      stop?.();
      parents.close();
    },
  };
}

it("authorizes only visible canonical local parents before a metadata-only watch set query", async (t) => {
  const { host, list, close } = setup();
  t.after(close);
  for (const id of ["parent", "client:bot", "peer:bot", "web-remote:parent"])
    host.add(id, "/project").archived = false;
  Object.assign(host.add("hidden", "/project"), { attachedToThreadId: "parent", archived: false });
  Object.assign(host.add("subagent", "/project"), {
    threadSource: "subAgentThreadSpawn",
    parentThreadId: "parent",
    archived: false,
  });
  host.add("archived", "/project").archived = true;
  host.add("ephemeral", "/project").ephemeral = true;
  host.add("mismatched", "/project").id = "parent";
  assert.equal((await list("parent", "remote-peer:other")).ok, false);
  for (const id of [
    "",
    " ",
    "batch",
    "member",
    "unknown",
    "client:bot",
    "peer:bot",
    "web-remote:parent",
    "hidden",
    "subagent",
    "ephemeral",
    "archived",
    "mismatched",
    "hidden-alias",
    "remote-alias",
    "synthetic-alias",
  ]) {
    assert.equal((await list(id)).ok, false, id);
  }
  assert.ok(
    host.requests.every(
      ({ method }) => method === "codexhost/thread/ownership/list" || method === "thread/read",
    ),
  );
  const result = await list("alias");
  assert.deepEqual(result, {
    ok: true,
    value: {
      hostId: "local",
      threadId: "parent",
      watchSets: [
        {
          watchSetId: "batch",
          revision: 1,
          startedAt: 10,
          updatedAt: 12,
          completedCount: 0,
          deliveryState: "watching",
          members: [
            { threadId: "member", label: "Worker", state: "running", lastObservedAt: null },
          ],
        },
      ],
    },
  });
  assert.deepEqual(host.requests.slice(-2), [
    { method: "thread/read", params: { threadId: "parent", includeTurns: false } },
    { method: WATCH_SETS_HOST_LIST_METHOD, params: { threadId: "parent" } },
  ]);
  host.receiver = "other";
  assert.equal((await list("parent")).ok, false);
  assert.equal(
    host.requests.some(({ method }) => method === "turn/start" || method === "thread/send"),
    false,
  );
});

it("broadcasts only receiver IDs, refreshes on hello and stops on disconnect or close", async () => {
  const { host, events, close } = setup();
  const publish = () => {
    const event = {
      type: "watch-sets-changed" as const,
      cursor: { epoch: host.epoch, sequence: ++host.sequence },
      threadId: "parent",
      label: "private",
      question: "private",
    };
    for (const listener of host.listeners) listener(event);
  };
  publish();
  host.connection(false);
  publish();
  host.connection(true);
  publish();
  close();
  publish();
  host.connection(true);
  assert.deepEqual(events, [
    [WATCH_SETS_CHANGED_EVENT, {}],
    [WATCH_SETS_CHANGED_EVENT, { threadId: "parent" }],
    [WATCH_SETS_CHANGED_EVENT, {}],
    [WATCH_SETS_CHANGED_EVENT, { threadId: "parent" }],
  ]);
  assert.deepEqual(host.requests, []);
});
