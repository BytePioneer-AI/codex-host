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

function makeHtmlCard(
  cardId: string,
  overrides: {
    readonly threadId?: string;
    readonly title?: string;
    readonly interactionMode?: "blocking" | "passive";
    readonly status?: UiCardRecord["status"];
  } = {},
): UiCardRecord {
  const threadId = overrides.threadId ?? "session-1";
  const interactionMode = overrides.interactionMode ?? "blocking";
  const status = overrides.status ?? "pending";
  return {
    cardId,
    version: 1,
    kind: "html",
    interactionMode,
    status,
    scope: { kind: "thread", threadId },
    createdAt: "2026-04-01T00:00:00.000Z",
    updatedAt: "2026-04-01T00:00:00.000Z",
    payload: {
      kind: "html",
      title: overrides.title ?? `HTML Card ${cardId}`,
      interactionMode,
      html: "<div><button id='submit'>Submit</button></div>",
    },
    ...(status === "submitted"
      ? {
          submission: {
            kind: "html",
            value: { ok: true },
            summary: "Submitted",
          },
        }
      : {}),
  };
}

function makeSpecCard(
  cardId: string,
  overrides: {
    readonly threadId?: string;
    readonly title?: string;
    readonly interactionMode?: "blocking" | "passive";
    readonly status?: UiCardRecord["status"];
  } = {},
): UiCardRecord {
  const threadId = overrides.threadId ?? "session-1";
  const interactionMode = overrides.interactionMode ?? "blocking";
  const status = overrides.status ?? "pending";
  return {
    cardId,
    version: 1,
    kind: "spec",
    interactionMode,
    status,
    scope: { kind: "thread", threadId },
    createdAt: "2026-04-01T00:00:00.000Z",
    updatedAt: "2026-04-01T00:00:00.000Z",
    payload: {
      kind: "spec",
      title: overrides.title ?? `Spec Card ${cardId}`,
      interactionMode,
      nodes: [
        {
          type: "input",
          stateKey: "name",
          label: "Name",
        },
      ],
    },
  };
}

