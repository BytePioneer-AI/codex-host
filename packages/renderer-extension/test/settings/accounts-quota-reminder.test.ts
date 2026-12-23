// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  renderExternalAccountRow,
  type UnifiedExternalAccountRow,
} from "../../src/settings/accounts-list.js";
import { createAccountsQuotaReminderController } from "../../src/settings/accounts-quota-reminder.js";
import {
  QUOTA_REMINDER_CHANGE_EVENT,
  QUOTA_REMINDER_THRESHOLD_STORAGE_KEY,
  type CodexAccountListResult,
  type CodexAccountUsageResult,
  type HarnessAuthParams,
  type HarnessAuthStatus,
  type HarnessId,
} from "@codexhost/shared-contracts";

import {
  clearAccountsPageSnapshot,
  clearPausedAccountProbes,
} from "../../src/settings/accounts-cache.js";
import {
  createAccountsSettingsPage,
  type RendererCodexAccountClient,
} from "../../src/settings/accounts-page.js";
import { rendererSettingsMessages } from "../../src/settings/localization.js";

const CODEX_ID = "codex" as HarnessId;
const ANTIGRAVITY_ID = "antigravity" as HarnessId;

async function flushMicrotasks(turns = 12): Promise<void> {
  for (let index = 0; index < turns; index += 1) {
    await Promise.resolve();
  }
}

function mountPage(client: RendererCodexAccountClient, locale: "zh-CN" | "en-US" = "zh-CN") {
  const messages = rendererSettingsMessages(locale);
  const page = createAccountsSettingsPage(messages, () => client);
  const content = document.createElement("div");
  document.body.append(content);
  const controller = new AbortController();
  const cleanup = page.mount({
    content,
    signal: controller.signal,
    runLatest: async (fn, callbacks) => {
      try {
        const value = await fn();
        if (!controller.signal.aborted) callbacks.success(value);
      } catch (error) {
        if (!controller.signal.aborted) callbacks.failure?.(error);
      }
    },
  });
  return {
    content,
    unmount: () => {
      controller.abort();
      if (typeof cleanup === "function") cleanup();
      content.remove();
    },
  };
}

