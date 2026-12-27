import type { HarnessAccountListResult, HarnessAuthStatus } from "@codexhost/shared-contracts";

export function isAccountsPageEligibleHarness(
  status: HarnessAuthStatus | undefined,
  hasAccountSource: boolean,
): boolean {
  if (status?.mode === "external-app") return false;
  return (
    hasAccountSource ||
    !!status?.methods.some(
      ({ primitive }) => primitive !== "secret-form" && primitive !== "external-app-handoff",
    )
  );
}

/** Read-only quota sources still show when their native auth is managed by an external app. */
export function isAccountsPageEligibleRow(
  status: HarnessAuthStatus | undefined,
  hasAccountSource: boolean,
  telemetryRows: readonly HarnessAccountListResult["accounts"][number][],
): boolean {
  if (isAccountsPageEligibleHarness(status, hasAccountSource)) return true;
  return telemetryRows.some((row) => row.credits !== undefined || row.balance !== undefined);
}
