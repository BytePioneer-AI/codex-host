import { afterEach, describe, expect, it } from "vitest";
import {
  getLiveQuotaEntry,
  localQuotaHarnessId,
  publishOrbLiveQuota,
  publishSessionLiveQuota,
  readOrbLiveQuotaCredits,
  resetLiveQuotaStore,
  subscribeLiveQuota,
} from "../src/client/live-quota-store.ts";

describe("live-quota-store orb snapshot seeding", () => {
  afterEach(() => {
    resetLiveQuotaStore();
  });

  it.each(["antigravity", "codex", "claude-code", "workbuddy", "example-plugin"])(
    "keeps remote %s sessions out of the local live quota cache",
    (harnessId) => {
      const credits = { usedPercent: 66, periodType: "five_hour" as const };
      const snapshot =
        harnessId === "workbuddy"
          ? { accountBalance: { amount: 355.14, currency: "credits" } }
          : { accountCredits: credits };
      publishOrbLiveQuota({ harnessId, ...snapshot });
      for (const hostId of ["local", undefined]) {
        const local = localQuotaHarnessId("thread", harnessId, hostId);
        expect(getLiveQuotaEntry(local)).toMatchObject(snapshot);
      }

      // Session IDs must isolate remote drafts even before their host projection arrives.
      for (const [sessionId, hostId] of [
        ["web-remote:thread", "local"],
        ["web-remote:draft-1", undefined],
        ["remote-control:thread", undefined],
        ["thread", "remote-peer:demo"],
      ] as const) {
        const remote = localQuotaHarnessId(sessionId, harnessId, hostId);
        expect(remote).toBeUndefined();
        expect(getLiveQuotaEntry(remote)).toBeUndefined();
      }
    },
  );

  it("seeds already-published orb credits across deduplicated refreshes and isolates harnesses", () => {
    const codexCredits = {
      usedPercent: 35,
      periodType: "five_hour" as const,
      label: "5-hour window",
    };

    expect(readOrbLiveQuotaCredits(undefined)).toBeUndefined();
    expect(readOrbLiveQuotaCredits("codex")).toBeUndefined();

    publishOrbLiveQuota({
      harnessId: "codex",
      harnessName: "Codex",
      accountCredits: codexCredits,
    });
    // Identical orb re-publish is deduplicated in the store; seeding must still read the stored snapshot.
    publishOrbLiveQuota({
      harnessId: "codex",
      harnessName: "Codex",
      accountCredits: { ...codexCredits },
    });

    expect(readOrbLiveQuotaCredits("codex")).toEqual(codexCredits);
    expect(readOrbLiveQuotaCredits("claude-code")).toBeUndefined();

    // Once a newer session quota update replaces the orb entry, orb seeding yields to session data.
    publishSessionLiveQuota({
      harnessId: "codex",
      harnessName: "Codex",
      accountCredits: {
        usedPercent: 40,
        periodType: "five_hour",
        label: "5-hour window",
      },
    });
    expect(readOrbLiveQuotaCredits("codex")).toBeUndefined();
  });

  it("replaces stale unlimited credits with a finite balance and propagates both directions", () => {
    const unlimited = {
      periodType: "unknown" as const,
      creditBalance: { unlimited: true },
    };
    const balance = { amount: 355.14, currency: "credits", label: "WorkBuddy" };
    const seen: Array<string | undefined> = [];
    const unsubscribe = subscribeLiveQuota((entry) => {
      seen.push(
        entry.accountCredits
          ? `credits:${entry.accountCredits.creditBalance?.unlimited === true ? "unlimited" : "other"}`
          : entry.accountBalance
            ? `balance:${entry.accountBalance.amount}`
            : "empty",
      );
    });

    publishOrbLiveQuota({ harnessId: "workbuddy", accountCredits: unlimited });
    expect(readOrbLiveQuotaCredits("workbuddy")).toEqual(unlimited);

    // A finite balance replaces the old orb credits instead of being hidden behind them.
    publishOrbLiveQuota({ harnessId: "workbuddy", accountBalance: balance });
    expect(readOrbLiveQuotaCredits("workbuddy")).toBeUndefined();
    expect(getLiveQuotaEntry("workbuddy")?.accountBalance).toEqual(balance);

    // A newer session credits snapshot replaces the balance again.
    publishSessionLiveQuota({ harnessId: "workbuddy", accountCredits: unlimited });
    expect(getLiveQuotaEntry("workbuddy")?.accountBalance).toBeUndefined();
    expect(readOrbLiveQuotaCredits("workbuddy")).toBeUndefined();

    expect(seen).toEqual(["credits:unlimited", "balance:355.14", "credits:unlimited"]);
    unsubscribe();
  });
});
