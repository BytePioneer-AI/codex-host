import {
  CodeBuddyAdapter,
  type CodeBuddyAdapterOptions,
  type CodeBuddyInvocationFactory,
  type CodeBuddyRuntimeProfile,
} from "@codexhost/adapter-codebuddy";
import type {
  HarnessInspection,
  HarnessResult,
  HarnessSession,
  InspectHarnessAccountInput,
  InspectHarnessInput,
  OpenSessionInput,
} from "@codexhost/harness-adapter";
import type {
  AccountBalanceSnapshot,
  AccountCreditsSnapshot,
  HarnessAccountSnapshot,
} from "@codexhost/shared-contracts";
import { workBuddyInvocation } from "./command.js";
import { workBuddyRuntimeProfile } from "./common.js";
import type { WorkBuddyDistribution } from "./distribution.js";
import { WorkBuddyAuthController, type WorkBuddyAuthDependencies } from "./auth.js";
import { WorkBuddyBalanceService, type WorkBuddyBalanceDependencies } from "./account-balance.js";
import {
  isTierCatalog,
  loadWorkBuddyProductModels,
  mergeWorkBuddyProductModels,
  type WorkBuddyProductModel,
} from "./product-models.js";

export type WorkBuddyAdapterOptions = Omit<
  CodeBuddyAdapterOptions,
  "profile" | "invocationFactory"
> & {
  productModels?: () => Promise<readonly WorkBuddyProductModel[]>;
  platform?: NodeJS.Platform;
  /** The existing `workbuddy` identity is the international release. */
  distribution?: WorkBuddyDistribution;
  managedRemoteHost?: boolean;
  authDependencies?: WorkBuddyAuthDependencies;
  balanceDependencies?: WorkBuddyBalanceDependencies;
};

export class WorkBuddyAdapter extends CodeBuddyAdapter {
  override readonly auth: WorkBuddyAuthController;
  readonly #displayName: string;
  readonly #accountBalance: WorkBuddyBalanceService;

  constructor(options: WorkBuddyAdapterOptions = {}) {
    const {
      productModels,
      platform = process.platform,
      distribution = "global",
      managedRemoteHost = false,
      authDependencies,
      balanceDependencies,
      ...codeBuddyOptions
    } = options;
    const environment = { ...(codeBuddyOptions.environment ?? process.env) };
    const baseProfile = workBuddyRuntimeProfile(distribution);
    const tierFallback = (listed: readonly string[]) =>
      distribution === "global" && isTierCatalog(listed);
    const loadProductModels = async (env = environment) =>
      (productModels?.() ?? loadWorkBuddyProductModels(env, distribution)).catch(() => []);
    // The product snapshot also carries each Model's context budgets, so load it on every
    // platform; only the selectable-extras rule below is platform and tier dependent.
    const supplementModels = (
      models: readonly WorkBuddyProductModel[],
      listed: readonly string[],
    ) => {
      const tiers = tierFallback(listed);
      if (platform !== "win32" && !tiers) return [];
      return models.filter((model) => (model.bundledCandidate ? tiers : platform === "win32"));
    };
    const supplement = async (listed: readonly string[], env = environment) =>
      supplementModels(await loadProductModels(env), listed);
    const profile: CodeBuddyRuntimeProfile = {
      ...baseProfile,
      supplementalModels: {
        acceptsUnlistedCurrent: (listed, matchesKnownModel) =>
          platform === "win32" ||
          tierFallback(listed) ||
          (distribution === "global" && matchesKnownModel),
        extend: async (catalog, listed, options) => {
          const models = await loadProductModels();
          return mergeWorkBuddyProductModels(
            catalog,
            supplementModels(models, listed),
            listed,
            baseProfile.contextWindowVariant,
            options,
            models,
          );
        },
        includes: async (id, listed, env) =>
          (await supplement(listed, env)).some((model) => model.id === id),
      },
    };
    // Session, history copy, Fork and native child processes all start this release only.
    const invocation: CodeBuddyInvocationFactory = (invocationEnvironment, ephemeral, args) =>
      workBuddyInvocation(invocationEnvironment, ephemeral, { distribution, platform }, args);
    super({
      ...codeBuddyOptions,
      profile,
      invocationFactory: invocation,
    });
    this.#displayName = baseProfile.displayName;
    this.#accountBalance = new WorkBuddyBalanceService({
      distribution,
      platform,
      environment,
      label: baseProfile.displayName,
      ...(balanceDependencies ? { dependencies: balanceDependencies } : {}),
    });
    this.auth = new WorkBuddyAuthController({
      distribution,
      environment,
      platform,
      managedRemoteHost,
      inspect: (input) => this.inspect(input),
      dependencies: authDependencies,
    });
  }

  override inspect(input: InspectHarnessInput = {}): Promise<HarnessInspection> {
    // WorkBuddy's bundled CLI answers ACP `initialize` even when signed out and enforces
    // authentication only during `session/new`, so availability probes reuse the ephemeral
    // full inspection path instead of stopping after `initialize`.
    if (input.purpose === "availability") {
      const { purpose: _purpose, ...rest } = input;
      return super.inspect(rest);
    }
    return super.inspect(input);
  }

  override async open(input: OpenSessionInput): Promise<HarnessResult<HarnessSession>> {
    if (
      input.kind === "create" &&
      input.executionPolicy === "unattended-full-access" &&
      input.permissionModeId &&
      input.permissionModeId !== "fullAccess"
    ) {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: `${this.#displayName}: unattended execution requires native fullAccess permissions`,
          retryable: false,
        },
      };
    }
    return super.open(input);
  }

  credits(): AccountCreditsSnapshot | null {
    return this.#accountBalance.credits();
  }

  refreshCredits(): Promise<AccountCreditsSnapshot | null> {
    return this.#accountBalance.refreshCredits();
  }

  balance(): AccountBalanceSnapshot | null {
    return this.#accountBalance.balance();
  }

  refreshBalance(): Promise<AccountBalanceSnapshot | null> {
    return this.#accountBalance.refreshBalance();
  }

  inspectAccounts(input?: InspectHarnessAccountInput): Promise<readonly HarnessAccountSnapshot[]> {
    return this.#accountBalance.inspectAccounts(input);
  }

  inspectAccount(input?: InspectHarnessAccountInput): Promise<HarnessAccountSnapshot | null> {
    return this.#accountBalance.inspectAccount(input);
  }

  accountCacheVersion(): string | null {
    return this.#accountBalance.accountCacheVersion();
  }

  override async close(): Promise<void> {
    this.#accountBalance.close();
    this.auth.dispose();
    await super.close();
  }
}
