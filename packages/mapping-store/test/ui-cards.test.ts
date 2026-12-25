import { createHash } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  UI_CARD_MAX_ASSET_BYTES,
  groupRoomSchema,
  hostThreadIdSchema,
  type UiCardRecord,
} from "@codexhost/shared-contracts";
import { MappingStore, MappingStoreError } from "../src/index.js";

const tempDirs: string[] = [];

const THREAD_A = hostThreadIdSchema.parse("thread-alpha");
const THREAD_B = hostThreadIdSchema.parse("thread-beta");
const ROOM_A = "11111111-1111-4111-8111-111111111111";
const ROOM_B = "22222222-2222-4222-8222-222222222222";
const T0 = "2026-12-25T09:00:00.000Z";
const T1 = "2026-12-25T09:01:00.000Z";
const T2 = "2026-12-25T09:02:00.000Z";

async function createStore(existingDir?: string, nowIso = T1) {
  const dir = existingDir ?? (await mkdtemp(path.join(os.tmpdir(), "codexhost-ui-cards-store-")));
  if (!existingDir) tempDirs.push(dir);
  const store = new MappingStore({
    directory: dir,
    now: () => new Date(nowIso),
  });
  await store.initialize();
  return { dir, store };
}

function makeDecideCard(cardId: string, overrides: Partial<UiCardRecord> = {}): UiCardRecord {
  return {
    cardId,
    scope: { kind: "thread", threadId: THREAD_A, turnId: "turn-1" },
    kind: "decide",
    interactionMode: "blocking",
    status: "pending",
    payload: {
      kind: "decide",
      title: `Decide ${cardId}`,
      options: [
        {
          id: "opt-1",
          label: "Option 1",
          summary: "First choice",
          preview: { kind: "image", assetId: `${cardId}-img-1` },
        },
        {
          id: "opt-2",
          label: "Option 2",
          summary: "Second choice",
          preview: { kind: "html", html: "<div>Preview 2</div>" },
        },
      ],
    },
    createdAt: T0,
    updatedAt: T0,
    ...overrides,
  };
}

function makeHtmlCard(
  cardId: string,
  interactionMode: "blocking" | "passive",
  overrides: Partial<UiCardRecord> = {},
): UiCardRecord {
  return {
    cardId,
    scope: { kind: "thread", threadId: THREAD_A },
    kind: "html",
    interactionMode,
    status: "pending",
    payload: {
      kind: "html",
      title: `HTML ${cardId}`,
      interactionMode,
      html: "<div>sandbox</div>",
      initialHeight: 240,
    },
    createdAt: T0,
    updatedAt: T0,
    ...overrides,
  };
}

