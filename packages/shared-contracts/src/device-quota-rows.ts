import type { CodexAccountSummary } from "./codex-accounts.js";
import type { DeviceQuotaResult, DeviceQuotaRow } from "./harness-accounts.js";

export const DEVICE_QUOTA_RPC = "codexhost/account/devices/quota";
export const DEVICE_QUOTA_REFRESH_MS = 12 * 60_000;

type CodexQuotaIdentity = Pick<CodexAccountSummary, "accountId" | "email" | "planType">;

/** Bind a quota lookup to the account shown by this client. Only sent to the local Host. */
export function codexQuotaIdentity(
  account: CodexAccountSummary | undefined,
): CodexQuotaIdentity | undefined {
  if (!account) return;
  const { accountId, email, planType } = account;
  return { accountId, email, planType };
}

/** Compare lookup inputs, including the absence of a local account, not subscription ownership. */
export function sameCodexQuotaIdentity(
  a: CodexQuotaIdentity | undefined,
  b: CodexQuotaIdentity | undefined,
) {
  return a?.accountId === b?.accountId && a?.email === b?.email && a?.planType === b?.planType;
}

export function groupDeviceQuotas(devices: DeviceQuotaResult) {
  type Group = { row: DeviceQuotaRow; sources: string[]; deviceId: string };
  const groups: Group[] = [];
  const subscriptions = new Map<string, Group>();
  for (const device of devices) {
    for (const row of device.rows) {
      const key = row.harnessId === "codex" ? row.subscriptionKey : undefined;
      const previous = key && subscriptions.get(key);
      if (previous) {
        previous.sources.push(device.name);
        // Keep local-first ordering for equally fresh readings. Never add percentages or balances.
        if (
          previous.row.cachedAt &&
          (!row.cachedAt || Date.parse(row.cachedAt) > Date.parse(previous.row.cachedAt))
        ) {
          previous.row = row;
        }
      } else {
        const group = { row, sources: [device.name], deviceId: device.deviceId };
        groups.push(group);
        if (key) subscriptions.set(key, group);
      }
    }
  }
  return groups;
}
