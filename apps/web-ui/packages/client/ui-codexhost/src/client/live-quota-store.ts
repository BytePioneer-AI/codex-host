import type { AccountBalanceSnapshot, AccountCreditsSnapshot } from "@codexhost/shared-contracts";
import type { HostThreadUsage } from "./usage.ts";

export type LiveQuotaSource = "session" | "orb";

export interface LiveQuotaEntry {
  readonly seq: number;
  readonly source: LiveQuotaSource;
  readonly harnessId: string;
  readonly harnessName?: string;
  readonly accountCredits?: AccountCreditsSnapshot;
  readonly accountBalance?: AccountBalanceSnapshot;
  readonly fallbackUsage?: Pick<
    HostThreadUsage,
    | "planFiveHourUsedPercent"
    | "planFiveHourResetsAtUnix"
    | "planSevenDayUsedPercent"
    | "planSevenDayResetsAtUnix"
  >;
}

/** The live cache belongs to this device. Paired devices supply their own orb rows. */
export function localQuotaHarnessId(
  sessionId: string,
  harnessId: string | undefined,
  hostId: string | undefined,
): string | undefined {
  if (hostId !== undefined && hostId !== "local") return undefined;
  // Remote sessions and drafts can render before host metadata is available.
  if (sessionId.startsWith("web-remote:") || sessionId.startsWith("remote-control:")) {
    return undefined;
  }
  return harnessId;
}

let nextSeq = 1;
const entries = new Map<string, LiveQuotaEntry>();
const listeners = new Set<(entry: LiveQuotaEntry) => void>();

function creditsFingerprint(entry: Omit<LiveQuotaEntry, "seq" | "source">): string {
  return JSON.stringify({
    harnessId: entry.harnessId,
    accountCredits: entry.accountCredits ?? null,
    accountBalance: entry.accountBalance ?? null,
    fiveHour: entry.fallbackUsage?.planFiveHourUsedPercent ?? null,
    fiveHourReset: entry.fallbackUsage?.planFiveHourResetsAtUnix ?? null,
    sevenDay: entry.fallbackUsage?.planSevenDayUsedPercent ?? null,
    sevenDayReset: entry.fallbackUsage?.planSevenDayResetsAtUnix ?? null,
  });
}

const lastFingerprints = new Map<string, string>();

function publish(source: LiveQuotaSource, input: Omit<LiveQuotaEntry, "seq" | "source">): void {
  const hasCredits = input.accountCredits !== undefined;
  const hasBalance = input.accountBalance !== undefined;
  const hasFallback =
    input.fallbackUsage?.planFiveHourUsedPercent !== undefined ||
    input.fallbackUsage?.planSevenDayUsedPercent !== undefined;
  if (!hasCredits && !hasBalance && !hasFallback) return;

  const fp = creditsFingerprint(input);
  const existing = entries.get(input.harnessId);
  if (existing !== undefined && lastFingerprints.get(input.harnessId) === fp) {
    return;
  }

  const entry: LiveQuotaEntry = {
    ...input,
    seq: nextSeq++,
    source,
  };
  entries.set(input.harnessId, entry);
  lastFingerprints.set(input.harnessId, fp);
  for (const listener of listeners) {
    listener(entry);
  }
}

/** Publishes a live session projection update so the floating orb updates immediately. */
export function publishSessionLiveQuota(input: Omit<LiveQuotaEntry, "seq" | "source">): void {
  publish("session", input);
}

/** Publishes a fresh orb fetch snapshot so the active session composer ring stays in sync. */
export function publishOrbLiveQuota(input: {
  readonly harnessId: string;
  readonly harnessName?: string;
  readonly accountCredits?: AccountCreditsSnapshot;
  readonly accountBalance?: AccountBalanceSnapshot;
}): void {
  publish("orb", input);
}

/** Reads the latest live quota entry for one Harness, if any. */
export function getLiveQuotaEntry(harnessId: string | undefined): LiveQuotaEntry | undefined {
  if (!harnessId) return undefined;
  return entries.get(harnessId);
}

/** Reads the latest orb-fetched account credits snapshot for one Harness, if present. */
export function readOrbLiveQuotaCredits(
  harnessId: string | undefined,
): AccountCreditsSnapshot | undefined {
  const entry = getLiveQuotaEntry(harnessId);
  return entry?.source === "orb" ? entry.accountCredits : undefined;
}

/** Subscribes to all live quota updates across sessions and the floating orb. */
export function subscribeLiveQuota(listener: (entry: LiveQuotaEntry) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Clears in-memory live quota state (for unit tests). */
export function resetLiveQuotaStore(): void {
  nextSeq = 1;
  entries.clear();
  lastFingerprints.clear();
}
