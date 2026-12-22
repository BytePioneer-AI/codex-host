import type { UsageStatisticsResult, UsageStatisticsTotals } from "@codexhost/shared-contracts";
import { cost } from "./format.js";

type CreditRow = NonNullable<UsageStatisticsResult["credits"]>[number];

const creditFormats = new Map<string, Intl.NumberFormat>();

function creditFormat(locale: string): Intl.NumberFormat {
  let formatter = creditFormats.get(locale);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
    creditFormats.set(locale, formatter);
  }
  return formatter;
}

export interface UsageCreditsIndex {
  byHarness: Map<string, CreditRow[]>;
  byModel: Map<string | null, CreditRow[]>;
}

/** Groups native credit rows once per result by Harness and by Model while keeping Harness ownership. */
export function indexUsageCredits(rows: UsageStatisticsResult["credits"]): UsageCreditsIndex {
  const byHarness = new Map<string, CreditRow[]>();
  const byModel = new Map<string | null, CreditRow[]>();
  for (const row of rows ?? []) {
    let harnessGroup = byHarness.get(row.harness);
    if (!harnessGroup) {
      harnessGroup = [];
      byHarness.set(row.harness, harnessGroup);
    }
    harnessGroup.push(row);

    let modelGroup = byModel.get(row.model);
    if (!modelGroup) {
      modelGroup = [];
      byModel.set(row.model, modelGroup);
    }
    modelGroup.push(row);
  }
  return { byHarness, byModel };
}

function formatCreditAmount(format: Intl.NumberFormat, amount: number): string {
  const zero = format.format(0);
  if (amount === 0) return `${zero} credits`;
  if (format.format(Math.abs(amount)) === zero) {
    return `${amount < 0 ? ">-" : "<"}${format.format(0.01)} credits`;
  }
  return `${format.format(amount)} credits`;
}

/** USD is primary; native credits remain separate, source-labelled display lines. */
export function costWithCredits(
  totals: UsageStatisticsTotals,
  rows: UsageStatisticsResult["credits"],
  options: {
    locale: string;
    harnessName: (id: string) => string;
    unpriced: string;
    harness?: string | null;
  },
): {
  primary: string | null;
  credits: { label: string | null; amount: string }[];
  reportedRequests: number;
} {
  const groups = new Map<string, number>();
  let reportedRequests = 0;
  for (const row of rows ?? []) {
    if (row.reportedRequests === 0) continue;
    groups.set(row.harness, (groups.get(row.harness) ?? 0) + row.credits);
    reportedRequests += row.reportedRequests;
  }
  const format = creditFormat(options.locale);
  const credits = [...groups].map(([harness, amount]) => ({
    label: options.harness === harness ? null : options.harnessName(harness),
    amount: formatCreditAmount(format, amount),
  }));
  const usd = cost(totals);
  return {
    primary:
      usd !== "—"
        ? usd
        : credits.length
          ? null
          : totals.unpricedRequests > 0
            ? options.unpriced
            : "—",
    credits,
    reportedRequests,
  };
}
