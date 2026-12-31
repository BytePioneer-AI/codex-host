import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HarnessId } from "@codexhost/shared-contracts";
import { beginOrbDeviceRead, withRemoteQuotas } from "../src/client/use-orb-device-quotas.ts";
import {
  CLI_UPDATES_DISMISSED_VERSIONS_KEY,
  CLI_UPDATES_MUTED_KEY,
  DEFAULT_ORB_POSITION,
  QUOTA_ORB_ACCOUNT_ORDER_KEY,
  QUOTA_ORB_HIDDEN_ACCOUNTS_KEY,
  QUOTA_ORB_HIDDEN_KEY,
  QUOTA_ORB_POSITION_KEY,
  QUOTA_ORB_TOP_RATIO_KEY,
  areCliUpdatesDismissed,
  dismissCliUpdateVersions,
  opsPreferencesStore,
  reloadOpsPreferences,
  resetQuotaOrbAccountOrder,
  setCliUpdatesMuted,
  setQuotaOrbAccountHidden,
  setQuotaOrbAccountOrder,
  setQuotaOrbAccountVisible,
  setQuotaOrbHidden,
  setQuotaOrbPosition,
  syncKnownHarnessAccountKeys,
  type HiddenQuotaOrbAccount,
} from "../src/client/ops-preferences-store.ts";
import {
  harnessReportedAccountKeys,
  isSortableQuotaAccount,
  orderQuotaOrbAccounts,
  reorderQuotaOrbAccountKeys,
} from "../src/client/quota-orb-visibility.ts";
import {
  getLiveQuotaEntry,
  publishOrbLiveQuota,
  publishSessionLiveQuota,
  resetLiveQuotaStore,
  subscribeLiveQuota,
} from "../src/client/live-quota-store.ts";
import {
  CLI_INSTALLATION_CACHE_TTL_MS,
  createCliInstallationCache,
  summarizeCachedCliUpdates,
} from "../src/client/cli-installation-cache.ts";
import {
  QUOTA_POPOVER_WIDTH,
  buildDroppedOrbPosition,
  buildQuotaProbeFilter,
  clampDraggedOrbCenter,
  clampOrbRailTopPx,
  codexAccountKey,
  codexInstallationToCliCheckInput,
  computeMaxVisibleOrbs,
  computeQuotaPopoverLayout,
  detectOrbSnapEdge,
  formatCompactBalance,
  formatCompactPercent,
  formatOrbPairLabels,
  harnessAccountKey,
  mergeLiveQuotaCredits,
  quotaTone,
  reconcileFetchedAccountQuotas,
  remainingPercent,
  resolveOrbAnchor,
  selectOrbQuotas,
  selectOrbWindowPair,
  shortHarnessName,
  shouldBlockLiveQuotaMerge,
  shouldSkipHarnessProbe,
  summarizeAccountQuotas,
  summarizeCliUpdates,
  worstQuotaTone,
  type OpsAccountQuota,
  type OpsQuotaPeriodLabels,
  type OpsQuotaWindow,
} from "../src/client/ops-strip-model.ts";

const ZH_LABELS: OpsQuotaPeriodLabels = {
  fiveHour: "5 小时额度",
  fiveHourShort: "5 小时",
  fiveHourCompact: "5 小时",
  sevenDay: "7 天额度",
  sevenDayShort: "7 天",
  sevenDayCompact: "7 天",
  daily: "日额度",
  dailyShort: "日额度",
  weekly: "周额度",
  weeklyShort: "周额度",
  weeklyCompact: "周",
  monthly: "月额度",
  monthlyShort: "月额度",
  monthlyCompact: "月",
  fallback: "账号额度",
};

const LABELS: OpsQuotaPeriodLabels = {
  fiveHour: "5-hour limit",
  fiveHourShort: "5-hour",
  sevenDay: "7-day limit",
  sevenDayShort: "7-day",
  weekly: "Weekly limit",
  daily: "Daily limit",
  dailyShort: "Daily",
  weeklyShort: "Weekly",
  monthly: "Monthly limit",
  monthlyShort: "Monthly",
  fallback: "Account quota",
};

