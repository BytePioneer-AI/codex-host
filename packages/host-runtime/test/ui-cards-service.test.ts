import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MappingStore } from "@codexhost/mapping-store";
import {
  GROUPS_DELETE_METHOD,
  UI_CARDS_CAPABILITY,
  UI_CARD_SPEC_LIMITS,
  UI_CARDS_DISMISS_METHOD,
  UI_CARDS_GET_METHOD,
  UI_CARDS_LIST_METHOD,
  UI_CARDS_READ_ASSET_METHOD,
  UI_CARDS_SUBMIT_METHOD,
  UI_CARDS_WITHDRAW_METHOD,
  groupMemberIdSchema,
  groupRoomIdSchema,
  hostThreadIdSchema,
  parseUiCardReceiptMessage,
  type ClientChannelEvent,
  type UiCardSpecNode,
} from "@codexhost/shared-contracts";

import { ClientChannelEvents } from "../src/client-channel-events.js";
import { startClientChannelServer } from "../src/client-channel-server.js";
import { DelegationControlError } from "../src/delegation-types.js";
import type { GroupCliApi } from "../src/group-cli.js";
import type { GroupRoomRpc } from "../src/group-room-requests.js";
import {
  handleGroupRoomRequestWithUiCards,
  wrapGroupCliApiForUiCards,
} from "../src/ui-cards-host-bridge.js";
import { handleUiCardsRequest } from "../src/ui-cards-requests.js";
import { UiCardsService } from "../src/ui-cards-service.js";

