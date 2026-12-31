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
import {
  PersonalCodingPlanAccount,
  type PersonalCodingPlanQuotaOutcome,
} from "./personal-coding-plan.js";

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

type QuotaSource = "start-plan" | "individual-coding-plan";

interface InflightLoad {
  force: boolean;
  source: QuotaSource | undefined;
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
  // The two plans are cached in separate slots so a query that fetched fresh
  // windows can replace them without discarding a Coding Plan it was not
  // allowed to query.
  #codingSnapshot: HarnessAccountSnapshot | undefined;
  #startSnapshot: HarnessAccountSnapshot | undefined;
  #fingerprint: string | undefined;
  // Freshness is keyed by credential-refresh permission: a read-only query
  // that skipped the Coding Plan must not cool down an allowed refresh.
  #fetchedAtByPermission = new Map<boolean, number>();
  // Only merge reads of the same plan and credential-refresh permission.
  #inflight = new Map<string, InflightLoad>();
  // Loads under different permissions run in parallel against the same slots.
  // Each network-started load takes the next sequence; a slot only accepts a
  // commit (or a clear) from a sequence newer than its last commit, so a
  // delayed earlier response cannot overwrite a newer cached balance.
  #nextSequence = 0;
  #startSequence = 0;
  #codingSequence = 0;
  #codingPlan: PersonalCodingPlanAccount | undefined;
  #codingPlanKey: string | undefined;

  constructor(options: ZcodeAccountQuotaOptions) {
    this.#options = options;
  }

  credits(): AccountCreditsSnapshot | null {
    return this.#codingSnapshot?.credits ?? this.#startSnapshot?.credits ?? null;
  }

  async inspectAccounts(input?: InspectHarnessAccountInput): Promise<HarnessAccountSnapshot[]> {
    const source = input?.billingSourceId;
    if (source !== undefined && source !== "start-plan" && source !== "individual-coding-plan")
      return [];
    return this.#load(true, input?.allowCredentialRefresh !== false, source);
  }

  async inspectAccount(input?: InspectHarnessAccountInput): Promise<HarnessAccountSnapshot | null> {
    return (await this.inspectAccounts(input))[0] ?? null;
  }

  refreshCredits(): Promise<AccountCreditsSnapshot | null> {
    return this.#load(false, true).then(() => this.credits());
  }

  reset(): void {
    const sequence = ++this.#nextSequence;
    this.#startSequence = sequence;
    this.#codingSequence = sequence;
    this.#dropCache();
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

  #cachedSnapshots(): HarnessAccountSnapshot[] {
    return [this.#codingSnapshot, this.#startSnapshot].filter(
      (snapshot): snapshot is HarnessAccountSnapshot => snapshot !== undefined,
    );
  }

  #dropCache(): void {
    this.#codingSnapshot = undefined;
    this.#startSnapshot = undefined;
    this.#fingerprint = undefined;
    this.#fetchedAtByPermission.clear();
  }

  #load(
    force: boolean,
    allowCredentialRefresh: boolean,
    source?: QuotaSource,
  ): Promise<HarnessAccountSnapshot[]> {
    if (this.#abort.signal.aborted) return Promise.resolve([]);
    const key = `${source ?? "all"}:${allowCredentialRefresh}`;
    const existing = this.#inflight.get(key);
    if (existing) {
      if (!force || existing.force || existing.networkStarted) return existing.promise;
      // A forced inspection must not reuse a task that may still answer from the
      // cooldown cache. Wait for that identity-only read to finish, then load
      // afresh; a task already past the cooldown check is a genuine fresh query
      // and may be shared above.
      const reload = () =>
        this.#abort.signal.aborted
          ? Promise.resolve<HarnessAccountSnapshot[]>([])
          : this.#load(force, allowCredentialRefresh, source);
      return existing.promise.then(reload, reload);
    }
    const record: InflightLoad = {
      force,
      source,
      networkStarted: false,
      promise: Promise.resolve([]),
    };
    this.#inflight.set(key, record);
    record.promise = this.#doLoad(force, allowCredentialRefresh, record).finally(() => {
      if (this.#inflight.get(key) === record) this.#inflight.delete(key);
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
        this.#codingSnapshot = undefined;
        this.#startSnapshot = undefined;
        this.#fetchedAtByPermission.clear();
      }
      const now = this.#options.now ?? Date.now;
      const fetchedAt =
        this.#fetchedAtByPermission.get(allowCredentialRefresh) ?? Number.NEGATIVE_INFINITY;
      if (!force && now() - fetchedAt < ZCODE_CREDITS_REFRESH_COOLDOWN_MS)
        return this.#cachedSnapshots();
      inflight.networkStarted = true;
      const sequence = ++this.#nextSequence;
      // A single plan cannot establish freshness for the full Composer read.
      if (!inflight.source) this.#fetchedAtByPermission.set(allowCredentialRefresh, now());
      const readCoding = inflight.source !== "start-plan";
      const readStart = inflight.source !== "individual-coding-plan";
      const family = startFamily(channel);
      const label = familyLabel(family);
      const fetchImpl = this.#options.fetch ?? fetch;
      const signal = this.#abort.signal;
      const codingProviderId = readCoding
        ? await codingPlanProviderId(installation, family)
        : undefined;
      const [codingOutcome, start] = await Promise.all([
        codingProviderId
          ? this.#codingPlanFor(installation)
              .quotaSnapshotOutcome(codingProviderId, family, credential, {
                fetch: fetchImpl,
                signal,
                allowCredentialRefresh,
              })
              .catch((): PersonalCodingPlanQuotaOutcome => ({
                snapshot: null,
                skippedForCredentialRefresh: false,
              }))
          : Promise.resolve<PersonalCodingPlanQuotaOutcome>({
              snapshot: null,
              skippedForCredentialRefresh: false,
            }),
        readStart
          ? fetchStartPlanAccountSnapshot(installation, environment, credential, channel, label, {
              fetch: fetchImpl,
              signal,
            })
          : null,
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
      const valid = (snapshot: HarnessAccountSnapshot | null, billingSourceId: QuotaSource) =>
        snapshot && harnessAccountSnapshotSchema.safeParse(snapshot).success
          ? { ...snapshot, billingSourceId }
          : undefined;
      const codingSnapshot = valid(codingOutcome.snapshot, "individual-coding-plan");
      const startSnapshot = valid(start, "start-plan");
      // Preserve unrequested plans and newer reads, including a Coding Plan skipped
      // because this inspection could not exchange a project token.
      if (readStart && sequence > this.#startSequence) {
        this.#startSnapshot = startSnapshot;
        this.#startSequence = sequence;
      }
      if (
        readCoding &&
        !codingOutcome.skippedForCredentialRefresh &&
        sequence > this.#codingSequence
      ) {
        this.#codingSnapshot = codingSnapshot;
        this.#codingSequence = sequence;
      }
      return [codingSnapshot, startSnapshot].filter((snapshot) => snapshot !== undefined);
    } catch {
      // A failed identity read (signed out, uninstalled, deferred keychain) must
      // not keep showing the previous account's cached quota in the Composer.
      this.#dropCache();
      return [];
    }
  }
}
