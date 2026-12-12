import type { HarnessAdapter } from "@codexhost/harness-adapter";
import {
  sessionsRecycleResultSchema,
  type HarnessAccountInspectResult,
  type SessionRecycleHarnessOutcome,
  type SessionsRecycleParams,
  type SessionsRecycleResult,
} from "@codexhost/shared-contracts";
import {
  DelegationControlError,
  type HarnessAccountCliListInput,
  type HarnessAccountCliListResult,
} from "./delegation-types.js";
import type { ReleaseIdleResult } from "./external-thread-idle-release.js";
import type { DiscardPrewarmsResult } from "./external-thread-prewarms.js";

/** The live owners one explicit recycle or account read acts on; `AppServerHost` supplies them. */
export interface HarnessMaintenanceHost {
  /** Registered external Adapters, available once installed plugins are loaded. */
  externalAdapters(): ReadonlyMap<string, HarnessAdapter>;
  discardPrewarms(harnessId: string): Promise<DiscardPrewarmsResult>;
  releaseIdle(harnessId: string): Promise<ReleaseIdleResult>;
  invalidateAccounts(harnessId?: string): void;
  inspectAccount(adapter: HarnessAdapter, refresh: boolean): Promise<HarnessAccountInspectResult>;
}

function targetAdapters(
  host: Pick<HarnessMaintenanceHost, "externalAdapters">,
  harnessId: string | undefined,
): HarnessAdapter[] {
  const adapters = [...host.externalAdapters().values()];
  const targets =
    harnessId === undefined
      ? adapters
      : adapters.filter((adapter) => adapter.harnessId === harnessId);
  // Same code and message as `harness inspect` for an unknown Harness. Without a Harness every
  // external Adapter is targeted, which is a valid empty set on a codex-only installation.
  if (harnessId !== undefined && targets.length === 0)
    throw new DelegationControlError("HARNESS_NOT_FOUND", `Harness '${harnessId}' is unavailable`);
  return targets;
}

const OFFICIAL_CODEX_SKIPPED: SessionRecycleHarnessOutcome = {
  harnessId: "codex",
  status: "skipped",
  reason: "unsupported",
};

/**
 * Explicit recycle of one external Harness or of all of them. It ignores the idle-release switch
 * and timeout but keeps every active, background and approval guard, and never touches the
 * official `codex` backend, which is reported as `skipped`/`unsupported` instead.
 *
 * Prewarm leases are discarded before idle Sessions are released, so an unclaimed prewarm is
 * closed as a draft instead of being reported as an idle Session or left behind. A lease that was
 * skipped (already claimed, busy, or failed to close) may then show up again under `released` or
 * `skipped`, because it is a regular Session by then.
 *
 * Every targeted Harness reports `recycled` once its scan ran; the counts tell what happened. A
 * Harness whose scan threw reports `failed` with the error as `reason`; the others still run.
 */
export async function recycleSessions(
  host: HarnessMaintenanceHost,
  params: SessionsRecycleParams = {},
): Promise<SessionsRecycleResult> {
  // Filled from the Host owners, whose ids are plain strings; the schema brands them below.
  const collected: {
    released: ReleaseIdleResult["released"];
    skipped: ReleaseIdleResult["skipped"];
    prewarmsDiscarded: DiscardPrewarmsResult["discarded"];
    prewarmsSkipped: DiscardPrewarmsResult["skipped"];
    harnesses: SessionRecycleHarnessOutcome[];
    accounts?: HarnessAccountInspectResult[];
  } = { released: [], skipped: [], prewarmsDiscarded: [], prewarmsSkipped: [], harnesses: [] };
  if (params.harnessId === "codex") {
    collected.harnesses.push(OFFICIAL_CODEX_SKIPPED);
    return sessionsRecycleResultSchema.parse(collected);
  }
  const adapters = targetAdapters(host, params.harnessId);
  for (const adapter of adapters) {
    const harnessId = adapter.harnessId;
    try {
      const prewarms = await host.discardPrewarms(harnessId);
      const idle = await host.releaseIdle(harnessId);
      collected.prewarmsDiscarded.push(...prewarms.discarded);
      collected.prewarmsSkipped.push(...prewarms.skipped);
      collected.released.push(...idle.released);
      collected.skipped.push(...idle.skipped);
      collected.harnesses.push({
        harnessId,
        status: "recycled",
        releasedCount: idle.released.length,
        skippedCount: idle.skipped.length,
        prewarmsDiscardedCount: prewarms.discarded.length,
        prewarmsSkippedCount: prewarms.skipped.length,
      });
    } catch (error) {
      collected.harnesses.push({
        harnessId,
        status: "failed",
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (params.refreshAccount) {
    // Only Harnesses with native Account telemetry are refreshed: a forced refresh stores its
    // snapshot and notifies the shared cache's subscribers, which an empty answer must not do.
    const accountAdapters = adapters.filter(
      (adapter) => adapter.inspectAccount || adapter.inspectAccounts,
    );
    collected.accounts = [];
    if (accountAdapters.length > 0) {
      host.invalidateAccounts(params.harnessId);
      collected.accounts = await Promise.all(
        accountAdapters.map((adapter) => host.inspectAccount(adapter, true)),
      );
    }
  }
  return sessionsRecycleResultSchema.parse(collected);
}

/**
 * Read-only Account and quota snapshots of the external Harnesses that have native account
 * telemetry. By default a fresh Host cache answer is reused; a missing or stale entry reads the
 * native Account state again but never notifies. `refresh` bypasses the cache, stores the new
 * snapshot and notifies the shared cache's subscribers, so a change notification cannot feed
 * back into another refresh.
 * The official `codex` Account is not an external Harness Account and yields no rows.
 */
export async function listHarnessAccounts(
  host: Pick<HarnessMaintenanceHost, "externalAdapters" | "invalidateAccounts" | "inspectAccount">,
  input: HarnessAccountCliListInput = {},
): Promise<HarnessAccountCliListResult> {
  if (input.harnessId === "codex") return { accounts: [] };
  const adapters = targetAdapters(host, input.harnessId).filter(
    (adapter) => adapter.inspectAccount || adapter.inspectAccounts,
  );
  if (input.refresh) host.invalidateAccounts(input.harnessId);
  return {
    accounts: await Promise.all(
      adapters.map((adapter) => host.inspectAccount(adapter, input.refresh === true)),
    ),
  };
}
