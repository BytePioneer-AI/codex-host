import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { lstatSync, type Stats } from "node:fs";
import type { InspectHarnessAccountInput } from "@codexhost/harness-adapter";
import { disclaimedMacosAppInvocation, targetPath } from "@codexhost/harness-discovery";
import {
  accountBalanceSnapshotSchema,
  accountCreditsSnapshotSchema,
  harnessAccountSnapshotSchema,
  type AccountBalanceSnapshot,
  type AccountCreditsSnapshot,
  type HarnessAccountSnapshot,
} from "@codexhost/shared-contracts";

import {
  fetchWorkBuddyBalanceUsage,
  isBillingStatus,
  defaultSleep,
  type BillingHttpContext,
  type WorkBuddyBalanceCredential,
} from "./account-balance-http.js";
import { WORKBUDDY_BALANCE_INFO_SCRIPT } from "./account-balance-script.js";
import {
  platformEnvironmentValue,
  resolveWorkBuddyLaunch,
  workBuddyEnvironment,
} from "./command.js";
import { WORKBUDDY_DISTRIBUTIONS, type WorkBuddyDistribution } from "./distribution.js";

const MAX_INFO_BYTES = 16 * 1024 * 1024;
const MAX_CHILD_STDOUT_BYTES = 64 * 1024;
const HEADER_SAFE_PATTERN = /^[\x21-\x7e]+$/u;

type SpawnBalanceChild = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

export interface WorkBuddyBalanceDependencies {
  fetch?: typeof fetch;
  spawn?: SpawnBalanceChild;
  lstat?: (file: string) => Stats;
  now?: () => number;
  random?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  cooldownMs?: number;
  childTimeoutMs?: number;
  requestTimeoutMs?: number;
  totalTimeoutMs?: number;
  resolveElectronExecutable?: () => string | undefined;
}

export interface WorkBuddyBalanceServiceOptions {
  distribution: WorkBuddyDistribution;
  platform: NodeJS.Platform;
  environment: NodeJS.ProcessEnv;
  label: string;
  dependencies?: WorkBuddyBalanceDependencies;
}

type CachedAccountResult =
  | { readonly kind: "balance"; readonly balance: AccountBalanceSnapshot }
  | { readonly kind: "credits"; readonly credits: AccountCreditsSnapshot };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asHeaderText(value: unknown, maxLength: number): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > maxLength ||
    !HEADER_SAFE_PATTERN.test(value)
  ) {
    throw new Error("invalid credential field");
  }
  return value;
}

function parseChildCredential(value: unknown): WorkBuddyBalanceCredential {
  if (!isRecord(value)) throw new Error("invalid child payload");
  for (const key of Object.keys(value)) {
    if (key !== "token" && key !== "uid" && key !== "enterpriseId" && key !== "domain") {
      throw new Error("unexpected child field");
    }
  }
  const token = asHeaderText(value.token, 8_192);
  const uid = asHeaderText(value.uid, 256);
  let enterpriseId: string | undefined;
  if (Object.hasOwn(value, "enterpriseId")) enterpriseId = asHeaderText(value.enterpriseId, 256);
  let domain: string | undefined;
  if (Object.hasOwn(value, "domain")) domain = asHeaderText(value.domain, 256);
  return {
    token,
    uid,
    ...(enterpriseId !== undefined ? { enterpriseId } : {}),
    ...(domain !== undefined ? { domain } : {}),
  };
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("Aborted", "AbortError");
}

/**
 * Shared read-only WorkBuddy billing balance/quota cache for `workbuddy` and `workbuddy-cn`.
 *
 * - Serves `balance()` (personal or finite enterprise credit balance with `currency: "credits"`)
 *   OR `credits()` (enterprise unlimited `creditBalance`), never both at once.
 * - Credentials are decrypted in a short-lived child of the Desktop Electron binary so
 *   `electron_browser_workbuddy_storage.loggerGet()` works without reimplementing OS key storage;
 *   decrypted credentials live only in memory and are zeroed/never persisted.
 * - Attempt-based cooldown (60s, including failed attempts), single-flight dedupe, all-or-nothing
 *   source reads (stale retained on failure, `0` only when genuinely reported), single 401 re-read,
 *   and strict teardown on `close()`.
 */
