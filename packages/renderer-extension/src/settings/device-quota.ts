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
} from "@codexhost/shared-contracts/constants";
import type { WebServerCall } from "../web-usage-statistics-source.js";
import { formatCodexSlotPlan, type UnifiedExternalAccountRow } from "./accounts-list.js";
import { hasVisibleCodexUsage, type AccountUsageViewState } from "./accounts-usage.js";
import type { RendererSettingsPageMountContext } from "./core.js";
import type { RendererSettingsMessages } from "./localization.js";
import en from "./device-quota/locales/en.json" with { type: "json" };
import zh from "./device-quota/locales/zh.json" with { type: "json" };

export type MountDeviceQuota = (
  context: RendererSettingsPageMountContext,
  list: HTMLElement,
  render: () => void,
  refreshLocal: () => void,
  currentCodex: () => CodexAccountSummary | undefined,
) => {
  readonly pending: boolean;
  refresh: () => void;
  accountChanged: () => void;
  snapshot: (usage: AccountUsageViewState | undefined) => {
    sources: string;
    rows: UnifiedExternalAccountRow[];
  };
};

export function mountDeviceQuota(
  messages: RendererSettingsMessages,
  call: WebServerCall,
): MountDeviceQuota {
  return ({ signal }, list, render, refreshLocal, currentCodex) => {
    const document = list.ownerDocument;
    const copy: typeof en = messages.locale === "zh-CN" ? zh : en;
    const info = document.createElement("p");
    info.className = "settings-account-status";
    info.dataset.tone = "info";
    info.setAttribute("role", "status");
    list.after(info);

    let devices: DeviceQuotaResult = [];
    let matchedAccount: ReturnType<typeof codexQuotaIdentity>;
    let controller: AbortController | undefined;
    let lastRead = 0;

    async function load(force: boolean) {
      controller?.abort();
      controller = new AbortController();
      const request = controller.signal;
      const current = codexQuotaIdentity(currentCodex());
      lastRead = Date.now();
      try {
        const result = await call(
          DEVICE_QUOTA_RPC,
          {
            local: false,
            refresh: force,
            matchLocalCodex: Boolean(current),
            expectedLocalCodex: current,
          },
          request,
        );
        if (request.aborted) return;
        devices = deviceQuotaResultSchema.parse(result);
        matchedAccount = current;
        info.textContent = devices
          .flatMap(({ state, name }) =>
            state === "ready" ? [] : [name + " · " + copy[`quota.${state}`]],
          )
          .join(" · ");
      } catch (error) {
        if (request.aborted) return;
        devices = [];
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
      info.textContent = "";
      void load(false);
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
      snapshot(usage) {
        const current = currentCodex();
        const matchCurrent =
          current &&
          sameCodexQuotaIdentity(matchedAccount, current) &&
          hasVisibleCodexUsage(current, usage, messages);
        const rows: UnifiedExternalAccountRow[] = [];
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
        return { rows, sources };
      },
    };
  };
}
