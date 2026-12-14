// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  CodexAccountListResult,
  CodexAccountUsageResult,
  HarnessAccountInspectResult,
  HarnessAuthStatus,
  HarnessId,
} from "@codexhost/shared-contracts";

import {
  clearAccountsPageSnapshot,
  clearPausedAccountProbes,
} from "../../src/settings/accounts-cache.js";
import {
  createAccountsSettingsPage,
  type RendererCodexAccountClient,
} from "../../src/settings/accounts-page.js";
import {
  findVerticalScrollContainer,
  preserveAccountListScroll,
} from "../../src/settings/accounts-scroll-anchor.js";
import { rendererSettingsMessages } from "../../src/settings/localization.js";

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeRect(top: number, height: number): DOMRect {
  return {
    x: 0,
    y: top,
    top,
    left: 0,
    width: 600,
    height,
    right: 600,
    bottom: top + height,
    toJSON() {
      return {};
    },
  } as DOMRect;
}

interface LayoutModel {
  readonly containerTop: number;
  readonly clientHeight: number;
  readonly headerHeight: number;
  heightForRow(row: HTMLElement): number;
}

/**
 * Bind a deterministic vertical flow layout model onto a scroll container and
 * its `.settings-account-list__body` rows so jsdom accurately computes
 * `scrollHeight` and viewport-relative `getBoundingClientRect()` positions.
 */
function attachFlowLayout(
  container: HTMLElement,
  body: HTMLElement,
  model: LayoutModel,
): { readonly syncRects: () => void } {
  const computeTotalHeight = (): number => {
    let total = model.headerHeight;
    for (const row of body.querySelectorAll<HTMLElement>("[data-account-scroll-key]")) {
      total += model.heightForRow(row);
    }
    return Math.max(model.clientHeight, total);
  };

  Object.defineProperty(container, "clientHeight", {
    configurable: true,
    get: () => model.clientHeight,
  });
  Object.defineProperty(container, "scrollHeight", {
    configurable: true,
    get: () => computeTotalHeight(),
  });
  container.getBoundingClientRect = () => makeRect(model.containerTop, model.clientHeight);

  const syncRects = (): void => {
    let cursorY = model.headerHeight;
    for (const row of body.querySelectorAll<HTMLElement>("[data-account-scroll-key]")) {
      const topInDoc = cursorY;
      const height = model.heightForRow(row);
      row.getBoundingClientRect = () =>
        makeRect(model.containerTop + topInDoc - container.scrollTop, height);
      cursorY += height;
    }
  };

  const originalReplaceChildren = body.replaceChildren.bind(body);
  body.replaceChildren = (...nodes: (Node | string)[]) => {
    originalReplaceChildren(...nodes);
    syncRects();
  };

  syncRects();
  return { syncRects };
}

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = "";
  clearAccountsPageSnapshot(document);
  clearPausedAccountProbes(document);
});

