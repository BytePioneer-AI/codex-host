import { describe, expect, it } from "vitest";

import {
  harnessAccountInspectResultSchema,
  harnessAccountsChangedSchema,
} from "../src/harness-accounts.js";
import { clientChannelEventSchema } from "../src/client-channel.js";
import { sessionsRecycleResultSchema, type SessionsRecycleResult } from "../src/session-recycle.js";

type Json = Record<string, unknown>;

const UNKNOWN = "futureHostField";

function asList(value: unknown): Json[] {
  return value as Json[];
}

function accountResetsAt(index: number): string {
  return `2026-0${index}-01T00:00:00Z`;
}

function accountSnapshot(): Json {
  return {
    email: "user@example.com",
    label: "Work",
    plan: "plus",
    credits: {
      used: 100,
      limit: 1_000,
      unit: "credits",
      label: "Weekly",
      scope: {
        id: "plus",
        label: "Plus",
        localizations: { en: { label: "Plus plan" } },
      },
      localizations: { en: { label: "Weekly quota", description: "Resets every week" } },
      usedPercent: 10,
      resetsAt: accountResetsAt(1),
      periodType: "weekly",
      productUsage: [
        {
          product: "code",
          periodType: "weekly",
          scope: { id: "code", label: "Code" },
          localizations: { en: { label: "Code" } },
          used: 1,
          limit: 2,
          unit: "requests",
          usagePercent: 50,
        },
      ],
      resetCredits: {
        availableCount: 2,
        nextExpiresAt: accountResetsAt(2),
        expiresAt: [accountResetsAt(2)],
      },
    },
    balance: { amount: 12.5, currency: "USD", label: "Prepaid" },
  };
}

/** A complete result as a newer Host would send it, with every embedded contract populated. */
function fullResult(): Json {
  return {
    released: [{ threadId: "thread-1", harnessId: "pi" }],
    skipped: [{ threadId: "thread-2", harnessId: "pi", reason: "disabled" }],
    prewarmsDiscarded: [{ threadId: "thread-3", harnessId: "pi" }],
    prewarmsSkipped: [{ threadId: "thread-4", harnessId: "pi" }],
    harnesses: [
      {
        harnessId: "pi",
        status: "recycled",
        releasedCount: 1,
        skippedCount: 1,
        prewarmsDiscardedCount: 1,
        prewarmsSkippedCount: 1,
      },
    ],
    accounts: [
      {
        harnessId: "pi",
        harnessName: "Pi",
        account: accountSnapshot(),
        accounts: [accountSnapshot()],
      },
    ],
  };
}

function firstAccountSnapshotOf(result: Json): Json {
  return asList(result.accounts)[0]!.account as Json;
}

function firstCreditsOf(result: Json): Json {
  return firstAccountSnapshotOf(result).credits as Json;
}

function firstProductUsageOf(result: Json): Json {
  return asList(firstCreditsOf(result).productUsage)[0]!;
}

/** `safeParse` succeeds and the unknown key is gone, while every known field survives. */
function parseRecycleResult(value: unknown): SessionsRecycleResult {
  const parsed = sessionsRecycleResultSchema.safeParse(value);
  if (!parsed.success)
    throw new Error(`Recycle result was rejected: ${JSON.stringify(parsed.error.issues)}`);
  return parsed.data;
}

