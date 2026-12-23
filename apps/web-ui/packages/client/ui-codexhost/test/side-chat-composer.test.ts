import { describe, expect, it, vi } from "vitest";
import type {
  RelatedSideChatCreateResponse,
  RelatedThreadFollowFrame,
  RelatedThreadReadResponse,
  RelatedThreadSummary,
  RelatedThreadTarget,
} from "@codexhost/shared-contracts";
import {
  buildModelMenuEntries,
  decodeModelOptionId,
  encodeModelOptionId,
  filterSelectableModelGroups,
  INHERIT_MODEL_ID,
  shouldOfferPasteAsQuote,
  shouldSubmitOnEnter,
} from "../src/client/related-threads/SideChatComposer.tsx";
import { resolveSubagentNavState } from "../src/client/related-threads/RelatedThreadViewer.tsx";
import { resolveSideChatNavState } from "../src/client/related-threads/SideChatViewer.tsx";
import { relatedThreadAddress } from "../src/client/related-threads/related-threads-address.ts";
import { RelatedThreadsStore } from "../src/client/related-threads/related-threads-store.ts";

describe("SideChatComposer keyboard & quote helpers", () => {
  it("guards Enter submission during CJK IME composition and allows Shift+Enter newlines", () => {
    expect(shouldSubmitOnEnter({ key: "Enter", shiftKey: false }, false)).toBe(true);
    expect(shouldSubmitOnEnter({ key: "Enter", shiftKey: true }, false)).toBe(false);
    expect(shouldSubmitOnEnter({ key: "Enter", shiftKey: false }, true)).toBe(false);
    expect(shouldSubmitOnEnter({ key: "Enter", shiftKey: false, isComposing: true }, false)).toBe(
      false,
    );
    expect(
      shouldSubmitOnEnter(
        { key: "Enter", shiftKey: false, nativeEvent: { isComposing: true, keyCode: 13 } },
        false,
      ),
    ).toBe(false);
    expect(
      shouldSubmitOnEnter(
        { key: "Enter", shiftKey: false, nativeEvent: { isComposing: false, keyCode: 229 } },
        false,
      ),
    ).toBe(false);
    expect(shouldSubmitOnEnter({ key: "a", shiftKey: false }, false)).toBe(false);
  });

  it("offers paste-as-quote only for multi-line or long snippets", () => {
    expect(shouldOfferPasteAsQuote("short note")).toBe(false);
    expect(shouldOfferPasteAsQuote("   \n   ")).toBe(false);
    expect(shouldOfferPasteAsQuote("line 1\nline 2")).toBe(true);
    expect(shouldOfferPasteAsQuote("x".repeat(160))).toBe(true);
  });

  it("builds model menu entries for create (all harnesses + inherit) vs reply (locked harness)", () => {
    const groups = [
      {
        id: "codex",
        name: "Codex",
        models: [
          { id: "gpt-5.4", name: "GPT-5.4" },
          { id: "gpt-5.4-mini", name: "GPT-5.4 Mini" },
        ],
      },
      {
        id: "claude",
        name: "Claude Code",
        models: [{ id: "claude-haiku", name: "Claude Haiku" }],
      },
    ];

    const createEntries = buildModelMenuEntries({
      groups,
      mode: "create",
      search: "",
      inheritLabel: "Follow main model",
      sameHarnessHint: "Current engine only",
    });
    const createIds = createEntries.filter((entry) => !("type" in entry)).map((entry) => entry.id);
    expect(createIds).toEqual([
      INHERIT_MODEL_ID,
      encodeModelOptionId("codex", "gpt-5.4"),
      encodeModelOptionId("codex", "gpt-5.4-mini"),
      encodeModelOptionId("claude", "claude-haiku"),
    ]);

    const replyEntries = buildModelMenuEntries({
      groups,
      mode: "reply",
      lockedHarnessId: "claude",
      search: "",
      inheritLabel: "Follow main model",
      sameHarnessHint: "Current engine only",
    });
    const replyIds = replyEntries.filter((entry) => !("type" in entry)).map((entry) => entry.id);
    expect(replyIds).toEqual([encodeModelOptionId("claude", "claude-haiku")]);

    const filtered = buildModelMenuEntries({
      groups,
      mode: "create",
      search: "mini",
      inheritLabel: "Follow main model",
      sameHarnessHint: "Current engine only",
    });
    expect(filtered.filter((entry) => !("type" in entry)).map((entry) => entry.id)).toEqual([
      encodeModelOptionId("codex", "gpt-5.4-mini"),
    ]);

    expect(decodeModelOptionId(INHERIT_MODEL_ID)).toBeNull();
    expect(decodeModelOptionId(encodeModelOptionId("claude", "claude-haiku"))).toEqual({
      harnessId: "claude",
      model: "claude-haiku",
    });

    const externalFiltered = filterSelectableModelGroups({
      groups,
      mode: "create",
      parentHarnessId: "claude",
    });
    expect(externalFiltered.map((group) => group.id)).toEqual(["claude"]);

    const externalMenuIds = buildModelMenuEntries({
      groups,
      mode: "create",
      parentHarnessId: "claude",
      search: "",
      inheritLabel: "Follow main model",
      sameHarnessHint: "Current engine only",
    })
      .filter((entry) => !("type" in entry))
      .map((entry) => entry.id);
    expect(externalMenuIds).toEqual([
      INHERIT_MODEL_ID,
      encodeModelOptionId("claude", "claude-haiku"),
    ]);
  });
});