describe("ops-strip-model", () => {
  it("computes remaining percent and urgency tone thresholds", () => {
    expect(remainingPercent(0)).toBe(100);
    expect(remainingPercent(68)).toBe(32);
    expect(remainingPercent(115)).toBe(0);
    expect(quotaTone(79.9)).toBe("normal");
    expect(quotaTone(80)).toBe("warn");
    expect(quotaTone(94.9)).toBe("warn");
    expect(quotaTone(95)).toBe("critical");
    expect(formatCompactPercent(0.4)).toBe("<1%");
    expect(formatCompactPercent(32.4)).toBe("32%");
  });

  it("formats credits-denominated account balances without dropping fractional credits", () => {
    expect(formatCompactBalance({ amount: 355.14, currency: "credits" }, "zh-CN")).toBe(
      "355.14 积分",
    );
    expect(formatCompactBalance({ amount: 355.14, currency: "credits" }, "en-US")).toBe(
      "355.14 credits",
    );
    expect(formatCompactBalance({ amount: 166.9, currency: "credits" }, "zh-CN")).toBe(
      "166.9 积分",
    );
    expect(formatCompactBalance({ amount: 0, currency: "credits" }, "zh-CN")).toBe("0 积分");
    // Fiat balances keep their compact currency formatting (0 decimals >= 100).
    expect(formatCompactBalance({ amount: 355.14, currency: "USD" }, "en-US")).toBe("$355");
    expect(formatCompactBalance({ amount: 12.34, currency: "USD" }, "en-US")).toBe("$12.34");
  });

  it("summarizes Codex and Harness accounts, picks tightest window, and sorts tightest first", () => {
    const accounts = summarizeAccountQuotas({
      locale: "en-US",
      labels: LABELS,
      codexAccounts: [
        {
          account: {
            accountId: "acc-1",
            label: "Codex",
            email: "dev@example.com",
            planType: "pro",
          },
          usage: {
            accountId: "acc-1",
            usage: null,
            freshness: "live",
            observedAt: "2026-12-04T10:00:00Z",
            accountCredits: {
              usedPercent: 36,
              periodType: "five_hour",
              resetsAt: "2026-12-04T14:00:00Z",
              productUsage: [
                {
                  product: "weekly",
                  periodType: "seven_day",
                  usagePercent: 52,
                  resetsAt: "2026-12-10T00:00:00Z",
                },
              ],
            },
          },
        },
      ],
      harnessInspections: [
        {
          harnessId: "claude-code",
          harnessName: "Claude Code",
          account: {
            plan: "Max",
            credits: {
              usedPercent: 86,
              periodType: "five_hour",
              resetsAt: "2026-12-04T12:00:00Z",
              productUsage: [
                {
                  product: "weekly",
                  periodType: "seven_day",
                  usagePercent: 40,
                },
              ],
            },
          },
        },
        {
          harnessId: "deepseek",
          harnessName: "DeepSeek",
          account: {
            balance: {
              amount: 42.5,
              currency: "CNY",
              label: "API balance",
            },
          },
        },
      ],
    });

    expect(accounts.map((item) => item.harnessId)).toEqual(["claude-code", "codex", "deepseek"]);
    expect(accounts[0]?.shortName).toBe("Claude");
    expect(accounts[0]?.tightest?.remainingPercent).toBe(14);
    expect(accounts[0]?.tightest?.tone).toBe("warn");
    expect(accounts[1]?.tightest?.remainingPercent).toBe(48);
    expect(accounts[1]?.plan).toBe("Pro 20x");
    expect(accounts[2]?.tightest).toBeUndefined();
    expect(accounts[2]?.balance?.amount).toBe(42.5);
    expect(selectOrbQuotas(accounts).visible.map((item) => item.harnessId)).toEqual([
      "claude-code",
      "codex",
      "deepseek",
    ]);
    expect(accounts.map(selectOrbWindowPair)).toMatchObject([
      { outer: { remainingPercent: 14 }, inner: { remainingPercent: 60 } },
      { outer: { remainingPercent: 64 }, inner: { remainingPercent: 48 } },
      undefined,
    ]);
    expect(worstQuotaTone(accounts)).toBe("warn");
  });

  it("ignores empty-cap windows when choosing tightest quota and supports Codex fallback fields", () => {
    const accounts = summarizeAccountQuotas({
      locale: "en-US",
      labels: LABELS,
      codexAccounts: [
        {
          account: { accountId: "acc-2", label: "Work" },
          usage: {
            accountId: "acc-2",
            usage: {
              planFiveHourUsedPercent: 96,
              planFiveHourResetsAtUnix: 1_796_400_000,
              planSevenDayUsedPercent: 40,
            },
            freshness: "cached",
            observedAt: null,
          },
        },
      ],
      harnessInspections: [
        {
          harnessId: "kimi",
          harnessName: "Kimi",
          account: {
            credits: {
              usedPercent: 0,
              limit: 0,
              periodType: "five_hour",
              productUsage: [
                {
                  product: "weekly",
                  periodType: "weekly",
                  usagePercent: 25,
                },
              ],
            },
          },
        },
      ],
    });

    expect(accounts[0]?.harnessId).toBe("codex");
    expect(accounts[0]?.tightest?.tone).toBe("critical");
    expect(accounts[0]?.tightest?.remainingPercent).toBe(4);
    expect(accounts.map(selectOrbWindowPair)).toMatchObject([
      { outer: { remainingPercent: 4 }, inner: { remainingPercent: 60 } },
      undefined,
    ]);
    expect(accounts[1]?.harnessId).toBe("kimi");
    expect(accounts[1]?.tightest?.remainingPercent).toBe(75);
  });

  it("picks tightest quota within the primary model scope when an account reports multiple scoped pools", () => {
    const accounts = summarizeAccountQuotas({
      locale: "zh-CN",
      labels: LABELS,
      codexAccounts: [],
      harnessInspections: [
        {
          harnessId: "antigravity",
          harnessName: "Antigravity CLI",
          account: {
            credits: {
              usedPercent: 10,
              periodType: "five_hour",
              scope: { id: "gemini", label: "Gemini 模型" },
              productUsage: [
                {
                  product: "gemini-weekly",
                  periodType: "weekly",
                  scope: { id: "gemini", label: "Gemini 模型" },
                  usagePercent: 40,
                },
                {
                  product: "claude-5h",
                  periodType: "five_hour",
                  scope: { id: "claude-gpt", label: "Claude 与 GPT 模型" },
                  usagePercent: 0,
                },
                {
                  product: "claude-weekly",
                  periodType: "weekly",
                  scope: { id: "claude-gpt", label: "Claude 与 GPT 模型" },
                  usagePercent: 99,
                },
              ],
            },
          },
        },
      ],
    });

    expect(accounts).toHaveLength(1);
    expect(accounts[0]?.tightest?.scopeLabel).toBe("Gemini 模型");
    expect(accounts[0]?.tightest?.remainingPercent).toBe(60);
    expect(accounts[0]?.tightest?.tone).toBe("normal");
    expect(accounts[0]?.windows).toHaveLength(4);
    expect(accounts.map(selectOrbWindowPair)).toEqual([
      {
        outer: expect.objectContaining({ scopeLabel: "Gemini 模型", period: "five_hour" }),
        inner: expect.objectContaining({ scopeLabel: "Gemini 模型", period: "weekly" }),
      },
    ]);
  });

  it.each(["weekly", "monthly"] as const)(
    "shows a native daily window with a %s window in detail order",
    (periodType) => {
      const [account] = summarizeAccountQuotas({
        locale: "zh-CN",
        labels: LABELS,
        codexAccounts: [],
        harnessInspections: [
          {
            harnessId: "devin",
            harnessName: "Devin",
            account: {
              credits: {
                label: "Daily limit",
                localizations: { "zh-CN": { label: "日额度" } },
                periodType: "daily",
                usedPercent: 95,
                productUsage: [{ product: "Other limit", periodType, usagePercent: 20 }],
              },
            },
          },
        ],
      });
      if (!account) throw new Error("Expected a quota account");
      expect(selectOrbWindowPair(account)).toMatchObject({
        outer: { label: "日额度", remainingPercent: 5 },
        inner: {
          label: periodType === "weekly" ? LABELS.weekly : LABELS.monthly,
          remainingPercent: 80,
        },
      });
    },
  );

  it("formats compact dual-ring labels and strips redundant scopes across Harnesses", () => {
    const accounts = summarizeAccountQuotas({
      locale: "zh-CN",
      labels: ZH_LABELS,
      codexAccounts: [
        {
          account: { accountId: "codex-1", label: "Codex" },
          usage: {
            accountId: "codex-1",
            usage: null,
            freshness: "live",
            observedAt: "2026-12-11T10:00:00Z",
            accountCredits: {
              usedPercent: 24,
              periodType: "five_hour",
              productUsage: [{ product: "weekly", periodType: "seven_day", usagePercent: 62 }],
            },
          },
        },
      ],
      harnessInspections: [
        {
          harnessId: "cursor-cli",
          harnessName: "Cursor",
          account: {
            credits: {
              usedPercent: 38,
              periodType: "monthly",
              scope: { id: "auto", label: "Auto" },
              productUsage: [
                {
                  product: "api",
                  periodType: "monthly",
                  scope: { id: "api", label: "API" },
                  usagePercent: 12,
                },
              ],
            },
          },
        },
        {
          harnessId: "devin",
          harnessName: "Devin",
          account: {
            credits: {
              label: "Daily limit",
              localizations: { "zh-CN": { label: "日额度" } },
              periodType: "daily",
              usedPercent: 83,
              productUsage: [{ product: "Weekly", periodType: "weekly", usagePercent: 30 }],
            },
          },
        },
        {
          harnessId: "kimi-code",
          harnessName: "Kimi Code",
          account: {
            credits: {
              usedPercent: 20,
              periodType: "five_hour",
              scope: { id: "kimi-code", label: "Kimi Code" },
              productUsage: [{ product: "weekly", periodType: "weekly", usagePercent: 45 }],
            },
          },
        },
        {
          harnessId: "antigravity",
          harnessName: "Antigravity CLI",
          account: {
            credits: {
              usedPercent: 15,
              periodType: "five_hour",
              scope: { id: "gemini", label: "Gemini 模型" },
              productUsage: [
                {
                  product: "gemini-weekly",
                  periodType: "weekly",
                  scope: { id: "gemini", label: "Gemini 模型" },
                  usagePercent: 55,
                },
              ],
            },
          },
        },
        {
          harnessId: "claude-code",
          harnessName: "Claude Code",
          account: {
            credits: {
              usedPercent: 10,
              periodType: "five_hour",
              productUsage: [
                {
                  product: "sonnet-weekly",
                  periodType: "seven_day",
                  scope: { id: "sonnet", label: "Sonnet" },
                  usagePercent: 35,
                },
              ],
            },
          },
        },
      ],
    });

    const byId = new Map(accounts.map((account) => [account.harnessId, account]));
    const pairOf = (id: string) => {
      const account = byId.get(id);
      if (!account) throw new Error(`Missing ${id}`);
      const pair = selectOrbWindowPair(account);
      if (!pair) throw new Error(`Expected dual pair for ${id}`);
      return formatOrbPairLabels(account, pair);
    };

    expect(pairOf("codex")).toEqual({ outer: "5 小时", inner: "7 天" });
    expect(pairOf("cursor-cli")).toEqual({ outer: "Auto", inner: "API" });
    expect(pairOf("devin")).toEqual({ outer: "日", inner: "周" });
    expect(pairOf("kimi-code")).toEqual({ outer: "5 小时", inner: "周" });
    expect(pairOf("antigravity")).toEqual({ outer: "5 小时", inner: "周" });
    expect(pairOf("claude-code")).toEqual({ outer: "5 小时", inner: "Sonnet · 7 天" });

    const [enDevin, enCodex] = summarizeAccountQuotas({
      locale: "en-US",
      labels: LABELS,
      codexAccounts: [
        {
          account: { accountId: "codex-en", label: "Codex" },
          usage: {
            accountId: "codex-en",
            usage: { planFiveHourUsedPercent: 30, planSevenDayUsedPercent: 50 },
            freshness: "live",
            observedAt: "2026-12-11T10:00:00Z",
          },
        },
      ],
      harnessInspections: [
        {
          harnessId: "devin",
          harnessName: "Devin",
          account: {
            credits: {
              label: "Daily limit",
              periodType: "daily",
              usedPercent: 80,
              productUsage: [{ product: "Weekly", periodType: "weekly", usagePercent: 25 }],
            },
          },
        },
      ],
    });
    expect(enDevin?.harnessId).toBe("devin");
    expect(enCodex?.harnessId).toBe("codex");
    expect(formatOrbPairLabels(enDevin!, selectOrbWindowPair(enDevin!)!)).toEqual({
      outer: "Daily",
      inner: "Weekly",
    });
    expect(formatOrbPairLabels(enCodex!, selectOrbWindowPair(enCodex!)!)).toEqual({
      outer: "5h",
      inner: "7d",
    });
  });

  it("shows daily before weekly within a group even when weekly is primary", () => {
    const scope = { id: "shared", label: "Shared" };
    const [account] = summarizeAccountQuotas({
      locale: "en-US",
      labels: LABELS,
      codexAccounts: [],
      harnessInspections: [
        {
          harnessId: "example",
          harnessName: "Example",
          account: {
            credits: {
              scope,
              periodType: "weekly",
              usedPercent: 80,
              productUsage: [{ product: "Daily", scope, periodType: "daily", usagePercent: 25 }],
            },
          },
        },
      ],
    });

    expect(account && selectOrbWindowPair(account)).toMatchObject({
      outer: { label: "Daily" },
      inner: { label: "Weekly" },
    });
  });

  it.each([
    { monthlyUsed: 97, remaining: 3 },
    { monthlyUsed: 20, remaining: 25 },
  ])(
    "pairs the 5-hour ring with the longest period when monthly usage is $monthlyUsed%",
    ({ monthlyUsed, remaining }) => {
      const [account] = summarizeAccountQuotas({
        locale: "en-US",
        labels: LABELS,
        codexAccounts: [],
        harnessInspections: [
          {
            harnessId: "example",
            harnessName: "Example",
            account: {
              credits: {
                usedPercent: 75,
                periodType: "five_hour",
                productUsage: [
                  { product: "Weekly limit", periodType: "weekly", usagePercent: 50 },
                  { product: "Monthly limit", periodType: "monthly", usagePercent: monthlyUsed },
                ],
              },
            },
          },
        ],
      });
      if (!account) throw new Error("Expected a quota account");
      expect(account.windows).toHaveLength(3);
      expect(account.tightest?.remainingPercent).toBe(remaining);
      expect(selectOrbWindowPair(account)).toEqual({
        outer: expect.objectContaining({ period: "five_hour" }),
        inner: expect.objectContaining({ period: "monthly" }),
      });
    },
  );

  it("shows 4 accounts directly without a +1 row and collapses 5+ accounts to 3 + overflow", () => {
    const fourAccounts = summarizeAccountQuotas({
      locale: "en-US",
      labels: LABELS,
      codexAccounts: [],
      harnessInspections: [
        {
          harnessId: "claude-code",
          harnessName: "Claude Code",
          account: { credits: { usedPercent: 90, periodType: "five_hour" } },
        },
        {
          harnessId: "gemini-cli",
          harnessName: "Gemini CLI",
          account: { credits: { usedPercent: 60, periodType: "five_hour" } },
        },
        {
          harnessId: "github-copilot",
          harnessName: "GitHub Copilot",
          account: { credits: { usedPercent: 30, periodType: "monthly" } },
        },
        {
          harnessId: "cursor",
          harnessName: "Cursor",
          account: { credits: { usedPercent: 10, periodType: "monthly" } },
        },
      ],
    });

    const selectedFour = selectOrbQuotas(fourAccounts);
    expect(selectedFour.visible).toHaveLength(4);
    expect(selectedFour.overflowCount).toBe(0);

    const fiveAccounts = [
      ...fourAccounts,
      ...summarizeAccountQuotas({
        locale: "en-US",
        labels: LABELS,
        codexAccounts: [],
        harnessInspections: [
          {
            harnessId: "deepseek",
            harnessName: "DeepSeek",
            account: { balance: { amount: 42.5, currency: "CNY" } },
          },
        ],
      }),
    ];
    const selectedFive = selectOrbQuotas(fiveAccounts);
    expect(selectedFive.visible).toHaveLength(3);
    expect(selectedFive.overflowCount).toBe(2);
    expect(shortHarnessName("github-copilot", "GitHub Copilot")).toBe("Copilot");
    expect(shortHarnessName("antigravity", "Antigravity")).toBe("Antigravity");
  });

  it("handles balance with empty-cap credits and assigns unique keys across billing sources", () => {
    const accounts = summarizeAccountQuotas({
      locale: "en-US",
      labels: LABELS,
      codexAccounts: [],
      harnessInspections: [
        {
          harnessId: "pi",
          harnessName: "Pi",
          accounts: [
            {
              label: "API balance",
              credits: {
                usedPercent: 0,
                limit: 0,
                periodType: "monthly",
              },
              balance: {
                amount: 18.5,
                currency: "USD",
                label: "API balance",
              },
            },
            {
              label: "API balance",
              balance: {
                amount: 99,
                currency: "CNY",
                label: "API balance",
              },
            },
          ],
        },
      ],
    });

    expect(accounts).toHaveLength(2);
    expect(new Set(accounts.map((item) => item.id)).size).toBe(2);
    expect(accounts[0]?.windows).toEqual([]);
    expect(accounts[0]?.tightest).toBeUndefined();
    expect(accounts[0]?.balance).toBeDefined();
    expect(accounts[1]?.balance).toBeDefined();
  });

  it("summarizes CLI updates and excludes desktop applications and non-updatable items", () => {
    const updates = summarizeCliUpdates([
      {
        plugin: { id: "gemini-cli", name: "Gemini CLI" },
        state: {
          currentVersion: "0.3.1",
          latestVersion: "0.4.0",
          updateAvailable: true,
          canUpdate: true,
          versionKind: "cli",
        },
      },
      {
        plugin: { id: "claude-code", name: "Claude Code" },
        state: {
          currentVersion: "2.1.0",
          latestVersion: "2.1.4",
          updateAvailable: true,
          canUpdate: true,
        },
      },
      {
        plugin: { id: "workbuddy", name: "WorkBuddy" },
        state: {
          currentVersion: "1.2.0",
          latestVersion: "1.3.0",
          updateAvailable: true,
          canUpdate: true,
          versionKind: "application",
        },
      },
      {
        plugin: { id: "cursor", name: "Cursor" },
        state: {
          currentVersion: "0.9.0",
          latestVersion: "1.0.0",
          updateAvailable: true,
          canUpdate: false,
          versionKind: "cli",
        },
      },
      {
        plugin: { id: "opencode", name: "OpenCode" },
        state: {
          currentVersion: "1.0.0",
          latestVersion: "1.0.0",
          updateAvailable: false,
          canUpdate: true,
        },
      },
      {
        plugin: { id: "pi", name: "Pi" },
        state: {
          currentVersion: "0.5.0",
          latestVersion: "Unknown",
          updateAvailable: true,
          canUpdate: true,
        },
      },
    ]);

    expect(updates.map((item) => item.harnessId)).toEqual(["claude-code", "gemini-cli"]);
  });

  it("replaces an in-flight device read when visibility or the current Codex identity changes", () => {
    const current = { accountId: "current", label: "Codex", email: "a@example.org" };
    const hidden = beginOrbDeviceRead(null, false, current, new Set(["codex:current"]))!;
    expect(hidden.hiddenIds).toEqual(["current"]);
    const shown = beginOrbDeviceRead(hidden, false, current, new Set())!;
    expect(shown.hiddenIds).toEqual([]);
    expect(hidden.controller.signal.aborted).toBe(true);
    expect(beginOrbDeviceRead(shown, false, { ...current })).toBeUndefined();
    expect(shown.controller.signal.aborted).toBe(false);
    const switched = beginOrbDeviceRead(shown, false, { ...current, email: "b@example.org" })!;
    expect(switched.current?.email).toBe("b@example.org");
    expect(shown.controller.signal.aborted).toBe(true);
  });

  it("reconciles quota fetches without wiping existing quotas on total or partial RPC failure", () => {
    const account = {
      accountId: "current",
      label: "Codex",
      email: "a@example.org",
      planType: "plus" as const,
    };
    const previous = summarizeAccountQuotas({
      locale: "en-US",
      labels: LABELS,
      codexAccounts: [
        {
          account,
          usage: {
            accountId: "current",
            usage: { planFiveHourUsedPercent: 40 },
            freshness: "live",
            observedAt: "2026-12-04T10:00:00Z",
          },
        },
      ],
      harnessInspections: [
        {
          harnessId: "claude-code",
          harnessName: "Claude Code",
          account: { credits: { usedPercent: 75, periodType: "five_hour" } },
        },
      ],
    });

    const totalFailure = reconcileFetchedAccountQuotas(previous, {
      codexOk: false,
      harnessOk: false,
      accounts: [],
    });
    expect(totalFailure.accounts).toEqual(previous);
    expect(totalFailure.shouldAdvanceTimestamp).toBe(false);

    const codexOnlyFailure = reconcileFetchedAccountQuotas(previous, {
      codexOk: false,
      harnessOk: true,
      accounts: [],
    });
    expect(codexOnlyFailure.accounts.map((item) => item.harnessId)).toEqual(["codex"]);
    expect(codexOnlyFailure.shouldAdvanceTimestamp).toBe(false);

    // A failed local refresh can retain A while the device query already matches B.
    const subscriptionKey = "a".repeat(64);
    const merge = (email: string) =>
      withRemoteQuotas(
        codexOnlyFailure.accounts,
        [
          {
            deviceId: "peer",
            name: "Peer",
            state: "ready",
            localCodexMatch: subscriptionKey,
            rows: [
              {
                harnessId: "codex" as HarnessId,
                harnessName: "Codex",
                subscriptionKey,
                credits: { periodType: "five_hour", usedPercent: 80 },
              },
            ],
          },
        ],
        "en-US",
        LABELS,
        "Local",
        { ...account, email },
      );
    expect(
      merge("b@example.org").map((a) => [a.deviceSources, a.tightest?.remainingPercent]),
    ).toEqual([
      ["Peer", 20],
      ["Local", 60],
    ]);
    expect(merge(account.email).map((a) => a.deviceSources)).toEqual(["Local · Peer"]);

    // Non-Codex Harness accounts with concrete email match locally and avoid duplicate rows.
    const agKey = "b".repeat(64);
    const localAg = summarizeAccountQuotas({
      locale: "en-US",
      labels: LABELS,
      codexAccounts: [],
      harnessInspections: [
        {
          harnessId: "antigravity" as HarnessId,
          harnessName: "Antigravity",
          account: {
            email: "alice@example.org",
            plan: "Pro",
            credits: { periodType: "weekly", usedPercent: 25 },
          },
        },
      ],
    });
    const agId = {
      key: localAg[0]!.accountKey,
      harnessId: "antigravity",
      email: "alice@example.org",
      plan: "Pro",
    };
    const agDevices = [
      {
        deviceId: "peer",
        name: "Peer",
        state: "ready" as const,
        localHarnessMatches: { [agKey]: localAg[0]!.accountKey },
        rows: [
          {
            harnessId: "antigravity" as HarnessId,
            harnessName: "Antigravity",
            plan: "Pro",
            subscriptionKey: agKey,
            credits: { periodType: "weekly" as const, usedPercent: 55 },
          },
          {
            harnessId: "claude-code" as HarnessId,
            harnessName: "Claude Code",
            credits: { periodType: "weekly" as const, usedPercent: 70 },
          },
        ],
      },
    ];
    expect(
      withRemoteQuotas(localAg, agDevices, "en-US", LABELS, "Local", undefined, [agId]).map((a) => [
        a.harnessId,
        a.deviceSources,
        a.tightest?.remainingPercent,
      ]),
    ).toEqual([
      ["claude-code", "Peer", 30],
      ["antigravity", "Local · Peer", 75],
    ]);
    expect(
      withRemoteQuotas(localAg, agDevices, "en-US", LABELS, "Local", undefined, [
        { ...agId, email: "bob@example.org" },
      ]).map((a) => [a.harnessId, a.deviceSources]),
    ).toEqual([
      ["claude-code", "Peer"],
      ["antigravity", "Peer"],
      ["antigravity", "Local"],
    ]);

    const fullEmptySuccess = reconcileFetchedAccountQuotas(previous, {
      codexOk: true,
      harnessOk: true,
      accounts: [],
    });
    expect(fullEmptySuccess.accounts).toEqual([]);
    expect(fullEmptySuccess.shouldAdvanceTimestamp).toBe(true);
  });

  it("merges live session quota updates in place and keeps live-quota-store bidirectional without duplicate noise", () => {
    resetLiveQuotaStore();
    const initial = summarizeAccountQuotas({
      locale: "zh-CN",
      labels: LABELS,
      codexAccounts: [
        {
          account: { accountId: "current", label: "Codex", planType: "team" },
          usage: {
            accountId: "current",
            usage: null,
            freshness: "live",
            observedAt: "2026-12-05T10:00:00Z",
            accountCredits: {
              usedPercent: 10,
              periodType: "five_hour",
              productUsage: [{ product: "weekly", periodType: "seven_day", usagePercent: 92 }],
            },
          },
        },
      ],
      harnessInspections: [],
    });

    const updated = mergeLiveQuotaCredits(
      initial,
      {
        harnessId: "codex",
        harnessName: "Codex",
        accountCredits: {
          usedPercent: 20,
          periodType: "five_hour",
          productUsage: [{ product: "weekly", periodType: "seven_day", usagePercent: 95 }],
        },
      },
      "zh-CN",
      LABELS,
    );
    expect(updated).toHaveLength(1);
    expect(updated[0]?.plan).toBe("Team");
    expect(updated[0]?.tightest?.remainingPercent).toBe(5);
    expect(updated[0]?.tightest?.tone).toBe("critical");

    const seen: string[] = [];
    const unsubscribe = subscribeLiveQuota((entry) => {
      seen.push(`${entry.source}:${entry.harnessId}:${entry.accountCredits?.usedPercent}`);
    });
    publishSessionLiveQuota({
      harnessId: "antigravity",
      harnessName: "Antigravity CLI",
      accountCredits: { usedPercent: 15, periodType: "five_hour" },
    });
    // Identical snapshot does not re-emit.
    publishSessionLiveQuota({
      harnessId: "antigravity",
      harnessName: "Antigravity CLI",
      accountCredits: { usedPercent: 15, periodType: "five_hour" },
    });
    publishOrbLiveQuota({
      harnessId: "antigravity",
      harnessName: "Antigravity CLI",
      accountCredits: { usedPercent: 25, periodType: "five_hour" },
    });
    unsubscribe();

    expect(seen).toEqual(["session:antigravity:15", "orb:antigravity:25"]);
    expect(getLiveQuotaEntry("antigravity")?.accountCredits?.usedPercent).toBe(25);
  });

  it("detects 4-edge snap zones and leaves interior drops free-floating", () => {
    expect(detectOrbSnapEdge(1415, 450, 1440, 900)).toBe("right");
    expect(detectOrbSnapEdge(25, 450, 1440, 900)).toBe("left");
    expect(detectOrbSnapEdge(720, 22, 1440, 900)).toBe("top");
    expect(detectOrbSnapEdge(720, 878, 1440, 900)).toBe("bottom");
    expect(detectOrbSnapEdge(620, 420, 1440, 900)).toBeNull();
  });

  it("keeps popover inside viewport bounds for all 4 edges, interior floating, and mobile screens", () => {
    const anchors = [
      { cx: 1422, cy: 702, edge: "right" as const },
      { cx: 18, cy: 200, edge: "left" as const },
      { cx: 720, cy: 18, edge: "top" as const },
      { cx: 720, cy: 882, edge: "bottom" as const },
      { cx: 400, cy: 360, edge: null },
      { cx: 1050, cy: 780, edge: null },
    ];
    for (const anchor of anchors) {
      const layout = computeQuotaPopoverLayout(anchor, 1440, 900, false);
      expect(layout.left).toBeGreaterThanOrEqual(16);
      expect(layout.left + QUOTA_POPOVER_WIDTH).toBeLessThanOrEqual(1440 - 16);
      expect(layout.top).toBeGreaterThanOrEqual(16);
      expect(layout.top + layout.maxHeight).toBeLessThanOrEqual(900 - 16);
    }

    const mobileBottom = computeQuotaPopoverLayout(
      { cx: 372, cy: 520, edge: "right" },
      390,
      667,
      true,
    );
    expect(mobileBottom.top).toBeGreaterThanOrEqual(68);
    expect(mobileBottom.top + mobileBottom.maxHeight).toBeLessThanOrEqual(667 - 16);

    const shortMobile = computeQuotaPopoverLayout({ cx: 195, cy: 300, edge: null }, 390, 420, true);
    expect(shortMobile.top).toBe(68);
    expect(shortMobile.top + shortMobile.maxHeight).toBeLessThanOrEqual(420 - 16);

    const iosMobile = computeQuotaPopoverLayout(
      { cx: 373, cy: 270, edge: "right" },
      390,
      844,
      true,
      155,
    );
    expect(iosMobile.top).toBeGreaterThanOrEqual(155);
    expect(iosMobile.top + iosMobile.maxHeight).toBeLessThanOrEqual(844 - 16);
  });

  it("keeps mobile docked, dragged, and default orbs clear of top safe-area and header bars", () => {
    const topClearance = 155; // iOS safe-area (~59px) + 2-row header/tabs (88px) + 8px gap
    const threeOrbRailHeight = 110;

    // Default mobile position clears the 2-row header cleanly.
    const defaultAnchor = resolveOrbAnchor(
      DEFAULT_ORB_POSITION,
      390,
      844,
      true,
      false,
      topClearance,
    );
    expect(defaultAnchor.edge).toBe("right");
    expect(
      clampOrbRailTopPx(defaultAnchor.cy, threeOrbRailHeight, 844, topClearance),
    ).toBeGreaterThanOrEqual(topClearance);

    // Even a custom position saved near the very top is pushed below the mobile top chrome.
    const highCustom = resolveOrbAnchor(
      { xRatio: 1, yRatio: 0.04, edge: "right" },
      390,
      844,
      true,
      true,
      topClearance,
    );
    expect(highCustom.cy).toBeGreaterThanOrEqual(topClearance + 17);
    expect(clampOrbRailTopPx(highCustom.cy, threeOrbRailHeight, 844, topClearance)).toBe(
      topClearance,
    );

    // Dragging into the header band clamps below topClearance and round-trips without jumping.
    const dragged = clampDraggedOrbCenter(380, 40, 390, 844, topClearance);
    expect(dragged.cy).toBe(topClearance + 17);
    const dropped = buildDroppedOrbPosition(380, 40, 390, 844, topClearance, true);
    const resolvedDrop = resolveOrbAnchor(dropped, 390, 844, true, true, topClearance);
    expect(resolvedDrop.cy).toBeGreaterThanOrEqual(topClearance + 17);

    // Top-edge docking respects topClearance instead of overlapping status bar at y=0.
    const topDocked = resolveOrbAnchor(
      { xRatio: 0.5, yRatio: 0.02, edge: "top" },
      390,
      844,
      true,
      true,
      topClearance,
    );
    expect(topDocked.cy).toBe(topClearance + 17);

    // Very short viewports still prevent bottom overflow.
    const shortTop = clampOrbRailTopPx(180, threeOrbRailHeight, 220, topClearance);
    expect(shortTop + threeOrbRailHeight).toBeLessThanOrEqual(220 - 10);
    expect(shortTop).toBe(100);
  });
});

