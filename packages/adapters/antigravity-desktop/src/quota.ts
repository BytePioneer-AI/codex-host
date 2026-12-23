import type { AccountCreditsSnapshot } from "@codexhost/shared-contracts";
import type { Bridge } from "./bridge.js";
import type { Menu, Row } from "./desktop-hub.js";

type Quota = { label: string; remaining: number; resetsAt: string };
export type ModelQuota = Quota & { id: string; coordinator?: true };

// Keep only telemetry for an enabled picker entry. No account identifiers or
// arbitrary Hub fields cross the Sidecar boundary.
export function modelQuota(
  label: string,
  info?: { remainingFraction?: unknown; resetTime?: unknown },
): Quota | undefined {
  const remaining = info?.remainingFraction;
  const resetsAt = info?.resetTime;
  if (
    typeof remaining !== "number" ||
    !Number.isFinite(remaining) ||
    remaining < 0 ||
    remaining > 1 ||
    typeof resetsAt !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/u.test(resetsAt) ||
    !(Date.parse(resetsAt) > Date.now()) ||
    typeof label !== "string" ||
    !label.trim()
  )
    return;
  return { label, remaining, resetsAt };
}

function product({ label, remaining, resetsAt }: Quota) {
  return {
    product: label,
    usagePercent: remaining === 0 ? 100 : Math.min(99, Math.round(100 * (1 - remaining))),
    periodType: "unknown" as const,
    resetsAt,
  };
}

// Levels only share a displayed value when this family reports exactly
// the same fraction and reset time for every level.
function limits({ rows, quotas = [] }: Menu) {
  const byId = new Map(quotas.map((q) => [q.id, q]));
  const families = new Map<string, Row[]>();
  for (const row of rows) {
    if (!row.level || row.id === "orchestrator") continue;
    const family = families.get(row.base) ?? [];
    family.push(row);
    families.set(row.base, family);
  }
  const merged = new Set<string>();
  return quotas.flatMap((quota) => {
    if (merged.has(quota.id)) return [];
    const row = rows.find((row) => row.id === quota.id);
    const group = row && families.get(row.base);
    if (
      row &&
      group &&
      group.length > 1 &&
      group.every((level) => {
        const q = byId.get(level.id);
        return q?.remaining === quota.remaining && q.resetsAt === quota.resetsAt;
      })
    ) {
      const ids = group.map((level) => level.id);
      for (const id of ids) merged.add(id);
      return [{ ids, value: product({ ...quota, label: row.label }) }];
    }
    const ids = quota.coordinator ? [quota.id, "orchestrator"] : [quota.id];
    return [{ ids, value: product(quota) }];
  });
}

export async function readCredits(
  bridge: Bridge,
  signal: AbortSignal,
  model?: string,
): Promise<AccountCreditsSnapshot | null> {
  if (signal.aborted) return null;
  try {
    const menu = await bridge.ping(signal);
    if (signal.aborted) return null;
    const entries = limits(menu);
    const primary =
      entries.find((entry) =>
        entry.ids.includes(model ?? menu.selectedQuota ?? menu.selected ?? ""),
      ) ?? (model ? undefined : entries[0]);
    if (!primary) return null;
    const { product: label, usagePercent: usedPercent, periodType, resetsAt } = primary.value;
    const productUsage = entries.filter((entry) => entry !== primary).map((entry) => entry.value);
    return {
      label,
      usedPercent,
      periodType,
      resetsAt,
      ...(productUsage.length ? { productUsage } : {}),
    };
  } catch {
    return null;
  }
}
