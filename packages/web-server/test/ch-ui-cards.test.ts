import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import {
  UI_CARDS_CAPABILITY,
  UI_CARDS_LIST_METHOD,
  UI_CARDS_SUBMIT_METHOD,
  UI_CARD_NODE_SOURCE_KIND,
  type UiCardRecord,
} from "@codexhost/shared-contracts";
import type { HostClientUpdate } from "@codexhost/desktop-control";
import { serveChClientGateway } from "../src/ch-client-gateway.ts";
import { ChRealtime } from "../src/ch-realtime.ts";
import { ChThreadHistory } from "../src/ch-thread-history.ts";
import { ChThreadView } from "../src/ch-thread-view.ts";
import {
  injectUiCardEvents,
  syncLogWithUiCards,
  uiCardMessageId,
  type UiCardAnchorIndex,
} from "../src/ch-ui-cards.ts";
import { remoteGroupRoomId } from "../src/groups.ts";
import { buildPeerEventStreamQuery } from "../src/peer-host-views.ts";
import { remoteSessionId } from "../src/remote-sessions.ts";
import { SessionLog, type WireEvent } from "../src/session-log.ts";
import { RpcError } from "../src/transport.ts";
import { FakeChChannel } from "./support/ch-channel.ts";

function makeCard(overrides: Partial<UiCardRecord> & { cardId: string }): UiCardRecord {
  const { cardId, ...rest } = overrides;
  return {
    cardId,
    scope: { kind: "thread", threadId: "thread-1", turnId: "turn-1" },
    kind: "decide",
    interactionMode: "blocking",
    status: "pending",
    payload: {
      kind: "decide",
      title: `Card ${cardId}`,
      options: [
        {
          id: "opt-a",
          label: "Option A",
          summary: "First",
          preview: { kind: "html", html: "<div>A</div>" },
        },
        {
          id: "opt-b",
          label: "Option B",
          summary: "Second",
          preview: { kind: "html", html: "<div>B</div>" },
        },
      ],
    },
    createdAt: "2026-12-25T09:00:00.000Z",
    updatedAt: "2026-12-25T09:00:00.000Z",
    ...rest,
  };
}

function makeTurnStream(): { events: WireEvent[]; index: UiCardAnchorIndex } {
  const events: WireEvent[] = [
    { type: "turn/start", seq: 0, time: 1000, data: { turn: 1 } },
    { type: "step/start", seq: 1, time: 1000, data: { turn: 1, step: 1 } },
    {
      type: "user/message",
      seq: 2,
      time: 1000,
      data: {
        role: "user",
        content: [{ type: "text", text: "Compare" }],
        source: { kind: "user" },
        id: "u-1",
      },
      surfaceOp: "append",
    },
    {
      type: "assistant/message",
      seq: 3,
      time: 1001,
      data: {
        turn: 1,
        step: 1,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Running..." }],
          source: { kind: "model" },
          id: "m-1",
        },
        stream: [],
      },
      surfaceOp: "append",
    },
    {
      type: "tool/call",
      seq: 4,
      time: 1002,
      data: { turn: 1, step: 1, callId: "item-tool-1", name: "bash", arguments: "{}" },
    },
    {
      type: "tool/result",
      seq: 5,
      time: 1003,
      data: {
        turn: 1,
        step: 1,
        message: {
          role: "tool",
          content: [{ type: "text", text: "ok" }],
          source: { kind: "tool", callId: "item-tool-1" },
          id: "tr-1",
        },
      },
    },
    { type: "step/end", seq: 6, time: 1004, data: { turn: 1, step: 1 } },
    { type: "step/start", seq: 7, time: 1005, data: { turn: 1, step: 2 } },
    {
      type: "assistant/message",
      seq: 8,
      time: 1006,
      data: {
        turn: 1,
        step: 2,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Done." }],
          source: { kind: "model" },
          id: "m-2",
        },
        stream: [],
      },
      surfaceOp: "append",
    },
    { type: "step/end", seq: 9, time: 1007, data: { turn: 1, step: 2 } },
    { type: "turn/end", seq: 10, time: 1008, data: { turn: 1, reason: { kind: "completed" } } },
  ];
  const index: UiCardAnchorIndex = {
    turnById: new Map([
      [
        "turn-1",
        {
          renderTurn: 1,
          startSeq: 0,
          endSeq: 10,
          itemEndSeqs: new Map([
            ["item-user-1", 2],
            ["item-agent-1", 3],
            ["item-tool-1", 4],
            ["item-agent-2", 8],
          ]),
        },
      ],
    ]),
  };
  return { events, index };
}

