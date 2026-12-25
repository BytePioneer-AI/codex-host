import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  UI_CARDS_DISMISS_METHOD,
  UI_CARDS_GET_METHOD,
  UI_CARDS_LIST_METHOD,
  UI_CARDS_SUBMIT_METHOD,
  UI_CARDS_WITHDRAW_METHOD,
  type ClientChannelEvent,
} from "@codexhost/shared-contracts";
import { remoteGroupRoomId } from "../src/groups.ts";
import { remoteSessionId } from "../src/remote-sessions.ts";
import { RpcRegistry } from "../src/transport.ts";
import {
  UI_CARDS_CHANGED_WEB_EVENT,
  createWebUiCards,
  type UiCardsHostClient,
  type UiCardsPeerChangeEvent,
} from "../src/ui-cards-rpc.ts";

describe("WebUiCards DSH RPC and EventHub bridge", () => {
  it("routes local RPCs and forwards remote hostId / encoded threadId & roomId to peer host", async () => {
    const localCalls: Array<{ method: string; params: Record<string, unknown> | undefined }> = [];
    const peerCalls: Array<{ method: string; params: Record<string, unknown> | undefined }> = [];
    const localHost: UiCardsHostClient = {
      async request(method, params) {
        localCalls.push({ method, params });
        return { ok: "local", method, params };
      },
    };
    const peerHost: UiCardsHostClient = {
      async request(method, params) {
        peerCalls.push({ method, params });
        return { ok: "peer", method, params };
      },
    };
    const emitted: Array<{ event: string; payload: unknown }> = [];
    const rpc = new RpcRegistry();
    const uiCards = createWebUiCards(
      localHost,
      { emit: (event, payload) => emitted.push({ event, payload }) },
      { peerHost: (hostId) => (hostId === "remote-peer:peer-1" ? peerHost : undefined) },
    );
    uiCards.register(rpc);

    assert.equal(
      (
        await rpc.dispatch(UI_CARDS_LIST_METHOD, {
          args: { threadId: "local-thread-1", hostId: "local" },
        })
      ).ok,
      true,
    );
    assert.equal(
      (
        await rpc.dispatch(UI_CARDS_GET_METHOD, {
          args: { cardId: "card-1", hostId: "remote-peer:peer-1" },
        })
      ).ok,
      true,
    );
    assert.equal(
      (
        await rpc.dispatch(UI_CARDS_LIST_METHOD, {
          args: { threadId: remoteSessionId("remote-peer:peer-1", "peer-thread-9") },
        })
      ).ok,
      true,
    );
    assert.equal(
      (
        await rpc.dispatch(UI_CARDS_LIST_METHOD, {
          args: { roomId: remoteGroupRoomId("remote-peer:peer-1", "room-42") },
        })
      ).ok,
      true,
    );
    assert.equal(
      (
        await rpc.dispatch(UI_CARDS_SUBMIT_METHOD, {
          args: {
            cardId: "card-1",
            submission: { kind: "decide", selectedOptionId: "opt-a" },
          },
        })
      ).ok,
      true,
    );
    assert.equal(
      (
        await rpc.dispatch(UI_CARDS_SUBMIT_METHOD, {
          args: {
            cardId: "card-spec-1",
            submission: { kind: "spec", state: { qps: 200 }, summary: "200 req/s" },
          },
        })
      ).ok,
      true,
    );
    assert.equal(
      (await rpc.dispatch(UI_CARDS_DISMISS_METHOD, { args: { cardId: "card-2" } })).ok,
      true,
    );
    assert.equal(
      (await rpc.dispatch(UI_CARDS_WITHDRAW_METHOD, { args: { cardId: "card-3" } })).ok,
      true,
    );

    assert.deepEqual(localCalls, [
      { method: UI_CARDS_LIST_METHOD, params: { threadId: "local-thread-1" } },
      {
        method: UI_CARDS_SUBMIT_METHOD,
        params: { cardId: "card-1", submission: { kind: "decide", selectedOptionId: "opt-a" } },
      },
      {
        method: UI_CARDS_SUBMIT_METHOD,
        params: {
          cardId: "card-spec-1",
          submission: { kind: "spec", state: { qps: 200 }, summary: "200 req/s" },
        },
      },
      { method: UI_CARDS_DISMISS_METHOD, params: { cardId: "card-2" } },
      { method: UI_CARDS_WITHDRAW_METHOD, params: { cardId: "card-3" } },
    ]);
    assert.deepEqual(peerCalls, [
      { method: UI_CARDS_GET_METHOD, params: { cardId: "card-1" } },
      { method: UI_CARDS_LIST_METHOD, params: { threadId: "peer-thread-9" } },
      { method: UI_CARDS_LIST_METHOD, params: { roomId: "room-42" } },
    ]);
    uiCards.close();
  });

  it("broadcasts local and peer ui-cards-changed events to EventHub", () => {
    let localListener: ((event: ClientChannelEvent) => void) | undefined;
    let peerListener: ((event: UiCardsPeerChangeEvent) => void) | undefined;
    const emitted: Array<{ event: string; payload: unknown }> = [];
    const localHost: UiCardsHostClient = {
      async request() {
        return {};
      },
      realtime: {
        subscribe(listener) {
          localListener = (event) => listener(event);
          return () => {
            localListener = undefined;
          };
        },
      },
    };

    const uiCards = createWebUiCards(
      localHost,
      { emit: (event, payload) => emitted.push({ event, payload }) },
      {
        peerHost: () => undefined,
        onUiCardChange(listener) {
          peerListener = listener;
          return () => {
            peerListener = undefined;
          };
        },
      },
    );

    localListener?.({
      type: "ui-cards-changed",
      cursor: { epoch: "e1", sequence: 1 },
      cardId: "card-local",
      threadId: "thread-1",
    });
    peerListener?.({
      hostId: "remote-peer:peer-1",
      cardId: "card-remote",
      roomId: "room-9",
    });

    assert.deepEqual(emitted, [
      {
        event: UI_CARDS_CHANGED_WEB_EVENT,
        payload: { cardId: "card-local", threadId: "thread-1" },
      },
      {
        event: UI_CARDS_CHANGED_WEB_EVENT,
        payload: { hostId: "remote-peer:peer-1", cardId: "card-remote", roomId: "room-9" },
      },
    ]);

    uiCards.close();
    assert.equal(localListener, undefined);
    assert.equal(peerListener, undefined);
  });
});