describe("ops-preferences-store", () => {
  const storage = new Map<string, string>();

  beforeEach(() => {
    storage.clear();
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        localStorage: {
          getItem: (key: string) => storage.get(key) ?? null,
          setItem: (key: string, value: string) => {
            storage.set(key, value);
          },
          removeItem: (key: string) => {
            storage.delete(key);
          },
        },
      },
    });
    reloadOpsPreferences();
  });

  it("persists CLI mute, orb visibility, and 2D free-floating or edge-docked position", () => {
    expect(opsPreferencesStore.getSnapshot()).toEqual({
      cliUpdatesMuted: false,
      dismissedCliUpdateVersions: {},
      quotaOrbHidden: false,
      quotaOrbPosition: DEFAULT_ORB_POSITION,
      hasCustomOrbPosition: false,
      quotaOrbHiddenAccounts: [],
      knownHarnessAccountKeys: {},
      quotaOrbAccountOrder: [],
    });

    setCliUpdatesMuted(true);
    setQuotaOrbHidden(true);
    setQuotaOrbPosition({ xRatio: 0.42, yRatio: 0.35, edge: null });

    expect(storage.get(CLI_UPDATES_MUTED_KEY)).toBe("1");
    expect(storage.get(QUOTA_ORB_HIDDEN_KEY)).toBe("1");
    expect(JSON.parse(storage.get(QUOTA_ORB_POSITION_KEY) ?? "{}")).toEqual({
      xRatio: 0.42,
      yRatio: 0.35,
      edge: null,
    });
    expect(opsPreferencesStore.getSnapshot()).toEqual({
      cliUpdatesMuted: true,
      dismissedCliUpdateVersions: {},
      quotaOrbHidden: true,
      quotaOrbPosition: { xRatio: 0.42, yRatio: 0.35, edge: null },
      hasCustomOrbPosition: true,
      quotaOrbHiddenAccounts: [],
      knownHarnessAccountKeys: {},
      quotaOrbAccountOrder: [],
    });

    setCliUpdatesMuted(false);
    setQuotaOrbHidden(false);
    setQuotaOrbPosition({ xRatio: 0.5, yRatio: 0, edge: "top" });
    expect(opsPreferencesStore.getSnapshot().quotaOrbPosition).toEqual({
      xRatio: 0.5,
      yRatio: 0,
      edge: "top",
    });
  });

  it("dismisses a batch of CLI versions and resurfaces when any newer version appears", () => {
    const batch = [
      { harnessId: "claude-code", latestVersion: "1.2.0" },
      { harnessId: "codex", latestVersion: "0.170.0" },
    ];
    dismissCliUpdateVersions(batch);

    expect(JSON.parse(storage.get(CLI_UPDATES_DISMISSED_VERSIONS_KEY) ?? "{}")).toEqual({
      "claude-code": "1.2.0",
      codex: "0.170.0",
    });

    // Reload from storage to confirm persistence across sessions.
    reloadOpsPreferences();
    const dismissed = opsPreferencesStore.getSnapshot().dismissedCliUpdateVersions;
    expect(areCliUpdatesDismissed(batch, dismissed)).toBe(true);
    // Remaining subset of the same versions stays silenced.
    expect(
      areCliUpdatesDismissed([{ harnessId: "claude-code", latestVersion: "1.2.0" }], dismissed),
    ).toBe(true);
    // Any CLI publishing a newer version resurfaces the reminder.
    expect(
      areCliUpdatesDismissed(
        [
          { harnessId: "claude-code", latestVersion: "1.2.1" },
          { harnessId: "codex", latestVersion: "0.170.0" },
        ],
        dismissed,
      ),
    ).toBe(false);
    // A newly available CLI resurfaces the reminder.
    expect(
      areCliUpdatesDismissed(
        [...batch, { harnessId: "gemini-cli", latestVersion: "0.5.0" }],
        dismissed,
      ),
    ).toBe(false);

    // Toggling the master switch off and back on clears dismissed versions.
    setCliUpdatesMuted(true);
    expect(opsPreferencesStore.getSnapshot().dismissedCliUpdateVersions).toEqual({
      "claude-code": "1.2.0",
      codex: "0.170.0",
    });
    setCliUpdatesMuted(false);
    expect(opsPreferencesStore.getSnapshot().dismissedCliUpdateVersions).toEqual({});
    expect(storage.has(CLI_UPDATES_DISMISSED_VERSIONS_KEY)).toBe(false);
  });

  it("migrates legacy right-edge top ratio and ignores blank stored values", () => {
    storage.set(QUOTA_ORB_TOP_RATIO_KEY, "0.62");
    reloadOpsPreferences();
    expect(opsPreferencesStore.getSnapshot()).toMatchObject({
      quotaOrbPosition: { xRatio: 1, yRatio: 0.62, edge: "right" },
      hasCustomOrbPosition: true,
    });

    storage.set(QUOTA_ORB_TOP_RATIO_KEY, "   ");
    reloadOpsPreferences();
    expect(opsPreferencesStore.getSnapshot()).toMatchObject({
      quotaOrbPosition: DEFAULT_ORB_POSITION,
      hasCustomOrbPosition: false,
    });
  });

  it("round-trips free-floating and 4-edge dropped positions without release jump", () => {
    for (const [width, height, mobile] of [
      [1440, 900, false],
      [390, 667, true],
    ] as const) {
      for (const [dropX, dropY] of [
        [20, 300],
        [width - 20, 300],
        [width / 2, 20],
        [width / 2, height - 20],
        [width * 0.45, height * 0.4],
      ] as const) {
        const dropped = buildDroppedOrbPosition(dropX, dropY, width, height);
        setQuotaOrbPosition(dropped);
        const persisted = opsPreferencesStore.getSnapshot();
        const first = resolveOrbAnchor(dropped, width, height, mobile, true);
        const second = resolveOrbAnchor(
          persisted.quotaOrbPosition,
          width,
          height,
          mobile,
          persisted.hasCustomOrbPosition,
        );
        expect(second).toEqual(first);
      }
    }
  });

  it("shares and syncs Harness and npm Codex CLI update state through CliInstallationCache", () => {
    let clock = 1_000;
    const cache = createCliInstallationCache({ now: () => clock });
    const listener = vi.fn();
    const unsubscribe = cache.subscribe(listener);

    cache.setHarness(
      "claude-code",
      {
        currentVersion: "2.1.337",
        latestVersion: "2.1.339",
        updateAvailable: true,
        canUpdate: true,
      },
      { pluginName: "Claude Code" },
    );
    cache.setCodex({
      currentVersion: "0.165.0",
      latestVersion: "0.172.0",
      updateAvailable: true,
      canInstall: false,
      canUpdate: true,
      source: "cli",
      installChannel: "npm",
      status: {
        status: "ready",
        source: "cli",
        installChannel: "npm",
        executablePath: "/usr/local/bin/codex",
        version: "0.165.0",
        minimumVersion: "0.161.0",
        rejectedCandidate: null,
        running: true,
        errorMessage: null,
      },
    });
    expect(listener).toHaveBeenCalledTimes(2);
    expect(summarizeCachedCliUpdates(cache).map((item) => item.harnessId)).toEqual([
      "claude-code",
      "codex",
    ]);

    // Updating Claude Code removes it immediately while preserving Codex.
    cache.setHarness("claude-code", {
      currentVersion: "2.1.339",
      latestVersion: "2.1.339",
      updateAvailable: false,
      canUpdate: true,
    });
    expect(cache.getHarness("claude-code")?.pluginName).toBe("Claude Code");
    expect(summarizeCachedCliUpdates(cache).map((item) => item.harnessId)).toEqual(["codex"]);

    // Desktop-bundled Codex is excluded from CLI auto-updates even when a newer version exists.
    const desktopCodex = codexInstallationToCliCheckInput({
      currentVersion: "0.165.0",
      latestVersion: "0.175.0",
      updateAvailable: true,
      canInstall: false,
      canUpdate: false,
      source: "desktop",
      installChannel: "desktop",
      status: {
        status: "ready",
        source: "desktop",
        installChannel: "desktop",
        executablePath: "/Applications/Codex.app/Contents/Resources/codex",
        version: "0.165.0",
        minimumVersion: "0.161.0",
        rejectedCandidate: null,
        running: true,
        errorMessage: null,
      },
    });
    expect(desktopCodex).not.toBeNull();
    expect(summarizeCliUpdates(desktopCodex ? [desktopCodex] : [])).toEqual([]);

    // Entries expire once TTL elapses.
    clock += CLI_INSTALLATION_CACHE_TTL_MS + 1;
    expect(cache.getHarness("claude-code")).toBeUndefined();
    expect(cache.getCodex()).toBeUndefined();
    expect(summarizeCachedCliUpdates(cache)).toEqual([]);
    unsubscribe();
  });
});

