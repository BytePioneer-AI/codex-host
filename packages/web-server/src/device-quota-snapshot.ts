import { createHash } from "node:crypto";
import { sameCodexQuotaIdentity } from "@codexhost/shared-contracts/constants";
import {
  codexAccountListResultSchema,
  codexAccountUsageResultSchema,
  harnessAccountListResultSchema,
  harnessIdSchema,
  type AccountCreditsSnapshot,
  type CodexAccountUsageResult,
  type CodexAccountSummary,
  type DeviceQuotaRow,
} from "@codexhost/shared-contracts";

export interface QuotaChannel {
  request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown>;
}

function displayCredits({ resetCredits: _resetCredits, ...credits }: AccountCreditsSnapshot) {
  return credits;
}

function codexCredits(snapshot: CodexAccountUsageResult): AccountCreditsSnapshot | undefined {
  if (snapshot.accountCredits) return displayCredits(snapshot.accountCredits);
  const usage = snapshot.usage;
  if (!usage) return;
  const windows = [
    ["five_hour", usage.planFiveHourUsedPercent, usage.planFiveHourResetsAtUnix],
    ["seven_day", usage.planSevenDayUsedPercent, usage.planSevenDayResetsAtUnix],
  ] as const;
  const [primary, ...rest] = windows.flatMap(([periodType, usagePercent, reset]) =>
    usagePercent === undefined
      ? []
      : [
          {
            periodType,
            usagePercent,
            ...(reset !== undefined ? { resetsAt: new Date(reset * 1000).toISOString() } : {}),
          },
        ],
  );
  if (!primary) return;
  return {
    periodType: primary.periodType,
    usedPercent: primary.usagePercent,
    resetsAt: primary.resetsAt,
    ...(rest.length
      ? { productUsage: rest.map((window) => ({ ...window, product: "Codex" })) }
      : {}),
  };
}

function preferenceKey(scope: string, ...identity: unknown[]) {
  return createHash("sha256")
    .update(JSON.stringify([scope, "preference", ...identity]))
    .digest("hex");
}

function canIdentifyCodex(account: CodexAccountSummary) {
  return (
    account.planType &&
    account.planType !== "unknown" &&
    (account.accountId !== "current" || ["plus", "pro", "prolite", "go"].includes(account.planType))
  );
}

function codexPreferenceKey(scope: string, account: CodexAccountSummary) {
  const { accountId, email, planType } = account;
  if (!email || !canIdentifyCodex(account)) return;
  return preferenceKey(scope, "codex", accountId, email.trim().toLowerCase(), planType);
}

function subscriptionKey(
  scope: string,
  account: CodexAccountSummary,
  credits: AccountCreditsSnapshot,
) {
  const { accountId, email, planType } = account;
  if (!email || !canIdentifyCodex(account)) return;
  let identity: unknown = accountId;
  if (accountId === "current") {
    // A stable display preference alone is insufficient to merge two subscriptions.
    const periods = [credits, ...(credits.productUsage ?? [])]
      .flatMap(({ periodType, resetsAt }) =>
        periodType && periodType !== "unknown" && resetsAt && Number.isFinite(Date.parse(resetsAt))
          ? [periodType + "/" + Date.parse(resetsAt)]
          : [],
      )
      .sort();
    if (!periods.length) return;
    identity = periods;
  }
  return createHash("sha256")
    .update(JSON.stringify([scope, "codex", identity, email.trim().toLowerCase(), planType]))
    .digest("hex");
}

async function currentAccount(channel: QuotaChannel, cachedIdentity: boolean) {
  const { accounts, currentAccountId } = codexAccountListResultSchema.parse(
    // A headless peer may not have populated its account list. The Host reads with refreshToken: false.
    await channel.request(
      cachedIdentity ? "codexhost/account/list" : "codexhost/account/refresh",
      {},
      5000,
    ),
  );
  return accounts.find(
    (item) => item.accountId === currentAccountId && item.accountId !== "apikey",
  );
}

async function readCodex(
  channel: QuotaChannel,
  refresh: boolean,
  scope: string,
  current: CodexAccountSummary | undefined,
): Promise<DeviceQuotaRow[]> {
  if (!current) return [];
  const snapshot = codexAccountUsageResultSchema.parse(
    await channel.request(
      "codexhost/account/usage/inspect",
      { accountId: current.accountId, refresh },
      14000,
    ),
  );
  if (snapshot.accountId !== current.accountId) throw new Error("Account changed");
  const credits = codexCredits(snapshot);
  if (!credits || (snapshot.freshness === "cached" && !snapshot.observedAt)) return [];
  return [
    {
      harnessId: harnessIdSchema.parse("codex"),
      harnessName: "Codex",
      plan: current.planType,
      credits,
      preferenceKey: codexPreferenceKey(scope, current),
      subscriptionKey: subscriptionKey(scope, current, credits),
      ...(snapshot.freshness === "cached" && snapshot.observedAt
        ? { cachedAt: snapshot.observedAt }
        : {}),
    },
  ];
}