describe("ch-ui-cards projection injection", () => {
  it("inserts precisely after anchorAfterItemId (tool/result and narration items) with aligned WireEvent metadata", () => {
    const { events, index } = makeTurnStream();
    const toolAnchored = makeCard({
      cardId: "card-tool",
      scope: {
        kind: "thread",
        threadId: "thread-1",
        turnId: "turn-1",
        anchorAfterItemId: "item-tool-1",
      },
      createdAt: "2026-12-25T09:00:01.000Z",
    });
    const narrationAnchored = makeCard({
      cardId: "card-narration",
      scope: {
        kind: "thread",
        threadId: "thread-1",
        turnId: "turn-1",
        anchorAfterItemId: "item-agent-2",
      },
      createdAt: "2026-12-25T09:00:02.000Z",
    });

    const projected = injectUiCardEvents(events, [narrationAnchored, toolAnchored], index);
    assert.equal(projected.length, events.length + 2);
    // Dense sequential numbering preserved.
    assert.deepEqual(
      projected.map((event) => event.seq),
      Array.from({ length: projected.length }, (_, i) => i),
    );

    const toolResultIdx = projected.findIndex((event) => event.type === "tool/result");
    const toolCardEvent = projected[toolResultIdx + 1]!;
    assert.equal(toolCardEvent.type, "user/message");
    assert.equal(toolCardEvent.surfaceOp, "append");
    const toolData = toolCardEvent.data as {
      id: string;
      role: string;
      source: { kind: string; cardId: string };
      content: Array<{ type: string; text: string }>;
    };
    assert.equal(toolData.role, "user");
    assert.equal(toolData.id, uiCardMessageId("card-tool"));
    assert.equal(toolData.source.kind, UI_CARD_NODE_SOURCE_KIND);
    assert.equal(toolData.source.cardId, "card-tool");
    assert.deepEqual(JSON.parse(toolData.content[0]!.text), {
      cardId: "card-tool",
      kind: "decide",
      status: "pending",
      title: "Card card-tool",
      summary: "Card card-tool",
    });

    const finalAssistantIdx = projected.findLastIndex(
      (event) => event.type === "assistant/message",
    );
    const narrationCardEvent = projected[finalAssistantIdx + 1]!;
    assert.equal((narrationCardEvent.data as { id: string }).id, "ui-card:card-narration");
    assert.equal(
      (narrationCardEvent.data as { source: { kind: string; cardId: string } }).source.kind,
      "codexhost-ui-card",
    );
    assert.equal(
      (narrationCardEvent.data as { source: { kind: string; cardId: string } }).source.cardId,
      "card-narration",
    );
  });

  it("anchors before the closing assistant/message and turn/end when anchorAfterItemId is missing or unmatched", () => {
    const { events, index } = makeTurnStream();
    const missingAnchor = makeCard({
      cardId: "card-no-anchor",
      scope: { kind: "thread", threadId: "thread-1", turnId: "turn-1" },
      createdAt: "2026-12-25T09:00:01.000Z",
    });
    const unmatchedAnchor = makeCard({
      cardId: "card-missing-item",
      scope: {
        kind: "thread",
        threadId: "thread-1",
        turnId: "turn-1",
        anchorAfterItemId: "nonexistent-item",
      },
      createdAt: "2026-12-25T09:00:02.000Z",
    });

    const projected = injectUiCardEvents(events, [unmatchedAnchor, missingAnchor], index);
    const firstCardIdx = projected.findIndex(
      (event) => (event.data as { id?: string }).id === "ui-card:card-no-anchor",
    );
    const secondCardIdx = projected.findIndex(
      (event) => (event.data as { id?: string }).id === "ui-card:card-missing-item",
    );
    const finalAssistantIdx = projected.findLastIndex(
      (event) => event.type === "assistant/message",
    );
    const turnEndIdx = projected.findIndex((event) => event.type === "turn/end");

    assert.equal(turnEndIdx, projected.length - 1);
    assert.ok(firstCardIdx > 0 && secondCardIdx === firstCardIdx + 1);
    assert.ok(
      secondCardIdx < finalAssistantIdx && finalAssistantIdx < turnEndIdx,
      "cards must render before the closing assistant message and turn/end footer",
    );
  });

  it("anchors CLI cards without turnId inside the matching turn via tool/result cardId or createdAt before the closing assistant message", () => {
    const baseTime = Date.parse("2026-12-25T13:52:00.000Z");
    const realTimeEvents: WireEvent[] = [
      { type: "turn/start", seq: 0, time: baseTime, data: { turn: 1 } },
      { type: "step/start", seq: 1, time: baseTime, data: { turn: 1, step: 1 } },
      {
        type: "user/message",
        seq: 2,
        time: baseTime,
        data: { id: "u-1", role: "user", content: [{ type: "text", text: "Compare options" }] },
        surfaceOp: "append",
      },
      {
        type: "tool/call",
        seq: 3,
        time: baseTime + 500,
        data: { turn: 1, step: 1, callId: "call-ui", name: "bash", arguments: "{}" },
      },
      {
        type: "tool/result",
        seq: 4,
        time: baseTime + 1_000,
        data: {
          turn: 1,
          step: 1,
          message: {
            role: "tool",
            content: [{ type: "text", text: '{"cardId":"card-by-tool","status":"pending"}' }],
            source: { kind: "tool", callId: "call-ui" },
            id: "tr-ui",
          },
        },
      },
      { type: "step/end", seq: 5, time: baseTime + 1_200, data: { turn: 1, step: 1 } },
      { type: "step/start", seq: 6, time: baseTime + 1_500, data: { turn: 1, step: 2 } },
      {
        type: "assistant/message",
        seq: 7,
        time: baseTime + 2_000,
        data: {
          turn: 1,
          step: 2,
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Pick the layout you prefer above." }],
            source: { kind: "model" },
            id: "m-final",
          },
          stream: [],
        },
        surfaceOp: "append",
      },
      { type: "step/end", seq: 8, time: baseTime + 2_100, data: { turn: 1, step: 2 } },
      {
        type: "turn/end",
        seq: 9,
        time: baseTime + 2_200,
        data: { turn: 1, reason: { kind: "completed" } },
      },
    ];

    const byToolCard = makeCard({
      cardId: "card-by-tool",
      scope: { kind: "thread", threadId: "thread-1" },
      createdAt: "2026-12-25T13:52:01.000Z",
    });
    const byTimeCard = makeCard({
      cardId: "card-by-time",
      scope: { kind: "thread", threadId: "thread-1" },
      createdAt: "2026-12-25T13:52:01.500Z",
    });

    const projected = injectUiCardEvents(realTimeEvents, [byToolCard, byTimeCard]);
    const toolResultIdx = projected.findIndex((event) => event.type === "tool/result");
    const byToolIdx = projected.findIndex(
      (event) => (event.data as { id?: string }).id === "ui-card:card-by-tool",
    );
    const byTimeIdx = projected.findIndex(
      (event) => (event.data as { id?: string }).id === "ui-card:card-by-time",
    );
    const finalAssistantIdx = projected.findLastIndex(
      (event) => event.type === "assistant/message",
    );
    const turnEndIdx = projected.findIndex((event) => event.type === "turn/end");

    assert.ok(toolResultIdx < byToolIdx && byToolIdx < finalAssistantIdx);
    assert.ok(toolResultIdx < byTimeIdx && byTimeIdx < finalAssistantIdx);
    assert.ok(finalAssistantIdx < turnEndIdx);
    assert.equal(turnEndIdx, projected.length - 1);
  });

  it("appends cards without turnId (or with unmatched turnId) at the tail in createdAt order", () => {
    const { events, index } = makeTurnStream();
    const later = makeCard({
      cardId: "card-later",
      scope: { kind: "thread", threadId: "thread-1" },
      createdAt: "2026-12-25T09:05:00.000Z",
    });
    const earlier = makeCard({
      cardId: "card-earlier",
      scope: { kind: "thread", threadId: "thread-1", turnId: "turn-unknown" },
      createdAt: "2026-12-25T09:01:00.000Z",
    });

    const projected = injectUiCardEvents(events, [later, earlier], index);
    const turnEndIdx = projected.findIndex((event) => event.type === "turn/end");
    assert.equal(turnEndIdx, projected.length - 3);
    assert.equal(
      (projected[projected.length - 2]!.data as { id: string }).id,
      "ui-card:card-earlier",
    );
    assert.equal(
      (projected[projected.length - 1]!.data as { id: string }).id,
      "ui-card:card-later",
    );
  });

  it("is idempotent on repeated projection with identical stable IDs and refreshes metadata without duplicating", () => {
    const { events, index } = makeTurnStream();
    const card = makeCard({
      cardId: "card-stable",
      scope: {
        kind: "thread",
        threadId: "thread-1",
        turnId: "turn-1",
        anchorAfterItemId: "item-tool-1",
      },
    });

    const first = injectUiCardEvents(events, [card], index);
    const second = injectUiCardEvents(first, [card], index);
    assert.deepEqual(second, first);

    const submitted: UiCardRecord = {
      ...card,
      status: "submitted",
      submission: { kind: "decide", selectedOptionId: "opt-b", note: "Crisp contrast" },
      submittedAt: "2026-12-25T09:02:00.000Z",
      updatedAt: "2026-12-25T09:02:00.000Z",
    };
    const third = injectUiCardEvents(second, [submitted], index);
    assert.equal(third.length, first.length);
    const matchingNodes = third.filter(
      (event) =>
        event.type === "user/message" &&
        (event.data as { id?: string }).id === "ui-card:card-stable",
    );
    assert.equal(matchingNodes.length, 1);
    const parsedMeta = JSON.parse(
      (matchingNodes[0]!.data as { content: Array<{ text: string }> }).content[0]!.text,
    ) as { status: string; summary: string };
    assert.equal(parsedMeta.status, "submitted");
    assert.match(parsedMeta.summary, /Option B/u);
  });

  it("projects kind=spec cards seamlessly and refreshes submitted spec summaries in place", () => {
    const { events, index } = makeTurnStream();
    const specCard = makeCard({
      cardId: "card-spec-1",
      kind: "spec",
      interactionMode: "blocking",
      payload: {
        kind: "spec",
        title: "Cache Estimator",
        interactionMode: "blocking",
        initialState: { qps: 120 },
        nodes: [{ type: "slider", stateKey: "qps", label: "QPS", min: 20, max: 500 }],
      },
    });

    const first = injectUiCardEvents(events, [specCard], index);
    const submittedSpec: UiCardRecord = {
      ...specCard,
      status: "submitted",
      submission: { kind: "spec", state: { qps: 300 }, summary: "300 req/s" },
      submittedAt: "2026-12-25T09:05:00.000Z",
      updatedAt: "2026-12-25T09:05:00.000Z",
    };
    const second = injectUiCardEvents(first, [submittedSpec], index);
    const matching = second.filter(
      (event) =>
        event.type === "user/message" &&
        (event.data as { id?: string }).id === "ui-card:card-spec-1",
    );
    assert.equal(matching.length, 1);
    assert.deepEqual(
      JSON.parse((matching[0]!.data as { content: Array<{ text: string }> }).content[0]!.text),
      {
        cardId: "card-spec-1",
        kind: "spec",
        status: "submitted",
        title: "Cache Estimator",
        summary: "300 req/s",
      },
    );
  });
});

