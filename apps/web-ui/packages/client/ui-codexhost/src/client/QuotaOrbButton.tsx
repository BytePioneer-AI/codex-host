import type { MouseEventHandler } from "react";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import {
  formatCompactBalance,
  formatCompactPercent,
  selectOrbWindowPair,
  type OpsAccountQuota,
  type OpsQuotaWindow,
} from "./ops-strip-model.ts";
import { RoleHarnessIcon } from "./roles/RoleHarnessIcon.tsx";
import css from "./QuotaFloatingOrb.module.css";

type QuotaOrbButtonProps = Pick<PropsLocale<"codexhostImport">, "t"> & {
  account: OpsAccountQuota;
  settingsOpen: boolean;
  popoverOpen: boolean;
  onClick: MouseEventHandler<HTMLButtonElement>;
};

function QuotaRing({ radius, quota }: { radius: number; quota?: OpsQuotaWindow | undefined }) {
  return (
    <g data-tone={quota?.tone}>
      <circle className={css.orbRingTrack} cx="14" cy="14" r={radius} />
      {quota && quota.remainingPercent > 0 ? (
        <circle
          className={css.orbRingArc}
          cx="14"
          cy="14"
          r={radius}
          pathLength="100"
          strokeDasharray={`${quota.remainingPercent} 100`}
          transform="rotate(-90 14 14)"
        />
      ) : null}
    </g>
  );
}

function windowLabel(quota: OpsQuotaWindow): string {
  return quota.scopeLabel ? `${quota.scopeLabel} · ${quota.label}` : quota.label;
}

/** The two radii keep their period identities even when the tighter quota changes. */
export function QuotaOrbButton({
  account,
  t,
  settingsOpen,
  popoverOpen,
  onClick,
}: QuotaOrbButtonProps) {
  const pair = selectOrbWindowPair(account);
  const { tightest, balance } = account;
  const value = tightest
    ? formatCompactPercent(tightest.remainingPercent)
    : balance
      ? formatCompactBalance(balance, t("usage.dateLocale"))
      : "";
  const readings = pair
    ? [
        {
          label: t("opsStrip.outerRing", { period: windowLabel(pair.outer) }),
          quota: pair.outer,
        },
        {
          label: t("opsStrip.innerRing", { period: windowLabel(pair.inner) }),
          quota: pair.inner,
        },
      ]
    : [];
  const description = pair
    ? readings
        .map(({ label, quota }) => `${label} ${formatCompactPercent(quota.remainingPercent)}`)
        .join(", ")
    : value;

  return (
    <button
      type="button"
      className={css.orbRow}
      data-quota-orb-button={account.harnessId}
      data-dual={pair ? true : undefined}
      data-tone={tightest?.tone}
      tabIndex={settingsOpen ? -1 : undefined}
      aria-haspopup="dialog"
      aria-expanded={popoverOpen}
      aria-label={`${account.harnessName} ${t("usage.quota.remaining")} ${description}`}
      onClick={onClick}
    >
      <span className={css.orbGauge} aria-hidden="true">
        <svg className={css.orbRing} viewBox="0 0 28 28">
          <QuotaRing radius={pair ? 12.8 : 12.2} quota={pair?.outer ?? tightest} />
          {pair && <QuotaRing radius={9.1} quota={pair.inner} />}
        </svg>
        <span className={css.orbIcon}>
          <RoleHarnessIcon harnessId={account.harnessId} size={pair ? 12 : 15} />
        </span>
      </span>
      <span className={css.orbValueSlot} aria-hidden="true">
        {pair ? (
          readings.map(({ label, quota }) => (
            <span className={css.orbReading} key={label} data-tone={quota.tone}>
              <span className={css.orbPeriod} title={label}>
                {label}
              </span>
              <span className={css.orbValue}>{formatCompactPercent(quota.remainingPercent)}</span>
            </span>
          ))
        ) : (
          <span className={css.orbValue}>{value}</span>
        )}
      </span>
    </button>
  );
}