describe("Session recycle result contract", () => {
  it("accepts a complete Host result", () => {
    expect(parseRecycleResult(fullResult())).toEqual(fullResult());
  });

  it.each([
    { layer: "the top level", inject: (result: Json) => void (result[UNKNOWN] = true) },
    {
      layer: "harnesses[]",
      inject: (result: Json) => void (asList(result.harnesses)[0]![UNKNOWN] = true),
    },
    {
      layer: "accounts[]",
      inject: (result: Json) => void (asList(result.accounts)[0]![UNKNOWN] = true),
    },
    {
      layer: "account",
      inject: (result: Json) => void (firstAccountSnapshotOf(result)[UNKNOWN] = true),
    },
    { layer: "credits", inject: (result: Json) => void (firstCreditsOf(result)[UNKNOWN] = true) },
    {
      layer: "credits.scope",
      inject: (result: Json) => void ((firstCreditsOf(result).scope as Json)[UNKNOWN] = true),
    },
    {
      layer: "credits.localizations.en",
      inject: (result: Json) =>
        void (((firstCreditsOf(result).localizations as Json).en as Json)[UNKNOWN] = true),
    },
    {
      layer: "productUsage[]",
      inject: (result: Json) => void (firstProductUsageOf(result)[UNKNOWN] = true),
    },
    {
      layer: "productUsage[].scope",
      inject: (result: Json) => void ((firstProductUsageOf(result).scope as Json)[UNKNOWN] = true),
    },
    {
      layer: "productUsage[].localizations.en",
      inject: (result: Json) =>
        void (((firstProductUsageOf(result).localizations as Json).en as Json)[UNKNOWN] = true),
    },
    {
      layer: "resetCredits",
      inject: (result: Json) =>
        void ((firstCreditsOf(result).resetCredits as Json)[UNKNOWN] = true),
    },
    {
      layer: "balance",
      inject: (result: Json) =>
        void ((firstAccountSnapshotOf(result).balance as Json)[UNKNOWN] = true),
    },
  ])("strips an unknown field a newer Host adds to $layer", ({ inject }) => {
    const value = fullResult();
    inject(value);
    // The Account route schemas stay strict; only the recycle result they are embedded in strips.
    expect(parseRecycleResult(value)).toEqual(fullResult());
  });

  it("keeps the status and quota checks of the contracts it embeds", () => {
    const withHarnessStatus = (status: string, reason?: string) => ({
      ...fullResult(),
      harnesses: [{ harnessId: "codex", status, ...(reason === undefined ? {} : { reason }) }],
    });
    for (const status of ["unsupported", "recycle", "Recycled", ""])
      expect(sessionsRecycleResultSchema.safeParse(withHarnessStatus(status)).success).toBe(false);
    // `unsupported` is only the official codex Harness, reported as a skip rather than a status.
    expect(parseRecycleResult(withHarnessStatus("skipped", "unsupported"))).toMatchObject({
      harnesses: [{ harnessId: "codex", status: "skipped", reason: "unsupported" }],
    });

    const withAccount = (account: Json) => ({
      ...fullResult(),
      accounts: [{ harnessId: "pi", harnessName: "Pi", account }],
    });
    // An Account snapshot is telemetry, never a login record: identity alone reports no quota.
    expect(
      sessionsRecycleResultSchema.safeParse(withAccount({ email: "user@example.com" })).success,
    ).toBe(false);
    expect(
      sessionsRecycleResultSchema.safeParse(
        withAccount({ balance: { amount: 1, currency: "USD" } }),
      ).success,
    ).toBe(true);
    const credits = (overrides: Json) => ({
      credits: { ...(accountSnapshot().credits as Json), ...overrides },
    });
    for (const overrides of [{ usedPercent: 101 }, { usedPercent: -1 }, { periodType: undefined }])
      expect(sessionsRecycleResultSchema.safeParse(withAccount(credits(overrides))).success).toBe(
        false,
      );
    // Locales are record keys, not fields: an unknown locale is rejected rather than stripped.
    const localizations = (entries: Json) => ({
      credits: { ...(accountSnapshot().credits as Json), localizations: entries },
    });
    expect(
      sessionsRecycleResultSchema.safeParse(
        withAccount(localizations({ en: { label: "Quota", [UNKNOWN]: true } })),
      ).success,
    ).toBe(true);
    expect(
      sessionsRecycleResultSchema.safeParse(withAccount(localizations({ [UNKNOWN]: {} }))).success,
    ).toBe(false);
    // The Account route's limit of 16 locales is kept: a 17th valid locale is rejected.
    const seventeenLocales = Object.fromEntries(
      [
        "en",
        "fr",
        "de",
        "es",
        "it",
        "pt",
        "nl",
        "sv",
        "da",
        "fi",
        "no",
        "pl",
        "cs",
        "sk",
        "hu",
        "ro",
        "ja",
      ].map((locale) => [locale, { label: "Quota" }]),
    );
    expect(
      sessionsRecycleResultSchema.safeParse(withAccount(localizations(seventeenLocales))).success,
    ).toBe(false);
  });

  it("keeps the Account inspection route strict", () => {
    const result = { harnessId: "pi", harnessName: "Pi", account: accountSnapshot() };
    expect(harnessAccountInspectResultSchema.parse(result)).toEqual(result);
    // An older client of the Account route must still reject a field it cannot interpret.
    expect(
      harnessAccountInspectResultSchema.safeParse({ ...result, [UNKNOWN]: true }).success,
    ).toBe(false);
    expect(
      harnessAccountInspectResultSchema.safeParse({
        ...result,
        account: { ...accountSnapshot(), [UNKNOWN]: true },
      }).success,
    ).toBe(false);
  });
});

describe("Harness Account change notifications", () => {
  const cursor = { epoch: "4f8d9b1e-6f1a-4f4e-9d5b-0b5c6a7d8e9f", sequence: 7 };

  it("carries the changed Harness through the client channel", () => {
    for (const event of [
      { type: "harness-accounts-changed", cursor },
      { type: "harness-accounts-changed", cursor, harnessId: "pi" },
    ])
      expect(clientChannelEventSchema.parse(event)).toEqual(event);
    expect(clientChannelEventSchema.safeParse({ type: "harness-accounts-changed" }).success).toBe(
      false,
    );
    expect(
      clientChannelEventSchema.safeParse({
        type: "harness-accounts-changed",
        cursor,
        harnessId: "",
      }).success,
    ).toBe(false);
  });

  it("describes the same notification as a Host method", () => {
    for (const value of [{}, { harnessId: "pi" }])
      expect(harnessAccountsChangedSchema.parse(value)).toEqual(value);
    for (const harnessId of ["", "   ", 42, null])
      expect(harnessAccountsChangedSchema.safeParse({ harnessId }).success).toBe(false);
    // The method notification is not a strict result, so a future field is ignored rather than rejected.
    expect(harnessAccountsChangedSchema.parse({ harnessId: "pi", [UNKNOWN]: true })).toEqual({
      harnessId: "pi",
    });
  });
});