describe("accounts page scroll anchor preservation", () => {
  it("locates an outer scroll container across ShadowRoot boundaries", () => {
    const outer = document.createElement("div");
    outer.style.overflowY = "auto";
    Object.defineProperty(outer, "clientHeight", { configurable: true, value: 400 });
    Object.defineProperty(outer, "scrollHeight", { configurable: true, value: 1200 });

    const host = document.createElement("div");
    outer.append(host);
    document.body.append(outer);

    const shadow = host.attachShadow({ mode: "open" });
    const settingsPage = document.createElement("div");
    settingsPage.style.overflowY = "visible";
    const list = document.createElement("div");
    settingsPage.append(list);
    shadow.append(settingsPage);

    expect(findVerticalScrollContainer(list)).toBe(outer);
  });

  it("keeps the viewed anchor row stationary when upper cards expand or insert across Shadow DOM refreshes", async () => {
    const outer = document.createElement("div");
    outer.style.overflowY = "auto";
    const host = document.createElement("div");
    outer.append(host);
    document.body.append(outer);

    const shadow = host.attachShadow({ mode: "open" });
    const settingsPage = document.createElement("div");
    settingsPage.style.overflowY = "visible";
    const content = document.createElement("div");
    settingsPage.append(content);
    shadow.append(settingsPage);

    const codexUsageDeferred = createDeferred<CodexAccountUsageResult>();
    const claudeInspectDeferred = createDeferred<HarnessAccountInspectResult>();
    const claudeAuthDeferred = createDeferred<HarnessAuthStatus>();

    const deepseekInspectResult: HarnessAccountInspectResult = {
      harnessId: "deepseek-harness" as HarnessId,
      harnessName: "DeepSeek",
      account: null,
      accounts: [
        {
          email: "ds-1@example.com",
          label: "ds-1@example.com",
          plan: "Pro",
          balance: { amount: 25, currency: "USD" },
        },
        {
          email: "ds-2@example.com",
          label: "ds-2@example.com",
          plan: "Pro",
          balance: { amount: 10, currency: "USD" },
        },
      ],
    };
    const piInspectResult: HarnessAccountInspectResult = {
      harnessId: "pi" as HarnessId,
      harnessName: "Pi",
      account: null,
      accounts: [
        {
          email: "pi-1@example.com",
          label: "pi-1@example.com",
          plan: "Pro",
          balance: { amount: 40, currency: "USD" },
        },
      ],
    };
    const opencodeInspectResult: HarnessAccountInspectResult = {
      harnessId: "opencode" as HarnessId,
      harnessName: "OpenCode",
      account: null,
      accounts: [
        {
          email: "oc-1@example.com",
          label: "oc-1@example.com",
          plan: "Pro",
          balance: { amount: 15, currency: "USD" },
        },
      ],
    };

    const client: RendererCodexAccountClient = {
      listCodexAccounts: async (): Promise<CodexAccountListResult> => ({
        version: 2,
        phase: "ready",
        revision: 1,
        instanceId: "inst-1",
        currentAccountId: "acct-codex-1",
        accounts: [
          {
            accountId: "acct-codex-1",
            label: "alice@example.com",
            email: "alice@example.com",
            planType: "team",
          },
        ],
      }),
      inspectCodexAccountUsage: () => codexUsageDeferred.promise,
      listHarnessAccountSources: async () => ({
        sources: [
          { harnessId: "claude-code" as HarnessId, harnessName: "Claude Code" },
          { harnessId: "deepseek-harness" as HarnessId, harnessName: "DeepSeek" },
          { harnessId: "opencode" as HarnessId, harnessName: "OpenCode" },
          { harnessId: "pi" as HarnessId, harnessName: "Pi" },
        ],
      }),
      inspectHarnessAccount: async ({ harnessId }) => {
        if (harnessId === "claude-code") return claudeInspectDeferred.promise;
        if (harnessId === "deepseek-harness") return deepseekInspectResult;
        if (harnessId === "opencode") return opencodeInspectResult;
        return piInspectResult;
      },
      harnessAuth: async ({ harnessId }) => {
        if (harnessId === "claude-code") return claudeAuthDeferred.promise;
        if (harnessId === "pi") {
          return {
            harnessId: "pi" as HarnessId,
            mode: "single-slot",
            authenticated: true,
            activeAccountId: "pi-slot-1",
            accounts: [
              {
                id: "pi-slot-1",
                label: "pi-1@example.com",
                email: "pi-1@example.com",
                plan: "Pro",
                authKind: "oauth",
                active: true,
              },
            ],
            methods: [{ id: "oauth", label: "OAuth", primitive: "browser-oauth" }],
          };
        }
        throw Object.assign(new Error("unsupported"), { code: -32078 });
      },
    };

    const controller = new AbortController();
    const page = createAccountsSettingsPage(rendererSettingsMessages("zh-CN"), () => client);
    const cleanup = page.mount({
      content,
      signal: controller.signal,
      runLatest: async (task, handlers) => {
        try {
          handlers.success(await task());
        } catch (error) {
          handlers.failure(error);
        }
      },
    });

    try {
      const body = content.querySelector<HTMLElement>(".settings-account-list__body")!;
      const layout = attachFlowLayout(outer, body, {
        containerTop: 40,
        clientHeight: 360,
        headerHeight: 160,
        heightForRow(row) {
          if (row.classList.contains("settings-account-group__head")) return 44;
          // Codex expands from 64px while loading to 184px once usage grid arrives.
          if (row.dataset.accountId === "acct-codex-1") {
            return row.querySelector(".settings-account-usage__meter") ? 184 : 64;
          }
          // Claude quota row is taller than balance rows.
          if (row.dataset.harnessId === "claude-code") return 140;
          return 120;
        },
      });

      await vi.waitFor(() => {
        expect(body.querySelector('[data-harness-id="pi"]')).toBeTruthy();
        expect(body.querySelector('[data-harness-id="opencode"]')).toBeTruthy();
      });
      layout.syncRects();

      // Scroll down to view OpenCode near the top of the viewport.
      outer.scrollTop = 300;
      layout.syncRects();

      const opencodeBefore = body.querySelector<HTMLElement>('[data-harness-id="opencode"]')!;
      const offsetBefore =
        opencodeBefore.getBoundingClientRect().top - outer.getBoundingClientRect().top;

      // 1) Codex usage resolves and expands above OpenCode (+120px).
      codexUsageDeferred.resolve({
        accountId: "acct-codex-1",
        usage: null,
        freshness: "live",
        observedAt: new Date().toISOString(),
        accountCredits: {
          usedPercent: 25,
          periodType: "five_hour",
          resetsAt: new Date(Date.now() + 3600_000).toISOString(),
          productUsage: [
            {
              product: "Weekly",
              periodType: "seven_day",
              usagePercent: 12,
              resetsAt: new Date(Date.now() + 86_400_000).toISOString(),
            },
          ],
        },
      });

      await vi.waitFor(() => {
        expect(
          body.querySelector('[data-account-id="acct-codex-1"] .settings-account-usage__meter'),
        ).toBeTruthy();
      });

      const opencodeAfterCodex = body.querySelector<HTMLElement>('[data-harness-id="opencode"]')!;
      expect(outer.scrollTop).toBe(420);
      expect(
        opencodeAfterCodex.getBoundingClientRect().top - outer.getBoundingClientRect().top,
      ).toBe(offsetBefore);

      // 2) Claude Code resolves with credits and inserts ABOVE OpenCode (+140px).
      claudeInspectDeferred.resolve({
        harnessId: "claude-code" as HarnessId,
        harnessName: "Claude Code",
        account: null,
        accounts: [
          {
            email: "claude@example.com",
            label: "claude@example.com",
            plan: "Max",
            credits: {
              usedPercent: 40,
              periodType: "five_hour",
              resetsAt: new Date(Date.now() + 3600_000).toISOString(),
            },
          },
        ],
      });
      claudeAuthDeferred.resolve({
        harnessId: "claude-code" as HarnessId,
        mode: "single-slot",
        authenticated: true,
        activeAccountId: "claude-slot-1",
        accounts: [
          {
            id: "claude-slot-1",
            label: "claude@example.com",
            email: "claude@example.com",
            plan: "Max",
            authKind: "oauth",
            active: true,
          },
        ],
        methods: [{ id: "oauth", label: "OAuth", primitive: "browser-oauth" }],
      });

      await vi.waitFor(() => {
        expect(body.querySelector('[data-harness-id="claude-code"]')).toBeTruthy();
      });

      const opencodeAfterClaude = body.querySelector<HTMLElement>('[data-harness-id="opencode"]')!;
      expect(outer.scrollTop).toBe(560);
      expect(
        opencodeAfterClaude.getBoundingClientRect().top - outer.getBoundingClientRect().top,
      ).toBe(offsetBefore);
    } finally {
      cleanup?.();
      controller.abort();
    }
  });

  it("matches an anchored row across telemetry-to-auth key transitions via fallback key", () => {
    const container = document.createElement("div");
    container.style.overflowY = "auto";
    const list = document.createElement("div");
    const body = document.createElement("div");
    list.append(body);
    container.append(list);
    document.body.append(container);

    Object.defineProperty(container, "clientHeight", { configurable: true, value: 300 });
    Object.defineProperty(container, "scrollHeight", { configurable: true, value: 900 });
    container.getBoundingClientRect = () => makeRect(0, 300);
    container.scrollTop = 260;

    const initialRow = document.createElement("article");
    initialRow.dataset.accountScrollKey = "harness:claude-code:row:alice@example.com";
    initialRow.getBoundingClientRect = () => makeRect(24, 100);
    body.append(initialRow);

    const restore = preserveAccountListScroll(list, body);

    // Replace body with a new upper row + the same account now carrying a slot ID primary key.
    const insertedAbove = document.createElement("article");
    insertedAbove.dataset.accountScrollKey = "codex:account:acct-1";
    insertedAbove.getBoundingClientRect = () => makeRect(24, 150);

    const upgradedRow = document.createElement("article");
    upgradedRow.dataset.accountScrollKey = "harness:claude-code:slot:slot-1";
    upgradedRow.dataset.accountScrollFallbackKey = "harness:claude-code:row:alice@example.com";
    upgradedRow.getBoundingClientRect = () => makeRect(174, 100);

    body.replaceChildren(insertedAbove, upgradedRow);
    restore();

    expect(container.scrollTop).toBe(410);
  });

  it("does not push scrollTop down when the user is at the top of the page", () => {
    const container = document.createElement("div");
    container.style.overflowY = "auto";
    const list = document.createElement("div");
    const body = document.createElement("div");
    list.append(body);
    container.append(list);
    document.body.append(container);

    Object.defineProperty(container, "clientHeight", { configurable: true, value: 300 });
    Object.defineProperty(container, "scrollHeight", { configurable: true, value: 900 });
    container.getBoundingClientRect = () => makeRect(0, 300);
    container.scrollTop = 0;

    const row = document.createElement("article");
    row.dataset.accountScrollKey = "harness:pi:row:pi@example.com";
    row.getBoundingClientRect = () => makeRect(80, 100);
    body.append(row);

    const restore = preserveAccountListScroll(list, body);

    const nextRow = document.createElement("article");
    nextRow.dataset.accountScrollKey = "harness:pi:row:pi@example.com";
    nextRow.getBoundingClientRect = () => makeRect(260, 100);
    body.replaceChildren(nextRow);
    restore();

    expect(container.scrollTop).toBe(0);
  });

  it("clamps to preserved scrollTop instead of resetting to 0 when the anchored row disappears", () => {
    const container = document.createElement("div");
    container.style.overflowY = "auto";
    const list = document.createElement("div");
    const body = document.createElement("div");
    list.append(body);
    container.append(list);
    document.body.append(container);

    Object.defineProperty(container, "clientHeight", { configurable: true, value: 300 });
    Object.defineProperty(container, "scrollHeight", { configurable: true, value: 800 });
    container.getBoundingClientRect = () => makeRect(0, 300);
    container.scrollTop = 420;

    const removedRow = document.createElement("article");
    removedRow.dataset.accountScrollKey = "harness:removed:row:gone@example.com";
    removedRow.getBoundingClientRect = () => makeRect(16, 100);
    body.append(removedRow);

    const restore = preserveAccountListScroll(list, body);

    // Simulate browser clamping scrollTop to 0 and list shrinking slightly (maxScrollTop = 380).
    Object.defineProperty(container, "scrollHeight", { configurable: true, value: 680 });
    container.scrollTop = 0;

    const remainingRow = document.createElement("article");
    remainingRow.dataset.accountScrollKey = "harness:other:row:keep@example.com";
    remainingRow.getBoundingClientRect = () => makeRect(16, 100);
    body.replaceChildren(remainingRow);
    restore();

    expect(container.scrollTop).toBe(380);
  });
});