describe("selectOrbWindowPair", () => {
  const quotaWindow = (
    overrides: Partial<OpsQuotaWindow> & { label: string; usedPercent: number },
  ): OpsQuotaWindow => ({
    remainingPercent: 100 - overrides.usedPercent,
    tone: "normal",
    ...overrides,
  });

  const asAccount = (windows: OpsQuotaWindow[]): OpsAccountQuota =>
    ({ windows }) as OpsAccountQuota;

  it("pairs the 5-hour and account-level 7-day windows for zhipu-style accounts", () => {
    const account = asAccount([
      quotaWindow({ label: "5-hour window", period: "five_hour", usedPercent: 15 }),
      quotaWindow({ label: "7 天额度", period: "seven_day", usedPercent: 90 }),
      quotaWindow({
        label: "Monthly tool calls",
        period: "monthly",
        scopeLabel: "Tool calls",
        usedPercent: 6.3,
      }),
    ]);
    expect(selectOrbWindowPair(account)).toEqual({
      outer: expect.objectContaining({ period: "five_hour" }),
      inner: expect.objectContaining({ period: "seven_day" }),
    });
  });

  it("pairs model-scoped windows after the account-level 7-day window", () => {
    const account = asAccount([
      quotaWindow({ label: "5-hour window", period: "five_hour", usedPercent: 15 }),
      quotaWindow({ label: "7 天额度", period: "seven_day", usedPercent: 90 }),
      quotaWindow({
        label: "Opus · 7 天",
        period: "seven_day",
        scopeLabel: "Opus",
        usedPercent: 40,
      }),
      quotaWindow({
        label: "Sonnet · 7 天",
        period: "seven_day",
        scopeLabel: "Sonnet",
        usedPercent: 55,
      }),
    ]);
    expect(selectOrbWindowPair(account)).toEqual({
      outer: expect.objectContaining({ label: "5-hour window" }),
      inner: expect.objectContaining({ label: "7 天额度" }),
    });
  });

  it("maps periods over arrival order (kimi-style reversed detail order)", () => {
    const account = asAccount([
      quotaWindow({ label: "周额度", period: "weekly", usedPercent: 25 }),
      quotaWindow({ label: "5 小时额度", period: "five_hour", usedPercent: 75 }),
    ]);
    expect(selectOrbWindowPair(account)).toEqual({
      outer: expect.objectContaining({ period: "five_hour" }),
      inner: expect.objectContaining({ period: "weekly" }),
    });
  });

  it("pairs the longest period when no 7-day window exists", () => {
    const account = asAccount([
      quotaWindow({ label: "5-hour window", period: "five_hour", usedPercent: 15 }),
      quotaWindow({ label: "Weekly", period: "weekly", usedPercent: 40 }),
      quotaWindow({
        label: "Monthly tool calls",
        period: "monthly",
        scopeLabel: "Tool calls",
        usedPercent: 6.3,
      }),
    ]);
    expect(selectOrbWindowPair(account)).toEqual({
      outer: expect.objectContaining({ period: "five_hour" }),
      inner: expect.objectContaining({ period: "monthly" }),
    });
  });

  it("keeps detail order when every candidate shares one period band", () => {
    const account = asAccount([
      quotaWindow({ label: "Auto", period: "monthly", usedPercent: 10 }),
      quotaWindow({ label: "API", period: "monthly", usedPercent: 80 }),
    ]);
    expect(selectOrbWindowPair(account)).toEqual({
      outer: expect.objectContaining({ label: "Auto" }),
      inner: expect.objectContaining({ label: "API" }),
    });
  });

  it("pairs the 7-day window with monthly when no shorter window exists", () => {
    const account = asAccount([
      quotaWindow({ label: "7 天额度", period: "seven_day", usedPercent: 90 }),
      quotaWindow({ label: "Monthly", period: "monthly", usedPercent: 40 }),
    ]);
    expect(selectOrbWindowPair(account)).toEqual({
      outer: expect.objectContaining({ period: "seven_day" }),
      inner: expect.objectContaining({ period: "monthly" }),
    });
  });

  it("keeps monthly inside when a second 7-day window follows the outer one", () => {
    const account = asAccount([
      quotaWindow({ label: "7 天额度", period: "seven_day", usedPercent: 90 }),
      quotaWindow({ label: "Bonus · 7 天", period: "seven_day", usedPercent: 20 }),
      quotaWindow({ label: "Monthly", period: "monthly", usedPercent: 40 }),
    ]);
    expect(selectOrbWindowPair(account)).toEqual({
      outer: expect.objectContaining({ label: "7 天额度" }),
      inner: expect.objectContaining({ label: "Monthly" }),
    });
  });

  it("never lets an unknown period take the outer ring", () => {
    // Copilot-style adapters emit the literal "unknown" periodType.
    expect(
      selectOrbWindowPair(
        asAccount([
          quotaWindow({ label: "Pool", period: "unknown", usedPercent: 70 }),
          quotaWindow({ label: "Monthly", period: "monthly", usedPercent: 40 }),
        ]),
      ),
    ).toEqual({
      outer: expect.objectContaining({ period: "monthly" }),
      inner: expect.objectContaining({ label: "Pool" }),
    });
    expect(
      selectOrbWindowPair(
        asAccount([
          quotaWindow({ label: "7 天额度", period: "seven_day", usedPercent: 90 }),
          quotaWindow({ label: "Monthly", period: "monthly", usedPercent: 40 }),
          quotaWindow({ label: "Pool", period: "unknown", usedPercent: 70 }),
        ]),
      ),
    ).toEqual({
      outer: expect.objectContaining({ period: "seven_day" }),
      inner: expect.objectContaining({ period: "monthly" }),
    });
  });

  it("treats a missing period like an unknown one", () => {
    expect(
      selectOrbWindowPair(
        asAccount([
          quotaWindow({ label: "Monthly", period: "monthly", usedPercent: 40 }),
          quotaWindow({ label: "Pool", usedPercent: 70 }),
        ]),
      ),
    ).toEqual({
      outer: expect.objectContaining({ period: "monthly" }),
      inner: expect.objectContaining({ label: "Pool" }),
    });
    expect(
      selectOrbWindowPair(
        asAccount([
          quotaWindow({ label: "Pool A", usedPercent: 10 }),
          quotaWindow({ label: "Pool B", usedPercent: 70 }),
        ]),
      ),
    ).toEqual({
      outer: expect.objectContaining({ label: "Pool A" }),
      inner: expect.objectContaining({ label: "Pool B" }),
    });
  });

  it("ranks daily above the weekly band", () => {
    const account = asAccount([
      quotaWindow({ label: "Daily", period: "daily", usedPercent: 30 }),
      quotaWindow({ label: "Weekly", period: "seven_day", usedPercent: 60 }),
    ]);
    expect(selectOrbWindowPair(account)).toEqual({
      outer: expect.objectContaining({ period: "daily" }),
      inner: expect.objectContaining({ period: "seven_day" }),
    });
  });

  it("returns undefined when three pools share one period band", () => {
    expect(
      selectOrbWindowPair(
        asAccount([
          quotaWindow({ label: "Pool A", period: "unknown", usedPercent: 10 }),
          quotaWindow({ label: "Pool B", period: "unknown", usedPercent: 70 }),
          quotaWindow({ label: "Pool C", period: "unknown", usedPercent: 40 }),
        ]),
      ),
    ).toBeUndefined();
  });

  it("returns undefined for a single window", () => {
    expect(
      selectOrbWindowPair(
        asAccount([quotaWindow({ label: "5-hour window", period: "five_hour", usedPercent: 15 })]),
      ),
    ).toBeUndefined();
  });
});

