import {
  deviceQuotaResultSchema,
  type CodexAccountSummary,
  type DeviceQuotaResult,
} from "@codexhost/shared-contracts";
import {
  DEVICE_QUOTA_REFRESH_MS,
  DEVICE_QUOTA_RPC,
  groupDeviceQuotas,
  codexQuotaIdentity,
  sameCodexQuotaIdentity,
  sameLocalHarnessQuotaIdentity,
  sameLocalHarnessQuotaList,
  type LocalHarnessQuotaIdentity,
} from "@codexhost/shared-contracts/constants";
import type { WebServerCall } from "../web-usage-statistics-source.js";
import { formatCodexSlotPlan, type UnifiedExternalAccountRow } from "./accounts-list.js";
import { hasVisibleCodexUsage, type AccountUsageViewState } from "./accounts-usage.js";
import type { RendererSettingsPageMountContext } from "./core.js";
import type { RendererSettingsMessages } from "./localization.js";
import en from "./device-quota/locales/en.json" with { type: "json" };
import zh from "./device-quota/locales/zh.json" with { type: "json" };

export function collectLocalHarnessQuotaIdentities(
  rows: readonly UnifiedExternalAccountRow[],
  isPaused: (item: UnifiedExternalAccountRow) => boolean,
): LocalHarnessQuotaIdentity[] {
  return rows.flatMap((item) => {
    const telemetry = item.telemetry;
    if (!telemetry?.email || (!telemetry.credits && !telemetry.balance) || isPaused(item)) {
      return [];
    }
    return [
      {
        key: item.key,
        harnessId: item.harnessId,
        email: telemetry.email,
        ...(telemetry.label ? { label: telemetry.label } : {}),
        ...(telemetry.plan ? { plan: telemetry.plan } : {}),
        ...(telemetry.balance?.label ? { balanceLabel: telemetry.balance.label } : {}),
      },
    ];
  });
}

export type MountDeviceQuota = (
  context: RendererSettingsPageMountContext,
  list: HTMLElement,
  render: () => void,
  refreshLocal: () => void,
  currentCodex: () => CodexAccountSummary | undefined,
  localHarnesses?: () => readonly LocalHarnessQuotaIdentity[],
) => {
  readonly pending: boolean;
  refresh: () => void;
  accountChanged: () => void;
  harnessesChanged?: () => void;
  snapshot: (usage: AccountUsageViewState | undefined) => {
    sources: string;
    harnessSources: ReadonlyMap<string, string>;
    rows: UnifiedExternalAccountRow[];
  };
};