describe("Accounts settings page low-quota reminder", () => {
  afterEach(() => {
    clearAccountsPageSnapshot(document);
    clearPausedAccountProbes(document);
    window.localStorage.clear();
  });

  it("alerts on coexisting accounts and observed telemetry, not inactive single slots by row position", () => {
    const credits = { usedPercent: 90, periodType: "weekly" as const };
    const row = (overrides: Partial<UnifiedExternalAccountRow>) =>
      renderExternalAccountRow(
        document,
        {
          key: "row",
          harnessId: ANTIGRAVITY_ID,
          harnessName: "Agent",
          displayName: "Account",
          plan: null,
          provider: null,
          isCurrent: false,
          cachedQuotaSummary: null,
          importLookupLabel: "Account",
          cachedCredits: credits,
          ...overrides,
        },
        rendererSettingsMessages("en-US"),
        {
          display: "remaining",
          hideEmails: false,
          busy: false,
          grouped: true,
          quotaReminderThreshold: 20,
        },
      );
    const auth = { harnessId: ANTIGRAVITY_ID, authenticated: true, accounts: [], methods: [] };
    expect(
      row({ authStatus: { ...auth, mode: "coexistence" }, isSecondarySlot: true }).querySelector(
        "[data-account-low-quota]",
      ),
    ).not.toBeNull();
    expect(
      row({
        authStatus: { ...auth, mode: "single-slot" },
        accountId: "standby",
        isSecondarySlot: false,
      }).querySelector("[data-account-low-quota]"),
    ).toBeNull();
    expect(
      row({
        telemetry: { harnessId: ANTIGRAVITY_ID, harnessName: "Agent", credits },
      }).querySelector("[data-account-low-quota]"),
    ).not.toBeNull();
  });

  it("broadcasts and accepts the in-memory threshold even when storage refuses writes", () => {
    window.localStorage.setItem(QUOTA_REMINDER_THRESHOLD_STORAGE_KEY, "20");
    const failedWrite = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("storage full");
    });
    const first = createAccountsQuotaReminderController(
      document,
      rendererSettingsMessages("en-US"),
      () => {},
    );
    const second = createAccountsQuotaReminderController(
      document,
      rendererSettingsMessages("en-US"),
      () => {},
    );
    try {
      first.control
        .querySelector<HTMLButtonElement>('[data-quota-reminder-threshold="0"]')!
        .click();
      expect(first.getThreshold()).toBe(0);
      expect(second.getThreshold()).toBe(0);
      expect(window.localStorage.getItem(QUOTA_REMINDER_THRESHOLD_STORAGE_KEY)).toBe("20");
    } finally {
      failedWrite.mockRestore();
      first.dispose();
      second.dispose();
    }
  });

  it("shows low-quota reminders from existing snapshots without extra RPCs and expands collapsed Codex standby slots", async () => {
    const harnessAuth = vi.fn(async (params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
      if (params.action === "status" && params.harnessId === CODEX_ID) {
        return {
          harnessId: CODEX_ID,
          mode: "single-slot",
          authenticated: true,
          activeAccountId: "codex-active",
          accounts: [
            {
              id: "codex-active",
              label: "alice@example.com",
              email: "alice@example.com",
              plan: "plus",
              authKind: "chatgpt",
              active: true,
              switchable: false,
            },
            {
              id: "codex-standby",
              label: "bob@example.com",
              email: "bob@example.com",
              plan: "team",
              authKind: "chatgpt",
              active: false,
              switchable: true,
            },
          ],
          methods: [],
        };
      }
      if (params.action === "status" && params.harnessId === ANTIGRAVITY_ID) {
        return {
          harnessId: ANTIGRAVITY_ID,
          mode: "single-slot",
          authenticated: true,
          activeAccountId: "ag-1",
          accounts: [
            {
              id: "ag-1",
              label: "primary@example.com",
              authKind: "oauth",
              active: true,
              switchable: false,
              cachedCredits: {
                productUsage: [
                  {
                    product: "Gemini Pro",
                    scope: { id: "gemini", label: "Gemini Pro" },
                    usagePercent: 30,
                    periodType: "five_hour",
                    resetsAt: "2026-12-18T12:00:00.000Z",
                  },
                  {
                    product: "Claude",
                    scope: { id: "claude", label: "Claude" },
                    usagePercent: 86,
                    periodType: "five_hour",
                    resetsAt: "2026-12-18T12:00:00.000Z",
                  },
                ],
              },
              cachedQuotaUpdatedAt: "2026-12-17T21:00:00.000Z",
            },
            {
              id: "ag-2",
              label: "backup@example.com",
              authKind: "oauth",
              active: false,
              switchable: true,
              cachedCredits: {
                productUsage: [
                  {
                    product: "Claude",
                    scope: { id: "claude", label: "Claude" },
                    usagePercent: 95,
                    periodType: "five_hour",
                  },
                ],
              },
            },
          ],
          methods: [
            {
              id: "browser-oauth",
              label: "Browser OAuth",
              primitive: "browser-oauth",
              supportsAddSlot: true,
              remoteSupported: true,
            },
          ],
        };
      }
      throw new Error(`unexpected auth call: ${params.harnessId} ${params.action}`);
    });

    const codexList: CodexAccountListResult = {
      version: 2,
      accounts: [
        {
          accountId: "acct-alice",
          label: "alice@example.com",
          email: "alice@example.com",
          planType: "plus",
        },
      ],
      currentAccountId: "acct-alice",
      phase: "ready",
      revision: 1,
      instanceId: "inst-1",
    };
    const codexUsage: CodexAccountUsageResult = {
      accountId: "acct-alice",
      freshness: "live",
      observedAt: "2026-12-18T00:00:00.000Z",
      accountCredits: {
        usedPercent: 88,
        periodType: "five_hour",
        resetsAt: "2026-12-18T05:00:00.000Z",
      },
    };
    const inspectCodexAccountUsage = vi.fn(async () => codexUsage);

    const mounted = mountPage({
      listHarnessPlugins: async () => ({
        plugins: [
          {
            id: ANTIGRAVITY_ID,
            name: "Antigravity CLI",
            version: "1.0.0",
            kind: "harness",
            source: "builtin",
            enabled: true,
            capabilities: {},
          },
        ],
      }),
      listCodexAccounts: async () => codexList,
      inspectCodexAccountUsage,
      listHarnessAccountSources: async () => ({
        sources: [{ harnessId: ANTIGRAVITY_ID, harnessName: "Antigravity CLI" }],
      }),
      inspectHarnessAccount: async () => ({
        harnessId: ANTIGRAVITY_ID,
        harnessName: "Antigravity CLI",
      }),
      harnessAuth,
    });

    await flushMicrotasks();

    const initialAuthCalls = harnessAuth.mock.calls.length;
    const initialUsageCalls = inspectCodexAccountUsage.mock.calls.length;

    // Default threshold is 20%: both active Codex (12% left) and active Antigravity Claude (14% left) alert.
    // Standby Antigravity slot (5% left) must NOT produce a low-quota alert banner.
    const banners = mounted.content.querySelectorAll<HTMLElement>(
      '[data-account-low-quota="true"]',
    );
    expect(banners.length).toBe(2);

    const codexGroup = mounted.content.querySelector<HTMLElement>('[data-harness-group="codex"]');
    const codexBanner = codexGroup?.querySelector<HTMLElement>('[data-account-low-quota="true"]');
    expect(codexBanner?.textContent).toContain("12%");
    expect(codexBanner?.textContent).toContain("不自动切号");

    const agGroup = mounted.content.querySelector<HTMLElement>(
      '[data-harness-group="antigravity"]',
    );
    const agBanners = agGroup?.querySelectorAll<HTMLElement>('[data-account-low-quota="true"]');
    expect(agBanners?.length).toBe(1);
    expect(agBanners?.[0]?.textContent).toContain("Claude");
    expect(agBanners?.[0]?.textContent).toContain("14%");

    // When Codex standby slots are collapsed, the alert banner offers an inline expand action with zero extra RPCs.
    codexGroup?.querySelector<HTMLButtonElement>('[data-codex-slots-toggle="true"]')?.click();
    const collapsedCodexGroup = mounted.content.querySelector<HTMLElement>(
      '[data-harness-group="codex"]',
    );
    expect(collapsedCodexGroup?.dataset.collapsed).toBe("true");
    const expandBtn = collapsedCodexGroup?.querySelector<HTMLButtonElement>(
      '[data-accounts-action="expand-standby-from-alert"]',
    );
    expect(expandBtn).toBeTruthy();
    expandBtn!.click();
    expect(
      mounted.content.querySelector<HTMLElement>('[data-harness-group="codex"]')?.dataset.collapsed,
    ).toBeUndefined();
    expect(harnessAuth).toHaveBeenCalledTimes(initialAuthCalls);
    expect(inspectCodexAccountUsage).toHaveBeenCalledTimes(initialUsageCalls);

    // Switching threshold to Off (0) hides all low-quota banners immediately without RPCs.
    mounted.content
      .querySelector<HTMLButtonElement>('[data-quota-reminder-threshold="0"]')!
      .click();
    expect(mounted.content.querySelectorAll('[data-account-low-quota="true"]').length).toBe(0);
    expect(window.localStorage.getItem(QUOTA_REMINDER_THRESHOLD_STORAGE_KEY)).toBe("0");

    // External update (e.g. from Web General Settings) resyncs via custom event.
    window.localStorage.setItem(QUOTA_REMINDER_THRESHOLD_STORAGE_KEY, "10");
    window.dispatchEvent(
      new CustomEvent(QUOTA_REMINDER_CHANGE_EVENT, { detail: { threshold: 10 } }),
    );
    // Neither 12% nor 14% is <= 10%.
    expect(mounted.content.querySelectorAll('[data-account-low-quota="true"]').length).toBe(0);

    window.localStorage.setItem(QUOTA_REMINDER_THRESHOLD_STORAGE_KEY, "30");
    window.dispatchEvent(
      new CustomEvent(QUOTA_REMINDER_CHANGE_EVENT, { detail: { threshold: 30 } }),
    );
    expect(mounted.content.querySelectorAll('[data-account-low-quota="true"]').length).toBe(2);
    expect(harnessAuth).toHaveBeenCalledTimes(initialAuthCalls);
    expect(inspectCodexAccountUsage).toHaveBeenCalledTimes(initialUsageCalls);

    mounted.unmount();
  });
});