describe("quota orb account visibility model", () => {
  const quota = (
    overrides: Partial<OpsAccountQuota> & { accountKey: string; harnessId: string },
  ): OpsAccountQuota => ({
    id: overrides.accountKey,
    harnessName: overrides.harnessId,
    shortName: overrides.harnessId,
    windows: [],
    ...overrides,
  });

  it("builds stable account keys without indexes or plan churn", () => {
    expect(codexAccountKey("acct-1")).toBe("codex:acct-1");
    // Label and email both persist in the identity, so one mailbox on two Providers of the
    // same Harness never shares a key.
    expect(
      harnessReportedAccountKeys("pi", [
        "A@B.com",
        "Team seat",
        "Anthropic\x00dev@x.example",
        "OpenAI Codex\x00dev@x.example",
        "",
      ]),
    ).toEqual([
      "harness:pi:a@b.com",
      "harness:pi:team seat",
      "harness:pi:anthropic\x00dev@x.example",
      "harness:pi:openai codex\x00dev@x.example",
      "harness:pi:default",
    ]);
    // Same identity always maps to the same key regardless of sibling ordering.
    expect(harnessAccountKey("pi", "A@B.com")).toBe(harnessAccountKey("pi", "a@b.com "));
  });

  it("caps desktop orbs by viewport height and keeps the mobile compact cap", () => {
    expect(computeMaxVisibleOrbs(900, false)).toBe(10);
    expect(computeMaxVisibleOrbs(720, false)).toBe(8);
    expect(computeMaxVisibleOrbs(500, false)).toBe(5);
    expect(computeMaxVisibleOrbs(120, false)).toBe(1);
    expect(computeMaxVisibleOrbs(900, true)).toBe(3);
  });

  it("skips a harness probe only when every known account is hidden", () => {
    const hidden = new Set(["harness:pi:a@b.com"]);
    expect(
      shouldSkipHarnessProbe("pi", hidden, {
        pi: ["harness:pi:a@b.com", "harness:pi:second"],
      }),
    ).toBe(false);
    expect(
      shouldSkipHarnessProbe("pi", new Set([...hidden, "harness:pi:second"]), {
        pi: ["harness:pi:a@b.com", "harness:pi:second"],
      }),
    ).toBe(true);
    // Never-probed Harnesses must always be probed.
    expect(shouldSkipHarnessProbe("grok", hidden, {})).toBe(false);
  });

  it("derives the passive probe filter from hidden preferences", () => {
    expect(buildQuotaProbeFilter([], {})).toBeUndefined();
    const filter = buildQuotaProbeFilter(
      [
        { key: "codex:acct-1", harnessId: "codex" },
        { key: "harness:pi:a@b.com", harnessId: "pi" },
      ],
      { pi: ["harness:pi:a@b.com"] },
    );
    expect(filter).toEqual({
      hiddenCodexKeys: new Set(["codex:acct-1"]),
      skippedHarnessIds: new Set(["pi"]),
    });
  });

  it("gives same-mailbox provider accounts distinct stable keys", () => {
    const accounts = summarizeAccountQuotas({
      locale: "zh-CN",
      labels: ZH_LABELS,
      codexAccounts: [],
      harnessInspections: [
        {
          harnessId: "omp",
          harnessName: "OMP",
          account: undefined,
          accounts: [
            {
              label: "Anthropic",
              email: "dev@x.example",
              credits: { periodType: "monthly", usedPercent: 20 },
            },
            {
              label: "OpenAI Codex",
              email: "dev@x.example",
              credits: { periodType: "monthly", usedPercent: 30 },
            },
            { credits: { periodType: "monthly", usedPercent: 40 } },
            { credits: { periodType: "monthly", usedPercent: 50 } },
          ],
        },
      ],
    });
    const keys = accounts.map((account) => account.accountKey);
    // Four distinct keys regardless of sort order: one switch governs exactly one account.
    expect(new Set(keys).size).toBe(keys.length);
    expect([...keys].sort()).toEqual(
      [
        "harness:omp:anthropic\u0000dev@x.example",
        "harness:omp:openai codex\u0000dev@x.example",
        "harness:omp:default",
        "harness:omp:default#2",
      ].sort(),
    );
  });

  it("blocks live merges that would resurrect hidden accounts", () => {
    const hidden = [
      { key: "codex:acct-1", harnessId: "codex" },
      { key: "harness:pi:x", harnessId: "pi" },
    ];
    const knownKeys = { pi: ["harness:pi:x"] };
    // Fully hidden Harness: sessions must not resurrect it.
    expect(shouldBlockLiveQuotaMerge([], { harnessId: "pi" }, hidden, knownKeys)).toBe(true);
    // Hidden Codex account on a cold start (no loaded Codex entry): the synthesized
    // placeholder would carry a bogus key, so the merge is blocked.
    expect(shouldBlockLiveQuotaMerge([], { harnessId: "codex" }, hidden, knownKeys)).toBe(true);
    // A loaded Codex account (visible sibling) keeps receiving live updates.
    expect(
      shouldBlockLiveQuotaMerge(
        [quota({ accountKey: "codex:acct-2", harnessId: "codex" })],
        { harnessId: "codex" },
        hidden,
        knownKeys,
      ),
    ).toBe(false);
    // A hidden remote subscription must not suppress a new local session.
    expect(
      shouldBlockLiveQuotaMerge(
        [],
        { harnessId: "codex" },
        [{ key: "device:peer", harnessId: "codex" }],
        {},
      ),
    ).toBe(false);
    // Nothing hidden: merges always flow.
    expect(shouldBlockLiveQuotaMerge([], { harnessId: "codex" }, [], {})).toBe(false);
    expect(shouldBlockLiveQuotaMerge([], { harnessId: "grok" }, hidden, knownKeys)).toBe(false);
  });

  it("keeps skipped accounts in reconcile so re-enabling renders without a blank flash", () => {
    const previous = [
      quota({
        accountKey: "codex:a",
        harnessId: "codex",
        tightest: { label: "5h", usedPercent: 10, remainingPercent: 90, tone: "normal" },
      }),
      quota({ accountKey: "harness:pi:x", harnessId: "pi" }),
      quota({ accountKey: "harness:kimi:y", harnessId: "kimi-code" }),
    ];
    const fetched = [
      quota({
        accountKey: "codex:a",
        harnessId: "codex",
        tightest: { label: "5h", usedPercent: 10, remainingPercent: 90, tone: "normal" },
      }),
      quota({ accountKey: "harness:kimi:y", harnessId: "kimi-code" }),
    ];
    const outcome = {
      codexOk: true,
      harnessOk: true,
      accounts: fetched,
      skippedAccountKeys: new Set(["harness:pi:x"]),
      skippedHarnessIds: new Set<string>(),
    };
    const merged = reconcileFetchedAccountQuotas(previous, outcome);
    expect(merged.accounts.map((account) => account.accountKey)).toEqual([
      "codex:a",
      "harness:kimi:y",
      "harness:pi:x",
    ]);
    expect(merged.shouldAdvanceTimestamp).toBe(true);

    // Without skip metadata the fetch result replaces wholesale, as before.
    const replaced = reconcileFetchedAccountQuotas(previous, {
      codexOk: true,
      harnessOk: true,
      accounts: fetched,
    });
    expect(replaced.accounts.map((account) => account.accountKey)).toEqual([
      "codex:a",
      "harness:kimi:y",
    ]);
  });
});