export function mountDeviceQuota(
  messages: RendererSettingsMessages,
  call: WebServerCall,
): MountDeviceQuota {
  return ({ signal }, list, render, refreshLocal, currentCodex, localHarnesses) => {
    const document = list.ownerDocument;
    const copy: typeof en = messages.locale === "zh-CN" ? zh : en;
    const info = document.createElement("p");
    info.className = "settings-account-status";
    info.dataset.tone = "info";
    info.setAttribute("role", "status");
    list.after(info);

    let devices: DeviceQuotaResult = [];
    let matchedAccount: ReturnType<typeof codexQuotaIdentity>;
    let matchedHarnesses: readonly LocalHarnessQuotaIdentity[] = [];
    let controller: AbortController | undefined;
    let lastRead = 0;

    async function load(force: boolean) {
      controller?.abort();
      controller = new AbortController();
      const request = controller.signal;
      const current = codexQuotaIdentity(currentCodex());
      const harnesses = localHarnesses?.() ?? [];
      lastRead = Date.now();
      try {
        const result = await call(
          DEVICE_QUOTA_RPC,
          {
            local: false,
            refresh: force,
            matchLocalCodex: Boolean(current),
            expectedLocalCodex: current,
            ...(harnesses.length ? { expectedLocalHarnesses: harnesses } : {}),
          },
          request,
        );
        if (request.aborted) return;
        devices = deviceQuotaResultSchema.parse(result);
        matchedAccount = current;
        matchedHarnesses = harnesses;
        info.textContent = devices
          .flatMap(({ state, name }) =>
            state === "ready" ? [] : [name + " · " + copy[`quota.${state}`]],
          )
          .join(" · ");
      } catch (error) {
        if (request.aborted) return;
        devices = [];
        matchedHarnesses = [];
        info.textContent =
          (error as { code?: string })?.code === "account/signed-out"
            ? ""
            : copy["quota.remote"] + " · " + copy["quota.unavailable"];
      } finally {
        if (!request.aborted) {
          controller = undefined;
          render();
        }
      }
    }

    function poll(scheduled = false) {
      if (document.visibilityState === "hidden" || controller) return;
      if (!scheduled && Date.now() - lastRead < DEVICE_QUOTA_REFRESH_MS) return;
      void load(false);
      refreshLocal();
    }
    const timer = document.defaultView?.setInterval(() => poll(true), DEVICE_QUOTA_REFRESH_MS);
    document.addEventListener("visibilitychange", () => poll(), { signal });
    function accountChanged() {
      devices = [];
      matchedHarnesses = [];
      info.textContent = "";
      void load(false);
    }
    function harnessesChanged() {
      if (!localHarnesses) return;
      const next = localHarnesses();
      if (sameLocalHarnessQuotaList(matchedHarnesses, next)) return;
      const hasRemoteHarness = devices.some((device) =>
        device.rows.some((row) => row.harnessId !== "codex" && row.subscriptionKey),
      );
      if (hasRemoteHarness || next.length !== matchedHarnesses.length) {
        void load(false);
      }
    }
    document.defaultView?.addEventListener(
      "codexhost:account-auth-updated",
      () => {
        accountChanged();
        render();
      },
      { signal },
    );
    signal.addEventListener(
      "abort",
      () => {
        controller?.abort();
        document.defaultView?.clearInterval(timer);
      },
      { once: true },
    );

    return {
      get pending() {
        return Boolean(controller);
      },
      refresh: () => void load(true),
      accountChanged,
      harnessesChanged,
      snapshot(usage) {
        const current = currentCodex();
        const matchCurrent =
          current &&
          sameCodexQuotaIdentity(matchedAccount, current) &&
          hasVisibleCodexUsage(current, usage, messages);
        const currentHarnesses = new Map(
          (localHarnesses?.() ?? []).map((item) => [item.key, item]),
        );
        const matchedHarnessByKey = new Map(matchedHarnesses.map((item) => [item.key, item]));
        const rows: UnifiedExternalAccountRow[] = [];
        const harnessSources = new Map<string, string>();
        let sources = "";
        for (const group of groupDeviceQuotas(devices)) {
          const { row, deviceId } = group;
          if (
            matchCurrent &&
            row.harnessId === "codex" &&
            row.subscriptionKey &&
            devices.some((device) => device.localCodexMatch === row.subscriptionKey)
          ) {
            sources = [copy["quota.local"], ...group.sources].join(" · ");
            continue;
          }
          if (row.harnessId !== "codex" && row.subscriptionKey) {
            const localKey = devices.find(
              (device) => device.localHarnessMatches?.[row.subscriptionKey!],
            )?.localHarnessMatches?.[row.subscriptionKey];
            if (
              localKey &&
              currentHarnesses.has(localKey) &&
              sameLocalHarnessQuotaIdentity(
                matchedHarnessByKey.get(localKey),
                currentHarnesses.get(localKey),
              )
            ) {
              harnessSources.set(localKey, [copy["quota.local"], ...group.sources].join(" · "));
              continue;
            }
          }
          rows.push({
            key: `device:${deviceId}:${row.harnessId}:${rows.length}`,
            harnessId: row.harnessId,
            harnessName: row.harnessName,
            displayName: group.sources.join(" · "),
            plan: row.harnessId === "codex" ? formatCodexSlotPlan(row.plan) : (row.plan ?? null),
            provider: null,
            isCurrent: false,
            importLookupLabel: "",
            cachedQuotaSummary: null,
            ...(row.cachedAt
              ? {
                  cachedQuotaUpdatedAt: row.cachedAt,
                  ...(row.credits ? { cachedCredits: row.credits } : {}),
                  ...(row.balance ? { cachedBalance: row.balance } : {}),
                }
              : { telemetry: row }),
          });
        }
        return { rows, sources, harnessSources };
      },
    };
  };
}
