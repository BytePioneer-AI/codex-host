import type { UsageStatisticsResult } from "@codexhost/shared-contracts";

/**
 * Pre-indexes native display metadata once per result so repeated row and filter lookups stay O(1).
 * A display label is never a filter/price key, and conflicting Harness labels stay unmerged.
 */
export function createUsageModelLabelLookup(
  labels: UsageStatisticsResult["modelLabels"],
): (model: string, harness?: string) => string {
  if (!labels || labels.length === 0) return (model) => model;
  const byModel = new Map<string, string | null>();
  const byHarnessModel = new Map<string, string | null>();
  for (const entry of labels) {
    const existingModel = byModel.get(entry.model);
    if (existingModel === undefined) byModel.set(entry.model, entry.label);
    else if (existingModel !== entry.label) byModel.set(entry.model, null);

    const scopedKey = `${entry.harness}\u0000${entry.model}`;
    const existingScoped = byHarnessModel.get(scopedKey);
    if (existingScoped === undefined) byHarnessModel.set(scopedKey, entry.label);
    else if (existingScoped !== entry.label) byHarnessModel.set(scopedKey, null);
  }
  return (model, harness) => {
    if (harness) return byHarnessModel.get(`${harness}\u0000${model}`) ?? model;
    return byModel.get(model) ?? model;
  };
}

/** A display label is never a filter/price key. Conflicting Harness labels stay unmerged. */
export function usageModelLabel(
  model: string,
  labels: UsageStatisticsResult["modelLabels"],
  harness?: string,
): string {
  return createUsageModelLabelLookup(labels)(model, harness);
}
