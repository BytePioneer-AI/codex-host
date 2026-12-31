import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CodexAccountSummary, DeviceQuotaResult } from "@codexhost/shared-contracts";
import {
  groupDeviceQuotas,
  sameCodexQuotaIdentity,
  sameLocalHarnessQuotaIdentity,
  sameLocalHarnessQuotaList,
  type LocalHarnessQuotaIdentity,
} from "@codexhost/shared-contracts/constants";
import { accountApi, subscribeAccountAuthUpdatedEvent } from "./account-api.ts";
import {
  codexPlanLabel,
  sortAccountQuotas,
  summarizeAccountQuotas,
  type OpsAccountQuota,
  type OpsQuotaPeriodLabels,
} from "./ops-strip-model.ts";

export function localHarnessIdentities(
  accounts: readonly OpsAccountQuota[],
): LocalHarnessQuotaIdentity[] {
  return accounts.flatMap((account) => {
    if (account.remote || account.harnessId === "codex" || !account.harnessIdentity) return [];
    return [
      {
        key: account.accountKey,
        harnessId: account.harnessId,
        ...account.harnessIdentity,
      },
    ];
  });
}

export function withRemoteQuotas(
  local: readonly OpsAccountQuota[],
  devices: DeviceQuotaResult,
  locale: string,
  labels: OpsQuotaPeriodLabels,
  localName: string,
  current: CodexAccountSummary | undefined,
  localHarnesses?: readonly LocalHarnessQuotaIdentity[],
): readonly OpsAccountQuota[] {
  const groups = groupDeviceQuotas(devices);
  if (!groups.length) return local;
  // Only the native local entries participate in live session updates and local probe filtering.
  const accounts: OpsAccountQuota[] = local.map((account) => ({
    ...account,
    deviceSources: localName,
  }));
  const localCodex = accounts.findIndex(
    ({ codexAccount }) => current && sameCodexQuotaIdentity(codexAccount, current),
  );
  const matchedHarnessByKey = new Map((localHarnesses ?? []).map((item) => [item.key, item]));
  const seen = new Set<string>();
  const ambiguous = new Set<string>();
  for (const { row } of groups) {
    if (!row.preferenceKey) continue;
    if (seen.has(row.preferenceKey)) ambiguous.add(row.preferenceKey);
    seen.add(row.preferenceKey);
  }
  for (const { row, sources, deviceId } of groups) {
    const codex = row.harnessId === "codex";
    if (
      codex &&
      localCodex >= 0 &&
      row.subscriptionKey &&
      devices.some((device) => device.localCodexMatch === row.subscriptionKey)
    ) {
      accounts[localCodex] = {
        ...accounts[localCodex]!,
        deviceSources: [localName, ...sources].join(" · "),
      };
      continue;
    }
    if (!codex && row.subscriptionKey) {
      const localKey = devices.find((device) => device.localHarnessMatches?.[row.subscriptionKey!])
        ?.localHarnessMatches?.[row.subscriptionKey];
      if (localKey) {
        const index = accounts.findIndex(
          (account) => !account.remote && account.accountKey === localKey,
        );
        const matched = matchedHarnessByKey.get(localKey);
        const currentIdentity = index >= 0 ? accounts[index]?.harnessIdentity : undefined;
        if (
          index >= 0 &&
          currentIdentity &&
          sameLocalHarnessQuotaIdentity(matched, {
            key: localKey,
            harnessId: accounts[index]!.harnessId,
            ...currentIdentity,
          })
        ) {
          accounts[index] = {
            ...accounts[index]!,
            deviceSources: [localName, ...sources].join(" · "),
          };
          continue;
        }
      }
    }
    const { harnessId, harnessName, credits, balance, plan } = row;
    const [quota] = summarizeAccountQuotas({
      codexAccounts: [],
      harnessInspections: [
        {
          harnessId,
          harnessName,
          account: { credits, balance, plan: codex ? codexPlanLabel(plan) : plan },
        },
      ],
      locale,
      labels,
    });
    if (!quota) continue;
    const stable = row.preferenceKey && !ambiguous.has(row.preferenceKey);
    const key = stable ? "device:" + row.preferenceKey : `temporary:${deviceId}:${accounts.length}`;
    accounts.push({
      ...quota,
      id: key,
      accountKey: key,
      remote: true,
      unstableKey: !stable,
      deviceSources: sources.join(" · "),
    });
  }
  return sortAccountQuotas(accounts);
}

