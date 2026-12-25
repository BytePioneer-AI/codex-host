import {
  accountCreditsSnapshotSchema,
  type AccountCreditsSnapshot,
} from "@codexhost/shared-contracts";

import type { ClaudePlanLimitEvent, ClaudePlanLimitWindow } from "./transport.js";

export function isoFromUnix(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toISOString();
}

function unixFromIso(iso: string): number | undefined {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return undefined;
  const unix = Math.trunc(ms / 1000);
  return Number.isSafeInteger(unix) ? unix : undefined;
}

function planLimitWindowFromCredits(
  utilizationPercent: number,
  resetsAt: string | undefined,
): ClaudePlanLimitWindow {
  const resetsAtUnix = resetsAt === undefined ? undefined : unixFromIso(resetsAt);
  return {
    utilizationPercent,
    ...(resetsAtUnix !== undefined ? { resetsAtUnix } : {}),
  };
}

/** Inverse of `projectClaudePlanLimitToCredits`, for seeding the cache from an account inspection. */
export function planLimitFromAccountCredits(
  credits: AccountCreditsSnapshot | null | undefined,
): ClaudePlanLimitEvent | null {
  if (!credits || credits.usedPercent === undefined) return null;
  const event: ClaudePlanLimitEvent = {};
  if (credits.periodType === "five_hour") {
    event.fiveHour = planLimitWindowFromCredits(credits.usedPercent, credits.resetsAt);
    const sevenDay = credits.productUsage?.find(
      (product) => product.periodType === "seven_day" && !product.scope,
    );
    if (sevenDay) {
      event.sevenDay = planLimitWindowFromCredits(sevenDay.usagePercent, sevenDay.resetsAt);
    }
  } else if (credits.periodType === "seven_day" && !credits.scope) {
    event.sevenDay = planLimitWindowFromCredits(credits.usedPercent, credits.resetsAt);
  } else {
    return null;
  }
  if (!accountCreditsSnapshotSchema.safeParse(projectClaudePlanLimitToCredits(event)).success) {
    return null;
  }
  return event.fiveHour || event.sevenDay ? event : null;
}

/**
 * Projects the Adapter's cached plan-limit observation into the generic
 * `AccountCreditsSnapshot` shape the Renderer's credits pill/popover expect.
 * The 5-hour window leads (it's the more actionable of the two — it resets
 * soonest); the 7-day window, when known, rides along as a secondary entry
 * rather than a fabricated "product". Falls back to the 7-day window alone
 * if a 5-hour observation hasn't arrived yet.
 */
export function projectClaudePlanLimitToCredits(
  planLimit: ClaudePlanLimitEvent | null,
): AccountCreditsSnapshot | null {
  if (!planLimit) return null;
  const { fiveHour, sevenDay } = planLimit;
  if (!fiveHour && !sevenDay) return null;

  const primary = fiveHour ?? sevenDay;
  if (!primary) return null;
  const periodType: AccountCreditsSnapshot["periodType"] = fiveHour ? "five_hour" : "seven_day";
  const other = fiveHour && sevenDay ? sevenDay : undefined;

  return {
    usedPercent: primary.utilizationPercent,
    periodType,
    ...(primary.resetsAtUnix !== undefined ? { resetsAt: isoFromUnix(primary.resetsAtUnix) } : {}),
    ...(other
      ? {
          productUsage: [
            {
              product: "7-day window",
              periodType: "seven_day",
              usagePercent: other.utilizationPercent,
              ...(other.resetsAtUnix !== undefined
                ? { resetsAt: isoFromUnix(other.resetsAtUnix) }
                : {}),
            },
          ],
        }
      : {}),
  };
}
