import {
  harnessIdSchema,
  type HarnessAuthStatus,
  type HarnessId,
  type HarnessPluginDescriptor,
} from "@codexhost/shared-contracts";

import { rendererAgentLabel } from "../renderer-agent-icon.js";
import type { AccountsAuthPickerCandidate } from "./accounts-auth-overlays.js";
import type { HarnessAccountRowData } from "./accounts-list.js";
import type {
  RendererConnectionAgentSnapshot,
  RendererConnectionSnapshot,
} from "./connections-page.js";

export const CODEX_HARNESS_ID = "codex" as HarnessId;

export function isExcludedAvailability(
  availability: RendererConnectionAgentSnapshot["availability"],
): boolean {
  return availability === "notInstalled" || (availability as string) === "disabled";
}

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
  telemetryRows: readonly HarnessAccountRowData[],
): boolean {
  if (isAccountsPageEligibleHarness(status, hasAccountSource)) return true;
  return telemetryRows.some((row) => row.credits !== undefined || row.balance !== undefined);
}

export function accountDiagnostics(snapshot: RendererConnectionSnapshot | undefined) {
  const localHost =
    snapshot?.hosts.find((host) => host.hostId === "local") ?? snapshot?.hosts[0] ?? null;
  const agents = new Map<HarnessId, RendererConnectionAgentSnapshot>();
  for (const agent of localHost?.agents ?? []) {
    const parsed = harnessIdSchema.safeParse(agent.agent);
    if (parsed.success) agents.set(parsed.data, agent);
  }
  return { localHost, agents };
}

type InstalledCandidate = Omit<AccountsAuthPickerCandidate, "status">;

export function installedAccountCandidates(
  snapshot: RendererConnectionSnapshot | undefined,
  plugins: readonly HarnessPluginDescriptor[],
  accounts: readonly HarnessAccountRowData[],
): InstalledCandidate[] {
  const { localHost, agents } = accountDiagnostics(snapshot);
  const hasDiagnostics = agents.size > 0;
  const byId = new Map<HarnessId, InstalledCandidate>();
  const pluginFor = (id: HarnessId) => plugins.find((plugin) => plugin.id === id);

  if (!localHost?.codex || !isExcludedAvailability(localHost.codex.availability)) {
    byId.set(CODEX_HARNESS_ID, {
      id: CODEX_HARNESS_ID,
      name: rendererAgentLabel(CODEX_HARNESS_ID),
    });
  }

  if (hasDiagnostics) {
    for (const [id, snap] of agents) {
      if (isExcludedAvailability(snap.availability)) continue;
      const plugin = pluginFor(id) ?? snap.plugin;
      if (plugin?.kind === "usage") continue;
      byId.set(id, {
        id,
        name: rendererAgentLabel(id, plugin),
        ...(plugin ? { plugin } : {}),
      });
    }
  }

  for (const account of accounts) {
    const parsed = harnessIdSchema.safeParse(account.harnessId);
    if (!parsed.success || byId.has(parsed.data)) continue;
    const snap = agents.get(parsed.data);
    if (hasDiagnostics && snap && isExcludedAvailability(snap.availability)) continue;
    const plugin = pluginFor(parsed.data) ?? snap?.plugin;
    byId.set(parsed.data, {
      id: parsed.data,
      name: account.harnessName || rendererAgentLabel(parsed.data, plugin),
      ...(plugin ? { plugin } : {}),
    });
  }

  if (!hasDiagnostics) {
    for (const plugin of plugins) {
      if (plugin.kind === "usage" || byId.has(plugin.id)) continue;
      byId.set(plugin.id, {
        id: plugin.id,
        name: rendererAgentLabel(plugin.id, plugin),
        plugin,
      });
    }
  }

  return [...byId.values()].sort((a, b) => {
    if (a.id === CODEX_HARNESS_ID && b.id !== CODEX_HARNESS_ID) return -1;
    if (b.id === CODEX_HARNESS_ID && a.id !== CODEX_HARNESS_ID) return 1;
    return a.name.localeCompare(b.name);
  });
}

export function accountPickerCandidates(
  installed: readonly InstalledCandidate[],
  authByHarness: ReadonlyMap<HarnessId, HarnessAuthStatus>,
  accounts: readonly HarnessAccountRowData[],
  sourceHarnessIds: ReadonlySet<HarnessId>,
): AccountsAuthPickerCandidate[] {
  const result: AccountsAuthPickerCandidate[] = [];
  for (const candidate of installed) {
    const authStatus = authByHarness.get(candidate.id);
    if (!authStatus?.methods.length) continue;
    const hasSource =
      sourceHarnessIds.has(candidate.id) || accounts.some((row) => row.harnessId === candidate.id);
    if (!isAccountsPageEligibleHarness(authStatus, hasSource)) continue;
    result.push({ ...candidate, status: authStatus });
  }
  return result;
}