describe("RelatedThreadsStore interactive Side Chat actions", () => {
  it("creates, sends, tracks fallback notices, and interrupts a Side Chat", async () => {
    const target: RelatedThreadTarget = {
      hostId: "local",
      parentId: "parent-1",
      childId: "side-1",
      kind: "sidechat",
    };
    const summary: RelatedThreadSummary = {
      ...target,
      title: "Quick question",
      harnessId: "claude",
      harnessName: "Claude Code",
      status: "idle",
      updatedAt: 1_765_200_000_000,
      model: "claude-haiku",
    };
    const createdResponse: RelatedSideChatCreateResponse = {
      hostId: "local",
      parentId: "parent-1",
      childId: "side-1",
      kind: "sidechat",
      epoch: "epoch-1",
      summary,
      contextMode: "summary",
      fallbackNotice: "Started with recent context summary.",
    };

    let pushFrame!: (frame: RelatedThreadFollowFrame) => void;
    const createSideChat = vi.fn(async () => createdResponse);
    const sendSideChat = vi.fn(async () => ({
      hostId: "local",
      parentId: "parent-1",
      childId: "side-1",
      turnId: "turn-1",
      accepted: true as const,
    }));
    const interruptSideChat = vi.fn(async () => ({
      hostId: "local",
      parentId: "parent-1",
      childId: "side-1",
      accepted: true as const,
    }));

    const store = new RelatedThreadsStore({
      list: vi.fn(async () => ({
        hostId: "local",
        parentId: "parent-1",
        kind: "sidechat" as const,
        epoch: "epoch-1",
        items: [summary],
        nextCursor: null,
      })),
      read: vi.fn(async () => ({
        ...target,
        epoch: "epoch-1",
        summary,
        turns: [],
        nextCursor: null,
        hasOlder: false,
        liveSupported: true,
      })),
      follow: (_req, callbacks) => {
        pushFrame = callbacks.onFrame;
        return () => {};
      },
      createSideChat,
      sendSideChat,
      interruptSideChat,
    });

    const created = await store.createSideChat({
      hostId: "local",
      parentId: "parent-1",
      harnessId: "claude",
      model: "claude-haiku",
    });
    expect(created.childId).toBe("side-1");
    expect(store.getCatalogSnapshot("parent-1", "sidechat").items[0]?.childId).toBe("side-1");
    expect(store.getSideChatFallbackNotice("side-1")).toBe("Started with recent context summary.");
    store.dismissSideChatFallbackNotice("side-1");
    expect(store.getSideChatFallbackNotice("side-1")).toBeUndefined();

    const unsubscribe = store.subscribeViewer(target, () => {});
    const initialSnapshot: RelatedThreadReadResponse = {
      ...target,
      epoch: "epoch-1",
      summary,
      turns: [],
      nextCursor: null,
      hasOlder: false,
      liveSupported: true,
    };
    pushFrame({ type: "snapshot", ...initialSnapshot });
    expect(store.getViewerSnapshot(target).summary?.status).toBe("idle");

    await store.sendSideChatMessage({
      hostId: "local",
      parentId: "parent-1",
      childId: "side-1",
      text: "Hello side chat",
    });
    expect(sendSideChat).toHaveBeenCalledTimes(1);
    expect(store.getViewerSnapshot(target).summary?.status).toBe("running");

    await store.interruptSideChat({
      hostId: "local",
      parentId: "parent-1",
      childId: "side-1",
    });
    expect(interruptSideChat).toHaveBeenCalledTimes(1);

    unsubscribe();
    store.dispose();
  });

  it("prevents in-flight catalog reads from dropping a newly created Side Chat and resets catalog on epoch change", async () => {
    const oldItem: RelatedThreadSummary = {
      hostId: "local",
      parentId: "parent-1",
      childId: "side-old",
      kind: "sidechat",
      title: "Old",
      harnessId: "codex",
      harnessName: "Codex",
      status: "idle",
      updatedAt: 1_765_100_000_000,
    };
    const newItem: RelatedThreadSummary = {
      hostId: "local",
      parentId: "parent-1",
      childId: "side-new",
      kind: "sidechat",
      title: "New",
      harnessId: "codex",
      harnessName: "Codex",
      status: "idle",
      updatedAt: 1_765_200_000_000,
    };

    let resolveInflightList!: (res: {
      hostId: string;
      parentId: string;
      kind: "sidechat";
      epoch: string | null;
      items: RelatedThreadSummary[];
      nextCursor: string | null;
    }) => void;
    let listCallCount = 0;
    const list = vi.fn(
      () =>
        new Promise<{
          hostId: string;
          parentId: string;
          kind: "sidechat";
          epoch: string | null;
          items: RelatedThreadSummary[];
          nextCursor: string | null;
        }>((resolve) => {
          listCallCount += 1;
          if (listCallCount === 1) {
            resolveInflightList = resolve;
          } else {
            resolve({
              hostId: "local",
              parentId: "parent-1",
              kind: "sidechat",
              epoch: "epoch-1",
              items: [newItem, oldItem],
              nextCursor: null,
            });
          }
        }),
    );

    const store = new RelatedThreadsStore({
      list,
      read: vi.fn(),
      follow: () => () => {},
      createSideChat: vi.fn(async () => ({
        hostId: "local",
        parentId: "parent-1",
        childId: "side-new",
        kind: "sidechat" as const,
        epoch: "epoch-1",
        summary: newItem,
        contextMode: "fork" as const,
      })),
    });

    store.ensureLoaded("parent-1", "sidechat");
    const created = await store.createSideChat({ hostId: "local", parentId: "parent-1" });
    expect(created.childId).toBe("side-new");
    resolveInflightList({
      hostId: "local",
      parentId: "parent-1",
      kind: "sidechat",
      epoch: "epoch-1",
      items: [oldItem],
      nextCursor: null,
    });
    await Promise.resolve();
    expect(store.getCatalogSnapshot("parent-1", "sidechat").items.map((i) => i.childId)).toEqual([
      "side-new",
      "side-old",
    ]);

    const epoch2Item: RelatedThreadSummary = { ...newItem, childId: "side-epoch-2" };
    const store2 = new RelatedThreadsStore({
      list: vi.fn(async () => ({
        hostId: "local",
        parentId: "parent-1",
        kind: "sidechat" as const,
        epoch: "epoch-2",
        items: [epoch2Item],
        nextCursor: null,
      })),
      read: vi.fn(),
      follow: () => () => {},
      createSideChat: vi.fn(async () => ({
        hostId: "local",
        parentId: "parent-1",
        childId: "side-epoch-2",
        kind: "sidechat" as const,
        epoch: "epoch-2",
        summary: epoch2Item,
        contextMode: "fork" as const,
      })),
    });
    await store2.refreshCatalog("parent-1", "sidechat");
    const createdEpoch2 = await store2.createSideChat({ hostId: "local", parentId: "parent-1" });
    expect(createdEpoch2.epoch).toBe("epoch-2");
    expect(store2.getCatalogSnapshot("parent-1", "sidechat").items.map((i) => i.childId)).toEqual([
      "side-epoch-2",
    ]);

    store.dispose();
    store2.dispose();
  });

  it("does not overwrite a finished viewer snapshot back to running when sendSideChat resolves late", async () => {
    const target: RelatedThreadTarget = {
      hostId: "local",
      parentId: "parent-1",
      childId: "side-1",
      kind: "sidechat",
    };
    const completedSummary: RelatedThreadSummary = {
      ...target,
      title: "Fast reply",
      harnessId: "codex",
      harnessName: "Codex",
      status: "completed",
      updatedAt: 1_765_200_000_000,
    };
    let pushFrame!: (frame: RelatedThreadFollowFrame) => void;
    let resolveSend!: (res: {
      hostId: string;
      parentId: string;
      childId: string;
      turnId: string;
      accepted: true;
    }) => void;

    const store = new RelatedThreadsStore({
      list: vi.fn(),
      read: vi.fn(),
      follow: (_req, callbacks) => {
        pushFrame = callbacks.onFrame;
        return () => {};
      },
      sendSideChat: vi.fn(
        () =>
          new Promise((resolve) => {
            resolveSend = resolve;
          }),
      ),
    });

    const unsub = store.subscribeViewer(target, () => {});
    pushFrame({
      type: "snapshot",
      epoch: "epoch-1",
      summary: { ...completedSummary, status: "idle" },
      turns: [],
      nextCursor: null,
      hasOlder: false,
      liveSupported: true,
    });

    const sendPromise = store.sendSideChatMessage({
      hostId: "local",
      parentId: "parent-1",
      childId: "side-1",
      text: "Quick question",
    });

    pushFrame({
      type: "snapshot",
      epoch: "epoch-1",
      summary: completedSummary,
      turns: [{ id: "turn-fast", status: "completed", items: [] }],
      nextCursor: null,
      hasOlder: false,
      liveSupported: true,
    });

    resolveSend({
      hostId: "local",
      parentId: "parent-1",
      childId: "side-1",
      turnId: "turn-fast",
      accepted: true,
    });
    await sendPromise;

    expect(store.getViewerSnapshot(target).summary?.status).toBe("completed");
    unsub();
    store.dispose();
  });
});