describe("UiCardView host cancel button for blocking HTML cards", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    mockPreviewObjectUrls();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: vi.fn(() => ({
        matches: false,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it("renders host cancel button for inline blocking pending HTML cards and dismisses on click", async () => {
    const htmlPending = makeHtmlCard("html-blocking-pending", {
      title: "Interactive Gallery",
      interactionMode: "blocking",
      status: "pending",
    });
    const { transport } = createFakeTransport([htmlPending]);
    const store = new UiCardsStore(transport);
    const t = createTranslator();

    await act(async () => {
      root.render(
        createElement(UiCardView, {
          cardId: "html-blocking-pending",
          threadId: "session-1",
          store,
          t,
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const cancelBtn = container.querySelector<HTMLButtonElement>("[data-ui-card-cancel]");
    expect(cancelBtn).not.toBeNull();
    expect(cancelBtn?.textContent).toBe("Cancel");
    expect(cancelBtn?.disabled).toBe(false);

    await act(async () => {
      cancelBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(transport.dismiss).toHaveBeenCalledTimes(1);
    expect(transport.dismiss).toHaveBeenCalledWith("html-blocking-pending", undefined, {
      hostId: undefined,
    });
    const cardEl = container.querySelector('[data-ui-card="html-blocking-pending"]');
    expect(cardEl?.getAttribute("data-ui-card-status")).toBe("dismissed");
    expect(cardEl?.getAttribute("data-ui-card-collapsed")).toBe("true");
    expect(container.querySelector("[data-ui-card-cancel]")).toBeNull();
    store.dispose();
  });

  it("does not render host cancel button for passive, submitted, or dismissed HTML cards", async () => {
    const passiveCard = makeHtmlCard("html-passive", {
      interactionMode: "passive",
      status: "pending",
    });
    const submittedCard = makeHtmlCard("html-submitted", {
      interactionMode: "blocking",
      status: "submitted",
    });
    const dismissedCard = makeHtmlCard("html-dismissed", {
      interactionMode: "blocking",
      status: "dismissed",
    });
    const { transport } = createFakeTransport([passiveCard, submittedCard, dismissedCard]);
    const store = new UiCardsStore(transport);
    const t = createTranslator();

    await act(async () => {
      root.render(
        createElement(
          "div",
          null,
          createElement(UiCardView, { cardId: "html-passive", threadId: "session-1", store, t }),
          createElement(UiCardView, { cardId: "html-submitted", threadId: "session-1", store, t }),
          createElement(UiCardView, { cardId: "html-dismissed", threadId: "session-1", store, t }),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelectorAll("[data-ui-card-cancel]").length).toBe(0);
    store.dispose();
  });

  it("disables cancel button and blocks duplicate dismiss calls while submitting", async () => {
    const htmlPending = makeHtmlCard("html-slow-dismiss", {
      interactionMode: "blocking",
      status: "pending",
    });
    let resolveDismiss!: (value: { card: UiCardRecord }) => void;
    const { transport } = createFakeTransport([htmlPending]);
    transport.dismiss = vi.fn(
      () =>
        new Promise<{ card: UiCardRecord }>((resolve) => {
          resolveDismiss = resolve;
        }),
    );
    const store = new UiCardsStore(transport);
    const t = createTranslator();

    await act(async () => {
      root.render(
        createElement(UiCardView, {
          cardId: "html-slow-dismiss",
          threadId: "session-1",
          store,
          t,
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const cancelBtn = container.querySelector<HTMLButtonElement>("[data-ui-card-cancel]");
    expect(cancelBtn).not.toBeNull();

    await act(async () => {
      cancelBtn?.click();
      await Promise.resolve();
    });

    expect(cancelBtn?.disabled).toBe(true);
    await act(async () => {
      cancelBtn?.click();
      await Promise.resolve();
    });

    expect(transport.dismiss).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveDismiss({
        card: { ...htmlPending, version: 2, status: "dismissed" },
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector("[data-ui-card-cancel]")).toBeNull();
    store.dispose();
  });

  it("does not render a second host cancel button on decide or spec cards", async () => {
    const decideCard = makeDecideCard("decide-pending", { status: "pending" });
    const specCard = makeSpecCard("spec-pending", {
      interactionMode: "blocking",
      status: "pending",
    });
    const { transport } = createFakeTransport([decideCard, specCard]);
    const store = new UiCardsStore(transport);
    const t = createTranslator();

    await act(async () => {
      root.render(
        createElement(
          "div",
          null,
          createElement(UiCardView, { cardId: "decide-pending", threadId: "session-1", store, t }),
          createElement(UiCardView, { cardId: "spec-pending", threadId: "session-1", store, t }),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelectorAll("[data-ui-card-cancel]").length).toBe(0);
    // Each card keeps its own single built-in Ignore button inside its body.
    const decideWrapper = container.querySelector('[data-ui-card-wrapper="decide-pending"]');
    const specWrapper = container.querySelector('[data-ui-card-wrapper="spec-pending"]');
    const decideDismissBtns = [...(decideWrapper?.querySelectorAll("button") ?? [])].filter(
      (btn) => btn.textContent?.trim() === "Ignore" || btn.textContent?.trim() === "Cancel",
    );
    const specDismissBtns = [...(specWrapper?.querySelectorAll("button") ?? [])].filter(
      (btn) => btn.textContent?.trim() === "Ignore" || btn.textContent?.trim() === "Cancel",
    );
    expect(decideDismissBtns).toHaveLength(1);
    expect(specDismissBtns).toHaveLength(1);
    store.dispose();
  });

  it("supports cancelling a blocking HTML card inside Wide Stage while keeping close button non-destructive", async () => {
    const htmlPending = makeHtmlCard("html-stage-cancel", {
      title: "Wide Gallery",
      interactionMode: "blocking",
      status: "pending",
    });
    const { transport } = createFakeTransport([htmlPending]);
    const store = new UiCardsStore(transport);
    const t = createTranslator();

    await act(async () => {
      root.render(
        createElement(UiCardView, {
          cardId: "html-stage-cancel",
          threadId: "session-1",
          store,
          t,
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const expandBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Fullscreen view"]',
    );
    expect(expandBtn).not.toBeNull();

    // Open Wide Stage Modal
    await act(async () => {
      expandBtn?.click();
      await Promise.resolve();
    });

    const stageCloseBtn = document.querySelector<HTMLButtonElement>(
      '[role="dialog"] button[aria-label="Close"]',
    );
    const stageCancelBtn = document.querySelector<HTMLButtonElement>("[data-ui-card-stage-cancel]");
    expect(stageCloseBtn).not.toBeNull();
    expect(stageCancelBtn).not.toBeNull();
    expect(stageCancelBtn?.textContent).toBe("Cancel");

    // Clicking the modal close (×) button closes the stage without dismissing the card.
    await act(async () => {
      stageCloseBtn?.click();
      await Promise.resolve();
    });
    expect(transport.dismiss).not.toHaveBeenCalled();

    // Re-open Wide Stage and click the host Cancel button to dismiss the card and close the stage.
    await act(async () => {
      expandBtn?.click();
      await Promise.resolve();
    });
    const reopenCancelBtn = document.querySelector<HTMLButtonElement>(
      "[data-ui-card-stage-cancel]",
    );
    expect(reopenCancelBtn).not.toBeNull();

    await act(async () => {
      reopenCancelBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(transport.dismiss).toHaveBeenCalledTimes(1);
    expect(transport.dismiss).toHaveBeenCalledWith("html-stage-cancel", undefined, {
      hostId: undefined,
    });
    const cardEl = container.querySelector('[data-ui-card="html-stage-cancel"]');
    expect(cardEl?.getAttribute("data-ui-card-status")).toBe("dismissed");
    expect(cardEl?.getAttribute("data-ui-card-collapsed")).toBe("true");
    store.dispose();
  });
});