describe("quota orb hidden-account preferences", () => {
  const storage = new Map<string, string>();

  beforeEach(() => {
    storage.clear();
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        localStorage: {
          getItem: (key: string) => storage.get(key) ?? null,
          setItem: (key: string, value: string) => {
            storage.set(key, value);
          },
          removeItem: (key: string) => {
            storage.delete(key);
          },
        },
      },
    });
    reloadOpsPreferences();
  });

  const piEntry = (key: string): HiddenQuotaOrbAccount => ({
    key,
    harnessId: "pi",
    harnessName: "Pi",
    accountLabel: key.endsWith("a@b.com") ? "a@b.com" : undefined,
  });

  it("persists hidden entries with harness keys and restores them after reload", () => {
    setQuotaOrbAccountHidden(piEntry("harness:pi:a@b.com"), [
      "harness:pi:a@b.com",
      "harness:pi:second",
    ]);
    expect(opsPreferencesStore.getSnapshot().quotaOrbHiddenAccounts).toEqual([
      piEntry("harness:pi:a@b.com"),
    ]);
    expect(opsPreferencesStore.getSnapshot().knownHarnessAccountKeys).toEqual({
      pi: ["harness:pi:a@b.com", "harness:pi:second"],
    });

    reloadOpsPreferences();
    expect(opsPreferencesStore.getSnapshot().quotaOrbHiddenAccounts).toHaveLength(1);

    // Re-showing the last hidden account clears the harness bookkeeping and the storage row.
    setQuotaOrbAccountVisible("harness:pi:a@b.com");
    expect(opsPreferencesStore.getSnapshot().quotaOrbHiddenAccounts).toEqual([]);
    expect(opsPreferencesStore.getSnapshot().knownHarnessAccountKeys).toEqual({});
    expect(storage.get(QUOTA_ORB_HIDDEN_ACCOUNTS_KEY)).toBeUndefined();
  });

  it("syncs observed harness keys only while a harness still hides an account", () => {
    setQuotaOrbAccountHidden(piEntry("harness:pi:a@b.com"));
    syncKnownHarnessAccountKeys("pi", ["harness:pi:a@b.com", "harness:pi:new"]);
    expect(opsPreferencesStore.getSnapshot().knownHarnessAccountKeys).toEqual({
      pi: ["harness:pi:a@b.com", "harness:pi:new"],
    });

    // Nothing hidden for this harness: no bookkeeping is kept.
    syncKnownHarnessAccountKeys("grok", ["harness:grok:one"]);
    expect(opsPreferencesStore.getSnapshot().knownHarnessAccountKeys).toEqual({
      pi: ["harness:pi:a@b.com", "harness:pi:new"],
    });

    setQuotaOrbAccountVisible("harness:pi:a@b.com");
    syncKnownHarnessAccountKeys("pi", ["harness:pi:a@b.com"]);
    expect(opsPreferencesStore.getSnapshot().knownHarnessAccountKeys).toEqual({});
  });

  it("drops corrupt storage rows instead of failing the load", () => {
    storage.set(
      QUOTA_ORB_HIDDEN_ACCOUNTS_KEY,
      JSON.stringify({
        accounts: [
          { key: "harness:pi:ok", harnessId: "pi", harnessName: "Pi" },
          { key: "" },
          "junk",
          { key: "harness:pi:ok", harnessId: "pi", harnessName: "Pi" },
        ],
        knownHarnessKeys: { pi: ["harness:pi:ok"], bad: "nope" },
      }),
    );
    reloadOpsPreferences();
    expect(opsPreferencesStore.getSnapshot().quotaOrbHiddenAccounts).toEqual([
      { key: "harness:pi:ok", harnessId: "pi", harnessName: "Pi" },
    ]);
    expect(opsPreferencesStore.getSnapshot().knownHarnessAccountKeys).toEqual({
      pi: ["harness:pi:ok"],
    });

    storage.set(QUOTA_ORB_HIDDEN_ACCOUNTS_KEY, "{not json");
    reloadOpsPreferences();
    expect(opsPreferencesStore.getSnapshot().quotaOrbHiddenAccounts).toEqual([]);
  });

  it("persists custom ring order, resets cleanly, and ignores corrupt values", () => {
    setQuotaOrbAccountOrder([
      "harness:deepseek-harness:default",
      "codex:acct-1",
      "harness:deepseek-harness:default",
      "  ",
    ]);
    expect(opsPreferencesStore.getSnapshot().quotaOrbAccountOrder).toEqual([
      "harness:deepseek-harness:default",
      "codex:acct-1",
    ]);
    expect(JSON.parse(storage.get(QUOTA_ORB_ACCOUNT_ORDER_KEY) ?? "[]")).toEqual([
      "harness:deepseek-harness:default",
      "codex:acct-1",
    ]);

    reloadOpsPreferences();
    expect(opsPreferencesStore.getSnapshot().quotaOrbAccountOrder).toEqual([
      "harness:deepseek-harness:default",
      "codex:acct-1",
    ]);

    resetQuotaOrbAccountOrder();
    expect(opsPreferencesStore.getSnapshot().quotaOrbAccountOrder).toEqual([]);
    expect(storage.get(QUOTA_ORB_ACCOUNT_ORDER_KEY)).toBeUndefined();

    storage.set(QUOTA_ORB_ACCOUNT_ORDER_KEY, "{bad");
    reloadOpsPreferences();
    expect(opsPreferencesStore.getSnapshot().quotaOrbAccountOrder).toEqual([]);
  });

  it("applies custom ring order ahead of newly observed accounts and preserves hidden slots", () => {
    const accounts = [
      { accountKey: "codex:acct-1" },
      { accountKey: "harness:antigravity:default" },
      { accountKey: "harness:deepseek-harness:default" },
      { accountKey: "harness:workbuddy-cn:default" },
    ];

    expect(orderQuotaOrbAccounts(accounts, [])).toBe(accounts);
    expect(
      orderQuotaOrbAccounts(accounts, [
        "harness:workbuddy-cn:default",
        "harness:deepseek-harness:default",
      ]).map((item) => item.accountKey),
    ).toEqual([
      "harness:workbuddy-cn:default",
      "harness:deepseek-harness:default",
      "codex:acct-1",
      "harness:antigravity:default",
    ]);

    const firstMove = reorderQuotaOrbAccountKeys(
      accounts.map((item) => item.accountKey),
      [],
      "harness:workbuddy-cn:default",
      "codex:acct-1",
    );
    expect(firstMove).toEqual([
      "harness:workbuddy-cn:default",
      "codex:acct-1",
      "harness:antigravity:default",
      "harness:deepseek-harness:default",
    ]);

    // Reordering while Antigravity is hidden keeps Antigravity in its saved slot.
    const moveWithHidden = reorderQuotaOrbAccountKeys(
      ["harness:workbuddy-cn:default", "codex:acct-1", "harness:deepseek-harness:default"],
      firstMove,
      "harness:deepseek-harness:default",
      "harness:workbuddy-cn:default",
    );
    expect(moveWithHidden).toEqual([
      "harness:deepseek-harness:default",
      "harness:workbuddy-cn:default",
      "harness:antigravity:default",
      "codex:acct-1",
    ]);

    // First reorder when a hidden account exists preserves its slot from the default order.
    const firstMoveWithHidden = reorderQuotaOrbAccountKeys(
      ["codex:acct-1", "harness:deepseek-harness:default", "harness:workbuddy-cn:default"],
      accounts.map((item) => item.accountKey),
      "harness:workbuddy-cn:default",
      "codex:acct-1",
    );
    expect(firstMoveWithHidden).toEqual([
      "harness:workbuddy-cn:default",
      "harness:antigravity:default",
      "codex:acct-1",
      "harness:deepseek-harness:default",
    ]);
  });

  it("distinguishes live placeholders by flag and keeps their default slots during ordering", () => {
    const labels = {
      fiveHour: "5 小时额度",
      fiveHourShort: "5 小时",
      sevenDay: "7 天额度",
      sevenDayShort: "7 天",
      daily: "日额度",
      dailyShort: "日额度",
      weekly: "周额度",
      weeklyShort: "周额度",
      monthly: "月额度",
      monthlyShort: "月额度",
      fallback: "额度",
    };

    const liveMerged = mergeLiveQuotaCredits(
      [],
      {
        harnessId: "codex",
        harnessName: "Codex",
        accountCredits: { periodType: "unknown", creditBalance: { balance: 100 } },
      },
      "zh-CN",
      labels,
    );
    expect(liveMerged[0]?.isLivePlaceholder).toBe(true);
    expect(isSortableQuotaAccount(liveMerged[0]!)).toBe(false);

    // A real account whose id happens to end with ":live" remains sortable.
    const realLiveNamed = {
      id: "codex:live",
      accountKey: "codex:live",
    };
    expect(isSortableQuotaAccount(realLiveNamed)).toBe(true);

    const mixed = [
      { id: "codex:a", accountKey: "codex:a" },
      { id: "pi:live", accountKey: "harness:pi:default", isLivePlaceholder: true },
      { id: "codex:live", accountKey: "codex:live" },
      { id: "harness:grok:0", accountKey: "harness:grok:default" },
    ];
    // Placeholder stays at index 1 even if its key appears in customOrder;
    // unordered stable accounts follow ordered ones in their default relative order.
    expect(
      orderQuotaOrbAccounts(mixed, ["harness:pi:default", "codex:live", "codex:a"]).map(
        (item) => item.id,
      ),
    ).toEqual(["codex:live", "pi:live", "codex:a", "harness:grok:0"]);

    // When no stable account matches customOrder, input order is returned as-is.
    expect(orderQuotaOrbAccounts(mixed, ["harness:pi:default"])).toBe(mixed);
  });
});