export async function localCodexIdentity(
  channel: QuotaChannel,
  scope: string,
  hiddenIds: readonly string[],
  expected?: Pick<CodexAccountSummary, "accountId" | "email" | "planType">,
) {
  const current = await currentAccount(channel, true);
  if (!current) return;
  if (hiddenIds.includes(current.accountId)) {
    return { hidden: codexPreferenceKey(scope, current) };
  }
  if (expected && !sameCodexQuotaIdentity(expected, current)) return;
  const [row] = await readCodex(channel, false, scope, current);
  return { match: row?.subscriptionKey };
}

function harnessSubscriptionKey(
  scope: string,
  account: {
    harnessId: string;
    email?: string | undefined;
    label?: string | undefined;
    plan?: string | undefined;
    balance?: { label?: string | undefined } | undefined;
  },
) {
  const email = account.email?.trim().toLowerCase();
  if (!email) return;
  const rawLabel = account.label?.trim().toLowerCase();
  // A label echoing the email carries no billing-pool distinction.
  const billingLabel = rawLabel && rawLabel !== email ? rawLabel : "";
  const balanceLabel = account.balance?.label?.trim().toLowerCase() ?? "";
  const plan = account.plan?.trim().toLowerCase() ?? "";
  return createHash("sha256")
    .update(
      JSON.stringify([
        scope,
        "harness",
        account.harnessId,
        email,
        plan,
        billingLabel,
        balanceLabel,
      ]),
    )
    .digest("hex");
}

export async function localHarnessMatches(
  channel: QuotaChannel,
  scope: string,
  expected: readonly {
    key: string;
    harnessId: string;
    email?: string | undefined;
    label?: string | undefined;
    plan?: string | undefined;
    balanceLabel?: string | undefined;
  }[],
): Promise<Map<string, string>> {
  const matches = new Map<string, string>();
  if (!expected.length) return matches;
  const result = harnessAccountListResultSchema.parse(
    await channel.request(
      "codexhost/harness/accounts/list",
      { refresh: false, allowCredentialRefresh: false },
      15000,
    ),
  );
  const actual = new Set<string>();
  for (const account of result.accounts) {
    const key = harnessSubscriptionKey(scope, account);
    if (key) actual.add(key);
  }
  for (const item of expected) {
    const key = harnessSubscriptionKey(scope, {
      harnessId: item.harnessId,
      email: item.email,
      label: item.label,
      plan: item.plan,
      ...(item.balanceLabel ? { balance: { label: item.balanceLabel } } : {}),
    });
    if (key && actual.has(key) && !matches.has(key)) matches.set(key, item.key);
  }
  return matches;
}

async function readHarnesses(
  channel: QuotaChannel,
  refresh: boolean,
  scope: string,
  self: string,
): Promise<DeviceQuotaRow[]> {
  const result = harnessAccountListResultSchema.parse(
    await channel.request(
      "codexhost/harness/accounts/list",
      { refresh, allowCredentialRefresh: false },
      15000,
    ),
  );
  return result.accounts.map(({ harnessId, harnessName, credits, balance, plan, email, label }) => {
    const key = harnessSubscriptionKey(scope, { harnessId, email, label, plan, balance });
    return {
      harnessId,
      harnessName,
      credits: credits && displayCredits(credits),
      balance: balance && { amount: balance.amount, currency: balance.currency },
      preferenceKey: preferenceKey(scope, self, harnessId, email, label, balance?.label),
      ...(key ? { subscriptionKey: key } : {}),
      plan,
    };
  });
}

export async function readDeviceQuota(
  channel: QuotaChannel,
  refresh: boolean,
  scope: string,
  self: string,
) {
  const results = await Promise.allSettled([
    currentAccount(channel, false).then((current) => readCodex(channel, refresh, scope, current)),
    readHarnesses(channel, refresh, scope, self),
  ]);
  return {
    rows: results.flatMap((result) => (result.status === "fulfilled" ? result.value : [])),
    partial: results.some((result) => result.status === "rejected"),
  };
}