export class WorkBuddyBalanceService {
  readonly #distribution: WorkBuddyDistribution;
  readonly #platform: NodeJS.Platform;
  readonly #environment: NodeJS.ProcessEnv;
  readonly #label: string;
  readonly #fetch: typeof fetch;
  readonly #spawn: SpawnBalanceChild;
  readonly #lstat: (file: string) => Stats;
  readonly #now: () => number;
  readonly #random: () => number;
  readonly #sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly #cooldownMs: number;
  readonly #childTimeoutMs: number;
  readonly #requestTimeoutMs: number;
  readonly #totalTimeoutMs: number;
  readonly #resolveElectronExecutable: () => string | undefined;
  readonly #serviceAbort = new AbortController();
  readonly #activeChildren = new Set<ChildProcess>();

  #closed = false;
  #generation = 0;
  #flight: { promise: Promise<boolean>; force: boolean; fingerprint: string | null } | null = null;
  #lastAttemptAt = Number.NEGATIVE_INFINITY;
  #lastAttemptFingerprint: string | null = null;
  #credential: { fingerprint: string; value: WorkBuddyBalanceCredential } | undefined;
  #result: CachedAccountResult | null = null;
  #resultFingerprint: string | null = null;

  constructor(options: WorkBuddyBalanceServiceOptions) {
    this.#distribution = options.distribution;
    this.#platform = options.platform;
    this.#environment = { ...options.environment };
    this.#label = options.label;
    const deps = options.dependencies ?? {};
    this.#fetch = deps.fetch ?? globalThis.fetch;
    this.#spawn =
      deps.spawn ?? ((command, args, spawnOptions) => nodeSpawn(command, [...args], spawnOptions));
    this.#lstat = deps.lstat ?? lstatSync;
    this.#now = deps.now ?? Date.now;
    this.#random = deps.random ?? Math.random;
    this.#sleep = deps.sleep ?? defaultSleep;
    this.#cooldownMs = deps.cooldownMs ?? 60_000;
    this.#childTimeoutMs = deps.childTimeoutMs ?? 8_000;
    this.#requestTimeoutMs = deps.requestTimeoutMs ?? 8_000;
    this.#totalTimeoutMs = deps.totalTimeoutMs ?? 10_000;
    this.#resolveElectronExecutable =
      deps.resolveElectronExecutable ??
      (() => {
        try {
          return resolveWorkBuddyLaunch(this.#environment, {
            distribution: this.#distribution,
            platform: this.#platform,
          }).bundle?.executable;
        } catch {
          return undefined;
        }
      });
  }

  #validResult(): CachedAccountResult | null {
    if (this.#closed || !this.#result) return null;
    if (this.#infoFingerprint() !== this.#resultFingerprint) {
      // Account file changed or disappeared: never expose another account's cached balance.
      this.#result = null;
      this.#resultFingerprint = null;
      this.#credential = undefined;
      return null;
    }
    return this.#result;
  }

  balance(): AccountBalanceSnapshot | null {
    const result = this.#validResult();
    return result?.kind === "balance" ? result.balance : null;
  }

  credits(): AccountCreditsSnapshot | null {
    const result = this.#validResult();
    return result?.kind === "credits" ? result.credits : null;
  }

  async refreshBalance(): Promise<AccountBalanceSnapshot | null> {
    await this.#runAttempt(false);
    return this.balance();
  }

  async refreshCredits(): Promise<AccountCreditsSnapshot | null> {
    await this.#runAttempt(false);
    return this.credits();
  }

  async inspectAccounts(
    input?: InspectHarnessAccountInput,
  ): Promise<readonly HarnessAccountSnapshot[]> {
    const force = input?.refresh === true;
    const updated = await this.#runAttempt(force);
    const result = this.#validResult();
    if (this.#closed || !result) return [];
    const candidate =
      result.kind === "balance"
        ? { label: this.#label, balance: result.balance }
        : { label: this.#label, credits: result.credits };
    const parsed = harnessAccountSnapshotSchema.safeParse(
      force && !updated ? { ...candidate, freshness: "cached" } : candidate,
    );
    return parsed.success ? [parsed.data] : [];
  }

  async inspectAccount(input?: InspectHarnessAccountInput): Promise<HarnessAccountSnapshot | null> {
    return (await this.inspectAccounts(input))[0] ?? null;
  }

  /** Opaque non-secret local version of `.info` used by Host inspection caches. */
  accountCacheVersion(): string | null {
    if (this.#closed) return null;
    return this.#infoFingerprint();
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#generation += 1;
    this.#serviceAbort.abort();
    for (const child of this.#activeChildren) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Process may have already exited.
      }
    }
    this.#activeChildren.clear();
    this.#credential = undefined;
    this.#result = null;
    this.#resultFingerprint = null;
  }

  #infoPath(): string {
    const override = platformEnvironmentValue(
      this.#environment,
      "CODEBUDDY_AUTH_FILE_PATH",
      this.#platform,
    )?.trim();
    if (override) return override;
    const root = workBuddyEnvironment(
      this.#environment,
      this.#platform,
      this.#distribution,
    ).WORKBUDDY_CONFIG_DIR;
    return targetPath(this.#platform).join(
      root,
      "auth",
      `${WORKBUDDY_DISTRIBUTIONS[this.#distribution].authenticationId}.info`,
    );
  }

  #fingerprintFromStats(stats: Stats): string | null {
    if (
      !stats.isFile() ||
      stats.isSymbolicLink() ||
      stats.size <= 0 ||
      stats.size > MAX_INFO_BYTES
    ) {
      return null;
    }
    return `${stats.size}:${stats.mtimeMs}:${stats.ino}`;
  }

  #infoFingerprint(): string | null {
    try {
      return this.#fingerprintFromStats(this.#lstat(this.#infoPath()));
    } catch {
      return null;
    }
  }

  async #runAttempt(force: boolean): Promise<boolean> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (this.#closed) return false;
      const fingerprint = this.#infoFingerprint();
      if (fingerprint !== this.#resultFingerprint) {
        // Account file changed or disappeared: never expose another account's cached balance.
        this.#result = null;
        this.#resultFingerprint = null;
      }
      if (this.#credential && this.#credential.fingerprint !== fingerprint) {
        this.#credential = undefined;
      }
      const active = this.#flight;
      if (active) {
        const updated = await active.promise;
        if (this.#closed) return false;
        if (fingerprint !== active.fingerprint) continue;
        if (!force || active.force || this.#distribution !== "cn") return updated;
        // A forced CN refresh cannot reuse an in-flight background read that may skip paid packages.
        continue;
      }
      if (
        !force &&
        this.#lastAttemptFingerprint === fingerprint &&
        this.#now() - this.#lastAttemptAt < this.#cooldownMs
      ) {
        return false;
      }
      const generation = this.#generation;
      const entry: { promise: Promise<boolean>; force: boolean; fingerprint: string | null } = {
        promise: Promise.resolve(false),
        force,
        fingerprint,
      };
      entry.promise = this.#performRead(force, generation)
        .catch(() => false)
        .finally(() => {
          this.#lastAttemptAt = this.#now();
          this.#lastAttemptFingerprint = fingerprint;
          if (this.#flight === entry) this.#flight = null;
        });
      this.#flight = entry;
      const updated = await entry.promise;
      if (this.#closed) return false;
      if (fingerprint === this.#infoFingerprint()) return updated;
      // Account switched while the request was in flight: retry for the current file.
    }
    return false;
  }

  async #performRead(force: boolean, generation: number): Promise<boolean> {
    const signal = AbortSignal.any([
      this.#serviceAbort.signal,
      AbortSignal.timeout(this.#totalTimeoutMs),
    ]);
    try {
      let cached = this.#credential;
      if (!cached) {
        const initial = await this.#readCredentialFromChild(signal);
        if (signal.aborted || this.#closed || generation !== this.#generation) return false;
        cached = { fingerprint: initial.fingerprint, value: initial.credential };
        this.#credential = cached;
      }
      const credential = cached.value;
      const credentialFingerprint = cached.fingerprint;

      try {
        return await this.#fetchAndStore(
          credential,
          force,
          credentialFingerprint,
          signal,
          generation,
        );
      } catch (error) {
        if (
          !isBillingStatus(error, 401) ||
          signal.aborted ||
          this.#closed ||
          generation !== this.#generation
        ) {
          return false;
        }
      }

      // Single 401 credential re-read without touching refreshToken or native stores.
      this.#credential = undefined;
      const fresh = await this.#readCredentialFromChild(signal);
      if (signal.aborted || this.#closed || generation !== this.#generation) return false;
      const updated = await this.#fetchAndStore(
        fresh.credential,
        force,
        fresh.fingerprint,
        signal,
        generation,
      );
      if (signal.aborted || this.#closed || generation !== this.#generation) return false;
      this.#credential = { fingerprint: fresh.fingerprint, value: fresh.credential };
      return updated;
    } catch {
      // Preserve the same-account snapshot but report the outcome of this attempt.
      return false;
    }
  }

  async #fetchAndStore(
    credential: WorkBuddyBalanceCredential,
    force: boolean,
    credentialFingerprint: string,
    signal: AbortSignal,
    generation: number,
  ): Promise<boolean> {
    const context: BillingHttpContext = {
      origin: WORKBUDDY_DISTRIBUTIONS[this.#distribution].endpoint,
      fetch: this.#fetch,
      requestTimeoutMs: this.#requestTimeoutMs,
      signal,
      random: this.#random,
      sleep: this.#sleep,
      now: this.#now,
    };
    const usage = await fetchWorkBuddyBalanceUsage({
      context,
      credential,
      distribution: this.#distribution,
      force,
    });
    if (signal.aborted || this.#closed || generation !== this.#generation) return false;
    if (this.#infoFingerprint() !== credentialFingerprint) {
      // Account changed during the request: drop cached readings from the previous account.
      this.#result = null;
      this.#resultFingerprint = null;
      this.#credential = undefined;
      return false;
    }

    if (usage.kind === "unlimited") {
      const parsed = accountCreditsSnapshotSchema.safeParse({
        periodType: "unknown",
        creditBalance: { unlimited: true },
      });
      if (!parsed.success) throw new Error("invalid credits snapshot");
      this.#result = { kind: "credits", credits: parsed.data };
      this.#resultFingerprint = credentialFingerprint;
      return true;
    }
    const parsed = accountBalanceSnapshotSchema.safeParse({
      amount: usage.amount,
      currency: "credits",
      label: this.#label,
    });
    if (!parsed.success) throw new Error("invalid balance snapshot");
    this.#result = { kind: "balance", balance: parsed.data };
    this.#resultFingerprint = credentialFingerprint;
    return true;
  }

  #readCredentialFromChild(
    signal: AbortSignal,
  ): Promise<{ credential: WorkBuddyBalanceCredential; fingerprint: string }> {
    return new Promise((resolve, reject) => {
      if (signal.aborted || this.#closed) {
        reject(abortReason(signal));
        return;
      }
      const infoPath = this.#infoPath();
      let fingerprint: string | null = null;
      try {
        fingerprint = this.#fingerprintFromStats(this.#lstat(infoPath));
      } catch {
        fingerprint = null;
      }
      if (!fingerprint) {
        reject(new Error("auth file unavailable"));
        return;
      }
      const expectedFingerprint = fingerprint;
      const executable = this.#resolveElectronExecutable();
      if (!executable) {
        reject(new Error("electron executable unavailable"));
        return;
      }
      const childEnv: NodeJS.ProcessEnv = {
        ...workBuddyEnvironment(this.#environment, this.#platform, this.#distribution),
        ELECTRON_RUN_AS_NODE: "1",
        CODEXHOST_WB_BALANCE_INFO: infoPath,
      };
      delete childEnv.NODE_OPTIONS;
      const invocation = disclaimedMacosAppInvocation(
        executable,
        ["--eval", WORKBUDDY_BALANCE_INFO_SCRIPT],
        childEnv,
        this.#platform,
      );

      let child: ChildProcess;
      try {
        child = this.#spawn(invocation.command, invocation.arguments, {
          env: childEnv,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        });
      } catch {
        reject(new Error("credential child spawn failed"));
        return;
      }

      this.#activeChildren.add(child);
      let settled = false;
      const chunks: Buffer[] = [];
      let totalBytes = 0;

      const killChild = () => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore already-exited child.
        }
      };
      const finish = (
        error?: Error,
        value?: { credential: WorkBuddyBalanceCredential; fingerprint: string },
      ) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        this.#activeChildren.delete(child);
        child.stdout?.removeListener("data", onData);
        child.removeAllListeners("error");
        child.removeAllListeners("close");
        if (error) reject(error);
        else if (value) resolve(value);
      };
      const onData = (chunk: Buffer | string) => {
        if (settled) return;
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += bytes.byteLength;
        if (totalBytes > MAX_CHILD_STDOUT_BYTES) {
          killChild();
          finish(new Error("credential child output too large"));
          return;
        }
        chunks.push(bytes);
      };
      const onAbort = () => {
        killChild();
        finish(new Error("credential read aborted"));
      };

      try {
        child.stderr?.resume();
      } catch {
        // Discard stderr unconditionally; never surface its text.
      }
      child.stdout?.on("data", onData);
      child.on("error", () => finish(new Error("credential child error")));
      child.on("close", (code) => {
        if (code !== 0) {
          finish(new Error("credential child failed"));
          return;
        }
        try {
          const parsed: unknown = JSON.parse(Buffer.concat(chunks, totalBytes).toString("utf8"));
          chunks.length = 0;
          const credential = parseChildCredential(parsed);
          finish(undefined, { credential, fingerprint: expectedFingerprint });
        } catch {
          finish(new Error("credential child output invalid"));
        }
      });
      signal.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => {
        killChild();
        finish(new Error("credential child timed out"));
      }, this.#childTimeoutMs);
      timer.unref?.();

      if (signal.aborted) onAbort();
    });
  }
}
