// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CODEX_STANDBY_AUTH_EXPIRED_SUMMARY,
  HARNESS_AUTH_EXTERNAL_CLIENT_CONFLICT_CODE,
  type CodexAccountListResult,
  type CodexAccountUsageResult,
  type HarnessAuthParams,
  type HarnessAuthStatus,
  type HarnessId,
} from "@codexhost/shared-contracts";

import {
  clearAccountsPageSnapshot,
  writeAccountsPageSnapshot,
  clearPausedAccountProbes,
  codexAccountProbeKey,
  writePausedAccountProbes,
} from "../../src/settings/accounts-cache.js";
import { openAccountSwitcherPopover } from "../../src/settings/accounts-auth-overlays.js";
import {
  createAccountsSettingsPage,
  type AccountsSettingsPageOptions,
  type RendererCodexAccountClient,
} from "../../src/settings/accounts-page.js";
import { mountDeviceQuota } from "../../src/settings/device-quota.js";
import { mountHarnessAuthPanel } from "../../src/settings/harness-auth.js";
import { rendererSettingsMessages } from "../../src/settings/localization.js";

const CODEX_ID = "codex" as HarnessId;
const CLAUDE_ID = "claude-code" as HarnessId;

const CODEX_METHODS: HarnessAuthStatus["methods"] = [
  {
    id: "chatgpt-browser",
    label: "ChatGPT (Browser OAuth)",
    primitive: "browser-oauth",
    supportsAddSlot: true,
    remoteSupported: true,
  },
  {
    id: "chatgpt-device-code",
    label: "ChatGPT (Device Code)",
    primitive: "device-code",
    supportsAddSlot: true,
    remoteSupported: true,
  },
  {
    id: "api-key",
    label: "OpenAI API Key",
    primitive: "secret-form",
    supportsAddSlot: true,
    remoteSupported: true,
    fields: [{ id: "apiKey", label: "API Key", type: "secret", required: true }],
  },
];

function createCodexMultiSlotStatus(overrides: Partial<HarnessAuthStatus> = {}): HarnessAuthStatus {
  return {
    harnessId: CODEX_ID,
    mode: "single-slot",
    authenticated: true,
    activeAccountId: "chatgpt-alice",
    accounts: [
      {
        id: "chatgpt-alice",
        label: "alice@example.com",
        email: "alice@example.com",
        plan: "team",
        provider: "openai",
        authKind: "chatgpt",
        active: true,
        removable: true,
        switchable: false,
      },
      {
        id: "chatgpt-bob",
        label: "bob@example.com",
        email: "bob@example.com",
        plan: "plus",
        provider: "openai",
        authKind: "chatgpt",
        active: false,
        removable: true,
        switchable: true,
        cachedCredits: {
          usedPercent: 42,
          periodType: "five_hour",
          resetsAt: new Date(Date.now() + 3600_000).toISOString(),
          productUsage: [
            {
              product: "Weekly",
              periodType: "seven_day",
              usagePercent: 18,
              resetsAt: new Date(Date.now() + 86_400_000).toISOString(),
            },
          ],
        },
        cachedQuotaUpdatedAt: "2026-12-14T10:15:00.000Z",
      },
    ],
    methods: CODEX_METHODS,
    ...overrides,
  };
}

function createLiveCodexList(
  email = "alice@example.com",
  planType: "team" | "plus" | "pro" = "team",
  accountId = "acct-alice",
): CodexAccountListResult {
  return {
    version: 2,
    accounts: [{ accountId, label: email, email, planType }],
    currentAccountId: accountId,
    phase: "ready",
    revision: 1,
    instanceId: "host-codex-1",
  };
}

function createLiveCodexUsage(): CodexAccountUsageResult {
  return {
    accountId: "acct-alice",
    usage: null,
    freshness: "live",
    observedAt: "2026-12-14T11:00:00.000Z",
    accountCredits: {
      usedPercent: 25,
      periodType: "five_hour",
      resetsAt: new Date(Date.now() + 7200_000).toISOString(),
      productUsage: [
        {
          product: "Weekly",
          periodType: "seven_day",
          usagePercent: 10,
          resetsAt: new Date(Date.now() + 172_800_000).toISOString(),
        },
      ],
      resetCredits: {
        availableCount: 2,
        nextExpiresAt: new Date(Date.now() + 5 * 86_400_000).toISOString(),
        expiresAt: [
          new Date(Date.now() + 5 * 86_400_000).toISOString(),
          new Date(Date.now() + 18 * 86_400_000).toISOString(),
        ],
      },
    },
  };
}