describe("Independent Side Chat vs read-only Subagents tab navigation", () => {
  const sideChatTarget: RelatedThreadTarget = {
    hostId: "local",
    parentId: "parent-1",
    childId: "side-1",
    kind: "sidechat",
  };
  const subagentTarget: RelatedThreadTarget = {
    hostId: "local",
    parentId: "parent-1",
    childId: "sub-1",
    kind: "subagent",
  };

  it("resolves Side Chat tab nav states and ignores subagent targets", () => {
    expect(resolveSideChatNavState("sidebar://page/codexhost-side-chat", undefined)).toEqual({
      mode: "auto",
    });
    expect(resolveSideChatNavState("", { mode: "new" })).toEqual({ mode: "new" });
    expect(resolveSideChatNavState("", { mode: "list" })).toEqual({ mode: "list" });
    expect(resolveSideChatNavState("", { mode: "detail", target: sideChatTarget })).toEqual({
      mode: "detail",
      target: sideChatTarget,
    });
    expect(resolveSideChatNavState(relatedThreadAddress(sideChatTarget), undefined)).toEqual({
      mode: "detail",
      target: sideChatTarget,
    });
    expect(resolveSideChatNavState(relatedThreadAddress(subagentTarget), undefined)).toEqual({
      mode: "auto",
    });
    expect(resolveSideChatNavState("", { mode: "detail", target: subagentTarget })).toEqual({
      mode: "auto",
    });
  });

  it("keeps Subagents tab strictly read-only and scoped to subagent targets", () => {
    expect(resolveSubagentNavState("sidebar://page/relatedThread", undefined)).toEqual({
      mode: "list",
    });
    expect(resolveSubagentNavState("", { mode: "detail", target: subagentTarget })).toEqual({
      mode: "detail",
      target: subagentTarget,
    });
    expect(resolveSubagentNavState(relatedThreadAddress(subagentTarget), undefined)).toEqual({
      mode: "detail",
      target: subagentTarget,
    });
    expect(resolveSubagentNavState(relatedThreadAddress(sideChatTarget), undefined)).toEqual({
      mode: "list",
    });
    expect(resolveSubagentNavState("", { mode: "detail", target: sideChatTarget })).toEqual({
      mode: "list",
    });
  });

  it("queues in FIFO order, notifies, and guards stale clears for cross-pane Side Chat quotes", () => {
    const store = new RelatedThreadsStore({
      list: vi.fn(),
      read: vi.fn(),
      follow: () => () => {},
    });
    const listener = vi.fn();
    const unsubscribe = store.subscribePendingSideChatQuote("parent-1", listener);

    expect(store.getPendingSideChatQuote("parent-1")).toBeNull();
    store.enqueuePendingSideChatQuote("parent-1", {
      id: "q1",
      quote: { text: "First snippet", source: "Main chat" },
    });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.getPendingSideChatQuote("parent-1")?.id).toBe("q1");

    store.enqueuePendingSideChatQuote("parent-1", {
      id: "q2",
      quote: { text: "Second snippet", source: "Main chat" },
    });
    // Both quotes stay queued in FIFO order until consumed.
    expect(store.getPendingSideChatQuote("parent-1")?.id).toBe("q1");

    expect(store.claimPendingSideChatQuote("parent-1", "q1")).toBe(true);
    expect(store.getPendingSideChatQuote("parent-1")?.id).toBe("q2");

    // A second composer or stale retry must not claim an already-consumed id.
    expect(store.claimPendingSideChatQuote("parent-1", "q1")).toBe(false);
    expect(store.getPendingSideChatQuote("parent-1")?.id).toBe("q2");

    expect(store.claimPendingSideChatQuote("parent-1", "q2")).toBe(true);
    expect(store.getPendingSideChatQuote("parent-1")).toBeNull();

    unsubscribe();
    store.dispose();
  });
});
