import type { AccountCreditsSnapshot, HarnessAccountSnapshot } from "@codexhost/shared-contracts";

const ACCOUNT_API = "https://api.commandcode.ai";
const ACCOUNT_TIMEOUT_MS = 8_000;

type UsageWindow = NonNullable<AccountCreditsSnapshot["productUsage"]>[number];

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function amount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function timestamp(value: unknown): string | undefined {
  const rawEpoch = typeof value === "string" && /^\d+$/u.test(value) ? Number(value) : value;
  const epoch = amount(rawEpoch);
  const time =
    epoch !== undefined && epoch > 0
      ? epoch < 1e12
        ? epoch * 1000
        : epoch
      : typeof rawEpoch === "string"
        ? Date.parse(rawEpoch)
        : NaN;
  const date = new Date(time);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

function usageWindow(
  product: string,
  periodType: UsageWindow["periodType"],
  used: number,
  limit: number,
  resetsAt: string | undefined,
): UsageWindow {
  return {
    product,
    ...(periodType ? { periodType } : {}),
    used,
    limit,
    unit: "credits",
    usagePercent: (Math.min(used, limit) / limit) * 100,
    ...(resetsAt ? { resetsAt } : {}),
  };
}

async function accountJson(path: string, apiKey: string, signal: AbortSignal): Promise<unknown> {
  try {
    const response = await fetch(`${ACCOUNT_API}${path}`, {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
      redirect: "error",
      signal,
    });
    return response.ok ? await response.json() : undefined;
  } catch {
    return undefined;
  }
}

export async function readCommandCodeAccountUsage(
  apiKey: string,
  lifecycleSignal: AbortSignal,
): Promise<HarnessAccountSnapshot | null> {
  const signal = AbortSignal.any([lifecycleSignal, AbortSignal.timeout(ACCOUNT_TIMEOUT_MS)]);
  const [creditsResponse, subscriptionResponse] = await Promise.all([
    accountJson("/v1/billing/credits", apiKey, signal),
    accountJson("/v1/billing/subscriptions", apiKey, signal),
  ]);
  const reply = object(creditsResponse);
  if (!reply) return null;

  const subscription = object(subscriptionResponse);
  const planDetails = subscription?.success === true ? object(subscription.data) : undefined;
  const planId = typeof planDetails?.planId === "string" ? planDetails.planId.trim() : undefined;
  const knownGoPlan = planId === "individual-go-v1";
  const plan = knownGoPlan ? "Command Code Go" : planId?.slice(0, 128);
  const credits = object(reply.credits);
  const limits = object(reply.windowLimits);
  const windows: UsageWindow[] = [];
  for (const [key, name, period] of [
    ["fiveHour", "5 hours", "five_hour"],
    ["weekly", "Weekly", "weekly"],
  ] as const) {
    const window = object(limits?.[key]);
    const used = amount(window?.used);
    const cap = amount(window?.cap);
    if (used !== undefined && cap !== undefined && cap > 0) {
      windows.push(usageWindow(name, period, used, cap, timestamp(window?.resetAt)));
    }
  }

  const monthly = amount(credits?.monthlyCredits);
  const hasGoWindow = knownGoPlan && monthly !== undefined && monthly <= 10;
  if (hasGoWindow) {
    windows.push(
      usageWindow("Credits", "monthly", 10 - monthly, 10, timestamp(planDetails?.currentPeriodEnd)),
    );
  }
  const purchased = amount(credits?.purchasedCredits);
  const free = amount(credits?.freeCredits);
  const extra = purchased !== undefined && free !== undefined ? purchased + free : undefined;
  const balance =
    !hasGoWindow && monthly !== undefined && (monthly > 0 || (extra === 0 && !windows.length))
      ? { amount: monthly, currency: "credits" }
      : extra !== undefined && Number.isFinite(extra)
        ? { amount: extra, currency: "USD" }
        : undefined;

  const [primary, ...otherWindows] = windows;
  if (!primary && !balance) return null;
  return {
    ...(plan ? { plan } : {}),
    ...(balance ? { balance } : {}),
    ...(primary
      ? {
          credits: {
            label: primary.product,
            usedPercent: primary.usagePercent,
            periodType: primary.periodType ?? "unknown",
            ...(primary.used !== undefined ? { used: primary.used } : {}),
            ...(primary.limit !== undefined ? { limit: primary.limit } : {}),
            ...(primary.unit ? { unit: primary.unit } : {}),
            ...(primary.resetsAt ? { resetsAt: primary.resetsAt } : {}),
            ...(otherWindows.length ? { productUsage: otherWindows } : {}),
          },
        }
      : {}),
  };
}