describe("ChThreadHistory & ChRealtime UI card synchronization", () => {
  it("loads cards during refresh, degrades gracefully on legacy Hosts, and live-appends on ui-cards-changed", async () => {
    const host = new FakeChChannel();
    const row = host.add("thread-ui", "/project");
    const cards: UiCardRecord[] = [
      makeCard({
        cardId: "card-initial",
        scope: { kind: "thread", threadId: "thread-ui", turnId: "history-thread-ui" },
        createdAt: "2026-12-25T09:00:00.000Z",
      }),
    ];
    let legacy = false;
    const baseRequest = host.request.bind(host);
    host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
      if (method === UI_CARDS_LIST_METHOD) {
        if (legacy) {
          throw new RpcError("host/rejected", "Method not found", { hostCode: -32601 });
        }
        return { cards: structuredClone(cards) } as T;
      }
      return baseRequest<T>(method, params);
    };

    const history = new ChThreadHistory(host, row, "fake", () => {});
    await history.refresh();

    const initialCardEvents = history.log.events.filter(
      (event) =>
        event.type === "user/message" &&
        (event.data as { source?: { kind?: string } }).source?.kind === UI_CARD_NODE_SOURCE_KIND,
    );
    assert.equal(initialCardEvents.length, 1);
    assert.equal((initialCardEvents[0]!.data as { id: string }).id, "ui-card:card-initial");

    // Live follower receives tail card append when ui-cards-changed triggers refresh via ChRealtime.
    const livePushes: unknown[] = [];
    let closed = false;
    history.log.follow(
      {
        get closed() {
          return closed;
        },
        push(value) {
          livePushes.push(value);
        },
        end() {
          closed = true;
        },
        fail() {
          closed = true;
        },
        onClose() {},
      },
      {},
    );

    const refreshed = Promise.withResolvers<void>();
    const realtime = new ChRealtime(host.realtime, {
      thread: async (_id, trigger) => {
        await history.refresh(false, trigger);
        refreshed.resolve();
      },
      usage: () => {},
      catalog: async () => {},
      connection: () => {},
      reset: () => {},
      error: () => {},
    });
    const unfollow = realtime.follow("thread-ui");
    const keepalive = setTimeout(() => {
      refreshed.reject(new Error("Timed out waiting for ui-cards-changed refresh"));
    }, 5_000);
    try {
      cards.push(
        makeCard({
          cardId: "card-live",
          scope: { kind: "thread", threadId: "thread-ui" },
          createdAt: "2026-12-25T09:03:00.000Z",
        }),
      );
      const changeEvent: HostClientUpdate = {
        type: "ui-cards-changed",
        cursor: { epoch: host.epoch, sequence: ++host.sequence },
        cardId: "card-live",
        threadId: "thread-ui",
      };
      for (const listener of host.listeners) listener(changeEvent);
      await refreshed.promise;
    } finally {
      clearTimeout(keepalive);
      unfollow();
      realtime.close();
    }

    assert.equal(closed, false);
    const liveCardPush = livePushes.find(
      (frame) =>
        (frame as { type?: string; event?: WireEvent }).type === "event" &&
        ((frame as { event: WireEvent }).event.data as { id?: string }).id === "ui-card:card-live",
    );
    assert.ok(liveCardPush, "expected live follower to receive appended ui-card:card-live event");

    // Legacy Host returning -32601 degrades cleanly without breaking normal history loading.
    legacy = true;
    const legacyHistory = new ChThreadHistory(host, row, "fake", () => {});
    await legacyHistory.refresh();
    assert.equal(legacyHistory.isLoaded, true);
    assert.equal(
      legacyHistory.log.events.some(
        (event) =>
          event.type === "user/message" &&
          (event.data as { source?: { kind?: string } }).source?.kind === UI_CARD_NODE_SOURCE_KIND,
      ),
      false,
    );
  });
});