const TINY_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "codexhost-ui-cards-service-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("UiCardsService", () => {
  it("ingests local images into managed assets without exposing host paths and serves readAsset", async () => {
    const dir = await makeTempDir();
    const store = new MappingStore({ directory: path.join(dir, "store") });
    await store.initialize();
    const imgA = path.join(dir, "option-a.png");
    const imgB = path.join(dir, "option-b.png");
    await writeFile(imgA, TINY_PNG);
    await writeFile(imgB, TINY_PNG);

    const events: Array<{ cardId?: string; threadId?: string; roomId?: string }> = [];
    const service = new UiCardsService({
      store,
      changed: (event) => events.push(event),
    });

    const card = await service.createDecideCard({
      threadId: "thread-1",
      title: "Pick header style",
      options: [
        {
          id: "a",
          label: "Option A",
          role: "current",
          summary: "Current header",
          preview: { image: imgA, alt: "Header A" },
        },
        {
          id: "b",
          label: "Option B",
          recommended: true,
          summary: "Updated header",
          then: "Apply Option B CSS",
          preview: { image: imgB, alt: "Header B" },
        },
      ],
    });

    expect(card.status).toBe("pending");
    expect(card.kind).toBe("decide");
    expect(card.interactionMode).toBe("blocking");
    expect(JSON.stringify(card)).not.toContain(dir);
    expect(card.payload.kind).toBe("decide");
    if (card.payload.kind !== "decide") throw new Error("Expected decide payload");
    const previewA = card.payload.options[0]!.preview;
    expect(previewA.kind).toBe("image");
    if (previewA.kind !== "image") throw new Error("Expected image preview");
    expect(previewA.mediaType).toBe("image/png");
    expect(previewA.alt).toBe("Header A");

    const asset = await service.readAsset(previewA.assetId);
    expect(asset.mediaType).toBe("image/png");
    expect(asset.byteLength).toBe(TINY_PNG.byteLength);
    expect(Buffer.from(asset.base64, "base64").equals(TINY_PNG)).toBe(true);
    expect(events).toEqual([{ cardId: card.cardId, threadId: "thread-1" }]);

    // Non-image content disguised as .png must be rejected.
    const fakeImg = path.join(dir, "fake.png");
    await writeFile(fakeImg, "not actually a png", "utf8");
    await expect(
      service.createDecideCard({
        threadId: "thread-1",
        title: "Bad image",
        options: [
          { id: "a", label: "A", summary: "A", preview: { image: fakeImg } },
          { id: "b", label: "B", summary: "B", preview: { html: "<p>ok</p>" } },
        ],
      }),
    ).rejects.toThrow(/Unsupported or unrecognized image format/u);

    service.close();
  });

  it("supports html cards, preserves pending cards across Host restart, and delivers async Mailbox once", async () => {
    const dir = await makeTempDir();
    const storeDir = path.join(dir, "store");

    const store1 = new MappingStore({ directory: storeDir });
    await store1.initialize();
    const service1 = new UiCardsService({ store: store1 });
    const htmlCard = await service1.createHtmlCard({
      threadId: "thread-restart",
      title: "Configure parameters",
      interactionMode: "blocking",
      html: "<div>hello</div>",
    });
    service1.close();
    await store1.close();

    // Simulate Host restart with fresh MappingStore + UiCardsService on same directory.
    const store2 = new MappingStore({ directory: storeDir });
    await store2.initialize();
    const mailboxCalls: Array<{ threadId: string; message: string; dedupeKey: string }> = [];
    const service2 = new UiCardsService({
      store: store2,
      deliverThreadMailbox: async (input) => {
        mailboxCalls.push(input);
      },
    });

    const loaded = await service2.getCard(htmlCard.cardId);
    expect(loaded?.status).toBe("pending");

    const submitted = await service2.submitCard(htmlCard.cardId, {
      kind: "html",
      value: { threshold: 42 },
      summary: "Threshold set to 42",
      submittedState: { threshold: 42 },
    });
    expect(submitted.status).toBe("submitted");
    expect(submitted.receiptDeliveredAt).toBeDefined();
    expect(mailboxCalls).toHaveLength(1);
    expect(mailboxCalls[0]).toMatchObject({
      threadId: "thread-restart",
      dedupeKey: `ui-card:${htmlCard.cardId}`,
    });
    expect(mailboxCalls[0]!.message).toContain("Threshold set to 42");
    expect(mailboxCalls[0]!.message).toContain('"threshold":42');

    // Calling waitForCard after receipt already delivered must not re-deliver Mailbox.
    const waited = await service2.waitForCard(htmlCard.cardId, 5);
    expect(waited.status).toBe("submitted");
    expect(mailboxCalls).toHaveLength(1);
    service2.close();
    await store2.close();
  });

  it("delivers synchronously to active --wait without duplicate Mailbox, and seamlessly hands off to async Mailbox after timeout", async () => {
    const dir = await makeTempDir();
    const store = new MappingStore({ directory: path.join(dir, "store") });
    await store.initialize();

    const mailboxCalls: Array<{ threadId: string; message: string; dedupeKey: string }> = [];
    const service = new UiCardsService({
      store,
      deliverThreadMailbox: async (input) => {
        mailboxCalls.push(input);
      },
    });

    // Case 1: --wait hits before timeout -> synchronous return, ZERO mailbox deliveries.
    const syncCard = await service.createDecideCard({
      threadId: "thread-sync",
      title: "Sync wait card",
      options: [
        { id: "a", label: "A", summary: "A", preview: { html: "<b>A</b>" } },
        { id: "b", label: "B", summary: "B", preview: { html: "<b>B</b>" } },
      ],
    });
    const waitPromise = service.waitForCard(syncCard.cardId, 30);
    await new Promise((resolve) => setTimeout(resolve, 25));
    await service.submitCard(syncCard.cardId, {
      kind: "decide",
      selectedOptionId: "b",
      note: "Ship B",
    });
    const syncResult = await waitPromise;
    expect(syncResult.status).toBe("submitted");
    expect(syncResult.card.receiptDeliveredAt).toBeDefined();
    expect(mailboxCalls).toHaveLength(0);

    // Case 2: --wait times out -> returns pending_async (stays pending!), later submission triggers Mailbox ONCE.
    const asyncCard = await service.createDecideCard({
      threadId: "thread-async",
      title: "Async handoff card",
      options: [
        { id: "x", label: "X", summary: "X", preview: { html: "<b>X</b>" } },
        { id: "y", label: "Y", summary: "Y", preview: { html: "<b>Y</b>" } },
      ],
    });
    const timeoutResult = await service.waitForCard(asyncCard.cardId, 1);
    expect(timeoutResult.status).toBe("pending_async");
    expect(timeoutResult.card.status).toBe("pending");
    expect(mailboxCalls).toHaveLength(0);

    // Now user submits after timeout -> Mailbox receives exactly 1 delivery.
    await service.submitCard(asyncCard.cardId, { kind: "decide", selectedOptionId: "x" });
    expect(mailboxCalls).toHaveLength(1);
    expect(mailboxCalls[0]!.dedupeKey).toBe(`ui-card:${asyncCard.cardId}`);
    expect(mailboxCalls[0]!.message).toContain("selectedOptionId: x");

    service.close();
    await store.close();
  });

  it("keeps dismiss completely silent without async delivery when no waiter is active, while still resolving active --wait callers", async () => {
    const dir = await makeTempDir();
    const store = new MappingStore({ directory: path.join(dir, "store") });
    await store.initialize();

    const roomId = groupRoomIdSchema.parse(randomUUID());
    const memberId = groupMemberIdSchema.parse(randomUUID());
    const groupThreadId = hostThreadIdSchema.parse("thread-silent-group");

    const changedEvents: Array<{ cardId?: string; threadId?: string; roomId?: string }> = [];
    const mailboxCalls: Array<{ threadId: string; message: string; dedupeKey: string }> = [];
    const postedDecisions: Array<Record<string, unknown>> = [];

    const service = new UiCardsService({
      store,
      changed: (event) => changedEvents.push(event),
      deliverThreadMailbox: async (input) => {
        mailboxCalls.push(input);
      },
      resolveGroupContextForThread: async (tid) =>
        tid === groupThreadId
          ? {
              roomId,
              senderMemberId: memberId,
              senderThreadId: groupThreadId,
              senderName: "Reviewer",
              senderHandle: "reviewer",
            }
          : null,
      postGroupCardMessage: async () => ({ seq: 9 }),
      postGroupDecisionMessage: async (input) => {
        postedDecisions.push(input as unknown as Record<string, unknown>);
      },
    });

    // 1. 1:1 blocking card dismissed with NO waiter -> silent (zero mailbox calls, changed event emitted).
    const directCard = await service.createDecideCard({
      threadId: "thread-silent-1",
      title: "Silent 1:1 ignore",
      options: [
        { id: "a", label: "A", summary: "A", preview: { html: "<b>A</b>" } },
        { id: "b", label: "B", summary: "B", preview: { html: "<b>B</b>" } },
      ],
    });
    changedEvents.length = 0;
    const dismissedDirect = await service.dismissCard(directCard.cardId);
    expect(dismissedDirect.status).toBe("dismissed");
    expect(dismissedDirect.receiptDeliveredAt).toBeUndefined();
    expect(changedEvents).toEqual([{ cardId: directCard.cardId, threadId: "thread-silent-1" }]);
    expect(mailboxCalls).toHaveLength(0);

    // 2. Group blocking card dismissed with NO waiter -> silent (zero group decision posts).
    const groupCard = await service.createDecideCard({
      threadId: groupThreadId,
      title: "Silent group ignore",
      options: [
        { id: "a", label: "A", summary: "A", preview: { html: "<b>A</b>" } },
        { id: "b", label: "B", summary: "B", preview: { html: "<b>B</b>" } },
      ],
    });
    changedEvents.length = 0;
    const dismissedGroup = await service.dismissCard(groupCard.cardId);
    expect(dismissedGroup.status).toBe("dismissed");
    expect(changedEvents).toEqual([{ cardId: groupCard.cardId, roomId }]);
    expect(postedDecisions).toHaveLength(0);

    // 3. Blocking card dismissed WITH an active --wait waiter -> resolves waiter synchronously, zero async delivery.
    const waitedCard = await service.createHtmlCard({
      threadId: "thread-silent-wait",
      title: "Wait ignore",
      interactionMode: "blocking",
      html: "<div>wait</div>",
    });
    const waitPromise = service.waitForCard(waitedCard.cardId, 30);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await service.dismissCard(waitedCard.cardId, "Ignored by user");
    const waitResult = await waitPromise;
    expect(waitResult.status).toBe("dismissed");
    expect(waitResult.card.status).toBe("dismissed");
    expect(waitResult.card.receiptDeliveredAt).toBeDefined();
    expect(mailboxCalls).toHaveLength(0);

    // 4. Blocking card submitted with NO waiter -> still delivers async receipt as usual.
    const submittedCard = await service.createDecideCard({
      threadId: "thread-silent-submit",
      title: "Submit wakes agent",
      options: [
        { id: "a", label: "A", summary: "A", preview: { html: "<b>A</b>" } },
        { id: "b", label: "B", summary: "B", preview: { html: "<b>B</b>" } },
      ],
    });
    const submitted = await service.submitCard(submittedCard.cardId, {
      kind: "decide",
      selectedOptionId: "b",
    });
    expect(submitted.status).toBe("submitted");
    expect(submitted.receiptDeliveredAt).toBeDefined();
    expect(mailboxCalls).toHaveLength(1);
    expect(mailboxCalls[0]!.threadId).toBe("thread-silent-submit");

    service.close();
    await store.close();
  });

  it("attaches group cards with uiCardId, updates seq, and posts decision waking senderMemberId", async () => {
    const dir = await makeTempDir();
    const store = new MappingStore({ directory: path.join(dir, "store") });
    await store.initialize();

    const roomId = groupRoomIdSchema.parse(randomUUID());
    const memberId = groupMemberIdSchema.parse(randomUUID());
    const senderThreadId = hostThreadIdSchema.parse("thread-member-1");

    const postedCardMsgs: Array<Record<string, unknown>> = [];
    const postedDecisions: Array<Record<string, unknown>> = [];

    const service = new UiCardsService({
      store,
      resolveGroupContextForThread: async (tid) =>
        tid === senderThreadId
          ? {
              roomId,
              senderMemberId: memberId,
              senderThreadId,
              senderName: "Designer",
              senderHandle: "designer",
            }
          : null,
      postGroupCardMessage: async (input) => {
        postedCardMsgs.push(input as unknown as Record<string, unknown>);
        return { seq: 17 };
      },
      postGroupDecisionMessage: async (input) => {
        postedDecisions.push(input as unknown as Record<string, unknown>);
      },
    });

    const card = await service.createDecideCard({
      threadId: senderThreadId,
      title: "Group logo vote",
      options: [
        { id: "v1", label: "Logo V1", summary: "Minimal", preview: { html: "<div>V1</div>" } },
        { id: "v2", label: "Logo V2", summary: "Bold", preview: { html: "<div>V2</div>" } },
      ],
    });

    expect(card.scope).toEqual({
      kind: "group",
      roomId,
      seq: 17,
      senderMemberId: memberId,
      senderThreadId,
      senderName: "Designer",
      senderHandle: "designer",
    });
    expect(postedCardMsgs).toHaveLength(1);
    expect(postedCardMsgs[0]!.cardId).toBe(card.cardId);

    await service.submitCard(card.cardId, {
      kind: "decide",
      selectedOptionId: "v2",
      note: "Go bold",
    });
    expect(postedDecisions).toHaveLength(1);
    expect(postedDecisions[0]).toMatchObject({
      roomId,
      replyToSeq: 17,
      targetMemberId: memberId,
    });
    expect(String(postedDecisions[0]!.content)).toContain("Logo V2");
    expect(String(postedDecisions[0]!.content)).toContain("Go bold");

    service.close();
  });

  it("expires pending cards on Thread archive/delete and Room delete, and exposes ClientChannel RPC & gated events", async () => {
    const dir = await makeTempDir();
    const store = new MappingStore({ directory: path.join(dir, "store") });
    await store.initialize();

    const clientEvents = new ClientChannelEvents();
    const service = new UiCardsService({
      store,
      changed: (event) => clientEvents.uiCardsChanged(event),
    });

    const c1 = await service.createHtmlCard({
      threadId: "thread-expire",
      title: "Pending 1",
      interactionMode: "blocking",
      html: "<p>1</p>",
    });
    // The pending read completes one event-loop turn after storage commits the expiry.
    const pendingRead = Promise.withResolvers<typeof c1>();
    vi.spyOn(store, "getUiCard").mockReturnValueOnce(pendingRead.promise);
    const expire = store.expireUiCardsByThread.bind(store);
    vi.spyOn(store, "expireUiCardsByThread").mockImplementationOnce(async (...args) => {
      const cards = await expire(...args);
      setImmediate(() => pendingRead.resolve(c1));
      return cards;
    });
    const controller = new AbortController();
    const waitExpired = service.waitForCard(c1.cardId, 60, controller.signal);
    const expiredThread = await service.expireForThread("thread-expire", "thread_archived");
    controller.abort(); // A completed expiry must already have settled the wait.
    expect(expiredThread).toHaveLength(1);
    expect(expiredThread[0]!.expiredReason).toBe("thread_archived");
    expect((await waitExpired).status).toBe("expired");

    const deletedRoomId = groupRoomIdSchema.parse(randomUUID());
    const c2 = await service.createHtmlCard({
      threadId: "thread-room-member",
      roomId: deletedRoomId,
      title: "Room pending",
      interactionMode: "blocking",
      html: "<p>room</p>",
    });
    const expiredRoom = await service.expireForRoom(deletedRoomId);
    expect(expiredRoom).toHaveLength(1);
    expect(expiredRoom[0]!.cardId).toBe(c2.cardId);
    expect(expiredRoom[0]!.expiredReason).toBe("room_deleted");

    // Test ClientChannel RPC handler + capability-gated SSE/NDJSON events.
    const c3 = await service.createDecideCard({
      threadId: "thread-rpc",
      title: "RPC card",
      options: [
        { id: "a", label: "A", summary: "A", preview: { html: "<span>A</span>" } },
        { id: "b", label: "B", summary: "B", preview: { html: "<span>B</span>" } },
      ],
    });

    const listReply = await handleUiCardsRequest(
      { id: 1, method: UI_CARDS_LIST_METHOD, params: { threadId: "thread-rpc" } },
      service,
    );
    expect(listReply).toMatchObject({ id: 1, result: { cards: [{ cardId: c3.cardId }] } });

    const getReply = await handleUiCardsRequest(
      { id: 2, method: UI_CARDS_GET_METHOD, params: { cardId: c3.cardId } },
      service,
    );
    expect(getReply).toMatchObject({ id: 2, result: { card: { cardId: c3.cardId } } });

    const dismissReply = await handleUiCardsRequest(
      { id: 3, method: UI_CARDS_DISMISS_METHOD, params: { cardId: c3.cardId, reason: "Skip" } },
      service,
    );
    expect(dismissReply).toMatchObject({
      id: 3,
      result: { card: { cardId: c3.cardId, status: "dismissed", dismissedReason: "Skip" } },
    });

    // Submitting an already dismissed card returns clean JSON-RPC error with UI_CARD_NOT_PENDING.
    const dupSubmit = await handleUiCardsRequest(
      {
        id: 4,
        method: UI_CARDS_SUBMIT_METHOD,
        params: { cardId: c3.cardId, submission: { kind: "decide", selectedOptionId: "a" } },
      },
      service,
    );
    expect(dupSubmit).toMatchObject({
      id: 4,
      error: { code: -32000, data: { code: "UI_CARD_NOT_PENDING" } },
    });

    const missingAsset = await handleUiCardsRequest(
      { id: 5, method: UI_CARDS_READ_ASSET_METHOD, params: { assetId: "asset-missing" } },
      service,
    );
    expect(missingAsset).toMatchObject({
      id: 5,
      error: { code: -32000, data: { code: "UI_CARD_NOT_FOUND" } },
    });

    const c4 = await service.createHtmlCard({
      threadId: "thread-rpc",
      title: "Withdraw via RPC",
      interactionMode: "blocking",
      html: "<p>w</p>",
    });
    const withdrawReply = await handleUiCardsRequest(
      { id: 6, method: UI_CARDS_WITHDRAW_METHOD, params: { cardId: c4.cardId } },
      service,
    );
    expect(withdrawReply).toMatchObject({
      id: 6,
      result: { card: { cardId: c4.cardId, status: "expired", expiredReason: "withdrawn" } },
    });

    // Verify ClientChannel server gates `ui-cards-changed` on UI_CARDS_CAPABILITY.
    const server = await startClientChannelServer({
      environment: { CODEXHOST_DATA_DIR: dir },
      directory: path.join(dir, "client-hosts"),
      target: {
        clientEvents,
        handleClientRequest: async (method, params) =>
          handleUiCardsRequest({ id: "rpc", method, params: params as never }, service),
        clientSnapshot: async () => {
          throw new Error("unused");
        },
        respondClient: async () => ({ resolved: false }),
      },
    });
    try {
      const ac = new AbortController();
      const res = await fetch(
        `http://127.0.0.1:${server.descriptor.port}/v1/events?${UI_CARDS_CAPABILITY}=1`,
        {
          headers: { authorization: `Bearer ${server.descriptor.token}` },
          signal: ac.signal,
        },
      );
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      const received: ClientChannelEvent[] = [];
      const readLine = async (): Promise<ClientChannelEvent> => {
        while (!buffer.includes("\n")) {
          const chunk = await reader.read();
          if (chunk.done) throw new Error("Stream ended unexpectedly");
          buffer += decoder.decode(chunk.value, { stream: true });
        }
        const idx = buffer.indexOf("\n");
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        return JSON.parse(line) as ClientChannelEvent;
      };
      received.push(await readLine()); // hello
      clientEvents.uiCardsChanged({ cardId: c4.cardId, threadId: "thread-rpc" });
      received.push(await readLine());
      ac.abort();
      expect(received[1]).toMatchObject({
        type: "ui-cards-changed",
        cardId: c4.cardId,
        threadId: "thread-rpc",
      });
    } finally {
      await server.close();
    }

    service.close();
    await store.close();
  });

  it("supports createSpecCard for 1:1 and group scopes, blocking receipts, natural group replies, passive rejection, and limit/security validation", async () => {
    const dir = await makeTempDir();
    const store = new MappingStore({ directory: path.join(dir, "store") });
    await store.initialize();

    const roomId = groupRoomIdSchema.parse(randomUUID());
    const memberId = groupMemberIdSchema.parse(randomUUID());
    const groupThreadId = hostThreadIdSchema.parse("thread-spec-group");

    const mailboxCalls: Array<{ threadId: string; message: string; dedupeKey: string }> = [];
    const postedCardMsgs: Array<Record<string, unknown>> = [];
    const postedDecisions: Array<Record<string, unknown>> = [];

    const service = new UiCardsService({
      store,
      deliverThreadMailbox: async (input) => {
        mailboxCalls.push(input);
      },
      resolveGroupContextForThread: async (tid) =>
        tid === groupThreadId
          ? {
              roomId,
              senderMemberId: memberId,
              senderThreadId: groupThreadId,
              senderName: "Planner",
              senderHandle: "planner",
            }
          : null,
      postGroupCardMessage: async (input) => {
        postedCardMsgs.push(input as unknown as Record<string, unknown>);
        return { seq: 42 };
      },
      postGroupDecisionMessage: async (input) => {
        postedDecisions.push(input as unknown as Record<string, unknown>);
      },
    });

    // 1. 1:1 blocking spec card -> submits structured state + summary + action to Mailbox
    const directCard = await service.createSpecCard({
      threadId: "thread-spec-1",
      title: "Cache Tier Estimator",
      description: "Adjust QPS and warm cache toggle",
      interactionMode: "blocking",
      initialState: { qps: 120, warmCache: true },
      submitLabel: "Apply",
      nodes: [
        { type: "slider", stateKey: "qps", label: "Peak QPS", min: 20, max: 500, step: 20 },
        { type: "switch", stateKey: "warmCache", label: "Warm cache" },
        {
          type: "metric",
          label: "Monthly Cost",
          value: "${{ formatNumber(round(qps * (warmCache ? 0.42 : 0.68), 0)) }}",
        },
      ],
    });
    expect(directCard.kind).toBe("spec");
    expect(directCard.interactionMode).toBe("blocking");
    expect(directCard.status).toBe("pending");

    const submittedDirect = await service.submitCard(directCard.cardId, {
      kind: "spec",
      state: { qps: 240, warmCache: false },
      summary: "240 req/s · Direct Origin ($163/mo)",
      action: "apply",
    });
    expect(submittedDirect.status).toBe("submitted");
    expect(mailboxCalls).toHaveLength(1);
    expect(mailboxCalls[0]).toMatchObject({
      threadId: "thread-spec-1",
      dedupeKey: `ui-card:${directCard.cardId}`,
    });
    const receiptText = mailboxCalls[0]!.message;
    expect(receiptText).toContain("action: apply");
    expect(receiptText).toContain("summary: 240 req/s · Direct Origin ($163/mo)");
    expect(receiptText).toContain('state: {"qps":240,"warmCache":false}');
    const parsedReceipt = parseUiCardReceiptMessage(receiptText);
    expect(parsedReceipt).toEqual({
      cardId: directCard.cardId,
      title: "Cache Tier Estimator",
      status: "submitted",
      summary: "240 req/s · Direct Origin ($163/mo)",
    });

    // 2. Group blocking spec card -> natural group reply waking senderMemberId without hardcoded tag
    const groupCard = await service.createSpecCard({
      threadId: groupThreadId,
      title: "Release Window",
      interactionMode: "blocking",
      initialState: { canary: true, window: "2026-12-26" },
      nodes: [
        { type: "switch", stateKey: "canary", label: "Canary rollout" },
        { type: "date", stateKey: "window", label: "Target date" },
      ],
    });
    expect(groupCard.scope).toMatchObject({
      kind: "group",
      roomId,
      seq: 42,
      senderMemberId: memberId,
    });
    expect(postedCardMsgs).toHaveLength(1);
    expect(postedCardMsgs[0]!.content).toBe("Release Window");

    await service.submitCard(groupCard.cardId, {
      kind: "spec",
      state: { canary: true, window: "2026-12-26" },
    });
    expect(postedDecisions).toHaveLength(1);
    expect(postedDecisions[0]).toMatchObject({
      roomId,
      replyToSeq: 42,
      targetMemberId: memberId,
    });
    const decisionContent = String(postedDecisions[0]!.content);
    expect(decisionContent).not.toContain("[UI Card Decision]");
    expect(decisionContent).toBe("Release Window · canary=true · window=2026-12-26");

    // 3. Passive spec card rejects submissions cleanly
    const passiveCard = await service.createSpecCard({
      threadId: "thread-spec-1",
      title: "Readonly KPI",
      interactionMode: "passive",
      initialState: { count: 3 },
      nodes: [{ type: "metric", label: "Count", value: "{{ count }}" }],
    });
    await expect(
      service.submitCard(passiveCard.cardId, { kind: "spec", state: { count: 4 } }),
    ).rejects.toThrow(/Passive spec UI card .* does not accept submissions/u);

    // 4. Reject over-limit & unsafe payloads (>120 nodes, depth >8, >192KiB, >72 chart points,
    //    >16 table columns, prototype keys, disallowed expression functions)
    const tooManyNodes: UiCardSpecNode[] = Array.from(
      { length: UI_CARD_SPEC_LIMITS.maxNodes + 1 },
      (_, i) => ({
        type: "text",
        content: `Node ${i}`,
      }),
    );
    await expect(
      service.createSpecCard({
        threadId: "thread-spec-1",
        title: "Too many nodes",
        interactionMode: "passive",
        nodes: tooManyNodes,
      }),
    ).rejects.toThrow(new RegExp(`${UI_CARD_SPEC_LIMITS.maxNodes} nodes`, "u"));

    let deepNode: UiCardSpecNode = { type: "text", content: "leaf" };
    for (let d = 0; d < UI_CARD_SPEC_LIMITS.maxNestingDepth; d += 1) {
      deepNode = { type: "stack", direction: "vertical", children: [deepNode] };
    }
    await expect(
      service.createSpecCard({
        threadId: "thread-spec-1",
        title: "Too deep",
        interactionMode: "passive",
        nodes: [deepNode],
      }),
    ).rejects.toThrow(new RegExp(`nesting depth of ${UI_CARD_SPEC_LIMITS.maxNestingDepth}`, "u"));

    await expect(
      service.createSpecCard({
        threadId: "thread-spec-1",
        title: "Oversized",
        interactionMode: "passive",
        nodes: [{ type: "text", content: "x".repeat(UI_CARD_SPEC_LIMITS.maxPayloadBytes + 1024) }],
      }),
    ).rejects.toThrow(new RegExp(`${UI_CARD_SPEC_LIMITS.maxPayloadBytes} UTF-8 bytes`, "u"));

    await expect(
      service.createSpecCard({
        threadId: "thread-spec-1",
        title: "Too many chart points",
        interactionMode: "passive",
        nodes: [
          {
            type: "chart",
            chartType: "bar",
            data: Array.from({ length: UI_CARD_SPEC_LIMITS.maxChartPoints + 1 }, (_, i) => ({
              label: `P${i}`,
              value: i,
            })),
          },
        ],
      }),
    ).rejects.toThrow(new RegExp(`${UI_CARD_SPEC_LIMITS.maxChartPoints}`, "u"));

    await expect(
      service.createSpecCard({
        threadId: "thread-spec-1",
        title: "Prototype key",
        interactionMode: "passive",
        initialState: JSON.parse('{"__proto__": 1}') as Record<string, number>,
        nodes: [{ type: "text", content: "hi" }],
      }),
    ).rejects.toThrow(/forbidden/u);

    await expect(
      service.createSpecCard({
        threadId: "thread-spec-1",
        title: "Disallowed expr",
        interactionMode: "passive",
        nodes: [
          {
            type: "progress",
            valueExpr: "eval('1+1')",
          },
        ],
      }),
    ).rejects.toThrow(/disallowed function/u);

    service.close();
    await store.close();
  });

  it("removes aborted waitForCard waiters and marks receiptDeliveredAt only after async delivery succeeds", async () => {
    const dir = await makeTempDir();
    const store = new MappingStore({ directory: path.join(dir, "store") });
    await store.initialize();
    const delivered: Array<{ threadId: string; dedupeKey: string }> = [];
    let shouldFailDelivery = true;

    const service = new UiCardsService({
      store,
      deliverThreadMailbox: async ({ threadId, dedupeKey }) => {
        if (shouldFailDelivery) {
          throw new Error("THREAD_BUSY");
        }
        delivered.push({ threadId, dedupeKey });
      },
    });

    const card1 = await service.createHtmlCard({
      threadId: "thread-wait-abort",
      title: "Abortable wait",
      interactionMode: "blocking",
      html: "<div>hi</div>",
    });

    const ac = new AbortController();
    const waitPromise = service.waitForCard(card1.cardId, 30, ac.signal);
    await new Promise((resolve) => setTimeout(resolve, 10));
    ac.abort();
    expect(await waitPromise).toMatchObject({ status: "pending_async" });

    // Submit while delivery fails: receiptDeliveredAt must NOT be persisted.
    const submittedFailed = await service.submitCard(card1.cardId, { kind: "html", value: "v1" });
    expect(submittedFailed.receiptDeliveredAt).toBeUndefined();
    expect(delivered).toHaveLength(0);

    // Succeeding async delivery after waiter abort DOES deliver and mark receiptDeliveredAt.
    shouldFailDelivery = false;
    const card2 = await service.createHtmlCard({
      threadId: "thread-wait-abort",
      title: "Second abortable wait",
      interactionMode: "blocking",
      html: "<div>hi</div>",
    });
    const ac2 = new AbortController();
    const waitPromise2 = service.waitForCard(card2.cardId, 30, ac2.signal);
    await new Promise((resolve) => setTimeout(resolve, 10));
    ac2.abort();
    await waitPromise2;

    const submittedOk = await service.submitCard(card2.cardId, { kind: "html", value: "v2" });
    expect(delivered).toEqual([
      { threadId: "thread-wait-abort", dedupeKey: `ui-card:${card2.cardId}` },
    ]);
    expect(submittedOk.receiptDeliveredAt).toBeDefined();

    service.close();
    await store.close();
  });

  it("does not claim terminal receipts for already-aborted waitForCard calls and falls back to async delivery when the last waiter cancels in the submit window", async () => {
    const dir = await makeTempDir();
    const store = new MappingStore({ directory: path.join(dir, "store") });
    await store.initialize();

    let submitGate: (() => void) | undefined;
    const origSubmit = store.submitUiCard.bind(store);
    const submitSpy = vi
      .spyOn(store, "submitUiCard")
      .mockImplementation(async (cardId, submission, nowIso) => {
        const result = await origSubmit(cardId, submission, nowIso);
        if (submitGate) {
          const release = submitGate;
          submitGate = undefined;
          await new Promise<void>((resolve) => {
            release();
            setImmediate(resolve);
          });
        }
        return result;
      });
    const markSpy = vi.spyOn(store, "markUiCardReceiptDelivered");

    const delivered: Array<{ threadId: string; dedupeKey: string }> = [];
    const service = new UiCardsService({
      store,
      deliverThreadMailbox: async ({ threadId, dedupeKey }) => {
        delivered.push({ threadId, dedupeKey });
      },
    });

    // 1. Aborted waitForCard on a submitted blocking card must not claim receipt.
    const cardA = await service.createHtmlCard({
      threadId: "thread-race-1",
      title: "Already submitted",
      interactionMode: "blocking",
      html: "<div>a</div>",
    });
    await origSubmit(cardA.cardId, { kind: "html", value: "done" });
    const aborted = new AbortController();
    aborted.abort();
    const abortedResult = await service.waitForCard(cardA.cardId, 30, aborted.signal);
    expect(abortedResult.status).toBe("pending_async");
    expect(markSpy).not.toHaveBeenCalled();
    expect((await service.getCard(cardA.cardId))?.receiptDeliveredAt).toBeUndefined();

    // 2. Last waiter cancels during submit persistence window -> async delivery still fires.
    const cardB = await service.createHtmlCard({
      threadId: "thread-race-2",
      title: "Race card",
      interactionMode: "blocking",
      html: "<div>b</div>",
    });
    const ac = new AbortController();
    const waitPromise = service.waitForCard(cardB.cardId, 30, ac.signal);
    await new Promise((resolve) => setTimeout(resolve, 10));

    submitGate = () => ac.abort();
    const submitted = await service.submitCard(cardB.cardId, { kind: "html", value: "ok" });
    expect(await waitPromise).toMatchObject({ status: "pending_async" });
    expect(delivered).toEqual([
      { threadId: "thread-race-2", dedupeKey: `ui-card:${cardB.cardId}` },
    ]);
    expect(submitted.receiptDeliveredAt).toBeDefined();

    submitSpy.mockRestore();
    markSpy.mockRestore();
    service.close();
    await store.close();
  });

  it("wakes --wait waiters with expired on successful RPC/CLI room delete despite cascading store deletion, and leaves cards untouched on failed/unauthorized delete", async () => {
    const dir = await makeTempDir();
    const store = new MappingStore({ directory: path.join(dir, "store") });
    await store.initialize();

    const changedEvents: Array<{ cardId?: string; roomId?: string }> = [];
    const service = new UiCardsService({
      store,
      changed: (event) => changedEvents.push(event),
    });

    const createRoom = async (title: string) => {
      const roomId = groupRoomIdSchema.parse(randomUUID());
      const now = new Date().toISOString();
      await store.saveGroupRoom({
        roomId,
        title,
        defaultCwd: dir,
        lastSeq: 0,
        rosterVersion: 1,
        humanEpoch: 0,
        relayPaused: false,
        pinned: false,
        members: [],
        createdAt: now,
        updatedAt: now,
      });
      return roomId;
    };

    const roomRpc = await createRoom("RPC Room");
    const rpcCard = await service.createHtmlCard({
      threadId: "thread-rpc-member",
      roomId: roomRpc,
      title: "RPC pending card",
      interactionMode: "blocking",
      html: "<p>rpc</p>",
    });
    const rpcWait = service.waitForCard(rpcCard.cardId, 60);
    await new Promise((resolve) => setTimeout(resolve, 10));

    const diagnose = vi.fn();
    const failingRpcGroups = {
      delete: async () => ({ deleted: false }),
    } as unknown as GroupRoomRpc;
    const notDeletedResp = await handleGroupRoomRequestWithUiCards(
      { id: 10, method: GROUPS_DELETE_METHOD, params: { roomId: roomRpc } },
      failingRpcGroups,
      service,
      diagnose,
    );
    expect(notDeletedResp).toMatchObject({ id: 10, result: { deleted: false } });
    expect((await service.getCard(rpcCard.cardId))?.status).toBe("pending");

    const errorRpcGroups = {
      delete: async () => {
        throw new DelegationControlError("FORBIDDEN", "Not allowed");
      },
    } as unknown as GroupRoomRpc;
    const errorResp = await handleGroupRoomRequestWithUiCards(
      { id: 11, method: GROUPS_DELETE_METHOD, params: { roomId: roomRpc } },
      errorRpcGroups,
      service,
      diagnose,
    );
    expect(errorResp).toMatchObject({ id: 11, error: { code: -32000 } });
    expect((await service.getCard(rpcCard.cardId))?.status).toBe("pending");

    changedEvents.length = 0;
    const okRpcGroups = {
      delete: async ({ roomId }: { roomId: string }) => ({
        deleted: await store.deleteGroupRoom(roomId),
      }),
    } as unknown as GroupRoomRpc;
    const okResp = await handleGroupRoomRequestWithUiCards(
      { id: 12, method: GROUPS_DELETE_METHOD, params: { roomId: roomRpc } },
      okRpcGroups,
      service,
      diagnose,
    );
    expect(okResp).toMatchObject({ id: 12, result: { deleted: true } });
    const rpcWaitResult = await rpcWait;
    expect(rpcWaitResult.status).toBe("expired");
    expect(rpcWaitResult.card.expiredReason).toBe("room_deleted");
    expect(changedEvents).toContainEqual({ cardId: rpcCard.cardId, roomId: roomRpc });

    // CLI delete path: a failed delete throws and preserves the card; a successful delete cascades and wakes waiter.
    const roomCli = await createRoom("CLI Room");
    const cliCard = await service.createHtmlCard({
      threadId: "thread-cli-member",
      roomId: roomCli,
      title: "CLI pending card",
      interactionMode: "blocking",
      html: "<p>cli</p>",
    });
    const cliWait = service.waitForCard(cliCard.cardId, 60);
    await new Promise((resolve) => setTimeout(resolve, 10));

    let allowDelete = false;
    const cliApi = wrapGroupCliApiForUiCards(
      {
        deleteFromCli: async (input) => {
          if (!allowDelete) {
            throw new DelegationControlError("FORBIDDEN", "Delete blocked");
          }
          const deleted = await store.deleteGroupRoom(input.roomId);
          return {
            roomId: input.roomId,
            deleted,
            archivedThreadIds: [],
            discardedThreadIds: [],
            skippedThreads: [],
            failedThreads: [],
          };
        },
      } as unknown as GroupCliApi,
      service,
      diagnose,
    );

    await expect(cliApi.deleteFromCli({ roomId: roomCli })).rejects.toThrow(/Delete blocked/u);
    expect((await service.getCard(cliCard.cardId))?.status).toBe("pending");

    allowDelete = true;
    changedEvents.length = 0;
    const cliDeleted = await cliApi.deleteFromCli({ roomId: roomCli });
    expect(cliDeleted.deleted).toBe(true);
    const cliWaitResult = await cliWait;
    expect(cliWaitResult.status).toBe("expired");
    expect(cliWaitResult.card.expiredReason).toBe("room_deleted");
    expect(changedEvents).toContainEqual({ cardId: cliCard.cardId, roomId: roomCli });
    expect(diagnose).not.toHaveBeenCalled();

    service.close();
    await store.close();
  });

  it("auto-populates scope.turnId from active turn resolvers (preferring live secondary resolvers over fallback)", async () => {
    const dir = await makeTempDir();
    const store = new MappingStore({ directory: path.join(dir, "store") });
    await store.initialize();

    let primaryLiveTurn: string | null = "turn-live-primary";
    let secondaryLiveTurn: string | null = null;
    const service = new UiCardsService({
      store,
      resolveActiveTurnId: () => primaryLiveTurn,
      resolveFallbackTurnId: () => "turn-fallback-stored",
    });
    const unregisterSecondary = service.registerActiveTurnResolver(() => secondaryLiveTurn);

    // 1. Primary live active turn wins when caller omits turnId.
    const decideCard = await service.createDecideCard({
      threadId: "thread-turn-anchor",
      title: "Primary live turn",
      options: [
        { id: "a", label: "A", summary: "Option A", preview: { html: "<div>A</div>" } },
        { id: "b", label: "B", summary: "Option B", preview: { html: "<div>B</div>" } },
      ],
    });
    expect(decideCard.scope).toEqual({
      kind: "thread",
      threadId: "thread-turn-anchor",
      turnId: "turn-live-primary",
    });

    // 2. Explicit turnId always takes precedence over resolvers.
    const explicitCard = await service.createHtmlCard({
      threadId: "thread-turn-anchor",
      turnId: "turn-explicit",
      title: "Explicit turn",
      interactionMode: "passive",
      html: "<div>explicit</div>",
    });
    expect(explicitCard.scope).toEqual({
      kind: "thread",
      threadId: "thread-turn-anchor",
      turnId: "turn-explicit",
    });

    // 3. When primary has no live turn, a registered secondary live resolver beats the fallback.
    primaryLiveTurn = null;
    secondaryLiveTurn = "turn-live-secondary";
    const secondaryCard = await service.createSpecCard({
      threadId: "thread-turn-anchor",
      title: "Secondary live turn",
      interactionMode: "passive",
      nodes: [{ type: "text", content: "hello" }],
    });
    expect(secondaryCard.scope).toEqual({
      kind: "thread",
      threadId: "thread-turn-anchor",
      turnId: "turn-live-secondary",
    });

    // 4. After secondary unregisters, falls back to resolveFallbackTurnId.
    unregisterSecondary();
    const fallbackCard = await service.createHtmlCard({
      threadId: "thread-turn-anchor",
      title: "Fallback turn",
      interactionMode: "passive",
      html: "<div>fallback</div>",
    });
    expect(fallbackCard.scope).toEqual({
      kind: "thread",
      threadId: "thread-turn-anchor",
      turnId: "turn-fallback-stored",
    });

    // Persisted card on disk retains its resolved turnId across reload.
    const reloaded = await service.getCard(secondaryCard.cardId);
    expect(reloaded?.scope).toEqual({
      kind: "thread",
      threadId: "thread-turn-anchor",
      turnId: "turn-live-secondary",
    });

    service.close();
    await store.close();
  });
});