function makeSpecCard(
  cardId: string,
  interactionMode: "blocking" | "passive",
  overrides: Partial<UiCardRecord> = {},
): UiCardRecord {
  return {
    cardId,
    scope: { kind: "thread", threadId: THREAD_A },
    kind: "spec",
    interactionMode,
    status: "pending",
    payload: {
      kind: "spec",
      title: `Spec ${cardId}`,
      interactionMode,
      initialState: { interval: 30, enabled: true },
      nodes: [
        { type: "slider", stateKey: "interval", label: "Interval", min: 5, max: 120, step: 5 },
        { type: "switch", stateKey: "enabled", label: "Enabled" },
      ],
    },
    createdAt: T0,
    updatedAt: T0,
    ...overrides,
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("MappingStore UI Cards persistence", () => {
  it("does not create ui-cards directory on empty startup and preserves pending cards across restarts", async () => {
    const { dir, store } = await createStore();
    try {
      expect(await store.listUiCards()).toEqual([]);
      await expect(stat(path.join(dir, "ui-cards"))).rejects.toThrow();

      const pendingCard = makeDecideCard("card-survives-restart", { createdAt: T0, updatedAt: T0 });
      await store.createUiCard(pendingCard);
      await expect(store.createUiCard(pendingCard)).rejects.toMatchObject({
        name: "MappingStoreError",
        code: "UI_CARD_DUPLICATE_ID",
      });
    } finally {
      await store.close();
    }

    // Re-open the store to simulate Host restart: pending card MUST remain pending.
    const reopened = await createStore(dir, T2);
    try {
      const loaded = await reopened.store.getUiCard("card-survives-restart");
      expect(loaded).not.toBeNull();
      expect(loaded?.status).toBe("pending");
      expect(loaded?.expiredAt).toBeUndefined();

      const submitted = await reopened.store.submitUiCard(
        "card-survives-restart",
        { kind: "decide", selectedOptionId: "opt-2", note: "Approved after restart" },
        T2,
      );
      expect(submitted.status).toBe("submitted");
      expect(submitted.submittedAt).toBe(T2);
    } finally {
      await reopened.store.close();
    }
  });

  it("preserves valid cards whose ID contains .tmp- when cleaning atomic write leftovers on initialize", async () => {
    const { dir, store } = await createStore();
    try {
      await store.createUiCard(makeDecideCard("card.tmp-preview"));
      const leftover = path.join(
        dir,
        "ui-cards",
        "cards",
        "orphan.json.tmp-11111111-1111-4111-8111-111111111111",
      );
      const { writeFile } = await import("node:fs/promises");
      await writeFile(leftover, "{partial", "utf8");
      await store.close();

      const reopened = await createStore(dir, T2);
      try {
        expect(await reopened.store.getUiCard("card.tmp-preview")).not.toBeNull();
        await expect(stat(leftover)).rejects.toThrow();
      } finally {
        await reopened.store.close();
      }
    } finally {
      await store.close();
    }
  });

  it("lists cards sorted by createdAt ascending with thread/room/status filters and supports scope updates", async () => {
    const { store } = await createStore();
    try {
      await store.createUiCard(makeDecideCard("card-late", { createdAt: T2, updatedAt: T2 }));
      await store.createUiCard(makeDecideCard("card-early", { createdAt: T0, updatedAt: T0 }));
      await store.createUiCard(
        makeDecideCard("card-group", {
          scope: { kind: "group", roomId: ROOM_A },
          createdAt: T1,
          updatedAt: T1,
        }),
      );

      expect((await store.listUiCards()).map((card) => card.cardId)).toEqual([
        "card-early",
        "card-group",
        "card-late",
      ]);
      expect((await store.listUiCards({ threadId: THREAD_A })).map((card) => card.cardId)).toEqual([
        "card-early",
        "card-late",
      ]);
      expect((await store.listUiCards({ roomId: ROOM_A })).map((card) => card.cardId)).toEqual([
        "card-group",
      ]);

      const bound = await store.updateUiCardScope(
        "card-group",
        { kind: "group", roomId: ROOM_A, seq: 7, senderHandle: "designer" },
        T2,
      );
      expect(bound.scope).toEqual({
        kind: "group",
        roomId: ROOM_A,
        seq: 7,
        senderHandle: "designer",
      });
      expect(bound.updatedAt).toBe(T2);
    } finally {
      await store.close();
    }
  });

  it("enforces submission state machine for decide, blocking html, passive html, and terminal cards", async () => {
    const { store } = await createStore();
    try {
      await store.createUiCard(makeDecideCard("decide-1"));
      await store.createUiCard(makeHtmlCard("html-blocking", "blocking"));
      await store.createUiCard(makeHtmlCard("html-passive", "passive"));

      // Invalid option id on decide card
      await expect(
        store.submitUiCard("decide-1", { kind: "decide", selectedOptionId: "non-existent" }),
      ).rejects.toMatchObject({ code: "UI_CARD_INVALID_SUBMISSION" });

      // Wrong submission kind on decide card
      await expect(
        store.submitUiCard("decide-1", { kind: "html", value: { ok: true } }),
      ).rejects.toMatchObject({ code: "UI_CARD_INVALID_SUBMISSION" });

      // Valid decide submission
      const submittedDecide = await store.submitUiCard(
        "decide-1",
        { kind: "decide", selectedOptionId: "opt-1", note: "Looks crisp" },
        T1,
      );
      expect(submittedDecide.status).toBe("submitted");
      expect(submittedDecide.submission).toEqual({
        kind: "decide",
        selectedOptionId: "opt-1",
        note: "Looks crisp",
      });

      // Duplicate submission rejected
      await expect(
        store.submitUiCard("decide-1", { kind: "decide", selectedOptionId: "opt-2" }),
      ).rejects.toMatchObject({ code: "UI_CARD_NOT_PENDING" });

      // Passive html card cannot be submitted
      await expect(
        store.submitUiCard("html-passive", { kind: "html", value: { clicked: true } }),
      ).rejects.toMatchObject({ code: "UI_CARD_INVALID_SUBMISSION" });

      // Blocking html card accepts submission with submittedState
      const submittedHtml = await store.submitUiCard(
        "html-blocking",
        {
          kind: "html",
          value: { budget: 120 },
          summary: "Budget 120",
          submittedState: { slider: 120 },
        },
        T1,
      );
      expect(submittedHtml.status).toBe("submitted");
      expect(submittedHtml.submission).toEqual({
        kind: "html",
        value: { budget: 120 },
        summary: "Budget 120",
        submittedState: { slider: 120 },
      });

      // Missing card
      await expect(
        store.submitUiCard("missing-card", { kind: "html", value: 1 }),
      ).rejects.toBeInstanceOf(MappingStoreError);
    } finally {
      await store.close();
    }
  });

  it("handles dismiss, idempotent expire, thread/room expiration, and idempotent receipt delivery", async () => {
    const { store } = await createStore();
    try {
      await store.createUiCard(
        makeDecideCard("t-pending-1", { scope: { kind: "thread", threadId: THREAD_A } }),
      );
      await store.createUiCard(
        makeDecideCard("t-dismissed", { scope: { kind: "thread", threadId: THREAD_A } }),
      );
      await store.createUiCard(
        makeDecideCard("t-other", { scope: { kind: "thread", threadId: THREAD_B } }),
      );
      await store.createUiCard(
        makeDecideCard("r-pending-1", { scope: { kind: "group", roomId: ROOM_A } }),
      );
      await store.createUiCard(
        makeDecideCard("r-other", { scope: { kind: "group", roomId: ROOM_B } }),
      );

      const dismissed = await store.dismissUiCard("t-dismissed", "Not needed", T1);
      expect(dismissed.status).toBe("dismissed");
      expect(dismissed.dismissedReason).toBe("Not needed");

      // Expiring a terminal card is idempotent and preserves original status/timestamps
      const afterExpireDismissed = await store.expireUiCard("t-dismissed", "withdrawn", T2);
      expect(afterExpireDismissed).toEqual(dismissed);

      // Thread expiration only expires pending cards in that thread
      const expiredThread = await store.expireUiCardsByThread(THREAD_A, "thread_archived", T2);
      expect(expiredThread.map((c) => c.cardId)).toEqual(["t-pending-1"]);
      expect(expiredThread[0]?.expiredReason).toBe("thread_archived");
      expect((await store.getUiCard("t-other"))?.status).toBe("pending");

      // Room expiration only expires pending cards in that room
      const expiredRoom = await store.expireUiCardsByRoom(ROOM_A, "room_deleted", T2);
      expect(expiredRoom.map((c) => c.cardId)).toEqual(["r-pending-1"]);
      expect((await store.getUiCard("r-other"))?.status).toBe("pending");

      // Receipt delivery lock is idempotent and never overwrites first timestamp
      const firstReceipt = await store.markUiCardReceiptDelivered("t-dismissed", T1);
      expect(firstReceipt.marked).toBe(true);
      expect(firstReceipt.card.receiptDeliveredAt).toBe(T1);

      const secondReceipt = await store.markUiCardReceiptDelivered("t-dismissed", T2);
      expect(secondReceipt.marked).toBe(false);
      expect(secondReceipt.card.receiptDeliveredAt).toBe(T1);
    } finally {
      await store.close();
    }
  });

  it("saves and reads binary assets with sha256 verification and rejects invalid MIME, oversize, and path traversal", async () => {
    const { store } = await createStore();
    try {
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const expectedHash = createHash("sha256").update(pngBytes).digest("hex");

      const meta = await store.saveUiCardAsset({
        assetId: "asset_hero.png",
        cardId: "card-1",
        mediaType: "image/png",
        fileName: "hero.png",
        data: pngBytes,
      });
      expect(meta).toMatchObject({
        assetId: "asset_hero.png",
        cardId: "card-1",
        mediaType: "image/png",
        fileName: "hero.png",
        byteLength: pngBytes.byteLength,
        sha256: expectedHash,
      });

      const readBack = await store.readUiCardAsset("asset_hero.png");
      expect(readBack).not.toBeNull();
      expect(readBack?.meta).toEqual(meta);
      expect(readBack?.data.equals(pngBytes)).toBe(true);
      expect(await store.readUiCardAsset("asset-does-not-exist")).toBeNull();

      // Reject unsupported MIME
      await expect(
        store.saveUiCardAsset({
          cardId: "card-1",
          mediaType: "image/svg+xml",
          data: Buffer.from("<svg/>"),
        }),
      ).rejects.toMatchObject({ code: "UI_CARD_INVALID_ASSET" });

      // Reject oversize buffer
      await expect(
        store.saveUiCardAsset({
          cardId: "card-1",
          mediaType: "image/png",
          data: Buffer.alloc(UI_CARD_MAX_ASSET_BYTES + 1),
        }),
      ).rejects.toMatchObject({ code: "UI_CARD_INVALID_ASSET" });

      // Reject path traversal on save and read
      for (const badId of ["../evil", "..", ".", "sub/asset"]) {
        await expect(
          store.saveUiCardAsset({
            assetId: badId,
            cardId: "card-1",
            mediaType: "image/png",
            data: pngBytes,
          }),
        ).rejects.toMatchObject({ code: "UI_CARD_INVALID_ASSET" });
        await expect(store.readUiCardAsset(badId)).rejects.toMatchObject({
          code: "UI_CARD_INVALID_ASSET",
        });
      }
    } finally {
      await store.close();
    }
  });

  it("cascades card and associated asset deletion by thread, by room, and when deleting a group room", async () => {
    const { store } = await createStore();
    try {
      const payloadBytes = Buffer.from("fake-webp");

      await store.createUiCard(
        makeDecideCard("card-ta", { scope: { kind: "thread", threadId: THREAD_A } }),
      );
      await store.createUiCard(
        makeDecideCard("card-tb", { scope: { kind: "thread", threadId: THREAD_B } }),
      );
      await store.saveUiCardAsset({
        assetId: "card-ta-img-1",
        cardId: "card-ta",
        mediaType: "image/webp",
        data: payloadBytes,
      });
      await store.saveUiCardAsset({
        assetId: "card-ta-extra-asset",
        cardId: "card-ta",
        mediaType: "image/png",
        data: payloadBytes,
      });
      await store.saveUiCardAsset({
        assetId: "card-tb-img-1",
        cardId: "card-tb",
        mediaType: "image/webp",
        data: payloadBytes,
      });

      const deletedThreadCount = await store.deleteUiCardsByThread(THREAD_A);
      expect(deletedThreadCount).toBe(1);
      expect(await store.getUiCard("card-ta")).toBeNull();
      expect(await store.readUiCardAsset("card-ta-img-1")).toBeNull();
      expect(await store.readUiCardAsset("card-ta-extra-asset")).toBeNull();
      expect(await store.getUiCard("card-tb")).not.toBeNull();
      expect(await store.readUiCardAsset("card-tb-img-1")).not.toBeNull();

      // Room cards + deleteGroupRoom cascading cleanup
      const room = groupRoomSchema.parse({
        roomId: ROOM_A,
        title: "Design Review",
        defaultCwd: "/tmp",
        lastSeq: 0,
        rosterVersion: 1,
        humanEpoch: 0,
        relayPaused: false,
        pinned: false,
        createdAt: T0,
        updatedAt: T0,
        members: [],
      });
      await store.saveGroupRoom(room);
      await store.createUiCard(
        makeDecideCard("card-ra", { scope: { kind: "group", roomId: ROOM_A } }),
      );
      await store.createUiCard(
        makeDecideCard("card-rb", { scope: { kind: "group", roomId: ROOM_B } }),
      );
      await store.saveUiCardAsset({
        assetId: "card-ra-img-1",
        cardId: "card-ra",
        mediaType: "image/jpeg",
        data: payloadBytes,
      });
      await store.saveUiCardAsset({
        assetId: "card-rb-img-1",
        cardId: "card-rb",
        mediaType: "image/jpeg",
        data: payloadBytes,
      });

      expect(await store.deleteGroupRoom(ROOM_A)).toBe(true);
      expect(await store.getUiCard("card-ra")).toBeNull();
      expect(await store.readUiCardAsset("card-ra-img-1")).toBeNull();
      expect(await store.getUiCard("card-rb")).not.toBeNull();

      expect(await store.deleteUiCardsByRoom(ROOM_B)).toBe(1);
      expect(await store.getUiCard("card-rb")).toBeNull();
      expect(await store.readUiCardAsset("card-rb-img-1")).toBeNull();
    } finally {
      await store.close();
    }
  });

  it("persists spec cards across restarts, supports blocking submissions, and rejects passive or duplicate submissions", async () => {
    const { dir, store } = await createStore();
    try {
      await store.createUiCard(makeSpecCard("spec-blocking", "blocking"));
      await store.createUiCard(makeSpecCard("spec-passive", "passive"));

      // Passive spec card cannot be submitted
      await expect(
        store.submitUiCard("spec-passive", {
          kind: "spec",
          state: { interval: 15, enabled: true },
        }),
      ).rejects.toMatchObject({ code: "UI_CARD_INVALID_SUBMISSION" });

      // Wrong submission kind on spec card
      await expect(
        store.submitUiCard("spec-blocking", {
          kind: "html",
          value: { interval: 15 },
        }),
      ).rejects.toMatchObject({ code: "UI_CARD_INVALID_SUBMISSION" });
    } finally {
      await store.close();
    }

    // Re-open store to verify pending spec cards survive Host restart intact
    const reopened = await createStore(dir, T2);
    try {
      const pending = await reopened.store.getUiCard("spec-blocking");
      expect(pending?.status).toBe("pending");
      expect(pending?.kind).toBe("spec");
      expect(pending?.payload.kind).toBe("spec");

      const submitted = await reopened.store.submitUiCard(
        "spec-blocking",
        {
          kind: "spec",
          state: { interval: 15, enabled: false },
          summary: "Every 15m (paused)",
          action: "apply",
        },
        T2,
      );
      expect(submitted.status).toBe("submitted");
      expect(submitted.submittedAt).toBe(T2);
      expect(submitted.submission).toEqual({
        kind: "spec",
        state: { interval: 15, enabled: false },
        summary: "Every 15m (paused)",
        action: "apply",
      });

      // Duplicate submission rejected
      await expect(
        reopened.store.submitUiCard("spec-blocking", {
          kind: "spec",
          state: { interval: 60, enabled: true },
        }),
      ).rejects.toMatchObject({ code: "UI_CARD_NOT_PENDING" });

      // Idempotent expire preserves submitted state
      const afterExpire = await reopened.store.expireUiCard("spec-blocking", "withdrawn", T2);
      expect(afterExpire).toEqual(submitted);
    } finally {
      await reopened.store.close();
    }
  });
});