describe("ClientChannel gateway & Peer Hub UI Cards passthrough", () => {
  it("advertises uiCardsV1 on peer event streams, gates ui-cards-changed, and routes RPCs by hostId", async (t) => {
    assert.equal(buildPeerEventStreamQuery().get(UI_CARDS_CAPABILITY), "1");

    const localCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const peerCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const epoch = "11111111-1111-4111-8111-111111111111";

    const localHost = {
      realtime: {
        subscribe(listener: (event: HostClientUpdate) => void) {
          listener({ type: "connection", online: true });
          listener({ type: "hello", version: 1, cursor: { epoch, sequence: 1 }, reset: false });
          listener({
            type: "ui-cards-changed",
            cursor: { epoch, sequence: 2 },
            cardId: "card-1",
            threadId: "thread-local",
          });
          listener({ type: "connection", online: false });
          return () => {};
        },
        async request<T>(method: string, params: Record<string, unknown>): Promise<T> {
          localCalls.push({ method, params });
          return { cards: [], source: "local" } as T;
        },
        snapshot: async () => {
          throw new Error("unused");
        },
        respond: async () => ({ resolved: true }),
      },
    };

    const peerHost = {
      realtime: {
        subscribe() {
          return () => {};
        },
        async request<T>(method: string, params: Record<string, unknown>): Promise<T> {
          peerCalls.push({ method, params });
          return { cards: [], source: "peer-1" } as T;
        },
        snapshot: async () => {
          throw new Error("unused");
        },
        respond: async () => ({ resolved: true }),
      },
    };

    const server = createServer((req, res) => {
      void serveChClientGateway(localHost, req, res, {
        authenticated: true,
        localOwner: true,
        resolvePeerHost: (hostId) => (hostId === "remote-peer:peer-1" ? peerHost : undefined),
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    // Legacy client without uiCardsV1 gets cursor-advancing hello instead of ui-cards-changed.
    const legacyEvents = (await (await fetch(`${base}/api/ch/v1/events`)).text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type: string; cursor: { sequence: number } });
    assert.deepEqual(
      legacyEvents.map((e) => [e.type, e.cursor.sequence]),
      [
        ["hello", 1],
        ["hello", 2],
      ],
    );

    // Capable client with uiCardsV1=1 receives ui-cards-changed verbatim.
    const capableEvents = (
      await (await fetch(`${base}/api/ch/v1/events?${UI_CARDS_CAPABILITY}=1`)).text()
    )
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type: string; cardId?: string; threadId?: string });
    assert.equal(capableEvents[1]?.type, "ui-cards-changed");
    assert.equal(capableEvents[1]?.cardId, "card-1");
    assert.equal(capableEvents[1]?.threadId, "thread-local");

    // Local RPC without hostId hits localHost.
    const localRes = await fetch(`${base}/api/ch/v1/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method: UI_CARDS_LIST_METHOD, params: { threadId: "thread-local" } }),
    });
    assert.equal(localRes.status, 200);
    assert.deepEqual(await localRes.json(), { result: { cards: [], source: "local" } });
    assert.deepEqual(localCalls, [
      { method: UI_CARDS_LIST_METHOD, params: { threadId: "thread-local" } },
    ]);

    // Peer RPC with explicit hostId routes to peerHost and strips hostId from params.
    const peerRes = await fetch(`${base}/api/ch/v1/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        method: UI_CARDS_SUBMIT_METHOD,
        hostId: "remote-peer:peer-1",
        params: { cardId: "card-1", submission: { kind: "decide", selectedOptionId: "opt-a" } },
      }),
    });
    assert.equal(peerRes.status, 200);
    assert.deepEqual(await peerRes.json(), { result: { cards: [], source: "peer-1" } });

    // Peer RPC with remote-encoded threadId/roomId automatically unwraps and routes to peerHost.
    const wrappedThread = remoteSessionId("remote-peer:peer-1", "native-thread-9");
    const wrappedRes = await fetch(`${base}/api/ch/v1/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method: UI_CARDS_LIST_METHOD, params: { threadId: wrappedThread } }),
    });
    assert.equal(wrappedRes.status, 200);

    const wrappedRoom = remoteGroupRoomId("remote-peer:peer-1", "room-42");
    const wrappedRoomRes = await fetch(`${base}/api/ch/v1/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method: UI_CARDS_LIST_METHOD, params: { roomId: wrappedRoom } }),
    });
    assert.equal(wrappedRoomRes.status, 200);

    assert.deepEqual(peerCalls, [
      {
        method: UI_CARDS_SUBMIT_METHOD,
        params: { cardId: "card-1", submission: { kind: "decide", selectedOptionId: "opt-a" } },
      },
      { method: UI_CARDS_LIST_METHOD, params: { threadId: "native-thread-9" } },
      { method: UI_CARDS_LIST_METHOD, params: { roomId: "room-42" } },
    ]);

    // Offline/unknown peer returns 503.
    const missingPeerRes = await fetch(`${base}/api/ch/v1/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        method: UI_CARDS_LIST_METHOD,
        hostId: "remote-peer:offline-peer",
        params: { threadId: "t-1" },
      }),
    });
    assert.equal(missingPeerRes.status, 503);
  });

  it("updates codexhostOutput reference epochs when structural card insertion rotates log.epoch", () => {
    const log = new SessionLog(
      { version: 4, id: "thread-1", createdAt: 0, isSeeded: false },
      {
        readLines: () => [],
        readJson: (_path, fallback) => fallback,
        writeLines: () => {},
        writeJson: () => {},
        appendLine: () => {},
      },
      () => {},
    );
    const initialEpoch = log.epoch;
    const events: WireEvent[] = [
      { type: "turn/start", seq: 0, time: 1000, data: { turn: 1 } },
      { type: "step/start", seq: 1, time: 1000, data: { turn: 1, step: 1 } },
      {
        type: "tool/result",
        seq: 2,
        time: 1001,
        data: {
          turn: 1,
          step: 1,
          message: {
            role: "tool",
            content: [{ type: "text", text: "preview" }],
            source: { kind: "tool", callId: "c-1" },
            id: "tr-1",
          },
          meta: {
            codexhostOutput: [
              {
                reference: {
                  sessionId: "thread-1",
                  epoch: initialEpoch,
                  turn: 1,
                  seq: 2,
                  callId: "c-1",
                  part: 0,
                  version: "v1",
                },
                length: 100,
                bytes: 100,
              },
            ],
          },
        },
      },
      {
        type: "assistant/message",
        seq: 3,
        time: 1002,
        data: {
          turn: 1,
          step: 1,
          message: {
            role: "assistant",
            content: [{ type: "text", text: "final" }],
            source: { kind: "model" },
            id: "m-1",
          },
          stream: [],
        },
        surfaceOp: "append",
      },
      { type: "step/end", seq: 4, time: 1003, data: { turn: 1, step: 1 } },
      { type: "turn/end", seq: 5, time: 1004, data: { turn: 1, status: "completed" } },
    ];
    log.events.push(...events);
    const card = makeCard({
      cardId: "card-mid",
      scope: { kind: "thread", threadId: "thread-1", turnId: "turn-1", anchorAfterItemId: "c-1" },
    });
    const res = syncLogWithUiCards(
      log,
      [card],
      {
        turnById: new Map([
          ["turn-1", { renderTurn: 1, startSeq: 0, endSeq: 5, itemEndSeqs: new Map([["c-1", 2]]) }],
        ]),
      },
      () => {},
    );
    assert.equal(res.reconnected, true);
    assert.notEqual(log.epoch, initialEpoch);
    const toolResult = log.events.find((e) => e.type === "tool/result");
    assert.ok(toolResult);
    const refs = (
      toolResult.data as { meta: { codexhostOutput: Array<{ reference: { epoch: string } }> } }
    ).meta.codexhostOutput;
    assert.equal(refs[0]!.reference.epoch, log.epoch);
  });

  it("remaps in-flight tool sourceEventSeqs and activeAttempt.startedAfterSeq when UI card sync renumbers a live turn", () => {
    const origin = 2 ** 40;
    const baseTimeSec = Math.floor(Date.parse("2026-12-26T05:30:00.000Z") / 1000);
    const thread = {
      id: "thread-live-cards",
      cwd: "/project",
      createdAt: baseTimeSec,
      updatedAt: baseTimeSec,
      status: { type: "idle" as const },
      turns: [],
    };
    const view = new ChThreadView(thread, "antigravity", () => {}, origin, origin);

    const turn1 = {
      id: "turn-1",
      status: "completed" as const,
      startedAt: baseTimeSec,
      completedAt: baseTimeSec + 10,
      items: [
        { id: "u-1", type: "userMessage", content: [{ type: "text", text: "hi" }] },
        { id: "a-1", type: "agentMessage", text: "done", phase: "final_answer" },
      ],
    };
    view.update({ ...thread, turns: [turn1] });

    // Three tail-anchored cards (e.g. unmatched turnId when all history is loaded) sit at Turn 1's tail.
    const tailCards = [0, 1, 2].map((i) =>
      makeCard({
        cardId: `card-tail-${i}`,
        scope: { kind: "thread", threadId: "thread-live-cards", turnId: `unmatched-${i}` },
        createdAt: `2026-12-26T04:${String(10 + i).padStart(2, "0")}:00.000Z`,
      }),
    );
    view.syncUiCards(tailCards, false);

    // Turn 2 starts live with an in-progress commandExecution; tool/call is appended after the 3 tail cards.
    const turn2Running = {
      id: "turn-2",
      status: "inProgress" as const,
      startedAt: baseTimeSec + 20,
      items: [
        { id: "u-2", type: "userMessage", content: [{ type: "text", text: "run" }] },
        {
          id: "cmd-1",
          type: "commandExecution",
          command: "echo hi",
          status: "inProgress",
        },
      ],
    };
    view.update({ ...thread, status: { type: "active" }, turns: [turn1, turn2Running] });
    // Structural card sync moves the 3 tail cards after Turn 2's tool/call, shifting tool/call down by 3.
    view.syncUiCards(tailCards, false);

    // Command completes and a live narration block starts streaming, followed by another structural sync.
    const turn2Streaming = {
      ...turn2Running,
      items: [
        ...turn2Running.items.slice(0, 1),
        {
          id: "cmd-1",
          type: "commandExecution",
          command: "echo hi",
          aggregatedOutput: "hi",
          exitCode: 0,
          status: "completed",
        },
        { id: "a-2", type: "agentMessage", text: "Working...", status: "inProgress" },
      ],
    };
    view.update({ ...thread, status: { type: "active" }, turns: [turn1, turn2Streaming] });
    view.syncUiCards(tailCards, false);

    const activeAttempt = view.log.activeAttempt;
    assert.ok(activeAttempt, "expected live narration attempt to stay active");
    const step2Start = view.log.events.find(
      (event) =>
        event.type === "step/start" && (event.data as { turn?: number; step?: number }).step === 2,
    );
    assert.ok(step2Start, "expected step 2 start event");
    assert.equal(activeAttempt.startedAfterSeq, step2Start.seq);

    // Finish Turn 2 and run one final UI card sync.
    const turn2Completed = {
      ...turn2Streaming,
      status: "completed" as const,
      completedAt: baseTimeSec + 30,
      items: [
        turn2Streaming.items[0]!,
        turn2Streaming.items[1]!,
        { id: "a-2", type: "agentMessage", text: "Working... done.", phase: "final_answer" },
      ],
    };
    view.update({ ...thread, status: { type: "idle" }, turns: [turn1, turn2Completed] });
    view.syncUiCards(tailCards, false);

    const toolCall = view.log.events.find(
      (event) =>
        event.type === "tool/call" && (event.data as { callId?: string }).callId === "cmd-1",
    );
    const toolResult = view.log.events.find(
      (event) =>
        event.type === "tool/result" &&
        (event.data as { message?: { source?: { callId?: string } } }).message?.source?.callId ===
          "cmd-1",
    );
    assert.ok(toolCall && toolResult);
    assert.deepEqual(toolResult.sourceEventSeqs, [toolCall.seq]);
    assert.ok(
      toolCall.seq < toolResult.seq,
      `expected tool/call (${toolCall.seq}) < tool/result (${toolResult.seq})`,
    );

    for (const event of view.log.events) {
      for (const source of event.sourceEventSeqs ?? []) {
        assert.ok(
          source < event.seq,
          `sourceEventSeqs must reference earlier events: ${source} >= current seq ${event.seq}`,
        );
      }
    }
  });

  it("defers turnId-less cards older than the loaded pagination window until older turns are prepended", () => {
    const origin = 2 ** 40;
    const t1Start = Math.floor(Date.parse("2026-12-26T04:17:00.000Z") / 1000);
    const t2Start = Math.floor(Date.parse("2026-12-26T05:30:00.000Z") / 1000);
    const thread = {
      id: "thread-paged-cards",
      cwd: "/project",
      createdAt: t1Start,
      updatedAt: t2Start + 20,
      status: { type: "idle" as const },
      turns: [],
    };
    const turn1 = {
      id: "turn-old",
      status: "completed" as const,
      startedAt: t1Start,
      completedAt: t1Start + 120,
      items: [
        { id: "u-old", type: "userMessage", content: [{ type: "text", text: "first" }] },
        { id: "a-old", type: "agentMessage", text: "first reply", phase: "final_answer" },
      ],
    };
    const turn2 = {
      id: "turn-new",
      status: "completed" as const,
      startedAt: t2Start,
      completedAt: t2Start + 20,
      items: [
        { id: "u-new", type: "userMessage", content: [{ type: "text", text: "latest" }] },
        { id: "a-new", type: "agentMessage", text: "latest reply", phase: "final_answer" },
      ],
    };
    const olderCard = makeCard({
      cardId: "card-older-page",
      scope: { kind: "thread", threadId: "thread-paged-cards" },
      createdAt: "2026-12-26T04:18:18.000Z",
    });
    const newerCard = makeCard({
      cardId: "card-current-page",
      scope: { kind: "thread", threadId: "thread-paged-cards" },
      createdAt: "2026-12-26T05:30:10.000Z",
    });

    const view = new ChThreadView(thread, "antigravity", () => {}, origin, origin);
    view.update({ ...thread, turns: [turn2] });
    // Older history is still unloaded (deferUnmatchedTurns = true).
    view.syncUiCards([olderCard, newerCard], true);

    const cardIdsInitial = view.log.events
      .filter(
        (e) => (e.data as { source?: { kind?: string } }).source?.kind === UI_CARD_NODE_SOURCE_KIND,
      )
      .map((e) => (e.data as { source: { cardId: string } }).source.cardId);
    assert.deepEqual(cardIdsInitial, ["card-current-page"]);

    // Once the older page is prepended and no more history remains, the older card lands inside Turn 1.
    view.prepend([turn1]);
    view.syncUiCards([olderCard, newerCard], false);

    const olderCardIdx = view.log.events.findIndex(
      (e) => (e.data as { id?: string }).id === "ui-card:card-older-page",
    );
    const turn1EndIdx = view.log.events.findIndex((e) => e.type === "turn/end");
    const newerCardIdx = view.log.events.findIndex(
      (e) => (e.data as { id?: string }).id === "ui-card:card-current-page",
    );
    assert.ok(olderCardIdx > 0 && olderCardIdx < turn1EndIdx);
    assert.ok(newerCardIdx > turn1EndIdx && newerCardIdx < view.log.events.length - 1);
  });
});
