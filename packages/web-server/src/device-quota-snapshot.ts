import { createHash } from "node:crypto";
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
  if (
    expected &&
    (expected.accountId !== current.accountId ||
      expected.email !== current.email ||
      expected.planType !== current.planType)
  )
    return;
  const [row] = await readCodex(channel, false, scope, current);
  return { match: row?.subscriptionKey };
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
  return result.accounts.map(
    ({ harnessId, harnessName, credits, balance, plan, email, label }) => ({
      harnessId,
      harnessName,
      credits: credits && displayCredits(credits),
      balance: balance && { amount: balance.amount, currency: balance.currency },
      preferenceKey: preferenceKey(scope, self, harnessId, email, label, balance?.label),
      plan,
    }),
  );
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
