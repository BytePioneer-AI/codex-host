import { afterEach, describe, expect, it } from "vitest";
import {
  publishOrbLiveQuota,
  publishSessionLiveQuota,
  readOrbLiveQuotaCredits,
  resetLiveQuotaStore,
} from "../src/client/live-quota-store.ts";

describe("live-quota-store orb snapshot seeding", () => {
  afterEach(() => {
    resetLiveQuotaStore();
  });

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
});
