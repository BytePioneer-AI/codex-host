// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UiCardRecord } from "@codexhost/shared-contracts";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { ChatNodeStore, UseChat } from "@deepseek-ai/dsh-client-ui-chat/client";
import {
  ChatPendingCardDock,
  prioritizeOffscreenPendingCards,
  type ChatPendingCardDockRevealRequest,
} from "../src/client/ui-cards/PendingCardDock.tsx";
import { UiCardView } from "../src/client/ui-cards/UiCardView.tsx";
import {
  threadCardScopeKey,
  UiCardsStore,
  type UiCardsTransport,
} from "../src/client/ui-cards/ui-cards-store.ts";
import codexhostEn from "../src/client/locales/en.json";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Vitest 4.1.10 cannot convert jsdom 30.1 Blobs to Node Blobs (vitest-dev/vitest#11336).
function mockPreviewObjectUrls() {
  let id = 0;
  vi.spyOn(URL, "createObjectURL").mockImplementation(
    () => `blob:https://codexhost.local/preview-${String(++id)}`,
  );
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
}

function createTranslator() {
  const dict = codexhostEn as unknown as Record<string, string>;
  return ((key: string, params?: Record<string, string>) => {
    let text = dict[key] ?? key;
    if (params) {
      for (const [paramKey, paramValue] of Object.entries(params)) {
        text = text.replaceAll(`{${paramKey}}`, paramValue);
      }
    }
    return text;
  }) as unknown as Parameters<typeof ChatPendingCardDock>[0]["t"];
}

function makeDecideCard(
  cardId: string,
  overrides: {
    readonly threadId?: string;
    readonly title?: string;
    readonly status?: UiCardRecord["status"];
    readonly createdAt?: string;
    readonly updatedAt?: string;
    readonly selectedOptionId?: string;
    readonly dismissedReason?: string;
  } = {},
): UiCardRecord {
  const threadId = overrides.threadId ?? "session-1";
  const status = overrides.status ?? "pending";
  const createdAt = overrides.createdAt ?? "2026-04-01T00:00:00.000Z";
  const updatedAt = overrides.updatedAt ?? createdAt;
  return {
    cardId,
    version: 1,
    kind: "decide",
    interactionMode: "blocking",
    status,
    scope: { kind: "thread", threadId },
    createdAt,
    updatedAt,
    payload: {
      kind: "decide",
      title: overrides.title ?? `Card ${cardId}`,
      options: [
        {
          id: "opt-a",
          label: "Option A",
          summary: "Keep current structure",
          preview: { kind: "html", html: "<div>Option A details</div>" },
        },
        {
          id: "opt-b",
          label: "Option B",
          summary: "Compact header layout",
          recommended: true,
          preview: { kind: "html", html: "<div>Option B details</div>" },
        },
      ],
    },
    ...(status === "submitted"
      ? {
          submission: {
            kind: "decide",
            selectedOptionId: overrides.selectedOptionId ?? "opt-b",
          },
        }
      : {}),
    ...(status === "dismissed" && overrides.dismissedReason
      ? { dismissedReason: overrides.dismissedReason }
      : {}),
  };
}

function createFakeTransport(cards: UiCardRecord[]): {
  readonly transport: UiCardsTransport;
  readonly byId: Map<string, UiCardRecord>;
} {
  const byId = new Map<string, UiCardRecord>(cards.map((card) => [card.cardId, card]));
  const transport: UiCardsTransport = {
    list: vi.fn(async () => ({ cards: [...byId.values()] })),
    get: vi.fn(async (cardId: string) => ({ card: byId.get(cardId) ?? null })),
    submit: vi.fn(async (cardId, submission) => {
      const prev = byId.get(cardId);
      if (!prev) throw new Error(`Missing card ${cardId}`);
      const next: UiCardRecord = {
        ...prev,
        version: (prev.version ?? 1) + 1,
        status: "submitted",
        submission,
        updatedAt: "2026-04-01T00:05:00.000Z",
      };
      byId.set(cardId, next);
      return { card: next };
    }),
    dismiss: vi.fn(async (cardId, reason) => {
      const prev = byId.get(cardId);
      if (!prev) throw new Error(`Missing card ${cardId}`);
      const next: UiCardRecord = {
        ...prev,
        version: (prev.version ?? 1) + 1,
        status: "dismissed",
        ...(reason ? { dismissedReason: reason } : {}),
        updatedAt: "2026-04-01T00:05:00.000Z",
      };
      byId.set(cardId, next);
      return { card: next };
    }),
  };
  return { transport, byId };
}

function makeUseChat(loadedCardIds: readonly string[]): UseChat {
  const order = loadedCardIds.map((id, idx) => `node-${idx}-${id}`);
  const nodeMap = new Map<string, unknown>(
    loadedCardIds.map((cardId, idx) => [
      order[idx]!,
      {
        key: order[idx]!,
        kind: "ui-card",
        id: `ui-card:${cardId}`,
        target: "chat",
        anchorSeq: idx + 1,
        location: { kind: "unresolved" },
        visibility: "visible",
        data: { cardId, fallbackText: "", time: 1000 + idx },
      },
    ]),
  );
  const nodeStore = {
    get: (key: string) => nodeMap.get(key),
    values: () => [...nodeMap.values()],
  } as unknown as ChatNodeStore;
  const snapshot = {
    order,
    nodes: nodeStore,
  };
  return ((selector: (s: typeof snapshot) => unknown) => selector(snapshot)) as unknown as UseChat;
}

describe("prioritizeOffscreenPendingCards", () => {
  it("prefers the latest pending card in the currently loaded chat window", () => {
    const cards = [
      { cardId: "card-unloaded", title: "Old page card", scrollIntoView: undefined },
      { cardId: "card-early", title: "Loaded early", scrollIntoView: undefined },
      { cardId: "card-latest", title: "Loaded latest", scrollIntoView: undefined },
    ];
    const loadedIndex = new Map<string, number>([
      ["card-early", 4],
      ["card-latest", 18],
    ]);

    const prioritized = prioritizeOffscreenPendingCards(cards, loadedIndex);
    expect(prioritized.map((c) => c.cardId)).toEqual([
      "card-latest",
      "card-unloaded",
      "card-early",
    ]);
  });
});

describe("ChatPendingCardDock 1:1 locate flow", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    mockPreviewObjectUrls();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    if (!window.matchMedia) {
      Object.defineProperty(window, "matchMedia", {
        writable: true,
        value: vi.fn(() => ({
          matches: false,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        })),
      });
    }
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it("calls revealMessage for a virtualized-out card in the loaded window and prioritizes the latest loaded card", async () => {
    const cardUnloaded = makeDecideCard("card-unloaded", {
      title: "Older unloaded card",
      createdAt: "2026-04-01T00:01:00.000Z",
    });
    const cardEarly = makeDecideCard("card-early", {
      title: "Loaded early card",
      createdAt: "2026-04-01T00:02:00.000Z",
    });
    const cardLatest = makeDecideCard("card-latest", {
      title: "Loaded latest card",
      createdAt: "2026-04-01T00:03:00.000Z",
    });
    const { transport } = createFakeTransport([cardUnloaded, cardEarly, cardLatest]);
    const store = new UiCardsStore(transport);
    const revealCalls: ChatPendingCardDockRevealRequest[] = [];
    const sessionId = "session-1" as SessionId;

    await act(async () => {
      root.render(
        createElement(ChatPendingCardDock, {
          sessionId,
          useChat: makeUseChat(["card-early", "card-latest"]),
          useSession: (() => false) as never,
          useProjection: (() => undefined) as never,
          revealMessage: (req) => {
            revealCalls.push(req);
          },
          store,
          t: createTranslator(),
        } as Parameters<typeof ChatPendingCardDock>[0]),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const dockBtn = container.querySelector<HTMLButtonElement>(
      "[data-ui-cards-pending-dock] button",
    );
    expect(dockBtn).not.toBeNull();
    expect(dockBtn?.getAttribute("aria-label")).toContain("Loaded latest card");

    await act(async () => {
      dockBtn?.click();
    });

    expect(revealCalls).toEqual([
      {
        sessionId: "session-1",
        messageId: "ui-card:card-latest",
        query: "",
        snippet: "",
      },
    ]);
    // No fallback preview modal opened when revealMessage handled the locate.
    expect(document.querySelector("[data-summary-island-ui-card-preview]")).toBeNull();
    store.dispose();
  });

  it("opens fallback wide-stage modal when all pending cards are outside the loaded chat window", async () => {
    const cardOld = makeDecideCard("card-old-page", {
      title: "Historical pending card",
    });
    const { transport } = createFakeTransport([cardOld]);
    const store = new UiCardsStore(transport);
    const revealMessage = vi.fn();
    const sessionId = "session-1" as SessionId;

    await act(async () => {
      root.render(
        createElement(ChatPendingCardDock, {
          sessionId,
          useChat: makeUseChat([]),
          useSession: (() => false) as never,
          useProjection: (() => undefined) as never,
          revealMessage,
          store,
          t: createTranslator(),
        } as Parameters<typeof ChatPendingCardDock>[0]),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const dockBtn = container.querySelector<HTMLButtonElement>(
      "[data-ui-cards-pending-dock] button",
    );
    expect(dockBtn).not.toBeNull();

    await act(async () => {
      dockBtn?.click();
      await Promise.resolve();
    });

    expect(revealMessage).not.toHaveBeenCalled();
    const preview = document.querySelector('[data-summary-island-ui-card-preview="card-old-page"]');
    expect(preview).not.toBeNull();

    // Submitting inside the fallback modal closes the modal once resolved.
    await act(async () => {
      await store.submitCard("card-old-page", { kind: "decide", selectedOptionId: "opt-b" });
      await Promise.resolve();
    });
    expect(
      document.querySelector('[data-summary-island-ui-card-preview="card-old-page"]'),
    ).toBeNull();
    store.dispose();
  });
  it("invokes mounted reveal handler directly when target card is still in DOM", async () => {
    const cardMounted = makeDecideCard("card-mounted", { title: "Mounted pending card" });
    const { transport } = createFakeTransport([cardMounted]);
    const store = new UiCardsStore(transport);
    const scopeKey = threadCardScopeKey("session-1");
    const revealHandler = vi.fn();
    const unregisterReveal = store.registerCardReveal("card-mounted", revealHandler);
    const unregisterVis = store.registerCardVisibility("card-mounted", scopeKey, vi.fn(), false);
    const revealMessage = vi.fn();
    const sessionId = "session-1" as SessionId;

    await act(async () => {
      root.render(
        createElement(ChatPendingCardDock, {
          sessionId,
          useChat: makeUseChat(["card-mounted"]),
          useSession: (() => false) as never,
          useProjection: (() => undefined) as never,
          revealMessage,
          store,
          t: createTranslator(),
        } as Parameters<typeof ChatPendingCardDock>[0]),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const dockBtn = container.querySelector<HTMLButtonElement>(
      "[data-ui-cards-pending-dock] button",
    );
    expect(dockBtn).not.toBeNull();

    await act(async () => {
      dockBtn?.click();
    });

    expect(revealHandler).toHaveBeenCalledTimes(1);
    expect(revealMessage).not.toHaveBeenCalled();
    expect(document.querySelector("[data-summary-island-ui-card-preview]")).toBeNull();

    act(() => {
      unregisterVis();
      unregisterReveal();
    });
    store.dispose();
  });
});

describe("UiCardView collapse & reveal behavior", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    mockPreviewObjectUrls();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 1;
    });
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it("keeps submitted blocking cards expanded by default while collapsing dismissed cards", async () => {
    const submitted = makeDecideCard("card-submitted", {
      title: "Adopted layout",
      status: "submitted",
      selectedOptionId: "opt-b",
    });
    const dismissed = makeDecideCard("card-dismissed", {
      title: "Skipped layout",
      status: "dismissed",
    });
    const { transport } = createFakeTransport([submitted, dismissed]);
    const store = new UiCardsStore(transport);
    const t = createTranslator();

    await act(async () => {
      root.render(
        createElement(
          "div",
          null,
          createElement(UiCardView, {
            cardId: "card-submitted",
            threadId: "session-1",
            store,
            t,
          }),
          createElement(UiCardView, {
            cardId: "card-dismissed",
            threadId: "session-1",
            store,
            t,
          }),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const submittedEl = container.querySelector('[data-ui-card="card-submitted"]');
    expect(submittedEl?.getAttribute("data-ui-card-collapsed")).toBe("false");
    expect(submittedEl?.getAttribute("data-ui-card-status")).toBe("submitted");

    // Dismissed card defaults to collapsed and renders the quiet collapsed toggle after unmount delay.
    const dismissedEl = container.querySelector('[data-ui-card="card-dismissed"]');
    expect(dismissedEl?.getAttribute("data-ui-card-collapsed")).toBe("true");
    store.dispose();
  });

  it("stays expanded after pending -> submitted transition and expands + highlights on deferred reveal", async () => {
    const pending = makeDecideCard("card-live", { title: "Live decision", status: "pending" });
    const dismissed = makeDecideCard("card-hidden", {
      title: "Collapsed history card",
      status: "dismissed",
    });
    const { transport } = createFakeTransport([pending, dismissed]);
    const store = new UiCardsStore(transport);
    const t = createTranslator();
    const scopeKey = threadCardScopeKey("session-1");

    await act(async () => {
      root.render(
        createElement(UiCardView, {
          cardId: "card-live",
          threadId: "session-1",
          store,
          t,
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      await store.submitCard("card-live", { kind: "decide", selectedOptionId: "opt-b" });
      await Promise.resolve();
    });

    const liveEl = container.querySelector('[data-ui-card="card-live"]');
    expect(liveEl?.getAttribute("data-ui-card-status")).toBe("submitted");
    expect(liveEl?.getAttribute("data-ui-card-collapsed")).toBe("false");

    // Simulate jumping via scopeLocator to a virtualized-out dismissed card before it mounts.
    const unregister = store.registerScopeLocator(scopeKey, () => true);
    expect(store.revealCard(scopeKey, "card-hidden")).toBe(true);

    await act(async () => {
      root.render(
        createElement(UiCardView, {
          cardId: "card-hidden",
          threadId: "session-1",
          store,
          t,
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const revealedEl = container.querySelector('[data-ui-card="card-hidden"]');
    expect(revealedEl?.getAttribute("data-ui-card-collapsed")).toBe("false");
    expect(revealedEl?.getAttribute("data-ui-card-highlight")).toBe("true");

    unregister();
    store.dispose();
  });
});
