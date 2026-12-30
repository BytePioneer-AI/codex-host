import type { DeviceQuotaResult, DeviceQuotaRow } from "./harness-accounts.js";

export const DEVICE_QUOTA_RPC = "codexhost/account/devices/quota";
export const DEVICE_QUOTA_REFRESH_MS = 12 * 60_000;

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