describe("Codex Free monthly quota and creditBalance summarization", () => {
  it("retains Codex accounts with monthly window + creditBalance and credits-only Codex accounts", () => {
    const labels = {
      fiveHour: "5 小时额度",
      fiveHourShort: "5 小时",
      sevenDay: "7 天额度",
      sevenDayShort: "7 天",
      daily: "日额度",
      dailyShort: "日额度",
      weekly: "周额度",
      weeklyShort: "周额度",
      monthly: "月额度",
      monthlyShort: "月额度",
      fallback: "额度",
    };

    const summarized = summarizeAccountQuotas({
      codexAccounts: [
        {
          account: {
            accountId: "acct-free",
            label: "free@example.test",
            email: "free@example.test",
            planType: "free",
          },
          usage: {
            accountId: "acct-free",
            usage: null,
            accountCredits: {
              usedPercent: 0,
              periodType: "monthly",
              resetsAt: "2026-12-23T12:00:00.000Z",
              creditBalance: { balance: 62103.09905 },
            },
            freshness: "live",
            observedAt: "2026-12-15T10:00:00.000Z",
          },
        },
        {
          account: {
            accountId: "acct-credits-only",
            label: "credits@example.test",
            email: "credits@example.test",
            planType: "team",
          },
          usage: {
            accountId: "acct-credits-only",
            usage: null,
            accountCredits: {
              periodType: "unknown",
              creditBalance: { balance: 1200 },
            },
            freshness: "live",
            observedAt: "2026-12-15T10:00:00.000Z",
          },
        },
      ],
      harnessInspections: [],
      locale: "zh-CN",
      labels,
    });

    expect(summarized).toHaveLength(2);
    const free = summarized.find((a) => a.accountLabel === "free@example.test");
    expect(free?.plan).toBe("Free");
    expect(free?.tightest?.period).toBe("monthly");
    expect(free?.tightest?.remainingPercent).toBe(100);
    expect(free?.creditBalance).toEqual({ balance: 62103.09905 });

    const creditsOnly = summarized.find((a) => a.accountLabel === "credits@example.test");
    expect(creditsOnly?.tightest).toBeUndefined();
    expect(creditsOnly?.windows).toEqual([]);
    expect(creditsOnly?.creditBalance).toEqual({ balance: 1200 });

    // Live quota merge also retains a credits-only Codex update.
    const merged = mergeLiveQuotaCredits(
      [],
      {
        harnessId: "codex",
        harnessName: "Codex",
        accountCredits: {
          periodType: "unknown",
          creditBalance: { unlimited: true },
        },
      },
      "zh-CN",
      labels,
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]?.creditBalance).toEqual({ unlimited: true });

    const balance = { amount: 355.14, currency: "credits", label: "WorkBuddy" };
    // A finite balance replaces a previously unlimited credits snapshot on the same Harness.
    const replacedByBalance = mergeLiveQuotaCredits(
      merged,
      { harnessId: "codex", harnessName: "Codex", accountBalance: balance },
      "zh-CN",
      labels,
    );
    expect(replacedByBalance[0]?.creditBalance).toBeUndefined();
    expect(replacedByBalance[0]?.balance).toEqual(balance);
    expect(replacedByBalance[0]?.tightest).toBeUndefined();
    expect(replacedByBalance[0]?.windows).toEqual([]);

    // New credits replace the finite balance again.
    const replacedByCredits = mergeLiveQuotaCredits(
      replacedByBalance,
      {
        harnessId: "codex",
        harnessName: "Codex",
        accountCredits: { periodType: "unknown", creditBalance: { unlimited: true } },
      },
      "zh-CN",
      labels,
    );
    expect(replacedByCredits[0]?.balance).toBeUndefined();
    expect(replacedByCredits[0]?.creditBalance).toEqual({ unlimited: true });

    // A single snapshot carrying both keeps both values.
    const both = mergeLiveQuotaCredits(
      [],
      {
        harnessId: "workbuddy",
        harnessName: "WorkBuddy",
        accountCredits: { periodType: "unknown", creditBalance: { unlimited: true } },
        accountBalance: balance,
      },
      "zh-CN",
      labels,
    );
    expect(both[0]?.creditBalance).toEqual({ unlimited: true });
    expect(both[0]?.balance).toEqual(balance);
  });
});