interface OrbDeviceRead {
  controller: AbortController;
  current: CodexAccountSummary | undefined;
  hiddenIds: string[];
  localHarnesses: readonly LocalHarnessQuotaIdentity[];
}

export function beginOrbDeviceRead(
  active: OrbDeviceRead | null,
  force: boolean,
  current: CodexAccountSummary | undefined,
  hiddenKeys?: ReadonlySet<string>,
  localHarnesses: readonly LocalHarnessQuotaIdentity[] = [],
): OrbDeviceRead | undefined {
  const hiddenIds = [...(hiddenKeys ?? [])]
    .filter((key) => key.startsWith("codex:"))
    .map((key) => key.slice("codex:".length))
    .sort();
  if (
    active &&
    !force &&
    sameCodexQuotaIdentity(active.current, current) &&
    active.hiddenIds.length === hiddenIds.length &&
    active.hiddenIds.every((id, i) => id === hiddenIds[i]) &&
    sameLocalHarnessQuotaList(active.localHarnesses, localHarnesses)
  ) {
    return;
  }
  active?.controller.abort();
  return { controller: new AbortController(), current, hiddenIds, localHarnesses };
}

export function useOrbDeviceQuotas(
  enabled: boolean,
  local: readonly OpsAccountQuota[],
  locale: string,
  labels: OpsQuotaPeriodLabels,
  localName: string,
) {
  const [snapshot, setSnapshot] = useState<{
    devices: DeviceQuotaResult;
    current: CodexAccountSummary | undefined;
    localHarnesses: readonly LocalHarnessQuotaIdentity[];
  }>();
  const [readingRemote, setReadingRemote] = useState(false);
  const active = useRef<OrbDeviceRead | null>(null);
  const invalidate = useCallback(() => {
    active.current?.controller.abort();
    active.current = null;
    setSnapshot(undefined);
    setReadingRemote(false);
  }, []);
  const readRemote = useCallback(
    (
      force: boolean,
      current: CodexAccountSummary | undefined,
      hiddenKeys?: ReadonlySet<string>,
      localHarnesses: readonly LocalHarnessQuotaIdentity[] = [],
    ) => {
      if (!enabled) return;
      const read = beginOrbDeviceRead(active.current, force, current, hiddenKeys, localHarnesses);
      if (!read) return;
      active.current = read;
      const { controller, hiddenIds } = read;
      setReadingRemote(true);
      void accountApi
        .remoteQuotas(force, controller.signal, hiddenIds, current, localHarnesses)
        .then((result) => {
          if (!controller.signal.aborted) {
            setSnapshot({ devices: result, current, localHarnesses });
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) setSnapshot(undefined);
        })
        .finally(() => {
          if (active.current === read) {
            active.current = null;
            setReadingRemote(false);
          }
        });
    },
    [enabled],
  );
  useEffect(() => {
    if (!enabled) {
      invalidate();
      return;
    }
    const unsubscribe = subscribeAccountAuthUpdatedEvent(invalidate);
    return () => {
      unsubscribe();
      active.current?.controller.abort();
      active.current = null;
    };
  }, [enabled, invalidate]);
  const accounts = useMemo(
    () =>
      snapshot
        ? withRemoteQuotas(
            local,
            snapshot.devices,
            locale,
            labels,
            localName,
            snapshot.current,
            snapshot.localHarnesses,
          )
        : local,
    [local, snapshot, locale, labels, localName],
  );
  return { accounts, readRemote, readingRemote, invalidate };
}
