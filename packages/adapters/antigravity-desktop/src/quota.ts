import type { AccountCreditsSnapshot } from "@codexhost/shared-contracts";
import type { Bridge } from "./bridge.js";
import type { Menu, Row } from "./desktop-hub.js";

type Quota = { label: string; remaining: number; resetsAt: string };
export type ModelQuota = Quota & { id: string; coordinator?: true };

type QuotaGroup = {
  id: "gemini" | "claude-gpt";
  label: string;
  localizations: { "zh-CN": { label: string } };
};

const QUOTA_GROUPS: readonly QuotaGroup[] = [
  {
    id: "gemini",
    label: "Gemini Models",
    localizations: { "zh-CN": { label: "Gemini 模型" } },
  },
  {
    id: "claude-gpt",
    label: "Claude and GPT Models",
    localizations: { "zh-CN": { label: "Claude 与 GPT 模型" } },
  },
];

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

function product({ label, remaining, resetsAt }: Quota, group?: QuotaGroup) {
  return {
    product: group?.label ?? label,
    ...(group
      ? { scope: { id: group.id, label: group.label, localizations: group.localizations } }
      : {}),
    ...(group ? { localizations: group.localizations } : {}),
    usagePercent: remaining === 0 ? 100 : Math.min(99, Math.round(100 * (1 - remaining))),
    periodType: "unknown" as const,
    resetsAt,
  };
}

function quotaGroup(row: Row | undefined, quota: Quota): QuotaGroup | undefined {
  const source = `${row?.id ?? ""} ${row?.label ?? ""} ${quota.label}`.toLowerCase();
  if (/\b(?:gemini|neon|carbon|helium|hydrogen)\b/u.test(source)) return QUOTA_GROUPS[0];
  if (/\b(?:claude|gpt|opus|sonnet)\b/u.test(source)) return QUOTA_GROUPS[1];
  return undefined;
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
  const raw = quotas.flatMap((quota) => {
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

  const grouped = new Map<
    QuotaGroup["id"],
    { group: QuotaGroup; ids: Set<string>; quotas: Quota[] }
  >();
  const ungrouped: typeof raw = [];
  for (const entry of raw) {
    const quota = quotas.find((candidate) => entry.ids.includes(candidate.id));
    const group = quota
      ? quotaGroup(
          rows.find((row) => entry.ids.includes(row.id)),
          quota,
        )
      : undefined;
    if (!quota || !group) {
      ungrouped.push(entry);
      continue;
    }
    const current = grouped.get(group.id) ?? { group, ids: new Set<string>(), quotas: [] };
    entry.ids.forEach((id) => current.ids.add(id));
    current.quotas.push(quota);
    grouped.set(group.id, current);
  }
  const groupedEntries = [...grouped.values()].map(({ group, ids, quotas: groupQuotas }) => {
    // Desktop exposes one value per model while the CLI exposes the shared pool.
    // Use the most consumed valid entry so a partial Hub response remains useful.
    const quota = [...groupQuotas].sort((left, right) => left.remaining - right.remaining)[0]!;
    return { ids: [...ids], value: product(quota, group) };
  });
  return [...groupedEntries, ...ungrouped];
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
    const {
      product: label,
      usagePercent: usedPercent,
      periodType,
      resetsAt,
      scope,
      localizations,
    } = primary.value;
    const productUsage = entries.filter((entry) => entry !== primary).map((entry) => entry.value);
    return {
      label,
      ...(scope ? { scope } : {}),
      ...(localizations ? { localizations } : {}),
      usedPercent,
      periodType,
      resetsAt,
      ...(productUsage.length ? { productUsage } : {}),
    };
  } catch {
    return null;
  }
}
