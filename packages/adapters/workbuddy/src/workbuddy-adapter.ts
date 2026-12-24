import {
  CodeBuddyAdapter,
  type CodeBuddyAdapterOptions,
  type CodeBuddyInvocationFactory,
  type CodeBuddyRuntimeProfile,
} from "@codexhost/adapter-codebuddy";
import type { HarnessResult, HarnessSession, OpenSessionInput } from "@codexhost/harness-adapter";
import { workBuddyInvocation } from "./command.js";
import { workBuddyRuntimeProfile } from "./common.js";
import type { WorkBuddyDistribution } from "./distribution.js";
import { WorkBuddyAuthController, type WorkBuddyAuthDependencies } from "./auth.js";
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
};

export class WorkBuddyAdapter extends CodeBuddyAdapter {
  override readonly auth: WorkBuddyAuthController;
  readonly #displayName: string;

  constructor(options: WorkBuddyAdapterOptions = {}) {
    const {
      productModels,
      platform = process.platform,
      distribution = "global",
      managedRemoteHost = false,
      authDependencies,
      ...codeBuddyOptions
    } = options;
    const environment = { ...(codeBuddyOptions.environment ?? process.env) };
    const baseProfile = workBuddyRuntimeProfile(distribution);
    const tierFallback = (listed: readonly string[]) =>
      distribution === "global" && isTierCatalog(listed);
    const supplement = async (listed: readonly string[], env = environment) => {
      const tiers = tierFallback(listed);
      if (platform !== "win32" && !tiers) return [];
      const models = await (
        productModels?.() ?? loadWorkBuddyProductModels(env, distribution)
      ).catch(() => []);
      return models.filter((model) => (model.bundledCandidate ? tiers : platform === "win32"));
    };
    const profile: CodeBuddyRuntimeProfile = {
      ...baseProfile,
      supplementalModels: {
        acceptsUnlistedCurrent: (listed, matchesKnownModel) =>
          platform === "win32" ||
          tierFallback(listed) ||
          (distribution === "global" && matchesKnownModel),
        extend: async (catalog, listed, options) =>
          mergeWorkBuddyProductModels(
            catalog,
            await supplement(listed),
            listed,
            baseProfile.contextWindowVariant,
            options,
          ),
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
    this.auth = new WorkBuddyAuthController({
      distribution,
      environment,
      platform,
      managedRemoteHost,
      inspect: (input) => this.inspect(input),
      dependencies: authDependencies,
    });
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

  override async close(): Promise<void> {
    this.auth.dispose();
    await super.close();
  }
}
