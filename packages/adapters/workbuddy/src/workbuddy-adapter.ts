import {
  CodeBuddyAdapter,
  type CodeBuddyAdapterOptions,
  type CodeBuddyInvocationFactory,
} from "@codexhost/adapter-codebuddy";
import type {
  HarnessInspection,
  HarnessResult,
  HarnessSession,
  InspectHarnessInput,
  OpenSessionInput,
} from "@codexhost/harness-adapter";
import { harnessInspectionSchema } from "@codexhost/shared-contracts";
import { workBuddyInvocation } from "./command.js";
import { workBuddyRuntimeProfile } from "./common.js";
import type { WorkBuddyDistribution } from "./distribution.js";
import { WorkBuddyAuthController, type WorkBuddyAuthDependencies } from "./auth.js";
import {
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
  readonly #productModels: () => Promise<readonly WorkBuddyProductModel[]>;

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
    const profile =
      platform === "win32" ? { ...baseProfile, allowUnlistedModelSelection: true } : baseProfile;
    // Session, history copy, Fork and native child processes all start this release only.
    const invocation: CodeBuddyInvocationFactory = (invocationEnvironment, ephemeral, args) =>
      workBuddyInvocation(invocationEnvironment, ephemeral, { distribution, platform }, args);
    super({
      ...codeBuddyOptions,
      profile,
      invocationFactory: invocation,
    });
    this.#displayName = baseProfile.displayName;
    this.#productModels =
      platform === "win32"
        ? (productModels ?? (() => loadWorkBuddyProductModels(environment, distribution)))
        : async () => [];
    this.auth = new WorkBuddyAuthController({
      distribution,
      environment,
      platform,
      managedRemoteHost,
      inspect: (input) => this.inspect(input),
      dependencies: authDependencies,
    });
  }

  override async inspect(input: InspectHarnessInput = {}): Promise<HarnessInspection> {
    const inspection = await super.inspect(input);
    if (inspection.status !== "ready") return inspection;
    const productModels = await this.#productModels().catch(() => []);
    if (productModels.length === 0) return inspection;
    return harnessInspectionSchema.parse({
      ...inspection,
      catalog: mergeWorkBuddyProductModels(inspection.catalog, productModels),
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
