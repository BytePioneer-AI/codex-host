import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  harnessAccountSnapshotSchema,
  type AccountCreditsSnapshot,
  type HarnessAccountSnapshot,
} from "@codexhost/shared-contracts";
import type { InspectHarnessAccountInput } from "@codexhost/harness-adapter";
import { fetchStartPlanAccountSnapshot } from "./account.js";
import { builtinProviderConfigSchema } from "./builtin-provider-config.js";
import { readCredentials } from "./credentials.js";
import { resolveInstallation, type ZcodeInstallation } from "./installation.js";
import { readLoginChannel, type CredentialReader, type LoginChannel } from "./oauth-account.js";
import { PersonalCodingPlanAccount } from "./personal-coding-plan.js";

/** Minimum interval between Composer quota refreshes for the same ZCode account. */
export const ZCODE_CREDITS_REFRESH_COOLDOWN_MS = 60_000;

export interface ZcodeAccountQuotaOptions {
  environment: NodeJS.ProcessEnv;
  /** ZCode application location; defaults to the saved launch path or platform default. */
  app?: string;
  fetch?: typeof fetch;
  now?: () => number;
  /** Installed App resolution; injectable so tests never need a real ZCode Desktop. */
  resolveInstallation?: () => Promise<ZcodeInstallation>;
}

interface InflightLoad {
  force: boolean;
  allowCredentialRefresh: boolean;
  /** Set once the cooldown check has passed and a fresh network query is under way. */
  networkStarted: boolean;
  promise: Promise<HarnessAccountSnapshot[]>;
}

/** One credential-file snapshot reduced to the identity that owns any cached quota. */
async function readIdentity(
  installation: ZcodeInstallation,
  environment: NodeJS.ProcessEnv,
): Promise<
  { credential: CredentialReader; channel: LoginChannel; fingerprint: string } | undefined
> {
  const credential = await readCredentials(installation, environment);
  const channel = await readLoginChannel(credential);
  if (!channel) return undefined;
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify([
        channel,
        await credential("oauth:session_revision").catch(() => ""),
        await credential("zcodejwttoken").catch(() => ""),
      ]),
    )
    .digest("hex");
  return { credential, channel, fingerprint };
}

const startFamily = (channel: LoginChannel) => (channel === "zai_cn" ? "bigmodel" : channel);
const familyLabel = (family: string) => (family === "zai" ? "Z.AI" : "BigModel");

async function codingPlanProviderId(
  installation: ZcodeInstallation,
  family: string,
): Promise<string | undefined> {
  try {
    const builtin = builtinProviderConfigSchema.parse(
      JSON.parse(await readFile(installation.builtinProviderConfig, "utf8")),
    );
    return builtin.config.providerConfigRules.providerRules.find(
      (rule) =>
        rule.config.access?.mode === "individual-coding-plan" &&
        rule.config.access.accountType === family,
    )?.providerId;
  } catch {
    return undefined;
  }
}

/**
 * Owns the ZCode account quota cache behind `inspectAccount(s)` and the Composer
 * credits capsule. Reads are fresh for inspection and coalesced/cooled down for
 * `refreshCredits()`. Credentials are only read in memory: the Start Plan JWT goes
 * to the ZCode Plan gateway and the Coding Plan key to its own business origin,
 * nothing is written back or rotated. On macOS an `enc:v2:os:` store only yields
 * quota once a ZCode Session has cached the system key in this Host process, the
 * same deferred-access rule as model probing.
 */
export class ZcodeAccountQuota {
  readonly #options: ZcodeAccountQuotaOptions;
  readonly #abort = new AbortController();
  #snapshots: HarnessAccountSnapshot[] = [];
  #fingerprint: string | undefined;
  #fetchedAt = Number.NEGATIVE_INFINITY;
  // Keyed by credential-refresh permission: a read-only inspection must never
  // join (and thereby trigger or receive) a project-token exchange, or vice versa.
  #inflight = new Map<boolean, InflightLoad>();
  #codingPlan: PersonalCodingPlanAccount | undefined;
  #codingPlanKey: string | undefined;

  constructor(options: ZcodeAccountQuotaOptions) {
    this.#options = options;
  }

  credits(): AccountCreditsSnapshot | null {
    return this.#snapshots[0]?.credits ?? null;
  }

  async inspectAccounts(input?: InspectHarnessAccountInput): Promise<HarnessAccountSnapshot[]> {
    return this.#load(true, input?.allowCredentialRefresh !== false);
  }

  async inspectAccount(input?: InspectHarnessAccountInput): Promise<HarnessAccountSnapshot | null> {
    return (await this.inspectAccounts(input))[0] ?? null;
  }

  refreshCredits(): Promise<AccountCreditsSnapshot | null> {
    return this.#load(false, true).then(() => this.credits());
  }

  close(): void {
    this.#abort.abort();
    this.#dropCache();
    this.#codingPlan = undefined;
    this.#codingPlanKey = undefined;
  }

