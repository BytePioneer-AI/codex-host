import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  harnessAccountSnapshotSchema,
  type AccountCreditsSnapshot,
  type HarnessAccountSnapshot,
} from "@codexhost/shared-contracts";
import { fetchStartPlanAccountSnapshot } from "./account.js";
import { builtinProviderConfigSchema } from "./builtin-provider-config.js";
import { readCredentials } from "./credentials.js";
import { resolveInstallation, type ZcodeInstallation } from "./installation.js";
import { readLoginChannel, type LoginChannel } from "./oauth-account.js";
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
  #inflight: Promise<HarnessAccountSnapshot[]> | undefined;

  constructor(options: ZcodeAccountQuotaOptions) {
    this.#options = options;
  }

  credits(): AccountCreditsSnapshot | null {
    return this.#snapshots[0]?.credits ?? null;
  }

  async inspectAccounts(): Promise<HarnessAccountSnapshot[]> {
    return this.#load(true);
  }

  async inspectAccount(): Promise<HarnessAccountSnapshot | null> {
    return (await this.#load(true))[0] ?? null;
  }

  refreshCredits(): Promise<AccountCreditsSnapshot | null> {
    return this.#load(false).then(() => this.credits());
  }

  close(): void {
    this.#abort.abort();
    this.#dropCache();
  }

  #dropCache(): void {
    this.#snapshots = [];
    this.#fingerprint = undefined;
    this.#fetchedAt = Number.NEGATIVE_INFINITY;
  }

  #load(force: boolean): Promise<HarnessAccountSnapshot[]> {
    if (this.#abort.signal.aborted) return Promise.resolve([]);
    this.#inflight ??= this.#doLoad(force).finally(() => {
      this.#inflight = undefined;
    });
    return this.#inflight;
  }

  async #doLoad(force: boolean): Promise<HarnessAccountSnapshot[]> {
    try {
      const environment = this.#options.environment;
      const installation = await (this.#options.resolveInstallation?.() ??
        resolveInstallation(environment, this.#options.app));
      const credential = await readCredentials(installation, environment);
      const channel = await readLoginChannel(credential);
      if (!channel) {
        this.#dropCache();
        return [];
      }
      const fingerprint = createHash("sha256")
        .update(
          JSON.stringify([
            channel,
            await credential("oauth:session_revision").catch(() => ""),
            await credential("zcodejwttoken").catch(() => ""),
          ]),
        )
        .digest("hex");
      if (fingerprint !== this.#fingerprint) {
        this.#fingerprint = fingerprint;
        this.#snapshots = [];
        this.#fetchedAt = Number.NEGATIVE_INFINITY;
      }
      const now = this.#options.now ?? Date.now;
      if (!force && now() - this.#fetchedAt < ZCODE_CREDITS_REFRESH_COOLDOWN_MS)
        return this.#snapshots;
      // Stamped before the request so a failing endpoint is also rate limited.
      this.#fetchedAt = now();
      const family = startFamily(channel);
      const label = familyLabel(family);
      const fetchImpl = this.#options.fetch ?? fetch;
      const signal = this.#abort.signal;
      const codingProviderId = await codingPlanProviderId(installation, family);
      const codingPlan = new PersonalCodingPlanAccount(installation, environment);
      const [coding, start] = await Promise.all([
        codingProviderId
          ? codingPlan
              .quotaSnapshot(codingProviderId, family, credential, { fetch: fetchImpl, signal })
              .catch(() => null)
          : Promise.resolve(null),
        fetchStartPlanAccountSnapshot(installation, environment, credential, channel, label, {
          fetch: fetchImpl,
          signal,
        }),
      ]);
      if (this.#abort.signal.aborted || fingerprint !== this.#fingerprint) return [];
      const snapshots = [coding, start].filter((snapshot): snapshot is HarnessAccountSnapshot => {
        if (!snapshot) return false;
        const parsed = harnessAccountSnapshotSchema.safeParse(snapshot);
        return parsed.success;
      });
      this.#snapshots = snapshots;
      return snapshots;
    } catch {
      // A failed identity read (signed out, uninstalled, deferred keychain) must
      // not keep showing the previous account's cached quota in the Composer.
      this.#dropCache();
      return [];
    }
  }
}
