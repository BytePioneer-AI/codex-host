import { beforeEach, describe, expect, it } from "vitest";
import {
  CLI_UPDATES_MUTED_KEY,
  DEFAULT_ORB_TOP_RATIO,
  QUOTA_ORB_HIDDEN_KEY,
  QUOTA_ORB_TOP_RATIO_KEY,
  opsPreferencesStore,
  reloadOpsPreferences,
  setCliUpdatesMuted,
  setQuotaOrbHidden,
  setQuotaOrbTopRatio,
} from "../src/client/ops-preferences-store.ts";
import {
  formatCompactPercent,
  quotaTone,
  remainingPercent,
  selectOrbQuotas,
  shortHarnessName,
  summarizeAccountQuotas,
  summarizeCliUpdates,
  worstQuotaTone,
  type OpsQuotaPeriodLabels,
} from "../src/client/ops-strip-model.ts";

const LABELS: OpsQuotaPeriodLabels = {
  fiveHour: "5-hour limit",
  fiveHourShort: "5-hour",
  sevenDay: "7-day limit",
  sevenDayShort: "7-day",
  weekly: "Weekly limit",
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
    expect(accounts[1]?.harnessId).toBe("kimi");
    expect(accounts[1]?.tightest?.remainingPercent).toBe(75);
  });

  it("limits floating orb stack to 3 orbs with accurate overflow count", () => {
    const accounts = summarizeAccountQuotas({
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

    const selected = selectOrbQuotas(accounts);
    expect(selected.visible).toHaveLength(3);
    expect(selected.overflowCount).toBe(1);
    expect(shortHarnessName("github-copilot", "GitHub Copilot")).toBe("Copilot");
  });

  it("summarizes CLI updates and filters unknown/up-to-date entries", () => {
    const updates = summarizeCliUpdates([
      {
        plugin: { id: "gemini-cli", name: "Gemini CLI" },
        state: {
          currentVersion: "0.3.1",
          latestVersion: "0.4.0",
          updateAvailable: true,
          canUpdate: true,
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
          canUpdate: false,
        },
      },
    ]);

    expect(updates.map((item) => item.harnessId)).toEqual(["claude-code", "gemini-cli"]);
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
        },
      },
    });
    reloadOpsPreferences();
  });

  it("persists CLI mute, orb visibility, and clamped edge position in localStorage", () => {
    expect(opsPreferencesStore.getSnapshot()).toEqual({
      cliUpdatesMuted: false,
      quotaOrbHidden: false,
      quotaOrbTopRatio: DEFAULT_ORB_TOP_RATIO,
      hasCustomOrbPosition: false,
    });

    setCliUpdatesMuted(true);
    setQuotaOrbHidden(true);
    setQuotaOrbTopRatio(0.95);

    expect(storage.get(CLI_UPDATES_MUTED_KEY)).toBe("1");
    expect(storage.get(QUOTA_ORB_HIDDEN_KEY)).toBe("1");
    expect(storage.get(QUOTA_ORB_TOP_RATIO_KEY)).toBe("0.7800");
    expect(opsPreferencesStore.getSnapshot()).toEqual({
      cliUpdatesMuted: true,
      quotaOrbHidden: true,
      quotaOrbTopRatio: 0.78,
      hasCustomOrbPosition: true,
    });

    setCliUpdatesMuted(false);
    setQuotaOrbHidden(false);
    setQuotaOrbTopRatio(0.02);
    expect(opsPreferencesStore.getSnapshot().quotaOrbTopRatio).toBe(0.14);
  });
});