  /** Reused across loads so the project-token cache survives between quota queries. */
  #codingPlanFor(installation: ZcodeInstallation): PersonalCodingPlanAccount {
    const key = JSON.stringify([
      installation.runtime,
      installation.version,
      installation.dataRoot,
      installation.builtinProviderConfig,
    ]);
    if (!this.#codingPlan || this.#codingPlanKey !== key) {
      this.#codingPlan = new PersonalCodingPlanAccount(installation, this.#options.environment);
      this.#codingPlanKey = key;
    }
    return this.#codingPlan;
  }

  #dropCache(): void {
    this.#snapshots = [];
    this.#fingerprint = undefined;
    this.#fetchedAt = Number.NEGATIVE_INFINITY;
  }

  #load(force: boolean, allowCredentialRefresh: boolean): Promise<HarnessAccountSnapshot[]> {
    if (this.#abort.signal.aborted) return Promise.resolve([]);
    const existing = this.#inflight.get(allowCredentialRefresh);
    if (existing) {
      if (!force || existing.force || existing.networkStarted) return existing.promise;
      // A forced inspection must not reuse a task that may still answer from the
      // cooldown cache. Wait for that identity-only read to finish, then load
      // afresh; a task already past the cooldown check is a genuine fresh query
      // and may be shared above.
      const reload = () =>
        this.#abort.signal.aborted
          ? Promise.resolve<HarnessAccountSnapshot[]>([])
          : this.#load(force, allowCredentialRefresh);
      return existing.promise.then(reload, reload);
    }
    const record: InflightLoad = {
      force,
      allowCredentialRefresh,
      networkStarted: false,
      promise: Promise.resolve([]),
    };
    this.#inflight.set(allowCredentialRefresh, record);
    record.promise = this.#doLoad(force, allowCredentialRefresh, record).finally(() => {
      if (this.#inflight.get(allowCredentialRefresh) === record)
        this.#inflight.delete(allowCredentialRefresh);
    });
    return record.promise;
  }

  async #doLoad(
    force: boolean,
    allowCredentialRefresh: boolean,
    inflight: InflightLoad,
  ): Promise<HarnessAccountSnapshot[]> {
    try {
      const environment = this.#options.environment;
      const installation = await (this.#options.resolveInstallation?.() ??
        resolveInstallation(environment, this.#options.app));
      const identity = await readIdentity(installation, environment);
      if (!identity) {
        this.#dropCache();
        return [];
      }
      const { credential, channel, fingerprint } = identity;
      if (fingerprint !== this.#fingerprint) {
        this.#fingerprint = fingerprint;
        this.#snapshots = [];
        this.#fetchedAt = Number.NEGATIVE_INFINITY;
      }
      const now = this.#options.now ?? Date.now;
      if (!force && now() - this.#fetchedAt < ZCODE_CREDITS_REFRESH_COOLDOWN_MS)
        return this.#snapshots;
      inflight.networkStarted = true;
      // Stamped before the request so a failing endpoint is also rate limited.
      this.#fetchedAt = now();
      const family = startFamily(channel);
      const label = familyLabel(family);
      const fetchImpl = this.#options.fetch ?? fetch;
      const signal = this.#abort.signal;
      const codingProviderId = await codingPlanProviderId(installation, family);
      const codingPlan = this.#codingPlanFor(installation);
      const [coding, start] = await Promise.all([
        codingProviderId
          ? codingPlan
              .quotaSnapshot(codingProviderId, family, credential, {
                fetch: fetchImpl,
                signal,
                allowCredentialRefresh,
              })
              .catch(() => null)
          : Promise.resolve(null),
        fetchStartPlanAccountSnapshot(installation, environment, credential, channel, label, {
          fetch: fetchImpl,
          signal,
        }),
      ]);
      if (this.#abort.signal.aborted) return [];
      // The credential snapshot above is fixed at read time, so an account switch
      // during the request cannot be seen through this.#fingerprint alone. Re-read
      // the current credentials and discard the result if the identity moved on.
      const after = await readIdentity(installation, environment).catch(() => undefined);
      if (!after || after.fingerprint !== fingerprint) {
        if (this.#fingerprint === fingerprint) this.#dropCache();
        return [];
      }
      if (this.#abort.signal.aborted || this.#fingerprint !== fingerprint) return [];
      const snapshots = [coding, start].filter((snapshot): snapshot is HarnessAccountSnapshot => {
        if (!snapshot) return false;
        const parsed = harnessAccountSnapshotSchema.safeParse(snapshot);
        return parsed.success;
      });
      // A read-only load must not evict an already-cached Coding Plan snapshot
      // obtained under a credential-refresh allowance for the same identity.
      if (allowCredentialRefresh || this.#snapshots.length === 0) this.#snapshots = snapshots;
      return snapshots;
    } catch {
      // A failed identity read (signed out, uninstalled, deferred keychain) must
      // not keep showing the previous account's cached quota in the Composer.
      this.#dropCache();
      return [];
    }
  }
}