function mountPage(
  client: RendererCodexAccountClient,
  options?: {
    locale?: "zh-CN" | "en";
    pageOptions?: AccountsSettingsPageOptions;
    pausedCodexId?: string;
    cachedCodex?: CodexAccountListResult;
    diagnosticsAgents?: readonly { agent: "claude-code"; availability: "ready"; error: null }[];
  },
) {
  clearAccountsPageSnapshot(document);
  clearPausedAccountProbes(document);
  if (options?.cachedCodex)
    writeAccountsPageSnapshot(document, { codex: options.cachedCodex, settled: { codex: true } });
  if (options?.pausedCodexId)
    writePausedAccountProbes(document, new Set([codexAccountProbeKey(options.pausedCodexId)]));
  const content = document.createElement("div");
  document.body.append(content);
  const controller = new AbortController();
  const page = createAccountsSettingsPage(
    rendererSettingsMessages(options?.locale ?? "zh-CN"),
    () => client,
    options?.diagnosticsAgents
      ? () => ({
          snapshot: () => ({
            adapter: { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
            hosts: [
              {
                hostId: "local",
                active: true,
                agents: options.diagnosticsAgents!,
              },
            ],
          }),
          refresh: async () => undefined,
          subscribe: () => () => undefined,
        })
      : () => null,
    options?.pageOptions,
  );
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
  return {
    content,
    dispose() {
      cleanup?.();
      controller.abort();
      content.remove();
      clearAccountsPageSnapshot(document);
      clearPausedAccountProbes(document);
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Codex multi-account settings page UI", () => {
  it("includes paired quotas in the account list by default and keeps matching Codex controls", async () => {
    let signedIn = true;
    const subscriptionKey = "a".repeat(64);
    const credits = { periodType: "seven_day", usedPercent: 16 };
    const mounted = mountPage(
      {
        listCodexAccounts: async () => createLiveCodexList(),
        inspectCodexAccountUsage: async () => createLiveCodexUsage(),
        consumeCodexResetCredit: async () => ({ outcome: "reset", freshness: "live" }),
      },
      {
        pageOptions: {
          mountDeviceQuota: mountDeviceQuota(rendererSettingsMessages("zh-CN"), async () =>
            signedIn
              ? [
                  {
                    deviceId: "peer",
                    name: "Workstation",
                    state: "ready",
                    localCodexMatch: subscriptionKey,
                    rows: [
                      { harnessId: CODEX_ID, harnessName: "Codex", credits, subscriptionKey },
                      { harnessId: CLAUDE_ID, harnessName: "Claude Code", credits },
                    ],
                  },
                ]
              : [],
          ),
        },
      },
    );
    try {
      const { content } = mounted;
      await vi.waitFor(() => expect(content.textContent).toContain("Workstation"));
      expect(content.querySelector(".settings-account-header button")).toBeNull();
      expect(content.querySelectorAll(".settings-account-row")).toHaveLength(2);
      const current = content.querySelector('[data-account-id="acct-alice"]');
      expect(current?.textContent).toContain("本机 · Workstation");
      expect(current?.textContent).toContain("75%");
      expect(content.querySelector('[data-harness-id="claude-code"]')?.textContent).toContain(
        "84%",
      );
      const search = content.querySelector<HTMLInputElement>('input[type="search"]')!;
      search.value = "Claude";
      search.dispatchEvent(new Event("input"));
      expect(content.querySelectorAll(".settings-account-row")).toHaveLength(1);
      expect(content.textContent).toContain("Workstation");
      signedIn = false;
      window.dispatchEvent(new CustomEvent("codexhost:account-auth-updated"));
      expect(content.textContent).not.toContain("Workstation");
      search.value = "";
      search.dispatchEvent(new Event("input"));
      expect(content.querySelectorAll(".settings-account-row")).toHaveLength(1);
      expect(content.textContent).toContain("alice@example.com");
    } finally {
      mounted.dispose();
    }
  });

  it("keeps a peer subscription separate when the page still shows a cached Codex account", async () => {
    const cached = createLiveCodexList("alice@example.com", "plus", "current");
    const subscriptionKey = "b".repeat(64);
    const mounted = mountPage(
      { listCodexAccounts: async () => createLiveCodexList("bob@example.com", "plus", "current") },
      {
        cachedCodex: cached,
        pageOptions: {
          mountDeviceQuota: mountDeviceQuota(rendererSettingsMessages("zh-CN"), async (_, args) => {
            // The local Host and peer now use Bob. Only a request bound to Alice prevents a match.
            const expected = args.expectedLocalCodex as { email?: string } | undefined;
            return [
              {
                deviceId: "peer",
                name: "Workstation",
                state: "ready",
                localCodexMatch:
                  expected?.email === "alice@example.com" ? undefined : subscriptionKey,
                rows: [
                  {
                    harnessId: CODEX_ID,
                    harnessName: "Codex",
                    subscriptionKey,
                    credits: { periodType: "seven_day", usedPercent: 16 },
                  },
                ],
              },
            ];
          }),
        },
      },
    );
    try {
      const { content } = mounted;
      await vi.waitFor(() => expect(content.textContent).toContain("Workstation"));
      expect(content.textContent).toContain("alice@example.com");
      expect(content.querySelectorAll(".settings-account-row")).toHaveLength(2);
      expect(content.querySelector('[data-account-id="current"]')?.textContent).not.toContain(
        "Workstation",
      );
    } finally {
      mounted.dispose();
    }
  });

  it("drops the previous reading when another Codex identity reuses the current ID", async () => {
    let account = createLiveCodexList("alice@example.com", "plus", "current");
    let publish!: (next: CodexAccountListResult) => void;
    const mounted = mountPage({
      listCodexAccounts: async () => account,
      subscribeCodexAccounts(listener) {
        publish = listener;
        return () => {};
      },
      inspectCodexAccountUsage: async ({ accountId }) => ({
        ...createLiveCodexUsage(),
        accountId,
        accountCredits: {
          periodType: "five_hour",
          usedPercent: account.accounts[0]?.email === "alice@example.com" ? 25 : 58,
        },
      }),
    });
    try {
      const row = () => mounted.content.querySelector('[data-account-id="current"]')?.textContent;
      await vi.waitFor(() => expect(row()).toContain("75%"));
      account = { ...createLiveCodexList("bob@example.com", "plus", "current"), revision: 2 };
      publish(account);
      expect(row()).not.toContain("75%");
      await vi.waitFor(() => expect(row()).toContain("42%"));
    } finally {
      mounted.dispose();
    }
  });

  it("rechecks the live Codex identity before polling quota or refreshing manually", async () => {
    const alice = createLiveCodexList("alice@example.com", "plus", "current");
    let live: CodexAccountListResult | undefined = alice;
    let usedPercent = 25;
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const mounted = mountPage(
      {
        listCodexAccounts: async () => alice,
        refreshCodexAccounts: async () => {
          if (!live) throw new Error("Identity unavailable");
          return live;
        },
        inspectCodexAccountUsage: async ({ accountId, refresh }) => ({
          ...createLiveCodexUsage(),
          accountId,
          accountCredits: { periodType: "five_hour", usedPercent: refresh ? usedPercent : 25 },
        }),
      },
      {
        pageOptions: {
          mountDeviceQuota: mountDeviceQuota(rendererSettingsMessages("zh-CN"), async () =>
            live ? [] : [{ deviceId: "peer", name: "Workstation", state: "offline", rows: [] }],
          ),
        },
      },
    );
    try {
      const row = () => mounted.content.querySelector('[data-account-id="current"]')?.textContent;
      await vi.waitFor(() => expect(row()).toContain("75%"));
      live = createLiveCodexList("bob@example.com", "plus", "current");
      usedPercent = 58;
      await vi.advanceTimersByTimeAsync(12 * 60_000);
      expect(row()).toContain("42%");
      expect.soft(row()).toContain("bob@example.com");

      live = undefined;
      usedPercent = 90;
      mounted.content.querySelector<HTMLButtonElement>('button[aria-label="刷新额度"]')!.click();
      await vi.advanceTimersByTimeAsync(0);
      expect(mounted.content.textContent).toContain("Workstation");
      expect(row()).toContain("42%");
      expect(row()).not.toContain("10%");
    } finally {
      mounted.dispose();
      vi.useRealTimers();
    }
  });

  it.each(["error", "empty", "filtered"])(
    "keeps matching peer quota visible when the local reading is %s",
    async (state) => {
      const subscriptionKey = "c".repeat(64);
      const mounted = mountPage(
        {
          listCodexAccounts: async () => createLiveCodexList("alice@example.com", "pro"),
          inspectCodexAccountUsage: async () => {
            if (state === "error") throw new Error("Local account unavailable");
            return {
              ...createLiveCodexUsage(),
              accountCredits:
                state === "empty" ? undefined : { periodType: "five_hour", usedPercent: 25 },
            };
          },
        },
        {
          pageOptions: {
            mountDeviceQuota: mountDeviceQuota(rendererSettingsMessages("zh-CN"), async () => [
              {
                deviceId: "peer",
                name: "Workstation",
                state: "ready",
                localCodexMatch: subscriptionKey,
                rows: [
                  {
                    harnessId: CODEX_ID,
                    harnessName: "Codex",
                    subscriptionKey,
                    credits: { periodType: "seven_day", usedPercent: 16 },
                  },
                ],
              },
            ]),
          },
        },
      );
      try {
        const { content } = mounted;
        await vi.waitFor(() => expect(content.textContent).toContain("Workstation"));
        expect(content.querySelectorAll(".settings-account-row")).toHaveLength(2);
        expect(content.textContent).toContain("84%");
        expect(content.querySelector('[data-account-id="acct-alice"]')?.textContent).not.toContain(
          "Workstation",
        );
      } finally {
        mounted.dispose();
      }
    },
  );

  it("uses the new account's probe preference for device matching after a switch", async () => {
    let switchAccount!: (next: CodexAccountListResult) => void;
    let matchLocalCodex: unknown;
    let expectedLocalCodex: unknown;
    const mounted = mountPage(
      {
        listCodexAccounts: async () => createLiveCodexList(),
        inspectCodexAccountUsage: async ({ accountId }) => ({
          ...createLiveCodexUsage(),
          accountId,
        }),
        subscribeCodexAccounts(listener) {
          switchAccount = listener;
          return () => {};
        },
      },
      {
        pausedCodexId: "acct-alice",
        pageOptions: {
          mountDeviceQuota: mountDeviceQuota(rendererSettingsMessages("zh-CN"), async (_, args) => {
            matchLocalCodex = args.matchLocalCodex;
            expectedLocalCodex = args.expectedLocalCodex;
            return [];
          }),
        },
      },
    );
    try {
      const { content } = mounted;
      await vi.waitFor(() =>
        expect(content.querySelector('[data-account-id="acct-alice"]')).toBeTruthy(),
      );
      expect(matchLocalCodex).toBe(false);
      switchAccount({ ...createLiveCodexList("bob@example.com", "plus", "acct-bob"), revision: 2 });
      expect(matchLocalCodex).toBe(true);
      expect(expectedLocalCodex).toEqual({
        accountId: "acct-bob",
        email: "bob@example.com",
        planType: "plus",
      });
      switchAccount({ ...createLiveCodexList(), revision: 3 });
      expect(matchLocalCodex).toBe(false);
      expect(expectedLocalCodex).toBeUndefined();
    } finally {
      mounted.dispose();
    }
  });

  it("renders active Codex row with live quota, reset credits, and Pi import alongside cached standby slot without probing standby", async () => {
    const inspectCodexAccountUsage = vi.fn(async () => createLiveCodexUsage());
    const harnessAuth = vi.fn(async (params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
      if (params.harnessId === CODEX_ID && params.action === "status") {
        return createCodexMultiSlotStatus();
      }
      throw Object.assign(new Error("unsupported"), { code: -32078 });
    });

    const mounted = mountPage({
      listCodexAccounts: async () => createLiveCodexList(),
      inspectCodexAccountUsage,
      consumeCodexResetCredit: vi.fn(async () => ({
        outcome: "reset" as const,
        freshness: "live" as const,
        observedAt: "2026-12-14T11:05:00.000Z",
      })),
      credentialImports: async () => ({
        sources: [
          {
            id: "codex-alice",
            harnessId: CODEX_ID,
            provider: "openai-codex" as const,
            label: "alice@example.com",
          },
        ],
        targets: [
          {
            harnessId: "pi" as HarnessId,
            providers: ["openai-codex" as const],
            imports: [],
            otherLogins: [],
          },
        ],
      }),
      harnessAuth,
    });

    try {
      await vi.waitFor(() => {
        expect(mounted.content.querySelector('[data-harness-group="codex"]')).toBeTruthy();
        expect(mounted.content.querySelector('[data-account-slot-id="chatgpt-bob"]')).toBeTruthy();
      });

      const activeRow = mounted.content.querySelector<HTMLElement>(
        '.settings-account-slot[data-active="true"]',
      );
      expect(activeRow).toBeTruthy();
      expect(activeRow!.textContent).toContain("alice@example.com");
      expect(activeRow!.textContent).toContain("Team");
      expect(activeRow!.querySelector(".settings-account-reset-summary")).toBeTruthy();
      expect(activeRow!.querySelector(".settings-account-pi-import")).toBeTruthy();

      const standbyRow = mounted.content.querySelector<HTMLElement>(
        '[data-account-slot-id="chatgpt-bob"]',
      );
      expect(standbyRow).toBeTruthy();
      expect(standbyRow!.textContent).toContain("bob@example.com");
      expect(standbyRow!.textContent).toContain("Plus");
      expect(standbyRow!.querySelector('[data-freshness="cached"]')).toBeTruthy();
      expect(
        standbyRow!.querySelector(
          '[data-accounts-switch-harness="codex"][data-accounts-switch-slot="chatgpt-bob"]',
        ),
      ).toBeTruthy();
      expect(standbyRow!.querySelector('[data-accounts-remove-slot="chatgpt-bob"]')).toBeTruthy();
      // File-backed ChatGPT standby Codex slot exposes a per-slot on-demand refresh button,
      // while never probing standby automatically on initial mount.
      expect(
        standbyRow!.querySelector(
          '[data-accounts-refresh-harness="codex"][data-accounts-refresh-slot="chatgpt-bob"]',
        ),
      ).toBeTruthy();
      expect(inspectCodexAccountUsage).toHaveBeenCalledTimes(1);
      expect(inspectCodexAccountUsage).toHaveBeenCalledWith({ accountId: "acct-alice" });
      expect(harnessAuth).toHaveBeenCalledWith({ harnessId: CODEX_ID, action: "status" });
      expect(harnessAuth).not.toHaveBeenCalledWith(
        expect.objectContaining({ harnessId: CODEX_ID, action: "status", refresh: true }),
      );

      // Collapse hides both account rows; expanding restores both.
      const collapseToggle = mounted.content.querySelector<HTMLButtonElement>(
        '[data-account-focus="codex:group:toggle"]',
      );
      expect(collapseToggle?.getAttribute("aria-expanded")).toBe("true");
      collapseToggle!.click();
      expect(mounted.content.querySelector('[data-account-slot-id="chatgpt-bob"]')).toBeNull();
      expect(
        mounted.content.querySelector('.settings-account-slot[data-active="true"]'),
      ).toBeNull();

      mounted.content
        .querySelector<HTMLButtonElement>('[data-account-focus="codex:group:toggle"]')!
        .click();
      expect(mounted.content.querySelector('[data-account-slot-id="chatgpt-bob"]')).toBeTruthy();
      expect(
        mounted.content.querySelector('.settings-account-slot[data-active="true"]'),
      ).toBeTruthy();
    } finally {
      mounted.dispose();
    }
  });

  it("places Codex first in Add Account dialog and passes addAsNewSlot: true when active Codex exists", async () => {
    const harnessAuth = vi.fn(async (params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
      if (params.harnessId === CODEX_ID) {
        if (params.action === "loginStart") {
          return createCodexMultiSlotStatus({
            activeLogin: {
              loginId: "codex-login-1",
              methodId: params.methodId,
              primitive:
                params.methodId === "chatgpt-device-code" ? "device-code" : "browser-oauth",
              state: "waiting",
              ...(params.methodId === "chatgpt-device-code"
                ? {
                    userCode: "ABCD-1234",
                    verificationUri: "https://auth.openai.com/codex/device",
                  }
                : {
                    verificationUri:
                      "https://auth.openai.com/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback",
                    canSubmitCallback: true,
                  }),
            },
          });
        }
        return createCodexMultiSlotStatus();
      }
      if (params.harnessId === CLAUDE_ID) {
        return {
          harnessId: CLAUDE_ID,
          mode: "single-slot",
          authenticated: false,
          accounts: [],
          methods: [{ id: "oauth", label: "Claude OAuth", primitive: "browser-oauth" }],
        };
      }
      throw Object.assign(new Error("unsupported"), { code: -32078 });
    });

    const mounted = mountPage(
      {
        listCodexAccounts: async () => createLiveCodexList(),
        listHarnessAccounts: async () => ({ accounts: [] }),
        harnessAuth,
      },
      { diagnosticsAgents: [{ agent: "claude-code", availability: "ready", error: null }] },
    );

    try {
      await vi.waitFor(() => {
        const addBtn = mounted.content.querySelector<HTMLButtonElement>(
          '[data-accounts-action="add-account"]',
        );
        expect(addBtn && !addBtn.hidden).toBe(true);
      });

      mounted.content
        .querySelector<HTMLButtonElement>('[data-accounts-action="add-account"]')!
        .click();

      const pickerItems = [
        ...mounted.content.querySelectorAll<HTMLButtonElement>("[data-accounts-picker-harness]"),
      ];
      expect(pickerItems.map((el) => el.dataset.accountsPickerHarness)).toEqual([
        "codex",
        "claude-code",
      ]);

      pickerItems[0]!.click();
      await vi.waitFor(() => {
        expect(
          mounted.content.querySelector<HTMLButtonElement>(
            '[data-harness-auth-action="start-login"]',
          ),
        ).toBeTruthy();
      });

      const methodTabs = [
        ...mounted.content.querySelectorAll<HTMLButtonElement>("[data-harness-auth-method-tab]"),
      ];
      expect(methodTabs.map((el) => el.dataset.harnessAuthMethodTab)).toEqual([
        "chatgpt-browser",
        "chatgpt-device-code",
        "api-key",
      ]);
      expect(methodTabs[0]?.getAttribute("aria-selected")).toBe("true");

      mounted.content
        .querySelector<HTMLButtonElement>('[data-harness-auth-action="start-login"]')!
        .click();

      await vi.waitFor(() => {
        expect(harnessAuth).toHaveBeenCalledWith({
          harnessId: CODEX_ID,
          action: "loginStart",
          methodId: "chatgpt-browser",
          addAsNewSlot: true,
        });
      });
    } finally {
      mounted.dispose();
    }
  });

  it("switches Codex account and fires onCodexLiveAccountMutated once; standby removal and external switch do not fire it", async () => {
    const onCodexLiveAccountMutated = vi.fn();
    let codexStatus = createCodexMultiSlotStatus();
    let claudeStatus: HarnessAuthStatus = {
      harnessId: CLAUDE_ID,
      mode: "single-slot",
      authenticated: true,
      activeAccountId: "cc-1",
      accounts: [
        {
          id: "cc-1",
          label: "one@claude.test",
          authKind: "oauth",
          active: true,
          switchable: false,
        },
        {
          id: "cc-2",
          label: "two@claude.test",
          authKind: "oauth",
          active: false,
          switchable: true,
        },
      ],
      methods: [{ id: "oauth", label: "Claude OAuth", primitive: "browser-oauth" }],
    };

    const harnessAuth = vi.fn(async (params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
      if (params.harnessId === CODEX_ID) {
        if (params.action === "logout" && params.accountId === "chatgpt-bob") {
          codexStatus = createCodexMultiSlotStatus({
            accounts: [codexStatus.accounts[0]!],
          });
          return codexStatus;
        }
        if (params.action === "switchAccount" && params.accountId === "chatgpt-bob") {
          codexStatus = createCodexMultiSlotStatus({
            activeAccountId: "chatgpt-bob",
            interruptedTurnCount: 2,
            accounts: [
              { ...codexStatus.accounts[0]!, active: false, switchable: true },
              { ...codexStatus.accounts[1]!, active: true, switchable: false },
            ],
          });
          return codexStatus;
        }
        return codexStatus;
      }
      if (params.harnessId === CLAUDE_ID) {
        if (params.action === "switchAccount" && params.accountId === "cc-2") {
          claudeStatus = {
            ...claudeStatus,
            activeAccountId: "cc-2",
            accounts: [
              { ...claudeStatus.accounts[0]!, active: false, switchable: true },
              { ...claudeStatus.accounts[1]!, active: true, switchable: false },
            ],
          };
        }
        return claudeStatus;
      }
      throw Object.assign(new Error("unsupported"), { code: -32078 });
    });

    const mounted = mountPage(
      {
        listCodexAccounts: async () => createLiveCodexList(),
        listHarnessAccounts: async () => ({ accounts: [] }),
        harnessAuth,
      },
      {
        pageOptions: { onCodexLiveAccountMutated },
        diagnosticsAgents: [{ agent: "claude-code", availability: "ready", error: null }],
      },
    );

    try {
      await vi.waitFor(() => {
        expect(
          mounted.content.querySelector(
            '[data-accounts-switch-harness="codex"][data-accounts-switch-slot="chatgpt-bob"]',
          ),
        ).toBeTruthy();
        expect(
          mounted.content.querySelector(
            '[data-accounts-switch-harness="claude-code"][data-accounts-switch-slot="cc-2"]',
          ),
        ).toBeTruthy();
      });

      // 1. External Harness switch must NOT trigger Codex reload callback.
      mounted.content
        .querySelector<HTMLButtonElement>(
          '[data-accounts-switch-harness="claude-code"][data-accounts-switch-slot="cc-2"]',
        )!
        .click();
      await vi.waitFor(() => {
        expect(harnessAuth).toHaveBeenCalledWith({
          harnessId: CLAUDE_ID,
          action: "switchAccount",
          accountId: "cc-2",
        });
      });
      expect(onCodexLiveAccountMutated).not.toHaveBeenCalled();

      // 2. Switching Codex live account DOES trigger callback once and reports interrupted turns.
      mounted.content
        .querySelector<HTMLButtonElement>(
          '[data-accounts-switch-harness="codex"][data-accounts-switch-slot="chatgpt-bob"]',
        )!
        .click();
      await vi.waitFor(() => {
        expect(onCodexLiveAccountMutated).toHaveBeenCalledTimes(1);
      });
      expect(harnessAuth).toHaveBeenCalledWith({
        harnessId: CODEX_ID,
        action: "switchAccount",
        accountId: "chatgpt-bob",
      });
      expect(mounted.content.querySelector(".settings-account-status")?.textContent).toContain("2");
    } finally {
      mounted.dispose();
    }

    // 3. Removing a standby Codex slot must NOT trigger onCodexLiveAccountMutated.
    const onReloadAfterStandbyRemove = vi.fn();
    let standbyStatus = createCodexMultiSlotStatus();
    const removeHarnessAuth = vi.fn(
      async (params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
        if (params.harnessId !== CODEX_ID) {
          throw Object.assign(new Error("unsupported"), { code: -32078 });
        }
        if (params.action === "logout" && params.accountId === "chatgpt-bob") {
          standbyStatus = createCodexMultiSlotStatus({
            accounts: [standbyStatus.accounts[0]!],
          });
        }
        return standbyStatus;
      },
    );

    const mounted2 = mountPage(
      {
        listCodexAccounts: async () => createLiveCodexList(),
        harnessAuth: removeHarnessAuth,
      },
      { pageOptions: { onCodexLiveAccountMutated: onReloadAfterStandbyRemove } },
    );

    try {
      await vi.waitFor(() => {
        expect(
          mounted2.content.querySelector('[data-accounts-remove-slot="chatgpt-bob"]'),
        ).toBeTruthy();
      });
      mounted2.content
        .querySelector<HTMLButtonElement>('[data-accounts-remove-slot="chatgpt-bob"]')!
        .click();
      mounted2.content
        .querySelector<HTMLButtonElement>('[data-accounts-remove-confirm="chatgpt-bob"]')!
        .click();
      await vi.waitFor(() => {
        expect(removeHarnessAuth).toHaveBeenCalledWith({
          harnessId: CODEX_ID,
          action: "logout",
          accountId: "chatgpt-bob",
        });
      });
      expect(onReloadAfterStandbyRemove).not.toHaveBeenCalled();
    } finally {
      mounted2.dispose();
    }
  });

  it("shows conflict confirmation on -32089 and retries Codex switch with force: true", async () => {
    const onCodexLiveAccountMutated = vi.fn();
    const status = createCodexMultiSlotStatus();
    const switchedStatus = createCodexMultiSlotStatus({
      activeAccountId: "chatgpt-bob",
      accounts: [
        { ...status.accounts[0]!, active: false, switchable: true },
        { ...status.accounts[1]!, active: true, switchable: false },
      ],
    });
    const harnessAuth = vi.fn(async (params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
      if (params.harnessId !== CODEX_ID) {
        throw Object.assign(new Error("unsupported"), { code: -32078 });
      }
      if (params.action === "switchAccount") {
        if (!params.force) {
          throw Object.assign(new Error("External Codex process active"), {
            code: HARNESS_AUTH_EXTERNAL_CLIENT_CONFLICT_CODE,
          });
        }
        return switchedStatus;
      }
      return status;
    });

    const mounted = mountPage(
      {
        listCodexAccounts: async () => createLiveCodexList(),
        harnessAuth,
      },
      { pageOptions: { onCodexLiveAccountMutated } },
    );

    try {
      await vi.waitFor(() => {
        expect(
          mounted.content.querySelector(
            '[data-accounts-switch-harness="codex"][data-accounts-switch-slot="chatgpt-bob"]',
          ),
        ).toBeTruthy();
      });

      mounted.content
        .querySelector<HTMLButtonElement>(
          '[data-accounts-switch-harness="codex"][data-accounts-switch-slot="chatgpt-bob"]',
        )!
        .click();

      await vi.waitFor(() => {
        const banner = mounted.content.querySelector<HTMLElement>(
          ".settings-account-conflict-banner",
        );
        expect(banner && !banner.hidden).toBe(true);
      });
      expect(onCodexLiveAccountMutated).not.toHaveBeenCalled();

      mounted.content
        .querySelector<HTMLButtonElement>('[data-accounts-force-action="switchAccount"]')!
        .click();

      await vi.waitFor(() => {
        expect(harnessAuth).toHaveBeenCalledWith({
          harnessId: CODEX_ID,
          action: "switchAccount",
          accountId: "chatgpt-bob",
          force: true,
        });
      });
      expect(onCodexLiveAccountMutated).toHaveBeenCalledTimes(1);
    } finally {
      mounted.dispose();
    }
  });

  it("degrades silently to read-only single Codex row when Host returns -32078", async () => {
    const harnessAuth = vi.fn(async (): Promise<HarnessAuthStatus> => {
      throw Object.assign(new Error("Codex auth unavailable over SSH"), { code: -32078 });
    });

    const mounted = mountPage({
      listCodexAccounts: async () => createLiveCodexList(),
      inspectCodexAccountUsage: async () => createLiveCodexUsage(),
      harnessAuth,
    });

    try {
      await vi.waitFor(() => {
        expect(
          mounted.content.querySelector('.settings-account-row[data-account-id="acct-alice"]'),
        ).toBeTruthy();
      });
      expect(mounted.content.querySelector(".settings-account-status")?.textContent).toBe("");
      expect(mounted.content.querySelector('[data-harness-group="codex"]')).toBeNull();
      expect(mounted.content.querySelector('[data-accounts-overflow-trigger="codex"]')).toBeNull();
      const addBtn = mounted.content.querySelector<HTMLButtonElement>(
        '[data-accounts-action="add-account"]',
      );
      expect(addBtn?.hidden).toBe(true);
    } finally {
      mounted.dispose();
    }
  });

  it("masks both active and standby Codex slot emails when hideEmails privacy toggle is enabled", async () => {
    const mounted = mountPage({
      listCodexAccounts: async () => createLiveCodexList("alice@example.com"),
      inspectCodexAccountUsage: async () => createLiveCodexUsage(),
      harnessAuth: async (params) => {
        if (params.harnessId === CODEX_ID) return createCodexMultiSlotStatus();
        throw Object.assign(new Error("unsupported"), { code: -32078 });
      },
    });

    try {
      await vi.waitFor(() => {
        expect(mounted.content.querySelector('[data-account-slot-id="chatgpt-bob"]')).toBeTruthy();
      });

      mounted.content.querySelector<HTMLButtonElement>(".settings-account-privacy-toggle")!.click();

      const activeEmail = mounted.content.querySelector(
        '.settings-account-slot[data-active="true"] .settings-account-email',
      )?.textContent;
      const standbyEmail = mounted.content.querySelector(
        '[data-account-slot-id="chatgpt-bob"] .settings-account-email',
      )?.textContent;

      expect(activeEmail).toBe("al****ce@example.com");
      expect(standbyEmail).toBe("b****b@example.com");
      expect(mounted.content.textContent).not.toContain("alice@example.com");
      expect(mounted.content.textContent).not.toContain("bob@example.com");
    } finally {
      mounted.dispose();
    }
  });

  it("allows switching back to a saved standby Codex slot when no live Codex account is signed in, and renders store-mode notice without breaking active row", async () => {
    const switchedTo = vi.fn();
    const signedOutWithSlots: HarnessAuthStatus = {
      harnessId: CODEX_ID,
      mode: "single-slot",
      authenticated: false,
      accounts: [
        {
          id: "chatgpt-bob",
          label: "bob@example.com",
          email: "bob@example.com",
          plan: "plus",
          authKind: "chatgpt",
          active: false,
          removable: true,
          switchable: true,
        },
      ],
      methods: CODEX_METHODS,
    };

    const mounted = mountPage({
      listCodexAccounts: async () => ({
        version: 2,
        accounts: [],
        currentAccountId: null,
        phase: "ready",
        revision: 1,
        instanceId: "host-signed-out",
      }),
      harnessAuth: async (params) => {
        if (params.harnessId !== CODEX_ID) {
          throw Object.assign(new Error("unsupported"), { code: -32078 });
        }
        if (params.action === "switchAccount") {
          switchedTo(params.accountId);
          return {
            ...signedOutWithSlots,
            authenticated: true,
            activeAccountId: params.accountId,
            accounts: [{ ...signedOutWithSlots.accounts[0]!, active: true, switchable: false }],
          };
        }
        return signedOutWithSlots;
      },
    });

    try {
      await vi.waitFor(() => {
        expect(
          mounted.content.querySelector(
            '[data-accounts-switch-harness="codex"][data-accounts-switch-slot="chatgpt-bob"]',
          ),
        ).toBeTruthy();
      });
      expect(
        mounted.content.querySelector('[data-accounts-remove-slot="chatgpt-bob"]'),
      ).toBeTruthy();

      mounted.content
        .querySelector<HTMLButtonElement>(
          '[data-accounts-switch-harness="codex"][data-accounts-switch-slot="chatgpt-bob"]',
        )!
        .click();
      await vi.waitFor(() => {
        expect(switchedTo).toHaveBeenCalledWith("chatgpt-bob");
      });
    } finally {
      mounted.dispose();
    }

    // Non-file store mode notice keeps live read-only Codex row, reset credits, and Pi import intact.
    const keyringMounted = mountPage({
      listCodexAccounts: async () => createLiveCodexList(),
      inspectCodexAccountUsage: async () => createLiveCodexUsage(),
      harnessAuth: async (params) => {
        if (params.harnessId !== CODEX_ID) {
          throw Object.assign(new Error("unsupported"), { code: -32078 });
        }
        return {
          harnessId: CODEX_ID,
          mode: "single-slot",
          authenticated: true,
          accounts: [],
          methods: CODEX_METHODS,
          error:
            'Codex credential storage is configured as "keyring" in config.toml. Set cli_auth_credentials_store = "file" in config.toml to enable multi-account switching.',
        };
      },
    });

    try {
      await vi.waitFor(() => {
        expect(
          keyringMounted.content.querySelector('[data-codex-auth-notice="true"]'),
        ).toBeTruthy();
      });
      const notice = keyringMounted.content.querySelector('[data-codex-auth-notice="true"]');
      expect(notice?.textContent).toContain("keyring");
      expect(notice?.textContent).toContain('cli_auth_credentials_store = "file"');
      expect(keyringMounted.content.querySelector(".settings-account-reset-summary")).toBeTruthy();
    } finally {
      keyringMounted.dispose();
    }
  });

  it("still triggers onCodexLiveAccountMutated when the page unmounts before Codex switchAccount resolves", async () => {
    const onCodexLiveAccountMutated = vi.fn();
    const listCodexAccounts = vi.fn(async () => createLiveCodexList());
    const switchDeferred = Promise.withResolvers<HarnessAuthStatus>();
    const initialStatus = createCodexMultiSlotStatus();
    const switchedStatus = createCodexMultiSlotStatus({
      activeAccountId: "chatgpt-bob",
      accounts: [
        { ...initialStatus.accounts[0]!, active: false, switchable: true },
        { ...initialStatus.accounts[1]!, active: true, switchable: false },
      ],
    });

    const harnessAuth = vi.fn(async (params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
      if (params.harnessId !== CODEX_ID) {
        throw Object.assign(new Error("unsupported"), { code: -32078 });
      }
      if (params.action === "switchAccount") {
        return switchDeferred.promise;
      }
      return initialStatus;
    });

    const mounted = mountPage(
      {
        listCodexAccounts,
        harnessAuth,
      },
      { pageOptions: { onCodexLiveAccountMutated } },
    );

    try {
      await vi.waitFor(() => {
        expect(
          mounted.content.querySelector(
            '[data-accounts-switch-harness="codex"][data-accounts-switch-slot="chatgpt-bob"]',
          ),
        ).toBeTruthy();
      });

      const listCallsBeforeSwitch = listCodexAccounts.mock.calls.length;
      mounted.content
        .querySelector<HTMLButtonElement>(
          '[data-accounts-switch-harness="codex"][data-accounts-switch-slot="chatgpt-bob"]',
        )!
        .click();

      await vi.waitFor(() => {
        expect(harnessAuth).toHaveBeenCalledWith({
          harnessId: CODEX_ID,
          action: "switchAccount",
          accountId: "chatgpt-bob",
        });
      });
      expect(onCodexLiveAccountMutated).not.toHaveBeenCalled();

      expect(
        mounted.content.querySelector('[data-accounts-switch-slot="chatgpt-bob"]')?.textContent,
      ).toBe(rendererSettingsMessages("zh-CN").harnessAuth.switching);
      expect(
        mounted.content.querySelector('[data-accounts-refresh-slot][data-loading="true"]'),
      ).toBeNull();

      // Unmount (abort signal + detach DOM) while switchAccount RPC is still in flight.
      mounted.dispose();

      // Resolving after unmount must still fire onCodexLiveAccountMutated without reloading the unmounted page.
      switchDeferred.resolve(switchedStatus);
      await vi.waitFor(() => {
        expect(onCodexLiveAccountMutated).toHaveBeenCalledTimes(1);
      });
      expect(listCodexAccounts).toHaveBeenCalledTimes(listCallsBeforeSwitch);
    } finally {
      mounted.dispose();
    }
  });

  it("renders monthly window, coexisting Credits balance, single-slot/global refresh, and 401 hint preserving cached quota", async () => {
    const authStatus: HarnessAuthStatus = createCodexMultiSlotStatus({
      accounts: [
        {
          id: "chatgpt-alice",
          label: "alice@example.com",
          email: "alice@example.com",
          plan: "team",
          provider: "openai",
          authKind: "chatgpt",
          active: true,
          removable: true,
          switchable: false,
        },
        {
          id: "chatgpt-free",
          label: "free@example.com",
          email: "free@example.com",
          plan: "free",
          provider: "openai",
          authKind: "chatgpt",
          active: false,
          removable: true,
          switchable: true,
          cachedCredits: {
            usedPercent: 0,
            periodType: "monthly",
            resetsAt: "2026-12-23T12:00:00.000Z",
            creditBalance: { balance: 62103.09905 },
          },
          cachedQuotaUpdatedAt: "2026-12-15T09:00:00.000Z",
          cachedQuotaSummary: CODEX_STANDBY_AUTH_EXPIRED_SUMMARY,
        },
        {
          id: "apikey-standby",
          label: "API Key (…9999)",
          provider: "openai",
          authKind: "api-key",
          active: false,
          removable: true,
          switchable: true,
        },
      ],
    });
    const harnessAuth = vi.fn(async (params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
      if (params.harnessId === CODEX_ID) return authStatus;
      throw Object.assign(new Error("unsupported"), { code: -32078 });
    });

    const mounted = mountPage({
      listCodexAccounts: async () => createLiveCodexList(),
      inspectCodexAccountUsage: async () => ({
        accountId: "acct-alice",
        usage: null,
        accountCredits: {
          usedPercent: 10,
          periodType: "five_hour",
          resetsAt: "2026-12-15T15:00:00.000Z",
          creditBalance: { unlimited: true },
        },
        freshness: "live",
        observedAt: "2026-12-15T10:00:00.000Z",
      }),
      harnessAuth,
    });

    try {
      await vi.waitFor(() => {
        expect(mounted.content.querySelector('[data-account-slot-id="chatgpt-free"]')).toBeTruthy();
      });

      const activeRow = mounted.content.querySelector<HTMLElement>(
        '.settings-account-slot[data-active="true"]',
      );
      expect(
        activeRow!.querySelector('[data-account-credit-balance="true"]')?.textContent,
      ).toContain("无限额度");

      const freeRow = mounted.content.querySelector<HTMLElement>(
        '[data-account-slot-id="chatgpt-free"]',
      );
      expect(freeRow!.textContent).toContain("月额度");
      expect(freeRow!.querySelector('[data-account-credit-balance="true"]')?.textContent).toContain(
        "62,104",
      );
      expect(freeRow!.querySelector('[data-codex-standby-expired="true"]')?.textContent).toContain(
        "凭证已过期，切换后刷新",
      );

      // API Key standby slot does not show per-slot refresh button.
      const apiKeyRow = mounted.content.querySelector<HTMLElement>(
        '[data-account-slot-id="apikey-standby"]',
      );
      expect(apiKeyRow!.querySelector("[data-accounts-refresh-slot]")).toBeNull();

      // Clicking single-slot refresh triggers on-demand status refresh for that slot.
      freeRow!
        .querySelector<HTMLButtonElement>('[data-accounts-refresh-slot="chatgpt-free"]')!
        .click();
      for (const button of mounted.content.querySelectorAll("[data-accounts-switch-slot]")) {
        expect(button.textContent).toBe(rendererSettingsMessages("zh-CN").harnessAuth.switchAction);
      }
      await vi.waitFor(() => {
        expect(harnessAuth).toHaveBeenCalledWith({
          harnessId: CODEX_ID,
          action: "status",
          refresh: true,
          accountId: "chatgpt-free",
        });
      });

      await vi.waitFor(() => {
        const row = mounted.content.querySelector('[data-account-slot-id="chatgpt-free"]');
        expect(row?.textContent).toContain("刷新失败 · 凭证已过期");
        expect(row?.textContent).toContain("上次结果");
      });

      // Clicking global toolbar refresh triggers Codex standby refresh with refresh: true.
      const globalRefreshBtn = mounted.content.querySelector<HTMLButtonElement>(
        'button[aria-label="刷新额度"]',
      );
      expect(globalRefreshBtn).toBeTruthy();
      globalRefreshBtn!.click();
      await vi.waitFor(() => {
        expect(harnessAuth).toHaveBeenCalledWith({
          harnessId: CODEX_ID,
          action: "status",
          refresh: true,
        });
      });
    } finally {
      mounted.dispose();
    }
  });

  it("exposes quota probe toggle in single-row overflow menu for a search-filtered standby Codex slot and maps expired sentinel in switcher and panel", async () => {
    const authStatus = createCodexMultiSlotStatus({
      accounts: [
        createCodexMultiSlotStatus().accounts[0]!,
        {
          ...createCodexMultiSlotStatus().accounts[1]!,
          cachedQuotaSummary: CODEX_STANDBY_AUTH_EXPIRED_SUMMARY,
        },
      ],
    });
    const harnessAuth = vi.fn(async (params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
      if (params.harnessId === CODEX_ID) return authStatus;
      throw Object.assign(new Error("unsupported"), { code: -32078 });
    });

    const mounted = mountPage({
      listCodexAccounts: async () => createLiveCodexList(),
      inspectCodexAccountUsage: async () => createLiveCodexUsage(),
      harnessAuth,
    });

    try {
      await vi.waitFor(() => {
        expect(mounted.content.querySelector('[data-account-slot-id="chatgpt-bob"]')).toBeTruthy();
      });

      const search = mounted.content.querySelector<HTMLInputElement>('input[type="search"]')!;
      search.value = "bob";
      search.dispatchEvent(new Event("input", { bubbles: true }));

      await vi.waitFor(() => {
        expect(mounted.content.querySelector('[data-harness-group="codex"]')).toBeNull();
        expect(mounted.content.querySelector('[data-account-slot-id="chatgpt-bob"]')).toBeTruthy();
      });

      const messages = rendererSettingsMessages("zh-CN").harnessAuth;

      mounted.content
        .querySelector<HTMLButtonElement>('[data-accounts-overflow-trigger="codex"]')!
        .click();
      const toggleBtn = document.querySelector<HTMLButtonElement>(
        '[data-accounts-overflow-action="toggle-quota-probe"]',
      );
      expect(toggleBtn?.textContent).toContain(messages.pauseQuotaProbe);
      toggleBtn!.click();

      expect(
        mounted.content
          .querySelector<HTMLElement>('[data-account-slot-id="chatgpt-bob"]')
          ?.getAttribute("data-quota-paused"),
      ).toBe("true");

      mounted.content
        .querySelector<HTMLButtonElement>('[data-accounts-overflow-trigger="codex"]')!
        .click();
      const resumeBtn = document.querySelector<HTMLButtonElement>(
        '[data-accounts-overflow-action="toggle-quota-probe"]',
      );
      expect(resumeBtn?.textContent).toContain(messages.resumeQuotaProbe);
      resumeBtn!.click();

      await vi.waitFor(() => {
        expect(harnessAuth).toHaveBeenCalledWith({
          harnessId: CODEX_ID,
          action: "status",
          refresh: true,
          accountId: "chatgpt-bob",
        });
      });

      // Switcher popover and HarnessAuthPanel both map CODEX_STANDBY_AUTH_EXPIRED_SUMMARY to localized text.
      const anchor = document.createElement("button");
      mounted.content.append(anchor);
      const switcherCtrl = new AbortController();
      const switcher = openAccountSwitcherPopover({
        root: mounted.content,
        anchor,
        signal: switcherCtrl.signal,
        harnessId: CODEX_ID,
        harnessName: "Codex",
        status: authStatus,
        hideEmails: false,
        busy: false,
        messages,
        onSwitchAccount: () => undefined,
        onRemoveAccount: () => undefined,
        onAddAccount: () => undefined,
      });
      expect(switcher.element.textContent).toContain(messages.codexStandbyAuthExpired);
      expect(switcher.element.textContent).not.toContain(CODEX_STANDBY_AUTH_EXPIRED_SUMMARY);
      switcher.close();
      switcherCtrl.abort();

      const panelRoot = document.createElement("div");
      mounted.content.append(panelRoot);
      const panelCtrl = new AbortController();
      const panel = mountHarnessAuthPanel(
        panelRoot,
        panelCtrl.signal,
        () => ({ harnessAuth: async () => authStatus }),
        messages,
        { harnessId: CODEX_ID, harnessName: "Codex" },
      );
      await vi.waitFor(() => {
        expect(panel.element.textContent).toContain(messages.codexStandbyAuthExpired);
      });
      expect(panel.element.textContent).not.toContain(CODEX_STANDBY_AUTH_EXPIRED_SUMMARY);
      panel.dispose();
      panelCtrl.abort();
    } finally {
      mounted.dispose();
    }
  });
});

describe("WorkBuddy account balance settings rows", () => {
  it("renders credits-denominated and unlimited balances without currency codes", async () => {
    const workbuddy = "workbuddy" as HarnessId;
    const workbuddyCn = "workbuddy-cn" as HarnessId;
    const pi = "pi" as HarnessId;
    const externalAppMethods: HarnessAuthStatus["methods"] = [
      {
        id: "workbuddy-desktop",
        label: "Open WorkBuddy",
        primitive: "external-app-handoff",
        supportsAddSlot: false,
        remoteSupported: false,
      },
    ];
    const mounted = mountPage({
      listCodexAccounts: async () => createLiveCodexList(),
      listHarnessAccountSources: async () => ({
        sources: [
          { harnessId: workbuddy, harnessName: "WorkBuddy" },
          { harnessId: workbuddyCn, harnessName: "WorkBuddy CN" },
          { harnessId: pi, harnessName: "Pi" },
        ],
      }),
      harnessAuth: async (params) => {
        if (params.harnessId === CODEX_ID) return createCodexMultiSlotStatus();
        if (params.harnessId === workbuddy) {
          return {
            harnessId: workbuddy,
            mode: "external-app",
            authenticated: true,
            activeAccountId: "workbuddy:desktop",
            accounts: [
              {
                id: "workbuddy:desktop",
                label: "WorkBuddy AI",
                authKind: "external-app",
                active: true,
                removable: false,
                switchable: false,
              },
            ],
            methods: externalAppMethods,
            externalAppName: "WorkBuddy AI",
          };
        }
        if (params.harnessId === workbuddyCn) {
          return {
            harnessId: workbuddyCn,
            mode: "external-app",
            authenticated: false,
            accounts: [],
            methods: externalAppMethods,
            externalAppName: "WorkBuddy",
          };
        }
        return {
          harnessId: pi,
          mode: "single-slot",
          authenticated: false,
          accounts: [],
          methods: [],
        };
      },
      inspectHarnessAccount: async ({ harnessId }) => {
        if (harnessId === workbuddy) {
          return {
            harnessId: workbuddy,
            harnessName: "WorkBuddy",
            account: {
              label: "WorkBuddy",
              balance: {
                amount: 355.14,
                currency: "credits",
                label: "WorkBuddy",
              },
            },
          };
        }
        if (harnessId === workbuddyCn) {
          return {
            harnessId: workbuddyCn,
            harnessName: "WorkBuddy CN",
            account: {
              label: "WorkBuddy CN",
              credits: { periodType: "unknown", creditBalance: { unlimited: true } },
            },
          };
        }
        return {
          harnessId: pi,
          harnessName: "Pi",
          account: {
            label: "Pi",
            balance: { amount: 12.5, currency: "USD", label: "Pi API" },
          },
        };
      },
    });
    try {
      await vi.waitFor(() => {
        expect(mounted.content.textContent).toContain("355.14 积分");
        expect(mounted.content.textContent).toContain("无限额度");
        expect(mounted.content.textContent).toContain("USD 12.50");
      });
      expect(mounted.content.textContent).not.toContain("credits 355.14");
      expect(mounted.content.textContent).toContain("WorkBuddy · 剩余余额");
      expect(mounted.content.textContent).toContain("WorkBuddy AI");
      expect(mounted.content.textContent).toContain("WorkBuddy CN");
    } finally {
      mounted.dispose();
    }
  });

  it("refreshes live Codex account and auth status on switchAccount failure while preserving the error banner", async () => {
    let listCalls = 0;
    const listCodexAccounts = vi.fn(async () => {
      listCalls += 1;
      return createLiveCodexList("alice@example.com", "plus", "acct-alice");
    });
    const refreshCodexAccounts = vi.fn(async () => ({
      ...createLiveCodexList("alice@example.com", "plus", "acct-alice"),
      revision: 2,
    }));
    const harnessAuth = vi.fn(async (params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
      if (params.harnessId === CODEX_ID && params.action === "switchAccount") {
        throw new Error(
          'Codex credential storage is currently "auto" (reported by Codex config/read). Set cli_auth_credentials_store = "file" in ~/.codex/config.toml to enable multi-account switching.',
        );
      }
      if (params.harnessId === CODEX_ID) {
        return createCodexMultiSlotStatus();
      }
      throw Object.assign(new Error("unsupported"), { code: -32078 });
    });

    const mounted = mountPage(
      {
        listCodexAccounts,
        refreshCodexAccounts,
        harnessAuth,
      },
      { locale: "zh-CN" },
    );

    try {
      await vi.waitFor(() => {
        expect(
          mounted.content.querySelector(
            '[data-accounts-switch-harness="codex"][data-accounts-switch-slot="chatgpt-bob"]',
          ),
        ).toBeTruthy();
      });

      const listCallsBefore = listCalls;
      const refreshCallsBefore = refreshCodexAccounts.mock.calls.length;
      const statusCallsBefore = harnessAuth.mock.calls.filter(
        ([p]) => p.harnessId === CODEX_ID && p.action === "status",
      ).length;

      mounted.content
        .querySelector<HTMLButtonElement>(
          '[data-accounts-switch-harness="codex"][data-accounts-switch-slot="chatgpt-bob"]',
        )!
        .click();

      await vi.waitFor(() => {
        expect(listCalls).toBeGreaterThan(listCallsBefore);
        expect(refreshCodexAccounts.mock.calls.length).toBeGreaterThan(refreshCallsBefore);
        expect(
          harnessAuth.mock.calls.filter(([p]) => p.harnessId === CODEX_ID && p.action === "status")
            .length,
        ).toBeGreaterThan(statusCallsBefore);
      });

      // Error banner stays visible with localized config/read guidance, and active Codex account remains signed in.
      const notice = mounted.content.querySelector('[data-tone="error"]');
      expect(notice?.textContent).toContain('cli_auth_credentials_store = "file"');
      expect(notice?.textContent).toContain('"auto"');
      const activeRow = mounted.content.querySelector<HTMLElement>(
        '.settings-account-slot[data-active="true"]',
      );
      expect(activeRow?.textContent).toContain("alice@example.com");
    } finally {
      mounted.dispose();
    }
  });
});
